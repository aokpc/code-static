/* 複合デモ (C): Wayland GUI + UDP ping。
 *
 * コンパイル・実行 (workspace/demos をカレントにして):
 *   clang composite/udp_gui/c_udp_gui.c \
 *       /usr/share/avfs-guest/wayland-client.c \
 *       /usr/share/avfs-guest/socket.c -o /tmp/cudp
 *   /tmp/cudp
 *
 * 先にハブ (python composite/udp_gui/python_udp_tk.py) を起動して
 * おく。127.0.0.1:40000 へ 1 秒ごとに "ping N from c" を送り、
 * ハブからの返信を受信するたびにウィンドウの色が変わる。
 * ウィンドウを閉じると終了する。
 *
 * guest スタブを 2 本 (wayland-client.c と socket.c) 一緒に
 * リンクする。Wayland 側に fd は無いので、イベント配送は
 * wl_display_dispatch_pending + avfs_display_poll(10ms) で
 * ポーリングし、UDP は MSG_DONTWAIT で非ブロッキング受信する。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include "socket.h"
#include "wayland-client.h"

#define WIDTH 320
#define HEIGHT 240
#define CELL 40
#define HUB_PORT 40000
#define PING_INTERVAL_MS 1000

/* 受信ごとに切り替わる市松模様の色ペア (ARGB8888) */
static const uint32_t palette[][2] = {
    {0xff2850c8u, 0xffdbe6ffu}, /* 青 */
    {0xffc82828u, 0xffffdbdbu}, /* 赤 */
    {0xff28a028u, 0xffdbffdbu}, /* 緑 */
    {0xffc87800u, 0xffffeedbu}, /* 橙 */
    {0xff7828c8u, 0xffecdbffu}, /* 紫 */
    {0xff0096a0u, 0xffdbf7ffu}, /* 水色 */
};
#define PALETTE_SIZE (sizeof(palette) / sizeof(palette[0]))

struct app {
  struct wl_display *display;
  struct wl_compositor *compositor;
  struct wl_shm *shm;
  struct xdg_wm_base *wm_base;
  struct wl_surface *surface;
  struct xdg_surface *xdg_surface;
  struct xdg_toplevel *toplevel;
  struct wl_shm_pool *pool;
  struct wl_buffer *buffer;
  uint32_t *pixels;
  int configured;
  int closed;
  int color_index;
};

static void registry_global(void *data, struct wl_registry *registry,
                            uint32_t name, const char *interface,
                            uint32_t version) {
  struct app *app = data;
  if (strcmp(interface, "wl_compositor") == 0) {
    app->compositor = wl_registry_bind(
        registry, name, &wl_compositor_interface, version < 4 ? version : 4);
  } else if (strcmp(interface, "wl_shm") == 0) {
    app->shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
  } else if (strcmp(interface, "xdg_wm_base") == 0) {
    app->wm_base = wl_registry_bind(
        registry, name, &xdg_wm_base_interface, version < 2 ? version : 2);
  }
}

static void registry_global_remove(void *data, struct wl_registry *registry,
                                   uint32_t name) {
  (void)data;
  (void)registry;
  (void)name;
}

static const struct wl_registry_listener registry_listener = {
    registry_global, registry_global_remove};

static void wm_base_ping(void *data, struct xdg_wm_base *wm_base,
                         uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(wm_base, serial);
}

static const struct xdg_wm_base_listener wm_base_listener = {wm_base_ping};

static void xdg_surface_configure(void *data,
                                  struct xdg_surface *xdg_surface,
                                  uint32_t serial) {
  struct app *app = data;
  xdg_surface_ack_configure(xdg_surface, serial);
  app->configured = 1;
}

static const struct xdg_surface_listener xdg_surface_listener = {
    xdg_surface_configure};

static void toplevel_configure(void *data, struct xdg_toplevel *toplevel,
                               int32_t width, int32_t height) {
  (void)data;
  (void)toplevel;
  (void)width;
  (void)height;
}

static void toplevel_close(void *data, struct xdg_toplevel *toplevel) {
  struct app *app = data;
  (void)toplevel;
  app->closed = 1;
}

static const struct xdg_toplevel_listener toplevel_listener = {
    toplevel_configure, toplevel_close};

static void draw(struct app *app) {
  const uint32_t *colors = palette[app->color_index % (int)PALETTE_SIZE];
  for (int y = 0; y < HEIGHT; y++) {
    for (int x = 0; x < WIDTH; x++) {
      int dark = ((x / CELL) + (y / CELL)) % 2;
      app->pixels[y * WIDTH + x] = colors[dark ? 0 : 1];
    }
  }
  wl_surface_attach(app->surface, app->buffer, 0, 0);
  wl_surface_damage(app->surface, 0, 0, WIDTH, HEIGHT);
  wl_surface_commit(app->surface);
}

static long long now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int main(void) {
  struct app app;
  memset(&app, 0, sizeof(app));

  if (!avfs_net_available()) {
    fprintf(stderr, "avfs_net is not available\n");
    return 1;
  }

  app.display = wl_display_connect(NULL);
  if (!app.display) {
    fprintf(stderr,
            "wl_display_connect failed "
            "(表示タブが有効か確認してください)\n");
    return 1;
  }
  struct wl_registry *registry = wl_display_get_registry(app.display);
  wl_registry_add_listener(registry, &registry_listener, &app);
  if (wl_display_roundtrip(app.display) < 0) {
    fprintf(stderr, "wl_display_roundtrip failed\n");
    return 1;
  }
  if (!app.compositor || !app.shm || !app.wm_base) {
    fprintf(stderr, "required globals missing\n");
    return 1;
  }
  xdg_wm_base_add_listener(app.wm_base, &wm_base_listener, &app);

  app.surface = wl_compositor_create_surface(app.compositor);
  app.xdg_surface = xdg_wm_base_get_xdg_surface(app.wm_base, app.surface);
  xdg_surface_add_listener(app.xdg_surface, &xdg_surface_listener, &app);
  app.toplevel = xdg_surface_get_toplevel(app.xdg_surface);
  xdg_toplevel_add_listener(app.toplevel, &toplevel_listener, &app);
  xdg_toplevel_set_title(app.toplevel, "C UDP GUI");
  xdg_toplevel_set_app_id(app.toplevel, "c-udp-gui");

  void *pixels = NULL;
  app.pool = avfs_shm_create_pool(app.shm, WIDTH * HEIGHT * 4, &pixels);
  if (!app.pool || !pixels) {
    fprintf(stderr, "avfs_shm_create_pool failed\n");
    return 1;
  }
  app.pixels = pixels;
  app.buffer = wl_shm_pool_create_buffer(app.pool, 0, WIDTH, HEIGHT,
                                         WIDTH * 4, WL_SHM_FORMAT_ARGB8888);
  if (!app.buffer) {
    fprintf(stderr, "wl_shm_pool_create_buffer failed\n");
    return 1;
  }
  wl_surface_commit(app.surface); /* 最初の configure を待つ */

  /* UDP: 空きポートに bind してハブへ ping する */
  int udp = socket(AF_INET, SOCK_DGRAM, 0);
  if (udp < 0) {
    perror("socket(udp)");
    return 1;
  }
  struct sockaddr_in local;
  memset(&local, 0, sizeof(local));
  local.sin_family = AF_INET;
  local.sin_port = htons(0);
  local.sin_addr.s_addr = inet_addr("127.0.0.1");
  if (bind(udp, (struct sockaddr *)&local, sizeof(local)) < 0) {
    perror("bind(udp)");
    return 1;
  }
  socklen_t local_len = sizeof(local);
  int local_port = 0;
  if (getsockname(udp, (struct sockaddr *)&local, &local_len) == 0) {
    local_port = ntohs(local.sin_port);
  }
  struct sockaddr_in hub;
  memset(&hub, 0, sizeof(hub));
  hub.sin_family = AF_INET;
  hub.sin_port = htons(HUB_PORT);
  hub.sin_addr.s_addr = inet_addr("127.0.0.1");
  printf("UDP local port %d, pinging 127.0.0.1:%d every %d ms\n", local_port,
         HUB_PORT, PING_INTERVAL_MS);
  fflush(stdout);

  int seq = 0;
  int received = 0;
  int shown = 0;
  long long next_ping = 0; /* すぐ最初の ping を送る */
  while (!app.closed) {
    if (wl_display_dispatch_pending(app.display) < 0) {
      fprintf(stderr, "wl_display_dispatch_pending failed\n");
      return 1;
    }
    if (app.configured && !shown) {
      draw(&app);
      shown = 1;
      printf("window shown (close window to exit)\n");
      fflush(stdout);
    }

    long long now = now_ms();
    if (now >= next_ping) {
      seq++;
      char text[64];
      int len = snprintf(text, sizeof(text), "ping %d from c", seq);
      ssize_t n = sendto(udp, text, (size_t)len, 0,
                         (struct sockaddr *)&hub, sizeof(hub));
      if (n < 0) {
        perror("sendto");
      } else {
        printf("sent to 127.0.0.1:%d: %s\n", HUB_PORT, text);
        fflush(stdout);
      }
      next_ping = now + PING_INTERVAL_MS;
    }

    for (;;) {
      char buf[512];
      struct sockaddr_in from;
      socklen_t from_len = sizeof(from);
      ssize_t n = recvfrom(udp, buf, sizeof(buf) - 1, MSG_DONTWAIT,
                           (struct sockaddr *)&from, &from_len);
      if (n < 0) break; /* EAGAIN: 受信なし */
      buf[n] = '\0';
      received++;
      app.color_index++;
      printf("recv from 127.0.0.1:%d: %s (color -> %d)\n",
             ntohs(from.sin_port), buf,
             app.color_index % (int)PALETTE_SIZE);
      if (received == 1) {
        printf("DEMO_OK c udp_gui received UDP, color changed\n");
      }
      fflush(stdout);
      if (app.configured) draw(&app);
    }

    /* Wayland イベントが来るか 10ms 経つまで待つ (ポーリング間隔) */
    if (avfs_display_poll(10) < 0 && !app.closed) {
      fprintf(stderr, "display disconnected\n");
      return 1;
    }
  }
  printf("DEMO_OK c udp_gui closed (received %d)\n", received);

  close(udp);
  wl_buffer_destroy(app.buffer);
  wl_shm_pool_destroy(app.pool);
  xdg_toplevel_destroy(app.toplevel);
  xdg_surface_destroy(app.xdg_surface);
  wl_surface_destroy(app.surface);
  wl_display_disconnect(app.display);
  return 0;
}
