# uplatex-wasm（実例）

uplatex / dvipdfmx（euptex・dvipdfmx の emscripten wasm ビルド）と
tier1 texmf（jsarticle＋原ノ味 2 書体、TeX Live 2023 由来）を
単一 .deb に統合したもの。Architecture は `wasm-em`。
形式・設計・生成方法は [../../README.md](../../README.md) 参照。

- ファイル: `uplatex-wasm_1.0_wasm-em.deb`
  - サイズ: 20,960,720 バイト（19.99 MiB）
  - SHA-256: `c81cbb55a231c13f40c26351f9135f094622c8878c135ec56965e2f5592fb4f7`
  - 収録 641 ファイル、展開後 30,984,773 バイト
- 生成: リポジトリの `scripts/build-uplatex-wasm-deb.py`
  （tier1 バンドル・wasm 生成物・ライセンス文取得元は作業用
  成果物で、リポジトリには含まれない。スクリプト冒頭と
  [../../README.md](../../README.md) の生成方法参照）
- 収録:
  - `/usr/bin/uplatex.js` ＋ `uplatex.wasm`、
    `/usr/bin/dvipdfmx.js` ＋ `dvipdfmx.wasm`
    （グルー JS ＋ wasm 組。argv0 は拡張子なし）
  - `/usr/share/texlive`（614 ファイル、約 22.3MB）・
    `/usr/share/texmf`・`/var/lib/texmf`
    （texmf 一式、事前生成 `uplatex.fmt` 含む）
  - コマンド宣言マニフェスト
    `/usr/share/code-static/packages/uplatex-wasm.json`
    （権限宣言フィールドは無い。権限モデルなし）
  - ライセンス文 `usr/share/doc/uplatex-wasm/copyright` と
    `licenses/`（原ノ味 OFL 1.1、Adobe CMap BSD-3、
    euptex / ptexenc / jsclasses / platex base BSD-3、
    dvipdfmx GPL-2、kpathsea LGPL-2.1-or-later、libmd5、
    libpng / zlib / libpaper、Emscripten、musl、
    TeX Live 各パッケージ条文）
- 制限: `\write18`（shell_escape）は無効、mktex* 外部実行は
  無効、EPS→gs 変換は無効。EPS 画像は取り込めない
  （PDF / PNG は可）。収録クラス・パッケージは tier1 のみ
  （jsarticle、amsmath、graphics 等。jlreq / hyperref 等は無い）

## 導入

初期ファイルとしての自動配布はしない。GitHub 上のこの
ディレクトリから `uplatex-wasm_1.0_wasm-em.deb` を手動で
ダウンロードし、IDE のワークスペースへ持ち込んで
（アップロード / ドラッグ＆ドロップ）、エクスプローラで
開いて「インストール」するか、ターミナルで次を実行する:

```sh
dpkg -i ~/workspace/uplatex-wasm_1.0_wasm-em.deb
```

導入時に信頼確認（任意 JS 実行である旨・入手元・追加される
コマンド名 `uplatex` / `dvipdfmx`）が出る。権限モデルは無く、
apt と同じフル権限で動くため、入手元を確認して承認すること。

導入後は `uplatex` / `dvipdfmx` がコマンドとして使える:

```sh
uplatex -interaction=nonstopmode main.tex
dvipdfmx main.dvi
```

削除は `dpkg -r uplatex-wasm`。
