/* async-vfs-runtime: EGL / wl_egl_window / glClear 最小スタブ実装。
 * 描画先は wl_shm pool のダブルバッファで、eglSwapBuffers が
 * wl_surface へ attach + damage + commit する。GL 描画自体は
 * glClear のみ。egl.h / wayland-egl.h / gl.h と合わせて
 * wayland-client.c と一緒にリンクすること。 */
#include "egl.h"
#include "gl.h"
#include "wayland-client.h"
#include "wayland-egl.h"

#include <stdlib.h>
#include <string.h>

struct wl_egl_window {
  struct wl_surface *surface;
  int width;
  int height;
};

struct egl_display {
  struct wl_display *wl;
  struct wl_shm *shm;
  struct wl_event_queue *queue;
  int initialized;
  int swap_interval;
};

struct egl_surface {
  struct egl_display *display;
  struct wl_egl_window *window;
  int width;
  int height;
  /* ダブルバッファ */
  struct wl_shm_pool *pool[2];
  struct wl_buffer *buffer[2];
  uint32_t *pixels[2];
  int released[2];
  int back; /* 現在の描画先 */
};

struct egl_context {
  struct egl_display *display;
};

static EGLint last_error = EGL_SUCCESS;
static EGLenum current_api = EGL_OPENGL_ES_API;
static struct egl_surface *current_surface;
static struct egl_context *current_context;
static float clear_r, clear_g, clear_b, clear_a = 1.0f;

static EGLBoolean fail(EGLint error) {
  last_error = error;
  return EGL_FALSE;
}

/* --- wl_egl_window --- */

struct wl_egl_window *wl_egl_window_create(struct wl_surface *surface,
                                           int width, int height) {
  struct wl_egl_window *window = calloc(1, sizeof(*window));
  if (!window) return NULL;
  window->surface = surface;
  window->width = width;
  window->height = height;
  return window;
}

void wl_egl_window_destroy(struct wl_egl_window *egl_window) {
  free(egl_window);
}

void wl_egl_window_resize(struct wl_egl_window *egl_window,
                          int width, int height, int dx, int dy) {
  (void)dx; (void)dy;
  egl_window->width = width;
  egl_window->height = height;
}

void wl_egl_window_get_attached_size(struct wl_egl_window *egl_window,
                                     int *width, int *height) {
  if (width) *width = egl_window->width;
  if (height) *height = egl_window->height;
}

/* --- EGLDisplay --- */

static void registry_global(void *data, struct wl_registry *registry,
                            uint32_t name, const char *interface,
                            uint32_t version) {
  struct egl_display *display = data;
  if (!strcmp(interface, "wl_shm") && !display->shm) {
    display->shm = wl_registry_bind(registry, name,
                                    &wl_shm_interface, version);
    /* egl 専用キューで受ける（アプリのイベントと分離） */
    wl_proxy_set_queue((struct wl_proxy *)display->shm, display->queue);
  }
}
static const struct wl_registry_listener registry_listener = {
  .global = registry_global
};

EGLDisplay eglGetDisplay(EGLNativeDisplayType display_id) {
  struct wl_display *wl = display_id;
  if (!wl) return EGL_NO_DISPLAY;
  struct egl_display *display = calloc(1, sizeof(*display));
  if (!display) return EGL_NO_DISPLAY;
  display->wl = wl;
  display->swap_interval = 1;
  return display;
}

EGLBoolean eglInitialize(EGLDisplay egl_display, EGLint *major,
                         EGLint *minor) {
  struct egl_display *display = egl_display;
  if (!display) return fail(EGL_BAD_DISPLAY);
  if (!display->shm) {
    display->queue = wl_display_create_queue(display->wl);
    struct wl_registry *registry = wl_display_get_registry(display->wl);
    wl_proxy_set_queue((struct wl_proxy *)registry, display->queue);
    wl_registry_add_listener(registry, &registry_listener, display);
    /* sync の callback も同じキューへ入れて完了を待つ */
    struct wl_callback *cb = wl_display_sync(display->wl);
    wl_proxy_set_queue((struct wl_proxy *)cb, display->queue);
    for (int i = 0; i < 100 && !display->shm; i++) {
      if (wl_display_dispatch_queue(display->wl, display->queue) < 0) break;
    }
    if (!display->shm) return fail(EGL_NOT_INITIALIZED);
  }
  display->initialized = 1;
  if (major) *major = 1;
  if (minor) *minor = 5;
  last_error = EGL_SUCCESS;
  return EGL_TRUE;
}

EGLBoolean eglTerminate(EGLDisplay egl_display) {
  struct egl_display *display = egl_display;
  if (!display) return fail(EGL_BAD_DISPLAY);
  display->initialized = 0;
  return EGL_TRUE;
}

const char *eglQueryString(EGLDisplay egl_display, EGLint name) {
  (void)egl_display;
  switch (name) {
    case EGL_VENDOR: return "async-vfs-runtime";
    case EGL_VERSION: return "1.5 avfs-shim";
    case EGL_EXTENSIONS: return "";
    case EGL_CLIENT_APIS: return "OpenGL_ES";
    default: last_error = EGL_BAD_PARAMETER; return NULL;
  }
}

static int config_storage;
EGLBoolean eglChooseConfig(EGLDisplay egl_display,
                           const EGLint *attrib_list,
                           EGLConfig *configs, EGLint config_size,
                           EGLint *num_config) {
  (void)attrib_list;
  if (!egl_display) return fail(EGL_BAD_DISPLAY);
  if (configs && config_size > 0) configs[0] = &config_storage;
  if (num_config) *num_config = 1;
  return EGL_TRUE;
}

EGLBoolean eglGetConfigs(EGLDisplay egl_display, EGLConfig *configs,
                         EGLint config_size, EGLint *num_config) {
  return eglChooseConfig(egl_display, NULL, configs, config_size,
                         num_config);
}

EGLBoolean eglGetConfigAttrib(EGLDisplay egl_display, EGLConfig config,
                              EGLint attribute, EGLint *value) {
  (void)config;
  if (!egl_display || !value) return fail(EGL_BAD_PARAMETER);
  switch (attribute) {
    case EGL_RED_SIZE: case EGL_GREEN_SIZE:
    case EGL_BLUE_SIZE: case EGL_ALPHA_SIZE: *value = 8; break;
    case EGL_DEPTH_SIZE: case EGL_STENCIL_SIZE: *value = 0; break;
    case EGL_SURFACE_TYPE: *value = EGL_WINDOW_BIT; break;
    case EGL_RENDERABLE_TYPE: *value = EGL_OPENGL_ES2_BIT; break;
    default: *value = 0; break;
  }
  return EGL_TRUE;
}

/* --- EGLSurface --- */

static void buffer_release(void *data, struct wl_buffer *buffer) {
  (void)buffer;
  int *released = data;
  *released = 1;
}
static const struct wl_buffer_listener buffer_listener = {
  .release = buffer_release
};

static int surface_alloc_buffers(struct egl_surface *surface) {
  int stride = surface->width * 4;
  int size = stride * surface->height;
  for (int i = 0; i < 2; i++) {
    void *data = NULL;
    surface->pool[i] = avfs_shm_create_pool(surface->display->shm,
                                            size, &data);
    if (!surface->pool[i]) return -1;
    surface->pixels[i] = data;
    surface->buffer[i] = wl_shm_pool_create_buffer(
        surface->pool[i], 0, surface->width, surface->height, stride,
        WL_SHM_FORMAT_ARGB8888);
    if (!surface->buffer[i]) return -1;
    surface->released[i] = 1;
    wl_buffer_add_listener(surface->buffer[i], &buffer_listener,
                           &surface->released[i]);
  }
  return 0;
}

static void surface_free_buffers(struct egl_surface *surface) {
  for (int i = 0; i < 2; i++) {
    if (surface->buffer[i]) wl_buffer_destroy(surface->buffer[i]);
    if (surface->pool[i]) wl_shm_pool_destroy(surface->pool[i]);
    surface->buffer[i] = NULL;
    surface->pool[i] = NULL;
    surface->pixels[i] = NULL;
  }
}

EGLSurface eglCreateWindowSurface(EGLDisplay egl_display, EGLConfig config,
                                  EGLNativeWindowType win,
                                  const EGLint *attrib_list) {
  (void)config; (void)attrib_list;
  struct egl_display *display = egl_display;
  struct wl_egl_window *window = win;
  if (!display || !display->initialized) {
    last_error = EGL_NOT_INITIALIZED;
    return EGL_NO_SURFACE;
  }
  if (!window) {
    last_error = EGL_BAD_NATIVE_WINDOW;
    return EGL_NO_SURFACE;
  }
  struct egl_surface *surface = calloc(1, sizeof(*surface));
  if (!surface) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SURFACE;
  }
  surface->display = display;
  surface->window = window;
  surface->width = window->width;
  surface->height = window->height;
  if (surface_alloc_buffers(surface) != 0) {
    surface_free_buffers(surface);
    free(surface);
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SURFACE;
  }
  return surface;
}

EGLBoolean eglDestroySurface(EGLDisplay egl_display, EGLSurface egl_surface) {
  (void)egl_display;
  struct egl_surface *surface = egl_surface;
  if (!surface) return fail(EGL_BAD_SURFACE);
  if (current_surface == surface) current_surface = NULL;
  surface_free_buffers(surface);
  free(surface);
  return EGL_TRUE;
}

EGLBoolean eglQuerySurface(EGLDisplay egl_display, EGLSurface egl_surface,
                           EGLint attribute, EGLint *value) {
  (void)egl_display;
  struct egl_surface *surface = egl_surface;
  if (!surface || !value) return fail(EGL_BAD_PARAMETER);
  if (attribute == EGL_WIDTH) *value = surface->window->width;
  else if (attribute == EGL_HEIGHT) *value = surface->window->height;
  else *value = 0;
  return EGL_TRUE;
}

/* --- EGLContext / current --- */

EGLContext eglCreateContext(EGLDisplay egl_display, EGLConfig config,
                            EGLContext share_context,
                            const EGLint *attrib_list) {
  (void)config; (void)share_context; (void)attrib_list;
  struct egl_display *display = egl_display;
  if (!display || !display->initialized) {
    last_error = EGL_NOT_INITIALIZED;
    return EGL_NO_CONTEXT;
  }
  struct egl_context *context = calloc(1, sizeof(*context));
  if (!context) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_CONTEXT;
  }
  context->display = display;
  return context;
}

EGLBoolean eglDestroyContext(EGLDisplay egl_display, EGLContext egl_context) {
  (void)egl_display;
  if (current_context == egl_context) current_context = NULL;
  free(egl_context);
  return EGL_TRUE;
}

EGLBoolean eglMakeCurrent(EGLDisplay egl_display, EGLSurface draw,
                          EGLSurface read, EGLContext context) {
  (void)egl_display; (void)read;
  current_surface = draw;
  current_context = context;
  return EGL_TRUE;
}

EGLSurface eglGetCurrentSurface(EGLint readdraw) {
  (void)readdraw;
  return current_surface;
}

EGLContext eglGetCurrentContext(void) { return current_context; }

EGLDisplay eglGetCurrentDisplay(void) {
  return current_context ? current_context->display : EGL_NO_DISPLAY;
}

EGLBoolean eglBindAPI(EGLenum api) {
  current_api = api;
  return EGL_TRUE;
}

EGLenum eglQueryAPI(void) { return current_api; }

EGLint eglGetError(void) {
  EGLint error = last_error;
  last_error = EGL_SUCCESS;
  return error;
}

EGLBoolean eglSwapInterval(EGLDisplay egl_display, EGLint interval) {
  struct egl_display *display = egl_display;
  if (!display) return fail(EGL_BAD_DISPLAY);
  display->swap_interval = interval;
  return EGL_TRUE;
}

static void frame_done_cb(void *data, struct wl_callback *cb,
                          uint32_t time) {
  (void)cb; (void)time;
  *(int *)data = 1;
}

EGLBoolean eglSwapBuffers(EGLDisplay egl_display, EGLSurface egl_surface) {
  (void)egl_display;
  struct egl_surface *surface = egl_surface;
  if (!surface) return fail(EGL_BAD_SURFACE);
  /* リサイズ追従: wl_egl_window の寸法が変わっていたら作り直す */
  if (surface->width != surface->window->width ||
      surface->height != surface->window->height) {
    surface_free_buffers(surface);
    surface->width = surface->window->width;
    surface->height = surface->window->height;
    surface->back = 0;
    if (surface_alloc_buffers(surface) != 0) return fail(EGL_BAD_ALLOC);
  }
  int back = surface->back;
  /* swap_interval > 0 では frame callback で present 完了を待つ */
  int frame_done = 0;
  struct wl_callback *frame = NULL;
  if (surface->display->swap_interval > 0) {
    frame = wl_surface_frame(surface->window->surface);
    static const struct wl_callback_listener frame_listener = {
      .done = frame_done_cb
    };
    wl_callback_add_listener(frame, &frame_listener, &frame_done);
  }
  wl_surface_attach(surface->window->surface, surface->buffer[back], 0, 0);
  wl_surface_damage(surface->window->surface, 0, 0,
                    surface->width, surface->height);
  surface->released[back] = 0;
  wl_surface_commit(surface->window->surface);
  for (int i = 0; frame && i < 100 && !frame_done; i++) {
    if (wl_display_dispatch(surface->display->wl) < 0) break;
  }
  surface->back = 1 - back;
  /* 次の描画先がまだコンポジタ使用中なら release を待つ */
  for (int i = 0; i < 100 && !surface->released[surface->back]; i++) {
    if (wl_display_dispatch(surface->display->wl) < 0) break;
  }
  return EGL_TRUE;
}

void *eglGetProcAddress(const char *procname) {
  struct { const char *name; void *fn; } table[] = {
    { "eglSwapBuffers", (void *)eglSwapBuffers },
    { "eglMakeCurrent", (void *)eglMakeCurrent },
    { "glClear", (void *)glClear },
    { "glClearColor", (void *)glClearColor },
  };
  for (unsigned i = 0; i < sizeof(table) / sizeof(table[0]); i++) {
    if (!strcmp(procname, table[i].name)) return table[i].fn;
  }
  return NULL;
}

/* --- GL 最小 --- */

void glClearColor(GLfloat red, GLfloat green, GLfloat blue, GLfloat alpha) {
  clear_r = red; clear_g = green; clear_b = blue; clear_a = alpha;
}

static uint8_t clamp255(float v) {
  if (v < 0) return 0;
  if (v > 1) return 255;
  return (uint8_t)(v * 255.0f + 0.5f);
}

void glClear(GLbitfield mask) {
  if (!(mask & GL_COLOR_BUFFER_BIT) || !current_surface) return;
  struct egl_surface *surface = current_surface;
  uint32_t pixel = ((uint32_t)clamp255(clear_a) << 24) |
                   ((uint32_t)clamp255(clear_r) << 16) |
                   ((uint32_t)clamp255(clear_g) << 8) |
                   clamp255(clear_b);
  uint32_t *pixels = surface->pixels[surface->back];
  int count = surface->width * surface->height;
  for (int i = 0; i < count; i++) pixels[i] = pixel;
}

void glViewport(GLint x, GLint y, GLsizei width, GLsizei height) {
  (void)x; (void)y; (void)width; (void)height;
}

void glFinish(void) {}
void glFlush(void) {}
GLenum glGetError(void) { return GL_NO_ERROR; }

const unsigned char *glGetString(GLenum name) {
  switch (name) {
    case GL_VENDOR: return (const unsigned char *)"async-vfs-runtime";
    case GL_RENDERER: return (const unsigned char *)"avfs-shm";
    case GL_VERSION: return (const unsigned char *)"OpenGL ES 2.0 avfs-shim";
    case GL_EXTENSIONS: return (const unsigned char *)"";
    default: return NULL;
  }
}

void glReadPixels(GLint x, GLint y, GLsizei width, GLsizei height,
                  GLenum format, GLenum type, void *pixels) {
  (void)type;
  if (!current_surface || !pixels) return;
  struct egl_surface *surface = current_surface;
  uint8_t *out = pixels;
  for (int row = 0; row < height; row++) {
    for (int col = 0; col < width; col++) {
      int sx = x + col;
      int sy = y + row;
      uint32_t pixel = 0;
      if (sx >= 0 && sx < surface->width &&
          sy >= 0 && sy < surface->height) {
        pixel = surface->pixels[surface->back][sy * surface->width + sx];
      }
      uint8_t *dst = out + (row * width + col) * 4;
      if (format == GL_BGRA) {
        dst[0] = pixel & 0xff;
        dst[1] = (pixel >> 8) & 0xff;
        dst[2] = (pixel >> 16) & 0xff;
        dst[3] = (pixel >> 24) & 0xff;
      } else {
        dst[0] = (pixel >> 16) & 0xff;
        dst[1] = (pixel >> 8) & 0xff;
        dst[2] = pixel & 0xff;
        dst[3] = (pixel >> 24) & 0xff;
      }
    }
  }
}
