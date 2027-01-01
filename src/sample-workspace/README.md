# サンプルワークスペース

ブラウザ上のみで動くVSCode風IDEです。ワークスペースの内容が
サーバーへ送信されることはありません（gitのclone/push時の
公共CORSプロキシ経由、共同編集、Google Drive同期、プレビュー配信等、
明示的に使う機能を除く）。
詳細な仕様はリポジトリのREADMEを参照してください。

## 初回セットアップ（CLIツール・デモ・機能ドキュメント）

1. 初回起動時に「追加ファイルをダウンロードしています」の通知が出て、
   次の3ファイルが `~/workspace` へ追加されます。
   - `code-static-cli-tools_1.1+debian13_amd64.deb`
   - `code-static-demos-1.1.0.zip`
   - `code-static-feature-docs-1.0.0.zip`
2. まずターミナルでdebを導入します。`unzip` 自体がこのdebに
   入っているため、この順序が必要です。

   ```sh
   dpkg -i ~/workspace/code-static-cli-tools_1.1+debian13_amd64.deb
   ```

   nano / find / tar / zip / unzip / vi / vim / make が使えるように
   なります。deb / zipファイルはエクスプローラで開いても、
   「インストール」「展開」ボタンだけの簡易画面から同じことが
   できます（zipは `<名前>_unzipped` フォルダへ展開されます）。
3. 次にデモを解凍します。一覧と実行方法は `demos/README.md` に
   あります。

   ```sh
   unzip ~/workspace/code-static-demos-1.1.0.zip -d ~/workspace/demos
   ```

4. 機能ドキュメント（tkinter / PySide6 / pygame / cv2_imshow /
   pyserial / ソケット / Wayland表示 / Java GUI / ELF・make /
   Node互換等の使い方・実装方法・制限）も同様に解凍します。
   索引は `feature-docs/README.md` です。

   ```sh
   unzip ~/workspace/code-static-feature-docs-1.0.0.zip -d ~/workspace/feature-docs
   ```

## エディタ・言語

- 左のエクスプローラから `main.c` / `main.py` / `main.js` /
  `main.mjs` / `Main.java` を編集できます。`main.ipynb` は
  Jupyter Notebookで、セルをそのまま実行できます。
  C/C++（clangd）とPython（Pyright）は診断・補完・hover・
  定義ジャンプが効きます。HTML/CSS/JavaScript/TypeScriptも同様です。
  LaTeX（.tex）はハイライトのみです。組版は下記の
  uplatex-wasm .deb を手動導入すると `uplatex` / `dvipdfmx` で
  できます
- 拡張機能タブからOpen VSXの拡張機能をインストールできます
  （.vsixファイルからの手動インストールも可。Web拡張に加えNode拡張も
  動作しますが、大型のNode拡張は動作が重く、実質的には使えません）
- `site/` のサンプルはコマンドパレット
  「code-static: フォルダをプレビュー配信」で `site` を選ぶと
  エディタ横にプレビュー表示され、保存でライブリロードされます。
  既定は別オリジンプレビューでJSも動きます。同一オリジン版
  （設定 `code-static.preview.hostUrl` を空にした場合）は、既定で
  JavaScript実行を拒否し警告を表示します。拒否中は表示も
  プレビュータブ内に限られ、新規タブでは開けません。許可するには設定
  `code-static.preview.sameOrigin.allowScripts` を明示的に
  有効化してください（信頼できる自分のコード専用）

## ターミナル（シェル）

下のターミナル（Ctrl+` で表示切替）で `help` と打つと一覧が出ます。
パイプ・リダイレクト・`&&`/`||`、if/for等の制御構文、コマンド置換、
glob展開に対応します（関数定義・ヒアドキュメントは未対応）。

- C/C++: `clang main.c -o a.out && ./a.out`（scanfの対話入力可。
  生成物はwasmで、ELFは作れません）
- Python: `python main.py` / `python` でREPL。
  `pip install <pkg>` で入れたパッケージは永続化されます
  （pure Python / Pyodide向けwheelのみ）
- Node.js: `node main.js` / `node main.mjs` / `node` でREPL。
  `npm install <pkg>` も使えます（詳細は下の「Node.js」節）
- Java: `javac Main.java && java Main`（OpenJDK 21。
  初回実行時に資産をダウンロードします）
- スクリプト: `bash script.sh [args]` / `sh -c '...'` /
  `echo 'echo hi' | bash`
- Linux ELF実行: `./prog.elf` / `elf <file>` でx86-64 ELF
  （静的/動的リンク）を実行できます（持ち込みELF前提）
- make: 上のdeb導入後に使えます。レシピの `cc` / `gcc` は
  組み込みclang（wasm出力）へ写像されます。`make -j` は
  実質直列実行です
- .deb / apt: `dpkg -i <file.deb>` で展開して実行可能。
  `apt install <名前>` は自動取得を試み、失敗時は
  packages.debian.orgへのリンクと手動導入案内を表示します
- uplatex / dvipdfmx（LaTeX組版）: 初期ファイルには含まれません。
  GitHubリポジトリの `deb-wasm-em/examples/uplatex-wasm/` から
  `uplatex-wasm_1.1_wasm-em.deb`（約30MB）を手動でダウンロードし、
  ワークスペースへ持ち込んで（アップロード / ドラッグ＆ドロップ）、
  エクスプローラで開いて「インストール」するか
  `dpkg -i ~/workspace/uplatex-wasm_1.1_wasm-em.deb` を実行して
  ください。導入時に信頼確認（任意JS実行である旨・入手元・
  コマンド名）が出ます。権限モデルは無くaptと同じフル権限で
  動くため、入手元を確認して承認してください。導入後は
  `uplatex main.tex` → `dvipdfmx main.dvi` でPDFが作れます
  （jsarticle / jlreq、hyperref、otf、tikz等の標準パッケージ群＋原ノ味フォント。`\write18` とEPS画像は
  使えません）。削除は `dpkg -r uplatex-wasm`。
  不足パッケージ（import / mdframed / pdfpages等）は追加
  パッケージ `deb-wasm-em/examples/uplatex-wasm-texmf-extra/` の
  .debを本体の後に導入してください（信頼確認なし）
- git: `git init && git add . && git commit -m init`。
  SCMビューでもステージ・コミット・diff確認ができます。
  clone/pushは公共CORSプロキシ経由。
  `git merge` で競合した場合は競合マーカーが入るので、
  編集して `git add` → `git commit`（または
  `git merge --continue`）で解消できます。
  中止は `git merge --abort` です
- その他: `which <名前>` でコマンドの解決先表示、alias・
  `~/.bashrc`・履歴（`~/.bash_history`）対応

## Node.js

ブラウザ内で動く独自のNode.js互換実装です（実Node.jsそのものでは
ありません）。純JSのスクリプトとパッケージが対象で、互換範囲には
天井があります。未対応APIは理由付きエラーになります。

- 実行: `node main.js hello world`（`process.argv` で引数を受け取れます）
- ワンライナー: `node -e "console.log(6 * 7)"`
- REPL: `node` で対話実行（変数を保持、`.exit` で終了）
- ESM: `node main.mjs` のほか、`package.json` に `"type": "module"`
  と書けば `.js` もESMとして実行されます。top-level await、
  `import.meta` に対応。TypeScript（.ts等）も変換して実行できます
  （型検査はしません）
- npm: `npm install lodash` で `node_modules` へ配置され、
  `require('lodash')` と `import _ from 'lodash'` の両方で使えます。
  `npm install`（package.jsonから再現）/ `npm list` /
  `npm uninstall <pkg>` / `npm run <script>` も可
- http: `app.listen(3000)` のようなサーバはプレビュー用URL
  （ターミナルに表示）でブラウザから表示できます。
  `net` / `dgram` はlocalhost同士の通信に使えます
  （外部接続・DNSはありません）
- child_process / worker_threads も使えます
- 未対応: dns / tls等のネットワーク系、ネイティブアドオン
  （`.node`）、installスクリプトの実行

## Python ctypes example

`ctypes-example/` に、Cで書いた関数をPythonから呼び出すサンプルが
あります。ターミナルで:

```sh
cd ctypes-example
clang -shared foo.c -o foo.so
python main.py
```

`clang -shared` はEmscripten互換のサイドモジュール（.so形式のwasm）を
生成し、Python（Pyodide）の `ctypes.CDLL` で読み込めます。
ただしPythonと同一メモリ空間で動くため、C側のバグはPython全体を
落とします。

## GUI実行（表示タブ）

Python / Java / C / ELF のGUIプログラムは、Wayland仮想ディスプレイ
（表示タブ、既定640×400）の中へ表示されます。解像度は設定
`code-static.runtime.display.width` / `height` で変更でき、
表示タブ左下の拡大/縮小・フィットボタンは解像度そのものを変えます。
タブはウィンドウが開いたときに自動で立ち上がり、閉じても
プログラムは止まりません（新規ウィンドウを開くと再表示されます）。
canvasをクリックしている間はキー・マウスがプログラム側へ行くので、
タブ操作はタブバーをクリックしてから行ってください。
GL描画は未対応です。表示自体を止めたい場合は設定
`code-static.runtime.display.enabled` を無効にしてください。

- tkinter: 本家Tcl/Tk 9.0.5（日本語フォント同梱、初回のみ約9.6MB取得）。
  IME・絵文字は未対応です
- PySide6: 既定で無効で、importすると有効化を促すメッセージを
  出して止まります。設定
  `code-static.runtime.python.pyside6=native` で本家
  PySide6 6.12.1（QtCore/QtGui/QtWidgetsのみ）を有効化できます。
  読み込みはimportした時点で初めて行われます（初回のみ約13.4MB取得）。
  native有効時は補完・診断も効きます
- pygame: Pyodide公式pygame-ce 2.5.7（初回のみ約1.5MB取得）。
  表示・イベント・キー・マウスは表示タブへ配線されます。
  音声・OpenGL・fullscreenは未対応、日本語フォント同梱なし
- 画像表示: `from cv2_imshow import imshow, waitKey` で動きます
  （pip不要）。画像処理は `pip install opencv-python` を入れて
  `import cv2` で実OpenCVを使います。実cv2導入済みなら
  `import cv2_imshow` で `cv2.imshow` / `cv2.waitKey` 等も
  自動で使えるようになります
- シリアル通信: pyserial互換シムが使えます（pip不要）。
  `serial.Serial('webserial', 9600, timeout=1)` のopen時に
  通知ボタンからポートを選択します（Chrome / Edgeのみ）。
  `serial_for_url('loop://')` はループバック、
  `serial_for_url('arduinosim://')` はArduinoエミュレータの
  Serialと通信します。実シリアル機器は未検証です
- Java: `java Main` の通常実行で、AWT/Swingウィンドウが
  表示タブへ出ます（専用コマンドはありません）。
  Ctrl+Cで強制終了できます。コンソールだけのプログラムを
  headlessで実行したい場合は `DISPLAY= java Main` としてください
- C: guestスタブ（`/usr/share/avfs-guest/wayland-client.c`）を
  一緒にリンクしたWaylandクライアントが `./a.out` で表示されます
- ELF: Wayland / X11クライアントのx86-64 ELFが
  `./prog.elf` で表示されます（X11は最小対応のため
  本格的なXクライアントは未検証）

## localhostソケット（TCP/UDP）

プロセス同士がTCP/UDPで通信できます（アドレスは127.0.0.1のみ。
外部接続・DNSはありません）。Node.jsは `net` / `dgram`、
Pythonは `socket`、Cはguestスタブ
（`/usr/share/avfs-guest/socket.c` を一緒にリンク）、
ELFは通常のAF_INETソケットが使えます。
同時ソケットは1プロセス8個までです。

## フォルダ

- フォルダを開く: Ctrl+K Ctrl+O、またはエクスプローラ右クリック
  「code-static: フォルダを開く」でChromeの実フォルダを
  `/mnt/<名前>` にマウントして直接編集できます（Chrome/Edgeのみ）
- フォルダのアップロード: エクスプローラでフォルダを右クリック→
  「code-static: フォルダをアップロード」で中身をコピーできます
- ワークスペースは `~/workspace`（`/home/user/workspace`、
  `/workspace` は互換用リンク）で、OPFS（不可時はIndexedDB）に
  永続化されます（リロードしても残ります）。
  複数タブで開いても同じワークスペースを共有します

## Google Drive連携

ワークスペース内の `gdrive` フォルダ（`workspace/gdrive`）だけを
Google Driveと同期できます。`gdrive` 外のファイルは同期されません。
接続だけではアップロードされません（明示保存が既定です）。

- 接続: 左下のアカウントメニュー「Google Driveにサインイン」、
  またはコマンドパレット「code-static: Google Driveに接続」。
  接続は約1時間有効で、期限切れ後は再接続が必要です
- 同期先: Drive内に専用フォルダ `code-static` が作られ、
  `workspace/gdrive` 配下と同期されます（Drive側フォルダ名は設定
  `code-static.drive.folderName` で変更可）。
  アクセス範囲はこの専用フォルダと、Pickerで選んだファイルだけです
- 保存・同期: ソース管理ビューの大きなボタン「同期」で実行します
  （Drive側の更新取り込みも含む双方向）。
  自動保存したい場合は設定 `code-static.drive.autoSave` を
  有効にしてください（既定は無効）
- 競合: 両側で変更されたファイルは、重ならない変更なら自動マージされ、
  重なる変更だけが「競合」に残ります。クリックすると
  マージエディタが開くので、内容を確定して保存し、再度同期してください
- 除外: `workspace/gdrive/.gdignore`（.gitignore互換）に
  同期したくないものを書いてください。`.git` / `node_modules` /
  `__pycache__` は常時除外です。空フォルダは同期されません
- 取り込み: 「code-static: Google Driveからファイルを取り込み」
  で、PickerからDrive上の既存ファイルを個別に選んで
  `workspace/gdrive` へコピーできます
- 変更履歴: エクスプローラ下部の「Google Drive 変更履歴」に、
  開いているファイルの過去の版が出ます。差分表示・復元・
  別名コピーができます
- 対象外: Googleドキュメント等のGoogleネイティブ形式は
  読み書きしません

## Dropbox連携

Dropboxアカウント全体を `workspace/dropbox` へ同期できます
（対象は固定）。アカウント全体なのは、他アカウントから共有された
フォルダも編集できるようにするためです。Dropboxアプリ名は
`code-static`で、App keyは埋め込み済みのため設定は不要です。
code-staticはDropbox, Inc.と提携・推奨関係にありません。

- 接続: 左下のアカウントメニュー「Dropboxにサインイン」、または
  コマンドパレット「code-static: Dropboxに接続」。接続中は
  Dropboxアカウント名が表示されます
- 初回連携時、Dropboxルート直下のフォルダとファイルは全て
  `workspace/dropbox/.dbignore` へ除外として書かれます。初期状態では
  `.dbignore` 以外何も同期されません。同期したい項目は
  `.dbignore` の行を消してください。後からDropbox側に増えた
  ルート直下項目も、検出時に `.dbignore` へ追記して除外し
  通知します
- 保存・同期: 明示保存が既定です。ソース管理ビューの「同期」
  ボタンで双方向同期します。自動保存は設定
  `code-static.dropbox.autoSave`
- 競合・変更履歴・除外はGoogle Drive連携と同じです。
  `.git` / `node_modules` / `__pycache__` は常時除外です

## Arduino（ATmega328P / Uno・Nano）

- 左端のArduinoアイコンから、ボード選択・新規スケッチ（setup/loopのみ、
  Unoのみの空の `diagram.json` 付き）・新規example（公式/ライブラリ、
  同様に `diagram.json` 付き）・コンパイル・書き込み・
  シリアルモニタ/プロッタへ進めます
- シェルでも `arduino compile <sketch.ino>` /
  `arduino upload <sketch.ino>` / `arduino monitor [baud]` /
  `arduino new [名前]` が使えます
- .inoはC++として診断・補完・定義ジャンプが効きます。
  書き込みはWebSerial対応ブラウザ（Chrome/Edgeデスクトップ）のみ
- `blink/` にBlinkスケッチと回路定義（`diagram.json`）があります。
  「エミュレーターで実行」またはシェルの
  `arduino emulate blink/blink.ino` で、LED点滅とシリアル出力を
  エミュレーター上で確認できます。`diagram.json` を開くと
  部品・配線を編集できるエディターが開きます

## 共同編集

コマンドパレット「code-static: 共同編集を開始 / 参加」でルーム名を
指定すると、ワークスペースを相手とリアルタイム同期できます
（チャット・参加者表示・共有ターミナル付き、招待リンク共有可）。
ルーム名を知る者は誰でも読み書きできるため、秘密情報を含む
フォルダは共有しないでください。

## 困ったとき

- 表示が壊れた・古い資産を掴んだ疑い: コマンドパレット
  「code-static: キャッシュを全て削除して再読み込み」
  （ワークスペース等のデータは消えません）
- オフラインで使う準備・取得済み確認: コマンドパレット
  「code-static: オフライン起動用キャッシュを一括ダウンロード」
  （実行前にカテゴリ別の取得済み/未取得と容量を表示します）
- IDE自体が起動しない: 復旧ページ `recovery.html` から
  データを項目ごとに消去できます
- 状態確認: 「code-static: デバッグ情報を表示」
- メモリ節約のため、大型Workerはアイドル10分で自動停止します
  （設定 `code-static.memory.idleShutdownMinutes`、0で無効。
  次回利用時に再初期化され、Pythonのimport済みモジュールは失われます）
- Cファイルを開いた直後やPython初回読み込み時にCPUが数秒
  高くなるのは、wasmのコンパイルが原因です（異常ではありません）

## 初回ダウンロードについて

ツールチェーンは使うときに遅延ダウンロードされ、以後は
Service Workerキャッシュでオフラインでも使えます（目安）:

- clang: 約30MB / Pyodide: 約6MB / avr-gcc（Arduino）: 約17MB〜
- clangd（C/C++補完・診断）: 約17MB / Pyright（Python補完・診断）: 約3MB
- tkinter: 約9.6MB / PySide6（有効化時）: 約13.4MB / Java: 約66.5MB

まとめて先に取得したい場合は、コマンドパレット
「code-static: オフライン起動用キャッシュを一括ダウンロード」で
アプリ本体と全ツールチェーン等（合計400MB前後）を一括取得
できます。取得済みの分は再取得しません。pip / npm / aptの新規
インストールやgit・Drive・Dropbox・共同編集はオフラインでは
使えません。

## キーバインド

- Ctrl+` ターミナル表示切替 / Ctrl+Alt+T 新しいシェル
- Ctrl+K Ctrl+O フォルダを開く / Ctrl+K Ctrl+Shift+O 前回のフォルダを再度開く
- Ctrl+Alt+V フォルダをプレビュー配信
- Ctrl+Alt+C clangd再起動 / Ctrl+Alt+P Pyright再起動

## リンク

- このIDEのソース: [aokpc/code-static](https://github.com/aokpc/code-static)
  （プレビューホスト: [aokpc/code-static-prev-host](https://github.com/aokpc/code-static-prev-host)）

使用している主なライブラリ・ツール:

- エディタ・FS: [monaco-vscode-api](https://github.com/CodinGame/monaco-vscode-api) /
  [ZenFS](https://zenfs.dev/core) / [Open VSX](https://open-vsx.org/)
- C/C++: [YoWASP clang](https://yowasp.org/) /
  [clangd-wasm](https://github.com/decompme/clangd-wasm-core)
- Python: [Pyodide](https://github.com/pyodide/pyodide) /
  [basedpyright](https://github.com/detachhead/basedpyright)
- git: [isomorphic-git](https://isomorphic-git.org/)
- Linux ELF実行: blink（x86-64エミュレーション）
- Arduino: [avr-gcc-wasm](https://github.com/horang-corp/avr-gcc-wasm) /
  [avr8js](https://github.com/wokwi/avr8js) /
  [ArduinoCore-avr](https://github.com/arduino/ArduinoCore-avr)
- 共同編集: [Yjs](https://docs.yjs.dev) /
  [y-webrtc](https://github.com/yjs/y-webrtc)

## スマホ版

スマホ版は2種あり、選んで使えます。ワークスペースは
IDE本体と共有され、互いの画面から移動できます。

- 軽量版 https://code-static.pages.dev/mobile :
  ファイル閲覧・編集（簡易ハイライト付き）・ターミナル・
  実行・表示に絞った高速な別ページ。Drive/Dropboxの
  同期ボタンと競合一覧（ローカル/リモート採用）、.pyを
  開いた時のPyright診断のみ表示も使えます。SAB不可でも
  閲覧・編集保存・同期・診断は使えます
- workbench版 https://code-static.pages.dev/mobile-workbench :
  VSCode workbench自体をスマホ用構成で起動し、拡張機能・
  補完・SCM等IDE本体の全機能が使えます。その分起動と
  メモリは重く、SAB必須です
