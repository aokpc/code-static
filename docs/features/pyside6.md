# PySide6（本家 Qt、任意有効化）

本家 PySide6（Qt 6.12.1）がそのまま動くが、既定では無効。
明示的に有効化した場合だけ、import した時点で取得・読み込みが走る。
ウィンドウは表示タブへ出る。日本語表示も可能（範囲は「制限」参照）。

## 使い方

設定 `code-static.runtime.python.pyside6` を `native` にする
（既定は `disabled`。旧 `shim` 値は保存されていても `disabled` へ寄る）。

```json
{ "code-static.runtime.python.pyside6": "native" }
```

あとは普通の PySide6 コードをそのまま実行する。

```python
import sys
from PySide6.QtWidgets import QApplication, QLabel, QPushButton, QVBoxLayout, QWidget

app = QApplication(sys.argv)
win = QWidget()
win.setWindowTitle("こんにちは")
label = QLabel("日本語ラベル")
button = QPushButton("押す")
button.clicked.connect(lambda: label.setText("押されました"))
layout = QVBoxLayout(win)
layout.addWidget(label)
layout.addWidget(button)
win.show()
sys.exit(app.exec())
```

```sh
python gui.py
```

- `disabled` のまま `import PySide6` すると、有効化を促すメッセージを
  標準エラーへ出して `ImportError` で止まる（表示なし実行や
  `importlib` 経由でも同じ）。実行自体は続行する。
- `native` でも、import しない実行では wheel の取得も有効化表示も
  Qt ブリッジ設置も行われず、Worker も再利用される。import した
  実行だけ取得が走り、その実行の後は Worker を再利用しない。
- Jupyter セルからも使える。設定変更はカーネル再起動後に効く。

## code-static での実装方法

- 収録範囲は QtCore / QtGui / QtWidgets のみ。Qml / Quick は対象外で、
  `import PySide6.QtQml` 等は import エラーになるのが正しい挙動。
- 資産は `public/pyside6/6.12.1+pyodide314.0.8.r2/` に分離配置する
  （GPL-3.0-only の分離配布パッケージ）。wheel は 13,392,266 B で
  Cloudflare Pages の 25MiB/ファイル制限内。`manifest.json` の
  SHA-256 をピン留めし、取得時に照合する。対応ソース tarball
  （73,811,272 B）は制限超のため `corresponding-source/` へ
  20MB×4 に分割配置し、結合手順と結合後 SHA-256 を同 README に記載。
  ローダー `pyside6-loader.mjs`、LICENSE、NOTICE.md も同所。
- 読み込みは import トリガー方式: `sys.meta_path` 先頭の finder
  （`src/avfs/display/pyside6-import-gate.js`）が `PySide6` /
  `shiboken6` / `_pyside6_wasm` の最初の `find_spec` を捕捉し、
  ホスト側で取得・照合・展開を完了させてから通常の import へ委譲する。
  同期 import の中で非同期取得を待つ経路は 2 つ:
  - JSPI（`pyodide.ffi.run_sync`）が使える実行（スクリプト / `-c` /
    `-m` / Jupyter 等）は非同期ローダーの Promise を `run_sync` で待つ。
  - JSPI が無い実行（REPL の同期 push、Safari 等）は同期版 API
    （同期 XHR + 純 JS SHA-256 照合）でブロッキング取得する。
    同期版は Cache Storage を使わず HTTP キャッシュに委ねる。
- 描画・入力の経路: 自前プラットフォームプラグイン `avfs` が Wayland
  ワイヤを SAB リング＋pool SAB で表示タブのコンポジタへ直接接続する。
  `app.exec()` は Worker 内の `Atomics.wait` で成立する。
  Qt 用 SAB チャネルは表示有効な実行の spawn 前に発行される。
- 日本語フォントは wheel 同梱（tkinter 本家と同じ Noto Sans CJK JP /
  Mono JP サブセット 4 面、JIS 第一水準核＋補遺）。import 時に
  既定設定されるため、ホスト側のフォント配置や env 設定は不要。
- 型情報: `native` 有効時のみ公式 .pyi（QtCore/QtGui/QtWidgets、
  `stubs.zip` 224,395 B、SHA-256 固定）を遅延取得・検証して実 FS
  `~/.local/avfs-files/pyside6-stubs/`（実体は
  `/home/user/.local/avfs-files/pyside6-stubs/PySide6/`）へ展開し、
  実 path のまま Pyright へ供給する（補完・診断・定義ジャンプが効く）。
  `disabled` では取得も供給もしない。設定切替時は起動中の Pyright が
  自動再起動して反映される。

## 制限

- 取得・有効化に失敗した場合は、その `import PySide6` が
  `ImportError` で止まる（シムへのフォールバックは無い）。
  表示チャネルが無い実行（表示無効設定、設定変更直後の Jupyter 等）も
  理由付き `ImportError` になる。
- `native` ではワークスペース等に置いた同名 `PySide6` より本家
  パッケージが優先される（finder が先に有効化するため）。
- フォントはサブセットのため、サブセット外の文字（第二水準の大半、
  絵文字）は豆腐になる。IME は未対応（tkinter とは別経路の問題だが
  結果は同じく日本語直接入力不可）。
- `QSettings` の IndexedDB 永続化は無効（設定は保存されない）。
- QOpenGL 系・ドラッグ等の asyncify 前提経路は未検証。
- 検証はヘッドレス Chrome（ローカル dist、実 CDN）での日本語表示・
  実クリック・QTimer・close 終了、既定 disabled の import 停止まで。
  Safari 実機は未検証。REPL での実 import のブラウザ QA も未実施
  （同期 XHR 経路は単体・設計レベル）。型スタブの実 FS 展開も
  実機確認は未実施。
