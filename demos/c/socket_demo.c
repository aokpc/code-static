/* C socket デモ: TCP echo を 1 プロセス内で自己完結させる。
 *
 * コンパイル・実行 (workspace/demos をカレントにして):
 *   clang c/socket_demo.c /usr/share/avfs-guest/socket.c -o /tmp/sock
 *   /tmp/sock
 *
 * guest スタブ (socket.c) を一緒にリンクし、ヘッダは
 * #include "socket.h" (/usr/include/socket.h)。アドレスは
 * 127.0.0.1 のみ。スレッドや fork は使わず、listen 後に同一
 * プロセスで connect してから accept する (connect は accept 前に
 * 完了し、接続は listen の backlog に積まれる)。
 */
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#include "socket.h"

static int send_all(int fd, const char *buf, size_t len) {
  while (len > 0) {
    ssize_t n = send(fd, buf, len, 0);
    if (n <= 0) return -1;
    buf += n;
    len -= (size_t)n;
  }
  return 0;
}

static int recv_exact(int fd, char *buf, size_t len) {
  size_t got = 0;
  while (got < len) {
    ssize_t n = recv(fd, buf + got, len - got, 0);
    if (n <= 0) return -1;
    got += (size_t)n;
  }
  return 0;
}

static struct sockaddr_in loopback_addr(int port) {
  struct sockaddr_in addr;
  memset(&addr, 0, sizeof(addr));
  addr.sin_family = AF_INET;
  addr.sin_port = htons((unsigned short)port);
  addr.sin_addr.s_addr = inet_addr("127.0.0.1");
  return addr;
}

int main(void) {
  if (!avfs_net_available()) {
    fprintf(stderr, "avfs_net is not available\n");
    return 1;
  }

  int listener = socket(AF_INET, SOCK_STREAM, 0);
  if (listener < 0) {
    perror("socket(listener)");
    return 1;
  }
  struct sockaddr_in addr = loopback_addr(0); /* 空きポートを自動割当 */
  if (bind(listener, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("bind");
    return 1;
  }
  if (listen(listener, 1) < 0) {
    perror("listen");
    return 1;
  }
  /* bind(0) のエフェメラル割当は listen 時点で決まる */
  socklen_t addr_len = sizeof(addr);
  if (getsockname(listener, (struct sockaddr *)&addr, &addr_len) < 0) {
    perror("getsockname");
    return 1;
  }
  int port = ntohs(addr.sin_port);
  printf("listening on 127.0.0.1:%d\n", port);
  fflush(stdout);

  int client = socket(AF_INET, SOCK_STREAM, 0);
  if (client < 0) {
    perror("socket(client)");
    return 1;
  }
  struct sockaddr_in server_addr = loopback_addr(port);
  if (connect(client, (struct sockaddr *)&server_addr,
              sizeof(server_addr)) < 0) {
    perror("connect");
    return 1;
  }

  int conn = accept(listener, NULL, NULL);
  if (conn < 0) {
    perror("accept");
    return 1;
  }
  printf("connected and accepted in the same process\n");
  fflush(stdout);

  const char *message = "hello socket\n";
  if (send_all(client, message, strlen(message)) < 0) {
    perror("send(client)");
    return 1;
  }

  char received[128];
  if (recv_exact(conn, received, strlen(message)) < 0) {
    perror("recv(server)");
    return 1;
  }
  received[strlen(message)] = '\0';

  char echo[160];
  int echo_len = snprintf(echo, sizeof(echo), "echo: %s", received);
  if (send_all(conn, echo, (size_t)echo_len) < 0) {
    perror("send(server)");
    return 1;
  }

  char reply[160];
  if (recv_exact(client, reply, (size_t)echo_len) < 0) {
    perror("recv(client)");
    return 1;
  }
  reply[echo_len] = '\0';

  printf("sent: hello socket / received: echo: hello socket\n");
  if (strcmp(reply, "echo: hello socket\n") != 0) {
    fprintf(stderr, "unexpected reply: %s", reply);
    return 1;
  }
  printf("DEMO_OK socket TCP echo\n");

  close(client);
  close(conn);
  close(listener);
  return 0;
}
