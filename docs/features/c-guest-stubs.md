# C guest スタブ

wasi-libc sysroot に無い API（termios / socket / spawn /
Wayland / EGL 等）を一緒にコンパイル・リンクする最小
スタブで補う。移植ではなく WASI 拡張 import で接続する。
再コンパイル + スタブリンクが前提で、無改造 wasm
バイナリは対象外。

## 使い方

ヘッダは `/usr/include/`、ソースは `/usr/share/avfs-guest/`
に実ファイルとして置かれている。必要な `.c` を一緒に
コンパイルするだけでよい（既定 include パス入り）。

```sh
# termios（raw 入力）
clang main.c /usr/share/avfs-guest/termios.c -o main.wasm
# socket（localhost TCP/UDP）
clang main.c /usr/share/avfs-guest/socket.c -o main.wasm
# Wayland GUI
clang main.c /usr/share/avfs-guest/wayland-client.c -o main.wasm
./main.wasm
```

```c
#include "socket.h"   /* socket はこの形で include する */
#include <termios.h>
#include "wayland-client.h"
```

スタブは全 13 件（`src/avfs/guest/` が原本）:

| ファイル | 内容 | 提供 path |
|---|---|---|
| `termios.h` / `termios.c` | tcgetattr / tcsetattr / cfsetspeed / ioctl（TIOCGWINSZ 等） | `/usr/include/termios.h` |
| `spawn.h` / `spawn.c` | posix_spawn / system / popen / pipe 仮 fd | `/usr/include/spawn.h` |
| `sys/wait.h` | waitpid 等の宣言（実体は spawn.c） | `/usr/include/sys/wait.h` |
| `wayland-client.h` / `.c` | Wayland クライアント最小 API（typed wrapper + wl_proxy 汎用） | `/usr/include/wayland-client.h` |
| `wayland-egl.h` | wl_egl_window 最小スタブ | `/usr/include/wayland-egl.h` |
| `egl.h` / `egl.c` | EGL 最小スタブ（wl_shm ソフトウェア描画へ接続） | `/usr/include/EGL/egl.h` |
| `gl.h` | glClear 相当のみ | `/usr/include/GLES2/gl2.h` |
| `socket.h` / `socket.c` | socket / bind / listen / connect / sendto / recvfrom 等 | `/usr/include/socket.h` |

各 `.c` とヘッダのコピーは `/usr/share/avfs-guest/` にも
置かれる（提供 path の正は `GUEST_STUB_FILES`）。

## code-static での実装方法

- 実体は avfs-files zip で実 FS の管理ディレクトリ
  `~/.local/avfs-files/guest/` へ展開され、デーモンが
  rootfs 上層の実ファイル（`/usr/include/...` と
  `/usr/share/avfs-guest/...`、実体は `~/.local/rootfs/usr/`
  配下）へコピーして配置する。仮想 path ではないため
  定義ジャンプで実ファイルが開く。
- コピー済みハッシュを `guest-copies.json` に記録し、
  管理側更新時は未変更コピーだけ更新する（利用者・apt の
  変更は上書きしない）。配置はデーモン init 時・zip 展開
  完了後の依頼・sysroot マウント時の 3 経路で試行。
- clangd へも guest ヘッダを実 FS（`/usr/include/...`）から
  読んで実 path のまま供給し、既定フラグへ `-I/usr/include`
  を追加する（コンパイル時の `-internal-isystem /usr/include`
  と一致。診断・定義ジャンプが効く）。
- 各スタブの実体は WASI 拡張 import 経由でホストへ接続:
  termios は `avfs_tty`（ホスト側 termios 状態）、socket は
  `avfs_net`（SAB localhost TCP/UDP 中核、
  [localhost-socket.md](localhost-socket.md)）、spawn は
  `avfs_spawn`（ProcessManager へ委譲、子は別 Worker）、
  Wayland / EGL は `avfs_display`（SAB リング輸送層、
  ワイヤはコンポジタ核と互換）。
- termios の tty 性は stdin / stdout / stderr ごとに独立に
  判定する（`src/shell/stdio-tty.js`）。stdout をファイルへ
  リダイレクトしても stdin がターミナルなら raw 入力切替
  （キー逐次配送）は成立する。

## 制限

- socket は `#include "socket.h"` 前提（sysroot の
  `sys/socket.h` だけでは socket / bind 等の宣言・実体が
  無い）。`getaddrinfo` は未提供で名前解決は無い
  （`"localhost"` は `inet_aton` では引けない。アドレスは
  127.0.0.1 / 0.0.0.0 のみ、AF_INET6 は `EAFNOSUPPORT`）。
  同時ソケットはプロセスあたり 8 個。TCP bind の
  `EADDRINUSE` は listen 時に出る。定数・型は wasi-libc
  sysroot の値（Linux 値と異なる）を使うため数値を
  直書きしない。
- Wayland は最小 API で、対応インターフェースは
  ヘッダの extern 範囲のみ（未知のものは NULL + errno の
  明示エラー）。wl_shm pool は fd + mmap の代わりに
  `avfs_shm_create_pool()` で作る。fd は無く
  `wl_display_get_fd` は -1（poll 連携は
  `wl_display_prepare_read` + `avfs_display_poll` +
  `read_events`）。listener 登録は bind 直後（イベント
  配送前）に行う前提で、登録が遅れると初期イベントを
  取りこぼす。listener の二重登録は -1 になる。
- EGL / GL はソフトウェア描画バッファへの接続のみで、
  GL 描画は `glClear` 相当だけ。それ以外の GL 描画は対象外。
- spawn に fork は無い（原理的に不可）。`posix_spawn` /
  `system` / `popen` / `execve`（子起動 + 終了待ち +
  自終了の近似）で代替する。file action は addopen /
  addclose（fd 0/1/2 のみ）/ adddup2 / addchdir のみで、
  attr の flags は無視される。`system` / `popen` は
  シェルを介さない単純な空白分割のみ（クォート・パイプ・
  リダイレクト未対応）。
- リダイレクトした stdout は guest libc の全バッファリング
  対象のため、ready 表示等は `fflush` するか stderr へ
  出す必要がある（raw 入力自体は上記のとおり成立する）。
- スタブのコピーを削除しても次回起動・sysroot マウント時に
  再配置される（管理ファイル扱い）。管理ディレクトリ側を
  直接編集した場合、overlay 反映は sysroot マウント時に
  読むため再読込はデーモン再起動（リロード）後になる。
