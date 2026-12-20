# Third-party notices

code-static 本体（自作コード・ドキュメント・アイコン等）は MIT ライセンス
（`LICENSE`）です。本ファイルは、同梱する第三者部品と、実行時に CDN 等から
取得する第三者部品の一覧です。これらには各部品のライセンスが適用され、
MIT ライセンスの対象には含まれません。再配布する場合は各ライセンスの
条件（著作権表示の保持、対応ソースの提供等）に従ってください。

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
| isomorphic-git 1.45.10 / buffer 6.0.3 | MIT | |
| yjs 13.6 / y-webrtc 10.3 | MIT | |
| acorn 8.15 / semver 7.8 | MIT / ISC | |
| esbuild-wasm 0.28.2 | MIT | wasm 本体は Go 製 esbuild（MIT） |
| Vite 8.3.5 / TypeScript 7（dev のみ、dist 非同梱） | MIT / Apache-2.0 | lightningcss（MPL-2.0）は Vite の推移的依存でビルド時のみ |

## 同一オリジン同梱アセット（public/ 配下）

| 資産 | ライセンス | 表示・ソース |
|---|---|---|
| blink fork（`public/blink-fork/`、ELF 実行） | ISC | `public/blink-fork/LICENSE.md` に著作権表示 |
| 同梱 glibc 5 点（libc/libm/libstdc++/libgcc_s/ld-linux、`public/blink-fork/assets/linux/`） | LGPL-2.1+（glibc）/ GPL-3.0 + GCC Runtime Library Exception（libgcc/libstdc++） | 同ディレクトリに `glibc-copyright.txt` / `GCC-copyright.txt` / `LGPL-2.1.txt` / `GPL-3.0.txt` / `NOTICE.md` を同梱。対応ソースは Debian 等の glibc/GCC ソースパッケージから入手可能だが、本リポジトリ内には置いていない |
| OpenJDK 21 Zero（`public/openjdk21/`、Java 実行） | GPL-2.0-only WITH Classpath-exception-2.0 AND MIT AND Bitstream-Vera（DejaVu フォント含む） | `public/openjdk21/README.md` に出所とソース入手先（openjdk/jdk21u、emscripten-forge recipes）、`public/openjdk21/licenses/` にライセンス文。JRE 内 `legal/` にも各部品表示あり。対応ソース自体は同梱していない |
| Tcl/Tk 9.0.5 + tkinter 標準ライブラリ（`public/tkinter/`） | Tcl/Tk ライセンス（BSD 形式）/ PSF（Python 標準ライブラリ部分） | tk-assets.zip 内に Tcl/Tk スクリプトと tkinter 本家コードを含む |
| Noto Sans CJK JP / Noto Sans Mono CJK JP サブセット（tkinter 資産・PySide6 wheel 内） | SIL Open Font License 1.1 | `fonts/LICENSE-OFL.txt`（zip 内）/ wheel 内 `PySide6/fonts/LICENSE-OFL.txt` に全文。フォント名の Reserved Font Name 条件に注意 |
| PySide6 6.12.1 + Qt 6.12.1（`public/pyside6/`、任意有効化・分離配布） | GPL-3.0-only（Qt for WebAssembly は商用または GPLv3 のみのため GPLv3 を選択。LGPL ではない） | 同ディレクトリに `LICENSE` 全文と `NOTICE.md`（著作権表示・第三者部品一覧）、`corresponding-source/` に対応ソース（分割 tar.xz）を同所配置済み。IDE 本体とは別モジュールとして遅延ロードされ、既定では無効 |
| code-static-cli-tools deb（`public/cli-tools/`、Debian 13 由来） | 各パッケージのライセンス（nano/tar/make/findutils 等 GPL 系、vim 系、zip/unzip、libncurses/libtinfo/libpcre2/libselinux/libacl/libbz2 等） | deb 内 `usr/share/doc/<パッケージ>/copyright` に各 copyright を保持。出所は `public/cli-tools/README.md`。GPL 部品の対応ソースは Debian ソースパッケージから入手可能だが、本リポジトリ内には置いていない |
| uplatex-wasm deb（`deb-wasm-em/examples/uplatex-wasm/`、GitHubから手動ダウンロード。pages.dev配信・初期ファイル配布には含めない） | euptex / ptexenc / jsclasses / platex base / Adobe CMap: BSD-3-Clause、dvipdfmx: GPL-2、kpathsea: LGPL-2.1-or-later、原ノ味フォント: SIL OFL 1.1、libpng / zlib / libpaper / libmd5: 各条文、Emscripten ランタイム: MIT / UIUC、musl libc: MIT、texmf-dist（TeX Live 2023、tier1＋標準パッケージ群）: 各パッケージ条文、jlreq / pxjahyper / pxrubrica / pxbase: BSD-3-Clause、Latin Modern: GUST Font License | deb 内 `usr/share/doc/uplatex-wasm/copyright` と `licenses/` に条文一式を同梱。出所・生成方法は `deb-wasm-em/README.md`。GPL/LGPL 部品（dvipdfmx / kpathsea）の対応ソースは TeX Live 2023 ソース（branch2023）から入手可能だが、本リポジトリ内には置いていない |
| demos zip（`public/demos/`） | 自作（MIT）。同梱 ELF バイナリ（elf-tcp 等）は自作 C ソースからのビルドで、ソースも同梱 | |
| feature-docs zip / avfs-files zip | 自作（MIT）。ただし avfs-files zip 内の pygame 型スタブ（`python-shim/pygame-stubs/pygame/*.pyi`）は pygame-ce 公式スタブで LGPL-2.1+ | seed README・サンプル・shim・guest スタブ等。pygame 型スタブは同版 2.5.7 公式 wheel 収録分をそのまま同梱（colordict/sysfont の最小スタブのみ自作） |
| coi-serviceworker 方式（`public/coi-serviceworker.js`） | MIT（方式の参照元 https://github.com/gzuidhof/coi-serviceworker 。実装は自作で PWA キャッシュ等を含む） | ファイル冒頭に出所を明記 |
| アイコン（`public/icon.svg`、`public/icons/`） | 自作（MIT、外部素材なし） | `scripts/generate-icons.py` で生成 |

## ソース内に含まれる第三者由来コード・データ

| 対象 | ライセンス | 備考 |
|---|---|---|
| Arduino examples（`src/arduino/arduino-examples.ts`） | LGPL-2.1+（ArduinoCore-avr）/ 各ライブラリのライセンス | 各 example 冒頭のライセンス表記を保持 |
| terminfo（xterm / xterm-256color、`src/avfs/vfs/rootfs-basics.js`） | ncurses ライセンス（MIT/X11 系） | ncurses-base 由来 |
| pyserial 互換 shim（`src/avfs/display/python-shim/serial/`） | 自作（MIT）。API 互換のためモジュール構成・定数名等は pyserial（BSD-3-Clause）に倣う | |

## 実行時に CDN 等から取得する部品（dist 非同梱）

取得先で配布される成果物をそのまま実行するもので、本リポジトリは
再配布していない（Service Worker キャッシュは利用者ブラウザ内のみ）。

| 資産 | ライセンス | 取得先 |
|---|---|---|
| YoWASP clang 22.0.0-git20695-13（clang/clang++、sysroot ヘッダ） | Apache-2.0 WITH LLVM-exception 等（wasi-libc 等の部品は各ライセンス） | jsDelivr |
| Pyodide 314.0.8（Python、pip、pygame-ce 2.5.7 等の公式パッケージ） | MPL-2.0（CPython 本体は PSF、pygame-ce は LGPL-2.1+） | jsDelivr |
| @decompme/clangd-wasm-core-small 23.1.5 | Apache-2.0 WITH LLVM-exception（ラッパーは MIT） | unpkg |
| browser-basedpyright / basedpyright 1.40.2（typeshed 含む） | MIT | jsDelivr |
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

- GPL/LGPL 部品（同梱 glibc、OpenJDK、cli-tools deb 内 GPL 部品、
  uplatex-wasm deb 内 dvipdfmx / kpathsea、ZenFS 等の LGPL npm
  依存）について、対応ソースは上流
  （Debian ソースパッケージ、OpenJDK、TeX Live、ZenFS リポジトリ等）から
  入手可能である旨の案内はあるが、本リポジトリ／配信サイト内に
  対応ソース自体は置いていない（PySide6 のみ対応ソースを同所配置）。
  厳密な GPL/LGPL 遵守（対応ソースの同所提供、差し替え可能性の確保）
  を求める場合は追加対応が必要。
- PySide6/Qt は LGPL ではなく GPL-3.0-only での配布である
  （Qt for WebAssembly の条件による）。有効化して使う利用者の
  アプリケーションにも GPLv3 の条件が及ぶ場合がある。
