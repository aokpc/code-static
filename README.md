# browser-ide

vscode.dev風の静的ページで、仮想シェル / 仮想FS / Chromeフォルダ編集・同期 /
C(clang) / Python / clangd相当 / Python拡張相当 / git を実現するプロジェクト。
設計は [DESIGN.md](DESIGN.md) を参照。

エディタ基盤は @codingame/monaco-vscode-api（本物のVSCode workbench埋め込み）、
配信はGitHub Pages想定。

## 現状（Phase 8: 日本語化 + 拡張機能タブ + 内蔵機能の拡張化まで完了）

- VSCode workbenchが起動し、エクスプローラ・タブエディタ・ターミナルパネルが表示される
- 日本語/英語UI（@codingame/monaco-vscode-language-pack-ja 41.0.0）。
  設定 `browser-ide.locale`（ja/en、既定ja）で切替でき、変更はリロード後に反映される。
  自前メッセージ（コマンド名・アクティビティバー/ビュー表示・通知・シェル/各コマンドの
  helpとエラー等）は型付きカタログ `src/i18n/messages.ja.ts` / `messages.en.ts` +
  `t('key', {params})` に集約され、表示言語に追従する（Workerへは実行リクエストで
  localeを渡す）。初回起動時のみURLパラメータ `?lang=en` / `?lang=ja` でも
  切り替えられ、既存ユーザーの設定は上書きしない。カタログ検査は
  `npm run check-i18n`（ja/enキー・placeholder一致、未使用キー警告）
- 拡張機能タブ: 標準の拡張機能ビューでOpen VSX（open-vsx.org）から
  検索・インストール・有効化/無効化・アンインストールができる
  （Microsoft Marketplaceは規約上使わない）。
  **動くのはWeb拡張（browserエントリを持つもの、または宣言のみ）のみ**で、
  公式clangd/Python拡張のようなネイティブ・Node依存の拡張は入らない。
  **セキュリティ注意: インストールした拡張のJSは拡張ホストWorkerで動き、
  VSCode API経由でワークスペースへアクセスできる。信頼できるものだけ入れること**。
  拡張機能の自動更新は既定で無効（`extensions.autoUpdate: false`。
  ギャラリー側の差し替えで黙って置き換わるのを防ぐ。更新は手動で）
- .vsix手動インストール: コマンドパレット
  「Browser IDE: VSIXから拡張機能をインストール」（ファイル選択）/
  「URLからVSIX拡張機能をインストール」。
  Web拡張でないもの（Node用mainのみ）は理由を表示して拒否する。
  インストール前に信頼確認ダイアログ（ID・バージョン・入手元）を出し、
  内蔵/ギャラリー由来の同ID拡張の上書きは拒否する。展開後サイズにも
  上限がある（zip bomb対策）。URL指定はhttpsのみ（localhostのみhttp可）
  ファイル群はIndexedDBに保存され（ワークスペースは汚さない）。
  標準の拡張管理でユーザー拡張として登録されるため、拡張機能ビューの
  「インストール済み」(@installed)に表示され、有効化/無効化/
  アンインストールも標準UIでできる（内蔵拡張はVSCode仕様どおり
  @builtin表示で、@installedには出ない）。
  Open VSXから入れる場合は、初回発行者ごとに「発行元を信頼して
  インストールする」ダイアログの承認が必要（承認するまで記録は作られない）
- デバッグ情報: コマンドパレット「Browser IDE: デバッグ情報を表示」で、
  SW状態・crossOriginIsolated・拡張機能のインストール記録・各Worker/LSP/
  プレビュー/共同編集の状態を出力パネルへ表示しクリップボードへコピーする。
  拡張機能のインストール開始/完了/失敗・記録保存確認・有効化完了/実行時エラーも
  出力パネル「Browser IDE Debug」へログされる
  （設定 `browser-ide.debug.enabled`、既定trueで無効化可）。
  gallery経由の記録は自前IndexedDBへバックアップされ、標準記録から
  消えていた場合は起動時に再登録される。
  起動時にストレージ永続化（navigator.storage.persist）を要求し、
  IndexedDBのevictionからワークスペース・設定・拡張記録を守る
- 拡張機能一覧（内蔵含む）: アクティビティバーの「拡張機能一覧」アイコンで、
  ユーザー拡張（gallery/VSIX）と内蔵拡張を並べた
  「インストール済み（内蔵含む）」一覧を開ける（標準の@installedは
  内蔵拡張を除外するVSCode仕様のため）。項目クリックで標準の拡張詳細
  （有効/無効切り替えボタンがある画面）へ遷移する
- 内蔵機能は機能ごとの内蔵拡張に分割されている
  （browser-ide.core / .terminal / .clang / .python / .clangd / .pyright /
  .git / .preview-server / .preview-ui / .workspace）。拡張機能ビューの@builtinに一覧表示され、
  個別に無効化できる（反映はリロード時。無効化した機能のコマンドや
  シェルコマンドは消え、Worker・SCM・ステータスバー等も後始末される）。
  実行方式は従来どおりメインスレッド（localExtensionHost）で、
  サンドボックス化はしていない
- 仮想FSはZenFS（@zenfs/core + @zenfs/dom）が中核:
  - `/home` … IndexedDBバックエンドで永続化。実体は `/home/user/workspace`
    （`~/workspace`）。サンプル（README.md / main.c / main.py / site/）は
    空のときだけ初期投入。`~/.bashrc`（alias・export定義。初期値で
    gcc→clang、g++→clang++、ll→ls -la）と `~/.bash_history`
    （履歴の永続化）もここに置かれる
  - `/workspace` … `/home/user/workspace` へのシンボリックリンク。
    `/workspace.code-workspace` も
    `/home/user/workspace.code-workspace` へのリンク
  - `/tmp` … InMemory
  - `/mnt/<名前>` … 開いた実フォルダ（WebAccessバックエンド、直接編集）
- VSCode側はZenFSを裏に持つオーバーレイFSプロバイダで接続。
  エディタ保存・シェル操作のどちらも同じFSに直結し、変更イベントで
  エクスプローラに即反映される
- シェル（疑似ターミナル「Browser IDE Shell」）:
  help / echo / printf / ls [-la] / cat / pwd / cd / mkdir [-p] / touch / rm [-rf] /
  cp [-r] / mv / ln [-sf] / tree [-L 深さ] [-a] / alias / unalias / source /
  bash / sh（スクリプト・-c・パイプ入力、サブシェル分離、$0/$@/$#対応）/ exit /
  grep / wc / head / tail / env / export / clear / whoami / date、
  HOME=/home/user、プロンプトは `~/workspace` 形式、`~` 展開と `cd -` 対応。
  起動時に `~/.bashrc` を読み込み、履歴は `~/.bash_history` に永続化される。
  ターミナルのコピー/ペーストは Cmd+C / Cmd+V（Mac）、Ctrl+Shift+C/V
  パイプ `|`、リダイレクト `>` `>>` `<` `2>`、`&&` `||` `;`、`$?`。
  行編集は←→/Home/End/Delete、Ctrl+A/E/K/U/W、Alt+B/F/D、↑↓履歴
  （打ちかけ行の復帰つき）、日本語等の全角文字対応。
  色付け: プロンプト、lsのファイル種別、grepのマッチ、エラー、help見出し、
  入力行のシンタックスハイライト（既知コマンド緑・未知赤・文字列黄・演算子シアン）。
  パイプ/リダイレクト先には色コードを出さない。無効化はNO_COLOR環境変数か
  設定 browser-ide.shell.color（auto/always/never）
- C実行: `clang main.c -o a.out && ./a.out`。YoWASP clang 22.0.0-git20695-13 を
  専用WorkerでjsDelivr CDNから遅延ロード（初回約23MB、進捗表示、以後キャッシュ）。
  cwd配下を仮想FSツリーへ変換してコンパイルし、生成物をZenFSへ書き戻す。
  `./a.out` は @bjorn3/browser_wasi_shim 0.4.2（npm同梱）でWorker実行。
  scanf等の対話入力、argv、cwd配下ファイルの読み書き（preopen）に対応。
  clang / wasm / Python / ELF実行中のファイル書き込み・削除・リネームは、
  終了を待たず書き込み時点でZenFS（エディタ）へ同期される
  （200msデバウンス、close・リネーム・入力待ち・REPL行完了では即時。
  終了時の差分書き戻しは保険として残る）。逆方向（エディタ編集→
  実行中ゲスト）は同期しないため、実行中に同じファイルを編集すると
  ゲスト側の書き込みで上書きされる
  Ctrl+CでWorkerを落として止められる
- Linux ELF実行: `./prog.elf` / `elf <file> [args]`。OSなしの
  ユーザーモードエミュレーションで、blink（jart/blink、ISC）を
  Emscriptenでwasm化した @specy/x86 7.0.0（ISC）を専用Workerで
  jsDelivr CDNから遅延ロードする（本体約0.65MB、動的リンク時の
  glibc資産は必要分だけ追加取得、以後SWキャッシュ）。
  x86-64 ELFのみ（32bit・他アーキテクチャは非対応）。静的リンク
  musl/glibcと、動的リンクglibc（同梱ld-linux/libc等）に対応。
  syscall層はcwd配下ファイル群（ZenFSと書き込み時同期）・ターミナルへ
  橋渡しし、scanf対話、argv/env、終了コード、ファイルI/Oが使える。
  対話型TUI（ncurses等）にも対応: 代替画面への出入りを検出して
  ターミナル入力をrawモード（キー入力を逐次ゲストへ。Ctrl+Cも
  ゲストへ渡る）に切り替え、エスケープシーケンスはそのまま流し、
  終了時に端末状態を復元する。画面サイズは起動時のターミナル寸法を
  COLUMNS/LINESで渡す（実行中のリサイズ追従は未対応）。
  TERM=xterm-256colorを設定し、terminfoがrootfsに無い場合は
  同梱のxterm/xterm-256color用terminfoで補う。
  Ctrl+CでWorkerを落として止められる（TUI raw中はCtrl+Cが
  ゲストへ渡るため、強制終了はターミナルを閉じる）。IDE内clangはwasmターゲット
  専用のためx86-64 ELFは生成できず、持ち込みELFの実行が前提
  （コンパイル経路は未対応）
- dpkg / apt: `dpkg -i <file.deb>` でDebian/Ubuntuの.deb
  （amd64/all、data.tarのxz/zst/gz対応）を永続rootfs
  （`~/.local/rootfs`）へ展開し、`/usr/bin`等がPATHから実行できる
  （例: nano、jq。動的リンクはrootfs内の共有ライブラリ＋同梱glibcで
  解決）。`dpkg -l` 一覧、`dpkg -r <名前>` 削除。
  `apt install ./<file.deb>` も同じ。`apt install <名前>` は
  サブモジュール `apt-proxy-worker/`（aokpc/code-static-apt-cors）の
  Cloudflare Worker用CORSプロキシ
  （デプロイ済み `https://apt-proxy.staticode.f5.si/deb.debian.org/debian`、
  設定 `browser-ide.apt.mirrorUrl` の既定値）経由で自動取得する。
  公式ミラーはCORSを許可していないため直接は取得できず、失敗時は
  packages.debian.orgへのリンクと手動導入案内を表示する
  （デプロイ手順は [apt-proxy-worker/README.md](apt-proxy-worker/README.md)）。
  maintainer scriptは実行しない。依存不足は警告＋リンク表示。
  自動取得時はRelease記載のSHA256でPackages索引を、索引記載の
  SHA256で.debを照合してから入れる（PGP署名検証はしない）。
  展開時はリンク配下書き込み（tar slip）と展開後サイズ上限を検証する
  nano・less等の対話型TUIも編集画面で動く（nano 8.4＋
  libncursesw6/libtinfo6、less 668で確認。terminfoは
  ncurses-baseが無くても同梱分で補われる）
- 共同編集（Yjs + y-webrtc）: 左側アクティビティバーに共同編集アイコンがあり、
  ビューから共有開始/参加・停止、接続状態と参加者一覧の確認、
  招待リンクのコピー、チャット（未読件数表示）、表示名設定へ進める
  （拡張を無効化するとリロード後にアイコンも消える）。
  コマンド「Browser IDE: 共同編集を開始 / 参加」
  でルーム名（＋任意パスワード）を指定すると、ワークスペースのファイル群を
  相手とリアルタイム同期する。テキストは文字単位、バイナリは256KBまで
  スナップショット、大容量ファイルと.git/node_modulesは除外。
  作成・削除、相手のカーソル位置表示、チャット（参加者一覧付きパネル、
  新着通知、吹き出し表示）に対応。チャットではファイル添付
  （512KBまで。コマンド「共同編集チャットへファイルを添付」で
  ワークスペース内ファイルを選択、またはパネルへのドラッグ＆ドロップ／
  📎ボタン。相手はワークスペースへ保存またはダウンロードできる）と、
  エディタ選択範囲の送信（右クリック「共同編集チャットへ選択範囲を送る」。
  相手がクリックすると該当ファイルの該当行を開く）もできる。
  招待リンク（`#collab=<ルーム>&pwd=<パスワード>`）を
  開くと参加を提案する。共有ターミナル: 共同編集ビューまたはコマンド
  「Browser IDE: 共同編集でターミナルを共有」で、ホストのシェル入出力を
  全参加者へ配信できる（ANSIカラー保持、スクロールバック20万文字まで、
  100ms単位でまとめて同期）。参加者は「共有ターミナルを開く」で閲覧でき、
  入力権限は開始時に「閲覧のみ（既定・推奨）」か「参加者の入力も許可」を
  選ぶ。**注意: ターミナル出力は全参加者に見える。入力を許可すると
  相手が自分のワークスペースでコマンドを実行できる**シグナリングはy-webrtc既定の公開サーバ
  （設定 `browser-ide.collab.signalingUrls` で差し替え可能）、
  データはWebRTC P2Pで直接やり取りする。
  **セキュリティ注意: ルーム名（とパスワード）を知る者は誰でも
  読み書きできる。公開シグナリングサーバ経由で接続するため、
  秘密情報を含むフォルダを共有しないこと。参加時は同名ファイルが
  相手側の内容で上書きされる**
- Node.js実行（独自互換実装）: 内蔵拡張 `browser-ide.node`。
  シェルの `node [script.js] [args...]`（引数なしでREPL、`-e`/`-p`評価、
  `--input-type=module`、パイプ入力のスクリプト実行）と
  `npm install <pkg>[@version]` / `npm install`（package.jsonから再現）/
  `npm uninstall` / `npm list` に対応。専用Worker上でV8が直接JSを実行し、
  Node API互換層を被せる。fsはmemfs（Apache-2.0）へcwdスナップショット
  （node_modules込み、上限20000ファイル・256MB）を投入し、書き込み・
  削除・リネームは実行中にZenFSへ同期する。node_modulesは
  ワークスペース内に永続化される。CommonJS require解決
  （node_modules探索、package.jsonのmain/exports、循環参照）と
  ESM（.mjs、type:module、import/export、top-level await、
  import.meta、動的import、CJSとの相互運用）に対応する。
  npmはregistry.npmjs.orgから取得し、semver解決（フラットhoisting＋
  競合時ネスト）、dist.integrity（SHA-512）照合、tar展開、
  package.json / package-lock.json（lockfileVersion 3）書き出しまで行う。
  binは `node_modules/.bin/<名前>` のJSシムとして配置され、
  `./node_modules/.bin/<名前>` でも名前だけでも実行できる。
  installスクリプトは実行せず警告し、ネイティブアドオン（.node）を
  含むパッケージは理由を表示する（純JSパッケージのみ動作）。
  標準モジュールは process / Buffer / console / timers / path / events /
  util / stream / assert / url / querystring / string_decoder / os /
  tty / readline / crypto（一部）/ module のサブセット。
  対話stdin（readline、process.stdin）とCtrl+C（Worker終了）に対応。
  未対応: net / http / https / child_process / worker_threads等の
  ネットワーク・プロセス系モジュール（express本体等は次段階）、
  ネイティブアドオン（.node）、CJSからのrequire(ESM)。
  未対応モジュールは理由付きエラーになる
- Arduino（ATmega328Pのみ、Uno/Nano）: 内蔵拡張 `browser-ide.arduino`。
  左側アクティビティバーにArduinoアイコン（回路基板）があり、ビューから
  ボード選択（Uno/Nano/Nano旧ブートローダ、設定
  `browser-ide.arduino.board` へ保存）、ポート接続状態の確認、
  新規スケッチ・新規example・コンパイル・書き込み・シリアルモニタ/
  プロッタへ進める。拡張を無効化するとリロード後にアイコンも消える。
  「新規スケッチ」はsetup()/loop()のみの空スケッチを作る
  （シェル `arduino new [名前]` も同じ）。
  「新規example」は公式example（Blink、Fade、AnalogReadSerial、Button等。
  arduino/arduino-examplesから遅延取得）とライブラリexample
  （同梱Wire/SPI/Servo、LiquidCrystal、インストール済みユーザー
  ライブラリのexamplesフォルダ）を出所別に一覧し、選んだものを
  ワークスペースへコピーして開く（同名フォルダは連番。未同梱
  ライブラリが必要なexampleはインストール導線を出す）。
  シリアルモニタは入力欄・出力欄・行末設定（なし/LF/CR/CRLF）・
  ボーレート選択・自動スクロール/タイムスタンプ切替付きパネル。
  シリアルプロッタはArduino IDE仕様（空白/タブ/カンマ区切りの複数系列、
  `ラベル:値` のラベル付き系列、凡例・自動スケール・スクロール表示、
  500点上限）で、モニタとポートを共有して同時表示できる。
  「エミュレーターで実行」（Arduinoビュー／コマンド
  「Arduino: エミュレーターで実行」／シェル `arduino emulate`）は、
  コンパイル済み.hexとスケッチ同フォルダの回路データを、
  別オリジン配信の回路エミュレーター
  avr-circuit-emu（CircuitJS1 + avr8js、GPL-2.0はそちらに閉じる）
  のiframeへpostMessageで送って実行する。回路データは
  スケッチ同フォルダの `diagram.json`（Wokwi形式の部品図。
  LED／ボタン／ポテンショメータ／LCD1602／サーボ等の部品UIが
  スケッチ実行に連動する。部品UIは@wokwi/elements（MIT）で
  エミュレーター側に置く）優先、次に `circuit.txt`
  （CircuitJS1回路テキスト）、どちらも無ければ既定回路
  pin13→LED。URLは設定
  `browser-ide.arduino.emulatorUrl`（既定
  `https://circuit.staticode.f5.si/`、ローカル検証では
  `http://localhost:8080/` 等へ差し替え）。パネルから実行／停止／
  リセット／再コンパイル投入ができ、シリアル出力は既存の
  シリアルモニタ／プロッタへ中継される（物理ポート未接続時は
  モニタからの入力もエミュレーターへ送る）。Safari
  （COEP require-corp）でも埋め込めるよう、エミュレーター配信は
  プレビューホストと同じ前段WorkerでCORP/COEPヘッダを付ける構成
  （手順はavr-circuit-emuのREADME。DNS/Workerデプロイは未実施）。
  コマンド「Arduino: 新規スケッチ」「新規example」「スケッチをコンパイル」
  「ボードへ書き込み」「エミュレーターで実行」「シリアルモニタ」
  「シリアルプロッタ」と、シェルの
  `arduino compile [sketch.ino] [-o out.hex]` /
  `arduino upload [sketch.ino|file.hex] [--board uno|nano|nano-old]` /
  `arduino emulate [sketch.ino]` /
  `arduino monitor [baud]` / `arduino new [名前]` に対応。
  コンパイル・書き込みの対象は、アクティブな.ino → 開いているタブの.ino →
  ワークスペース内の.inoの順で推測し、複数候補がある場合だけ選択させる
  （シェルで引数省略時はcwd配下の.inoを推測）。
  コンパイル進捗は通知プログレスバーと出力パネル／シェルの割合表示で出す。
  同一ライブラリソースは重複排除して1回だけコンパイルし、
  コンパイル済みオブジェクトは内容ハッシュキーでIndexedDBにキャッシュして
  再利用する（ライブラリ更新で自動無効化。Uno/NanoともATmega328Pで
  コンパイル条件が同一のためボード変更では無効化しない）
  コンパイラはavr-gcc 7.3.0 + binutils 2.42のwasmビルド
  （@horang-corp/avr-gcc-wasm 0.2.0、GPL-3.0）をjsDelivrから遅延ロードし、
  Arduino core（LGPL-2.1+）/ avr-libc（BSD系）/ Wire / SPI / Servo等の
  プリコンパイル済みオブジェクトとリンクして.hexを生成する
  （取得資産はATmega328Pに必要な分へ絞り、以後SWキャッシュ）。
  前処理はArduino.h自動includeと関数プロトタイプ生成の最小実装。
  フラッシュ（上限32256バイト）とSRAM（2048バイト）の使用量を表示する。
  書き込みはWebSerial + STK500v1（Uno/Nano 115200bps、Nano旧
  ブートローダ57600bps、設定 `browser-ide.arduino.board`）、
  DTRリセット・ベリファイ付き。WebSerialはChrome/Edgeデスクトップのみ。
  実機書き込みは未検証（STK500はモックで単体検証済み）。
  .inoはC++として扱われ、clangdの診断・補完・ホバー・定義ジャンプが効く
  （Arduino core/avr-libcヘッダを遅延取得して供給し、AVR向けフラグで解析。
  Arduino.h自動includeとプロトタイプ生成も反映されるため、digitalWriteや
  Serial、補助関数の前方参照で誤診断は出ない。Arduino.hへの定義ジャンプも
  開ける）。Arduino向け.cpp/.h（Arduino系ヘッダをinclude、または同じ
  フォルダに.inoがあるもの）も同じ扱いで、通常のC/C++は従来どおり
  wasm32-wasip1前提で解析する。
  ライブラリマネージャ: Arduinoビューの「ライブラリマネージャ」または
  コマンド「Arduino: ライブラリマネージャ」、シェルの
  `arduino lib search <語>` / `arduino lib install <名前|.zip>` /
  `arduino lib list` / `arduino lib remove <名前>`。
  公式索引（library_index.json.gz、約5.5MB）を遅延取得して24時間
  キャッシュし、名前検索→最新版インストール（依存ライブラリも解決、
  SHA-256検証付き）。インストール先は
  `/home/user/.local/arduino/libraries/<名前>` で永続化される。
  architecturesがavr/allでないものは拒否する。ワークスペース内の
  .zipからのインポートも可。スケッチの#includeから検出した
  ライブラリはincludeパス追加＋ソース（src配下等）もコンパイル対象に
  なり、clangdの補完・定義ジャンプ対象にもなる。同梱ライブラリ
  （Wire/SPI/Servo等）よりユーザーライブラリが優先される
- Python実行: `python main.py` / `python -c '...'` / `python -m module` /
  `python`（REPL）。Pyodide 314.0.8 を専用WorkerでCDNから遅延ロード。
  input()対話、traceback、終了コード、実行前後のcwd配下FS同期に対応。
  Ctrl+Cは割り込みバッファ（効かなければWorker再生成）。
  **セキュリティ注意: `import js` / `pyodide_js` の直接ブリッジは
  無効化してある（pip実行中のみ一時復元）が、PyodideのFFI自体は
  相互運用前提のため完全なサンドボックスではない。信頼できない
  リポジトリのPythonコードは実行しないこと**
- pip: `pip install [-r requirements.txt] <pkg>` / `uninstall` / `list` /
  `freeze` / `show`（`python -m pip` も可、micropip経由）。
  インストール先は `~/.local/lib/python3.14/site-packages` で永続化され、
  再訪・Worker再生成後もimportできる。basedpyrightにも同じ場所を見せるため
  import解決・補完が効く。wheelはSWキャッシュで再取得を避ける。
  入るのはpure Python wheelとPyodide公式パッケージのみ
- stdin対話はSharedArrayBuffer + Atomics.waitのブロッキングチャネル
  （cross-origin isolation前提。SABが使えない環境では対話入力のみ不可で
  EOFになり、パイプ/リダイレクト入力はそのまま渡る）
- フォルダのアップロード: エクスプローラでフォルダを右クリック→
  「Browser IDE: フォルダをアップロード」で、選択したフォルダの中身を
  そのフォルダ配下へコピーする（webkitdirectory方式のためFile System
  Access非対応ブラウザでも動く。構造保持・バイナリ対応、進捗表示と
  キャンセル付き。既存ファイルと衝突する場合は上書き/スキップを確認。
  .git等も含めてすべてコピーし、空ディレクトリは作られない。
  アップロード先は/workspace・/home・/mnt配下）
- フォルダを開く: コマンドパレット「Browser IDE: フォルダを開く」
  （Ctrl+K Ctrl+O）、またはエクスプローラの右クリックメニュー
  「Browser IDE: フォルダを開く」で showDirectoryPicker →
  `/mnt/<名前>` にマウントしてワークスペースフォルダに追加。
  右クリックには「前回のフォルダを再度開く」もあり、/mnt配下では
  「フォルダのマウントを解除」も表示される（実フォルダはそのまま）。
  File System Access非対応ブラウザでは理由を表示する。
  ハンドルはIndexedDBに保存され、再訪時は通知または
  「Browser IDE: 前回のフォルダを再度開く」から権限再付与して復元できる。
  外部変更は3秒間隔ポーリング（.git / node_modules 除外、最大5000件）で検知
- LSP（言語サーバもWorker内のみ、対象ファイルを開いたときに遅延起動）:
  - C/C++: clangd 23.1.5（@decompme/clangd-wasm-core-small、LLVMライセンス）。
    診断・補完・hover・定義ジャンプ・シグネチャヘルプ・セマンティックハイライト。
    clangd.wasm 61.6MB（gzip約17MB）はunpkgから、sysrootヘッダ
    （YoWASP clangのllvm-resources.tar、gzip約4.3MB）はjsDelivrから遅延ロードし、
    distには同梱しない。既定フラグはwasm32-wasip1前提
    （-nostdinc + wasm32-wasip1 + include、C++のときだけ先頭に
    /sysroot/include/c++/v1）。
    compile_commands.jsonが無いルートには既定フラグで生成してclangd内FSにだけ置き、
    既存のcompile_commands.json / .clangd は尊重する
  - Python: basedpyright 1.40.2（browser-basedpyright、MIT、typeshed同梱）。
    診断・補完・hover・定義ジャンプ・セマンティックハイライト
    （変数・引数・関数・クラス等の色分け。TextMate文法は通常の変数参照に
    スコープを付けないため、これが無いと変数が既定色=白になる）。worker 18.0MB（gzip約3.2MB）を
    jsDelivrから遅延ロード。型チェックはstandard、Python 3.14想定
  - 接続は自前の最小LSPクライアント + VSCode APIプロバイダ橋渡し
    （vscode-languageclient / monaco-languageclient は使わない）。
    didOpen/didChange（全文・250msデバウンス）/didSave/didCloseと、
    開いていないファイルの作成・変更・削除を同期。/workspace と
    /mnt/<名前> の両方で使える。Pyrightは起動後に作った同一
    ディレクトリの.pyもimport解決できるよう、開いていないファイルの
    変更を疑似didOpenで同期し、.pyの作成・削除時はPyrightを再起動して
    仮想FSへ投入し直す（後から追加する手段が無く、疑似didOpenだけでは
    import解決の存在判定に載らないため。連続作成はデバウンスで1回にまとめる）
  - builtinファイル供給: 定義ジャンプ先の /sysroot/include/...（C/C++）と
    /typeshed-fallback/...（Pythonスタブ）を読み取り専用でエディタに供給する。
    sysrootはllvm-resources.tar（clangdと共有）を遅延取得して索引化し、
    typeshedはbasedpyright npmパッケージの同梱スタブをjsDelivrから
    ファイル単位で遅延取得する。ワークスペースには書かず、書き込みは
    拒否される。builtinファイル内からのさらなる定義ジャンプも辿れる
  - ステータスバーに起動状態（未起動/起動中/実行中/失敗）を表示し、
    クリックまたはコマンド「Browser IDE: clangdを再起動」
    「Browser IDE: Pyrightを再起動」で再起動できる。
    設定 browser-ide.lsp.clangd.enabled / browser-ide.lsp.pyright.enabled で無効化、
    browser-ide.lsp.pyright.typeCheckingMode で型チェックモード変更（再起動で反映）。
    サーバが落ちてもエディタ本体は壊れない（自動再起動ループはしない）
- git: シェルの `git` コマンド（isomorphic-git 1.45.10 + buffer 6.0.3 を
  初回実行時に遅延ロード、ZenFS直結）とVSCodeのSCMビュー統合。
  - ローカル: init / status [-s] / add（`.`・個別・ディレクトリ・-f）/
    commit -m [-a] [--amend] / log [--oneline] / diff [--staged] /
    branch [-a] / checkout・switch [-b] / merge [--abort] / restore / reset /
    rm / mv / config / remote / stash / tag / rev-parse / show。
    .gitignoreを尊重し、cwdがサブディレクトリや /mnt 配下でもルートを発見する。
    作者は GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL 環境変数、次に .git/config の
    user.name / user.email
  - リモート: clone / fetch / pull / push は公共CORSプロキシ
    https://cors.isomorphic-git.org 経由。認証PATは入力ボックスで受け取り、
    既定ではセッション内メモリのみに保持する
    （GITHUB_TOKEN / GIT_TOKEN 環境変数でも可。GITHUB_TOKENは
    github.com専用、GIT_TOKENはGIT_TOKEN_HOSTで送信先ホストを指定でき、
    未指定ならgithub.com用）。
    コマンド「Browser IDE: Git HTTPSトークンを設定」で明示設定すると
    ブラウザ内IndexedDB（ワークスペース外）に送信先ホスト
    （既定github.com）へ紐付けて永続保存され、そのホストへの
    clone/fetch/pull/pushでだけ自動使用される。他ホストへは送信されず、
    そのホスト用トークンの入力を求める。認証成功時にもそのホスト専用
    として保存するか確認する。削除は「Browser IDE: Git HTTPSトークンを削除」
    （全ホスト分）。
    ワークスペースのファイル・.git/config・settings.jsonには書かず、
    ログ・デバッグ情報にも値は出さない（有無のみ）。
    **保存したトークンはブラウザ内に平文相当で残るため、共有端末では
    使わず、権限は最小限（Contents read/write等）にすること。**
    公共プロキシを経由する点にも留意すること
  - SCMビュー: ステージ済み / 変更 / 未追跡のグループ表示、A/M/D/Uバッジ、
    コミットボックス（Ctrl+Enter）、ファイルクリックでdiff、
    ステージ / アンステージ / すべてステージ、ブランチ表示・切替（ステータスバー）。
    FS変更で自動更新される
- C / Python / Markdown / JSON のシンタックスハイライト
- HTML / CSS / JavaScript / TypeScript の言語サポート
  （公式default-extension: html / css / javascript / typescript-basics +
  html-language-features / css-language-features /
  typescript-language-features、すべて41.0.0）。
  タグ補完・CSSプロパティ補完・JS/TS補完・hover・診断（TS型チェック含む）・
  定義ジャンプが効く。言語サーバ資産（htmlServerMain / tsserver.web 等）は
  対象ファイルを開くまで取得されない遅延ロードで、取得後はSWキャッシュに残る。
  サンプルは `site/index.html` / `site/style.css` / `site/app.js`
- プレビュー配信（SW疑似HTTPサーバー）:
  配信実体（browser-ide.preview-server）とUI（browser-ide.preview-ui）の
  2拡張に分割されている。UI拡張を無効化しても配信は止まらず
  （パネルと通知が消えるだけ）、実体拡張を無効化すると全セッションが止まる。
  コマンドパレット「Browser IDE: フォルダをプレビュー配信」
  （Ctrl+Alt+V、エクスプローラのフォルダ右クリックでも可）で
  `/workspace`・`/home/user`・`/mnt` 配下のフォルダを指定すると、
  エディタエリアの本物のタブ（WebviewPanel。再読み込み / 新規タブで開く
  ボタン、配信元フォルダとURL表示。タブの移動・分割・閉じるは標準どおりで、
  タブを閉じても配信は継続する）と新規タブで開けるURL
  （`preview/<セッションID>/`）でHTTP配信する。
  配信中はセッションごとに停止ボタン（キャンセル）付き通知と
  ステータスバー表示が出る。index.html既定、相対パスのCSS/JS/画像解決、
  404表示に対応。ファイル変更は自動検知して更新する
  （エディタ保存・シェル書き込み・git操作・/mnt実フォルダの外部変更。
  新規作成・削除も反映し、配信対象フォルダ外の変更ではリロードしない）。
  「プレビュー配信を停止」で終了
  - 既定は別オリジン版: 設定 `browser-ide.preview.hostUrl`
    （既定 `https://swprev.staticode.f5.si/`）のプレビューホストへ
    ファイル群をpostMessageで同期し、そちらのSWが配信する。
    配信コンテンツのJSはIDEオリジン（ワークスペース）へアクセスできない。
    Safari（COEP: require-corp、credentialless未対応）でも埋め込めるよう、
    ホスト前段のCloudflare WorkerがCOEP/CORPヘッダを付ける
    （デプロイとDNSプロキシ有効化は運用者作業。手順は同README）。
    ホストの構成とデプロイ手順は、サブモジュール
    [preview-host/README.md](preview-host/README.md)
    （aokpc/code-static-prev-host）
  - 設定を空にすると同一オリジン版: IDEのSWが
    `./preview/<セッションID>/...` を横取りし、IDEページへ問い合わせて
    ZenFSから直接配信する（/mnt実フォルダもそのまま配信可能）。
    **注意: 配信コンテンツのJSはIDEと同一オリジンで動くため、
    ワークスペース（IndexedDB）へアクセスし得る。信頼できる自分の
    コード専用。** IDEタブを閉じている間は配信できない（503）
  - ホストに接続できない場合は同一オリジン版へのフォールバックを確認する。
    別オリジン版の新規タブ表示はファイル群をURLフラグメントで転送するため
    合計700KBまで（超える場合は同一オリジン版を新規タブで開く）。
    新規タブは開いた時点のスナップショットで、ライブリロードはパネルのみ。
    未保存のエディタ変更は反映されない（保存時に自動更新）
- PWA / キャッシュ: manifest + アイコン（自前SVG/PNG）でインストール可能。
  Service Workerは1本（`public/coi-serviceworker.js`）で
  cross-origin isolationの後付けとキャッシュを兼ねる:
  - アプリシェルはビルドごとのキャッシュ名（成果物ハッシュ）で保持し、
    activate時に旧ビルドのキャッシュを削除。コアファイルはプリキャッシュ、
    ハッシュ付きアセットはcache-first、ナビゲーションはnetwork-first
    （HTTPキャッシュを再検証し、古いindex.htmlが削除済みハッシュ資産を
    参照し続けないようにする。オフライン時はキャッシュしたindex.htmlで起動）。
    エラーレスポンス（非200）はキャッシュせず、混入した非200キャッシュは
    読むときに捨てる。ハッシュ資産の404やチャンク読み込み失敗を検知すると、
    キャッシュを掃除して一度だけ自動再読み込みする（自己修復）。
    手動復旧用にコマンドパレット
    「Browser IDE: キャッシュを全て削除して再読み込み」もある
    （Cache Storage全削除＋SW登録解除＋リロード。ワークスペース等の
    IndexedDBデータは消えない）
  - CDNツールチェーン（clang / Pyodide / clangd / Pyrightの固定バージョンURL）は
    別キャッシュにcache-firstで保持し、アプリ更新では消さない。
    一度使ったツールはオフラインでも再利用できる。
    CDNから取得するJS（clang / Pyodide / ELF / Arduinoツール /
    Pyright / clangd.js / xz・zstd展開）は既知のSHA-256と照合して
    から実行する（wasm資産はライブラリ内部取得のため対象外）
  - SW更新時に強制リロードはしない（作業状態を失わないため。
    cross-origin isolation有効化のためのリロードはセッション内1回まで）
  - クロスオリジン取得はツールチェーン許可リスト以外横取りしない。
    SWがfetchして返すとno-cors画像（Open VSXのアイコン等）がopaque
    レスポンスになり、COEP下でCORP判定に弾かれて表示できないため。
    素通しすればブラウザがcredentiallessとして処理する
  - Worker起動のCOEP対策: crossOriginIsolatedなページからWorkerを
    起動すると、WorkerスクリプトのレスポンスにCOEPが無い場合に
    「not-set cross-origin-embedder-policy」でブロックされる。
    SWは同一オリジン資産へ常にCOEP/CORPを付け、fetchハンドラの
    例外時もCOEP付きレスポンスで返す（rejectするとCOEP無しの
    ネットワーク取得へフォールバックするため）。さらに自前Worker
    （clang / wasm / elf / python / arduino / clangd）はBlob URL
    ラッパー経由で起動し、SW未制御・更新途中でも起動できるようにする
- 軽量設定プリセット: コマンド「Browser IDE: 軽量設定プリセットを適用」で
  描画・メモリ負荷を下げる設定一式（ミニマップ／スティッキースクロール／
  括弧ペア色付け／空白描画／セマンティックハイライトの無効化、
  長い行のトークン化上限引き下げ、スムーススクロール無効化、
  ターミナルスクロールバック削減、アイドルWorker停止の短縮）を
  変更一覧の確認後にユーザー設定へ適用する。適用前の値は保存され、
  「Browser IDE: 軽量設定プリセットを復元」で元に戻せる
- 既定設定: テーマ（Default Dark Modern / vs-seti）、フォント14px、タブ幅4、
  自動保存off、改行LF、起動時welcomeなし等。投入は2段構え
  （初回のみsettings.jsonへシード + configurationDefaultsで低優先度の既定値）
  なので、既存ユーザーの設定は上書きされない
- キーバインド（ユーザーのkeybindings.jsonで上書き可能）:
  Ctrl+` ターミナル表示切替（VSCode既定）、Ctrl+Alt+T 新しいシェル、
  Ctrl+K Ctrl+O フォルダを開く、Ctrl+K Ctrl+Shift+O 前回のフォルダを再度開く、
  Ctrl+Alt+C clangd再起動、Ctrl+Alt+P Pyright再起動、
  Ctrl+Alt+V フォルダをプレビュー配信
- 起動時はローディング表示を出し、workbench初期化完了で消す
  （読み込み失敗時は理由を表示）。サンプルREADMEに使い方と
  初回ダウンロード量の注意を記載（既存ワークスペースは上書きしない）
- GitHub Pages向け: `base: './'`、coi-serviceworkerでcross-origin isolationを後付け

### 初回ダウンロード量の見積もり（gzip換算、実測ベース）

| 対象 | タイミング | サイズ |
|---|---|---|
| アプリ本体（プリキャッシュ分） | 初回訪問 | 約3.6MB |
| アプリ本体（dist全体、遅延チャンク含む） | 必要に応じて | 約13.5MB（生52MB。日本語パック+ギャラリーで約3MB増） |
| HTML/CSS/JS/TS言語サーバ資産（dist内、対象ファイルを開いたとき） | 初回HTML/CSS/JS/TS表示 | 約5MB（生約20MB。sourcemap等は除外済み） |
| clang（YoWASP: bundle + llvm.core.wasm + sysroot tar） | 初回clang実行 | 約27MB |
| Pyodide | 初回python実行 | 約6.4MB |
| clangd（wasm + sysroot tar ※clangと共有） | 初回C/C++ファイル表示 | 約21.6MB（clang取得済みなら約17.3MB） |
| Pyright | 初回Pythonファイル表示 | 約3.2MB |

すべて使った場合の合計は約65MB前後。いずれもService Workerに
キャッシュされ、2回目以降とオフライン再訪では再ダウンロードされない。
CDNの圧縮方式（brotli等）で実際の転送量は変わる。

### メモリ使用量の目安と対策

大型Worker（clangd / Pyright / TS・HTML言語サーバ / clang / Pyodide）は
一度起動すると常駐し、wasmメモリは縮まないため、全部使うと
Chrome全体で1GB超になる（ヘッドレスChrome実測、PSS換算:
起動直後約0.84GB、C/Python/TS/HTMLを開いて約1.16GB、
clangコンパイル後約1.31GB、その後繰り返し使っても単調増加はしない。
リロード直後は約0.42GB）。内訳の大半は常駐Workerのwasmメモリと
解析データで、メインスレッドのJSヒープは約65MB程度。

対策として、アイドル時に大型Workerを停止して解放する
（設定 `browser-ide.memory.idleShutdownMinutes`、既定10分、0で無効）:

- clang / wasm実行 / Python実行のWorker: 最後の実行から設定時間
  経過で停止。次回実行で再生成される（資産はSWキャッシュから読むため
  再ダウンロードは無いが、初期化に数秒かかる。Pythonのimport済み
  モジュール・REPL変数は失われる。実行中・REPL中は停止しない）
- clangd / Pyright: 対象ファイルのタブが1つも開いていない状態が
  設定時間続くと停止。次に対象ファイルを開くと再起動する
  （診断の再計算に数秒〜十数秒かかる）

実測では、アイドル停止で約1.14GB→約0.47GBまで下がった。
すぐ解放したい場合は、対象ファイルを閉じて待つか、内蔵拡張
（browser-ide.clangd 等）を無効化するか、ページをリロードする。
ターミナルのscrollbackは既定1000行（`terminal.integrated.scrollback`）、
シェル履歴は1000行まで保持する。

永続バックエンドにIndexedDBを選んだ理由: promises APIでトランザクション完了まで
待てるため書き込みの耐久性が単純で、権限も不要。OPFSの同期アクセスは
Worker専用でメインスレッドでは結局asyncになるため、実フォルダ用の
WebAccess経路と役割を分けた。

検証: ヘッドレスChrome（distをヘッダなし配信、CDN資産は同バージョンの
ローカル資産に差し替え）で回帰一式21項目PASS。
Phase 8は別途19項目PASS。プレビュー分割は別途24項目PASS
（両拡張の有効/無効分離、通知・パネルの停止ボタン、エディタ保存と
シェル書き込みの自動更新、新規作成・削除の反映、同一/別オリジン両方式）（日本語UI・en切替、拡張機能タブの@builtin一覧、
git/プレビュー無効化→停止→再有効化、VSIX拒否/インストール/動作/
リロード後残存/アンインストール、Open VSX実在拡張のVSIXインストール）
（workbench起動、エクスプローラ、シェル、clang→実行、python、LSP診断C/Python、
git init→commit、リロード永続化、オフライン再訪での起動・シェル・
clang再コンパイル、manifest/SWキャッシュ、既定設定、キーバインド）。
実CDNからの取得は未検証（下記制約参照）。

## 開発

```sh
git clone --recurse-submodules https://github.com/aokpc/code-static.git
# 既存クローンでは: git submodule update --init
npm install
npm run dev        # http://localhost:5173 （COOP/COEPヘッダ付き）
npm run typecheck
npx tsc -p tsconfig.checkjs.json  # SW / preview-host / apt-proxy-worker の素JS型検査
npm run build      # dist/ に出力（約52MB。SWのバージョン/プリキャッシュ一覧を注入）
python3 scripts/generate-icons.py  # アイコンPNG再生成（PIL使用）
npm run preview
```

## デプロイ（GitHub Pages）

1. GitHubにリポジトリを作成してpushする（名前・公開範囲は任意。
   `base: './'` のためプロジェクトサイトのサブパス配信でも動く）
2. リポジトリの Settings → Pages → Source を「GitHub Actions」にする
3. mainへpushすると `.github/workflows/pages.yml` がbuildしてPagesへデプロイする

COOP/COEPヘッダはPagesで設定できないため、Service Workerが後付けする。
初回訪問時はisolation有効化のため一度だけ自動リロードされる。

## 構成

`src/` は機能別に階層化している（core / shell / arduino / collab / git /
preview / deb / node / lsp / workers。入口の `src/main.ts` のみ直下）。

- `src/core/setup.ts` … workbenchのサービス構成・Worker・初期レイアウト
- `src/core/vfs.ts` … ZenFS初期化・マウント、VSCode向けFSプロバイダ、
  シェル用FSアダプタ、外部変更ポーリング
- `src/core/folder.ts` … フォルダを開く / 前回のフォルダを再度開く（ハンドル永続化）
- `src/core/workspace.ts` … 初期化入口。初期ファイル群は `src/sample-workspace/` 配下の実ファイルとして定義し、`import.meta.glob`（?raw）で取り込む
- `src/shell/shell.ts` … UI非依存の最小シェル本体
- `src/shell/tools.ts` … clang / wasm実行 / ELF実行 / python のメインスレッド側（Worker管理・FS同期）
- `src/workers/` … clang.worker / wasm.worker / elf.worker / python.worker /
  arduino.worker（post.ts はpostMessage共通処理、fs-sync.ts は書き込み時同期）
- `src/shell/stdin-channel.ts` … SABブロッキングstdinチャネル
- `src/shell/tool-protocol.ts` … メイン⇄Workerの共通プロトコル
- `src/shell/terminal.ts` … 疑似ターミナルと既定ターミナル用バックエンド
- `src/main.ts` … 表示言語を決めて本体を読み込むブートストラップ
- `src/i18n/` … メッセージカタログ（messages.ja.ts / messages.en.ts）と
  `t()` / 表示言語解決（index.ts）。文字列追加はja/en両方へ
- `src/core/app.ts` … workbench初期化と内蔵拡張の有効化
- `src/core/builtin-extensions.ts` … 内蔵拡張の定義（manifest・activate・後始末）と
  登録/有効化マネージャ。拡張間連携はシェルの外部コマンドレジストリ
  （`src/shell/shell.ts` の registerExternalCommand）が中心
- `src/core/vsix.ts` … .vsix手動インストール（zip展開・Web拡張検証・
  IndexedDB保存・SW経由ファイル配信で登録）
- `src/git/git.ts` … シェルgitコマンド本体（isomorphic-git遅延ロード、diff生成、認証）
- `src/git/scm.ts` … SCMビュー統合（SourceControl、diff内容プロバイダ、ブランチ切替）
- `src/lsp/` … LSPクライアント（client.ts）、VSCode API橋渡し（bridge.ts）、
  clangd / Pyright起動（clangd.ts / pyright.ts）、遅延起動・ステータスバー（index.ts）
- `public/lsp/clangd.worker.js` … clangd.wasm実行用classic Worker
  （CDNからclangd本体とsysrootヘッダを取得してMEMFSへ展開）
- `public/coi-serviceworker.js` … Service Worker（COOP/COEP後付け + PWAキャッシュ。
  ビルド時にviteプラグインがバージョン・プリキャッシュ一覧・
  ツールチェーンURL・MIME表を注入。プリキャッシュ失敗時はinstallを
  失敗させ旧世代を保持し、直前世代のassetsは旧タブの遅延チャンク用に残す）
- `src/preview/preview-server.ts` … プレビュー配信の実体（セッション管理、
  同一オリジン版のSW連携、別オリジンホストへの差分同期、ファイル変更検知）
- `src/preview/preview-ui.ts` … プレビュー配信のUI（Webviewタブ、再読み込みボタン、
  配信中通知、ステータスバー、フォルダ選択）
- `src/collab/collab.ts` … 共同編集（Yjs + y-webrtc。ファイル同期・チャット・
  共有ターミナル・カーソル表示）
- `src/arduino/arduino.ts` / `src/arduino/arduino-assets.ts` / `src/arduino/arduino-libs.ts` /
  `src/arduino/arduino-examples.ts` / `src/arduino/arduino-serial-ui.ts` … Arduino
  （ATmega328P）コンパイル・書き込み・ライブラリ管理・example・
  シリアルモニタ/プロッタ
- `src/deb/deb.ts` … .deb手動インストール（dpkg / aptコマンド、rootfs管理）
- `src/node/npm.ts` … npmコマンド（ホスト側実装）。`src/node/node-polyfills.d.ts` はpolyfill型宣言
- `src/core/builtin-files.ts` … builtinファイル供給（/sysroot・
  /typeshed-fallback・/arduino・/libraries の読み取り専用FS）
- `src/core/upload.ts` … ファイル/フォルダのアップロード取り込み
- `src/core/extensions-view.ts` … 拡張機能ビューの内蔵拡張一覧・有効化UI
- `src/core/debug.ts` … デバッグ情報表示・拡張記録のバックアップ/復旧
- `src/core/lightweight.ts` … 軽量設定プリセット
- `src/core/cache.ts` … キャッシュ全削除コマンド
- `src/git/git-auth-host.ts` … gitトークンの送信先ホスト紐付け
- `src/core/integrity.ts` … CDN取得物のSHA-256照合・上限付き読み取り
- 共通基盤: `src/core/toolchain.ts`（CDNツールチェーンURLの単一定義。
  SWへはビルド時注入）、`src/core/mime.ts`（MIME表の単一定義）、
  `src/core/bytes.ts`（base64変換）、`src/core/walk.ts`（ZenFS走査）、
  `src/core/limits.ts`（同期上限・除外ディレクトリ）、
  `src/core/validate.ts`（外部由来JSONの境界検証）、
  `src/core/lru-cache.ts`（バイト数上限LRU）
- `preview-host/` … 別オリジンプレビューホスト（SW + コントローラページ +
  前段Cloudflare Worker。Gitサブモジュール aokpc/code-static-prev-host。
  そのリポジトリがそのままPages配信され、CNAME=swprev.staticode.f5.si 同梱。
  WorkerはSafari対応のためCOEP/CORPヘッダを付ける。手順は preview-host/README.md）
- `apt-proxy-worker/` … apt自動取得用CORSプロキシ（Cloudflare Worker単一ファイル。
  Gitサブモジュール aokpc/code-static-apt-cors。許可リスト方式で
  公式ミラーのみ中継。デプロイは運用者が行う。
  手順は apt-proxy-worker/README.md）

サブモジュール（preview-host / apt-proxy-worker）を更新する場合は、
先にサブモジュール側リポジトリへcommit・pushし、次に本体で
`git submodule update --remote <path>` して参照コミットをcommitする。
本体のビルド・Pagesデプロイにサブモジュール内容は不要なため、
ワークフローでは取得しない。
- `public/manifest.webmanifest` / `public/icon.svg` / `public/icons/` … PWAマニフェストとアイコン
- `scripts/generate-icons.py` … アイコンPNG生成

検証用に `window.__browserIde`（mountDirectoryHandle / fs / vscode）を公開している。

## 互換性前提

- ビルドtargetは `esnext`（vite.config.ts）。トランスパイルで古い
  ブラウザ向けに落としていないため、対象は現行のChrome / Edge /
  Firefox / Safari（いずれも直近のメジャーバージョン想定）。
  具体的にはES2022以降の構文・API、Service Worker、Cache Storage、
  IndexedDB、WebAssembly、モジュールWorkerが前提。
- 機能ごとの追加前提: フォルダを開く=File System Access API
  （Chrome / Edgeのみ）、Arduino書き込み=WebSerial（同）、
  clangd・対話stdin=SharedArrayBuffer（cross-origin isolation必須。
  SafariはCOEP require-corpで成立させるがclangdは共有メモリ
  postMessage可否で判定）、共同編集=WebRTC。
- 開発環境: Node.jsはVite 8 / TypeScript 7の要求に従う
  （package.jsonにenginesは未記載。Node 20.19+ / 22.12+ が目安）。
  依存はpackage.jsonでバージョン固定（@codingame系は完全固定、
  その他はキャレット範囲）。更新時はSWツールチェーン
  （src/core/toolchain.ts）のバージョンとSHA-256照合値を合わせて確認する。

## 既知の制約

- extension host iframeは同一オリジン（GitHub Pagesは単一ドメインのため）。
  外部Web拡張を入れる場合はサンドボックス警告が出る。
- 拡張機能はWeb拡張のみ。ギャラリー（Open VSX）からの実インストールは
  ブラウザ実機未検証（開発VMのChromeが外部到達不可のため。
  Open VSXのAPI応答と、実在拡張の.vsix手動インストールで代替検証）。
  .vsixで入れた拡張は内蔵扱い（@builtin表示）で、アンインストールは専用コマンド。
  内蔵拡張の無効化反映はリロード時（実行中の即時停止は後始末のみ実装）。
  ターミナルプロファイルはcontributesに書くと拡張自体が無効判定されるため
  API登録のみ（プロファイル一覧に出ない場合がある）。
- フォルダを開く機能はFile System Access API対応ブラウザ（Chrome / Edge）のみ。
  非対応ブラウザではコマンド実行時にその旨を表示する。
- 外部変更の検知はポーリングのため最大3秒遅れる。.git / node_modules 配下と
  5000件を超える分は対象外。自分の書き込み直後（約6秒以内）の外部変更は
  二重通知抑制に巻き込まれて通知されないことがある。判定は
  mtime+sizeのみのため、同サイズ・同mtimeの外部変更は検知できない。
  非表示タブではポーリングを止め、再表示時に検知する。
- clang / python / LSP の初回ロードはCDN依存
  （一度取得すればSWキャッシュでオフラインでも使える）。
  ブラウザ実機での実CDN取得は未検証（検証は同バージョン資産のローカル差し替え）。
  コンパイル・実行の対象はcwd配下のみ（.git / node_modules / __pycache__ 除外、
  既定で最大2000ファイル・合計64MB。設定
  `browser-ide.fs.collectMaxFiles` / `collectMaxTotalMB` で変更可能。
  Nodeはnode_modules込みで既定20000ファイル・256MB、設定
  `browser-ide.fs.nodeCollectMaxFiles` / `nodeCollectMaxTotalMB`）。
  cwd外のソースは含められないため、プロジェクトルートで実行すること。
- stdinは行単位（cooked mode相当）。1文字単位の入力（getchar即時反応等）は
  Enterまで届かない。パイプのデータはテキストとして扱う。
  パイプラインはステージ逐次実行で、パイプ/リダイレクトのキャプチャは
  32MBで切り捨てる（警告表示）。同じ実行系（clang/Python等）を
  複数ターミナルで同時に使うと、後から開始した方は前の完了を待つ。
- Pythonのファイル同期は書き込み時同期＋終了時の差分書き戻し。
  REPL中の書き込みもその場で反映される。clangはYoWASPが出力ツリーを
  完了時にしか返さないため、生成物の同期はコンパイル完了時点になる。
  pipで入れたパッケージはsite-packagesに永続化されるが、
  manylinux wheelしかないパッケージは入らない（理由を表示して失敗する）。
- wasm32のため `sizeof(long)==4`。C/C++のファイルI/Oはcwd配下のみ。
- LSPの初回ロードはCDN依存（clangd約21MB・Pyright約3MB、以後SWキャッシュ）。
  clangd.wasmはpthreadビルドで共有メモリ必須
  （単スレッド版は配布されていない）。SafariはCOEP credentialless
  未対応のため、WebKit系UAではSWがCOEP require-corpに切り替えて
  cross-origin isolationを成立させる。起動可否は共有メモリの生成と
  postMessage共有の実測で判定し、共有できない環境ではclangdを
  起動せず理由を一度だけ通知して診断・補完なしで編集・コンパイル・
  実行のみ使える。PyrightはSAB不要でそのまま動く。
  SW更新で隔離が成立していない文書は自動で更新確認＋リロードして
  自己修復する。効いているSWの世代とCOEPモードは
  「Browser IDE: デバッグ情報を表示」で確認できる。
- Safari／SAB未対応環境の対応範囲: エディタ・シェル・仮想FS・git・
  clangコンパイル・wasm/Python/ELF実行・Arduinoコンパイルは利用可
  （対話stdinとPythonのCtrl+C割り込みバッファは不可。Ctrl+Cは
  Worker再生成で代替、パイプ入力は可）。clangdは上記の通り不可。
  フォルダを開く（File System Access）とArduino書き込み（WebSerial）は
  非対応ブラウザでは理由を表示する。Safari実機は未検証。
- Pyrightの仮想FSは起動時に投入したファイルが基準。起動後に作った
  開いていない.pyは、開くかPyrightを再起動するまでimport解決に載らないことがある。
- clangdのcompile_commands.json自動生成は起動時点のソース一覧が基準。
  後から追加したファイルはfallbackフラグで解析される。
- LSPで対象にするのは /workspace と /mnt 配下のファイルのみ
  （最大2000ファイル・合計32MB、.git / node_modules / __pycache__ 除外）。
- プレビュー配信の制約: 同一オリジン版はIDEタブが開いている間だけ配信でき、
  配信コンテンツはIDEと同一オリジン（上記注意）。別オリジン版は
  スナップショット同期（上限2000ファイル・64MB、.git / node_modules 除外）で、
  セッション同士はホストの同一オリジンを共有する（完全隔離には
  セッションごとのサブドメインが必要）。どちらの版もURLを知る人は閲覧できるため、
  秘密情報を含むフォルダは配信しないこと。HTMLへのライブリロード
  スクリプト注入はCSP meta等でブロックされる場合がある
  （その場合はパネル側の再読み込みで代替）。
- 未検証（実機確認待ち）: 実CDNからのツールチェーン取得、
  実フォルダピッカー（showDirectoryPicker）と権限再付与、
  公共CORSプロキシ経由のgit clone/push、GitHub Pages実機配信、
  PWAインストール（beforeinstallprompt）の実機挙動、
  swprev.staticode.f5.si 実機配信（DNS/Pages設定済み・200確認済み、
  プレビュー同期の実機確認待ち）。
