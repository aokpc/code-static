/* async-vfs-runtime: WASI 向け Wayland クライアント最小スタブ。
 *
 * libwayland 本体の移植ではなく、wayland-client 風の最小 API を
 * avfs_display WASI 拡張 import 経由で SAB リング輸送層に接続する。
 * ワイヤプロトコル自体はコンポジタ核（src/display/）と互換で、
 * このスタブがワイヤを組み立てる。
 *
 * 使い方: このヘッダを include パスに置き、wayland-client.c を
 * 一緒にコンパイル・リンクする。表示接続が無い環境では
 * wl_display_connect が NULL を返す。
 *
 * libwayland との差異:
 * - wl_shm pool は fd + mmap の代わりに avfs_shm_create_pool() で
 *   作り、描画先ポインタを直接受け取る。ピクセルは
 *   wl_surface_commit() の時点でホスト側共有バッファへ同期される。
 * - wl_proxy 汎用 API（marshal_flags / add_listener / event_queue /
 *   prepare_read 系）も最小実装がある。対応インターフェースは
 *   下記 extern の範囲のみで、未知のものは明示エラー（NULL + errno）。
 * - fd は無い（wl_display_get_fd は -1）。poll 連携は
 *   wl_display_prepare_read + avfs_display_poll + read_events で行う。
 */
#ifndef AVFS_WAYLAND_CLIENT_H
#define AVFS_WAYLAND_CLIENT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef int32_t wl_fixed_t;
static inline double wl_fixed_to_double(wl_fixed_t f) { return f / 256.0; }
static inline wl_fixed_t wl_fixed_from_double(double d) {
  return (wl_fixed_t)(d * 256.0);
}

struct wl_interface;

struct wl_message {
  const char *name;
  const char *signature;
  const struct wl_interface **types;
};

struct wl_interface {
  const char *name;
  int version;
  int method_count;
  const struct wl_message *methods;
  int event_count;
  const struct wl_message *events;
};

struct wl_array {
  size_t size;
  size_t alloc;
  void *data;
};

union wl_argument {
  int32_t i;
  uint32_t u;
  wl_fixed_t f;
  const char *s;
  void *o;
  uint32_t n;
  struct wl_array *a;
  int32_t h;
};

struct wl_display;
struct wl_registry;
struct wl_callback;
struct wl_compositor;
struct wl_surface;
struct wl_shm;
struct wl_shm_pool;
struct wl_buffer;
struct wl_seat;
struct wl_pointer;
struct wl_keyboard;
struct wl_output;
struct wl_region;
struct wl_touch;
struct wl_proxy;
struct wl_event_queue;
struct xdg_wm_base;
struct xdg_positioner;
struct xdg_popup;
struct xdg_surface;
struct xdg_toplevel;

extern const struct wl_interface wl_display_interface;
extern const struct wl_interface wl_registry_interface;
extern const struct wl_interface wl_callback_interface;
extern const struct wl_interface wl_compositor_interface;
extern const struct wl_interface wl_surface_interface;
extern const struct wl_interface wl_region_interface;
extern const struct wl_interface wl_shm_interface;
extern const struct wl_interface wl_seat_interface;
extern const struct wl_interface wl_shm_pool_interface;
extern const struct wl_interface wl_buffer_interface;
extern const struct wl_interface wl_pointer_interface;
extern const struct wl_interface wl_keyboard_interface;
extern const struct wl_interface wl_touch_interface;
extern const struct wl_interface wl_output_interface;
extern const struct wl_interface xdg_wm_base_interface;
extern const struct wl_interface xdg_surface_interface;
extern const struct wl_interface xdg_toplevel_interface;
extern const struct wl_interface xdg_positioner_interface;
extern const struct wl_interface xdg_popup_interface;

/* wl_shm format */
enum wl_shm_format {
  WL_SHM_FORMAT_ARGB8888 = 0,
  WL_SHM_FORMAT_XRGB8888 = 1
};

/* wl_seat capability */
enum wl_seat_capability {
  WL_SEAT_CAPABILITY_POINTER = 1,
  WL_SEAT_CAPABILITY_KEYBOARD = 2,
  WL_SEAT_CAPABILITY_TOUCH = 4
};

/* wl_pointer button state / wl_keyboard key state */
enum wl_pointer_button_state {
  WL_POINTER_BUTTON_STATE_RELEASED = 0,
  WL_POINTER_BUTTON_STATE_PRESSED = 1
};
enum wl_keyboard_key_state {
  WL_KEYBOARD_KEY_STATE_RELEASED = 0,
  WL_KEYBOARD_KEY_STATE_PRESSED = 1
};

/* --- listener --- */

struct wl_registry_listener {
  void (*global)(void *data, struct wl_registry *registry, uint32_t name,
                 const char *interface, uint32_t version);
  void (*global_remove)(void *data, struct wl_registry *registry,
                        uint32_t name);
};

struct wl_callback_listener {
  void (*done)(void *data, struct wl_callback *callback,
               uint32_t callback_data);
};

struct wl_surface_listener {
  void (*enter)(void *data, struct wl_surface *surface,
                struct wl_output *output);
  void (*leave)(void *data, struct wl_surface *surface,
                struct wl_output *output);
};

struct wl_shm_listener {
  void (*format)(void *data, struct wl_shm *shm, uint32_t format);
};

struct wl_buffer_listener {
  void (*release)(void *data, struct wl_buffer *buffer);
};

struct xdg_wm_base_listener {
  void (*ping)(void *data, struct xdg_wm_base *wm_base, uint32_t serial);
};

struct xdg_surface_listener {
  void (*configure)(void *data, struct xdg_surface *xdg_surface,
                    uint32_t serial);
};

struct xdg_toplevel_listener {
  void (*configure)(void *data, struct xdg_toplevel *toplevel,
                    int32_t width, int32_t height);
  void (*close)(void *data, struct xdg_toplevel *toplevel);
};

struct wl_seat_listener {
  void (*capabilities)(void *data, struct wl_seat *seat,
                       uint32_t capabilities);
  void (*name)(void *data, struct wl_seat *seat, const char *name);
};

struct wl_pointer_listener {
  void (*enter)(void *data, struct wl_pointer *pointer, uint32_t serial,
                struct wl_surface *surface, wl_fixed_t x, wl_fixed_t y);
  void (*leave)(void *data, struct wl_pointer *pointer, uint32_t serial,
                struct wl_surface *surface);
  void (*motion)(void *data, struct wl_pointer *pointer, uint32_t time,
                 wl_fixed_t x, wl_fixed_t y);
  void (*button)(void *data, struct wl_pointer *pointer, uint32_t serial,
                 uint32_t time, uint32_t button, uint32_t state);
  void (*axis)(void *data, struct wl_pointer *pointer, uint32_t time,
               uint32_t axis, wl_fixed_t value);
  void (*frame)(void *data, struct wl_pointer *pointer);
};

struct wl_keyboard_listener {
  void (*keymap)(void *data, struct wl_keyboard *keyboard, uint32_t format,
                 int32_t fd, uint32_t size);
  void (*enter)(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                struct wl_surface *surface);
  void (*leave)(void *data, struct wl_keyboard *keyboard, uint32_t serial,
                struct wl_surface *surface);
  void (*key)(void *data, struct wl_keyboard *keyboard, uint32_t serial,
              uint32_t time, uint32_t key, uint32_t state);
  void (*modifiers)(void *data, struct wl_keyboard *keyboard,
                    uint32_t serial, uint32_t mods_depressed,
                    uint32_t mods_latched, uint32_t mods_locked,
                    uint32_t group);
  void (*repeat_info)(void *data, struct wl_keyboard *keyboard,
                      int32_t rate, int32_t delay);
};

struct wl_touch_listener {
  void (*down)(void *data, struct wl_touch *touch, uint32_t serial,
               uint32_t time, struct wl_surface *surface, int32_t id,
               wl_fixed_t x, wl_fixed_t y);
  void (*up)(void *data, struct wl_touch *touch, uint32_t serial,
             uint32_t time, int32_t id);
  void (*motion)(void *data, struct wl_touch *touch, uint32_t time,
                 int32_t id, wl_fixed_t x, wl_fixed_t y);
  void (*frame)(void *data, struct wl_touch *touch);
  void (*cancel)(void *data, struct wl_touch *touch);
};

struct wl_output_listener {
  void (*geometry)(void *data, struct wl_output *output, int32_t x,
                   int32_t y, int32_t physical_width,
                   int32_t physical_height, int32_t subpixel,
                   const char *make, const char *model,
                   int32_t transform);
  void (*mode)(void *data, struct wl_output *output, uint32_t flags,
               int32_t width, int32_t height, int32_t refresh);
  void (*done)(void *data, struct wl_output *output);
  void (*scale)(void *data, struct wl_output *output, int32_t factor);
};

/* --- wl_display --- */

struct wl_display *wl_display_connect(const char *name);
void wl_display_disconnect(struct wl_display *display);
struct wl_registry *wl_display_get_registry(struct wl_display *display);
struct wl_callback *wl_display_sync(struct wl_display *display);
int wl_display_roundtrip(struct wl_display *display);
/* イベントが来るまでブロックして配送する。戻り値は配送件数、エラーで -1。 */
int wl_display_dispatch(struct wl_display *display);
/* 溜まっているイベントだけ配送する（ブロックしない）。 */
int wl_display_dispatch_pending(struct wl_display *display);
int wl_display_flush(struct wl_display *display);
int wl_display_get_error(struct wl_display *display);
/* fd は無いので常に -1。poll の代わりに avfs_display_poll を使う。 */
int wl_display_get_fd(struct wl_display *display);
/* 既定キューに未配送イベントが無ければ 0（poll 可能）、あれば -1。 */
int wl_display_prepare_read(struct wl_display *display);
/* ブロッキングで読み、各プロキシのキューへ振り分ける（配送はしない）。 */
int wl_display_read_events(struct wl_display *display);
void wl_display_cancel_read(struct wl_display *display);
/* SAB 輸送に読めるデータが来るまで待つ。timeout_ms<0 は無期限。
 * 戻り値: 1 読める / 0 タイムアウト / -1 切断・エラー。 */
int avfs_display_poll(int timeout_ms);

/* --- wl_event_queue --- */

struct wl_event_queue *wl_display_create_queue(struct wl_display *display);
void wl_event_queue_destroy(struct wl_event_queue *queue);
int wl_display_dispatch_queue(struct wl_display *display,
                              struct wl_event_queue *queue);
int wl_display_dispatch_queue_pending(struct wl_display *display,
                                      struct wl_event_queue *queue);

/* --- wl_proxy 汎用 API --- */

#define WL_MARSHAL_FLAG_DESTROY (1 << 0)

struct wl_proxy *wl_proxy_create(struct wl_proxy *factory,
                                 const struct wl_interface *interface);
/* 生成コード風 marshal。new_id を含むリクエストでは interface に
 * 生成先インターフェースを渡し、対応する可変長引数には NULL を渡す。
 * 未知の opcode / インターフェースでは NULL + errno=ENOTSUP。 */
struct wl_proxy *wl_proxy_marshal_flags(
    struct wl_proxy *proxy, uint32_t opcode,
    const struct wl_interface *interface, uint32_t version,
    uint32_t flags, ...);
struct wl_proxy *wl_proxy_marshal(struct wl_proxy *proxy, uint32_t opcode,
                                  ...);
int wl_proxy_add_listener(struct wl_proxy *proxy,
                          void (**implementation)(void), void *data);
uint32_t wl_proxy_get_version(struct wl_proxy *proxy);
uint32_t wl_proxy_get_id(struct wl_proxy *proxy);
const char *wl_proxy_get_interface(struct wl_proxy *proxy);
void wl_proxy_set_user_data(struct wl_proxy *proxy, void *user_data);
void *wl_proxy_get_user_data(struct wl_proxy *proxy);
/* queue が NULL なら既定キューへ戻す。 */
void wl_proxy_set_queue(struct wl_proxy *proxy,
                        struct wl_event_queue *queue);
void wl_proxy_destroy(struct wl_proxy *proxy);

/* --- wl_registry --- */

int wl_registry_add_listener(struct wl_registry *registry,
                             const struct wl_registry_listener *listener,
                             void *data);
void *wl_registry_bind(struct wl_registry *registry, uint32_t name,
                       const struct wl_interface *interface,
                       uint32_t version);

/* --- wl_callback / wl_surface --- */

int wl_callback_add_listener(struct wl_callback *callback,
                             const struct wl_callback_listener *listener,
                             void *data);
struct wl_surface *wl_compositor_create_surface(
    struct wl_compositor *compositor);
struct wl_region *wl_compositor_create_region(
    struct wl_compositor *compositor);
void wl_region_add(struct wl_region *region, int32_t x, int32_t y,
                   int32_t width, int32_t height);
void wl_region_subtract(struct wl_region *region, int32_t x, int32_t y,
                        int32_t width, int32_t height);
void wl_region_destroy(struct wl_region *region);
int wl_surface_add_listener(struct wl_surface *surface,
                            const struct wl_surface_listener *listener,
                            void *data);
void wl_surface_attach(struct wl_surface *surface,
                       struct wl_buffer *buffer, int32_t x, int32_t y);
void wl_surface_damage(struct wl_surface *surface, int32_t x, int32_t y,
                       int32_t width, int32_t height);
void wl_surface_damage_buffer(struct wl_surface *surface, int32_t x,
                              int32_t y, int32_t width, int32_t height);
void wl_surface_set_opaque_region(struct wl_surface *surface,
                                  struct wl_region *region);
void wl_surface_set_input_region(struct wl_surface *surface,
                                 struct wl_region *region);
void wl_surface_set_buffer_transform(struct wl_surface *surface,
                                     int32_t transform);
void wl_surface_set_buffer_scale(struct wl_surface *surface, int32_t scale);
struct wl_callback *wl_surface_frame(struct wl_surface *surface);
void wl_surface_commit(struct wl_surface *surface);
void wl_surface_destroy(struct wl_surface *surface);

/* --- wl_shm --- */

int wl_shm_add_listener(struct wl_shm *shm,
                        const struct wl_shm_listener *listener, void *data);
/* fd+mmap の代替。size バイトの pool を作り、描画先を *data へ返す。
 * ピクセル形式は ARGB8888（メモリ上 B,G,R,A の順）。 */
struct wl_shm_pool *avfs_shm_create_pool(struct wl_shm *shm, int32_t size,
                                         void **data);
/* pool データが arena SAB 上に直接置かれている（commit 時コピー
 * 無し）場合に 1。shared imported memory でリンクし、arena に
 * memory/memoryOffset が設定された場合のみ成立する。 */
int avfs_shm_pool_is_zero_copy(struct wl_shm_pool *pool);
/* 統計: [0]=sync コピー回数 [1]=コピーバイト数 [2]=sync 省略回数
 * [3]=ゼロコピー確保回数。 */
int avfs_display_shm_stats(uint32_t stats[4]);
struct wl_buffer *wl_shm_pool_create_buffer(struct wl_shm_pool *pool,
                                            int32_t offset, int32_t width,
                                            int32_t height,
                                            int32_t stride,
                                            uint32_t format);
void wl_shm_pool_destroy(struct wl_shm_pool *pool);
void wl_shm_pool_resize(struct wl_shm_pool *pool, int32_t size);
int wl_buffer_add_listener(struct wl_buffer *buffer,
                           const struct wl_buffer_listener *listener,
                           void *data);
void wl_buffer_destroy(struct wl_buffer *buffer);

/* --- xdg-shell --- */

void xdg_wm_base_destroy(struct xdg_wm_base *wm_base);
int xdg_wm_base_add_listener(struct xdg_wm_base *wm_base,
                             const struct xdg_wm_base_listener *listener,
                             void *data);
void xdg_wm_base_pong(struct xdg_wm_base *wm_base, uint32_t serial);
struct xdg_surface *xdg_wm_base_get_xdg_surface(
    struct xdg_wm_base *wm_base, struct wl_surface *surface);
int xdg_surface_add_listener(struct xdg_surface *xdg_surface,
                             const struct xdg_surface_listener *listener,
                             void *data);
struct xdg_toplevel *xdg_surface_get_toplevel(
    struct xdg_surface *xdg_surface);
void xdg_surface_ack_configure(struct xdg_surface *xdg_surface,
                               uint32_t serial);
void xdg_surface_set_window_geometry(struct xdg_surface *xdg_surface,
                                     int32_t x, int32_t y, int32_t width,
                                     int32_t height);
void xdg_surface_destroy(struct xdg_surface *xdg_surface);
int xdg_toplevel_add_listener(struct xdg_toplevel *toplevel,
                              const struct xdg_toplevel_listener *listener,
                              void *data);
void xdg_toplevel_set_title(struct xdg_toplevel *toplevel,
                            const char *title);
void xdg_toplevel_set_app_id(struct xdg_toplevel *toplevel,
                             const char *app_id);
void xdg_toplevel_set_parent(struct xdg_toplevel *toplevel,
                             struct xdg_toplevel *parent);
void xdg_toplevel_set_max_size(struct xdg_toplevel *toplevel, int32_t width,
                               int32_t height);
void xdg_toplevel_set_min_size(struct xdg_toplevel *toplevel, int32_t width,
                               int32_t height);
void xdg_toplevel_set_maximized(struct xdg_toplevel *toplevel);
void xdg_toplevel_unset_maximized(struct xdg_toplevel *toplevel);
void xdg_toplevel_set_fullscreen(struct xdg_toplevel *toplevel,
                                 struct wl_output *output);
void xdg_toplevel_unset_fullscreen(struct xdg_toplevel *toplevel);
void xdg_toplevel_set_minimized(struct xdg_toplevel *toplevel);
void xdg_toplevel_destroy(struct xdg_toplevel *toplevel);

/* --- wl_seat --- */

int wl_seat_add_listener(struct wl_seat *seat,
                         const struct wl_seat_listener *listener,
                         void *data);
struct wl_pointer *wl_seat_get_pointer(struct wl_seat *seat);
struct wl_keyboard *wl_seat_get_keyboard(struct wl_seat *seat);
struct wl_touch *wl_seat_get_touch(struct wl_seat *seat);
void wl_seat_release(struct wl_seat *seat);
void wl_pointer_release(struct wl_pointer *pointer);
void wl_keyboard_release(struct wl_keyboard *keyboard);
int wl_touch_add_listener(struct wl_touch *touch,
                          const struct wl_touch_listener *listener,
                          void *data);
void wl_touch_release(struct wl_touch *touch);
int wl_pointer_add_listener(struct wl_pointer *pointer,
                            const struct wl_pointer_listener *listener,
                            void *data);
int wl_keyboard_add_listener(struct wl_keyboard *keyboard,
                             const struct wl_keyboard_listener *listener,
                             void *data);
int wl_output_add_listener(struct wl_output *output,
                           const struct wl_output_listener *listener,
                           void *data);
void wl_output_release(struct wl_output *output);

#ifdef __cplusplus
}
#endif

#endif
