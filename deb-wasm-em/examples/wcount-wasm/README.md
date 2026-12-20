# wcount-wasm（実例・wasm32 / 純 WASI）

`wcount`（wc 風にファイル / stdin の行数・単語数・バイト数を
数える小さいコマンド）を単一 .deb にしたもの。Architecture は
`wasm32`、マニフェスト kind は `wasi`。形式・設計・生成方法は
[../../README.md](../../README.md) の wasm32 節参照。

- ファイル: `wcount-wasm_1.0_wasm32.deb`
  - サイズ: 4,422 バイト
  - SHA-256: `a4cd3d949cdf9343e33348e402920441cd5267c57f0c5f62c4cb6adbe2967a2e`
  - 収録 3 ファイル（wasm 7,560 バイト、マニフェスト、copyright）
- 収録:
  - `/usr/bin/wcount.wasm`（単体 wasm。import は
    `wasi_snapshot_preview1` のみ、export は `_start` / `memory`）
  - コマンド宣言マニフェスト
    `/usr/share/code-static/packages/wcount-wasm.json`
    （`name: wcount`、`kind: wasi`、
    `entry: /usr/bin/wcount.wasm`、`argv0: /usr/bin/wcount`、
    env `WCOUNT_LABEL=wasm32-example`。権限宣言は無い）
  - ライセンス文 `usr/share/doc/wcount-wasm/copyright`（MIT）
- ソース: [`src/wcount.c`](src/wcount.c)。libc を使わず
  preview1 を直接 import する freestanding C（引数・環境変数・
  stdin・相対/絶対パスのファイル読み・終了コードの最小実装）

## 生成

```sh
python3 build.py
# -> wcount-wasm_1.0_wasm32.deb（サイズと SHA-256 を表示）
```

必要なのは python3 と clang のみ（dpkg-deb 不要。.deb は
build.py が ar + tar.gz を直接書く）。コンパイルは
`clang --target=wasm32-wasip1 -O2 -nostdlib -ffreestanding`
で、wasi sysroot は要らない。mtime 固定
（`SOURCE_DATE_EPOCH`、未指定時 0）のため同一入力からは
同一 SHA-256 になる（clang の版が変わると変わり得る）。
生成後はこの README のサイズ・SHA-256 を更新すること。

wasi-sdk / Rust / Go 等で作る場合も、_start を持つ command
モデルで import が `wasi_snapshot_preview1` のみになる形にし、
生成した .wasm を同じレイアウトで固めればよい。

## 導入と使い方

初期ファイルとしての自動配布はしない。GitHub 上のこの
ディレクトリから `wcount-wasm_1.0_wasm32.deb` を手動で
ダウンロードし、IDE のワークスペースへ持ち込んで
（アップロード / ドラッグ＆ドロップ）、エクスプローラで
開いて「インストール」するか、ターミナルで次を実行する:

```sh
dpkg -i ~/workspace/wcount-wasm_1.0_wasm32.deb
```

導入時に信頼確認が出る。WASI 形式は任意 JavaScript では
ないが、権限モデルは無く共有 FS 全体・ネットワーク等の
フル権限で動くため、入手元を確認して承認すること。

導入後は `wcount` がコマンドとして使える:

```sh
wcount file.txt
wcount -l a.txt b.txt
echo hello | wcount
wcount --version   # /usr/bin/wcount 1.0 (wasm32-example)
```

削除は `dpkg -r wcount-wasm`。
