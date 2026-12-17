/* 複合デモ (C): TCP CLI。待ち受け / 接続を引数で切り替える。
 *
 * コンパイル (workspace/demos をカレントにして):
 *   clang composite/tcp_cli/c_tcp.c /usr/share/avfs-guest/socket.c \
 *       -o /tmp/ctcp
 * 実行 (2 つのシェルで。相手は python / node / elf 版でもよい):
 *   /tmp/ctcp listen 40001
 *   /tmp/ctcp connect 40001 hello
 *
 * guest スタブ (socket.c) を一緒にリンクし、ヘッダは
 * #include "socket.h" (/usr/include/socket.h)。アドレスは
 * 127.0.0.1 のみ。listen は行ごとに "echo: ..." を返し続ける
 * (Ctrl+C で終了)。connect は message を 1 行送って応答を表示
 * する。message 省略時は標準入力の行を送り続ける。port 省略時は
 * 5000 (python_tcp.py / node_tcp.js と同じ既定値)。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "socket.h"

#define DEFAULT_PORT 5000

static int send_all(int fd, const char *buf, size_t len) {
  while (len > 0) {
    ssize_t n = send(fd, buf, len, 0);
    if (n <= 0) return -1;
    buf += n;
    len -= (size_t)n;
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

/* 1 行読む (改行は除く)。EOF で -1、読めたら長さを返す。
 * buf には残りバイトを持ち越すための状態を保持する。 */
struct line_reader {
  int fd;
  char buf[4096];
  size_t start;
  size_t end;
  int eof;
};

static int read_line(struct line_reader *reader, char *out, size_t out_size) {
  size_t out_len = 0;
  for (;;) {
    while (reader->start < reader->end) {
      char c = reader->buf[reader->start++];
      if (c == '\n') {
        if (out_len > 0 && out[out_len - 1] == '\r') out_len--;
        out[out_len] = '\0';
        return (int)out_len;
      }
      if (out_len + 1 < out_size) out[out_len++] = c;
    }
    if (reader->eof) {
      if (out_len == 0) return -1;
      out[out_len] = '\0';
      return (int)out_len;
    }
    reader->start = 0;
    reader->end = 0;
    ssize_t n = recv(reader->fd, reader->buf, sizeof(reader->buf), 0);
    if (n < 0) {
      perror("recv");
      return -1;
    }
    if (n == 0) {
      reader->eof = 1;
    } else {
      reader->end = (size_t)n;
    }
  }
}

static int run_listen(int port) {
  int listener = socket(AF_INET, SOCK_STREAM, 0);
  if (listener < 0) {
    perror("socket");
    return 1;
  }
  int reuse = 1;
  setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
  struct sockaddr_in addr = loopback_addr(port);
  if (bind(listener, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("bind");
    return 1;
  }
  if (listen(listener, 5) < 0) {
    perror("listen");
    return 1;
  }
  printf("listening on 127.0.0.1:%d (Ctrl+C to stop)\n", port);
  fflush(stdout);

  for (;;) {
    struct sockaddr_in peer;
    socklen_t peer_len = sizeof(peer);
    int conn = accept(listener, (struct sockaddr *)&peer, &peer_len);
    if (conn < 0) {
      perror("accept");
      return 1;
    }
    printf("connected from 127.0.0.1:%d\n", ntohs(peer.sin_port));
    fflush(stdout);
    struct line_reader reader;
    memset(&reader, 0, sizeof(reader));
    reader.fd = conn;
    char line[1024];
    int len;
    while ((len = read_line(&reader, line, sizeof(line))) >= 0) {
      printf("recv: %s\n", line);
      fflush(stdout);
      char reply[1200];
      int reply_len = snprintf(reply, sizeof(reply), "echo: %s\n", line);
      if (send_all(conn, reply, (size_t)reply_len) < 0) break;
    }
    printf("disconnected\n");
    fflush(stdout);
    close(conn);
  }
}

static int send_and_show(int fd, struct line_reader *reader,
                         const char *text) {
  char line[1200];
  int len = snprintf(line, sizeof(line), "%s\n", text);
  if (send_all(fd, line, (size_t)len) < 0) {
    perror("send");
    return -1;
  }
  char reply[1024];
  if (read_line(reader, reply, sizeof(reply)) < 0) {
    printf("sent: %s / received: (closed)\n", text);
    return -1;
  }
  printf("sent: %s / received: %s\n", text, reply);
  fflush(stdout);
  return 0;
}

static int run_connect(int port, const char *message) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (fd < 0) {
    perror("socket");
    return 1;
  }
  struct sockaddr_in addr = loopback_addr(port);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    perror("connect");
    return 1;
  }
  struct line_reader reader;
  memset(&reader, 0, sizeof(reader));
  reader.fd = fd;

  int result = 0;
  if (message) {
    if (send_and_show(fd, &reader, message) < 0) result = 1;
  } else {
    char line[1024];
    while (fgets(line, sizeof(line), stdin)) {
      line[strcspn(line, "\r\n")] = '\0';
      if (send_and_show(fd, &reader, line) < 0) {
        result = 1;
        break;
      }
    }
  }
  close(fd);
  if (result == 0) printf("DEMO_OK tcp_cli connect\n");
  return result;
}

int main(int argc, char **argv) {
  if (argc < 2 ||
      (strcmp(argv[1], "listen") != 0 && strcmp(argv[1], "connect") != 0)) {
    printf("usage: c_tcp listen|connect [port] [message...]\n");
    return 2;
  }
  int port = argc > 2 ? atoi(argv[2]) : DEFAULT_PORT;
  if (port <= 0 || port > 65535) {
    fprintf(stderr, "bad port: %s\n", argv[2]);
    return 2;
  }
  if (!avfs_net_available()) {
    fprintf(stderr, "avfs_net is not available\n");
    return 1;
  }
  if (strcmp(argv[1], "listen") == 0) {
    return run_listen(port);
  }
  /* message は残り引数を空白でつなぐ (hello world 形式) */
  char message[1024];
  const char *message_arg = NULL;
  if (argc > 3) {
    message[0] = '\0';
    for (int i = 3; i < argc; i++) {
      if (i > 3) strncat(message, " ", sizeof(message) - strlen(message) - 1);
      strncat(message, argv[i], sizeof(message) - strlen(message) - 1);
    }
    message_arg = message;
  }
  return run_connect(port, message_arg);
}
