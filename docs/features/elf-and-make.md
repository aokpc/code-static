# x86-64 ELF 実行と make

持ち込んだ x86-64 Linux ELF をブラウザ内で実行し、Debian の
`make` でレシピ（シェル組み込み・内蔵実行系・rootfs 導入物）を
回す機能。IDE 内 clang は wasm ターゲット専用のため ELF は
生成できず、ELF バイナリの持ち込みが前提になる。

## 使い方

```sh
./prog.elf arg1 arg2     # 実行ビット付き ELF を直接実行
elf prog.elf arg1        # elf コマンドでも同じ
apt install hello        # Debian パッケージを rootfs へ導入
hello                    # 導入物は名前で実行できる
```

- 静的リンク（musl / glibc）と動的リンク glibc の両方に対応。
  動的リンク時は同梱の `ld-linux` / `libc.so.6` 等が使われる。
- argv / 環境変数 / ファイル I/O / 終了コード、`scanf` 等の
  対話 stdin、ncurses 等の TUI（代替画面検出で raw 入力へ
  切替）に対応する。画面サイズは起動時のターミナル寸法を
  `COLUMNS` / `LINES` で渡す。
- AF_INET の localhost TCP/UDP も無改造 ELF から使える
  （AF_INET6 は同一 localhost へ写像）。詳細は
  [localhost-socket.md](localhost-socket.md) を参照。
- GUI ELF は AF_UNIX 経由で Wayland / X11 クライアントとして
  表示タブへ接続できる（X11 は最小シム、GLX / DRI3 未対応）。

### make

```sh
dpkg -i ~/workspace/browser-ide-cli-tools_1.1+debian13_amd64.deb
make            # 既定 CC=cc は clang へ写像されてビルドできる
make clean
```

- `make` は Debian 13 の make 4.4.1-2（依存は libc6 のみで
  同梱 glibc で満たされる）。初回起動時に `~/workspace/` へ
  追加される初期ファイル deb 1.1
  （`browser-ide-cli-tools_1.1+debian13_amd64.deb`、
  nano / find / tar / zip / unzip / vi / vim / make 同梱）を
  `dpkg -i` で導入する。`apt install make` でも入る。
- 変数・パターンルール・`$(shell)`・既定 `CC=cc` での
  C コンパイル・リンク・実行・再実行 no-op・touch 後
  再ビルド・clean が動作確認済み（ヘッドレス Chrome）。

## code-static での実装方法

- ELF は blink（jart/blink の wasm 化、fork 版資産
  `public/blink-fork/`）によるユーザーモードエミュレーション。
  専用 Worker（`src/avfs/workers/elf.worker.js`）で動き、
  同一オリジン資産から遅延ロードされる（初回のみ約 8MB）。
  共有 FS を直接使い、rootfs overlay
  （`~/.local/rootfs` 上層 + 下層基本ファイル）を供給する。
- AF_INET は blink fork の hostnet / hostepoll 拡張から
  SAB localhost ソケット中核へ委譲される
  （[localhost-socket.md](localhost-socket.md)）。
- make のレシピ実行は、ELF ゲストからの fork+exec /
  posix_spawn をホスト側 ProcessManager へ委譲する
  （委譲 spawn）。GNU make は exec 前にゲスト FS で
  `/bin/sh` や PATH 候補（`/usr/bin/cc` 等）の存在を stat
  するため、rootfs overlay 下層
  （`src/avfs/vfs/rootfs-basics.js`）に組み込みコマンドの
  プレースホルダ（shebang のみ・実行ビット付き）を置く:
  `/bin/sh`、`/bin/bash`、
  `/usr/bin/{sh,bash,cc,c++,gcc,g++,clang,clang++,echo,rm,python3,node,...}`。
  apt / dpkg で実物を入れれば上層が優先される。
- 委譲 spawn は、システム bin パス（`/bin`・`/usr/bin`・
  `/usr/local/bin`）の実体が無い場合、basename で組み込み
  実行系・シェル組み込みへ寄せる（execvp の PATH 候補形にも
  対応、`dash` は `sh` へ）。
- `cc` / `c++` / `gcc` / `g++` は `clang` / `clang++` へ
  写像する（シェル外部コマンド、パイプライン段、委譲子の
  いずれでも。make の既定 `CC=cc` / `CXX=g++` 対応）。
- シェルは glibc `system()` 形の `sh -c -- 'cmd'` に対応する。

## 制限

- x86-64 ELF のみ。他アーキテクチャ・32bit は実行できない。
- blink 解釈実行のため速度は実機より大幅に遅い。重い処理は
  数十秒〜分単位かかることがある。
- `make -j` は jobserver 用 mkfifo（mknodat）が未実装のため
  警告が出て実質直列実行になる（結果自体は成功する）。
- レシピ内コマンドはシェル組み込み・内蔵実行系・rootfs
  導入物のみ。`sed` / `awk` 等は `apt install` が必要。
- 対話 stdin は SAB 前提。SAB が無い環境では対話入力不可
  （警告 + EOF）で TUI はキー入力を受けられない。
  実行中リサイズの SIGWINCH 通知は未対応。
- ELF の blocking ソケット待ち中はシグナル割り込み不可。
- ELF uplatex は現行手順では実用不可: 依存 105 パッケージ・
  .deb 計 177.0MB・展開 610.9MiB に加え、Provides 未解決・
  maintainer script 不実行で `.fmt` 等が生成されず起動に
  失敗する。同梱は LaTeX ハイライトのみで、ビルドは不可。
