# code-static

[English](README-en.md)

ブラウザだけで動く、vscode.dev風の静的ページIDE。
仮想シェル / 仮想FS / 実フォルダ編集 / C(clang) / Python / Node.js /
Linux ELF / Arduino / git / 共同編集までを、サーバーなしで実現する。
設計の詳細と経緯は [DESIGN.md](DESIGN.md) を参照。

2026-12-19に旧名browser-ideから表示名・設定キー・拡張ID・保存先IDまで
code-staticへ全変更した。移行は行わずリセットするため、旧名時代の
設定・接続・インストール済み拡張・ホームデータは引き継がれず、
起動時に削除される。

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
  （設定 `code-static.locale`、既定ja。初回起動時のみ `?lang=en` /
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
    `code-static.lsp.clangd.enabled` / `code-static.lsp.pyright.enabled`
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
- アーカイブ: .vsix / .zip / .debを開くとボタン1つの簡易画面が出る。
  .vsixは拡張機能としてインストール（Web拡張のみ、信頼確認付き）、
  .zipは元ファイルと同じ場所の `<名前>_unzipped` フォルダへ展開、
  .debはdpkgでrootfsへインストールする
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

- `/home` … IndexedDBで永続化。ワークスペース実体は
  `/home/user/workspace`（`~/workspace`）。サンプル
  （README.md / main.c / main.py / main.js / main.mjs / site/）は
  空のときだけ初期投入し、既存ワークスペースは上書きしない。
  `~/.bashrc` と `~/.bash_history` もここ
- 初回起動時に開くワークスペースは `~/workspace`
  （`/home/user/workspace`）。既存のworkspaceファイルがある場合は
  その保存済みfoldersを尊重し、上書きしない
- `/workspace` … `/home/user/workspace` へのシンボリックリンク
  （互換用）
- `/tmp` … InMemory
- `/mnt/<名前>` … 開いた実フォルダ（直接編集。Chrome/Edgeのみ。
  ハンドルはIndexedDBに保存され再訪時に権限再付与で復元できる。
  外部変更は3秒間隔ポーリングで検知。エディタ保存は即時完了し、
  実フォルダへの書き込みはバックグラウンド同期する（同期中・失敗は
  ステータスバーに表示。未同期分は次回マウント時に再同期））
- フォルダアップロード（webkitdirectory方式。File System Access
  非対応ブラウザでも可。進捗・キャンセル・衝突確認付き）

### シェル

疑似ターミナル「code-static Shell」。help / echo / printf / ls / cat /
pwd / cd / mkdir / touch / rm / cp / mv / ln / tree / grep / wc / head /
tail / env / export / alias / source / bash / sh（スクリプト・-c・
パイプ入力・サブシェル分離）/ which / chmod / test / clear / whoami /
date 等。`chmod [-R] <mode> <path>` は8進数（755等）とシンボリック形式
（u+x等）に対応し、権限ビットはZenFSのinodeに保持され永続化される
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
NO_COLOR / 設定 `code-static.shell.color` で無効化可）。
起動時に `~/.bashrc` を読み込み、履歴は永続化される。
コピー/ペーストは Cmd+C / Cmd+V（Mac）、Ctrl+Shift+C/V。

### 実行系

いずれも専用Workerで遅延ロードし、収集範囲配下をスナップショット
投入して実行する。収集範囲は設定 `code-static.fs.collectRoot` で
変更できる: `cwd`（既定、カレントディレクトリ配下のみ）/
`home`（`/home/user` 配下。`.local` 配下のシステムデータは除く）/
`workspace`（`/home/user/workspace` 配下）。作業ディレクトリは
変わらず、範囲を広げるとcwd外のファイルも相対・絶対パスで開ける
（ELFはblinkのマウント仕様上、`../` でマウント外へ出る参照は不可）。
cwdが範囲外（/mnt配下等）の場合はcwd配下のみになる。
書き込み・削除・リネームは終了を待たず実行中に
ワークスペースへ同期される（clangの生成物はコンパイル完了時点）。
逆方向（エディタ編集→実行中ゲスト）は同期しない。
収集上限は既定2000ファイル・64MB（Nodeは20000ファイル・256MB）で、
設定 `code-static.fs.collectMaxFiles` / `collectMaxTotalMB` /
`nodeCollectMaxFiles` / `nodeCollectMaxTotalMB` で変更できる。
上限は広げた収集範囲全体に適用される。
Node・wasm（./a.out）・ELFでは、コピー範囲外（収集ルート外や
`.git` 等の除外ディレクトリ）へのアクセスもSAB遅延読み込みで
サポートする: アクセス時にホストへ同期依頼してZenFSから取得し、
Worker側にキャッシュする（再アクセスは往復なし）。範囲外への
書き込み・削除・リネームもホストへ直接反映される。許可範囲は
`/home/user` と `/mnt` 配下で、`.git` と `~/.local` 配下への
書き込みは拒否する。SABが使えない環境では従来どおり範囲外は
見えない。競合は最終書き込み優先で、実行中のエディタ編集は
ゲストのキャッシュへ反映されない。collectRootと収集上限は
「開始時にコピーする範囲」の設定として引き続き有効で、遅延
読み込みはその外側を補う。Python・clangは未対応（範囲外は
従来どおり見えない）。
対話stdinはSharedArrayBuffer + Atomics.waitのブロッキングチャネル
（cross-origin isolation前提。使えない環境では対話入力のみEOFになり、
パイプ/リダイレクト入力はそのまま渡る）。

- **C/C++**: `clang main.c -o a.out && ./a.out`。
  YoWASP clang 22 をWorkerでCDNから遅延ロード（初回約23MB、以後キャッシュ）。
  `./a.out` はWASI（@bjorn3/browser_wasi_shim）で実行。
  scanf等の対話入力、argv、cwd配下ファイルI/Oに対応。wasm32のため
  `sizeof(long)==4`。Ctrl+Cで停止できる。
  `clang -shared foo.c -o foo.so` でEmscripten互換サイドモジュール
  （.so形式wasm）を生成でき、Pythonから `ctypes.CDLL("./foo.so")` で
  呼べる（clang++も可、C++ STL・例外・setjmp対応）。
  `wasm-ld` コマンドも直接使える。制約: Pythonと同一メモリ空間で
  動くため.so側のバグでPython全体が落ちる、ヘッダはwasi流用のため
  errno（`__errno_location` 経由が正）・pthread型等にABI差異の罠がある、
  スレッド未検証、Safariのwasm例外処理未検証
- **Python**: `python main.py` / `-c` / `-m` / REPL。Pyodide 314.0.8
  （Python 3.14.2）をCDNから遅延ロード。input()対話、traceback、
  終了コード対応。`pip install/uninstall/list/freeze/show`
  （micropip経由、`python -m pip` も可）で入れたパッケージは
  `~/.local/lib/python3.14/site-packages` に永続化される
  （pure Python wheelとPyodide公式パッケージのみ）。
  `subprocess.run` / `Popen`（capture_output・input・text・check・
  timeout・communicate・poll・wait対応）はホスト側へ委譲され、
  シェルで実行できるもの（ELF・wasm・clang・node・git・python等）が
  子プロセスとして動く。制約: 標準入出力は終了時にまとめて返る
  （inheritでもリアルタイム表示にならない。各8MBまで）、対話的stdinは
  input= の一括投入のみ、子が書いたファイルは親PythonのFSには
  反映されず次回Python実行時に見える（親の書き込みは起動前に
  同期され子から見える）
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
  未対応: netの実ソケット / dns / tls等の
  ネットワーク・プロセス系、ネイティブアドオン（.node）、
  installスクリプト実行、CJSからのrequire(ESM)。
  未対応は理由付きエラーになる
- **Linux ELF**: `./prog.elf` / `elf <file> [args]`。
  blink（x86-64ユーザーモードエミュレーション）のwasmビルド
  @specy/x86 7.0.0 をCDNから遅延ロード。x86-64 ELFのみ。
  静的リンクmusl/glibcと動的リンクglibcに対応。
  scanf対話、argv/env、ファイルI/O、終了コードが使える。
  ncurses等の対話型TUIにも対応（代替画面検出でraw入力へ切替、
  画面サイズは起動時のターミナル寸法をCOLUMNS/LINESで渡す）。
  IDE内clangはwasmターゲット専用のためELFは生成できず、
  持ち込みELFの実行が前提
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
  設定 `code-static.apt.mirrorUrl`）経由で自動取得する
  （Release→Packages索引→.debのSHA256連鎖照合付き。PGP署名検証はしない）。
  maintainer scriptは実行しない。依存不足は警告＋リンク表示。
  例: `apt install ghostscript` 後、`ps2pdf input.ps` でPDF変換できる
  （blink解釈実行のため1ページでも数十秒かかる場合がある）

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
  無ければ既定図pin13→抵抗→LED。新規スケッチ／example作成時は
  Unoのみの空の `diagram.json` も生成する（既存があれば上書きしない）。
  `circuit.txt`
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
  https://cors.isomorphic-git.org 経由。
  認証PATは既定ではセッション内メモリのみ。
  コマンド「code-static: Git HTTPSトークンを設定」で明示設定すると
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
コマンド「code-static: Google Driveに接続」。認証は専用ページ
（drive-auth）のポップアップで行い、スコープは `drive.file`
のみ（専用フォルダとPicker選択ファイルだけにアクセスし、
Drive全体は読まない）。トークンはブラウザ内に保存され約1時間で
失効、切断で削除される。専用フォルダ名は設定
`code-static.drive.folderName`（既定 `code-static`）。

- 保存は明示保存が既定で、接続だけではアップロードされない。
  ソース管理ビューの大きなボタン（アップロード待ちがあれば
  「アップロード（N件）」、なければ「同期」）またはコマンドで
  実行する。同期はDrive側更新の取り込み（pull相当）を含む双方向。
  設定 `code-static.drive.autoSave`（既定無効）で自動保存も可
  （間隔 `code-static.drive.autoSaveDebounceSeconds`）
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

### Dropbox連携

Dropboxアカウント全体（Full Dropbox）を `workspace/dropbox` 配下へ
展開・同期する（対象は固定）。Full
Dropboxなのは、他アカウントから共有されたフォルダも編集できる
ようにするためで、同期範囲は `.dbignore` で明示的に絞る。Dropbox
アプリ名は `code-static`、App keyは埋め込み済みで設定は不要。
code-staticはDropbox, Inc.と提携・推奨関係にない。接続は左下
アカウントメニュー
「Dropboxにサインイン」
またはコマンド「code-static: Dropboxに接続」。認証はOAuth 2.0
authorization code + PKCEで、リフレッシュトークンはブラウザ内に
保存され、切断で削除される。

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

コマンド「code-static: フォルダをプレビュー配信」（Ctrl+Alt+V、
エクスプローラ右クリックでも可）で、フォルダをHTTP配信し
エディタタブ（WebviewPanel）と新規タブURLで開ける。
index.html既定、相対パス解決、404表示、ファイル変更の自動検知・
ライブリロード（作成・削除含む）に対応。
配信実体（preview-server）とUI（preview-ui）は別拡張で、
UIを無効化しても配信は止まらない。

- 既定は別オリジン版: 設定 `code-static.preview.hostUrl`
  （既定 `https://code-static-prev-host.pages.dev/`）のプレビューホスト
  （サブモジュール `preview-host/`）へファイル群を同期し、そちらの
  Service Workerが配信する。配信コンテンツのJSはIDEオリジン
  （ワークスペース）へアクセスできない。Safariでも埋め込めるよう
  ホスト前段のCloudflare WorkerがCOEP/CORPヘッダを付ける
- 設定を空にすると同一オリジン版: IDEのSWが横取りしてZenFSから直接配信。
  **配信コンテンツのJavaScript実行は既定で拒否する**（CSPで遮断し、
  警告と設定への導線を表示。ライブリロードのみnonceで通す）。
  拒否中は表示もプレビュータブ（iframe）内に限られ、新規タブや
  直接のURL指定・外部サイトからの埋め込みでは開けない（403）。
  JSを動かすには設定 `code-static.preview.sameOrigin.allowScripts` を
  明示的に有効化する。その場合、配信コンテンツのJSはIDEと同一オリジンで
  動くためワークスペースへアクセスし得る。信頼できる自分のコード専用。
  IDEタブを閉じている間は配信できない
- ホストに接続できない場合は同一オリジン版へのフォールバックを確認する。
  別オリジン版の新規タブ表示は合計700KBまで。
  どちらの版もURLを知る人は閲覧できるため、秘密情報を含む
  フォルダは配信しないこと
- preview系URL（`{hostUrl}preview/<id>/...` と同一オリジンの
  `preview/<id>/...`、Node http疑似サーバーのURL含む）のリンクは、
  新規タブではなくプレビュータブのiframeで開く（設定
  `code-static.preview.openLinksInIframe`、既定有効）。通常の
  webリンクとタブ内「新規タブで開く」ボタンは従来どおり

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
（設定 `code-static.collab.signalingUrls` で差し替え可能）、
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
「code-static: キャッシュを全て削除して再読み込み」もある
（ワークスペース等のIndexedDBデータは消えない）。
IDE自体が起動しない場合は、Service Workerを通らない復旧ページ
`recovery.html`（起動失敗画面のリンク、または
「code-static: 復旧ページを開く（ストレージ消去）」コマンド）から、
ワークスペース・設定・拡張機能・gitトークン・キャッシュ・
Service Worker登録等を項目ごとに、または全て消去できる。

初回ダウンロード量の目安（gzip換算）: アプリ本体約3.6MB
（遅延チャンク含む全体で約13.5MB）、HTML/CSS/JS/TS言語資産約5MB、
clang約27MB、Pyodide約6.4MB、clangd約21.6MB（clang取得済みなら
約17.3MB）、Pyright約3.2MB。すべて使うと合計約65MB前後。

大型Worker（clangd / Pyright / TS・HTML言語サーバ / clang / Pyodide）は
常駐しwasmメモリは縮まないため、全部使うとChrome全体で1GB超になる。
アイドル時に大型Workerを停止して解放する
（設定 `code-static.memory.idleShutdownMinutes`、既定10分、0で無効。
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
  データは原則ブラウザ内（IndexedDB）に保存され、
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
`legacy/github-io` へ直接commit・pushする（そのpushで
GitHub Pagesへデプロイされる）。SAB未対応環境はこの旧版で
対応し、新版（pages.dev）はSAB対応を前提とする。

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
  疑似ターミナル（terminal.ts）、SAB stdin（stdin-channel.ts）、
  Worker共通プロトコル（tool-protocol.ts）
- `src/workers/` … clang / wasm / elf / python / arduino / node の
  各Worker（fs-sync.ts は書き込み時同期の共通処理）
- `src/lsp/` … LSPクライアント、VSCode API橋渡し、clangd / Pyright起動
- `src/git/` … シェルgit（git.ts）、SCM統合（scm.ts）、
  トークンのホスト紐付け（git-auth-host.ts）
- `src/preview/` … プレビュー配信の実体（preview-server.ts）と
  UI（preview-ui.ts）
- `src/collab/` … 共同編集（ファイル同期・チャット・共有ターミナル）
- `src/arduino/` … Arduinoコンパイル・書き込み・ライブラリ管理・
  example・シリアルUI・エミュレーター連携
- `src/deb/` … .debインストール（dpkg / apt、rootfs管理）
- `src/node/` … npmコマンド（npm.ts、ホスト側実装）
- `src/i18n/` … メッセージカタログ（messages.ja.ts / messages.en.ts）と
  `t()` / 表示言語解決
- `public/coi-serviceworker.js` … Service Worker
  （COOP/COEP後付け + PWAキャッシュ。ビルド時にバージョン・
  プリキャッシュ一覧・ツールチェーンURL・MIME表を注入）
- `public/lsp/clangd.worker.js` … clangd.wasm実行用classic Worker
- `preview-host/` / `apt-proxy-worker/` … Gitサブモジュール（上記）
- `public/manifest.webmanifest` / `public/icons/` … PWAマニフェストとアイコン
- `scripts/` … アイコン生成、カタログ検査

検証用に `window.__codeStatic` を公開している（完成時に削除予定）。

## 制約

- 対象ブラウザは現行のChrome / Edge / Firefox / Safari
  （ビルドtarget esnext。ES2022以降、Service Worker、Cache Storage、
  IndexedDB、WebAssembly、モジュールWorkerが前提）
- 機能ごとの追加前提: フォルダを開く=File System Access API
  （Chrome / Edgeのみ）、Arduino書き込み=WebSerial（同）、
  clangd・対話stdin=SharedArrayBuffer（cross-origin isolation必須。
  SafariはCOEP require-corpで成立させ、clangdは共有メモリ
  postMessage可否の実測で起動判定する。共有できない環境では
  clangdなしで編集・コンパイル・実行のみ使える）、共同編集=WebRTC
- 拡張機能はWeb拡張のみ。extension host iframeは同一オリジンのため
  外部Web拡張ではサンドボックス警告が出る。
  内蔵拡張の無効化反映はリロード時
- 実行系の対象は既定ではcwd配下のみ（上限・除外は上記「実行系」
  参照）。設定 `code-static.fs.collectRoot` でホーム/ワークスペース
  全体へ広げられるが、範囲が広いほど開始時のコピーが重くなる。
  stdinは行単位（cooked mode相当）で、1文字単位の入力はEnterまで
  届かない。パイプラインはステージ逐次実行で、キャプチャは32MBで
  切り捨てる。同じ実行系を複数ターミナルで同時に使うと後発は待つ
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
- OPFS化（大規模ワークスペース向けの上限撤廃・開始高速化）は
  設計を [DESIGN.md](DESIGN.md) に記録して凍結中。
  現行IndexedDB方式で通常用途は十分使える

## 使用ライブラリ

### 同梱（npm依存、distに含まれる）

| ライブラリ | 用途 | ライセンス |
|---|---|---|
| @codingame/monaco-vscode-api 41.0.0 ほか @codingame系 | VSCode workbench・サービス・default-extension・日本語パック | MIT |
| @zenfs/core 3.0.0 / @zenfs/dom 1.4.0 | 仮想FS | LGPL-3.0-or-later |
| @bjorn3/browser_wasi_shim 0.4.2 | WASI実行 | MIT / Apache-2.0 |
| isomorphic-git 1.45.10 / buffer 6.0.3 | git | MIT |
| yjs 13.6 / y-webrtc 10.3 | 共同編集 | MIT |
| memfs 4.80.1 | Node互換fs | Apache-2.0 |
| acorn 8.15 / semver 7.8 | ESM指定子書き換え / npm semver解決 | MIT / ISC |
| events 3.3 / path-browserify 1.0 | Node互換polyfill | MIT |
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

## ライセンス

自作部分は MIT ライセンス（`LICENSE`）です。同梱・取得する
第三者部品には各部品のライセンスが適用されます。一覧と義務は
`THIRD_PARTY_NOTICES.md` を参照してください。
