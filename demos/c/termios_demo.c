/* C termios デモ: raw モードで 1 文字ずつ読み、q で終了する。
 *
 * コンパイル・実行 (workspace/demos をカレントにして):
 *   clang c/termios_demo.c /usr/share/avfs-guest/termios.c -o /tmp/term
 *   /tmp/term
 *
 * guest スタブ (termios.c) を一緒にリンクし、ヘッダは
 * #include "termios.h" (/usr/include/termios.h)。raw モードでは
 * Enter を押さなくても押したキーがそのまま読める。終了時に
 * 元の設定へ必ず戻す。stdin が tty でない場合 (パイプ等) は
 * raw 化をスキップしてそのまま読み、q / EOF で終了する。
 */
#include <stdio.h>
#include <unistd.h>

#include "termios.h"

int main(void) {
  struct termios original;
  int have_termios = tcgetattr(STDIN_FILENO, &original) == 0;
  if (have_termios) {
    struct termios raw = original;
    cfmakeraw(&raw);
    raw.c_cc[VMIN] = 1;  /* 1 文字来るまで待つ */
    raw.c_cc[VTIME] = 0; /* タイムアウト無し */
    if (tcsetattr(STDIN_FILENO, TCSANOW, &raw) < 0) {
      perror("tcsetattr(raw)");
      return 1;
    }
    printf("raw mode: press keys (q or Ctrl+C to quit)\r\n");
  } else {
    printf("stdin is not a tty: reading without raw mode "
           "(q or EOF to quit)\n");
  }
  fflush(stdout);

  int result = 0;
  for (;;) {
    char c;
    ssize_t n = read(STDIN_FILENO, &c, 1);
    if (n < 0) {
      perror("read");
      result = 1;
      break;
    }
    if (n == 0) break; /* EOF */
    if (c == 'q' || c == 3 /* Ctrl+C (raw では SIGINT にならない) */) {
      break;
    }
    if (c >= 0x20 && c < 0x7f) {
      printf("key: '%c' (0x%02x)\r\n", c, (unsigned char)c);
    } else {
      printf("key: 0x%02x\r\n", (unsigned char)c);
    }
    fflush(stdout);
  }

  if (have_termios) {
    tcsetattr(STDIN_FILENO, TCSANOW, &original);
  }
  if (result == 0) printf("DEMO_OK termios raw input\n");
  return result;
}
