/* async-vfs-runtime: WASI 向け spawn 互換ヘッダ。
 * wasi-libc sysroot には spawn.h / sys/wait.h が無いため、同梱スタブ
 * (spawn.c) と合わせて使う。実体は avfs_spawn WASI 拡張 import 経由で
 * ProcessManager へ委譲される（子は別 Worker で実行される）。
 * 使い方: このヘッダを include パスに置き、spawn.c を一緒に
 * コンパイル・リンクする。再コンパイル＋スタブリンクが前提で、
 * 無改造 wasm バイナリは対象外。
 *
 * 制限:
 * - fork は無い（原理的に不可）。posix_spawn / system / popen /
 *   execve（子起動＋終了待ち＋自終了の近似）で代替する。
 * - file action は addopen（fd 0/1/2 のみ）/ addclose（0/1/2）/
 *   adddup2（pipe() の端を 0/1/2 へ）/ addchdir に対応。
 * - attr の flags は無視される（setsid・シグナルマスク等）。
 * - system / popen はシェルを介さない単純な空白分割のみ
 *   （クォート・パイプ・リダイレクトは未対応）。
 */
#ifndef _AVFS_SPAWN_H
#define _AVFS_SPAWN_H

#include <sys/types.h>
#include <stdio.h>

/* wasi-libc の signal.h は _WASI_EMULATED_SIGNAL 無しでは使えないため、
 * sigset_t は最小定義を持つ（attr の sigmask 等は無視される）。 */
#ifndef _AVFS_SIGSET_T
#define _AVFS_SIGSET_T
typedef struct { unsigned long __bits[2]; } avfs_sigset_t;
#endif

#ifdef __cplusplus
extern "C" {
#endif

typedef struct avfs_spawn_file_action {
  int type; /* 0=open 1=close 2=dup2 3=chdir */
  int fd;
  int newfd;
  int oflags;
  mode_t mode;
  char *path;
} avfs_spawn_file_action_t;

typedef struct {
  avfs_spawn_file_action_t *actions;
  int count;
  int capacity;
} posix_spawn_file_actions_t;

typedef struct {
  short flags;
  pid_t pgroup;
  avfs_sigset_t sigmask;
  avfs_sigset_t sigdefault;
} posix_spawnattr_t;

#define POSIX_SPAWN_RESETIDS 0x01
#define POSIX_SPAWN_SETPGROUP 0x02
#define POSIX_SPAWN_SETSIGDEF 0x04
#define POSIX_SPAWN_SETSIGMASK 0x08
#define POSIX_SPAWN_SETSCHEDPARAM 0x10
#define POSIX_SPAWN_SETSCHEDULER 0x20
#define POSIX_SPAWN_USEVFORK 0x40
#define POSIX_SPAWN_SETSID 0x80

int posix_spawn(pid_t *pid, const char *path,
                const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp,
                char *const argv[], char *const envp[]);
int posix_spawnp(pid_t *pid, const char *file,
                 const posix_spawn_file_actions_t *file_actions,
                 const posix_spawnattr_t *attrp,
                 char *const argv[], char *const envp[]);

int posix_spawn_file_actions_init(posix_spawn_file_actions_t *actions);
int posix_spawn_file_actions_destroy(posix_spawn_file_actions_t *actions);
int posix_spawn_file_actions_addopen(posix_spawn_file_actions_t *actions,
                                     int fd, const char *path,
                                     int oflags, mode_t mode);
int posix_spawn_file_actions_addclose(posix_spawn_file_actions_t *actions,
                                      int fd);
int posix_spawn_file_actions_adddup2(posix_spawn_file_actions_t *actions,
                                     int fd, int newfd);
int posix_spawn_file_actions_addchdir(posix_spawn_file_actions_t *actions,
                                      const char *path);

int posix_spawnattr_init(posix_spawnattr_t *attr);
int posix_spawnattr_destroy(posix_spawnattr_t *attr);
int posix_spawnattr_setflags(posix_spawnattr_t *attr, short flags);
int posix_spawnattr_getflags(const posix_spawnattr_t *attr, short *flags);

/* 以下は wasi-libc に宣言が無い、または実体が無いものの宣言。
 * 実装は spawn.c。 */
pid_t waitpid(pid_t pid, int *status, int options);
pid_t wait(int *status);
int kill(pid_t pid, int sig);
pid_t getpid(void);
int pipe(int pipefd[2]);
int pipe2(int pipefd[2], int flags);
int execve(const char *path, char *const argv[], char *const envp[]);
int execv(const char *path, char *const argv[]);
int execvp(const char *file, char *const argv[]);
int execl(const char *path, const char *arg, ...);
int execlp(const char *file, const char *arg, ...);
int system(const char *command);
FILE *popen(const char *command, const char *type);
int pclose(FILE *stream);

/* avfs_spawn 拡張が使えるか（1=可）。 */
int avfs_spawn_available(void);

#ifdef __cplusplus
}
#endif

#endif
