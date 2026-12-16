/* async-vfs-runtime: WASI 向け spawn スタブ実装。
 * avfs_spawn WASI 拡張 import 経由で ProcessManager へ子起動を委譲する。
 * spawn.h と合わせてコンパイル・リンクすること。
 *
 * pipe() は仮 fd（10000 番台）を返す。posix_spawn の adddup2 で
 * 子の 0/1/2 に接続された時点で、実 pipe fd が fd_renumber で
 * 仮 fd 番号へ移されるため、親側の read/write/close は通常どおり
 * 使える。spawn に接続されなかった仮 fd は読み書きできない。
 */
#include "spawn.h"
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((import_module("avfs_spawn"), import_name("available")))
extern int __avfs_spawn_available(void);
__attribute__((import_module("avfs_spawn"), import_name("getpid")))
extern int __avfs_getpid(void);
__attribute__((import_module("avfs_spawn"), import_name("spawn")))
extern int __avfs_spawn(const char *request, int request_len, int *result);
__attribute__((import_module("avfs_spawn"), import_name("wait")))
extern int __avfs_wait(int pid, int options, int *status, int *result_pid);
__attribute__((import_module("avfs_spawn"), import_name("kill")))
extern int __avfs_kill(int pid, int signal);
__attribute__((import_module("wasi_snapshot_preview1"),
               import_name("fd_renumber")))
extern int __avfs_fd_renumber(int from, int to);
__attribute__((import_module("wasi_snapshot_preview1"),
               import_name("fd_fdstat_set_flags")))
extern int __avfs_fd_fdstat_set_flags(int fd, int flags);

extern char **environ;

int avfs_spawn_available(void) { return __avfs_spawn_available(); }
pid_t getpid(void) { return __avfs_getpid(); }

/* --- JSON 組み立て --- */
struct buf {
  char *data;
  size_t len;
  size_t cap;
  int error;
};

static void buf_put(struct buf *b, const char *s, size_t n) {
  if (b->error) return;
  if (b->len + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap * 2 : 256;
    while (cap < b->len + n + 1) cap *= 2;
    char *next = realloc(b->data, cap);
    if (!next) { b->error = ENOMEM; return; }
    b->data = next;
    b->cap = cap;
  }
  memcpy(b->data + b->len, s, n);
  b->len += n;
  b->data[b->len] = 0;
}

static void buf_str(struct buf *b, const char *s) { buf_put(b, s, strlen(s)); }

static void buf_json_string(struct buf *b, const char *s) {
  buf_put(b, "\"", 1);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p == '"' || *p == '\\') {
      char esc[2] = {'\\', (char)*p};
      buf_put(b, esc, 2);
    } else if (*p < 0x20) {
      char esc[8];
      const char *hex = "0123456789abcdef";
      esc[0] = '\\'; esc[1] = 'u'; esc[2] = '0'; esc[3] = '0';
      esc[4] = hex[*p >> 4]; esc[5] = hex[*p & 15]; esc[6] = 0;
      buf_str(b, esc);
    } else {
      buf_put(b, (const char *)p, 1);
    }
  }
  buf_put(b, "\"", 1);
}

/* --- 仮 pipe fd --- */
#define FAKE_FD_BASE 10000
#define MAX_FAKE_PIPES 64
static struct {
  int read_fd;
  int write_fd;
  int flags;
  int used;
} fake_pipes[MAX_FAKE_PIPES];
static int next_fake_fd = FAKE_FD_BASE;

int pipe2(int pipefd[2], int flags) {
  for (int i = 0; i < MAX_FAKE_PIPES; i++) {
    if (!fake_pipes[i].used) {
      fake_pipes[i].used = 1;
      fake_pipes[i].read_fd = next_fake_fd++;
      fake_pipes[i].write_fd = next_fake_fd++;
      fake_pipes[i].flags = flags;
      pipefd[0] = fake_pipes[i].read_fd;
      pipefd[1] = fake_pipes[i].write_fd;
      return 0;
    }
  }
  errno = EMFILE;
  return -1;
}

int pipe(int pipefd[2]) { return pipe2(pipefd, 0); }

static int fake_pipe_index(int fd, int *is_write) {
  for (int i = 0; i < MAX_FAKE_PIPES; i++) {
    if (!fake_pipes[i].used) continue;
    if (fake_pipes[i].read_fd == fd) { *is_write = 0; return i; }
    if (fake_pipes[i].write_fd == fd) { *is_write = 1; return i; }
  }
  return -1;
}

/* --- stdio 指定 --- */
struct stdio_spec {
  const char *mode; /* inherit / pipe / null / file */
  const char *path;
  int append;
  int fake_peer_fd; /* pipe の場合、親側の仮 fd */
  int nonblock;
};

static int do_spawn(const char *path, char *const argv[],
                    char *const envp[], const char *cwd, int exec,
                    int search_path, struct stdio_spec stdio[3],
                    pid_t *out_pid) {
  if (!__avfs_spawn_available()) return ENOSYS;
  struct buf b = {0};
  buf_str(&b, "{\"path\":");
  buf_json_string(&b, path);
  buf_str(&b, ",\"argv\":[");
  if (argv) {
    for (int i = 0; argv[i]; i++) {
      if (i) buf_str(&b, ",");
      buf_json_string(&b, argv[i]);
    }
  }
  buf_str(&b, "],\"env\":");
  char *const *env = envp ? envp : environ;
  if (env) {
    buf_str(&b, "{");
    int first = 1;
    for (int i = 0; env[i]; i++) {
      const char *eq = strchr(env[i], '=');
      if (!eq) continue;
      if (!first) buf_str(&b, ",");
      first = 0;
      char *key = strndup(env[i], eq - env[i]);
      buf_json_string(&b, key ? key : "");
      free(key);
      buf_str(&b, ":");
      buf_json_string(&b, eq + 1);
    }
    buf_str(&b, "}");
  } else {
    buf_str(&b, "null");
  }
  buf_str(&b, ",\"cwd\":");
  if (cwd) buf_json_string(&b, cwd);
  else buf_str(&b, "null");
  buf_str(&b, exec ? ",\"exec\":true" : ",\"exec\":false");
  buf_str(&b, search_path ? ",\"searchPath\":true" : ",\"searchPath\":false");
  const char *names[3] = {"stdin", "stdout", "stderr"};
  for (int i = 0; i < 3; i++) {
    buf_str(&b, ",\"");
    buf_str(&b, names[i]);
    buf_str(&b, "\":{\"mode\":");
    buf_json_string(&b, stdio[i].mode);
    if (stdio[i].path) {
      buf_str(&b, ",\"path\":");
      buf_json_string(&b, stdio[i].path);
    }
    if (stdio[i].append) buf_str(&b, ",\"append\":true");
    buf_str(&b, "}");
  }
  buf_str(&b, "}");
  if (b.error) { free(b.data); return b.error; }
  int result[4] = {-1, -1, -1, -1};
  int e = __avfs_spawn(b.data, (int)b.len, result);
  free(b.data);
  if (e != 0) return e;
  if (out_pid) *out_pid = result[0];
  /* pipe の実 fd を親側の仮 fd 番号へ移す */
  for (int i = 0; i < 3; i++) {
    int real_fd = result[1 + i];
    if (real_fd < 0) continue;
    if (stdio[i].fake_peer_fd > 0) {
      __avfs_fd_renumber(real_fd, stdio[i].fake_peer_fd);
      if (stdio[i].nonblock) {
        /* WASI fdflags NONBLOCK = 4 */
        __avfs_fd_fdstat_set_flags(stdio[i].fake_peer_fd, 4);
      }
    }
  }
  return 0;
}

/* --- posix_spawn --- */
int posix_spawn_file_actions_init(posix_spawn_file_actions_t *actions) {
  actions->actions = NULL;
  actions->count = 0;
  actions->capacity = 0;
  return 0;
}

int posix_spawn_file_actions_destroy(posix_spawn_file_actions_t *actions) {
  for (int i = 0; i < actions->count; i++) free(actions->actions[i].path);
  free(actions->actions);
  actions->actions = NULL;
  actions->count = actions->capacity = 0;
  return 0;
}

static int add_action(posix_spawn_file_actions_t *actions, int type, int fd,
                      int newfd, const char *path, int oflags, mode_t mode) {
  if (actions->count >= actions->capacity) {
    int cap = actions->capacity ? actions->capacity * 2 : 8;
    avfs_spawn_file_action_t *next =
        realloc(actions->actions, cap * sizeof(*next));
    if (!next) return ENOMEM;
    actions->actions = next;
    actions->capacity = cap;
  }
  avfs_spawn_file_action_t *a = &actions->actions[actions->count++];
  a->type = type;
  a->fd = fd;
  a->newfd = newfd;
  a->oflags = oflags;
  a->mode = mode;
  a->path = path ? strdup(path) : NULL;
  if (path && !a->path) return ENOMEM;
  return 0;
}

int posix_spawn_file_actions_addopen(posix_spawn_file_actions_t *actions,
                                     int fd, const char *path, int oflags,
                                     mode_t mode) {
  return add_action(actions, 0, fd, -1, path, oflags, mode);
}

int posix_spawn_file_actions_addclose(posix_spawn_file_actions_t *actions,
                                      int fd) {
  return add_action(actions, 1, fd, -1, NULL, 0, 0);
}

int posix_spawn_file_actions_adddup2(posix_spawn_file_actions_t *actions,
                                     int fd, int newfd) {
  return add_action(actions, 2, fd, newfd, NULL, 0, 0);
}

int posix_spawn_file_actions_addchdir(posix_spawn_file_actions_t *actions,
                                      const char *path) {
  return add_action(actions, 3, -1, -1, path, 0, 0);
}

int posix_spawnattr_init(posix_spawnattr_t *attr) {
  memset(attr, 0, sizeof(*attr));
  return 0;
}

int posix_spawnattr_destroy(posix_spawnattr_t *attr) {
  (void)attr;
  return 0;
}

int posix_spawnattr_setflags(posix_spawnattr_t *attr, short flags) {
  attr->flags = flags;
  return 0;
}

int posix_spawnattr_getflags(const posix_spawnattr_t *attr, short *flags) {
  *flags = attr->flags;
  return 0;
}

static int spawn_common(pid_t *pid, const char *path,
                        const posix_spawn_file_actions_t *file_actions,
                        const posix_spawnattr_t *attrp, char *const argv[],
                        char *const envp[], int search_path) {
  (void)attrp; /* flags は無視（setsid 等は未対応） */
  struct stdio_spec stdio[3] = {
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
  };
  const char *cwd = NULL;
  if (file_actions) {
    for (int i = 0; i < file_actions->count; i++) {
      const avfs_spawn_file_action_t *a = &file_actions->actions[i];
      if (a->type == 3) { /* chdir */
        cwd = a->path;
      } else if (a->type == 0) { /* open */
        if (a->fd < 0 || a->fd > 2) return ENOSYS;
        stdio[a->fd].mode = "file";
        stdio[a->fd].path = a->path;
        stdio[a->fd].append = (a->oflags & O_APPEND) != 0;
      } else if (a->type == 1) { /* close */
        if (a->fd >= 0 && a->fd <= 2) stdio[a->fd].mode = "null";
        /* 仮 pipe fd の close は無視（接続後に親が閉じる想定） */
      } else if (a->type == 2) { /* dup2 */
        if (a->newfd < 0 || a->newfd > 2) return ENOSYS;
        if (a->fd == a->newfd) continue;
        int is_write = 0;
        int index = fake_pipe_index(a->fd, &is_write);
        if (index < 0) return ENOSYS;
        /* 子 stdin へは読み端、stdout/stderr へは書き端を dup2 する */
        if (a->newfd == 0 && is_write) return EINVAL;
        if (a->newfd != 0 && !is_write) return EINVAL;
        stdio[a->newfd].mode = "pipe";
        stdio[a->newfd].fake_peer_fd = is_write
            ? fake_pipes[index].read_fd
            : fake_pipes[index].write_fd;
        stdio[a->newfd].nonblock =
            (fake_pipes[index].flags & O_NONBLOCK) != 0;
      }
    }
  }
  return do_spawn(path, argv, envp, cwd, 0, search_path, stdio, pid);
}

int posix_spawn(pid_t *pid, const char *path,
                const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp, char *const argv[],
                char *const envp[]) {
  return spawn_common(pid, path, file_actions, attrp, argv, envp, 0);
}

int posix_spawnp(pid_t *pid, const char *file,
                 const posix_spawn_file_actions_t *file_actions,
                 const posix_spawnattr_t *attrp, char *const argv[],
                 char *const envp[]) {
  return spawn_common(pid, file, file_actions, attrp, argv, envp, 1);
}

/* --- wait / kill --- */
pid_t waitpid(pid_t pid, int *status, int options) {
  int result_pid = 0;
  int result_status = 0;
  int e = __avfs_wait(pid, options & 1, &result_status, &result_pid);
  if (e != 0) { errno = e; return -1; }
  if (result_pid == 0) return 0; /* WNOHANG */
  if (status) *status = result_status;
  return result_pid;
}

pid_t wait(int *status) { return waitpid(-1, status, 0); }

int kill(pid_t pid, int sig) {
  int e = __avfs_kill(pid, sig);
  if (e != 0) { errno = e; return -1; }
  return 0;
}

/* --- exec 系（子起動＋終了待ち＋自終了の近似） --- */
int execve(const char *path, char *const argv[], char *const envp[]) {
  struct stdio_spec stdio[3] = {
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
  };
  pid_t pid = -1;
  int e = do_spawn(path, argv, envp, NULL, 1, 0, stdio, &pid);
  if (e != 0) { errno = e; return -1; }
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) _Exit(127);
  if ((status & 0x7f) != 0) _Exit(128 + (status & 0x7f));
  _Exit((status >> 8) & 0xff);
}

int execv(const char *path, char *const argv[]) {
  return execve(path, argv, environ);
}

int execvp(const char *file, char *const argv[]) {
  struct stdio_spec stdio[3] = {
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
      {"inherit", NULL, 0, -1, 0},
  };
  pid_t pid = -1;
  int e = do_spawn(file, argv, environ, NULL, 1, 1, stdio, &pid);
  if (e != 0) { errno = e; return -1; }
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) _Exit(127);
  if ((status & 0x7f) != 0) _Exit(128 + (status & 0x7f));
  _Exit((status >> 8) & 0xff);
}

static int execl_common(const char *path, const char *arg, va_list ap,
                        int search_path) {
  int count = 0;
  va_list copy;
  va_copy(copy, ap);
  for (const char *a = arg; a; a = va_arg(copy, const char *)) count++;
  va_end(copy);
  char **argv = malloc((count + 1) * sizeof(char *));
  if (!argv) { errno = ENOMEM; return -1; }
  int i = 0;
  for (const char *a = arg; a; a = va_arg(ap, const char *)) {
    argv[i++] = (char *)a;
  }
  argv[i] = NULL;
  int rc = search_path ? execvp(path, argv) : execv(path, argv);
  free(argv);
  return rc;
}

int execl(const char *path, const char *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  int rc = execl_common(path, arg, ap, 0);
  va_end(ap);
  return rc;
}

int execlp(const char *file, const char *arg, ...) {
  va_list ap;
  va_start(ap, arg);
  int rc = execl_common(file, arg, ap, 1);
  va_end(ap);
  return rc;
}

/* --- system / popen（シェルなし、空白分割のみ） --- */
static char **split_command(const char *command, int *out_count) {
  char *copy = strdup(command);
  if (!copy) return NULL;
  int count = 0;
  int capacity = 8;
  char **argv = malloc(capacity * sizeof(char *));
  if (!argv) { free(copy); return NULL; }
  char *save = NULL;
  for (char *token = strtok_r(copy, " \t\n", &save); token;
       token = strtok_r(NULL, " \t\n", &save)) {
    if (count + 1 >= capacity) {
      capacity *= 2;
      char **next = realloc(argv, capacity * sizeof(char *));
      if (!next) { free(argv); free(copy); return NULL; }
      argv = next;
    }
    argv[count++] = token;
  }
  argv[count] = NULL;
  *out_count = count;
  /* copy は argv の実体なので解放しない（プロセス寿命で十分小さい） */
  return argv;
}

int system(const char *command) {
  if (!command) return __avfs_spawn_available() ? 1 : 0;
  int count = 0;
  char **argv = split_command(command, &count);
  if (!argv || count == 0) { free(argv); errno = EINVAL; return -1; }
  pid_t pid = -1;
  int e = posix_spawnp(&pid, argv[0], NULL, NULL, argv, environ);
  free(argv);
  if (e != 0) { errno = e; return -1; }
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return -1;
  return status;
}

#define MAX_POPEN 16
static struct { FILE *stream; pid_t pid; } popen_table[MAX_POPEN];

FILE *popen(const char *command, const char *type) {
  int count = 0;
  char **argv = split_command(command, &count);
  if (!argv || count == 0) { free(argv); errno = EINVAL; return NULL; }
  int pipefd[2];
  if (pipe(pipefd) < 0) { free(argv); return NULL; }
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  int reading = type[0] == 'r';
  if (reading) {
    posix_spawn_file_actions_adddup2(&actions, pipefd[1], 1);
    posix_spawn_file_actions_addclose(&actions, pipefd[0]);
  } else {
    posix_spawn_file_actions_adddup2(&actions, pipefd[0], 0);
    posix_spawn_file_actions_addclose(&actions, pipefd[1]);
  }
  pid_t pid = -1;
  int e = posix_spawnp(&pid, argv[0], &actions, NULL, argv, environ);
  posix_spawn_file_actions_destroy(&actions);
  free(argv);
  if (e != 0) { errno = e; return NULL; }
  FILE *stream = fdopen(reading ? pipefd[0] : pipefd[1], type);
  if (!stream) return NULL;
  for (int i = 0; i < MAX_POPEN; i++) {
    if (!popen_table[i].stream) {
      popen_table[i].stream = stream;
      popen_table[i].pid = pid;
      break;
    }
  }
  return stream;
}

int pclose(FILE *stream) {
  pid_t pid = -1;
  for (int i = 0; i < MAX_POPEN; i++) {
    if (popen_table[i].stream == stream) {
      pid = popen_table[i].pid;
      popen_table[i].stream = NULL;
      break;
    }
  }
  fclose(stream);
  if (pid < 0) { errno = EINVAL; return -1; }
  int status = 0;
  if (waitpid(pid, &status, 0) < 0) return -1;
  return status;
}
