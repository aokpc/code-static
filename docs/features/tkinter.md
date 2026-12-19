# tkinter（本家 Tcl/Tk）

Python の `tkinter` は自前シムではなく、本家 Tcl/Tk 9.0.5 がそのまま動く。
ウィンドウは表示タブへ出る。日本語表示も可能（フォントの範囲は「制限」参照）。

## 使い方

特別な設定やインストールは不要。普通の Python スクリプトとして実行する。

```python
import tkinter as tk
from tkinter import ttk

root = tk.Tk()
root.title("こんにちは")
label = ttk.Label(root, text="日本語ラベル")
label.pack(padx=16, pady=8)
ttk.Button(root, text="押す",
           command=lambda: label.config(text="押されました")).pack(pady=8)
root.mainloop()
```

```sh
python gui.py
```

- 設定キー: なし。旧設定 `code-static.runtime.python.tkinter`
  （shim/native 切替）は自前シム撤去に伴い廃止された。保存済みの値が
  残っていても無視されるだけで、壊れることはない。
- 初回実行時のみ、後述の資産（合計約 9.58MB）の取得が入るため、
  ウィンドウが出るまで少し待つ。2 回目以降はキャッシュが効く。
- Jupyter セルからも同じ経路で使える。
- ウィンドウを閉じる（タイトルバーの ×）と `mainloop()` が戻り、
  プロセスは正常終了する。

## code-static での実装方法

- 本体は Pyodide（CPython の wasm ビルド）上の `_tkinter` 拡張モジュールで、
  Tcl/Tk 9.0.5 を Xft + fontconfig 付きでビルドしたもの。Xft により
  アンチエイリアス付きの日本語描画ができる。
- 資産は同一オリジンの `public/tkinter/` に同梱し、表示有効な Python
  実行時に遅延取得して SHA-256 照合してから配置する:
  - `_tkinter.cpython-314-wasm32-emscripten.so`（4,537,442 B）
  - `tk-assets.zip`（5,053,077 B）— Tcl/Tk ライブラリ一式と
    `fonts/`（Noto Sans CJK JP / Mono JP のサブセット 4 面、
    `fonts.conf`、OFL ライセンス）
  - 合計約 9.58MB。各ファイルとも Cloudflare Pages の
    25MiB/ファイル制限内。
- 日本語フォントは JIS 第一水準核＋補遺 5,003 点のサブセット。
  実行時 env として `DISPLAY` / `TCL_LIBRARY` / `TK_LIBRARY` に加え
  `FONTCONFIG_FILE=/tkassets/fonts/fonts.conf` と `LANG`（既定 ja）を渡す。
- 描画・入力の経路: Python Worker 内の Tk が X11 クライアントとして
  振る舞い、X11 プロトコルを SAB（SharedArrayBuffer）チャネル経由で
  ホスト側へ中継し、XWayland 的シム（X11→Wayland 変換）を介して
  表示タブのコンポジタへ描く。キー・マウス入力は逆経路で戻る。
  チャネルは spawn 前にプール（4 本）から発行される
  （`src/avfs/display/{x11-bridge,x11-pump,tkinter-mode}.js` と
  display-tab 側の組み立て）。
- Worker の再利用: Tcl interp と X 接続が残るため、tkinter を実際に
  import した Worker は warm pool へ戻さず破棄する。判定は終了時の
  `sys.modules` に `tkinter` / `tkinter.*` / `_tkinter` があるかどうか
  （`src/avfs/display/python-reuse.js`）。資産配置・ブリッジ設置だけの
  GUI 不使用実行は Worker を再利用するので、通常の Python 実行が
  毎回冷起動になることはない。tkinter を使った実行の次回 Python 起動は
  Worker 再生成ぶん遅くなる。
- ICU（libicu）は同梱していない。Tk の ICU 連携コマンド
  （`tk::startOfCluster` など）は `tk-assets.zip` 内の `tk.tcl` で
  Tcl フォールバックへ差し替えてあるため、Backspace 等の編集キーは
  書記素クラスタ単位ではなく文字単位で動く。

## 制限

- IME 未対応。日本語の直接入力はできない（英数字入力は可能）。
  絵文字も未対応。
- フォントはサブセットのため、JIS 第一水準核＋補遺 5,003 点の外の文字
  （第二水準の大半など）は豆腐（□）になる。
- serif 系フォント指定は sans へ寄せられる（明朝体は出ない）。
- 資産の取得・SHA-256 照合に失敗した場合、フォールバックは無く
  `import tkinter` 自体が失敗する（警告は出る）。実行自体は続行する。
- 表示チャネルが無い実行（表示無効設定など）ではウィンドウは出ない。
- GL 描画・GLX/DRI3 は未対応（X11 シム全般の制限）。
- 検証はヘッドレス Chrome（ローカル dist、実 CDN）での日本語描画・
  実クリック・Entry 入力・close 終了まで。Safari 実機での tkinter
  単体の確認は未実施（Safari のメモリ・冷起動まわりは別途修正・確認済み
  だが、tkinter の描画・操作そのものの実機確認ではない）。
