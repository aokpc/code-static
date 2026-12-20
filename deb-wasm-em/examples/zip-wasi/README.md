# zip-wasi（実例）

`zip` / `unzip` コマンドの WASI 版。Architecture は **`wasm32`**
（単体 .wasm、マニフェスト `kind: wasi`）で、emscripten グルー形式の
`wasm-em`（[uplatex-wasm](../uplatex-wasm/README.md)）とは区別する。
形式・設計は [../../README.md](../../README.md) 参照。

- ファイル: `zip-wasi_1.0_wasm32.deb`
  - サイズ: 105,052 バイト（102.6 KiB）
  - SHA-256: `2a677826f552e2438cd660505e3f976fbdde1c32686c3b2654e0bfb3034365a6`
  - 収録 8 ファイル、展開後 272,244 バイト
- 生成: リポジトリの `scripts/build-zip-wasi-deb.py`
  （ソースはこのディレクトリの `src/` に含まれるため、
  wasi-sdk の取得以外は自己完結。再現ビルド確認済み:
  同一入力から同一 SHA-256）
- 収録:
  - `/usr/bin/zip`、`/usr/bin/unzip`（同一 wasm バイナリ
    126,015 バイトを両名で配置。argv[0] で振り分ける。
    import は `wasi_snapshot_preview1` のみ）
  - コマンド宣言マニフェスト
    `/usr/share/code-static/packages/zip-wasi.json`
    （`zip` / `unzip` とも `kind: wasi`。権限宣言フィールドは無い）
  - ライセンス文 `usr/share/doc/zip-wasi/copyright` と
    `licenses/`（miniz MIT、wasi-libc MIT / Apache-2.0 WITH
    LLVM-exception、musl MIT）

## 実装

- 言語: C（`src/zip-unzip.c`、自作）。zip コンテナ
  （ローカルヘッダ / セントラルディレクトリ / data descriptor）の
  読み書きと CLI は自作し、deflate / inflate と CRC-32 だけ
  [miniz](https://github.com/richgel999/miniz) 3.1.0（MIT）を
  vendoring して使う（`src/miniz/`、無改変。ただし
  `miniz_export.h` は上流リポジトリに無く通常 CMake が生成する
  ため、静的リンク用の最小定義をこちらで追加。miniz の zip API
  自体は使わない）
- ビルド: wasi-sdk 25.0 の clang で
  `--target=wasm32-wasip1 -O2 -s`。wasi-sdk は
  [GitHub Releases](https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz)
  から取得し SHA-256
  `52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c`
  を照合して `~/.cache/code-static/` に展開・再利用する
  （生成スクリプトが自動で行う。`--wasi-sdk DIR` /
  環境変数 `WASI_SDK` で既存の wasi-sdk も指定可）
- 静的リンクされる wasi-libc / musl / compiler-rt のライセンス文は
  `licenses/` に置き、.deb 内 `usr/share/doc/zip-wasi/licenses/`
  にも同梱する

```sh
python3 scripts/build-zip-wasi-deb.py
# -> deb-wasm-em/examples/zip-wasi/zip-wasi_1.0_wasm32.deb
node deb-wasm-em/examples/zip-wasi/test/test.mjs
# Node WASI で .deb 内の wasm を直接実行する単体検証（37 件）
```

## 仕様

相対パスはシェルのカレントディレクトリ基準で解決する。
IDE の WASI runtime は cwd と `/` を preopen し `PWD` 環境変数で
cwd を渡すが、wasi-libc の初期 cwd は `/` のままなので、
起動時に `PWD`（絶対パスの場合）へ `chdir` して合わせる。
`PWD` が無い・移動できない場合は無視し、絶対パスは従来通り動く。

### zip

```
zip [-r] [-q] [-y] [-0..-9] archive[.zip] file...
```

- ディレクトリは既定で再帰的に格納する（`-r` は互換のため
  受け付けるだけ）。空ディレクトリもディレクトリエントリとして
  格納する
- 圧縮レベル `-0`（無圧縮）〜`-9`、既定 `-6`（deflate）
- 既存アーカイブは更新（追加・差し替え）ではなく**作り直して
  上書き**する。一時ファイル `archive.zip.tmp` に書いてから
  rename するため、失敗時に既存アーカイブを壊さない。
  アーカイブ自身が入力に含まれていれば除外する
- アーカイブ名に拡張子が無ければ `.zip` を補う（Info-ZIP 互換）
- シンボリックリンクは辿らず**リンク自体を格納**する
  （Info-ZIP の `-y` 相当が既定。`-y` は受け付けるだけ）。
  リンク切れでも格納できる
- エントリ名は入力パスから作る。先頭 `/`・`.`・畳み切れない
  `..` は落とす（アーカイブ内に `..` を含む名前を作らない）。
  `zip a.zip .` では中身が直下に入る。名前が重複する場合は
  書き込み前にエラーで止める
- 名前は UTF-8 フラグ付きで格納し、Unix 権限ビットと
  更新日時（DOS 形式）も保存する
- `zip - file...` で stdout へ、`zip archive.zip -` で stdin を
  エントリ `-` として格納できる

### unzip

```
unzip [-l] [-t] [-o|-n] [-q] [-p] archive[.zip] [entry...] [-d dir]
```

- `-d dir` で展開先指定（無ければカレント）。`-l` 一覧、
  `-t` CRC 検証のみ、`-p` 標準出力へ展開。エントリ引数は
  fnmatch パターンで絞り込める
- 上書きは**既定で上書き**（非対話のため確認しない）。
  `-n` で上書き禁止（既存はスキップ）、`-o` は明示的上書き
- パストラバーサル対策は archive ボタン展開（extractZip /
  safeEntryPath）と同じ基準: バックスラッシュを `/` に寄せ、
  `..`・絶対パス・ドライブレターを含むエントリが 1 件でもあれば
  **何も書かずに全体を拒否**する。上限も同じ
  5000 ファイル / 展開後合計 256MiB（宣言サイズと実展開量の
  両方で判定）
- 展開先配下の祖先にシンボリックリンクがある場合はその
  エントリを拒否する（リンク経由で展開先外へ書かない）。
  既存ファイルがシンボリックリンクならリンク自体を消してから
  書く。アーカイブ内のシンボリックリンクは最後に張り、
  リンク先が絶対パス・展開先外を指すものは張らずに
  リンク先文字列を内容とする通常ファイルとして書く
  （archive ボタン展開と同じ扱い）
- Unix 権限ビットと更新日時を復元する（取得できない場合は
  既定のまま）。CRC 不一致・壊れたエントリは出力を消して
  エラーにし、残りは続行する
- `unzip -` で stdin からアーカイブを読む（メモリに読み込む）

### 終了コード

0 成功、1 エラー（一部失敗・スキップ含む）、2 使用法エラー。

## 制限

- ZIP64 は読み取りのみ（EOCD64 / ZIP64 extra 対応）。
  書き込みは 1 ファイル 4GiB 未満・65535 件まで
- 暗号化エントリ、deflate 以外の圧縮方式、マルチディスクは
  未対応（該当エントリはエラー）
- 既存アーカイブへの追加・更新・削除（Info-ZIP の通常動作）は
  無い。常に作り直す
- 展開時は圧縮データをエントリ単位でメモリに読み込む
  （上限 256MiB の範囲内）。圧縮側はストリーミング
- メッセージは英語のみ（単体 WASI コマンドのため IDE の
  i18n には乗らない）
- stdout へのバイナリ出力（`zip -` / `unzip -p`）自体は正しい
  （単体テストでファイル出力とのバイト一致と `unzip -l -` の
  stdin 読み取りを確認済み）。ただし IDE シェルのパイプは
  テキスト前提の経路のため、`zip -r - dir | unzip -l -` のような
  バイナリパイプは IDE 上では壊れて使えない。アーカイブは
  ファイル経由で受け渡すこと。リダイレクトでもバイナリが
  保たれない場合がある

## 導入

初期ファイルとしての自動配布はしない。GitHub 上のこの
ディレクトリから `zip-wasi_1.0_wasm32.deb` を手動で
ダウンロードし、IDE のワークスペースへ持ち込んで
（アップロード / ドラッグ＆ドロップ）、エクスプローラで
開いて「インストール」するか、ターミナルで次を実行する:

```sh
dpkg -i ~/workspace/zip-wasi_1.0_wasm32.deb
```

導入後は `zip` / `unzip` がコマンドとして使える:

```sh
zip archive.zip file dir/
unzip -l archive.zip
unzip archive.zip -d out
```

削除は `dpkg -r zip-wasi`。
