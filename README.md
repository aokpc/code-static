# browser-ide

[English](README-en.md)

ブラウザだけで動く、vscode.dev風の静的ページIDE。
仮想シェル / 仮想FS / 実フォルダ編集 / C(clang) / Python / Node.js /
Linux ELF / Arduino / git / 共同編集までを、サーバーなしで実現する。
設計の詳細と経緯は [DESIGN.md](DESIGN.md) を参照。

エディタ基盤は @codingame/monaco-vscode-api（本物のVSCode workbench埋め込み）。
配信は静的ホスティングのみで足りる（現行: Cloudflare Pages
https://code-static.pages.dev/ 。旧版はGitHub Pages
https://aokpc.github.io/code-static/ に残し、起動時に新版への
案内を出す。旧ドメイン staticode.f5.si は現行URLへ
リダイレクトする）。

## できること

### エディタ・UI

- VSCode workbenchそのもの（エクスプローラ・タブエディタ・ターミナル・
  SCM・拡張機能ビュー等）。日本語/英語UI切替
  （設定 `browser-ide.locale`、既定ja。初回起動時のみ `?lang=en` /
  `?lang=ja` でも指定可。既存ユーザーの設定は上書きしない）。
  自前メッセージは型付きカタログ（`src/i18n/`、ja/en）に集約され
  表示言語に追従する
- C / C++ / Python / Markdown / JSON / HTML / CSS / JavaScript /
  TypeScript のシンタックスハイライトと言語機能
  （HTML/CSS/JS/TSは公式default-extension、対象ファイルを開くまで
  遅延ロード）
- LSP（言語サーバもWorker内のみ、対象ファイルを開いたときに遅延起動）:
  - C/C++: clangd 23.1.5。診断・補完・hover・定義ジャンプ・
    シグネチャヘルプ・セマンティックハイライト。
    compile_commands.jsonが無いルートには既定フラグ（wasm32-wasip1前提）を
    生成し、既存のcompile_commands.json / .clangd は尊重する。
    Arduino向け.ino/.cpp/.hはAVR向けフラグで解析する
  - Python: basedpyright 1.40.2。診断・補完・hover・定義ジャンプ・
    セマンティックハイライト。pipで入れたパッケージもimport解決・補完対象
  - 定義ジャンプ先のsysrootヘッダ（`/sysroot`）・typeshedスタブ
    （`/typeshed-fallback`）・Arduinoヘッダ（`/arduino`、`/libraries`）を
    読み取り専用でエディタに供給する
  - ステータスバーに起動状態を表示。設定
    `browser-ide.lsp.clangd.enabled` / `browser-ide.lsp.pyright.enabled`
    で無効化できる。サーバが落ちてもエディタ本体は壊れない
- 拡張機能: 標準の拡張機能ビューでOpen VSX（open-vsx.org）から
  検索・インストール・有効化/無効化・アンインストール
  （Microsoft Marketplaceは規約上使わない）。
  .vsix手動インストール（ファイル/URL、信頼確認ダイアログ付き）にも対応。
  **動くのはWeb拡張のみ**で、ネイティブ・Node依存の拡張は入らない。
  自動更新は既定で無効。
  **セキュリティ注意: インストールした拡張のJSはワークスペースへ
  アクセスできる。信頼できるものだけ入れること**
- 内蔵機能は機能ごとの内蔵拡張に分割され（core / terminal / clang /
  python / clangd / pyright / git / preview-server / preview-ui /
  workspace / collab / arduino / elf / deb / node 等）、
  拡張機能ビューの@builtinに一覧表示され個別に無効化できる
  （反映はリロード時）。アクティビティバーには共同編集・Arduino・
  拡張機能一覧（内蔵含む）のアイコンがある
- PDF表示: .pdfファイルを開くと内蔵PDFビューア（pdf.jsをCDNから
  遅延取得、ページ画像描画・ズーム・ファイル変更時の再描画）で表示する。
  Open VSXのvscode-pdf（tomoki1207.pdf）はnode-main拡張のため
  このIDEでは動かない（下記DESIGN参照）
- Jupyterノートブック: .ipynbファイルを開くとVSCode標準の
  ノートブックUIでセル（code/markdown）の表示・編集・保存ができ、
  codeセルは既存Python（Pyodide）Workerで実行できる
  （変数はセル間で保持、最後の式・display()・matplotlib図・input()対応、
  カーネル再起動・出力クリア・新規作成コマンド付き）。
  公式Jupyter拡張はカーネルを同梱せずリモートサーバ前提のため
  改造せず、Notebook APIで内蔵拡張として実装した（DESIGN参照）。
  開くときに信頼確認ダイアログが出る。ipywidgets・デバッグ・
  Python以外のカーネルは未対応
- 軽量設定プリセット（描画・メモリ負荷を下げる設定一式の適用/復元）、
  デバッグ情報表示（SW状態・拡張記録・各Worker状態）、
  キャッシュ全削除コマンド、PWAインストール対応

### ファイルシステム

仮想FSはZenFS（@zenfs/core + @zenfs/dom）が中核で、
エディタ保存・シェル操作のどちらも同じFSに直結する。
`/home` の実体はVFSデーモンWorkerが所有し、エディタ・シェル・
新実行基盤（async-vfs）のプロセスが同じ実体を共有する。

- `/home` … OPFSで永続化（既定。OPFS不可時はIndexedDBへ自動
  フォールバックし、その旨を起動時に通知）。旧ワークスペース
  （IndexedDB `browser-ide-home`）は移行されず旧版側に残るため、
  新版は新規ワークスペースで開始する。必要なファイルは旧版で
  開くかzipエクスポート/インポート・git cloneし直しで持ち込む。
  設定 `browser-ide.runtime.fs.backend`（opfs / indexeddb）で
  実体を切り替えられるが、もう一方の実体のファイルは自動では
  戻らない（変更はリロード後）。VSCodeユーザーデータ・拡張記録・
  gitトークンは従来どおりIndexedDB側。ワークスペース実体は
  `/home/user/workspace`（`~/workspace`）。サンプル
  （README.md / main.c / main.py / main.js / main.mjs / site/）は
  空のときだけ初期投入し、既存ワークスペースは上書きしない。
  `~/.bashrc` と `~/.bash_history` もここ
- 初回起動時に開くワークスペースは `~/workspace`
  （`/home/user/workspace`）。既存のworkspaceファイルがある場合は
  その保存済みfoldersを尊重し、上書きしない
- `/workspace` … `/home/user/workspace` へのシンボリックリンク
  （互換用）
- `/tmp` … VFSデーモン所有（実行プロセスと同一実体。
  デーモン起動時に空になる）
- `/mnt/<名前>` … 開いた実フォルダ（直接編集。Chrome/Edgeのみ。
  ハンドルはIndexedDBに保存され再訪時に権限再付与で復元できる。
  VFSデーモン内WebAccessとしてマウントされ、新実行基盤の
  プロセス・他タブからも同じ実体が見える。
  外部変更はデーモン側3秒間隔ポーリングで検知）
- 複数タブ同時利用可（リーダータブがVFSデーモンを所有し、
  他タブはSharedWorker経由で同じワークスペースを共有する。
  リーダーを閉じると別タブが引き継ぐ。SharedWorker / Web Locks
  が無い環境では1タブのみ）
- フォルダアップロード（webkitdirectory方式。File System Access
  非対応ブラウザでも可。進捗・キャンセル・衝突確認付き）

### シェル

疑似ターミナル「Browser IDE Shell」。help / echo / printf / ls / cat /
pwd / cd / mkdir / touch / rm / cp / mv / ln / tree / grep / wc / head /
tail / env / export / alias / source / bash / sh（スクリプト・-c・
パイプ入力・サブシェル分離）/ which / chmod / test / clear / whoami /
date 等。`chmod [-R] <mode> <path>` は8進数（755等）とシンボリック形式
（u+x等）に対応し、権限ビットは/home実体のinodeに保持され永続化される
（`ls -l` に `-rwxr-xr-x` 形式で表示）。shebang付きスクリプトは
`./script.sh` で直接実行できる（実行権限が必要。無い場合は126で
Permission denied相当のエラー。`#!/usr/bin/env python3` 等は
対応する実行系へ委譲。rootfs/PATH上のshスクリプトも名前だけで実行可）。
clangのリンク出力・.deb展開ファイル・npm binシムには実行ビットが付く。
パイプ・リダイレクト（`>` `>>` `<` `2>` `2>&1`）・`&&` `||` `;`・`$?`、
制御構文（if/while/until/for/case、break/continue/shift）、
コマンド置換（`$(...)` とバッククォート）、パラメータ展開
（`${var:-既定}`・`${var#pattern}` 等）、算術展開 `$((...))`、
単語分割・glob展開（`*.txt`）、サブシェル `(...)` に対応し、
一般的なshスクリプト（ps2pdf等）がそのまま動く。
行編集（Ctrl+A/E/K/U/W、Alt+B/F/D、履歴、全角文字対応）、
色付け（プロンプト・ls種別・grepマッチ・入力行ハイライト。
NO_COLOR / 設定 `browser-ide.shell.color` で無効化可）。
起動時に `~/.bashrc` を読み込み、履歴は永続化される。
コピー/ペーストは Cmd+C / Cmd+V（Mac）、Ctrl+Shift+C/V。

### 実行系

いずれも専用Workerで遅延ロードし、async-vfs 新実行基盤
（ProcessManager + デーモンWorker所有の共有FS）で実行する。
実行前ファイル収集（スナップショット方式）と収集範囲・上限設定
（旧 `browser-ide.fs.collect*`）・engine切替設定
（旧 `browser-ide.runtime.<runtime>.engine`）は撤去済みで、
全実行系が共有FSを直接読み書きする（エディタ編集も実行中
ゲストからそのまま見え、書き込みも即座に反映される）。
同時実行は実行系ごとのpool上限
（`browser-ide.runtime.pool.*`）で制御され、パイプラインは
全段同時実行・ジョブ制御に対応する。
例外はJava GUIのcopy/overlayモード（ページ内実行）のみで、
cwdツリーのスナップショット入出力を使う
（内部上限2000ファイル/64MB固定）。
SharedArrayBuffer（cross-origin isolation）が必須で、
未対応ブラウザでは起動せず旧版
（https://aokpc.github.io/code-static/）への案内画面が出る。
対話stdinはSABリング + Atomics.waitのブロッキングチャネル。

- **C/C++**: `clang main.c -o a.out && ./a.out`。
  YoWASP clang 22 をWorkerでCDNから遅延ロード（以後キャッシュ）。
  `./a.out` はWASIで実行。
  scanf等の対話入力、argv、cwd配下ファイルI/Oに対応。wasm32のため
  `sizeof(long)==4`。Ctrl+Cで停止できる。
  `clang -shared foo.c -o foo.so` でEmscripten互換サイドモジュール
  （.so形式wasm）を生成でき、Pythonから `ctypes.CDLL("./foo.so")` で
  呼べる（clang++も可、C++ STL・例外・setjmp対応）。
  `wasm-ld` コマンドも直接使える。
  YoWASP `llvm.core.wasm` を直接WASI実行し、sysrootは `/usr` への
  overlayマウント（展開・投入なし）、共有FS直接・同時実行
  （既定2並列）でコンパイルする。初回のみ約30MB取得
  （展開後約104MB、SHA-256照合、以後キャッシュ）。
  生成wasmはそのまま `./a.out` 実行・`-shared` の `.so` は
  Python ctypes で使える。termios/spawn等のguestスタブは
  `/usr/include/`（ヘッダ）と `/usr/share/avfs-guest/`（ソース）に
  あり、スタブソースを一緒にリンクして使う。
  制約: wasm32出力のみ（ELFは生成できない）、
  C++例外は通常リンク不可（`-shared` では生成可）、
  ドライバ引数は対応範囲外を明示エラーにする
  （依存ファイル生成 `-MF` 等は未対応）。
  制約: Pythonと同一メモリ空間で
  動くため.so側のバグでPython全体が落ちる、ヘッダはwasi流用のため
  errno（`__errno_location` 経由が正）・pthread型等にABI差異の罠がある、
  スレッド未検証、Safariのwasm例外処理未検証
- **Python**: `python main.py` / `-c` / `-m` / REPL。Pyodide 314.0.8
  （Python 3.14.2）をCDNから遅延ロード。input()対話、traceback、
  終了コード対応。`pip install/uninstall/list/freeze/show`
  （micropip経由、`python -m pip` も可）で入れたパッケージは
  `~/.local/lib/python3.14/site-packages` に永続化される
  （pure Python wheelとPyodide公式パッケージのみ）。
  共有FS直接・同時実行・warm pool（既定2個、常駐メモリ
  約+130〜150MB、`browser-ide.runtime.python.warmPool` で
  調整・無効化可）・threading協調実行シム（JSPI前提）。
  Jupyterセルもカーネルセッション実行になる。
  `subprocess.run` / `Popen`（capture_output・input・text・check・
  timeout・communicate・poll・wait対応）はspawn委譲で子プロセスを
  起動し、シェルで実行できるもの（ELF・wasm・clang・node・git・
  python等）が動く。cwdがPythonマウント範囲
  （/home・/tmp・/mnt）外の場合は明示エラー。
  **セキュリティ注意: `import js` の直接ブリッジは無効化してあるが
  完全なサンドボックスではない。信頼できないPythonコードは実行しないこと**
- **Node.js（独自互換実装）**: `node [script.js] [args...]`
  （引数なしでREPL、`-e`/`-p`、`--input-type=module`、パイプ入力）と
  `npm install <pkg>[@version]` / `npm install` / `npm uninstall` /
  `npm list` / `npm run <script>` / `npm test` / `npm start` /
  `npm exec <bin>`。専用Worker上でV8が直接JSを実行しNode API互換層を被せる。
  CommonJS require解決とESM（.mjs、type:module、top-level await、
  import.meta、動的import、CJS相互運用）に対応。
  TypeScript（.ts / .mts / .cts / .tsx / .jsx）も実行でき、
  esbuild-wasm（MIT、遅延ロード）で変換する。型検査はしない。
  `./foo.js` が `./foo.ts` を指すNodeNext形式のimportも解決する。
  npmはregistry.npmjs.orgから取得し、semver解決・integrity（SHA-512）
  照合・package.json / package-lock.json書き出し・binシム配置まで行う。
  scriptsはpre/post含めIDEシェルで実行し、node_modules/.binを
  PATH先頭に置く。node_modulesはワークスペース内に永続化される。
  http / https疑似サーバに対応し、`app.listen(3000)` のような
  expressサーバはプレビューSW経由のURL（ターミナルに表示）で
  ブラウザから表示できる（同一オリジン版のみ、応答はバッファリング、
  WebSocketは未対応）。localhost宛のfetch / http.getは自サーバへ回る。
  child_process（spawn / exec / execFile / fork＋同期版）は
  IDEシェルへ委譲され、シェル組み込み・python・clang・npm・
  node（別Worker）が子プロセスとして動く。
  worker_threads（Worker / parentPort / workerData / MessageChannel、
  eval Worker含む）は入れ子Workerで実行し、子のファイル変更は
  親とホストへ反映される。streamはobjectMode・backpressure・
  pipeline・async iterator・Web Streams変換等に対応する。
  標準モジュールは process / Buffer / console / timers / path / events /
  util / stream / assert / url / querystring / string_decoder / os /
  tty / readline / crypto（createHash / createHmac / PBKDF2 /
  scrypt / HKDF等）/ http / https / child_process / worker_threads /
  zlib（非同期）/ module のサブセット。
  未対応: dns / tls等の
  ネットワーク・プロセス系、ネイティブアドオン（.node）、
  installスクリプト実行、CJSからのrequire(ESM)。
  未対応は理由付きエラーになる
- **Linux ELF**: `./prog.elf` / `elf <file> [args]`。
  blink fork（x86-64ユーザーモードエミュレーション）を
  同一オリジン資産から遅延ロード（初回のみ約8MB）。x86-64 ELFのみ。
  静的リンクmusl/glibcと動的リンクglibcに対応。
  scanf対話、argv/env、ファイルI/O、終了コードが使える。
  ncurses等の対話型TUIにも対応（代替画面検出でraw入力へ切替、
  画面サイズは起動時のターミナル寸法をCOLUMNS/LINESで渡す）。
  IDE内clangはwasmターゲット専用のためELFは生成できず、
  持ち込みELFの実行が前提。
  共有FS直接・rootfs overlay・同時実行・パイプライン同時実行・
  ジョブ制御に対応する。
- **Java**: 設定 `browser-ide.runtime.java.enabled`（既定true）で
  `java Main.java` / `java -jar app.jar` / `java -cp classes Main` /
  `javac Main.java` が使える（OpenJDK 21 Zero/Emscripten、
  emscripten-forge prelinked runtime。初回のみ同一オリジンから
  約66.5MB取得＋SHA-256照合、以後キャッシュ）。
  headless実行（javac・`-version`・headless指定含む）はWorkerで
  共有FS直接・Ctrl+Cでkill可能（1プロセス約464MB級、同時実行既定1）。
  GUI（AWT/Swing）の扱いは下の「GUI実行（Wayland仮想ディスプレイ）」参照。
  stdout/stderrは行単位、Safari実機未検証

#### GUI実行（Wayland仮想ディスプレイ）

Waylandコンポジタ核＋XWaylandシムによる仮想ディスプレイを
エディタタブ（表示タブ）として持ち、Python / Java / C / ELF の
GUIプログラムをその中へ表示できる。設定
`browser-ide.runtime.display.enabled`（既定true）で有効化され、
解像度は `browser-ide.runtime.display.width` /
`browser-ide.runtime.display.height`（既定640×400）で設定できる
（変更は即時反映され、接続済みクライアントへも再通知される。
表示自体はタブへ内接表示するだけだが、表示タブ左下の拡大/縮小
ボタンは比率維持で解像度そのものを10/9倍/9/10倍に変え、
フィットボタンは高さを基準に解像度幅をタブ表示領域の比率へ
合わせる（幅 = 高さ × タブ幅/タブ高さ）。いずれも設定へ
書き戻され、上下限は幅320〜3840・高さ240〜2160）。
表示タブは全プロセス共有の単一タブで、接続だけでは開かず、
ウィンドウ生成（Waylandのmap / X11のMapWindow）を検知して開く。
タブを閉じてもレンダリングが止まるだけでプロセスは継続し
（close要求は送らない）、既存ウィンドウの更新では再表示されず、
新規ウィンドウを開いたときに再び立ち上がる。
canvasフォーカス中はキー・マウスが全てゲストへ配送され
VSCodeキーバインドは効かないため、タブ操作はタブバークリック等で
フォーカスを移してから行う。
ゲストへは `DISPLAY=:0` / `WAYLAND_DISPLAY=/run/user/1000/wayland-0` /
`XDG_RUNTIME_DIR=/run/user/1000` が渡される。
GL描画・GLX/DRI3は未対応、Safari実機のIDE側確認は未検証。

- **Python GUI**: tkinterは本家Tcl/Tk、Qtは本家PySide6で動く
  （自前シムは撤去済み）。
  画像表示系は実OpenCVと競合しないよう `cv2_imshow` として
  分離提供する（pip不要で単体表示も可）。画像処理は
  `pip install opencv-python`（Pyodide公式パッケージ、約11MB）を
  入れて `import cv2` で実OpenCVを使う。実cv2導入済みの状態で
  `import cv2_imshow` すると、cv2のhighgui系15関数
  （imshow / waitKey / waitKeyEx / namedWindow / destroyWindow /
  destroyAllWindows / setMouseCallback / resizeWindow / moveWindow /
  setWindowTitle / getWindowProperty / createTrackbar /
  getTrackbarPos / setTrackbarPos / setTrackbarMax）を内部で
  自動書き換えるため、`cv2.imshow` / `cv2.waitKey` がそのまま使える。
  元の関数は `cv2_imshow.original_cv2_functions` へ退避し、
  `cv2_imshow.restore_cv2()` で戻せる。import時の警告がこの
  使い分けとpip installを案内する。`opencv_imshow` は互換エイリアス。
  pygameはPyodide公式パッケージpygame-ce 2.5.7（wheel約1.5MB、
  コードがpygameに触れる場合に先行取得）で動き、表示・イベント・
  キー・マウスだけを表示タブへ配線するラッパを被せる
  （描画・sprite・font等は実pygame-ceのまま）。
  mixer音声・OpenGL・fullscreen・grab・IMEは未対応で、
  `pygame.init()` は `(2, 2)` を返す。
  `Surface.convert()` / `convert_alpha()` はエラーになる
  （代替は `copy()`）。日本語フォントは同梱しない。
  シリアル通信は pyserial 互換シムで使える（pip不要。
  実 pyserial はブラウザ内でポートを開けないため、実体は
  WebSerial へ中継する）。`serial.Serial('webserial', 9600)` の
  open 時に通知ボタンからポート選択ピッカーを開く。許可済み
  ポートは `serial.tools.list_ports.comports()` の device
  （`webserial:0` 等）でピッカー無しに開ける。同時に開ける
  実ポートはプロセスあたり1つ、WebSerial は Chrome / Edge
  デスクトップのみ。xonxoff / dsrdtr と mark / space パリティは
  未対応。`serial_for_url('loop://')` はループバック。
  `serial_for_url('arduinosim://')` は Arduino エミュレータの
  Serial と通信する（送信はスケッチの Serial 入力へ、Serial
  出力を read できる。エミュレータでスケッチが読み込まれて
  いないと open はエラー、baudrate 等は無視）。
  PySide6 は既定で無効で、`import PySide6` すると設定での
  有効化を促すメッセージを出して止まる。設定
  `browser-ide.runtime.python.pyside6=native` で本家
  PySide6 6.12.1（QtCore / QtGui / QtWidgets のみ、Qml/Quick
  対象外）を有効化できる。本家は GPL-3.0-only の分離配布
  パッケージ（`public/pyside6/`、対応ソースも同所）で、
  native でも `import PySide6` した時点で初めて wheel 約13.4MB を
  取得し、有効化表示もその時に出る（未 import の実行では取得も
  表示もしない）。import した実行の後は Python worker を
  再利用しない。日本語は Noto Sans CJK JP サブセット
  （JIS 第一水準核＋補遺まで・サブセット外は豆腐・IME未対応）。
  取得・有効化に失敗した場合はその import がエラーで止まる。native有効時は公式.pyi
  （QtCore/QtGui/QtWidgets、約224KB）を遅延取得してPyrightへ
  供給し、補完・診断が効く（disabledでは供給しない。
  設定切替時はPyrightが自動再起動して反映される）。
  いずれも `python gui.py` の通常実行で表示タブへ出る。
  tkinterは本家Tcl/Tk 9.0.5固定（Xft+fontconfig+
  Noto Sans CJK JPサブセットで日本語表示可、
  JIS第一水準核＋補遺まで・サブセット外は豆腐・IME未対応）。
  初回のみ資産約9.6MBを取得し、使用後はPython workerを
  再利用しないため次回起動が遅くなる。資産取得に失敗した場合は
  `import tkinter` が失敗する（フォールバックは無い）
- **Java GUI**: `java` コマンドが自動判定する（専用の
  `java-gui` コマンドは無い）。表示タブ有効時の `java` はGUI経路に
  なり、AWT/SwingウィンドウがXWayland経由で表示タブへ出る。
  既定の `browser-ide.runtime.java.guiMode=xwayland` はWorker実行で
  共有FS直接・Ctrl+Cでkill可能。`copy` / `overlay` はページ内実行の
  フォールバックで、強制終了できず協調closeのみ、ファイル入出力は
  cwdツリーのスナップショット＋終了時書き戻しになる。
  `javac` / `-version` / `-Djava.awt.headless=true` / `DISPLAY=''`
  指定は常にheadless実行。表示無効時はAWT/Swingウィンドウは
  表示されない（headless例外になる場合がある）。
  描画再現は最小範囲で、グラブ・セレクション・カーソル・
  クリップボード・IMEは未転送
- **C GUI**: WASIプログラムからWaylandクライアントとして接続する。
  guestスタブ（`/usr/include/` のヘッダと
  `/usr/share/avfs-guest/wayland-client.c`）を一緒にコンパイル・
  リンクして使う（libwayland本体の移植ではなく最小API。
  wl_shm poolはfd+mmapの代わりに `avfs_shm_create_pool()` で作る等の
  差異がある）。`./a.out` の通常実行で表示タブへ出る
- **ELF GUI**: x86-64 ELFがAF_UNIX経由でWayland
  （`/run/user/1000/wayland-0`）/ X11（`/tmp/.X11-unix/X0`）
  クライアントとして接続できる。`./prog.elf` の通常実行で
  表示タブへ出る。X11は最小リクエスト対応のシム経由のため、
  GTK等の本格的なXクライアントは未検証。GLX/DRI3は未対応
#### localhostソケット（TCP/UDP）

同一オリジン内のプロセス同士がTCP/UDPで通信できる
（SABリング＋ホスト中継。アドレスは127.0.0.1のみで、
`localhost` / `0.0.0.0` は同等として扱い、それ以外は
`EADDRNOTAVAIL`。外部接続・DNS・ブロードキャストは無い）。
Node.jsは `net` / `dgram`、Pythonは `socket` シム
（表示チャネル無しでも常時有効。Jupyterセルでも使える）、
C/WASIはguestスタブ（`/usr/include/socket.h` と
`/usr/share/avfs-guest/socket.c` を一緒にコンパイル・リンク）、
ELFは無改造のAF_INET / AF_INET6（::1等は同一localhostへ写像）
で使え、言語を跨いだプロセス間通信もできる。
制限: 同時ソケットは1プロセス8個まで（超過は `EMFILE`）、
TCP bindの `EADDRINUSE` はlisten時に出る、Pythonの
`fileno()` は-1でselect/asyncioのfd経路は未対応、ELFの
blocking待ち中はシグナル割り込み不可、Nodeの
child_process / worker_threads子にはソケットチャネルが
渡らない。Javaのソケットは未対応。
- **dpkg / apt**: `dpkg -i <file.deb>` でDebian/Ubuntuの.deb
  （amd64/all、xz/zst/gz対応）を永続rootfs（`~/.local/rootfs`）へ展開し、
  nano・jq等がPATHから実行できる（TUIも動作。`/usr/games` の `sl` 等も
  名前で実行できる）。rootfsのトップレベルは `/` へシンボリック展開され、
  シェル・エディタからも `/usr/bin/...`・`/etc/...` の形で見える
  （実体は `~/.local/rootfs` 配下のまま。既存の `/home`・`/workspace`・
  `/tmp`・`/mnt` 等と同名のものは展開しない）。
  `man [節] <名前>` でrootfs内のmanページ（`usr/share/man`）を表示できる
  （man-db/groffは使わずroffを最小整形。`-w` でパス表示、`MANPATH` 対応）
  `apt install <名前>` はCloudflare Worker用CORSプロキシ
  （サブモジュール `apt-proxy-worker/`、既定
  `https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`、
  設定 `browser-ide.apt.mirrorUrl`）経由で自動取得する
  （Release→Packages索引→.debのSHA256連鎖照合付き。PGP署名検証はしない）。
  maintainer scriptは実行しない。依存不足は警告＋リンク表示。
  例: `apt install ghostscript` 後、`ps2pdf input.ps` でPDF変換できる
  （blink解釈実行のため1ページでも数十秒かかる場合がある）。
  初回起動時に「追加ファイルをダウンロードしています」の通知を出し、
  nano / find / tar / zip / unzip / vi / vim / make 入りの単一deb
  （約3.1MB、SHA-256照合付き）を
  `~/workspace/browser-ide-cli-tools_1.1+debian13_amd64.deb` へ追加する。
  展開は自動では行わず、`dpkg -i` で導入する。既存ファイルは上書きせず、
  完了後は通知も再取得もしない
- デモプログラム群: 追加実装機能（cv2.imshow / tkinter / Qt /
  socket / serial / pygame / threading / subprocess /
  Node http・net/dgram・child_process / C Wayland・socket・termios /
  ELF Wayland、複合テスト含む）のzip（約1.0MB、SHA-256照合付き）も
  初回起動時に `~/workspace/browser-ide-demos-1.0.0.zip` へ追加する。
  deb導入後に `unzip` で `~/workspace/demos` へ展開する。一覧と
  実行方法は展開後の `demos/README.md`
- 機能ドキュメント: 追加実装機能（tkinter / PySide6 / pygame-ce /
  cv2_imshow / pyserial / localhostソケット / Wayland表示 /
  Java GUI / ELF・make / threading / Node互換 / C guestスタブ等）の
  使い方・実装方法・制限を書いたmd集（原本は `docs/features/`）の
  zipも初回起動時に `~/workspace/browser-ide-feature-docs-1.0.0.zip`
  へ追加する。deb導入後に `unzip` で `~/workspace/feature-docs` へ
  展開する。既に初回追加が完了済みのプロファイルにも、このzipだけ
  一度届く（削除済みのdeb / demos zipは再追加されない）

### Arduino（ATmega328Pのみ、Uno/Nano）

- アクティビティバーのArduinoビューから、ボード選択、新規スケッチ
  （setup()/loop()のみ）、新規example（公式・同梱ライブラリ・
  インストール済みライブラリのexampleを出所別に一覧してコピー）、
  コンパイル、書き込み、シリアルモニタ/プロッタへ進める。
  シェルの `arduino compile/upload/emulate/monitor/new/lib ...` でも可。
  対象スケッチはアクティブタブ等から推測する
- コンパイラはavr-gcc 7.3.0 + binutils 2.42のwasmビルド
  （@horang-corp/avr-gcc-wasm）をCDNから遅延ロードし、Arduino core /
  avr-libc / Wire / SPI / Servo等とリンクして.hexを生成する。
  フラッシュ（上限32256バイト）とSRAM（2048バイト）使用量を表示。
  オブジェクトキャッシュ（内容ハッシュ、IndexedDB）で再コンパイルを短縮。
  コンパイルの各段階（資産取得・ツール取得/wasmインスタンス化・
  cc1plus/avr-as/avr-ld/avr-objcopy実行）は所要時間付きでArduino
  出力チャンネルへ詳細ログを出す。進捗・ログが120秒途絶えたら
  Workerを破棄して1回だけ自動再試行する（Safariで無応答のまま
  止まるケースへの自己回復）
- 書き込みはWebSerial + STK500v1（Uno/Nano 115200bps、Nano旧
  ブートローダ57600bps、DTRリセット・ベリファイ付き）。
  WebSerialはChrome/Edgeデスクトップのみ
- シリアルモニタ（入力欄・行末設定・ボーレート・タイムスタンプ）と
  シリアルプロッタ（Arduino IDE仕様の複数系列・ラベル付き系列・凡例・
  自動スケール）はポートを共有して同時表示できる
- ライブラリマネージャ: 公式索引から名前検索→最新版インストール
  （依存解決、SHA-256検証付き、`~/.local/arduino/libraries/` へ永続化。
  architecturesがavr/allでないものは拒否）。ワークスペース内.zipの
  インポートも可。#includeから検出したライブラリはコンパイルと
  clangd補完・定義ジャンプの対象になる
- 「エミュレーターで実行」: IDE内蔵エミュレーター（avr8js、
  実行時にCDN遅延取得）でコンパイル済み.hexを実行する。
  表示は部品ビュー（@wokwi/elements画像、取得失敗時は自前描画）
  ＋配線表示のみで、配線は接続先ピンのH/L
  （PWMは平均レベル）に応じて光る。回路データはスケッチ
  同フォルダの `diagram.json`（Wokwi形式の部品図。LED／ボタン／
  ポテンショメータ／LCD1602／サーボ等の部品が実行に連動）優先、
  無ければ既定図pin13→抵抗→LED。`circuit.txt`
  （CircuitJS1回路テキスト）は廃止。シリアル出力は
  モニタ/プロッタへ中継される
- `diagram.json`エディター: diagram.jsonを開くとカスタムエディターで
  部品の追加・削除・ドラッグ移動、ピン間接続の追加・削除、属性
  （色・抵抗値・ラベル等）編集ができる。部品は@wokwi/elementsの
  画像で表示され（エディターを開いた時にCDNから遅延取得・SHA-256
  照合。取得できない場合は簡易表示）、属性（LED色・抵抗値等）も
  画像へ反映される。保存は通常のファイル保存で、テキスト編集とも
  往復できる。未対応部品や未知フィールドは保持される

### git

シェルの `git` コマンド（isomorphic-git、ZenFS直結）とSCMビュー統合。

- ローカル: init / status / add / commit / log / diff / branch /
  checkout・switch / merge / restore / reset / rm / mv / config /
  remote / stash / tag / rev-parse / show。各サブコマンドに `-h` ヘルプ。
  .gitignoreを尊重し、サブディレクトリや /mnt 配下でもルートを発見する。
  commit/mergeには作者設定（`user.name` / `user.email` または
  GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL）が必要。cloneには不要
- リモート: clone / fetch / pull / push は公共CORSプロキシ
  https://cors.isomorphic-git.org 経由。
  認証PATは既定ではセッション内メモリのみ。
  コマンド「Browser IDE: Git HTTPSトークンを設定」で明示設定すると
  ブラウザ内IndexedDB（ワークスペース外）に送信先ホストへ紐付けて
  永続保存され、そのホストへの通信でだけ自動使用される
  （他ホストへは送信されない）。ワークスペース・.git/config・
  settings.json・ログには書かない。
  **保存したトークンは平文相当のため、共有端末では使わず
  権限は最小限にすること。公共プロキシ経由である点にも留意**
- SCMビュー: ステージ済み / 変更 / 未追跡グループ、バッジ、
  コミットボックス、diff表示、ステージ操作、ブランチ表示・切替
- 初回clone: URLに `?initgitrepo=https://example.com/foo/bar.git` を
  付けると、そのリポジトリを `/workspace/bar`（URL末尾のリポジトリ名、
  `.git` 除去。同名衝突時は連番で回避し上書きしない）へcloneする。
  初回起動時はサンプルを入れず、cloneしてから起動する（直下は
  リポジトリフォルダのみ）。起動済みの場合はcloneするかダイアログで
  確認し、承認時のみcloneする。
  https URLのみ許可（認証情報の埋め込み不可）。認証が必要な場合は
  保存済みトークン（ホスト紐付け）を使う。clone失敗時は理由を表示し
  通常起動する。パラメーターは処理後にURLから除去される

### Google Drive連携

ワークスペース内の `gdrive` フォルダ（`workspace/gdrive`、固定）とGoogle Drive専用フォルダの同期。`gdrive` 外のファイルは同期対象外。接続は
左下アカウントメニュー「Google Driveにサインイン」または
コマンド「Browser IDE: Google Driveに接続」。認証は専用ページ
（drive-auth）のポップアップで行い、スコープは `drive.file`
のみ（専用フォルダとPicker選択ファイルだけにアクセスし、
Drive全体は読まない）。トークンはブラウザ内に保存され約1時間で
失効、切断で削除される。専用フォルダ名は設定
`browser-ide.drive.folderName`（既定 `browser-ide`）。

- 保存は明示保存が既定で、接続だけではアップロードされない。
  ソース管理ビューの大きなボタン「同期」（同期対象があれば
  件数付き。アップロード単独操作はドロップダウン側）または
  コマンドで実行する。同期はDrive側更新の取り込み（pull相当）を
  含む双方向。
  設定 `browser-ide.drive.autoSave`（既定無効）で自動保存も可
  （間隔 `browser-ide.drive.autoSaveDebounceSeconds`）
- SCMビューに競合・ローカル変更・Drive側更新・未同期を
  グループ表示し、差分表示とエディタの変更行ガターに対応。
  競合は上書きせず残し、クリックで3-wayマージエディタを開いて
  解消できる（ローカル／Drive側採用も可）
- 初回接続時に `workspace/gdrive` を作成し、その直下へ `.gdignore`
  （.gitignore互換）を作成し、除外判定が参照する。
  `.git` / `node_modules` / `__pycache__` は常時除外。
  空フォルダは同期しない
- Picker取込（既存ファイルを個別選択して `workspace/gdrive` へコピー）、
  変更履歴ビュー（過去の版の差分・復元・別名コピー・保持固定）に
  対応。Googleドキュメント等のネイティブ形式は読み書き対象外

### プレビュー配信

コマンド「Browser IDE: フォルダをプレビュー配信」（Ctrl+Alt+V、
エクスプローラ右クリックでも可）で、フォルダをHTTP配信し
エディタタブ（WebviewPanel）と新規タブURLで開ける。
index.html既定、相対パス解決、404表示、ファイル変更の自動検知・
ライブリロード（作成・削除含む）に対応。
配信実体（preview-server）とUI（preview-ui）は別拡張で、
UIを無効化しても配信は止まらない。

- 既定は別オリジン版: 設定 `browser-ide.preview.hostUrl`
  （既定 `https://code-static-prev-host.pages.dev/`）のプレビューホスト
  （サブモジュール `preview-host/`）へファイル群を同期し、そちらの
  Service Workerが配信する。配信コンテンツのJSはIDEオリジン
  （ワークスペース）へアクセスできない。Safariでも埋め込めるよう
  ホスト前段のCloudflare WorkerがCOEP/CORPヘッダを付ける
- 設定を空にすると同一オリジン版: IDEのSWが横取りしてZenFSから直接配信。
  **配信コンテンツのJavaScript実行は既定で拒否する**（CSPで遮断し、
  警告と設定への導線を表示。ライブリロードのみnonceで通す）。
  JSを動かすには設定 `browser-ide.preview.sameOrigin.allowScripts` を
  明示的に有効化する。その場合、配信コンテンツのJSはIDEと同一オリジンで
  動くためワークスペースへアクセスし得る。信頼できる自分のコード専用。
  IDEタブを閉じている間は配信できない
- ホストに接続できない場合は同一オリジン版へのフォールバックを確認する。
  別オリジン版の新規タブ表示は合計700KBまで。
  どちらの版もURLを知る人は閲覧できるため、秘密情報を含む
  フォルダは配信しないこと

### 共同編集

Yjs + y-webrtc。アクティビティバーの共同編集ビューから
共有開始/参加・停止、参加者一覧、招待リンク、チャット（未読表示）、
表示名設定へ進める。ワークスペースのファイル群をリアルタイム同期する
（テキストは文字単位、バイナリ256KBまで、大容量と.git/node_modules除外。
作成・削除、相手のカーソル表示に対応）。
チャットではファイル添付（512KBまで）とエディタ選択範囲の送信
（相手がクリックすると該当行を開く）ができる。
共有ターミナル: ホストのシェル入出力を全参加者へ配信できる
（入力権限は開始時に「閲覧のみ（既定・推奨）」か
「参加者の入力も許可」を選ぶ）。
シグナリングはy-webrtc既定の公開サーバ
（設定 `browser-ide.collab.signalingUrls` で差し替え可能）、
データはWebRTC P2Pで直接やり取りする。
**セキュリティ注意: ルーム名（とパスワード）を知る者は誰でも
読み書きできる。秘密情報を含むフォルダを共有しないこと。
参加時は同名ファイルが相手側の内容で上書きされる。
ターミナル出力は全参加者に見え、入力を許可すると相手が
自分のワークスペースでコマンドを実行できる**

### キャッシュ・オフライン・メモリ

Service Workerは1本（`public/coi-serviceworker.js`）で
cross-origin isolationの後付けとキャッシュを兼ねる。
アプリシェルはビルドごとのキャッシュで保持し、CDNツールチェーン
（固定バージョンURL）は別キャッシュにcache-firstで保持するため、
一度使ったツールはオフライン再訪でも使える。
CDNから取得するJSは既知のSHA-256と照合してから実行する
（wasm資産はライブラリ内部取得のため対象外）。
ハッシュ資産の404等を検知するとキャッシュを掃除して一度だけ
自動再読み込みする自己修復があり、手動復旧用に
「Browser IDE: キャッシュを全て削除して再読み込み」もある
（ワークスペース等のOPFS/IndexedDBデータは消えない）。
IDE自体が起動しない場合は、Service Workerを通らない復旧ページ
`recovery.html`（起動失敗画面のリンク、または
「Browser IDE: 復旧ページを開く（ストレージ消去）」コマンド）から、
ワークスペース・設定・拡張機能・gitトークン・キャッシュ・
Service Worker登録等を項目ごとに、または全て消去できる。

初回ダウンロード量の目安（gzip換算）: アプリ本体約3.6MB
（遅延チャンク含む全体で約13.5MB）、HTML/CSS/JS/TS言語資産約5MB、
clang約27MB（avfs経路は約30MB、展開後約104MB）、Pyodide約6.4MB、clangd約21.6MB（clang取得済みなら
約17.3MB）、Pyright約3.2MB、Java約66.5MB（有効化して初回実行した場合のみ）。
Java以外すべて使うと合計約65MB前後。

大型Worker（clangd / Pyright / TS・HTML言語サーバ / clang / Pyodide）は
常駐しwasmメモリは縮まないため、全部使うとChrome全体で1GB超になる。
アイドル時に大型Workerを停止して解放する
（設定 `browser-ide.memory.idleShutdownMinutes`、既定10分、0で無効。
実行中・REPL中・対象タブ表示中は停止しない。
Pythonのimport済みモジュール・REPL変数は失われる）。

## 教育機関での使用

学校教育でのプログラミング学習に、そのまま使える形を目指している。

- **インストール不要**: ブラウザのサンドボックス内で完結するため、
  端末へのソフトウェア導入や管理者権限が要らない。
  URLを開くだけで全員が同じ環境で始められ、
  「環境構築でつまずく」時間をなくせる
- **iPadでも利用可能**: Chrome / Edge / Safari / Firefoxで動作し、
  GIGAスクール端末やiPadでも同じ教材・同じ手順で授業できる。
  Arduino実機書き込み（WebSerial）はChrome / Edgeのみ
- **アカウント不要・無料**: 登録やログインなしで使える。
  データは原則ブラウザ内（OPFS/IndexedDB）に保存され、
  ワークスペース内容がサーバーへ送られることはない
  （共同編集・プレビュー配信・git push等、明示的に使う機能を除く）
- **オフライン再訪可能**: 初回取得後はService Workerに
  キャッシュされ、ネットワークが不安定な教室でも再訪・実行できる
  （未取得のツールチェーンやパッケージ取得には通信が必要）
- **1つの環境で複数分野**: C / C++（clang）、Python、Node.js、
  HTML/CSS/JSプレビュー、Arduino（コンパイル・書き込み・
  シリアルモニタ/プロッタ・エミュレーター）、Linux ELF実行まで、
  授業ごとに環境を切り替えずに扱える。補完・診断（clangd / Pyright）も
  ブラウザ内で動く
- **共同編集とgit**: 共同編集（カーソル共有・チャット・
  共有ターミナル）でペアワークや教員の巡回指導に使え、
  git連携で提出・履歴管理の学習にもつなげられる。
  `?initgitrepo=` で教材リポジトリを配布して開かせることもできる

導入時の注意:

- 学校等のフィルタリング（i-FILTER等）下で使えるかどうかは、
  配信ドメインのカテゴリ判定と機能ごとの通信先が通るかに依存する。
  **導入前に、実際の学校端末・学校ネットワークでの確認が必須**
  （カテゴリ判定は製品・設定ごとに異なり、ここでは保証できない）。
  現行ドメインはIDE `code-static.pages.dev`、プレビュー
  `code-static-prev-host.pages.dev`、aptプロキシ
  `code-static-apt-cors.aokpcgithub.workers.dev` である
  （エミュレーターはIDE内蔵で専用ドメインはない。
  旧版 `aokpc.github.io` と旧ドメイン `staticode.f5.si`
  （現行URLへリダイレクト）も残る）。
  pages.dev / workers.dev が通る保証もないため、導入前に
  実機確認と、必要に応じて管理者へのカテゴリ照会・
  ホワイトリスト申請を行うこと。経緯は [DESIGN.md](DESIGN.md)
  の「教育機関フィルタリング対策」節を参照
- 通信先の概要（機能を使うときだけ発生し、多くは初回取得後
  キャッシュされる）: ツールチェーンCDN（cdn.jsdelivr.net、
  unpkg.com）、パッケージ取得（registry.npmjs.org、PyPI、
  downloads.arduino.cc、open-vsx.org）、gitリモート
  （cors.isomorphic-git.org経由）、apt（プロキシ経由でDebianミラー）、
  共同編集（y-webrtc公開シグナリング + WebRTC P2P。
  UDPが塞がれたネットワークでは接続できない場合がある）
  機能別の通信先ドメイン／パス一覧（実測、必須／任意付き）は
  [domains.md](domains.md) を参照（ホワイトリスト申請用）
- 共有端末ではgitトークンの永続保存を使わないこと。
  オリジン（ドメイン）を変更するとIndexedDBのデータは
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
npx tsc -p tsconfig.checkjs.json  # SW / preview-host / apt-proxy-worker の素JS型検査
npm run build      # dist/ に出力（約52MB。SWのバージョン/プリキャッシュ一覧を注入）
python3 scripts/generate-icons.py  # アイコンPNG再生成（PIL使用）
npm run preview
```

開発環境: Node.jsはVite 8 / TypeScript 7の要求に従う
（Node 20.19+ / 22.12+ が目安）。依存はpackage.jsonで
バージョン固定（@codingame系は完全固定）。
ツールチェーン更新時は `src/core/toolchain.ts` のバージョンと
SHA-256照合値を合わせて確認する。

ヘッドレスChrome QAは `scripts/qa-browser.mjs` の標準手順
（中継プロキシ経由＋証明書エラー無視）で実CDNへ到達できる。
到達確認は `node scripts/qa-cdn-smoke.mjs`。理由と範囲は
[DESIGN.md](DESIGN.md) の「ヘッドレスChrome QA標準手順」節を参照。

実行基盤の次期方針（同一非同期FS基盤＋同時実行への移行）は
[docs/async-vfs-adoption.md](docs/async-vfs-adoption.md) を参照。
方針のみで実装は未開始。

## デプロイ

### IDE本体（Cloudflare Pages / GitHub Pages）

現行配信はCloudflare Pages `code-static.pages.dev`（mainへの
pushでデプロイ）、旧版はGitHub Pages
`aokpc.github.io/code-static/` である。旧版はアーカイブ用
ブランチ `legacy/github-io`（分岐点 `c081f2e`）から配信され、
mainへのpushでは更新されない。旧版へ修正を入れる場合は
`legacy/github-io` へcommit・pushしたうえで、main側
ワークフローを手動実行するかmainへpushして再デプロイする。
SAB未対応環境はこの旧版で対応し、新版（pages.dev）は
SAB対応を前提とする。全操作テストのバグ修正とGoogle Drive
アカウント機能までは両ブランチへ反映し、その後の新実行基盤
導入からはmainのみ更新して旧版を凍結する。

- Cloudflare Pages: Workers & Pages → Pages → Connect to Gitで
  リポジトリを接続し、本番ブランチ `main`、ビルドコマンド
  `npm run typecheck && npm run build`、出力ディレクトリ `dist`、
  環境変数 `NODE_VERSION=24` とする
- GitHub Pages: Settings → Pages → Source を「GitHub Actions」にし、
  `.github/workflows/pages.yml` がbuildしてデプロイする
  （`base: './'` のためプロジェクトサイトのサブパス配信でも動く）

COOP/COEPは静的ヘッダで単一値に固定せず、Service Workerが
ブラウザ別に後付けする（Chromium/Firefoxはcredentialless、
WebKitはrequire-corp）。初回訪問時はisolation有効化のため
一度だけ自動リロードされる。本体のビルド・デプロイに
サブモジュール内容は不要。旧ドメイン `staticode.f5.si` は
Cloudflareのリダイレクトルールで現行URLへ転送する。

### プレビューホスト / aptプロキシ（サブモジュール）

- `preview-host/`（aokpc/code-static-prev-host）: Cloudflare Pages
  `code-static-prev-host.pages.dev` で配信され、Safari対応の
  COEP/CORPヘッダは `_headers` で付ける。手順は
  [preview-host/README.md](preview-host/README.md)
- `apt-proxy-worker/`（aokpc/code-static-apt-cors）:
  Cloudflare Worker単一ファイル。許可リスト方式で公式ミラーのみ中継。
  デプロイは運用者が行う（ダッシュボードのGitHub連携で
  リポジトリから再デプロイ可能）。
  手順は [apt-proxy-worker/README.md](apt-proxy-worker/README.md)

サブモジュールを更新する場合は、先にサブモジュール側リポジトリへ
commit・pushし、次に本体で参照コミットをcommitする。

pages.dev / workers.dev 構成への移行経緯は
[DESIGN.md](DESIGN.md) の「教育機関フィルタリング対策」節を参照。

## 構成

`src/` は機能別に階層化している（core / shell / arduino / collab / git /
preview / deb / node / lsp / workers / i18n。入口の `src/main.ts` のみ直下）。

- `src/main.ts` … 表示言語を決めて本体を読み込むブートストラップ
- `src/core/` … workbench初期化（setup.ts / app.ts）、仮想FS（vfs.ts）、
  フォルダマウント（folder.ts）、初期ワークスペース（workspace.ts。
  初期ファイル群は `src/sample-workspace/` の実ファイル）、
  内蔵拡張定義（builtin-extensions.ts）、VSIX（vsix.ts）、
  builtinファイル供給（builtin-files.ts）、アップロード（upload.ts）、
  拡張一覧UI（extensions-view.ts）、デバッグ情報（debug.ts）、
  軽量プリセット（lightweight.ts）、キャッシュ削除（cache.ts）、
  CDN照合（integrity.ts）、ツールチェーンURL単一定義（toolchain.ts）、
  MIME表（mime.ts）、走査・上限・検証等の共通基盤
- `src/shell/` … シェル本体（shell.ts）、実行系メイン側（tools.ts）、
  新実行基盤接続（avfs-engine.ts）、疑似ターミナル（terminal.ts）、
  SABプローブ・notebook input（stdin-channel.ts）、
  共通定数・型（tool-protocol.ts）
- `src/avfs/` … async-vfs 新実行基盤（VFSデーモン・ProcessManager・
  Node/WASI/ELF/Python/clang/Javaランタイム・表示基盤）
- `src/workers/` … Arduino / エミュレーターWorker
- `src/lsp/` … LSPクライアント、VSCode API橋渡し、clangd / Pyright起動
- `src/git/` … シェルgit（git.ts）、SCM統合（scm.ts）、
  トークンのホスト紐付け（git-auth-host.ts）
- `src/preview/` … プレビュー配信の実体（preview-server.ts）と
  UI（preview-ui.ts）
- `src/collab/` … 共同編集（ファイル同期・チャット・共有ターミナル）
- `src/arduino/` … Arduinoコンパイル・書き込み・ライブラリ管理・
  example・シリアルUI・エミュレーター連携
- `src/deb/` … .debインストール（dpkg / apt、rootfs管理）
- `src/node/` … npmコマンド（npm.ts）とNodeホスト委譲（host-bridge.ts）
- `src/i18n/` … メッセージカタログ（messages.ja.ts / messages.en.ts）と
  `t()` / 表示言語解決
- `public/coi-serviceworker.js` … Service Worker
  （COOP/COEP後付け + PWAキャッシュ。ビルド時にバージョン・
  プリキャッシュ一覧・ツールチェーンURL・MIME表を注入）
- `public/lsp/clangd.worker.js` … clangd.wasm実行用classic Worker
- `preview-host/` / `apt-proxy-worker/` … Gitサブモジュール（上記）
- `public/manifest.webmanifest` / `public/icons/` … PWAマニフェストとアイコン
- `scripts/` … アイコン生成、カタログ検査

検証用フック `window.__browserIde` は通常設置されず、URLに
`?testhook=1` を付けるか localStorage `browser-ide.testHook`=`1`
のときだけ公開される。

## 制約

- 対象ブラウザは現行のChrome / Edge / Firefox / Safari
  （ビルドtarget esnext。ES2022以降、Service Worker、Cache Storage、
  IndexedDB、WebAssembly、モジュールWorkerが前提）
- 機能ごとの追加前提: フォルダを開く=File System Access API
  （Chrome / Edgeのみ）、Arduino書き込み=WebSerial（同）、
  SharedArrayBuffer（cross-origin isolation必須。SafariはCOEP
  require-corpで成立させる。未対応環境では新版は起動せず旧版案内）、
  共同編集=WebRTC
- 拡張機能はWeb拡張のみ。extension host iframeは同一オリジンのため
  外部Web拡張ではサンドボックス警告が出る。
  内蔵拡張の無効化反映はリロード時
- 実行系は共有FS全体（/home・/tmp・/mnt・rootfs overlay）を
  直接見る。stdinは行単位（cooked mode相当）が基本で、raw入力は
  TUI/termios切替時のみ。パイプラインは全段同時実行
- 外部変更（/mnt）の検知はポーリングのため最大3秒遅れる。
  .git / node_modules配下と5000件超は対象外。判定はmtime+sizeのみ
- LSP対象は /workspace と /mnt 配下のみ
  （最大2000ファイル・合計32MB）。Pyrightの仮想FSは起動時投入が基準で、
  起動後に作った開いていない.pyは開くか再起動するまで
  import解決に載らないことがある。clangdのcompile_commands自動生成も
  起動時点のソース一覧が基準
- プレビュー配信の制約は上記「プレビュー配信」参照
  （同一オリジン版の同一オリジン実行、別オリジン版の
  スナップショット上限とセッション間オリジン共有、URL保持者は閲覧可）
- デバッガ、tasks.json、実プロセス（並行実行・ジョブ制御・
  fork・シグナル）、Remote SSH / Dev Containers、Jupyter、
  Settings Sync等のVSCode機能はない。Node.js互換・シェル互換には
  天井があり、実物との完全互換ではない
- `/home` はOPFS実体（不可時はIndexedDBフォールバック）で、
  旧ワークスペースは移行されない（上記「ファイルシステム」参照）。
  SharedArrayBuffer未対応ブラウザでは新版は起動せず、
  旧版（aokpc.github.io/code-static）への案内画面が出る

## 使用ライブラリ

### 同梱（npm依存、distに含まれる）

| ライブラリ | 用途 | ライセンス |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 ほか @codingame系 | VSCode workbench・サービス・default-extension・日本語パック | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | 仮想FS | MIT |
| isomorphic-git 1.45.10 / buffer 6.0.3 | git | MIT |
| yjs 13.6 / y-webrtc 10.3 | 共同編集 | MIT |
| acorn 8.15 / semver 7.8 | ESM指定子書き換え / npm semver解決 | MIT / ISC |
| esbuild-wasm 0.28.2 | TypeScript/JSX変換（遅延ロード、wasm 14MB） | MIT |
| Vite 8.3 / TypeScript 7（dev） | ビルド・型検査 | MIT / Apache-2.0 |

### CDNから遅延取得（distに同梱しない。SWキャッシュ対象）

| 資産 | 用途 | ライセンス |
|---|---|---|
| @yowasp/clang 22.0.0-git20695-13（jsDelivr） | clang/clang++、sysrootヘッダ | Apache-2.0（LLVM例外付き）等 |
| Pyodide 314.0.8（jsDelivr） | Python実行・pip | MPL-2.0 |
| @decompme/clangd-wasm-core-small 23.1.5（unpkg） | clangd | Apache-2.0（LLVM例外付き） |
| browser-basedpyright / basedpyright 1.40.2（jsDelivr） | Pyright・typeshed | MIT |
| @specy/x86 7.0.0（jsDelivr） | Linux ELF実行（blink） | ISC |
| @horang-corp/avr-gcc-wasm 0.2.0（jsDelivr） | avr-gcc / binutils | GPL-3.0 |
| Arduino core / avr-libc / Wire / SPI / Servo / LiquidCrystal / examples | Arduino資産 | LGPL-2.1+ / BSD系等 |
| xz-decompress 0.2.3 / fzstd 0.1.1（jsDelivr） | .deb展開 | MIT |
| pdfjs-dist 6.5.438（jsDelivr） | PDF表示（pdf.js） | Apache-2.0 |
| @wokwi/elements 1.9.2（jsDelivr） | diagram.jsonエディターの部品画像 | MIT |
| avr8js 0.21.1（jsDelivr） | Arduinoエミュレーター（ATmega328P実行） | MIT |
| Open VSX（open-vsx.org） | 拡張機能ギャラリー | 各拡張のライセンス |
| cors.isomorphic-git.org | gitリモート用公共CORSプロキシ | — |

旧回路エミュレーター avr-circuit-emu（CircuitJS1使用）は廃止・
凍結し、エミュレーターはIDE内蔵（avr8js MIT、部品ビュー＋
配線表示）になった。CircuitJS1由来コードは本リポジトリに無い。
