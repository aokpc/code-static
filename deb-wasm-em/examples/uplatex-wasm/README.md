# uplatex-wasm（実例）

uplatex / dvipdfmx（euptex・dvipdfmx の emscripten wasm ビルド）と
texmf（jsarticle / jlreq＋標準パッケージ群＋原ノ味 2 書体、
TeX Live 2023 由来）を単一 .deb に統合したもの。
Architecture は `wasm-em`。
形式・設計・生成方法は [../../README.md](../../README.md) 参照。

- ファイル: `uplatex-wasm_1.1_wasm-em.deb`
  - サイズ: 30,949,054 バイト（29.52 MiB）
  - SHA-256: `4857c133f02456ed4b96f9ef61b8b2fed123f85d909a54d2b502a06a3341eceb`
  - 収録 2,337 ファイル、展開後 65,276,560 バイト
  - v1.0（tier1 最小構成、19.99 MiB、641 ファイル）から
    texmf を拡張した版。`tex/latex` 配下は 8 → 80 ディレクトリ
- 生成: リポジトリの `scripts/build-uplatex-wasm-deb.py`
  （tier1 バンドル・拡張取得元・wasm 生成物・ライセンス文取得元は
  作業用成果物で、リポジトリには含まれない。スクリプト冒頭と
  [../../README.md](../../README.md) の生成方法参照）
- 収録:
  - `/usr/bin/uplatex.js` ＋ `uplatex.wasm`、
    `/usr/bin/dvipdfmx.js` ＋ `dvipdfmx.wasm`
    （グルー JS ＋ wasm 組。argv0 は拡張子なし）
  - `/usr/share/texlive`・`/usr/share/texmf`・`/var/lib/texmf`
    （texmf 一式、事前生成 `uplatex.fmt` 含む）
  - コマンド宣言マニフェスト
    `/usr/share/code-static/packages/uplatex-wasm.json`
    （権限宣言フィールドは無い。権限モデルなし）
  - ライセンス文 `usr/share/doc/uplatex-wasm/copyright` と
    `licenses/`（原ノ味 OFL 1.1、Adobe CMap BSD-3、
    euptex / ptexenc / jsclasses / platex base / jlreq /
    pxjahyper / pxrubrica / pxbase BSD-3、dvipdfmx GPL-2、
    kpathsea LGPL-2.1-or-later、libmd5、libpng / zlib /
    libpaper、Emscripten、musl、Latin Modern GUST Font License、
    TeX Live 各パッケージ条文）

## 収録クラス・パッケージ（v1.1）

クラス: jsarticle 等 jsclasses、jlreq（横・縦）。
主なパッケージ: amsmath / amssymb / mathtools、graphicx / xcolor、
hyperref＋pxjahyper＋bookmark、otf（deluxe）、tikz（pgf）/
tcolorbox、geometry、booktabs / multirow / makecell /
threeparttable、enumitem、caption / float / here、fancyhdr、
titlesec / tocloft、listings / fancyvrb、siunitx、physics、
cleveref、natbib / cite、ascmac、gentombow、pxrubrica、fancybox、
wrapfig、varwidth、adjustbox、diagbox、framed、appendix、
footmisc、setspace、ragged2e、ulem / soul。
依存閉包（l3kernel / l3packages、etoolbox、kvoptions、
hyperref 依存群、amsfonts フォント、Latin Modern 等）を含む。

フォントの代替・部分収録:

- 日本語フォントは原ノ味 明朝 Regular / ゴシック Medium の
  2 書体のみ。otf deluxe の明朝 Light/Bold は Regular、
  ゴシック Regular/Bold/Heavy は Medium へマップする
  （太字明朝・太字ゴシックも通常ウェイトで組版される）
- jlreq の字取り VF、otf の expert/burasage・JIS2004 用 VF は
  収録しない（該当機能を使うとフォント不足エラーになる）
- Latin Modern type1 は部分収録。不足デザインサイズは近傍
  サイズの pfb をスケールして使う
- T1 エンコーディングを使う場合は `lmodern` を `fontenc` より
  先に読み込むこと（ec フォントは収録していない）

収録していないもの: bxjscls（専用 VF が要るため）、biblatex
（bibtex / biber バックエンドが無いため）、minted
（`\write18` 無効のため）、pgfplots、microtype、beamer、
glossaries 等。不足分は下記の方法で自分で追加できる。

## 不足パッケージの追加方法

配布側で用意した追加分は、追加パッケージ
[../uplatex-wasm-texmf-extra](../uplatex-wasm-texmf-extra)
（import / mdframed / pdfpages 等、ファイル展開のみの .deb）を
本体の後に導入する。今後の不足追加も本体へは取り込まず、
追加パッケージ側へ累積する方針。

自分で足す場合は次のどちらかで行う
（texmf 本体 `/usr/share/texlive` 等は読み取り専用として
扱われるため）:

1. `.tex` と同じフォルダに `.sty` 等を置く（カレント
   ディレクトリは検索対象）
2. `~/texmf`（TEXMFHOME）配下に TDS 形式で置く。
   例: `~/texmf/tex/latex/<パッケージ名>/<名前>.sty`。
   `ls-R` の生成は不要（ディスク検索される）。
   フォントは `~/texmf/fonts/{tfm,vf,type1}/...` に置き、
   dvipdfmx 用マップは文書側で
   `\special{pdf:mapfile <マップファイル名>}` 等で読み込む

どちらも wasm 実行で動作確認済み。`~/texmf` はワークスペース
外（`/home/user/texmf`）のため、エクスプローラではなく
ターミナルで `mkdir -p ~/texmf/tex/latex/...` して配置する。

## 制限

`\write18`（shell_escape）は無効、mktex* 外部実行は無効、
EPS→gs 変換は無効。EPS 画像は取り込めない（PDF / PNG は可）。
bibtex / biber / makeindex 等の外部ツールは収録していない。

## 導入

初期ファイルとしての自動配布はしない。GitHub 上のこの
ディレクトリから `uplatex-wasm_1.1_wasm-em.deb` を手動で
ダウンロードし、IDE のワークスペースへ持ち込んで
（アップロード / ドラッグ＆ドロップ）、エクスプローラで
開いて「インストール」するか、ターミナルで次を実行する:

```sh
dpkg -i ~/workspace/uplatex-wasm_1.1_wasm-em.deb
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
