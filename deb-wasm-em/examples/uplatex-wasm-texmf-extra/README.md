# uplatex-wasm-texmf-extra（追加 texmf パッケージ）

uplatex-wasm 本体（[../uplatex-wasm](../uplatex-wasm)）への
追加 LaTeX パッケージを、コマンドを含まないファイル展開のみの
.deb として配るもの。不足パッケージの追加は本体へ取り込まず、
この追加パッケージへ累積して版を上げる方針
（[../../README.md](../../README.md) の「追加 texmf パッケージ」
参照）。

- ファイル: `uplatex-wasm-texmf-extra_1.0_all.deb`
  - サイズ: 82,924 バイト（81.0 KiB）
  - SHA-256: `24be026895333c854dc2e886c715d82ea1406e1d6f3ba4fe72c874e0d08e65ab`
  - 収録 46 ファイル、展開後 486,305 バイト
  - Architecture: `all`、Depends: `uplatex-wasm`
- 生成: リポジトリの `scripts/build-uplatex-texmf-extra-deb.py`
  （取得元は作業用成果物で、リポジトリには含まれない。
  スクリプト冒頭参照）
- 収録（v1.0）: import、mdframed、pdfpages と依存閉包
  （zref、eso-pic、pdflscape、count1to、pax。needspace /
  kvoptions / xparse / etoolbox / xcolor / graphicx 等は本体に
  既存）。本体 `color.sty` が読み込むのに本体に無い
  `mathcolor.ltx` も補う
- 配置先: `/usr/local/share/texmf`（TEXMFLOCAL）配下に
  TDS 形式、`ls-R` 同梱。本体 texmf と所有ファイルが
  重ならないため、本体の更新で消えず、この追加側の削除でも
  本体は壊れない

## 導入

本体 uplatex-wasm を先に導入してから、この .deb を
GitHub 上のこのディレクトリから手動でダウンロードし、
ワークスペースへ持ち込んで「インストール」するか、
ターミナルで次を実行する:

```sh
dpkg -i ~/workspace/uplatex-wasm-texmf-extra_1.0_all.deb
```

wasm・グルー JS・マニフェストを含まないため信頼確認は出ない。
本体が無い状態で入れると依存不足の警告が出る（自動取得は
しない）。

削除は `dpkg -r uplatex-wasm-texmf-extra`。本体は残る。

## 制限

- pdfpages（`\includepdf`）と graphicx の PDF 取り込みは、
  PDF と同名の `.xbb`（extractbb 出力）が同フォルダに必要。
  `\write18` 無効で extractbb も収録していないため、`.xbb` は
  事前に用意すること（BoundingBox / HiResBoundingBox /
  PDFBox / Pages 行を持つテキストファイル）
- TEXMFLOCAL は本体 texmf より先に検索されるため、同名
  ファイルは追加側が優先される
