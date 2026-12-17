/* async-vfs-runtime: WASI 向け termios スタブ実装。
 * avfs_tty WASI 拡張 import 経由でホスト側 termios 状態に接続する。
 * termios.h と合わせてコンパイル・リンクすること。
 * ioctl もここで定義し、TIOCGWINSZ / TCGETS / TCSETS 等を処理する
 * （wasi-libc の ioctl より先にリンクされればこちらが使われる）。 */
#include "termios.h"
#include <errno.h>
#include <stdarg.h>
#include <string.h>

__attribute__((import_module("avfs_tty"), import_name("tcgetattr")))
extern int __avfs_tcgetattr(int fd, struct termios *termios_p);
__attribute__((import_module("avfs_tty"), import_name("tcsetattr")))
extern int __avfs_tcsetattr(int fd, int action, const struct termios *termios_p);
__attribute__((import_module("avfs_tty"), import_name("tiocgwinsz")))
extern int __avfs_tiocgwinsz(int fd, struct winsize *ws);
__attribute__((import_module("avfs_tty"), import_name("tiocswinsz")))
extern int __avfs_tiocswinsz(int fd, const struct winsize *ws);

int tcgetattr(int fd, struct termios *termios_p) {
  int e = __avfs_tcgetattr(fd, termios_p);
  if (e != 0) { errno = e; return -1; }
  return 0;
}

int tcsetattr(int fd, int optional_actions, const struct termios *termios_p) {
  int e = __avfs_tcsetattr(fd, optional_actions, termios_p);
  if (e != 0) { errno = e; return -1; }
  return 0;
}

int tcsendbreak(int fd, int duration) {
  (void)duration;
  struct termios t;
  return tcgetattr(fd, &t);
}

int tcdrain(int fd) {
  struct termios t;
  return tcgetattr(fd, &t);
}

int tcflush(int fd, int queue_selector) {
  (void)queue_selector;
  struct termios t;
  return tcgetattr(fd, &t);
}

int tcflow(int fd, int action) {
  (void)action;
  struct termios t;
  return tcgetattr(fd, &t);
}

speed_t cfgetispeed(const struct termios *termios_p) {
  return termios_p->c_ispeed;
}

speed_t cfgetospeed(const struct termios *termios_p) {
  return termios_p->c_ospeed;
}

int cfsetispeed(struct termios *termios_p, speed_t speed) {
  termios_p->c_ispeed = speed;
  return 0;
}

int cfsetospeed(struct termios *termios_p, speed_t speed) {
  termios_p->c_ospeed = speed;
  return 0;
}

int cfsetspeed(struct termios *termios_p, speed_t speed) {
  termios_p->c_ispeed = speed;
  termios_p->c_ospeed = speed;
  return 0;
}

void cfmakeraw(struct termios *termios_p) {
  termios_p->c_iflag &= ~(IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR |
                          ICRNL | IXON);
  termios_p->c_oflag &= ~OPOST;
  termios_p->c_lflag &= ~(ECHO | ECHONL | ICANON | ISIG | IEXTEN);
  termios_p->c_cflag &= ~(CSIZE | PARENB);
  termios_p->c_cflag |= CS8;
  termios_p->c_cc[VMIN] = 1;
  termios_p->c_cc[VTIME] = 0;
}

int ioctl(int fd, int request, ...) {
  va_list ap;
  va_start(ap, request);
  void *arg = va_arg(ap, void *);
  va_end(ap);
  int e;
  switch (request) {
    case TCGETS:
      e = __avfs_tcgetattr(fd, (struct termios *)arg);
      break;
    case TCSETS:
      e = __avfs_tcsetattr(fd, TCSANOW, (const struct termios *)arg);
      break;
    case TCSETSW:
      e = __avfs_tcsetattr(fd, TCSADRAIN, (const struct termios *)arg);
      break;
    case TCSETSF:
      e = __avfs_tcsetattr(fd, TCSAFLUSH, (const struct termios *)arg);
      break;
    case TIOCGWINSZ:
      e = __avfs_tiocgwinsz(fd, (struct winsize *)arg);
      break;
    case TIOCSWINSZ:
      e = __avfs_tiocswinsz(fd, (const struct winsize *)arg);
      break;
    default:
      errno = ENOTTY;
      return -1;
  }
  if (e != 0) { errno = e; return -1; }
  return 0;
}
