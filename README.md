# code-static

[English](README-en.md)

ブラウザだけで動く、vscode.dev風の静的ページIDE。
仮想シェル / 仮想FS / 実フォルダ編集 / C・C++(clang) / Python /
Node.js / Linux ELF / Java / Arduino / git / Google Drive同期 /
共同編集までを、サーバーなしで実現する。
設計の詳細と経緯は [DESIGN.md](DESIGN.md)、追加実装機能ごとの
使い方・実装方法・制限は [docs/features/](docs/features/README.md) を参照。

エディタ基盤は @codingame/monaco-vscode-api（本物のVSCode workbench埋め込み）。
配信は静的ホスティングのみで足りる。

| 用途 | URL |
|---|---|
| 現行版 | https://code-static.pages.dev/ |
| スマホ版（軽量） | https://code-static.pages.dev/mobile |
| スマホ版（workbench・全機能） | https://code-static.pages.dev/mobile-workbench |
| 旧版（SAB無し対応） | https://aokpc.github.io/code-static/ |
| プレビューホスト | https://code-static-prev-host.pages.dev/ |
| aptプロキシ | https://code-static-apt-cors.aokpcgithub.workers.dev/ |

現行版は SharedArrayBuffer（cross-origin isolation）が必須で、
未対応ブラウザでは起動せず旧版への案内画面が出る。
旧ドメイン staticode.f5.si はルートのみ現行版へ301リダイレクトする
（サブドメインは対象外）。

2026-12-19にアプリ名・IDをcode-staticへ全変更した（設定キー
`code-static.*`、コマンドID、内蔵拡張ID、ブラウザ内ストレージ名等）。
旧IDの設定・接続トークン・インストール済み拡張は引き継がれず
初期状態に戻る（移行なし）。旧IDのブラウザ内データは起動時に
削除される。workspace内のファイルは消えない。

## できること

### エディタ・UI

- VSCode workbenchそのもの（エクスプローラ・タブエディタ・ターミナル・
  SCM・拡張機能ビュー等）。日本語/英語UI切替
  （設定 `code-static.locale`、既定ja。初回起動時のみ `?lang=en` /
  `?lang=ja` でも指定可。既存ユーザーの設定は上書きしない）
- C / C++ / Python / Markdown / JSON / HTML / CSS / JavaScript /
  TypeScript のハイライトと言語機能。LaTeX（.tex / .bib）は
  ハイライトのみで、uplatex等の組版はできない
  （ELF uplatexは依存規模と生成物生成の都合で実用不可と判断済み）
- LSP（言語サーバもWorker内のみ、対象ファイルを開いたときに遅延起動）:
  - C/C++: clangd 23.1.5。診断・補完・hover・定義ジャンプ・
    シグネチャヘルプ。非同期スレッドは `-j=2` に制限し、
    clangd.wasmのModuleはメインスレッドで保持して再起動時の
    再取得・再コンパイルを避ける。compile_commands.jsonが無い
    ルートには既定フラグ（wasm32-wasip1前提）を生成し、既存の
    compile_commands.json / .clangd は尊重する。
    Arduino向け.ino/.cpp/.hはAVR向けフラグで解析する
  - Python: basedpyright 1.40.2。診断・補完・hover・定義ジャンプ。
    pipで入れたパッケージもimport解決・補完対象。
    pyserial / cv2_imshow / PySide6（native有効時）の型スタブは
    実FS上の実pathで供給される
  - ステータスバーに起動状態を表示。設定
    `code-static.lsp.clangd.enabled` / `code-static.lsp.pyright.enabled`
    で無効化できる。サーバが落ちてもエディタ本体は壊れない
- 拡張機能: Open VSX（open-vsx.org）から検索・インストール・
  有効化/無効化・アンインストール（Microsoft Marketplaceは規約上使わない）。
  .vsix手動インストール（ファイル/URL、信頼確認ダイアログ付き）にも対応。
  Web拡張（browserエントリ）に加え、Node拡張（mainのみ）も自前Node
  実行環境で動く（現行版のみ。旧版はWeb拡張のみ）。ギャラリー経由の
  Node拡張は信頼確認のうえ自前Nodeホストへ移して実行する。
  webviewビュー／パネル・カスタムエディタも動作する
  （Clineのプロバイダ設定画面表示を確認済み）。
  大型のNode拡張（LaTeX Workshop級）は動作が重く、実質的には使えません。
  terminal shell integration（`shellIntegration.executeCommand`、
  出力読み取り・終了コード・開始/終了イベント）も使える。
  プラットフォーム別VSIXしか無い拡張はlinux-x64版を取得する
  （同梱ネイティブバイナリは原則動かない）。VSIXが64MBを超える
  拡張はインストールできない。ネイティブモジュール（.node）は使えない。自動更新は既定で無効。
  **セキュリティ注意: インストールした拡張のJSはワークスペースへ
  アクセスできる。信頼できるものだけ入れること**
- 内蔵機能は機能ごとの内蔵拡張に分割され、拡張機能ビューの
  @builtinに一覧表示され個別に無効化できる（反映はリロード時）
- PDF表示: .pdfを開くと内蔵PDFビューア（pdf.jsをCDNから遅延取得、
  ページ画像描画・ズーム・変更時の再描画）で表示する。
  テキスト選択・検索は無い
- アーカイブ: .vsix / .zip / .debを開くとボタン1つの簡易画面が出る。
  .vsixは拡張機能としてインストール（Web拡張・Node拡張、信頼確認付き）、
  .zipは元ファイルと同じ場所の `<名前>_unzipped` フォルダへ展開、
  .debはdpkgでrootfsへインストールする
- Jupyterノートブック: .ipynbをVSCode標準UIで表示・編集・保存でき、
  codeセルはPython（Pyodide）で実行できる（変数はセル間で保持、
  最後の式・display()・matplotlib図・input()対応、カーネル再起動付き）。
  ipywidgets・デバッグ・Python以外のカーネルは未対応
- 軽量設定プリセット、デバッグ情報表示、キャッシュ全削除コマンド、
  PWAインストール対応
- オフライン起動用キャッシュの一括ダウンロード（コマンドパレット
  「code-static: オフライン起動用キャッシュを一括ダウンロード」。
  詳細は「キャッシュ・オフライン・メモリ・CPU」）

### ファイルシステム

同一の非同期FS（async-vfs）をエディタ・シェル・全実行系が共有する。
実行前ファイル収集（スナップショット方式）は無く、エディタ編集も
実行中ゲストからそのまま見え、書き込みも即座に反映される。

- `/home` … OPFSで永続化（既定。OPFS不可時はIndexedDBへ自動
  フォールバックし、その旨を起動時に通知）。旧ワークスペース
  （IndexedDB）は移行されず旧版側に残るため、新版は新規
  ワークスペースで開始する。必要なファイルは旧版で開くか
  zipエクスポート/インポート・git cloneし直しで持ち込む。
  設定 `code-static.runtime.fs.backend`（opfs / indexeddb）で
  実体を切り替えられるが、もう一方の実体のファイルは自動では
  戻らない（変更はリロード後）
- 初回ワークスペースは `~/workspace`（`/home/user/workspace`）。
  サンプル（README.md / main.c / main.py / main.js / main.mjs /
  Main.java / main.ipynb / site/ 等）は空のときだけ初期投入し、
  既存ワークスペース・保存済みfolders・設定は上書きしない。
  `/workspace` は互換用のシンボリックリンク
- `/tmp` … VFSデーモン所有（デーモン起動時に空になる）
- `/mnt/<名前>` … 開いた実フォルダ（直接編集。Chrome/Edgeのみ。
  ハンドルはIndexedDBに保存され再訪時に権限再付与で復元できる。
  外部変更は3秒間隔ポーリングで検知。エディタ保存は即時完了し、
  実フォルダへの書き込みはバックグラウンド同期する（同期中・失敗は
  ステータスバーに表示。未同期分は次回マウント時に再同期））
- 複数タブ同時利用可。リーダータブがVFSデーモンを所有し、他タブは
  SharedWorker + Web Locks経由で同じFSを共有する。リーダーを
  閉じると別タブが引き継ぐ（引き継ぎ時に未応答リクエストは
  エラー、開いていたハンドルは無効、/tmpは空になる。
  SharedWorker / Web Locksが無い環境では1タブのみ）
- フォルダアップロード（webkitdirectory方式。進捗・キャンセル・
  衝突確認付き）
- guestスタブ・Pythonシム・初期FSシードは `?raw` 埋め込みではなく
  avfs-files zip（同一オリジン、SHA-256照合）で配布し、起動時に
  実FS `~/.local/avfs-files/` へ展開する。ユーザーが編集した
  管理ファイルは上書きしない

### 初期ファイル（初回起動時の追加）

初回起動時に「追加ファイルをダウンロードしています」の通知を出しながら、
次の3ファイルを `~/workspace` 直下へ追加する（展開はしない。
既存ファイルは上書きしない）。

- `code-static-cli-tools_1.1+debian13_amd64.deb`
  （nano / find / tar / zip / unzip / vi / vim / make入り、約3.1MB）
- `code-static-demos-1.1.0.zip`（追加実装機能のデモ集、約1.0MB）
- `code-static-feature-docs-1.0.0.zip`
  （[docs/features/](docs/features/README.md) のmd集）

導入手順（`unzip`自体がdeb入りのため順序が必要）:

```sh
dpkg -i ~/workspace/code-static-cli-tools_1.1+debian13_amd64.deb
unzip ~/workspace/code-static-demos-1.1.0.zip -d ~/workspace/demos
unzip ~/workspace/code-static-feature-docs-1.0.0.zip -d ~/workspace/feature-docs
```

世代管理があり、完了済みプロファイルには新しい世代のファイルだけが
一度届く。削除済みファイルは再追加されない。取得失敗時は完了扱いに
せず、不足分だけ次回再試行する。

### シェル

疑似ターミナル「code-static Shell」。help / echo / printf / ls / cat /
pwd / cd / mkdir / touch / rm / cp / mv / ln / tree / grep / wc / head /
tail / env / export / alias / source / bash / sh / which / chmod / test /
clear / whoami / date 等。パイプ・リダイレクト（`>` `>>` `<` `2>`
`2>&1`）・`&&` `||` `;`・`$?`、制御構文（if/while/until/for/case、
break/continue/shift）、コマンド置換、パラメータ展開、算術展開、
単語分割・glob展開、サブシェルに対応し、一般的なshスクリプトが動く。
関数定義・ヒアドキュメント・バックグラウンド`&`・配列・
プロセス置換は未対応。
行編集（Ctrl+A/E/K/U/W、履歴、全角文字対応。折り返し行の編集・
履歴呼び戻し・リサイズでも行は複製されない）、色付け
（NO_COLOR / 設定 `code-static.shell.color` で無効化可）。
起動時に `~/.bashrc` を読み込み、履歴は `~/.bash_history` に永続化。
shebang付きスクリプトは `./script.sh` で直接実行できる
（実行権限が必要。`#!/usr/bin/env python3` 等は対応実行系へ委譲）。
コピー/ペーストは Cmd+C / Cmd+V（Mac）、Ctrl+Shift+C/V。
対話stdinはSABリング + Atomics.waitのブロッキングチャネルで、
scanf / input() 等がそのまま使える。Ctrl+Cで実行を止められる。

### 実行系

Node / Python / C（clang）/ ELF / Java が同一非同期FS上で同時実行でき、
パイプラインは全段同時実行、ジョブ制御にも対応する。
同時実行数は実行系ごとのpool上限（`code-static.runtime.pool.*`）で
制御される。いずれも専用Workerで遅延ロードする。

- **C/C++**: `clang main.c -o a.out && ./a.out`。
  YoWASP clangをWorkerでCDNから遅延ロード（以後キャッシュ）。
  `./a.out` はWASIで実行。scanf等の対話入力、argv、相対パス含む
  ファイルI/Oに対応。wasm32のため `sizeof(long)==4`。
  `clang -shared foo.c -o foo.so` でEmscripten互換サイドモジュール
  （.so形式wasm）を生成でき、Pythonから `ctypes.CDLL("./foo.so")` で
  呼べる。`wasm-ld` も直接使える。
  termios / socket等のguestスタブは `/usr/include/`（ヘッダ）と
  `/usr/share/avfs-guest/`（ソース）に実ファイルとしてあり、
  スタブソースを一緒にリンクして使う
  （例: `clang qa.c /usr/share/avfs-guest/socket.c`）。
  stdin/stdoutのtty性は個別に判定されるため、stdoutを
  リダイレクトしてもraw入力（termios）は効く。
  制約: wasm32出力のみ（ELFは生成できない）、C++例外は通常リンク不可
  （`-shared` では生成可）、依存ファイル生成 `-MF` 等は未対応
- **Python**: `python main.py` / `-c` / `-m` / REPL。Pyodide 314.0.8
  （Python 3.14.2）をCDNから遅延ロード。input()対話、traceback、
  終了コード対応。`pip install/uninstall/list/freeze/show`
  （micropip経由、`python -m pip` も可）で入れたパッケージは
  `~/.local/lib/python3.14/site-packages` に永続化される
  （pure Python wheelとPyodide公式パッケージのみ）。
  warm pool（既定2個、直列に準備する。
  `code-static.runtime.python.warmPool` で調整・無効化可）。
  threadingはJSPI前提の協調実行シムで動く。
  `subprocess.run` / `Popen` はspawn委譲で子プロセスを起動し、
  シェルで実行できるもの（ELF・wasm・clang・node・git・python等）が
  動く。
  **セキュリティ注意: `import js` の直接ブリッジは無効化してあるが
  完全なサンドボックスではない。信頼できないPythonコードは実行しないこと**
- **Node.js（独自互換実装）**: `node [script.js] [args...]`
  （引数なしでREPL、`-e`/`-p`、`--input-type=module`、パイプ入力）と
  `npm install / uninstall / list / run / test / start / exec`。
  CommonJS require解決とESM（.mjs、type:module、top-level await、
  import.meta、動的import、CJS相互運用）に対応。
  TypeScript（.ts / .mts / .cts / .tsx / .jsx）はesbuild-wasmで
  変換して実行する（型検査はしない）。
  npmはregistry.npmjs.orgから取得し、semver解決・integrity（SHA-512）
  照合・package.json / package-lock.json書き出し・binシム配置まで行う。
  scriptsはIDEシェルで実行し、node_modulesはワークスペース内に
  永続化される。
  http / https疑似サーバに対応し、`app.listen(3000)` のような
  expressサーバはプレビューSW経由のURLでブラウザから表示できる
  （応答はバッファリング、WebSocketは未対応）。
  `net` / `dgram` は下記localhostソケットで動く。
  child_process（spawn / exec / execFile / fork＋同期版）は
  IDEシェルへ委譲され、worker_threads（Worker / parentPort /
  workerData / MessageChannel、eval Worker含む）は入れ子Workerで
  実行する。streamはobjectMode・backpressure・pipeline・
  async iterator等に対応する。
  標準モジュールは process / Buffer / console / timers / path / events /
  util / stream / assert / url / querystring / string_decoder / os /
  tty / readline / crypto / http / https / net / dgram / child_process /
  worker_threads / zlib / module のサブセット。
  未対応: dns / tls等のネットワーク系、ネイティブアドオン（.node）、
  installスクリプト実行、CJSからのrequire(ESM)。
  未対応は理由付きエラーになる
- **Linux ELF**: `./prog.elf` / `elf <file> [args]`。
  blink fork（x86-64ユーザーモードエミュレーション）で実行する。
  x86-64 ELFのみ、静的リンクmusl/glibcと動的リンクglibcに対応。
  scanf対話、argv/env、ファイルI/O、終了コード、ncurses等の
  対話型TUI（代替画面検出でraw入力へ切替、画面サイズは起動時の
  ターミナル寸法）に対応。AF_INET / AF_INET6はlocalhostへ写像され
  無改造で使える（下記）。IDE内clangはwasm専用のためELFは
  生成できず、持ち込みELFの実行が前提
- **Java**: 設定 `code-static.runtime.java.enabled`（既定true）で
  `java Main.java` / `java -jar app.jar` / `java -cp classes Main` /
  `javac Main.java` が使える（OpenJDK 21 Zero/Emscripten。
  初回のみ同一オリジンから約66.5MB取得＋SHA-256照合、以後キャッシュ。
  1プロセス約464MB級、同時実行既定1）。
  headless実行はWorkerで共有FS直接・Ctrl+Cでkill可能。
  GUI（AWT/Swing）は下記「GUI実行」参照

#### GUI実行（Wayland仮想ディスプレイ）

Waylandコンポジタ核＋XWaylandシムによる仮想ディスプレイを
エディタタブ（表示タブ）として持ち、Python / Java / C / ELF の
GUIプログラムを表示できる。設定
`code-static.runtime.display.enabled`（既定true）、解像度は
`code-static.runtime.display.width` / `height`（既定640×400、
背景は青）。解像度変更は即時反映される。表示タブ左下の
拡大/縮小ボタンは比率維持で解像度そのものを10/9倍/9/10倍に変え、
フィットボタンは高さを基準に解像度幅をタブ表示領域の比率へ
合わせる（いずれも設定へ書き戻され、上下限は幅320〜3840・
高さ240〜2160）。
表示タブは全プロセス共有の単一タブで、ウィンドウ生成を検知して
開く。タブを閉じてもレンダリングが止まるだけでプロセスは継続し、
新規ウィンドウを開いたときに再表示される。
canvasフォーカス中はキー・マウスが全てゲストへ配送されるため、
タブ操作はタブバークリック等でフォーカスを移してから行う。
ゲストへは `DISPLAY=:0` / `WAYLAND_DISPLAY=/run/user/1000/wayland-0` /
`XDG_RUNTIME_DIR=/run/user/1000` が渡される。
GL描画・GLX/DRI3は未対応。

- **tkinter**: 本家Tcl/Tk 9.0.5のみ（自前シムは撤去済み）。
  日本語フォント（Noto Sans CJK JPサブセット）同梱で日本語表示可。
  初回のみ資産約9.6MBを取得する。IME・絵文字は未対応、
  サブセット外の文字は豆腐になる。取得失敗時は `import tkinter` が
  失敗する（フォールバックは無い）
- **PySide6**: 既定で無効（設定
  `code-static.runtime.python.pyside6`、既定 `disabled`）。
  無効時に `import PySide6` すると有効化を促すメッセージを出して
  ImportErrorで止まる。`native` にすると本家PySide6 6.12.1
  （QtCore / QtGui / QtWidgetsのみ、Qml/Quick対象外、
  GPL-3.0-onlyの分離配布パッケージ。対応ソースも同所に配置）が
  使える。読み込みはimportトリガーで、未importの実行では
  wheel約13.4MBの取得も表示もしない。取得・有効化に失敗した
  場合はそのimportがエラーで止まる。native有効時は公式.pyiを
  実FS pathでPyrightへ供給し補完・診断が効く（disabledでは
  供給しない。設定切替時はPyrightが自動再起動する）。
  日本語はtkinterと同じサブセットフォント、IME未対応
- **pygame-ce**: Pyodide公式パッケージ2.5.7（wheel約1.5MB、
  コードがpygameに触れる場合に先行取得）。表示・イベント・
  キー・マウスだけを表示タブへ配線し、描画・sprite・font等は
  実pygame-ceのまま。mixer音声・OpenGL・fullscreen・grab・IMEは
  未対応、`pygame.init()` は `(2, 2)` を返す。
  `Surface.convert()` / `convert_alpha()` はエラー（代替は `copy()`）。
  日本語フォントは同梱しない
- **cv2_imshow**: 画像表示は実OpenCVと競合しないよう
  `from cv2_imshow import imshow, waitKey` で提供する（pip不要で
  単体表示も可）。画像処理は `pip install opencv-python`
  （Pyodide公式パッケージ）を入れて `import cv2` で実OpenCVを使う。
  実cv2導入済みの状態で `import cv2_imshow` するとcv2のhighgui系
  15関数を自動で書き換えるため、`cv2.imshow` / `cv2.waitKey` が
  そのまま使える。元の関数は退避され
  `cv2_imshow.restore_cv2()` で戻せる
- **pyserial互換**: pip不要の互換シムで、実体はWebSerialへ中継する
  （実pyserialはブラウザ内でポートを開けない）。
  `serial.Serial('webserial', 9600)` のopen時に通知ボタンから
  ポート選択ピッカーを開く。許可済みポートは
  `serial.tools.list_ports.comports()` のdevice（`webserial:0`等）で
  ピッカー無しに開ける。`serial_for_url('loop://')` は
  ループバック、`serial_for_url('arduinosim://')` はArduino
  エミュレータのSerialと通信する（エミュレータ未起動時はopenが
  エラー、baudrate等は無視）。同時に開ける実ポートは
  プロセスあたり1つ、WebSerialはChrome / Edgeデスクトップのみ。
  xonxoff / dsrdtrとmark / spaceパリティは未対応。
  実シリアル機器での送受信は未検証
- **Java GUI**: `java` コマンドが自動判定する（専用コマンドは無い）。
  AWT/SwingウィンドウがXWayland経由で表示タブへ出る。既定は
  Worker実行で共有FS直接・Ctrl+Cでkill可能。ページ内実行の
  フォールバック経路は強制終了できず協調closeのみ。
  `javac` / `-version` / `-Djava.awt.headless=true` / `DISPLAY=''`
  指定は常にheadless実行。グラブ・セレクション・カーソル・
  クリップボード・IMEは未転送
- **C GUI**: guestスタブ（`/usr/include/wayland-client.h` と
  `/usr/share/avfs-guest/wayland-client.c`）を一緒にリンクした
  Waylandクライアントが `./a.out` で表示される
  （libwayland本体の移植ではなく最小API）
- **ELF GUI**: x86-64 ELFがAF_UNIX経由でWayland / X11
  クライアントとして接続できる。X11は最小リクエスト対応の
  シム経由のため、GTK等の本格的なXクライアントは未検証

#### localhostソケット（TCP/UDP）

同一オリジン内のプロセス同士がTCP/UDPで通信できる
（SABリング＋ホスト中継。アドレスは127.0.0.1のみで、
`localhost` / `0.0.0.0` は同等として扱い、それ以外は
`EADDRNOTAVAIL`。外部接続・DNS・ブロードキャスト・IPv6実体は無い）。
Node.jsは `net` / `dgram`、Pythonは `socket` シム
（Jupyterセルでも使える）、C/WASIはguestスタブ
（`/usr/include/socket.h` と `/usr/share/avfs-guest/socket.c`）、
ELFは無改造のAF_INET / AF_INET6（::1等は同一localhostへ写像）で
使え、言語を跨いだプロセス間通信もできる。
制限: 同時ソケットは1プロセス8個まで（超過は `EMFILE`）、
TCP bindの `EADDRINUSE` はlisten時に出る、Pythonの
`fileno()` は-1でselect/asyncioのfd経路は未対応、ELFの
blocking待ち中はシグナル割り込み不可、Nodeの
child_process / worker_threads子にはソケットチャネルが
渡らない。Javaのソケットは未対応。

#### dpkg / apt / make

- `dpkg -i <file.deb>` でDebian/Ubuntuの.deb（amd64/all、
  xz/zst/gz対応）を永続rootfs（`~/.local/rootfs`）へ展開し、
  nano・jq等がPATHから実行できる（TUIも動作）。
  rootfsのトップレベルは `/` へ展開され、シェル・エディタからも
  `/usr/bin/...`・`/etc/...` の形で見える。
  `man [節] <名前>` でrootfs内のmanページを表示できる
- ユーザーwasmコマンド（Architecture `wasm-em` / `wasm32` の.deb）:
  emscriptenグルーJS＋wasmの組（wasm-em）や純WASI単体.wasm
  （wasm32）をマニフェスト宣言で名前実行できる。権限モデルは無く
  aptと同じフル権限で動く（グルーJSは任意コード。WASIは任意JS
  ではないがFS全体・ネットワーク等のフル権限）ため、
  インストール時に信頼確認（kindに応じた注意文・入手元・
  コマンド名）が出る。実例としてuplatex / dvipdfmx入り
  `uplatex-wasm_1.1_wasm-em.deb`（約30MB、jsarticle / jlreq＋hyperref / otf / tikz 等＋原ノ味）と
  小さいWASI実例 `wcount-wasm_1.0_wasm32.deb`（約4KB）を
  リポジトリの `deb-wasm-em/examples/` に置いてある。
  初期ファイル配布には含まれないため、GitHubから手動で
  ダウンロードしてワークスペースへ持ち込み、archiveボタン /
  `dpkg -i` で導入する。不足LaTeXパッケージの追加は本体へ
  取り込まず、追加パッケージ `uplatex-wasm-texmf-extra`
  （import / mdframed / pdfpages等、ファイル展開のみ）へ
  累積する。形式・生成方法は
  [deb-wasm-em/README.md](deb-wasm-em/README.md)
- `apt install <名前>` はaptプロキシ
  （既定 `https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`、
  設定 `code-static.apt.mirrorUrl`）経由で自動取得する
  （Release→Packages索引→.debのSHA256連鎖照合付き。PGP署名検証は
  しない）。maintainer scriptは実行しないため、生成物が要る
  パッケージ（TeXの.fmt等）はそのままでは動かない。
  依存不足は警告＋packages.debian.orgへのリンク表示。
  例: `apt install ghostscript` 後、`ps2pdf input.ps` で
  PDF変換できる（blink解釈実行のため時間がかかる）
- `make` は初期ファイルのdeb導入で使える（ELF版makeをblinkで実行）。
  レシピ内の `cc` / `gcc` / `c++` / `g++` は組み込みYoWASP clangへ
  写像され、生成物はwasm32-wasi（`a.out` はWASIで実行）になる。
  `apt install gcc` 等でELF版コンパイラを入れると実体が
  プレースホルダより優先される。`make -j` はjobserver未対応の
  警告が出て実質直列実行になる。レシピで使えるのはシェル組み込み・
  組み込み実行系・rootfs導入済みコマンドのみ

### Arduino（ATmega328Pのみ、Uno/Nano）

- アクティビティバーのArduinoビューから、ボード選択、新規スケッチ
  （setup()/loop()のみ）、新規example（公式・同梱ライブラリ・
  インストール済みライブラリのexampleを出所別に一覧してコピー）、
  コンパイル、書き込み、シリアルモニタ/プロッタへ進める。
  シェルの `arduino compile/upload/emulate/monitor/new/lib ...` でも可
- コンパイラはavr-gcc 7.3.0 + binutils 2.42のwasmビルド
  （@horang-corp/avr-gcc-wasm）をCDNから遅延ロードし、Arduino core /
  avr-libc / Wire / SPI / Servo等とリンクして.hexを生成する。
  フラッシュ（上限32256バイト）とSRAM（2048バイト）使用量を表示。
  オブジェクトキャッシュで再コンパイルを短縮する
- 書き込みはWebSerial + STK500v1（Uno/Nano 115200bps、Nano旧
  ブートローダ57600bps、DTRリセット・ベリファイ付き）。
  WebSerialはChrome/Edgeデスクトップのみ。
  実機書き込み・Serial系は実機確認済み
- シリアルモニタ（入力欄・行末設定・ボーレート）とシリアルプロッタ
  （Arduino IDE仕様の複数系列・ラベル付き系列）はポートを共有して
  同時表示できる
- ライブラリマネージャ: 公式索引から名前検索→最新版インストール
  （依存解決、SHA-256検証付き、`~/.local/arduino/libraries/` へ永続化。
  architecturesがavr/allでないものは拒否）。ワークスペース内.zipの
  インポートも可。#includeから検出したライブラリはコンパイルと
  clangd補完・定義ジャンプの対象になる
- エミュレーター内蔵（avr8js、実行時にCDN遅延取得）。
  コンパイル済み.hexを実行し、部品ビュー（@wokwi/elements画像、
  取得失敗時は自前描画）＋配線のH/L発光で表示する。
  回路データはスケッチ同フォルダの `diagram.json` 優先、
  無ければ既定図pin13→抵抗→LED。新規スケッチ／example作成時は
  Unoのみの空の `diagram.json` も生成する（既存があれば上書きしない）シリアル出力はモニタ/プロッタへ
  中継され、pyserialの `arduinosim://` からも通信できる
- `diagram.json`エディター: 部品の追加・削除・ドラッグ移動、
  ピン間接続の追加・削除、属性編集ができる。保存は通常の
  ファイル保存で、テキスト編集とも往復できる。
  未対応部品や未知フィールドは保持される

### git

シェルの `git` コマンド（isomorphic-git）とSCMビュー統合。

- ローカル: init / status / add / commit / log / diff / branch /
  checkout・switch / merge / restore / reset / rm / mv / config /
  remote / stash / tag / rev-parse / show。各サブコマンドに `-h` ヘルプ。
  .gitignoreを尊重し、サブディレクトリや /mnt 配下でもルートを発見する。
  commit/mergeには作者設定（`user.name` / `user.email` または
  GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL）が必要
- 手動マージ対応: `git merge` 競合時は競合マーカー入りファイルと
  未マージindexを書き、`.git/MERGE_HEAD` / `MERGE_MSG` を記録して
  マージ途中状態に入る。自動マージ分はステージ済みになる。
  編集→`git add`→`git commit`（`-m`省略時はMERGE_MSG）または
  `git merge --continue` で、第2親を持つマージコミットが作られる。
  未解消のままのcommit、マージ途中の再merge・checkout/switch・stashは
  エラー。`git merge --abort` はマージが触れたパスだけをHEADへ戻し、
  無関係な変更は保持する。`git status` は `UU` 等の短縮コードと
  「Unmerged paths:」節を表示し、SCMビューには「マージの競合」
  グループと `!` バッジが出て、未解消の間はコミットボタンが
  無効化される。競合ファイルを開くと競合箇所がハイライトされ、
  「現在の変更を取り込む」「入力側の変更を取り込む」
  「両方の変更を取り込む」のCodeLensで解消できる。SCM競合
  グループのコンテキストメニューやエディタタイトルからは
  3-wayマージエディタでも開ける
- リモート: clone / fetch / pull / push は公共CORSプロキシ
  https://cors.isomorphic-git.org 経由。pullはfetch+mergeに分解され、
  競合時は上記の手動解消フローに入る（SCM同期はpushへ進まず
  競合ファイル名付きでエラー表示）。
  認証PATは、入力直後はセッション内メモリのみに保持し、
  明示設定した場合だけブラウザ内IndexedDB（ワークスペース外）に
  送信先ホストへ紐付けて永続保存される（他ホストへは送信されない）。
  ワークスペース・.git/config・settings.json・ログには書かない。
  **保存したトークンは平文相当のため、共有端末では使わず
  権限は最小限にすること。公共プロキシ経由である点にも留意**
- SCMビュー: ステージ済み / 変更 / 未追跡 / マージの競合グループ、
  バッジ、コミットボックス、diff表示、ステージ操作、ブランチ表示・切替
- 初回clone: URLに `?initgitrepo=https://example.com/foo/bar.git` を
  付けると、そのリポジトリをcloneして開く（https URLのみ、
  認証情報の埋め込み不可。同名衝突時は連番で回避し上書きしない）

### Google Drive連携

同期対象は `workspace/gdrive` 配下のみに固定される（設定で変更不可。
`gdrive` 外のファイルは同期対象外）。接続は左下アカウントメニュー
「Google Driveにサインイン」またはコマンド
「code-static: Google Driveに接続」。認証は専用ページ（drive-auth）の
ポップアップで行い、スコープは `drive.file` のみ（専用フォルダと
Picker選択ファイルだけにアクセスし、Drive全体は読まない）。
トークンはブラウザ内に保存され約1時間で失効、切断で削除される。
専用フォルダ名は設定 `code-static.drive.folderName`（既定 `code-static`）。

- 保存は明示保存が既定で、接続だけではアップロードされない。
  ソース管理ビューの大きなボタン「同期」（アップロード単独操作は
  ドロップダウン側）またはコマンドで実行する。同期はDrive側更新の
  取り込み（pull相当）を含む双方向。
  設定 `code-static.drive.autoSave`（既定無効）で自動保存も可
  （間隔 `code-static.drive.autoSaveDebounceSeconds`）
- SCMビューに競合・ローカル変更・Drive側更新・未同期を
  グループ表示し、差分表示とエディタの変更行ガターに対応。
  両側変更は行単位3-way自動マージを試み、重なる変更だけが競合として
  上書きされず残る。クリックで3-wayマージエディタを開いて解消できる
  （ローカル／Drive側採用も可）
- 接続・同期・一覧時に `workspace/gdrive` が無ければ作成し、
  その直下へ `.gdignore`（.gitignore互換）を作成する
  （旧 `workspace/.gdignore` があれば内容を継承し、旧ファイルは残す）。
  `.git` / `node_modules` / `__pycache__` は常時除外。
  空フォルダは同期しない。旧方式（workspace全体同期）の
  ベースラインは破棄して初回同期扱いとし、削除がDriveへ
  伝播しないようにする
- Picker取込（既存ファイルを個別選択して `workspace/gdrive` へコピー）、
  変更履歴ビュー（過去の版の差分・復元・別名コピー・保持固定）に
  対応。Googleドキュメント等のネイティブ形式は読み書き対象外

### Dropbox連携

Dropboxアカウント全体（Full Dropbox）を `workspace/dropbox` 配下へ
展開・同期する（対象は固定、mainのみ。旧版には無い）。Full
Dropboxなのは、他アカウントから共有されたフォルダも編集できる
ようにするためで、同期範囲は `.dbignore` で明示的に絞る。Dropbox
アプリ名は `code-static`、App keyは埋め込み済みで設定は不要。
code-staticはDropbox, Inc.と提携・推奨関係にない。接続は左下
アカウントメニュー
「Dropboxにサインイン」
またはコマンド「code-static: Dropboxに接続」。認証はOAuth 2.0
authorization code + PKCEで、リフレッシュトークンはブラウザ内に
保存され、切断で削除される。接続中はDropboxアカウント名が
表示される（`account_info.read`）。

- 初回連携時、Dropboxルート直下のフォルダ全て＋ファイル全てを
  `workspace/dropbox/.dbignore` へ除外として書き込む。初期状態では
  `.dbignore` 以外何も同期されず、行を消した項目だけが同期対象に
  なる。後からDropbox側に増えたルート直下項目も、検出時に
  `.dbignore` へ追記して除外し通知する（黙って同期し始めない）
- 保存は明示保存が既定。ソース管理ビューの「同期」ボタンまたは
  コマンドで双方向同期する。設定 `code-static.dropbox.autoSave`
  で自動保存、`syncIntervalMinutes` で定期同期も可
- SCMビュー・変更行ガター・変更履歴ビュー・行単位3-way自動マージ・
  競合時のマージエディタはGoogle Drive連携と同じ。
  `.git` / `node_modules` / `__pycache__` は常時除外。
  空フォルダは同期しない。8MiB超のアップロードはupload sessionで送る

### プレビュー配信

コマンド「code-static: フォルダをプレビュー配信」（Ctrl+Alt+V）で、
フォルダをHTTP配信しエディタタブと新規タブURLで開ける。
index.html既定、相対パス解決、404表示、ファイル変更の
ライブリロードに対応。

- 既定は別オリジン版: 設定 `code-static.preview.hostUrl`
  （既定 `https://code-static-prev-host.pages.dev/`）の
  プレビューホストへファイル群を同期し、そちらのService Workerが
  配信する。配信コンテンツのJSはそのまま動くが、IDEオリジン
  （ワークスペース）へはアクセスできない
- 設定を空にすると同一オリジン版: IDEのSWが横取りして直接配信する。
  **配信コンテンツのJavaScript実行は既定で拒否する**（CSPで遮断し、
  警告と設定への導線を表示。ライブリロードのみnonceで通す）。
  拒否中は表示もプレビュータブ（iframe）内に限られ、新規タブや
  直接のURL指定・外部サイトからの埋め込みでは開けない（403）。
  JSを動かすには設定 `code-static.preview.sameOrigin.allowScripts` を
  明示的に有効化する。その場合、配信コンテンツのJSはIDEと
  同一オリジンで動くためワークスペースへアクセスし得る。
  信頼できる自分のコード専用。IDEタブを閉じている間は配信できない
- preview系URL（`{hostUrl}preview/<id>/...` と同一オリジンの
  `preview/<id>/...`、Node http疑似サーバーのURL含む）のリンクは、
  新規タブではなくプレビュータブのiframeで開く（設定
  `code-static.preview.openLinksInIframe`、既定有効）。通常の
  webリンクとタブ内「新規タブで開く」ボタンは従来どおり
- ホストに接続できない場合は同一オリジン版へのフォールバックを
  確認する。別オリジン版の新規タブ表示は合計700KBまで。
  どちらの版もURLを知る人は閲覧できるため、秘密情報を含む
  フォルダは配信しないこと

### 共同編集

Yjs + y-webrtc。アクティビティバーの共同編集ビューから
共有開始/参加・停止、参加者一覧、招待リンク、チャット（未読表示）、
表示名設定へ進める。ワークスペースのファイル群をリアルタイム同期する
（テキストは文字単位、バイナリ256KBまで、大容量と.git/node_modules除外。
作成・削除、相手のカーソル表示に対応）。
チャットではファイル添付（512KBまで）とエディタ選択範囲の送信ができる。
共有ターミナル: ホストのシェル入出力を全参加者へ配信できる
（入力権限は開始時に「閲覧のみ（既定・推奨）」か
「参加者の入力も許可」を選ぶ）。
シグナリングはy-webrtc既定の公開サーバ
（設定 `code-static.collab.signalingUrls` で差し替え可能）、
データはWebRTC P2Pで直接やり取りする。
**セキュリティ注意: ルーム名（とパスワード）を知る者は誰でも
読み書きできる。秘密情報を含むフォルダを共有しないこと。
参加時は同名ファイルが相手側の内容で上書きされる。
ターミナル出力は全参加者に見え、入力を許可すると相手が
自分のワークスペースでコマンドを実行できる**

### キャッシュ・オフライン・メモリ・CPU

Service Workerは1本（`public/coi-serviceworker.js`）で
cross-origin isolationの後付けとキャッシュを兼ねる
（Chromium/FirefoxはCOEP credentialless、WebKitはrequire-corp。
初回訪問時はisolation有効化のため一度だけ自動リロードされる）。
アプリシェルはビルドごとのキャッシュで保持し、CDNツールチェーン
（固定バージョンURL）は別キャッシュにcache-firstで保持するため、
一度使ったツールはオフライン再訪でも使える。
CDN取得には自動再試行があり、取得するJSは既知のSHA-256と
照合してから実行する。
ハッシュ資産の404等を検知するとキャッシュを掃除して一度だけ
自動再読み込みする自己修復があり、手動復旧用に
「code-static: キャッシュを全て削除して再読み込み」もある
（ワークスペース等のOPFS/IndexedDBデータは消えない）。
IDE自体が起動しない場合は、Service Workerを通らない復旧ページ
`recovery.html` から、ワークスペース・設定・拡張機能・
gitトークン・キャッシュ・Service Worker登録等を項目ごとに、
または全て消去できる。

オフライン起動に必要な資産は、コマンドパレット
「code-static: オフライン起動用キャッシュを一括ダウンロード」で
まとめて取得できる。対象はアプリ本体の全資産、clang / clangd、
Pyodide（pygame-ce・micropip含む）、Pyright、Arduino
（avr-gcc資産・ヘッダ・example）、pdf.jsとその副資産、
xz / fzstd / avr8js / wokwi、Java、tkinter、PySide6 wheel、
blink-fork、初回追加ファイル、インストール済みギャラリー
Web拡張、プレビューホストで、合計300〜400MB。実行前に
カテゴリ別の取得済み/未取得・容量、空き容量、永続化状態を
表示して確認する。取得済みは再取得しないため、取得状況の
確認にも使える。進捗表示とキャンセルがあり、完了時に内訳と
失敗一覧を表示する。削除は既存の
「code-static: キャッシュを全て削除して再読み込み」で行う。

一括取得しても、pip / npm / aptの新規インストール、git・
Drive・Dropbox・共同編集、Pyodideの任意パッケージ取得、
プレビュー対象サイトの外部資源、typeshedスタブへの定義ジャンプは
オフラインでは使えない（Pyrightの解析自体は同梱スタブで動く）。
アプリ更新後はシェル分の再取得が必要になる。永続化が無効な
環境では、容量が逼迫したときにブラウザがキャッシュを消す
ことがある。

初回ダウンロード量の目安（gzip換算）: アプリ本体約3.6MB、
HTML/CSS/JS/TS言語資産約5MB、clang約30MB（展開後約104MB）、
Pyodide約6.4MB、clangd約17.3MB（sysroot共有時）、Pyright約3.2MB、
tkinter資産約9.6MB、PySide6 wheel約13.4MB（native有効化して
importした場合のみ）、Java約66.5MB（初回実行した場合のみ）。

大型Worker（clangd / Pyright / TS・HTML言語サーバ / clang / Pyodide）は
常駐しwasmメモリは縮まないため、全部使うとChrome全体で1GB超になる
（全部開いたまま使う場合は1.2GB前後が目安）。
アイドル時に大型Workerを停止して解放する
（設定 `code-static.memory.idleShutdownMinutes`、既定10分、0で無効。
実行中・REPL中・対象タブ表示中は停止しない。
Pythonのimport済みモジュール・REPL変数は失われる）。

Cファイルを開いた直後やPython初回読み込み時にCPUが数秒高くなるのは、
wasmのバックグラウンドコンパイル（最適化コンパイル含む）が原因で、
clangdのスピンではない。clangdは `-j=2` 制限とModuleキャッシュ、
Python warm poolの直列準備でピークを抑えているが、初回の
コンパイル自体は避けられない。

## 教育機関での使用

学校教育でのプログラミング学習に、そのまま使える形を目指している。

- **インストール不要**: ブラウザのサンドボックス内で完結するため、
  端末へのソフトウェア導入や管理者権限が要らない。
  URLを開くだけで全員が同じ環境で始められる
- **iPadでも利用可能**: Chrome / Edge / Safari / Firefoxで動作し、
  GIGAスクール端末やiPadでも同じ教材・同じ手順で授業できる
  （現行版はSharedArrayBuffer必須。未対応環境では旧版を使う。
  Arduino実機書き込みとpyserial実ポートはChrome / Edgeのみ）
- **アカウント不要・無料**: 登録やログインなしで使える。
  データは原則ブラウザ内（OPFS/IndexedDB）に保存され、
  ワークスペース内容がサーバーへ送られることはない
  （共同編集・プレビュー配信・git push・Drive同期等、
  明示的に使う機能を除く）
- **オフライン再訪可能**: 初回取得後はService Workerに
  キャッシュされ、ネットワークが不安定な教室でも再訪・実行できる
  （未取得のツールチェーンやパッケージ取得には通信が必要）
- **1つの環境で複数分野**: C / C++、Python、Node.js、
  HTML/CSS/JSプレビュー、Arduino（コンパイル・書き込み・
  シリアルモニタ/プロッタ・エミュレーター）、Linux ELF、Javaまで、
  授業ごとに環境を切り替えずに扱える。補完・診断（clangd / Pyright）も
  ブラウザ内で動く
- **共同編集とgit**: 共同編集（カーソル共有・チャット・
  共有ターミナル）でペアワークや教員の巡回指導に使え、
  git連携で提出・履歴管理の学習にもつなげられる。
  `?initgitrepo=` で教材リポジトリを配布して開かせることもできる

導入時の注意:

- 学校等のフィルタリング下で使えるかどうかは、配信ドメインの
  カテゴリ判定と機能ごとの通信先が通るかに依存する。
  **導入前に、実際の学校端末・学校ネットワークでの確認が必須**。
  現行ドメインはIDE `code-static.pages.dev`、プレビュー
  `code-static-prev-host.pages.dev`、aptプロキシ
  `code-static-apt-cors.aokpcgithub.workers.dev` である
  （エミュレーターはIDE内蔵で専用ドメインはない。
  旧版 `aokpc.github.io` と旧ドメイン `staticode.f5.si`
  （ルートのみ現行URLへリダイレクト）も残る）。
  pages.dev / workers.dev が通る保証もないため、必要に応じて
  管理者へのカテゴリ照会・ホワイトリスト申請を行うこと。
  機能別の通信先ドメイン／パス一覧（実測、必須／任意付き）は
  [domains.md](domains.md) を参照（ホワイトリスト申請用）
- 通信先の概要（機能を使うときだけ発生し、多くは初回取得後
  キャッシュされる）: ツールチェーンCDN（cdn.jsdelivr.net、
  unpkg.com）、パッケージ取得（registry.npmjs.org、PyPI、
  downloads.arduino.cc、open-vsx.org）、gitリモート
  （cors.isomorphic-git.org経由）、apt（プロキシ経由でDebianミラー）、
  Google Drive（接続した場合のみ）、共同編集（y-webrtc公開
  シグナリング + WebRTC P2P。UDPが塞がれたネットワークでは
  接続できない場合がある）
- 共有端末ではgitトークンの永続保存を使わないこと。
  オリジン（ドメイン）を変更するとブラウザ内データは
  引き継がれないため、移行時はzip書き出しやgit push等の
  バックアップが必要

## 開発

```sh
git clone --recurse-submodules https://github.com/aokpc/code-static.git
# 既存クローンでは: git submodule update --init
npm install
npm run dev        # http://localhost:5173 （COOP/COEPヘッダ付き）
npm run typecheck
npm run check-i18n # ja/enカタログのキー・placeholder一致検査
npm run test:avfs  # 実行基盤のテスト（node --test）
npm run build      # dist/ に出力（SWのバージョン/プリキャッシュ一覧を注入）
npm run preview
```

開発環境: Node.jsはVite 8 / TypeScript 7の要求に従う
（Node 20.19+ / 22.12+ が目安）。依存はpackage.jsonで
バージョン固定（@codingame系は完全固定）。
ツールチェーン更新時は `src/core/toolchain.ts` のバージョンと
SHA-256照合値を合わせて確認する。
初期ファイル・avfs-files・feature-docsのzipは
`scripts/build-*-zip.py` で決定的に生成し、原本との一致を
テストが検証する（再生成忘れ検出）。

ヘッドレスChrome QAは `scripts/qa-browser.mjs` の標準手順
（中継プロキシ経由＋証明書エラー無視）で実CDNへ到達できる。
到達確認は `node scripts/qa-cdn-smoke.mjs`。

## デプロイ

### IDE本体（Cloudflare Pages / GitHub Pages）

現行配信はCloudflare Pages `code-static.pages.dev`（mainへの
pushでデプロイ）、旧版はGitHub Pages
`aokpc.github.io/code-static/` である。旧版はアーカイブ用
ブランチ `legacy/github-io` から配信され、mainへのpushだけでは
旧版の内容は変わらない（main側ワークフローが旧版ブランチを
checkoutして再デプロイする）。旧版へ修正を入れる場合は
`legacy/github-io` へcommit・pushしたうえで、mainへpushするか
main側ワークフローを手動実行して再デプロイする。
新実行基盤（async-vfs）はmainのみで、旧版はSAB無し対応の
凍結版として、共通バグ修正だけを個別に取り込む。

- Cloudflare Pages: Workers & Pages → Pages → Connect to Gitで
  リポジトリを接続し、本番ブランチ `main`、ビルドコマンド
  `npm run typecheck && npm run build`、出力ディレクトリ `dist`、
  環境変数 `NODE_VERSION=24` とする
- GitHub Pages: Settings → Pages → Source を「GitHub Actions」にし、
  `.github/workflows/pages.yml` がbuildしてデプロイする
  （`base: './'` のためプロジェクトサイトのサブパス配信でも動く）

COOP/COEPは静的ヘッダで単一値に固定せず、Service Workerが
ブラウザ別に後付けする（Chromium/Firefoxはcredentialless、
WebKitはrequire-corp）。本体のビルド・デプロイに
サブモジュール内容は不要。旧ドメイン `staticode.f5.si` は
ルートのみ現行URLへ301リダイレクトする（サブドメインは対象外）。

### プレビューホスト / aptプロキシ（サブモジュール）

- `preview-host/`（aokpc/code-static-prev-host）: Cloudflare Pages
  `code-static-prev-host.pages.dev` で配信する。手順は
  [preview-host/README.md](preview-host/README.md)
- `apt-proxy-worker/`（aokpc/code-static-apt-cors）:
  Cloudflare Worker単一ファイル。許可リスト方式で公式ミラーのみ中継。
  手順は [apt-proxy-worker/README.md](apt-proxy-worker/README.md)

サブモジュールを更新する場合は、先にサブモジュール側リポジトリへ
commit・pushし、次に本体で参照コミットをcommitする。

## 構成

`src/` は機能別に階層化している（core / shell / avfs / arduino /
collab / git / preview / deb / node / lsp / workers / i18n。
入口の `src/main.ts` のみ直下）。

- `src/main.ts` … 表示言語を決めて本体を読み込むブートストラップ
- `src/core/` … workbench初期化、仮想FS、フォルダマウント、
  初期ワークスペース・初期ファイル（initial-files）、
  avfs-files zip展開、内蔵拡張定義、VSIX、アップロード、
  デバッグ情報、軽量プリセット、キャッシュ削除、CDN照合、
  ツールチェーンURL単一定義（toolchain.ts）
- `src/shell/` … シェル本体、実行系メイン側、疑似ターミナル
  （line-redraw-core含む）、SABチャネル
- `src/avfs/` … async-vfs実行基盤（VFSデーモン・ProcessManager・
  Node/WASI/ELF/Python/clang/Javaランタイム・Wayland表示基盤・
  localhostソケット・guestスタブ・Pythonシム）
- `src/workers/` … Arduino / エミュレーターWorker
- `src/lsp/` … LSPクライアント、VSCode API橋渡し、clangd / Pyright起動
- `src/git/` … シェルgit（手動マージ含む）、SCM統合、トークンの
  ホスト紐付け
- `src/preview/` … プレビュー配信の実体とUI
- `src/collab/` … 共同編集（ファイル同期・チャット・共有ターミナル）
- `src/arduino/` … Arduinoコンパイル・書き込み・ライブラリ管理・
  example・シリアルUI・エミュレーター連携・diagram.jsonエディター
- `src/deb/` … .debインストール（dpkg / apt、rootfs管理）
- `src/node/` … npmコマンドとNodeホスト委譲
- `src/i18n/` … メッセージカタログ（messages.ja.ts / messages.en.ts）
- `src/sample-workspace/` … 初回seedファイル（README.md等）
- `docs/features/` … 追加実装機能ごとのmd（初期ファイルzipの原本）
- `public/coi-serviceworker.js` … Service Worker
  （COOP/COEP後付け + PWAキャッシュ。ビルド時にバージョン・
  プリキャッシュ一覧・ツールチェーンURL・MIME表を注入）
- `public/lsp/clangd.worker.js` … clangd.wasm実行用classic Worker
- `public/avfs-files/` / `public/feature-docs/` / `public/pyside6/` /
  `public/tkinter/` … 同一オリジン配布資産（zip・分離パッケージ）
- `preview-host/` / `apt-proxy-worker/` … Gitサブモジュール
- `deb-wasm-em/` … ユーザーwasmコマンド（wasm-em / wasm32 .deb）の
  設計・生成方法と実例（uplatex-wasm / wcount-wasm .deb。
  GitHubから手動ダウンロード）
- `scripts/` … zip生成、.deb生成、カタログ検査、QA補助、アイコン生成

検証用フック `window.__codeStatic` は通常設置されず、URLに
`?testhook=1` を付けるか localStorage `code-static.testHook`=`1`
のときだけ公開される。

### スマホ版（軽量）

スマホ版は軽量版とworkbench版の2種があり、利用者が選べる。
軽量版は高速起動で、SAB不可でも閲覧・編集保存・同期・診断が
使える。workbench版は全機能だが起動とメモリが重く、SAB必須。
両者は同一オリジンでワークスペース・設定・拡張・トークンを共有し、
互いの画面から移動できる（未保存があれば保存確認が出る）。
小画面でIDE本体を開くと両方の誘導通知が出て、前回使った方が
先頭ボタンになる（強制遷移はしない）。

https://code-static.pages.dev/mobile に、スマホの小画面・タッチ操作
向けの軽量版がある。ファイル一覧→単一エディタ→ターミナル→表示の
下部タブ構成で、タップ対象は44px目安、ソフトウェアキーボード表示時は
高さに追随し、ターミナルにはCtrl/Esc/Tab/矢印等の修飾キー行がある。
IDE本体のコマンド「code-static: スマホ版（軽量）を開く」からも
開ける。画面上部の「workbench版」からworkbench版へ移動できる。

- 同一オリジンのため、ワークスペース（OPFS/IndexedDB）・
  Drive/Dropbox接続トークンはIDE本体・workbench版と共有される
- シェルと実行系（Python / Node / C・C++ / ELF / Java / git /
  apt・dpkg）はIDE本体と同じ部品を使う。エディタの実行ボタンは
  .py / .js / .c / .cpp / .sh に対応する
- GUIプログラムは表示タブ相当の表示ビューに出る
  （タップ=クリック、ドラッグ、長押し=右クリック）
- 軽量構成: 拡張機能・SCM・デバッグは無く、Pythonの
  事前起動もしない。実行系Workerは使う時だけ起動する。
  シンタックスハイライトは自前簡易トークナイザで
  C/C++・Python・JS/TS・シェル・JSON・HTML/CSSに対応する
  （拡張子判定、不明言語と256KB超はプレーン表示）
- Drive/Dropbox同期ボタンと競合一覧（ローカル/リモート採用）を
  持つ。同期ロジック・トークン・baselineはIDE本体と共有し、
  同時同期はロックで止める。3-wayマージエディタ・変更履歴・
  復元はIDE本体のみ
- .py / .pyi を開いた時だけPyrightを遅延起動し、診断のみ表示する
  （エディタ下部の診断リスト、タップで該当行へ移動、行番号の色付け。
  補完・ホバー・定義ジャンプ・clangdは無し）。別言語ファイルへ
  切り替えて3分経つと停止する。設定は既定値
  （typeCheckingMode=standard）で、IDE本体のsettings.jsonは読まない
- C/C++ファイル（.c/.h/.cpp/.cc/.cxx/.hpp/.hh）編集中は、変更時
  1秒間隔でドライコンパイル（構文チェックのみ）し、構文エラーを
  Pyright診断と同じリストへ表示する。未保存内容が対象で、実ファイルは
  上書きしない（同ディレクトリの一時ファイル経由、実行後に削除）。
  コマンドは設定 `code-static.mobile.c.compileCommand` で変更でき、
  `{file}`へ一時ファイル、`{dir}`へ実ファイルのディレクトリが入る。
  既定は単純clang（`clang -fsyntax-only {file}`、C++はclang++）。
  空文字で無効。設定変更はスマホ版のリロード後に反映される
- エディタの改行は現在行のインデントを引き継ぎ、開き括弧や
  Pythonの行末`:`の後では一段深くなる。Backspaceはインデント末尾で
  一段分まとめて消す。Cmd/Ctrl+ZでUndo、Cmd/Ctrl+Shift+Zと
  Ctrl+YでRedo（エディタ上部のボタンでも可）
- SharedArrayBuffer不可環境では、ファイル閲覧・編集保存、
  Drive/Dropbox同期、Pyright診断だけの縮退動作になる
  （実行・表示は不可。PyrightはSAB不要）。iOS Safariは15.2以降で
  cross-origin isolation成立時のみSABが使える。COOP/COEPは
  IDE本体と同じService Workerが後付けし、WebKitではCOEP
  require-corpになる
- SharedWorker不可環境（iOS 16未満等）では単一タブ方式へ落ちる。
  その場合、IDE本体とスマホ版を同時に開くと後から開いた側が
  FSへ接続できない場合がある
- 旧版（github.io）にはスマホ版は無い（別オリジンでデータ共有
  できないため）

### スマホ版（workbench・全機能）

https://code-static.pages.dev/mobile-workbench に、VSCode workbench
自体をスマホ用構成（単一エディタグループ、サイドバー・パネル初期
非表示、ミニマップ・パンくず無効、フォント拡大、アクティビティバー・
ステータスバー非表示、下部タッチバー）で起動するworkbench版がある。
ハイライト・LSP（補完・ホバー・clangd含む）・SCM・拡張機能・
Drive/Dropbox同期UI等はIDE本体と同じものが使える代わりに、起動と
メモリは軽量版（/mobile）より重い（転送量約22MB、JSヒープ
約133〜150MB。軽量版は約8.3MB・約43〜45MB）。実機では
「使えないほどの重さではなかった」ことが確認されている
（2026-12-20、機種・ブラウザ詳細は不明）。
IDE本体のコマンド「code-static: スマホ版（workbench・全機能）を
開く」からも開け、下部タッチバーの「軽量版」から軽量版へ移動
できる（未保存があれば保存確認が出る）。レイアウト状態はIDE本体と
共有せず、ページ内だけに保持する（リロードで初期レイアウトへ
戻る）。設定は共有されるため、settings.jsonで明示した項目は
スマホ用既定値より優先される。SAB必須で、不可環境では旧版案内
画面で止まる（縮退動作は無い。その場合は軽量版を使う）。
両版を同時に開いてもワークスペースは共有されるが、同じファイルを
両方で未保存のまま編集すると後から保存した方で上書きされる。
Drive/Dropboxの同時同期はロックで止まる。

## 制約・未検証

- 対象ブラウザは現行のChrome / Edge / Firefox / Safari
  （ES2022以降、Service Worker、Cache Storage、IndexedDB、
  WebAssembly、モジュールWorkerが前提）。
  現行版はSharedArrayBuffer（cross-origin isolation）必須で、
  未対応環境では起動せず旧版への案内画面が出る
- 機能ごとの追加前提: フォルダを開く=File System Access API
  （Chrome / Edgeのみ）、Arduino書き込み・pyserial実ポート=
  WebSerial（同）、共同編集=WebRTC
- Node拡張は現行版のみ（旧版はWeb拡張のみ）。大型のNode拡張は動作が
  重く、実質的には使えません。vscode APIは主要面のみで、
  debug / tasks / scm / notebooks / authentication / chat / lm / tests 等は
  未実装（呼ぶと未実装エラーになる）。ネイティブモジュール（.node）は
  使えない。内蔵拡張の無効化反映はリロード時
- 実行系は共有FS全体（/home・/tmp・/mnt・rootfs overlay）を
  直接見る。Cはwasm32出力のみでELFは生成できない。
  Node.js互換・シェル互換には天井があり、実物との完全互換ではない
- 外部変更（/mnt）の検知はポーリングのため最大3秒遅れる。
  .git / node_modules配下と5000件超は対象外。判定はmtime+sizeのみ
- LSP対象はワークスペースと /mnt 配下のみ。
  clangdのcompile_commands自動生成は起動時点のソース一覧が基準で、
  後から現れたArduinoファイルでは再起動が要る場合がある
- デバッガ、tasks.json、Remote SSH / Dev Containers、
  Settings Sync等のVSCode機能はない。LaTeXはハイライトのみで、
  組版はuplatex-wasm .deb（deb-wasm-em/examples/、手動導入）の
  uplatex / dvipdfmxで行う（標準パッケージ群収録、詳細は deb-wasm-em/examples/uplatex-wasm/README.md）
- スマホ版の実機（iOS Safari / Android Chrome）での動作、
  SAB成立可否、長押し選択、ソフトウェアキーボード実挙動、
  タブメモリ上限での強制終了有無は未検証
- 未検証範囲: Safari実機でのIDE全体（表示・PySide6/QThread・
  初期ファイル世代移行等の一部）、Google Drive実アカウントでの
  同期対象変更後の操作、pyserial実シリアル機器、
  実リモートへのgit pull競合（fetch+merge経路はコード共通）、
  削除/変更競合（DU/UD）の実地フロー、GTK等の本格的Xクライアント

## 使用ライブラリ

### 同梱（npm依存、distに含まれる）

| ライブラリ | 用途 | ライセンス |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 ほか @codingame系 | VSCode workbench・サービス・default-extension（LaTeX含む）・日本語パック | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | 仮想FS | LGPL-3.0-or-later |
| isomorphic-git 1.45.10 / buffer 6.0.3 | git | MIT |
| yjs 13.6 / y-webrtc 10.3 | 共同編集 | MIT |
| acorn 8.15 / semver 7.8 | ESM指定子書き換え / npm semver解決 | MIT / ISC |
| esbuild-wasm 0.28.2 | TypeScript/JSX変換（遅延ロード、wasm 14MB） | MIT |
| Vite 8.3.5 / TypeScript 7（dev） | ビルド・型検査 | MIT / Apache-2.0 |

### CDN・同一オリジンから遅延取得（SWキャッシュ対象）

| 資産 | 用途 | ライセンス |
|---|---|---|
| YoWASP clang（jsDelivr） | clang/clang++、sysrootヘッダ | Apache-2.0（LLVM例外付き）等 |
| Pyodide 314.0.8（jsDelivr） | Python実行・pip・pygame-ce 2.5.7 | MPL-2.0 |
| @decompme/clangd-wasm-core-small 23.1.5（unpkg） | clangd | Apache-2.0（LLVM例外付き） |
| browser-basedpyright / basedpyright 1.40.2（jsDelivr） | Pyright・typeshed | MIT |
| blink fork（同一オリジン） | Linux ELF実行（x86-64） | ISC |
| OpenJDK 21 Zero（同一オリジン、分割配置） | Java実行・javac | GPL-2.0（Classpath例外付き） |
| Tcl/Tk 9.0.5 + Noto Sans CJK JPサブセット（同一オリジン） | tkinter本家・日本語フォント | Tcl/Tkライセンス / OFL-1.1 |
| PySide6 6.12.1（同一オリジン分離配布、対応ソース同所） | Qt（任意有効化） | GPL-3.0-only |
| @horang-corp/avr-gcc-wasm 0.2.0（jsDelivr） | avr-gcc / binutils | GPL-3.0 |
| Arduino core / avr-libc / Wire / SPI / Servo / LiquidCrystal / examples | Arduino資産 | LGPL-2.1+ / BSD系等 |
| xz-decompress / fzstd（jsDelivr） | .deb展開 | MIT |
| pdfjs-dist 6.5.438（jsDelivr） | PDF表示（pdf.js） | Apache-2.0 |
| @wokwi/elements 1.9.2（jsDelivr） | diagram.jsonエディターの部品画像 | MIT |
| avr8js 0.21.1（jsDelivr） | Arduinoエミュレーター | MIT |
| Open VSX（open-vsx.org） | 拡張機能ギャラリー | 各拡張のライセンス |
| cors.isomorphic-git.org | gitリモート用公共CORSプロキシ | — |

旧回路エミュレーター avr-circuit-emu（CircuitJS1使用）は廃止・
凍結し、エミュレーターはIDE内蔵（avr8js）になった。
CircuitJS1由来コードは本リポジトリに無い。

## ライセンス

自作部分は MIT ライセンス（`LICENSE`）です。同梱・取得する
第三者部品には各部品のライセンスが適用されます。一覧と義務は
`THIRD_PARTY_NOTICES.md` を参照してください。
