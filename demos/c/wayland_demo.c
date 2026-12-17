/* C Wayland デモ: 市松模様のウィンドウを表示する。
 *
 * コンパイル・実行 (workspace/demos をカレントにして):
 *   clang c/wayland_demo.c /usr/share/avfs-guest/wayland-client.c -o /tmp/wl
 *   /tmp/wl
 *
 * guest スタブ (wayland-client.c) を一緒にリンクする。ヘッダは
 * /usr/include/wayland-client.h。wl_shm pool は fd+mmap の代わりに
 * avfs_shm_create_pool() で作り、描画先ポインタを直接受け取る
 * (ピクセルは wl_surface_commit() 時点でホスト側へ同期される)。
 * ウィンドウを閉じると終了する。表示タブが無効だと接続に失敗する。
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "wayland-client.h"

#define WIDTH 320
#define HEIGHT 240
#define CELL 40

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
  (void)width;  /* 固定サイズで描くので提案サイズは使わない */
  (void)height;
}

static void toplevel_close(void *data, struct xdg_toplevel *toplevel) {
  struct app *app = data;
  (void)toplevel;
  app->closed = 1;
}

static const struct xdg_toplevel_listener toplevel_listener = {
    toplevel_configure, toplevel_close};

/* 市松模様を描いて commit する。ピクセルは ARGB8888。 */
static void draw(struct app *app) {
  for (int y = 0; y < HEIGHT; y++) {
    for (int x = 0; x < WIDTH; x++) {
      int dark = ((x / CELL) + (y / CELL)) % 2;
      app->pixels[y * WIDTH + x] = dark ? 0xff2850c8u : 0xfff0f0f0u;
    }
  }
  wl_surface_attach(app->surface, app->buffer, 0, 0);
  wl_surface_damage(app->surface, 0, 0, WIDTH, HEIGHT);
  wl_surface_commit(app->surface);
}

int main(void) {
  struct app app;
  memset(&app, 0, sizeof(app));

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
    fprintf(stderr, "required globals missing (compositor=%p shm=%p "
                    "xdg_wm_base=%p)\n",
            (void *)app.compositor, (void *)app.shm, (void *)app.wm_base);
    return 1;
  }
  xdg_wm_base_add_listener(app.wm_base, &wm_base_listener, &app);

  app.surface = wl_compositor_create_surface(app.compositor);
  app.xdg_surface = xdg_wm_base_get_xdg_surface(app.wm_base, app.surface);
  xdg_surface_add_listener(app.xdg_surface, &xdg_surface_listener, &app);
  app.toplevel = xdg_surface_get_toplevel(app.xdg_surface);
  xdg_toplevel_add_listener(app.toplevel, &toplevel_listener, &app);
  xdg_toplevel_set_title(app.toplevel, "C Wayland demo");
  xdg_toplevel_set_app_id(app.toplevel, "c-wayland-demo");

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

  /* バッファ無しで commit して最初の configure を待つ */
  wl_surface_commit(app.surface);
  while (!app.configured && !app.closed) {
    if (wl_display_dispatch(app.display) < 0) {
      fprintf(stderr, "wl_display_dispatch failed\n");
      return 1;
    }
  }
  if (app.closed) return 0;

  draw(&app);
  printf("DEMO_OK c wayland window shown (%dx%d checkerboard, "
         "close window to exit)\n",
         WIDTH, HEIGHT);
  fflush(stdout);

  while (!app.closed) {
    if (wl_display_dispatch(app.display) < 0) {
      fprintf(stderr, "wl_display_dispatch failed\n");
      return 1;
    }
  }
  printf("DEMO_OK c wayland closed\n");

  wl_buffer_destroy(app.buffer);
  wl_shm_pool_destroy(app.pool);
  xdg_toplevel_destroy(app.toplevel);
  xdg_surface_destroy(app.xdg_surface);
  wl_surface_destroy(app.surface);
  wl_display_disconnect(app.display);
  return 0;
}
