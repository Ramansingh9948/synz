/*
 * main.m — tnc-vz: ThinkNCollab MicroVM Host Launcher (macOS)
 *
 * Uses Apple Virtualization.framework (macOS 12+) to boot a minimal
 * Alpine Linux MicroVM in ~300ms with ~60MB idle RAM.
 *
 * Features:
 *   - Alpine Linux kernel + initrd from ~/.tnc/kernel/
 *   - VirtioFS: Mounts Mac workspace dir inside VM as /workspace
 *   - vsock: Bidirectional IPC with guest-init on port 2375
 *   - Rosetta 2: Transparent x86_64 → ARM64 translation (M-series Macs)
 *   - Memory ballooning: Returns RAM to Mac when containers are idle
 *   - UNIX socket relay: ~/.tnc/vmctl.sock → vsock (guest-init control)
 *
 * Build:
 *   clang -framework Virtualization -framework Foundation \
 *         -ObjC -O2 -o tnc-vz main.m
 *   Requires macOS 12.0+ SDK
 *
 * Usage:
 *   tnc-vz start [--cpus 2] [--mem 512] [--workspace /path] [--kernel ~/.tnc/kernel]
 *   tnc-vz status
 *   tnc-vz stop
 */

#import <Foundation/Foundation.h>
#import <Virtualization/Virtualization.h>

#include <sys/socket.h>
#include <sys/un.h>

#include <pthread.h>
#include <stdatomic.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <time.h>

/* ─── Paths ──────────────────────────────────────────────────────────────── */
#define TNC_DIR              "/.tnc"
#define KERNEL_DIR           "/.tnc/kernel"
#define KERNEL_FILE          "/.tnc/kernel/vmlinuz"
#define INITRD_FILE          "/.tnc/kernel/initramfs.img"
#define PID_FILE             "/.tnc/microvm.pid"
#define VSOCK_PORT           2375
#define UNIX_RELAY_SOCK      "/.tnc/vmctl.sock"
/* guest → Mac: the VM connects to this vsock port, tnc-vz hands the stream to
   the dock daemon's socket (the host alias, the engine socket in containers) */
#define HOSTFWD_VSOCK_PORT   2376
#define HOSTFWD_SOCK         "/.tnc/dock/hostfwd.sock"

/* ─── Global VM reference (for clean shutdown) ───────────────────────────── */
static VZVirtualMachine *g_vm = nil;
static NSString          *g_home_dir = nil;

/* ─── vsock → UNIX socket relay thread ──────────────────────────────────── */
/*
 * The dock daemon sends requests to ~/.tnc/vmctl.sock (UNIX socket).
 * We relay those bytes over vsock into the MicroVM's guest-init.
 */
/*
 * One relay = two threads (unix→vsock and vsock→unix) sharing one session.
 * Neither thread closes a descriptor on its own: each only half-closes the
 * direction it was copying, and the LAST thread to finish closes the unix fd
 * and releases the VZ connection (which owns and closes the vsock fd).
 * Closing an fd twice would close whatever new connection reused its number.
 */
typedef struct {
    int unix_fd;
    int vsock_fd;
    void *conn;
    atomic_int refs;
} relay_session_t;

typedef struct { int from_fd; int to_fd; relay_session_t *s; } relay_pair_t;

static void relay_release(relay_session_t *s) {
    if (atomic_fetch_sub(&s->refs, 1) != 1) return;
    close(s->unix_fd);
    if (s->conn) CFRelease(s->conn);
    free(s);
}

static void *relay_thread(void *arg) {
    relay_pair_t *p = (relay_pair_t *)arg;
    char buf[65536];
    ssize_t n;

    while ((n = read(p->from_fd, buf, sizeof(buf))) > 0) {
        ssize_t written = 0;
        while (written < n) {
            ssize_t w = write(p->to_fd, buf + written, n - written);
            if (w <= 0) break;
            written += w;
        }
        if (written < n) break;
    }
    shutdown(p->to_fd, SHUT_WR);
    relay_release(p->s);
    free(p);
    return NULL;
}

static void *unix_to_vsock_relay(void *arg) {
    NSString *home = (__bridge NSString *)arg;
    NSString *sock_path = [home stringByAppendingString:@UNIX_RELAY_SOCK];

    /* Create UNIX socket server at ~/.tnc/vmctl.sock */
    int srv = socket(AF_UNIX, SOCK_STREAM, 0);
    if (srv < 0) { perror("unix socket"); return NULL; }

    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    strlcpy(addr.sun_path, sock_path.UTF8String, sizeof(addr.sun_path));
    unlink(addr.sun_path);

    if (bind(srv, (struct sockaddr*)&addr, sizeof(addr)) < 0 ||
        listen(srv, 16) < 0) {
        perror("unix bind/listen");
        close(srv);
        return NULL;
    }

    fprintf(stderr, "[tnc-vz] UNIX relay listening at %s\n", sock_path.UTF8String);

    while (1) {
        int client = accept(srv, NULL, NULL);
        if (client < 0) continue;

        if (!g_vm || g_vm.socketDevices.count == 0) {
            close(client);
            continue;
        }

        dispatch_async(dispatch_get_main_queue(), ^{
            VZVirtioSocketDevice *socketDevice = (VZVirtioSocketDevice *)g_vm.socketDevices.firstObject;
            [socketDevice connectToPort:VSOCK_PORT completionHandler:^(VZVirtioSocketConnection * _Nullable connection, NSError * _Nullable error) {
                if (error || !connection) {
                    fprintf(stderr, "[tnc-vz] vsock connect error: %s\n", error.localizedDescription.UTF8String ?: "unknown");
                    close(client);
                    return;
                }

                int vsock_fd = connection.fileDescriptor;
                relay_session_t *s = malloc(sizeof(relay_session_t));
                s->unix_fd = client;
                s->vsock_fd = vsock_fd;
                s->conn = (__bridge_retained void *)connection;
                atomic_init(&s->refs, 2);
                relay_pair_t *p1 = malloc(sizeof(relay_pair_t));
                relay_pair_t *p2 = malloc(sizeof(relay_pair_t));
                p1->from_fd = client;   p1->to_fd = vsock_fd; p1->s = s;
                p2->from_fd = vsock_fd; p2->to_fd = client;   p2->s = s;

                pthread_t t1, t2;
                pthread_create(&t1, NULL, relay_thread, p1);
                pthread_create(&t2, NULL, relay_thread, p2);
                pthread_detach(t1);
                pthread_detach(t2);
            }];
        });
    }
    return NULL;
}

/* ─── guest → Mac: vsock port 2376 → ~/.tnc/dock/hostfwd.sock ──────────────
 * Every connection the guest opens to the host on HOSTFWD_VSOCK_PORT is
 * relayed to the dock daemon's forward socket; with no daemon listening the
 * connection is refused. The daemon decides what each stream may reach.
 */
@interface TNCHostForward : NSObject <VZVirtioSocketListenerDelegate>
@end

@implementation TNCHostForward
- (BOOL)listener:(VZVirtioSocketListener *)listener
    shouldAcceptNewConnection:(VZVirtioSocketConnection *)connection
             fromSocketDevice:(VZVirtioSocketDevice *)socketDevice {
    NSString *path = [g_home_dir stringByAppendingString:@HOSTFWD_SOCK];
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    strlcpy(addr.sun_path, path.UTF8String, sizeof(addr.sun_path));
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        if (fd >= 0) close(fd);
        return NO;
    }
    relay_session_t *s = malloc(sizeof(relay_session_t));
    s->unix_fd = fd;
    s->vsock_fd = connection.fileDescriptor;
    s->conn = (__bridge_retained void *)connection;
    atomic_init(&s->refs, 2);
    relay_pair_t *p1 = malloc(sizeof(relay_pair_t));
    relay_pair_t *p2 = malloc(sizeof(relay_pair_t));
    p1->from_fd = fd;          p1->to_fd = s->vsock_fd; p1->s = s;
    p2->from_fd = s->vsock_fd; p2->to_fd = fd;          p2->s = s;
    pthread_t t1, t2;
    pthread_create(&t1, NULL, relay_thread, p1);
    pthread_create(&t2, NULL, relay_thread, p2);
    pthread_detach(t1);
    pthread_detach(t2);
    return YES;
}
@end

static TNCHostForward        *g_forward = nil;
static VZVirtioSocketListener *g_forward_listener = nil;

/* ─── Host control socket: ~/.tnc/vzctl.sock ────────────────────────────────
 *   "balloon <MB>\n" → set the balloon target (VM memory the guest may use);
 *                      clamped to [minimum allowed, configured]. Pages above
 *                      the target are returned to macOS.
 *   "target\n"       → current target in MB
 *   reply: "ok <MB>\n" or "error <message>\n"
 */
static uint64_t g_max_mem = 0, g_min_mem = 0;

static uint64_t balloon_set(uint64_t mb) {
    __block uint64_t result = 0;
    dispatch_sync(dispatch_get_main_queue(), ^{
        VZVirtioTraditionalMemoryBalloonDevice *b =
            (VZVirtioTraditionalMemoryBalloonDevice *)g_vm.memoryBalloonDevices.firstObject;
        if (!b) return;
        if (mb) {
            uint64_t bytes = mb * 1024 * 1024;
            if (bytes > g_max_mem) bytes = g_max_mem;
            if (bytes < g_min_mem) bytes = g_min_mem;
            bytes -= bytes % (1024 * 1024);
            b.targetVirtualMachineMemorySize = bytes;
        }
        result = b.targetVirtualMachineMemorySize / (1024 * 1024);
    });
    return result;
}

static void *control_server(void *arg) {
    NSString *home = (__bridge NSString *)arg;
    NSString *path = [home stringByAppendingString:@"/.tnc/vzctl.sock"];
    int srv = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    strlcpy(addr.sun_path, path.UTF8String, sizeof(addr.sun_path));
    unlink(addr.sun_path);
    if (srv < 0 || bind(srv, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(srv, 4) < 0) {
        perror("[tnc-vz] control socket");
        return NULL;
    }
    chmod(addr.sun_path, 0600);
    for (;;) {
        int c = accept(srv, NULL, NULL);
        if (c < 0) continue;
        char line[128] = {0};
        ssize_t n = read(c, line, sizeof(line) - 1);
        char reply[128];
        unsigned long long mb = 0;
        if (n > 0 && sscanf(line, "balloon %llu", &mb) == 1 && mb > 0) {
            snprintf(reply, sizeof(reply), "ok %llu\n", (unsigned long long)balloon_set(mb));
        } else if (n > 0 && strncmp(line, "target", 6) == 0) {
            snprintf(reply, sizeof(reply), "ok %llu\n", (unsigned long long)balloon_set(0));
        } else {
            snprintf(reply, sizeof(reply), "error unknown command\n");
        }
        write(c, reply, strlen(reply));
        close(c);
    }
    return NULL;
}

/* ─── Write PID file ─────────────────────────────────────────────────────── */
static void write_pid(NSString *home) {
    NSString *pid_path = [home stringByAppendingString:@PID_FILE];
    NSString *pid_str  = [NSString stringWithFormat:@"%d\n", getpid()];
    [pid_str writeToFile:pid_path atomically:YES encoding:NSUTF8StringEncoding error:nil];
}

/* ─── Check if MicroVM is already running ───────────────────────────────── */
static int vm_already_running(NSString *home) {
    NSString *pid_path = [home stringByAppendingString:@PID_FILE];
    NSString *content  = [NSString stringWithContentsOfFile:pid_path
                                                    encoding:NSUTF8StringEncoding
                                                       error:nil];
    if (!content) return 0;
    int pid = content.intValue;
    if (pid <= 0) return 0;
    /* Check if process is alive */
    return (kill(pid, 0) == 0) ? pid : 0;
}

/* ─── Rosetta 2 availability check ─────────────────────────────────────── */
static BOOL has_rosetta2(void) {
#ifdef __arm64__
    if (@available(macOS 13.0, *)) {
        return (VZLinuxRosettaDirectoryShare.availability == VZLinuxRosettaAvailabilityInstalled);
    }
#endif
    return NO;
}

/* ─── Build VZVirtualMachineConfiguration ───────────────────────────────── */
static VZVirtualMachineConfiguration *build_vm_config(
    NSString *kernel_path,
    NSString *initrd_path,
    NSString *workspace_path,
    NSUInteger cpu_count,
    NSUInteger mem_mb,
    NSString *disk_path,
    NSString *extra_shares)
{
    NSError *err = nil;

    /* 1. Boot loader: Linux kernel + initrd */
    NSURL *kernel_url = [NSURL fileURLWithPath:kernel_path];
    NSURL *initrd_url = [NSURL fileURLWithPath:initrd_path];

    VZLinuxBootLoader *boot = [[VZLinuxBootLoader alloc] initWithKernelURL:kernel_url];
    boot.initialRamdiskURL = initrd_url;
    /*
     * Kernel command line:
     *   - console=hvc0       → serial console via virtio
     *   - panic=-1           → reboot immediately on kernel panic
     *   - quiet              → suppress kernel boot noise
     *   - TNC_INIT=1         → tell guest-init it's running in MicroVM
     */
    boot.commandLine = @"console=hvc0 root=/dev/vda rw panic=-1 quiet TNC_INIT=1";

    VZVirtualMachineConfiguration *config = [[VZVirtualMachineConfiguration alloc] init];
    config.bootLoader = boot;
    config.platform = [[VZGenericPlatformConfiguration alloc] init];

    /* 2. CPU & Memory */
    config.CPUCount  = MAX(cpu_count, (NSUInteger)1);
    config.memorySize = mem_mb * 1024 * 1024;

    /* 3. VirtioFS: Share Mac workspace into /workspace in guest */
    NSMutableArray *dirShares = [NSMutableArray array];

    NSString *vfs_tag = @"tnc_workspace";
    VZSharedDirectory *shared = [[VZSharedDirectory alloc]
        initWithURL:[NSURL fileURLWithPath:workspace_path]
           readOnly:NO];
    VZSingleDirectoryShare *dir_share = [[VZSingleDirectoryShare alloc] initWithDirectory:shared];
    VZVirtioFileSystemDeviceConfiguration *vfs =
        [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:vfs_tag];
    vfs.share = dir_share;
    [dirShares addObject:vfs];

    /* 3b. VirtioFS: Share Mac /private/tmp into /tmp_host in guest */
    VZSharedDirectory *shared_tmp = [[VZSharedDirectory alloc]
        initWithURL:[NSURL fileURLWithPath:@"/private/tmp"]
           readOnly:NO];
    VZSingleDirectoryShare *tmp_share = [[VZSingleDirectoryShare alloc] initWithDirectory:shared_tmp];
    VZVirtioFileSystemDeviceConfiguration *vfs_tmp =
        [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:@"tnc_tmp"];
    vfs_tmp.share = tmp_share;
    [dirShares addObject:vfs_tmp];

    /* 3c. More Mac folders, "--shares tag=/path,tag=/path" (e.g. /Volumes,
       /private/var/folders); the guest mounts them by tag when it needs them */
    for (NSString *item in [extra_shares ?: @"" componentsSeparatedByString:@","]) {
        NSRange eq = [item rangeOfString:@"="];
        if (eq.location == NSNotFound) continue;
        NSString *tag  = [item substringToIndex:eq.location];
        NSString *path = [item substringFromIndex:eq.location + 1];
        BOOL isDir = NO;
        if (![[NSFileManager defaultManager] fileExistsAtPath:path isDirectory:&isDir] || !isDir) continue;
        VZSharedDirectory *dir = [[VZSharedDirectory alloc] initWithURL:[NSURL fileURLWithPath:path] readOnly:NO];
        VZVirtioFileSystemDeviceConfiguration *dev = [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:tag];
        dev.share = [[VZSingleDirectoryShare alloc] initWithDirectory:dir];
        [dirShares addObject:dev];
        fprintf(stderr, "[tnc-vz] Share: %s -> tag %s\n", path.UTF8String, tag.UTF8String);
    }

    config.directorySharingDevices = dirShares;

    /* 4. virtio-serial (hvc0) for kernel console */
    VZVirtioConsoleDeviceSerialPortConfiguration *serial =
        [[VZVirtioConsoleDeviceSerialPortConfiguration alloc] init];
    serial.attachment = [[VZFileHandleSerialPortAttachment alloc]
        initWithFileHandleForReading:[NSFileHandle fileHandleWithStandardError]
                fileHandleForWriting:[NSFileHandle fileHandleWithStandardError]];
    config.serialPorts = @[serial];

    /* 5. vsock transport (host ↔ guest IPC for container commands) */
    VZVirtioSocketDeviceConfiguration *vsock_dev =
        [[VZVirtioSocketDeviceConfiguration alloc] init];
    config.socketDevices = @[vsock_dev];

    /* 6. Entropy (random number source) */
    config.entropyDevices = @[[[VZVirtioEntropyDeviceConfiguration alloc] init]];

    /* 7. Memory balloon (returns unused VM RAM to Mac host) */
    config.memoryBalloonDevices =
        @[[[VZVirtioTraditionalMemoryBalloonDeviceConfiguration alloc] init]];

    /* 8. Rosetta 2 (Apple Silicon only: run linux/amd64 containers natively) */
#ifdef __arm64__
    if (has_rosetta2()) {
        if (@available(macOS 13.0, *)) {
            NSError *r2_err = nil;
            VZLinuxRosettaDirectoryShare *rosetta =
                [[VZLinuxRosettaDirectoryShare alloc] initWithError:&r2_err];
            if (!r2_err && rosetta) {
                VZVirtioFileSystemDeviceConfiguration *rosetta_vfs =
                    [[VZVirtioFileSystemDeviceConfiguration alloc] initWithTag:@"rosetta"];
                rosetta_vfs.share = rosetta;
                config.directorySharingDevices =
                    [config.directorySharingDevices arrayByAddingObject:rosetta_vfs];
                fprintf(stderr, "[tnc-vz] Rosetta 2 enabled for linux/amd64 images\n");
            }
        }
    }
#endif

    /* 8b. Data disk (dock): image layers, container filesystems and build
     *     cache live on a sparse ext4 image instead of guest RAM. */
    if (disk_path) {
        NSError *disk_err = nil;
        VZDiskImageStorageDeviceAttachment *disk_att =
            [[VZDiskImageStorageDeviceAttachment alloc] initWithURL:[NSURL fileURLWithPath:disk_path]
                                                           readOnly:NO
                                                              error:&disk_err];
        if (!disk_att) {
            fprintf(stderr, "[tnc-vz] Cannot attach disk %s: %s\n", disk_path.UTF8String,
                    disk_err.localizedDescription.UTF8String);
            return nil;
        }
        config.storageDevices = @[[[VZVirtioBlockDeviceConfiguration alloc] initWithAttachment:disk_att]];
    }

    /* 9. Virtio-Net: Outbound NAT networking (internet access for containers) */
    VZVirtioNetworkDeviceConfiguration *net_dev =
        [[VZVirtioNetworkDeviceConfiguration alloc] init];
    net_dev.attachment = [[VZNATNetworkDeviceAttachment alloc] init];
    config.networkDevices = @[net_dev];

    /* 10. Validate configuration */
    if (![config validateWithError:&err]) {
        fprintf(stderr, "[tnc-vz] Config validation FAILED: %s\n",
                err.localizedDescription.UTF8String);
        return nil;
    }

    return config;
}

/* ─── Signal handler ─────────────────────────────────────────────────────── */
static void sigterm_handler(int sig) {
    if (g_vm) {
        [g_vm stopWithCompletionHandler:^(NSError *e) {
            exit(0);
        }];
    } else {
        exit(0);
    }
}

/* ─── CMD: start ─────────────────────────────────────────────────────────── */
static int cmd_start(NSDictionary *opts) {
    NSString *home      = g_home_dir;
    NSString *kernel    = [home stringByAppendingString:@KERNEL_FILE];
    NSString *initrd    = [home stringByAppendingString:@INITRD_FILE];
    NSString *workspace = opts[@"workspace"] ?: NSHomeDirectory();
    NSUInteger cpus     = [opts[@"cpus"] integerValue] ?: 2;
    NSUInteger mem_mb   = [opts[@"mem"]  integerValue] ?: 512;
    NSString  *disk     = opts[@"disk"];
    NSUInteger disk_gb  = [opts[@"disk-size"] integerValue] ?: 64;

    /* Check existing VM */
    int existing_pid = vm_already_running(home);
    if (existing_pid) {
        fprintf(stderr, "[tnc-vz] MicroVM already running (pid %d)\n", existing_pid);
        return 0;
    }

    /* Check kernel exists */
    if (![[NSFileManager defaultManager] fileExistsAtPath:kernel]) {
        fprintf(stderr, "[tnc-vz] Kernel not found: %s\n", kernel.UTF8String);
        fprintf(stderr, "         Run: thinknsh vm setup   (downloads Alpine kernel ~15MB)\n");
        return 1;
    }

    fprintf(stderr, "[tnc-vz] Starting MicroVM: %lu CPUs, %lu MB RAM\n", cpus, mem_mb);
    fprintf(stderr, "[tnc-vz] Workspace: %s\n", workspace.UTF8String);

    /* Sparse data disk: only blocks the guest writes take space on the Mac. */
    if (disk && ![[NSFileManager defaultManager] fileExistsAtPath:disk]) {
        int dfd = open(disk.UTF8String, O_RDWR | O_CREAT, 0600);
        if (dfd < 0 || ftruncate(dfd, (off_t)disk_gb * 1024 * 1024 * 1024) != 0) {
            fprintf(stderr, "[tnc-vz] Cannot create disk %s\n", disk.UTF8String);
            return 1;
        }
        close(dfd);
        fprintf(stderr, "[tnc-vz] Created sparse data disk %s (%lu GB max)\n", disk.UTF8String, disk_gb);
    }

    VZVirtualMachineConfiguration *config = build_vm_config(kernel, initrd, workspace, cpus, mem_mb, disk, opts[@"shares"]);
    if (!config) return 1;
    g_max_mem = config.memorySize;
    g_min_mem = VZVirtualMachineConfiguration.minimumAllowedMemorySize;

    g_vm = [[VZVirtualMachine alloc] initWithConfiguration:config];

    /* Register signal handlers */
    signal(SIGTERM, sigterm_handler);
    signal(SIGINT,  sigterm_handler);

    /* Write PID */
    write_pid(home);

    /* Start UNIX→vsock relay in background thread */
    pthread_t relay_tid;
    pthread_create(&relay_tid, NULL, unix_to_vsock_relay, (__bridge void*)home);
    pthread_detach(relay_tid);

    /* Host control socket (memory balloon) */
    pthread_t ctl_tid;
    pthread_create(&ctl_tid, NULL, control_server, (__bridge void*)home);
    pthread_detach(ctl_tid);

    struct timespec t_start, t_end;
    clock_gettime(CLOCK_MONOTONIC, &t_start);

    /* Start VM */
    __block BOOL vm_started  = NO;
    __block BOOL vm_errored  = NO;
    __block NSError *vm_err  = nil;

    [g_vm startWithCompletionHandler:^(NSError *error) {
        if (error) {
            vm_err     = error;
            vm_errored = YES;
        } else {
            vm_started = YES;
            g_forward = [[TNCHostForward alloc] init];
            g_forward_listener = [[VZVirtioSocketListener alloc] init];
            g_forward_listener.delegate = g_forward;
            [(VZVirtioSocketDevice *)g_vm.socketDevices.firstObject setSocketListener:g_forward_listener forPort:HOSTFWD_VSOCK_PORT];
        }
        CFRunLoopStop(CFRunLoopGetMain());
    }];

    CFRunLoopRun();

    if (vm_errored) {
        fprintf(stderr, "[tnc-vz] VM start FAILED: %s (code: %ld, domain: %s)\n",
                vm_err.localizedDescription.UTF8String, (long)vm_err.code, vm_err.domain.UTF8String);
        NSLog(@"[tnc-vz] Detailed Error: %@", vm_err);
        unlink([[home stringByAppendingString:@PID_FILE] UTF8String]);
        return 1;
    }

    clock_gettime(CLOCK_MONOTONIC, &t_end);
    double ms = (t_end.tv_sec - t_start.tv_sec) * 1000.0 +
                (t_end.tv_nsec - t_start.tv_nsec) / 1e6;

    fprintf(stderr, "[tnc-vz] MicroVM STARTED in %.0f ms\n", ms);
    fprintf(stderr, "[tnc-vz] vsock relay: %s\n",
            [home stringByAppendingString:@UNIX_RELAY_SOCK].UTF8String);
    fprintf(stderr, "[tnc-vz] Ready. thinknsh can now run Linux containers.\n");

    /* Run forever (VM runs until terminated) */
    CFRunLoopRun();

    return 0;
}

/* ─── CMD: status ────────────────────────────────────────────────────────── */
static int cmd_status(void) {
    int pid = vm_already_running(g_home_dir);
    if (pid) {
        printf("{\"running\":true,\"pid\":%d}\n", pid);
    } else {
        printf("{\"running\":false}\n");
    }
    return 0;
}

/* ─── CMD: stop ──────────────────────────────────────────────────────────── */
static int cmd_stop_vm(void) {
    int pid = vm_already_running(g_home_dir);
    if (!pid) {
        fprintf(stderr, "[tnc-vz] No running MicroVM found\n");
        return 1;
    }
    kill(pid, SIGTERM);
    unlink([g_home_dir stringByAppendingString:@PID_FILE].UTF8String);
    fprintf(stderr, "[tnc-vz] Stopped MicroVM (pid %d)\n", pid);
    return 0;
}

/* ─── main ───────────────────────────────────────────────────────────────── */
int main(int argc, const char *argv[]) {
    /* A relay write to a client that already hung up must fail with EPIPE, not
       kill this process (and with it the VM and every container). */
    signal(SIGPIPE, SIG_IGN);
    @autoreleasepool {
        g_home_dir = NSHomeDirectory();

        if (argc < 2) {
            fprintf(stderr,
                "tnc-vz — ThinkNCollab MicroVM Host Launcher\n"
                "Usage:\n"
                "  tnc-vz start [--cpus N] [--mem MB] [--workspace /path] [--disk FILE] [--disk-size GB] [--shares tag=/path,...]\n"
                "  tnc-vz status\n"
                "  tnc-vz stop\n"
                "\nRequires macOS 12.0+ and ~/.tnc/kernel/{vmlinuz,initramfs.img}\n"
                "Run: thinknsh vm setup   to download the Alpine Linux kernel.\n");
            return 1;
        }

        NSString *cmd = [NSString stringWithUTF8String:argv[1]];
        NSMutableDictionary *opts = [NSMutableDictionary dictionary];

        /* Parse --key value arguments */
        for (int i = 2; i < argc - 1; i++) {
            if (strncmp(argv[i], "--", 2) == 0) {
                NSString *key = [NSString stringWithUTF8String:argv[i] + 2];
                NSString *val = [NSString stringWithUTF8String:argv[i + 1]];
                opts[key] = val;
                i++;
            }
        }

        if ([cmd isEqualToString:@"start"])  return cmd_start(opts);
        if ([cmd isEqualToString:@"status"]) return cmd_status();
        if ([cmd isEqualToString:@"stop"])   return cmd_stop_vm();

        fprintf(stderr, "[tnc-vz] Unknown command: %s\n", cmd.UTF8String);
        return 1;
    }
}
