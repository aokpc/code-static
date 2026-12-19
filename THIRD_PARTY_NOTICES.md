# Third-party notices

code-static 本体（自作コード・ドキュメント・アイコン等）は MIT ライセンス
（`LICENSE`）です。本ファイルは、同梱する第三者部品と、実行時に CDN 等から
取得する第三者部品の一覧です。これらには各部品のライセンスが適用され、
MIT ライセンスの対象には含まれません。再配布する場合は各ライセンスの
条件（著作権表示の保持、対応ソースの提供等）に従ってください。

本ブランチは旧版（legacy/github-io）です。新版（main）とは同梱資産が
異なります（旧版には blink fork / OpenJDK / Tcl・Tk / PySide6 /
cli-tools deb 等の同一オリジン同梱資産はありません）。

## npm 依存（dist にバンドルされる）

`package-lock.json` の全パッケージ（推移的依存含む）のライセンス内訳は
概ね MIT / Apache-2.0 / ISC / BSD 系 / MPL-2.0 で、著作権表示は
バンドル内の各モジュール冒頭コメント等に保持されます。注意が必要なもの:

| 部品 | ライセンス | 備考 |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 ほか @codingame 系（VSCode 本体・default-extension・日本語パック含む） | MIT | |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 / @zenfs/streams / memium / utilium | LGPL-3.0-or-later | 仮想 FS。バンドルに組み込まれる。ソースは https://github.com/zen-fs で入手可能。LGPL の条件により、改変した場合はそのソース開示、利用者が差し替え可能な形での提供等が求められる場合がある |
| jschardet 3.1.4（VSCode 経由の推移的依存） | LGPL-2.1+ | 文字コード判定 |
| dompurify 3.4.17 | MPL-2.0 OR Apache-2.0 | |
| @bjorn3/browser_wasi_shim 0.4.2 | MIT OR Apache-2.0 | WASI 実行 |
| memfs 4.80.1 | Apache-2.0 | Node 互換 fs |
| isomorphic-git 1.45.10 / buffer 6.0.3 | MIT | |
| yjs 13.6 / y-webrtc 10.3 | MIT | |
| acorn 8.15 / semver 7.8 / events 3.3 / path-browserify 1.0 | MIT / ISC | |
| esbuild-wasm 0.28.2 | MIT | wasm 本体は Go 製 esbuild（MIT） |
| Vite 8.3 / TypeScript 7（dev のみ、dist 非同梱） | MIT / Apache-2.0 | lightningcss（MPL-2.0）は Vite の推移的依存でビルド時のみ |

## 同一オリジン同梱アセット（public/ 配下）

| 資産 | ライセンス | 表示・ソース |
|---|---|---|
| coi-serviceworker 方式（`public/coi-serviceworker.js`） | MIT（方式の参照元 https://github.com/gzuidhof/coi-serviceworker 。実装は自作で PWA キャッシュ等を含む） | ファイル冒頭に出所を明記 |
| アイコン（`public/icon.svg`、`public/icons/`） | 自作（MIT、外部素材なし） | |

## ソース内に含まれる第三者由来コード・データ

| 対象 | ライセンス | 備考 |
|---|---|---|
| Arduino examples | LGPL-2.1+（ArduinoCore-avr）/ 各ライブラリのライセンス | 各 example 冒頭のライセンス表記を保持 |
| terminfo（xterm / xterm-256color） | ncurses ライセンス（MIT/X11 系） | ncurses-base 由来 |

## 実行時に CDN 等から取得する部品（dist 非同梱）

取得先で配布される成果物をそのまま実行するもので、本リポジトリは
再配布していない（Service Worker キャッシュは利用者ブラウザ内のみ）。

| 資産 | ライセンス | 取得先 |
|---|---|---|
| YoWASP clang 22.0.0-git20695-13（clang/clang++、sysroot ヘッダ） | Apache-2.0 WITH LLVM-exception 等（wasi-libc 等の部品は各ライセンス） | jsDelivr |
| Pyodide 314.0.8（Python、pip 等の公式パッケージ） | MPL-2.0（CPython 本体は PSF） | jsDelivr |
| @decompme/clangd-wasm-core-small 23.1.5 | Apache-2.0 WITH LLVM-exception（ラッパーは MIT） | unpkg |
| browser-basedpyright / basedpyright 1.40.2（typeshed 含む） | MIT | jsDelivr |
| @specy/x86 7.0.0（Linux ELF 実行、blink） | ISC | jsDelivr |
| @horang-corp/avr-gcc-wasm 0.2.0（avr-gcc / binutils） | GPL-3.0 | jsDelivr |
| Arduino core / avr-libc / Wire / SPI / Servo / LiquidCrystal / examples | LGPL-2.1+ / BSD 系等 | jsDelivr（GitHub）/ downloads.arduino.cc |
| xz-decompress 0.2.3 / fzstd 0.1.1 | MIT | jsDelivr |
| pdfjs-dist 6.5.438（pdf.js） | Apache-2.0 | jsDelivr |
| @wokwi/elements 1.9.2 | MIT | jsDelivr |
| avr8js 0.21.1 | MIT | jsDelivr |
| Open VSX の拡張機能 | 各拡張のライセンス | open-vsx.org（利用者が選択して導入） |
| npm / PyPI パッケージ（利用者が導入） | 各パッケージのライセンス | registry.npmjs.org / files.pythonhosted.org |
| Debian 等の .deb（apt 経由で利用者が導入） | 各パッケージのライセンス | apt プロキシ経由で公式ミラーから取得 |

## 既知の不足・注意

- LGPL 部品（ZenFS 系・jschardet）について、対応ソースは上流
  リポジトリから入手可能である旨の案内はあるが、本リポジトリ／
  配信サイト内に対応ソース自体は置いていない。厳密な LGPL 遵守
  （差し替え可能性の確保等）を求める場合は追加対応が必要。
