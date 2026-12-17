/* async-vfs-runtime: WASI 向け socket 互換ヘッダ。
 * wasi-libc sysroot には sys/socket.h / netinet/in.h / arpa/inet.h の
 * 宣言と、accept / recv / send / shutdown / getsockopt / poll /
 * htons / inet_* の実体（preview1 sock_* / poll_oneoff 経由）があるが、
 * socket / bind / listen / connect / sendto / recvfrom / setsockopt /
 * getsockname / getpeername は宣言も実体も無い。本ヘッダと同梱スタブ
 * (socket.c) が不足分を avfs_net WASI 拡張 import 経由で SAB localhost
 * TCP/UDP 中核（src/net/sockets.js）へ接続する。
 * 使い方: このヘッダを include パスに置いて #include "socket.h" し、
 * socket.c を一緒にコンパイル・リンクする。再コンパイル＋スタブ
 * リンクが前提で、無改造 wasm バイナリは対象外。
 *
 * 定数・型は wasi-libc sysroot のものを使う（SOCK_STREAM=6,
 * SOCK_DGRAM=5, AF_INET=1, SHUT_RD=1, SHUT_WR=2, SHUT_RDWR=3,
 * SOL_SOCKET=0x7fffffff 等。Linux 値とは異なるので数値を直書きしない
 * こと）。sockaddr_in は sysroot 定義（sin_family / sin_port /
 * sin_addr、サイズ 16）。
 *
 * 制限:
 * - アドレスは 127.0.0.1 / 0.0.0.0（INADDR_ANY）のみ。それ以外は
 *   EADDRNOTAVAIL。AF_INET6 は EAFNOSUPPORT。名前解決は無い
 *   （getaddrinfo 未提供。"localhost" は inet_aton では引けない）。
 * - 同時ソケット数はプロセスあたり 8（スロット上限）。close で返却。
 * - TCP bind は listen まで保留されるため、bind 時点で EADDRINUSE は
 *   出ず listen で出る。bind(0) のエフェメラル割当も listen まで
 *   遅れる。非 0 ポートを bind してからの connect は ENOTSUP。
 * - accept のアドレス出力はスタブ側で埋める（libc 実体は埋めない
 *   ため accept / accept4 / getsockopt もスタブで定義する）。
 * - SO_REUSEADDR 等の setsockopt は受理のみ（no-op）。
 *   SO_RCVTIMEO / SO_SNDTIMEO は実効化される。
 */
#ifndef _AVFS_SOCKET_H
#define _AVFS_SOCKET_H

#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

/* wasip1 sysroot に無い定数の補完（値は Linux 互換）。 */
#ifndef MSG_DONTWAIT
#define MSG_DONTWAIT 0x40
#endif
#ifndef MSG_NOSIGNAL
#define MSG_NOSIGNAL 0x4000
#endif
#ifndef SOMAXCONN
#define SOMAXCONN 128
#endif
#ifndef SO_REUSEADDR
#define SO_REUSEADDR 2
#endif
#ifndef SO_ERROR
#define SO_ERROR 4
#endif
#ifndef SO_DONTROUTE
#define SO_DONTROUTE 5
#endif
#ifndef SO_BROADCAST
#define SO_BROADCAST 6
#endif
#ifndef SO_SNDBUF
#define SO_SNDBUF 7
#endif
#ifndef SO_RCVBUF
#define SO_RCVBUF 8
#endif
#ifndef SO_KEEPALIVE
#define SO_KEEPALIVE 9
#endif
#ifndef SO_OOBINLINE
#define SO_OOBINLINE 10
#endif
#ifndef SO_LINGER
#define SO_LINGER 13
#endif
#ifndef SO_REUSEPORT
#define SO_REUSEPORT 15
#endif
#ifndef SO_ACCEPTCONN
#define SO_ACCEPTCONN 30
#endif
#ifndef SO_RCVTIMEO
#define SO_RCVTIMEO 66
#endif
#ifndef SO_SNDTIMEO
#define SO_SNDTIMEO 67
#endif
#ifndef IPPROTO_TCP
#define IPPROTO_TCP 6
#endif
#ifndef IPPROTO_UDP
#define IPPROTO_UDP 17
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* 以下は wasi-libc に宣言が無いものの宣言。実装は socket.c。
 * accept / accept4 / getsockopt は sysroot に宣言があるが、libc 実体
 * の不足（アドレス出力なし・SO_TYPE のみ）を補うため socket.c で
 * 定義する。recv / send / shutdown / poll / htons / ntohs / htonl /
 * ntohl / inet_addr / inet_ntoa / inet_pton / inet_ntop は sysroot
 * 宣言＋libc 実体（sock_* / poll_oneoff 経由）をそのまま使う。
 * read / write / close も通常の WASI fd 経由で動く。 */
int socket(int domain, int type, int protocol);
int bind(int fd, const struct sockaddr *addr, socklen_t len);
int listen(int fd, int backlog);
int connect(int fd, const struct sockaddr *addr, socklen_t len);
ssize_t sendto(int fd, const void *buf, size_t len, int flags,
               const struct sockaddr *addr, socklen_t addr_len);
ssize_t recvfrom(int fd, void *buf, size_t len, int flags,
                 struct sockaddr *addr, socklen_t *addr_len);
int setsockopt(int fd, int level, int optname,
               const void *optval, socklen_t optlen);
int getsockname(int fd, struct sockaddr *addr, socklen_t *len);
int getpeername(int fd, struct sockaddr *addr, socklen_t *len);

/* avfs_net 拡張が使えるか（1=可）。 */
int avfs_net_available(void);

#ifdef __cplusplus
}
#endif

#endif /* _AVFS_SOCKET_H */
