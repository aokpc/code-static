# サンプルワークスペース

ブラウザ上のみで動くVSCode風IDEです。サーバには何も送信されません
（gitのclone/push時の公共CORSプロキシ経由、共同編集のシグナリング等を除く）。
詳細な仕様はリポジトリのREADMEを参照してください。

## 初回セットアップ（CLIツール・デモ・機能ドキュメント）

1. 初回起動時に「追加ファイルをダウンロードしています」の通知が出て、
   次の3ファイルが `~/workspace` へ追加されます。
   - `browser-ide-cli-tools_1.1+debian13_amd64.deb`
   - `browser-ide-demos-1.0.0.zip`
   - `browser-ide-feature-docs-1.0.0.zip`
2. まずターミナルでdebを導入します。`unzip` 自体がこのdebに
   入っているため、この順序が必要です。

   ```sh
   dpkg -i ~/workspace/browser-ide-cli-tools_1.1+debian13_amd64.deb
   ```

   nano / find / tar / zip / unzip / vi / vim / make が使えるように
   なります。
3. 次にデモを解凍します。一覧と実行方法は `demos/README.md` に
   あります。

   ```sh
   unzip ~/workspace/browser-ide-demos-1.0.0.zip -d ~/workspace/demos
   ```

4. 機能ドキュメント（tkinter / PySide6 / pygame / cv2_imshow /
   pyserial / ソケット / Wayland表示 / Java GUI / ELF・make /
   Node互換等の使い方・実装方法・制限）も同様に解凍します。
   索引は `feature-docs/README.md` です。

   ```sh
   unzip ~/workspace/browser-ide-feature-docs-1.0.0.zip -d ~/workspace/feature-docs
   ```

## エディタ・言語

- 左のエクスプローラから `main.c` / `main.py` / `main.js` /
  `main.mjs` / `Main.java` を編集できます。`main.ipynb` はJupyter Notebookで、
  開いてセルをそのまま実行できます（ブラウザ内Python）。
  C/C++（clangd）とPython（Pyright）は診断・補完・hover・定義ジャンプが
  効きます。HTML/CSS/JavaScript/TypeScriptも同様です
- 拡張機能タブからOpen VSXのWeb拡張をインストールできます
  （.vsixファイルからの手動インストールも可）
- `site/` のサンプルはコマンドパレット
  「Browser IDE: フォルダをプレビュー配信」で `site` を選ぶと
  エディタ横にプレビュー表示され、保存でライブリロードされます。
  既定は別オリジンプレビューでJSも動きます。同一オリジン版
  （設定 `browser-ide.preview.hostUrl` を空にした場合）は、既定で
  JavaScript実行を拒否し警告を表示します。許可するには設定
  `browser-ide.preview.sameOrigin.allowScripts` を明示的に
  有効化してください（信頼できる自分のコード専用）

## ターミナル（シェル）

下のターミナル（Ctrl+` で表示切替）で `help` と打つと一覧が出ます。

- C/C++: `clang main.c -o a.out && ./a.out`（scanfの対話入力可）
- Python: `python main.py` / `python` でREPL。
  `pip install <pkg>` で入れたパッケージは永続化され、再訪後も
  importできます（pure Python / Pyodide向けwheelのみ）。
  `pip list` / `pip uninstall <pkg>` も可
- Node.js: `node main.js` / `node main.mjs` / `node` でREPL。
  `npm install <pkg>` も使えます（詳細は下の「Node.js」節）
- Java: `javac Main.java && java Main`（OpenJDK 21。
  初回実行時に資産をダウンロードします）
- スクリプト: `bash script.sh [args]` / `sh -c '...'` /
  `echo 'echo hi' | bash`（if/for等の複数行構文は未対応）
- Linux ELF実行: `./prog.elf` / `elf <file>` でx86-64 ELF
  （静的/動的リンク）をOSなしで実行できます（持ち込みELF前提）
- .deb: `dpkg -i <file.deb>` で展開して `/usr/bin` 等から実行可能。
  `apt install <名前>` は自動取得を試み、失敗時は
  packages.debian.orgへのリンクと手動導入案内を表示します
- デモ・機能ドキュメント: 上の「初回セットアップ」の手順で
  解凍してください
- git: `git init && git add . && git commit -m init`。SCMビューでも
  ステージ・コミット・diff確認ができます。clone/pushは公共CORSプロキシ経由
- その他: `which <名前>` でコマンドの解決先表示、alias・パイプ・
  リダイレクト・`~/.bashrc`・履歴（`~/.bash_history`）対応

## Node.js

ブラウザ内で動く独自のNode.js互換実装です（実Node.jsそのものでは
ありません）。純JSのスクリプトとパッケージが対象で、互換範囲には
天井があります。

- 実行: `node main.js hello world`（`process.argv` で引数を受け取れます）
- ワンライナー: `node -e "console.log(6 * 7)"`
- REPL: `node` で対話実行（変数を保持、`.exit` で終了）。
  スクリプト実行中の対話stdin（readline等）も使えます
- ESM: `node main.mjs` のほか、`package.json` に `"type": "module"`
  と書けば `.js` もESMとして実行されます。`import` の相対・bare・
  `node:` 指定子、top-level await、`import.meta` に対応
- npm: `npm install lodash` で `node_modules` へ配置され、
  `require('lodash')` と `import _ from 'lodash'` の両方で使えます。
  `npm install`（package.jsonから再現）/ `npm list` /
  `npm uninstall <pkg>` も可。`package.json` と
  `package-lock.json` が書き出されます
- ファイル書き込みは実行中でもエクスプローラへ反映されます
  （書き込み時同期。削除・リネームも伝播します）
- 未対応: `net` / `http` 等のネットワーク系（http疑似サーバは
  今後対応予定）、ネイティブアドオン（`.node`）、
  installスクリプトの実行（警告のみ表示されます）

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
C++（`clang++ -shared`）や例外・STLも使えます。ただしPythonと
同一メモリ空間で動くため、C側のバグはPython全体を落とします。

## GUI実行（表示タブ）

Python / Java / C / ELF のGUIプログラムは、Wayland仮想ディスプレイ
（表示タブ）の中へ表示されます。解像度は設定
`browser-ide.runtime.display.width` /
`browser-ide.runtime.display.height`（既定640×400）で設定できます。
表示タブ左下の拡大/縮小ボタンは比率維持で解像度そのものを
10/9倍/9/10倍に変え、フィットボタンは高さを基準に解像度幅を
タブ表示領域の比率へ合わせます（設定へも書き戻されます）。
タブはウィンドウが開いたときに自動で立ち上がり、閉じても
プログラムは止まりません（新規ウィンドウを開くと再表示されます）。
canvasをクリックしている間はキー・マウスがプログラム側へ行くので、
タブ操作はタブバーをクリックしてから行ってください。

- Python: 画像表示は `from cv2_imshow import imshow, waitKey`
  で動きます（pip不要）。実OpenCV導入済みなら `import cv2_imshow`
  で `cv2.imshow` / `cv2.waitKey` 等も自動で使えるようになります。
  `python gui.py` の通常実行で表示されます。
  PySide6は既定で無効で、importすると有効化を促すメッセージを
  出して止まります。設定
  `browser-ide.runtime.python.pyside6=native` で本家
  PySide6 6.12.1（QtCore/QtGui/QtWidgetsのみ、Qml/Quick対象外、
  GPL-3.0-onlyの分離配布パッケージをimportした時点で初回のみ約13.4MB取得）を
  有効化できます。未importの実行では取得も表示もありません。取得失敗時はimportが失敗します。
  native有効時はPySide6の型情報がPython言語拡張（Pyright）へ
  渡され、補完・診断が効きます（無効時は渡されません）。
  tkinterは本家Tcl/Tk固定（日本語フォント同梱）です
  （初回のみ約9.6MB取得。取得失敗時はimportが失敗します）。
  画像処理は `pip install opencv-python` を入れて `import cv2` で
  実OpenCVを使います（表示は `import cv2_imshow` でcv2側の
  imshow/waitKey等を自動書き換え）。import時の警告が使い分けを
  案内します。
  シリアル通信は pyserial 互換シムで使えます（pip不要）。
  `serial.Serial('webserial', 9600, timeout=1)` のopen時に
  通知ボタンからポートを選択します。許可済みポートは
  `serial.tools.list_ports.comports()` の `webserial:0` 等で
  開けます。Chrome / Edgeデスクトップのみです。
  pygameも使えます（Pyodide公式pygame-ce 2.5.7、初回のみ約1.5MB取得。
  表示・イベント・キー・マウスは表示タブへ配線されます。
  音声・OpenGL・fullscreenは未対応、日本語フォント同梱なし）
- Java: `java Main` の通常実行で、AWT/Swingウィンドウが
  表示タブへ出ます（専用コマンドはありません）。
  Ctrl+Cで強制終了できます。コンソールだけのプログラムを
  headlessで実行したい場合は `DISPLAY= java Main` としてください
- C: guestスタブ（`/usr/share/avfs-guest/wayland-client.c`）を
  一緒にリンクしたWaylandクライアントが `./a.out` で表示されます
- ELF: Wayland / X11クライアントのx86-64 ELFが
  `./prog.elf` で表示されます（X11は最小対応のため
  本格的なXクライアントは未検証）

GL描画は未対応です。表示自体を止めたい場合は設定
`browser-ide.runtime.display.enabled` を無効にしてください。

## localhostソケット（TCP/UDP）

プロセス同士がTCP/UDPで通信できます（アドレスは127.0.0.1のみ。
外部接続・DNSはありません）。Node.jsは `net` / `dgram`、
Pythonは `socket`、Cはguestスタブ
（`/usr/share/avfs-guest/socket.c` を一緒にリンク）、
ELFは通常のAF_INETソケットが使えます。
同時ソケットは1プロセス8個までです。

## フォルダ

- フォルダを開く: Ctrl+K Ctrl+O、またはエクスプローラ右クリック
  「Browser IDE: フォルダを開く」でChromeの実フォルダを
  `/mnt/<名前>` にマウントして直接編集できます（Chrome/Edgeのみ）。
  右クリックから再度開く・マウント解除もできます
- フォルダのアップロード: エクスプローラでフォルダを右クリック→
  「Browser IDE: フォルダをアップロード」で中身をコピーできます
- 初回起動時に開くワークスペースは `/home/user/workspace`
  （`~/workspace`、`/workspace` は互換用リンク）で、
  OPFS（不可時はIndexedDB）に永続化されます（リロードしても残ります）

## Google Drive連携

ワークスペース内の `gdrive` フォルダ（`workspace/gdrive`）をGoogle Driveと同期できます。`gdrive` 外のファイルは同期されません。接続だけでは
アップロードされません（明示保存が既定です）。

- 接続: 左下のアカウントメニュー「Google Driveにサインイン」、
  またはコマンドパレット「Browser IDE: Google Driveに接続」。
  認証ページがポップアップで開くので、許可してください
  （ポップアップがブロックされたら許可して再実行）。
  接続は約1時間有効で、期限切れ後は再接続が必要です。
  切断はアカウントメニュー、または
  「Browser IDE: Google Drive接続を解除」
- 同期先: Drive内に専用フォルダ `browser-ide` が作られ、
  `workspace/gdrive` 配下と同期されます（Drive側フォルダ名は設定
  `browser-ide.drive.folderName` で変更可）。
  アクセス範囲はこの専用フォルダと、後述のPickerで選んだ
  ファイルだけです（Drive全体は読みません）
- 保存・同期: ソース管理ビュー（左端の分岐アイコン）の
  Google Drive欄に大きなボタンが出ます。主ボタンは常に
  「同期」で、同期対象があれば件数が付きます。アップロード
  単独操作はボタンのドロップダウン側にあります。同期は
  Drive側の更新取り込み（pull相当）も含む双方向です。
  コマンドパレットの「Browser IDE: Google Driveと今すぐ同期」
  でも同じです。自動保存したい場合は設定
  `browser-ide.drive.autoSave` を有効にしてください
  （既定は無効。間隔は `browser-ide.drive.autoSaveDebounceSeconds`）
- 状態表示: ソース管理ビューに競合・ローカル変更・
  Drive側更新・未同期がグループ表示され、クリックで差分が
  見られます。エディタ左端にも変更行マーカーが出ます
- 競合: 両側で変更されたファイルは上書きされず「競合」に
  残ります。クリックするとマージエディタが開くので、
  内容を確定して保存し、再度アップロード／同期してください。
  「ローカルを採用」「Drive側を採用」で片側に寄せることも
  できます
- 除外: 初回接続時に `workspace/gdrive` が作られ、その直下へ `.gdignore` が
  作られます（.gitignore互換の書式）。同期したくないものは
  ここへ書いてください。`.git` / `node_modules` /
  `__pycache__` は常時除外です。空フォルダは同期されません
- 取り込み: 「Browser IDE: Google Driveからファイルを取り込み」
  で、PickerからDrive上の既存ファイルを個別に選んで
  `workspace/gdrive` へコピーできます
- 変更履歴: エクスプローラ下部の「Google Drive 変更履歴」に、
  開いているファイルの過去の版が新しい順に出ます。
  クリックで差分表示、右クリックでその版への復元・
  別名コピー・保持固定ができます。コマンドパレットの
  「Browser IDE: Google Driveファイルの変更履歴」でも開けます
- 対象外: Googleドキュメント／スプレッドシート等の
  Googleネイティブ形式は読み書きしません（表示のみで
  スキップされます）。通常のファイル形式で保存し直した
  ものは対象です

## Arduino（ATmega328P / Uno・Nano）

- 左端のArduinoアイコンから、ボード選択・新規スケッチ（setup/loopのみ）・
  新規example（公式/ライブラリ）・コンパイル・書き込み・
  シリアルモニタ/プロッタへ進めます
- シェルでも `arduino compile <sketch.ino>` /
  `arduino upload <sketch.ino>` / `arduino monitor [baud]` /
  `arduino new [名前]` が使えます
- .inoはC++として診断・補完・定義ジャンプが効きます。
  書き込みはWebSerial対応ブラウザ（Chrome/Edgeデスクトップ）のみ
- `blink/` にBlinkスケッチ（`blink.ino`）と回路定義
  （`diagram.json`、13番ピン→220Ω→LED→GND）があります。
  「エミュレーターで実行」またはシェルの
  `arduino emulate blink/blink.ino` で、LED点滅とシリアル出力を
  エミュレーター上で確認できます

## 共同編集

コマンドパレット「Browser IDE: 共同編集を開始 / 参加」でルーム名を
指定すると、ワークスペースを相手とリアルタイム同期できます
（チャット・参加者表示付き、招待リンク共有可）。
ルーム名を知る者は誰でも読み書きできるため、秘密情報を含む
フォルダは共有しないでください。

## 困ったとき

- 表示が壊れた・古い資産を掴んだ疑い: コマンドパレット
  「Browser IDE: キャッシュを全て削除して再読み込み」
  （ワークスペース等のデータは消えません）
- 状態確認: 「Browser IDE: デバッグ情報を表示」
- メモリ節約のため、大型Workerはアイドル10分で自動停止します
  （設定 `browser-ide.memory.idleShutdownMinutes`、0で無効。
  次回利用時に再初期化されます）

## 初回ダウンロードについて

ツールチェーンは使うときにCDNから遅延ダウンロードされ、以後は
Service Workerキャッシュでオフラインでも使えます（目安）:

- clang: 約23MB / Pyodide: 約7MB〜 / avr-gcc（Arduino）: 約17MB〜
- clangd（C/C++補完・診断）: 約21MB / Pyright（Python補完・診断）: 約3MB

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
  [browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim) /
  [clangd-wasm](https://github.com/decompme/clangd-wasm-core)
- Python: [Pyodide](https://github.com/pyodide/pyodide) /
  [basedpyright](https://github.com/detachhead/basedpyright)
- Node.js実行: [memfs](https://github.com/streamich/memfs) /
  [buffer](https://github.com/feross/buffer) /
  [events](https://github.com/browserify/events) /
  [path-browserify](https://github.com/browserify/path-browserify)
- git: [isomorphic-git](https://isomorphic-git.org/)
- Linux ELF実行: [@specy/x86（blink）](https://github.com/Specy/x86-js)
- Arduino: [avr-gcc-wasm](https://github.com/horang-corp/avr-gcc-wasm) /
  [公式example](https://github.com/arduino/arduino-examples) /
  [ArduinoCore-avr](https://github.com/arduino/ArduinoCore-avr) /
  [Servo](https://github.com/arduino-libraries/Servo) /
  [LiquidCrystal](https://github.com/arduino-libraries/LiquidCrystal)
- 共同編集: [Yjs](https://docs.yjs.dev) /
  [y-webrtc](https://github.com/yjs/y-webrtc)
- .deb展開: [xz-decompress](https://github.com/httptoolkit/xz-decompress) /
  [fzstd](https://github.com/101arrowz/fzstd)
