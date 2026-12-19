# code-static 追加実装機能ドキュメント

ブラウザ内IDE「code-static」に追加実装した機能ごとに、使い方・
実装方法・制限をまとめた文書集です。各文書は
「使い方 / code-staticでの実装方法 / 制限」の3節構成です。

この文書集は初回起動時に `~/workspace` へ追加される
`browser-ide-feature-docs-1.0.0.zip` として配布されます。
展開方法（CLIツールdeb導入後）:

```sh
unzip ~/workspace/browser-ide-feature-docs-1.0.0.zip -d ~/workspace/feature-docs
```

## 一覧

### Python GUI・表示

- [tkinter.md](tkinter.md) — 本家 Tcl/Tk 9.0.5（日本語フォント同梱）
- [pyside6.md](pyside6.md) — 本家 PySide6 / Qt 6.12.1（任意有効化、
  importトリガー読み込み）
- [pygame-ce.md](pygame-ce.md) — pygame-ce 2.5.7（表示タブ配線）
- [cv2-imshow.md](cv2-imshow.md) — cv2_imshow と実OpenCVの関係

### 通信・デバイス

- [pyserial.md](pyserial.md) — pyserial互換シム（WebSerial /
  `loop://` / `arduinosim://`）
- [localhost-socket.md](localhost-socket.md) — SAB localhost
  TCP/UDP（Node / Python / C / ELF共通）

### 表示・実行基盤

- [wayland-display.md](wayland-display.md) — Wayland仮想
  ディスプレイ（表示タブ、解像度・zoom/fit）
- [java-gui.md](java-gui.md) — Java AWT/Swing（Worker化）
- [elf-and-make.md](elf-and-make.md) — x86-64 ELF実行と
  makeレシピ実行
- [threading.md](threading.md) — Python threading協調実行・
  QThread・worker_threads
- [node-compat.md](node-compat.md) — 独自Node.js互換実装
- [c-guest-stubs.md](c-guest-stubs.md) — C guestスタブ
  （termios / socket.h 等、実FS path）

### 配布・性能・連携

- [initial-files.md](initial-files.md) — 初回起動時の追加ファイル
  機構と avfs-files zip
- [clangd-cpu-memory.md](clangd-cpu-memory.md) — clangd
  Moduleキャッシュ / `-j=2`、wasmコンパイルバースト、
  アイドル時Worker停止
- [preview-and-drive.md](preview-and-drive.md) — 同一オリジン
  プレビューのJS既定拒否、Google Drive/Dropbox同期対象
  `workspace/gdrive`

## 前提

- 現行版は SharedArrayBuffer（cross-origin isolation）必須です。
  SAB未対応環境では旧版（github.io版）が案内されます。本書は
  現行版（pages.dev版）の実装を対象とします
- 「未検証」と書いた項目は、実機（特にSafari）での確認が
  済んでいないものです。ヘッドレスChromeでの確認済み範囲とは
  区別して書いています
- 数値（資産サイズ等）は配布物にピン留めされた実測値です。
  バージョン更新で変わる場合があります
