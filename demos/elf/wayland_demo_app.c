/* ELF Wayland デモ: 市松模様のウィンドウを表示する。
 *
 * 実行 (workspace/demos をカレントにして、事前コンパイル済み):
 *   ./elf/wayland-demo-app
 *
 * 再ビルド (ホストの gcc、x86-64 静的リンク):
 *   gcc -static -O2 -Wall -Wextra -o elf/wayland-demo-app \
 *       elf/wayland_demo_app.c
 *
 * libwayland の静的ライブラリが無いため、AF_UNIX ソケットへ
 * Wayland ワイヤプロトコルを直接話す最小実装。wl_display の
 * get_registry / sync、wl_compositor / wl_shm / xdg_wm_base の
 * bind、memfd を SCM_RIGHTS で渡す wl_shm pool、xdg_surface /
 * xdg_toplevel、ack_configure、attach / damage / commit までを
 * 自前で行う。接続先は $WAYLAND_DISPLAY (絶対パスならそのまま、
 * 相対名なら $XDG_RUNTIME_DIR 配下)、無ければ
 * /run/user/1000/wayland-0。ウィンドウを閉じると終了する。
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define WIDTH 320
#define HEIGHT 240
#define CELL 40
#define NUM_BUFFERS 2

struct wl {
  int fd;
  uint32_t next_id;
  uint32_t registry_id;
  uint32_t sync_id;
  uint32_t compositor_id;
  uint32_t shm_id;
  uint32_t wm_base_id;
  uint32_t surface_id;
  uint32_t xdg_surface_id;
  uint32_t toplevel_id;
  uint32_t pool_id;
  uint32_t buffer_id[NUM_BUFFERS];
  int buffer_busy[NUM_BUFFERS];
  /* registry で見つけた global の name / version */
  uint32_t compositor_name, compositor_version;
  uint32_t shm_name, shm_version;
  uint32_t wm_base_name, wm_base_version;
  int sync_done;
  int configured;
  int want_draw;
  int closed;
  int error;
  uint8_t inbuf[16384];
  size_t inlen;
};

/* ---- 送信 ---- */

struct msg {
  uint8_t buf[1024];
  size_t len;
};

static void msg_u32(struct msg *m, uint32_t v) {
  memcpy(m->buf + m->len, &v, 4);
  m->len += 4;
}

static void msg_string(struct msg *m, const char *s) {
  uint32_t len = (uint32_t)strlen(s) + 1; /* NUL 込み */
  msg_u32(m, len);
  memcpy(m->buf + m->len, s, len);
  m->len += len;
  while (m->len % 4 != 0) m->buf[m->len++] = 0;
}

static void msg_begin(struct msg *m, uint32_t id, uint16_t opcode) {
  m->len = 0;
  msg_u32(m, id);
  msg_u32(m, opcode); /* size は送信時に埋める */
}

static int msg_send(struct wl *wl, struct msg *m, int fd_to_send) {
  uint32_t header = ((uint32_t)m->len << 16) |
                    (uint32_t)(*(uint32_t *)(m->buf + 4) & 0xffff);
  memcpy(m->buf + 4, &header, 4);

  struct iovec iov = {m->buf, m->len};
  struct msghdr hdr;
  memset(&hdr, 0, sizeof(hdr));
  hdr.msg_iov = &iov;
  hdr.msg_iovlen = 1;
  char control[CMSG_SPACE(sizeof(int))];
  if (fd_to_send >= 0) {
    hdr.msg_control = control;
    hdr.msg_controllen = sizeof(control);
    struct cmsghdr *cmsg = CMSG_FIRSTHDR(&hdr);
    cmsg->cmsg_level = SOL_SOCKET;
    cmsg->cmsg_type = SCM_RIGHTS;
    cmsg->cmsg_len = CMSG_LEN(sizeof(int));
    memcpy(CMSG_DATA(cmsg), &fd_to_send, sizeof(int));
  }
  ssize_t n;
  do {
    n = sendmsg(wl->fd, &hdr, 0);
  } while (n < 0 && errno == EINTR);
  if (n < 0 || (size_t)n != m->len) {
    perror("sendmsg(wayland)");
    return -1;
  }
  return 0;
}

/* uint32 引数だけのリクエスト */
static int request(struct wl *wl, uint32_t id, uint16_t opcode,
                   const uint32_t *args, int nargs) {
  struct msg m;
  msg_begin(&m, id, opcode);
  for (int i = 0; i < nargs; i++) msg_u32(&m, args[i]);
  return msg_send(wl, &m, -1);
}

static uint32_t alloc_id(struct wl *wl) { return wl->next_id++; }

/* wl_registry.bind: name, interface(string), version, new_id */
static int registry_bind(struct wl *wl, uint32_t name, const char *interface,
                         uint32_t version, uint32_t new_id) {
  struct msg m;
  msg_begin(&m, wl->registry_id, 0);
  msg_u32(&m, name);
  msg_string(&m, interface);
  msg_u32(&m, version);
  msg_u32(&m, new_id);
  return msg_send(wl, &m, -1);
}

static int request_string(struct wl *wl, uint32_t id, uint16_t opcode,
                          const char *s) {
  struct msg m;
  msg_begin(&m, id, opcode);
  msg_string(&m, s);
  return msg_send(wl, &m, -1);
}

/* ---- 受信 ---- */

static uint32_t rd_u32(const uint8_t *p) {
  uint32_t v;
  memcpy(&v, p, 4);
  return v;
}

/* payload 内 offset の string を buf へ写し、次の offset を返す */
static size_t rd_string(const uint8_t *payload, size_t size, size_t offset,
                        char *buf, size_t buf_size) {
  if (offset + 4 > size) return size;
  uint32_t len = rd_u32(payload + offset);
  offset += 4;
  if (len == 0) {
    if (buf_size) buf[0] = '\0';
    return offset;
  }
  size_t copy = len - 1 < buf_size - 1 ? len - 1 : buf_size - 1;
  if (offset + copy <= size) memcpy(buf, payload + offset, copy);
  buf[copy] = '\0';
  return offset + ((len + 3) & ~3u);
}

static void handle_event(struct wl *wl, uint32_t id, uint16_t opcode,
                         const uint8_t *payload, size_t size) {
  if (id == 1) { /* wl_display */
    if (opcode == 0 && size >= 8) { /* error(object, code, message) */
      char message[256] = "";
      rd_string(payload, size, 8, message, sizeof(message));
      fprintf(stderr, "wayland error: object=%u code=%u: %s\n",
              rd_u32(payload), rd_u32(payload + 4), message);
      wl->error = 1;
    }
    /* opcode 1: delete_id は無視 (id は再利用しない) */
    return;
  }
  if (id == wl->registry_id && opcode == 0 && size >= 4) {
    /* global(name, interface, version) */
    uint32_t name = rd_u32(payload);
    char interface[64] = "";
    size_t offset = rd_string(payload, size, 4, interface, sizeof(interface));
    uint32_t version = offset + 4 <= size ? rd_u32(payload + offset) : 1;
    if (strcmp(interface, "wl_compositor") == 0) {
      wl->compositor_name = name;
      wl->compositor_version = version;
    } else if (strcmp(interface, "wl_shm") == 0) {
      wl->shm_name = name;
      wl->shm_version = version;
    } else if (strcmp(interface, "xdg_wm_base") == 0) {
      wl->wm_base_name = name;
      wl->wm_base_version = version;
    }
    return;
  }
  if (id == wl->sync_id && opcode == 0) { /* wl_callback.done */
    wl->sync_done = 1;
    return;
  }
  if (id == wl->wm_base_id && opcode == 0 && size >= 4) {
    /* xdg_wm_base.ping(serial) -> pong */
    uint32_t serial = rd_u32(payload);
    request(wl, wl->wm_base_id, 3, &serial, 1);
    return;
  }
  if (id == wl->xdg_surface_id && opcode == 0 && size >= 4) {
    /* xdg_surface.configure(serial) -> ack_configure */
    uint32_t serial = rd_u32(payload);
    request(wl, wl->xdg_surface_id, 4, &serial, 1);
    wl->configured = 1;
    wl->want_draw = 1;
    return;
  }
  if (id == wl->toplevel_id && opcode == 1) { /* xdg_toplevel.close */
    wl->closed = 1;
    return;
  }
  for (int i = 0; i < NUM_BUFFERS; i++) {
    if (id == wl->buffer_id[i] && opcode == 0) { /* wl_buffer.release */
      wl->buffer_busy[i] = 0;
      return;
    }
  }
  /* wl_shm.format / wl_surface.enter・leave / toplevel.configure 等は無視 */
}

/* 受信済みバッファから完結したメッセージを全部処理する */
static void parse_events(struct wl *wl) {
  size_t offset = 0;
  while (wl->inlen - offset >= 8) {
    uint32_t id = rd_u32(wl->inbuf + offset);
    uint32_t header = rd_u32(wl->inbuf + offset + 4);
    uint16_t opcode = (uint16_t)(header & 0xffff);
    size_t size = header >> 16;
    if (size < 8) { /* 壊れたメッセージ */
      wl->error = 1;
      break;
    }
    if (wl->inlen - offset < size) break; /* 続きを待つ */
    handle_event(wl, id, opcode, wl->inbuf + offset + 8, size - 8);
    offset += size;
  }
  if (offset > 0) {
    memmove(wl->inbuf, wl->inbuf + offset, wl->inlen - offset);
    wl->inlen -= offset;
  }
}

/* ブロッキングで 1 回 recv してイベントを処理する */
static int read_events(struct wl *wl) {
  if (wl->inlen == sizeof(wl->inbuf)) {
    fprintf(stderr, "wayland receive buffer full\n");
    return -1;
  }
  ssize_t n;
  do {
    n = recv(wl->fd, wl->inbuf + wl->inlen, sizeof(wl->inbuf) - wl->inlen, 0);
  } while (n < 0 && errno == EINTR);
  if (n < 0) {
    perror("recv(wayland)");
    return -1;
  }
  if (n == 0) {
    fprintf(stderr, "wayland connection closed by compositor\n");
    return -1;
  }
  wl->inlen += (size_t)n;
  parse_events(wl);
  return wl->error ? -1 : 0;
}

static int roundtrip(struct wl *wl) {
  wl->sync_id = alloc_id(wl);
  wl->sync_done = 0;
  if (request(wl, 1, 0, &wl->sync_id, 1) < 0) return -1; /* wl_display.sync */
  while (!wl->sync_done) {
    if (read_events(wl) < 0) return -1;
  }
  return 0;
}

/* ---- 接続と描画 ---- */

static int connect_wayland(char *path, size_t path_size) {
  const char *display = getenv("WAYLAND_DISPLAY");
  const char *runtime = getenv("XDG_RUNTIME_DIR");
  if (display && display[0] == '/') {
    snprintf(path, path_size, "%s", display);
  } else if (display && display[0] && runtime && runtime[0]) {
    snprintf(path, path_size, "%s/%s", runtime, display);
  } else {
    snprintf(path, path_size, "/run/user/1000/wayland-0");
  }
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    perror("socket(AF_UNIX)");
    return -1;
  }
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  if (strlen(path) >= sizeof(addr.sun_path)) {
    fprintf(stderr, "wayland socket path too long: %s\n", path);
    close(fd);
    return -1;
  }
  strcpy(addr.sun_path, path);
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
    fprintf(stderr, "connect(%s): %s\n", path, strerror(errno));
    close(fd);
    return -1;
  }
  return fd;
}

static uint32_t min_u32(uint32_t a, uint32_t b) { return a < b ? a : b; }

int main(void) {
  signal(SIGPIPE, SIG_IGN);
  struct wl wl;
  memset(&wl, 0, sizeof(wl));
  wl.next_id = 2; /* 1 は wl_display */
  wl.fd = -1;

  char path[256];
  wl.fd = connect_wayland(path, sizeof(path));
  if (wl.fd < 0) return 1;
  printf("connected to wayland compositor at %s\n", path);
  fflush(stdout);

  wl.registry_id = alloc_id(&wl);
  /* wl_display.get_registry */
  if (request(&wl, 1, 1, &wl.registry_id, 1) < 0) return 1;
  if (roundtrip(&wl) < 0) return 1;
  if (!wl.compositor_name || !wl.shm_name || !wl.wm_base_name) {
    fprintf(stderr, "required globals missing (wl_compositor=%u wl_shm=%u "
                    "xdg_wm_base=%u)\n",
            wl.compositor_name, wl.shm_name, wl.wm_base_name);
    return 1;
  }

  wl.compositor_id = alloc_id(&wl);
  wl.shm_id = alloc_id(&wl);
  wl.wm_base_id = alloc_id(&wl);
  if (registry_bind(&wl, wl.compositor_name, "wl_compositor",
                    min_u32(wl.compositor_version, 4), wl.compositor_id) < 0 ||
      registry_bind(&wl, wl.shm_name, "wl_shm",
                    min_u32(wl.shm_version, 1), wl.shm_id) < 0 ||
      registry_bind(&wl, wl.wm_base_name, "xdg_wm_base",
                    min_u32(wl.wm_base_version, 2), wl.wm_base_id) < 0) {
    return 1;
  }
  printf("bound wl_compositor / wl_shm / xdg_wm_base\n");
  fflush(stdout);

  /* memfd pool (使えなければ /tmp の一時ファイルで代替) */
  int stride = WIDTH * 4;
  int pool_size = stride * HEIGHT * NUM_BUFFERS;
  int pool_fd = memfd_create("elf-wayland-demo", MFD_CLOEXEC);
  if (pool_fd < 0) {
    char tmpl[] = "/tmp/elf-wayland-demo-XXXXXX";
    pool_fd = mkstemp(tmpl);
    if (pool_fd >= 0) unlink(tmpl);
  }
  if (pool_fd < 0) {
    perror("memfd_create");
    return 1;
  }
  if (ftruncate(pool_fd, pool_size) < 0) {
    perror("ftruncate(pool)");
    return 1;
  }
  uint32_t *pixels = mmap(NULL, (size_t)pool_size, PROT_READ | PROT_WRITE,
                          MAP_SHARED, pool_fd, 0);
  if (pixels == MAP_FAILED) {
    perror("mmap(pool)");
    return 1;
  }

  wl.pool_id = alloc_id(&wl);
  {
    /* wl_shm.create_pool(new_id, fd, size): fd は SCM_RIGHTS で渡し、
     * ペイロードには new_id と size だけが入る */
    struct msg m;
    msg_begin(&m, wl.shm_id, 0);
    msg_u32(&m, wl.pool_id);
    msg_u32(&m, (uint32_t)pool_size);
    if (msg_send(&wl, &m, pool_fd) < 0) return 1;
  }
  close(pool_fd); /* 渡した後はこちらの fd は閉じてよい */

  for (int i = 0; i < NUM_BUFFERS; i++) {
    wl.buffer_id[i] = alloc_id(&wl);
    /* wl_shm_pool.create_buffer(new_id, offset, w, h, stride, format) */
    uint32_t args[6] = {wl.buffer_id[i], (uint32_t)(i * stride * HEIGHT),
                        WIDTH, HEIGHT, (uint32_t)stride,
                        0 /* WL_SHM_FORMAT_ARGB8888 */};
    if (request(&wl, wl.pool_id, 0, args, 6) < 0) return 1;
  }

  wl.surface_id = alloc_id(&wl);
  if (request(&wl, wl.compositor_id, 0, &wl.surface_id, 1) < 0) return 1;
  wl.xdg_surface_id = alloc_id(&wl);
  {
    /* xdg_wm_base.get_xdg_surface(new_id, surface) */
    uint32_t args[2] = {wl.xdg_surface_id, wl.surface_id};
    if (request(&wl, wl.wm_base_id, 2, args, 2) < 0) return 1;
  }
  wl.toplevel_id = alloc_id(&wl);
  /* xdg_surface.get_toplevel(new_id) */
  if (request(&wl, wl.xdg_surface_id, 1, &wl.toplevel_id, 1) < 0) return 1;
  if (request_string(&wl, wl.toplevel_id, 2, "ELF Wayland demo") < 0 ||
      request_string(&wl, wl.toplevel_id, 3, "elf-wayland-demo") < 0) {
    return 1;
  }

  /* バッファ無しで commit して最初の configure を待つ */
  if (request(&wl, wl.surface_id, 6, NULL, 0) < 0) return 1;

  int shown = 0;
  while (!wl.closed) {
    if (wl.configured && wl.want_draw) {
      int index = -1;
      for (int i = 0; i < NUM_BUFFERS; i++) {
        if (!wl.buffer_busy[i]) {
          index = i;
          break;
        }
      }
      if (index >= 0) {
        uint32_t *dst = pixels + index * WIDTH * HEIGHT;
        for (int y = 0; y < HEIGHT; y++) {
          for (int x = 0; x < WIDTH; x++) {
            int dark = ((x / CELL) + (y / CELL)) % 2;
            dst[y * WIDTH + x] = dark ? 0xff2850c8u : 0xfff0f0f0u;
          }
        }
        uint32_t attach[3] = {wl.buffer_id[index], 0, 0};
        uint32_t damage[4] = {0, 0, WIDTH, HEIGHT};
        if (request(&wl, wl.surface_id, 1, attach, 3) < 0 ||
            request(&wl, wl.surface_id, 2, damage, 4) < 0 ||
            request(&wl, wl.surface_id, 6, NULL, 0) < 0) {
          return 1;
        }
        wl.buffer_busy[index] = 1;
        wl.want_draw = 0;
        if (!shown) {
          shown = 1;
          printf("DEMO_OK elf wayland window shown (%dx%d checkerboard, "
                 "close window to exit)\n",
                 WIDTH, HEIGHT);
          fflush(stdout);
        }
      }
      /* 空きバッファが無ければ release を待って次周で描く */
    }
    if (read_events(&wl) < 0) return 1;
  }
  printf("DEMO_OK elf wayland closed\n");

  request(&wl, wl.toplevel_id, 0, NULL, 0);
  request(&wl, wl.xdg_surface_id, 0, NULL, 0);
  request(&wl, wl.surface_id, 0, NULL, 0);
  for (int i = 0; i < NUM_BUFFERS; i++)
    request(&wl, wl.buffer_id[i], 0, NULL, 0);
  request(&wl, wl.pool_id, 1, NULL, 0); /* wl_shm_pool.destroy */
  munmap(pixels, (size_t)pool_size);
  close(wl.fd);
  return 0;
}
