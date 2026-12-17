/* async-vfs-runtime: WASI 向け socket スタブ実装。
 * avfs_net WASI 拡張 import 経由で SAB localhost TCP/UDP 中核へ接続
 * する。socket.h と合わせてコンパイル・リンクすること。
 *
 * ここで定義するのは wasi-libc に実体が無いもの
 * （socket / bind / listen / connect / sendto / recvfrom / setsockopt /
 * getsockname / getpeername / inet_aton）に加え、libc 実体では
 * アドレス出力が埋まらない accept / accept4 と、SO_TYPE しか
 * 返せない getsockopt（どちらも libc アーカイブの当該メンバは
 * そのシンボルだけを定義するため、こちらで定義しても重複しない）。
 * recv / send / shutdown / poll / htons / inet_addr 等は libc 実体が
 * preview1 sock_* / poll_oneoff を呼ぶため、ホスト側
 * （src/runtimes/wasi.js）の sock_* 実装でそのまま動く。
 * ソケット fd は通常の WASI fd なので read / write / close / fcntl
 * (O_NONBLOCK) もそのまま使える。
 */
#include "socket.h"
#include <errno.h>
#include <stddef.h>
#include <string.h>

__attribute__((import_module("avfs_net"), import_name("available")))
extern int __avfs_net_available(void);
__attribute__((import_module("avfs_net"), import_name("socket")))
extern int __avfs_socket(int type, int flags, int *fd);
__attribute__((import_module("avfs_net"), import_name("bind")))
extern int __avfs_bind(int fd, int port, unsigned addr);
__attribute__((import_module("avfs_net"), import_name("listen")))
extern int __avfs_listen(int fd, int backlog);
__attribute__((import_module("avfs_net"), import_name("connect")))
extern int __avfs_connect(int fd, int port, unsigned addr);
__attribute__((import_module("avfs_net"), import_name("accept")))
extern int __avfs_accept(int fd, int flags, int *new_fd, int *sockaddr);
__attribute__((import_module("avfs_net"), import_name("send")))
extern int __avfs_send(int fd, const void *buf, int len, int flags, int *n);
__attribute__((import_module("avfs_net"), import_name("recv")))
extern int __avfs_recv(int fd, void *buf, int len, int flags, int *n);
__attribute__((import_module("avfs_net"), import_name("sendto")))
extern int __avfs_sendto(int fd, const void *buf, int len, int flags,
                         int port, unsigned addr, int *n);
__attribute__((import_module("avfs_net"), import_name("recvfrom")))
extern int __avfs_recvfrom(int fd, void *buf, int len, int flags,
                           int *sockaddr, int *n);
__attribute__((import_module("avfs_net"), import_name("setsockopt")))
extern int __avfs_setsockopt(int fd, int level, int optname,
                             const void *optval, int optlen);
__attribute__((import_module("avfs_net"), import_name("getsockopt")))
extern int __avfs_getsockopt(int fd, int level, int optname,
                             void *optval, int *optlen);
__attribute__((import_module("avfs_net"), import_name("getsockname")))
extern int __avfs_getsockname(int fd, int *sockaddr);
__attribute__((import_module("avfs_net"), import_name("getpeername")))
extern int __avfs_getpeername(int fd, int *sockaddr);

int avfs_net_available(void) { return __avfs_net_available(); }

static int fail_with(int e) {
  errno = e;
  return -1;
}

/* sockaddr_in からポート（ホストオーダー）と s_addr 生値を取り出す。 */
static int parse_addr(const struct sockaddr *addr, socklen_t len,
                      int *port, unsigned *addr_value) {
  if (!addr) return EINVAL;
  if (len < sizeof(sa_family_t)) return EINVAL;
  if (addr->sa_family == AF_INET6) return EAFNOSUPPORT;
  if (addr->sa_family != AF_INET && addr->sa_family != AF_UNSPEC) {
    return EAFNOSUPPORT;
  }
  if (len < offsetof(struct sockaddr_in, sin_addr) + sizeof(struct in_addr)) {
    return EINVAL;
  }
  const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
  const unsigned char *port_bytes = (const unsigned char *)&in->sin_port;
  *port = (port_bytes[0] << 8) | port_bytes[1];
  *addr_value = in->sin_addr.s_addr;
  return 0;
}

/* avfs の [port, s_addr 生値] を sockaddr_in へ書く。 */
static void fill_addr(struct sockaddr *addr, socklen_t *len,
                      const int sockaddr[2]) {
  if (!addr || !len) return;
  struct sockaddr_in in;
  memset(&in, 0, sizeof(in));
  in.sin_family = AF_INET;
  unsigned char *port_bytes = (unsigned char *)&in.sin_port;
  port_bytes[0] = (unsigned char)(sockaddr[0] >> 8);
  port_bytes[1] = (unsigned char)sockaddr[0];
  in.sin_addr.s_addr = (in_addr_t)sockaddr[1];
  socklen_t capacity = *len;
  socklen_t copy = capacity < sizeof(in) ? capacity : sizeof(in);
  memcpy(addr, &in, copy);
  *len = sizeof(in);
}

/* MSG_* -> avfs flags（PEEK=1, WAITALL=2, DONTWAIT=4）。 */
static int translate_flags(int flags) {
  int out = 0;
  if (flags & MSG_PEEK) out |= 1;
  if (flags & MSG_WAITALL) out |= 2;
  if (flags & MSG_DONTWAIT) out |= 4;
  return out;
}

int socket(int domain, int type, int protocol) {
  if (domain != AF_INET && domain != AF_UNSPEC) {
    return fail_with(EAFNOSUPPORT);
  }
  int nonblock = (type & SOCK_NONBLOCK) != 0;
  int base = type & ~(SOCK_NONBLOCK | SOCK_CLOEXEC);
  int avfs_type;
  if (base == SOCK_STREAM) {
    avfs_type = 1;
    if (protocol != 0 && protocol != IPPROTO_TCP) {
      return fail_with(EPROTONOSUPPORT);
    }
  } else if (base == SOCK_DGRAM) {
    avfs_type = 2;
    if (protocol != 0 && protocol != IPPROTO_UDP) {
      return fail_with(EPROTONOSUPPORT);
    }
  } else {
    return fail_with(EPROTONOSUPPORT);
  }
  int fd = -1;
  int e = __avfs_socket(avfs_type, nonblock ? 1 : 0, &fd);
  if (e != 0) return fail_with(e);
  return fd;
}

int bind(int fd, const struct sockaddr *addr, socklen_t len) {
  int port;
  unsigned addr_value;
  int e = parse_addr(addr, len, &port, &addr_value);
  if (e != 0) return fail_with(e);
  e = __avfs_bind(fd, port, addr_value);
  if (e != 0) return fail_with(e);
  return 0;
}

int listen(int fd, int backlog) {
  int e = __avfs_listen(fd, backlog);
  if (e != 0) return fail_with(e);
  return 0;
}

int connect(int fd, const struct sockaddr *addr, socklen_t len) {
  if (!addr) {
    /* UDP の connect 解除。 */
    int e = __avfs_connect(fd, -1, 0);
    if (e != 0) return fail_with(e);
    return 0;
  }
  int port;
  unsigned addr_value;
  int e = parse_addr(addr, len, &port, &addr_value);
  if (e != 0) return fail_with(e);
  e = __avfs_connect(fd, port, addr_value);
  if (e != 0) return fail_with(e);
  return 0;
}

ssize_t sendto(int fd, const void *buf, size_t len, int flags,
               const struct sockaddr *addr, socklen_t addr_len) {
  int n = 0;
  int e;
  if (!addr) {
    e = __avfs_send(fd, buf, (int)len, translate_flags(flags), &n);
  } else {
    int port;
    unsigned addr_value;
    e = parse_addr(addr, addr_len, &port, &addr_value);
    if (e != 0) return fail_with(e);
    e = __avfs_sendto(fd, buf, (int)len, translate_flags(flags),
                      port, addr_value, &n);
  }
  if (e != 0) return fail_with(e);
  return n;
}

ssize_t recvfrom(int fd, void *buf, size_t len, int flags,
                 struct sockaddr *addr, socklen_t *addr_len) {
  int sockaddr[2] = {0, 0};
  int n = 0;
  int e = addr
      ? __avfs_recvfrom(fd, buf, (int)len, translate_flags(flags),
                        sockaddr, &n)
      : __avfs_recv(fd, buf, (int)len, translate_flags(flags), &n);
  if (e != 0) return fail_with(e);
  if (addr) fill_addr(addr, addr_len, sockaddr);
  return n;
}

int accept4(int fd, struct sockaddr *addr, socklen_t *len, int flags) {
  if (flags & ~(SOCK_NONBLOCK | SOCK_CLOEXEC)) return fail_with(EINVAL);
  int sockaddr[2] = {0, 0};
  int new_fd = -1;
  int e = __avfs_accept(fd, (flags & SOCK_NONBLOCK) ? 1 : 0,
                        &new_fd, addr ? sockaddr : NULL);
  if (e != 0) return fail_with(e);
  if (addr) fill_addr(addr, len, sockaddr);
  return new_fd;
}

int accept(int fd, struct sockaddr *addr, socklen_t *len) {
  return accept4(fd, addr, len, 0);
}

int setsockopt(int fd, int level, int optname,
               const void *optval, socklen_t optlen) {
  int e = __avfs_setsockopt(fd, level, optname, optval, (int)optlen);
  if (e != 0) return fail_with(e);
  return 0;
}

int getsockopt(int fd, int level, int optname,
               void *optval, socklen_t *optlen) {
  if (!optval || !optlen) return fail_with(EINVAL);
  int len = (int)*optlen;
  int e = __avfs_getsockopt(fd, level, optname, optval, &len);
  if (e != 0) return fail_with(e);
  *optlen = (socklen_t)len;
  return 0;
}

int getsockname(int fd, struct sockaddr *addr, socklen_t *len) {
  int sockaddr[2] = {0, 0};
  int e = __avfs_getsockname(fd, sockaddr);
  if (e != 0) return fail_with(e);
  fill_addr(addr, len, sockaddr);
  return 0;
}

int getpeername(int fd, struct sockaddr *addr, socklen_t *len) {
  int sockaddr[2] = {0, 0};
  int e = __avfs_getpeername(fd, sockaddr);
  if (e != 0) return fail_with(e);
  fill_addr(addr, len, sockaddr);
  return 0;
}

/* wasi-libc に実体が無い inet_aton の最小実装（a.b.c.d のみ）。 */
int inet_aton(const char *cp, struct in_addr *inp) {
  unsigned char octets[4];
  const char *p = cp;
  for (int i = 0; i < 4; i++) {
    if (*p < '0' || *p > '9') return 0;
    int value = 0;
    while (*p >= '0' && *p <= '9') {
      value = value * 10 + (*p - '0');
      if (value > 255) return 0;
      p++;
    }
    octets[i] = (unsigned char)value;
    if (i < 3) {
      if (*p != '.') return 0;
      p++;
    }
  }
  if (*p != '\0') return 0;
  if (inp) memcpy(&inp->s_addr, octets, 4);
  return 1;
}
