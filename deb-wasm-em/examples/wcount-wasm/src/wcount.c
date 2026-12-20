// wcount — Architecture: wasm32（純 WASI）パッケージの最小実例。
//
// wc 風にファイル / stdin の行数・単語数・バイト数を数える。
// libc を使わず WASI snapshot_preview1 を直接 import する
// freestanding C なので、wasi sysroot 無しの素の clang でも
// ビルドできる（生成方法は ../README.md / ../build.py）。
// wasi-sdk / emscripten の WASI 出力でも同じ形（_start を持つ
// command モデル、import は wasi_snapshot_preview1 のみ）なら
// code-static の wasi runtime でそのまま動く。
//
// 使い方: wcount [-l] [-w] [-c] [file ...]
//   ファイル無し / "-" は stdin。--version は argv0 と環境変数
//   WCOUNT_LABEL（マニフェスト env で渡される）を表示する。
//   開けないファイルは stderr へ出して終了コード 1、
//   不正なオプションは終了コード 2。

#include <stddef.h>
#include <stdint.h>

// --- WASI snapshot_preview1 imports ---

#define WASI_IMPORT(name) \
  __attribute__((import_module("wasi_snapshot_preview1"), \
                 import_name(name)))

typedef uint16_t wasi_errno;
typedef uint32_t wasi_fd;
typedef uint64_t wasi_rights;

struct wasi_iovec {
  const void *buf;
  size_t buf_len;
};
struct wasi_prestat {
  uint8_t pr_type; // 0 = dir
  uint8_t reserved[3];
  uint32_t dir_name_len;
};

WASI_IMPORT("args_sizes_get")
wasi_errno args_sizes_get(uint32_t *argc, uint32_t *argv_buf_size);
WASI_IMPORT("args_get")
wasi_errno args_get(char **argv, char *argv_buf);
WASI_IMPORT("environ_sizes_get")
wasi_errno environ_sizes_get(uint32_t *count, uint32_t *buf_size);
WASI_IMPORT("environ_get")
wasi_errno environ_get(char **environ, char *buf);
WASI_IMPORT("fd_read")
wasi_errno fd_read(wasi_fd fd, const struct wasi_iovec *iovs,
                   size_t iovs_len, uint32_t *nread);
WASI_IMPORT("fd_write")
wasi_errno fd_write(wasi_fd fd, const struct wasi_iovec *iovs,
                    size_t iovs_len, uint32_t *nwritten);
WASI_IMPORT("fd_close") wasi_errno fd_close(wasi_fd fd);
WASI_IMPORT("fd_prestat_get")
wasi_errno fd_prestat_get(wasi_fd fd, struct wasi_prestat *prestat);
WASI_IMPORT("fd_prestat_dir_name")
wasi_errno fd_prestat_dir_name(wasi_fd fd, char *path, size_t path_len);
WASI_IMPORT("path_open")
wasi_errno path_open(wasi_fd dirfd, uint32_t dirflags, const char *path,
                     size_t path_len, uint32_t oflags,
                     wasi_rights rights_base,
                     wasi_rights rights_inheriting, uint32_t fdflags,
                     wasi_fd *opened_fd);
WASI_IMPORT("proc_exit") _Noreturn void proc_exit(uint32_t code);

// コンパイラが生成し得る呼び出し用（libc 無し）
void *memcpy(void *dst, const void *src, size_t n) {
  uint8_t *d = dst;
  const uint8_t *s = src;
  for (size_t i = 0; i < n; i++) d[i] = s[i];
  return dst;
}
void *memset(void *dst, int c, size_t n) {
  uint8_t *d = dst;
  for (size_t i = 0; i < n; i++) d[i] = (uint8_t)c;
  return dst;
}

// --- 小さい文字列 / 出力ヘルパ ---

static size_t str_len(const char *s) {
  size_t n = 0;
  while (s[n] != '\0') n++;
  return n;
}
static int str_eq(const char *a, const char *b) {
  size_t i = 0;
  while (a[i] != '\0' && a[i] == b[i]) i++;
  return a[i] == b[i];
}
static int str_starts(const char *s, const char *prefix) {
  size_t i = 0;
  while (prefix[i] != '\0') {
    if (s[i] != prefix[i]) return 0;
    i++;
  }
  return 1;
}

static void write_all(wasi_fd fd, const char *data, size_t len) {
  while (len > 0) {
    struct wasi_iovec iov = {data, len};
    uint32_t written = 0;
    if (fd_write(fd, &iov, 1, &written) != 0 || written == 0) return;
    data += written;
    len -= written;
  }
}
static void print_str(wasi_fd fd, const char *s) {
  write_all(fd, s, str_len(s));
}
static void print_u64(wasi_fd fd, uint64_t value) {
  char buf[20];
  size_t i = sizeof(buf);
  if (value == 0) buf[--i] = '0';
  while (value > 0) {
    buf[--i] = (char)('0' + value % 10);
    value /= 10;
  }
  write_all(fd, buf + i, sizeof(buf) - i);
}

// --- argv / environ ---

#define MAX_ARGS 64
#define ARGV_BUF_SIZE 8192
#define MAX_ENV 128
#define ENV_BUF_SIZE 8192

static char *g_argv[MAX_ARGS];
static char g_argv_buf[ARGV_BUF_SIZE];
static uint32_t g_argc;
static char *g_env[MAX_ENV];
static char g_env_buf[ENV_BUF_SIZE];
static uint32_t g_env_count;

static const char *env_get(const char *name) {
  size_t name_len = str_len(name);
  for (uint32_t i = 0; i < g_env_count; i++) {
    const char *entry = g_env[i];
    if (str_starts(entry, name) && entry[name_len] == '=') {
      return entry + name_len + 1;
    }
  }
  return NULL;
}

// --- パス解決（preopen 基準） ---
//
// code-static の wasi runtime は cwd を fd 3、"/" を fd 4 に
// preopen する。標準 WASI ホストでも動くよう prestat を走査し、
// 相対パスは PWD と一致する preopen（無ければ "/" 以外の先頭）、
// 絶対パスは最長 prefix 一致の preopen 基準で開く。

#define MAX_PREOPENS 8
#define PREOPEN_NAME_SIZE 512

struct preopen {
  wasi_fd fd;
  char name[PREOPEN_NAME_SIZE];
  size_t name_len;
};
static struct preopen g_preopens[MAX_PREOPENS];
static uint32_t g_preopen_count;

static void scan_preopens(void) {
  for (wasi_fd fd = 3; fd < 3 + 16 && g_preopen_count < MAX_PREOPENS;
       fd++) {
    struct wasi_prestat prestat;
    if (fd_prestat_get(fd, &prestat) != 0) continue;
    if (prestat.pr_type != 0) continue;
    if (prestat.dir_name_len >= PREOPEN_NAME_SIZE) continue;
    struct preopen *p = &g_preopens[g_preopen_count];
    if (fd_prestat_dir_name(fd, p->name, prestat.dir_name_len) != 0) {
      continue;
    }
    p->fd = fd;
    p->name_len = prestat.dir_name_len;
    p->name[p->name_len] = '\0';
    g_preopen_count++;
  }
}

// path を開く。成功で 0 と *out_fd、失敗で WASI errno を返す。
static wasi_errno open_path(const char *path, wasi_fd *out_fd) {
  const wasi_rights rights_read = (wasi_rights)1 << 1; // FD_READ
  const uint32_t symlink_follow = 1;                    // dirflags
  if (path[0] != '/') {
    const char *pwd = env_get("PWD");
    const struct preopen *chosen = NULL;
    for (uint32_t i = 0; i < g_preopen_count; i++) {
      if (pwd != NULL && str_eq(g_preopens[i].name, pwd)) {
        chosen = &g_preopens[i];
        break;
      }
      if (chosen == NULL && !str_eq(g_preopens[i].name, "/")) {
        chosen = &g_preopens[i];
      }
    }
    if (chosen == NULL && g_preopen_count > 0) chosen = &g_preopens[0];
    wasi_fd dirfd = chosen != NULL ? chosen->fd : 3;
    return path_open(dirfd, symlink_follow, path, str_len(path), 0,
                     rights_read, 0, 0, out_fd);
  }
  // 絶対パス: 最長 prefix 一致の preopen を選ぶ
  const struct preopen *best = NULL;
  size_t best_len = 0;
  size_t path_len = str_len(path);
  for (uint32_t i = 0; i < g_preopen_count; i++) {
    const struct preopen *p = &g_preopens[i];
    if (str_eq(p->name, "/")) {
      if (best == NULL) {
        best = p;
        best_len = 1;
      }
      continue;
    }
    if (p->name_len <= path_len && str_starts(path, p->name) &&
        (path[p->name_len] == '/' || path[p->name_len] == '\0') &&
        p->name_len > best_len) {
      best = p;
      best_len = p->name_len;
    }
  }
  if (best == NULL) {
    // preopen が無いホスト向けの最後の手段（code-static では
    // 絶対パスは dirfd によらず解決される）
    return path_open(3, symlink_follow, path, path_len, 0, rights_read,
                     0, 0, out_fd);
  }
  const char *rest = path + best_len;
  while (*rest == '/') rest++;
  if (*rest == '\0') rest = ".";
  return path_open(best->fd, symlink_follow, rest, str_len(rest), 0,
                   rights_read, 0, 0, out_fd);
}

// --- 数える ---

struct counts {
  uint64_t lines;
  uint64_t words;
  uint64_t bytes;
};

static int is_space(uint8_t c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' ||
         c == '\f';
}

// fd を最後まで読んで数える。失敗で WASI errno を返す。
static wasi_errno count_fd(wasi_fd fd, struct counts *out) {
  static uint8_t buf[4096];
  int in_word = 0;
  out->lines = 0;
  out->words = 0;
  out->bytes = 0;
  for (;;) {
    struct wasi_iovec iov = {buf, sizeof(buf)};
    uint32_t nread = 0;
    wasi_errno err = fd_read(fd, &iov, 1, &nread);
    if (err != 0) return err;
    if (nread == 0) return 0;
    out->bytes += nread;
    for (uint32_t i = 0; i < nread; i++) {
      uint8_t c = buf[i];
      if (c == '\n') out->lines++;
      if (is_space(c)) {
        in_word = 0;
      } else if (!in_word) {
        in_word = 1;
        out->words++;
      }
    }
  }
}

static int g_show_lines;
static int g_show_words;
static int g_show_bytes;

static void print_counts(const struct counts *counts, const char *name) {
  int first = 1;
  if (g_show_lines) {
    print_u64(1, counts->lines);
    first = 0;
  }
  if (g_show_words) {
    if (!first) print_str(1, " ");
    print_u64(1, counts->words);
    first = 0;
  }
  if (g_show_bytes) {
    if (!first) print_str(1, " ");
    print_u64(1, counts->bytes);
  }
  if (name != NULL) {
    print_str(1, " ");
    print_str(1, name);
  }
  print_str(1, "\n");
}

static void print_error(const char *path, const char *what,
                        wasi_errno err) {
  print_str(2, "wcount: ");
  print_str(2, path);
  print_str(2, ": ");
  print_str(2, what);
  print_str(2, " (errno ");
  print_u64(2, err);
  print_str(2, ")\n");
}

static void usage(void) {
  print_str(2, "usage: wcount [-l] [-w] [-c] [file ...]\n");
}

void _start(void) {
  uint32_t argv_buf_size = 0;
  if (args_sizes_get(&g_argc, &argv_buf_size) != 0 ||
      g_argc > MAX_ARGS || argv_buf_size > ARGV_BUF_SIZE ||
      args_get(g_argv, g_argv_buf) != 0) {
    print_str(2, "wcount: arguments too large\n");
    proc_exit(2);
  }
  uint32_t env_buf_size = 0;
  if (environ_sizes_get(&g_env_count, &env_buf_size) != 0 ||
      g_env_count > MAX_ENV || env_buf_size > ENV_BUF_SIZE ||
      environ_get(g_env, g_env_buf) != 0) {
    g_env_count = 0; // env が読めなくても数える処理は続ける
  }
  scan_preopens();

  int show_lines = 0;
  int show_words = 0;
  int show_bytes = 0;
  int options_done = 0;
  uint32_t file_count = 0;
  for (uint32_t i = 1; i < g_argc; i++) {
    const char *arg = g_argv[i];
    if (!options_done && str_eq(arg, "--")) {
      options_done = 1;
      continue;
    }
    if (!options_done && str_eq(arg, "--help")) {
      print_str(1, "usage: wcount [-l] [-w] [-c] [file ...]\n"
                   "Count lines, words and bytes of files or stdin.\n");
      proc_exit(0);
    }
    if (!options_done && str_eq(arg, "--version")) {
      print_str(1, g_argc > 0 ? g_argv[0] : "wcount");
      print_str(1, " 1.0");
      const char *label = env_get("WCOUNT_LABEL");
      if (label != NULL) {
        print_str(1, " (");
        print_str(1, label);
        print_str(1, ")");
      }
      print_str(1, "\n");
      proc_exit(0);
    }
    if (!options_done && arg[0] == '-' && arg[1] != '\0') {
      for (size_t j = 1; arg[j] != '\0'; j++) {
        if (arg[j] == 'l') {
          show_lines = 1;
        } else if (arg[j] == 'w') {
          show_words = 1;
        } else if (arg[j] == 'c') {
          show_bytes = 1;
        } else {
          usage();
          proc_exit(2);
        }
      }
      continue;
    }
    file_count++;
  }
  if (!show_lines && !show_words && !show_bytes) {
    show_lines = show_words = show_bytes = 1;
  }
  g_show_lines = show_lines;
  g_show_words = show_words;
  g_show_bytes = show_bytes;

  int exit_code = 0;
  struct counts total = {0, 0, 0};
  if (file_count == 0) {
    struct counts counts;
    wasi_errno err = count_fd(0, &counts);
    if (err != 0) {
      print_error("-", "cannot read", err);
      proc_exit(1);
    }
    print_counts(&counts, NULL);
    proc_exit(0);
  }

  options_done = 0;
  for (uint32_t i = 1; i < g_argc; i++) {
    const char *arg = g_argv[i];
    if (!options_done && str_eq(arg, "--")) {
      options_done = 1;
      continue;
    }
    if (!options_done && arg[0] == '-' && arg[1] != '\0') continue;
    struct counts counts;
    wasi_errno err;
    if (str_eq(arg, "-")) {
      err = count_fd(0, &counts);
      if (err != 0) print_error(arg, "cannot read", err);
    } else {
      wasi_fd fd = 0;
      err = open_path(arg, &fd);
      if (err != 0) {
        print_error(arg, "cannot open", err);
      } else {
        err = count_fd(fd, &counts);
        if (err != 0) print_error(arg, "cannot read", err);
        fd_close(fd);
      }
    }
    if (err != 0) {
      exit_code = 1;
      continue;
    }
    total.lines += counts.lines;
    total.words += counts.words;
    total.bytes += counts.bytes;
    print_counts(&counts, arg);
  }
  if (file_count > 1) print_counts(&total, "total");
  proc_exit((uint32_t)exit_code);
}
