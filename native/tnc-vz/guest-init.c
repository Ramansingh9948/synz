/*
 * tnc-guest-init.c — ThinkNCollab MicroVM Guest PID 1 (Industrial Edition)
 *
 * Runs INSIDE the Alpine Linux MicroVM as PID 1.
 * Features:
 *   1. Direct OCI Container execution via crun
 *   2. OverlayFS storage driver (Zero-copy read-only lowerdir sharing)
 *   3. Container-to-Container private internal DNS & loopback IP aliases
 *   4. Persistent state recovery (/run/tnc/state) across daemon restarts
 *   5. Bidirectional JSON IPC over vsock (Port 2375)
 */

#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <signal.h>
#include <fcntl.h>
#include <dirent.h>
#include <sys/wait.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/reboot.h>
#include <sys/syscall.h>
#include <sys/ioctl.h>
#include <net/if.h>
#include <arpa/inet.h>
#include <pthread.h>
#include <linux/vm_sockets.h>
#include <poll.h>
#include <stdint.h>
#include <netinet/in.h>

/* ─── Filesystem helper (mkdir -p) ───────────────────────────────────────── */
static void mkdir_p(const char *path, mode_t mode) {
    char tmp[512];
    char *p = NULL;
    size_t len;

    snprintf(tmp, sizeof(tmp), "%s", path);
    len = strlen(tmp);
    if (len == 0) return;
    if (tmp[len - 1] == '/')
        tmp[len - 1] = 0;
    for (p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = 0;
            mkdir(tmp, mode);
            *p = '/';
        }
    }
    mkdir(tmp, mode);
}

/* ─── Configuration ─────────────────────────────────────────────────────── */
#define VSOCK_PORT          2375
#define MAX_CONTAINERS      128
#define MAX_CMD_LEN         65536
#define MAX_BUF             4096
#define CRUN_PATH           "/usr/bin/crun"
#define OCI_BUNDLES_DIR     "/run/tnc/bundles"
#define OVERLAY_BASE_DIR    "/run/tnc/overlay"
#define STATE_DIR           "/run/tnc/state"
#define LOG_DIR             "/run/tnc/logs"
#define VIRTIOFS_TAG        "tnc_workspace"
#define WORKSPACE_MOUNT     "/workspace"

/* ─── Container tracking ────────────────────────────────────────────────── */
typedef struct {
    char  id[128];
    pid_t pid;
    int   running;
    char  bundle[512];
    char  ip[64];
    char  rootfs[512];
} Container;

static Container containers[MAX_CONTAINERS];
static int       container_count = 0;
static pthread_mutex_t ctr_lock = PTHREAD_MUTEX_INITIALIZER;

/* ─── JSON helpers ──────────────────────────────────────────────────────── */
static const char *json_str(const char *json, const char *key, char *out, size_t olen) {
    char search[256];
    snprintf(search, sizeof(search), "\"%s\":", key);
    const char *p = strstr(json, search);
    if (!p) return NULL;
    p += strlen(search);
    while (*p == ' ') p++;
    if (*p != '"') return NULL;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i < olen - 1) {
        if (*p == '\\' && *(p+1)) { p++; }
        out[i++] = *p++;
    }
    out[i] = '\0';
    return out;
}

static int json_int(const char *json, const char *key, int def) {
    char search[256], buf[64];
    snprintf(search, sizeof(search), "\"%s\":", key);
    const char *p = strstr(json, search);
    if (!p) return def;
    p += strlen(search);
    while (*p == ' ') p++;
    size_t i = 0;
    while (*p && (*p >= '0' && *p <= '9') && i < sizeof(buf)-1)
        buf[i++] = *p++;
    buf[i] = '\0';
    return i > 0 ? atoi(buf) : def;
}

static int json_bool(const char *json, const char *key, int def) {
    char search[256];
    snprintf(search, sizeof(search), "\"%s\":", key);
    const char *p = strstr(json, search);
    if (!p) return def;
    p += strlen(search);
    while (*p == ' ') p++;
    if (strncmp(p, "true", 4) == 0) return 1;
    if (strncmp(p, "false", 5) == 0) return 0;
    return def;
}

/* ─── Host-to-Guest Path Translator ─────────────────────────────────────── */
static void map_host_path_to_guest(const char *host_path, char *guest_path, size_t out_len) {
    if (strncmp(host_path, "/Users/", 7) == 0) {
        const char *after_user = strchr(host_path + 7, '/');
        if (after_user) {
            snprintf(guest_path, out_len, "/workspace%s", after_user);
        } else {
            snprintf(guest_path, out_len, "/workspace");
        }
    } else if (strncmp(host_path, "/private/tmp", 12) == 0) {
        snprintf(guest_path, out_len, "/tmp_host%s", host_path + 12);
    } else if (strncmp(host_path, "/tmp", 4) == 0) {
        snprintf(guest_path, out_len, "/tmp_host%s", host_path + 4);
    } else {
        strncpy(guest_path, host_path, out_len - 1);
        guest_path[out_len - 1] = '\0';
    }
}

#define MAX_VOLUMES 32

typedef struct {
    char host[512];
    char guest[512];
    char container[512];
    char mode[16];
} VolumeMount;

static int parse_volumes(const char *json, VolumeMount *vols, int max_vols) {
    const char *p = strstr(json, "\"volumes\":");
    if (!p) return 0;
    p += strlen("\"volumes\":");
    while (*p == ' ') p++;
    if (*p != '[') return 0;
    p++;

    int count = 0;
    while (*p && *p != ']' && count < max_vols) {
        while (*p == ' ' || *p == ',' || *p == '\n' || *p == '\r' || *p == '\t') p++;
        if (*p == '{') {
            const char *obj_start = p;
            const char *obj_end = strchr(obj_start, '}');
            if (!obj_end) break;
            size_t obj_len = obj_end - obj_start + 1;
            char obj_buf[1024];
            if (obj_len >= sizeof(obj_buf)) obj_len = sizeof(obj_buf) - 1;
            strncpy(obj_buf, obj_start, obj_len);
            obj_buf[obj_len] = '\0';

            char host[512] = {0};
            char container[512] = {0};
            char mode[16] = "rw";

            json_str(obj_buf, "host", host, sizeof(host));
            json_str(obj_buf, "container", container, sizeof(container));
            json_str(obj_buf, "mode", mode, sizeof(mode));

            if (host[0] && container[0]) {
                strncpy(vols[count].host, host, sizeof(vols[count].host) - 1);
                strncpy(vols[count].container, container, sizeof(vols[count].container) - 1);
                strncpy(vols[count].mode, mode[0] ? mode : "rw", sizeof(vols[count].mode) - 1);
                map_host_path_to_guest(host, vols[count].guest, sizeof(vols[count].guest));
                count++;
            }
            p = obj_end + 1;
        } else {
            p++;
        }
    }
    return count;
}

#define MAX_ENV 128
#define MAX_ENV_LEN 1024

static int parse_env(const char *json, char env_vars[][MAX_ENV_LEN], int max_env) {
    const char *p = strstr(json, "\"env\":");
    if (!p) return 0;
    p += strlen("\"env\":");
    while (*p == ' ') p++;

    int count = 0;
    if (*p == '[') {
        p++;
        while (*p && *p != ']' && count < max_env) {
            while (*p == ' ' || *p == ',' || *p == '\n' || *p == '\r' || *p == '\t') p++;
            if (*p == '"') {
                p++;
                size_t i = 0;
                while (*p && *p != '"' && i < MAX_ENV_LEN - 1) {
                    if (*p == '\\' && *(p+1)) {
                        p++;
                        if (*p == 'n') env_vars[count][i++] = '\n';
                        else if (*p == 't') env_vars[count][i++] = '\t';
                        else if (*p == 'r') env_vars[count][i++] = '\r';
                        else if (*p == '"') env_vars[count][i++] = '"';
                        else if (*p == '\\') env_vars[count][i++] = '\\';
                        else env_vars[count][i++] = *p;
                        p++;
                    } else {
                        env_vars[count][i++] = *p++;
                    }
                }
                env_vars[count][i] = '\0';
                if (i > 0) count++;
                if (*p == '"') p++;
            } else {
                p++;
            }
        }
    } else if (*p == '{') {
        p++;
        while (*p && *p != '}' && count < max_env) {
            while (*p == ' ' || *p == ',' || *p == '\n' || *p == '\r' || *p == '\t') p++;
            if (*p == '"') {
                p++;
                char key[256] = {0};
                size_t ki = 0;
                while (*p && *p != '"' && ki < sizeof(key) - 1) {
                    if (*p == '\\' && *(p+1)) { p++; key[ki++] = *p++; }
                    else { key[ki++] = *p++; }
                }
                if (*p == '"') p++;
                while (*p == ' ' || *p == ':') p++;
                char val[768] = {0};
                if (*p == '"') {
                    p++;
                    size_t vi = 0;
                    while (*p && *p != '"' && vi < sizeof(val) - 1) {
                        if (*p == '\\' && *(p+1)) { p++; val[vi++] = *p++; }
                        else { val[vi++] = *p++; }
                    }
                    if (*p == '"') p++;
                } else {
                    size_t vi = 0;
                    while (*p && *p != ',' && *p != '}' && vi < sizeof(val) - 1) {
                        val[vi++] = *p++;
                    }
                }
                if (key[0]) {
                    snprintf(env_vars[count], MAX_ENV_LEN, "%s=%s", key, val);
                    count++;
                }
            } else {
                p++;
            }
        }
    }
    return count;
}

#define MAX_EXEC_ARGS 64
#define MAX_EXEC_ARG_LEN 512

static int parse_args(const char *json, char args[][MAX_EXEC_ARG_LEN], int max_args) {
    const char *p = strstr(json, "\"args\":");
    if (!p) return 0;
    p += strlen("\"args\":");
    while (*p == ' ') p++;
    if (*p != '[') return 0;
    p++;

    int count = 0;
    while (*p && *p != ']' && count < max_args) {
        while (*p == ' ' || *p == ',' || *p == '\n' || *p == '\r' || *p == '\t') p++;
        if (*p == '"') {
            p++;
            size_t i = 0;
            while (*p && *p != '"' && i < MAX_EXEC_ARG_LEN - 1) {
                if (*p == '\\' && *(p+1)) {
                    p++;
                    if (*p == 'n') args[count][i++] = '\n';
                    else if (*p == 't') args[count][i++] = '\t';
                    else if (*p == 'r') args[count][i++] = '\r';
                    else if (*p == '"') args[count][i++] = '"';
                    else if (*p == '\\') args[count][i++] = '\\';
                    else args[count][i++] = *p;
                    p++;
                } else {
                    args[count][i++] = *p++;
                }
            }
            args[count][i] = '\0';
            if (i > 0) count++;
            if (*p == '"') p++;
        } else {
            p++;
        }
    }
    return count;
}

/* ─── Kernel Module Loader (Direct Syscall) ─────────────────────────────── */
static int load_module(const char *path) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    int ret = syscall(SYS_finit_module, fd, "", 0);
    close(fd);
    return ret;
}

/* ─── dock data disk ────────────────────────────────────────────────────────
 * /dev/vda (attached by tnc-vz --disk) holds image layers, container
 * filesystems and the build cache, so they live on disk instead of RAM and
 * survive VM restarts. A brand-new disk (first 64 KiB all zero) is formatted;
 * a disk with a damaged filesystem is never formatted — dock then falls back
 * to tmpfs and the data stays recoverable.
 */
static int disk_is_blank(const char *dev) {
    int fd = open(dev, O_RDONLY);
    if (fd < 0) return 0;
    static char buf[65536];
    ssize_t n = read(fd, buf, sizeof(buf));
    close(fd);
    if (n != (ssize_t)sizeof(buf)) return 0;
    for (size_t i = 0; i < sizeof(buf); i++) if (buf[i]) return 0;
    return 1;
}

static void mount_dock_disk(void) {
    const char *dev = "/dev/vda", *dir = "/var/lib/tnc-dock";
    for (int i = 0; i < 20 && access(dev, F_OK) != 0; i++) usleep(50000);
    if (access(dev, F_OK) != 0) return;
    mkdir_p(dir, 0711);
    if (mount(dev, dir, "ext4", MS_NOATIME, NULL) == 0) {
        fprintf(stderr, "[init] dock disk mounted at %s\n", dir);
        return;
    }
    if (disk_is_blank(dev)) {
        fprintf(stderr, "[init] formatting new dock disk\n");
        if (system("mkfs.ext4 -q -F -L tnc-dock -m 0 -E lazy_itable_init=1,lazy_journal_init=1 /dev/vda") == 0 &&
            mount(dev, dir, "ext4", MS_NOATIME, NULL) == 0) {
            fprintf(stderr, "[init] dock disk mounted at %s\n", dir);
            return;
        }
    } else if (system("e2fsck -p /dev/vda >/dev/null 2>&1; true") == 0 &&
               mount(dev, dir, "ext4", MS_NOATIME, NULL) == 0) {
        fprintf(stderr, "[init] dock disk repaired and mounted at %s\n", dir);
        return;
    }
    fprintf(stderr, "[init] WARNING: dock disk could not be mounted; using RAM (tmpfs)\n");
}

/* ─── Internal DNS & Networking ─────────────────────────────────────────── */
static void get_eth0_ip(char *out, size_t out_len) {
    strncpy(out, "127.0.0.1", out_len - 1);
    out[out_len - 1] = '\0';
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return;
    struct ifreq ifr;
    memset(&ifr, 0, sizeof(ifr));
    strncpy(ifr.ifr_name, "eth0", IFNAMSIZ - 1);
    if (ioctl(fd, SIOCGIFADDR, &ifr) == 0) {
        struct sockaddr_in *sa = (struct sockaddr_in *)&ifr.ifr_addr;
        char *ip = inet_ntoa(sa->sin_addr);
        if (ip && ip[0]) {
            strncpy(out, ip, out_len - 1);
            out[out_len - 1] = '\0';
        }
    }
    close(fd);
}

static void register_dns(const char *name, int idx, char *ip_out, size_t ip_size) {
    if (!name || !name[0]) return;
    snprintf(ip_out, ip_size, "172.28.0.%d", (idx % 250) + 2);

    /* Bind IP alias on bridge tnc0, and loopback fallback */
    char cmd[256];
    snprintf(cmd, sizeof(cmd), "ifconfig tnc0:%d %s netmask 255.255.0.0 up 2>/dev/null", idx, ip_out);
    system(cmd);
    char lo_ip[64];
    snprintf(lo_ip, sizeof(lo_ip), "127.0.0.%d", (idx % 250) + 2);
    snprintf(cmd, sizeof(cmd), "ifconfig lo:%d %s netmask 255.0.0.0 up 2>/dev/null", idx, lo_ip);
    system(cmd);

    /* Append to /etc/hosts */
    FILE *f = fopen("/etc/hosts", "a");
    if (f) {
        fprintf(f, "%s %s\n", ip_out, name);
        fprintf(f, "%s %s\n", lo_ip, name);
        fclose(f);
    }
    fprintf(stderr, "[dns] Registered %s -> %s (%s)\n", name, ip_out, lo_ip);
}

static void unregister_dns(const char *name) {
    if (!name || !name[0]) return;
    FILE *f = fopen("/etc/hosts", "r");
    if (!f) return;
    char lines[128][256];
    int count = 0;
    char line[256];
    while (fgets(line, sizeof(line), f) && count < 128) {
        if (!strstr(line, name)) {
            strncpy(lines[count++], line, sizeof(lines[0]) - 1);
        }
    }
    fclose(f);
    f = fopen("/etc/hosts", "w");
    if (f) {
        for (int i = 0; i < count; i++) {
            fputs(lines[i], f);
        }
        fclose(f);
    }
}

/* ─── State Persistence ─────────────────────────────────────────────────── */
static const char *get_state_dir(void) {
    static char s_dir[512] = {0};
    if (s_dir[0]) return s_dir;
    struct stat st;
    if (stat(WORKSPACE_MOUNT, &st) == 0 && S_ISDIR(st.st_mode)) {
        snprintf(s_dir, sizeof(s_dir), "%s/.tnc/state", WORKSPACE_MOUNT);
    } else {
        snprintf(s_dir, sizeof(s_dir), "/run/tnc/state");
    }
    mkdir_p(s_dir, 0755);
    return s_dir;
}

static void get_log_path(const char *id, char *out, size_t out_len) {
    struct stat st;
    if (stat(WORKSPACE_MOUNT, &st) == 0 && S_ISDIR(st.st_mode)) {
        char sdir[512];
        snprintf(sdir, sizeof(sdir), "%s/.tnc/sandboxes/%s", WORKSPACE_MOUNT, id);
        mkdir_p(sdir, 0755);
        snprintf(out, out_len, "%s/output.log", sdir);
    } else {
        mkdir_p(LOG_DIR, 0755);
        snprintf(out, out_len, "%s/%s.log", LOG_DIR, id);
    }
}

static void save_state(const char *id, pid_t pid, const char *bundle, const char *ip) {
    const char *sdir = get_state_dir();
    mkdir(sdir, 0755);
    char path[512];
    snprintf(path, sizeof(path), "%s/%s.json", sdir, id);
    FILE *f = fopen(path, "w");
    if (f) {
        fprintf(f, "{\"id\":\"%s\",\"pid\":%d,\"bundle\":\"%s\",\"ip\":\"%s\",\"running\":true}\n",
                id, (int)pid, bundle, ip ? ip : "");
        fclose(f);
    }
}

static void remove_state(const char *id) {
    const char *sdir = get_state_dir();
    char path[512];
    snprintf(path, sizeof(path), "%s/%s.json", sdir, id);
    unlink(path);
}

static Container *find_container(const char *id) {
    for (int i = 0; i < container_count; i++)
        if (strcmp(containers[i].id, id) == 0)
            return &containers[i];
    return NULL;
}

static Container *alloc_container(const char *id) {
    if (container_count >= MAX_CONTAINERS) return NULL;
    Container *c = &containers[container_count++];
    strncpy(c->id, id, sizeof(c->id) - 1);
    c->pid     = 0;
    c->running = 0;
    c->bundle[0] = '\0';
    c->ip[0]     = '\0';
    return c;
}

static void recover_state(void) {
    const char *sdir = get_state_dir();
    DIR *d = opendir(sdir);
    if (!d) return;
    struct dirent *ent;
    while ((ent = readdir(d))) {
        if (ent->d_name[0] == '.') continue;
        if (!strstr(ent->d_name, ".json")) continue;
        char filepath[512];
        snprintf(filepath, sizeof(filepath), "%s/%s", sdir, ent->d_name);
        FILE *f = fopen(filepath, "r");
        if (f) {
            char buf[512];
            if (fgets(buf, sizeof(buf), f)) {
                char id[128] = {0}, bundle[512] = {0}, ip[64] = {0};
                int pid = json_int(buf, "pid", 0);
                json_str(buf, "id", id, sizeof(id));
                json_str(buf, "bundle", bundle, sizeof(bundle));
                json_str(buf, "ip", ip, sizeof(ip));
                if (pid > 0 && kill(pid, 0) == 0) {
                    Container *c = alloc_container(id);
                    if (c) {
                        c->pid = pid;
                        c->running = 1;
                        strncpy(c->bundle, bundle, sizeof(c->bundle)-1);
                        strncpy(c->ip, ip, sizeof(c->ip)-1);
                        fprintf(stderr, "[init] Recovered running container '%s' (PID %d, IP %s)\n", id, pid, ip);
                    }
                } else {
                    unlink(filepath);
                }
            }
            fclose(f);
        }
    }
    closedir(d);
}

/* ─── OverlayFS Setup ───────────────────────────────────────────────────── */
static int setup_overlayfs(const char *id, const char *lowerdir, char *merged_out, size_t merged_size) {
    char dir[512], upper[512], work[512], merged[512], opts[2048];
    snprintf(dir,    sizeof(dir),    "%s/%s", OVERLAY_BASE_DIR, id);
    snprintf(upper,  sizeof(upper),  "%s/upper", dir);
    snprintf(work,   sizeof(work),   "%s/work",  dir);
    snprintf(merged, sizeof(merged), "%s/merged", dir);

    mkdir_p(OVERLAY_BASE_DIR, 0755);
    mkdir_p(dir,    0755);
    mkdir_p(upper,  0755);
    mkdir_p(work,   0755);
    mkdir_p(merged, 0755);

    snprintf(opts, sizeof(opts), "lowerdir=%s,upperdir=%s,workdir=%s", lowerdir, upper, work);
    if (mount("overlay", merged, "overlay", 0, opts) != 0) {
        fprintf(stderr, "[init] overlay mount fallback to rootfs (%s): %s\n", lowerdir, strerror(errno));
        strncpy(merged_out, lowerdir, merged_size - 1);
        merged_out[merged_size - 1] = '\0';
        return -1;
    }

    fprintf(stderr, "[init] OverlayFS active for '%s' -> %s\n", id, merged);
    strncpy(merged_out, merged, merged_size - 1);
    merged_out[merged_size - 1] = '\0';
    return 0;
}

/* ─── Mount essential filesystems ──────────────────────────────────────── */
static void mount_essential(void) {
    mount("proc",     "/proc",     "proc",     MS_NOSUID|MS_NOEXEC|MS_NODEV, NULL);
    mount("sysfs",    "/sys",      "sysfs",    MS_NOSUID|MS_NOEXEC|MS_NODEV, NULL);
    mount("devtmpfs", "/dev",      "devtmpfs", MS_NOSUID|MS_STRICTATIME,     "mode=0755");
    mount("devpts",   "/dev/pts",  "devpts",   MS_NOSUID|MS_NOEXEC,          "gid=5,mode=0620");
    mount("tmpfs",    "/dev/shm",  "tmpfs",    MS_NOSUID|MS_NODEV,           "mode=1777");
    mount("tmpfs",    "/run",      "tmpfs",    MS_NOSUID|MS_NODEV,           "mode=0755");

    mkdir_p("/sys/fs/cgroup", 0755);
    mount("cgroup2", "/sys/fs/cgroup", "cgroup2", 0, NULL);

    mkdir_p("/run/tnc", 0755);
    mkdir_p(OCI_BUNDLES_DIR,  0755);
    mkdir_p(OVERLAY_BASE_DIR, 0755);
    mkdir_p(LOG_DIR,          0755);

    /* Install busybox symlinks */
    system("/bin/busybox --install -s /bin 2>/dev/null");

    /* Load kernel modules */
    load_module("/lib/modules/vsock.ko");
    load_module("/lib/modules/vmw_vsock_virtio_transport_common.ko");
    load_module("/lib/modules/vmw_vsock_virtio_transport.ko");
    load_module("/lib/modules/overlay.ko");
    load_module("/lib/modules/veth.ko");
    load_module("/lib/modules/bridge.ko");
    load_module("/lib/modules/tun.ko");
    load_module("/lib/modules/af_packet.ko");
    load_module("/lib/modules/failover.ko");
    load_module("/lib/modules/net_failover.ko");
    load_module("/lib/modules/virtio_net.ko");

    /* dock runtime: extra modules (netfilter/NAT) listed in dependency order */
    FILE *ml = fopen("/etc/tnc/modules.load", "r");
    if (ml) {
        char line[512];
        while (fgets(line, sizeof(line), ml)) {
            line[strcspn(line, "\r\n")] = '\0';
            if (line[0] && line[0] != '#') load_module(line);
        }
        fclose(ml);
    }
    FILE *fwd = fopen("/proc/sys/net/ipv4/ip_forward", "w");
    if (fwd) { fputs("1\n", fwd); fclose(fwd); }
    mkdir_p("/run/netns", 0755);
    mount_dock_disk();

    /* Default hosts and resolv.conf */
    FILE *hf = fopen("/etc/hosts", "w");
    if (hf) {
        fprintf(hf, "127.0.0.1 localhost\n::1 localhost\n");
        fclose(hf);
    }
    FILE *rf = fopen("/etc/resolv.conf", "w");
    if (rf) {
        fprintf(rf, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
        fclose(rf);
    }

    /* Bring up loopback and eth0 DHCP */
    system("ifconfig lo 127.0.0.1 netmask 255.0.0.0 up 2>/dev/null || ip link set lo up 2>/dev/null");
    system("ifconfig eth0 up 2>/dev/null || ip link set eth0 up 2>/dev/null");
    system("udhcpc -i eth0 -q -b -s /usr/share/udhcpc/default.script 2>/dev/null &");

    /* Bring up virtual bridge tnc0 for inter-container networking */
    system("brctl addbr tnc0 2>/dev/null || ip link add name tnc0 type bridge 2>/dev/null");
    system("ifconfig tnc0 172.28.0.1 netmask 255.255.0.0 up 2>/dev/null || (ip addr add 172.28.0.1/16 dev tnc0 2>/dev/null && ip link set tnc0 up 2>/dev/null)");

    /* Mount VirtioFS workspace */
    mkdir(WORKSPACE_MOUNT, 0755);
    if (mount(VIRTIOFS_TAG, WORKSPACE_MOUNT, "virtiofs", 0, NULL) != 0) {
        fprintf(stderr, "[init] VirtioFS mount failed: %s\n", strerror(errno));
    } else {
        fprintf(stderr, "[init] VirtioFS mounted: %s -> %s\n", VIRTIOFS_TAG, WORKSPACE_MOUNT);
    }

    /* Mount VirtioFS /tmp_host */
    mkdir("/tmp_host", 0777);
    if (mount("tnc_tmp", "/tmp_host", "virtiofs", 0, NULL) != 0) {
        fprintf(stderr, "[init] VirtioFS tmp mount failed: %s\n", strerror(errno));
    } else {
        fprintf(stderr, "[init] VirtioFS mounted: tnc_tmp -> /tmp_host\n");
    }

    recover_state();
}

static void print_json_string(FILE *f, const char *s) {
    fputc('"', f);
    while (*s) {
        if (*s == '"') fputs("\\\"", f);
        else if (*s == '\\') fputs("\\\\", f);
        else if (*s == '\n') fputs("\\n", f);
        else if (*s == '\r') fputs("\\r", f);
        else if (*s == '\t') fputs("\\t", f);
        else fputc(*s, f);
        s++;
    }
    fputc('"', f);
}

/* ─── OCI bundle generation ─────────────────────────────────────────────── */
static int write_oci_config(const char *bundle_dir, const char *rootfs_dir,
                             const char **exec_argv, int argc,
                             char env_vars[][MAX_ENV_LEN], int env_count,
                             const char *work_dir, int mount_ws, int isolate_net,
                             const VolumeMount *vols, int vol_count) {
    char config_path[512];
    snprintf(config_path, sizeof(config_path), "%s/config.json", bundle_dir);

    FILE *f = fopen(config_path, "w");
    if (!f) return -1;

    fprintf(f, "{\n");
    fprintf(f, "  \"ociVersion\": \"1.0.2\",\n");
    fprintf(f, "  \"process\": {\n");
    fprintf(f, "    \"terminal\": false,\n");
    fprintf(f, "    \"user\": {\"uid\": 0, \"gid\": 0},\n");
    fprintf(f, "    \"args\": [");
    for (int i = 0; i < argc; i++) {
        print_json_string(f, exec_argv[i]);
        if (i < argc - 1) fprintf(f, ", ");
    }
    fprintf(f, "],\n");
    fprintf(f, "    \"env\": [\n");
    int has_path = 0, has_term = 0, has_home = 0;
    for (int i = 0; i < env_count; i++) {
        if (strncmp(env_vars[i], "PATH=", 5) == 0) has_path = 1;
        if (strncmp(env_vars[i], "TERM=", 5) == 0) has_term = 1;
        if (strncmp(env_vars[i], "HOME=", 5) == 0) has_home = 1;
        fprintf(f, "      ");
        print_json_string(f, env_vars[i]);
        if (i < env_count - 1 || !has_path || !has_term || !has_home) fprintf(f, ",\n");
        else fprintf(f, "\n");
    }
    if (!has_path) {
        fprintf(f, "      \"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\"");
        if (!has_term || !has_home) fprintf(f, ",\n"); else fprintf(f, "\n");
    }
    if (!has_term) {
        fprintf(f, "      \"TERM=xterm-256color\"");
        if (!has_home) fprintf(f, ",\n"); else fprintf(f, "\n");
    }
    if (!has_home) {
        fprintf(f, "      \"HOME=/root\"\n");
    }
    fprintf(f, "    ],\n");
    fprintf(f, "    \"cwd\": \"%s\",\n", (work_dir && work_dir[0]) ? work_dir : "/");
    fprintf(f, "    \"capabilities\": {\n");
    const char *caps = "\"CAP_CHOWN\",\"CAP_DAC_OVERRIDE\",\"CAP_FSETID\",\"CAP_FOWNER\","
                       "\"CAP_MKNOD\",\"CAP_NET_RAW\",\"CAP_SETGID\",\"CAP_SETUID\","
                       "\"CAP_SETFCAP\",\"CAP_SETPCAP\",\"CAP_NET_BIND_SERVICE\",\"CAP_SYS_CHROOT\","
                       "\"CAP_KILL\",\"CAP_AUDIT_WRITE\",\"CAP_SYS_PTRACE\",\"CAP_DAC_READ_SEARCH\","
                       "\"CAP_IPC_LOCK\",\"CAP_SYS_RESOURCE\"";
    fprintf(f, "      \"bounding\": [%s],\n", caps);
    fprintf(f, "      \"effective\": [%s],\n", caps);
    fprintf(f, "      \"permitted\": [%s],\n", caps);
    fprintf(f, "      \"inheritable\": [%s]\n", caps);
    fprintf(f, "    },\n");
    fprintf(f, "    \"rlimits\": [\n");
    fprintf(f, "      {\"type\": \"RLIMIT_NOFILE\", \"hard\": 65536, \"soft\": 65536}\n");
    fprintf(f, "    ]\n");
    fprintf(f, "  },\n");
    fprintf(f, "  \"root\": {\"path\": \"%s\", \"readonly\": false},\n", rootfs_dir);
    fprintf(f, "  \"mounts\": [\n");
    fprintf(f, "    {\"destination\": \"/proc\", \"type\": \"proc\", \"source\": \"proc\"},\n");
    fprintf(f, "    {\"destination\": \"/dev\",  \"type\": \"tmpfs\", \"source\": \"tmpfs\", \"options\": [\"nosuid\", \"strictatime\", \"mode=755\", \"size=65536k\"]},\n");
    fprintf(f, "    {\"destination\": \"/dev/pts\", \"type\": \"devpts\", \"source\": \"devpts\", \"options\": [\"nosuid\", \"noexec\", \"newinstance\", \"ptmxmode=0666\", \"mode=0620\", \"gid=5\"]},\n");
    fprintf(f, "    {\"destination\": \"/dev/shm\", \"type\": \"tmpfs\", \"source\": \"shm\", \"options\": [\"nosuid\", \"noexec\", \"nodev\", \"mode=1777\", \"size=67108864\"]},\n");
    fprintf(f, "    {\"destination\": \"/dev/mqueue\", \"type\": \"mqueue\", \"source\": \"mqueue\", \"options\": [\"nosuid\", \"noexec\", \"nodev\"]},\n");
    fprintf(f, "    {\"destination\": \"/sys\",  \"type\": \"sysfs\", \"source\": \"sysfs\", \"options\": [\"nosuid\", \"noexec\", \"nodev\", \"ro\"]},\n");
    fprintf(f, "    {\"destination\": \"/etc/hosts\", \"type\": \"bind\", \"source\": \"/etc/hosts\", \"options\": [\"rbind\", \"ro\"]},\n");
    fprintf(f, "    {\"destination\": \"/etc/resolv.conf\", \"type\": \"bind\", \"source\": \"/etc/resolv.conf\", \"options\": [\"rbind\", \"ro\"]}");
    if (mount_ws) {
        fprintf(f, ",\n    {\"destination\": \"/workspace\", \"type\": \"bind\", \"source\": \"%s\", \"options\": [\"rbind\", \"rw\"]}", WORKSPACE_MOUNT);
    }
    for (int i = 0; i < vol_count; i++) {
        const char *opt = (strcmp(vols[i].mode, "ro") == 0) ? "ro" : "rw";
        fprintf(f, ",\n    {\"destination\": \"%s\", \"type\": \"bind\", \"source\": \"%s\", \"options\": [\"rbind\", \"%s\"]}",
                vols[i].container, vols[i].guest, opt);
    }
    fprintf(f, "\n  ],\n");
    fprintf(f, "  \"linux\": {\n");
    fprintf(f, "    \"namespaces\": [\n");
    fprintf(f, "      {\"type\": \"pid\"},\n");
    fprintf(f, "      {\"type\": \"mount\"},\n");
    fprintf(f, "      {\"type\": \"ipc\"},\n");
    if (isolate_net) {
        fprintf(f, "      {\"type\": \"uts\"},\n");
        fprintf(f, "      {\"type\": \"network\"}\n");
    } else {
        fprintf(f, "      {\"type\": \"uts\"}\n");
    }
    fprintf(f, "    ]\n");
    fprintf(f, "  }\n");
    fprintf(f, "}\n");

    fclose(f);
    return 0;
}

/* ─── Reap zombie children ─────────────────────────────────────────────── */
static void reap_children(void) {
    int status;
    pid_t pid;
    while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
        pthread_mutex_lock(&ctr_lock);
        for (int i = 0; i < container_count; i++) {
            if (containers[i].pid == pid) {
                containers[i].running = 0;
                fprintf(stderr, "[init] container '%s' exited\n", containers[i].id);
                remove_state(containers[i].id);
            }
        }
        pthread_mutex_unlock(&ctr_lock);
    }
}

static void sigchld_handler(int sig) {
    (void)sig;
    reap_children();
}

/* ─── CMD: run ─────────────────────────────────────────────────────────── */
static void cmd_run(int sock_fd, const char *json) {
    char id[128]       = {0};
    char name[128]     = {0};
    char rootfs[512]   = {0};
    char workdir[256]  = "/workspace";

    json_str(json, "id",     id,     sizeof(id));
    json_str(json, "name",   name,   sizeof(name));
    json_str(json, "rootfs", rootfs, sizeof(rootfs));
    json_str(json, "workdir",workdir,sizeof(workdir));

    if (!id[0] || !rootfs[0]) {
        const char *err = "{\"ok\":false,\"error\":\"missing id or rootfs\"}\n";
        write(sock_fd, err, strlen(err));
        return;
    }

    /* Build OCI bundle directory */
    char bundle_dir[512];
    snprintf(bundle_dir, sizeof(bundle_dir), "%s/%s", OCI_BUNDLES_DIR, id);
    mkdir_p(bundle_dir, 0755);

    /* Parse exec argv */
    char parsed_args[MAX_EXEC_ARGS][MAX_EXEC_ARG_LEN];
    int parsed_args_count = parse_args(json, parsed_args, MAX_EXEC_ARGS);

    const char *argv_ptrs[MAX_EXEC_ARGS + 3];
    int exec_argc = 0;

    char exec_cmd[1024] = {0};
    json_str(json, "exec", exec_cmd, sizeof(exec_cmd));

    if (parsed_args_count > 0) {
        for (int i = 0; i < parsed_args_count; i++) {
            argv_ptrs[i] = parsed_args[i];
        }
        exec_argc = parsed_args_count;
    } else if (exec_cmd[0]) {
        argv_ptrs[0] = "/bin/sh";
        argv_ptrs[1] = "-c";
        argv_ptrs[2] = exec_cmd;
        exec_argc = 3;
    } else {
        argv_ptrs[0] = "/bin/sh";
        exec_argc = 1;
    }

    /* Parse env vars */
    char env_vars[MAX_ENV][MAX_ENV_LEN];
    int env_count = parse_env(json, env_vars, MAX_ENV);

    /* Map macOS host rootfs path to MicroVM VirtioFS path */
    char guest_rootfs[512];
    map_host_path_to_guest(rootfs, guest_rootfs, sizeof(guest_rootfs));

    /* 1. Setup OverlayFS for zero-copy layer sharing */
    char active_rootfs[512];
    setup_overlayfs(id, guest_rootfs, active_rootfs, sizeof(active_rootfs));

    /* Parse volumes */
    VolumeMount volumes[MAX_VOLUMES];
    int volume_count = parse_volumes(json, volumes, MAX_VOLUMES);

    for (int i = 0; i < volume_count; i++) {
        mkdir_p(volumes[i].guest, 0755);
        char target_vol[512];
        snprintf(target_vol, sizeof(target_vol), "%s%s", active_rootfs, volumes[i].container);
        mkdir_p(target_vol, 0755);
        fprintf(stderr, "[init] Volume %d: host=%s guest=%s -> container=%s (%s)\n",
                i, volumes[i].host, volumes[i].guest, volumes[i].container, volumes[i].mode);
    }

    /* Prepare bind mount targets in rootfs */
    int mount_ws = json_bool(json, "mount_workspace", 0);
    char target_etc[512], target_hosts[512], target_resolv[512];
    snprintf(target_etc,    sizeof(target_etc),    "%s/etc", active_rootfs);
    snprintf(target_hosts,  sizeof(target_hosts),  "%s/etc/hosts", active_rootfs);
    snprintf(target_resolv, sizeof(target_resolv), "%s/etc/resolv.conf", active_rootfs);

    mkdir_p(target_etc, 0755);
    int hfd = open(target_hosts, O_WRONLY|O_CREAT, 0644); if (hfd >= 0) close(hfd);
    int rfd = open(target_resolv, O_WRONLY|O_CREAT, 0644); if (rfd >= 0) close(rfd);

    if (workdir[0] == '/' && strcmp(workdir, "/") != 0 && strcmp(workdir, "/workspace") != 0) {
        char target_work[512];
        snprintf(target_work, sizeof(target_work), "%s%s", active_rootfs, workdir);
        mkdir_p(target_work, 0777);
    }

    if (mount_ws) {
        char target_ws[512];
        snprintf(target_ws, sizeof(target_ws), "%s/workspace", active_rootfs);
        mkdir_p(target_ws, 0755);
    }

    /* 2. Register container internal DNS */
    char assigned_ip[64] = "127.0.0.1";
    register_dns(id, container_count, assigned_ip, sizeof(assigned_ip));
    if (name[0] && strcmp(name, id) != 0) {
        register_dns(name, container_count, assigned_ip, sizeof(assigned_ip));
    }

    /* 3. Write OCI config.json */
    int isolate_net = json_bool(json, "isolate_network", 0);
    write_oci_config(bundle_dir, active_rootfs, argv_ptrs, exec_argc, env_vars, env_count, workdir, mount_ws, isolate_net, volumes, volume_count);

    /* 4. Exec crun */
    pid_t pid = fork();
    if (pid == 0) {
        char log_path[512];
        get_log_path(id, log_path, sizeof(log_path));
        int logfd = open(log_path, O_WRONLY|O_CREAT|O_APPEND, 0644);
        if (logfd >= 0) {
            dup2(logfd, STDOUT_FILENO);
            dup2(logfd, STDERR_FILENO);
        }

        execl(CRUN_PATH, "crun", "--cgroup-manager=disabled", "run", "--no-pivot", "--bundle", bundle_dir, id, NULL);
        execl(CRUN_PATH, "crun", "run", "--no-pivot", "--bundle", bundle_dir, id, NULL);
        execl("/bin/crun", "crun", "--cgroup-manager=disabled", "run", "--no-pivot", "--bundle", bundle_dir, id, NULL);
        execlp("crun", "crun", "--cgroup-manager=disabled", "run", "--no-pivot", "--bundle", bundle_dir, id, NULL);
        fprintf(stderr, "[init] crun exec failed: %s\n", strerror(errno));
        exit(1);
    }

    pthread_mutex_lock(&ctr_lock);
    Container *c = find_container(id);
    if (!c) c = alloc_container(id);
    if (c) {
        c->pid = pid;
        c->running = 1;
        strncpy(c->bundle, bundle_dir, sizeof(c->bundle)-1);
        strncpy(c->ip, assigned_ip, sizeof(c->ip)-1);
        strncpy(c->rootfs, guest_rootfs, sizeof(c->rootfs)-1);
    }
    pthread_mutex_unlock(&ctr_lock);

    /* 5. Save state to disk for crash recovery */
    save_state(id, pid, bundle_dir, assigned_ip);

    char eth0_ip[64] = {0};
    get_eth0_ip(eth0_ip, sizeof(eth0_ip));

    char resp[512];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"id\":\"%s\",\"pid\":%d,\"ip\":\"%s\",\"vm_ip\":\"%s\"}\n",
             id, (int)pid, assigned_ip, eth0_ip);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: stop ────────────────────────────────────────────────────────── */
static void cmd_stop(int sock_fd, const char *json) {
    char id[128] = {0};
    json_str(json, "id", id, sizeof(id));
    if (!id[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id\"}\n", 35);
        return;
    }

    char kill_cmd[512];
    snprintf(kill_cmd, sizeof(kill_cmd), "%s kill %s SIGTERM 2>/dev/null", CRUN_PATH, id);
    system(kill_cmd);
    usleep(300000);

    snprintf(kill_cmd, sizeof(kill_cmd), "%s delete --force %s 2>/dev/null", CRUN_PATH, id);
    system(kill_cmd);

    /* Unmount OverlayFS cleanly and cleanup */
    char merged[512], upper[512], work[512], overlay_dir[512];
    snprintf(overlay_dir, sizeof(overlay_dir), "%s/%s", OVERLAY_BASE_DIR, id);
    snprintf(merged, sizeof(merged), "%s/merged", overlay_dir);
    snprintf(upper,  sizeof(upper),  "%s/upper",  overlay_dir);
    snprintf(work,   sizeof(work),   "%s/work",   overlay_dir);
    umount2(merged, MNT_DETACH);

    char rm_cmd[512];
    snprintf(rm_cmd, sizeof(rm_cmd), "rm -rf %s 2>/dev/null", overlay_dir);
    system(rm_cmd);

    unregister_dns(id);

    pthread_mutex_lock(&ctr_lock);
    Container *c = find_container(id);
    if (c) { c->running = 0; c->pid = 0; }
    pthread_mutex_unlock(&ctr_lock);

    remove_state(id);

    char resp[256];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"id\":\"%s\"}\n", id);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: commit (commit OverlayFS upper layer into image/workdir rootfs) ── */
static void cmd_commit(int sock_fd, const char *json) {
    char id[128] = {0};
    json_str(json, "id", id, sizeof(id));
    if (!id[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id\"}\n", 35);
        return;
    }

    pthread_mutex_lock(&ctr_lock);
    Container *c = find_container(id);
    char rootfs_copy[512] = {0};
    if (c && c->rootfs[0]) {
        strncpy(rootfs_copy, c->rootfs, sizeof(rootfs_copy)-1);
    }
    pthread_mutex_unlock(&ctr_lock);

    if (!rootfs_copy[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"container rootfs not found\"}\n", 50);
        return;
    }

    char upper_dir[512];
    snprintf(upper_dir, sizeof(upper_dir), "%s/%s/upper", OVERLAY_BASE_DIR, id);

    char commit_cmd[1200];
    snprintf(commit_cmd, sizeof(commit_cmd), "cp -a %s/. %s/ 2>/dev/null", upper_dir, rootfs_copy);
    int res = system(commit_cmd);

    char resp[128];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"status\":%d}\n", res);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: ps ──────────────────────────────────────────────────────────── */
static void cmd_ps(int sock_fd) {
    reap_children();

    char buf[8192];
    int len = 0;
    len += snprintf(buf + len, sizeof(buf) - len, "{\"ok\":true,\"containers\":[");

    pthread_mutex_lock(&ctr_lock);
    int first = 1;
    for (int i = 0; i < container_count; i++) {
        if (!containers[i].running) continue;
        if (!first) len += snprintf(buf + len, sizeof(buf) - len, ",");
        len += snprintf(buf + len, sizeof(buf) - len,
                        "{\"id\":\"%s\",\"pid\":%d,\"ip\":\"%s\",\"running\":true}",
                        containers[i].id, containers[i].pid, containers[i].ip);
        first = 0;
    }
    pthread_mutex_unlock(&ctr_lock);

    len += snprintf(buf + len, sizeof(buf) - len, "]}\n");
    write(sock_fd, buf, len);
}

/* ─── CMD: exec ────────────────────────────────────────────────────────── */
static void cmd_exec(int sock_fd, const char *json) {
    char id[128] = {0};
    char exec_cmd[1024] = {0};
    json_str(json, "id",   id,       sizeof(id));
    json_str(json, "exec", exec_cmd, sizeof(exec_cmd));

    if (!id[0] || !exec_cmd[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id or exec\"}\n", 40);
        return;
    }

    char crun_cmd[2048];
    snprintf(crun_cmd, sizeof(crun_cmd), "%s --cgroup-manager=disabled exec %s %s 2>&1", CRUN_PATH, id, exec_cmd);
    FILE *fp = popen(crun_cmd, "r");
    if (!fp) {
        write(sock_fd, "{\"ok\":false,\"error\":\"popen failed\"}\n", 36);
        return;
    }

    char output[4096] = {0};
    size_t n = fread(output, 1, sizeof(output)-1, fp);
    pclose(fp);

    char esc[8192];
    int ei = 0;
    for (size_t i = 0; i < n && ei < (int)sizeof(esc)-2; i++) {
        if (output[i] == '"')  { esc[ei++] = '\\'; esc[ei++] = '"'; }
        else if (output[i] == '\n') { esc[ei++] = '\\'; esc[ei++] = 'n'; }
        else esc[ei++] = output[i];
    }
    esc[ei] = '\0';

    char resp[9000];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"output\":\"%s\"}\n", esc);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: exec_stream (Interactive Duplex TTY) ────────────────────────── */
static void cmd_exec_stream(int sock_fd, const char *json) {
    char id[128] = {0};
    char exec_cmd[1024] = {0};
    int tty = json_bool(json, "tty", 0);
    json_str(json, "id",   id,       sizeof(id));
    json_str(json, "exec", exec_cmd, sizeof(exec_cmd));

    if (!id[0] || !exec_cmd[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id or exec\"}\n", 40);
        return;
    }

    // Acknowledge stream start
    const char *ack = "{\"ok\":true,\"stream\":true}\n";
    write(sock_fd, ack, strlen(ack));

    pid_t pid = fork();
    if (pid < 0) {
        return;
    }

    if (pid == 0) {
        dup2(sock_fd, STDIN_FILENO);
        dup2(sock_fd, STDOUT_FILENO);
        dup2(sock_fd, STDERR_FILENO);

        if (tty) {
            execl(CRUN_PATH, "crun", "--cgroup-manager=disabled", "exec", "-t", id, "/bin/sh", "-c", exec_cmd, NULL);
            execlp("crun", "crun", "--cgroup-manager=disabled", "exec", "-t", id, "/bin/sh", "-c", exec_cmd, NULL);
        } else {
            execl(CRUN_PATH, "crun", "--cgroup-manager=disabled", "exec", "-i", id, "/bin/sh", "-c", exec_cmd, NULL);
            execlp("crun", "crun", "--cgroup-manager=disabled", "exec", "-i", id, "/bin/sh", "-c", exec_cmd, NULL);
        }
        _exit(127);
    }

    int status;
    waitpid(pid, &status, 0);
}

/* ─── CMD: top ─────────────────────────────────────────────────────────── */
static void cmd_top(int sock_fd, const char *json) {
    char id[128] = {0};
    json_str(json, "id", id, sizeof(id));
    if (!id[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id\"}\n", 35);
        return;
    }
    char crun_cmd[512];
    snprintf(crun_cmd, sizeof(crun_cmd), "%s --cgroup-manager=disabled exec %s ps -ef 2>&1", CRUN_PATH, id);
    FILE *fp = popen(crun_cmd, "r");
    if (!fp) {
        write(sock_fd, "{\"ok\":false,\"error\":\"popen failed\"}\n", 36);
        return;
    }
    char output[4096] = {0};
    size_t n = fread(output, 1, sizeof(output)-1, fp);
    pclose(fp);

    char esc[8192];
    int ei = 0;
    for (size_t i = 0; i < n && ei < (int)sizeof(esc)-2; i++) {
        if (output[i] == '"')  { esc[ei++] = '\\'; esc[ei++] = '"'; }
        else if (output[i] == '\n') { esc[ei++] = '\\'; esc[ei++] = 'n'; }
        else esc[ei++] = output[i];
    }
    esc[ei] = '\0';

    char resp[9000];
    snprintf(resp, sizeof(resp), "{\"ok\":true,\"output\":\"%s\"}\n", esc);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: stats ───────────────────────────────────────────────────────── */
static void cmd_stats(int sock_fd, const char *json) {
    char id[128] = {0};
    json_str(json, "id", id, sizeof(id));
    if (!id[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing id\"}\n", 35);
        return;
    }

    pthread_mutex_lock(&ctr_lock);
    Container *c = find_container(id);
    pid_t pid = c ? c->pid : 0;
    int running = c ? c->running : 0;
    pthread_mutex_unlock(&ctr_lock);

    if (!c || !running || pid <= 0) {
        write(sock_fd, "{\"ok\":false,\"error\":\"container not running\"}\n", 44);
        return;
    }

    unsigned long rss_kb = 0;
    unsigned long utime = 0, stime = 0;
    char path[256];
    snprintf(path, sizeof(path), "/proc/%d/statm", pid);
    FILE *fp = fopen(path, "r");
    if (fp) {
        unsigned long size, resident;
        if (fscanf(fp, "%lu %lu", &size, &resident) == 2) {
            rss_kb = resident * 4; // 4KB page size
        }
        fclose(fp);
    }
    snprintf(path, sizeof(path), "/proc/%d/stat", pid);
    fp = fopen(path, "r");
    if (fp) {
        char buf[1024];
        if (fgets(buf, sizeof(buf), fp)) {
            char *p = strrchr(buf, ')');
            if (p) {
                unsigned long dummy;
                char dummy_c;
                sscanf(p + 2, "%c %ld %ld %ld %ld %ld %lu %lu %lu %lu %lu %lu %lu",
                       &dummy_c, &dummy, &dummy, &dummy, &dummy, &dummy,
                       &dummy, &dummy, &dummy, &dummy, &dummy,
                       &utime, &stime);
            }
        }
        fclose(fp);
    }

    char resp[512];
    snprintf(resp, sizeof(resp),
             "{\"ok\":true,\"id\":\"%s\",\"pid\":%d,\"mem_rss_kb\":%lu,\"cpu_ticks\":%lu}\n",
             id, (int)pid, rss_kb, utime + stime);
    write(sock_fd, resp, strlen(resp));
}

/* ─── CMD: logs ────────────────────────────────────────────────────────── */
static void cmd_logs(int sock_fd, const char *json) {
    char id[128] = {0};
    json_str(json, "id", id, sizeof(id));
    int tail = json_int(json, "tail", 50);

    char log_path[512];
    get_log_path(id, log_path, sizeof(log_path));

    char tail_cmd[600];
    snprintf(tail_cmd, sizeof(tail_cmd), "tail -n %d %s 2>/dev/null", tail, log_path);
    FILE *fp = popen(tail_cmd, "r");
    if (!fp) {
        write(sock_fd, "{\"ok\":false,\"lines\":[]}\n", 24);
        return;
    }

    write(sock_fd, "{\"ok\":true,\"lines\":[", 20);
    char line[1024];
    int first = 1;
    while (fgets(line, sizeof(line), fp)) {
        size_t l = strlen(line);
        if (l > 0 && line[l-1] == '\n') line[l-1] = '\0';

        char entry[1200];
        int ei = 0;
        entry[ei++] = '"';
        for (int i = 0; line[i] && ei < 1190; i++) {
            if (line[i] == '"') entry[ei++] = '\\';
            entry[ei++] = line[i];
        }
        entry[ei++] = '"';
        entry[ei] = '\0';
        if (!first) write(sock_fd, ",", 1);
        write(sock_fd, entry, strlen(entry));
        first = 0;
    }
    pclose(fp);
    write(sock_fd, "]}\n", 3);
}

/* ─── CMD: extract (run tar inside VM for correct Linux layer extraction) ── */
static void cmd_extract(int sock_fd, const char *json) {
    char blob_path[512]  = {0};
    char dest_dir[512]   = {0};
    char media_type[128] = {0};

    json_str(json, "blob",     blob_path,  sizeof(blob_path));
    json_str(json, "dest",     dest_dir,   sizeof(dest_dir));
    json_str(json, "mediaType",media_type, sizeof(media_type));

    if (!blob_path[0] || !dest_dir[0]) {
        write(sock_fd, "{\"ok\":false,\"error\":\"missing blob or dest\"}\n", 44);
        return;
    }

    /* Map macOS host paths to VirtioFS guest paths */
    char guest_blob[512], guest_dest[512];
    map_host_path_to_guest(blob_path, guest_blob, sizeof(guest_blob));
    map_host_path_to_guest(dest_dir, guest_dest, sizeof(guest_dest));

    /* Ensure dest exists */
    mkdir_p(guest_dest, 0755);

    /* Build tar command — use zstd decompressor if mediaType says so */
    char tar_cmd[1200];
    if (strstr(media_type, "zstd") != NULL) {
        snprintf(tar_cmd, sizeof(tar_cmd),
                 "tar --use-compress-program=zstd -xf %s -C %s 2>&1; echo \"EXIT:$?\"",
                 guest_blob, guest_dest);
    } else {
        snprintf(tar_cmd, sizeof(tar_cmd),
                 "tar -xzf %s -C %s 2>&1; echo \"EXIT:$?\"",
                 guest_blob, guest_dest);
    }

    FILE *fp = popen(tar_cmd, "r");
    if (!fp) {
        write(sock_fd, "{\"ok\":false,\"error\":\"popen failed\"}\n", 36);
        return;
    }

    char output[4096] = {0};
    char line[512];
    int exit_code = -1;
    while (fgets(line, sizeof(line), fp)) {
        if (strncmp(line, "EXIT:", 5) == 0) {
            exit_code = atoi(line + 5);
        } else {
            /* Collect stderr/stdout for error reporting (truncated) */
            size_t ol = strlen(output);
            size_t ll = strlen(line);
            if (ol + ll < sizeof(output) - 2)
                strncat(output, line, sizeof(output) - ol - 1);
        }
    }
    pclose(fp);

    if (exit_code == 0) {
        write(sock_fd, "{\"ok\":true}\n", 12);
    } else {
        char resp[512];
        /* Truncate output to safe length for JSON */
        char safe_out[256] = {0};
        for (int i = 0, j = 0; output[i] && j < 250; i++) {
            char ch = output[i];
            if (ch == '"' || ch == '\\' || ch == '\n' || ch == '\r') safe_out[j++] = ' ';
            else safe_out[j++] = ch;
        }
        snprintf(resp, sizeof(resp),
                 "{\"ok\":false,\"exit\":%d,\"error\":\"%s\"}\n",
                 exit_code, safe_out);
        write(sock_fd, resp, strlen(resp));
    }
}

/* ─── dock primitives: spawn & connect ─────────────────────────────────────
 *
 * dock (the host daemon) drives all Linux-side work through two generic
 * primitives instead of container-specific commands:
 *
 *   spawn   {"cmd":"spawn","argv_b64":"<b64 NUL-separated>","env_b64":"...","cwd":"/"}
 *           reply line {"ok":true,"pid":N}, then binary frames:
 *             guest→host  [1=stdout|2=stderr][u32 BE len][bytes]
 *                         [3=exit][u32 BE 4][i32 BE code]  (128+sig if signaled)
 *             host→guest  [0=stdin][u32 BE len][bytes]   (len 0 closes stdin)
 *                         [4=signal][u32 BE 1][signum]
 *   connect {"cmd":"connect","host":"172.28.0.2","port":80}
 *           reply line {"ok":true}, then raw bytes both ways (TCP splice)
 *
 * spawn runs in a forked helper that waits for its own child, so PID 1's
 * reaper can never steal the exit status.
 */

static int b64_val(int c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

/* Decodes base64 into out; returns decoded length or -1. */
static long b64_decode(const char *in, char *out, size_t olen) {
    size_t o = 0;
    int acc = 0, bits = 0;
    for (; *in && *in != '=' && *in != '"'; in++) {
        int v = b64_val((unsigned char)*in);
        if (v < 0) return -1;
        acc = (acc << 6) | v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (o >= olen) return -1;
            out[o++] = (char)((acc >> bits) & 0xff);
        }
    }
    return (long)o;
}

/* Splits a NUL-separated buffer into a NULL-terminated vector. */
static int split_nul(char *buf, long len, char **vec, int max) {
    int n = 0;
    long start = 0;
    for (long i = 0; i < len && n < max - 1; i++) {
        if (buf[i] == '\0') {
            vec[n++] = buf + start;
            start = i + 1;
        }
    }
    vec[n] = NULL;
    return n;
}

static int write_full(int fd, const void *p, size_t n) {
    const char *c = p;
    while (n > 0) {
        ssize_t w = write(fd, c, n);
        if (w < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        c += w;
        n -= (size_t)w;
    }
    return 0;
}

static int read_full(int fd, void *p, size_t n) {
    char *c = p;
    while (n > 0) {
        ssize_t r = read(fd, c, n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return -1;
        c += r;
        n -= (size_t)r;
    }
    return 0;
}

static int send_frame(int fd, unsigned char type, const char *data, uint32_t len) {
    unsigned char hdr[5] = { type, (unsigned char)(len >> 24), (unsigned char)(len >> 16),
                             (unsigned char)(len >> 8), (unsigned char)len };
    if (write_full(fd, hdr, 5) < 0) return -1;
    return len ? write_full(fd, data, len) : 0;
}

#define SPAWN_ARG_BYTES 65536
#define SPAWN_MAX_ARGS  1024

static void spawn_helper(int sock, const char *json) {
    static char argbuf[SPAWN_ARG_BYTES], envbuf[SPAWN_ARG_BYTES];
    static char b64[SPAWN_ARG_BYTES * 2];
    static char *argv_vec[SPAWN_MAX_ARGS], *env_vec[SPAWN_MAX_ARGS];
    char cwd[1024] = "/";

    signal(SIGCHLD, SIG_DFL);
    signal(SIGPIPE, SIG_IGN);

    if (!json_str(json, "argv_b64", b64, sizeof(b64))) {
        dprintf(sock, "{\"ok\":false,\"error\":\"missing argv_b64\"}\n");
        _exit(0);
    }
    long alen = b64_decode(b64, argbuf, sizeof(argbuf));
    if (alen <= 0 || split_nul(argbuf, alen, argv_vec, SPAWN_MAX_ARGS) == 0) {
        dprintf(sock, "{\"ok\":false,\"error\":\"bad argv\"}\n");
        _exit(0);
    }
    int have_env = 0;
    if (json_str(json, "env_b64", b64, sizeof(b64)) && b64[0]) {
        long elen = b64_decode(b64, envbuf, sizeof(envbuf));
        if (elen > 0) { split_nul(envbuf, elen, env_vec, SPAWN_MAX_ARGS); have_env = 1; }
    }
    json_str(json, "cwd", cwd, sizeof(cwd));

    int in_p[2], out_p[2], err_p[2], exec_p[2];
    if (pipe(in_p) || pipe(out_p) || pipe(err_p) || pipe2(exec_p, O_CLOEXEC)) {
        dprintf(sock, "{\"ok\":false,\"error\":\"pipe: %s\"}\n", strerror(errno));
        _exit(0);
    }

    pid_t child = fork();
    if (child < 0) {
        dprintf(sock, "{\"ok\":false,\"error\":\"fork: %s\"}\n", strerror(errno));
        _exit(0);
    }
    if (child == 0) {
        dup2(in_p[0], 0); dup2(out_p[1], 1); dup2(err_p[1], 2);
        close(in_p[0]); close(in_p[1]); close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]); close(sock);
        if (chdir(cwd) != 0) { int e = errno; write(exec_p[1], &e, sizeof(e)); _exit(127); }
        if (have_env) execvpe(argv_vec[0], argv_vec, env_vec);
        else          execvp(argv_vec[0], argv_vec);
        int e = errno;
        write(exec_p[1], &e, sizeof(e));
        _exit(127);
    }
    close(in_p[0]); close(out_p[1]); close(err_p[1]); close(exec_p[1]);

    int exec_errno = 0;
    if (read(exec_p[0], &exec_errno, sizeof(exec_errno)) == sizeof(exec_errno)) {
        waitpid(child, NULL, 0);
        dprintf(sock, "{\"ok\":false,\"error\":\"exec %s: %s\"}\n", argv_vec[0], strerror(exec_errno));
        _exit(0);
    }
    close(exec_p[0]);
    dprintf(sock, "{\"ok\":true,\"pid\":%d}\n", (int)child);

    int in_fd = in_p[1], out_fd = out_p[0], err_fd = err_p[0], sock_open = 1;
    static char buf[65536];
    while (out_fd >= 0 || err_fd >= 0) {
        struct pollfd fds[3];
        int nf = 0, si = -1, oi = -1, ei = -1;
        if (sock_open) { si = nf; fds[nf++] = (struct pollfd){ .fd = sock, .events = POLLIN }; }
        if (out_fd >= 0) { oi = nf; fds[nf++] = (struct pollfd){ .fd = out_fd, .events = POLLIN }; }
        if (err_fd >= 0) { ei = nf; fds[nf++] = (struct pollfd){ .fd = err_fd, .events = POLLIN }; }
        if (poll(fds, (nfds_t)nf, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (si >= 0 && fds[si].revents) {
            unsigned char hdr[5];
            if (read_full(sock, hdr, 5) < 0) {
                /* host went away: nobody will read the output, stop the child */
                kill(child, SIGKILL);
                sock_open = 0;
                if (in_fd >= 0) { close(in_fd); in_fd = -1; }
            } else {
                uint32_t len = ((uint32_t)hdr[1] << 24) | ((uint32_t)hdr[2] << 16) | ((uint32_t)hdr[3] << 8) | hdr[4];
                if (len > sizeof(buf) || (len && read_full(sock, buf, len) < 0)) {
                    kill(child, SIGKILL);
                    sock_open = 0;
                } else if (hdr[0] == 0) {
                    if (len == 0) { if (in_fd >= 0) { close(in_fd); in_fd = -1; } }
                    else if (in_fd >= 0) write_full(in_fd, buf, len);
                } else if (hdr[0] == 4 && len == 1) {
                    kill(child, (unsigned char)buf[0]);
                }
            }
        }
        int idx[2] = { oi, ei };
        int *fdp[2] = { &out_fd, &err_fd };
        for (int k = 0; k < 2; k++) {
            if (idx[k] < 0 || !fds[idx[k]].revents) continue;
            ssize_t r = read(*fdp[k], buf, sizeof(buf));
            if (r < 0 && errno == EINTR) continue;
            if (r <= 0) { close(*fdp[k]); *fdp[k] = -1; continue; }
            if (sock_open && send_frame(sock, (unsigned char)(k + 1), buf, (uint32_t)r) < 0) {
                kill(child, SIGKILL);
                sock_open = 0;
            }
        }
    }
    if (in_fd >= 0) close(in_fd);

    int status = 0, code = 255;
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
    if (WIFEXITED(status))        code = WEXITSTATUS(status);
    else if (WIFSIGNALED(status)) code = 128 + WTERMSIG(status);
    if (sock_open) {
        unsigned char c[4] = { (unsigned char)(code >> 24), (unsigned char)(code >> 16),
                               (unsigned char)(code >> 8), (unsigned char)code };
        send_frame(sock, 3, (char *)c, 4);
    }
    _exit(0);
}

static void cmd_spawn(int sock, const char *json) {
    pid_t helper = fork();
    if (helper == 0) spawn_helper(sock, json);   /* never returns */
    if (helper < 0) dprintf(sock, "{\"ok\":false,\"error\":\"fork: %s\"}\n", strerror(errno));
    /* the helper owns the connection now; our copy is closed by the caller */
}

static void cmd_connect(int sock, const char *json) {
    char host[64] = {0};
    json_str(json, "host", host, sizeof(host));
    int port = json_int(json, "port", 0);

    struct sockaddr_in sa = {0};
    sa.sin_family = AF_INET;
    sa.sin_port = htons((uint16_t)port);
    if (port <= 0 || port > 65535 || inet_pton(AF_INET, host, &sa.sin_addr) != 1) {
        dprintf(sock, "{\"ok\":false,\"error\":\"bad address\"}\n");
        return;
    }
    int tcp = socket(AF_INET, SOCK_STREAM, 0);
    if (tcp < 0 || connect(tcp, (struct sockaddr *)&sa, sizeof(sa)) < 0) {
        dprintf(sock, "{\"ok\":false,\"error\":\"connect %s:%d: %s\"}\n", host, port, strerror(errno));
        if (tcp >= 0) close(tcp);
        return;
    }
    dprintf(sock, "{\"ok\":true}\n");

    char buf[65536];
    int a_open = 1, b_open = 1;
    while (a_open || b_open) {
        struct pollfd fds[2] = { { .fd = a_open ? sock : -1, .events = POLLIN },
                                 { .fd = b_open ? tcp  : -1, .events = POLLIN } };
        if (poll(fds, 2, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (fds[0].revents) {
            ssize_t r = read(sock, buf, sizeof(buf));
            if (r <= 0) { a_open = 0; shutdown(tcp, SHUT_WR); }
            else if (write_full(tcp, buf, (size_t)r) < 0) break;
        }
        if (fds[1].revents) {
            ssize_t r = read(tcp, buf, sizeof(buf));
            if (r <= 0) { b_open = 0; shutdown(sock, SHUT_WR); }
            else if (write_full(sock, buf, (size_t)r) < 0) break;
        }
        if (!a_open && !b_open) break;
    }
    close(tcp);
}

/* ─── Connection handler ───────────────────────────────────────────────── */
static void *handle_connection(void *arg) {
    int fd = *(int*)arg;
    free(arg);

    char *buf = malloc(MAX_CMD_LEN);
    if (!buf) { close(fd); return NULL; }

    ssize_t n;
    size_t total = 0;

    while (total < MAX_CMD_LEN - 1) {
        n = read(fd, buf + total, 1);
        if (n <= 0) break;
        if (buf[total] == '\n') break;
        total++;
    }
    buf[total] = '\0';

    if (total == 0) { free(buf); close(fd); return NULL; }

    char cmd_name[64] = {0};
    json_str(buf, "cmd", cmd_name, sizeof(cmd_name));

    if      (strcmp(cmd_name, "run")  == 0) cmd_run(fd, buf);
    else if (strcmp(cmd_name, "stop") == 0) cmd_stop(fd, buf);
    else if (strcmp(cmd_name, "ps")   == 0) cmd_ps(fd);
    else if (strcmp(cmd_name, "top")  == 0) cmd_top(fd, buf);
    else if (strcmp(cmd_name, "stats")== 0) cmd_stats(fd, buf);
    else if (strcmp(cmd_name, "exec") == 0) cmd_exec(fd, buf);
    else if (strcmp(cmd_name, "exec_stream") == 0) cmd_exec_stream(fd, buf);
    else if (strcmp(cmd_name, "logs") == 0) cmd_logs(fd, buf);
    else if (strcmp(cmd_name, "commit") == 0) cmd_commit(fd, buf);
    else if (strcmp(cmd_name, "extract") == 0) cmd_extract(fd, buf);
    else if (strcmp(cmd_name, "spawn") == 0)   cmd_spawn(fd, buf);
    else if (strcmp(cmd_name, "connect") == 0) cmd_connect(fd, buf);
    else if (strcmp(cmd_name, "ping") == 0) {
        char eth0_ip[64] = {0};
        get_eth0_ip(eth0_ip, sizeof(eth0_ip));
        char resp[128];
        snprintf(resp, sizeof(resp), "{\"ok\":true,\"pong\":true,\"dock\":1,\"vm_ip\":\"%s\"}\n", eth0_ip);
        write(fd, resp, strlen(resp));
    }
    else {
        char err[256];
        snprintf(err, sizeof(err), "{\"ok\":false,\"error\":\"unknown cmd: %s\"}\n", cmd_name);
        write(fd, err, strlen(err));
    }

    free(buf);
    close(fd);
    return NULL;
}

/* ─── vsock server ─────────────────────────────────────────────────────── */
static int start_vsock_server(void) {
    int srv = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (srv < 0) {
        perror("[init] vsock socket");
        return -1;
    }

    int opt = 1;
    setsockopt(srv, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_vm addr = {0};
    addr.svm_family = AF_VSOCK;
    addr.svm_cid    = VMADDR_CID_ANY;
    addr.svm_port   = VSOCK_PORT;

    if (bind(srv, (struct sockaddr*)&addr, sizeof(addr)) < 0) {
        perror("[init] vsock bind");
        close(srv);
        return -1;
    }

    if (listen(srv, 32) < 0) {
        perror("[init] vsock listen");
        close(srv);
        return -1;
    }

    fprintf(stderr, "[init] vsock server listening on port %d\n", VSOCK_PORT);
    return srv;
}

/* ─── main ─────────────────────────────────────────────────────────────── */
int main(int argc, char *argv[]) {
    setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", 1);
    setsid();
    signal(SIGCHLD, sigchld_handler);
    signal(SIGTERM, SIG_DFL);

    fprintf(stderr, "[tnc-init] ThinkNCollab Industrial MicroVM Guest Init v2.0\n");

    mount_essential();

    fprintf(stderr, "[tnc-init] Filesystems & Modules Mounted (OverlayFS: ready, DNS: ready)\n");

    int srv = start_vsock_server();
    if (srv < 0) {
        fprintf(stderr, "[tnc-init] FATAL: cannot open vsock\n");
        while (1) { sleep(60); reap_children(); }
    }

    fprintf(stderr, "[tnc-init] Ready for container commands from macOS host.\n");

    while (1) {
        reap_children();

        struct sockaddr_vm peer = {0};
        socklen_t peer_len = sizeof(peer);
        int client = accept(srv, (struct sockaddr*)&peer, &peer_len);
        if (client < 0) {
            if (errno == EINTR) continue;
            perror("[init] accept");
            continue;
        }

        int *fd_ptr = malloc(sizeof(int));
        *fd_ptr = client;
        pthread_t t;
        if (pthread_create(&t, NULL, handle_connection, fd_ptr) == 0) {
            pthread_detach(t);
        } else {
            close(client);
            free(fd_ptr);
        }
    }

    return 0;
}
