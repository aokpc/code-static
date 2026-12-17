/* async-vfs-runtime: WASI 向け Wayland クライアント最小スタブ実装。
 * avfs_display WASI 拡張 import 経由で SAB リング輸送層に接続し、
 * ワイヤプロトコル（src/display/wire.js と互換）を組み立てる。
 * wayland-client.h と合わせてコンパイル・リンクすること。 */
#include "wayland-client.h"

#include <errno.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

__attribute__((import_module("avfs_display"), import_name("available")))
extern int __avfs_display_available(void);
__attribute__((import_module("avfs_display"), import_name("send")))
extern int __avfs_display_send(const void *ptr, int len);
__attribute__((import_module("avfs_display"), import_name("recv")))
extern int __avfs_display_recv(void *ptr, int cap, int timeout_ms);
__attribute__((import_module("avfs_display"), import_name("shm_alloc")))
extern int __avfs_display_shm_alloc(int size, uint32_t *handle,
                                    void **ptr);
__attribute__((import_module("avfs_display"), import_name("shm_sync")))
extern int __avfs_display_shm_sync(uint32_t handle, const void *ptr,
                                   int len);
__attribute__((import_module("avfs_display"), import_name("shm_free")))
extern int __avfs_display_shm_free(uint32_t handle);
__attribute__((import_module("avfs_display"), import_name("poll")))
extern int __avfs_display_poll(int timeout_ms);
__attribute__((import_module("avfs_display"), import_name("shm_stats")))
extern int __avfs_display_shm_stats(uint32_t *stats);

/* インターフェース定義（src/display/protocol.js と対応） */
static const struct wl_message wl_display_methods[] = {
  { "sync", "n", (const struct wl_interface *[]){&wl_callback_interface} },
  { "get_registry", "n", (const struct wl_interface *[]){&wl_registry_interface} },
};
static const struct wl_message wl_display_events[] = {
  { "error", "ous", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "delete_id", "u", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message wl_registry_methods[] = {
  { "bind", "usun", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
};
static const struct wl_message wl_registry_events[] = {
  { "global", "usu", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "global_remove", "u", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message wl_compositor_methods[] = {
  { "create_surface", "n", (const struct wl_interface *[]){&wl_surface_interface} },
  { "create_region", "n", (const struct wl_interface *[]){&wl_region_interface} },
};
static const struct wl_message wl_region_methods[] = {
  { "destroy", "", NULL },
  { "add", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "subtract", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
};
static const struct wl_message wl_surface_methods[] = {
  { "destroy", "", NULL },
  { "attach", "oii", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "damage", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "frame", "n", (const struct wl_interface *[]){&wl_callback_interface} },
  { "set_opaque_region", "o", (const struct wl_interface *[]){NULL} },
  { "set_input_region", "o", (const struct wl_interface *[]){NULL} },
  { "commit", "", NULL },
  { "set_buffer_transform", "i", (const struct wl_interface *[]){NULL} },
  { "set_buffer_scale", "i", (const struct wl_interface *[]){NULL} },
  { "damage_buffer", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
};
static const struct wl_message wl_surface_events[] = {
  { "enter", "o", (const struct wl_interface *[]){NULL} },
  { "leave", "o", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message wl_shm_methods[] = {
  { "create_pool", "nhi", (const struct wl_interface *[]){&wl_shm_pool_interface, NULL, NULL} },
};
static const struct wl_message wl_shm_pool_methods[] = {
  { "create_buffer", "niiiiu", (const struct wl_interface *[]){&wl_buffer_interface, NULL, NULL, NULL, NULL, NULL} },
  { "destroy", "", NULL },
  { "resize", "i", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message xdg_wm_base_methods[] = {
  { "destroy", "", NULL },
  { "create_positioner", "n", (const struct wl_interface *[]){&xdg_positioner_interface} },
  { "get_xdg_surface", "no", (const struct wl_interface *[]){&xdg_surface_interface, NULL} },
  { "pong", "u", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message xdg_positioner_methods[] = {
  { "destroy", "", NULL },
  { "set_size", "ii", (const struct wl_interface *[]){NULL, NULL} },
  { "set_anchor_rect", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "set_anchor", "u", (const struct wl_interface *[]){NULL} },
  { "set_gravity", "u", (const struct wl_interface *[]){NULL} },
  { "set_constraint_adjustment", "u", (const struct wl_interface *[]){NULL} },
  { "set_offset", "ii", (const struct wl_interface *[]){NULL, NULL} },
};
static const struct wl_message xdg_surface_methods[] = {
  { "destroy", "", NULL },
  { "get_toplevel", "n", (const struct wl_interface *[]){&xdg_toplevel_interface} },
  { "get_popup", "noo", (const struct wl_interface *[]){&xdg_popup_interface, NULL, NULL} },
  { "set_window_geometry", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "ack_configure", "u", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message xdg_toplevel_methods[] = {
  { "destroy", "", NULL },
  { "set_parent", "o", (const struct wl_interface *[]){NULL} },
  { "set_title", "s", (const struct wl_interface *[]){NULL} },
  { "set_app_id", "s", (const struct wl_interface *[]){NULL} },
  { "show_window_menu", "ouii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "move", "ou", (const struct wl_interface *[]){NULL, NULL} },
  { "resize", "ouu", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "set_max_size", "ii", (const struct wl_interface *[]){NULL, NULL} },
  { "set_min_size", "ii", (const struct wl_interface *[]){NULL, NULL} },
  { "set_maximized", "", NULL },
  { "unset_maximized", "", NULL },
  { "set_fullscreen", "o", (const struct wl_interface *[]){NULL} },
  { "unset_fullscreen", "", NULL },
  { "set_minimized", "", NULL },
};
static const struct wl_message xdg_toplevel_events[] = {
  { "configure", "iia", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "close", "", NULL },
};
static const struct wl_message xdg_popup_methods[] = {
  { "destroy", "", NULL },
  { "grab", "ou", (const struct wl_interface *[]){NULL, NULL} },
  { "reposition", "ou", (const struct wl_interface *[]){NULL, NULL} },
};
static const struct wl_message xdg_popup_events[] = {
  { "configure", "iiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "popup_done", "", NULL },
  { "repositioned", "u", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message wl_seat_methods[] = {
  { "get_pointer", "n", (const struct wl_interface *[]){&wl_pointer_interface} },
  { "get_keyboard", "n", (const struct wl_interface *[]){&wl_keyboard_interface} },
  { "get_touch", "n", (const struct wl_interface *[]){&wl_touch_interface} },
  { "release", "", NULL },
};
static const struct wl_message wl_seat_events[] = {
  { "capabilities", "u", (const struct wl_interface *[]){NULL} },
  { "name", "s", (const struct wl_interface *[]){NULL} },
};
static const struct wl_message wl_pointer_methods[] = {
  { "set_cursor", "uoii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "release", "", NULL },
};
static const struct wl_message wl_pointer_events[] = {
  { "enter", "uoff", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "leave", "uo", (const struct wl_interface *[]){NULL, NULL} },
  { "motion", "uff", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "button", "uuuu", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "axis", "uuf", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "frame", "", NULL },
  { "axis_source", "u", (const struct wl_interface *[]){NULL} },
  { "axis_stop", "uu", (const struct wl_interface *[]){NULL, NULL} },
  { "axis_discrete", "ui", (const struct wl_interface *[]){NULL, NULL} },
  { "axis_value120", "ui", (const struct wl_interface *[]){NULL, NULL} },
  { "axis_relative_direction", "uu", (const struct wl_interface *[]){NULL, NULL} },
};
static const struct wl_message wl_keyboard_methods[] = {
  { "release", "", NULL },
};
static const struct wl_message wl_keyboard_events[] = {
  { "keymap", "uhu", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "enter", "uoa", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "leave", "uo", (const struct wl_interface *[]){NULL, NULL} },
  { "key", "uuuu", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "modifiers", "uuuuu", (const struct wl_interface *[]){NULL, NULL, NULL, NULL, NULL} },
  { "repeat_info", "ii", (const struct wl_interface *[]){NULL, NULL} },
};
static const struct wl_message wl_touch_methods[] = {
  { "release", "", NULL },
};
static const struct wl_message wl_touch_events[] = {
  { "down", "uuoiff", (const struct wl_interface *[]){NULL, NULL, NULL, NULL, NULL, NULL} },
  { "up", "uui", (const struct wl_interface *[]){NULL, NULL, NULL} },
  { "motion", "uiff", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "frame", "", NULL },
  { "cancel", "", NULL },
};
static const struct wl_message wl_output_methods[] = {
  { "release", "", NULL },
};
static const struct wl_message wl_output_events[] = {
  { "geometry", "iiiiissi", (const struct wl_interface *[]){NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL} },
  { "mode", "uiii", (const struct wl_interface *[]){NULL, NULL, NULL, NULL} },
  { "done", "", NULL },
  { "scale", "i", (const struct wl_interface *[]){NULL} },
  { "name", "s", (const struct wl_interface *[]){NULL} },
  { "description", "s", (const struct wl_interface *[]){NULL} },
};
const struct wl_interface wl_display_interface = {
  "wl_display", 1, 2,
  wl_display_methods, 2,
  wl_display_events
};
const struct wl_interface wl_registry_interface = {
  "wl_registry", 1, 1,
  wl_registry_methods, 2,
  wl_registry_events
};
static const struct wl_message wl_callback_events[] = {
  { "done", "u", (const struct wl_interface *[]){NULL} },
};
const struct wl_interface wl_callback_interface = {
  "wl_callback", 1, 0,
  NULL, 1,
  wl_callback_events
};
const struct wl_interface wl_compositor_interface = {
  "wl_compositor", 4, 2,
  wl_compositor_methods, 0,
  NULL
};
const struct wl_interface wl_region_interface = {
  "wl_region", 1, 3,
  wl_region_methods, 0,
  NULL
};
const struct wl_interface wl_surface_interface = {
  "wl_surface", 4, 10,
  wl_surface_methods, 2,
  wl_surface_events
};
const struct wl_interface wl_shm_interface = {
  "wl_shm", 1, 1,
  wl_shm_methods, 0,
  NULL
};
const struct wl_interface wl_shm_pool_interface = {
  "wl_shm_pool", 1, 3,
  wl_shm_pool_methods, 0,
  NULL
};
static const struct wl_message wl_buffer_methods[] = {
  { "destroy", "", NULL },
};
static const struct wl_message wl_buffer_events[] = {
  { "release", "", NULL },
};
const struct wl_interface wl_buffer_interface = {
  "wl_buffer", 1, 1,
  wl_buffer_methods, 1,
  wl_buffer_events
};
static const struct wl_message xdg_wm_base_events[] = {
  { "ping", "u", (const struct wl_interface *[]){NULL} },
};
const struct wl_interface xdg_wm_base_interface = {
  "xdg_wm_base", 2, 4,
  xdg_wm_base_methods, 1,
  xdg_wm_base_events
};
const struct wl_interface xdg_positioner_interface = {
  "xdg_positioner", 2, 7,
  xdg_positioner_methods, 0,
  NULL
};
const struct wl_interface xdg_surface_interface = {
  "xdg_surface", 2, 5,
  xdg_surface_methods, 0,
  NULL
};
const struct wl_interface xdg_toplevel_interface = {
  "xdg_toplevel", 2, 14,
  xdg_toplevel_methods, 2,
  xdg_toplevel_events
};
const struct wl_interface xdg_popup_interface = {
  "xdg_popup", 2, 3,
  xdg_popup_methods, 3,
  xdg_popup_events
};
const struct wl_interface wl_seat_interface = {
  "wl_seat", 5, 4,
  wl_seat_methods, 2,
  wl_seat_events
};
const struct wl_interface wl_pointer_interface = {
  "wl_pointer", 5, 2,
  wl_pointer_methods, 11,
  wl_pointer_events
};
const struct wl_interface wl_keyboard_interface = {
  "wl_keyboard", 5, 1,
  wl_keyboard_methods, 6,
  wl_keyboard_events
};
const struct wl_interface wl_touch_interface = {
  "wl_touch", 5, 1,
  wl_touch_methods, 5,
  wl_touch_events
};
const struct wl_interface wl_output_interface = {
  "wl_output", 4, 1,
  wl_output_methods, 6,
  wl_output_events
};

enum iface {
  IF_DISPLAY, IF_REGISTRY, IF_CALLBACK, IF_COMPOSITOR, IF_SURFACE,
  IF_REGION, IF_SHM, IF_SHM_POOL, IF_BUFFER, IF_XDG_WM_BASE,
  IF_XDG_POSITIONER, IF_XDG_SURFACE, IF_XDG_TOPLEVEL, IF_XDG_POPUP,
  IF_SEAT, IF_POINTER, IF_KEYBOARD, IF_TOUCH, IF_OUTPUT,
  IF_UNKNOWN
};

static const struct wl_interface *iface_interface(enum iface iface) {
  switch (iface) {
    case IF_DISPLAY: return &wl_display_interface;
    case IF_REGISTRY: return &wl_registry_interface;
    case IF_CALLBACK: return &wl_callback_interface;
    case IF_COMPOSITOR: return &wl_compositor_interface;
    case IF_SURFACE: return &wl_surface_interface;
    case IF_REGION: return &wl_region_interface;
    case IF_SHM: return &wl_shm_interface;
    case IF_SHM_POOL: return &wl_shm_pool_interface;
    case IF_BUFFER: return &wl_buffer_interface;
    case IF_XDG_WM_BASE: return &xdg_wm_base_interface;
    case IF_XDG_POSITIONER: return &xdg_positioner_interface;
    case IF_XDG_SURFACE: return &xdg_surface_interface;
    case IF_XDG_TOPLEVEL: return &xdg_toplevel_interface;
    case IF_XDG_POPUP: return &xdg_popup_interface;
    case IF_SEAT: return &wl_seat_interface;
    case IF_POINTER: return &wl_pointer_interface;
    case IF_KEYBOARD: return &wl_keyboard_interface;
    case IF_TOUCH: return &wl_touch_interface;
    case IF_OUTPUT: return &wl_output_interface;
    default: return NULL;
  }
}

static enum iface iface_from_name(const char *name) {
  static const struct { const char *name; enum iface iface; } table[] = {
    { "wl_display", IF_DISPLAY }, { "wl_registry", IF_REGISTRY },
    { "wl_callback", IF_CALLBACK }, { "wl_compositor", IF_COMPOSITOR },
    { "wl_surface", IF_SURFACE }, { "wl_region", IF_REGION },
    { "wl_shm", IF_SHM }, { "wl_shm_pool", IF_SHM_POOL },
    { "wl_buffer", IF_BUFFER }, { "xdg_wm_base", IF_XDG_WM_BASE },
    { "xdg_positioner", IF_XDG_POSITIONER },
    { "xdg_surface", IF_XDG_SURFACE },
    { "xdg_toplevel", IF_XDG_TOPLEVEL }, { "xdg_popup", IF_XDG_POPUP },
    { "wl_seat", IF_SEAT }, { "wl_pointer", IF_POINTER },
    { "wl_keyboard", IF_KEYBOARD }, { "wl_touch", IF_TOUCH },
    { "wl_output", IF_OUTPUT },
  };
  for (size_t i = 0; i < sizeof(table) / sizeof(table[0]); i++)
    if (!strcmp(name, table[i].name)) return table[i].iface;
  return IF_UNKNOWN;
}

#define MAX_PROXIES 1024

struct wl_event_queue {
  struct wl_display *display;
  struct queued_event *head;
  struct queued_event *tail;
};

struct queued_event {
  struct queued_event *next;
  struct proxy *proxy;
  uint32_t proxy_id;
  uint16_t opcode;
  uint16_t size; /* args のバイト数 */
  uint8_t args[];
};

struct proxy {
  uint32_t id;
  enum iface iface;
  uint32_t version;
  const void *listener;
  void (**generic_listener)(void);
  void *data;
  void *user_data;
  struct wl_event_queue *queue; /* NULL = 既定キュー */
  struct wl_display *display;
  /* shm pool 専用 */
  uint32_t shm_handle;
  void *shm_data;
  int32_t shm_size;
  int shm_zero_copy; /* shm_data が arena SAB 上（ゲストメモリ内） */
};

struct wl_display {
  struct proxy *proxies[MAX_PROXIES];
  uint32_t next_id;
  int error;
  uint8_t *recv_buf;
  size_t recv_len;
  size_t recv_cap;
  struct wl_event_queue default_queue;
  int prepare_read;
};

/* 全プロキシ型は struct proxy の別名として扱う。 */
#define P(x) ((struct proxy *)(x))

static struct proxy *proxy_new(struct wl_display *d, enum iface iface,
                               uint32_t version) {
  if (d->next_id >= MAX_PROXIES) return NULL;
  struct proxy *p = calloc(1, sizeof(*p));
  if (!p) return NULL;
  p->id = d->next_id++;
  p->iface = iface;
  p->version = version;
  p->display = d;
  d->proxies[p->id] = p;
  return p;
}

static struct proxy *proxy_get(struct wl_display *d, uint32_t id) {
  if (id >= MAX_PROXIES) return NULL;
  return d->proxies[id];
}

/* --- ワイヤ組み立て --- */

struct msg {
  uint8_t buf[1024];
  size_t len;
};

static void msg_init(struct msg *m, uint32_t id, uint16_t opcode) {
  memcpy(m->buf, &id, 4);
  memcpy(m->buf + 4, &opcode, 2);
  m->len = 8;
}

static void msg_u32(struct msg *m, uint32_t v) {
  memcpy(m->buf + m->len, &v, 4);
  m->len += 4;
}

static void msg_i32(struct msg *m, int32_t v) { msg_u32(m, (uint32_t)v); }

static void msg_string(struct msg *m, const char *s) {
  if (!s) { msg_u32(m, 0); return; }
  uint32_t len = (uint32_t)strlen(s) + 1;
  msg_u32(m, len);
  memcpy(m->buf + m->len, s, len);
  m->len += len;
  while (m->len % 4) m->buf[m->len++] = 0;
}

static int msg_send(struct wl_display *d, struct msg *m) {
  uint16_t size = (uint16_t)m->len;
  memcpy(m->buf + 6, &size, 2);
  if (__avfs_display_send(m->buf, (int)m->len) != 0) {
    d->error = EIO;
    return -1;
  }
  return 0;
}

/* new_id を含むリクエスト。割り当てた proxy を返す。 */
static struct proxy *request_new(struct proxy *p, uint16_t opcode,
                                 enum iface creates) {
  struct proxy *np = proxy_new(p->display, creates, p->version);
  if (!np) return NULL;
  struct msg m;
  msg_init(&m, p->id, opcode);
  msg_u32(&m, np->id);
  if (msg_send(p->display, &m) != 0) return NULL;
  return np;
}

static void request0(struct proxy *p, uint16_t opcode) {
  struct msg m;
  msg_init(&m, p->id, opcode);
  msg_send(p->display, &m);
}

/* --- wl_display --- */

struct wl_display *wl_display_connect(const char *name) {
  (void)name;
  if (!__avfs_display_available()) return NULL;
  struct wl_display *d = calloc(1, sizeof(*d));
  if (!d) return NULL;
  d->next_id = 1;
  d->recv_cap = 8192;
  d->recv_buf = malloc(d->recv_cap);
  d->default_queue.display = d;
  struct proxy *disp = proxy_new(d, IF_DISPLAY, 1); /* id 1 */
  if (!disp || !d->recv_buf) { free(d->recv_buf); free(d); return NULL; }
  return d;
}

static void queue_clear(struct wl_event_queue *q) {
  struct queued_event *e = q->head;
  while (e) { struct queued_event *next = e->next; free(e); e = next; }
  q->head = q->tail = NULL;
}

void wl_display_disconnect(struct wl_display *d) {
  if (!d) return;
  queue_clear(&d->default_queue);
  for (uint32_t i = 0; i < MAX_PROXIES; i++) {
    struct proxy *p = d->proxies[i];
    if (p) { free(p->shm_data); free(p); }
  }
  free(d->recv_buf);
  free(d);
}

struct wl_registry *wl_display_get_registry(struct wl_display *d) {
  return (struct wl_registry *)request_new(d->proxies[1], 1, IF_REGISTRY);
}

struct wl_callback *wl_display_sync(struct wl_display *d) {
  return (struct wl_callback *)request_new(d->proxies[1], 0, IF_CALLBACK);
}

int wl_display_flush(struct wl_display *d) { return d->error ? -1 : 0; }
int wl_display_get_error(struct wl_display *d) { return d->error; }

static void roundtrip_done(void *data, struct wl_callback *cb,
                           uint32_t serial) {
  (void)cb; (void)serial;
  *(int *)data = 1;
}

int wl_display_roundtrip(struct wl_display *d) {
  int done = 0;
  struct wl_callback *cb = wl_display_sync(d);
  if (!cb) return -1;
  static const struct wl_callback_listener listener = { roundtrip_done };
  wl_callback_add_listener(cb, &listener, &done);
  while (!done) {
    if (wl_display_dispatch(d) < 0) return -1;
  }
  return 0;
}

/* --- イベント配送 --- */

struct reader {
  const uint8_t *buf;
  size_t offset;
};

static uint32_t rd_u32(struct reader *r) {
  uint32_t v;
  memcpy(&v, r->buf + r->offset, 4);
  r->offset += 4;
  return v;
}
static int32_t rd_i32(struct reader *r) { return (int32_t)rd_u32(r); }
static const char *rd_string(struct reader *r) {
  uint32_t len = rd_u32(r);
  if (len == 0) return NULL;
  const char *s = (const char *)(r->buf + r->offset);
  r->offset += (len + 3) & ~3u;
  return s;
}
static void rd_array_skip(struct reader *r) {
  uint32_t len = rd_u32(r);
  r->offset += (len + 3) & ~3u;
}

/* 汎用 listener へシグネチャに従って引数を渡す。wasm32 では
 * 全引数が 32bit なので、ビットパターンを uint32_t で渡せば
 * 生成コード風 listener（data, proxy, 引数...）と ABI が合う。 */
static void dispatch_generic(struct wl_display *d, struct proxy *p,
                             uint16_t opcode, const uint8_t *args) {
  const struct wl_interface *interface = iface_interface(p->iface);
  if (!interface || opcode >= interface->event_count) return;
  void (*fn)(void) = p->generic_listener[opcode];
  if (!fn) return;
  const char *sig = interface->events[opcode].signature;
  struct reader r = { args, 0 };
  uint32_t argv[16];
  struct wl_array arrays[16];
  int argc = 0;
  for (const char *c = sig; *c && argc < 16; c++) {
    if (*c >= '0' && *c <= '9') continue; /* since-version */
    if (*c == '?') continue;
    switch (*c) {
      case 'i': case 'f': case 'h':
        argv[argc] = (uint32_t)rd_i32(&r); break;
      case 'u': case 'n':
        argv[argc] = rd_u32(&r); break;
      case 's':
        argv[argc] = (uint32_t)(uintptr_t)rd_string(&r); break;
      case 'o': {
        uint32_t id = rd_u32(&r);
        argv[argc] = (uint32_t)(uintptr_t)(id ? proxy_get(d, id) : NULL);
        break;
      }
      case 'a': {
        uint32_t len = rd_u32(&r);
        arrays[argc].size = len;
        arrays[argc].alloc = len;
        arrays[argc].data = (void *)(args + r.offset);
        argv[argc] = (uint32_t)(uintptr_t)&arrays[argc];
        r.offset += (len + 3) & ~3u;
        break;
      }
      default:
        return;
    }
    argc++;
  }
  /* wasm の間接呼び出しは引数個数まで一致しないと trap するので
   * 個数ごとに呼び分ける */
  uint32_t a[8] = {0};
  for (int i = 0; i < argc && i < 8; i++) a[i] = argv[i];
  switch (argc) {
    case 0: ((void (*)(void *, void *))fn)(p->data, p); break;
    case 1: ((void (*)(void *, void *, uint32_t))fn)(
        p->data, p, a[0]); break;
    case 2: ((void (*)(void *, void *, uint32_t, uint32_t))fn)(
        p->data, p, a[0], a[1]); break;
    case 3: ((void (*)(void *, void *, uint32_t, uint32_t,
                       uint32_t))fn)(p->data, p, a[0], a[1], a[2]);
      break;
    case 4: ((void (*)(void *, void *, uint32_t, uint32_t, uint32_t,
                       uint32_t))fn)(p->data, p, a[0], a[1], a[2],
                                      a[3]);
      break;
    case 5: ((void (*)(void *, void *, uint32_t, uint32_t, uint32_t,
                       uint32_t, uint32_t))fn)(
        p->data, p, a[0], a[1], a[2], a[3], a[4]);
      break;
    case 6: ((void (*)(void *, void *, uint32_t, uint32_t, uint32_t,
                       uint32_t, uint32_t, uint32_t))fn)(
        p->data, p, a[0], a[1], a[2], a[3], a[4], a[5]);
      break;
    case 7: ((void (*)(void *, void *, uint32_t, uint32_t, uint32_t,
                       uint32_t, uint32_t, uint32_t, uint32_t))fn)(
        p->data, p, a[0], a[1], a[2], a[3], a[4], a[5], a[6]);
      break;
    default: ((void (*)(void *, void *, uint32_t, uint32_t, uint32_t,
                        uint32_t, uint32_t, uint32_t, uint32_t,
                        uint32_t))fn)(p->data, p, a[0], a[1], a[2],
                                       a[3], a[4], a[5], a[6], a[7]);
      break;
  }
}

static void dispatch_event(struct wl_display *d, struct proxy *p,
                           uint16_t opcode, const uint8_t *args) {
  if (p->generic_listener) {
    dispatch_generic(d, p, opcode, args);
    return;
  }
  struct reader r = { args, 0 };
  const void *l = p->listener;
  void *data = p->data;
  switch (p->iface) {
    case IF_DISPLAY:
      if (opcode == 0) { /* error: o u s */
        rd_u32(&r); uint32_t code = rd_u32(&r); rd_string(&r);
        d->error = (int)code + 1;
      } else if (opcode == 1) { /* delete_id: u */
        uint32_t id = rd_u32(&r);
        struct proxy *dead = proxy_get(d, id);
        if (dead) { d->proxies[id] = NULL; free(dead->shm_data); free(dead); }
      }
      break;
    case IF_REGISTRY: {
      const struct wl_registry_listener *li = l;
      if (opcode == 0) {
        uint32_t name = rd_u32(&r);
        const char *iface = rd_string(&r);
        uint32_t version = rd_u32(&r);
        if (li && li->global)
          li->global(data, (struct wl_registry *)p, name, iface, version);
      } else if (opcode == 1) {
        uint32_t name = rd_u32(&r);
        if (li && li->global_remove)
          li->global_remove(data, (struct wl_registry *)p, name);
      }
      break;
    }
    case IF_CALLBACK: {
      const struct wl_callback_listener *li = l;
      if (opcode == 0 && li && li->done)
        li->done(data, (struct wl_callback *)p, rd_u32(&r));
      break;
    }
    case IF_SURFACE: {
      const struct wl_surface_listener *li = l;
      struct proxy *out = proxy_get(d, rd_u32(&r));
      if (opcode == 0 && li && li->enter)
        li->enter(data, (struct wl_surface *)p, (struct wl_output *)out);
      if (opcode == 1 && li && li->leave)
        li->leave(data, (struct wl_surface *)p, (struct wl_output *)out);
      break;
    }
    case IF_SHM: {
      const struct wl_shm_listener *li = l;
      if (opcode == 0 && li && li->format)
        li->format(data, (struct wl_shm *)p, rd_u32(&r));
      break;
    }
    case IF_BUFFER: {
      const struct wl_buffer_listener *li = l;
      if (opcode == 0 && li && li->release)
        li->release(data, (struct wl_buffer *)p);
      break;
    }
    case IF_XDG_WM_BASE: {
      const struct xdg_wm_base_listener *li = l;
      if (opcode == 0) {
        uint32_t serial = rd_u32(&r);
        if (li && li->ping) li->ping(data, (struct xdg_wm_base *)p, serial);
        else xdg_wm_base_pong((struct xdg_wm_base *)p, serial);
      }
      break;
    }
    case IF_XDG_SURFACE: {
      const struct xdg_surface_listener *li = l;
      if (opcode == 0 && li && li->configure)
        li->configure(data, (struct xdg_surface *)p, rd_u32(&r));
      break;
    }
    case IF_XDG_TOPLEVEL: {
      const struct xdg_toplevel_listener *li = l;
      if (opcode == 0) {
        int32_t w = rd_i32(&r), h = rd_i32(&r);
        rd_array_skip(&r);
        if (li && li->configure)
          li->configure(data, (struct xdg_toplevel *)p, w, h);
      } else if (opcode == 1 && li && li->close) {
        li->close(data, (struct xdg_toplevel *)p);
      }
      break;
    }
    case IF_SEAT: {
      const struct wl_seat_listener *li = l;
      if (opcode == 0 && li && li->capabilities)
        li->capabilities(data, (struct wl_seat *)p, rd_u32(&r));
      if (opcode == 1 && li && li->name)
        li->name(data, (struct wl_seat *)p, rd_string(&r));
      break;
    }
    case IF_POINTER: {
      const struct wl_pointer_listener *li = l;
      if (!li) break;
      if (opcode == 0 && li->enter) {
        uint32_t serial = rd_u32(&r);
        struct proxy *s = proxy_get(d, rd_u32(&r));
        wl_fixed_t x = rd_i32(&r), y = rd_i32(&r);
        li->enter(data, (struct wl_pointer *)p, serial,
                  (struct wl_surface *)s, x, y);
      } else if (opcode == 1 && li->leave) {
        uint32_t serial = rd_u32(&r);
        struct proxy *s = proxy_get(d, rd_u32(&r));
        li->leave(data, (struct wl_pointer *)p, serial,
                  (struct wl_surface *)s);
      } else if (opcode == 2 && li->motion) {
        uint32_t time = rd_u32(&r);
        wl_fixed_t x = rd_i32(&r), y = rd_i32(&r);
        li->motion(data, (struct wl_pointer *)p, time, x, y);
      } else if (opcode == 3 && li->button) {
        uint32_t serial = rd_u32(&r), time = rd_u32(&r);
        uint32_t button = rd_u32(&r), state = rd_u32(&r);
        li->button(data, (struct wl_pointer *)p, serial, time, button,
                   state);
      } else if (opcode == 4 && li->axis) {
        uint32_t time = rd_u32(&r), axis = rd_u32(&r);
        wl_fixed_t value = rd_i32(&r);
        li->axis(data, (struct wl_pointer *)p, time, axis, value);
      } else if (opcode == 5 && li->frame) {
        li->frame(data, (struct wl_pointer *)p);
      }
      break;
    }
    case IF_KEYBOARD: {
      const struct wl_keyboard_listener *li = l;
      if (!li) break;
      if (opcode == 0 && li->keymap) {
        uint32_t format = rd_u32(&r);
        int32_t fd = rd_i32(&r);
        uint32_t size = rd_u32(&r);
        li->keymap(data, (struct wl_keyboard *)p, format, fd, size);
      } else if (opcode == 1 && li->enter) {
        uint32_t serial = rd_u32(&r);
        struct proxy *s = proxy_get(d, rd_u32(&r));
        li->enter(data, (struct wl_keyboard *)p, serial,
                  (struct wl_surface *)s);
      } else if (opcode == 2 && li->leave) {
        uint32_t serial = rd_u32(&r);
        struct proxy *s = proxy_get(d, rd_u32(&r));
        li->leave(data, (struct wl_keyboard *)p, serial,
                  (struct wl_surface *)s);
      } else if (opcode == 3 && li->key) {
        uint32_t serial = rd_u32(&r), time = rd_u32(&r);
        uint32_t key = rd_u32(&r), state = rd_u32(&r);
        li->key(data, (struct wl_keyboard *)p, serial, time, key, state);
      } else if (opcode == 4 && li->modifiers) {
        uint32_t serial = rd_u32(&r), dep = rd_u32(&r);
        uint32_t lat = rd_u32(&r), lock = rd_u32(&r), group = rd_u32(&r);
        li->modifiers(data, (struct wl_keyboard *)p, serial, dep, lat,
                      lock, group);
      } else if (opcode == 5 && li->repeat_info) {
        int32_t rate = rd_i32(&r), delay = rd_i32(&r);
        li->repeat_info(data, (struct wl_keyboard *)p, rate, delay);
      }
      break;
    }
    case IF_TOUCH: {
      const struct wl_touch_listener *li = l;
      if (!li) break;
      if (opcode == 0 && li->down) {
        uint32_t serial = rd_u32(&r), time = rd_u32(&r);
        struct proxy *surf = proxy_get(d, rd_u32(&r));
        int32_t id = rd_i32(&r);
        wl_fixed_t x = rd_i32(&r), y = rd_i32(&r);
        li->down(data, (struct wl_touch *)p, serial, time,
                 (struct wl_surface *)surf, id, x, y);
      } else if (opcode == 1 && li->up) {
        uint32_t serial = rd_u32(&r), time = rd_u32(&r);
        int32_t id = rd_i32(&r);
        li->up(data, (struct wl_touch *)p, serial, time, id);
      } else if (opcode == 2 && li->motion) {
        uint32_t time = rd_u32(&r);
        int32_t id = rd_i32(&r);
        wl_fixed_t x = rd_i32(&r), y = rd_i32(&r);
        li->motion(data, (struct wl_touch *)p, time, id, x, y);
      } else if (opcode == 3 && li->frame) {
        li->frame(data, (struct wl_touch *)p);
      } else if (opcode == 4 && li->cancel) {
        li->cancel(data, (struct wl_touch *)p);
      }
      break;
    }
    case IF_OUTPUT: {
      const struct wl_output_listener *li = l;
      if (!li) break;
      if (opcode == 0 && li->geometry) {
        int32_t x = rd_i32(&r), y = rd_i32(&r);
        int32_t pw = rd_i32(&r), ph = rd_i32(&r), sub = rd_i32(&r);
        const char *make = rd_string(&r);
        const char *model = rd_string(&r);
        int32_t transform = rd_i32(&r);
        li->geometry(data, (struct wl_output *)p, x, y, pw, ph, sub,
                     make, model, transform);
      } else if (opcode == 1 && li->mode) {
        uint32_t flags = rd_u32(&r);
        int32_t w = rd_i32(&r), h = rd_i32(&r), refresh = rd_i32(&r);
        li->mode(data, (struct wl_output *)p, flags, w, h, refresh);
      } else if (opcode == 2 && li->done) {
        li->done(data, (struct wl_output *)p);
      } else if (opcode == 3 && li->scale) {
        li->scale(data, (struct wl_output *)p, rd_i32(&r));
      }
      break;
    }
    default:
      break;
  }
}

/* 溜まった完全なメッセージを各プロキシのキューへ振り分ける。 */
static int enqueue_buffered(struct wl_display *d) {
  int count = 0;
  while (d->recv_len >= 8) {
    uint32_t id;
    uint16_t opcode, size;
    memcpy(&id, d->recv_buf, 4);
    memcpy(&opcode, d->recv_buf + 4, 2);
    memcpy(&size, d->recv_buf + 6, 2);
    if (size < 8) { d->error = EPROTO; return -1; }
    if (d->recv_len < size) break;
    struct proxy *p = proxy_get(d, id);
    if (p) {
      struct queued_event *e = malloc(sizeof(*e) + (size - 8));
      if (!e) { d->error = ENOMEM; return -1; }
      e->next = NULL;
      e->proxy = p;
      e->proxy_id = p->id;
      e->opcode = opcode;
      e->size = size - 8;
      memcpy(e->args, d->recv_buf + 8, size - 8);
      struct wl_event_queue *q = p->queue ? p->queue : &d->default_queue;
      if (q->tail) q->tail->next = e; else q->head = e;
      q->tail = e;
      count++;
    }
    memmove(d->recv_buf, d->recv_buf + size, d->recv_len - size);
    d->recv_len -= size;
  }
  return count;
}

static int fill_recv(struct wl_display *d, int timeout_ms) {
  if (d->recv_len == d->recv_cap) {
    d->recv_cap *= 2;
    d->recv_buf = realloc(d->recv_buf, d->recv_cap);
    if (!d->recv_buf) { d->error = ENOMEM; return -1; }
  }
  int n = __avfs_display_recv(d->recv_buf + d->recv_len,
                              (int)(d->recv_cap - d->recv_len), timeout_ms);
  if (n < 0) { d->error = EIO; return -1; }
  d->recv_len += (size_t)n;
  return n;
}

/* キューに溜まったイベントを配送する。配送件数を返す。 */
static int drain_queue(struct wl_display *d, struct wl_event_queue *q) {
  int count = 0;
  while (q->head) {
    struct queued_event *e = q->head;
    q->head = e->next;
    if (!q->head) q->tail = NULL;
    /* delete_id で解放済みの proxy へのイベントは捨てる */
    if (proxy_get(d, e->proxy_id) == e->proxy)
      dispatch_event(d, e->proxy, e->opcode, e->args);
    free(e);
    count++;
  }
  return count;
}

static int dispatch_queue_internal(struct wl_display *d,
                                   struct wl_event_queue *q,
                                   int blocking) {
  int count = drain_queue(d, q);
  if (count > 0) return count;
  if (d->error) return -1;
  if (!blocking) {
    if (fill_recv(d, 0) < 0) return -1;
    if (enqueue_buffered(d) < 0) return -1;
    return drain_queue(d, q);
  }
  for (;;) {
    if (fill_recv(d, -1) < 0) return -1;
    if (enqueue_buffered(d) < 0) return -1;
    count = drain_queue(d, q);
    if (count > 0) return count;
    if (d->error) return -1;
  }
}

int wl_display_dispatch(struct wl_display *d) {
  return dispatch_queue_internal(d, &d->default_queue, 1);
}

int wl_display_dispatch_pending(struct wl_display *d) {
  return dispatch_queue_internal(d, &d->default_queue, 0);
}

int wl_display_dispatch_queue(struct wl_display *d,
                              struct wl_event_queue *queue) {
  return dispatch_queue_internal(d, queue, 1);
}

int wl_display_dispatch_queue_pending(struct wl_display *d,
                                      struct wl_event_queue *queue) {
  return dispatch_queue_internal(d, queue, 0);
}

struct wl_event_queue *wl_display_create_queue(struct wl_display *d) {
  struct wl_event_queue *q = calloc(1, sizeof(*q));
  if (q) q->display = d;
  return q;
}

void wl_event_queue_destroy(struct wl_event_queue *queue) {
  if (!queue) return;
  queue_clear(queue);
  free(queue);
}

int wl_display_get_fd(struct wl_display *d) {
  (void)d;
  return -1; /* SAB 輸送に fd は無い */
}

int wl_display_prepare_read(struct wl_display *d) {
  if (d->default_queue.head) return -1;
  d->prepare_read = 1;
  return 0;
}

int wl_display_read_events(struct wl_display *d) {
  d->prepare_read = 0;
  if (fill_recv(d, -1) < 0) return -1;
  if (enqueue_buffered(d) < 0) return -1;
  return 0;
}

void wl_display_cancel_read(struct wl_display *d) {
  d->prepare_read = 0;
}

int avfs_display_poll(int timeout_ms) {
  return __avfs_display_poll(timeout_ms);
}

/* --- listener 登録 --- */

#define ADD_LISTENER(type)                                            \
  int type##_add_listener(struct type *obj,                           \
                          const struct type##_listener *listener,     \
                          void *data) {                               \
    if (P(obj)->listener || P(obj)->generic_listener) return -1;     \
    P(obj)->listener = listener;                                      \
    P(obj)->data = data;                                              \
    return 0;                                                         \
  }

ADD_LISTENER(wl_registry)
ADD_LISTENER(wl_callback)
ADD_LISTENER(wl_surface)
ADD_LISTENER(wl_shm)
ADD_LISTENER(wl_buffer)
ADD_LISTENER(xdg_wm_base)
ADD_LISTENER(xdg_surface)
ADD_LISTENER(xdg_toplevel)
ADD_LISTENER(wl_seat)
ADD_LISTENER(wl_pointer)
ADD_LISTENER(wl_keyboard)
ADD_LISTENER(wl_touch)
ADD_LISTENER(wl_output)

/* --- wl_registry --- */

void *wl_registry_bind(struct wl_registry *registry, uint32_t name,
                       const struct wl_interface *interface,
                       uint32_t version) {
  struct proxy *reg = P(registry);
  struct proxy *np = proxy_new(reg->display,
                               iface_from_name(interface->name), version);
  if (!np) return NULL;
  struct msg m;
  msg_init(&m, reg->id, 0); /* bind: u s u n */
  msg_u32(&m, name);
  msg_string(&m, interface->name);
  msg_u32(&m, version);
  msg_u32(&m, np->id);
  if (msg_send(reg->display, &m) != 0) return NULL;
  return np;
}

/* --- wl_compositor / wl_surface --- */

struct wl_surface *wl_compositor_create_surface(
    struct wl_compositor *compositor) {
  return (struct wl_surface *)request_new(P(compositor), 0, IF_SURFACE);
}

struct wl_region *wl_compositor_create_region(
    struct wl_compositor *compositor) {
  return (struct wl_region *)request_new(P(compositor), 1, IF_REGION);
}

static void region_rect(struct wl_region *region, uint16_t opcode,
                        int32_t x, int32_t y, int32_t width, int32_t height) {
  struct msg m;
  msg_init(&m, P(region)->id, opcode);
  msg_i32(&m, x); msg_i32(&m, y); msg_i32(&m, width); msg_i32(&m, height);
  msg_send(P(region)->display, &m);
}

void wl_region_add(struct wl_region *region, int32_t x, int32_t y,
                   int32_t width, int32_t height) {
  region_rect(region, 1, x, y, width, height);
}

void wl_region_subtract(struct wl_region *region, int32_t x, int32_t y,
                        int32_t width, int32_t height) {
  region_rect(region, 2, x, y, width, height);
}

void wl_region_destroy(struct wl_region *region) {
  request0(P(region), 0);
}

void wl_surface_attach(struct wl_surface *surface,
                       struct wl_buffer *buffer, int32_t x, int32_t y) {
  struct msg m;
  msg_init(&m, P(surface)->id, 1);
  msg_u32(&m, buffer ? P(buffer)->id : 0);
  msg_i32(&m, x);
  msg_i32(&m, y);
  msg_send(P(surface)->display, &m);
}

void wl_surface_damage(struct wl_surface *surface, int32_t x, int32_t y,
                       int32_t width, int32_t height) {
  struct msg m;
  msg_init(&m, P(surface)->id, 2);
  msg_i32(&m, x); msg_i32(&m, y); msg_i32(&m, width); msg_i32(&m, height);
  msg_send(P(surface)->display, &m);
}

void wl_surface_damage_buffer(struct wl_surface *surface, int32_t x,
                              int32_t y, int32_t width, int32_t height) {
  struct msg m;
  msg_init(&m, P(surface)->id, 9);
  msg_i32(&m, x); msg_i32(&m, y); msg_i32(&m, width); msg_i32(&m, height);
  msg_send(P(surface)->display, &m);
}

static void surface_region(struct wl_surface *surface, uint16_t opcode,
                           struct wl_region *region) {
  struct msg m;
  msg_init(&m, P(surface)->id, opcode);
  msg_u32(&m, region ? P(region)->id : 0);
  msg_send(P(surface)->display, &m);
}

void wl_surface_set_opaque_region(struct wl_surface *surface,
                                  struct wl_region *region) {
  surface_region(surface, 4, region);
}

void wl_surface_set_input_region(struct wl_surface *surface,
                                 struct wl_region *region) {
  surface_region(surface, 5, region);
}

void wl_surface_set_buffer_transform(struct wl_surface *surface,
                                     int32_t transform) {
  struct msg m;
  msg_init(&m, P(surface)->id, 7);
  msg_i32(&m, transform);
  msg_send(P(surface)->display, &m);
}

void wl_surface_set_buffer_scale(struct wl_surface *surface, int32_t scale) {
  struct msg m;
  msg_init(&m, P(surface)->id, 8);
  msg_i32(&m, scale);
  msg_send(P(surface)->display, &m);
}

struct wl_callback *wl_surface_frame(struct wl_surface *surface) {
  return (struct wl_callback *)request_new(P(surface), 3, IF_CALLBACK);
}

void wl_surface_commit(struct wl_surface *surface) {
  struct wl_display *d = P(surface)->display;
  /* pool のピクセルをホスト側共有バッファへ同期してから commit する */
  for (uint32_t i = 0; i < MAX_PROXIES; i++) {
    struct proxy *p = d->proxies[i];
    if (p && p->iface == IF_SHM_POOL && p->shm_data) {
      __avfs_display_shm_sync(p->shm_handle, p->shm_data, p->shm_size);
    }
  }
  request0(P(surface), 6);
}

void wl_surface_destroy(struct wl_surface *surface) {
  request0(P(surface), 0);
}

/* --- wl_shm --- */

struct wl_shm_pool *avfs_shm_create_pool(struct wl_shm *shm, int32_t size,
                                         void **data) {
  struct proxy *pool = proxy_new(P(shm)->display, IF_SHM_POOL,
                                 P(shm)->version);
  if (!pool) return NULL;
  uint32_t handle = 0;
  void *ptr = NULL;
  if (__avfs_display_shm_alloc(size, &handle, &ptr) != 0) return NULL;
  pool->shm_handle = handle;
  pool->shm_size = size;
  if (ptr) {
    /* ゼロコピー: pool データは arena SAB 上（shared imported memory
     * のゲストアドレス空間内）にあり、commit 時のコピーは不要。 */
    pool->shm_data = ptr;
    pool->shm_zero_copy = 1;
  } else {
    pool->shm_data = calloc(1, (size_t)size);
    if (!pool->shm_data) return NULL;
  }
  struct msg m;
  msg_init(&m, P(shm)->id, 0); /* create_pool: n h i */
  msg_u32(&m, pool->id);
  msg_u32(&m, handle);
  msg_i32(&m, size);
  if (msg_send(P(shm)->display, &m) != 0) return NULL;
  if (data) *data = pool->shm_data;
  return (struct wl_shm_pool *)pool;
}

struct wl_buffer *wl_shm_pool_create_buffer(struct wl_shm_pool *pool,
                                            int32_t offset, int32_t width,
                                            int32_t height,
                                            int32_t stride,
                                            uint32_t format) {
  struct proxy *buf = proxy_new(P(pool)->display, IF_BUFFER,
                                P(pool)->version);
  if (!buf) return NULL;
  struct msg m;
  msg_init(&m, P(pool)->id, 0); /* create_buffer: n i i i i u */
  msg_u32(&m, buf->id);
  msg_i32(&m, offset);
  msg_i32(&m, width);
  msg_i32(&m, height);
  msg_i32(&m, stride);
  msg_u32(&m, format);
  if (msg_send(P(pool)->display, &m) != 0) return NULL;
  return (struct wl_buffer *)buf;
}

void wl_shm_pool_destroy(struct wl_shm_pool *pool) {
  request0(P(pool), 1);
  __avfs_display_shm_free(P(pool)->shm_handle);
  if (!P(pool)->shm_zero_copy) free(P(pool)->shm_data);
  P(pool)->shm_data = NULL;
}

void wl_shm_pool_resize(struct wl_shm_pool *pool, int32_t size) {
  struct msg m;
  msg_init(&m, P(pool)->id, 2);
  msg_i32(&m, size);
  msg_send(P(pool)->display, &m);
}

int avfs_shm_pool_is_zero_copy(struct wl_shm_pool *pool) {
  return P(pool)->shm_zero_copy;
}

int avfs_display_shm_stats(uint32_t stats[4]) {
  return __avfs_display_shm_stats(stats);
}

void wl_buffer_destroy(struct wl_buffer *buffer) {
  request0(P(buffer), 0);
}

/* --- xdg-shell --- */

void xdg_wm_base_destroy(struct xdg_wm_base *wm_base) {
  request0(P(wm_base), 0);
}

void xdg_wm_base_pong(struct xdg_wm_base *wm_base, uint32_t serial) {
  struct msg m;
  msg_init(&m, P(wm_base)->id, 3);
  msg_u32(&m, serial);
  msg_send(P(wm_base)->display, &m);
}

struct xdg_surface *xdg_wm_base_get_xdg_surface(
    struct xdg_wm_base *wm_base, struct wl_surface *surface) {
  struct proxy *np = proxy_new(P(wm_base)->display, IF_XDG_SURFACE,
                               P(wm_base)->version);
  if (!np) return NULL;
  struct msg m;
  msg_init(&m, P(wm_base)->id, 2); /* get_xdg_surface: n o */
  msg_u32(&m, np->id);
  msg_u32(&m, P(surface)->id);
  if (msg_send(P(wm_base)->display, &m) != 0) return NULL;
  return (struct xdg_surface *)np;
}

struct xdg_toplevel *xdg_surface_get_toplevel(
    struct xdg_surface *xdg_surface) {
  return (struct xdg_toplevel *)request_new(P(xdg_surface), 1,
                                            IF_XDG_TOPLEVEL);
}

void xdg_surface_ack_configure(struct xdg_surface *xdg_surface,
                               uint32_t serial) {
  struct msg m;
  msg_init(&m, P(xdg_surface)->id, 4);
  msg_u32(&m, serial);
  msg_send(P(xdg_surface)->display, &m);
}

void xdg_surface_set_window_geometry(struct xdg_surface *xdg_surface,
                                     int32_t x, int32_t y, int32_t width,
                                     int32_t height) {
  struct msg m;
  msg_init(&m, P(xdg_surface)->id, 3);
  msg_i32(&m, x); msg_i32(&m, y); msg_i32(&m, width); msg_i32(&m, height);
  msg_send(P(xdg_surface)->display, &m);
}

void xdg_surface_destroy(struct xdg_surface *xdg_surface) {
  request0(P(xdg_surface), 0);
}

static void toplevel_string(struct xdg_toplevel *t, uint16_t opcode,
                            const char *s) {
  struct msg m;
  msg_init(&m, P(t)->id, opcode);
  msg_string(&m, s);
  msg_send(P(t)->display, &m);
}

void xdg_toplevel_set_title(struct xdg_toplevel *toplevel,
                            const char *title) {
  toplevel_string(toplevel, 2, title);
}

void xdg_toplevel_set_app_id(struct xdg_toplevel *toplevel,
                             const char *app_id) {
  toplevel_string(toplevel, 3, app_id);
}

void xdg_toplevel_set_parent(struct xdg_toplevel *toplevel,
                             struct xdg_toplevel *parent) {
  struct msg m;
  msg_init(&m, P(toplevel)->id, 1);
  msg_u32(&m, parent ? P(parent)->id : 0);
  msg_send(P(toplevel)->display, &m);
}

static void toplevel_size(struct xdg_toplevel *t, uint16_t opcode,
                          int32_t width, int32_t height) {
  struct msg m;
  msg_init(&m, P(t)->id, opcode);
  msg_i32(&m, width); msg_i32(&m, height);
  msg_send(P(t)->display, &m);
}

void xdg_toplevel_set_max_size(struct xdg_toplevel *toplevel, int32_t width,
                               int32_t height) {
  toplevel_size(toplevel, 7, width, height);
}

void xdg_toplevel_set_min_size(struct xdg_toplevel *toplevel, int32_t width,
                               int32_t height) {
  toplevel_size(toplevel, 8, width, height);
}

void xdg_toplevel_set_maximized(struct xdg_toplevel *toplevel) {
  request0(P(toplevel), 9);
}

void xdg_toplevel_unset_maximized(struct xdg_toplevel *toplevel) {
  request0(P(toplevel), 10);
}

void xdg_toplevel_set_fullscreen(struct xdg_toplevel *toplevel,
                                 struct wl_output *output) {
  struct msg m;
  msg_init(&m, P(toplevel)->id, 11);
  msg_u32(&m, output ? P(output)->id : 0);
  msg_send(P(toplevel)->display, &m);
}

void xdg_toplevel_unset_fullscreen(struct xdg_toplevel *toplevel) {
  request0(P(toplevel), 12);
}

void xdg_toplevel_set_minimized(struct xdg_toplevel *toplevel) {
  request0(P(toplevel), 13);
}

void xdg_toplevel_destroy(struct xdg_toplevel *toplevel) {
  request0(P(toplevel), 0);
}

/* --- wl_seat --- */

struct wl_pointer *wl_seat_get_pointer(struct wl_seat *seat) {
  return (struct wl_pointer *)request_new(P(seat), 0, IF_POINTER);
}

struct wl_keyboard *wl_seat_get_keyboard(struct wl_seat *seat) {
  return (struct wl_keyboard *)request_new(P(seat), 1, IF_KEYBOARD);
}

struct wl_touch *wl_seat_get_touch(struct wl_seat *seat) {
  return (struct wl_touch *)request_new(P(seat), 2, IF_TOUCH);
}

void wl_seat_release(struct wl_seat *seat) {
  request0(P(seat), 3);
}

void wl_pointer_release(struct wl_pointer *pointer) {
  request0(P(pointer), 1);
}

void wl_keyboard_release(struct wl_keyboard *keyboard) {
  request0(P(keyboard), 0);
}

void wl_touch_release(struct wl_touch *touch) {
  request0(P(touch), 0);
}

void wl_output_release(struct wl_output *output) {
  request0(P(output), 0);
}

/* --- wl_proxy 汎用 API --- */

static void msg_array(struct msg *m, const struct wl_array *array) {
  if (!array) { msg_u32(m, 0); return; }
  msg_u32(m, (uint32_t)array->size);
  memcpy(m->buf + m->len, array->data, array->size);
  m->len += array->size;
  while (m->len % 4) m->buf[m->len++] = 0;
}

struct wl_proxy *wl_proxy_create(struct wl_proxy *factory,
                                 const struct wl_interface *interface) {
  struct proxy *f = P(factory);
  enum iface iface = iface_from_name(interface->name);
  if (iface == IF_UNKNOWN) { errno = ENOTSUP; return NULL; }
  struct proxy *p = proxy_new(f->display, iface, f->version);
  if (!p) { errno = ENOMEM; return NULL; }
  p->queue = f->queue;
  return (struct wl_proxy *)p;
}

static struct wl_proxy *marshal_flags_internal(
    struct wl_proxy *proxy, uint32_t opcode,
    const struct wl_interface *interface, uint32_t version,
    uint32_t flags, va_list ap) {
  struct proxy *p = P(proxy);
  const struct wl_interface *piface = iface_interface(p->iface);
  if (!piface || opcode >= (uint32_t)piface->method_count) {
    errno = ENOTSUP;
    return NULL;
  }
  const char *sig = piface->methods[opcode].signature;
  struct proxy *created = NULL;
  struct msg m;
  msg_init(&m, p->id, (uint16_t)opcode);
  for (const char *c = sig; *c; c++) {
    if (*c >= '0' && *c <= '9') continue;
    if (*c == '?') continue;
    switch (*c) {
      case 'i': case 'f': case 'h':
        msg_i32(&m, va_arg(ap, int32_t));
        break;
      case 'u':
        msg_u32(&m, va_arg(ap, uint32_t));
        break;
      case 's':
        msg_string(&m, va_arg(ap, const char *));
        break;
      case 'o': {
        struct proxy *o = va_arg(ap, struct proxy *);
        msg_u32(&m, o ? o->id : 0);
        break;
      }
      case 'a':
        msg_array(&m, va_arg(ap, const struct wl_array *));
        break;
      case 'n': {
        /* 生成コードは NULL を渡し、生成先は interface 引数で示す。
         * wl_registry.bind の generic new_id は interface が
         * bind 先インターフェースそのもの。 */
        (void)va_arg(ap, void *);
        if (!interface) { errno = ENOTSUP; return NULL; }
        enum iface iface = iface_from_name(interface->name);
        if (iface == IF_UNKNOWN) { errno = ENOTSUP; return NULL; }
        created = proxy_new(p->display, iface,
                            version ? version : p->version);
        if (!created) { errno = ENOMEM; return NULL; }
        created->queue = p->queue;
        msg_u32(&m, created->id);
        break;
      }
      default:
        errno = ENOTSUP;
        return NULL;
    }
    if (m.len > sizeof(m.buf) - 256) { errno = EMSGSIZE; return NULL; }
  }
  if (msg_send(p->display, &m) != 0) return NULL;
  if (flags & WL_MARSHAL_FLAG_DESTROY) wl_proxy_destroy(proxy);
  return (struct wl_proxy *)created;
}

struct wl_proxy *wl_proxy_marshal_flags(
    struct wl_proxy *proxy, uint32_t opcode,
    const struct wl_interface *interface, uint32_t version,
    uint32_t flags, ...) {
  va_list ap;
  va_start(ap, flags);
  struct wl_proxy *result = marshal_flags_internal(
      proxy, opcode, interface, version, flags, ap);
  va_end(ap);
  return result;
}

struct wl_proxy *wl_proxy_marshal(struct wl_proxy *proxy, uint32_t opcode,
                                  ...) {
  va_list ap;
  va_start(ap, opcode);
  struct wl_proxy *result = marshal_flags_internal(
      proxy, opcode, NULL, 0, 0, ap);
  va_end(ap);
  return result;
}

int wl_proxy_add_listener(struct wl_proxy *proxy,
                          void (**implementation)(void), void *data) {
  struct proxy *p = P(proxy);
  if (p->listener || p->generic_listener) return -1;
  p->generic_listener = implementation;
  p->data = data;
  return 0;
}

uint32_t wl_proxy_get_version(struct wl_proxy *proxy) {
  return P(proxy)->version;
}

uint32_t wl_proxy_get_id(struct wl_proxy *proxy) {
  return P(proxy)->id;
}

const char *wl_proxy_get_interface(struct wl_proxy *proxy) {
  const struct wl_interface *interface = iface_interface(P(proxy)->iface);
  return interface ? interface->name : NULL;
}

void wl_proxy_set_user_data(struct wl_proxy *proxy, void *user_data) {
  P(proxy)->user_data = user_data;
}

void *wl_proxy_get_user_data(struct wl_proxy *proxy) {
  return P(proxy)->user_data;
}

void wl_proxy_set_queue(struct wl_proxy *proxy,
                        struct wl_event_queue *queue) {
  P(proxy)->queue = queue;
}

void wl_proxy_destroy(struct wl_proxy *proxy) {
  struct proxy *p = P(proxy);
  if (!p) return;
  if (p->display->proxies[p->id] == p) p->display->proxies[p->id] = NULL;
  free(p->shm_data);
  free(p);
}
