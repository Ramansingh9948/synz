/*
 * tnc-shim.c — per-container supervisor for dock (Linux, static binary).
 *
 * Modes:
 *   tnc-shim --log <json.log> --exit <exitfile> [--stdin <fifo>] [--ctl <fifo>]
 *            [--console <sock>] -- <crun> run --bundle <dir> <id>
 *       Detached supervisor for a container (double fork + setsid):
 *       - output → <json.log> as json-file lines
 *           {"log":"...\n","stream":"stdout","time":"2026-10-17T09:31:07.123456789Z"}
 *       - exit code → <exitfile> (128+signal when killed), written atomically
 *       - --stdin: bytes written to this FIFO go to the container's stdin
 *       - --ctl:   control FIFO, lines "resize <rows> <cols>" and "eof"
 *                  ("eof" closes the container's stdin)
 *       - --log-max-bytes N --log-max-files K: rotate json.log (like json-file max-size/max-file)
 *       - --stdio-owner UID:GID: the stdio pipes belong to the container's root
 *                  (userns-remap), so it may reopen them (/dev/stderr as a log file)
 *       - --console: TTY mode; crun must get "--console-socket <sock>". The
 *         pty master arrives over that socket; output is logged as stdout.
 *       The caller returns once the command was exec'd.
 *
 *   tnc-shim relay --console <sock> [--ctl <fifo>] -- <crun> exec --tty --console-socket <sock> ...
 *       Foreground TTY relay for "exec -t": own stdin → pty, pty → own stdout,
 *       exits with the command's exit code. Creates/removes the --ctl FIFO.
 *
 *   tnc-shim connect <ip> <port>   TCP connect, then stdin → socket, socket → stdout
 *                                  (exit 1 without output if the connect fails)
 *   tnc-shim probe <ip> <port>     exit 0 if something accepts TCP on ip:port (1 s timeout)
 *   tnc-shim udp <ip> <port>       UDP relay: stdin/stdout carry datagrams as 2-byte length + payload
 *   tnc-shim inroot <root> <exe> <argv0> [args...]
 *                                  chroot into <root> and exec the host binary <exe> there (cp, stat)
 *   tnc-shim hostfwd --token-file F [--tcp PORT] [--unix PATH]
 *                                  container → Mac streams over vsock (host alias, engine socket)
 *   tnc-shim init -- <cmd> [args...]
 *                                  PID 1 for "run --init": forwards signals, reaps zombies
 *   tnc-shim dns <records> <upstreams>
 *                                  the resolver of user-defined networks (127.0.0.11 in containers)
 *   tnc-shim muxlisten <socket>    a unix socket whose connections travel over stdio as frames
 *                                  (RUN --mount=type=ssh: the build's SSH agent)
 *   tnc-shim idshift <dir> <uid base> <gid base> <size> to|from
 *                                  moves file owners into (to) or out of (from) a userns-remap range
 *   tnc-shim setxattr <path> <name> <value>     (overlay opaque dirs)
 *   tnc-shim oci-whiteouts <dir>                (overlay whiteouts → OCI, for image build)
 *
 * Build: zig cc -target aarch64-linux-musl -static -O2 -o tnc-shim shim.c
 */

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <ftw.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <linux/vm_sockets.h>
#include <sys/sysmacros.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/xattr.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#define LINE_MAX_BYTES 16384

typedef struct {
    int         fd;
    const char *name;
    char        buf[LINE_MAX_BYTES];
    size_t      len;
} Stream;

static int log_fd = -1;
static const char *log_file = NULL;
static long long log_size = 0, log_max_bytes = 0;   /* 0 = no rotation */
static int log_max_files = 1;

/* json.log → json.log.1 → ... → json.log.<max-1>; the oldest is overwritten. */
static void rotate_log(void) {
    char from[4096], to[4096];
    close(log_fd);
    for (int i = log_max_files - 1; i >= 1; i--) {
        if (i == 1) snprintf(from, sizeof(from), "%s", log_file);
        else snprintf(from, sizeof(from), "%s.%d", log_file, i - 1);
        snprintf(to, sizeof(to), "%s.%d", log_file, i);
        rename(from, to);
    }
    if (log_max_files <= 1) truncate(log_file, 0);
    log_fd = open(log_file, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    log_size = 0;
}

static void write_all(int fd, const char *p, size_t n) {
    while (n > 0) {
        ssize_t w = write(fd, p, n);
        if (w < 0) {
            if (errno == EINTR) continue;
            return;
        }
        p += w;
        n -= (size_t)w;
    }
}

static void rfc3339nano(char *out, size_t n) {
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    struct tm tm;
    gmtime_r(&ts.tv_sec, &tm);
    char base[32];
    strftime(base, sizeof(base), "%Y-%m-%dT%H:%M:%S", &tm);
    snprintf(out, n, "%s.%09ldZ", base, ts.tv_nsec);
}

/* Emit one json-file record for bytes [p, p+n). */
static void emit(const char *stream, const char *p, size_t n) {
    static char out[LINE_MAX_BYTES * 6 + 128];
    size_t o = 0;
    o += (size_t)snprintf(out + o, sizeof(out) - o, "{\"log\":\"");
    for (size_t i = 0; i < n; i++) {
        unsigned char c = (unsigned char)p[i];
        switch (c) {
            case '"':  out[o++] = '\\'; out[o++] = '"';  break;
            case '\\': out[o++] = '\\'; out[o++] = '\\'; break;
            case '\n': out[o++] = '\\'; out[o++] = 'n';  break;
            case '\r': out[o++] = '\\'; out[o++] = 'r';  break;
            case '\t': out[o++] = '\\'; out[o++] = 't';  break;
            default:
                if (c < 0x20) o += (size_t)snprintf(out + o, sizeof(out) - o, "\\u%04x", c);
                else out[o++] = (char)c;
        }
    }
    char ts[48];
    rfc3339nano(ts, sizeof(ts));
    o += (size_t)snprintf(out + o, sizeof(out) - o, "\",\"stream\":\"%s\",\"time\":\"%s\"}\n", stream, ts);
    write_all(log_fd, out, o);
    log_size += (long long)o;
    if (log_max_bytes > 0 && log_size >= log_max_bytes) rotate_log();
}

static void flush_lines(Stream *s, int final) {
    size_t start = 0;
    for (size_t i = 0; i < s->len; i++) {
        if (s->buf[i] == '\n') {
            emit(s->name, s->buf + start, i - start + 1);
            start = i + 1;
        }
    }
    if (start > 0) {
        memmove(s->buf, s->buf + start, s->len - start);
        s->len -= start;
    }
    if (s->len > 0 && (final || s->len == sizeof(s->buf))) {
        emit(s->name, s->buf, s->len);
        s->len = 0;
    }
}

/* Returns 0 on EOF, 1 otherwise. TTY output is flushed immediately (prompts have no newline). */
static int pump(Stream *s, int immediate) {
    ssize_t r = read(s->fd, s->buf + s->len, sizeof(s->buf) - s->len);
    if (r < 0 && errno == EINTR) return 1;
    if (r <= 0) {               /* EIO on a pty master means the slave side closed */
        flush_lines(s, 1);
        return 0;
    }
    s->len += (size_t)r;
    flush_lines(s, immediate);
    return 1;
}

static void write_exit_file(const char *path, int code) {
    char tmp[4096];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return;
    char buf[32];
    int n = snprintf(buf, sizeof(buf), "%d\n", code);
    write_all(fd, buf, (size_t)n);
    fsync(fd);
    close(fd);
    rename(tmp, path);
}

static int exit_code_of(int status) {
    if (WIFEXITED(status))   return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 255;
}

/* ─── console socket (TTY) ─────────────────────────────────────────────── */

static int console_listen(const char *path) {
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    snprintf(addr.sun_path, sizeof(addr.sun_path), "%s", path);
    unlink(path);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(fd, 1) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Waits for crun to send the pty master; gives up if the child exits first. */
static int console_receive(int listen_fd, pid_t child, int timeout_ms) {
    for (int waited = 0; waited < timeout_ms; waited += 100) {
        struct pollfd p = { .fd = listen_fd, .events = POLLIN };
        if (poll(&p, 1, 100) > 0) {
            int conn = accept4(listen_fd, NULL, NULL, SOCK_CLOEXEC);
            if (conn < 0) return -1;
            char data[256];
            char ctrl[CMSG_SPACE(sizeof(int))];
            struct iovec iov = { .iov_base = data, .iov_len = sizeof(data) };
            struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1, .msg_control = ctrl, .msg_controllen = sizeof(ctrl) };
            int master = -1;
            if (recvmsg(conn, &msg, 0) > 0) {
                struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
                if (c && c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) memcpy(&master, CMSG_DATA(c), sizeof(int));
            }
            close(conn);
            return master;
        }
        int st;
        if (waitpid(child, &st, WNOHANG) == child) return -1;
    }
    return -1;
}

static void apply_ctl_line(char *line, int tty_fd, int *stdin_fd) {
    unsigned rows = 0, cols = 0;
    if (sscanf(line, "resize %u %u", &rows, &cols) == 2 && tty_fd >= 0) {
        struct winsize ws = { .ws_row = (unsigned short)rows, .ws_col = (unsigned short)cols };
        ioctl(tty_fd, TIOCSWINSZ, &ws);
    } else if (strncmp(line, "eof", 3) == 0 && stdin_fd && *stdin_fd >= 0) {
        close(*stdin_fd);
        *stdin_fd = -1;
    }
}

/* Reads available control lines from fd and applies them. */
static void read_ctl(int ctl_fd, char *acc, size_t *acc_len, size_t cap, int tty_fd, int *stdin_fd) {
    ssize_t r = read(ctl_fd, acc + *acc_len, cap - *acc_len - 1);
    if (r <= 0) return;
    *acc_len += (size_t)r;
    acc[*acc_len] = '\0';
    char *start = acc, *nl;
    while ((nl = strchr(start, '\n'))) {
        *nl = '\0';
        apply_ctl_line(start, tty_fd, stdin_fd);
        start = nl + 1;
    }
    *acc_len = strlen(start);
    memmove(acc, start, *acc_len);
}

/* ─── helpers for image build ──────────────────────────────────────────── */

static int whiteout_cb(const char *path, const struct stat *st, int flag, struct FTW *ftw) {
    (void)ftw;
    if (flag == FTW_F && S_ISCHR(st->st_mode) && st->st_rdev == makedev(0, 0)) {
        char wh[4096];
        const char *slash = strrchr(path, '/');
        snprintf(wh, sizeof(wh), "%.*s/.wh.%s", (int)(slash - path), path, slash + 1);
        unlink(path);
        int fd = open(wh, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (fd >= 0) close(fd);
    } else if (flag == FTW_D || flag == FTW_DP) {
        /* trusted.* as root; user.* in rootless mode (overlay mounted with userxattr) */
        static const char *names[] = { "trusted.overlay.opaque", "user.overlay.opaque" };
        for (int i = 0; i < 2; i++) {
            char v[8] = {0};
            if (lgetxattr(path, names[i], v, sizeof(v) - 1) > 0 && v[0] == 'y') {
                char opq[4096];
                snprintf(opq, sizeof(opq), "%s/.wh..wh..opq", path);
                int fd = open(opq, O_WRONLY | O_CREAT | O_TRUNC, 0644);
                if (fd >= 0) close(fd);
                lremovexattr(path, names[i]);
            }
        }
    }
    return 0;
}

/* ─── connect / probe (port forwarding on hosts without a vsock primitive) ── */

static int tcp_connect(const char *ip, const char *port, int timeout_ms) {
    struct sockaddr_in sa = { .sin_family = AF_INET, .sin_port = htons((unsigned short)atoi(port)) };
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) return -1;
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    int flags = fcntl(fd, F_GETFL);
    fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    if (connect(fd, (struct sockaddr *)&sa, sizeof(sa)) < 0 && errno != EINPROGRESS) { close(fd); return -1; }
    struct pollfd p = { .fd = fd, .events = POLLOUT };
    int err = 0;
    socklen_t len = sizeof(err);
    if (poll(&p, 1, timeout_ms) != 1 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) < 0 || err) { close(fd); return -1; }
    fcntl(fd, F_SETFL, flags);
    return fd;
}

static int connect_main(const char *ip, const char *port) {
    signal(SIGPIPE, SIG_IGN);
    int fd = tcp_connect(ip, port, 5000);
    if (fd < 0) return 1;
    char buf[65536];
    int in_open = 1, out_open = 1;
    while (out_open) {
        struct pollfd fds[2] = { { .fd = in_open ? 0 : -1, .events = POLLIN }, { .fd = fd, .events = POLLIN } };
        if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; break; }
        if (fds[0].revents) {
            ssize_t r = read(0, buf, sizeof(buf));
            if (r <= 0) { in_open = 0; shutdown(fd, SHUT_WR); }
            else write_all(fd, buf, (size_t)r);
        }
        if (fds[1].revents) {
            ssize_t r = read(fd, buf, sizeof(buf));
            if (r <= 0) out_open = 0;
            else write_all(1, buf, (size_t)r);
        }
    }
    close(fd);
    return 0;
}

/* ─── relay mode (exec -t) ─────────────────────────────────────────────── */

static int relay_main(int argc, char **argv) {
    const char *console = NULL, *ctl = NULL;
    int i = 2;
    for (; i < argc; i++) {
        if (strcmp(argv[i], "--console") == 0 && i + 1 < argc) console = argv[++i];
        else if (strcmp(argv[i], "--ctl") == 0 && i + 1 < argc) ctl = argv[++i];
        else if (strcmp(argv[i], "--") == 0) { i++; break; }
        else return 2;
    }
    if (!console || i >= argc) return 2;
    signal(SIGPIPE, SIG_IGN);

    int lfd = console_listen(console);
    if (lfd < 0) { perror("tnc-shim: console socket"); return 1; }
    int ctl_fd = -1;
    if (ctl) {
        unlink(ctl);
        mkfifo(ctl, 0600);
        ctl_fd = open(ctl, O_RDWR | O_NONBLOCK | O_CLOEXEC);
    }

    pid_t child = fork();
    if (child == 0) { execvp(argv[i], argv + i); perror("tnc-shim: exec"); _exit(127); }
    int master = console_receive(lfd, child, 10000);
    close(lfd);
    unlink(console);

    int status = 0;
    if (master >= 0) {
        char buf[16384], acc[512];
        size_t acc_len = 0;
        int in_open = 1;
        for (;;) {
            struct pollfd fds[3] = { { .fd = master, .events = POLLIN },
                                     { .fd = in_open ? 0 : -1, .events = POLLIN },
                                     { .fd = ctl_fd, .events = POLLIN } };
            if (poll(fds, 3, -1) < 0) { if (errno == EINTR) continue; break; }
            if (fds[0].revents) {
                ssize_t r = read(master, buf, sizeof(buf));
                if (r <= 0) break;
                write_all(1, buf, (size_t)r);
            }
            if (fds[1].revents) {
                ssize_t r = read(0, buf, sizeof(buf));
                if (r <= 0) in_open = 0;
                else write_all(master, buf, (size_t)r);
            }
            if (fds[2].revents) read_ctl(ctl_fd, acc, &acc_len, sizeof(acc), master, NULL);
        }
        close(master);
    }
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
    if (ctl) unlink(ctl);
    return exit_code_of(status);
}

/* ─── inroot mode (cp, stat) ───────────────────────────────────────────── */

/*
  Opens <exe> (a static binary of the Linux host), chroots into <root> and
  execs it there, so every path the command touches resolves inside the
  container: an absolute symlink in the container can never point at a file
  of the Linux host. Only the host's own binary runs, never one from the image.
*/
static int inroot_main(int argc, char **argv) {
    if (argc < 5) return 2;
    int exe = open(argv[3], O_RDONLY | O_CLOEXEC);
    if (exe < 0) { fprintf(stderr, "tnc-shim: open %s: %s\n", argv[3], strerror(errno)); return 127; }
    if (chdir(argv[2]) != 0 || chroot(".") != 0 || chdir("/") != 0) {
        fprintf(stderr, "tnc-shim: chroot %s: %s\n", argv[2], strerror(errno));
        return 125;
    }
    extern char **environ;
    syscall(SYS_execveat, exe, "", argv + 4, environ, AT_EMPTY_PATH);
    fprintf(stderr, "tnc-shim: exec %s: %s\n", argv[3], strerror(errno));
    return 127;
}

/* ─── udp mode (published UDP ports) ───────────────────────────────────── */

/*
  Datagrams to and from <ip>:<port>, framed on stdio as a 2-byte big-endian
  length + payload: stdin frames are sent, received datagrams are written to
  stdout. Ends when stdin closes.
*/
static int udp_main(const char *ip, const char *port) {
    signal(SIGPIPE, SIG_IGN);
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((unsigned short)atoi(port));
    if (inet_pton(AF_INET, ip, &sa.sin_addr) != 1) return 2;
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
    if (fd < 0 || connect(fd, (struct sockaddr *)&sa, sizeof(sa)) < 0) return 1;

    static unsigned char in[2 * 65538], out[65538];
    size_t in_len = 0;
    for (;;) {
        struct pollfd fds[2] = { { .fd = 0, .events = POLLIN }, { .fd = fd, .events = POLLIN } };
        if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; break; }
        if (fds[0].revents) {
            ssize_t r = read(0, in + in_len, sizeof(in) - in_len);
            if (r <= 0) break;
            in_len += (size_t)r;
            size_t off = 0;
            while (in_len - off >= 2) {
                size_t n = ((size_t)in[off] << 8) | in[off + 1];
                if (in_len - off < 2 + n) break;
                send(fd, in + off + 2, n, 0);
                off += 2 + n;
            }
            memmove(in, in + off, in_len - off);
            in_len -= off;
        }
        if (fds[1].revents) {
            ssize_t r = recv(fd, out + 2, 65535, 0);
            if (r < 0) continue;            /* ECONNREFUSED: nothing listens yet */
            out[0] = (unsigned char)(r >> 8);
            out[1] = (unsigned char)(r & 0xff);
            write_all(1, (const char *)out, (size_t)r + 2);
        }
    }
    close(fd);
    return 0;
}

/* ─── dns mode: the embedded resolver for user-defined networks ────────── */

/*
 * tnc-shim dns <records-file> <upstream[,upstream…]>
 *
 * One process serves every container on a user-defined network. For each
 * container it enters the container's network namespace once and opens a UDP
 * and a TCP socket on 127.0.0.11:53 there (a socket stays in the namespace it
 * was made in), so the container's resolv.conf can say nameserver 127.0.0.11
 * with no NAT rules: the kernel modules for those are not everywhere.
 *
 * The records file (written by the engine; re-read when it changes, at once on SIGHUP):
 *   s <netns-path> <container>  listen in that container's namespace
 *   n <container> <network>     the container is on that network
 *   a <network> <name> <ip>     a name on that network (container name, aliases, service name…)
 * A query is answered from the networks of the container whose socket it came
 * in on, so networks stay isolated. A gets every address of the name, rotated
 * per query (round robin between replicas); AAAA of a known name is answered
 * empty, so clients do not wait; PTR of a container address gives its first
 * name. Everything else goes to the upstream servers (from this process's own
 * namespace).
 */

#define DNS_MAX_REC   8192
#define DNS_TTL       60
#define DNS_PENDING   256

typedef struct { char kind; char a[96]; char b[256]; char c[64]; } dns_rec;
static dns_rec dns_recs[DNS_MAX_REC];
static int dns_nrec = 0;
static const char *dns_file;
static struct timespec dns_mtime;
/* where the next answer starts, one per record type: clients ask A and AAAA in pairs, and a shared
   counter would then move two steps per lookup and, with two replicas, never change the first address */
static unsigned dns_rotate_a = 0, dns_rotate_aaaa = 0;

static void dns_load(void) {
    struct stat st;
    if (stat(dns_file, &st) != 0) { dns_nrec = 0; return; }
    if (st.st_mtim.tv_sec == dns_mtime.tv_sec && st.st_mtim.tv_nsec == dns_mtime.tv_nsec) return;
    FILE *f = fopen(dns_file, "r");
    if (!f) return;
    dns_mtime = st.st_mtim;
    dns_nrec = 0;
    char line[512];
    while (fgets(line, sizeof(line), f) && dns_nrec < DNS_MAX_REC) {
        dns_rec *r = &dns_recs[dns_nrec];
        memset(r, 0, sizeof(*r));
        int n = 0;
        if (line[0] == 'a') n = sscanf(line, "a %95s %255s %63s", r->a, r->b, r->c);
        else if (line[0] == 's' || line[0] == 'n') n = sscanf(line + 1, " %95s %255s", r->a, r->b) + 1;
        if ((line[0] == 'a' && n == 3) || ((line[0] == 's' || line[0] == 'n') && n == 3)) {
            r->kind = line[0];
            for (char *p = r->b; line[0] == 'a' && *p; p++) if (*p >= 'A' && *p <= 'Z') *p += 32;
            dns_nrec++;
        }
    }
    fclose(f);
}

/* Networks of a container (its "n" records). */
static int dns_client_nets(const char *who, const char **nets, int max) {
    if (!who || !*who) return 0;
    int k = 0;
    for (int i = 0; i < dns_nrec && k < max; i++) if (dns_recs[i].kind == 'n' && strcmp(dns_recs[i].a, who) == 0) nets[k++] = dns_recs[i].b;
    return k;
}

static int dns_in(const char *net, const char **nets, int k) {
    for (int i = 0; i < k; i++) if (strcmp(net, nets[i]) == 0) return 1;
    return 0;
}

/* Reads the question: lower-case dotted name (no trailing dot), type, and where it ends. */
static int dns_question(const unsigned char *q, size_t len, char *name, size_t cap, int *qtype, size_t *qend) {
    if (len < 12 || ((q[4] << 8) | q[5]) < 1) return -1;
    size_t p = 12, o = 0;
    while (p < len && q[p]) {
        unsigned l = q[p++];
        if (l > 63 || p + l > len || o + l + 2 > cap) return -1;
        if (o) name[o++] = '.';
        for (unsigned i = 0; i < l; i++) { char c = (char)q[p + i]; name[o++] = (c >= 'A' && c <= 'Z') ? c + 32 : c; }
        p += l;
    }
    if (p + 5 > len) return -1;
    name[o] = 0;
    p++;
    *qtype = (q[p] << 8) | q[p + 1];
    *qend = p + 4;
    return 0;
}

static void dns_put16(unsigned char *b, size_t *o, unsigned v) { b[(*o)++] = (unsigned char)(v >> 8); b[(*o)++] = (unsigned char)v; }

/* Encodes a dotted name as labels. */
static int dns_put_name(unsigned char *b, size_t *o, size_t cap, const char *name) {
    const char *s = name;
    while (*s) {
        const char *dot = strchr(s, '.');
        size_t l = dot ? (size_t)(dot - s) : strlen(s);
        if (l == 0 || l > 63 || *o + l + 2 > cap) return -1;
        b[(*o)++] = (unsigned char)l;
        memcpy(b + *o, s, l);
        *o += l;
        s += l + (dot ? 1 : 0);
        if (!dot) break;
    }
    b[(*o)++] = 0;
    return 0;
}

/*
 * Answers from the records if the name is ours. Returns the response length,
 * or 0 when the query must go upstream. max: 512 for UDP, 65535 for TCP.
 */
static size_t dns_answer(const unsigned char *q, size_t len, const char *who, unsigned char *out, size_t max) {
    char name[256];
    int qtype;
    size_t qend;
    if (dns_question(q, len, name, sizeof(name), &qtype, &qend) != 0) return 0;
    dns_load();
    const char *nets[64];
    int k = dns_client_nets(who, nets, 64);
    if (!k) return 0;

    const char *ips[256];
    int nip = 0;
    const char *ptr = NULL;
    if (qtype == 12) {                                   /* PTR: d.c.b.a.in-addr.arpa */
        unsigned a, b, c, d;
        char tail[32];
        if (sscanf(name, "%u.%u.%u.%u.%31s", &d, &c, &b, &a, tail) == 5 && strcmp(tail, "in-addr.arpa") == 0) {
            char ip[32];
            snprintf(ip, sizeof(ip), "%u.%u.%u.%u", a, b, c, d);
            for (int i = 0; i < dns_nrec && !ptr; i++)
                if (dns_recs[i].kind == 'a' && strcmp(dns_recs[i].c, ip) == 0 && dns_in(dns_recs[i].a, nets, k)) ptr = dns_recs[i].b;
        }
        if (!ptr) return 0;
    } else {
        for (int i = 0; i < dns_nrec && nip < 256; i++) {
            if (dns_recs[i].kind != 'a' || strcmp(dns_recs[i].b, name) != 0 || !dns_in(dns_recs[i].a, nets, k)) continue;
            int dup = 0;
            for (int j = 0; j < nip; j++) if (strcmp(ips[j], dns_recs[i].c) == 0) dup = 1;
            if (!dup) ips[nip++] = dns_recs[i].c;
        }
        if (!nip) return 0;
    }

    size_t o = 0;
    memcpy(out, q, 2);                                   /* id */
    out[2] = (unsigned char)(0x84 | (q[2] & 0x79));      /* QR, AA, opcode and RD from the query */
    out[3] = 0x80;                                       /* RA, NOERROR */
    o = 4;
    dns_put16(out, &o, 1);
    size_t an_at = o;
    dns_put16(out, &o, 0); dns_put16(out, &o, 0); dns_put16(out, &o, 0);
    memcpy(out + o, q + 12, qend - 12);                  /* the question as asked */
    o += qend - 12;
    unsigned answers = 0;
    if (qtype == 12) {
        size_t rd_at;
        dns_put16(out, &o, 0xC00C); dns_put16(out, &o, 12); dns_put16(out, &o, 1);
        dns_put16(out, &o, 0); dns_put16(out, &o, DNS_TTL);
        rd_at = o; o += 2;
        if (dns_put_name(out, &o, max, ptr) != 0) return 0;
        out[rd_at] = (unsigned char)((o - rd_at - 2) >> 8); out[rd_at + 1] = (unsigned char)(o - rd_at - 2);
        answers = 1;
    } else if (qtype == 1 || qtype == 255) {
        unsigned start = dns_rotate_a++ % (unsigned)nip;
        for (int i = 0; i < nip; i++) {
            if (o + 16 > max) { out[2] |= 0x02; break; }  /* TC: the client retries over TCP */
            struct in_addr addr;
            if (inet_pton(AF_INET, ips[(start + (unsigned)i) % (unsigned)nip], &addr) != 1) continue;
            dns_put16(out, &o, 0xC00C); dns_put16(out, &o, 1); dns_put16(out, &o, 1);
            dns_put16(out, &o, 0); dns_put16(out, &o, DNS_TTL); dns_put16(out, &o, 4);
            memcpy(out + o, &addr, 4); o += 4;
            answers++;
        }
    } else if (qtype == 28) {                            /* AAAA: the IPv6 addresses (IPv6 networks), else no data */
        unsigned start = dns_rotate_aaaa++ % (unsigned)nip;
        for (int i = 0; i < nip; i++) {
            if (o + 28 > max) { out[2] |= 0x02; break; }
            struct in6_addr addr6;
            if (inet_pton(AF_INET6, ips[(start + (unsigned)i) % (unsigned)nip], &addr6) != 1) continue;
            dns_put16(out, &o, 0xC00C); dns_put16(out, &o, 28); dns_put16(out, &o, 1);
            dns_put16(out, &o, 0); dns_put16(out, &o, DNS_TTL); dns_put16(out, &o, 16);
            memcpy(out + o, &addr6, 16); o += 16;
            answers++;
        }
    }                                                    /* others of our names: NOERROR, no data */
    out[an_at] = (unsigned char)(answers >> 8); out[an_at + 1] = (unsigned char)answers;
    return o;
}

static size_t dns_fail(const unsigned char *q, size_t len, unsigned char *out) {
    size_t n = len < 512 ? len : 512;
    memcpy(out, q, n);
    out[2] = (unsigned char)(0x80 | (q[2] & 0x79));
    out[3] = 0x82;                                       /* RA, SERVFAIL */
    return n;
}

static char dns_upstreams[8][64];
static int dns_nup = 0;

typedef struct { int fd; int lfd; struct sockaddr_in client; time_t deadline; int up; unsigned char q[512]; size_t qlen; } dns_pending;
static dns_pending dns_wait[DNS_PENDING];

static int dns_send_up(dns_pending *p) {
    struct sockaddr_in sa = { .sin_family = AF_INET, .sin_port = htons(53) };
    if (p->up >= dns_nup || inet_pton(AF_INET, dns_upstreams[p->up], &sa.sin_addr) != 1) return -1;
    if (p->fd >= 0) close(p->fd);
    p->fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (p->fd < 0 || connect(p->fd, (struct sockaddr *)&sa, sizeof(sa)) < 0 || send(p->fd, p->q, p->qlen, 0) < 0) return -1;
    p->deadline = time(NULL) + 2;
    return 0;
}

/* TCP: one child per connection; queries are 2-byte length prefixed. */
static int write_ok(int fd, const void *p, size_t n) {
    const char *b = p;
    while (n) { ssize_t w = write(fd, b, n); if (w < 0 && errno == EINTR) continue; if (w <= 0) return -1; b += w; n -= (size_t)w; }
    return 0;
}

static int read_full(int fd, unsigned char *b, size_t n) {
    size_t got = 0;
    while (got < n) { ssize_t r = read(fd, b + got, n - got); if (r <= 0) return -1; got += (size_t)r; }
    return 0;
}

static void dns_tcp_child(int c, const char *who) {
    struct timeval tv = { .tv_sec = 10 };
    setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    static unsigned char q[65537], out[65537];
    for (;;) {
        unsigned char lb[2];
        if (read_full(c, lb, 2) != 0) break;
        size_t n = ((size_t)lb[0] << 8) | lb[1];
        if (n < 12 || read_full(c, q, n) != 0) break;
        size_t r = dns_answer(q, n, who, out + 2, 65535);
        if (!r) {                                        /* upstream over TCP */
            for (int u = 0; u < dns_nup && !r; u++) {
                int fd = tcp_connect(dns_upstreams[u], "53", 3000);
                if (fd < 0) continue;
                setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
                if (write_ok(fd, lb, 2) == 0 && write_ok(fd, q, n) == 0 && read_full(fd, lb, 2) == 0) {
                    size_t m = ((size_t)lb[0] << 8) | lb[1];
                    if (read_full(fd, out + 2, m) == 0) r = m;
                }
                close(fd);
            }
            if (!r) r = dns_fail(q, n, out + 2);
        }
        out[0] = (unsigned char)(r >> 8); out[1] = (unsigned char)r;
        if (write_ok(c, out, r + 2) != 0) break;
    }
    close(c);
    _exit(0);
}

/* One listener per container: sockets made inside its network namespace. */
#define DNS_LISTENERS 512
typedef struct { char ns[96]; char who[96]; int udp, tcp, seen; } dns_listener;
static dns_listener dns_ls[DNS_LISTENERS];
static int dns_nls = 0;
static volatile sig_atomic_t dns_hup = 0;
static void dns_on_hup(int sig) { (void)sig; dns_hup = 1; }

/* 127.0.0.11:53 (UDP and TCP) inside the namespace at path; 0 on success. */
static int dns_open_in(const char *ns, int *udp, int *tcp) {
    int self = open("/proc/self/ns/net", O_RDONLY | O_CLOEXEC);
    int target = open(ns, O_RDONLY | O_CLOEXEC);
    int ok = -1;
    *udp = *tcp = -1;
    if (self >= 0 && target >= 0 && setns(target, CLONE_NEWNET) == 0) {
        struct sockaddr_in sa = { .sin_family = AF_INET, .sin_port = htons(53) };
        inet_pton(AF_INET, "127.0.0.11", &sa.sin_addr);
        int one = 1;
        *udp = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
        *tcp = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
        setsockopt(*tcp, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
        if (*udp >= 0 && *tcp >= 0 && bind(*udp, (struct sockaddr *)&sa, sizeof(sa)) == 0 &&
            bind(*tcp, (struct sockaddr *)&sa, sizeof(sa)) == 0 && listen(*tcp, 64) == 0) ok = 0;
        if (setns(self, CLONE_NEWNET) != 0) { fprintf(stderr, "tnc-shim dns: cannot return to own namespace\n"); exit(1); }
    }
    if (ok != 0) { if (*udp >= 0) close(*udp); if (*tcp >= 0) close(*tcp); *udp = *tcp = -1; }
    if (self >= 0) close(self);
    if (target >= 0) close(target);
    return ok;
}

/* Matches the listeners to the "s" records: opens new ones, closes those of containers that are gone. */
static void dns_sync_listeners(void) {
    for (int i = 0; i < dns_nls; i++) dns_ls[i].seen = 0;
    for (int r = 0; r < dns_nrec; r++) {
        if (dns_recs[r].kind != 's') continue;
        int found = -1;
        for (int i = 0; i < dns_nls; i++) if (strcmp(dns_ls[i].ns, dns_recs[r].a) == 0) { found = i; break; }
        if (found >= 0) { dns_ls[found].seen = 1; snprintf(dns_ls[found].who, sizeof(dns_ls[found].who), "%s", dns_recs[r].b); continue; }
        if (dns_nls >= DNS_LISTENERS) continue;
        dns_listener *l = &dns_ls[dns_nls];
        if (dns_open_in(dns_recs[r].a, &l->udp, &l->tcp) != 0) continue;      /* namespace not there (yet): next reload */
        snprintf(l->ns, sizeof(l->ns), "%s", dns_recs[r].a);
        snprintf(l->who, sizeof(l->who), "%s", dns_recs[r].b);
        l->seen = 1;
        dns_nls++;
    }
    for (int i = 0; i < dns_nls; ) {
        if (dns_ls[i].seen) { i++; continue; }
        for (int p = 0; p < DNS_PENDING; p++)            /* forwards waiting to answer on it are dropped */
            if (dns_wait[p].fd >= 0 && dns_wait[p].lfd == dns_ls[i].udp) { close(dns_wait[p].fd); dns_wait[p].fd = -1; }
        close(dns_ls[i].udp); close(dns_ls[i].tcp);
        dns_ls[i] = dns_ls[--dns_nls];
    }
}

static int dns_main(int argc, char **argv) {
    if (argc != 4) { fprintf(stderr, "usage: tnc-shim dns <records> <upstream[,upstream…]>\n"); return 2; }
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_IGN);                            /* TCP children reap themselves */
    struct sigaction sa_hup = { .sa_handler = dns_on_hup };
    sigaction(SIGHUP, &sa_hup, NULL);                    /* no SA_RESTART: poll returns at once */
    dns_file = argv[2];
    for (char *s = strtok(argv[3], ","); s && dns_nup < 8; s = strtok(NULL, ",")) snprintf(dns_upstreams[dns_nup++], 64, "%s", s);
    for (int i = 0; i < DNS_PENDING; i++) dns_wait[i].fd = -1;
    static unsigned char buf[65536], out[65536];
    struct timespec synced = { 0, 0 };
    int retry = 0;

    for (;;) {
        dns_load();
        /* new records, a SIGHUP, or a namespace that was not there yet: match the listeners */
        if (dns_hup || retry || dns_mtime.tv_sec != synced.tv_sec || dns_mtime.tv_nsec != synced.tv_nsec) {
            dns_hup = 0;
            dns_sync_listeners();
            synced = dns_mtime;
            int want = 0;
            for (int r = 0; r < dns_nrec; r++) if (dns_recs[r].kind == 's') want++;
            retry = want > dns_nls;
        }

        struct pollfd fds[2 * DNS_LISTENERS + DNS_PENDING];
        int map[2 * DNS_LISTENERS + DNS_PENDING];       /* >=0 listener (udp), <= -2 listener (tcp, -(i)-2), >=100000 pending */
        int nf = 0;
        for (int i = 0; i < dns_nls; i++) {
            fds[nf] = (struct pollfd){ .fd = dns_ls[i].udp, .events = POLLIN }; map[nf++] = i;
            fds[nf] = (struct pollfd){ .fd = dns_ls[i].tcp, .events = POLLIN }; map[nf++] = -i - 2;
        }
        for (int i = 0; i < DNS_PENDING; i++) if (dns_wait[i].fd >= 0) { fds[nf] = (struct pollfd){ .fd = dns_wait[i].fd, .events = POLLIN }; map[nf++] = 100000 + i; }
        int r = poll(fds, (nfds_t)nf, 1000);
        if (r < 0 && errno != EINTR) break;
        if (r < 0) continue;                             /* SIGHUP: reload first */

        time_t now = time(NULL);
        for (int i = 0; i < DNS_PENDING; i++) {         /* upstream timeouts: next server, then SERVFAIL */
            dns_pending *p = &dns_wait[i];
            if (p->fd < 0 || now < p->deadline) continue;
            p->up++;
            if (dns_send_up(p) != 0) {
                size_t n = dns_fail(p->q, p->qlen, out);
                sendto(p->lfd, out, n, 0, (struct sockaddr *)&p->client, sizeof(p->client));
                close(p->fd); p->fd = -1;
            }
        }
        for (int f = 0; f < nf && r > 0; f++) {
            if (!fds[f].revents) continue;
            int m = map[f];
            if (m >= 100000) {                           /* an upstream answered */
                dns_pending *p = &dns_wait[m - 100000];
                if (p->fd < 0) continue;                 /* dropped when its container went away */
                ssize_t n = recv(p->fd, out, sizeof(out), 0);
                if (n > 0) sendto(p->lfd, out, (size_t)n, 0, (struct sockaddr *)&p->client, sizeof(p->client));
                close(p->fd); p->fd = -1;
            } else if (m >= 0) {                         /* a query over UDP */
                struct sockaddr_in from;
                socklen_t fl = sizeof(from);
                int lfd = dns_ls[m].udp;
                ssize_t n = recvfrom(lfd, buf, sizeof(buf), 0, (struct sockaddr *)&from, &fl);
                if (n < 12) continue;
                size_t a = dns_answer(buf, (size_t)n, dns_ls[m].who, out, 512);
                if (a) { sendto(lfd, out, a, 0, (struct sockaddr *)&from, fl); continue; }
                int slot = -1;
                for (int i = 0; i < DNS_PENDING; i++) if (dns_wait[i].fd < 0) { slot = i; break; }
                if (slot < 0 || n > 512) { size_t e = dns_fail(buf, (size_t)n, out); sendto(lfd, out, e, 0, (struct sockaddr *)&from, fl); continue; }
                dns_pending *p = &dns_wait[slot];
                p->lfd = lfd; p->client = from; p->up = 0; p->qlen = (size_t)n;
                memcpy(p->q, buf, (size_t)n);
                if (dns_send_up(p) != 0) {
                    size_t e = dns_fail(buf, (size_t)n, out);
                    sendto(lfd, out, e, 0, (struct sockaddr *)&from, fl);
                    if (p->fd >= 0) close(p->fd);
                    p->fd = -1;
                }
            } else {                                     /* a TCP connection */
                int i = -m - 2;
                int c = accept4(dns_ls[i].tcp, NULL, NULL, SOCK_CLOEXEC);
                if (c < 0) continue;
                char who[96];
                snprintf(who, sizeof(who), "%s", dns_ls[i].who);
                pid_t pid = fork();
                if (pid == 0) dns_tcp_child(c, who);
                close(c);
            }
        }
    }
    return 1;
}

/* ─── hostfwd mode (host alias, engine socket in containers) ─────────── */

#define HOSTFWD_CID  2        /* VMADDR_CID_HOST */
#ifndef SO_ORIGINAL_DST
#define SO_ORIGINAL_DST 80    /* linux/netfilter_ipv4.h, which clashes with netinet/in.h */
#endif
#define HOSTFWD_PORT 2376

static void relay_fds(int a, int b) {
    char buf[65536];
    int a_open = 1, b_open = 1;
    while (a_open || b_open) {
        struct pollfd fds[2] = { { .fd = a_open ? a : -1, .events = POLLIN }, { .fd = b_open ? b : -1, .events = POLLIN } };
        if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; break; }
        if (fds[0].revents) {
            ssize_t r = read(a, buf, sizeof(buf));
            if (r <= 0) { a_open = 0; shutdown(b, SHUT_WR); } else write_all(b, buf, (size_t)r);
        }
        if (fds[1].revents) {
            ssize_t r = read(b, buf, sizeof(buf));
            if (r <= 0) { b_open = 0; shutdown(a, SHUT_WR); } else write_all(a, buf, (size_t)r);
        }
    }
}

static void hostfwd_conn(int client, const char *token, const char *target) {
    int v = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_vm sa;
    memset(&sa, 0, sizeof(sa));
    sa.svm_family = AF_VSOCK;
    sa.svm_cid = HOSTFWD_CID;
    sa.svm_port = HOSTFWD_PORT;
    if (v < 0 || connect(v, (struct sockaddr *)&sa, sizeof(sa)) < 0) _exit(1);
    char hdr[512];
    int n = snprintf(hdr, sizeof(hdr), "TNC1 %s %s\n", token, target);
    write_all(v, hdr, (size_t)n);
    relay_fds(client, v);
    _exit(0);
}

/*
  tnc-shim hostfwd --token-file F [--tcp PORT] [--unix PATH]
  Streams from containers to the Mac, over vsock to tnc-vz, which hands them
  to the dock daemon. --tcp: connections iptables REDIRECTed here go to the
  Mac's same port (the original destination port, SO_ORIGINAL_DST).
  --unix: a socket that reaches the engine API (bind-mounted into containers
  that ask for the engine socket). Every stream starts with the token, which
  only the Linux host can read.
*/
static int hostfwd_main(int argc, char **argv) {
    const char *token_file = NULL, *unix_path = NULL;
    int tcp_port = 0;
    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--token-file") == 0 && i + 1 < argc) token_file = argv[++i];
        else if (strcmp(argv[i], "--tcp") == 0 && i + 1 < argc) tcp_port = atoi(argv[++i]);
        else if (strcmp(argv[i], "--unix") == 0 && i + 1 < argc) unix_path = argv[++i];
        else return 2;
    }
    if (!token_file) return 2;
    char token[128] = {0};
    int tf = open(token_file, O_RDONLY | O_CLOEXEC);
    if (tf < 0 || read(tf, token, sizeof(token) - 1) <= 0) { fprintf(stderr, "tnc-shim: cannot read %s\n", token_file); return 1; }
    close(tf);
    token[strcspn(token, "\r\n ")] = 0;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGCHLD, SIG_IGN);    /* children reaped automatically */

    int tfd = -1, ufd = -1;
    if (tcp_port > 0) {
        tfd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
        int one = 1;
        setsockopt(tfd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
        struct sockaddr_in a;
        memset(&a, 0, sizeof(a));
        a.sin_family = AF_INET;
        a.sin_port = htons((unsigned short)tcp_port);
        if (bind(tfd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(tfd, 128) < 0) { perror("tnc-shim: hostfwd tcp"); return 1; }
    }
    if (unix_path) {
        ufd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
        struct sockaddr_un a;
        memset(&a, 0, sizeof(a));
        a.sun_family = AF_UNIX;
        snprintf(a.sun_path, sizeof(a.sun_path), "%s", unix_path);
        unlink(unix_path);
        if (bind(ufd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(ufd, 128) < 0) { perror("tnc-shim: hostfwd unix"); return 1; }
        chmod(unix_path, 0666);
    }
    for (;;) {
        struct pollfd fds[2] = { { .fd = tfd, .events = POLLIN }, { .fd = ufd, .events = POLLIN } };
        if (poll(fds, 2, -1) < 0) { if (errno == EINTR) continue; return 1; }
        for (int k = 0; k < 2; k++) {
            if (!fds[k].revents) continue;
            int c = accept4(fds[k].fd, NULL, NULL, SOCK_CLOEXEC);
            if (c < 0) continue;
            char target[64];
            if (k == 0) {
                struct sockaddr_in orig;
                socklen_t len = sizeof(orig);
                if (getsockopt(c, SOL_IP, SO_ORIGINAL_DST, &orig, &len) != 0) { close(c); continue; }
                snprintf(target, sizeof(target), "tcp %u", (unsigned)ntohs(orig.sin_port));
            } else {
                snprintf(target, sizeof(target), "engine");
            }
            pid_t pid = fork();
            if (pid == 0) {
                if (tfd >= 0) close(tfd);
                if (ufd >= 0) close(ufd);
                hostfwd_conn(c, token, target);
            }
            close(c);
        }
    }
}

/* ─── idshift mode (userns-remap) ──────────────────────────────────────── */

/*
  tnc-shim idshift <dir> <uid base> <gid base> <size> to|from
  "to": an owner id below size becomes base + id (an image layer for a
  container whose root is host id base). "from": an id inside the range goes
  back to id - base (commit, export); ids outside it become 65534 (nobody).
  Symlinks are changed themselves; setuid/setgid bits, which chown clears,
  are put back.
*/
static unsigned long shift_ubase, shift_gbase, shift_size;
static int shift_to;
static unsigned long shift_id(unsigned long id, unsigned long base) {
    /* an id the range cannot hold becomes the range's nobody (65534, or its last id) */
    if (shift_to) return base + (id < shift_size ? id : shift_size > 65534 ? 65534 : shift_size - 1);
    return id >= base && id < base + shift_size ? id - base : 65534;
}
static int shift_cb(const char *path, const struct stat *st, int flag, struct FTW *ftw) {
    (void)flag; (void)ftw;
    if (lchown(path, (uid_t)shift_id(st->st_uid, shift_ubase), (gid_t)shift_id(st->st_gid, shift_gbase)) != 0 && errno != ENOENT) {
        fprintf(stderr, "tnc-shim: chown %s: %s\n", path, strerror(errno));
        return 1;
    }
    if (!S_ISLNK(st->st_mode) && (st->st_mode & (S_ISUID | S_ISGID))) chmod(path, st->st_mode & 07777);
    return 0;
}
static int idshift_main(char **argv) {
    char *e1, *e2, *e3;
    shift_ubase = strtoul(argv[3], &e1, 10);
    shift_gbase = strtoul(argv[4], &e2, 10);
    shift_size = strtoul(argv[5], &e3, 10);
    if (*e1 || *e2 || *e3 || shift_size == 0) return 2;
    if (strcmp(argv[6], "to") == 0) shift_to = 1;
    else if (strcmp(argv[6], "from") == 0) shift_to = 0;
    else return 2;
    return nftw(argv[2], shift_cb, 64, FTW_PHYS) == 0 ? 0 : 1;
}

/* ─── muxlisten mode (RUN --mount=type=ssh) ────────────────────────────── */

/*
  tnc-shim muxlisten <socket>
  Listens on a unix socket and carries every connection over stdin/stdout as
  frames [type u8][channel u32 BE][length u32 BE][payload]: 1 open, 2 data,
  3 close. The daemon on the other end ties them to the client's SSH agent.
  Says "listening" on stderr when ready; stdin closing ends it (and removes
  the socket).
*/
#define MUX_MAX 64
static void mux_send(int type, unsigned ch, const char *p, unsigned n) {
    unsigned char h[9];
    h[0] = (unsigned char)type;
    h[1] = ch >> 24; h[2] = ch >> 16; h[3] = ch >> 8; h[4] = ch;
    h[5] = n >> 24;  h[6] = n >> 16;  h[7] = n >> 8;  h[8] = n;
    write_all(1, (const char *)h, 9);
    if (n) write_all(1, p, n);
}

static int muxlisten_main(const char *path) {
    signal(SIGPIPE, SIG_IGN);
    int lfd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct sockaddr_un a;
    memset(&a, 0, sizeof(a));
    a.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(a.sun_path)) { fprintf(stderr, "tnc-shim: socket path too long\n"); return 1; }
    strcpy(a.sun_path, path);
    unlink(path);
    if (lfd < 0 || bind(lfd, (struct sockaddr *)&a, sizeof(a)) < 0 || listen(lfd, 16) < 0) { perror("tnc-shim: muxlisten"); return 1; }
    fprintf(stderr, "listening\n");
    int fds[MUX_MAX];
    unsigned ids[MUX_MAX];
    for (int i = 0; i < MUX_MAX; i++) fds[i] = -1;
    unsigned next = 1;
    static unsigned char in[1 << 17];
    size_t have = 0;
    char buf[32768];
    for (;;) {
        struct pollfd p[MUX_MAX + 2];
        int map[MUX_MAX + 2];
        int n = 0;
        p[n].fd = 0;   p[n].events = POLLIN; map[n++] = -1;
        p[n].fd = lfd; p[n].events = POLLIN; map[n++] = -2;
        for (int i = 0; i < MUX_MAX; i++) if (fds[i] >= 0) { p[n].fd = fds[i]; p[n].events = POLLIN; map[n++] = i; }
        if (poll(p, (nfds_t)n, -1) < 0) { if (errno == EINTR) continue; break; }
        for (int k = 0; k < n; k++) {
            if (!p[k].revents) continue;
            if (map[k] == -2) {
                int c = accept4(lfd, NULL, NULL, SOCK_CLOEXEC);
                if (c < 0) continue;
                int slot = -1;
                for (int i = 0; i < MUX_MAX; i++) if (fds[i] < 0) { slot = i; break; }
                if (slot < 0) { close(c); continue; }
                fds[slot] = c; ids[slot] = next++;
                mux_send(1, ids[slot], NULL, 0);
            } else if (map[k] == -1) {
                ssize_t r = read(0, in + have, sizeof(in) - have);
                if (r <= 0) { unlink(path); return 0; }
                have += (size_t)r;
                size_t off = 0;
                while (have - off >= 9) {
                    unsigned char *h = in + off;
                    unsigned ch = ((unsigned)h[1] << 24) | ((unsigned)h[2] << 16) | ((unsigned)h[3] << 8) | h[4];
                    unsigned len = ((unsigned)h[5] << 24) | ((unsigned)h[6] << 16) | ((unsigned)h[7] << 8) | h[8];
                    if (len > sizeof(in) - 9) { unlink(path); return 1; }
                    if (have - off < 9 + (size_t)len) break;
                    for (int i = 0; i < MUX_MAX; i++) {
                        if (fds[i] < 0 || ids[i] != ch) continue;
                        if (h[0] == 2) write_all(fds[i], (const char *)h + 9, len);
                        else if (h[0] == 3) { close(fds[i]); fds[i] = -1; }
                        break;
                    }
                    off += 9 + (size_t)len;
                }
                memmove(in, in + off, have - off);
                have -= off;
            } else {
                int i = map[k];
                if (fds[i] < 0 || fds[i] != p[k].fd) continue;   /* closed (or reused) during this round */
                ssize_t r = read(fds[i], buf, sizeof(buf));
                if (r <= 0) { close(fds[i]); fds[i] = -1; mux_send(3, ids[i], NULL, 0); }
                else mux_send(2, ids[i], buf, (unsigned)r);
            }
        }
    }
    unlink(path);
    return 1;
}

/* ─── init mode (run --init) ───────────────────────────────────────────── */

/*
  PID 1 inside a container: runs the command, forwards every signal to it,
  reaps orphaned children (no zombies) and exits with the command's code.
*/
static int init_main(int argc, char **argv) {
    int i = 2;
    if (i < argc && strcmp(argv[i], "--") == 0) i++;
    if (i >= argc) { fprintf(stderr, "usage: tnc-init -- <command> [args...]\n"); return 2; }
    sigset_t all, old;
    sigfillset(&all);
    sigprocmask(SIG_BLOCK, &all, &old);
    pid_t child = fork();
    if (child < 0) { perror("tnc-init: fork"); return 1; }
    if (child == 0) {
        sigprocmask(SIG_SETMASK, &old, NULL);
        execvp(argv[i], argv + i);
        fprintf(stderr, "tnc-init: exec %s: %s\n", argv[i], strerror(errno));
        _exit(errno == ENOENT ? 127 : 126);
    }
    for (;;) {
        siginfo_t si;
        int sig = sigwaitinfo(&all, &si);
        if (sig < 0) { if (errno == EINTR) continue; return 1; }
        if (sig != SIGCHLD) { kill(child, sig); continue; }
        int status;
        pid_t p;
        while ((p = waitpid(-1, &status, WNOHANG)) > 0) {
            if (p == child) return exit_code_of(status);
        }
    }
}

/* ─── supervisor mode ──────────────────────────────────────────────────── */

static void usage(void) {
    fprintf(stderr, "usage: tnc-shim --log <file> --exit <file> [--stdin <fifo>] [--ctl <fifo>] [--console <sock>] -- <command> [args...]\n");
    exit(2);
}

int main(int argc, char **argv) {
    if (argc == 5 && strcmp(argv[1], "setxattr") == 0) {
        if (lsetxattr(argv[2], argv[3], argv[4], strlen(argv[4]), 0) != 0) {
            fprintf(stderr, "tnc-shim: setxattr %s: %s\n", argv[2], strerror(errno));
            return 1;
        }
        return 0;
    }
    if (argc == 3 && strcmp(argv[1], "oci-whiteouts") == 0) {
        return nftw(argv[2], whiteout_cb, 64, FTW_PHYS) == 0 ? 0 : 1;
    }
    if (argc > 1 && strcmp(argv[1], "relay") == 0) return relay_main(argc, argv);
    if (argc > 1 && strcmp(argv[1], "inroot") == 0) return inroot_main(argc, argv);
    if (argc > 1 && strcmp(argv[1], "init") == 0) return init_main(argc, argv);
    if (argc > 1 && strcmp(argv[1], "hostfwd") == 0) return hostfwd_main(argc, argv);
    if (argc > 1 && strcmp(argv[1], "dns") == 0) return dns_main(argc, argv);
    if (argc == 3 && strcmp(argv[1], "muxlisten") == 0) return muxlisten_main(argv[2]);
    if (argc == 7 && strcmp(argv[1], "idshift") == 0) return idshift_main(argv);
    if (argc == 4 && strcmp(argv[1], "udp") == 0) return udp_main(argv[2], argv[3]);
    if (argc == 4 && strcmp(argv[1], "connect") == 0) return connect_main(argv[2], argv[3]);
    if (argc == 4 && strcmp(argv[1], "probe") == 0) {
        int fd = tcp_connect(argv[2], argv[3], 1000);
        if (fd < 0) return 1;
        close(fd);
        return 0;
    }

    const char *log_path = NULL, *exit_path = NULL, *stdin_path = NULL, *ctl_path = NULL, *console = NULL;
    long stdio_uid = -1, stdio_gid = -1;
    int i = 1;
    for (; i < argc; i++) {
        if (strcmp(argv[i], "--log") == 0 && i + 1 < argc)          log_path = argv[++i];
        else if (strcmp(argv[i], "--exit") == 0 && i + 1 < argc)    exit_path = argv[++i];
        else if (strcmp(argv[i], "--stdin") == 0 && i + 1 < argc)   stdin_path = argv[++i];
        else if (strcmp(argv[i], "--ctl") == 0 && i + 1 < argc)     ctl_path = argv[++i];
        else if (strcmp(argv[i], "--console") == 0 && i + 1 < argc) console = argv[++i];
        else if (strcmp(argv[i], "--log-max-bytes") == 0 && i + 1 < argc) log_max_bytes = atoll(argv[++i]);
        else if (strcmp(argv[i], "--log-max-files") == 0 && i + 1 < argc) log_max_files = atoi(argv[++i]);
        else if (strcmp(argv[i], "--stdio-owner") == 0 && i + 1 < argc) {
            if (sscanf(argv[++i], "%ld:%ld", &stdio_uid, &stdio_gid) != 2) usage();
        }
        else if (strcmp(argv[i], "--") == 0) { i++; break; }
        else usage();
    }
    if (!log_path || !exit_path || i >= argc) usage();
    if (log_max_files < 1) log_max_files = 1;
    log_file = log_path;
    char **cmd = argv + i;

    int status_pipe[2];
    if (pipe2(status_pipe, O_CLOEXEC) < 0) { perror("tnc-shim: pipe"); return 1; }

    pid_t first = fork();
    if (first < 0) { perror("tnc-shim: fork"); return 1; }
    if (first > 0) {
        close(status_pipe[1]);
        waitpid(first, NULL, 0);
        char msg[512] = {0};
        ssize_t n = read(status_pipe[0], msg, sizeof(msg) - 1);
        if (n >= 2 && strncmp(msg, "ok", 2) == 0) return 0;
        fprintf(stderr, "tnc-shim: %s\n", n > 0 ? msg : "supervisor failed to start");
        return 1;
    }

    setsid();
    pid_t second = fork();
    if (second < 0) _exit(1);
    if (second > 0) _exit(0);

    close(status_pipe[0]);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGHUP, SIG_IGN);
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) { dup2(devnull, 0); dup2(devnull, 1); dup2(devnull, 2); if (devnull > 2) close(devnull); }

    log_fd = open(log_path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (log_fd < 0) {
        dprintf(status_pipe[1], "cannot open log %s: %s", log_path, strerror(errno));
        _exit(1);
    }
    struct stat lst;
    if (fstat(log_fd, &lst) == 0) log_size = lst.st_size;

    /* stdin FIFO: we also hold a writer so it never reads EOF; "eof" on ctl ends stdin */
    int fifo_in = -1, fifo_keep = -1, ctl_fd = -1;
    if (stdin_path) {
        fifo_in = open(stdin_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
        fifo_keep = open(stdin_path, O_WRONLY | O_CLOEXEC);
        if (fifo_in < 0 || fifo_keep < 0) { dprintf(status_pipe[1], "stdin fifo %s: %s", stdin_path, strerror(errno)); _exit(1); }
    }
    if (ctl_path) {
        ctl_fd = open(ctl_path, O_RDWR | O_NONBLOCK | O_CLOEXEC);
        if (ctl_fd < 0) { dprintf(status_pipe[1], "ctl fifo %s: %s", ctl_path, strerror(errno)); _exit(1); }
    }
    int console_fd = -1;
    if (console && (console_fd = console_listen(console)) < 0) {
        dprintf(status_pipe[1], "console socket %s: %s", console, strerror(errno));
        _exit(1);
    }

    int out_pipe[2] = { -1, -1 }, err_pipe[2] = { -1, -1 }, in_pipe[2] = { -1, -1 }, exec_pipe[2];
    if (pipe2(exec_pipe, O_CLOEXEC) < 0 ||
        (!console && (pipe2(out_pipe, O_CLOEXEC) < 0 || pipe2(err_pipe, O_CLOEXEC) < 0)) ||
        (!console && stdin_path && pipe2(in_pipe, O_CLOEXEC) < 0)) {
        dprintf(status_pipe[1], "pipe: %s", strerror(errno));
        _exit(1);
    }

    pid_t child = fork();
    if (child < 0) { dprintf(status_pipe[1], "fork: %s", strerror(errno)); _exit(1); }
    if (child == 0) {
        if (!console) {
            dup2(out_pipe[1], 1);
            dup2(err_pipe[1], 2);
            if (in_pipe[0] >= 0) dup2(in_pipe[0], 0);
            if (stdio_uid >= 0) {
                fchown(1, (uid_t)stdio_uid, (gid_t)stdio_gid);
                fchown(2, (uid_t)stdio_uid, (gid_t)stdio_gid);
                if (in_pipe[0] >= 0) fchown(0, (uid_t)stdio_uid, (gid_t)stdio_gid);
            }
        }
        execvp(cmd[0], cmd);
        int e = errno;
        write_all(exec_pipe[1], (char *)&e, sizeof(e));
        _exit(127);
    }
    if (!console) { close(out_pipe[1]); close(err_pipe[1]); }
    if (in_pipe[0] >= 0) close(in_pipe[0]);
    close(exec_pipe[1]);

    int exec_errno = 0;
    if (read(exec_pipe[0], &exec_errno, sizeof(exec_errno)) == sizeof(exec_errno)) {
        dprintf(status_pipe[1], "exec %s: %s", cmd[0], strerror(exec_errno));
        waitpid(child, NULL, 0);
        _exit(1);
    }
    close(exec_pipe[0]);
    write_all(status_pipe[1], "ok", 2);
    close(status_pipe[1]);

    Stream out = { .fd = out_pipe[0], .name = "stdout" };
    Stream err = { .fd = err_pipe[0], .name = "stderr" };
    int open_streams = 2;
    int stdin_target = in_pipe[1];
    if (console) {
        /* TTY: one stream (the pty master), logged as stdout */
        int master = console_receive(console_fd, child, 10000);
        close(console_fd);
        unlink(console);
        out.fd = master;
        err.fd = -1;
        open_streams = master >= 0 ? 1 : 0;
        stdin_target = master >= 0 ? dup(master) : -1;
    }

    char buf[16384], acc[512];
    size_t acc_len = 0;
    while (open_streams > 0) {
        struct pollfd fds[4];
        int nf = 0, oi = -1, ei = -1, si = -1, ci = -1;
        if (out.fd >= 0) { oi = nf; fds[nf++] = (struct pollfd){ .fd = out.fd, .events = POLLIN }; }
        if (err.fd >= 0) { ei = nf; fds[nf++] = (struct pollfd){ .fd = err.fd, .events = POLLIN }; }
        if (fifo_in >= 0 && stdin_target >= 0) { si = nf; fds[nf++] = (struct pollfd){ .fd = fifo_in, .events = POLLIN }; }
        if (ctl_fd >= 0) { ci = nf; fds[nf++] = (struct pollfd){ .fd = ctl_fd, .events = POLLIN }; }
        if (poll(fds, (nfds_t)nf, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (oi >= 0 && fds[oi].revents && !pump(&out, console != NULL)) { close(out.fd); out.fd = -1; open_streams--; }
        if (ei >= 0 && fds[ei].revents && !pump(&err, 0)) { close(err.fd); err.fd = -1; open_streams--; }
        if (si >= 0 && fds[si].revents) {
            ssize_t r = read(fifo_in, buf, sizeof(buf));
            if (r > 0) write_all(stdin_target, buf, (size_t)r);
        }
        if (ci >= 0 && fds[ci].revents) read_ctl(ctl_fd, acc, &acc_len, sizeof(acc), console ? out.fd : -1, &stdin_target);
    }

    int status = 0;
    while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
    int code = exit_code_of(status);
    if (fifo_keep >= 0) close(fifo_keep);
    fsync(log_fd);
    close(log_fd);
    write_exit_file(exit_path, code);
    return 0;
}
