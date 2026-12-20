/* zip / unzip コマンド（WASI 版、code-static zip-wasi パッケージ）。
 *
 * 単一の wasm バイナリを argv[0] で振り分ける（/usr/bin/zip と
 * /usr/bin/unzip に同一バイナリを置く）。argv[0] で判定できない
 * 場合は第1引数 "zip" / "unzip" でも切り替えられる。
 *
 * zip コンテナ（ローカルヘッダ / セントラルディレクトリ）の読み書きは
 * 自作し、deflate / inflate と CRC-32 だけ miniz（MIT、src/miniz/）
 * を使う。仕様の決定事項は ../README.md 参照。要点:
 * - zip: ディレクトリは既定で再帰。既存アーカイブは更新ではなく
 *   作り直して上書き。シンボリックリンクはリンク自体を格納
 *   （Info-ZIP の -y 相当が既定）。空ディレクトリも格納する
 * - unzip: 既定で上書き（非対話のため確認しない。-n で上書き禁止）。
 *   パストラバーサル（.. / 絶対パス / ドライブレター）を含む
 *   アーカイブは書き込み前に全体を拒否する。上限は archive ボタン
 *   展開（extractZip）と同じ 5000 ファイル / 展開後 256MiB
 * - ZIP64 は読み取りのみ対応（書き込みは 4GiB / 65535 件まで）
 * - 終了コード: 0 成功、1 エラー（一部失敗含む）、2 使用法エラー
 * - カレントディレクトリ: WASI ホスト（code-static）は cwd と "/"
 *   を preopen し PWD 環境変数で cwd を渡すが、wasi-libc の初期
 *   cwd は "/" のままなので、main 冒頭で PWD へ chdir して
 *   相対パスと getcwd() をシェルの cwd に合わせる
 */
#define _POSIX_C_SOURCE 200809L
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <fnmatch.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#ifndef MINIZ_NO_ARCHIVE_APIS
#define MINIZ_NO_ARCHIVE_APIS
#endif
#ifndef MINIZ_NO_ZLIB_APIS
#define MINIZ_NO_ZLIB_APIS
#endif
#include "miniz/miniz.h"

#define VERSION "1.0"
#define MAX_UNZIP_FILES 5000
#define MAX_UNZIP_TOTAL_BYTES (256u * 1024u * 1024u)
#define IO_BUF_SIZE 65536

static const char *g_prog = "zip";

static void *xmalloc(size_t n) {
  void *p = malloc(n ? n : 1);
  if (!p) {
    fprintf(stderr, "%s: out of memory\n", g_prog);
    exit(1);
  }
  return p;
}

static void *xrealloc(void *p, size_t n) {
  void *q = realloc(p, n ? n : 1);
  if (!q) {
    fprintf(stderr, "%s: out of memory\n", g_prog);
    exit(1);
  }
  return q;
}

static char *xstrdup(const char *s) {
  size_t n = strlen(s) + 1;
  char *p = xmalloc(n);
  memcpy(p, s, n);
  return p;
}

/* "a" + sep + "b"。a が sep で終わっていれば sep は足さない */
static char *path_join(const char *a, const char *b) {
  size_t la = strlen(a), lb = strlen(b);
  bool need_sep = la > 0 && a[la - 1] != '/';
  char *p = xmalloc(la + (need_sep ? 1 : 0) + lb + 1);
  memcpy(p, a, la);
  size_t at = la;
  if (need_sep) p[at++] = '/';
  memcpy(p + at, b, lb + 1);
  return p;
}

/* --- リトルエンディアン入出力 --- */

static uint16_t get16(const unsigned char *p) {
  return (uint16_t)(p[0] | (p[1] << 8));
}
static uint32_t get32(const unsigned char *p) {
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) |
         ((uint32_t)p[3] << 24);
}
static uint64_t get64(const unsigned char *p) {
  return (uint64_t)get32(p) | ((uint64_t)get32(p + 4) << 32);
}

typedef struct {
  FILE *f;
  uint64_t pos;
  bool err;
} Writer;

static void wbytes(Writer *w, const void *buf, size_t n) {
  if (w->err || n == 0) return;
  if (fwrite(buf, 1, n, w->f) != n) {
    w->err = true;
    return;
  }
  w->pos += n;
}
static void w16(Writer *w, uint16_t v) {
  unsigned char b[2] = {(unsigned char)v, (unsigned char)(v >> 8)};
  wbytes(w, b, 2);
}
static void w32(Writer *w, uint32_t v) {
  unsigned char b[4] = {(unsigned char)v, (unsigned char)(v >> 8),
                        (unsigned char)(v >> 16), (unsigned char)(v >> 24)};
  wbytes(w, b, 4);
}

/* --- DOS 日時 --- */

static void dos_datetime(time_t t, uint16_t *out_date, uint16_t *out_time) {
  struct tm tmv;
  if (t < 0 || !localtime_r(&t, &tmv)) {
    *out_date = (uint16_t)((1980 - 1980) << 9 | (1 << 5) | 1);
    *out_time = 0;
    return;
  }
  int year = tmv.tm_year + 1900;
  if (year < 1980) {
    year = 1980;
    tmv.tm_mon = 0;
    tmv.tm_mday = 1;
    tmv.tm_hour = tmv.tm_min = tmv.tm_sec = 0;
  } else if (year > 2107) {
    year = 2107;
    tmv.tm_mon = 11;
    tmv.tm_mday = 31;
    tmv.tm_hour = 23;
    tmv.tm_min = 59;
    tmv.tm_sec = 58;
  }
  *out_date = (uint16_t)(((year - 1980) << 9) | ((tmv.tm_mon + 1) << 5) |
                         tmv.tm_mday);
  *out_time = (uint16_t)((tmv.tm_hour << 11) | (tmv.tm_min << 5) |
                         (tmv.tm_sec / 2));
}

/* DOS 日時を time_t へ。解釈できなければ (time_t)-1 */
static time_t dos_to_time(uint16_t date, uint16_t time_) {
  struct tm tmv;
  memset(&tmv, 0, sizeof(tmv));
  tmv.tm_year = ((date >> 9) & 0x7f) + 1980 - 1900;
  tmv.tm_mon = ((date >> 5) & 0x0f) - 1;
  tmv.tm_mday = date & 0x1f;
  tmv.tm_hour = (time_ >> 11) & 0x1f;
  tmv.tm_min = (time_ >> 5) & 0x3f;
  tmv.tm_sec = (time_ & 0x1f) * 2;
  tmv.tm_isdst = -1;
  if (tmv.tm_mon < 0 || tmv.tm_mon > 11 || tmv.tm_mday < 1 ||
      tmv.tm_mday > 31)
    return (time_t)-1;
  return mktime(&tmv);
}

/* ============================================================
 * zip
 * ============================================================ */

typedef enum { ITEM_FILE, ITEM_DIR, ITEM_LINK, ITEM_STDIN } ItemType;

typedef struct {
  char *disk_path;  /* 読み元（ITEM_STDIN では NULL） */
  char *entry_name; /* zip 内の名前（ディレクトリは末尾 /） */
  ItemType type;
  mode_t mode; /* 型ビット含む */
  time_t mtime;
  char *link_target;
  /* 書き込み結果（セントラルディレクトリ用） */
  uint16_t method;
  uint16_t flags;
  uint32_t crc;
  uint64_t comp_size;
  uint64_t uncomp_size;
  uint64_t offset;
} ZipItem;

typedef struct {
  ZipItem *v;
  size_t n, cap;
  bool had_error;
  /* アーカイブ自身の除外判定用 */
  char *archive_abs;
  char *tmp_abs;
  bool archive_stat_ok;
  dev_t archive_dev;
  ino_t archive_ino;
} CollectCtx;

/* パスを絶対化して . / .. を字句的に畳む（自己除外の比較用） */
static char *make_abs_lexical(const char *path) {
  char *full;
  if (path[0] == '/') {
    full = xstrdup(path);
  } else {
    char cwd[4096];
    if (!getcwd(cwd, sizeof(cwd))) strcpy(cwd, "/");
    full = path_join(cwd, path);
  }
  /* コンポーネント単位で畳む */
  char **parts = NULL;
  size_t n = 0, cap = 0;
  char *copy = xstrdup(full);
  free(full);
  for (char *tok = strtok(copy, "/"); tok; tok = strtok(NULL, "/")) {
    if (strcmp(tok, ".") == 0) continue;
    if (strcmp(tok, "..") == 0) {
      if (n > 0) free(parts[--n]);
      continue;
    }
    if (n == cap) {
      cap = cap ? cap * 2 : 16;
      parts = xrealloc(parts, cap * sizeof(*parts));
    }
    parts[n++] = xstrdup(tok);
  }
  free(copy);
  size_t len = 1;
  for (size_t i = 0; i < n; i++) len += strlen(parts[i]) + 1;
  char *out = xmalloc(len + 1);
  out[0] = '\0';
  if (n == 0) strcpy(out, "/");
  for (size_t i = 0; i < n; i++) {
    strcat(out, "/");
    strcat(out, parts[i]);
    free(parts[i]);
  }
  free(parts);
  return out;
}

/* 入力パスから zip 内エントリ名の基底を作る。
 * 先頭 / と . は落とし、.. は字句的に畳んで残りは落とす
 * （アーカイブ内に .. を含む名前を作らない）。 */
static char *entry_base_of(const char *input) {
  char *copy = xstrdup(input);
  char **parts = NULL;
  size_t n = 0, cap = 0;
  for (char *tok = strtok(copy, "/"); tok; tok = strtok(NULL, "/")) {
    if (strcmp(tok, ".") == 0) continue;
    if (strcmp(tok, "..") == 0) {
      if (n > 0) free(parts[--n]);
      continue;
    }
    if (n == cap) {
      cap = cap ? cap * 2 : 16;
      parts = xrealloc(parts, cap * sizeof(*parts));
    }
    parts[n++] = xstrdup(tok);
  }
  free(copy);
  size_t len = 0;
  for (size_t i = 0; i < n; i++) len += strlen(parts[i]) + 1;
  char *out = xmalloc(len + 1);
  out[0] = '\0';
  for (size_t i = 0; i < n; i++) {
    if (i) strcat(out, "/");
    strcat(out, parts[i]);
    free(parts[i]);
  }
  free(parts);
  return out;
}

static void collect_push(CollectCtx *ctx, ZipItem item) {
  if (ctx->n == ctx->cap) {
    ctx->cap = ctx->cap ? ctx->cap * 2 : 64;
    ctx->v = xrealloc(ctx->v, ctx->cap * sizeof(*ctx->v));
  }
  ctx->v[ctx->n++] = item;
}

static int cmp_str(const void *a, const void *b) {
  return strcmp(*(char *const *)a, *(char *const *)b);
}

/* アーカイブ自身（と一時ファイル）を入力から除外するか */
static bool is_archive_itself(CollectCtx *ctx, const char *disk_path,
                              const struct stat *st) {
  if (!ctx->archive_abs) return false; /* stdout 出力時 */
  char *abs = make_abs_lexical(disk_path);
  bool same = strcmp(abs, ctx->archive_abs) == 0 ||
              (ctx->tmp_abs && strcmp(abs, ctx->tmp_abs) == 0);
  free(abs);
  if (same) return true;
  /* /workspace と実体パス等の別名経由でも拾う */
  if (ctx->archive_stat_ok && S_ISREG(st->st_mode) &&
      st->st_dev == ctx->archive_dev && st->st_ino == ctx->archive_ino)
    return true;
  return false;
}

static void collect_path(CollectCtx *ctx, const char *disk_path,
                         const char *entry_base);

/* ディレクトリ配下を再帰的に集める（entry_base が空なら直下に展開） */
static void collect_dir_children(CollectCtx *ctx, const char *disk_path,
                                 const char *entry_base) {
  DIR *dir = opendir(disk_path);
  if (!dir) {
    fprintf(stderr, "%s: %s: %s\n", g_prog, disk_path, strerror(errno));
    ctx->had_error = true;
    return;
  }
  char **names = NULL;
  size_t n = 0, cap = 0;
  struct dirent *de;
  while ((de = readdir(dir)) != NULL) {
    if (strcmp(de->d_name, ".") == 0 || strcmp(de->d_name, "..") == 0)
      continue;
    if (n == cap) {
      cap = cap ? cap * 2 : 32;
      names = xrealloc(names, cap * sizeof(*names));
    }
    names[n++] = xstrdup(de->d_name);
  }
  closedir(dir);
  qsort(names, n, sizeof(*names), cmp_str); /* 決定的な順序にする */
  for (size_t i = 0; i < n; i++) {
    char *child_disk = path_join(disk_path, names[i]);
    char *child_entry =
        entry_base[0] ? path_join(entry_base, names[i]) : xstrdup(names[i]);
    collect_path(ctx, child_disk, child_entry);
    free(child_disk);
    free(child_entry);
    free(names[i]);
  }
  free(names);
}

static void collect_path(CollectCtx *ctx, const char *disk_path,
                         const char *entry_base) {
  struct stat st;
  if (lstat(disk_path, &st) != 0) {
    fprintf(stderr, "%s: %s: %s\n", g_prog, disk_path, strerror(errno));
    ctx->had_error = true;
    return;
  }
  if (is_archive_itself(ctx, disk_path, &st)) {
    fprintf(stderr, "%s: %s: skipping archive itself\n", g_prog, disk_path);
    return;
  }
  ZipItem item;
  memset(&item, 0, sizeof(item));
  item.disk_path = xstrdup(disk_path);
  item.mode = st.st_mode;
  item.mtime = st.st_mtime;
  if (S_ISDIR(st.st_mode)) {
    if (entry_base[0] == '\0') {
      /* `zip a.zip .` 等: 自身のエントリは作らず中身だけ入れる */
      free(item.disk_path);
      collect_dir_children(ctx, disk_path, entry_base);
      return;
    }
    item.type = ITEM_DIR;
    size_t len = strlen(entry_base);
    item.entry_name = xmalloc(len + 2);
    memcpy(item.entry_name, entry_base, len);
    item.entry_name[len] = '/';
    item.entry_name[len + 1] = '\0';
    collect_push(ctx, item);
    collect_dir_children(ctx, disk_path, entry_base);
  } else if (S_ISLNK(st.st_mode)) {
    /* リンク先を辿らずリンク自体を格納する（-y 相当が既定） */
    char buf[4096];
    ssize_t len = readlink(disk_path, buf, sizeof(buf) - 1);
    if (len < 0) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, disk_path, strerror(errno));
      ctx->had_error = true;
      free(item.disk_path);
      return;
    }
    buf[len] = '\0';
    item.type = ITEM_LINK;
    item.entry_name = xstrdup(entry_base);
    item.link_target = xstrdup(buf);
    collect_push(ctx, item);
  } else if (S_ISREG(st.st_mode)) {
    if (entry_base[0] == '\0') {
      fprintf(stderr, "%s: %s: cannot determine entry name\n", g_prog,
              disk_path);
      ctx->had_error = true;
      free(item.disk_path);
      return;
    }
    if ((uint64_t)st.st_size > 0xffffffffull) {
      fprintf(stderr,
              "%s: %s: file too large (ZIP64 writing is not supported)\n",
              g_prog, disk_path);
      ctx->had_error = true;
      free(item.disk_path);
      return;
    }
    item.type = ITEM_FILE;
    item.entry_name = xstrdup(entry_base);
    collect_push(ctx, item);
  } else {
    fprintf(stderr, "%s: %s: skipping special file\n", g_prog, disk_path);
    ctx->had_error = true;
    free(item.disk_path);
  }
}

typedef struct {
  Writer *w;
  uint64_t written;
} CompressSink;

static int compress_sink(const void *buf, int len, void *user) {
  CompressSink *sink = user;
  wbytes(sink->w, buf, (size_t)len);
  sink->written += (uint64_t)len;
  return sink->w->err ? 0 : 1;
}

/* ファイル（または stdin）の内容を deflate / store で書き出す。
 * crc / comp_size / uncomp_size を item に記録する。 */
static bool write_file_data(Writer *w, ZipItem *item, int level) {
  FILE *in = stdin;
  if (item->type == ITEM_FILE) {
    in = fopen(item->disk_path, "rb");
    if (!in) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, item->disk_path,
              strerror(errno));
      return false;
    }
  }
  unsigned char *buf = xmalloc(IO_BUF_SIZE);
  uint32_t crc = (uint32_t)mz_crc32(0, NULL, 0);
  uint64_t uncomp = 0;
  bool ok = true;
  if (level == 0) {
    item->method = 0;
    size_t n;
    while ((n = fread(buf, 1, IO_BUF_SIZE, in)) > 0) {
      crc = (uint32_t)mz_crc32(crc, buf, n);
      uncomp += n;
      wbytes(w, buf, n);
      if (w->err) break;
    }
    if (ferror(in)) ok = false;
    item->comp_size = uncomp;
  } else {
    item->method = 8;
    tdefl_compressor *comp = tdefl_compressor_alloc();
    if (!comp) {
      fprintf(stderr, "%s: out of memory\n", g_prog);
      ok = false;
    } else {
      CompressSink sink = {w, 0};
      mz_uint flags =
          tdefl_create_comp_flags_from_zip_params(level, -15, 0);
      tdefl_init(comp, compress_sink, &sink, (int)flags);
      size_t n;
      while ((n = fread(buf, 1, IO_BUF_SIZE, in)) > 0) {
        crc = (uint32_t)mz_crc32(crc, buf, n);
        uncomp += n;
        if (tdefl_compress_buffer(comp, buf, n, TDEFL_NO_FLUSH) !=
            TDEFL_STATUS_OKAY) {
          ok = false;
          break;
        }
        if (w->err) break;
      }
      if (ferror(in)) ok = false;
      if (ok && !w->err &&
          tdefl_compress_buffer(comp, NULL, 0, TDEFL_FINISH) !=
              TDEFL_STATUS_DONE)
        ok = false;
      item->comp_size = sink.written;
      tdefl_compressor_free(comp);
    }
  }
  free(buf);
  if (item->type == ITEM_FILE) fclose(in);
  item->crc = crc;
  item->uncomp_size = uncomp;
  if (uncomp > 0xffffffffull || item->comp_size > 0xffffffffull) {
    fprintf(stderr,
            "%s: %s: file too large (ZIP64 writing is not supported)\n",
            g_prog, item->entry_name);
    ok = false;
  }
  return ok && !w->err;
}

static bool write_zip(FILE *out, CollectCtx *ctx, int level, bool quiet,
                      FILE *msg) {
  Writer w = {out, 0, false};
  for (size_t i = 0; i < ctx->n; i++) {
    ZipItem *item = &ctx->v[i];
    uint16_t date, time_;
    dos_datetime(item->mtime, &date, &time_);
    item->offset = w.pos;
    if (item->offset > 0xffffffffull) {
      fprintf(stderr,
              "%s: archive too large (ZIP64 writing is not supported)\n",
              g_prog);
      return false;
    }
    bool descriptor = item->type == ITEM_FILE || item->type == ITEM_STDIN;
    item->flags = 0x0800 /* UTF-8 */ | (descriptor ? 0x0008 : 0);
    if (item->type == ITEM_DIR || item->type == ITEM_LINK) {
      item->method = 0;
      if (item->type == ITEM_LINK) {
        size_t len = strlen(item->link_target);
        item->crc = (uint32_t)mz_crc32(0, (const unsigned char *)item->link_target, len);
        item->comp_size = item->uncomp_size = len;
      } else {
        item->crc = 0;
        item->comp_size = item->uncomp_size = 0;
      }
    }
    w32(&w, 0x04034b50);
    w16(&w, descriptor && level != 0 ? 20 : 10); /* version needed */
    w16(&w, item->flags);
    w16(&w, descriptor ? (level == 0 ? 0 : 8) : item->method);
    w16(&w, time_);
    w16(&w, date);
    w32(&w, descriptor ? 0 : item->crc);
    w32(&w, descriptor ? 0 : (uint32_t)item->comp_size);
    w32(&w, descriptor ? 0 : (uint32_t)item->uncomp_size);
    w16(&w, (uint16_t)strlen(item->entry_name));
    w16(&w, 0); /* extra */
    wbytes(&w, item->entry_name, strlen(item->entry_name));
    if (w.err) return false;
    if (descriptor) {
      if (!write_file_data(&w, item, level)) return false;
      w32(&w, 0x08074b50); /* data descriptor */
      w32(&w, item->crc);
      w32(&w, (uint32_t)item->comp_size);
      w32(&w, (uint32_t)item->uncomp_size);
    } else if (item->type == ITEM_LINK) {
      wbytes(&w, item->link_target, strlen(item->link_target));
    }
    if (w.err) return false;
    if (!quiet) {
      if (item->method == 8 && item->uncomp_size > 0) {
        long pct = 100 - (long)(item->comp_size * 100 / item->uncomp_size);
        fprintf(msg, "  adding: %s (deflated %ld%%)\n", item->entry_name,
                pct);
      } else {
        fprintf(msg, "  adding: %s (stored)\n", item->entry_name);
      }
    }
  }
  uint64_t cd_offset = w.pos;
  for (size_t i = 0; i < ctx->n; i++) {
    ZipItem *item = &ctx->v[i];
    uint16_t date, time_;
    dos_datetime(item->mtime, &date, &time_);
    w32(&w, 0x02014b50);
    w16(&w, (uint16_t)((3 << 8) | 20)); /* version made by: Unix */
    w16(&w, item->method == 8 ? 20 : 10);
    w16(&w, item->flags);
    w16(&w, item->method);
    w16(&w, time_);
    w16(&w, date);
    w32(&w, item->crc);
    w32(&w, (uint32_t)item->comp_size);
    w32(&w, (uint32_t)item->uncomp_size);
    w16(&w, (uint16_t)strlen(item->entry_name));
    w16(&w, 0); /* extra */
    w16(&w, 0); /* comment */
    w16(&w, 0); /* disk */
    w16(&w, 0); /* internal attrs */
    uint32_t ext = ((uint32_t)item->mode << 16) |
                   (item->type == ITEM_DIR ? 0x10 : 0);
    w32(&w, ext);
    w32(&w, (uint32_t)item->offset);
    wbytes(&w, item->entry_name, strlen(item->entry_name));
    if (w.err) return false;
  }
  uint64_t cd_size = w.pos - cd_offset;
  if (cd_offset > 0xffffffffull || cd_size > 0xffffffffull) {
    fprintf(stderr,
            "%s: archive too large (ZIP64 writing is not supported)\n",
            g_prog);
    return false;
  }
  w32(&w, 0x06054b50);
  w16(&w, 0);
  w16(&w, 0);
  w16(&w, (uint16_t)ctx->n);
  w16(&w, (uint16_t)ctx->n);
  w32(&w, (uint32_t)cd_size);
  w32(&w, (uint32_t)cd_offset);
  w16(&w, 0); /* comment */
  return !w.err && fflush(out) == 0;
}

static int cmp_item_name(const void *a, const void *b) {
  return strcmp((*(ZipItem *const *)a)->entry_name,
                (*(ZipItem *const *)b)->entry_name);
}

static void zip_usage(FILE *f) {
  fprintf(f,
          "Usage: zip [-r] [-q] [-y] [-0..-9] archive[.zip] file...\n"
          "  Directories are always stored recursively (-r is accepted\n"
          "  for compatibility). Symlinks are stored as symlinks.\n"
          "  An existing archive is recreated (overwritten), not updated.\n"
          "  archive \"-\" writes to stdout; input \"-\" reads stdin.\n"
          "  -0 store only, -1 fastest, -9 best compression (default -6).\n");
}

static int cmd_zip(int argc, char **argv) {
  int level = 6;
  bool quiet = false;
  char **operands = xmalloc(sizeof(char *) * (size_t)(argc + 1));
  int n_op = 0;
  bool no_more_opts = false;
  for (int i = 0; i < argc; i++) {
    char *arg = argv[i];
    if (!no_more_opts && arg[0] == '-' && arg[1] != '\0' && n_op == 0) {
      if (strcmp(arg, "--") == 0) {
        no_more_opts = true;
      } else if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
        zip_usage(stdout);
        return 0;
      } else if (strcmp(arg, "--version") == 0) {
        printf("zip (code-static zip-wasi) %s\n", VERSION);
        return 0;
      } else {
        for (int j = 1; arg[j]; j++) {
          char c = arg[j];
          if (c == 'r' || c == 'y') {
            /* 既定動作と同じ。互換のため受け付ける */
          } else if (c == 'q') {
            quiet = true;
          } else if (c >= '0' && c <= '9' && arg[j + 1] == '\0') {
            level = c - '0';
          } else {
            fprintf(stderr, "%s: unknown option: -%c\n", g_prog, c);
            zip_usage(stderr);
            return 2;
          }
        }
      }
    } else {
      operands[n_op++] = arg;
    }
  }
  if (n_op < 2) {
    zip_usage(stderr);
    return 2;
  }
  const char *archive_arg = operands[0];
  bool to_stdout = strcmp(archive_arg, "-") == 0;
  char *archive = NULL;
  if (!to_stdout) {
    archive = xstrdup(archive_arg);
    /* Info-ZIP 互換: 拡張子が無ければ .zip を補う */
    const char *base = strrchr(archive, '/');
    base = base ? base + 1 : archive;
    if (!strchr(base, '.')) {
      char *with_ext = xmalloc(strlen(archive) + 5);
      sprintf(with_ext, "%s.zip", archive);
      free(archive);
      archive = with_ext;
    }
    struct stat st;
    if (stat(archive, &st) == 0 && S_ISDIR(st.st_mode)) {
      fprintf(stderr, "%s: %s: is a directory\n", g_prog, archive);
      return 1;
    }
  }

  CollectCtx ctx;
  memset(&ctx, 0, sizeof(ctx));
  char *tmp_path = NULL;
  if (!to_stdout) {
    tmp_path = xmalloc(strlen(archive) + 5);
    sprintf(tmp_path, "%s.tmp", archive);
    ctx.archive_abs = make_abs_lexical(archive);
    ctx.tmp_abs = make_abs_lexical(tmp_path);
    struct stat st;
    if (stat(archive, &st) == 0) {
      ctx.archive_stat_ok = true;
      ctx.archive_dev = st.st_dev;
      ctx.archive_ino = st.st_ino;
    }
  }
  bool stdin_used = false;
  for (int i = 1; i < n_op; i++) {
    if (strcmp(operands[i], "-") == 0) {
      if (stdin_used) {
        fprintf(stderr, "%s: stdin can be used only once\n", g_prog);
        return 2;
      }
      stdin_used = true;
      ZipItem item;
      memset(&item, 0, sizeof(item));
      item.type = ITEM_STDIN;
      item.entry_name = xstrdup("-");
      item.mode = S_IFREG | 0644;
      item.mtime = time(NULL);
      collect_push(&ctx, item);
      continue;
    }
    /* 末尾スラッシュを落としてからエントリ名を作る */
    char *input = xstrdup(operands[i]);
    size_t len = strlen(input);
    while (len > 1 && input[len - 1] == '/') input[--len] = '\0';
    char *base = entry_base_of(input);
    collect_path(&ctx, input, base);
    free(base);
    free(input);
  }
  if (ctx.n == 0) {
    fprintf(stderr, "%s: nothing to do\n", g_prog);
    return 1;
  }
  if (ctx.n > 65535) {
    fprintf(stderr,
            "%s: too many files (ZIP64 writing is not supported)\n",
            g_prog);
    return 1;
  }
  /* エントリ名の重複は書き込み前に弾く */
  ZipItem **sorted = xmalloc(sizeof(*sorted) * ctx.n);
  for (size_t i = 0; i < ctx.n; i++) sorted[i] = &ctx.v[i];
  qsort(sorted, ctx.n, sizeof(*sorted), cmp_item_name);
  for (size_t i = 1; i < ctx.n; i++) {
    if (strcmp(sorted[i - 1]->entry_name, sorted[i]->entry_name) == 0) {
      fprintf(stderr, "%s: duplicate entry name: %s\n", g_prog,
              sorted[i]->entry_name);
      return 1;
    }
  }
  free(sorted);

  FILE *out = stdout;
  if (!to_stdout) {
    out = fopen(tmp_path, "wb");
    if (!out) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, tmp_path, strerror(errno));
      return 1;
    }
  }
  bool ok = write_zip(out, &ctx, level, quiet, to_stdout ? stderr : stdout);
  if (!to_stdout) {
    if (fclose(out) != 0) ok = false;
    if (ok && rename(tmp_path, archive) != 0) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, archive, strerror(errno));
      ok = false;
    }
    if (!ok) unlink(tmp_path);
  }
  if (!ok) {
    fprintf(stderr, "%s: failed to write archive\n", g_prog);
    return 1;
  }
  return ctx.had_error ? 1 : 0;
}

/* ============================================================
 * unzip
 * ============================================================ */

typedef struct {
  char *name;     /* セントラルディレクトリ上の名前（生） */
  char *rel_path; /* 検証済み相対パス（/ 区切り、末尾 / なし） */
  uint16_t flags;
  uint16_t method;
  uint16_t dos_date, dos_time;
  uint32_t crc;
  uint64_t comp_size;
  uint64_t uncomp_size;
  uint64_t local_offset;
  uint32_t ext_attr;
  bool is_dir;
  bool is_link;
  bool selected;
} CentralEntry;

typedef struct {
  FILE *f;
  CentralEntry *v;
  size_t n;
} Archive;

static bool read_exact_at(FILE *f, uint64_t offset, void *buf, size_t n) {
  if (fseeko(f, (off_t)offset, SEEK_SET) != 0) return false;
  return n == 0 || fread(buf, 1, n, f) == n;
}

/* EOCD（必要なら ZIP64 EOCD）を読み、セントラルディレクトリを解析する */
static bool parse_archive(FILE *f, Archive *arc, const char *label) {
  if (fseeko(f, 0, SEEK_END) != 0) goto unreadable;
  off_t size_off = ftello(f);
  if (size_off < 22) goto unreadable;
  uint64_t file_size = (uint64_t)size_off;
  uint64_t tail_len = file_size < 65557 + 22 ? file_size : 65557 + 22;
  unsigned char *tail = xmalloc((size_t)tail_len);
  if (!read_exact_at(f, file_size - tail_len, tail, (size_t)tail_len)) {
    free(tail);
    goto unreadable;
  }
  int64_t eocd = -1;
  for (int64_t i = (int64_t)tail_len - 22; i >= 0; i--) {
    if (get32(tail + i) == 0x06054b50 &&
        i + 22 + get16(tail + i + 20) == (int64_t)tail_len) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    free(tail);
    goto unreadable;
  }
  const unsigned char *e = tail + eocd;
  uint64_t count = get16(e + 10);
  uint64_t cd_size = get32(e + 12);
  uint64_t cd_offset = get32(e + 16);
  if (get16(e + 4) != 0 || get16(e + 6) != 0) {
    fprintf(stderr, "%s: %s: multi-disk archives are not supported\n",
            g_prog, label);
    free(tail);
    return false;
  }
  if (count == 0xffff || cd_size == 0xffffffffull ||
      cd_offset == 0xffffffffull) {
    /* ZIP64: EOCD の直前にあるロケータから EOCD64 を辿る */
    uint64_t eocd_abs = file_size - tail_len + (uint64_t)eocd;
    unsigned char loc[20];
    if (eocd_abs < 20 ||
        !read_exact_at(f, eocd_abs - 20, loc, sizeof(loc)) ||
        get32(loc) != 0x07064b50) {
      free(tail);
      goto unreadable;
    }
    unsigned char rec[56];
    if (!read_exact_at(f, get64(loc + 8), rec, sizeof(rec)) ||
        get32(rec) != 0x06064b50) {
      free(tail);
      goto unreadable;
    }
    count = get64(rec + 32);
    cd_size = get64(rec + 40);
    cd_offset = get64(rec + 48);
  }
  free(tail);
  if (cd_offset > file_size || cd_size > file_size - cd_offset ||
      count > 100000) {
    goto unreadable;
  }
  arc->v = xmalloc(sizeof(CentralEntry) * (size_t)(count ? count : 1));
  arc->n = 0;
  uint64_t pos = cd_offset;
  for (uint64_t i = 0; i < count; i++) {
    unsigned char hdr[46];
    if (!read_exact_at(f, pos, hdr, sizeof(hdr)) ||
        get32(hdr) != 0x02014b50)
      goto broken;
    CentralEntry *en = &arc->v[arc->n];
    memset(en, 0, sizeof(*en));
    en->flags = get16(hdr + 8);
    en->method = get16(hdr + 10);
    en->dos_time = get16(hdr + 12);
    en->dos_date = get16(hdr + 14);
    en->crc = get32(hdr + 16);
    en->comp_size = get32(hdr + 20);
    en->uncomp_size = get32(hdr + 24);
    uint16_t name_len = get16(hdr + 28);
    uint16_t extra_len = get16(hdr + 30);
    uint16_t comment_len = get16(hdr + 32);
    en->ext_attr = get32(hdr + 38);
    en->local_offset = get32(hdr + 42);
    char *name = xmalloc(name_len + 1);
    if (!read_exact_at(f, pos + 46, name, name_len)) {
      free(name);
      goto broken;
    }
    name[name_len] = '\0';
    if (strlen(name) != name_len) { /* NUL 入り名前は拒否 */
      free(name);
      fprintf(stderr, "%s: %s: entry name contains NUL\n", g_prog, label);
      return false;
    }
    en->name = name;
    /* ZIP64 extra（0x0001）: センチネル値の項目だけ順に現れる */
    if (en->uncomp_size == 0xffffffffull ||
        en->comp_size == 0xffffffffull ||
        en->local_offset == 0xffffffffull) {
      unsigned char *extra = xmalloc(extra_len ? extra_len : 1);
      if (!read_exact_at(f, pos + 46 + name_len, extra, extra_len)) {
        free(extra);
        goto broken;
      }
      size_t at = 0;
      while (at + 4 <= extra_len) {
        uint16_t tag = get16(extra + at);
        uint16_t len = get16(extra + at + 2);
        at += 4;
        if (at + len > extra_len) break;
        if (tag == 0x0001) {
          size_t p = at;
          if (en->uncomp_size == 0xffffffffull && p + 8 <= at + len) {
            en->uncomp_size = get64(extra + p);
            p += 8;
          }
          if (en->comp_size == 0xffffffffull && p + 8 <= at + len) {
            en->comp_size = get64(extra + p);
            p += 8;
          }
          if (en->local_offset == 0xffffffffull && p + 8 <= at + len)
            en->local_offset = get64(extra + p);
        }
        at += len;
      }
      free(extra);
    }
    mode_t mode = (mode_t)(en->ext_attr >> 16);
    en->is_dir = name_len > 0 && name[name_len - 1] == '/';
    en->is_link = S_ISLNK(mode);
    if (S_ISDIR(mode)) en->is_dir = true;
    arc->n++;
    pos += 46 + name_len + extra_len + comment_len;
  }
  arc->f = f;
  return true;
broken:
  fprintf(stderr, "%s: %s: corrupt central directory\n", g_prog, label);
  return false;
unreadable:
  fprintf(stderr, "%s: %s: not a zip archive\n", g_prog, label);
  return false;
}

/* archive-core.js の safeEntryPath と同じ基準:
 * バックスラッシュを / に寄せ、絶対パス / ドライブレター / .. を拒否。
 * 正規化した相対パスを返す（拒否なら NULL）。 */
static char *safe_entry_path(const char *name) {
  char *copy = xstrdup(name);
  for (char *p = copy; *p; p++)
    if (*p == '\\') *p = '/';
  if (copy[0] == '\0' || copy[0] == '/' ||
      (isalpha((unsigned char)copy[0]) && copy[1] == ':')) {
    free(copy);
    return NULL;
  }
  char **parts = NULL;
  size_t n = 0, cap = 0;
  bool bad = false;
  for (char *tok = strtok(copy, "/"); tok; tok = strtok(NULL, "/")) {
    if (strcmp(tok, ".") == 0) continue;
    if (strcmp(tok, "..") == 0) {
      bad = true;
      break;
    }
    if (n == cap) {
      cap = cap ? cap * 2 : 16;
      parts = xrealloc(parts, cap * sizeof(*parts));
    }
    parts[n++] = xstrdup(tok);
  }
  free(copy);
  if (bad || n == 0) {
    for (size_t i = 0; i < n; i++) free(parts[i]);
    free(parts);
    return NULL;
  }
  size_t len = 0;
  for (size_t i = 0; i < n; i++) len += strlen(parts[i]) + 1;
  char *out = xmalloc(len + 1);
  out[0] = '\0';
  for (size_t i = 0; i < n; i++) {
    if (i) strcat(out, "/");
    strcat(out, parts[i]);
    free(parts[i]);
  }
  free(parts);
  return out;
}

/* ローカルヘッダを辿って圧縮データの開始位置を返す。失敗時 -1 */
static int64_t entry_data_offset(Archive *arc, CentralEntry *en) {
  unsigned char hdr[30];
  if (!read_exact_at(arc->f, en->local_offset, hdr, sizeof(hdr)) ||
      get32(hdr) != 0x04034b50)
    return -1;
  return (int64_t)(en->local_offset + 30 + get16(hdr + 26) +
                   get16(hdr + 28));
}

typedef struct {
  FILE *out; /* NULL なら破棄（-t） */
  uint32_t crc;
  uint64_t written;
  uint64_t limit; /* これを超えたら打ち切る */
  bool err;
} ExtractSink;

static int extract_sink(const void *buf, int len, void *user) {
  ExtractSink *sink = user;
  sink->crc = (uint32_t)mz_crc32(sink->crc, buf, (size_t)len);
  sink->written += (uint64_t)len;
  if (sink->written > sink->limit) {
    sink->err = true;
    return 0;
  }
  if (sink->out && fwrite(buf, 1, (size_t)len, sink->out) != (size_t)len) {
    sink->err = true;
    return 0;
  }
  return 1;
}

/* エントリ内容を sink へ展開し、サイズと CRC を検証する */
static bool extract_entry_data(Archive *arc, CentralEntry *en,
                               ExtractSink *sink, const char *label) {
  if (en->flags & 0x0001) {
    fprintf(stderr, "%s: %s: encrypted entries are not supported\n", g_prog,
            en->name);
    return false;
  }
  if (en->method != 0 && en->method != 8) {
    fprintf(stderr, "%s: %s: unsupported compression method %u\n", g_prog,
            en->name, en->method);
    return false;
  }
  int64_t data_off = entry_data_offset(arc, en);
  if (data_off < 0 || en->comp_size > MAX_UNZIP_TOTAL_BYTES) {
    fprintf(stderr, "%s: %s: corrupt entry %s\n", g_prog, label, en->name);
    return false;
  }
  unsigned char *comp = xmalloc(en->comp_size ? (size_t)en->comp_size : 1);
  bool ok = read_exact_at(arc->f, (uint64_t)data_off, comp,
                          (size_t)en->comp_size);
  if (ok) {
    if (en->method == 0) {
      ok = extract_sink(comp, (int)en->comp_size, sink) != 0;
    } else {
      size_t in_size = (size_t)en->comp_size;
      ok = tinfl_decompress_mem_to_callback(comp, &in_size, extract_sink,
                                            sink, 0) != 0;
    }
  }
  free(comp);
  if (!ok || sink->err) {
    fprintf(stderr, "%s: %s: failed to extract (corrupt data or limit "
                    "exceeded)\n",
            g_prog, en->name);
    return false;
  }
  if (sink->written != en->uncomp_size) {
    fprintf(stderr, "%s: %s: size mismatch\n", g_prog, en->name);
    return false;
  }
  if (sink->crc != en->crc) {
    fprintf(stderr, "%s: %s: CRC mismatch\n", g_prog, en->name);
    return false;
  }
  return true;
}

/* dest 配下の親ディレクトリを作る。途中にシンボリックリンクが
 * あれば拒否する（リンク経由で展開先外へ書かない）。 */
static bool ensure_parent_dirs(const char *dest_dir, const char *rel_path) {
  char *rel = xstrdup(rel_path);
  char *slash;
  bool ok = true;
  /* rel_path の各祖先について dest_dir/祖先 を作る */
  for (slash = strchr(rel, '/'); slash; slash = strchr(slash + 1, '/')) {
    *slash = '\0';
    char *path = path_join(dest_dir, rel);
    struct stat st;
    if (lstat(path, &st) == 0) {
      if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
        fprintf(stderr, "%s: %s: not a directory (or symlink)\n", g_prog,
                path);
        ok = false;
      }
    } else if (mkdir(path, 0755) != 0 && errno != EEXIST) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, path, strerror(errno));
      ok = false;
    }
    free(path);
    *slash = '/';
    if (!ok) break;
  }
  free(rel);
  return ok;
}

/* mkdir -p 相当（-d の展開先用。こちらは利用者指定なので
 * シンボリックリンク経由でもよい） */
static bool mkdir_p(const char *path) {
  char *copy = xstrdup(path);
  size_t len = strlen(copy);
  while (len > 1 && copy[len - 1] == '/') copy[--len] = '\0';
  for (char *p = copy + 1; *p; p++) {
    if (*p == '/') {
      *p = '\0';
      mkdir(copy, 0755);
      *p = '/';
    }
  }
  bool ok = mkdir(copy, 0755) == 0 || errno == EEXIST;
  if (!ok)
    fprintf(stderr, "%s: %s: %s\n", g_prog, path, strerror(errno));
  free(copy);
  return ok;
}

static void apply_mode_time(const char *path, CentralEntry *en) {
  mode_t mode = (mode_t)(en->ext_attr >> 16);
  if (mode & 0777) chmod(path, mode & 0777);
  time_t t = dos_to_time(en->dos_date, en->dos_time);
  if (t != (time_t)-1) {
    struct timespec ts[2] = {{t, 0}, {t, 0}};
    utimensat(AT_FDCWD, path, ts, 0);
  }
}

/* シンボリックリンク先が展開先の外へ出ないか字句的に判定する。
 * rel_dir はリンクのあるディレクトリの相対パス（"" 可）。 */
static bool link_target_escapes(const char *rel_dir, const char *target) {
  if (target[0] == '/' ||
      (isalpha((unsigned char)target[0]) && target[1] == ':'))
    return true;
  int depth = 0;
  if (rel_dir[0]) {
    depth = 1;
    for (const char *p = rel_dir; *p; p++)
      if (*p == '/') depth++;
  }
  char *copy = xstrdup(target);
  bool escapes = false;
  for (char *tok = strtok(copy, "/"); tok; tok = strtok(NULL, "/")) {
    if (strcmp(tok, ".") == 0) continue;
    if (strcmp(tok, "..") == 0) {
      if (--depth < 0) {
        escapes = true;
        break;
      }
    } else {
      depth++;
    }
  }
  free(copy);
  return escapes;
}

static void unzip_usage(FILE *f) {
  fprintf(f,
          "Usage: unzip [-l] [-t] [-o|-n] [-q] [-p] archive[.zip] "
          "[entry...] [-d dir]\n"
          "  -l list entries, -t test (CRC check), -p write to stdout.\n"
          "  Existing files are overwritten by default (no prompt);\n"
          "  -n never overwrites. -d dir extracts into dir.\n"
          "  archive \"-\" reads from stdin. Entry arguments are\n"
          "  fnmatch patterns. Unsafe paths (.. / absolute) reject\n"
          "  the whole archive before anything is written.\n");
}

static int cmd_unzip(int argc, char **argv) {
  bool list = false, test = false, quiet = false, to_stdout = false;
  bool never_overwrite = false;
  const char *dest_dir = ".";
  char **operands = xmalloc(sizeof(char *) * (size_t)(argc + 1));
  int n_op = 0;
  bool no_more_opts = false;
  for (int i = 0; i < argc; i++) {
    char *arg = argv[i];
    if (!no_more_opts && strcmp(arg, "-d") == 0) {
      if (i + 1 >= argc) {
        unzip_usage(stderr);
        return 2;
      }
      dest_dir = argv[++i];
    } else if (!no_more_opts && strncmp(arg, "-d", 2) == 0 && arg[2]) {
      dest_dir = arg + 2;
    } else if (!no_more_opts && arg[0] == '-' && arg[1] != '\0' &&
               n_op == 0) {
      if (strcmp(arg, "--") == 0) {
        no_more_opts = true;
      } else if (strcmp(arg, "--help") == 0 || strcmp(arg, "-h") == 0) {
        unzip_usage(stdout);
        return 0;
      } else if (strcmp(arg, "--version") == 0) {
        printf("unzip (code-static zip-wasi) %s\n", VERSION);
        return 0;
      } else {
        for (int j = 1; arg[j]; j++) {
          switch (arg[j]) {
            case 'l': list = true; break;
            case 't': test = true; break;
            case 'q': quiet = true; break;
            case 'p': to_stdout = true; break;
            case 'o': never_overwrite = false; break;
            case 'n': never_overwrite = true; break;
            default:
              fprintf(stderr, "%s: unknown option: -%c\n", g_prog, arg[j]);
              unzip_usage(stderr);
              return 2;
          }
        }
      }
    } else {
      operands[n_op++] = arg;
    }
  }
  if (n_op < 1) {
    unzip_usage(stderr);
    return 2;
  }
  const char *archive_arg = operands[0];
  FILE *f = NULL;
  char *archive_name = NULL;
  if (strcmp(archive_arg, "-") == 0) {
    /* stdin はシークできないのでメモリへ読み込む */
    size_t cap = 1 << 20, len = 0;
    unsigned char *buf = xmalloc(cap);
    size_t n;
    while ((n = fread(buf + len, 1, cap - len, stdin)) > 0) {
      len += n;
      if (len == cap) {
        if (cap > MAX_UNZIP_TOTAL_BYTES) {
          fprintf(stderr, "%s: archive too large\n", g_prog);
          return 1;
        }
        cap *= 2;
        buf = xrealloc(buf, cap);
      }
    }
    f = fmemopen(buf, len, "rb");
    archive_name = xstrdup("(stdin)");
    if (!f) {
      fprintf(stderr, "%s: cannot buffer stdin\n", g_prog);
      return 1;
    }
  } else {
    archive_name = xstrdup(archive_arg);
    f = fopen(archive_name, "rb");
    if (!f && !strchr(archive_name, '.')) {
      /* Info-ZIP 互換: .zip を補って再試行 */
      char *with_ext = xmalloc(strlen(archive_name) + 5);
      sprintf(with_ext, "%s.zip", archive_name);
      f = fopen(with_ext, "rb");
      if (f) {
        free(archive_name);
        archive_name = with_ext;
      } else {
        free(with_ext);
      }
    }
    if (!f) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, archive_arg, strerror(errno));
      return 1;
    }
  }
  Archive arc;
  memset(&arc, 0, sizeof(arc));
  if (!parse_archive(f, &arc, archive_name)) return 1;

  /* 選択（パターン指定が無ければ全件） */
  bool any_selected = false;
  for (size_t i = 0; i < arc.n; i++) {
    CentralEntry *en = &arc.v[i];
    en->selected = n_op == 1;
    for (int p = 1; p < n_op && !en->selected; p++) {
      if (strcmp(operands[p], en->name) == 0 ||
          fnmatch(operands[p], en->name, 0) == 0)
        en->selected = true;
    }
    if (en->selected) any_selected = true;
  }
  if (!any_selected) {
    fprintf(stderr, "%s: no matching entries in %s\n", g_prog,
            archive_name);
    return 1;
  }

  if (list) {
    uint64_t total = 0;
    size_t files = 0;
    if (!quiet) {
      printf("Archive:  %s\n", archive_name);
      printf("  Length      Date    Time    Name\n");
      printf("---------  ---------- -----   ----\n");
    }
    for (size_t i = 0; i < arc.n; i++) {
      CentralEntry *en = &arc.v[i];
      if (!en->selected) continue;
      if (quiet) {
        printf("%s\n", en->name);
      } else {
        int year = ((en->dos_date >> 9) & 0x7f) + 1980;
        int mon = (en->dos_date >> 5) & 0x0f;
        int day = en->dos_date & 0x1f;
        int hour = (en->dos_time >> 11) & 0x1f;
        int min = (en->dos_time >> 5) & 0x3f;
        printf("%9llu  %04d-%02d-%02d %02d:%02d   %s\n",
               (unsigned long long)en->uncomp_size, year, mon, day, hour,
               min, en->name);
      }
      total += en->uncomp_size;
      files++;
    }
    if (!quiet) {
      printf("---------                     -------\n");
      printf("%9llu                     %zu file%s\n",
             (unsigned long long)total, files, files == 1 ? "" : "s");
    }
    return 0;
  }

  /* 書き込み前検証: 安全パス・件数・合計サイズ。
   * 1件でも不正なら全体を拒否し、何も書かない。 */
  size_t file_count = 0;
  uint64_t total_uncomp = 0;
  for (size_t i = 0; i < arc.n; i++) {
    CentralEntry *en = &arc.v[i];
    if (!en->selected) continue;
    en->rel_path = safe_entry_path(en->name);
    if (!en->rel_path) {
      fprintf(stderr, "%s: %s: unsafe entry path: %s\n", g_prog,
              archive_name, en->name);
      return 1;
    }
    if (!en->is_dir) {
      file_count++;
      total_uncomp += en->uncomp_size;
      if (file_count > MAX_UNZIP_FILES) {
        fprintf(stderr, "%s: %s: too many files (limit %d)\n", g_prog,
                archive_name, MAX_UNZIP_FILES);
        return 1;
      }
      if (total_uncomp > MAX_UNZIP_TOTAL_BYTES) {
        fprintf(stderr, "%s: %s: extracted size too large (limit %u MiB)\n",
                g_prog, archive_name, MAX_UNZIP_TOTAL_BYTES / 1024 / 1024);
        return 1;
      }
    }
  }

  if (test) {
    bool ok = true;
    for (size_t i = 0; i < arc.n; i++) {
      CentralEntry *en = &arc.v[i];
      if (!en->selected || en->is_dir) continue;
      ExtractSink sink = {NULL, 0, 0, MAX_UNZIP_TOTAL_BYTES, false};
      if (!quiet) printf("    testing: %s\n", en->name);
      if (!extract_entry_data(&arc, en, &sink, archive_name)) ok = false;
    }
    if (!quiet)
      printf("%s\n", ok ? "No errors detected" : "Errors detected");
    return ok ? 0 : 1;
  }

  if (to_stdout) {
    bool ok = true;
    for (size_t i = 0; i < arc.n; i++) {
      CentralEntry *en = &arc.v[i];
      if (!en->selected || en->is_dir) continue;
      ExtractSink sink = {stdout, 0, 0, MAX_UNZIP_TOTAL_BYTES, false};
      if (!extract_entry_data(&arc, en, &sink, archive_name)) ok = false;
    }
    if (fflush(stdout) != 0) ok = false;
    return ok ? 0 : 1;
  }

  if (!mkdir_p(dest_dir)) return 1;
  bool had_error = false;
  uint64_t extracted_total = 0;
  /* 第1パス: ディレクトリと通常ファイル。
   * シンボリックリンクは最後に張る（リンク経由の書き込み防止） */
  for (size_t i = 0; i < arc.n; i++) {
    CentralEntry *en = &arc.v[i];
    if (!en->selected || en->is_link) continue;
    char *dest = path_join(dest_dir, en->rel_path);
    if (en->is_dir) {
      if (!ensure_parent_dirs(dest_dir, en->rel_path)) {
        had_error = true;
      } else {
        struct stat st;
        if (lstat(dest, &st) == 0) {
          if (S_ISLNK(st.st_mode) || !S_ISDIR(st.st_mode)) {
            fprintf(stderr, "%s: %s: exists and is not a directory\n",
                    g_prog, dest);
            had_error = true;
          }
        } else if (mkdir(dest, 0755) != 0 && errno != EEXIST) {
          fprintf(stderr, "%s: %s: %s\n", g_prog, dest, strerror(errno));
          had_error = true;
        } else if (!quiet) {
          printf("   creating: %s/\n", dest);
        }
      }
      free(dest);
      continue;
    }
    if (!ensure_parent_dirs(dest_dir, en->rel_path)) {
      had_error = true;
      free(dest);
      continue;
    }
    struct stat st;
    if (lstat(dest, &st) == 0) {
      if (S_ISDIR(st.st_mode)) {
        fprintf(stderr, "%s: %s: is a directory\n", g_prog, dest);
        had_error = true;
        free(dest);
        continue;
      }
      if (never_overwrite) {
        if (!quiet) printf("  skipping: %s (exists)\n", dest);
        free(dest);
        continue;
      }
      /* リンク先へ書かず、リンク自体を消してから作る */
      if (S_ISLNK(st.st_mode)) unlink(dest);
    }
    FILE *out = fopen(dest, "wb");
    if (!out) {
      fprintf(stderr, "%s: %s: %s\n", g_prog, dest, strerror(errno));
      had_error = true;
      free(dest);
      continue;
    }
    ExtractSink sink = {out, 0, 0,
                        MAX_UNZIP_TOTAL_BYTES - extracted_total, false};
    bool ok = extract_entry_data(&arc, en, &sink, archive_name);
    if (fclose(out) != 0) ok = false;
    extracted_total += sink.written;
    if (!ok) {
      unlink(dest); /* 壊れた出力を残さない */
      had_error = true;
    } else {
      apply_mode_time(dest, en);
      if (!quiet)
        printf("%s: %s\n", en->method == 8 ? "  inflating" : " extracting",
               dest);
    }
    free(dest);
  }
  /* 第2パス: シンボリックリンク */
  for (size_t i = 0; i < arc.n; i++) {
    CentralEntry *en = &arc.v[i];
    if (!en->selected || !en->is_link) continue;
    char *dest = path_join(dest_dir, en->rel_path);
    /* リンク先文字列を読み取る（上限 64KiB） */
    if (en->uncomp_size > 65536) {
      fprintf(stderr, "%s: %s: symlink target too long\n", g_prog, en->name);
      had_error = true;
      free(dest);
      continue;
    }
    /* fmemopen の書き込みモードは終端 NUL の分を確保するため +1 */
    char *target = xmalloc(en->uncomp_size + 2);
    FILE *mem = fmemopen(target, en->uncomp_size + 1, "wb");
    ExtractSink sink = {mem, 0, 0, MAX_UNZIP_TOTAL_BYTES, false};
    bool ok = mem && extract_entry_data(&arc, en, &sink, archive_name);
    if (mem) fclose(mem);
    if (!ok) {
      had_error = true;
      free(target);
      free(dest);
      continue;
    }
    target[en->uncomp_size] = '\0';
    if (!ensure_parent_dirs(dest_dir, en->rel_path)) {
      had_error = true;
      free(target);
      free(dest);
      continue;
    }
    char *rel_dir = xstrdup(en->rel_path);
    char *slash = strrchr(rel_dir, '/');
    if (slash) *slash = '\0';
    else rel_dir[0] = '\0';
    struct stat st;
    bool exists = lstat(dest, &st) == 0;
    if (exists && never_overwrite) {
      if (!quiet) printf("  skipping: %s (exists)\n", dest);
    } else if (exists && S_ISDIR(st.st_mode) && !S_ISLNK(st.st_mode)) {
      fprintf(stderr, "%s: %s: is a directory\n", g_prog, dest);
      had_error = true;
    } else if (link_target_escapes(rel_dir, target)) {
      /* 展開先外を指すリンクは張らず、リンク先文字列を内容とする
       * 通常ファイルとして書く（archive ボタン展開と同じ扱い） */
      fprintf(stderr,
              "%s: %s: symlink target escapes destination, "
              "extracting as regular file\n",
              g_prog, en->name);
      if (exists) unlink(dest);
      FILE *out = fopen(dest, "wb");
      if (!out || fwrite(target, 1, strlen(target), out) != strlen(target)) {
        fprintf(stderr, "%s: %s: %s\n", g_prog, dest, strerror(errno));
        had_error = true;
      }
      if (out) fclose(out);
    } else {
      if (exists) unlink(dest);
      if (symlink(target, dest) != 0) {
        fprintf(stderr, "%s: %s: %s\n", g_prog, dest, strerror(errno));
        had_error = true;
      } else if (!quiet) {
        printf("    linking: %s -> %s\n", dest, target);
      }
    }
    free(rel_dir);
    free(target);
    free(dest);
  }
  return had_error ? 1 : 0;
}

/* シェルの cwd（PWD 環境変数）へ移動する。
 * code-static の WASI runtime は cwd と "/" を preopen し、PWD で
 * cwd を渡すが、wasi-libc の初期 cwd は "/" なので、そのままでは
 * 相対パスがすべて "/" 基準になり、make_abs_lexical の getcwd()
 * 基準の絶対化もずれる。PWD が絶対パスなら chdir して合わせる。
 * 失敗時は無視する（"." だけを preopen するホストでは絶対 PWD へ
 * chdir できないが相対パスは "." 基準で元々動くため、警告は誤報に
 * なる。PWD が無い場合も従来動作のまま）。 */
static void init_cwd_from_pwd(void) {
  const char *pwd = getenv("PWD");
  if (pwd && pwd[0] == '/') (void)chdir(pwd);
}

int main(int argc, char **argv) {
  init_cwd_from_pwd();
  const char *base = argc > 0 ? strrchr(argv[0], '/') : NULL;
  base = base ? base + 1 : (argc > 0 ? argv[0] : "");
  if (strcmp(base, "zip") == 0 || strcmp(base, "zip.wasm") == 0) {
    g_prog = "zip";
    return cmd_zip(argc - 1, argv + 1);
  }
  if (strcmp(base, "unzip") == 0 || strcmp(base, "unzip.wasm") == 0) {
    g_prog = "unzip";
    return cmd_unzip(argc - 1, argv + 1);
  }
  /* argv[0] で判定できない場合は第1引数で切り替える */
  if (argc > 1 && strcmp(argv[1], "zip") == 0) {
    g_prog = "zip";
    return cmd_zip(argc - 2, argv + 2);
  }
  if (argc > 1 && strcmp(argv[1], "unzip") == 0) {
    g_prog = "unzip";
    return cmd_unzip(argc - 2, argv + 2);
  }
  fprintf(stderr,
          "Usage: invoke as \"zip\" or \"unzip\" "
          "(or pass zip/unzip as the first argument)\n");
  return 2;
}
