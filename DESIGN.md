# ブラウザIDE（vscode.dev風・静的ページ）設計

目標: 静的配信のみ（サーバなし）で、仮想シェル / 仮想FS / Chromeフォルダ編集・同期 /
C(clang) / Python / clangd相当 / Python拡張相当 / git を実現する。

アプリ名はcode-static。2026-12-19に旧名browser-ideから表示名・
設定キー接頭辞（`code-static.*`）・コマンドID・内蔵拡張ID・
IndexedDB/localStorage/Cache Storage名・配布ファイル名まで全変更した
（ユーザー指示）。移行処理は入れず、旧IDの設定・接続トークン・
インストール済み拡張は引き継がれず初期状態に戻る。旧IDの
ブラウザ内データは起動時に削除する（`src/core/legacy-cleanup.ts`。
旧版の/home実体`browser-ide-home`とworkspace内の利用者ファイルは
消さない）。旧版（legacy/github-io）は対象外で旧名のまま。

## 索引

- 前提となる事実
- エディタ基盤の選択（最重要の分岐）
- 仮想FS（中心設計）
- 仮想シェル
- 言語機能（拡張相当）【Phase 4で実装】
- git【完了 2026-12-13】
- フェーズ計画
- PWA / キャッシュ【Phase 6で実装】
- 決定事項（2026-12-13）
- JS/HTML/CSS言語サポート【Phase 7で実装】
- プレビュー配信（SW疑似HTTPサーバー）【Phase 7で実装】
- 日本語化・拡張機能・内蔵機能の拡張化【Phase 8で実装】
- /home構造・シェル拡張・コピペ【2026-12-14】
- builtinファイル供給・Python import解決【2026-12-14】
- pip永続化・bash/sh【2026-12-14】
- メモリ使用量の調査と対策【2026-12-14】
- Arduino（ATmega328P）【2026-12-14】
- Arduinoビュー / 右クリックフォルダマウント【2026-12-14】
- Arduino向けclangd【2026-12-14】
- SWキャッシュ不具合修正 / which / seed README更新【2026-12-14】
- Arduinoライブラリインポート【2026-12-14】
- Safari / SharedArrayBuffer未対応環境【2026-12-14】
- Safariでclangdが弾かれる問題の再調査【2026-12-14】
- Safariで新SWが効かない問題【2026-12-14】
- SafariでSandbox access violationが量産される問題【2026-12-14】
- Arduino example / シリアルモニタ・プロッタ【2026-12-14】
- Arduinoエミュレーター連携（avr-circuit-emu）【2026-12-15】
- Node.js実行: BrowserPod削除と独自実装の検討【2026-12-15】
- セキュリティ監査修正（2026-12-15）
- SW・性能・保守監査修正（2026-12-15）
- 正しさ監査修正（2026-12-15）

## 前提となる事実

- 本家VSCode拡張（vscode-clangd、Python拡張/Pylance）はそのままでは動かない。
  ネイティブバイナリ・Node依存のため。実体は「clangd.wasm / pyright を
  LSPサーバとしてWorkerで動かし、エディタに接続する」ことになる。
- 重い部品はすべて遅延ロード必須:
  clang 約23MB（圧縮後、実測済み）/ Pyodide 約7MB〜 / clangd.wasm 数十MB級 /
  pyright バンドル / Monaco or VSCode workbench 数MB。
- 静的ホスティング（GitHub Pages等）では COOP/COEP ヘッダを設定できない。
  SharedArrayBuffer が要る機能（PyodideのCtrl+C割り込み、clangdのスレッド）は
  coi-serviceworker で cross-origin isolation を後付けするか、
  Worker terminate で代替する。

## エディタ基盤の選択（最重要の分岐）

### A. Monaco + 自作UI
- Monaco Editor + 自作のファイルツリー/タブ/ターミナルパネル（xterm.js）。
- LSP接続は monaco-languageclient（clangd.wasm / pyright-browser とも実績あり）。
- 利点: 軽い、制御が効く、ビルドが単純。シェル/FS/gitの統合が自由。
- 欠点: VSCodeのUI（設定、SCMビュー、拡張機能ギャラリー等）は自作分だけ。
  本物の.vsix拡張は動かない。

### B. @codingame/monaco-vscode-api で本物のVSCode workbench
- VSCodeのサービス群（files/extensions/terminal/scm/search等）を
  service override として差し込み、workbench UIごと埋め込む。
  Web拡張（.vsixのweb版）も extension host Worker で動く。
- 自作のweb拡張として「仮想FSプロバイダ + 疑似ターミナル + コマンド」を
  localExtensionHost に登録する形になる。
- 利点: 見た目・操作がほぼvscode.dev。設定・キーバインド・テーマが本物。
- 欠点: バンドルが重くビルドが複雑（Vite + 各種Worker、
  extension host は別ドメイン配信が前提の構成がある）。
  それでも clangd/Python 本家拡張は動かず、自作web拡張でLSPを包む必要がある。

推奨: まずAで基盤（VFS/シェル/ツール）を作り、部品をUI非依存にしておく。
Bへ移る場合も VFS/シェル/各Worker はそのまま流用できる。

**決定（2026-12-13）: Bを採用。** シェル等の部品はUI非依存に分離して作る。

## 仮想FS（中心設計）

ZenFS（Node fs互換API）を中核にし、複数バックエンドをマウントする。

- `/workspace` … IndexedDB（永続化される既定ワークスペース。Phase 2で実装。
  promises APIでトランザクション完了まで待てる耐久性の単純さと権限不要で選定。
  OPFS同期アクセスはWorker専用でメインスレッドではasyncになるため見送り）
- `/mnt/<名前>` … File System Access API（showDirectoryPicker）で開いた
  Chromeの実フォルダ。ZenFSのWebAccessバックエンドでマウント（Phase 2で実装）。
  ミラー同期ではなく直接編集（edit-in-place）が基本。
  ハンドルはIndexedDBに保存し、次回はクリックで権限再付与。
  外部変更の検知はポーリング（FileSystemObserverは実験的）。
- `/tmp` … InMemory

各ツールとの接続:
- エディタ / シェル / git(isomorphic-git) / pyright … ZenFSを直接共有
- clang(YoWASP) … 仮想FSツリーを渡して受け取る方式。
  cwd配下⇄ツリー変換のブリッジを実装（Phase 3。CDN遅延ロード、
  進捗は--versionプリフェッチで取得）
- Pyodide … FSが別（MEMFS）。実行前にcwd配下を投入し、実行後に
  差分を書き戻す方式で実装（Phase 3。mountNativeFSは未使用）
- 書き込み時同期（clang / wasm / Python / ELF共通）: Worker側FSの
  書き込み・削除・リネームを検出した時点でpostMessageし、ホスト
  （tools.tsのapplyFsSync）がZenFSへ適用する。共通レポーターは
  src/workers/fs-sync.ts（200msデバウンスのリーディング＋トレーリング、
  close/fsync・リネーム・入力待ちブロック前・REPL行完了で即時flush、
  大きい送信直後は間隔を最大2秒まで伸ばす）。フック箇所は、ELFが
  treeFs（mountProjectFileSystem capability）、PythonがEmscripten FSの
  trackingDelegate（site-packages配下は除外しpip永続化に任せる）、
  wasmがpreopenのfd書き込み系ラップ＋path_unlink/path_link組による
  リネーム検出、clangはYoWASPが出力ツリーを完了時にしか返さないため
  生成・変更分をdone直前に送る。終了時の差分書き戻しは保険として残し、
  wasm/Python/ELFは削除も伝播する（clangの出力ツリーは全体を表さない
  ため削除伝播はしない）。逆方向（エディタ編集→ゲスト）は競合管理が
  要るため対象外で、実行中に同じファイルを編集するとゲスト側の
  書き込みで上書きされる。プロトコル（tool-protocol.tsのFileSyncChange）
  はnodejs等の実行系も同じ形で乗れる
- clangd.wasm … MEMFSにワークスペースとsysrootヘッダを供給し、
  compile_commands.json（無ければ既定フラグで生成してclangd内FSにだけ置く）
  か .clangd で設定（Phase 4で実装）

## 仮想シェル

xterm.js + 自作シェル。プロセスは存在しないので
「コマンド = Worker上の非同期タスク」として実装する。

- パーサ: クォート、パイプ、リダイレクト、&& / ||、環境変数、$? 程度
- coreutils相当（JS実装）: ls cat echo mkdir rm cp mv pwd cd touch head tail grep wc find clear
- clang / clang++ … YoWASP clang をWorkerで実行（既存 clang-wasm-min の移植）
- ./a.out … wasmバイナリを検出してWASIシムで実行。
- Linux ELF実行（Phase 12）: OSなしユーザーモードエミュレーション。
  blink（jart/blink、ISC）のwasm化パッケージ @specy/x86 7.0.0（ISC）を
  CDN遅延ロードし、syscall層をcwdファイル群（ZenFSと実行前後同期）と
  ターミナルへ橋渡しする。標準ライブラリは実装せずmusl/glibcを
  ゲスト側で実行させる。x86-64のみ。静的リンクと動的リンクglibc
  （パッケージ同梱のld-linux/libc.so.6等を遅延取得）に対応。
  スレッド・fork・ソケットは未検証。IDE内clang（YoWASP）は
  wasmターゲット専用でx86-64オブジェクトを生成できないため、
  ELFのコンパイル経路は未対応（持ち込みELF前提。将来はchibicc等の
  wasm化Cコンパイラ＋blink内GNU as/ldが候補）。
  対話stdinはSAB + Atomics.waitのブロッキングチャネルで実装（Phase 3）。
  TUI対応: @specy/x86のfakettyはisatty真・TCGETSでcooked設定を返すが
  TCSETSは成功して何も変えず（raw切替をゲストから検知できない）、
  TIOCGWINSZは80x24固定。そこでホスト側で代替画面の出入り
  （DECSET/DECRST 1049/1047/47、チャンク境界持ち越し付き）をstdoutで
  検出してターミナル入力をraw化し、キー入力（矢印・制御文字・ESC）を
  SAB経由でバイト単位に逐次渡す。cooked時はEnterで1行まとめて届くため
  scanf等の行入力は従来どおり。入力待ちはrunUntilBlockedの
  stopReason(kind='input')で受けてprovideInput→再開をループする
  （inputRequestコールバック内でprovideInputすると次の読み取りで
  止まる）。画面サイズは起動時のxterm寸法をCOLUMNS/LINESで渡す
  （ncursesは環境変数を優先。実行中リサイズのSIGWINCH通知は
  @specy/x86に手段が無く未対応）。TERM=xterm-256colorを常時設定し、
  terminfoはrootfs優先、無ければ同梱のxterm/xterm-256color
  （ncurses-base由来。nano/lessの依存に含まれないため）を配置。
  /etc/passwd・/etc/group・/root/.local/share/nano/も無ければ補い
  （ゲストuid=0、HOME=/root）、nanoのidentity/history警告を防ぐ。
  終了時は代替画面・bracketed paste・keypad・カーソル表示を復元。
  SAB無し環境では対話入力不可の警告＋EOF（TUIはキー入力を受けられない）
- dpkg / apt（.deb手動導入）: ar＋tar（pax/GNU longname対応）を自前解析し、
  data.tar.xzはxz-decompress 0.2.3、.zstはfzstd 0.1.1をCDN遅延ロード、
  .gzはDecompressionStreamで展開。展開先はZenFS永続rootfs
  `/home/user/.local/rootfs`、導入記録は同配下
  `.code-static/packages.json`（ファイル/リンク一覧で削除可能）。
  ELF実行時はrootfs全体をWorkerへ渡し、loadExecutable後に
  emulator内部のsystemFilesへ配置する（公開APIでなくバージョン固定前提。
  FSへ直接書いても開始時リセットで消えるため）。シンボリックリンクは
  実体コピー、multiarchライブラリは/usr/libと/libの両方へ配置、
  LD_LIBRARY_PATHとPATHを補う。同梱glibcと競合するsoname
  （ld-linux/libc/libm/libstdc++/libgcc_s）はrootfs側で上書きせず
  同梱版を優先（組み合わせ破壊防止）。rootfs側ライブラリが依存する
  libm等は明示取得して補う。`apt install <名前>` はPackages索引→.deb取得を
  試み、失敗時はpackages.debian.orgリンク＋手動案内（公式ミラーは
  ACAOなしで直接取得不可。設定code-static.apt.mirrorUrlで差し替え可能。
  apt-proxy-worker/（Gitサブモジュール aokpc/code-static-apt-cors）に
  Cloudflare Worker用CORSプロキシを用意した:
  URL形式 https://apt-proxy.staticode.f5.si/<上流ホスト>/<パス>、上流は公式ミラーの
  許可リストのみ、GET/HEADのみ、ACAO:*＋CORP:cross-origin付与、
  エッジキャッシュはpool配下30日・dists配下5分・その他1時間。
  mirrorUrlの既定値はデプロイ済みプロキシ
  https://apt-proxy.staticode.f5.si/deb.debian.org/debian で、
  既存の取得経路のまま自動取得できる。2026-12-15に
  staticode.f5.si（IDE）/ swprev.staticode.f5.si（プレビュー）/
  apt-proxy.staticode.f5.si（Worker）へドメイン移行し、
  Packages.gz取得・ACAO/CORP・許可外403・POST 405を実測確認済み）。
  mirrorUrl変更時は索引キャッシュを破棄する。
  maintainer script不実行、amd64/all以外は拒否、依存不足は警告＋リンク。
  PATH解決対象はDebian既定PATH相当（usr/local/bin・usr/bin・bin・
  usr/local/sbin・usr/sbin・sbin・usr/games・usr/local/games。
  usr/gamesが無いと `apt install sl` しても名前で実行できなかった）。
  シェルの既定PATHも同じ並びで、ELFゲストのPATH補完も同様。
  rootfsのトップレベルは起動時とinstall/remove後に `/` へ
  シンボリック展開する（vfs.ts refreshRootfsLinks。/usr -> 
  ~/.local/rootfs/usr 等。既存実体・他人のリンクは上書きせず、
  home/workspace/tmp/mnt/sysroot/typeshed-fallback/arduino/librariesは
  展開しない）。VSCode FSプロバイダの担当判定と変更通知の別名
  （/usr/... ⇔ ~/.local/rootfs/usr/...）も展開に追従する。
  ELFゲストへのrootfs供給（systemFiles配置）とLD_LIBRARY_PATH補完は
  従来どおり別経路で、展開リンクとは独立。
  manコマンド（src/deb/man.ts）はman-db/groffを使わず、rootfsの
  usr/local/share/man・usr/share/man（MANPATHで上書き可）から
  man<節>/<名前>.<節>[.gz] を探し、roff（manマクロ）を最小整形して
  表示する（.so参照追跡、-wパス表示、節指定対応。表・数式は素テキスト）
- 共同編集（Yjs + y-webrtc）: 内蔵拡張code-static.collab、yjs/y-webrtcは
  開始時に遅延ロード（チャンク約110KB）。同期モデルはY.Doc内の
  files: Y.Map<path, Y.Text>（テキスト512KBまで、文字単位）、
  binary: Y.Map<path, base64>（256KBまでスナップショット）、
  chat: Y.Array。作成・削除はMapの増減、リネームは削除＋作成として伝わる。
  ローカル変更はonVfsChange（300msデバウンス）と
  onDidChangeTextDocument（未保存編集）からY.Textへ差分適用、
  リモート変更は開いているドキュメントへWorkspaceEdit、無ければ
  ZenFSへ書き込み。applyingRemoteガード＋内容一致チェックでループ防止。
  空Y.Textを先に公開すると相手が空ファイルで上書きするため内容入りで
  一度に登録する。awarenessで参加者・カーソル（装飾表示）。
  シグナリングはy-webrtc既定の公開サーバ、設定
  code-static.collab.signalingUrlsで差し替え可能。招待リンクは
  #collab=<ルーム>&pwd=<パスワード>。ルーム名を知る者は誰でも
  読み書きできるため秘密情報の共有は禁止（README明記）。
  VM内はUDP遮断でICEが成立せず、実WebRTC接続は未検証
  （同一ブラウザ2タブのBroadcastChannel経由で編集・チャット・
  参加者表示・停止を検証）。
  アクティビティバーに共同編集ビューを追加（Arduinoビューと同じ方式:
  viewsContainers＋TreeDataProvider、無効化時は次回登録でアイコン除去）。
  状態（未接続/接続中ルーム名・人数）、開始/参加、停止、招待リンクコピー、
  チャット（パネルを閉じている間の未読件数を表示、開くとクリア）、
  参加者一覧、表示名設定（code-static.collab.setName→設定
  code-static.collab.name）への導線。既存コマンドID・設定キーは不変
  （新規はrefreshView/setNameのみ）。検証は2タブ代替で6/6 PASS
- python / python3 … Pyodide Worker。スクリプト実行とREPL。
  Ctrl+Cは割り込みバッファ + 猶予後Worker再生成（Phase 3）
- git … isomorphic-git（下記）
- Ctrl+C / タイムアウトでWorkerをterminateして再生成

## 言語機能（拡張相当）【Phase 4で実装】

接続方式: vscode-languageclient / monaco-languageclient は使わず、
自前の最小LSP JSON-RPCクライアント + VSCode APIプロバイダ橋渡し
（診断コレクション・補完・hover・定義・シグネチャヘルプを直接登録）。
workbench内蔵APIとの二重登録やバージョン整合のリスクを避け、
必要な機能だけに絞るため。対象ファイルを開いたときに遅延起動し、
ステータスバー表示・再起動コマンド・設定での無効化を用意。
サーバ障害時はエラー表示のみでエディタ本体に影響させない。

- C/C++: @decompme/clangd-wasm-core-small 23.1.5（LLVM 23.1.5、
  size最適化版、LLVMライセンス同梱。ラッパー@decompme/clangd-wasmはMITだが
  メインスレッド前提のため使わず、コアだけをclassic Workerで直接駆動）。
  比較した他候補: @cppsocial/codeblocks-hosted（ホスト済みアセットが
  バージョン固定できず、Monaco一体型で重い）、wandboxビルド
  （自前ビルド・配信が必要）。clangd.wasmは61.6MB（gzip約17MB）で
  jsDelivrの20MB上限を超えるためunpkgから取得する。
  sysrootヘッダは同梱されていないため、Phase 3のYoWASP clang
  llvm-resources.tar（gzip約4.3MB）から include/ をMEMFSの
  /sysroot/include へ展開する。既定フラグはwasm32-wasip1前提。
  pthread使用のためcross-origin isolation必須。
- Python: browser-basedpyright 1.40.2（MIT、typeshed同梱、
  worker 18.0MB/gzip約3.2MBをjsDelivrから取得）。
  @typefox/pyright-browser（1.9MB）はtypeshedをクライアント側で
  供給する必要があり見送り。ワークスペースの.pyは
  initializationOptions.files で仮想FSへ供給し、開いたファイルは
  didOpen/didChangeで同期する。
- 整形（ruff-wasm等）は任意追加として未実装。

## git【完了 2026-12-13】

- isomorphic-git 1.45.10（純JS）+ buffer 6.0.3 + ZenFS。初回gitコマンド
  実行時に遅延ロード（別チャンク約226kB、gzip約68kB）。
  ローカル操作（init/status/add/commit/log/diff/branch/checkout/switch/
  merge/restore/reset/rm/mv/config/remote/stash/tag/rev-parse/show）は
  オフラインで完結。.gitignore尊重、サブディレクトリ・/mnt配下から
  ルート発見。mergeは作業ツリーを更新しないためmerge後にcheckoutする。
- clone/fetch/pull/push はGitHub等がCORSを許可しないためプロキシ必須。
  **決定（2026-12-13）: 公共プロキシ（cors.isomorphic-git.org）を使う。**
  認証PATは入力ボックスで受け取りセッション内メモリのみ（永続保存しない）。
  公共プロキシ経由になる点は入力ボックスにも明記。
- ?initgitrepo= 初回clone（src/core/init-git-repo.ts）: パラメーターは
  setup.tsで取り出して即URLから除去する。初回判定はワークスペース空＋
  .bashrc無し＋起動済みマーカー（localStorage code-static.initialized）
  無し。clone先は初回・起動済みを問わず常に
  /workspace/<repo>（repo名はURL末尾から導出、.git除去。同名の非空
  フォルダ・ファイルがあれば連番で回避し上書きしない。2026-12-15に
  初回もワークスペース直下cloneから変更）。初回はseedを止めてclone
  してからworkbench初期化し、直下はrepoフォルダのみにする（進捗は
  ローディング表示。認証は保存トークン経路のみで、workbench初期化前の
  ためトークン入力ダイアログは出せない）。
  失敗時はseed投入で通常起動し理由を起動後に表示（clone残骸は残す）。
  起動済みは起動後にモーダル確認し、承認時のみcloneする。
  URLはhttpsのみ・認証情報埋め込み拒否・2048文字上限
- SCMビュー統合（src/git/scm.ts）: ステージ済み/変更/未追跡グループ、
  A/M/D/Uバッジ、コミットボックス、diff表示（HEAD版はgitオブジェクト、
  index版はSTAGEのoidからreadBlob）、ステージ/アンステージ、
  ステータスバーのブランチ表示・切替。onVfsChangeでデバウンス更新。
- 検証: ヘッドレスChromeでローカル操作とSCM表示・stage・コミットボックス
  まで確認。cloneはNodeで同一コード経路（isomorphic-git + ZenFS）を
  直接接続で検証済み。公共CORSプロキシへのPOSTは開発VM環境から
  タイムアウトし、ブラウザ実機のclone/pushは未検証。

### vscode.git拡張への置き換え検討【不可 2026-12-16】

- Open VSXのvscode.git（最新1.95.3、vsix約1.5MB）を実測: manifestに
  browserエントリが無くmain（./dist/main）のみのnode-main拡張で、本IDEの
  Web拡張のみ許可（src/core/vsix.ts）で弾かれる。dist/main.jsは
  child_process.spawnでgit CLIを子プロセス実行し、fs/os/pathと
  askpassスクリプト（.sh）・GIT_ASKPASSに依存する。git実行基盤の
  差し込み口は無く、isomorphic-gitをバックエンドにするには拡張本体の
  フォークが必要。
- monaco-vscode-api側にもgit本体のdefault-extensionは無い。
  @codingame/monaco-vscode-git-base-default-extension 41.0.0は
  git-commit/git-rebase/ignoreの文法＋git-base.api.getRemoteSources
  のみで、SCM機能は含まない（vscode.devもローカルgitは持たず
  Remote Repositories経由）。
- 置き換えで得られるはずの標準SCM UI（140コマンド、履歴・ブランチ・
  stash・タグ・マージエディタ連携等）は、git CLI実行前提のため
  ブラウザ単体では成立しない。成立させるには (a) 拡張フォークで
  実行層をisomorphic-gitへ差し替え（Repositoryモデル全体がCLI出力
  パース前提のため大規模）、または (b) 拡張ホストにNode互換shim
  （child_process/fs/os/path）を実装しspawn先をblink ELFのgitや
  自前gitコマンドへ向ける（askpass/ssh/対話処理まで含め大規模・脆弱）
  のいずれかが必要で、現行自前実装（git.ts約1850行＋scm.ts約670行）
  の置き換えとして割に合わない。
- 部分採用としてgit-base（文法のみ）の同梱は可能だが、得られるのは
  コミットメッセージ等のハイライトのみ。必要になれば別途追加する。
- 結論: 置き換え不可・現行維持。標準UIに寄せる場合は自前SCMへ
  機能追加（履歴表示、ブランチ操作等）で対応する。

## フェーズ計画

1. 基盤: Vite + VSCode workbench（monaco-vscode-api）、オーバーレイFSで
   サンプルワークスペース表示・編集、疑似ターミナル + 最小シェル、
   GitHub Pages配信（coi-serviceworkerでcross-origin isolation後付け）
2. 仮想FS: ZenFS(IndexedDB)への置換、フォルダを開く（File System Access）【完了】
3. 実行系: clang Worker化 + ./a.out、Pyodide python【完了】
4. LSP: clangd.wasm、pyright【完了。ユーザーの指示でgitより先に実施】
5. git: ローカル操作 → clone/push（公共CORSプロキシ経由）【完了】
6. 仕上げ: PWA/キャッシュ、設定・キーバインド【完了】

## PWA / キャッシュ【Phase 6で実装】

Service Workerは1本（public/coi-serviceworker.js）に統合し、
cross-origin isolation後付けとキャッシュを兼ねる（同一スコープに
SWは1本しか置けないため。ファイル名も既存登録との互換で維持）。

- アプリキャッシュ名はビルド成果物ハッシュ入り
  （viteプラグインがdist走査でバージョンとプリキャッシュ一覧を注入）。
  activateで旧ビルドのキャッシュを削除。プリキャッシュはコア22ファイル、
  ハッシュ付き/assets/はcache-first、ナビゲーションはnetwork-first
  （オフライン時はキャッシュindex.html）、その他同一オリジンは
  stale-while-revalidate（開発サーバの/src等は除外）
- CDNツールチェーンは固定バージョンURLの許可リストで別キャッシュに
  cache-first保持し、アプリ更新では消さない。activate時に
  許可リスト範囲外（旧バージョン）のエントリを掃除する。
  固定バージョンを変えたらSWのTOOLCHAIN_PREFIXES更新が必要
- SW更新時の強制リロードはしない。isolation有効化リロードは
  sessionStorageフラグでセッション内1回までに制限し、ループを防ぐ
- クロスオリジン取得の横取りはツールチェーン許可リスト（corsモード）
  のみに限定する。それ以外（Open VSXアイコン等のno-cors画像、VSIX取得、
  gitプロキシ、クロスオリジンiframeナビゲーション、Range）をSWが
  fetch(request)して返すと、opaqueレスポンス（CORP無し）をCOEP
  credentialless下のクライアントへ渡す際に「Cross-Origin-Resource-Policy
  prevented from serving the response」で弾かれる（実機報告・再現済み）。
  素通しすればブラウザがcredentiallessとして正しく処理する。
  合成レスポンスにはACAO:*を明示し、Content-Encoding/Content-Lengthは
  落とす（デコード済みbodyとの不一致回避、モジュールWorkerのCORS判定対策）
- 既定設定は初回シード（initUserConfiguration、既存ファイルは上書きしない）
  + configurationDefaults（低優先度）の2段構え。
  キーバインドは拡張マニフェストのcontributes.keybindingsで既定値を配る
- 起動時ターミナル自動作成は、レイアウト復元との競合対策として
  作成後にフォーカスコマンドでパネル表示を再確認する形に安定化。
  ついでにSimpleTerminalProcess.refreshProperty未実装による
  「cwd is not a string」pageerrorを上書きで解消
- 最終QA: ヘッドレスChrome・ヘッダなし配信・CDNローカル差し替えで
  回帰21項目PASS（オフライン再訪での起動/シェル/clang再コンパイル含む）

## 決定事項（2026-12-13）

- エディタ基盤: B（@codingame/monaco-vscode-api で本物のVSCode workbench）
- git用CORSプロキシ: 公共プロキシ（cors.isomorphic-git.org）許容
- 配信先: GitHub Pages（COOP/COEPは設定不可のためcoi-serviceworkerで後付け）
- gitリポジトリを作って進める（GitHubリモート名・公開範囲は未決）

## JS/HTML/CSS言語サポート【Phase 7で実装】

@codingame/monaco-vscode-api のdefault-extension（41.0.0）を追加:
html / css / javascript / typescript-basics（文法・言語設定）と
html-language-features / css-language-features /
typescript-language-features（補完・hover・診断・定義ジャンプ。
tsserverはweb版が拡張ホストWorker内で動く）。

- 資源（htmlServerMain 8.2MB、tsserver.web 6.1MB、TS拡張本体2.9MB、
  lib.dom.d.ts等）はregisterFileUrlの資産ファイルとしてdistに出力され、
  対象ファイルを開いて拡張が有効化されるまで取得されない（遅延ロード）。
  取得後はSWの/assets/ cache-firstで保持される
- sourcemap（合計約43MB）と他言語diagnosticMessages（約3.5MB）は
  viteプラグインで登録URLを空JSONに差し替えてdistから除外
- distは25MB→49MB（gzip約6.8MB→約13MB）。プリキャッシュ分は不変

## プレビュー配信（SW疑似HTTPサーバー）【Phase 7で実装】

コマンド「code-static: フォルダをプレビュー配信」で /workspace・/home/user・
/mnt 配下のフォルダを指定し、エディタエリアのタブ（WebviewPanel）と
新規タブの両方で開ける。当初はWebview内側iframeがCOOPでブロックされた
ためiframeオーバーレイだった。真因はVSCode Webview用SW
（assets/service-worker-*.js、スコープ/assets/）が同一オリジンfetchに
respondWithせず、内側iframe（fake.html）がCOEPヘッダなしで
ネットワークへ行くこと。ビルド時にそのSWへhtmlナビゲーションへ
COEP require-corp + CORPを付けるfetchリスナーを前置し、メインSWも
iframe宛てはCOEP require-corp（COOPなし）にすることでWebviewタブ表示が
可能になった。タブ内には再読み込みと
新規タブで開くボタンだけを置き、停止は配信中通知とステータスバーから
行う。タブを閉じても配信セッションは継続する。
ファイル保存でライブリロード。ファイル供給層は2方式で、
設定 code-static.preview.hostUrl で切り替える。

- 同一オリジン版（hostUrlが空のとき）: IDEのSWが
  ./preview/<セッションID>/... を横取りし、IDEページへpostMessageで
  問い合わせてZenFSから読む（/mnt実フォルダも直接配信、保存が即反映）。
  セッション登録はCache Storageに永続化。IDEタブが閉じていると503。
  ライブリロードはHTMLへ注入するロングポーリングスクリプト。
  配信コンテンツのJSはIDEと同一オリジンで動くため、ワークスペースへ
  アクセスし得る（信頼できる自分のコード用）
- 別オリジン版（既定 https://swprev.staticode.f5.si/）: preview-host/
  （Gitサブモジュール aokpc/code-static-prev-host）を
  別リポジトリ+カスタムドメインで配信し、
  IDEからpostMessageでファイル群を送ってホスト側Cache Storageへ格納、
  ホストのSWが配信する。配信コンテンツはIDEオリジンへアクセスできない。
  同期はスナップショット方式（変更ファイルのみ再送）、ライブリロードは
  BroadcastChannel。IDEのCOEP下で別オリジンを埋め込むため
  Chromium/Firefoxはcredentialless iframeを使う。Safariは
  credentialless未対応でIDE側COEPがrequire-corpになるため、
  ホスト前段のCloudflare Worker（preview-host/worker.js、ルート
  swprev.staticode.f5.si/* + DNSプロキシ有効化）がコントローラ文書等へ
  COEP: require-corp / CORP: cross-origin の実ヘッダを付け、
  SW配信のプレビュー文書もWebKit系UAではrequire-corpにする。
  GitHub Pagesはカスタムヘッダ不可のためこの構成にした。
  WorkerデプロイとDNS橙雲化は運用者作業（手順はpreview-host/README）。
  新規タブ表示は分離パーティション問題のため
  URLフラグメント転送（700KBまで）で取り込む。
  接続失敗時は同一オリジン版へのフォールバックを確認。
  aokpc.github.io配下の別リポジトリは同一オリジンで隔離にならないため
  カスタムドメインが必須。セッション同士はホストの同一オリジンを共有し、
  完全隔離にはセッションごとのサブドメインが必要（未対応）

共通: index.html既定、MIME正確、相対パス解決、ディレクトリは末尾
スラッシュへ301、404は説明ページ、トラバーサル防止、Range/HEAD対応、
Cache-Control: no-store、COEP（同一オリジン版はrequire-corp、
別オリジン版はUA別にrequire-corp/credentialless）+ CORP cross-origin
（iframe埋め込みとisolationを壊さない）。
未保存の変更は反映されない（保存時に自動更新）。

### プレビューの拡張分割と変更検知【2026-12-14】

配信実体とUIを2つの内蔵拡張に分割した:
- code-static.preview-server（src/preview/preview-server.ts）: セッション管理、
  ファイル供給（同一オリジンSW問い合わせ応答・別オリジンホスト同期）、
  停止コマンド、hostUrl設定、ファイル変更検知
- code-static.preview-ui（src/preview/preview-ui.ts）: Webviewタブ（再読み込み /
  新規タブボタン、フォルダとURL表示。停止ボタンは置かない）、
  フォルダ選択、配信中通知、ステータスバー
両者はPreviewServerApi（start/stop/list/prepareExternal/
onDidChangeSessions/onDidUpdateSession）で連携する。
UI拡張の無効化ではパネル・通知・ステータスバーが消えるだけで配信は
継続し、実体拡張の無効化で全セッションが停止してUI側も後始末される。
既存コマンドID（code-static.preview.serve 等）と設定キー
（code-static.preview.hostUrl）は維持。旧code-static.preview拡張の
無効化状態は引き継がれない（両拡張とも既定で有効）。

ファイル変更検知はonVfsChange購読（エディタ保存・シェル書き込み・
git操作のnotifyChange、/mnt外部変更ポーリングをすべて含む）。
配信対象フォルダ配下かつ.git/node_modules外の変更だけを300ms
デバウンスして反映する。別オリジン版はスナップショット
（相対パス -> size/mtime）との差分だけを再同期し、新規作成・削除・
リネーム・git checkout等の複数ファイル変更も一覧比較で拾う
（変更通知があったファイルはsize/mtimeが同じでも再送）。
同一オリジン版は都度ZenFS直結のためライブリロード通知のみ。
配信対象フォルダ自体が消えたらセッションを自動停止する。

配信中通知はセッションごとの進捗通知（cancellable）で、
キャンセルボタンが停止ボタンになる。通知はセッション停止まで残り、
複数セッションは個別に停止できる。ステータスバーにも配信中件数を出し、
クリックで停止対象を選べる。

## 日本語化・拡張機能・内蔵機能の拡張化【Phase 8で実装】

- 日本語化: @codingame/monaco-vscode-language-pack-ja 41.0.0。
  言語パックはVSCode初期化前に読み込む必要があるため、main.tsが
  localStorage（code-static.locale、既定ja）を見て動的importし、
  その後app.ts（workbench初期化）を読み込む。設定
  code-static.locale の変更はlocalStorageへ写してリロードを案内する。
  distは49MB→52MB（日本語パック約1.6MB + ギャラリー約0.7MB等）。
- メッセージカタログ: 自前UI/コマンド文字列は `src/i18n/messages.ja.ts`
  （型の基準）と `messages.en.ts`（Record型でキー一致を強制）へ集約し、
  `t('key', {params})` で引く（placeholder名も型検査。ja/enのplaceholder
  一致と未使用キーは `npm run check-i18n` = scripts/check-i18n.mjs が検査）。
  内蔵拡張manifest（コマンド名・アクティビティバー/ビュー名・設定説明・
  拡張の説明）は登録時にt()で評価されるため、言語切替+リロードで追従する
  （静的manifestとして固定されるものは無い。ただし表示名が言語に依らない
  もの（Arduino等）はそのまま）。Worker（clang/elf/python/node/wasm/arduino）
  へは実行リクエストのlocaleで言語を渡し、Worker側でsetLocaleOverrideする。
  `?lang=ja|en` は保存済み言語が無い初回起動時のみ適用し、settings.jsonへ
  永続化する。localStorageだけ消えた既存ユーザーでも、settings.jsonの明示
  code-static.locale があればそちらを優先して戻す（setup.tsがIndexedDB
  プロバイダからsettings.jsonを直接読んで判定。getUserConfigurationは
  サービス初期化待ちでデッドロックするため使わない）。未移行はデバッグ情報
  ダンプ本文（debug.tsの診断ログ）とseedファイル（.bashrc/サンプル
  ワークスペース、既存を上書きしない仕様のため言語追従しない）。
- 拡張機能タブ: @codingame/monaco-vscode-extension-gallery-service-override
  （webOnly: true）+ productConfiguration.extensionsGallery をOpen VSXに
  向ける（Microsoft Marketplaceは規約上使わない）。インストール済み拡張の
  記録はユーザーデータ（IndexedDB）側に残る。動くのはWeb拡張のみ。
  ギャラリーからの実インストールは開発VMのChromeが外部到達不可のため
  未検証（Open VSX API応答の確認と、実在拡張の.vsix手動インストールで代替）。
  実機で「インストール済み0件」が報告され再調査した結果、記録経路自体
  （extensions.jsonへのmanifest埋め込み記録、リロード時スキャン）は正常で、
  インストールは初回発行者ごとの信頼ダイアログ承認待ちで止まることが判明。
  さらにモバイル幅では標準ダイアログのmin-width:480pxが画面からはみ出し、
  「発行元を信頼してインストールする」ボタンが右端で切れていた
  （412px幅で実測）。src/core/style.cssのメディアクエリで狭幅時は画面内に
  収めるよう修正。あわせてsrc/core/debug.tsを追加: 拡張管理イベントと起動時の
  記録状態を出力パネル「code-static Debug」へログし（設定
  code-static.debug.enabled、既定true）、「code-static: デバッグ情報を表示」
  コマンドでSW/crossOriginIsolated/ストレージ/拡張記録/Worker・LSP・
  プレビュー・共同編集の状態を一括表示＋クリップボードコピーできる。
  gallery記録は自前IndexedDB（code-static-gallery-backup）へバックアップし、
  標準記録から消えていたら起動時にinstallFromLocationで再登録する
  （VSIX分はvsix.tsの既存移行が担うため対象外）。検証は実Open VSX応答を
  Node fetchで中継するヘッドレスChrome（モバイル幅）で、信頼ダイアログの
  画面内表示、インストール→@installed表示→リロード後残存、記録削除後の
  バックアップ復旧、VSIX表示、アンインストールまで11/11 PASS。
  続報（実機ログで記録1件・@installed表示は確認できたが
  「記録にある拡張が実行中一覧にありません」が出た件）: これは誤警告だった。
  vscode.extensions.all は同一拡張ホスト分しか含まず、内蔵拡張
  （メインスレッド）から見るとWeb Worker拡張ホストで動くgallery拡張は
  有効化されていても現れない。実測ではRainbow CSVはCSVを開くと
  dist/web/extension.jsが取得されRBQLコマンドが登録される（有効化成功）。
  起動時チェックはIExtensionService（whenInstalledExtensionsRegistered後に
  extensions/getExtensionsStatusで登録・有効化・実行時エラーを判定）へ
  置き換え、有効化開始/完了・実行時エラー・workbench登録もログするよう拡充。
  あわせてインストール完了後に記録保存をポーリング確認してから
  バックアップへ写す堅牢化と、起動時のnavigator.storage.persist要求
  （Android等のIndexedDB eviction対策）を追加。
  内蔵含む一覧は、拡張機能コンテナがrejectAddedViews:trueでビュー追加不可
  のため、アクティビティバーに自前アイコン「拡張機能一覧」を置き
  （src/core/extensions-view.ts）、ユーザー拡張と内蔵拡張を並べる。
  項目クリックはshowExtensionsWithIdsで標準詳細（有効/無効切り替え）へ。
  検証はモバイル幅ヘッドレスChrome（実Open VSX応答中継）で17/17 PASS。
- .vsix手動インストール: 標準の「Install from VSIX」はWeb専用構成では
  出ない（ローカル/リモートサーバ前提）ため自前実装（src/core/vsix.ts）。
  zipをDecompressionStreamで展開し、browserエントリあり（または宣言のみ）
  のWeb拡張だけ許可、Node用mainのみは理由を表示して拒否。
  ファイル群はIndexedDB（code-static-extensions）に保存する。ファイル配信は
  blob URLだと拡張ホストiframeからfetchできないため、SWが
  vsix-files/<id>/<path> を横取りしてIDEページ（IndexedDB保持）へ
  問い合わせる方式。
  当初はregisterExtensionの内蔵扱いで@builtinにしか載らず、
  「インストール済み」(@installed)は内蔵拡張を除外するVSCode仕様
  （filterInstalledExtensions）のため0件に見えていた。現在はSW配信URLを
  locationとして標準の拡張管理サービス（installFromLocation）で
  ユーザー拡張として登録し、@installedに表示され、有効化/無効化/
  アンインストールも標準UIでできる。旧方式で保存済みの分は起動後に
  移行する（syncedフラグ）。内蔵拡張自体は@builtin表示が正しい姿。
- 内蔵機能の拡張化: 1つのカスタム拡張を機能ごとに分割
  （code-static.core / .terminal / .clang / .python / .clangd / .pyright /
  .git / .preview-server / .preview-ui / .workspace）。各拡張は独立manifest
  （contributes: コマンド・設定・キーバインド・メニュー、activationEvents）
  を持ち、初期化前に登録して@builtinに一覧表示、初期化後に
  isEnabledを見てactivateする。無効化の反映はリロード時
  （VSCode標準どおり）。activateが返したDisposableで実行中の後始末
  （Worker terminate、SCM/ステータスバー/プロバイダ解除、
  プレビュー全セッション停止、PAT消去等）を行う。
  拡張間APIはシェルの外部コマンドレジストリ
  （shell.ts registerExternalCommand）で、clang/python/git拡張が
  コマンドとhelp行を登録する。LSPはregisterLspServer(definition, api)で
  サーバごとに独立登録。
  実行方式はlocalExtensionHost（メインスレッド）を維持する。
  ZenFSやDOMへ直接触る必要があり、Workerサンドボックス化は
  APIブリッジが大量に必要になるため。基盤（ZenFS FSプロバイダ、
  Service Worker、workbenchサービス構成、既定ターミナルバックエンド）は
  拡張の外に残す。既定ターミナルはシェル拡張の有効フラグを見て
  無効化を反映する。
  注意: contributes.terminal.profiles を書くと拡張自体が無効判定される
  （検証済み）ため、ターミナルプロファイルはAPI登録のみ。
- シェル色付けと行編集: 色はtty直結時のみ（パイプ/リダイレクト先には
  出さない。NO_COLOR / TERM=dumb / 設定code-static.shell.colorで制御）。
  プロンプト・ls種別・grepマッチ・組み込みエラー・help見出し・入力行
  ハイライト（highlightShellLine、既知コマンド判定は外部コマンド
  レジストリ参照）。外部コマンドへはExternalContext.colorで可否を渡し、
  writeErrは素のまま（clang診断等を壊さない）。
  行編集はCSI/SS3/Altキーを解釈し、カーソル位置・全角表示幅を管理して
  プロンプト行を再描画する。実行中stdin行も左右移動・途中編集可
  （増分描画でプログラム側プロンプトを消さない）。
- セマンティックトークン: LSP橋渡しにtextDocument/semanticTokens/fullを
  追加（basedpyright / clangd両対応）。サーバlegendを登録legendへ変換し、
  未知タイプを落として再符号化する。editor.semanticHighlighting.enabled=true
  をconfigurationDefaultsで常時有効化（configuredByThemeだとDark Modernで
  効かず、Pythonの変数が白くなるため）。
- 検証: ヘッドレスChromeでPhase 8専用19項目PASS
  （日本語UI/en切替、@builtin一覧、git/プレビュー無効化→停止→再有効化、
  VSIX拒否/インストール/動作/リロード後残存/アンインストール、
  Open VSX実在拡張のVSIXインストール）+ 従来回帰21項目PASS
  （CDN資産はローカル差し替え）。

## /home構造・シェル拡張・コピペ【2026-12-14】

- ディレクトリ構造: /home をIndexedDB（browser-ide-home）で永続化し、
  実体を /home/user/workspace に置く。/workspace と
  /workspace.code-workspace はルート（InMemory）に張るシンボリックリンク
  （ZenFSはマウント跨ぎのリンク解決に対応。readdir/readFile/writeFileとも
  リンク先へ届くことを確認済み）。ワークスペースファイルの実体は
  /home/user/workspace.code-workspace で、foldersは/workspaceを指す
  （エクスプローラのルートと既存の/workspace前提経路を維持するため）。
  旧/workspace（code-static-workspaceストア）からの移動処理は行わない
  （ユーザー明示）。変更イベントはaliasPathsで両経路に発火し、
  どちらのパスで開いていてもエクスプローラ/LSP/プレビューが追従する。
  SCMのリポジトリルートはcanonicalRepoRootで/workspace側へ正規化し
  二重登録を防ぐ。ツリー走査（clang/python収集、プレビュー、LSP）は
  ディレクトリへのシンボリックリンクを辿らない（循環防止）。
- ~/.bashrc / ~/.bash_history: 無いときだけ初期投入（.bashrc初期値に
  alias gcc='clang'、g++='clang++'、ll='ls -la'）。シェル起動時に
  .bashrcを実行（alias/export/変数代入/source対応）し、履歴は
  .bash_historyへ追記して再訪時に↑で呼び出せる。HOME=/home/user、
  プロンプトは~/workspace形式、~展開・cd - 対応。
- シェルコマンド追加: ln [-sf]（シンボリック/ハードリンク。マウント跨ぎ
  ハードリンクはEXDEVでエラー表示）、tree [-L深さ] [-a]（色付け、
  隠しファイルとnode_modulesは-a時のみ、リンクは辿らない）、
  alias/unalias（自己参照aliasは1回だけ展開、連鎖上限10回）。
- ターミナルCmd+C/V: monaco-vscode-apiのterminal contribは
  copySelection/pasteコマンドとキーバインドの登録が削られているため
  効かなかった。内部サービスITerminalGroupService経由で
  workbench.action.terminal.copySelection / paste を自前登録し、
  シェル拡張manifestにキーバインドを宣言しつつ、実際には発火しないため
  ターミナルフォーカス時のCmd+C/V（Mac）とCtrl+Shift+C/Vを
  DOMキーイベントで直接拾ってコマンドを実行する。ペーストはnavigator.clipboard.readText
  （ブラウザのクリップボード権限が必要。拒否時はVSCodeの
  env.clipboardへフォールバック）。

## builtinファイル供給・Python import解決【2026-12-14】

- builtinファイル供給（src/core/builtin-files.ts）: clangdの定義ジャンプ先
  /sysroot/include/... とbasedpyrightの /typeshed-fallback/... は
  Worker内FSにしか無くエディタで開けなかった。VSCode FSプロバイダ
  （vfs.ts）で両パスを読み取り専用（FilePermission.Readonly、
  書き込み系はNoPermissions）で供給する。sysrootはclangdと共有する
  llvm-resources.tarを遅延取得し、include/配下をtar内オフセットで
  索引化（展開して保持しない）。typeshedはbasedpyright npmパッケージ
  （worker同梱スタブと同一バージョン）のdist/typeshed-fallback/全体を
  束ねた同一オリジンzip（public/typeshed/<版>/、5,410ファイル・
  展開後13.5MB・zip約4.1MB、生成はscripts/build-typeshed-zip.py、
  SHA-256 pin照合）を遅延取得し、zip内オフセットで索引化する
  （2027-01-02、オフライン一括取得対象化のため。従来はjsDelivrから
  ファイル単位取得で、一覧はdata API）。zip取得・照合に失敗した
  場合は従来のCDNファイル単位取得へフォールバックする。
  どちらもSWのツールチェーンキャッシュ対象で、ワークスペースには書かない。
  builtinファイル内でも担当サーバの言語機能を有効にし、include_next先等への
  さらなる定義ジャンプを辿れるようにした。builtinの診断は表示しない。
- Python同一dir import不解決の根本原因: basedpyrightの仮想FSは
  initializationOptions.filesの初期投入のみで、起動後に作った
  開いていない.pyがFSに載らずimport解決しなかった（起動前からある
  ファイルは解決していた）。対策として、開いていないファイルの
  変更を疑似didOpen/didChangeで同期する（syncUnopenedFiles、
  閉じたファイルもdidCloseせず疑似オープンに戻す。疑似オープンの
  診断は表示しない）。ただし疑似didOpenだけではimport解決の
  ファイル存在判定に載らないことを実測したため、.pyの作成/削除時は
  デバウンスしてPyrightを再起動し初期投入し直す
  （restartOnFileCreateDelete。起動中の作成/削除も拾って完了後に
  再起動する）。併せて、実体パス/home/user/workspace配下で
  開いたドキュメントのURIを/workspace配下へ正規化してサーバへ渡し
  （サーバ側FS・ルートは/workspace前提のため）、extraPathsに
  ワークスペースルートを設定した。
  既知の制約: 大きなPythonファイル（typeshedスタブ含む、数千行級）を開くと
  TextMateトークナイズが "Cannot set null/undefined state" のpageerrorを
  出す。これはワークスペース内の大きな.pyiでも再現する既存の上流
  （monaco-vscode-api/textmate）側の問題で、表示とセマンティック
  ハイライト自体は機能する。
- フォルダのアップロード（src/core/upload.ts）: エクスプローラ右クリック
  「フォルダをアップロード」から <input type="file" webkitdirectory> で
  選択したフォルダを、右クリックしたフォルダ配下へ選択フォルダ名の
  サブフォルダとしてコピーする。File System Access非対応ブラウザでも
  動く互換方式で、実フォルダの直接編集ではなくコピー。構造保持・
  バイナリ対応、進捗通知（キャンセル可）、2000ファイル/256MB超は確認、
  既存ファイル衝突時は上書き/既存スキップ/キャンセルを確認する。
  .git等も含めてすべてコピーし、空ディレクトリはwebkitdirectoryの
  仕様で取得できないため作られない。書き込みはwriteBytes経由で
  /workspace・/home・/mnt配下のいずれでも動き、変更イベントも発火する。

## pip永続化・bash/sh【2026-12-14】

- Python subprocess（src/workers/python-subprocess.ts）: Pyodideの
  subprocessモジュールを差し替え、Node child_processと同じ
  NodeHostBridge / NodeExecRequest / 同期SABレイアウトでホストの
  シェル外部コマンドレジストリへ委譲する（ELF/wasm/clang/node/git/
  python/シェル組み込み等）。run（capture_output/input/text/check/
  timeout/shell/cwd/env）とPopen（communicate/poll/wait/returncode/
  kill/terminate、stdin PIPE書き込み）に対応。起動確認フラグ
  （SAB header[4]）でコマンド不在をPopenコンストラクタの
  FileNotFoundErrorにする。子pythonは専用Workerで並行実行し
  デッドロックを避ける（site-packagesは全体同期）。
  制約: 標準入出力はホスト側バッファリングで終了時にまとめて返る
  （inheritでもリアルタイムでない。各8MBで切り捨て）、対話stdinは
  input一括投入のみ、親の書き込みは起動前flushで子から見えるが
  子の書き込みは親FSスナップショットへ反映されず次回実行時に見える。
  並行起動した子同士はホスト側で並行するが、Pythonスレッドは1つのため
  待ち合わせは直列。SAB不可環境ではOSError
- pipはmicropip強化方式（本物のpipはsubprocess/ソケット前提で
  Pyodide上では動かない）。シェルに pip / pip3 コマンドを追加し、
  install（-r requirements.txt、--no-deps、-U）/ uninstall / list /
  freeze / show に対応。python -m pip も同じ経路。
- 永続化: micropipは既定site-packagesへ入れるため、インストール前後の
  差分ファイルをZenFSの ~/.local/lib/python3.14/site-packages へ
  コピーし、Worker再生成後・再訪時はそこからPyodide FSの同じパスへ
  同期してsys.pathに載せる（同期は世代+バージョン管理で初回のみ全体転送）。
  uninstallはRECORDベースで永続側と既定側の両方から削除し、
  import済みモジュールもsys.modulesから捨てる。
  アップグレード時は同名旧版を先に消して残骸を防ぐ。
  入るのはpure Python wheelとPyodide公式パッケージのみで、
  manylinux wheelしかないものは理由を表示して失敗する。
  wheel（files.pythonhosted.org）はSWツールチェーンキャッシュ対象に
  追加し、PyPIのJSON APIはキャッシュしない（解決が古くならないため）。
- basedpyright連携: 永続site-packagesの.py/.pyi（.pyi優先、上限
  3000ファイル/24MB）を初期投入ファイルに混ぜ、extraPathsにも追加する。
  site-packages配下の変更は疑似didOpenせず、作成/削除で再起動して
  初期投入し直す（件数が多いため）。
- bash / sh コマンド: 既存シェルエンジンをサブシェルとして実行する
  （状態コピー、終了後破棄。cd/export/aliasは呼び出し元へ漏れない。
  sourceは従来通り現在のシェルに効く）。script.sh実行、-c、-e、
  パイプ入力（echo '...' | bash、cat script.sh | sh）、位置パラメータ
  $0/$1..$9/$@/$*/$#/${...}、exit組み込みと終了コード伝播に対応。
  制約: 1行ずつ実行するエンジンのため、if/for等の複数行構文や
  関数定義は未対応（従来のシェル自体の制約と同じ）。
  あわせてリダイレクトの 2>&1 / 1>&2 / &> / &>> に対応した。

## メモリ使用量の調査と対策【2026-12-14】

- 実測（ヘッドレスChrome、CDN資産はローカル差し替え、PSS換算）:
  起動直後（初期レイアウトでclangd/Pyright起動済み）約839MB →
  Python/Pyright約1005MB → TS/HTML言語機能約1168MB →
  clangコンパイル後約1317MB → Python実行後約1272MB。
  同じ操作を2周繰り返しても1240〜1280MB帯で単調増加なし
  （大量ターミナル出力・プレビュー・git・ファイル開閉30件も同様）。
  リロード直後は約432MB。つまり「1GB」はリークの蓄積ではなく、
  大型Worker常駐（clangd wasm、Pyright前後景、TS/HTMLサーバ、
  clang、Pyodide）の正当な常駐量が大半。メインスレッドJSヒープは
  約65MB、Pyright前後景はヒープ約64MB+backing約94MB、
  TSサーバ対はヒープ約65MB、clangd backing約49MB等。
- 見つけて直した保持・蓄積:
  - clangd Worker: sysroot tar（約30MB）のsubarrayと初期ファイル群を
    preRunクロージャが保持し続けていた → 展開後に参照を切る
    （backing 48.9MB→20.4MBを実測確認）
  - builtinファイル供給: sysroot tar全体をメインスレッドに常駐 →
    索引だけ残し60秒アイドルで解放（次回はSWキャッシュから再取得）。
    typeshed内容キャッシュは無制限 → LRU 8MB上限
  - LSP bridge: initialize送信後もinitializationOptions
    （Pyright初期投入ファイル群、最大数十MB）を保持 → 送信後に破棄
  - tools: cwd/site-packagesのFileTreeを構造化クローンで送り
    メイン側にもコピーが残っていた → transfer化し、書き戻し比較は
    ハッシュ（長さ+FNV-1a×2）で持つ
  - Python Worker: syncInが削除・リネーム済みファイルを掃除せず、
    Worker FSに残り続けてsyncOutで復活していた → 前回投入分との
    差分で削除する
  - vfs ownWrites: /mntマウントが無いと掃除されずパス数だけ増えた
    → /mnt配下のみ記録+上限掃除
  - シェル履歴: 無制限 → メモリ・~/.bash_historyとも1000行上限
    （ファイルは2000行超で切り詰め）。scrollback既定1000行を明示
  - プレビュー: 別オリジンホストの隠しiframeが配信停止後も残った
    → そのホストのセッションが無くなったらiframeごと片付ける
- アイドル時Worker停止（設定 code-static.memory.idleShutdownMinutes、
  既定10分、0で無効）: clang/wasm/python実行Workerは最終実行から、
  clangd/Pyrightは対象タブが無い状態から、それぞれ設定時間で停止。
  引き換えは再初期化コスト（SWキャッシュ命中でも数秒、LSPは診断
  再計算、Pythonはimport済みモジュール喪失）。実測（3秒設定で検証）:
  全Worker常駐1144MB → アイドル停止後467MB（-677MB、target 22→8）、
  その後のPython再実行・Pyright再起動も正常動作を確認（679MB）。
  LSPの「開いている」判定はtextDocumentsではなくタブで行う
  （閉じたタブのモデルが残り、停止が発火しないため）。
- 残る常駐: workbench本体+拡張ホスト+editor/textmate Worker、
  開いている対象ファイルのLSP、TS/HTML/CSS言語サーバ
  （VSCode拡張側のWorkerで、こちらからは止められない）、
  SWキャッシュ（ディスク、RAMではない）。全部開いたまま使う場合は
  1.2GB前後が目安で、これは仕様としてREADMEに明記した。

## Arduino（ATmega328P）【2026-12-14】

- コンパイル経路の選定: 既存のavr-gcc wasmビルド
  @horang-corp/avr-gcc-wasm 0.2.0（avr-gcc 7.3.0 + binutils 2.42、
  Emscriptenビルド、GPL-3.0）をjsDelivrから遅延ロードする方式を採用。
  clang AVRターゲット（YoWASPはwasm専用）、avr-gcc自前Emscriptenビルド
  （工数大）、blink上でLinux版avr-gcc実行（cc1等の子プロセス起動が
  blinkで未対応）はいずれも不採用。
- GCCドライバはvfork依存のため使わず、cc1plus → avr-as → avr-ld →
  avr-objcopyをWorker内で直接駆動する。Arduino core / Wire / SPI /
  Servo等のオブジェクトとavr-libcはパッケージ同梱のプリコンパイル済み
  資産を使う（coreはLGPL-2.1+、avr-libcはBSD系。リポジトリへは同梱せず
  CDN取得のみで、SWツールチェーンキャッシュ対象）。
- 取得資産の絞り込み: パッケージ全資産は約55MB・ヘッダ504ファイルだが、
  大半は他MCU用io*.hとAdafruitフォント等。ATmega328Pに必要な分
  （core/variant/sysroot最小/Wire/SPI/Servo、include検出時のみ追加
  ライブラリ）だけ取得する。リンクは-Tdata=0x800100必須
  （avr5既定のSRAM原点0x800060はI/Oレジスタと重なる）。
- 前処理は最小実装: Arduino.h自動include、関数定義からの
  プロトタイプ生成（デフォルト引数除去、setup/loop除外）。
  同フォルダのヘッダは/buildへ配置してinclude可能。複数.ino連結や
  ライブラリ自動検出（Arduino IDE相当）は未対応。
- サイズ表示: フラッシュはHEXデータバイト数、SRAMはELFの
  .data+.bss+.noinitセクション合計。
- 書き込み: WebSerial + STK500v1自前実装（同期リトライ、ENTER_PROGMODE、
  128バイトページ書込、READ_PAGEベリファイ、DTRリセット）。
  Uno/Nano（optiboot）115200bps、Nano旧ブートローダ57600bps。
  シリアルモニタはボーレート選択・受信表示・行送信に対応。
- 検証: ヘッドレスChrome（CDN資産は同バージョンをローカル差し替え）で
  Blink+Serial+補助関数のコンパイル（フラッシュ2670バイト、
  SRAM 201バイト）、シェル経由コンパイル、STK500モック書き込み+
  ベリファイ、前処理を確認。実機書き込みと実CDN取得は未検証。

## Arduinoビュー / 右クリックフォルダマウント【2026-12-14】

- アクティビティバー: 内蔵拡張 `code-static.arduino` のmanifestに
  viewsContainers（iconはcodicon `$(circuit-board)`）とviewsを宣言し、
  TreeDataProvider（src/arduino/arduino.ts registerArduinoView）でボード選択・
  ポート状態（WebSerial対応可否、許可済みポート数、モニタ接続中）・
  新規スケッチ/コンパイル/書き込み/シリアルモニタへの導線を表示する。
  ボード選択は設定 `code-static.arduino.board` へ保存し、設定変更・
  シリアルのconnect/disconnectでビューを更新する。
- 無効化時のアイコン: workbench初期化前の登録時点では有効/無効を
  判定できないため、前回起動時に無効だった拡張IDをlocalStorage
  （code-static.disabledExtensions）へ写し、次回登録時に
  viewsContainers/viewsを除いたmanifestで登録する（拡張自体は
  @builtinに残り再有効化可能）。反映にはリロードが要るため、
  状態が変わった起動時にリロードを案内する。
- エクスプローラ右クリック: workspace拡張のmenus explorer/contextに
  「フォルダを開く」「前回のフォルダを再度開く」（常時表示、非対応
  ブラウザでは実行時に理由表示）と「フォルダのマウントを解除」
  （resourcePathが/mnt/配下のときだけ表示）を追加し、既存の
  フォルダアップロード・プレビュー項目と同じnavigationグループに並べた。
  マウント解除はZenFS umount＋ワークスペースフォルダ除去で、
  実フォルダには触らない。
- 検証: ヘッドレスChromeでアイコン表示（codicon-circuit-board）・
  ビュー内容・ボード選択の設定保存と表示反映、右クリック項目の表示
  （フォルダ上と/mnt上）、OPFS代替マウント→メニューから解除、
  無効化+リロードでアイコン消滅・再有効化+リロードで復帰を確認。
  実フォルダピッカーはヘッドレスで開けないため未検証。
  pageerrorは既知のterminal parent問題のみ。

## Arduino向けclangd【2026-12-14】

- .inoをC++言語として登録（arduino拡張とclangd拡張の両方に宣言し、
  どちらが無効でもハイライトが効く）。clangdの対象拡張子に.inoを追加。
- 判定: .inoは常にArduino向け。.cpp/.h等はArduino系ヘッダ
  （Arduino/Wire/SPI/Servo等）のinclude、または同じフォルダに.inoが
  ある場合にArduino向け。それ以外は従来どおりwasm32-wasip1フラグ。
- ヘッダ供給: コンパイル用資産（@horang-corp/avr-gcc-wasm同梱の
  Arduino core / avr-libc / Wire / SPI / Servo等）を、Arduinoファイルが
  あるときだけ遅延取得してclangd FSへ投入する（配置はコンパイル時と
  同じ /arduino/...、/libraries/...、/sysroot/avr|gcc/...）。
  定義ジャンプ先はbuiltinファイル供給（builtin-files.ts）で同じパスから
  読み取り専用に開ける。資産選択ロジックはsrc/arduino/arduino-assets.tsに共有化。
- フラグ: compile_commands.jsonをファイルごとに生成し、Arduino向けには
  --target=avr -mmcu=atmega328p とコンパイル時と同一の定義
  （F_CPU=16000000L、ARDUINO=10819、ARDUINO_AVR_UNO、ARDUINO_ARCH_AVR、
  __AVR_ATmega328P__等）・includeパス・-std=gnu++11を渡す。
  .inoには -x c++ と -include Arduino.h（自動include相当）。
- 前処理: プロトタイプ生成はbridgeのtransformTextで行数を変えずに
  適用する（include群直後の行へ同一行で挿入。その行だけ列位置がずれる）。
- 起動後に新規Arduinoファイルが現れた場合、clangd（wasm FS）が
  compile_commands.jsonの変更を拾えないため、DB再生成に加えて
  clangdを自動再起動する（StartedServer.requestRestart）。
- 検証: ヘッドレスChrome（clangd/Arduino資産は同バージョンを
  ローカル差し替え）で、Blink.ino（Wire/Serial/補助関数前方参照）の
  診断エラーなし、digitalWrite補完、Serialホバー、Arduino.hへの
  定義ジャンプと表示、通常main.cの診断・printf補完の回帰を確認。
  実CDN取得は未検証。

## SWキャッシュ不具合修正 / which / seed README更新【2026-12-14】

- 不具合: デプロイでハッシュ付きアセット名が変わるとnetwork errorが
  キャッシュされ続けて壊れる（手動でSWキャッシュ全削除で復旧）。
  根本原因として、GitHub PagesのCache-Control（max-age=600）で古い
  index.htmlがHTTPキャッシュから返り削除済みハッシュ資産を参照し続ける
  経路と、非200キャッシュを掴み続ける経路、SWスクリプト自体の
  HTTPキャッシュで古いSWが残る経路を特定した。
- 修正（public/coi-serviceworker.js）:
  - ナビゲーションはfetch cache:'no-cache'でHTTPキャッシュ再検証
  - エラーレスポンス（非200）はキャッシュしない。混入した非200
    キャッシュは読むときに捨てる（cacheFirst/SWR/オフラインfallback共通）
  - SWRで404が返ったら古いキャッシュを削除する
  - ハッシュ資産404/ネットワークエラー時はキャッシュしたindex.htmlを
    捨ててページへ通知し、自己修復（Cache Storage掃除+SW登録解除+
    再読み込み、60秒ガード付き）。チャンク読み込み失敗も同様
  - SW登録はupdateViaCache:'none'、30分ごと+表示復帰時にupdate確認
  - 登録解除後の再登録でcross-origin isolation復帰のリロードが
    取りこぼされる競合に対処（回数上限付き再試行）
- 手動復旧コマンド「code-static: キャッシュを全て削除して再読み込み」
  （core拡張、確認ダイアログで消えるもの/消えないものを明示。
  IndexedDBのワークスペース等は消さない）。
- whichコマンド: alias→組み込み→内蔵外部コマンド→rootfs
  （/usr/bin等、elf拡張が解決関数を登録）→PATHの順で解決。
  見つからないものがあれば終了コード1。help・ハイライト追加。
- seed README（初回起動サンプル）を最近の機能一式
  （pip永続化、bash/sh、ELF、dpkg/apt、共同編集、Arduino、which、
  キャッシュ削除、デバッグ情報、アイドル停止、フォルダマウント/
  アップロード等）に合わせて更新。既存ユーザーのファイルは上書きしない。
- 検証: ヘッドレスChromeで、毒入り404キャッシュ+存在しないハッシュ
  資産fetchからの自己修復（マーカーキャッシュ消滅、ワークスペース保持、
  crossOriginIsolated復帰）、キャッシュ全削除コマンド（確認ダイアログ、
  削除、データ保持、分離復帰）、オフライン再訪、which全種別と
  終了コードを確認。pageerrorは既知の上流問題のみ。

## Arduinoライブラリインポート【2026-12-14】

- 公式索引 https://downloads.arduino.cc/libraries/library_index.json.gz
  （ACAO: *、約5.5MB、57,331エントリ=全バージョン）を遅延取得し、
  Cache Storage（code-static-arduino-index）に24時間キャッシュ。
  名前ごとに最新版へ畳んで検索する（src/arduino/arduino-libs.ts）。
- UI: Arduinoビュー「ライブラリマネージャ」＋コマンド
  code-static.arduino.libraryManager（検索→インストール、一覧→削除、
  .zipインポート）、シェル arduino lib search/install/list/remove。
- インストール先 /home/user/.local/arduino/libraries/<名前>
  （レジストリ libraries.json）。zip展開はvsix.tsのextractZipを流用、
  library.properties読み取り、SHA-256検証、依存（dependencies /
  depends）再帰解決、architecturesがavr/all/*でないものは拒否。
- コンパイル連携: スケッチ#include→インストール済みライブラリ検出
  （ライブラリヘッダ内のincludeも辿る）→includeパス追加（同梱より
  優先）＋src配下（無ければルート直下）の.cpp/.cをcc1plusで
  コンパイルしてリンク。同名の同梱オブジェクトはリンクしない。
- clangd連携: インストール済み全ライブラリのヘッダを実パス座標で
  clangd FSへ供給しincludeパス追加。定義ジャンプでZenFS上の
  実ファイルが開く。ライブラリ追加後はclangd再起動で反映。
- 検証（ヘッドレスChrome、索引・zip・avr-gcc・clangdは実物を
  ローカル差し替え）: ArduinoJson 7.4.3 / Adafruit NeoPixel 1.16.0
  検索→インストール、Adafruit SSD1306の依存（GFX→BusIO）解決、
  両ライブラリを使うスケッチのコンパイル成功
  （フラッシュ9786/32256、SRAM283/2048）、clangd診断エラーなし・
  NeoPixel定義ジャンプ、リロード後保持、一覧・削除。
  実CDN取得は未検証（ACAO:*はcurlで確認済み）。
- 制約: バージョン指定インストールなし（常に最新）、.cもcc1plusで
  処理（C専用構文で失敗する場合あり）、src配下のサブフォルダ構成は
  includeルート=src固定。

## Safari / SharedArrayBuffer未対応環境【2026-12-14】

- clangd.wasm（@decompme/clangd-wasm-core-small 23.1.5）はpthreadビルドで
  共有メモリ（SharedArrayBuffer）必須。配布物はclangd.js/wasmのみで
  単スレッド版は無い。cross-origin isolationが効かない環境では
  起動を試みず、理由を一度だけ通知してステータスバーに使用不可を表示する
  （LspServerDefinition.unavailableReason / session state 'unavailable'）。
  従来はWorkerのready後にwasm初期化が失敗し、initialize待ちが
  'LSP client disposed' として表示されていた。transport.onErrorで
  Workerの実エラーをpending requestのreject理由へ伝播させるよう修正。
- SAB依存の棚卸しとフォールバック:
  - clangd: 上記の通り起動しない（診断・補完なし、編集は可）。
  - 対話stdin（wasm scanf / Python input() / ELF）: SAB必須。
    無い環境では対話はEOF＋警告。パイプ/リダイレクト入力は
    ToolRequest.stdinBytes + BufferedStdinでそのまま渡すよう追加
    （従来はSAB無しだとパイプ入力も失われていた）。
  - Python Ctrl+C割り込みバッファ: SAB必須。無い場合は猶予後の
    Worker terminateで代替（既存挙動）。
  - Pyodide / YoWASP clang / blink（ELF）/ avr-gcc / Pyright:
    SAB不要で実行可能（対話stdinの制約のみ）。
  - フォルダを開く（File System Access）/ Arduino書き込み（WebSerial）:
    非対応ブラウザでは理由を表示する既存挙動を維持。
- デバッグ情報のcrossOriginIsolated / SharedArrayBuffer表示と、
  LSP状態表示（unavailable: 理由）を整合させた。
- Safari実機は未検証。検証はCOOP/COEP無し配信（coi SW無効化）で
  crossOriginIsolated=false相当の条件を作って行う。

## Safariでclangdが弾かれる問題の再調査【2026-12-14】

- 実機確認: Safariでは `typeof SharedArrayBuffer` は "undefined"
  （COOP/COEPが無いとコンストラクタが隠される）だが、
  `new WebAssembly.Memory({shared:true}).buffer` はSharedArrayBuffer
  として返る。Atomicsは常時利用可能。ただしpostMessageでのSAB共有は
  cross-origin isolationが無いと例外になるため、pthreadがスレッド
  Workerへ共有メモリを渡す段階が実条件になる。
- ずれの原因は2つ: (1) SWがCOEP credentialless固定で、credentialless
  未対応のSafariでは隔離が成立していなかった。(2) 起動判定が
  `SAB有り && crossOriginIsolated` で、実条件（共有可否）とずれていた。
- 修正:
  - SW: WebKit系UA（iOSのChrome/Firefox含む）ではCOEP require-corpに
    切替。require-corp下でブロックされるクロスオリジンno-cors資源は
    CORSモードで取り直してCORPを付けて返す救済を追加（ACAOを返す
    資源のみ。Open VSXアイコン等）。Chromium/Firefoxはcredentialless維持。
  - 判定: 共有wasmメモリ生成＋postMessage複製の実測プローブ
    （sharedMemoryProbe）で判定。理由表示も「スレッド間共有に
    cross-origin isolationが必要」＋プローブ値に正確化。
  - SABグローバルが無い場合は共有メモリのbuffer.constructorで
    ポリフィル（メイン/clangd Worker両方、clangd.js読み込み前）。
    対話stdinの判定も生成＋複製可否ベースに変更。
  - clangd Workerが環境（メイン/WorkerそれぞれのCOI・SAB・共有可否・
    ポリフィル有無）と失敗段階を報告し、デバッグ情報に表示する。
- 検証: NodeでSABグローバルを消した条件でポリフィル経路を確認。
  ヘッドレスChromeで通常UA/Safari UAともcrossOriginIsolated=trueで
  起動することを確認。Safari実機でのclangd起動は未検証
  （CDN到達不可のため実起動・診断も未確認）。
  別オリジンプレビューホストはcredentialless前提のため、Safariでは
  同一オリジン配信へのフォールバックが必要な場合がある。
  （2026-12-15追記: 前段Cloudflare WorkerでCOEP/CORP実ヘッダを付ける
  構成を用意し、SWもWebKit系UAでrequire-corpに切り替えた。
  Workerデプロイ + DNSプロキシ有効化後にSafari実機確認が必要）

## Safariで新SWが効かない問題【2026-12-14】

- require-corp切替後も実機プローブはcrossOriginIsolated=falseのまま
  だった。更新経路を再現検証したところ、詰まりは2つ:
  (1) ページ側リロード試行ガードがSW世代を区別せず、旧SW下で
  試行回数（3回）を使い切ると新SW有効化後も二度とリロードしない。
  (2) SWスクリプト自体がSWRキャッシュから旧版で返るため、ページ側
  自己修復コードも旧版のままになる。新SWがclaimしても文書は
  COEPヘッダ無しで読み込まれたまま隔離未成立が続く。
- 修正:
  - リロードガードをSW世代別にし、隔離未成立時は更新確認→新SW
    有効化待ち→リロードの自己修復にした（世代ごとに上限3回）。
  - SWスクリプトはno-cache再検証で常に最新を返す。
  - 新SWのactivate時、隔離状態の問い合わせに応答しない旧コードの
    クライアントだけをnavigateして救済する（隔離済み・新コードの
    タブは触らない）。
  - デバッグ情報にSW世代・COEPモード・期待COEPを表示し、実機で
    新SWが効いているか判別できるようにした。SWだけの変更でも
    世代ハッシュが変わるよう、ビルド時のハッシュにSW内容を含めた。
- 検証: ヘッドレスChrome・Safari UA・ヘッダ無し配信で、新規訪問と
  「旧SW制御下＋ガード使い切り」からの更新の両方で
  crossOriginIsolated=true・COEP require-corpを確認。通常UAは
  credentialless維持。Safari実機は未検証。

## SafariでSandbox access violationが量産される問題【2026-12-14】

- 実機報告: clangd起動後、拡張詳細等のスクリプト無効Webviewで
  「Sandbox access violation: Blocked a frame at ... lacks the
  "allow-same-origin" flag」が量産された。発生源はVSCode Webviewの
  pre/index.html（assets/index-*.html）1123行目、Safariかつ
  スクリプト無効時に内側iframeの読み込み完了を10ms間隔で
  ポーリングする箇所。
- 真因: ポーリング判定が `pathname.endsWith('/fake.html')` 固定だが、
  Viteのアセット処理でfake.htmlはfake-<hash>.htmlに改名されるため
  判定が永遠に一致せず、ポーリングが止まらない。Safariではその
  たびにcontentDocumentアクセスがSandbox access violationとして
  記録され、Webview内容も書き込まれない。ChromeはDOMContentLoaded
  経路のため発生しない。
- 修正: vite.config.tsのcloseBundleでWebview pre/index.htmlを
  パッチし、判定を `/\/fake(?:-[^/]+)?\.html$/` に差し替え、
  アクセス例外の捕捉と試行上限（600回=6秒）を追加。
  インラインスクリプト変更に伴いCSPのsha256も再計算する。
  sandbox属性自体は変更していない（隔離は弱めていない）。
- 検証: 最小再現ハーネス（ヘッドレスChrome）で旧判定は1.5秒で
  147回アクセスし続け内容も書かれないこと、新判定は1回で完了し
  内容が書かれることを確認。typecheck/build成功、パッチ済み
  成果物のCSPハッシュ一致と構文確認、IDE起動・拡張機能ビュー
  表示の回帰なし（コンソールエラーはVM内CDN到達不可分のみ）。
  Safari実機は未検証。

## Arduino example / シリアルモニタ・プロッタ【2026-12-14】

- 新規スケッチ: setup()/loop()のみの空スケッチに変更（コマンドID
  code-static.arduino.newSketchは維持、シェル `arduino new` も同じ。
  既定名はsketch）。Blinkはexample側へ移した。
- 新規スケッチ／新規example作成時は、スケッチ同フォルダへUnoのみの
  空のdiagram.json（Wokwi形式、配線なし、src/arduino/diagram-seed.ts）
  も生成する（2026-12-19）。既存のdiagram.jsonは上書きしないため、
  example側に図があればそれが優先される。
- 新規example（code-static.arduino.newExample、src/arduino/arduino-examples.ts）:
  公式exampleはarduino/arduino-examples@1.10.2（LGPL-2.1+）から、
  同梱ライブラリexampleはArduinoCore-avr@1.8.6のWire/SPI
  （LGPL-2.1+）とarduino-librariesのServo@1.2.2 /
  LiquidCrystal@1.0.7（LGPL-2.1+）から、いずれもjsDelivr CDN
  （ACAO: * / CORP: cross-origin確認済み）で遅延取得する。
  avr-gcc-wasmパッケージ同梱資産にexamplesは含まれていなかった。
  一覧は出所（公式/カテゴリ、ライブラリ名）で分類し、選んだものを
  /workspace/<名前>/へコピーして開く。同名フォルダは連番
  （Blink2等）。ライセンス表記は各example冒頭のものを保持する。
  LiquidCrystalのように未同梱ライブラリが必要なものは、
  インストール確認ダイアログを出す。インストール済みユーザー
  ライブラリ（/home/user/.local/arduino/libraries配下）の
  examplesフォルダも走査し、スケッチフォルダ単位で一覧に混ぜる
  （フォルダ内全ファイルをコピー、.inoはフォルダ名へ改名）。
- シリアルセッション共有: 接続は1セッションをモニタ／プロッタ／
  シェル `arduino monitor` の全消費者で共有し、受信テキストを
  全リスナへ流す。書き込み前に切断する（Arduino IDEと同じ）。
  シェル版は残し、共有セッションへ相乗りする形に統一した
  （自分で接続した場合だけ終了時に切断）。
- シリアルモニタ（Webviewパネル、src/arduino/arduino-serial-ui.ts）:
  出力欄（自動スクロール切替、タイムスタンプ切替、クリア、
  50万文字上限）、入力欄＋送信ボタン（Enter送信、複数回可）、
  行末設定（なし/LF/CR/CRLF、既定LF）、ボーレート選択、
  接続/切断・状態表示。従来の「入力ボックス1回のみ」を置き換えた。
- シリアルプロッタ（同上）: Arduino IDE 2.x仕様に沿い、1行1サンプル、
  空白/タブ/カンマ/セミコロン区切りの複数系列、`ラベル:値`
  （`ラベル=値` も可）のラベル付き系列に対応。canvas描画で凡例・
  自動スケール・線形補間・右端最新スクロール表示、一時停止/クリア、
  系列あたり500点上限。モニタと同時表示でき、同じ受信データが
  両方へ流れる。パネル同士はボタンで相互に開ける。
- 検証: ヘッドレスChrome（CDNはNode fetch中継で実物取得、
  WebSerialはモック）で全PASS。空スケッチ作成・コンパイル
  （フラッシュ1882バイト）、Blinkコピー+連番+コンパイル、
  Servo Sweepコンパイル、ダミーユーザーライブラリのexample
  走査+コピー、プロッタパーサ（単一/複数/ラベル/非数値）、
  モニタ接続・受信・複数回送信（行末LF/なし）、プロッタの
  接続共有・凡例・canvas描画、モニタとプロッタ両方への受信、
  pageerrorなし。実機シリアル（モニタ/プロッタ/書き込み）と
  実CDN直接取得は未検証。

## Node.js実行: BrowserPod削除と独自実装の検討【2026-12-15】

- BrowserPod PoCは削除した（src/node-pod.ts、内蔵拡張
  `code-static.node`、シェルのnode / npm、帰属表示）。独自実装が
  入るまでnode / npmコマンドは未提供（未知コマンド扱い）。
- 独自実装の方向: Worker上のNode API互換層サブセット＋自前npm
  インストーラ。cwdスナップショット＋Worker内MEMFS＋書き込み時
  同期（fs-sync基盤）を軸に、CommonJS require解決とESM変換、
  process / Buffer / path / events / stream / util等の標準モジュール、
  npm registry（ACAO: *）からの純JSパッケージ取得を段階実装する。
  実Node互換・実プロセス・bashは失われるが、配布とライセンスを
  自分で握れる。詳細な段階計画は検討報告を参照。

## Node.js実行: 独自実装PoC【2026-12-15】

- 専用Worker（src/workers/node.worker.ts）＋内蔵拡張
  `code-static.node`＋シェル外部コマンド `node`。遅延ロード
  （Workerチャンク約263KB）で、使わない利用者はダウンロードしない。
- fs: memfs 4.80.1（Apache-2.0）へcwdスナップショットを投入。
  collectTreeにnode_modules込み・上限緩和（20000ファイル・256MB）の
  経路を追加し、書き込み時同期・終了時書き戻しでもnode_modulesを
  許可した（他実行系は従来どおり除外）。memfsの相対パス解決は
  process.cwd()基準のため、ctx.cwdを参照するprocess相当を渡して
  chdirに追随させる。書き込み系メソッド（sync/async/promises、
  fd経由、createWriteStream）をフックしてWriteSyncReporterへ流す。
- memfs依存（@jsonjoy.com/fs-node系）が参照するnode:buffer/events/
  path/stream/urlは、vite.configのresolve.aliasでbuffer / events /
  path-browserify（いずれもMIT）と自作stream/urlシムへ向ける。
  streamシムはmemfsの旧式コンストラクタ呼び出しに合わせ関数
  コンストラクタで実装。依存追加はmemfs / events / path-browserify
  の3件（bufferは既存）。
- 標準モジュール: process / Buffer / console / timers（自作）、
  path / events（polyfill）、util / assert / stream / url /
  querystring / string_decoder / os / tty / readline / crypto（一部）/
  module（自作シム）。net / http / https / dgram / cluster /
  child_process / worker_threads / dns / tls / zlib / vm等は
  理由付きエラー。
- モジュールローダ: CommonJS自前解決（相対・絶対・bare、
  node_modules探索、package.jsonのmain/exports（node/require/default
  条件と*パターン）、.js/.json、循環参照、require.cache、
  node:スキーム）。ESMとネイティブアドオンは理由付きエラー。
- stdin: SABチャネルをAtomics.waitAsyncで汲み上げて'data'イベント化。
  readlineはその上に実装し、closeでkeepAliveを解放して終了できる
  ようにした（stdin購読自体がkeepAliveを数える）。REPLはブロッキング
  readLine＋間接eval（let/constはvarへ寄せて変数保持）。
  Ctrl+Cはホスト側のWorker terminate。SABが無い環境は対話入力不可の
  警告＋EOF（パイプ入力はstdinBytesで動作）。
- イベントループ存続はタイマー・stdin購読のkeepAlive数で判定し、
  beforeExitを通知する。
- 検証: ヘッドレスChrome（dist配信、COOP/COEP付き）で
  node -v、node hello.js（argv・fs読み書き・lodash require・
  タイマー・終了コード3）、実行中の書き込み/削除/リネーム同期
  （readline待ちの間にmid.txt反映・ren.txt消失を確認）、対話readline、
  パイプstdin、node -e、REPL（変数保持・.exit）、pageerrorなし。
  Python回帰はVMからCDN到達不可（pyodide.mjs 504）で未確認。
  次段階: 自前npmインストーラ、ESM基本形、http疑似サーバ＋
  プレビュー連携、child_process委譲。

## Node.js実行: 第1段階（npmインストーラ＋ESM）【2026-12-15】

- npm（src/node/npm.ts、ホスト側実装）: シェル外部コマンド `npm`
  （install / uninstall / list、-D / -E / --no-save）。
  registry.npmjs.orgの省略メタデータ
  （application/vnd.npm.install-v1+json）を取得し、semver 7.8.6
  （ISC）で解決する。配置は単純なフラットhoisting＋競合時ネスト、
  peer依存は警告のみ、任意依存は取得失敗時に省略する。
  tarballはdist.integrity（SHA-512、無ければshasum SHA-1）を
  照合してから展開する（deb.tsのparseTar流用、gzipは
  DecompressionStream、展開後上限256MB / 20000ファイル）。
  取得・照合・展開をすべて終えてからnode_modulesを置き換えるため、
  失敗時に既存配置とpackage.jsonは壊れない。
  package-lock.jsonはlockfileVersion 3形式で書き出す。
  installスクリプトは実行せず警告、.nodeを含むパッケージは
  理由を表示する。binはnode_modules/.bin/<名前> のJSシム
  （require、ERR_REQUIRE_ESM時はimport）として配置し、
  ./node_modules/.bin/<名前> と名前だけの実行をtools.tsの
  nodePathHandler / nodeBinHandlerでnodeローダへ回す。
- ESM（node.worker内）: acorn 8.15.0（MIT）で解析し、静的
  import / export-fromの指定子を依存先Blob URLへ書き換えて
  ネイティブimportで実行する（export構文は残るためlive bindingと
  top-level awaitがそのまま効く）。esbuild-wasmはサイズのため
  採用しなかった。CJS / builtin / JSON依存は相互運用Blob
  （default=module.exports、named=キー列挙）を生成する。
  循環参照はシムBlob（export名のlet束縛）経由で、実モジュール
  読み込み後に値を流し込む近似（評価中に循環先を読むとundefined）。
  動的import()はacorn位置情報でglobalThis.__nodeDynamicImportへ
  書き換え、CJS内でも相対・bare・node:指定子を解決する。
  import.metaはurl / dirname / filename / resolveを持つ
  オブジェクトへ書き換える。.mjs / type:module判定、
  package.json exportsのimport条件、#imports、自己参照に対応。
  CJSからのrequire(ESM)はERR_REQUIRE_ESMで理由付きエラー。
- 検証: ヘッドレスChrome（dist配信、COOP/COEP付き、registryは
  Node fetch中継で実物）で npm install lodash→require/import両対応、
  debug（+ms）の依存ツリー読み込み、express@4の依存ツリー配置
  （本体はhttp未対応のため読み込み対象外）、npm list、binシム実行、
  node_modules削除後のnpm install再現、tarball改変時のintegrity
  エラー、uninstall、ESM基本形（node:fs、top-level await、
  import.meta、動的import、type:module）、PoC回帰
  （対話stdin、書き込み時同期、REPL）、pageerrorなし。
  次段階: http疑似サーバ＋プレビュー連携、child_process委譲、
  package.json scripts実行。

## Node.js実行: 第2段階（http疑似サーバ・child_process・scripts・crypto）【2026-12-15】

- ホスト委譲プロトコル（src/node/host-protocol.ts）: 実行中の
  node.workerからメインスレッドへ双方向メッセージを張る
  （tools.tsのToolWorkerにnode-*メッセージの振り分けと
  postMessage口を追加）。ホスト側実体はsrc/node/host-bridge.ts、
  プレビュー登録はsrc/node/http-preview.ts。
- http/https疑似サーバ（src/workers/node-http.ts）: listen()で
  ホストが同一オリジンプレビューSW（coi-serviceworker.js）へ
  乱数IDで登録し、preview/<id>/... への全メソッドのリクエストを
  SW→IDEページ→WorkerへpostMessage中継する。応答は
  バッファリングして一括返却（本文上限16MB、ストリーミング応答・
  WebSocket upgradeは未対応）。プレビューURLはlisten時に
  ターミナルへ表示する。別オリジンプレビューホスト経由は対象外。
  SW未制御時はURLなしでローカルディスパッチのみ有効。
  クライアント（http.get/request）はfetch委譲（CORS範囲内）、
  localhostの自サーバ宛とfetch('http://localhost:<port>/...')は
  Worker内で直接ディスパッチする。httpsサーバはTLSを配信側が
  終端する前提でhttpとして扱う。netはisIP等の最小限のみで
  実ソケットは理由付きエラー。zlibは非同期版のみ
  （CompressionStream委譲、同期版・brotliは理由付きエラー。
  express依存ツリーのrequire('zlib')を通すため追加）。
- child_process（src/workers/node-child-process.ts）:
  spawn / exec / execFile / forkをホストへ委譲し、IDEシェル
  エンジンで実行する（組み込み・clang / python / npm等の外部
  コマンドがそのまま子になる）。node実行とforkは専用Workerで
  走らせ、親のツールロック・スナップショットと競合させない。
  forkのprocess.send IPCはホスト中継。同期版
  （spawnSync / execSync / execFileSync）はSABへ結果を書いて
  Atomics.waitで待つ。存在しないコマンドはENOENTエラーイベント、
  killは割り込み（Worker terminate / シェル中断）へ写すため
  シグナル配送の粒度は粗い。子のファイル変更はZenFS経由で
  反映されるが、親Workerのmemfsスナップショットには戻らない。
- 並行実行: httpサーバ等の長時間実行や子nodeと競合しないよう、
  node実行が既に走っている場合は専用Workerを追加生成して
  並行実行する（従来の直列キューは単独実行時のみ）。
  書き戻しは差分のみのため通常は競合しない。
- package.json scripts/bin（src/node/npm.ts）: npm run
  （一覧表示・pre/post・`--`引数）、npm test / npm start
  （start既定はnode server.js）、npm exec <bin>を追加。
  scriptsはIDEシェルで実行しnode_modules/.binをPATH先頭に置き、
  npm_lifecycle_event / npm_package_name等の環境変数を渡す。
- crypto拡充（src/workers/node-crypto.ts、自作・依存追加なし）:
  createHash（md5 / sha1 / sha224 / sha256 / sha384 / sha512 /
  sha512-224 / sha512-256 / sha3系）/ createHmac / PBKDF2 /
  scrypt / HKDF / timingSafeEqual / randomInt等を純JS実装
  （同期APIのためWebCryptoでは代替不可）。暗号化・署名・鍵生成は
  理由付きエラー。実Nodeのcryptoと全アルゴリズムで突き合わせ検証。
- 付随修正: stdinデータイベントの二重配送（購読時点で
  データ＋EOFが揃うとポンプが再起動してSABを読み直していた）、
  'end'二重発火、streamモジュールの既定exportをStream関数自体に
  （sendのutil.inherits対策）、package.json exportsの配列形式解決、
  CJSスタックへのsourceURL付与。
- 検証: ヘッドレスChrome（dist配信、COOP/COEP付き、registryは
  Node fetch中継で実物）で npm install express@4（71パッケージ）→
  expressサーバ起動→プレビューURLでGET /・GET /api/hello（クエリ）・
  POST /api/echo（JSON本文）・418・404・新規タブ表示・Ctrl+C後の
  停止を確認（完了条件達成）。child_processはexecSync /
  spawnSync / exec / spawn（stdin往復）/ fork（IPC往復）/
  ENOENT / 終了コード、npm run（pre/post・一覧）/ npm exec /
  bin直接実行・scripts内bin・child経由bin、crypto各値、
  ESM・REPL・pipe stdin回帰、python / clang回帰
  （CDNはNode fetch中継）、pageerrorなし。
  次段階: worker_threads、stream互換の深掘り、TS実行
  （esbuild-wasm遅延ロード）、互換性テスト拡充。

## Node.js実行: 第3段階（worker_threads・stream深掘り・TS実行）【2026-12-15】

- worker_threads（src/workers/node-worker-threads.ts）:
  node.worker自身をBlob経由で再importする入れ子Workerとして実行。
  収集ルート全体のスナップショットを渡し、子のfsync変更は親memfsと
  ホストへ中継、終了時はスナップショットから変わったファイルだけ
  親へ取り込む（削除はfsync経由のみ、親の同時変更を消さない）。
  http / child_process等のホスト委譲は親経由で中継し、返信は
  runId（負のthreadId）で振り分ける。Worker / parentPort /
  workerData / isMainThread / threadId / MessageChannel /
  MessagePort / BroadcastChannel / get・setEnvironmentData /
  receiveMessageOnPort（キュー済み分）/ eval Worker / stdin・
  stdout・stderrオプション / ref・unref / terminateに対応。
  未対応: resourceLimitsの実効、getHeapSnapshot、SHARE_ENVの
  真の共有（コピーになる）。
- stream深掘り（src/workers/node-stream-shim.ts書き直し）:
  objectMode、highWaterMarkとbackpressure（writeのfalseとdrain、
  pipeのpause/resume）、read(size)の分割、readableイベント、
  async iterator、destroy/error/close（close一度だけ）、
  cork/uncork、setEncodingのマルチバイト分割、pipe/unpipe、
  Transformのflush、pipeline/finished（cb一度だけ、エラー時は
  他ストリーム破棄）、stream/promises、Readable.from、
  Web Streams変換（toWeb/fromWeb）、compose、addAbortSignal。
  memfs互換のため関数コンストラクタ形式を維持し、node.worker内部の
  旧Shim（stdin/stdout/tty/stream-promises）も本シムへ統一した。
  付随修正: 非同期fs/fetch/fsストリームのpending追跡
  （async関数内のawaitでプロセスが早期終了していた）、
  httpのIncomingMessage/ServerResponseがgetter専用プロパティへ
  代入して落ちる問題、Hash/Hmacの_flush。
- TS実行（src/workers/node-typescript.ts、esbuild-wasm 0.28.2
  MITを依存追加、wasm 14MBは遅延ロードでプリキャッシュ対象外）:
  .ts / .mts / .cts / .tsx / .jsxをesbuild transformで変換。
  型検査はしない。transformが非同期のみのため、CJS同期requireで
  読まれる分は実行開始前にスナップショットを走査して事前変換する
  （200ファイル・8MB上限、node_modulesは後回し）。ESM import経由は
  都度変換可。拡張子なし解決にTS系を追加し、NodeNext形式の
  ./foo.js→./foo.tsも解決する。実行中に生成されたTSの同期requireは
  理由付きエラー。JSXはclassic変換（React.createElement）。
- 互換性テスト（src/node/compat-tests.mjs）: ホストNodeで
  `node src/node/compat-tests.mjs` として実行し、crypto全
  アルゴリズムを実Nodeと突き合わせ、stream挙動16項目を検証する。
- 検証: ヘッドレスChromeでworker_threads（ファイル連携・
  workerData・MessageChannel・eval・environmentData・online/exit）、
  stream（createReadStream分割・pipeline・Readable.from）、
  TS（ESM import・CJS require・tsx・npm start経由）、
  express回帰（GET/POST/418/404/プレビュー表示）、fork/npm/ESM/
  REPL回帰、compat-tests 16項目、pageerrorなし。
  python / clang回帰は第2段階時点で確認済み（本段階の変更範囲外）。

## セキュリティ監査修正（2026-12-15）

- 共同編集: 受信チャット/awarenessは型検証を通してから描画する
  （文字列は長さ上限、数値は有限数・非負整数、colorは#rrggbbのみ）。
  チャットWebviewにCSPを追加。添付は受信側でも512KB上限を適用し、
  超過分は保存・ダウンロード不可。共有ファイルはY.Text/文字列以外を拒否。
- 展開系（deb/VSIX/Arduino zip）: 展開後サイズをストリーム累計で
  上限打ち切り（zip bomb対策）。debは全エントリを書き込み前に検証し、
  リンク先はrootfs内でクランプ解決し、リンク配下書き込みが
  rootfs外へ抜けないようにする（tar slip対策）。
  絶対シンボリックリンクはZenFS上rootfs内相対リンクとして張り、
  レジストリにはゲスト用の元のリンク先を記録する。
- apt自動取得: Release記載SHA256でPackages索引を、索引記載SHA256と
  サイズで.debを照合。PGP署名（InRelease）検証は未実装。
  Arduino索引経由はSHA-256チェックサム必須＋httpsのみ。
- VSIX: インストール前に信頼確認ダイアログ。内蔵/ギャラリー由来の
  同ID上書き拒否。URLはhttpsのみ。拡張自動更新は既定無効。
- CDN取得JS: `src/core/integrity.ts` でSHA-256照合してから実行する。
  自己完結モジュール（xz-decompress/fzstd）は照合済みバイト列を
  blob import、それ以外（相対資産参照を持つclang/Pyodide/ELF/
  Arduinoツール）は照合後に元URLをimportする（TOCTOUは残る）。
  wasm資産は対象外。
- プレビュー: hostUrlはhttps（localhostのみhttp可）以外をエラーにし、
  黙って同一オリジンへ落とさない。postMessageはオリジンに加えて
  送信元ウィンドウ（コントローラiframe/親/SW/IDEトップページ）まで
  検証する。同一オリジンフォールバック登録はセッション停止時に
  モードによらず解除する。aptプロキシのリダイレクトは許可リスト内
  httpsのみ追従。プレビューホストのlocalhost:5173許可は開発用に維持
  （ポート完全一致。本番のみのデプロイでは外す旨をconfigに明記）。
- 書き戻し: ゲスト由来パスは相対・除外・祖先リンクを検証してから
  ZenFSへ書く（tools/elf共通方針）。
- Python JSブリッジ: `jsglobals`を空オブジェクト化し`pyodide_js`を
  登録解除。pip（micropip）実行中のみ必要グローバルを一時復元し
  終了後に再無効化する（Node実測でmicropipのPyPI取得が成立）。
  ただし`pyodide.ffi.to_js`等で作ったJSオブジェクトのconstructor
  経由の脱出は塞げないため、Python実行は信頼できるコード前提。
- シェル: printfは引数を消費しない書式で打ち切り、cp -rは実パスで
  自己包含・循環リンクを拒否する。
- デバッグ情報: 招待リンクのルーム/パスワードとプレビュー
  セッションIDを伏字化してから表示・コピーする。

## SW・性能・保守監査修正（2026-12-15）

- SW更新: プリキャッシュ（コアファイル）が1つでも失敗したらinstallを
  失敗させ、旧SW・旧キャッシュを保持する（不完全な世代のactivate防止）。
  activate時は直前世代の/assets/だけ残し、旧タブの遅延チャンクを
  旧世代フォールバックで供給する（強制リロード回避）。容量は最大約2世代分。
  世代ハッシュはdist全ファイル内容ベース（同サイズ変更でも切り替わる）。
- CDNツールチェーンURLはsrc/core/toolchain.ts、MIME表はsrc/core/mime.tsに
  単一定義化し、viteプラグインでSWへ注入する。preview-host/mime.js
  （サブモジュール複製）とはビルド時検査で一致を確認する。
  vite成果物パッチ（Webview SW/index、言語拡張map除去）と
  プリキャッシュ対象・プレースホルダ残存もビルド時検証し、
  不成立ならビルド失敗させる。dev時もSW配信時に差し替える。
- /mntポーリング: 再入防止、マウント0件・非表示中は停止、上限超過分を
  削除と誤判定しない。mount/unmountは直列化。判定はmtime+sizeのみで
  同サイズ・同mtimeの外部変更は検知できない（全読みハッシュは行わない）。
- SCM: getStatusesはstatusMatrixコード表だけで判定しgit.walkの
  二重ハッシュをやめた。更新は変更が属するリポジトリ限定、発見は
  候補直下の変更・git操作・手動更新時のみ。外部gitの
  .git/index・HEAD・refs変更も拾う。
- 共同編集パネルは初回のみHTML設定し以後postMessage差分更新
  （カーソル移動で再生成せず、下書き・フォーカスを保持）。
  シリアルモニタはrAFバッチ+テキストノード追記、プロッタ描画もrAF集約。
- Arduinoオブジェクトキャッシュのキーにコンパイラ資産バージョン・
  include順序・ローカルファイルを含め、総量32MB上限で古い順に削除。
- LSP didChangeはサーバ申告が増分同期の場合に差分だけ送る。
- 外部由来JSONはsrc/core/validate.tsで入口検証。走査/上限/base64/MIME/
  Worker postMessageは共通モジュールへ集約（段階的）。
- SW・preview-host・apt-proxy-workerにcheckJs型検査を導入
  （tsconfig.checkjs.json。strictなし、実バグ検出目的）。
- 残件: src階層化とメッセージカタログ集約は後回し決定済み。

## 正しさ監査修正（2026-12-15）

- ツール実行（clang/wasm/ELF/Python/Node）は収集→実行→書き戻しまで
  Worker単位でFIFO直列化し、複数ターミナル同時実行で古い
  スナップショットを書き戻さない。Worker側にも再入ガード
  （serialMessageHandler）を置く。Ctrl+Cは実行中の1件だけを落とし、
  待機中は新Workerで続行する。収集は並行度制限付き並行化＋stat先行の
  上限判定（巨大ファイル・リンク切れで全体を落とさない）、
  ダイジェストは分割してイベントループへ譲る。site-packagesは
  vfs変更通知でバージョンを進め、pip以外の直接編集も再同期する。
- Workerロード失敗はキャッシュに残さず次回再試行する。ELFのrootfsは
  配置キーを記録して次回実行前に外し、更新・削除を反映する。
- 開始・停止・再起動の競合は世代番号・開始Promise共有で防ぐ
  （共同編集・プレビュー・Arduinoシリアル/コンパイル・LSP）。
  共同編集のリモート反映中判定はパス別カウンタ。チャット・
  terminalInput・装飾の蓄積に上限/掃除を入れた。
- プレビュー: ホスト接続失敗チャネルを外す、ackにseqを付けて
  取り違えを防ぐ（preview-host側も直列処理＋seq返却）、
  タイムアウト時のリスナー解除、停止後の再同期防止。
  SWのIDE問い合わせは全タブ並行、ライブリロードwaiterは
  タイムアウトで掃除する。
- LSP: 起動失敗時のWorker残留をなくし、PyrightのWorkerエラーを
  transport.onErrorで伝える。bridgeは世代・client同一性で
  古い非同期継続が新しいセッションを触らないようにする。
- fetchはストールタイムアウト（src/core/net.ts、無応答・チャンク間隔で
  中断。全体時間では切らない）。git HTTPも同様。git操作は
  リポジトリ単位RWロック（書き込み排他・読み取り共有）。
- Arduinoレジストリは直列化＋tmp→renameで原子更新し、ライブラリ
  配置も一時ディレクトリ経由で入れ替える。deb側レジストリは
  並行作業中のため対象外。
- ターミナル初期化・dispose競合、シェルexec直列化、パイプライン
  キャプチャ32MB上限（超過は警告して切り捨て。パイプライン自体は
  逐次実行のまま）。起動失敗はローディング画面に理由と再読み込み
  ボタンを表示し、未処理Promise拒否も拾う。VFS初期化は失敗時に
  再試行できる。
- 残件: 巨大クラス・巨大関数の分割と全機能静的importの動的化は
  段階実施（共同編集は動的import済み。src階層化と競合する
  大移動はしない）。ダイジェストのWorker移行は未実施
  （分割yieldで代替）。

## OPFS化の方針・設計【第1.5段階で実装 2026-12-16】

> **状態: async-vfs統合の第1.5段階として実装済み（2026-12-16）**
> 2026-12-15の凍結は、統合決定（async-vfs-runtime側
> docs/staticode-integration.md「opfs移行も含める」）により
> 本統合の範囲で解除された。実装は当初のマニフェスト案ではなく
> async-vfsのデーモンWorker＋OPFSバックエンド
> （sync access handle所有、レコード＋チャンク保存）で、
> `/home` 全体をOPFS実体とし、IndexedDBからの移行はしない
> （旧 `browser-ide-home` は旧版側に残す）。OPFS不可時は
> IndexedDB（`code-static-home-avfs`）へフォールバックし、
> 設定 `code-static.runtime.fs.backend` で切り戻せるが、
> OPFS側ワークスペースは自動では戻らない。詳細は
> docs/async-vfs-migration.md。以下は凍結時点の検討記録。

### 前提と位置づけ

- 現行方式（ZenFS + IndexedDB、実行前にcwdをWorkerへコピーし
  書き込み時同期＋終了時書き戻し）で通常用途は十分使える。
  小〜中規模ワークスペース（数百ファイル・数MB級）では開始遅延は
  体感できず、上限（通常2000ファイル/64MB、Nodeは
  20000ファイル/256MB。設定 code-static.fs.collectMaxFiles /
  collectMaxTotalMB / nodeCollectMaxFiles / nodeCollectMaxTotalMB
  で変更可能）内なら問題にならない。
- 苦しくなるのは、node_modules数百MB級・数万ファイル級での
  開始時コピーとメモリ重複、上限超過ファイルが実行系から
  見えない問題、rootfs/site-packages等の大きな常駐データを
  含む実行。
- したがってOPFS化は「現行が使えないから」ではなく、規模拡大時の
  上限撤廃と開始高速化のための投資。優先度は後回しでよい。

### 推奨方式

- `/home` 全体をOPFSに置く（ワークスペースだけでなくrootfs、
  Arduinoライブラリ、site-packages、node_modulesも実行系から
  読まれるため）。VSCodeユーザーデータ・拡張機能記録・
  gitトークン等は現行どおりIndexedDB側に残す。
- メインスレッドでは非同期FSとしてアクセスし、実行Workerでは
  `FileSystemSyncAccessHandle` による同期読み書きを行う。
- パス・種別・サイズ・mtime・シンボリックリンク等のメタデータは
  マニフェストで管理する（OPFS自体はリンク・モード・任意mtimeを
  持たない）。マニフェストの置き場所は、更新のたびの全体書き直しを
  避けるため変更ジャーナル追記＋定期圧縮か、メタデータだけ
  IndexedDBに置きファイル実体をOPFSに置く併用案が有力。
  メタデータの正はマニフェストに一本化し、ZenFSはその上の
  互換層として扱う。
- 同期アクセスの成立方法は二層:
  - データ面: オープン済みファイルは同期ハンドルで読み書き。
  - 制御面: 未オープン文件のオープン、新規作成、削除、リネーム、
    ディレクトリ作成、ディレクトリ列挙は非同期APIしかないため、
    SAB + Atomics.waitで補助Workerへ依頼する（stdinと同じ方式）。
    頻度は読み書きより低く、全syscall往復より大幅に軽い。
- ハンドルは全ファイル事前オープンしない（排他ロック大量保持と
  オープン費用のため）。読み取りは短時間キャッシュ、書き込みは
  close/fsync相当でflushし可能なら閉じる。
- 変更通知は内容再送ではなく変更パスと種別だけをpostMessageで
  送る（OPFSに標準の変更監視APIはない。FileSystemObserverは
  Chrome系のみ）。現行fs-syncのデバウンス基盤と、close/rename/
  delete/入力待ち前/REPL行完了での即時flush方針を流用する。
- `/mnt` は実フォルダを直接マウントせず、OPFSミラーを正として
  見せ、実フォルダとバックグラウンド双方向同期する:
  - 初回インポートで基準スナップショット（パス・サイズ・mtime・
    可能ならハッシュ）を記録。進捗表示とキャンセル、総容量と
    クォータの事前見積もりを用意する。
  - OPFS→実フォルダは変更キューをデバウンスして反映。
    実フォルダ→OPFSは現行3秒ポーリングで変更候補を検出し
    変更分だけコピー。削除は基準スナップショットとの差分でのみ
    伝播する。
  - 両側変更・片側削除＋他側変更は競合として保持し、
    自動上書き（last-writer-wins）せずユーザーに選択させる。
  - 大きなファイルはストリーム/チャンク単位でコピーし、
    同期中・未同期状態を表示する。
  - 実行WorkerはOPFSミラーを直接読み、実フォルダ反映は
    実行終了後も続く場合がある。
- OPFS不可環境では現行IndexedDB方式をフォールバックとして残す。

### ZenFS WebAccessでは不十分な理由

- `@zenfs/dom` の `WebAccess` はFile System Access APIとOPFSの
  両方に使えるが、現行1.4.0は `createSyncAccessHandle()` 未使用で
  同期対応はTODO。読み書きは `getFile()` / `createWritable()` の
  非同期実装。
- つまりバックエンドをIndexedDBからOPFSへ差し替えるだけでは、
  実行Workerの同期fsも開始時コピーも解決しない。Workerが直接
  OPFSを変更するとZenFSインデックスも古くなる。ZenFS内部
  メタデータ形式をWorker側から更新する設計は、内部形式依存が
  強く更新時に壊れるため避ける。

### ブラウザ対応と実機確認

- OPFS `navigator.storage.getDirectory()`: Chrome/Edge 86+、
  Firefox 111+、Safari 15.2+。
- `createSyncAccessHandle()`: Dedicated Worker限定
  （メインスレッド・Shared Worker・Service Workerでは不可）。
  Chrome/Edge 102+、Firefox 111+、Safariは資料により
  15.2+または16.4+と表記差あり。取得自体は非同期で、取得後の
  read/write/truncate/flushが同期。
- `createWritable()`: Safari 26以降。macOS 14環境の
  Safari 17/18系ではメインスレッドからOPFSへ書けないため、
  FS専用Worker経由の書き込み経路が必要。
- 実フォルダ選択（/mnt）はChrome/Edgeのみ。
- 実機確認済み（2026-12-15）:
  - Chromeシークレット: OPFS利用可能、同期ハンドルも利用可能、
    quota 10GB。ただしセッション終了で消える一時ストレージ。
  - Safariプライベート: `getDirectory` は存在するがファイル作成が
    `UnknownError` で実質不可。API有無だけでは判定できない。
  - Safari通常: 利用可能、同期ハンドルも利用可能、quota約82GB。
  - 判定は「実際にファイルを作成してみる」実作成テスト方式とし、
    失敗したらIndexedDBフォールバックへ倒す。
- 容量はIndexedDB/Cache Storageと同じオリジン単位クォータを
  共有する。`navigator.storage.persist()` 要求と
  `estimate()` 表示、クォータ不足時のエラー表示が必要。
  eviction時はオリジン単位で消える可能性があるため、
  zipエクスポート等のバックアップ手段が必須。

### 排他ロックと競合

- OPFSはファイル単位の排他ロックを持つ。同期ハンドル取得中・
  `createWritable()` 中は、他Worker/メインスレッドから
  `getFile()`・別ハンドル取得・書き込み開始はいずれも失敗する。
  書き込み中は他から読めず、「旧内容が読める」保証もない
  （createWritableは一時ファイル方式でclose時に置き換わる）。
  別ファイル同士は衝突しない。
- 開閉単位はopen/closeの節目に合わせる。writeごとの開閉は、
  オープンが非同期操作で補助Worker往復を伴う性能問題と、
  バッファリング意味論・複数オープン時の位置管理・合間の
  他者書き込み混入という意味論問題の両面で不可。
  例: Pythonは `open()` で取得、間のwriteは同期ハンドルへ直接、
  `close()` で解放。
- エディタ保存・プレビュー・LSP読み取りとの競合は、ロック失敗時の
  短時間リトライ、直前キャッシュ、Workerへの解放要求で扱う。
  長時間開きっぱなしのファイル（ログ追記等）は入力待ちや
  一定時間でのflush＋一時解放で緩和する。

### 実行系ごとの接続可否

- wasm（browser_wasi_shim）: 可能。preopen配下のInodeをOPFS実体へ
  対応付けるカスタムInodeに置き換える。PoC向き。初期段階では
  cwd配下をpreopenする現行範囲を維持する。
- ELF（blink）: 可能。TreeFileSystemの実体をOPFS同期ハンドルへ
  差し替え、wasmと共通基盤を使える。nano保存・renameが即時反映に
  なる。rootfs供給経路は別途決める。
- Node（memfs）: 可能だが実装範囲が大きい。memfs全面置換ではなく
  `/home` 配下をOPFSバックエンド、`/tmp` 等をmemfsとする併用。
  node_modules大量小ファイルのオープン費用が支配的になり得るため、
  require性能の実測が前提（現行memfsは開始時コピーが重い一方
  開始後のrequireは高速）。
- Python（Pyodide）: 条件付き可能。標準の `mountOPFS()` /
  `mountNativeFS()` は `syncfs()` 呼び出しで反映する方式で
  完全な直結ではなく、開始時読み込みと終了時同期が残る。
  まず標準マウントで効果を測り、カスタムバックエンドは不足時のみ。
- clang（YoWASP）/ Arduino（avr-gcc）: 限定的。入力ツリーを
  受け取り出力ツリーを返す方式のため全量コピーは完全には消えない。
  優先度は低くてよい。

### 移行方針

- 既存ワークスペースは移行しない。新規ワークスペースからOPFSを
  適用し、旧IndexedDBストア `browser-ide-home` は削除も変換もせず
  そのまま残す。必要なら手動コピー（zipエクスポート/インポート、
  git cloneし直し）の案内だけ用意する。
- 切り戻しはOPFS無効化でIndexedDB経路へ戻す形。OPFS側で作った
  新規ワークスペースは自動では戻らない旨を明示する。
- どちらを開いているかの表示は必要。

### 段階計画

1. PoC（工数: 中）: 新規OPFSワークスペース、wasm実行系1つだけ
   直結、マニフェスト読み込み、同期ハンドル読み書き、補助Worker
   経由の作成・削除・リネーム、変更通知、主要ブラウザ確認。
   完了条件: 大きいワークスペースでも開始時に全量コピーしない、
   scanf待ち中の書き込みがエディタへ反映される、削除・リネーム
   反映、エディタ保存競合が破綻しない、小ファイル大量読み込みの
   性能測定、Safari旧版の書き込み経路確認。
2. `/home` OPFS化（工数: 大）: メイン側FS API対応、Safari旧版向け
   FS Worker書き込み経路、マニフェストとジャーナル、
   エクスポート/インポート、クォータ・persist状態表示、
   IndexedDBフォールバック。完了条件: エディタ・シェル・git・
   プレビュー・共同編集がOPFSワークスペースで動く、旧ストアが
   残る、OPFS無効化で旧経路へ戻れる。
3. 実行系直結（工数: 大）: wasm、ELF、Node、Python標準マウント、
   clang/Arduinoは必要範囲のみ。完了条件: 各実行系で開始時全量
   コピーが消えるか大幅に減る、変更通知が届く、上限超過
   ワークスペースでも実行できる、node_modules含むNode実行性能が
   現行と同等以上。
4. `/mnt` バックグラウンド同期（工数: 大）: OPFSミラー、初回
   インポート、双方向同期キュー、ポーリング検出、競合検出と通知、
   削除伝播、大きなファイルのストリーム同期、同期状態表示。
   完了条件: `/mnt` 配下で同期fsが使える、双方向反映、競合時に
   自動上書きしない、同期遅延と未同期状態が見える。
5. 最適化と整理（工数: 中）: ハンドルキャッシュ調整、マニフェスト
   圧縮、小ファイルキャッシュ、Chrome向けFileSystemObserver利用、
   旧コピー経路の削除可否判断、ドキュメント更新。

### 未検証要素

- Safari 17/18系でFS専用Worker経由のOPFS書き込みが実用速度か。
- 排他ロックがエディタ保存・プレビュー・LSP読み取りとどの程度
  競合するか。
- Firefoxで小ファイル大量オープンがどの程度遅いか。
- node_modules requireがmemfsスナップショットより速いか遅いか。
- Pyodide `mountOPFS()` の同期範囲と実行中変更の反映タイミング。
- browser_wasi_shimのInode差し替えで必要なWASI操作をすべて
  表現できるか。
- blinkのTreeFileSystem差し替えでnano保存・renameが正しく
  扱えるか。
- マニフェストとOPFS実体の不整合復旧（欠落・孤児・サイズずれ・
  書き込み途中のタブ終了）が実用になるか。
- `/mnt` ミラーの容量見積もりとクォータ不足時の扱い。
- 共同編集・プレビュー・git・LSPへの変更通知遅延。
- Safariのevictionとpersist許可状況。
- OPFS上の大量ファイルに対するZenFS互換層の起動時間。

## 教育機関フィルタリング対策: pages.dev / workers.dev のみ構成への移行手順

移行自体は未実施。本節は手順書であり、実施はユーザーの指示による。

### 背景と前提

- 現行構成: IDE `https://staticode.f5.si/`（GitHub Pages）、
プレビュー `https://swprev.staticode.f5.si/`（GitHub Pages＋
Cloudflare Workerでヘッダ付加）、aptプロキシ
`https://apt-proxy.staticode.f5.si/`（Cloudflare Worker）。
- f5.siはダイナミックDNS系カテゴリに分類され、学校フィルタ
（i-FILTER等）にブロックされる可能性が高い。github.ioも
学校でブロックされた事例がある。
- pages.dev / workers.dev のカテゴリ判定は未知であり、
通る保証はない。workers.devは任意プロキシ用途に使えるため
判定が厳しい可能性もある。移行前に学校端末での実機確認と、
管理者へのカテゴリ照会・ホワイトリスト申請が前提である。
実機で通らない場合は移行しても無意味なため、手順の最初に
確認を置く。

### 構成案

| コンポーネント | 現行 | 移行後 |
| --- | --- | --- |
| IDE本体 | staticode.f5.si（GitHub Pages） | 当面 `aokpc.github.io/code-static/` へ戻す（下記順序変更）。pages.dev化は後段 |
| プレビュー | swprev.staticode.f5.si（Pages＋Worker） | `code-static-prev-host.pages.dev`（別Pagesプロジェクト、実施済み） |
| aptプロキシ | apt-proxy.staticode.f5.si（Worker） | `code-static-apt-cors.aokpcgithub.workers.dev`（既存Workerのworkers.dev URL） |
| エミュレーター（avr-circuit-emu） | circuit.staticode.f5.si（GitHub Pages＋Worker） | `avr-circuit-emu.pages.dev`（別Pagesプロジェクト、実施済み） |

- pages.devのプロジェクト名は全アカウントで一意。希望名が
取れない場合は別名になる。URLはプロジェクト作成時に確定する。
- workers.devの `<account-subdomain>` はアカウント共通で、
ダッシュボードのWorkers & Pages → Your subdomainで変更可能。
変更すると全Workerのworkers.dev URLが一括で変わり、旧URLから
の転送はない。移行前に確定させること。
- IDE・プレビュー・エミュレーターは別オリジンに分ける
（プレビュー分離とエミュレーターのGPL分離が前提のため、
同一Pagesプロジェクトへの同居はしない）。

### 順序変更（決定 2026-12-16）: 周辺先行、IDE本体はgithub.ioへ戻す

ユーザーの指示「まずide本体以外を全て移行し、ideを
github.ioに戻す」により、移行順序を変更する。

1. IDE本体以外（プレビュー、aptプロキシ、エミュレーター）を
先に全てpages.dev / workers.devへ移行する（手順2〜4）。
2. IDE本体はこの段階ではpages.devへ移さず、
`aokpc.github.io/code-static/` に戻す。staticode.f5.si
カスタムドメインを外す（`public/CNAME` 削除＋GitHub Pages
カスタムドメイン解除）。IDE本体のpages.dev移行（手順1）は
後段として残し、実施時期は改めて決める。
3. この形では「旧版凍結」とIDE本体のgithub.io復帰が統合
される。github.io側は凍結した旧版ではなく現行版の配信先
であり、mainの更新は従来どおりActionsで反映される。
タグ `legacy-2026-12` / gh-pages固定配信の準備は、IDE本体を
pages.devへ移す後段で改めて使う。
4. 周辺サービスのallowedParentsには `https://aokpc.github.io`
が追加済み（preview-host c2ac625、avr-circuit-emu
458f963）で、github.ioのIDEからそのまま使える。
`https://staticode.f5.si` は移行期間中は残し、IDEが
github.ioへ戻り動作確認が済んだ時点で外す。
5. IDE側既定値（preview.hostUrl、apt.mirrorUrl、
emulatorUrl）の切り替えは、新URL確定（Pagesプロジェクト名・
workers.dev有効化）＋フィルタ通過確認後に一括commitで行う。
未確定URLへの切り替えはしない。切り替え箇所一覧は
下記「コード側準備の実施状況」のとおり。
6. `public/CNAME` 削除のタイミングは、周辺移行完了＋
既定値切り替え＋github.ioでの動作確認の後とする。
先に消すと、staticode.f5.siで使っている現行利用者の
オリジンが即座に変わりIndexedDBデータへアクセスできなく
なるうえ、既定値が旧サブドメインを指したままになる。
逆に周辺移行後に消せば、github.ioのIDEは新周辺サービスを
既定で使い、staticode側データのバックアップ案内期間も
確保できる。削除自体はユーザーのアカウント側作業
（Pagesカスタムドメイン解除）とセットで実施する。

### github.io復帰の実施（2026-12-16）

周辺移行（手順3・4・5）とIDE既定値切り替え（606ed8a）が
完了し、本番staticode.f5.siでプレビュー配信
（code-static-prev-host.pages.dev）、エミュレーター実行＋
シリアル中継（avr-circuit-emu.pages.dev）、apt install
（workers.dev経由。VMブラウザegressがworkers.devへ空応答に
なるため実応答をNode経由で中継して確認）を確認した上で、
`public/CNAME` を削除してIDE本体を
`aokpc.github.io/code-static/` 配信へ戻した。
staticode.f5.siゾーンは廃止せず保持し、新環境への
リダイレクト用に使う（下記「staticode.f5.siドメイン
保持・リダイレクト」決定）。前段Workerルート削除と
allowedParentsからのstaticode.f5.si除去は実施済み
（後述）。

2026-12-16にユーザーがGitHub Pages設定のカスタムドメイン
（staticode.f5.si）を解除し、github.io移行が完了した。
実測確認: `https://aokpc.github.io/code-static/` は
リダイレクトなしで200配信。ヘッドレスChrome＋実CDNで
github.ioオリジンからIDE起動・crossOriginIsolated成立・
既定値3件（preview.hostUrl / emulatorUrl / apt.mirrorUrlの
新URL）を確認し、プレビュー配信
（code-static-prev-host.pages.devで「Hello, preview!」表示）、
エミュレーター実行＋シリアル中継（avr-circuit-emu.pages.dev、
LED ON受信）、apt install hello（workers.dev実応答を
Node経由で中継。VMブラウザからworkers.devへ直接到達できない
既知事情による）がgithub.ioオリジンで動くことを確認した。
pageerrorなし。なおVMのヘッドレスChromeではSWスクリプト
取得にignoreHTTPSErrorsが効かずSSLエラーになるため、QAでは
`--ignore-certificate-errors` 起動引数も併用する。

移行後タスクとして残るもの: domains.md作成、
Google Drive連携。staticode.f5.siから新環境への
リダイレクト設定は完了済み（下記決定）。

2026-12-16にユーザーが前段Worker（preview-host-headers、
avr-circuit-emu、apt-proxy）を削除した。これに伴い
プレビューホストのconfig.js allowedParentsから
https://staticode.f5.si を除去した（preview-host 9555320）。
デプロイ後の実測確認: code-static-prev-host.pages.dev/config.js
のallowedParentsは aokpc.github.io / code-static.pages.dev /
localhost:5173 / 127.0.0.1:5173 のみで、staticode.f5.siは無い。
エミュレーター（avr-circuit-emu）はリポジトリ凍結指示のため
config.jsを変更していない。IDE本体側のstaticode.f5.si参照は
DESIGN.mdの経緯記録を除き、既定値・案内文には残っていない。
ドメインは保持し、ゾーン廃止（DNSレコード削除、
DDNS NowのNS委任解除）は行わない決定となった
（下記決定）。preview-hostのCNAME・wrangler.toml
ルート定義は実害のない残置物として残る。

### プロジェクト名と実施順序（決定 2026-12-16）

プロジェクト名はcode-static系で確定する。当初候補（プレビュー `code-static-prev`、エミュレーター `code-static-emu`）とは異なり、実際に作成されたプロジェクト名はプレビュー `code-static-prev-host`、エミュレーター `avr-circuit-emu` である（2026-12-16実測確認）。旧Workerは移行完了まで必要なため削除しない。

| コンポーネント | プロジェクト名 | URL |
| --- | --- | --- |
| IDE本体（後段） | `code-static` | `https://code-static.pages.dev/` |
| プレビュー | `code-static-prev-host` | `https://code-static-prev-host.pages.dev/` |
| エミュレーター | `avr-circuit-emu` | `https://avr-circuit-emu.pages.dev/` |
| aptプロキシ | `code-static-apt-cors`（Worker） | `https://code-static-apt-cors.aokpcgithub.workers.dev/` |

実施順序はユーザーの決定で 1,3,4,5,2 とする。

1. フィルタ通過確認（下記手順0。2026-12-16実施済み・OK）
3. プレビューPages作成（実施済み。`code-static-prev-host.pages.dev` 200・CORP/COEP・config.js no-cache・allowedParentsにstaticode.f5.siとaokpc.github.ioを実測確認）
4. エミュレーターPages作成（実施済み。`avr-circuit-emu.pages.dev` 200・CORP/COEP/no-cache・allowedParents同上を実測確認）
5. apt Worker有効化（実施済み。
`code-static-apt-cors.aokpcgithub.workers.dev` で
Packages.gz 200・ACAO/CORP・allowlist外403を実測確認）
2. IDE本体Pages（後段。周辺移行とgithub.io復帰の後）

既定値切り替え先URLは確定値として以下に固定する。

- `code-static.preview.hostUrl`:
`https://code-static-prev-host.pages.dev/`
- `code-static.arduino.emulatorUrl`:
`https://avr-circuit-emu.pages.dev/`
- `code-static.apt.mirrorUrl`:
`https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`

切り替え自体は、Pagesプロジェクト作成とフィルタ通過確認が
済んだ後に一括commitで実施する（2026-12-16実施）。
フィルタ通過確認は2026-12-16にユーザーが学校端末で実施し
OK（pages.dev / workers.devともブロックされない）だったため、
既定値切り替えの前提条件は満たされた。切り替え自体は
プレビュー/エミュレーターPages作成・配信確認後に一括実施した。
pages.devのプロジェクト名は全アカウントで一意のため、
希望名が取得できない場合は、作成時に代替名をユーザーへ
確認してから決める（勝手に別名で作らない）。

### 手順0: フィルタ通過確認（移行前、2026-12-16実施済み・OK）

2026-12-16にユーザーが学校端末で確認し、pages.dev /
workers.devともブロックされないことを確認した。

1. 空のPagesプロジェクトと空のWorkerを1つずつ作り、
pages.dev / workers.dev のURLを用意する。
2. 学校端末・学校ネットワークで両URLを開き、ブロック画面に
ならないか確認する。ブロック時はカテゴリ名を控える。
3. 通らない場合は、管理者にカテゴリ照会とホワイトリスト申請を
行う。申請時はURL一覧（IDE・プレビュー・apt・エミュレーター）
と用途（プログラミング学習）を添える。
4. CDN（jsDelivr、unpkg、registry.npmjs.org、PyPI、
files.pythonhosted.org、Open VSX、y-webrtc公開シグナリング、
cors.isomorphic-git.org等）も実行時に必要になるため、
可能ならこれらも学校端末で確認する。IDE本体が通っても
CDNがブロックされればツールチェーンは動かない。

### 手順1（後段）: IDE本体をCloudflare Pagesへ

順序変更により後段。周辺移行とgithub.io復帰が済んだ後、
改めて実施時期を決める。以下はその際の手順として残す。

1. ダッシュボード Workers & Pages → Create → Pages →
Connect to Git で `aokpc/code-static` を接続する。
2. ビルド設定: Production branch `main`、Build command
`npm run typecheck && npm run build`（現行GitHub Actionsと
同じく型エラーで止める）、Build output directory `dist`、
Root directory `/`。Nodeバージョンは環境変数
`NODE_VERSION=24` 等で固定する（現行ActionsはNode 24）。
3. サブモジュール（apt-proxy-worker、preview-host）は
IDEビルドに不要（src/publicから参照しない）ため、
取得されなくても問題ない。取得される場合も無害。
4. `public/CNAME`（staticode.f5.si）はPagesでは無視されるが、
GitHub Pages併存中は残置する。完全移行後に削除する。
5. COOP/COEP: Pagesは `_headers` ファイルで静的ヘッダを設定
できるが、現行のcoi-serviceworker方式をそのまま使うのが
安全である。理由: SWはChromium/Firefoxに
`COEP: credentialless`、WebKitに `COEP: require-corp` と
ブラウザ別に出し分けており、静的 `_headers` の単一値では
再現できない。`require-corp` 固定にするとCORP無しの
クロスオリジン資源（拡張機能アイコン等）がChromiumでも
ブロックされ、`credentialless` 固定にするとSafariで
cross-origin isolationが成立せずclangd・対話stdinが壊れる。
したがって `_headers` にCOOP/COEPは書かず、SW方式を維持する。
`_headers` を使うなら `Cache-Control: no-cache` を
`/` と `/coi-serviceworker.js` に付ける用途に限る
（現行SWの自己修復・更新検知と競合しない範囲）。
6. Pagesの制限確認: 1ファイル25MiB上限に対し現行distの
最大ファイルは約8MBで問題ない。ファイル数上限
（無料プラン20,000）も現行dist規模では問題ない見込みだが、
初回デプロイ時に確認する。
7. デプロイ後、`https://<ide-project>.pages.dev/` で起動、
crossOriginIsolated、clang/Python/Node実行、プレビュー、
aptを一通り確認する（プレビュー・aptは手順2・3の
既定値変更前でも設定で上書きして先行確認できる）。

### 手順2: プレビューを別Pagesプロジェクトへ

1. `aokpc/code-static-prev-host` をPagesプロジェクトとして
Connect to Gitする。ビルドなし（静的ファイルのみ）、
Build output directoryは `/`（リポジトリルート）。
2. ヘッダ: 現行は前段Worker（preview-host/worker.js）が
全応答に `Cross-Origin-Resource-Policy: cross-origin` と
`Cross-Origin-Embedder-Policy: require-corp`、HTML/JSに
`Cache-Control: no-cache` を付けている。Pagesでは
`_headers` で静的ファイル分を代替する。

```
/*
Cross-Origin-Resource-Policy: cross-origin
Cross-Origin-Embedder-Policy: require-corp
/*.html
Cache-Control: no-cache
/*.js
Cache-Control: no-cache
```

プレビューSWが合成する `/preview/<id>/...` 応答は
`_headers` の対象外だが、sw.js自身がCOEP/CORPを付けて
いるため問題ない。controller文書（index.html）と
sw.js自体の応答にCORP/COEPが付くことが必須条件で、
`_headers` はそれを満たす。
3. `preview-host/config.js` の `allowedParents` に
`https://<ide-project>.pages.dev` を追加する
（staticode.f5.siは除去済み。旧版用に
`https://aokpc.github.io` は残す）。
4. preview-hostの `CNAME`（swprev.staticode.f5.si）は
残置物であり実害はない。前段Worker
（preview-host-headers）は削除済み。swprevの
リダイレクトは設定しない（下記決定）。
5. IDE既定値 `code-static.preview.hostUrl` の既定を
`https://<preview-project>.pages.dev/` に変更する
（変更箇所: src/preview/preview-server.ts の
hostUrlSetting既定値と、src/core/builtin-extensions.ts の
設定定義default）。設定で上書きしている既存ユーザーは
その値が優先される。

### 手順3: aptプロキシをworkers.dev URLへ

1. 既存Worker（code-static-apt-cors、Git連携デプロイ済み）の
workers.dev URLをダッシュボードで確認する。
apt-proxy-worker/wrangler.toml は `workers_dev = true`
のため、workers.devルートは有効なはずだが、ダッシュボード
側で無効化されていないか確認する。無効なら
Workers & Pages → 対象Worker → 設定 → ドメインとルートで
workers.devを有効化する。
2. `curl https://<worker>.<account-subdomain>.workers.dev/deb.debian.org/debian/dists/stable/main/binary-amd64/Packages.gz`
等で200と `Access-Control-Allow-Origin: *`、
`Cross-Origin-Resource-Policy: cross-origin` を確認する。
3. IDE既定値 `code-static.apt.mirrorUrl` の既定を
`https://<worker>.<account-subdomain>.workers.dev/deb.debian.org/debian`
に変更する（変更箇所: src/core/builtin-extensions.ts の
設定定義defaultと取得時フォールバック）。
4. カスタムドメイン apt-proxy.staticode.f5.si の
リダイレクトは設定しない（下記決定）。

### 手順4: エミュレーター（avr-circuit-emu）のPages化

1. `aokpc/avr-circuit-emu` をPagesプロジェクトとして
Connect to Gitする。Build commandは
`npm run fetch-circuitjs && npm run build` とし、
出力ディレクトリは `dist`、環境変数 `NODE_VERSION=24`
とする。`npm run build` のみでは
`circuitjs-dist/circuitjs.html` 不足で失敗することを
2026-12-16に実測確認済み。ビルド時に外部取得が
必要な点は現行Actionsと同じ。
2. IDE側iframe埋め込みのため、エミュレーター応答にも
`Cross-Origin-Resource-Policy: cross-origin` と
`Cross-Origin-Embedder-Policy: require-corp` が必要
（Safari require-corp前提）。`_headers` で付ける。
3. エミュレーター側の許可オリジン（postMessage受け付け）に
`https://<ide-project>.pages.dev` を追加し、
本番設定からlocalhostを外す。
`https://staticode.f5.si` はリダイレクト元であり
許可オリジンには入れない。旧版用に
`https://aokpc.github.io` は残す。
4. IDE側のエミュレーターURL設定既定を
`https://<emu-project>.pages.dev/` にする
（統合実装時の設定キーに合わせる）。

### データ移行の注意

- オリジンが変わるため、IndexedDBの内容は一切引き継がれない:
ワークスペース（/home）、VSCode設定・キーバインド、
インストール済み拡張、gitトークン（code-static-secrets）、
フォルダハンドル、Arduinoライブラリ、site-packages、
node_modules、rootfs。旧オリジンのデータは消えずに残るが、
新オリジンからは見えない。
- 移行前バックアップ手段:
- ワークスペースをgit pushしておく（最も確実）。
- フォルダアップロードの逆操作に相当するzip書き出しが
ある場合はそれを使う。無ければ `/mnt` 実フォルダへ
コピーするか、git cloneで復元する。
- 設定はsettings.jsonをコピーして新オリジンで貼り直す。
- gitトークンは新オリジンで再設定する（移行対象にしない）。
- 学校端末のように端末ごとに初回起動になる環境では、
`?initgitrepo=` 等の初回clone導線と組み合わせると
ワークスペース復元が楽になる。

### 旧URLとの併存・切り戻し

- 併存は移行期間限定: GitHub Pages（staticode / swprev）とPages
（pages.dev）は同一リポジトリから並行デプロイできる。
移行完了後はstaticode.f5.siゾーンを保持したまま
新環境へのリダイレクト専用とし（下記決定）、
恒常的な二重運用はしない。
既定値（preview.hostUrl、apt.mirrorUrl、allowedParents）は
両オリジンを許可する形にしておけば、どちらのURLから
開いても動く。ただしデータはオリジンごとに別々であり、
併存は「どちらでも開ける」だけで同期はされない。
- 切り替え順序: 手順0確認 → Pages/Worker用意 →
allowedParents追加 → IDE既定値変更 → 実機確認 →
旧URL案内停止。既定値変更はコード変更のため、
GitHub Pages側にも同時に反映される点に注意
（旧URLで開いてもプレビュー/aptは新URLを指す。
新URLがフィルタで通らない環境では旧URL利用者も
影響を受けるため、既定値変更は実機確認後に行う）。
- 切り戻し: ドメインとゾーンを保持するため、
リダイレクトを外してDNS・配信を戻せば旧構成へ
戻す余地は残る。ただし前段Workerは削除済みであり、
旧構成の復元にはその再作成が必要になる。

### 旧版凍結（決定 2026-12-16）

- 移行後、GitHub Pagesには旧版（SABなしでも劣化動作で
使える版）を凍結して残す。配信先は
`aokpc.github.io/code-static/` のみとし、
`staticode.f5.si` は旧版に残さない。
- 旧版は移行時点の版をタグ等で凍結し、mainの更新に
引きずられない配信形態にする（gh-pagesブランチ等への
固定配信）。機能追加は行わず、重大な不具合修正のみが
前提。両版の並行保守はしない。
- SABなし時の現状の劣化動作: clangdは起動不可＋理由表示、
対話的stdinはEOF＋警告（パイプ入力は可）、
Python/clang/ELF/Node等の実行系自体は動作する。
旧版でcoi-serviceworkerを外して分離なし配信にするかは、
凍結前にSABなし条件で動作確認して決める未決事項。
- 旧版の既定値（プレビューホスト、aptプロキシ、
エミュレーターURL）は移行後の新ドメインを指す形にし、
旧版からでも周辺サービスを使えるようにする。
そのため周辺サービス側の許可オリジン
（preview-host allowed origins、エミュレーター
allowedParents）に `aokpc.github.io` を残す必要がある。
- オリジンが変わるため、IndexedDBデータは旧版・新版間で
引き継がれない（上記「データ移行の注意」のとおり）。
- 旧版への新版案内表示は実装済み（2026-12-16、
`src/core/legacy-origin.ts`）: 起動時にオリジンが
`https://aokpc.github.io` なら旧バージョン警告＋
`https://code-static.pages.dev/` へのリンク付き非モーダル通知を
出す。逆に `https://code-static.pages.dev` でSAB未対応
（既存の共有メモリ実測プローブで判定）の場合は、clangd・
対話stdin等の制限と `https://aokpc.github.io/code-static/`
への案内通知を出す。

### staticode.f5.siドメイン保持・リダイレクト（決定 2026-12-16）

当初の「凍結・廃止」決定を置き換える。ユーザーの指示
「ドメインは保持し、リダイレクトさせる」による。

- `staticode.f5.si` ドメインは保持し、Cloudflareゾーンの
廃止はしない。DDNS Now側のNS委任も維持する。
- リダイレクト設定は本体 `staticode.f5.si` のみでよい
（ユーザー決定 2026-12-16）。サブドメイン
（`swprev` / `circuit` / `apt-proxy`）には設定しない。
対応は本体 `staticode.f5.si` →
`https://code-static.pages.dev/` のみ。
- 設定完了・実測済み（2026-12-16）:
`https://staticode.f5.si/` → 301 →
`https://code-static.pages.dev/`。クエリも保持される
（`?initgitrepo=test` で確認）。
- 前段Worker（preview-host-headers、avr-circuit-emu、
apt-proxy）は削除済みで、allowedParentsからも
staticode.f5.siは除去済み。リダイレクトは
Cloudflare側のアカウント設定で行われている。
- 旧版は `aokpc.github.io/code-static/` のみとし、
staticode.f5.siには旧版を置かない（上記「旧版凍結」）。
staticode.f5.siオリジンのIndexedDBデータは
リダイレクト後はアクセスできなくなるため、必要な
データはgit push等のバックアップを済ませること
（上記「データ移行の注意」）。
- preview-hostの `CNAME`・wrangler.tomlルート定義等の
残置物は実害がなく、撤去は任意とする。

### 未検証要素

- pages.dev / workers.dev が対象校のフィルタを通るか
（実機・管理者確認が前提。通る保証はない）。
- CDN群（jsDelivr、unpkg、npm registry、PyPI、Open VSX、
シグナリング等）が学校ネットワークで通るか。
- Cloudflare Pagesビルドで本リポジトリ（dist約52MB、
最大ファイル約8MB）が制限内に収まるか、ビルド時間。
- `_headers` によるプレビュー静的ヘッダ代替で、
Safari require-corp埋め込みが現行Worker方式と
同等に動くか。
- coi-serviceworker方式がPages配信（キャッシュ挙動の違い）
でも自己修復・更新検知を含め現行同等に動くか。
- PagesのプレビューURL（`<hash>.<project>.pages.dev`）が
生成されるため、プレビューデプロイURLの扱い
（allowedParentsに含めない＝同期不可、でよいか）。

### コード側準備の実施状況（2026-12-16再開）

アカウント側作業（Pagesプロジェクト作成等）の前にできる
コード側準備は実施済み。いずれも現行配信（GitHub Pages＋
前段Worker）に影響しない形（`_headers` はGitHub Pagesで
無視、許可オリジン追加のみ）で、既定値の切り替えは
プロジェクト名確定＋フィルタ通過確認後に別途行う。

- IDE本体: `public/_headers` 追加（Cache-Control: no-cache
のみ、COOP/COEPは書かない。手順1-5のとおり）。
dist実測: 225ファイル、最大ファイル約14MB
（esbuild wasm）でPages制限（1ファイル25MiB、
20,000ファイル）内。
- プレビュー: preview-host直下に `_headers` 追加
（CORP/COEP＋HTML/JS no-cache、手順2-2のとおり）。
config.js allowedParentsに旧版用
`https://aokpc.github.io` 追加。IDE pages.devオリジンは
プロジェクト名確定後に追加する（追加箇所はconfig.js
コメントとpreview-host READMEに明記）。
- エミュレーター: avr-circuit-emu直下に `_headers` 追加し
buildでdistへコピー（CORP/COEP＋no-cache）。
config.js allowedParentsに旧版用
`https://aokpc.github.io` 追加。IDE pages.devオリジンは
確定後に追加する。
- 既定値の切り替え箇所（2026-12-16一括変更済み）:
`code-static.preview.hostUrl`（src/preview/preview-server.ts
取得時既定とsrc/core/builtin-extensions.ts設定default）、
`code-static.apt.mirrorUrl`（builtin-extensions.ts設定
default・取得時フォールバック、src/deb/deb.ts初期値、
i18n案内文ja/en）、`code-static.arduino.emulatorUrl`
（builtin-extensions.ts設定default、
src/arduino/arduino.ts DEFAULT_EMULATOR_URL、i18n説明ja/en）。
- aptプロキシのworkers.dev URLは確定済み（2026-12-16）:
`https://code-static-apt-cors.aokpcgithub.workers.dev`
（Worker名 `code-static-apt-cors`、workers.devサブドメインは
`211601aok` から `aokpcgithub` へ変更済み・ユーザー実施）。
実測確認済み: Packages.gz 200、`Access-Control-Allow-Origin: *`、
`Cross-Origin-Resource-Policy: cross-origin`、
`Cache-Control: max-age=300`、allowlist外（example.com）は403。
`code-static.apt.mirrorUrl` 既定値の切り替え先は
`https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian`。
切り替えタイミング: apt単体はURL確定・実測済みのため技術的には
先行切り替え可能。ただし既定値変更は現行staticode.f5.si利用者にも
即反映され、workers.devが学校フィルタを通るか未確認の間は、
通らない環境でapt自動取得が壊れる。したがって手順どおり
フィルタ通過確認（手順0）後に、プレビュー・エミュレーター既定値と
合わせて一括切り替えするのが安全。フィルタ確認が済めば、
周辺移行の完了を待たずaptだけ先行してもよい。
- 旧版凍結の準備: タグ候補 `legacy-2026-12`（移行時点の
mainへ打つ）、配信は `gh-pages` ブランチへ凍結ビルドを
固定pushしGitHub PagesのSourceをそのブランチへ切り替える
形を想定（mainのActionsデプロイとは分離）。凍結前確認:
SABなし条件（crossOriginIsolated=false）で起動・
clang/Python/Node実行・対話stdin劣化表示・clangd不可表示・
プレビュー（新ドメイン既定）・apt（workers.dev既定）・
エミュレーター埋め込み（allowedParentsのaokpc.github.io）
を確認し、coi-serviceworkerを外すか決める。

## Arduinoエミュレーター連携（avr-circuit-emu）

- 構成: 回路シミュレーションは別リポジトリ avr-circuit-emu
（aokpc/avr-circuit-emu、CircuitJS1 GPL-2.0 + avr8js MIT）に閉じ、
IDE側はiframe + postMessageプロトコルv1で指示するだけにする
（GPLコードをIDEへリンクしない）。コマンド
`code-static.arduino.emulate`「エミュレーターで実行」
（Arduinoビュー項目、シェル `arduino emulate [sketch.ino]` も同じ）。
- 投入物: コンパイル済み.hex（loadHex、run付き）と、スケッチ
同フォルダの回路データ。`diagram.json`（Wokwi形式の部品図、
loadDiagram）優先、次に `circuit.txt`（CircuitJS1回路テキスト、
loadCircuit）、無ければエミュレーター既定回路（pin13→220Ω→LED）。
diagram.jsonがJSONとして壊れている場合はログに出して次へ落とす。
ready前に投入が要求された場合は保留してreadyで送る。
- 部品UIの配置判断: avr-circuit-emu側に置く。LCD（HD44780の
Eラッチ）やサーボ（PWMパルス幅）はサイクル精度のピンエッジ検出が
必要で、IDE側ではpostMessage越しのピン状態ストリームで
取りこぼす。AVR実行と同じ側なら直接受けられる。GPL面でも、
CircuitJS1（GPL-2.0）はエミュレーター側に閉じており、
@wokwi/elements（MIT）をそちらへ入れてもIDEへ波及しない。
対応部品はUno/Nanoボード・LED（PWMデューティ平均）・
プッシュボタン・ポテンショメータ（ADC）・LCD1602
（HD44780パラレル4/8ビット、I2C未対応）・サーボ・抵抗
（導通近似）。未対応部品は警告付きプレースホルダ。
- パネル（src/arduino/arduino-emulator-ui.ts）: Webview内に
エミュレーターiframe＋実行/停止/リセット/再コンパイル投入/
モニタ/プロッタ導線。実行ボタン系とシリアル表示はIDE持ちとし、
iframe URLへ `?ui=circuit` を付けてエミュレーター側は回路編集UI
（CircuitJS1＋部品ペイン）のみ表示させる（ツールバー・シリアル欄の
重複を避ける。設定URLの既存クエリは保持しuiだけ上書き）。
Webview文書のオリジンはIDEと同一
（webviewIframeAlternateDomainsがIDEオリジンを指す）ため、
エミュレーター側allowedParents（https://staticode.f5.si、
https://aokpc.github.io）判定を
通る。中継スクリプトはオリジンと送信元windowの両方を検証する。
- URL設定 `code-static.arduino.emulatorUrl`
（既定 `https://avr-circuit-emu.pages.dev/`）。https必須
（localhostのみhttp可）、認証情報付きURLは拒否。
ローカル検証はエミュレーター側 `npm run serve`（localhost許可
config＋本番相当ヘッダを返す）へ向ける。
- diagram.jsonエディター（src/arduino/diagram-editor.ts、Arduino
拡張配下のカスタムエディタ `code-static.diagramEditor`、
filenamePattern `diagram.json` 既定）: 部品追加・削除・ドラッグ
移動、ピン2クリックで接続追加、配線クリック選択・削除・色編集、
属性編集。CustomTextEditorとしてTextDocumentへWorkspaceEditで
反映し、保存/dirty/undoはVSCode標準。パース済みオブジェクトを
直接書き換えるため未知フィールド・未対応部品・接続の色/経路は
保持される。部品表示は@wokwi/elements 1.9.2（MIT、bundle.min.js
約446KB）の画像: 当初は自前描画（HTML+SVG）だったが、ユーザー指示で
画像表示へ変更した。エディターを開いた時にホスト側がCDN
（jsDelivr、バージョン固定）から遅延取得し、SHA-256照合後に
webviewへ渡してインラインスクリプトとして実行する（blob URL
スクリプトはSafari・COEP require-corp下のWebviewで読み込めない
報告があり回避。取得・実行失敗時は理由をログ/通知へ出す。
使わないユーザーには
ダウンロードさせない。SWツールチェーンキャッシュ対象のため2回目
以降はオフラインでも取得できる）。取得失敗時は自前描画へ
フォールバックする。部品サイズとピン座標は@wokwi/elementsの
pinInfo実測値に合わせた単一定義（CATALOG）から使い、画像とピンが
ずれないようにする（旧カタログのGND/SDA/SCL/VO等の別名も保持）。
属性（LED色・ラベル、ボタン色・ラベル、ポテンショメータ値、抵抗値、
サーボhorn、LCD色・背景）は画像へ反映する。ピンラベルは接続済み/
選択中のピンのみ表示する（ボード全ピンの常時表示は重なるため）。
対応部品はエミュレーター側parts.jsと同じ範囲
（Uno/Nano、LED、ボタン、ポテンショメータ、LCD1602、サーボ、
抵抗）。未対応部品は警告表示で保持し、接続ピン名からピンを
生成する。背景はテーマによらず白色固定（前景色も白背景前提）。
部品配置が表示範囲を超える場合は全体が収まるよう縮小表示し
（収まる場合は等倍、ドラッグ中は縮小率固定・終了後に再フィット、
表示範囲変化でも再フィット）、部品追加の初期座標は現在の表示
範囲内の空きに置く。Webviewフォーカス時のCmd+S/Ctrl+Sは
webview側で拾ってホストへ保存を依頼する（編集適用と保存は
キューで順序保証）。編集結果は保存すればそのまま「エミュレーターで実行」
のdiagram.json優先投入に使われる。検証: ヘッドレスChrome＋
実CDNで開く→サーボ追加→uno:9接続→ドラッグ移動→色属性変更→
保存→JSON反映（未知フィールド・未対応部品・経路保持）→再オープン
保持、blinkサンプル編集後エミュレーター実行でコンパイル・
パネル実行中表示（localhostオリジンは本番エミュレーターの
allowedParents外のためシリアル中継は本番オリジンでの既存検証に
依る）、pageerrorなし。Safari実機は確認完了（ユーザー報告
2026-12-16）。
- シリアル中継: エミュレーターのserialOutputを共有シリアル
リスナへ流し、既存モニタ／プロッタ／シェルモニタで表示する。
入力は物理ポート優先、未接続時はエミュレーターへ送る。
モニタ／プロッタのステータスはエミュレーター接続中を表示し、
切断ボタンはエミュレーター停止になる。シェル
`arduino monitor` もエミュレーター実行中はWebSerial無しで使える。
- Safari（COEP require-corp）対策: エミュレーター配信側の
CORP: cross-origin / COEP: require-corpヘッダで読み込む
（preview-hostと同じ前段Cloudflare Worker方式。DNS・Worker
デプロイ・Pagesカスタムドメインは実施済みで、
circuit.staticode.f5.siでヘッダ付与を確認）。
iframeへcredentialless属性は付けない: credentialless iframeは
一時オリジンになり、相手オリジンを指定したpostMessage
（ready通知・コマンドとも）が配送されず「エミュレーター
起動待ち…」で止まる（2026-12-16実測で原因特定・修正）。
readyが30秒届かなければiframeを1回再読み込みし、それでも
駄目ならエラー表示する。エミュレーター本番configは
localhostを許可しない。Safari実機は、後段のIDE内蔵化後に
エミュレーター等の表示確認済み（2026-12-16、ユーザー報告）。
- 検証: エミュレーター単体（require-corp親ページから
iframe+postMessage往復: ready、Blinkシリアル中継、pin13
high/low点滅、回路差し替え、stop/reset/run、exportCircuit）と、
実パネルHTMLを使った中継シミュレーション（親COEP
require-corp → Webview同一オリジン → emu別オリジン、
credentialless、停止ボタンcontrol中継）＋Workerハンドラ単体
（ヘッダ/404/304/中継Location書き戻し）をヘッドレスChromeで
確認。IDEビルド・i18n検査（798キー）・型検査（自担当範囲）通過。
部品UIはモデル単体（ボタン/ポテンショメータ駆動、LED
PWMデューティ、サーボパルス幅、LCD 4/8ビット表示）と、
diagram.json読み込み→ボタン押下でLED点灯・ポテンショメータ
ADC変化・サーボ角度・LCD表示のブラウザ統合（部品要素は
同一APIのスタブ、実バンドルはCIのnpm installで同梱）を
ヘッドレスChromeで確認。
未検証: 実ワークベンチ上でのコマンド実行（コンパイル→投入の
通し）、本番ドメイン配信（アカウント側操作待ち）、
@wokwi/elements実バンドルでの表示・操作。Safari実機は後段の
IDE内蔵化後に表示確認済み（2026-12-16、ユーザー報告）。

### 方針転換: CircuitJS1廃止・エミュレーターIDE内蔵【2026-12-16】

ユーザー指示によりCircuitJS1の利用をやめ、avr-circuit-emu
リポジトリ（GitHub）は凍結した（今後変更を入れない。未commit
変更が残っていても触らない）。エミュレーターはIDE本体へ組み込み、
表示は部品ビュー＋配線表示のみ、配線は接続先ピンのH/L
（PWMは平均レベル）に応じて光る。

- 構成: 実行核 `src/arduino/emulator-core.ts`（Intel HEX、
  avr8js実行、部品モデルDiagramModel/HD44780）と表示
  `src/arduino/emulator-view.ts`（部品ビュー＋配線発光、
  ボタン／ポテンショメータ入力）。部品表示はdiagram.json
  エディターと同じ@wokwi/elements画像（遅延取得＋SHA-256照合、
  失敗時は自前描画フォールバック）で、部品カタログと取得処理は
  `src/arduino/part-catalog.ts` で共有する。状態反映
  （LED点灯・サーボ角度・LCD表示・ボタン・ポテンショメータ）と
  配線発光は画像表示でも維持する。部品モデルは凍結側の自前実装
  （parts.js/hex.js/avr.js）をTypeScriptへ移したもので、
  CircuitJS1由来コードは含まない。対応部品・入力駆動・
  サーボ/LCD/LEDデューティのモデルは従来通り
- avr8js 0.21.1（MIT）は「エミュレーターで実行」時に
  jsDelivr +esmバンドルを遅延取得し、SHA-256照合後に元URLを
  importする（blob importはSafari・require-corp下Workerで
  読み込めない報告があり回避。jsDelivr応答はACAO:* /
  CORP: cross-origin実測済み。生成物のため
  jsDelivr再生成でハッシュが変わったら更新が必要）。
  SWツールチェーンキャッシュ対象にも追加した
- 実行は専用Worker（src/workers/emulator.worker.ts）で回す
  （メインスレッドではIDE側処理と競合して実時間比が大きく
  落ちたため）。16ms間隔で進め、壁時計予算を超えた分は捨てる。
  avr8jsの実効速度は実時間の約半分程度（Node実測16Mサイクル
  約2.0秒）のため、delay等は実時間より遅く進む
- 投入物: diagram.json優先、無ければ既定図
  （pin13→抵抗→LED）。circuit.txtは廃止し、あればログへ
  その旨を出して既定図で続行する。設定
  `code-static.arduino.emulatorUrl` は廃止（既存設定は無視）。
  コマンドIDは維持。シリアル中継は従来通り共有リスナ経由
- 旧パネル実装 `src/arduino/arduino-emulator-ui.ts` は未参照
  （外部iframe埋め込み方式。未commit変更はready待ち回避の
  hello再送のみ）だったため、内蔵化後に削除した
- avr-circuit-emu.pages.dev等の旧配信は凍結リポジトリ側の
  残置物で、IDEからは参照しない。allowedParents等の整理は
  staticode.f5.siゾーン廃止と合わせて別途判断する
- Safari実機確認（2026-12-16、ユーザー報告）: Safariで
  Arduinoエミュレーター等も正しく表示された。diagram.json
  エディター／エミュレーターがSafariで読み込まれない問題は
  解消として扱う
- LCD1602画像表示はヘッドレスChrome＋実CDNで確認済み
  （2026-12-16）。HD44780を4bit接続で直接駆動するスケッチで
  wokwi-lcd1602要素の表示、文字反映（2行）、バックライトを
  確認した。LiquidCrystalライブラリ自体は同梱外で、
  ライブラリマネージャーからのインストールが必要

## 復旧ページ recovery.html【2026-12-15】

- `public/recovery.html` 単体（インラインCSS/JS、IDEバンドル非依存）で、
  同一オリジンのストレージを項目ごとに消去できる。項目:
  ホーム/ワークスペース（browser-ide-home）、旧ワークスペース
  （code-static-workspace）、設定・ユーザーデータ
  （vscode-userdata-store）、ログ（vscode-logs-store）、拡張機能
  （code-static-extensions / code-static-gallery-backup）、gitトークン
  （code-static-secrets）、フォルダハンドル（code-static）、Arduino
  キャッシュ（code-static-arduino-cache / Cache code-static-arduino-index）、
  Cache Storage全て、Service Worker登録解除、localStorage/sessionStorage。
  既知リスト外のIndexedDBも `indexedDB.databases()` で検出して項目化する。
  全消去ボタンあり。各消去は確認ダイアログ付きで結果を表示する。
- SWのfetchハンドラは recovery.html を素通しする（respondWithしない）。
  SW/キャッシュが壊れた状態でも開け、navigate() の index.html
  キャッシュ汚染も防ぐ。オフラインでは開けない（プリキャッシュ対象外）。
- 存在・サイズ目安は databases() が使えるブラウザでのみ表示
  （開いて確認すると空DBが作られるため）。サイズはレコード走査の概算で
  上限付き。削除が他タブ使用中でブロックされた場合はその旨を表示する。
- 導線: コマンド「code-static: 復旧ページを開く（ストレージ消去）」
  （code-static.openRecoveryPage）と、起動失敗画面のリンク。
- 別オリジン（プレビューホスト等）のデータは消せない。

## 実行系ファイル収集範囲の設定化（collectRoot）【2026-12-15】

- 設定 `code-static.fs.collectRoot`: `cwd`（既定、従来どおり）/
  `home`（/home/user配下）/ `workspace`（/home/user/workspace配下）。
  作業ディレクトリはcwdのまま、収集範囲だけを広げる。cwdが範囲外
  （/mnt配下等）の場合はcwd配下のみにフォールバックする。
  /workspace表記のcwdは実体パスへ寄せて判定する。
- ツリーのキーは収集ルート相対に統一し、ToolRequest.filesRootで
  ルートをWorkerへ渡す。書き込み時同期・終了時書き戻し・ダイジェスト
  比較もルート基準。収集上限（collectMaxFiles等）は広げた範囲全体に
  適用される。
- homeの場合は .local配下（rootfs / site-packages / Arduino
  ライブラリ等のシステムデータ）を収集・同期・書き戻しの対象から
  外す（別経路で供給されるため二重に集めない）。
- Worker側の相対解決: Python/Nodeは収集ルートの絶対パスへ投入し
  cwdは従来どおり。wasmはpreopenのpath_*をoffset変換し、絶対パス
  （収集ルート配下）も受ける。clangは引数中の相対パスへoffsetを
  前置する（入力・-o・-I等）。ELFはcapabilityパスへoffsetを前置
  するが、ゲストが /project の外へ出る参照（../等）はblink側で
  マウント外として処理され届かない（制約として明記）。
- 検証: typecheck / check-i18n / build成功。ヘッドレスChromeで
  Node実行により、既定値ではcwd外が読めず、home設定では相対
  （../../）・絶対の両方で読め、cwd外への書き込みがZenFSへ
  反映されることを確認。pageerrorなし。
  未検証: Python/clang/ELF/wasmの実CDN経由実行（VM制約）、Safari実機。

## Emscripten互換サイドモジュール出力（clang -shared）【2026-12-15】

`clang -shared foo.c -o foo.so`（clang++も可）をclang Workerで横取りし、
Emscripten互換サイドモジュール（Pyodideの `ctypes.CDLL` で読める
.so形式wasm）を生成する。調査で実測成功した方式の実装。

- YoWASP clang 22.1.6は `-target wasm32-unknown-emscripten` を受け付けるが、
  sysrootはwasi-libcのみでemscripten用ヘッダ・ライブラリは無い。
  clangドライバの `-shared` は直接使えない（emscriptenターゲットでは
  crt/libc不足でリンク失敗、wasip1では `libc.so` 依存が付き
  Pyodide側で解決できない）ため、2段階実行に変換する:
  1. 各ソースを `-target wasm32-unknown-emscripten -fPIC -c` でコンパイル
  2. `wasm-ld --shared --experimental-pic --no-entry --allow-undefined
     --whole-archive --export-all --no-gc-sections` でリンク
     （`-sSIDE_MODULE=1` 相当。export-all既定）
- 自動付与フラグ: `-fwasm-exceptions`（C++例外）、
  `-mllvm -wasm-enable-sjlj`（setjmp）。どちらも無いとPyodide側で
  未定義シンボルになる。ユーザーの `-fno-exceptions` 等は後置される
  ためそちらが優先される。`-Wl,...` / `-L` / `-l` はリンカへ渡し、
  `.o` / `.a` 入力はそのままリンカへ渡す。emscriptenの
  `-sSIDE_MODULE=1` 等の設定は読み捨てる。ユーザー指定の `-target` は
  emscriptenへ差し替える
- ヘッダはwasi流用（`-isystem /usr/include/wasm32-wasip1`、
  `-isystem /usr/include`）。C++は `-nostdinc++ -isystem
  /usr/include/c++/v1` を先に置くinclude順調整が必要（libc++シンボルは
  Pyodide本体側で解決される）
- シェルに `wasm-ld` コマンドも露出する（YoWASP同梱のリンカを直接実行）
- 通常のWASI実行ファイル生成の挙動は変えていない（-shared指定時のみ変換。
  -c / -E / -S 併用時は通常実行）
- 使い方サンプル:

  ```c
  // foo.c
  int add(int a, int b) { return a + b; }
  ```

  ```sh
  clang -shared foo.c -o foo.so
  ```

  ```python
  import ctypes
  lib = ctypes.CDLL("./foo.so")
  print(lib.add(20, 22))  # 42
  ```

- 制約:
  - Pythonと同一メモリ空間で動くため、.so側のバグでPython全体が落ちる
    （subprocess橋渡しのような隔離はない）
  - ヘッダ流用の罠: `extern int errno` は未定義シンボル
    （`__errno_location` 経由が正）、pthread型等のABI差異
  - スレッド（pthread）は未検証。Safariのwasm例外処理は未検証
  - Pyodide更新時はdylink ABI互換の再確認が必要
    （YoWASP clang 22.1.6 × Pyodide 314.0.8 emscripten-5.0.3で実測成功。
    malloc/printf/stdio/C++ STL/CPython拡張モジュールまで動作）

## PDF表示・sh直接実行・chmod管理【2026-12-15】

### vscode-pdfが動かない理由

Open VSXのvscode-pdf（tomoki1207.pdf 1.2.2、実物.vsixで確認）は
`main: ./out/src/extension` のみで `browser` エントリが無い
node-main拡張（extensionKind: ["ui"]）。本体も `require("path")`、
`context.extensionPath`、`resource.fsPath` のファイル監視など
Node/デスクトップ前提の実装。このIDEはWeb拡張のみ許可するため
（ギャラリーwebOnly、vsix.tsのvalidateManifestがnode-mainを拒否）、
インストールしても動かない。mathematic/vscode-pdfもextensionKindが
workspaceで同様に対象外。修正は拡張側にbrowserエントリと
Web対応実装が要るため、こちら側では直せない。

### 内蔵PDFビューア（代替案として採用）

内蔵拡張 code-static.pdf がカスタムエディタ（*.pdf、既定）を提供する。
pdf.js（pdfjs-dist 6.5.438、Apache-2.0）をjsDelivrから遅延取得し、
本体・WorkerともSHA-256照合済みバイト列をblob URLで読み込む
（Workerはクロスオリジン直接指定ができないため）。
描画は拡張ホスト側で行いページ画像（PNG data URL）をWebviewへ送る
（Webview内CDN読み込みのCSP/COEP制約回避）。cmaps/standard_fonts/wasmは
CDNから取得し、SWツールチェーンキャッシュ対象。
ズーム、ファイル変更時の再描画に対応。テキストレイヤー（選択・検索）は
未対応。検証: ヘッドレスChrome＋CDN中継（MITM）で実PDF描画を確認。
実CDN直接取得とSafari実機は未検証。

### sh直接実行とchmod管理

- 権限ビットはZenFSのinodeが保持する（/homeはIndexedDBへ永続化。
  実測: 既定644、chmod 755、再書き込みで保持）。独自メタデータは不要だった
- シェルに `chmod [-R]`（8進数・シンボリック形式 u+x/go-w/a=rx/+x等）、
  `test` / `[`（-e -f -d -x -r -w -s、文字列・数値比較、!、-a/-o）、
  `exec`（スクリプト内では実行して終了）を追加
- `ls -l` は `-rwxr-xr-x 1 user user <size> <日時> <名前>` 形式。
  実行ビットのあるファイルは緑表示
- パス指定の直接実行（./script.sh等）は実行権限を判定する
  （無ければ126、chmod +xの案内付き）。shebangを解釈し
  sh/bashはシェルエンジン、python/node等は対応実行系へ委譲
  （#!/usr/bin/env 形式対応）。shebang無しの.sh/.bashもshで実行。
  名前だけのコマンドは、外部コマンドで解決できなかった場合に
  rootfs/PATH上のshebangスクリプトを探して実行する
- 生成側で実行ビットを付ける: clangのリンク出力（-o/a.out。
  -c/-shared/-E/-Sは対象外）、.deb展開（tarヘッダのmodeを反映。
  従来は捨てていた）、npm binシム（755）
- 既存ファイル（従来のa.out等、644のまま）は直接実行が126になる。
  chmod +xで付与すること

### ps2pdf / Ghostscriptの可否

ghostscript 10.05.1（Debian stable、aptプロキシ経由で実物確認）:
ps2pdf/ps2pdfwr等は#!/bin/shスクリプト（mode 755）で、上記の
sh直接実行・名前解決の経路自体は用意できた。ただし現状は動かない。

- ps2pdfスクリプトはコマンド置換（`dirname "$0"`）、while/case/shift等の
  シェル言語機能を使うが、IDEのシェルエンジンは複数行if/for・関数・
  コマンド置換未対応のため、そのままでは実行できない
- gs本体はlibgs.so.10（約22MB）＋libXt/libX11/libcups/libfontconfig等
  多数の依存ライブラリを要する。aptの依存解決で入れること自体は
  可能だが、blink上での動作（スレッド使用等）は未検証
- 動かすには、シェルエンジンの言語拡張（コマンド置換・while/case等）と
  gsのblink動作検証が別途必要

### ps2pdf対応（シェル言語拡張＋ELFスライス実行）

上記の「現状は動かない」を解消した。

- gs本体のblink検証（Node＋@specy/x86 7.0.0実物、Debian stable
  ghostscript 10.05.1の依存閉包75パッケージを展開）:
  `gs --version`/`--help`は動作。ただし2つの壁があった
  - 無制限実行（runUntilBlocked）では長時間CPUを使うプログラムが
    blink側の監視でSIGXCPU（終了コード152）で殺される。ゲストの
    RLIMIT_CPUは無制限で、LD_PRELOADでのsetrlimit/シグナル無視も
    無効だった。命令数スライス実行（`run(20_000_000)`をlimit停止
    ごとに再開）で回避できることをbusy loopとgs変換で確認。
    elf.workerの実行ループをスライス方式へ変更し、wait（sleep）は
    残り時間待機＋resumeWait、inputは従来どおりSAB読み取りで再開
  - デバイス初期化が `Unable to open the initial device` で失敗。
    原因はディレクトリsymlink未展開: `iccprofiles ->
    ../../color/icc/ghostscript` 経由のICCプロファイルがゲストFSに
    無かった。stageRootfsでディレクトリsymlink配下を展開配置するよう
    変更（ファイルsymlinkの実体コピーだけでは不足だった）
  - ゲスト基本ファイルに `/tmp/.keep`・`/var/tmp/.keep`・
    `/etc/papersize`（a4。libpaperのmaintainer script相当）を追加
  - 結果: pdfwrite変換が終了コード0で `%PDF-` 出力を生成。
    ただしblink解釈実行は遅く、単純な1ページPSでも数十秒かかる
- シェル言語拡張（一般shスクリプト互換として実装）:
  - 構文木パーサを導入し、if/elif/else、while/until、for、case
    （globパターン）、`{ ...; }`、サブシェル `(...)`、`!` 否定、
    複数行の複合コマンド・クォートに対応。構文エラーは終了コード2
  - コマンド置換 `$(...)` とバッククォート（サブシェルで実行し
    標準出力を捕捉、末尾改行除去。二重引用符内の `\"` 形式対応）
  - パラメータ展開: `$@`（`"$@"` は個別引数）・`$#`・`$?`・位置
    パラメータに加え、`${var:-既定}`・`${var:=代入}`・`${var:+代替}`・
    `${#var}`・`${var#pattern}`/`${var##pattern}`/`${var%pattern}`/
    `${var%%pattern}`・`${var:offset:length}`
  - 算術展開 `$((...))`（数値・演算子のみに制限して評価）
  - 単語分割（クォート無し展開結果を空白で分割、空展開は引数に
    しない）とglob展開（`*` `?` `[...]`、一致無しはリテラル、
    ドットファイルはパターンがドット始まりの場合のみ）。
    代入右辺・リダイレクト先・caseの対象/パターンは分割/glob対象外
  - 組み込み追加: dirname / basename / shift / break / continue /
    `:` / set（`--` で位置パラメータ設定、`-e`/`+e`）/ read /
    command -v / umask。複数代入と `FOO=bar cmd` 前置代入にも対応
  - 未対応のまま: 関数定義、ヒアドキュメント、バックグラウンド `&`、
    配列、プロセス置換
- apt側の修正も必要だった:
  - 導入済みパッケージの依存を辿らなかったため、途中で失敗した
    依存導入を再実行で再開できなかった（ghostscript導入済み・依存
    未導入のまま成功扱い）。導入済みでも依存を辿るよう変更
  - libc6を同梱扱いで飛ばしていたためlibresolv.so.2等の補助
    ライブラリが無かった。libc6も通常パッケージとして入れる
    （libc.so.6自体は同梱版優先のまま）
  - Packages索引キャッシュをapt終了時に破棄（保持したままだと
    直後のELF実行でwasmメモリ確保に失敗した実測あり）
- 検証: シェル単体テスト39件（ps2pdf実スクリプトの連鎖をモックgsで
  含む）、typecheck、i18n検査、build、ヘッドレスChrome＋実CDN
  （中継プロキシ＋証明書エラー無視）で `apt install ghostscript` →
  `gs --version`（10.05.1）→ `ps2pdf input.ps` → 3115バイトの
  `%PDF-1.4` 生成（約69秒）、pageerrorなしを確認。
  Safari実機は未検証

## SAB遅延FS（コピー範囲外アクセス）【2026-12-15】

- 方式: 実行Workerがコピー範囲外のパスへアクセスしたら、SAB
  （`src/shell/lazy-fs-channel.ts`、256KB共用バッファ、JSON＋
  バイナリ、192KBチャンク）でホストへ同期依頼し、ホスト
  （`src/shell/lazy-fs-host.ts`）がZenFSから読んで返す。
  stdinチャネルと同じcross-origin isolation前提で、SAB不可
  環境ではチャネルを作らず現行挙動にフォールバックする
- 許可範囲は `/home/user` と `/mnt` 配下（`/workspace` は実体へ
  寄せる）。書き込みは `.git` 配下と `~/.local` 配下を拒否
  （読み取りは可）
- 対応実行系: Node（memfs接続 `src/workers/node-lazy-fs.ts`。
  範囲外・除外ディレクトリ配下をアクセス時に取り込みキャッシュ、
  readdir時は小ファイルをreadManyで一括プリフェッチ、範囲外
  書き込みはclose/writeFile節目でホストへ直接書き戻し）、
  wasm（preopen外・除外配下を絶対パス解決して遅延取得、
  close/syncで書き戻し）、ELF（blinkマウント外へは出られない
  ため、収集ルート内の除外ディレクトリ配下のみ）
- Python・clangは未対応: Pyodide MEMFS／YoWASPのツリー投入型で
  接続点が無く、範囲外は従来どおり見えない
- 競合: 最終書き込み優先（既存の書き込み時同期と同じ）。
  ゲストが一度読んだ内容はWorker側キャッシュに残り、実行中の
  エディタ編集は反映されない。ゲストの範囲外書き込みは
  エディタ側の未保存変更を上書きし得る
- collectRoot・収集上限との関係: 開始時コピーの範囲と上限は
  そのまま有効。遅延読み込みはコピー範囲の外側を補うため、
  collectRootを広げなくても範囲外へ届くが、頻繁に触る範囲は
  コピー投入の方が速い
- 性能実測（ヘッドレスChrome、ZenFS実物）: 小ファイル500件の
  初回読み取り4.5秒（約9ms/件。ホスト側ZenFS読み取り自体が
  約18〜24ms/件で支配的）、キャッシュ後500件7ms、readdir
  500件1.6秒。Node上インメモリハンドラでは往復約0.1ms/件。
  node_modules級の大量アクセスは開始時コピー（並行収集）の
  方が速く、遅延読み込みは範囲外の散発的アクセス向け
- 検証: Node単体でチャネル往復・500KBチャンク・1000件性能、
  ヘッドレスChromeでNodeの範囲外読み書き・相対参照・readdir・
  stat・exists・.git読み取り・mkdir深部書き込み・キャッシュ
  性能、pageerrorなし。wasm/ELFは型検査とビルドのみで実機
  未検証（CDN到達不可のため）。SAB不可環境はチャネル未生成
  経路のため従来挙動（未実測）

## ヘッドレスChrome QA標準手順（実CDN到達）【2026-12-15】

従来「VMのChromeはCDNに届かないため実CDN未検証、ローカル同版置換で
検証」が常態だったが、原因はCONNECTではなく証明書だった。VMの
egressプロキシがTLSを中間者再署名（Hatch Sandbox Egress CA）しており、
curlはシステムCAで信頼するがヘッドレスChromeは信頼しないため、
cdn.jsdelivr.net / data.jsdelivr.com / downloads.arduino.cc /
registry.npmjs.org / files.pythonhosted.org 等が
ERR_CERT_AUTHORITY_INVALID で失敗する。unpkg / open-vsx.org /
fastly.jsdelivr.net は素通しで200になる。

標準手順:

- 中継プロキシ 127.0.0.1:18080 経由で外部へ出る。プロキシは
  必要時のみ確認して起動し、定期監視・復旧通知はしない
  （VM入れ替えでsystemdユニットとenvのhttps_proxyが失われるため、
  落ちていたら再配置・env更新が必要）
- QAでは証明書エラーを無視する（Playwright `ignoreHTTPSErrors` /
  `--ignore-certificate-errors`）。範囲はQA用ブラウザのみで、
  製品コードの挙動は変えない。IDE側のCDN取得物SHA-256照合は
  有効なままなので、内容の完全性はそちらで担保される
- 共通ヘルパー `scripts/qa-browser.mjs`（開発専用、製品バンドル外）が
  プロキシ確認・起動、証明書無視、Chrome実行ファイル解決
  （`~/.cache/ms-playwright` のheadless shell直接探索で版ずれ回避）、
  TMPDIR配慮を提供する。playwright本体はリポジトリ依存に入れず、
  既存QA資産（`~/workspace/browser-test/`）のものを借りる
  （`QA_PLAYWRIGHT_PATH` / `QA_CHROME_PATH` / `QA_PROXY` で上書き可）
- 到達確認は `node scripts/qa-cdn-smoke.mjs`（主要CDN 7件への
  ブラウザfetch。2026-12-15実測で全件200）
- `/tmp` はtmpfs 512MBでQAプロファイルにより枯渇しやすい。
  ヘルパーは空き200MB未満でTMPDIRを `~/workspace/.tmp-qa` へ逃がす

位置づけ: 今後のQAは実CDN経由を標準とし、「実CDN未検証」とは
書かない。ローカル同版置換・Node中継は、オフライン検証や
特定バージョン固定の再現用として残す。Safari実機・実ドメイン等の
未検証は従来どおり個別に明記する。

## Jupyterノートブック【2026-12-15】

### 方式判断（公式拡張の改造可否と他候補の比較）

ユーザー指示は「jupyter拡張機能を改造して実装」。公式拡張と
Jupyter関連の既存部品を実物で確認した（2026-12-15、Open VSX / npm）。

| 候補 | 実物確認 | 判定 |
|---|---|---|
| ms-toolsai.jupyter 2025.9.1 | MIT。`browser: ./dist/extension.web.bundle.js`（1.47MB）あり、extensionKindはworkspace、engines ^1.105.0。vsix 12.6MB・展開31.9MB。拡張パックでjupyter-keymap / jupyter-renderers / vscode-jupyter-slideshow / vscode-jupyter-cell-tagsの4件を同梱要求 | **改造不可（現実的でない）**。Web版バンドルにPyodide等のローカルカーネルは無く（文字列検索でpyodide出現0）、カーネルはリモートJupyterサーバへのWebSocket接続か、Python拡張（ms-python.python、Node前提）経由のローカルカーネル起動が前提。このIDE単体ではセルを実行できない。改造するならJupyterカーネルプロトコル（ZMQ/WebSocket相当）の実装が別途必要で、巨大なTSコードベースのフォーク維持コストに見合わない |
| sunnyyangyangyang.vscodium-jupyter 2026.6.3 | MIT、公式のフォーク。browserエントリ・拡張パック構成とも公式と同型、vsix 12.5MB | 同上。カーネル前提が変わらない |
| ms-toolsai.jupyter-renderers 1.3.0 | MIT、browserエントリあり、vsix 7.7MB。notebookRenderer / notebookPreloadのみ | 部品流用は可能だが出力レンダラ専用（Plotly等）。同梱すると7.7MB増えるため見送り。必要なユーザーはOpen VSXから自分で入れられる（Web拡張として動作する想定。実機未検証） |
| ms-toolsai.jupyter-hub 2024.5.100 | MIT。JupyterHubリモートカーネル接続用 | リモートサーバ前提のため不可 |
| zovo.zovo-ipynb-notebook-viewer 0.1.5 | MIT、mainのみ（browser無し）、customEditorsのビューア、120KB | Node前提で実行機能も無いため不可 |
| JupyterLite @jupyterlite/pyodide-kernel 0.9.0 | BSD-3-Clause、展開1.56MB。JupyterLab向けにJupyterカーネルプロトコルをPyodideで実装 | 部品流用不可に近い。JupyterLabのservices層一式と組で使う設計で、Pyodideも別インスタンスになり、既存Python Worker・pip永続site-packages・ファイル収集/書き戻しと統合できない。プロトコル層自体もNotebook API直結では不要 |
| xeus / xeus-python | C++カーネルフレームワークのwasm版 | 別Python実行系を持ち込む形になり、既存Pyodide基盤と二重化するため不可 |
| VSCode Notebook API + 自前serializer/controller | @codingame/monaco-vscode-notebook-service-override 41.0.0（展開1.26MB、MIT）+ notebook-renderers-default-extension 41.0.0（44KB、MIT）が存在 | **採用**。VSCode標準のノートブックUI（セル追加/削除/移動、markdownレンダリング、実行順序、出力クリア）がそのまま使え、カーネルは既存Pyodide Workerを共有できる |

### 実装

- 内蔵拡張 `code-static.jupyter`（無効化可能）。notebook typeは
  標準の `jupyter-notebook`（*.ipynbに関連付け。jupyter-renderers等の
  既存レンダラ拡張とも互換になる）
- serializer（src/jupyter/notebook.ts）: nbformat 4の読み書き。
  未知フィールド（トップレベル・セル・出力の生データ、metadata）は
  メタデータへ退避して保存時に復元するため壊さない。stream /
  execute_result / display_data / error出力、execution_count、
  image/png等のバイナリMIMEに対応。rawセルはcell_typeを保持する
  （表示はmarkdown扱い）
- controller: カーネル名「Python 3 (Pyodide)」。実行は既存Python
  Workerへ `notebook` リクエストとして送る（tools.tsの
  runNotebookCell）。ターミナルのpython実行と同じ直列化ロック・
  ファイル収集/書き戻し・書き込み時同期・site-packages同期を通るため、
  Pyodideは二重に常駐せず、pipで入れたパッケージも使える。
  作業ディレクトリはノートブックのあるフォルダ
- セル実行セマンティクス（python.worker）: 変数はノートブック専用
  グローバルに保持されセル間で引き継がれる（スクリプト/REPLとは独立）。
  最後の式はexecute_resultとして表示（末尾セミコロンで抑制）、
  display()は _repr_html_ / _repr_png_ / _repr_svg_ 等のMIMEバンドル
  対応、トップレベルawait対応、例外はename/evalue/tracebackで表示
- input(): SAB同期チャネル＋入力ボックスで対応（プロンプト表示、
  入力はstdoutへエコー）。SAB不可環境（非隔離）ではEOFError
- matplotlib: セル内のimportからPyodide公式パッケージを自動取得
  （loadPackagesFromImports、JupyterLiteと同じ方式。numpy/pandas等も
  同様）。Aggバックエンドで描画し、セル終了時に開いている図を
  image/png出力として回収する（plt.show()の有無によらない。
  %matplotlib inlineは受け付けて無視する。他のマジック・!シェル
  エスケープは未対応エラー）
- カーネル再起動コマンド（ツールバー/パレット）: 変数と、ノート
  ブック実行中にimportしたモジュールをリセットし、実行順序カウンタも
  戻す。Worker自体は落とさないためターミナル側のPythonには影響しない
- 新規ノートブック作成・出力全クリアのコマンドも追加。
  セルの追加/削除/移動・出力クリア（個別）はVSCode標準UI
- 初期サンプルに `main.ipynb` を追加（2026-12-16、ユーザー指示）。
  既存サンプルと同じseed方式（ワークスペースが空の初回のみ投入、
  既存ユーザーのファイルは上書きしない）。Markdownセル＋
  Pythonコードセル2件（print出力と式結果）で、開いてそのまま
  実行できる最小例。サンプル文言は既存サンプルと同じく日本語のみ
- ノートブック信頼ダイアログはVSCode標準のまま（開くときに
  「作成者を信頼しますか?」が出る。コード実行を伴うため維持する）
- Markdownセルのレンダラー警告を解消（2026-12-16、ユーザー指示）。
  原因は、notebook-renderers既定拡張のレンダラーがtext/markdownを
  含まず、text/markdownレンダラー（vscode.markdown-it-renderer）を
  提供するmarkdown-language-features既定拡張が未導入だったこと。
  @codingame/monaco-vscode-markdown-language-features-default-extension
  41.0.0を追加しsetup.tsでimportした。Markdownプレビュー等の
  Markdown言語機能も同時に有効になる。distは約73MB→約79MB。
  ヘッドレスChromeでmain.ipynbを開き、警告なしにMarkdownセルが
  描画されることと、全セル実行の出力回帰を確認済み
- NotebookEditorWorkerの登録が必須（未登録だとノートブックを
  開く処理が完了しない。setup.tsのMonacoEnvironmentへ追加済み）

### 制約・未検証

- カーネル状態はWorker常駐に依存する。アイドル停止（既定10分）や
  Python拡張の無効化でWorkerが落ちると変数は失われる
  （実行順序カウンタはUI側に残る）
- ウィジェット（ipywidgets）、デバッグ、変数ビューア、補完の
  カーネル連携は未対応。補完・診断はbasedpyrightの通常の
  Python言語機能がセルにも効く範囲のみ
- Python以外のカーネル（kernelspecが他言語）は開けるが実行できない
- loadPackagesFromImportsで取得したパッケージはpip永続化の対象外
  （Worker再生成後は再取得。SWキャッシュから読むため再ダウンロードは
  無い）。pip installしたものは従来どおり永続化される
- 検証: ヘッドレスChrome＋実CDN（中継プロキシ＋証明書エラー無視）で
  .ipynb作成→信頼ダイアログ承認→全セル実行（stdout・式結果・変数保持・
  エラー・実行順序）→保存（未知フィールド保持・execution_count・
  stream/execute_result/error出力）→input()→matplotlib図（image/png）→
  カーネル再起動で変数リセット→ターミナルpython回帰、まで確認
- 未検証: Safari実機、jupyter-renderers拡張との併用、
  大きなノートブック（画像出力多数）での性能

## async-vfs-runtime取り込み方針【2026-12-15】

別プロジェクトasync-vfs-runtime（同一非同期FS基盤＋同時実行）の
取り込み方針を [docs/async-vfs-adoption.md](docs/async-vfs-adoption.md)
に定めた。方針のみで実装は未開始。推奨はIDEリポジトリへの
移管統合を実施は部分採用の順序で行う形。OPFS化凍結はこの
取り込みでは解除せず、Java・LLVM自前ビルドは判断事項として分離する。

## Google Drive連携【pages.dev移行後タスク 2026-12-15、両オリジン検討 2026-12-16】

Google Drive連携はpages.dev移行完了後の後続タスクとして実装済み
（2026-12-16、下記「実装」参照）。
code-static.pages.devとaokpc.github.ioの両方で使える形を検討した
結論は「可能。ただし認証・Pickerの表示経路にCOOP/COEP対策が要る」。

- 方式A（推奨）: `drive.file` スコープ＋Google Picker。静的ページから
  Google Identity ServicesでOAuthトークンを取得し、Drive REST APIを
  ブラウザから直接呼ぶ（サーバ不要）。`drive.file` は非センシティブ
  スコープで、基本的なOAuthアプリ確認のみで公開できる
- 形は「IDEがDrive内に専用フォルダを作成し、その配下を読み書き
  同期する」方式。既存フォルダのマウントは不可で、Pickerでフォルダを
  選んでも子ファイルには権限が及ばない（一覧は空、子ファイルは404）。
  既存ファイルの取り込みはPickerでの個別選択による
- 方式B: `drive` スコープはDrive全体を読み書きでき既存フォルダの
  マウントも可能だが、制限付きスコープのため公開にはOAuth検証＋
  CASA年次セキュリティ評価が必要で、対象アプリ種別も限定される。
  非推奨。Testing状態ならテストユーザーのみ利用可

両オリジン対応の検討結果（2026-12-16）:

- 同一OAuthクライアント（Web）に、承認済みJavaScript生成元として
  `https://code-static.pages.dev` と `https://aokpc.github.io` の
  両方を登録できる（生成元はパスなし、複数登録可）。開発用に
  `http://localhost:5173` も追加できる。APIキーのHTTPリファラー制限にも
  両オリジン（`https://code-static.pages.dev/*`、
  `https://aokpc.github.io/*`）と、Picker iframe用に
  `https://docs.google.com/*` を入れる
- スクリプト読み込みは両オリジンとも通る見込み。実測（2026-12-16）:
  GIS `accounts.google.com/gsi/client` と Picker用
  `apis.google.com/js/api.js` はどちらも
  `Cross-Origin-Resource-Policy: cross-origin` 付きで、
  require-corp（Safari）でもcredentialless（Chromium/Firefox）でも
  読み込める。Drive REST APIはCORS fetchのためCOEPの影響を受けない
- 問題は2点。1つ目はGISトークン取得ポップアップ: IDEは
  cross-origin isolationのためCOOP `same-origin` で、ポップアップとの
  opener連携（postMessage）が切れるため、標準のポップアップ方式は
  そのままでは使えない可能性が高い。対策は、COOPを付けない
  認証専用ページ（SWで除外した静的ページ）を別タブ/ポップアップで
  開いてトークンを取得し、BroadcastChannel等でIDEへ渡す形か、
  リダイレクト方式（承認済みリダイレクトURIに両オリジンの
  コールバックを登録し、フラグメントでトークンを受け取る）。
  COOPを `same-origin-allow-popups` に緩めるとcross-origin
  isolationが成立せずSAB/clangdが壊れるため採らない
- 2つ目はPicker iframe: Picker文書（docs.google.com）は
  `Cross-Origin-Resource-Policy: same-site` 実測のため、
  require-corp下（Safari）ではiframe埋め込みがブロックされる
  見込み。credentialless下（Chromium/Firefox）では通る可能性が
  あるが未実測。対策はPickerも認証専用ページ側で開く形に寄せること。
  どちらも実機・実クライアントでの確認が必須
- 専用フォルダの共有: `drive.file` の権限はアプリ（OAuthクライアント）
  単位のため、同一クライアントを使う両オリジンでは、片方で作成した
  専用フォルダをもう片方からも読み書きできる。フォルダIDは
  オリジンごとにIndexedDBへ保持するか、名前検索で再発見する。
  アクセストークンはオリジンごとに取得が必要で、約1時間で失効し
  ブラウザ単体ではリフレッシュトークンを持てないため定期的な
  再認証が要る（トークンはメモリ保持のみ）
- 競合: 両オリジン（および複数タブ）から同時同期すると競合する。
  同期はポーリング＋変更検出とし、Drive側の更新時刻/リビジョンと
  ローカルの基準状態を比べて、両方変更されたファイルは上書きせず
  競合として提示する（自動マージしない）。Googleドキュメント等の
  ネイティブ形式は下記のとおり読み書きブロックとする

アカウント側作業（両オリジン分を含む）:

1. Google Cloudプロジェクト作成
2. Google Drive APIとGoogle Picker APIを有効化
3. OAuth同意画面設定（アプリ名、サポートメール、スコープ
   `drive.file`。公開する場合は基本確認、Testingならテストユーザー登録）
4. OAuthクライアント（Web）作成。承認済みJavaScript生成元に
   `https://code-static.pages.dev`、`https://aokpc.github.io`
   （開発用に `http://localhost:5173`）。リダイレクト方式を採る場合は
   承認済みリダイレクトURIに両オリジンのコールバックURLも登録
5. APIキー作成。HTTPリファラー制限に両オリジンと
   `https://docs.google.com/*`、API制限はPicker API（とDrive API）
6. クライアントID、APIキー、プロジェクト番号（PickerのappId用）を
   開発側へ渡す。クライアントシークレットはブラウザ方式では不要

認証情報が揃うまでは実装に着手しない（ダミーのクライアントIDを
埋め込まない）。

実装（2026-12-16、ユーザーがGCP設定と認証情報を用意した上で実施）:

- 内蔵拡張 `code-static.drive`（`src/drive/drive.ts`）。コマンドは
  接続／切断／今すぐ同期／Picker取り込み／専用フォルダを開く。
  設定は `code-static.drive.folderName`（既定 `code-static`）と
  `code-static.drive.syncIntervalMinutes`（既定0=手動のみ）。
  ステータスバーに接続状態・競合件数を表示
- 認証・Pickerは認証専用ページ方式を採用。SWを素通しする
  `public/drive-auth.html`（COOP/COEPなし、recovery.htmlと同じ除外）を
  ポップアップで開き、GISトークン取得とPicker表示をそちらで行い、
  結果を同一オリジンのBroadcastChannel（nonce付きチャンネル名）で
  IDEへ渡す。リダイレクト方式は承認済みリダイレクトURIの追加登録と
  IDE再読み込み（作業状態喪失）を伴うため採らなかった。
  GIS/PickerスクリプトのCORP: cross-originとPicker文書の
  CORP: same-siteは2026-12-16に再実測済み
- 同期対象はワークスペース（/home/user/workspace）配下とDrive専用
  フォルダ配下。`.git` / `node_modules` / `__pycache__` は除外し、
  空フォルダは同期しない。基準状態（前回同期時のローカルSHA-256と
  Drive側md5Checksum）をlocalStorageへ保持し、両側変更は上書きせず
  競合として提示する。削除は反対側が基準から変わっていない場合のみ
  伝播し、Drive側削除はゴミ箱移動（完全削除しない）。
  アップロードは4MB以下multipart、超えたらresumable
- 既存ファイルはPicker個別選択でワークスペース直下へ取り込む
  （同名は上書き確認）
- Googleネイティブ形式（ドキュメント／スプレッドシート／スライド／
  図形等の `application/vnd.google-apps.*`、フォルダ除く）は
  全経路で読み書きをブロックする（ユーザー決定2026-12-16）。
  Picker取り込み・専用フォルダ同期・変更履歴・復元のいずれでも
  読み込まず書き込まず、エクスポート変換（.txt/.csv/.pdf/.png）も
  しない。対象に当たった場合は理由を明示してスキップ／警告表示し、
  ソース管理viewでは「Googleネイティブ形式（読み書き対象外）」として
  未同期グループに表示する。同名のローカルファイルがあっても
  アップロードしない
- トークンはメモリ保持のみで約1時間で失効。失効時は自動同期を止めて
  通知し、再接続で取り直す。切断時はrevokeをベストエフォートで呼ぶ
- クライアントID・APIキー・プロジェクト番号はブラウザ用公開識別子
  （リファラー制限前提）としてコードへ埋め込み、ログへ全文を出さない。
  `src/drive/drive.ts` と `public/drive-auth.html` の両方に同値を持つ
- 変更履歴（revisions）もアクセス可能で、コマンド
  「Google Driveファイルの変更履歴」を実装した。revisions.list / get /
  updateはいずれもdrive.fileスコープで使える（公式リファレンスの
  認可スコープ一覧で確認、2026-12-16）。専用フォルダ内ファイルは
  一覧から、Picker選択ファイルはPicker経由で対象にできる。
  履歴一覧（新しい順）から、ワークスペースへ復元（次回同期でDrive側も
  その内容になる）、別名コピー保存、keepForeverの固定／解除ができる
- revisionsの制限（公式ガイド「Manage file revisions」で確認）:
  履歴アクセスにはowner / organizer / fileOrganizer / writerロールが
  必要で、閲覧のみ共有のPicker選択ファイルでは失敗し得る。
  通常ファイル（blob）の旧版ダウンロードはkeepForever=trueの版のみ
  可能で、未固定の版は取得前にkeepForeverを立てる実装とした
  （取得した版は保持固定される）。未固定の旧版は通常30日で自動削除
  され、未固定が100件あるファイルではそれより早く消えることもある。
  keepForeverは1ファイル最大200件でストレージ容量を消費する。
  Googleネイティブ形式は履歴も含め読み書きブロック対象
- ソース管理view統合: git SCMと並ぶプロバイダ（id `google-drive`、
  ラベル「Google Drive」）として、競合／ローカル変更（アップロード
  待ち）／Drive側更新（ダウンロード待ち）／未同期のグループで変更状態を
  表示する。クリックでDrive版⇔ローカルの差分（内容プロバイダ
  `code-static-drive` スキーム）、quickDiffにもDrive版を出す。
  monaco-vscode-api 41の型定義に `scm.createSourceControl` と
  `workspace.registerTimelineProvider` の両方があることを確認し、
  ファイルのTimelineにもrevisionsを新しい順に表示する。Timeline項目
  クリックで旧版⇔ローカル差分、コンテキストメニューで復元／
  コピー保存／keepForever切替。エクスプローラとSCM項目からも
  変更履歴コマンドへ辿れる
- 保存は明示保存（push的）が既定（ユーザー決定2026-12-16）。
  ソース管理viewの保存ボタン／コマンド「Google Driveへ保存」で
  ローカル変更・新規・削除だけをアップロードし、Drive側更新は
  取り込まない（双方向は従来の同期コマンド）。接続直後も自動では
  同期・保存しない。設定 `code-static.drive.autoSave`（既定false）で
  自動保存を選べ、その場合は変更が
  `code-static.drive.autoSaveDebounceSeconds`（既定30秒、最小5秒）
  止まってからまとめてアップロードし、版の細切れを防ぐ。
  競合ファイルは自動保存でも上書きせず通知して残す
- 検証: typecheck / check-i18n / build通過。ヘッドレスChrome
  （ローカル配信）でIDE起動、drive拡張active、ステータスバー表示、
  接続クリック→認証ポップアップ表示（IDEはcrossOriginIsolated、
  ポップアップは非isolation）、GIS・gapi読み込みとボタン有効化まで
  確認。実アカウントでのログイン・同意・Picker選択・実同期は
  未検証（ユーザー実機確認待ち）。Safari実機も未検証
- 実機テスト結果（2026-12-16、クラウドブラウザ＋実アカウント）:
  github.io側は接続・専用フォルダ作成・アップロード・変更履歴2版・
  旧版復元・Picker表示まで成功。pages.dev側は認証・Pickerとも
  「Popup window closed」で失敗した。原因はCloudflare Pagesの
  クリーンURLリダイレクト（`/drive-auth.html` → `/drive-auth`）で、
  SWの素通し条件が `.html` 付きパスだけだったため、リダイレクト先の
  ナビゲーションをSWが横取りしてCOOP/COEPを付けていた
  （本番ポップアップがcrossOriginIsolated=trueになることを実測）。
  対策: SW素通しを拡張子なし表記（drive-auth / recovery）にも広げ、
  `public/_headers` にも `/drive-auth`・`/drive-auth.html` へ
  COOP `same-origin-allow-popups` を明示した（IDE本体のisolationは
  不変）。あわせて見つかった問題も修正した:
  - ワークスペース一覧取得・新規作成が「Cannot set property message
    of #<DOMException> which has only a getter」で失敗する場合。
    ZenFSの例外コンテキスト付与（kerium setUVMessage）が、messageが
    getterのみのDOMException（IndexedDBの同期的なInvalidStateError等）
    へ代入して元のエラーを覆い隠すのが原因。読み取り系は1回再試行し、
    それでも失敗する場合は対処可能な文言のUnavailableエラーへ変換する
  - エクスプローラーにTimelineセクションが出ない。monaco-vscode-api
    41にはTimelineのブラウザ側ビュー実装が無く（contrib/timelineは
    commonのみ）、registerTimelineProviderだけでは表示されないため、
    エクスプローラーへ自前の「Google Drive 変更履歴」ツリービューを
    追加した（アクティブファイルのrevisions、差分・復元・コピー・
    keepForever切替は従来コマンド共用）
  - アップロード後もソース管理表示が「未同期 ローカルのみ」のまま
    残る場合。古いキャッシュで始まったSCM更新が後から完了して
    上書きしていたため、世代番号で古い更新結果を捨て、同期完了時は
    リモート一覧キャッシュを破棄して取り直す
  - 再読み込みで「Drive未接続」に戻る。トークンをgit PATと同じ
    IndexedDB（code-static-secrets、キー `drive-access-token`）へ
    期限付きで保存し、起動時に失効前なら接続状態を復元する。
    切断・401で保存分も消す。refresh tokenは発行されないため、
    失効後（約1時間）は再接続が必要
- pages.dev再テスト結果（2026-12-16、クラウドブラウザ＋実アカウント）:
  接続・同一専用フォルダ接続・アップロード・変更履歴2版表示・復元・
  Picker表示・再読み込み後の接続復元まで成功。残った問題と修正:
  - アップロード直後にSCMが一時的に全ファイル「ローカルで削除」表示、
    アップロード後も対象が「ローカル変更」のまま残る表示不整合。
    原因は3点。①ローカル一覧走査（walkZenfs）がreaddir失敗を
    握り潰して空一覧を返し、削除と誤判定していた（同期本体でも
    Drive側をゴミ箱へ送りかねない経路）。strictモードを追加し、
    Driveのローカル一覧取得は失敗時に例外で中止する。
    ②SCM更新が同期中・並行に走り、互いに不整合なローカル／
    基準状態／Drive側一覧で判定して後から上書きしていた。
    更新を直列化し、同期中は保留して完了後にまとめて反映する。
    ③同期完了直後にDrive側一覧を取り直すと反映遅延で古いmd5が
    返り得た。SCM表示は同期後一覧（アップロード結果反映済み）を
    正とし、再取得は3秒置いて外部変更取り込み用に行う
  - ターミナルで断続的に「Cannot set property message … only a
    getter」と「ls: undefined: 存在しません」。前者は@zenfs/domの
    IndexedDB実装で、db.transaction()・tx.commit()/abort()等が
    同期的に投げるDOMExceptionが未変換のままkerium setUVMessageへ
    届く経路。pfsプロキシ（zenfsPromises / zenfsFs共通）で全メソッドを
    包み、読み取り系と冪等な書き込み系は間隔を空けて再試行し、
    駄目な場合はcode='EIO'の意味の分かるエラーへ変換する。
    後者はシェルstatがストレージ障害を「存在しない」に潰していた
    ためで、ENOENT/ENOTDIR以外は例外として伝播させる（pathExistsも
    同様）。lsの対象表示も引数なし時は「.」にする
  - README.md競合はローカルとDrive両方変更のため正しい競合提示で、
    修正対象ではない
- アカウント管理のVSCodeアカウント機能統合（2026-12-16）:
  monaco-vscode-api 41で実測した結果、認証サービスoverrideは
  既に組み込み済みで、内蔵拡張から
  `authentication.registerAuthenticationProvider` が使える。
  Drive内蔵拡張が認証プロバイダ（id `code-static-google-drive`、
  ラベル「Google Drive」、単一アカウント）を登録し、manifestにも
  `contributes.authentication` と
  `onAuthenticationRequest:code-static-google-drive` を宣言する。
  セッション（アクセストークン＋アカウント表示名＋失効時刻）の
  保持・復元・失効通知はプロバイダ経由に一元化し、同期・SCM・
  変更履歴はそのセッションのトークンを使う。アカウント表示名は
  Drive `about.get` のメールアドレス／表示名をベストエフォートで
  取得し、失敗時は「Google Drive」表示へ落とす。失効時刻に
  タイマーでセッションを消し、アカウントメニューもサインアウト
  状態へ戻す。認証専用ページ方式（COOP/COEP回避）は維持し、
  既存の接続／切断コマンドも互換のため残す（接続は
  `authentication.getSession(createIfNone: true)` 経由、切断は
  removeSessionと同じ経路）。未サインイン時のアカウントメニュー
  項目は、menus拡張ポイントにaccounts系メニューIDが無い
  （`accounts/signIn` 等は効かないことを実測）ため、標準の静かな
  セッション要求 `getSession(createIfNone: false)` で出す
  （バッジ＋「code-static Google Drive (1) を使用するには
  Google Drive でサインインします」項目）。起動時・サインアウト後・
  失効後に要求し直すため、未接続時はアカウントアイコンに
  バッジが付く。サインアウトはローカルセッション消去を先に行い、
  トークン失効fetchは5秒タイムアウトのベストエフォートにした。
  検証: typecheck / check-i18n（961キー）/ build通過。
  ヘッドレスChromeで、アカウントアイコンのバッジとサインイン
  項目表示、項目クリック→認証専用ページポップアップ起動、
  保存済みセッション復元時のアカウント表示
  （`qa@example.com (Google Drive)`）とサブメニューの
  サインアウト→保存トークン削除→サインイン項目復帰まで確認。
  実アカウントでの同意はクラウドブラウザ確認済みのため未実施。
  Safari実機は未検証

## Arduinoコンパイル詳細ログとSafari停止対策【2026-12-16】

Safariで確率2/3程度、Arduinoコンパイルが50%で止まる報告
（Chromeでは常時成功）。進捗は「資産ロード1＋スケッチ1＋
ライブラリ各1＋リンク1＋objcopy1」の段階数で、ユーザーライブラリ
なしの場合50%はスケッチコンパイル段階（cc1plusのツールJS取得・
SHA-256検証・動的import、cc1plus.wasm約14MBの取得・
インスタンス化、callMain、avr-as一式）に対応する。取得系には
ストールタイムアウト（fetchWithTimeout）があるが、動的importと
Emscripten factory（wasm取得・インスタンス化）には無く、無応答の
まま止まり得た。

対策:
- Workerから段階ごとの詳細ログをArduino出力チャンネルへ出す
  （開始条件、manifest/ヘッダ/リンク資産の件数・バイト数・所要時間、
  遅い取得の個別記録、ツールごとのJS取得→wasmインスタンス化→
  実行→出力サイズと所要時間、失敗理由）。進捗%表示は従来通り
- 資産取得は失敗・ストール時に1回再試行し、ログに残す
- ツールJS importに90秒、wasmインスタンス化に120秒のタイムアウト
- ホスト側で進捗・ログの無応答を60秒で検知し、Workerを破棄して
  コンパイルを1回だけ自動再試行する（callMain同期実行中の停止も
  この経路で回復する）
- Safari実機での再現確認は未了。止まる場合は詳細ログの最終行が
  停止段階を示す（後日、解消がユーザーから報告された。下記）
- 追報（同日）: ページ再読み込み後の初回は成功し、同一ページ2回目
  以降のリンク段階（75%）でハングする。Workerはコンパイルごとに
  作成・terminateしており再利用していない。SWキャッシュ済みwasmへの
  instantiateStreaming経路を疑い、EmscriptenのinstantiateWasmで
  バイト列取得（タイムアウト・再試行付き）→通常instantiateへ
  寄せた。オブジェクトキャッシュはユーザーライブラリ無しでは
  読み書きとも経路に入らない

- 続報（同日）: 対策push後も詳細ログが出ず2回目が50%で停止。
  原因は配線漏れではなくデプロイ失敗だった。対策commitが
  未commitの `src/arduino/part-catalog.ts` へのimportを巻き込んで
  おり、Pagesビルドがモジュール解決失敗で旧版配信のままだった
  （デプロイ済みバンドルに詳細ログ文字列が無いことを実測）。
  part-catalog.tsをcommitして解消する。あわせて詳細ログは
  シェル実行時もターミナルとArduino出力チャンネルの両方へ出し、
  Workerは非同期段階で15秒ごとにハートビートログを出す
  （無応答検知60秒との組み合わせで、取得の長引きと同期実行中の
  停止を区別する）
- 解消（2026-12-16、ユーザー報告）: Safariの2回目実行問題は
  解消された。Arduinoコンパイル・clang実行の同一ページ2回目
  ハングが直ったものとして記録する

## 今後の順序（決定 2026-12-16）

ユーザーの決定により、今後の実施順序を次のとおりとする。
本節は順序の記録のみで、実装はまだ開始しない。

1. Google Drive連携（上記「Google Drive連携」節の方式）と、
   バグ確認・修正を先に終える。
2. それらが終わったら、github.io
   （`aokpc.github.io/code-static/`）の更新を切る。
   上記「旧版凍結（決定 2026-12-16）」のとおり旧バージョン
   として凍結し、以後はmainへのpushで更新されない形にする。
   具体策（GitHub Actionsの停止、gh-pagesブランチ等への
   固定配信、タグ付け等）は実施時に決める。
3. その後、別で進めている新実行基盤（async-vfs-runtime）の
   導入を開始する。導入の進め方は
   [docs/async-vfs-adoption.md](docs/async-vfs-adoption.md) の
   方針（上記「async-vfs-runtime取り込み方針」節）に従う。

## 旧版アーカイブブランチ（実施 2026-12-16）

ユーザーの指示「旧版をgitブランチを分けてアーカイブする」に
より、旧版をアーカイブ用ブランチへ分岐した。

- ブランチ: `legacy/github-io`。分岐点は `c081f2e`
  （初期サンプルにmain.ipynbを追加。Google Drive連携・
  バグ修正・初期ipynb追加まで含む安定版）。
- 配信経路: GitHub Pages（`aokpc.github.io/code-static/`）は
  `legacy/github-io` の内容を配信する。github-pages環境の
  デプロイブランチ制限がmainのみ（カスタムポリシー）のため、
  旧版ブランチからの直接デプロイはdeployジョブで失敗する
  ことを実測した。そのためワークフロー自体はmainで起動し
  （mainへのpush／手動実行）、checkout先を
  `legacy/github-io` に固定してビルド・デプロイする。
  mainへのpushでは旧版が再デプロイされるだけで、mainの
  内容はgithub.ioへ出ない。Cloudflare Pages
  （`code-static.pages.dev`）は従来どおりmain追従。
- 旧版への修正手順: `legacy/github-io` へcommit・pushし、
  その後main側ワークフローを手動実行するかmainへpushして
  再デプロイする。環境設定（Settings → Environments →
  github-pages → Deployment branches）に `legacy/github-io`
  を追加すれば、旧版ブランチ側ワークフローの手動実行でも
  デプロイできる。
- SAB未対応環境はこの旧版で対応する。新版（pages.dev）は
  SAB対応を前提とし、SAB未対応時は旧版への案内通知を出す
  （上記「旧版凍結」節のとおり）。
- 凍結の境界（ユーザー決定 2026-12-16）: 全操作テストで
  見つかるバグ修正と、Google Driveアカウント機能実装までは
  mainと旧版ブランチの両方へ反映する（mainへ入ったcommitを
  旧版へcherry-pick等で取り込む）。その後の新実行基盤
  （async-vfs-runtime）導入からはmainのみ更新し、旧版は
  凍結する。両作業の完了を確認してから凍結確定とする。
- 両ブランチ反映の実施（2026-12-16）: Google Driveアカウント
  機能（main `66b702b`）と全操作テストのバグ修正
  （main `237e8bc`）を旧版ブランチへcherry-pick済み
  （旧版 `615e9f4`、`aff1734`）。続いて全操作テストで入った
  Webview空白のSW修正（main `888bca7`〜`c809a86`）と
  DESIGN記録（main `a7b6dd9`）も旧版へcherry-pick済み
  （旧版 `836c109`〜`cf0ce38`）。
- 旧版凍結確定（2026-12-16）: 上記の両ブランチ反映をもって
  旧版（`legacy/github-io`）は凍結確定とする。以後の
  新実行基盤（async-vfs-runtime）導入はmainのみ更新し、
  旧版へは取り込まない。

## 全操作テスト（実施 2026-12-16、本番code-static.pages.dev）

ヘッドレスChrome＋実CDN（中継プロキシ＋証明書無視）で全操作を
1通り実施した。結果（複数回実行の合算。CDN間欠504は下記）:

| 項目 | 結果 |
|---|---|
| 起動・初期サンプル表示 | PASS（crossOriginIsolated=true） |
| ファイル作成・編集・保存／フォルダ作成・リネーム・削除 | PASS |
| ターミナル基本・パイプ・リダイレクト／履歴・連続重複防止 | PASS |
| bashスクリプト実行（直接実行・bash実行） | PASS |
| Cコンパイル・実行（clang）／C++ | PASS |
| clangd診断・補完 | PASS |
| Python実行・REPL・pip install／Pyright診断 | PASS |
| Node.js実行・npm install／TypeScript実行 | PASS |
| Jupyter main.ipynbセル実行 | PASS（修正後。下記） |
| Arduinoコンパイル2回連続 | PASS |
| Arduinoエミュレーター実行・部品表示・シリアル | PASS（修正後。部品画像・LED点灯・実行中表示を確認） |
| diagram.jsonエディター表示・編集 | PASS（修正後。部品表示・追加ボタン確認） |
| git init/add/commit/log/status／SCMビュー | PASS |
| プレビュー（HTML表示） | PASS |
| PDF表示 | PASS（canvas描画） |
| apt install・dpkg・ELF実行 | PASS（hello install→dpkg -l→Hello, world!） |
| 拡張機能一覧表示 | PASS |
| 設定変更・テーマ切替／言語切替（en→ja） | PASS |
| Google Drive接続状態表示 | PASS（Drive未接続表示。実アカウント操作はクラウドブラウザ確認済み） |
| 共同編集開始画面 | PASS（開始画面表示。シグナリング503は既知状態のため接続自体は未判定） |

見つかったバグと修正:

- **pages.devでWebview全般が空白**（diagram.jsonエディター、
  Arduinoエミュレーター、Jupyterセル描画。github.ioでは再現せず）。
  原因: VSCode Webview用SWパッチ（vite.config.ts）が
  fake.htmlナビゲーションを `fetch(request)` で取得しており、
  navigateリクエストはredirect:manualのためCloudflare Pagesの
  クリーンURL 308が返り、合成レスポンスがERR_FAILEDになっていた。
  修正: `.html` を除いたクリーンURLを直接fetchする（`c809a86`）。
  あわせてcoi-serviceworkerのnavigate()もiframe時はクリーンURLを
  直接取得し、index.htmlキャッシュを汚染しないようにした
  （`888bca7`〜`ad02efd`）。修正後、本番でdiagram表示・
  Jupyterセル描画と実行出力・エミュレーター部品表示を確認。
- pageerror: 既知TextMate系（`Cannot set null/undefined state`）と
  `Canceled`（Notebook実行キャンセル系）、間欠的に
  `Cannot read properties of null (reading 'parent')` が1件。
  機能への影響は確認されず、既知扱いとする。
- VM egress経由のjsDelivrが間欠的にHTTP 504を返す
  （pyodide.mjs、avr-gcc manifest、xz-decompress等）。
  curl直接では200のため製品側ではなく検証環境側の問題。
  リトライで全て成功した。

## プライバシーポリシーページ（2026-12-16）

Google Auth PlatformのブランディングでホームページURLと
プライバシーポリシーURLが未入力のため「アプリを公開」が押せない
問題への対応。静的ページ `public/privacy.html` を追加し、
https://code-static.pages.dev/privacy （クリーンURL）で開ける。
ホームページURLは https://code-static.pages.dev/ を使う。

- 内容: データは原則ブラウザ内保存、Google Drive連携は
  drive.fileスコープで専用フォルダとPicker選択ファイルのみ、
  トークンはブラウザ内保存、外部送信先はdomains.mdと整合。
  日英併記。連絡先はGitHubリポジトリIssueと、Google Auth
  Platform登録のサポートメール
- SW素通し条件に privacy.html / privacy を追加し、COOP/COEPの
  影響を受けない単体ページとした。`public/_headers` にも
  両表記へCache-Control: no-cacheを明示
- 旧版ブランチ（legacy/github-io）は凍結済みのため触れていない。
  プライバシーURLはpages.dev側を使う

## OAuthアプリ公開（2026-12-16）

Google Auth Platformでアプリを公開し、公開ステータスは
「本番環境」、ユーザーの種類は「外部」になった。
審査・追加情報は求められなかった。

- ブランディング: ホームページ
  https://code-static.pages.dev/ 、プライバシーポリシー
  https://code-static.pages.dev/privacy 、利用規約は未入力
- テストユーザー登録なしで同意可能になった

## SCM大きなアクションボタンとDrive変更行ガター（2026-12-16）

本家VSCode gitのコミットボタン（入力欄の下の大きな青ボタン＋
ドロップダウン）と同じ形を、gitとGoogle Driveの両プロバイダに
実装した。

- 実測: monaco-vscode-api 41では提案API `scmActionButton`
  （`SourceControl.actionButton`、secondaryCommandsが
  ドロップダウン）が実行時にも実装されており、内蔵拡張manifestの
  `enabledApiProposals: ['scmActionButton']` 宣言で有効化できる。
  型は `src/vscode-proposed.d.ts` で補う。inputBox非表示の
  Driveプロバイダでもボタンは表示される
- git: 変更があれば主ボタン「コミット」（ステージ済みが無い間は
  無効。明示ステージの既存仕様を維持）、クリーンなら「同期」
  （ahead/behind件数付き、リモート未設定時は無効）。
  ドロップダウンに同期／Pull／Push／すべてステージ／更新。
  同期・Pull・Pushコマンド（`code-static.git.sync` 等）を新設し、
  シェルと同じ認証・CORSプロキシ経路で実行する。実行中は
  ボタンを無効化して「同期中…」表示
- Google Drive: 未接続は「Google Driveに接続」、アップロード待ち
  （ローカル変更＋未同期、Googleネイティブ形式は除く）があれば
  「アップロード（N件）」、それ以外は「同期」（競合時は件数付き）。
  ドロップダウンにもう一方＋状態更新。同期中は無効化
- Drive変更行ガター: quickDiffProviderの基準はDrive側の現在内容
  （通常は最後に同期した内容と一致）。Driveに無い同期対象
  ファイルは空を基準にして全行「追加」表示とし、除外ディレクトリ
  （.git / node_modules / __pycache__）とGoogleネイティブ形式は
  対象外。gitプロバイダとは別プロバイダとして共存し、ガターは
  両方の差分が重なって表示され、表示切替メニューで個別に切れる
  （優先順位で一方が消える形ではない）
- 検証: ヘッドレスChrome（ローカル配信、Drive APIモック＋
  保存済みトークン注入）で、Drive「アップロード（12件）」
  ボタン、git「コミット」ボタン＋ドロップダウン、main.cの
  ガター変更行マーカー（追加・変更）表示を確認。pageerrorなし
- 旧版ブランチ（legacy/github-io）は凍結済みのため触れていない

## .gdignoreとDrive競合マージ代替（2026-12-16）

- 初回連携（接続成功）時に `/workspace/.gdignore` が無ければ、
  既定の除外設定（.git / node_modules / __pycache__）で作成する。
  既存ファイルは上書きしない。.gdignore自体は同期対象に含める
- 書式は.gitignore互換の基本形（空行・#コメント、!否定、末尾/で
  ディレクトリのみ、先頭/または途中の/でルート基準、* ? **）。
  同期・SCM表示・quickDiffガターの除外判定がこのファイルを参照する。
  除外対象になった既存ファイルの基準状態は保持し、除外を外した
  ときに競合扱いにならないようにする
- .git / node_modules / __pycache__ は、トークンや依存物の
  誤アップロード防止のため常時除外とし、.gdignoreの否定でも
  外せない（安全性優先の判断）。それ以外は自由に増減できる
- 競合マージ: VSCode標準の3-wayマージエディタは、
  monaco-vscode-api 41のパッケージにcontribution
  （mergeEditor.contribution）が含まれず（input/modelのみ）、
  _openMergeEditorコマンドも登録されないため内蔵拡張からは
  開けない（実測）。代替として、競合ファイルのクリック／
  コンテキストメニューでDrive側⇔ローカルの差分エディタを開き、
  通知ボタン／メニューで「ローカルを採用」「Drive側を採用」を
  選ぶ。ローカルを手でマージ編集してからローカル採用すれば、
  その内容が次回アップロードで反映される（基準のDrive側md5を
  現在値へ進めて競合解消とする）。基準内容（共通祖先）は
  保持していないため3者表示はできない
- 検証: ヘッドレスChrome（Drive APIモック）で、接続時の
  .gdignore作成、*.log追記後のsecret.log除外、.gdignore自体の
  未同期表示、競合差分エディタ＋採用ボタン表示を確認
- ここまでの変更（大きなボタン・ガター・.gdignore・マージ代替）は
  旧版ブランチ（legacy/github-io）へ取り込み済み
  （main 8e01de6 / 5184bf3 → 旧版 8d5c7e3 / 78f1494）。
  これをもって旧版凍結を確定し、以後の新実行基盤導入は
  mainのみ更新する

## 標準3-wayマージエディタ組み込み（2026-12-16）

- 前節の「開けない」は誤りだった。monaco-vscode-api 41の
  apiパッケージ単体にはinput/modelしか無いが、workbench overrideが
  依存するview-commonパッケージにmergeEditor.contribution
  （ビュー・コマンド・resolver）が含まれ、既に読み込まれている。
  開くコマンドは `_open.mergeEditor`（引数は
  { base, input1: {uri,title}, input2: {uri,title}, output }）
- Drive競合は標準マージエディタで開く。基準（共通祖先）は
  基準状態のremoteMd5と一致するDrive revisionを特定して取得する
  ため、基準内容の保存追加は不要で過去の競合にも効く。
  input1は結果ファイルとモデルを共有しないよう、ローカル内容の
  スナップショットを仮想ドキュメントで渡す。結果を保存して
  「マージ完了」を押すとローカル採用として競合解消し、次回
  アップロードで反映される
- 基準revisionが見つからない場合（保持期間切れ・基準なし）と
  バイナリは、従来の差分エディタ＋採用ボタンへフォールバックする
- vscode.merge-conflict拡張（Open VSX 1.95.3、競合マーカー用
  CodeLens。@codingame/monaco-vscode-merge-conflict-default-extension
  41.0.0、MIT、展開約2.4MB）も検討したが、マーカー入り一時
  ファイルの生成・書き戻しが必要で、標準マージエディタが使える
  以上そちらが劣るため採用しない
- 検証: ヘッドレスChrome（ローカル配信、Drive APIモック＋
  保存済みトークン注入）で、競合ファイルからマージエディタが
  開き、ローカル／Google Drive／結果の3ペインと適用操作、
  「マージ完了」通知が表示されることを確認。pageerrorなし
- mainと旧版ブランチ（legacy/github-io）の両方へ反映する

## 初期READMEへGoogle Drive操作説明（2026-12-16）

- seedサンプルREADME（src/sample-workspace/README.md）へ
  「Google Drive連携」節を追加。接続方法（アカウントメニュー／
  コマンド）、専用フォルダとアクセス範囲、明示保存が既定・
  自動保存設定、アップロード／同期ボタン、SCMグループ表示と
  変更行マーカー、競合時のマージエディタ、.gdignore、
  Picker取込、変更履歴、Googleネイティブ形式対象外を記載
- seedは不在時のみ投入する既存仕様のまま。既存ユーザーの
  READMEは上書きされない
- リポジトリREADME.md / README-en.mdにも「Google Drive連携」
  節を新設し整合させた（従来はDrive操作の記載が無かった）
- mainと旧版ブランチ（legacy/github-io）の両方へ反映する

## Drive両側変更の自動マージ（2026-12-16）

- 報告「単純に行の新規追加のものも競合判定される」への修正。
  従来はローカルとDrive側の両方が基準から変わると、変更箇所が
  重なるかどうかによらず一律競合としていた
- テキストファイルの両側変更は、基準状態のremoteMd5と一致する
  Drive revisionを共通祖先として取得し、行単位3-way自動マージ
  （src/drive/merge.ts、LCSで両側の変更hunkを求める）を試みる。
  変更範囲が重ならなければ（別位置への行追加、別行の変更、
  末尾追加と最終行変更等）自動マージしてローカルへ書き戻し、
  アップロードする。同一変更は1回だけ適用する
- 競合として残す条件: 同じ行範囲を両側が異なる内容へ変更
  （削除と変更の衝突を含む）、同じ位置へ異なる行を挿入、
  挿入位置が相手の変更範囲の内部、バイナリ、基準revisionが
  取得できない場合、大きすぎるファイル（LCS表400万セル超）
- 基準取得で立てたkeepForeverは取得後に戻し、固定版を溜めない。
  SCM表示でも自動マージ可能な両側変更は競合ではなく
  「両側で変更（同期時に自動マージ）」としてローカル変更側に出す。
  判定は内容hash等でキャッシュする
- 検証: merge3単体テスト12ケース（別位置行追加、片側追加、
  末尾追加と最終行変更、同じ行両側変更、同じ位置へ異なる挿入、
  同じ挿入、削除と変更、別行変更、同一変更、改行なし最終行、
  空基準、CRLF保持）全PASS。typecheck / check-i18n / build通過
- mainと旧版ブランチ（legacy/github-io）の両方へ反映する

## ipynb Pythonセル構文ハイライト（2026-12-16）

- 原因: Python TextMate文法（python-default-extension）は登録済みで
  キーワード等は色付いていたが、変数・関数名等のセマンティック
  トークンを出すPyrightのプロバイダselectorと対象判定が
  `scheme: 'file'` のみで、Notebookセルの
  `vscode-notebook-cell` スキーム文書に適用されなかった。
  ノートブックを開いただけではPyrightも起動しなかった
- 修正: LspServerDefinitionへ `supportNotebookCells` を追加し
  Pyrightのみ有効化。selectorへ `vscode-notebook-cell` を追加し、
  セルはノートブックと同一フォルダ内の合成 `.py`
  （`main.ipynb.__code_static_cell_<fragment>_<hash>.py`）として
  既存Pyrightセッションへ渡す（隣接モジュールのimport解決も
  通常の.pyと同じ）。補完・hover・定義ジャンプも同じ経路で効く
- セル間参照: 合成文書には前段のコードセルを前置し、現セルの
  開始行オフセットでセマンティックトークン・診断・補完範囲・
  hover範囲・定義ジャンプ位置を現セル／前段セルへ戻す。
  前段セル編集・セル追加/削除/並べ替えでは後段セルも再同期する。
  自動import等の前段セルへの追加編集は現セルへ適用できないため
  落とす。未保存（untitled）等 `/workspace|/home|/mnt` 外の
  ノートブックは対象外
- アイドル停止判定では `.ipynb` タブをPyright対象として扱い、
  ノートブック表示中にPyrightを止めない
- 検証: ヘッドレスChrome（ローカル配信、PagesのクリーンURLを
  再現する静的サーバ）で main.ipynb を開き、Markdownセル描画と
  Pythonセルのセマンティック色分け（fib/print/range=関数色、
  values=変数色。2つ目のセルのセル間参照 values[-1] 含む）を
  スクリーンショットとspan色ダンプで確認。診断0件
- mainと旧版ブランチ（legacy/github-io）の両方へ反映する

## console出力チャンネル（2026-12-16）

- ページ上・Worker内のconsoleと全エラーを出力チャンネル「console」へ
  出す（src/core/console-channel.ts、設定
  code-static.console.enabled、既定true）。実機でブラウザの開発者
  コンソールが見られない問題への対応。元のconsole動作は壊さず、
  ブラウザコンソールにも従来通り出る
- メインスレッド: main.tsの最初に捕捉を仕掛け、
  log/info/warn/error/debug/trace/assert/count/time/group/table/dir/
  clear等と、window.onerror（未捕捉エラー＋リソース読み込みエラー）、
  unhandledrejectionを拾う。出力チャンネルが作れるまではバッファへ
  溜めて流し込む。形式は `[時刻] [レベル] [発生元] 本文` で、
  Errorはstack全体＋causeチェーン付き、オブジェクトは循環参照・
  深さ上限付きで整形、printf形式（%s等）対応。洪水対策として
  1秒500行超は省略件数だけ出す
- Worker: 生成Blobの先頭へ捕捉コードを注入し
  （worker-blob.tsのcreateModuleWorker/createClassicWorker、
  pyrightは取得テキスト先頭へ注入、Node worker_threads入れ子は
  親経由で中継）、console各メソッドと未捕捉エラー・
  unhandledrejection（stack・cause付き）を
  `{ __codeStaticConsole }` メッセージで転送する。ホスト側リスナーは
  生成直後に登録してstopImmediatePropagationで既存プロトコルへ
  未知メッセージを渡さない（VSCode内部Workerのプロトコルが
  壊れるため。editorWorkerServiceで実測）。対象は
  clang/wasm/elf/python/node/arduino/emulator/clangd/pyrightと
  VSCode内部Worker（editor/TextMate/output/search/notebook）。
  Worker読み込み失敗はホスト側errorイベントでも拾い、
  Worker内捕捉との二重表示は抑止する
- 転送できない範囲: 拡張ホストWorker（iframe内で生成され転送
  メッセージの受け手がメイン側に無い。Web拡張のconsoleは各拡張の
  出力チャンネルとブラウザコンソールに出る）、Service Worker
  （coi-serviceworker）、Webview/プレビューiframe内。
  これらの未捕捉エラーはメインへ伝播する分を捕捉する
- 検証: ヘッドレスChrome（ローカル配信）で各レベル・trace・
  assert・count・time・group、Errorのstack＋cause、未捕捉エラー、
  Promise拒否、リソース読み込みエラー、clangd Workerのwarn転送、
  ブラウザコンソールにも従来通り出ることを確認
- mainと旧版ブランチ（legacy/github-io）の両方へ反映する
## HTTP操作の進捗通知（2026-12-16）

- ユーザー指示「Google Driveの同期ボタンなど、HTTPリクエストを
  飛ばすボタン操作は進捗通知を出す」への対応。共通ヘルパー
  `src/core/progress.ts`（window.withProgress、通知エリア）で
  処理中表示を出し、完了・失敗は従来の通知が担う
- Drive: 手動の同期／アップロード（保存）は一覧取得＋
  「n/総数 ファイル名」の進捗付き。接続（アカウントメニュー
  サインイン含む）・切断（トークン失効）・Picker取り込み
  （上書き確認後に件数付き）・専用フォルダ確認・変更履歴の
  取得／旧版ダウンロード／保持固定切替・SCM手動更新・競合解消
  にも進捗通知を出す。自動保存・定期同期はバックグラウンドの
  ため出さない。変更履歴ツリーの取得はツリー自体の読み込み
  表示に任せる
- git: SCMの同期／Pull／Pushボタンに進捗通知を出し、
  isomorphic-gitのフェーズ・％とサーバーメッセージを表示する。
  cloneは既存の進捗通知（?initgitrepo=）とシェルの端末進捗が
  あるため重複させない
- この変更も旧版ブランチ（legacy/github-io）へ取り込む
## Driveインラインボタン既定非表示（2026-12-16）

- ユーザー指示「Driveのインラインボタンをデフォルトで
  非表示に」への対応。ソース管理viewのGoogle Drive
  ファイル行に出るインラインボタン（変更履歴、競合時の
  マージエディタ）は既定で非表示にする
- 設定 `code-static.drive.showInlineButtons`（boolean、
  既定false）を有効にすると表示に戻る。メニューの
  when条件 `config.code-static.drive.showInlineButtons`
  で切り替える
- 同じ操作は非inline項目としてコンテキストメニューに
  常時残す（変更履歴、マージエディタ、競合採用）。
  エクスプローラーの右クリックからも変更履歴を開ける
- git側のインラインボタン（ステージ／アンステージ）は
  変更しない
- この変更も旧版ブランチ（legacy/github-io）へ取り込む
## SafariでGISが504を返す問題（2026-12-17）

- ユーザー報告: Safariで `https://accounts.google.com/gsi/client`
  が504を返してGoogleログインできない
- 原因の見立て: 504自体はGoogle側／経路の一時障害で、こちらでは
  再現・特定できない。問題は現行の読み込み経路で、静的scriptタグ＋
  30秒ポーリングのため、失敗しても再試行せず、ボタン無効のまま
  英語の「Google libraries did not load」で止まっていた。
  Safariがエラー応答をキャッシュして返し続ける可能性もある。
  認証ページはCOOP/COEPなし（SW素通し）で配信されるため、
  require-corpはこの読み込みには関係しない。ITPもscript読み込み
  自体は止めない
- 対策: GISとPicker用api.jsを動的ローダーで読み、失敗時は
  キャッシュバスター付きURL（`?retry=<時刻>-<回数>`、GISが
  クエリ付きでも動作することを実測）で最大5回、1/2/4/8秒
  バックオフで自動再試行する。各試行に10秒タイムアウト。
  再試行中は回数を表示する
- 全試行失敗時は理由と再試行ボタンを表示する。IDEへerrorは
  送らない（送るとIDE側が待ちを打ち切り、再試行で得たトークンを
  受け取れないため）。タブを閉じればclosedでIDEへ伝わる
- 検証: ヘッドレスChromeで通常経路（実GIS）、504を2回返してから
  成功する経路（キャッシュバスター付き再試行を確認）、常時504で
  エラー表示＋再試行ボタン→手動再試行成功、を確認。
  Safari実機での504再現・解消は未確認
- この変更も旧版ブランチ（legacy/github-io）へ取り込む
- 原因調査（2026-12-17、VMから実測）: `gsi/client` は
  Chrome／Safari macOS／iOS UAいずれも全回200（約250〜900ms、
  約285KB、`Cache-Control: private, max-age=1800`、
  `Cross-Origin-Resource-Policy: cross-origin`）。UAなしのみ403。
  Picker用api.jsも全UAで200。したがってUAによる出し分けや
  require-corpブロック（CORP cross-originのため仮にCOEP下でも
  通る）は原因でない。既知事例でもGIS読み込み失敗はCSP・
  コンテンツブロッカー・origin不一致（400）が主で、504の
  Safari固有事例は見つからなかった。ITPはOne Tapフローに
  影響するがscript読み込み自体は止めない。504はGoogle
  エッジか経路中継（フィルタ／プロキシ、Safariのみなら
  iCloudプライベートリレー経路）の一時障害が最有力で、
  自動再試行＋キャッシュバスターがそのまま効く。
  Safari実機で再発する場合は、プライベートリレーを切る／
  「IPアドレスを表示して再読み込み」で切り分ける
- CDNツールチェーン取得の自動再試行（2026-12-17）: ipynbセル
  実行エラーの原因がpyodide.mjs取得のHTTP 504（CDN自体は正常、
  coi-serviceworkerのfetch失敗時合成504の可能性）だったため、
  `fetchBytesCapped`共用の全取得（Pyodide/clang/ELF/Arduino/
  VSIX/npm tarball/apt等）へ自動再試行を入れた。5xxと
  ネットワークエラー（ボディ読み取り途中含む）は最大5回、
  1/2/4/8秒バックオフ（Retry-After秒指定は最大10秒まで尊重）。
  4xxとサイズ上限超過は再試行しない。ストールタイムアウト
  （60秒無応答）は再試行1回だけ。2回目以降は
  `cache: 'reload'`でHTTPキャッシュを迂回する（GIS対策の
  キャッシュバスターと違い署名付きURLを壊さない）。再試行中は
  console.warnに出し、出力チャンネル「console」でも見える。
  SHA-256照合は再試行後の取得物に対して従来通り行う
- SW側も合わせて修正: ツールチェーンcacheFirst取得は5xx・
  ネットワークエラー時にSW内で最大3回（0.5/1.5秒間隔、
  2回目以降cache reload）再試行してから合成504に落とす。
  fetchBytesCappedを経由しない動的import等の取得にも効く。
  またcacheFirstは`cache: 'reload'/'no-store'`要求時に
  SWキャッシュを引かずネットワークへ行き、成功時は同じ
  キーへ保存する（再試行で古いキャッシュを掴まない）
- GIS 504原因の訂正（2026-12-17、ユーザー報告「Service Workerから
  clientのレスポンスが帰ってきていた」）: 上の「Googleエッジか
  経路中継の一時障害が最有力」は誤りで、504はSW生成だった。
  drive-auth.htmlのナビゲーションはSW素通しだが、スコープ内の
  ページはSW制御下に入るため、ページ内のGIS script取得
  （mode: no-cors）がSafari require-corp時のCORS再取得救済経路に
  入っていた。GIS応答はCORP: cross-originだがACAOを返さないため
  CORS再取得は必ず失敗し、SWが合成504を返していた。対策:
  素通しページ（drive-auth/recovery/privacy、両表記）を
  request.referrerで判定し、そのサブリソース要求も一切横取り
  しない。あわせてrequire-corp救済経路自体も、5xx・例外時に
  最大3回（0.5/1.5秒間隔）再試行してから合成504を返す形にした。
  GIS側の自動再試行（キャッシュバスター最大5回）は、SW修正後は
  本来のネットワーク一時障害への保険として残す。CDN取得の
  自動再試行（fetchBytesCapped最大5回＋SWツールチェーン最大3回）
  も、SW合成504を含む一時障害への対策として対応する
  実装詳細: 素通し判定はページがSWへclientIdを登録する方式
  （`code-static-bypass-client`、source.urlで素通しページか検証、
  読み込み試行ごとに再登録）。request.referrerは
  strict-origin-when-cross-originでクロスオリジン時にパスが
  落ちるため判定に使えず、nonce付きURLをunsafe-urlで漏らす
  方式も避けた。Safari UA＋require-corpのヘッドレスChromeで、
  修正前はGIS取得がSW生成504、修正後はSW素通しで200・
  GIS初期化成功を確認
- Safari実機確認（2026-12-17、ユーザー報告）: SW素通し修正後、
  SafariでGIS 504問題が解消した

## Dropbox APIで既存フォルダを読み込めるか（調査 2026-12-17）

ユーザー質問「dropboxのapiではどうか？」への調査。実装はしていない。
公式ドキュメントを根拠にする。

### 結論

- 可能。ただしGoogle Driveの `drive.file` のような「ユーザーが
  選んだフォルダ配下だけを許可する」権限モデルではない
- Dropboxのコンテンツアクセスはアプリ作成時に二択で決まる。
  App folderは `/Apps/<アプリ名>` 配下のみ、Full Dropboxは
  ユーザーのDropbox全体（既存ファイル・フォルダ含む）へ、
  付与スコープの範囲でアクセスできる。公式もFull Dropboxを
  「既存コンテンツへ定期的にアクセスする必要があるアプリ向け」と
  位置付けている
- したがって既存フォルダを同期対象にするには、Full Dropbox
  アプリとして同意を取り、そのうえでアプリ側が同期対象フォルダを
  1つ選ばせて、その配下だけを操作する設計になる。権限自体は
  Dropbox全体に及ぶため、Drive専用フォルダ方式より広い。
  同期対象を絞るのはアプリの自制であり、トークン漏洩時の
  影響範囲はDropbox全体になる
- 必要なスコープは最小で `files.metadata.read`（列挙・
  メタデータ・リビジョン）、`files.content.read`（ダウンロード）、
  `files.content.write`（アップロード・作成・移動・削除）。
  アカウント表示に `account_info.read` を足す程度で、
  `sharing.*` は不要。スコープを絞っても対象範囲は
  Full Dropboxのままである点に注意

### フォルダ選択UI

- Chooserに `folderselect: true` があり、フォルダ選択自体は
  可能。ただしChooserはOAuthトークンを返さず、選択項目の
  id・名前・リンク（フォルダではpreview／共有リンクのみ、
  directリンク不可）を返すだけ。選択フォルダ配下への
  継続的な読み書き権限は付与されない。共有リンク経由で
  配下を列挙・ダウンロードする読み取り専用の取り込みは
  可能だが、書き戻し同期の基盤にはならない
- 同期用途では、Full Dropboxトークンで `list_folder` を
  ルートから辿る自前のフォルダ選択UIを作るのが現実的。
  Chooserは初期選択の補助にはなっても権限の代替にはならない
- 共有フォルダはマウントされていれば配下として見える。
  Dropbox Businessのチームスペースはルートが別namespaceに
  なる場合があり、`Dropbox-API-Path-Root` ヘッダ対応が
  追加で必要になる。個人アカウントの既存フォルダは
  この問題なし

### 静的ページでのOAuth・CORS

- PKCEが公式に推奨される方式で、対象に「純粋なJavaScriptの
  SPA」が明記されている。app key（client_id）は公開識別子として
  埋め込み可能で、app secretは埋め込まない。
  Developer Consoleで「Allow public clients」を有効化する
- redirect URIは登録値との完全一致が必要で、localhost以外は
  HTTPS必須。pages.devとgithub.ioの両方を使うなら両方の
  redirect URIを登録する。IDE本体のCOOP/COEPとポップアップ
  連携の問題はDrive認証専用ページ方式がそのまま流用でき、
  認証専用ページをredirect先にしてBroadcastChannelで
  IDEへ渡す形が成立する見込み
- `token_access_type=offline` で長寿命refresh tokenが得られ、
  access tokenは短寿命。Drive連携と違い、約1時間ごとの
  再接続は不要になる。反面、refresh tokenをIndexedDB
  （code-static-secrets想定）に保存することになり、
  Full Dropbox権限の長寿命トークンをブラウザに置く
  リスクはDriveの短寿命トークンより大きい。切断時は
  token revokeを呼ぶ
- APIはブラウザJavaScriptからの利用が公式に想定されており、
  CORSプリフライト回避の手順（arg／authorizationをURL
  パラメータ化、Content-Type細工、`reject_cors_preflight`）
  が文書化されている。通常のAuthorizationヘッダ＋
  プリフライトでも成立する。トークンをURLパラメータに
  載せる回避策はログ漏洩の観点で使わず、プリフライトを
  許容するのがよい。Safari require-corp下でのfetch可否は
  実装時に実測が必要

### アプリ公開・審査

- 新規アプリは開発ステータスで、最初は自分のアカウントのみ。
  「Enable additional users」で他ユーザーも接続できるように
  なるが、開発ステータスでは最大500ユーザーまで
- 50ユーザーが接続した時点で2週間の期限が始まり、その間に
  Production承認を受けないと新規接続が凍結される。
  申請自体はいつでも出せるが、原則50ユーザー接続までは
  審査されない（早期審査の例外申請は可能）
- 審査では権限の最小性が見られる。Full Dropboxは
  「既存フォルダ同期」という機能説明とセットでないと
  過剰権限と判断されうる。プライバシーポリシーと
  ブランディング準拠も必要
- 個人利用・小規模配布なら開発ステータスのまま運用可能。
  不特定多数へ広く配る場合は、50ユーザー到達後の
  審査通過が前提になる。Chooserのみの利用は
  Production承認不要だが、上記の通り同期には使えない

### 同期基盤としての部品

- 列挙・差分: `list_folder`（recursive可）＋
  `list_folder/continue` のcursorで、追加・変更・削除の
  差分取得ができる。cursorは長寿命だが失効時は
  409 resetで再列挙が必要。`list_folder/longpoll` で
  変更待ちもできるため、定期ポーリングより低遅延の
  同期が可能
- 競合検出: ファイルごとに `rev`（リビジョン識別子）と
  `content_hash` がある。アップロード時に
  WriteMode `update(rev)` を指定すると、基準revと
  現在revが一致する場合のみ上書きし、不一致なら競合として
  扱える。`strict_conflict` を立てると競合コピー作成や
  自動リネームではなくエラーで返るため、既存の競合提示・
  マージエディタ経路へそのまま接続できる。削除にも
  `parent_rev` 条件が付けられる
- 変更履歴: `list_revisions` でリビジョン一覧、
  `restore` で復元、rev指定ダウンロードで旧版取得が可能。
  DriveのkeepForeverのような固定操作はなく、保持期間は
  プラン依存。履歴ビューは同等に作れる
- アップロード: 単発は150MiBまで、それ以上は
  upload session（チャンク分割）。Driveのresumable uploadと
  同等の位置付け
- パスは大文字小文字を区別せず `path_lower` が正規形。
  ファイルidは移動・リネームで不変なため、リネーム追跡は
  Driveより素直。空フォルダも実体として同期できる

### Google Drive連携との比較・推奨

- 既存フォルダ同期が要件なら、DropboxはDriveでは不可能な
  ことを可能にする。代償はFull Dropboxという広い権限と、
  長寿命refresh tokenのブラウザ保存、Production審査の
  50ユーザー条件
- 逆に専用フォルダで足りる用途では、Driveの `drive.file`
  の方が権限が狭く、既に公開・実機確認まで済んでいる。
  置き換えではなく、既存フォルダを使いたいユーザー向けの
  第二プロバイダとして併用するのが妥当
- 作業規模: 認証専用ページ、APIクライアント、フォルダ選択UI、
  同期エンジン（cursor・rev・content_hash基準）、SCM
  プロバイダ、変更履歴ビュー、アカウント連携まで含めると、
  Drive連携と同程度の新規実装になる。競合判定・自動マージ・
  マージエディタ・進捗通知・大きなボタン等の既存部品は
  流用できるが、プロバイダ抽象化が現状Drive前提のため、
  抽象化リファクタ込みで中〜大規模。アカウント側作業として
  Dropboxアプリ作成（Full Dropbox、スコープ、redirect URI
  両オリジン、Allow public clients）とapp key取得が
  ユーザー側に必要
- 推奨: 既存フォルダ同期の需要が確定してから着手する。
  着手する場合は、同期対象フォルダを明示選択させ、
  対象外パスへの操作をコード上禁止すること、refresh tokenの
  保存・失効・切断時revoke、プライバシーポリシーへの
  Dropbox記載追加を必須条件とする

### 決定: 凍結（2026-12-17）

ユーザー決定「凍結して後で検討」により、Dropbox連携の実装は
凍結する。再開条件はユーザーの明示指示のみとし、それまで
着手・再提案しない。調査結果は本節に残す。

根拠（公式）:
- OAuth・権限モデル: https://docs.dropboxapi.com/dropbox-api/docs/oauth
- 開発者ガイド・Production承認: https://docs.dropboxapi.com/riviera/docs/developer-resources/developer-guide
- Chooser: https://docs.dropboxapi.com/dropbox-api/docs/pre-built-components/chooser
- 変更検出: https://docs.dropboxapi.com/dropbox-api/docs/detecting-changes
- リビジョン: https://docs.dropboxapi.com/dropbox-api/api-reference/user-endpoints/files/list-revisions
- CORS: https://docs.dropboxapi.com/riviera/docs/technical-reference/request-response-formats

## async-vfs-migration の main マージ（2026-12-17）

- `async-vfs-migration` ブランチ（c081f2e 分岐、全段階＋判断事項
  実装）を main へマージした（`8d819ff`）。競合は package.json
  （移行側の依存削除＋main側 markdown-language-features 保持）、
  builtin-extensions / main.ts（console チャンネルと表示登録・
  SAB 判定の両立）、tools.ts（移行側採用。console 捕捉は
  worker-blob 経由で avfs Worker にも効く）、
  node-worker-threads.ts（移行側削除採用）の5件
- main 側の分岐後変更（Drive アカウント・SCM ボタン・ガター・
  .gdignore・マージエディタ・自動マージ・進捗通知・console
  チャンネル・ipynb ハイライト・CDN 自動再試行・SW 素通し・
  プライバシーページ・初期 README 等）は保持する。旧版
  `legacy/github-io` へは移行を取り込まない（凍結確定）
- 並行作業分 `src/workers/node.worker.ts` の未commit変更
  （legacy Node lazy FS 修正）は、移行で同ファイル自体が
  削除されたため対象消滅。パッチは
  `~/workspace/.tmp-qa/node-worker-parallel.patch` と git stash
  に退避した
- Java GUI Worker化（async-vfs-runtime `5ce3c16`）を取り込んだ:
  xwayland モードは Worker 内バックエンドから X プロトコル
  バイト列を MessagePort で main thread の XWayland シムへ
  中継し、共有 FS 直接・Ctrl+C kill 可能になった。
  copy/overlay モードは従来のページ main thread 経路
  （協調 close のみ、スナップショット入出力）のまま
- SAB 未対応環境は IDE を起動せず旧版案内画面で止まる。
  Safari 実機の IDE 側確認（SAB・JSPI・OPFS・
  SharedWorker/Web Locks）は未検証

- pages.dev 反映確認で、jre.data.gz（58.5MB）が Cloudflare Pages
  の 25MiB/ファイル制限を超えデプロイが反映されていないことを
  発見した。20MB×3 分割配置＋取得時結合（fetch 横取り）へ
  変更した。分割ファイルも SHA-256 照合する

## 組み込みシムの型スタブをPyrightへ供給（2026-12-17）

- PySide6 / cv2 は wasm 版が無く pip で入らないため組み込みシムで
  代替しているが、エディタ上では import が解決できず補完・hover・
  診断が効かなかった。シム本体（無注釈）の AST から公開 API
  （_ で始まらないクラス・関数・メソッド・定数・Signal）だけを
  抽出した .pyi スタブを `scripts/gen-shim-stubs.py` で生成し、
  `src/lsp/shim-stubs/` に置く。シム API を変えたら再生成する
  （`--check` で鮮度確認可）。シム未対応 API はスタブにも含めない
- 供給経路: Pyright 起動時に仮想 FS の
  `/__code_static_shim_stubs__/` へ初期投入し、extraPaths の末尾へ
  追加する（ワークスペースや pip 実パッケージを優先）
- Signal は descriptor の戻り型（_BoundSignal: connect /
  disconnect / emit）を補い、`button.clicked.connect` まで補完が
  届く。相対 import の公開名は再輸出として明示する
  （QtWidgets.QAction 等）
- tkinter / threading / queue は typeshed の標準ライブラリ
  スタブが既に解決するため供給しない（シムはサブセットだが、
  型情報の豊富さでは typeshed が勝る。未対応 API でも診断は
  出ない点は制限として残る）
- スタブだけだと reportMissingModuleSource 警告が import 行に
  出るため、空の .py を併置して供給する。あわせて Pyright
  Worker 取得（fetchBytesCapped 経由でなかった）にも 5xx・
  ネットワークエラーの自動再試行（最大5回）を入れた

## 仮想ディスプレイ解像度の固定（2026-12-17）

- 現行は表示タブ側の定数 1280×800 固定で、タブサイズには
  追従せず CSS（object-fit: contain）で表示だけ拡縮していた。
  設定 `code-static.runtime.display.width`（既定1280、
  320〜3840）と `.height`（既定800、240〜2160）で固定値を
  変えられるようにした
- 変更は即時反映（リロード不要）。コンポジタ生成前は生成時
  寸法、生成後は `Compositor.resize` で wl_output の
  geometry/mode/done を bind 済みクライアントへ再通知し、
  最大化/全画面へ configure を送り直し、縮小時はウィンドウ
  位置を画面内へ収める。XWayland シムは既存接続のルート
  寸法・backing を追従させ、新規接続の setup 応答も一致する
- attachCanvas は解像度を canvas から逆算せず、canvas 実寸を
  解像度へ合わせる（表示スケーリングは CSS 側のまま）
- Java 経路: xwayland モードの Worker へ渡す displayWidth/Height
  と copy/overlay のルート要素寸法は設定値を読む。実行中
  Java GUI のルート寸法は起動時固定のため次回起動から効く
- 初期解像度は 640×400（2026-12-17 ユーザー指示で既定値を
  1280×800 から変更）。設定を保存済みのユーザーの値は
  上書きされない（VSCode 設定の既定値変更のみ）
- canvas 描画領域（仮想ディスプレイ、ウィンドウが無い領域）の
  背景は青 `#00f`（同日指示）。canvas 外の余白
  （レターボックス）は表示タブ CSS の暗色 `#202830` のままで、
  描画領域の境界が分かるよう区別する

## async-vfs-runtime seed file の取り込み動作確認（2026-12-17）

- ユーザー実機確認（Chrome）: async-vfs-runtime 公開ページの
  seed file を code-static で取り込み、実行動作確認し成功した

## Drive主ボタンを「同期」に固定（2026-12-17）

- ユーザー指示で、Google Driveプロバイダの大きな主ボタンは
  接続中は状態によらず「同期」を主操作にした。従来は
  アップロード待ちがあると「アップロード（N件）」へ切り替わり、
  主操作が状態で変わっていた
- 件数表示は同期対象件数（ローカル変更＋未同期＋Drive側
  更新）として「同期（N件）」に残す。競合がある場合は
  「同期（競合N件）」を優先表示する
- アップロード単独操作（`code-static.drive.save`、既存
  コマンドID維持）はドロップダウン側へ移した
- 未接続時は同期できないため「Google Driveに接続」を
  主ボタンに維持する

## Java GUI JButton文字の豆腐化修正（2026-12-17）

- async-vfs-runtime 本体・公開リポジトリ（`521ac5f`）の修正を
  `src/avfs/display/java-xwayland-backend.js` へ反映した
- 原因: Swing の文字描画はグリフマスク pixmap（1bpp putImage）を
  stipple とした FillStippled 矩形塗りで来るが、バックエンドが
  setDrawStyle の fillStyle/stipple/tile/tsOrigin を捨てて単色
  塗りしていたため、文字領域が黒帯に塗り潰されていた
- 修正: FillTiled/FillStippled/FillOpaqueStippled パターン塗り
  （tsOrigin 反映）、putImage/getImage の 1bpp 展開・16bpp 対応、
  clip 矩形形式修正と適用・clipMask 対応、copyPlane の
  plane/transparentZero 判定、フォント名の引用
- 検証: ヘッドレス Chrome（ローカル dist）で Swing JButton
  "Click me" が表示タブで読めることを確認。typecheck /
  check-i18n / build / test:avfs（111 pass / 1 skip）通過

## nano起動失敗（terminfo末尾欠落）修正と初期サンプルへJava追加（2026-12-17）

- ユーザー報告: nano が `Error opening terminal: xterm-256color.`
  で起動しない。ヘッドレスChrome（ローカルdist）で再現した
- 切り分け: `/usr/share/terminfo/x/xterm-256color` は overlay
  下層（rootfs-basics.js）から読め、infocmp は解析できるが、
  setupterm を使う nano / tput は失敗、less は
  "terminal is not fully functional" になった。ncurses-base の
  実ファイルを apt で入れると nano が起動したため、同梱
  terminfo 自体が原因と確定した
- 原因: 同梱 terminfo が末尾欠落していた（xterm 3975B /
  xterm-256color 4050B、完全版は 3991B / 4071B。legacy ELF
  Worker 時代から同じ欠落で、移行でそのまま移管されていた）。
  infocmp は読めても setupterm は弾く
- 修正: rootfs-basics.js の同梱 terminfo 2件を完全な
  ncurses-base ファイルへ差し替えた。TERM・TERMINFO_DIRS・
  overlay 経路は正常だったため変更なし
- 初期サンプルへ `Main.java`（fib、javac+java で実行）を追加し、
  seed README へ Java の実行方法を追記した。seed は従来どおり
  ワークスペースが空の初回のみ投入で、既存ファイルは上書きしない

## GUI実行のREADME記載（2026-12-17）

- ユーザー指示で、Wayland仮想ディスプレイとPython/Java/C/ELFの
  GUI実行をREADME.md / README-en.md（実行系へ「GUI実行」節を新設、
  Java GUIの旧記述＝ページ内実行・協調closeのみをWorker実行・
  Ctrl+C kill可能へ訂正）と初期FS seed README（「GUI実行
  （表示タブ）」節）へ追加した
- 解像度設定（既定640×400）、タブ起動・閉鎖・再立ち上げの挙動、
  各実行系の実行方法と制限（シムのサブセット、guestスタブ、
  X11最小対応、GL未対応等）を実挙動に合わせて明記した
- seedは従来どおり初回のみで、既存ユーザーのREADMEは上書きしない

## Python GUIウィンドウ拡大時のクラッシュ修正（2026-12-17）

- ユーザー報告: ウィンドウを横に広げると、tk ではあるサイズ
  以上で `display pool exhausted (16777216 bytes)`、Qt では
  サイズ変更の瞬間に `drawWindow size mismatch: got 257280,
  want 256000` でクラッシュする
- 原因（tk）: Python ブリッジ（bridge.js）の pool アロケータが
  解放ブロックを隣接結合しなかった。拡大リサイズのたびに旧領域
  （新寸法より小さい）だけが空きに溜まって再利用できず、bump
  確保が進み続けて 16MB pool を枯渇させていた。実寸法の上限では
  なく、リサイズ回数に比例する枯渇だった
- 原因（Qt）: PySide6 シムの configure ハンドラがウィンドウ寸法
  だけを更新し、ブリッジ側バッファへ resize を伝えていなかった。
  次回描画で新寸法ラスタと旧寸法バッファが不一致になった
  （tk 側は configure で resize_window を呼んでいた）
- 修正:
  - アロケータ: 解放時の隣接結合＋best-fit、末尾空きで bump を
    戻す。リサイズは領域直後の空き／未使用へのその場拡張、
    収まる場合の領域再利用、断片化時の旧領域解放→再試行を
    行い、確保できなければ旧寸法を保って false を返す
    （例外で落とさない）
  - drawWindow: 描画寸法を受け取り、バッファ寸法と違えば先に
    リサイズを試み、それでも合わなければ行単位で切り捨て／
    余白埋めして現寸法で描く。サイズ不一致では例外にしない
  - Qt configure で resize_window を呼び、描画時に寸法を渡す
    （cv2 も同様）。tk はブリッジ側の不一致許容でカバーする
  - pool SAB を 16MB から 64MB へ拡大（ダブルバッファで
    1920×1080 が約16MB、新旧併存も見込む。未使用ページは
    実メモリを消費しない）
- 仕様として残る上限: 全ウィンドウ合計のダブルバッファが
  64MB を超える寸法（単一ウィンドウで約2896×2896超）では
  リサイズが旧寸法のまま止まり、描画は切り捨て表示になる。
  プロセスは落ちない
- 検証: 単体テスト3件追加（拡大繰り返しで枯渇しない、寸法
  不一致描画、pool 不足で旧寸法維持）。ヘッドレス Chrome
  （ローカル dist）で tk（geometry を 300→1600×600 へ段階拡大）
  と Qt（configure を段階通知し 1600×600 まで）とも完走し、
  pageerror なし。typecheck / check-i18n / build /
  test:avfs（114 pass / 1 skip）通過
- QA 補助: qa-browser.mjs のプロキシ設定に localhost バイパスを
  追加した（ローカル配信 QA がプロキシ経由で空応答になっていた）

## tkinter Scale（スライダー）表示・操作の実装（2026-12-17）

- ユーザー報告: Scale（from_=0, to=100, orient=HORIZONTAL,
  length=200）が表示されない
- 原因: tkinter シムの Scale が最小スタブで、_draw を持たず
  背景色で塗るだけだった。req_size も length / orient を無視し
  固定 160×28 を返し、マウス操作も未接続だった
- 修正: 溝・つまみ・現在値（showvalue）の描画、length / width
  （溝の太さ）/ sliderlength / orient 両方向の寸法、ドラッグと
  溝クリックでの移動、command への文字列値通知（Tk 仕様）、
  resolution への丸め、variable 同期、tickinterval 目盛り、
  label、state=disabled、キーボード（矢印/Home/End/Prior/Next）
  とホイールでの値変更を実装した。coords / identify も追加
- 検証: 単体（表示ピクセル、横・縦ドラッグ、resolution、
  variable、disabled、tickinterval、逆向き範囲、キーボード、
  他ウィジェット回帰）とヘッドレス Chrome（ローカル dist で
  報告コードを実行し、表示タブでスライダー表示とドラッグで
  ラベルが 0→76 へ更新、pageerror なし）を確認した

## cv2: pip実OpenCV＋GUIシム上書き（2026-12-17）

- ユーザー提案「cv2自体はpipで取得し、cv2を上書きするライブラリを
  提供する」を検討・実装した。前提訂正: PySide6と違いOpenCVは
  Pyodide公式パッケージ `opencv-python 4.11.0.86` が存在し
  （pyodide-lock実測、wheel 10.7MB・cv2.so 27MB・Apache-2.0、
  依存numpy）、micropip経路の `pip install opencv-python` で
  取得できる。従来は /avfs-shims がsys.path先頭で実cv2を隠し、
  install後も `cvtColor` 等が使えなかった（実測）
- 実装: シム `cv2.py` 末尾で、sys.path上（シム自身を除く）に実cv2が
  ある場合だけ読み込み（存在確認してからimportし、Pyodideの
  importフックによるCDN自動取得は起こさない）、公開属性を取り込んで
  highgui系15関数だけシム実装へ差し替えた合成モジュールにする。
  `__path__` も実パッケージへ向け `cv2.data` 等サブモジュールが
  解決する。実cv2が壊れている場合は警告してシム単体へ落ちる。
  未導入時は従来どおり表示系のみで、追加ダウンロードは無い
- `opencv_imshow` は互換用に簡素化（import cv2自体が合成済みのため
  再輸出のみ。実cv2未導入時は従来どおりImportError）
- 型スタブ: pip導入後はsite-packages側の実 `__init__.pyi` が
  extraPaths順で優先され、未導入時はシムスタブになるため変更なし
  （gen-shim-stubs --check通過）
- 検証: ヘッドレスChrome（ローカルdist、実CDN）で、未導入時
  シム単体（0.0.0-avfs-shim）→ pip install（約26秒）→
  `cv2.__version__` 4.11.0・cvtColor・GaussianBlur・cv2.data・
  imshow表示（surface 80×60 mapped）・waitKey(500)=-1・
  opencv_imshow互換まで全PASS、pageerrorなし。
  実cv2のimportは数十秒級かかる場合がある（27MB .soのdlopen）。
  QA 3回中1回、pip完了直後の実行でパッケージが未可視
  （numpy/cv2が名前空間扱い）になる事象があり、次回実行では
  正常だった。大型パッケージの共有FSコピー可視性レースと見られ、
  本変更とは独立の既存経路の問題として残る

## Python/C example検証とC相対パス修正（2026-12-17）

- Web検索で探した通常Python example 5件（argparse、sqlite3、
  csv/jsonファイルI/O、クラス継承/dataclass、threading/subprocess）と
  C example 5件（qsort、malloc、struct+ファイル、wordcount、
  連結リスト）を本番pages.devのターミナルで実行した。
  Python 5件とC 4件は問題なし。Cのstruct+ファイルだけ
  `fopen("products.csv","w")` がENOENTで失敗した
- 原因: wasi-libcの初期cwdは'/'固定で、preopenがcwdでも相対パスは
  '/'基準に解決されprefix不一致になる。getcwd()も'/'だった。
  絶対パスは動作していた。環境側の不足と判断し修正した
- 修正: clangの実行ファイルリンク時に、constructorで環境変数PWDへ
  chdirする初期化コードを混ぜる（-shared/-nostdlib/単一出力は除く。
  ユーザーの-std等は初期化コードへ渡さない）。実行側はPWDを
  シェルcwdへ寄せる。あわせてWASI preopenへcwdに加え'/'も追加し、
  cwd外の絶対パス（/tmp等）も解決できるようにした
- 制限: ここでコンパイルしていない既製wasmは初期化コードを持たない
  ため、相対パスは従来どおり'/'基準になる（絶対パスは可）
- 検証: ローカルdistのヘッドレスChromeでgetcwdが
  /home/user/workspace、相対パス書き込み・読み戻し、/tmp絶対パス
  書き込み・読み戻しを確認。test:avfs 114 pass / 1 skip
  （clang統合テストへ相対パスファイルI/Oを追加）

## Node.js example検証とfsストリーム実装（2026-12-17）

- Web検索で探したNode.js example 5件（http.createServerの
  ルーティング/JSON/POST echo、fs.readFileコールバック、
  EventEmitter、async/await+fs/promises、
  stream/promises pipeline+gzip+crypto）をcode-staticで実行した
- 問題2件を環境側の不足と判断し修正した:
  - `fs.createReadStream` / `fs.createWriteStream` が未実装で
    pipeline exampleがTypeErrorになった。AsyncFsClient経由の
    ストリーム（encoding、highWaterMark、start/end、flags、
    autoClose、bytesRead/bytesWritten、open/ready/close）を実装し、
    Readableのバッファ排出後に次のchunkを要求するよう直した
  - 非同期fs（callback/promises）の完了前にプロセスが終了し、
    コールバック内のconsole.logが出力されなかった。非同期fs操作と
    ストリームをtrackActiveで延命するよう直した
- 検証: ローカルdistのヘッドレスChromeで5件とも終了コード0と
  期待出力を確認。httpサーバーはlisten後のプレビューURLへ
  GET（200 JSON）、POST echo（201）、未定義パス（404）をfetchし、
  別ページでプレビューURLを開いてJSON表示も確認した。
  clientsテストへストリームpipe・start/end・延命確認を追加

## tkinter/Qt example検証とシム互換追加（2026-12-17）

- Web検索で探したtkinter example 4件（TkDocs Feet to Meters、
  GeeksforGeeks Simple GUI Calculator、Checkbutton/Radiobutton、
  Canvas楕円）とPySide6 example 3件（Qt公式チュートリアル
  Cannon t6、DataCampウィジェットデモ、QTimerデジタル時計）を
  ヘッドレスChromeの表示タブで実行し、表示・操作・終了を確認した。
  exampleコードはリポジトリへ取り込んでいない
- 見つかったシム不足を修正した:
  - tkinter: gridの`columnconfigure`/`rowconfigure`（weight/minsize
    配分、sticky寄せ）、`grid_configure`等の再設定、
    `winfo_children`、`option_add`/`option_get`/`option_clear`、
    master省略時のデフォルトルート接続、width/heightの文字数/行数
    換算（Button/Entry/Label/Text/Listbox）、Frame要求サイズの
    割当サイズ混入、Checkbutton/Radiobuttonの指標描画と選択意味論
    （Radioはvariable==valueのみ、onvalue/offvalue対応）、
    `StringVar.set`の再描画通知とEntry textvariable同期、
    ルートbindへの`<Return>`等キー配送
  - PySide6: `QGridLayout`、`QLCDNumber`、`QTableWidget`/
    `QTableWidgetItem`、`QTime`/`QDate`/`QDateTime`、スコープ付き
    列挙（`Qt.Orientation`/`Qt.AlignmentFlag`等）、`qApp`組み込み
    注入、`QFont.Weight`/`QPalette`、QWidgetの
    `setFont`/`setPalette`/`setAutoFillBackground`/`setFocusProxy`
  - シムスタブ（Pyright供給用）を再生成し、
    tests/avfs/python-shim.test.jsを追加した
- 検証: 7件とも表示・操作（入力10→3.048m、電卓1・2・=→12、
  チェック切替、Canvas赤楕円、Cannonスライダー+Quitで終了コード0、
  ウィジェットデモのボタンでラベル変化、時計の毎秒更新）と
  終了（Ctrl+C相当130、Quitは0）を確認。pageerrorなし
- 残る見た目の制約（仕様）: 固定ビットマップフォントが実Tk/Qtより
  大きいため、geometry固定の電卓では演算子列がはみ出す、
  ウィジェットデモは窓高が仮想ディスプレイを超え下部が切れる

## 本物のTcl/Tk利用可否の検討（2026-12-17）

- 結論: PyodideのPythonから本物のTcl/Tk（`_tkinter`）を使う経路は
  現状成立しない。自前tkinterシムは維持する。実Tcl/Tkに最も近い
  経路はELF（blink）でDebianの`tclsh`/`wish`を動かす方法で、
  これはtkinterの置換にはならない。実装はしていない（検討のみ）
- Pyodide実測（現行314.0.8）: pyodide-lockの357パッケージに
  Tcl/Tk系は無く（`nltk`のみ）、python_stdlib.zip（2.5MB）にも
  `tkinter`/`_tkinter`/`turtle`は含まれない。Pyodide公式の
  wasm制約文書でもtkinterは「removed modules」に明記されている。
  pip/micropipで後付けできる公式・第三者のwasm wheelも
  見つからなかった
- 自前ビルドする場合の壁:
  - Tk（Unix版）はX11クライアントで、libX11/libXext/libXft/
    libXrender/libXss/fontconfig/freetypeへの依存がある
    （Debian libtk8.6のDependsでも確認）。これら全てを
    PyodideのEmscripten ABI（emscripten_5_0_3）に合わせて
    side module化し、`_tkinter`とCPython標準ライブラリ側
    `tkinter`パッケージも供給する必要がある
  - X11輸送: Pyodideのソケットはブラウザで機能しないため、
    libX11のAF_UNIX/TCP接続をそのままXWaylandシムへは
    つなげられない。SAB/MessagePort経由の輸送差し替えが要る
  - フォント: Xftはクライアント側でグリフを描きRENDER拡張の
    CompositeGlyphsで送る方式で、XWaylandシムにはグリフ集合の
    ハンドラがある。ただしfontconfigのフォント実体・キャッシュ
    供給と、日本語フォント（数MB級）の同梱または取得が別途要る
  - イベントループ: Tkのmainloopはブロッキング前提で、
    現行シムがSAB待ちで成立しているのと同じ土台は使えるが、
    Tcl notifierとX11イベント受信をその待ちに統合する作業が要る
  - 工数感: 上記は移植プロジェクト級（X11クライアント群の
    Emscripten移植＋輸送差し替え＋フォント供給＋ABI追従の
    継続保守）で、シム維持より明らかに重い。Pyodide更新の
    たびにABI再確認も発生する
- Tcl単体（Tkなし）: wasmビルドは存在する。Wacl
  （Emscripten製Tcl分布、wasm約1.4MB、イベントループ・
  Tclライブラリ同梱）があるが古いEmscripten（1.37.9）前提で、
  Tkは含まれない。現行ツールチェーンでの再ビルドは可能と
  見られるが、tkinter用途にはならない。なおELF経路なら
  `apt install tcl8.6`で実tclshがそのまま使える見込み
  （libtcl8.6の.deb約1.0MB、展開約4MB）
- ELF経路の実Tk: `apt install tk8.6`で実wish（libtk8.6の
  .deb約0.78MB、依存libx11-6/libxft2/libfontconfig1/libxss1等を
  合わせても数MB級）が入り、ELFのX11ソケット
  （/tmp/.X11-unix/X0）から既存XWaylandシムへ接続する形になる。
  シムはRENDER/XKB/SHAPE等を持ちGLX/DRI3は名乗らない構成で、
  TkはGLXを必須としないため、成立可能性はある。ただし
  未検証で、fontconfig用フォントの供給、X11リクエストの
  不足分、blink実行速度が論点になる。成立しても得られるのは
  Tclスクリプト用のwishであり、Pyodideの`import tkinter`が
  本物になるわけではない（python3-tkのELFは別CPythonが
  blink上で動く形で、現行Python実行系とは分離する）
- ライセンス: Tcl/TkはBSD形式の緩いライセンスで、同梱・
  再配布の障壁にはならない。障壁はライセンスではなく
  上記の移植量と保守である
- 判断: 自前シム（約3900行、Waylandコンポジタ上に自前
  ラスタライズ）を維持する。実Tkが欲しい場合の次の一手は
  ELF経路で`apt install tk8.6`してwishをXWaylandシムで
  試すこと（未実施）。SDL2経由のTk（AndroWish/undroidwish系）
  をEmscriptenへ移植する案も理論上はあるが、既存の公開
  wasmビルドは見つからず、同程度の移植工数になる

## 本物のQt（PySide6）利用可否の調査（2026-12-17）

- 結論: Pythonから本物のQt（PySide6）を使う経路は現状成立しない。
  自前PySide6シム（約8400行）は維持する。C++ Qt自体は
  Qt for WebAssemblyとして公式対応だが、code-static内で
  ユーザーのC++ Qtコードをビルド・実行する経路も現状は無い。
  実装はしていない（調査のみ）
- PySide6 wasm wheelは存在しない（実測）:
  - PyPI PySide6-Essentials 6.12.1のwheelはwin_amd64 /
    win_arm64 / manylinux x86_64・aarch64 / macosx universal2
    のみ（59〜111MB）。pyemscripten向けは無い
  - Pyodide 314.0.8のpyodide-lock（357パッケージ）に
    Qt/PySide6/Shiboken系は無い。pip/micropipで後付けできる
    公式・第三者のwasm wheelも見つからなかった
  - Qt公式課題PYSIDE-962（Support Qt for Python on
    WebAssembly）は長年open。2023年のPySide MLでは
    「support librariesのビルド方法が見えないためbackburner」
    と明言されている。2025-11のshiboken generator分離など
    前準備的コミットはあるが、リリース物は無い
- 自前ビルドする場合の壁:
  - 必要物は、host側shiboken generator、Qt wasm静的ライブラリ、
    libshiboken/libpyside等のsupport libraries、QtCore/Gui/
    Widgets等のPythonモジュールをPyodideのEmscripten ABI
    （現行emscripten_5_0_3）に合わせたside module化すること。
    Qt 6.12.1の対応Emscriptenは5.0.5で、ABI一致は保証されない
  - Qt for WebAssemblyは静的リンクが既定で、共有ライブラリ／
    動的リンクは6.12でもTechnology Preview（本番利用不可、
    マルチスレッド・Asyncify不可と明記）。Pyodideの
    side module方式と噛み合わない
  - 実行環境: Qt wasmのplatform pluginはDOMのcontainer要素へ
    描画しqtloader経由で起動する前提で、現行Pythonは
    Worker内Pyodide＋Wayland表示タブ構成のため、そのままでは
    接続できない。QApplication::execのブロッキング前提、
    ネストしたイベントループ（QDialog::exec等）には
    Asyncify/JSPIが要る点も統合作業になる
  - フォントはBitstream Vera Sans / DejaVu Sans / DejaVu Sans
    Monoの埋め込みのみで、日本語フォントは別途供給が要る。
    プラグイン（imageformats等）は静的リンク前提
  - 工数感: Qt/Shibokenのクロスビルド基盤構築＋ABI追従の
    継続保守を含む移植プロジェクト級で、シム維持より
    明らかに重い。PYSIDE-962が公式に解けるか、PEP 783の
    pyemscripten wheelが公式配布されるまで待つのが妥当
- C++ Qt（Python経由でない）経路:
  - Qt for WebAssembly自体は公式対応プラットフォームで、
    QtCore/Gui/Widgets/Qml/Quick等が対象。公式の目安サイズは
    Widgets例（wiggly）でgzip 4.3MB / brotli 3.2MB、
    Quick+Charts例でgzip 8.6MB。単体アプリの配布物としては
    現実的な大きさ
  - ただしcode-staticのclangはYoWASPのwasm32-wasip1で
    Emscriptenではなく、moc/uic/rcc・CMake・Qtヘッダ／
    ライブラリも無い。ユーザーのC++ QtコードをIDE内で
    ビルドするにはEmscriptenツールチェーン自体のブラウザ内
    供給か、Qt静的ライブラリ＋moc wasm＋Emscripten ABIでの
    リンク基盤が要り、現行clang実行系とは別物になる
  - ビルド済みQt wasmアプリの実行だけなら、qtloader＋
    container要素を持つ別タブ／iframeで動かす形は成立しうる。
    emscripten-forgeにはqt6パッケージとQtアプリ
    （qt-calculator、sqlitebrowser等、JSPI版）の配布実績が
    ある。ただし表示はWayland表示タブではなくDOM canvasで、
    FSもEmscripten MEMFS側になり共有VFSとは分離する。
    PythonのPySide6置換にはならない
  - ELF経路（aptでQt6ライブラリ＋blink＋XWaylandシム）は
    実Tkのwishと同型で理論上はあるが未検証。依存closureが
    大きく（Essentials wheel実測80MB級）、blink実行速度と
    xcbソフトウェア描画が論点になる。成立しても得られるのは
    C++ Qtアプリであり、Pyodideの`import PySide6`が
    本物になるわけではない
- ライセンス: PySide6/Shiboken自体はLGPLv3/GPLv2/GPLv3または
  商用。ただしQt for WebAssembly（wasm platform適応）は
  公式文書上GPLv3または商用で、LGPL選択肢が無い。静的リンク
  配布と合わせると、IDEへ同梱する場合はGPLv3義務の検討が
  必須になる。emscripten-forgeのqt6はLGPLv3表記だが、
  platform plugin部分の扱いは別途確認が要る
- 判断: 自前シムを維持する。実Qtが欲しい場合の次の一手は
  (1) ビルド済みC++ Qt wasmアプリ（emscripten-forge配布物等）を
  別タブで実行する経路の試作、または(2) ELF経路でaptの
  QtWidgetsアプリをXWaylandシムで試すこと。Python経路は
  PYSIDE-962／公式pyemscripten wheelの出現を待つ

## 初回起動workspaceを~/workspaceに（2026-12-17）

- 従来は実体 /home/user/workspace を /workspace シンボリックリンク
  経由で開き、workspaceファイル（実体
  /home/user/workspace.code-workspace）も起動のたびに
  folders=[/workspace] で上書きしていた
- ユーザー指示で、初回起動時に開くワークスペースを実体
  ~/workspace（/home/user/workspace）に変更した。workspaceファイルが
  無い（または空の）ときだけ folders=[/home/user/workspace] で作成し、
  既存ファイルは保存済みのワークスペース選択（folders・settings等）
  として上書きしない。初期エディタ（main.c / README.md）も
  保存済みfolders先頭のパスに合わせる（初回は ~/workspace 配下）
- seed投入先（実体 ~/workspace）・ターミナルcwd・シェル初期cwdは
  従来どおり実体パスで整合。/workspace リンクは互換用に残し、
  LSP・SCM等の /workspace 前提経路もそのまま（aliasPathsで両経路通知）
- 検証: ヘッドレスChrome新規プロファイルで初回起動し、
  workspaceFolders=/home/user/workspace、workspaceファイル内容、
  seed投入、初期タブ2件が実体パスであることを確認。続けて
  folders=[/workspace]+独自settingsへ書き換えてリロードし、
  foldersとファイル内容が上書きされないことを確認。pageerrorなし。
  typecheck / check-i18n（1030キー）/ build通過

## シンボリックリンク解決の環境別検証（2026-12-17）

- ELF以外の実行環境で、相対・絶対・チェーン・ディレクトリ・
  `..`を含むリンク、リンク経由書き込み、リンク作成、リンク切れ・
  循環リンクのエラーを本番pages.devのヘッドレスChromeで検証した
- シェル（cat/ls/cd・リダイレクト追記）、Python（open/import）、
  Node.js（fs/require/ESM import）、C/WASI（fopen/readlink/lstat/
  symlink）、Java（Files.readString/createSymbolicLink）は全て
  リンク先へ解決し、書き込みもリンク先へ反映された。リンク切れは
  ENOENT相当、循環はELOOP相当（Python/Cはwasi errno 44/32、
  JavaはNoSuchFileException/FileSystemException）で妥当
- 見つかった問題: `ls -la`が循環リンクのstat（ELOOP）で中断し、
  以降のエントリが表示されなかった。シェル側でstat失敗を
  エントリ単位で握り、循環リンクはリンク自体（`名前 -> 先`）を
  表示するよう修正した（`ls -l 循環リンク`単体も同様）

## tkinter Frame.propagate 実装（2026-12-17）

- tkinterシムに `pack_propagate` / `grid_propagate` / `propagate`
  （pack/grid両方へ効く一括指定）を実装した。引数なしで現在値を返す
- pack/gridで独立に効くTk仕様どおり、propagate(False)の配置方式の
  子は要求サイズへ伝播しない。Frameはpropagate有効な子があれば
  子駆動の要求サイズになり、propagate(False)では指定width/heightを
  保つ。propagate(True)で子駆動へ戻る
- 検証: 単体テスト（pack/grid両方、pack_propagateがgridの子へ
  効かないこと含む）を追加しtest:avfs 115 pass / 1 skip。
  ヘッドレスChrome（ローカルdist、実CDN）でpack 160x70・
  grid 180x80のFrameが幅620の子ラベルに引きずられず指定サイズを
  保つことを表示確認。pageerrorなし。
  typecheck / check-i18n（1030キー）/ build通過

## シム未実装APIの警告応答（2026-12-17）

- tkinter / PySide6 / cv2 / threading シムで、未実装メソッド呼び出しが
  AttributeError でプログラム全体を落とす代わりに、print で警告
  （標準エラー、`warning: <クラス>.<メソッド> is not implemented in
  the code-static shim; ignoring`）して None を返し続行できるように
  した。共通基盤は `python-shim/_avfs_unimplemented.py`
- 無差別に吸い込むと hasattr が常に True になり機能検出やシム内部の
  分岐（QtQml の `hasattr(widget, 'text')` 等）が誤動作するため、
  応答するのは各シムが「実在するが未実装」と明示した既知リストの
  名前だけに限る。リストに無い名前・`_` 始まり・dunder は従来どおり
  AttributeError。モジュール属性も同様で、未実装クラス名
  （tk.Spinbox、QFileDialog、cv2.CascadeClassifier 等）は生成・
  静的メソッド呼び出しで警告する代替クラスを返す
- 警告は (所有者, 名前) ごとに初回のみ。Worker が実行ごとに
  警告済み集合を空にするため、再実行では再び警告が出る
- cv2 は実 OpenCV 合成時は実属性が優先され警告応答へ来ない。
  opencv_imshow / 合成判定の hasattr は実体判定へ変え、未実装応答に
  吸われないようにした。threading は公開APIがほぼ揃っているため
  旧別名（currentThread 等）と Lock 旧名が対象。あわせて CPython
  終了処理が呼ぶ `threading._shutdown` 互換を追加した
- 型スタブ: モジュール `__getattr__` をスタブへ入れると Pyright が
  任意属性を許して未対応APIの診断が消えるため、生成スクリプトで
  除外した（QGuiApplication は明示 import で解決）。未対応APIは
  従来どおりスタブに含まれず、エディタ上では診断が出る
- 検証: 単体テスト追加（警告初回のみ・hasattr非干渉・各シム）。
  ヘッドレスChrome（ローカルdist、実CDN）で tkinter/PySide6/cv2/
  threading の未実装呼び出しが警告 print + None で続行し、
  pageerror なしを確認

## 自前実装モジュールの import 時警告（2026-12-17）

- 自前実装モジュールを import / require した時点で、その旨を警告する
  ようにした。Python は tkinter / PySide6 / cv2 / threading が
  print（標準エラー）、Node.js は http / https（疑似サーバ）/
  child_process / worker_threads / crypto / zlib / stream / events /
  buffer が console.warn（標準エラー）。いずれも標準出力を汚さず、
  モジュールごとにプロセス（実行）内初回のみ
  （`warning: '<名前>' is a code-static shim implementation, ...`）
- 警告文は未実装API警告と同形式の英語固定で、i18n カタログ対象外
  （シム側 print と同じ扱い）
- Python はシム本体ではなく Worker が builtins.__import__ を
  ラップして検出する。threading は Worker が常時先行 import する
  ためシム本体で print すると全実行で出てしまうこと、PySide6 が
  内部で tkinter シムを読むため二重警告になることを避けるため、
  ユーザーコード（ワークスペース・相対パス・<string>/<cell> 等）
  からの直接 import のみ警告し、シム内部・標準ライブラリ・
  site-packages 経由では出さない。import 成功後に警告するため
  import 失敗時は出ない。importlib.import_module 経由は対象外
- cv2 は実 OpenCV（pip opencv-python）合成時も highgui 系が
  シムのため警告対象とする
- Node.js は require（createModuleSystem）と ESM import / 動的
  import（node-esm）の両経路で検出する。node: 前置と
  stream/promises 等のサブパスは親モジュール名へ寄せる。
  Buffer のグローバル利用（import なし）では出さない
- 検証: Node単体テスト追加（require/ESM import/動的import、初回のみ、
  標準出力に混ざらないこと）。test:avfs 118 pass / 1 skip、
  typecheck / check-i18n（1030キー）/ build通過。ヘッドレスChrome
  （ローカルdist、実CDN）で Python 4件・Node require 9件・ESM 2件の
  警告と、警告対象をimportしない実行で警告が出ないことを確認

## ELF・rootfs overlay のシンボリックリンク解決修正（2026-12-17）

- ELF 実行でリンクが解決できない報告を受け切り分けた。ワークスペース
  内の相対・絶対・チェーン・ディレクトリリンク、リンク経由書き込み、
  実行ファイル自体がリンクの場合、execve でリンク先を実行する場合は
  いずれも解決できていた（リンク切れは ENOENT、循環は ELOOP）
- 失敗していたのは rootfs overlay 下層（tar / 静的ツリー）のリンク:
  絶対リンクはマウント相対パスとして誤解決され ENOENT になり、
  中間コンポーネントのディレクトリリンク（相対・絶対とも）も
  辿られず配下が ENOENT になっていた。blink 側は lstat/readlink で
  自力解決するため一部は隠れていたが、capability の stat/open や
  シェル・Python・Node 経由では失敗していた
- OverlayProvider にパス解決を実装した。途中コンポーネントの
  symlink（上層・下層とも）を辿り、絶対リンクは mountPrefix 配下
  ならマウント相対へ直し、マウント外（/usr 配下から /etc 等）は
  コア VFS へ委譲する。リンク切れ symlink への O_CREAT はリンク先
  を作り、循環は ELOOP。デーモンの rootfs overlay と clang sysroot
  overlay の両方へ mountPrefix / external を渡す
- 検証: overlay 単体テスト追加（絶対・マウント外・中間ディレクトリ
  リンク、循環、リンク切れ作成、リンク配下書き込み）。
  test:avfs 119 pass / 1 skip、typecheck / check-i18n（1030キー）/
  build通過。ヘッドレスChromeで自作 static ELF からワークスペース・
  rootfs 上層の各リンク読み書きと execve を確認

## ELF経路の実tkinter（python3-tk）検証（2026-12-17）

- 結論: 成立しない。Linux用Python＋python3-tkをELF（blink）経路で
  動かす方式は、importとTkウィンドウ生成までは到達するが、
  ラベル描画とmainloopで落ちるため実用にならない。自前tkinter
  シム維持が妥当で、READMEへユーザー向け手順は書かない
- 実測（本番pages.dev、ヘッドレスChrome、永続プロファイル）:
  - `apt install python3-tk`（Debian stable）: 依存閉包60
    パッケージ、.deb計24.3MB、展開83.1MB。レジストリ登録51件で
    完了（残りは同梱扱い）。VM経由のworkers.dev取得は1〜2分/
    パッケージと遅く、実応答をローカル中継したミラーでも
    展開込みで約15分（並行負荷あり）。取得先設定
    `code-static.apt.mirrorUrl`は起動時のみ反映される
  - `/usr/bin/python3.13 --version`: Python 3.13.5、5.7秒
    （2回目。初回9.8秒）。`import tkinter`: TkVersion 8.6、
    30.3秒（2回目。初回193.6秒、rootfs staging込み）
  - 速度: fib(20) 2.21秒、単純ループ20万回 60.24秒、
    RSS約19MB。blink解釈実行のため通常Python処理も実用速度
    ではない（fib(25)＋200万回ループは600秒で未完）
  - `tk.Tk()`生成は成功（14〜20秒）。しかし
    - Label作成でfontconfig経由のフォント解決に入り
      SIGXCPU（終了コード152）。`FONTCONFIG_FILE`を
      ワークスペースの最小fonts.confへ向けても同じ
    - ラベルなしでもmainloopで
      `Tcl_WaitForEvent: unable to start notifier thread`
      SIGABRT（134）。DebianのTclはスレッド有効ビルドで、
      notifierスレッドをpthreadで起こせないblinkでは
      イベントループが回らない
    - 表示タブへsurfaceはmapされず、入力・終了の確認には
      至らなかった
  - フォント: 依存でfonts-dejavu-core/monoは入るが、
    `/etc/fonts`配下がEIO（kind未定義）で読めず
    fontconfig既定設定が読めない。日本語は
    fonts-noto-cjk（.deb 55MB）が別途必要で、成立性以前に
    サイズが大きい
- 判断: 壁は3つ（Tcl notifierスレッド、fontconfig/SIGXCPU、
  blink実行速度）。いずれもELF基盤側の課題で、tkinter用途の
  ためだけに直す規模ではない。実Tkが欲しい場合もwishは
  同じnotifier問題に当たる見込み。Pyodide側シムが正規経路

## tkinter本家配線＋日本語フォント反映（2026-12-17）

- async-vfs-runtime本体・公開リポジトリ（87f5cd3）のtkinter本家
  配線と、日本語フォント実装（forks/tkinter/FONT-JA.md、dist-font/
  隔離成果物）をcode-staticへ引き継いだ。noxft版は取り込まず
  Xft版のみ採用（日本語可・AA有りで上位互換）
- 取り込み: `src/avfs/display/{x11-bridge,x11-pump,tkinter-mode}.js`
  （+型宣言）。ホスト側組み立て（本体python-display.js相当）は
  既存のdisplay-tab.ts python分岐へ統合し、native時のみX11 SAB
  チャネルプール（4本）をspawn前に発行してattachX11Pumpで既存
  XWaylandシムへ中継する。managerはdisplayTkinter/
  displayX11Channelsをworkerへ受け渡す。Jupyterセッションも同じ
  経路（カーネル生成時のモードで固定、切替はカーネル再起動後）
- 資産: `public/tkinter/`へ同梱（同一オリジン、native実行時のみ
  遅延取得＋SHA-256照合）。`_tkinter...so` 4,537,442バイト、
  `tk-assets.zip` 5,053,077バイト（fonts/にNoto Sans CJK JP /
  Mono JPサブセット4面＋fonts.conf＋OFLライセンス含む）。
  合計約9.58MB、各ファイルともCloudflare Pages 25MiB/ファイル
  制限内。実行時envはDISPLAY/TCL_LIBRARY/TK_LIBRARYに加え
  `FONTCONFIG_FILE=/tkassets/fonts/fonts.conf`とLANG既定ja
- 設定 `code-static.runtime.python.tkinter`（shim/native、ja/en
  i18n）。当初は資産約9.6MBの初回取得とnative使用後worker破棄
  （次回Python起動が冷起動）のコストから既定shimとしたが、
  日本語表示確認後、ユーザー指示（2026-12-17「native既定で
  よい」）で既定をnativeへ変更した。保存済み設定値は上書き
  しない。日本語はJIS第一水準核＋補遺5,003点までで、
  サブセット外は豆腐、IME未対応、serifはsansへ寄せる。
  shimは明示切替で利用できる
- native使用後のworkerはwarm poolへ戻さない（reusable:false。
  Tcl interpとX接続残留のため）。資産取得・照合失敗時と
  X11チャネル無し時は警告してshimへ落とし実行を続行する。
  import時の自前実装警告はnativeでは出さない
- 検証: 単体テスト追加（tkinter-mode優先順位、X11チャネル/
  pump生成・close）。ヘッドレスChrome（ローカルdist、実CDN）で
  native実行し、Label/Button/Entry/ttkの日本語描画、Button
  実クリック（ラベル更新）、Entry実キー入力（初期値+abc123）、
  タイトルバー×closeで終了コード0、pageerrorなし（既知の
  `Cannot read properties of null (reading 'parent')`のみ）。
  続けてshimへ戻して通常実行が終了コード0で完走することも確認
  （worker再生成＋shim回帰）
- EntryでBackspace／Leftを押すとPyodide fatal error
  （`RuntimeError: null function`）で固まる不具合を修正
  （2026-12-19）。原因はキー変換ではなく、Entryのクラス
  バインディングが呼ぶ`tk::startOfCluster`／`endOfCluster`等の
  ICU連携コマンド。libicuが無いのにC実装コマンドが登録され、
  関数ポインタがNULLのまま呼ばれていた。`tk-assets.zip`内の
  `tk9.0/tk.tcl`で、ICU連携5コマンド
  （`endOfWord`／`startOfNextWord`／`startOfPreviousWord`／
  `endOfCluster`／`startOfCluster`）をTclフォールバックで
  常に上書きするよう変更し、zipのサイズ／SHA-256ピンを更新。
  結合文字等の書記素クラスタ単位の削除・移動は行われず、
  文字単位になる。あわせてXWaylandシムのevdev→keysym変換で
  Home／Prior／End／Next／Insert／DeleteがX keycode前提の
  番号になっておりDeleteがPriorとして届いていたため、
  evdev番号（102／104／107／109／110／111）へ修正した

## SAB localhost TCP/UDP（2026-12-17、async-vfs-runtimeから引き継ぎ）

本体 async-vfs-runtime（公開リポジトリ e92c90d / 6f6b6d9、
docs/net-sockets.md）で実装・検証済みの SAB localhost
TCP/UDP を code-static へ反映した。ELF AF_INET 対応も含む。

- 中核 `src/avfs/net/sockets.js`: ホスト側 SocketRegistry
  （main thread、ProcessManager が1つ保持し全プロセスで
  1つの localhost 名前空間を共有。accept 待ちキュー backlog
  既定16、中継ポンプ）。ゲストは起動時にソケットスロット
  8個を事前配布（1スロット=TCPリング対64KiB×2＋UDP
  データグラムリング対64KiB×2）。制御は SAB 同期 RPC、
  データ面はリング直接読み書き。`spec.net`（既定
  wasi/elf/node/python で有効、false で無効）。
  常駐ゲスト（Jupyter カーネル）用に
  `ProcessManager.serveNetChannel()` を追加し、カーネル
  生成時に netSab/netSlots を渡す（セル間保持、再起動で
  張り替え、カーネル破棄で解放）
- TCP: ストリーム型、リング容量がフロー制御、
  listen/accept/connect、切断・半閉鎖伝播。UDP: 順序固定、
  長さプレフィックス付きレコードで境界保持、宛先不在・
  受信満杯はドロップ、送信満杯は block/drop/error 選択可。
  アドレスは 127.0.0.1 のみ（localhost/0.0.0.0 同等、他は
  EADDRNOTAVAIL）。外部接続なし。ポンプ中継のため
  ゼロコピーではない
- 接続先: Node `net`/`dgram`（非ブロッキングポーリング。
  netClient がある環境では http 疑似の net を実 net で
  上書きし、無い環境では従来の疑似 net＋dgram 明示エラー）、
  Python `socket` シム（bind/listen/accept/connect/sendall/
  recv/sendto/recvfrom/shutdown、settimeout/setblocking、
  create_connection/create_server/socketpair。threading
  併用可、表示チャネル無しでも常時設置。シム本体は
  ?raw import で worker へ同梱）、C/WASI（avfs_net 拡張＋
  guest スタブ socket.h/socket.c を sysroot overlay の
  /usr/include・/usr/share/avfs-guest へ供給。WASI fd 統合、
  sock_recv/send/shutdown/accept）、ELF（blink fork 資産
  public/blink-fork/ を hostnet/hostepoll 入り dist へ更新。
  AF_INET6 は同一 localhost へ写像、poll/select/epoll 対応）
- 引き継ぎ時の修正: close 時に相手 rx が満杯だと未中継分が
  捨てられ、並行負荷下で ELF echo 200,000 バイトの末尾
  3,392 バイトが欠落した。close RPC で相手が読むまで
  待って流し切る（最大5秒、linger 相当）よう変更し、
  pending が残る間は EOF を出さないよう drainSync を修正
- 制限: 同時ソケット8個/プロセス（超過 EMFILE）、IPv6実体/
  DNS/ブロードキャストなし、TCP bind 遅延（EADDRINUSE は
  listen 時）、blocking 待ち中シグナル割り込み不可（ELF）、
  Node nested Worker 子には net チャネル不達、Python
  fileno()=-1 で select/asyncio fd 経路未対応、Java 未対応。
  README / README-en / 初期FS README へ記載
- 検証: test:avfs 149件中145 pass・4 skip（Python socket
  単体は worker が Vite 前提 .ts/?raw import のため Node
  ハーネスで起動できず skip、ブラウザ QA で代替）。
  中核・Node・C/WASI・ELF の各テスト（実 ELF TCP echo
  200,000 バイト、プロセス間通信、UDP 双方向、エラー・
  poll/select/epoll）通過。ヘッドレス Chrome（ローカル
  dist、実CDN、--ignore-certificate-errors）で Node TCP
  server＋Python client echo 5,000 バイト、Node UDP＋
  Python client、C/WASI server＋Node client、ELF server＋
  ELF client、ELF server＋Node client を確認、pageerror
  なし。typecheck / check-i18n（1031キー、未使用0）/ build
  通過、dist 25MiB 超ファイルなし

## PySide6 本家（Qt 6.12.1）任意有効化【2026-12-17】

本体 async-vfs-runtime forks/pyside6 で完成した PySide6 本家
分離パッケージ（QtCore/QtGui/QtWidgets のみ、Qml/Quick 対象外、
自前プラットフォームプラグイン avfs が Wayland ワイヤを SAB
リング＋pool SAB で既存コンポジタへ直接接続、app.exec() は
Atomics.wait で Worker 内成立）を code-static へ反映した。
ライセンス整理はユーザー指示で一旦無視し、対応ソース同所配置
だけ維持する。

- 配置: `public/pyside6/6.12.1+pyodide314.0.8.r2/` へ分離配置
  （manifest.json は成果物と同一バイト列、SHA-256 pin
  `50494904...` を toolchain.ts に固定。wheel 13,392,266 B は
  Cloudflare Pages 25MiB/ファイル制限内。対応ソース tarball
  73,811,272 B は制限超のため `corresponding-source/` へ
  20MB×4 分割配置し、結合手順・結合後 SHA-256 を同 README に
  記載。ローダー `pyside6-loader.mjs`、LICENSE、NOTICE.md も
  同所）。git へは分割部品のまま直接追加する（Git LFS は
  Cloudflare Pages が LFS オブジェクトを取得できないため不採用。
  リポジトリは約 87MB 増える）
- 日本語フォントは r2 から wheel 同梱（tkinter 本家と同じ
  Noto Sans CJK JP / Mono JP サブセット 4 面、import 時に既定
  設定）。ホスト側フォント配置・env 設定は不要。サブセット外
  文字（第二水準の大半、絵文字）は豆腐、IME 未対応
- 設定 `code-static.runtime.python.pyside6`
  （disabled 既定 / shim / native）。disabled では
  `import PySide6` 時に有効化を促すメッセージを標準エラーへ
  出し ImportError で止める（meta_path finder。表示なし実行・
  importlib 経由も止まる）。shim は従来の自前シム、native は
  実行時のみローダーを動的 import し manifest pin 照合 →
  wheel 取得・照合・展開 → import 確認まで行う。取得・有効化
  失敗時は警告して shim へフォールバック。native 使用後は
  worker を warm pool へ戻さない。Jupyter はカーネル再起動後に
  設定が効く（有効化は session-init 時）
- 配線: display-tab が native 時のみ Qt 用 SAB チャネル
  （pool 64MB）を spawn 前に発行（qt-display-bridge.js 移管）、
  manager/tools 経由で python worker へ渡す。worker は有効化の
  間だけ /avfs-shims を sys.path から外しシム import 済み
  モジュールを落としてからローダーを呼ぶ（本家が sys.modules に
  残るため path 復帰後も本家が使える。QtQml 等は本家に無く
  import エラーになるのが正しい native 挙動）
- 付随修正: PySide6 シムが tkinter シム内部 API（_text_size 等）を
  使うため、tkinter=native 時はシムファイルを直接読むよう
  `_avfs_display.tk_shim()` を追加（従来は shim PySide6 +
  native tkinter の組合せで AttributeError になっていた）
- 制限: QSettings の IDB 永続化無効、QOpenGL*・ドラッグ等の
  asyncify 前提経路未検証、表示無効設定時は native でも
  有効化されない（表示チャネル必須）
- 検証: typecheck / check-i18n（1036キー、未使用0）/ build、
  test:avfs（pyside6 mode・qt bridge 単体追加）。ヘッドレス
  Chrome（ローカル dist、実CDN、--ignore-certificate-errors）で
  既定 disabled の import 停止＋有効化案内、native で
  QWidget/QPushButton 日本語表示（ラベル・ボタン・タイトル）、
  実クリック CLICKED 1、QTimer tick、close→EXEC_RC 0、続けて
  shim 実行 SHIM_EXEC 0（worker 再生成）を確認、pageerror なし。
  dist 25MiB 超ファイルなし

## 表示タブの拡大縮小・フィットボタン（2026-12-17）

- ユーザー指示で、表示タブ画面表示の左下に拡大（10/9倍）・
  縮小（9/10倍）・フィットボタンをオーバーレイ配置した。
  現在倍率（%）もボタン間に表示する
- 倍率1がフィット（タブの大きさに一致する内接表示、従来の
  object-fit: contain 相当）。canvas の CSS 寸法を
  内接矩形×倍率で明示し、拡大時は stage ごと広がって
  スクロールで全域へ届く。ズーム時はビューポート中心の
  論理位置を保ち、フィットで倍率1・スクロール原点へ戻る。
  倍率は 10%〜1000% に制限。タブサイズ変更・解像度変更
  （canvas 実寸変更）へ追従し、ボタン操作後は canvas へ
  フォーカスを戻す
- 入力座標変換は従来どおり canvas の実表示矩形
  （getBoundingClientRect）基準のため、倍率によらず論理座標へ
  正しく写る（直接経路・postMessage フォールバック・タッチ
  とも）。単体テストでズーム表示矩形の変換を確認
- 検証: typecheck / check-i18n / build / test:avfs、
  ヘッドレス Chrome（ローカル dist）で初期100%→拡大111%→
  123%→縮小111%→フィット100%復帰、矩形比10/9、左下配置、
  ズーム後 canvas クリックでフォーカス維持、pageerror なし

### canvasリサイズ仕様変更（2026-12-17、同日ユーザー指示で置換）

- 上記の表示倍率ズームは廃止。拡大/縮小ボタンは表示
  スケーリングではなく仮想ディスプレイの解像度そのものを
  比率維持で10/9倍/9/10倍に変える。フィットボタンは
  高さを基準に解像度幅をVSCodeタブ表示領域の比率へ合わせる
  （幅 = 高さ × タブ幅/タブ高さ、高さは不変）
- 計算は `src/display/resolution.js` に切り出し単体テスト対象。
  上下限は設定の minimum/maximum と同じ幅320〜3840・
  高さ240〜2160。拡大/縮小が限界に当たる場合は比率を崩さず
  限界までの倍率へ切り詰め、限界では無変更。整数丸めのため
  比率には1px未満の誤差が出る（640×400→711×444→640×400）
- ボタン操作は Webview からホストへ依頼し、即時反映
  （wl_output mode 再通知・X ルート追従・canvas 実寸変更）の
  うえ設定 `code-static.runtime.display.width/height` へ
  Global で書き戻す。ボタン間の表示は倍率（%）から現在の
  解像度（例 640×400）へ変更。書き戻しは幅・高さ2回の
  update になるため、設定変更通知からの反映は250msデバウンス
  して片方だけの中間値（例 640×444）で比率が崩れる競合を防ぐ
  （QAで実測）。canvas の CSS 表示は従来どおり
  タブ内接矩形への拡縮のみで、入力座標変換は実表示矩形基準の
  ため解像度変更後も正しい

## tkinter / PySide6 自前シム撤去（2026-12-17）

- ユーザー指示で Python シムの tkinter.py と PySide6/ 一式を撤去。
  tkinter は本家 Tcl/Tk 固定（設定
  `code-static.runtime.python.tkinter` は廃止。保存済み値は無視され
  壊れない）。PySide6 は本家のみで設定は disabled（既定。import
  時に有効化を促して止まる）/ native の2値（保存済み shim 値は
  disabled へ寄る）
- 資産取得・有効化失敗時のシムフォールバックは無くなった。
  tkinter は警告のうえ `import tkinter` が失敗し、PySide6 は
  disabled のまま import が有効化案内で止まる（実行自体は続行）
- PySide6 型スタブ供給も撤去（cv2 スタブは維持）。未実装警告・
  import 警告の対象から tkinter / PySide6 を外した（cv2 /
  threading / socket シムは維持）。cv2 トラックバーは tkinter
  シムのラスタ依存をやめ自前矩形描画にした（ラベル文字は出ない）
- 検証: typecheck / check-i18n（1035キー、未使用0）/ build、
  test:avfs 146 pass・4 skip。ヘッドレス Chrome（ローカル dist、
  実CDN）で本家 tkinter の日本語表示・実クリック・Entry 入力・
  close 終了、本家 PySide6（native）の日本語表示・実クリック・
  QTimer・close 終了、既定 disabled と保存済み shim 値の
  有効化案内を確認

## pygame-ce 配線（2026-12-17）

- 本体 async-vfs-runtime（公開リポジトリ commit f888159）で検証済みの
  pygame配線を code-static へ反映。Pyodide 公式パッケージ
  pygame-ce 2.5.7（SDL 2.32.10、wheel 約1.5MB、CDN取得・資産同梱不要）
- SDL ビデオ初期化は Worker 内で fatal error になるため、
  `src/avfs/display/python-shim/pygame.py` ラッパが表示チャネルの
  有無によらず `import pygame` を受け、実 pygame-ce を読み込んで
  display / event / key / mouse の入出力面だけを差し替える。
  `display.set_mode` は実 Surface＋Wayland ウィンドウ、
  `flip`/`update` は BGRA を commit して入力を取り込み、
  `event.get`/`poll`/`wait` はブリッジ入力を pygame Event へ変換する。
  表示チャネルが無い実行（表示設定無効・SAB不可・アタッチ失敗）でも
  ラッパが受け、`pygame.init()` は display を失敗として数えて
  `(1, 3)` を返し、`display.set_mode()` は `pygame.error` になる。
  以前はラッパ未設置で実 `init()` が SDL fatal error
  （ReferenceError: screen is not defined）で Worker ごと落ちていた
  （2026-12-19 ユーザー報告・表示無効で再現して修正）。
  Surface のみの利用は表示なしでも可
- worker はコードが pygame に触れる場合（-c のコード、スクリプト本文、
  モジュール名、ノートブックセル）に `loadPackage('pygame-ce')` を
  先行取得する。取得失敗時は警告のみで実行を続ける
- 実 pygame-ce ラッパのため、import 警告・未実装警告の対象には
  含めない（自前実装ではない。差し替え面は display/event/key/mouse
  のみで、描画・sprite・font・transform・time は実物）
- 制限: mixer 音声未対応（`pygame.init()` は `(2, 2)`）、
  `Surface.convert()` / `convert_alpha()` エラー（代替 `copy()`）、
  OpenGL / fullscreen / grab / IME 未対応、日本語フォント同梱なし
- 型情報（2026-12-19）: Pyodide 公式 wheel に .pyi が無く Pyright で
  pygame が未解決だったため、同版 2.5.7 公式 wheel 収録の公式 .pyi
  50 件を `src/avfs/display/python-shim/pygame-stubs/pygame/` へ
  同梱（LGPL-2.1+、THIRD_PARTY_NOTICES.md に明記）。公式 .pyi が
  無い colordict / sysfont は最小スタブを補った。avfs-files zip
  （1.2.14）で実 FS へ展開し、Pyright 初期投入＋extraPaths
  （pygame.py シム本体より優先）で供給する。旧版には pygame 自体が
  無いため対象外
- 検証: `tests/avfs/python-pygame.test.js`（偽の実 pygame-ce＋
  ブリッジで差し替え面と入力変換を確認）、typecheck /
  check-i18n / build、ヘッドレス Chrome（ローカル dist、実CDN）で
  set_mode・draw・sprite・font・flip、実クリックとキー入力、
  close からの QUIT 終了を確認

## UIスクリプトのファイル化（2026-12-17）

- Webview内スクリプトを埋め込み文字列から独立ファイル
  （`*.webview.js`）へ切り出し、ホスト側TSが Vite の `?raw`
  import で読み込んで HTML へ埋め込む形へ変更（ユーザー指示）。
  対象: 表示タブ、Arduinoシリアルモニタ／プロッタ、diagram.json
  エディタ、エミュレータ部品ビュー、部品カタログ、collabチャット、
  プレビュータブ、PDFビューア、Worker console捕捉prelude
- 設定値（i18n文字列等）はスクリプト本体へ補間せず、
  `src/core/webview-script.ts` の `webviewConfigScript()` で
  `window.__codeStaticConfig` へ渡す。スクリプトは
  `<script type="module">` で実行し、末尾の `export {}` で
  モジュールスコープにする（部品カタログは `window.CATALOG` /
  `window.rowPins` へ公開して共有）
- 型検証: `tsconfig.webview.json`（checkJs）＋
  `src/webview-globals.d.ts`（acquireVsCodeApi等）を追加し、
  `npm run typecheck` で本体と合わせて検査する。埋め込み文字列
  時代に閉じ括弧欠落が配信まで素通りした前例（表示タブズーム）
  の再発防止。パース回帰テストも全ファイル対象へ更新
- ファイル化しなかったもの: 設定値注入の1行script（config自体）、
  Worker生成Blobのimport 2行（URL補間のみ）、preview-host
  サブモジュールのlivereload snippet（別リポジトリ単体配信）、
  public/*.html（元々独立ファイル）

## 同一オリジンプレビューのJS実行拒否（2026-12-17）

- 同一オリジン版プレビュー（`code-static.preview.hostUrl` 空欄、
  および別オリジンホスト接続失敗・新規タブ転送上限からの
  フォールバック）は、既定で配信コンテンツのJavaScript実行を
  拒否する（ユーザー指示）。SW（coi-serviceworker.js）が応答へ
  ヘッダCSP `script-src 'nonce-…'; script-src-attr 'none';
  worker-src 'none'; object-src 'none'` を付け、インライン/外部/
  イベントハンドラ/javascript: URL/Workerを止める。ライブリロード
  スクリプトだけは応答ごとに生成するnonceで通すため、保存時の
  自動更新は拒否中も効く
- 許可は明示的な設定変更のみ: 新設
  `code-static.preview.sameOrigin.allowScripts`（boolean、既定false）。
  有効化すると従来どおりJSがIDEと同一オリジンで動く（信頼できる
  自分のコード専用）。設定変更は配信中セッションへ即時反映し
  （SW登録更新＋プレビュータブ再描画）、再配信は不要
- 警告と導線: 同一オリジン版の開始時に警告通知（「設定を開く」
  ボタン付き）を出し、プレビュータブにも警告バナー＋設定ボタンを
  常時表示する。どちらも設定画面を当該設定キーで開く
  （workbench.action.openSettings）
- 別オリジン版（既定のpreview host）は従来どおりJS実行可能で、
  この設定の影響を受けない。Node.js http疑似サーバ配信も対象外
  （同一オリジンモードのpreviewではない）
- セッション登録はCache Storageへ `{root, allowScripts}` で永続化。
  旧形式（root文字列）はJS拒否として読む

## Google Drive同期対象をworkspace/gdriveへ変更（2026-12-17）

- ユーザー指示により、ローカル同期対象をワークスペース全体から
  `workspace/gdrive`（実体 `/home/user/workspace/gdrive`）配下のみへ
  変更した。対象は固定で、設定では変更できない（対象切替時の
  削除伝播事故を防ぐため）。Drive側専用フォルダ名の設定
  `code-static.drive.folderName` は従来どおり
- `gdrive` が無い場合は接続時・一覧取得時に作成する。
  `.gdignore` は `workspace/gdrive/.gdignore` へ移し、旧
  `workspace/.gdignore` があれば内容を引き継ぐ（旧ファイルは消さない）。
  SCM表示・quickDiffガター・変更履歴・Picker取込先・履歴復元先も
  `workspace/gdrive` 配下に合わせた
- 既存の基準状態（baseline）は `localRoot` 識別子を持たない旧形式を
  破棄し、初回同期として扱う。旧対象のファイルが「ローカルで削除」と
  判定されてDrive側へ削除伝播することはない（Drive側ファイルは
  `gdrive` へダウンロードされ、両側に同名があれば通常の競合・
  自動マージ判定になる）

## cv2表示系をcv2_imshowへ分離（2026-12-17）

- ユーザー指示により、表示系シムを `cv2` ではなく
  `cv2_imshow` ライブラリとして提供し、実 opencv-python の
  cv2 と競合しない形にした。従来の合成方式（シム cv2 が実 cv2 を
  読み込んで highgui 系を差し替える）は廃止
- `import cv2` は実 OpenCV（`pip install opencv-python`）に
  委ねる。表示は `from cv2_imshow import imshow, waitKey`。
  実 OpenCV が無くても cv2_imshow の表示だけは使える。
  `opencv_imshow` は cv2_imshow の互換エイリアス
  （実 cv2 のパッチはしない）
- 警告文面（英語固定、i18n カタログ対象外）:
  - `import cv2_imshow`: 表示専用シムである旨と、画像処理は
    `pip install opencv-python` して `import cv2` を使う旨
  - `import cv2` 成功: 実 OpenCV である旨と、表示は
    cv2_imshow を使う旨（実 cv2 の imshow/waitKey は使えない）
  - `import cv2` 失敗（未導入）: pip install と、表示だけなら
    cv2_imshow が使える旨を案内してから例外を再送出
- 型スタブは `cv2.pyi` を廃止し `cv2_imshow.pyi` を生成・供給
  （実 cv2 は site-packages 側の実スタブが解決する）。
  README / README-en / 初期FS README へ反映した

## PySide6有効化後の型スタブ供給（2026-12-17）

- ユーザー指示により、設定 `code-static.runtime.python.pyside6=native`
  の場合にPySide6の型情報をPyrightへ供給するようにした
- 入手方法の検討: 本家wheelには.pyiが同梱されていない。旧シムスタブ
  （shim撤去で削除）はシム公開APIの部分集合で実APIとの差異が大きい
  ため再利用せず、同版PySide6-Essentials 6.12.1公式wheelから
  QtCore / QtGui / QtWidgets の.pyiを抽出（本家パッケージの収録範囲に
  合わせた3モジュールのみ。`__init__.pyi` はその公開範囲に合わせて
  作成）し、`public/pyside6/<版>/stubs.zip`（224,395 B、SHA-256固定）
  として同所配置した
- native有効時のみ遅延取得・SHA-256検証・展開してPyright仮想FSへ
  初期投入し、extraPathsへ追加する。disabled既定では取得も供給も
  しない（import自体が有効化案内で止まるため、補完だけ効く状態に
  しない）。取得失敗時は警告してスタブなしでPyrightを起動する
- 設定切替時は起動中のPyrightを自動再起動して反映する
  （未起動なら次回起動時に反映）

## cv2_imshow import時の実cv2自動書き換え（2026-12-17）

- ユーザー指示により、`import cv2_imshow` 時に実 cv2 が導入済みなら
  cv2 の highgui 系関数を cv2_imshow の実装へ内部で自動書き換える
  形にした。`import cv2` の後に `import cv2_imshow` しても、
  先に `import cv2_imshow` してから `import cv2` しても
  （前者は内部で cv2 を読み込むため）`cv2.imshow` / `cv2.waitKey`
  が表示タブへ出る
- 書き換え対象は `PATCHED_CV2_FUNCTIONS` の15関数:
  imshow / waitKey / waitKeyEx / namedWindow / destroyWindow /
  destroyAllWindows / setMouseCallback / resizeWindow / moveWindow /
  setWindowTitle / getWindowProperty / createTrackbar /
  getTrackbarPos / setTrackbarPos / setTrackbarMax。
  画像処理関数は触らない
- 元の関数は `cv2_imshow.original_cv2_functions` と
  `cv2.__avfs_original_highgui__` へ退避し、
  `cv2_imshow.restore_cv2()` で戻せる。再 patch も可能で、
  二重 patch で退避済み元関数を上書きしない
- 実 cv2 未導入時は書き換え対象が無く、cv2_imshow 単体表示は
  従来どおり使える。実 cv2 の読込失敗時も警告のうえ単体表示を残す
- 警告文面を整合させた: `import cv2_imshow` は書き換え済みか
  未導入かを出し分け、`import cv2` は書き換え済みならその旨、
  未書き換えなら `import cv2_imshow` での書き換えを案内する
- 型スタブへ `PATCHED_CV2_FUNCTIONS` /
  `original_cv2_functions` / `patch_cv2` / `restore_cv2` を追加
  （生成スクリプトが注釈付き代入も拾うよう拡張）。
  README / README-en / 初期FS README へ反映した

## Safariメモリ急増・無操作時ペイント負荷の調査と修正（2026-12-17）

- ユーザー実測: Safari無操作で全体30% CPU（ペイント62.2%）、
  tkinterテスト→Qtテストでメモリ3GBへ急増（Chrome約950MB）
- 原因1（リーク）: `attachSabChannel` のポンプは c2s リング待ちで
  止まっており、`close()` が待ちを起こさなかった。Worker終了後も
  ポンプが接続と pool SAB への参照を保持し、Python実行のたびに
  pool SAB がリークした。`SabRingReader.close()` で待ちを起こし、
  `ClientConnection.close()` で buffers を解放するよう修正。
  ELF用X11読みループも同様に起こす。回帰テスト追加
- 原因2（常時ペイント）: 表示タブのフォールバック経路
  （直接canvas接続が使えない環境）が無条件に100ms間隔で
  toDataURL(PNG)＋postMessageしていた。描画があった時だけ
  最大10fpsで送り、同一フレームは送らない形へ変更
- 原因3（SAB実メモリ）: Python pool SAB が一律64MB、Qt native時
  さらに64MBで、Safariでは未使用分も占有しやすい。解像度比例
  （画素×64B、下限16MB・上限64MB。既定640×400で約16MB）へ変更し、
  Qt pool も同寸にした。pool不足時の拡大リサイズは旧寸法維持
- 残る疑い: SafariのWorker破棄後のwasm/SABメモリ返却遅延、
  OPFS同期ハンドル、warm pool事前起動（Python×2）の常駐分。
  実機でtkinter→Qt順の推移確認が必要

## SafariでPython冷起動が頻発する問題の修正（2026-12-18）

- ユーザー実測: メモリリークは解消したが、SafariでGUI不使用でも
  「Pythonをロード中…（初回のみ）」が頻発する
- 原因: 表示有効時（既定）はPython実行のたびに本家tkinterの
  資産配置とX11ブリッジ設置が行われ、`guest.tkinterNative` が
  立つ。終了時の再利用判定がこのフラグだけで一律
  `reusable:false` としていたため、tkinterをimportしていない
  GUI不使用実行でも毎回Workerが破棄された。warm pool（既定2）の
  補充は非同期でPyodide再ロードを伴うため、補充が追いつかない
  Safariでは冷起動表示が頻発する。直近のSABポンプリーク修正・
  pool SAB解像度比例化とは独立の経路
- 修正: 再利用判定を `src/avfs/display/python-reuse.js` へ切り出し、
  終了時の `sys.modules` に `tkinter` / `tkinter.*` / `_tkinter`
  がある場合だけ破棄する。資産配置・ブリッジ設置だけのWorkerは
  次runで新チャネルへ張り替えて再利用する。終了時にX11ブリッジを
  外し、前runのSABチャネル保持も残さない。PySide6 nativeは
  ローダーがimport確認済みのため従来どおり一律破棄
- 回帰テスト: `tests/avfs/python-reuse.test.js`（未import再利用、
  import済み破棄、PySide6 native破棄）
- 残る冷起動要因: warm Workerのアイドル破棄（10分）、再利用20回・
  ヒープ256MB超のリサイクル、Safariのメモリ圧迫によるWorker終了。
  これらは補充で隠れる範囲であり、実機で間隔を変えて確認する

## nano/find/tar/zip/unzip/vi/vim 単一deb化（2026-12-18）

- 指示: aptで探して単一debパッケージにする。初期FS組み込みは別検討
  のため組み込まない
- Debian 13 (trixie) stable amd64 の依存閉包は16パッケージ、
  deb合計7,675,556 B、展開後約27.9MB
  （nano 8.4、findutils 4.10.0、tar 1.35、zip 3.0、unzip 6.0、
  vim-tiny 9.1.1230 + vim-common、libncursesw6、libtinfo6、
  libpcre2-8-0、libselinux1、libacl1、libbz2-1.0、libc6、
  libgcc-s1、gcc-14-base）
- 単一化可。削減版は libc6 / libgcc-s1（同梱資産で満たされる）、
  gcc-14-base（ドキュメントのみ）、locale/man/info等を除き、
  copyrightは保持。展開後約7.2MB、gzip deb約2.9MB。
  全入り版はxzで約7.4MB
- vi / vim リンクは alternatives の maintainer script が作るため
  data.tar には無い。単一deb側で vim.tiny へのリンクを明示する
- 圧縮はgzip。xz版はIDE側で xz-decompress のCDN取得が要り、
  取得失敗（実測 HTTP 504）で dpkg -i が止まった
- 生成: `scripts/build-cli-tools-deb.py`（索引から閉包解決、
  SHA-256照合、マージ）。成果物はリポジトリへ入れず
  `~/workspace/your_files/code-static-cli-tools_1.0+debian13_amd64.deb`
- 検証: pages.dev 本番で dpkg -i（99ファイル、19リンク）後、
  nano --version、find、tar作成/一覧、zip作成、unzip -l/-p、
  vi/vim --version が全て終了コード0

## pyserial（serial）シム（2026-12-18）

- 調査実測: 実 pyserial 3.5 は pure Python で wheel 配置自体は
  可能、`import serial` も成功する（serialposix が選ばれる）が、
  `/dev/tty*` の実 fd 前提のためブラウザ内ではポートを開けず、
  `serial.tools.list_ports` は emscripten 未対応で ImportError。
  WebSerial との接続経路は実 pyserial 側に無い
- 対応: socket シムと同方式の自前シムを `/avfs-shims/serial` へ
  設置し、site-packages の実 pyserial より優先する。実体は
  ホスト側 WebSerial（既存 Arduino WebSerial 資産と同じ
  navigator.serial）へ SAB 同期 RPC + 受信リングで中継する
  （`src/avfs/serial/web-serial.js`、配線は
  `src/serial/web-serial-host.ts`）。Python 実行・Jupyter・
  subprocess 委譲子へチャネルを発行する
- API: `Serial`（open/close/read/readline/read_until/write/flush/
  reset_*_buffer/in_waiting/dtr/rts/break_condition/cts/dsr/ri/cd/
  send_break、timeout・inter_byte_timeout 意味論）、
  `serial_for_url('loop://')`、`serial_for_url('arduinosim://')`、
  `serial.tools.list_ports.comports()`
  （許可済みポートを `webserial:<番号>` で列挙）。型スタブは
  gen-shim-stubs.py で生成し Pyright へ供給。import 警告対象
- arduinosim://（2026-12-18 追加）: Arduino エミュレータ
  （avr8js）の Serial と通信する。Python 側 `ArduinoSimSerial`
  が backend 指定で同じ SAB チャネルへ open し、ホスト側
  （web-serial.js）がエミュレータ端点へ接続する。端点は
  arduino.ts が `src/serial/arduino-sim.ts` のレジストリへ登録
  し、web-serial-host.ts がチャネル発行時に参照する（循環
  import 回避）。送信バイトはスケッチの Serial 入力
  （serialInput）へ、Serial 出力バイトは rx リングへ流れる。
  シリアルモニタ等とは併存し、複数プロセスが同時に購読できる。
  エミュレータ未起動（スケッチ未読み込み）では open が
  SerialException。実行中にエミュレータが終了すると read は
  EOF、write はエラー（再開後は開き直す）。baudrate 等の設定は
  無視、信号線は固定値（cts/dsr/cd=true、ri=false）。実ポート
  とはプロセスあたり排他。スケッチ読み込み中は list_ports に
  `arduinosim://` も列挙する。なお avr8js の writeByte は受信中
  （rxBusy）のバイトを落とすため、エミュレータ側 Serial 入力は
  キュー化して受信完了ごとに流す形へ修正した（モニタの行送信
  でも2バイト目以降が欠けていた）
- ポート選択: open 時に通知ボタンを出し、クリックで
  requestPort ピッカーを開く（ユーザー操作必須のため）。
  ポート名は任意文字列でよく、許可済みは `webserial:<番号>` で
  ピッカー無しに開ける。設定変更（baudrate 等）は同じポートを
  閉じて開き直す
- 制限: 同時に開ける実ポートはプロセスあたり1つ、WebSerial は
  Chrome / Edge デスクトップのみ（Safari / Firefox は
  navigator.serial 自体が無い）、xonxoff / dsrdtr と mark / space
  パリティ未対応、fileno() は -1（select / asyncio 不可）、
  Arduino モニタ接続中は同じポートを同時に開けない
- 検証: `tests/avfs/python-serial.test.js`（偽 SerialPort で
  list/open/write/受信/signals/close/再open、非対応ブラウザ、
  偽エミュレータ端点で arduinosim:// の未起動エラー/list/open/
  write/受信/排他/終了時エラー、ホスト CPython + 偽ブリッジで
  シム API）。実機ポートでの送受信は未検証

## 初回起動FSへの遅延追加（2026-12-18訂正）

- 訂正指示: 遅延ロードはコマンド初回実行時の取得・展開ではなく、
  初回起動時に「追加ファイルをダウンロードしています」の通知を
  出しながら `~/workspace/<file>` へファイルを追加するだけの
  初回起動FS遅延追加機能。`code-static.apt.lazyCliTools` 設定と
  シェル `demos` コマンドの遅延ロード機能は撤去した
- 対象: `code-static-cli-tools_1.1+debian13_amd64.deb`
  （3,090,406 B、nano / find / tar / zip / unzip / vi / vim / make）と
  `code-static-demos-1.0.0.zip`（1,048,229 B）。同一オリジン
  `public/cli-tools/` / `public/demos/` から取得し、サイズと
  SHA-256 pin（`src/core/initial-files-core.js`）を照合して
  `~/workspace/` 直下へファイルとして追加する。展開はしない。
  debは `dpkg -i`、デモzipはdeb導入後に `unzip` で展開する
- 実装: `src/core/initial-files.ts` がworkbench起動後に進捗通知
  （`window.withProgress`）を出して不足分だけ取得する。
  既存ファイルは `writeBytesIfAbsent`（`wx`）で上書きしない。
  完了マーカー（localStorage `code-static.initialFiles.v1.completed`）
  を付けたら以後は通知も取得もしない（削除されても再追加しない）。
  既存プロファイルでもマーカーが無ければ一度だけ不足分を追加し、
  両ファイル既存なら通知・取得なしで完了扱いにする。
  複数タブ同時起動はWeb Locksで1本にまとめる
- 失敗時: 完了扱いにせずエラー通知を出す。再試行ボタン、または
  次回起動で不足分だけ再試行する（取得自体は既存の自動再試行付き）。
  専用設定は無い
- debの出所・ライセンス: `public/cli-tools/README.md`
  （copyrightはdeb内 `usr/share/doc/` に保持）

## ELF uplatex / TeX拡張の可否（2026-12-17調査）

- 結論: ELF（blink）でuplatexを現状のユーザー手順として使うのは
  成立しない。LaTeX Workshopも動かない。実装したのはLaTeX
  ハイライト（`@codingame/monaco-vscode-latex-default-extension`
  41.0.0、展開687,867B、MIT）の同梱のみ。
- uplatex依存閉包（Debian stable、現行apt規則で計算）:
  texlive-lang-japanese構成で105パッケージ、.deb計177.0MB、
  展開610.9MiB、約2万ファイル。dvipdfmx実体は最小構成に含まれる。
  ブラウザ実測（ローカル中継ミラー、並行負荷あり）では取得は速いが
  展開が律速で、25分で4パッケージのみ（lang-japanese単体約15分）。
  数十分〜1時間超級。
- さらに現行apt/dpkgの不足が重なる: Provides未解決で仮想
  perlapi-5.40.0依存により96件導入後に必ず失敗する。閉包に
  dash/coreutils/bash等（Essential前提）が無く生成スクリプトが
  動かない。maintainer scriptを実行しないため.fmt/ls-R/
  kanjix.mapが生成されず、そのままでは
  `I can't find the format file 'uplatex.fmt'!` で失敗する。
- 生成手順自体はネイティブchrootで検証済み: 断片連結で
  fmtutil.cnf/updmap.cfg作成、language.datコピー、mktexlsr、
  fmtutil-sys --byfmt uplatex（CPU 18.8秒、fmt 1.97MB）、
  kanji-config-updmap-sys haranoaji＋updmap-sysで、jsarticle
  最小文書のDVI生成とdvipdfmx PDF化（22,153B、CPU 0.35秒）を確認。
  ブラウザ内euptex実行・コンパイル速度は未実測（VM過負荷で
  IDE再起動不可のため）。fmt生成はblinkでは分〜数十分級の見込み。
- 成立させるにはIDE側支援が要る: Provides解決、Essential相当の
  補完、apt展開の高速化、TeX生成物の自動作成（fmtは事前生成配布が
  望ましい）。代替wasm TeX（SwiftLaTeX/Tectonic/busytex）は
  euptex/uplatex非対応で、jsarticle互換が必須ならELF経路しかない。
- LaTeX Workshop（James-Yu.latex-workshop 10.20.1、vsix
  7,737,869B）はmainのみでbrowserエントリが無く、VSIX経路は
  「Web拡張ではありません」で拒否、ギャラリー経路は150秒で
  完了しなかった。mathematic.vscode-latex、texlab、cloudlatex、
  latex-previewerも全てnode-mainのみで不可。拡張ホストに
  child_processは無く、terminal/tasks APIはNotSupported
  （sendSequenceでシェルへ送る抜け道は実測成功）。
- 動くのは宣言のみのvscode.latex（ハイライト）とweb拡張
  simple-latex-previewだが、後者はwebview資源がCOEP/SW経路で
  遮断されプレビューが空白になる（web拡張全般の課題）。
  PDF表示は内蔵ビューア（pdf.js）が動く。SyncTeXは無い。
- 補完・アウトライン・ビルドボタンは内蔵拡張として実装可能だが、
  ビルドはエンジン不在が本体の問題のため見送り。Typst
  （tinymist web版、wasm LSP+コンパイラ内蔵）はweb完結の組版
  代替候補だが未インストール検証。

## デモプログラム群（2026-12-18）

- 追加実装機能を個別にテストできるデモ群を `demos/` に置き、
  zip（`public/demos/code-static-demos-1.0.0.zip`、1,048,229 B、
  SHA-256 pinは `src/core/initial-files-core.js`）として配布する。
  初回起動FS遅延追加で `~/workspace/code-static-demos-1.0.0.zip`
  へ追加され、展開は利用者が `unzip` で行う
  （シェル `demos` コマンドは撤去）
- 内容: Python（cv2.imshow/tkinter/Qt/socket/serial/pygame/
  threading/subprocess）、Node（http/net・dgram/child_process）、
  C（Wayland/socket/termios、guestスタブ前提）、ELF
  （wayland-demo-app事前コンパイル、x86-64静的、Wayland直接
  プロトコル実装でlibwayland不要）、複合（ctypes+C shared、
  tkinter→Qt subprocess、UDP 40000ハブ方式の4シェルGUI、
  TCP待ち受け/接続切替CLIのC/Node/Python/ELF）
- 生成は `scripts/build-demos-zip.py`（決定的zip）。ELF再ビルドは
  各ソース冒頭の手順（gcc -static）

## 追加実装機能example検証と修正（2026-12-18）

- 機能ごとに5件ずつexampleをWeb検索し最小形で一時実行した:
  C Wayland/termios/ctypes-shared/相対パスI/O/socket 25件、
  tkinter/PySide6/pygame/cv2_imshow 20件、Python socket/threading
  10件、Node http/net/dgram/child_process/worker_threads/
  fsストリーム 30件。計85件。
- termios raw無反応の原因は、stdin/stdoutのtty性を単一booleanで
  表していたため stdoutリダイレクト時にraw入力切替が渡らず、
  canonical行編集のままキー逐次配送されなかったこと。stdioごとに
  tty性を判定する形へ修正（`src/shell/stdio-tty.js`）。
  リダイレクトstdoutはguest libcの全バッファリング対象のため
  ready表示はfflushかstderrが必要。
- PySide6終了後ハングは再現しなかったが、SABポンプがreceive例外で
  停止しc2sリング満杯→teardown書き込みがブロックする欠陥を修正。
- Node互換修正: http Server.close cb、net setTimeout、isIP厳密化、
  dgram stub、Agentオプション保持、stdin Buffer配送、
  worker_threads error/threadId、readline async iterator、
  createReadStream遅延open error。
- C guestスタブへWayland typed wrapperとtermios cfsetspeedを追加。
- numpy/cv2等のC拡張import済みPython workerはwarm poolへ戻さず
  破棄して補充する（単相初期化拡張の再ロード不可対策）。

## ターミナル入力行の折り返し複製修正（2026-12-18）

- 報告: シェルに横幅以上の文字列を打ち込むと行が複製される。
  原因は入力行再描画が `\r` + `\x1b[K`（現在行のみ消去）+ 全文再印字で、
  折り返した上の行が残ること。1文字打つたびに複製が増えていた。
- 修正: `src/shell/line-redraw-core.js` で前回描画のカーソル行
  （プロンプト先頭行からの行数）を保持し、再描画時にその行数だけ
  上へ戻って `\x1b[J` で画面下部を消してから描き直す。文字幅列から
  折り返し・全角文字の行末送り・行末ちょうどの保留折り返しを計算し、
  カーソル位置も行/列で戻す。リサイズ時はxtermリフロー後の
  カーソル行を新横幅で再計算して描き直す。プロンプト新規表示・
  Enter・Ctrl+C/Lでは状態をリセットする（Ctrl+Cは行末へ移ってから改行）。
- 検証: `tests/avfs/line-redraw.test.js`（簡易ターミナルエミュレータで
  200文字入力・途中編集・履歴・境界・全角・リサイズを画面検証）。
  ヘッドレスChromeでも入力・編集・リサイズ・Enter・履歴呼び戻しで
  複製が出ないことを確認した。実行中プロセスへのstdin行編集は
  増分エコーのままで、折り返し行の途中編集は対象外。

## make（ELF）対応（2026-12-18）

- 調査: Debian stable の make 4.4.1-2（deb 463,104 B）の依存は
  libc6 のみで、同梱 glibc で満たされる。`apt install make` で
  導入でき `make --version` は動いたが、レシピ実行は当初
  `make: /bin/sh: No such file or directory` で失敗した
- 切り分け: blink の fork+exec / posix_spawn 委譲自体は静的・
  動的 ELF プローブで動作（/bin/sh -c、file actions、attr 付き
  含む）。GNU make は exec 前にゲスト FS で /bin/sh と PATH 候補
  （/usr/bin/cc 等）の存在を stat するため、実ファイルが無いと
  exec へ進まないのが原因だった
- 対応:
  - rootfs overlay 下層（`src/avfs/vfs/rootfs-basics.js`）に
    組み込みコマンドのプレースホルダ（shebang のみ、実行ビット
    付き）を置く: /bin/sh、/bin/bash、/usr/bin/{sh,bash,cc,c++,
    gcc,g++,clang,clang++,echo,rm,python3,node,...}。apt/dpkg で
    実物を入れれば上層が優先される
  - 委譲 spawn（`src/avfs/process/manager.js`）: システム bin
    パス（/bin・/usr/bin・/usr/local/bin）の実体が無い場合は
    basename で組み込み実行系・シェル組み込みへ寄せる
    （execvp の PATH 候補形にも対応）
  - cc / c++ / gcc / g++ を clang / clang++ へ写像（シェル外部
    コマンド、パイプライン段、委譲子。make の既定 CC=cc /
    CXX=g++ 対応）
  - シェル `sh -c -- 'cmd'`（glibc system() 形）に対応
  - code-static-cli-tools deb へ make を追加し 1.1+debian13
    （3,090,406 B、+137,110 B）とした
- 実測（ローカル dist、ヘッドレス Chrome）: 初回起動追加された
  deb を `dpkg -i` 後、変数・パターンルール・`$(shell)`・
  既定 CC=cc での C コンパイル・リンク・実行（MAKE_HELLO 42）・
  再実行 no-op・touch 後再ビルド・clean が成功。`make -j2` は
  jobserver mkfifo（mknodat 未実装）の警告が出るが直列実行で
  成功する
- 制限: 並列ジョブは実質直列（jobserver FIFO 不可）。レシピ内
  コマンドはシェル組み込み・内蔵実行系・rootfs 導入物のみ
  （sed / awk 等は apt 導入が必要）

## Safariで大きめCファイルを開くとCPU 400%台になる問題の調査（2026-12-18）

- 報告: Safariで `workspace/demos/c/socket_demo.c`（136行）等の
  大きめCファイルを開くとCPU使用率が400%台になる。clangdが原因か。
- 切り分け（ヘッドレスChrome、clangd単体とIDE全体で測定）:
  clangdのアイドルスピンは無い。診断完了後も数秒〜十数秒続く
  高CPUはwasmバックグラウンドコンパイル（V8 ThreadPoolForeground）
  のバーストで、clangd Worker自体の消費は小さい（60秒窓で
  0.4 CPU秒、コンパイルスレッド計約10 CPU秒）。その後は0〜2%。
  semanticTokens/full・編集では再発せず、LSP再送ループも無い。
  実行コードパスが多いファイルほど長く、socket.h解決可否は無関係。
  IDE全体でもアイドル平均5%でスピン無し。初期main.c自動オープンで
  起動直後からclangdが起動しバーストが走る点も確認した。
- Safariの400%台は、コア数の多いMacでJSCのwasmコンパイル
  スレッドが並走すれば同種の現象として説明可能。
  実機報告（2026-12-18）でも、Cファイルを開くと数秒300%台→
  20%台で落ち着く形で、恒常的な高CPUではなく開いた直後の
  数秒が重いことが確認された。wasmコンパイルのバーストで
  説明がつき、スピン・再送ループ説は棄却。残る課題は
  バーストのピーク・長さの緩和のみ。
  追加実機報告（同日）: pythonコマンド初回読み込み時も
  CPU 280%台まで上がる。ChromeでもCファイルを開いた時・
  python初回読み込み時に約2秒280%台を出すとのことで、
  Safari固有ではなくwasm読み込み・コンパイル全般の現象。
  ただしSafariの方が持続時間・率とも高い（Chrome約2秒
  280%台、Safari数秒300%台→20%台）。JSCのwasmコンパイル
  並列度・コードキャッシュ効き方の差とみられる。
  clangd/Pyodideとも初回ロード時のピークは避けられず、
  緩和は同時ロードの回避と解析スレッド制限まで。
- 緩和: clangdの非同期スレッドを `-j=2` に制限（既定は
  hardwareConcurrency分。解析側CPUピークの上限）。
  あわせてguestスタブのヘッダ（socket.h/termios.h/wayland等）は
  実FS path（`/usr/include/...`）からclangdへ供給する形
  （全スタブ実FS path化で導入）で解決し、デモ類の誤診断
  （socket_demo.cで21件）を解消した。

## 同梱ファイル zip 化と実 FS 展開（2026-12-18）

- 従来 JS が `?raw` で取り込んで FS へ供給していたファイル群
  （C guest スタブ `src/avfs/guest/` 13件、Python シム
  `src/avfs/display/python-shim/` の .py 14件、初期 FS シード
  `src/sample-workspace/` 15件。計42件・297,383 B）を zip 化し、
  `public/avfs-files/code-static-avfs-files-1.0.1.zip`
  （98,023 B、manifest.json 同梱。1.0.1 で arduinosim シムと
  PySide6 import トリガー化のシード README 変更を取り込んだ）として同一オリジンに置く方式へ
  移した。生成は `scripts/build-avfs-files-zip.py`（決定的 zip）。
  内容を変えたら version を上げて再生成し、
  `src/core/avfs-files-core.js` の bytes / sha256 を更新する
  （`tests/avfs/avfs-files.test.js` が zip とソースの一致を検証し、
  再生成忘れを検出する）。
- 起動時（`src/core/avfs-files.ts`）にサイズ・zip SHA-256・
  manifest のファイルごと SHA-256 を照合して実 FS の管理
  ディレクトリ `/home/user/.local/avfs-files/`
  （guest/ python-shim/ sample-workspace/ manifest.json）へ展開
  する。マーカー（manifest.json）の version + zip sha256 が現行と
  一致し全ファイルが存在すれば取得しない。更新時は管理下で
  未変更のファイルだけ書き換え、利用者が書き換えたファイルは
  上書きせず警告する（マーカーに旧ハッシュを残し次回も検出）。
  削除されたファイルは再取得して補う。複数タブ同時起動は
  Web Locks で展開を1本にまとめる。
- 供給経路の意味論は従来どおり: guest スタブはデーモンが
  sysroot overlay 下層へ混ぜ込み（`/usr/include/` と
  `/usr/share/avfs-guest/`。apt 導入分が上層で優先される点も
  同じ）、Python シムは worker が共有 FS から読んで MEMFS の
  `/avfs-shims` へ設置し、シードはワークスペースが空のときだけ
  投入する。変わったのは実体の置き場所（JS バンドル内文字列 →
  実 FS 管理ディレクトリ）だけ。
- zip は SW プリキャッシュ対象（vite.config.ts）なので
  インストール後のオフライン起動でも展開できる。取得失敗時は
  既存の展開済みコピーがあればそれを使い、無ければ警告して
  起動を続ける（シード・guest・シムが欠けるだけ）。
- サイズ実測（同一 HEAD 基準の前後ビルド比較）: assets 合計
  82,131,841 → 81,837,074 B（-294,767 B）。zip 97,401 B を
  加えた dist 全体でも -197,222 B。vfs-daemon Worker チャンクは
  200,608 → 64,215 B。初回展開はヘッドレス Chrome 実測で
  起動フック到達まで約7秒（IDE 起動全体。zip 取得1回、再訪時は
  取得0回を確認）。Python シム import（threading/socket/serial）
  と guest termios.c をリンクする clang コンパイルの成功も確認。
- 制限: 管理ディレクトリのファイルを直接編集しても、次回更新時に
  上書きはされないが、guest ヘッダの overlay 反映は sysroot
  マウント時（clang 初回実行時）に読むため、編集後の再読込は
  デーモン再起動（リロード）後になる。Python シムも worker 設置
  時点の内容で固定される（従来の ?raw でも同じ）。

## PySide6 importトリガー読み込み（2026-12-18）

- 従来は設定 `code-static.runtime.python.pyside6=native` の
  Python 実行では、import の有無によらず起動時に wheel
  （約13.4MB）を取得・展開・import 確認し、
  「PySide6 native (GPL-3.0-only) enabled: Qt ...」を表示して
  Worker も一律破棄していた。これを `import PySide6` を
  トリガーとする読み込みへ変更した。native でも未 import の
  実行では取得・読み込み・表示・Qt ブリッジ設置のいずれも
  行わず、Worker も再利用できる。import した実行だけ従来どおり
  破棄する。
- 方式: sys.meta_path 先頭の finder
  （`src/avfs/display/pyside6-import-gate.js`）が
  PySide6 / shiboken6 / _pyside6_wasm の最初の find_spec を
  捕捉し、ホスト側コールバックで取得・展開を完了させてから
  PathFinder へ委譲する。`import PySide6` /
  `from PySide6 import ...` / importlib.import_module /
  subprocess 子（子プロセス側で同じ finder）/ Jupyter セルで
  同じ経路になる。disabled 時は従来どおり import 時に
  有効化案内を出して ImportError で止める。
- 同期 import の中で非同期取得を待つ切り分け:
  JSPI（pyodide.ffi.run_sync）が使える実行（スクリプト / -c /
  -m / Jupyter / threading シムのスレッドは runPythonAsync の
  promising スタック上）では、非同期ローダーの Promise を
  run_sync で待つ。JSPI が無い実行（REPL の同期 push、Safari 等）
  では、ローダーへ追加した同期版 API
  （`enablePySide6Sync`、同期 XHR + 純 JS SHA-256 照合）で
  ブロッキング取得する。ローダー自体も同期 XHR で取得して
  `export ` を剥がして評価するため、ローダーは import 文を
  持たない前提を冒頭に明記した。同期版は Cache Storage を
  使わず HTTP キャッシュに委ねる。
- ローダーの verify import は import トリガー経路では行わない
  （find_spec の中で PySide6 を import すると import ロックと
  競合するため）。実 import は finder が spec を返した後に
  import システムが行い、失敗すればその import がエラーになる。
  有効化表示の Qt 版は manifest 宣言値を使う。取得・有効化の
  失敗は従来の「警告して disabled へ落とす」ではなく、その
  import の ImportError として出す。Qt 表示チャネルが無い
  native（設定変更直後の Jupyter 等）も import 時に理由付き
  ImportError になる。
- 制限: native ではワークスペース等に置いた同名 PySide6 より
  本家パッケージが優先される（finder が先に有効化するため）。
  同期経路の SHA-256 は純 JS 実装で wheel 全体約0.6秒
  （Node 実測）かかる。ローダー URL へ `?lazy-import=1` を
  付けて旧ローダーのキャッシュを避ける。
## スタブの実 FS path 提供（2026-12-18）

- Python の全スタブと C の全スタブを、仮想 path
  （`/__code_static_shim_stubs__/`、`/__code_static_pyside6_stubs__/`、
  sysroot overlay 下層）ではなく実 FS 上の実 path で提供する形へ
  移した。定義ジャンプで実ファイルが開く。
- Python シム型スタブ（cv2_imshow / serial の .pyi 5件）は
  `src/lsp/shim-stubs/` からシム本体と同所
  （`src/avfs/display/python-shim/`）へ移し、avfs-files zip
  （1.1.0、101,599 B、47ファイル）で実 FS
  `/home/user/.local/avfs-files/python-shim/` へ .py 本体と一緒に
  展開する。Pyright はその実 path のまま初期投入し、extraPaths
  にも実 path を入れる。対象はスタブ対象モジュールだけ
  （threading / socket 等のシム実装を入れると typeshed を
  上書きするため）。生成は従来どおり
  `scripts/gen-shim-stubs.py`（出力先がシム同所に変わった）。
- PySide6 公式 .pyi は native 有効時に stubs.zip を取得・検証して
  実 FS `/home/user/.local/avfs-files/pyside6-stubs/PySide6/` へ
  展開し（空の .py 併置も実ファイル）、実 path で供給する。
  disabled 既定では従来どおり取得も供給もしない。
- C guest スタブ（termios / spawn / sys/wait / wayland-client /
  wayland-egl / egl / gl / socket の .h/.c 13件）は sysroot
  overlay 下層への混ぜ込みをやめ、デーモンが管理ディレクトリ
  （`~/.local/avfs-files/guest/`）から rootfs 上層の実ファイル
  （`/usr/include/...` と `/usr/share/avfs-guest/...`、実体は
  `~/.local/rootfs/usr/` 配下）へコピーして配置する。
  コピー済みハッシュを `~/.local/avfs-files/guest-copies.json`
  に記録し、管理側更新時は未変更コピーだけ更新、利用者・apt の
  変更は上書きしない。配置はデーモン init 時、avfs-files zip
  展開完了後の依頼（`ensure-guest-stubs` メッセージ）、sysroot
  マウント時の3経路で試行する（初回起動は init 時点で管理側が
  未展開のため展開完了後の依頼が本命）。配置後は
  `refreshRootfsLinks` で /usr リンクを張る。提供 path 一覧は
  `src/core/avfs-files-core.js` の `GUEST_STUB_FILES` が正。
- clangd へも guest ヘッダを実 FS（`/usr/include/...`）から読んで
  実 path のまま供給し、既定フラグへ `-I/usr/include` を追加した
  （コンパイル時の `-internal-isystem /usr/include` と一致。
  `#include "socket.h"` の診断・定義ジャンプが効く）。
- SW プリキャッシュの avfs-files zip 参照は version 付き
  ファイル名のハードコードをやめ、dist 内の実在 zip を列挙する。
- 検証: typecheck / check-i18n（1054キー、未使用0）/ build 通過。
  ヘッドレス Chrome（ローカル dist）で
  `/usr/include/socket.h` 等の全 guest ヘッダ・ソースと
  python-shim の .pyi が実ファイルとして読めること、Pyright の
  serial 補完・定義ジャンプ先が
  `/home/user/.local/avfs-files/python-shim/serial/__init__.pyi`
  （と .py）で診断なし、clangd の socket 定義ジャンプ先が
  `/usr/include/socket.h` で診断なしを確認。
- 制限: guest スタブのコピーを削除しても次回起動・sysroot
  マウント時に再配置される（管理ファイル扱い）。PySide6 スタブの
  実 FS 展開は native 有効時の Pyright 起動時で、実機確認は未実施。

## wasm Module 共有と compile/instantiate バースト（2026-12-18）

- 実測（ヘッドレス Chrome、バイト列取得済み）: clangd.wasm
  （61.6MB）は `WebAssembly.compile` 317〜421ms（2回目も同等で、
  バイト列経由ではコードキャッシュの短縮は観測されず）、
  `instantiate`（汎用 import）は16〜18ms。pyodide.asm.wasm
  （9.2MB）は compile 37〜44ms、instantiate 22〜27ms。
  どちらも instantiate 自体は軽く、バーストの主因は compile と、
  実行に伴う最適化コンパイル（tier-up）のバックグラウンド
  スレッド。未実行のままでは compile 後アイドル CPU はほぼ0で、
  実行コードパスが増えるほど長く続く（前節の実測と整合）。
- 共有状況:
  - clang（llvm.core.wasm 74MB）: メインスレッドで1回 compile し
    Module を各 Worker へ渡す（共有済み）。委譲子等のフォール
    バック経路も Worker 内キャッシュあり。
  - clangd: pthread Worker 群は Emscripten グルーが wasmModule を
    渡し `new WebAssembly.Instance(wasmModule)` で共有（再
    コンパイルなし）。ただし clangd 本体 Worker の再起動
    （アイドル停止10分・DB 再読込）ごとに instantiateStreaming
    で再コンパイルしていた。今回、メインスレッドで
    compileStreaming した Module を保持し init で渡す形に変更。
    グルーに instantiateWasm フックが無いため Worker 側で
    instantiateStreaming を横取りしてキャッシュ Module から
    instantiate する。取得・コンパイル失敗時は従来経路。
  - Pyodide: loadPyodide に Module 注入の公開口が無く
    （instantiateWasm は内部生成）、Worker ごとに
    pyodide.asm.wasm をコンパイルする。warm pool（既定2）の
    prewarm が並行だったため初回に2本同時コンパイルが走って
    いた。prewarm を直列化しピークを抑制（2個目の用意は遅れる）。
    Jupyter カーネルは pool 外の専用 Worker で別途コンパイル。
  - blink（ELF）/ Java（openjdk21.wasm 7.5MB）/ Arduino ツール /
    esbuild-wasm（14MB）: いずれも Worker・実行ごとに取得＋
    instantiate（バイト列は SW キャッシュ）。Module 共有は
    無いが、単発実行系で常駐再起動の繰り返しが無いため
    優先度は低い。Arduino は Safari 無応答報告のため
    instantiateStreaming を避けバイト列 instantiate のまま。
  - Pyright は wasm ではなく JS Worker（18MB）で対象外。
- 残る制限: 初回ロードの compile＋tier-up バースト自体は
  ブラウザ側で制御できず、緩和は同時ロード回避（prewarm 直列化）
  と再起動時の再コンパイル回避（clangd Module キャッシュ）まで。
  Safari 実機でのピーク変化は未確認。

## 追加実装機能ドキュメント集と初期ファイル世代管理（2026-12-18）

- 追加実装機能ごとに「使い方・実装方法・制限」を書いた md 集を
  `docs/features/`（索引 README + 15件: tkinter / PySide6 /
  pygame-ce / cv2_imshow / pyserial / localhostソケット /
  Wayland表示 / Java GUI / ELF・make / threading / Node互換 /
  C guestスタブ / 初期ファイル・avfs-files / clangd CPU・メモリ /
  プレビューJS拒否・Drive同期対象）へ作成。
  `scripts/build-feature-docs-zip.py` で決定的 zip 化し
  `public/feature-docs/code-static-feature-docs-1.0.0.zip`
  （38,634 B、SHA-256ピン留め）へ配置。原本との一致は
  `tests/avfs/initial-files.test.js` が検証（再生成忘れ検出）
- 初期ファイル機構へ世代管理（`since`）を導入。deb / demos zip は
  世代1、feature-docs zip は世代2。完了マーカーは
  `code-static.initialFiles.completedVersion` へ世代番号を記録し、
  旧マーカー `code-static.initialFiles.v1.completed` は世代1完了と
  して移行する。完了済みプロファイルには新しい世代のファイルだけ
  一度届き、削除済みの旧世代ファイルは再追加されない。失敗時は
  完了扱いにせず不足分だけ再試行する既存挙動は維持
- 初期README（seed）・README・README-enへ docs zip の存在と
  展開方法を追記。seed変更のため avfs-files zip を 1.2.0 へ
  版上げ・再生成しピンを更新（101,799 B）

## git手動マージ（競合解消）対応（2026-12-18）

- 従来は isomorphic-git の merge に `abortOnConflict` を渡しておらず
  既定 true のため、競合時は作業ツリー・index無変更でエラーになる
  だけで、競合マーカーも MERGE_HEAD も生成されず手動解消できな
  かった（表示文「fix conflicts and then commit」も実態と不一致）。
  pull競合時も同様に何も取り込まれなかった
- `abortOnConflict: false` で競合マーカー入りファイルと未マージ
  index（stage 1/2/3）を書き、相手コミットを `.git/MERGE_HEAD`、
  既定メッセージを `.git/MERGE_MSG` へ記録して「マージ途中」状態に
  入る。解消は編集→`git add`→`git commit`（-m省略時はMERGE_MSG）
  または `git merge --continue` で、第2親に相手コミットを持つ
  マージコミットを作って状態を消す。未解消commitは本家同様エラー
- isomorphic-git は片側だけの変更（theirs側の追加・変更・削除）を
  indexへ反映しないため、競合後に3者比較（merge-base/ours/theirs）
  で自動マージ分をステージ／削除まで補正する（`src/git/merge-core.js`
  の判定 + git.ts の適用）。両側変更で自動マージできた分は
  isomorphic-git が stage 0 へ入れているので触らない
- `git merge --abort` は3者比較でマージが触れたパスだけをHEADへ
  戻す（isomorphic-git の abortMerge は自動マージで追加された
  ファイルを消せないため自前実装。MERGE_HEAD無しの未マージindex
  だけは abortMerge へ委譲）。マージ途中の再merge・checkout/switch・
  stash は本家寄りのエラー、`reset --hard` はマージ状態も破棄
- `git status` は index のstageを直接読んで未マージを判定し、
  `--short` の UU/DU/UD 等と「Unmerged paths:」節、マージ途中
  案内を表示。SCMビューには「マージの競合」グループと `!` バッジ
  （conflictingResourceForeground）を追加し、未解消の間は
  コミットボタンを無効化、解消後はSCMコミットでも第2親付きに
  なる。競合マーカー用CodeLens拡張は同梱済みのものが効く
- pull は isomorphic-git の pull が `abortOnConflict` を受け付け
  ないため fetch + merge へ分解（シェル・SCM同期共通）。競合時は
  同じ手動解消フローに入り、SCM同期はpushへ進まずエラー表示
- 既定マージコミットメッセージは本家寄りに変更（mainへのマージは
  `Merge branch 'x'`、他ブランチへは `into <branch>` 付き、
  リモート追跡は `Merge remote-tracking branch 'origin/x'`、
  pullは fetchHeadDescription 由来）
- 検証: `tests/avfs/git-merge.test.js`（merge-core判定・競合
  マーカー・未マージindex・未解消commitエラー・解消commitの親2つ・
  片側変更のindex未反映前提）追加。ヘッドレスChromeでシェルgitの
  競合→status→解消→commit／abortを確認（詳細は作業報告）

## 初期READMEへ初回セットアップ手順を明記（2026-12-18）

- seed README（`src/sample-workspace/README.md`）冒頭に
  「初回セットアップ」節を追加し、番号付き手順で明示:
  1. 初回起動時の通知で3ファイル（cli-tools deb / demos zip /
     feature-docs zip）が `~/workspace` へ追加される
  2. `dpkg -i ~/workspace/code-static-cli-tools_1.1+debian13_amd64.deb`
     でCLIツールを導入（unzip自体がこのdebに入っているため
     この順序が必要）
  3. `unzip ~/workspace/code-static-demos-1.0.0.zip -d ~/workspace/demos`
  4. `unzip ~/workspace/code-static-feature-docs-1.0.0.zip -d ~/workspace/feature-docs`
- ターミナル節に散っていた重複記述は整理し、.deb/apt一般の
  説明は残した。seedは初回/欠落時のみ投入のため、既存ユーザーの
  READMEは上書きされない
- seed変更のため avfs-files zip を 1.2.1 へ版上げ・再生成し
  ピンを更新（101,943 B）。docs/features/initial-files.md の
  avfs-files版数表記も追随し、feature-docs zip を再生成して
  ピンを更新（38,637 B、ファイル名・世代は据え置きのため
  完了済みプロファイルへは再配布されない）

## 同一オリジンプレビューJS拒否中はiframe表示のみ（2026-12-18）

- ユーザー指示により、同一オリジンプレビューのJS拒否設定
  （`code-static.preview.sameOrigin.allowScripts=false`、既定）の
  セッションでは、プレビュータブのiframe表示とその配下の
  サブリソースだけを通し、iframe以外からの要求を403で拒否する
- 判定はSW（coi-serviceworker.js）のservePreview:
  - iframe遷移（`request.destination === 'iframe'`）は、
    referrerが同一オリジン（プレビュータブ内Webview文書。
    2026-12-18ヘッドレスChrome実測でreferrer・ancestorOrigins
    ともIDEオリジン）か、referrer無しの場合のみ通す。
    外部サイトからの埋め込み（referrerが外部オリジン）は403。
    referrer無しの外部埋め込みはCSPへ追加した
    `frame-ancestors 'self'` が描画を止める
  - サブリソース（CSS・画像・fetch・ライブリロードの
    ロングポーリング）は、発信クライアント
    （`event.clientId`のURL）またはreferrerが当該
    `preview/<id>/` 配下の場合のみ通す
  - トップレベル遷移（新規タブ・直打ち・リンククリック、
    `destination === 'document'`）と無関係クライアントからの
    取得は403案内ページ（理由とIDEへのリンク、設定名を含む）
- `allowScripts=true` のセッションは従来どおり新規タブ表示可。
  設定変更の即時反映（SW登録更新）も従来どおり。
  クロスオリジンプレビューホストとNode http疑似サーバは対象外
- 外部オープン経路: 「新規タブで開く」ボタンと
  `code-static.preview.serveExternal` は、JS拒否中の
  同一オリジンURL（別オリジン転送上限からのフォールバック含む）
  では開かず、警告＋設定導線を出してプレビュータブ表示へ寄せる
  （PreviewExternalTarget.iframeOnly）
- 旧版（legacy/github-io）にも同じ変更を取り込む

## vsix-files配信をWebviewクライアントへ届ける（2026-12-18）

- 症状: 手動VSIXインストールしたZip Tools
  （adamraichu.zip-viewer 3.18.0）は有効化と
  `zipViewer.extract` コマンド展開は動くが、zipを開いた
  カスタムエディタの中身一覧が表示されなかった。
  webview iframe内からのサブリソース要求
  （`vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js` 等）が
  ネットワークへ直行し、pages.devではSPAフォールバックHTMLが
  返ってMIME不一致、github.ioでは404になっていた。
  simple-latex-previewの空白事例と同系統
- 原因: Webview内側iframe（fake.html、`/assets/` 配下）は
  VSCode Webview用SW（assets/service-worker-*.js、
  スコープ `/assets/`）に制御されるため、そのサブリソース要求は
  本体SW（coi-serviceworker.js、スコープ `/`）のfetch
  ハンドラには届かない。本体SW側の vsix-files 横取りは
  拡張ホスト等、本体SW制御下のクライアントにしか効いていなかった
- 修正: ビルド時パッチ（vite.config.ts closeBundle、既存の
  fake.html COEP/CORP後付けパッチと同じ場所）で、Webview用SWの
  先頭へ vsix-files 配信ハンドラを前置する
  （生成は src/core/vsix-webview-sw-patch.js、MIME表は
  src/core/mime.ts の単一定義を注入）。対象は自スコープ直下の
  `vsix-files/<id>/<path>` のみで、ファイル実体は本体SW経由と
  同じIndexedDB（code-static-extensions/vsix）から直接読み、
  保存済みファイルへの完全一致だけを正しいMIME・CORP付きで返す。
  配信範囲は本体SW側と同一で、同一オリジンプレビューのJS既定拒否
  等の既存防御には触れていない。DB未作成時にopenして空のv1 DBを
  作ると後からvsix.tsがストアを作れなくなるため、
  indexedDB.databases() で存在確認してから開く
- 検証: `tests/avfs/vsix-webview-sw.test.js`（偽self/IndexedDBで
  スコープ直下のみ配信・MIME・対象外パス/他オリジン/POST素通し・
  404・DB未作成時openしない、を確認）追加。ヘッドレスChromeで
  Zip Toolsを手動VSIXインストールし、自作small.zipと実物
  code-static-demos-1.0.0.zip の一覧表示・プレビュー・展開、
  プレビュー表示とオフライン再訪の回帰を確認（詳細は作業報告）。
  旧版（legacy/github-io）にも同じ修正を入れた
- 制限: devサーバ（vite dev）ではWebview用SWへのビルド時パッチが
  当たらないため、devでは従来どおり一覧が出ない可能性がある
  （未検証）。ギャラリー（Open VSX）由来拡張のwebview資源は
  実サーバ配信のため本修正の対象外だったが、後節
  「ギャラリー拡張のwebview資源を中継する」で対応した
## preview系リンクをiframeで開く（2026-12-18）

- ユーザー指示により、preview系URLのリンクは新規タブではなく
  プレビュータブのiframeで開く。対象は
  `{hostUrl}preview/<id>/...`（設定値と既定ホストの両方）と
  同一オリジン `{IDEベース}preview/<id>/...`（Node http疑似
  サーバーのプレビューURLも同形式）。判定は
  `src/preview/preview-link-core.js`（単体テスト付き）。
  ホストの `index.html#import=...`（外部タブ転送用）は対象外
- 経路は IOpenerService への registerOpener（先頭に入るため
  通常の外部オープン判定より先に呼ばれ、preview系でなければ
  falseを返して従来経路へ任せる）と registerExternalOpener
  （拡張機能 env.openExternal の allowContributedOpeners 経路用）。
  タブ内「新規タブで開く」ボタンと serveExternal コマンドは
  window.open直行のため従来どおり新規タブで開く
- 配信中セッションに一致すればそのタブを再利用してサブパス込み
  URLを表示する。一致しないpreview URL（Node http疑似サーバー、
  停止済み等）はセッションに紐付かないリンク表示タブでそのまま
  iframe表示し、配信停止で閉じない
- 設定 `code-static.preview.openLinksInIframe`（boolean、既定true）
  で従来の新規タブ表示へ戻せる

## ギャラリー拡張のwebview資源を中継する（2026-12-18）

- 症状: Open VSXギャラリーからインストールしたZip Toolsでは、
  zipを開いても一覧が出ず、
  `https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js`
  が `ERR_BLOCKED_BY_RESPONSE.NotSameOriginAfterDefaultedToSameOriginByCoep`
  でブロックされた（ユーザー実測）。手動VSIX版は前節の修正で
  動くようになっていたが、ギャラリー版のwebview資源は実サーバ
  配信のため対象外だった
- 原因: 実サーバ応答は `Access-Control-Allow-Origin: *` で
  CORSでは読めるが、.jsでも `Content-Type: text/plain` で
  CORPヘッダが無く、COEP下のwebview内ではスクリプトとして
  実行できない
- 修正: Webview用SWパッチ（src/core/vsix-webview-sw-patch.js）の
  対象を広げ、`https://open-vsx.org/vscode/unpkg/` 配下の
  GET/HEADのみを横取りしてCORS fetch（credentials omit）し、
  拡張子からMIME表（src/core/mime.ts単一定義）でContent-Typeを
  付け直し、CORP cross-origin・COEP require-corp付きで返す。
  任意クロスオリジン資源の汎用プロキシにはしない。URLに拡張
  バージョンが含まれるため200応答はCache Storage
  （code-static-gallery-webview-v1）へ保存し、オフライン再訪
  でも使える。取得失敗は502、上流の404等はステータスを
  そのまま返す。既存のvsix-files配信・同一オリジンプレビュー
  JS拒否・iframe限定403等の防御には触れていない
- 検証: `tests/avfs/vsix-webview-sw.test.js` へ中継・キャッシュ・
  対象限定・502/404の確認を追加。ヘッドレスChromeでの実測は
  作業報告参照。旧版（legacy/github-io）にも同じ修正を入れる
- 制限: devサーバ（vite dev）ではビルド時パッチが当たらない
  ため、devでは従来どおりブロックされる可能性がある（未検証）

## .vsix / .zip / .deb 簡易カスタムエディタ（2026-12-18）

- ユーザー指示により、.vsix / .zip / .deb を開くとファイル名と
  ボタン1つだけの簡易画面を表示する内蔵拡張 code-static.archive を
  追加した（カスタムエディタ `code-static.archiveEditor`、既定）。
  実装は `src/archive/`（判定・展開先・エントリ検証の純粋ロジック
  `archive-core.js` は単体テスト付き）
- .vsix: 「インストール」で手動VSIXインストール経路
  （`installVsixFromFile` → 既存 `installFromBytes`。信頼確認、
  Web拡張判定、ID衝突判定は共通）
- .zip: 「展開」で元ファイルと同じディレクトリ配下の
  `<名前>_unzipped` へ展開する（展開先選択ダイアログ無し）。
  展開は vsix.ts の `extractZip`（5000ファイル・展開後256MB上限）。
  エントリは書き込み前に全件検証し、パストラバーサル
  （`..`・絶対パス・ドライブレター）を含むzipは全体を拒否する。
  シンボリックリンクエントリはリンク先パスを内容とする通常
  ファイルとして書き、リンク自体は張らない。既存展開先配下の
  リンク配下への書き込みも拒否する。展開先が既存で空でない
  場合は上書き確認（同名ファイルのみ上書き、他は残す）
- .deb: 「インストール」で既存 `installDebBytes`（rootfs展開、
  依存警告、maintainerスクリプト未実行の注意表示込み）。
  出力は画面内ステータスへ表示する
- 二重クリック防止は画面側ボタン無効化＋ホスト側実行中フラグ。
  結果は画面内表示と通知の両方に出す

## Node拡張（mainのみ）を自前Node実行環境で動かす（2026-12-18）

- 対象は現行版（main / pages.dev）のみ。旧版（legacy/github-io）は
  Node実行環境が旧世代のため対象外で、Web拡張のみのまま。
- 方式: manifestは `registerExtension(..., ExtensionHostKind.LocalProcess,
  { system: true })` でworkbench初期化前に登録し、contributesの静的宣言
  （commands / menus / views / customEditors / languages / grammars /
  configuration等）を標準経路へ乗せる。登録manifestからは
  activationEventsを外し、有効化は自前ホスト（`src/core/node-extensions.ts`）
  が担う。extensionKind判定でmainのみの拡張が無効化・ギャラリーで
  弾かれる問題は、productConfiguration.extensionKindへの既知ID投入と、
  `ExtensionManifestPropertiesService` のサブクラス上書き
  （main持ちはweb種別、user設定kind未設定はweb実行可）で回避する。
  webOnly制限は撤去した（`getExtensionGalleryServiceOverride({ webOnly: false })`）。
- 実行: 拡張ファイルは `/home/user/.local/extensions/<id>/` へ展開し、
  専用の自前Node Workerでmainを読み込む。`require('vscode')` は
  `src/avfs/runtimes/node-vscode.js` のshimへ差し替え（通常のNode実行には
  出さない）、vscode API呼び出しはRPCでメインスレッドへ中継し、当該拡張の
  実API（取得できない場合は既定API）で実行する。fs等のNode APIは自前Node
  実装＋同一非同期FS、child_processは既存の委譲実行へ繋ぐ。
  ネイティブモジュール（.node）は対象外。
- 有効化はactivationEventsで遅延させる。コマンド・カスタムエディタ・
  ツリービュー・webviewビュー・onFileSystem: はプレースホルダを先に張り、
  初回利用時に有効化する。起動時有効化は `*` / onStartupFinished / onUri /
  onView: / onCustomEditor:、onLanguage: と workspaceContains: は
  リスナ・確認で拾う。同期API（workspaceFolders、getConfiguration().get、
  activeTextEditor、extensions.getExtension、Memento.get等）は
  ブートストラップのスナップショット＋変更イベントのゲスト側キャッシュで賄う。
- 実装API範囲: commands（register/execute）、window（通知・quick pick・
  input box・open/saveダイアログ・output channel・status bar・tree view・
  webview panel/view・custom editor・file decoration・URI handler・terminal・
  withProgress・active/visible editor等）、workspace（folders・fs・
  configuration・openTextDocument・findFiles・applyEdit・FS provider・
  watcher・各種イベント）、languages（provider登録系・diagnostics）、
  extensions（all/getExtension/onDidChange）、env（openExternal・clipboard等）、
  Uri / Disposable / EventEmitter等のクラス群、ExtensionContext
  （subscriptions・storage/globalStorage/log・Memento・secretsは
  localStorage裏付けでVSCodeのsecret storageではない）。
  未実装: debug / tasks / scm / comments / notebooks / authentication /
  chat / lm / tests、`window.tabGroups`、notebook serializer、一部provider。
  未実装APIは `ERR_NOT_IMPLEMENTED` の明示エラーにする。
- ギャラリー（Open VSX）経由: 標準インストール完了を監視し、Node拡張なら
  信頼確認モーダルのうえVSIXをOpen VSX API経路から取得して自前Nodeホストへ
  移し、標準登録は外す（拒否時も標準登録を外す）。既知の
  「workbench.extensions.installExtensionが150秒で完走しない」問題の主因は、
  発行元信頼ダイアログのクリック待ちだった（自動検証がクリックしていなかった）。
  加えてcanInstallのextensionKind／プラットフォーム互換判定がmainのみの
  拡張を弾いていたため、上記の種別上書きで撤去した。
- プラットフォーム別VSIX（2026-12-19）: ギャラリー変換時のVSIX取得は
  Open VSX APIメタデータ（`files.download`）から解決する。universal版を
  優先し、プラットフォーム別しか無い場合はlinux-x64版を選ぶ（自前Nodeは
  ブラウザWorkerでネイティブバイナリは原則動かず、ELFはx86-64 blinkのみ
  のため。linux-x64版では確認ダイアログでその旨を警告する）。従来は
  プラットフォーム無しのファイル名URLを組み立てており、プラットフォーム別
  拡張（例: openai.chatgpt）で404になっていた。メタデータの
  targetPlatformが期待と一致しopen-vsx.org配下の場合のみ取得する
  （`src/core/gallery-vsix-core.js`）。VSIXはHEADでサイズを確認し、
  64MB超はダウンロード前にエラー表示して止める（取得時上限も同じ）。
  変換はextensionPack同梱分を含め直列に行い、1件の失敗・拒否で外すのは
  当該拡張の標準登録のみ（同梱拡張は独立に判定する）。
- 制限: インストール直後は当該拡張の実APIが取れず既定APIで代替するため、
  ツリービュー等のcontributes反映はリロード後が確実（インストール時に
  リロード案内を出す）。拡張機能ビューでの無効化は自前管理に反映されない
  （除去はアンインストール。アンインストール時はホスト停止・プレースホルダ
  解除・展開ファイル削除を行う）。
- アンインストール復活修正（2026-12-19）: アンインストールしたClineが
  リロード後も生き続ける報告への対処。Node拡張は標準管理
  （extensions.json）に登録せず自前管理するため、標準UIの
  アンインストールだけでは保存済みVSIX・展開ファイルが残って復活し得た。
  標準のアンインストールイベント（onDidUninstallExtension）を受けたら
  自前管理分（保存済みVSIX・展開ファイル・storage・Memento／secrets）も
  消す。ギャラリー変換時に内部で標準登録を外す場合は抑制して消さない。
  あわせてgallery記録バックアップの扱いを整理した: 変換時・
  アンインストール時にバックアップを明示的に消し、自前管理分は
  バックアップ復旧の対象外にして残骸を消す（残ると標準登録が復活して
  Nodeホスト側と二重に生き続ける）。既に標準登録が復活している場合は
  変換監視が二重登録として標準側を外す。
- webviewビュー空白修正（2026-12-19）: 原因は2つ。(1) webviewビュー／
  カスタムエディタ解決時にホストがハンドルマーカー `{__t:'handle'}` を
  実オブジェクトへ戻してからゲストへ渡しており、シリアライズ時に
  ハンドル情報が落ちて `webview.html` / `webview.options` 設定・
  `onDidReceiveMessage`・`postMessage` がホストへ届かなかった。
  マーカーのまま渡し、viewType / title / visible等と
  `webview.cspSource` / `options` / `html` のスナップショットを添えて
  ゲスト側同期読み取りに対応した。`localResourceRoots` へ当該拡張の
  `vsix-files/<id>` と展開先パスを補完する（当該拡張配下のみ）。
  manifest内のアイコン画像は `registerFileUrl` でvsix-files経路へ登録し、
  `extension-file://` のCORS回避で表示できるようにした。
  (2) provider登録時にproviderオブジェクト全体をシリアライズしており、
  実拡張（Cline）が保持するcontroller等の巨大・循環オブジェクトグラフで
  登録がホストへ届かなかった。provider登録（webviewビュー・カスタム
  エディタ・ツリー・FS・言語provider等）は関数プロパティ
  （own＋prototype）だけを抽出して渡す。プレースホルダ解決時は
  provider登録を最大10秒待つ。有効化失敗は即時伝播し、タイムアウトは
  180秒。あわせてCline有効化を塞いでいたNode互換不足
  （async_hooks / diagnostics_channel / perf_hooks / tls / dns /
  http2 / vm / v8等のbuiltin、events / bufferのexport形、global、
  util/types等サブパス、net.BlockList、Buffer数値メソッド、os.version、
  fs.statSync(throwIfNoEntry:false) / rmSync / cpSync / mkdtempSync /
  opendirSync / watch、タイマーunref/ref、mkdir recursive既存許容、
  FSエラーpath保持等）を追加した。
- terminal shell integration（2026-12-19）: Cline実キー実行で
  `window.onDidStartTerminalShellExecution is not a function` になったため
  実装。`window.onDidStartTerminalShellExecution` /
  `onDidEndTerminalShellExecution` /
  `onDidChangeTerminalShellIntegration` / `onDidChangeActiveTerminal` /
  `onDidChangeTerminalState`、`window.terminals` / `activeTerminal`、
  `Terminal.shellIntegration`（`cwd`・`executeCommand` 文字列／
  executable+args／オブジェクト形式）、`TerminalShellExecution`
  （`commandLine`・`cwd`・`read()` AsyncIterable・`exitCode`）、
  `TerminalLocation` / `TerminalShellExecutionCommandLineConfidence`、
  `registerTerminalLinkProvider` / `registerTerminalProfileProvider`。
  workbenchのOSC 633解析ではなく自前シェル（`ShellSession`）が
  コマンド開始・出力・cwd・終了コードを直接知る形で実装する。
  Node拡張が作るterminalは自前pty（`ShellPseudoterminal`）付きで作り
  （name / cwd / env / iconPath / color / location / isTransient反映、
  shellPath / shellArgsは自前シェルのため無視）、内蔵シェルのterminal
  （creationOptions.ptyが自前pty）にもshell integrationが付く。
  それ以外のterminalは `shellIntegration === undefined`。
  手入力・sendTextも同じ実行経路を通るため開始・終了イベントが出る。
  VSCode本家との差異: shellIntegrationは作成直後から使える（本家は
  非同期活性化）、実行中・起動中のexecuteCommandは割り込まず直列に
  キューする（本家はCtrl+Cで割り込む場合がある）、出力は開始時点から
  保持するためread()が遅れても取りこぼさない、空行の終了コードは
  undefined。イベントのterminal / executionはcreateTerminal /
  executeCommandが返したオブジェクトと同一（clientIdで束縛）。
- 動作条件（2026-12-19、ユーザー実機確認）: Safari実機でNode拡張の
  インストールとwebview表示を確認済み。ただし大型のNode拡張
  （LaTeX Workshop級）は動作が重く（ラグい）、実質的には使えない。
  README日英とseed READMEにその旨を明記した。
- 検証（2026-12-19、ヘッドレスChrome、ローカルdist）: Cline
  （saoudrizwan.claude-dev 4.1.30）をギャラリーインストール→Nodeホスト
  移行→リロード→アクティビティバー表示（アイコン200）→有効化→
  webview UI表示（「How will you use Cline?」）→Bring my own API key
  選択→プロバイダ設定・APIキー入力欄到達まで確認（実キー不使用）。
  webview資源（index.js / index.css）はvsix-files経由200。
- 検証（ヘッドレスChrome、ローカルdist）: 自作最小Node拡張
  （fs読み書き＋コマンド＋通知＋child_process＋configuration）で
  インストール→コマンド実行→リロード後再実行。実在拡張
  zovo.zip-archive-explorer 0.2.27（mainのみ）で手動VSIX・ギャラリー経由の
  両方からインストール→有効化→コマンド実行、zipのカスタムエディタ／
  ツリービュー表示。Web拡張（Zip Tools）の回帰は作業報告参照。

## Dropbox連携（2026-12-19、mainのみ）

アプリ名はcode-static（ユーザー決定2026-12-19）。Dropboxアプリ名・
PWA manifest名・表示名・内部識別子はcode-staticに揃える
（改名の記録は冒頭参照）。

以前凍結されていたDropbox連携の再開。アカウントフルアクセス
（Full Dropbox）で、Dropboxルート配下を `workspace/dropbox`
（実体 `/home/user/workspace/dropbox`、固定）へ展開・同期する。
旧版には入れない。

Full Dropboxを採用する理由は共有フォルダへのアクセスのため
（ユーザー指示2026-12-19）。App Folderアクセスでは
`/Apps/<アプリ名>` 配下しか見えず、他アカウントから共有された
フォルダに届かないため、共有フォルダの編集ができない。
同期範囲自体は `.dbignore` で明示的に絞る設計で、初期状態では
何も同期されず、利用者が行を消した項目だけが同期対象になる。
本番申請で権限の最小性が審査される際の説明もこの形になる。

- 機能はGoogle Drive連携と同じ: 明示保存が既定（自動保存は設定
  `code-static.dropbox.autoSave`、定期同期は `syncIntervalMinutes`）、
  SCM同期ボタン（アップロードはドロップダウン）、変更行ガター
  （quickDiff）、変更履歴ビュー（自前ツリー＋Timeline、復元・
  別名コピー。保持固定はDropboxに無いため無し）、行単位3-way
  自動マージ（基準revのrevisionを共通祖先に取得）、重なる変更のみ
  競合として3-wayマージエディタ、進捗通知、console出力チャンネル
  「code-static Dropbox」、VSCodeアカウント機能統合
  （認証プロバイダ `code-static-dropbox`）、削除伝播（反対側が
  基準から変わっていない場合のみ）、基準状態はlocalStorage
  `code-static.dropbox.baseline.v1`（アカウントID＋localRootで検証）。
  Picker取り込みとGoogleネイティブ形式ブロックはDropboxに
  相当が無いため無し。「Webで開く」はdropbox.com/homeを開く
- 同期判定・.dbignore・content_hashは `src/dropbox/sync-core.js`
  に分離し単体テストで検証。自動マージは `src/drive/merge.ts`
  を再利用。Drive実装自体は回帰回避のため触っていない
- `.dbignore`（`workspace/dropbox/.dbignore`、.gitignore互換）:
  初回連携時にDropboxルート直下のフォルダ全て＋ファイル全てを
  除外として書き込む（ユーザー訂正2026-12-19）。初期状態では
  `.dbignore` 以外何も同期されず、行を消した項目だけが同期対象。
  後からDropbox側に増えたルート直下項目も黙って同期し始めず、
  検出時に `.dbignore` へ追記して除外し通知する。既知項目は
  localStorage `code-static.dropbox.knownRootItems.v1` で管理し、
  利用者が行を消した項目を再追記しない。ローカルで作った新規
  ファイルはDropbox側に無いため検出されず通常どおりアップロード
  される。Dropbox側に既に `.dbignore` がある場合は生成せず
  ダウンロードして使う。除外対象は双方向とも同期せず基準状態を
  残す。`.dbignore` 自体は常に同期対象。`.git` / `node_modules` /
  `__pycache__` は常時除外で否定でも外せない。空フォルダは
  同期しない
- 認証: OAuth 2.0 authorization code + PKCE（S256、公開クライアント、
  app secret不使用）。App keyは埋め込み済み（アプリ名
  `code-static`、クライアントIDで秘密情報ではない。設定での
  上書きは無い。旧設定 `code-static.dropbox.appKey` は廃止し、
  残っていても無視される）。認証専用ページ
  `public/dropbox-auth.html`
  をSW素通し（COOP/COEPなし）で開き、結果はBroadcastChannel
  （nonce付き）で受け取る。キャンセル判定はDrive認証と同じく
  認証ページのbeforeunload通知＋5分タイムアウトで行い、
  `popup.closed`ポーリングは使わない（IDEはCOOP same-origin、
  認証ページはCOOPなしのため開いた時点でbrowsing context groupが
  切り替わり、`popup.closed`が即trueになって成功通知より先に
  キャンセル確定する不具合があった。2026-12-19実機報告・修正）。
  認証ページ側の失敗（トークン交換・state不一致等）は理由を
  BroadcastChannelでIDEへ伝え、エラー通知と出力チャンネルに残す。
  スコープは `account_info.read` / `files.metadata.read` /
  `files.content.read` / `files.content.write` の4件。
  `files.metadata.write` は付けない（`files/delete_v2` の
  必須スコープは `files.content.write` で、現在の実装では
  不要。2026-12-19実測。コンソール側Permissionsの
  チェック外しは別途行う）。`account_info.read` は
  アカウント名表示（`users/get_current_account` の
  `name.display_name`）に使う（2026-12-19。一度最小権限のため
  外したが、コンソール側で必須スコープのためチェックを外せない
  ことが実測で判明し、アカウント名表示に使う形へ戻した）。
  表示名はトークンと一緒にIndexedDBへ保存し、ステータスバー
  ツールチップ・アカウント表示・接続通知に出す。取得失敗時は
  account_id表示へフォールバックし接続は維持する
  （`account_info.read` 無しで発行された既存トークンでも壊れず、
  表示名が要る場合は再接続する）。
  `token_access_type=offline` のリフレッシュトークンとアクセス
  トークンはIndexedDB `code-static-secrets`（キー `dropbox-tokens`）
  へ保存し、失効時は自動更新、切断時は失効API＋保存分削除。
  コード・ログ・設定・チャットへトークンを出さない
- Dropboxアプリ作成手順（埋め込み済みアプリの作成記録。
  自前アプリへ差し替える場合はコードの定数変更が必要）:
  1. https://www.dropbox.com/developers/apps で「Create app」
  2. 「Scoped access」を選び、アクセス範囲は「Full Dropbox」
     （App Folderではない）。名前は `code-static`
  3. Permissionsタブで上記4スコープにチェックし「Submit」
     （Submitしないとトークンに含まれない）
  4. Settingsタブ「OAuth 2」の Redirect URIs に
     `https://code-static.pages.dev/dropbox-auth` を完全一致で追加
     （Cloudflare PagesのクリーンURLのため拡張子なし。ローカル開発は
     `http://localhost:5173/dropbox-auth.html` 等、実際に開くURLと
     完全一致させる）。「Allow public clients (Implicit Grant &
     PKCE)」は有効のまま
  5. App keyを `src/dropbox/dropbox.ts` の定数へ埋め込む
  開発ステータスで追加ユーザーは有効化済み（500人まで連携可、
  2026-12-19）。50人連携に達すると2週間以内に本番申請の承認が
  要る。申請時は上記の共有フォルダ理由を説明材料にする。
  ブランディング／利用規約適合（2026-12-19確認・修正）:
  privacy.htmlにDropbox連携節（日英、開発者の責任明記）を追加し、
  認証ページに見出しのアプリ名・非提携の一文・プライバシー
  ポリシーへのリンク・.dbignore初期全除外の説明を追加、ボタン色は
  Dropboxブルーを避けた。Brandingタブ用アイコンは既存アイコン
  から `public/icons/icon-64.png` / `icon-256.png` を生成済み
  （コンソールへのアップロードは別途行う）
- API制約: 一覧は `files/list_folder`（recursive、limit 2000）＋
  `list_folder/continue` でページネーション。単発アップロード上限
  150MBのため、8MiB超はupload session（8MiBチャンク、4MiBの倍数）
  で送る。変更判定はrev＋content_hash（4MiBブロックSHA-256の
  連結SHA-256）。削除は `files/delete_v2`。履歴は
  `files/list_revisions`＋`rev:` ダウンロード。429はRetry-Afterを
  尊重して一度だけ再試行。APIホストは `api.dropboxapi.com` /
  `content.dropboxapi.com` で、CORSでブラウザから直接呼べる前提
  （実アカウント未検証）
- 制限・未検証: 実アカウント接続と、Safari＋Chrome・2アカウント間
  での共有フォルダ編集は実機確認済み（2026-12-19）。競合・
  3-wayマージ・変更履歴・自動保存／定期同期の実挙動は未確認。
  チーム／共有フォルダの名前空間はルート名前空間のみ対象。
  パスの大文字小文字はDropbox側が区別しないため、ローカル側と
  食い違う場合は競合・上書きの可能性がある。ルート全体が対象の
  ため、`.dbignore` で除外していない大きなフォルダを同期対象に
  すると初回ダウンロードが大きくなる

## ライセンス方針（2026-12-19）

- 自作部分（コード・ドキュメント・アイコン・seed・demos・
  feature-docs・avfs-files等）はMITライセンス。`LICENSE`
  （Copyright (c) 2026 code-static contributors、個人名は出さない）、
  package.jsonの`"license": "MIT"`、README日英のライセンス節で表示
- 第三者部品はMITの対象外。同梱物・実行時取得物の一覧、ライセンス、
  表示・対応ソースの義務は`THIRD_PARTY_NOTICES.md`に集約する
- 要注意部品: ZenFS系（LGPL-3.0-or-later、バンドル組み込み）、
  PySide6/Qt（GPL-3.0-only、分離配布・対応ソース同所配置・既定無効）、
  OpenJDK（GPL-2.0+Classpath例外）、同梱glibc（LGPL-2.1+）、
  cli-tools deb内GPL部品、Noto CJKサブセット（OFL-1.1）
- 既知の不足: PySide6以外のGPL/LGPL部品は対応ソースを同所に置かず、
  上流入手先の案内のみ。厳密遵守を求める場合は追加対応が必要
  （詳細は`THIRD_PARTY_NOTICES.md`末尾）
- 旧版（legacy/github-io）にも同じ方針を適用する

## 実フォルダ保存のバックグラウンド同期（2026-12-19）

- 背景: Chromeの実フォルダ編集で保存が遅い。保存経路はVSCode
  プロバイダ `writeFile` → ZenFS → WebAccess（mainはデーモン内、
  旧版は `@zenfs/dom`）の `createWritable` 書き込み＋close確定まで
  待つため、実フォルダ側の遅延がそのまま保存待ちになっていた
- 方式: `/mnt/<name>` 配下へのエディタ保存は即時完了し、
  `real-folder-sync-core.js` のキューでバックグラウンド書き込みする。
  同一パスへの連続保存は最新内容へ集約し、世代管理で古い書き込みが
  新しい内容を上書きしない。未同期分はプロバイダの readFile / stat /
  readdir へオーバーレイ表示し、同期完了後も保存時点のmtimeを返して
  エディタが外部変更と誤認しないようにする（実ファイルがその後
  変われば署名不一致でオーバーレイを外す）
- 失敗・競合: ステータスバーに同期中／失敗を表示し、失敗時は通知と
  再試行コマンド（`code-static.retryFolderSync`）を出す。保存後に
  実ファイルが変わっていた場合は署名（mtime:size）判定で競合として
  失敗させ、再試行で保存内容により上書きする。ポーリング／watchの
  自分書き込み通知は未同期パスについて抑止する
- 離脱・再起動: 未同期分はIndexedDB
  （`code-static-real-folder-sync`）へ保存し、次回マウント時に
  再同期する。未同期がある状態でのページ離脱は beforeunload で警告。
  削除・リネーム・アンマウントは未同期分を書き切ってから実行する
- 制限: シェル・実行プロセスからの直接書き込みは従来どおり同期的。
  同期完了前にシェル等が実ファイルを読むと保存前の内容が見える場合が
  ある（エディタ経由の読み取りはオーバーレイで最新を返す）。
  main・旧版の両方に適用。実フォルダピッカーでの実機確認は未検証
## git競合ファイルの表示改善（2026-12-19）

- 報告「競合マーカーがテキストエディタにそのまま表示される」への
  対応。原因は vscode.merge-conflict 拡張（競合ブロックの
  ハイライトと「現在の変更を取り込む」等のCodeLensを出す本家内蔵
  拡張）が同梱されていなかったこと。手動マージ対応時の記録
  「競合マーカー用CodeLens拡張は同梱済みのものが効く」は誤り
- `@codingame/monaco-vscode-merge-conflict-default-extension`
  41.0.0（MIT、本体約175KB）を依存へ追加し、setup.tsで他の
  default-extensionと同様にimportする。activationEventsは
  onStartupFinishedで、開いたドキュメント内の競合マーカーを走査して
  現在側／入力側の色分け装飾とCodeLens（現在の変更を取り込む／
  入力側の変更を取り込む／両方の変更を取り込む／変更の比較）を
  出す。SCM競合グループのコンテキストメニュー「すべて現在の
  変更を取り込む／入力側を取り込む」も、プロバイダID `git`・
  グループID `merge` が本家のwhen句と一致するため自動で出る
- SCM「マージの競合」グループのファイルクリックは、従来の差分
  表示ではなくマーカー入り作業ツリー自体を開くよう変更（CodeLens
  でその場で解消できる）
- 3-wayマージエディタへの導線を追加: コマンド
  `code-static.git.openMergeEditor`（SCM競合グループの
  コンテキストメニュー、競合マーカーのあるエディタのタイトル、
  コマンドパレット）。基準・現在・入力は未マージindexの
  stage 1/2/3（`parseGitIndexEntries`でindexからstage別oidを
  読み、`readConflictStageContent`でblob取得）、結果は作業ツリー。
  片側削除等で現在・入力が揃わない場合は作業ツリーを開く。
  Drive/Dropbox競合のマージエディタとは別経路で、解消後は
  保存→ステージ→commitの既存フロー
- 検証: git-merge単体テストへstage別oid・内容の検証を追加。
  ヘッドレスChrome（ローカルdist）で実際に競合を作り、CodeLens
  表示、「現在の変更を取り込む」クリックでマーカーごと置換、
  保存→`git add`→`git commit`でMERGE_HEADが消えること、
  マージエディタが現在／入力／結果（基準）の3ペインで開くことを
  確認
- mainと旧版（legacy/github-io）の両方へ適用する

## OPFS起動失敗（offset is out of bounds）修正【2026-12-19】

- 症状: 「OPFS probe/init failed: offset is out of bounds」で
  IndexedDBへフォールバックし、OPFS側workspaceが見えなくなる。
  再読み込みでも解消しない。改名（18c1dcf）後に報告されたが、
  OPFS名（code-static-home）とデーモンは改名で不変であり、
  改名自体が原因ではない
- 原因: チャンク保存は「チャンク→メタ」の順で書くため、
  書き込み途中の終了（リロード等）ではメタのsizeより大きい
  チャンクが残り得る。ChunkedBackend.loadがそのまま
  data.set(part, offset)するとRangeError
  （offset is out of bounds）になり、FS全体の初期化が失敗して
  IndexedDBフォールバックしていた
- 修正: load時にチャンクをメタのsizeへ切り詰め、短小・欠落は
  ゼロ埋めで復旧して起動を継続する（警告ログ付き。次回putで
  実体へ書き戻す）。OPFSレコードが壊れている場合も、その
  レコードだけ読み飛ばして実体は消さない。フォールバック警告
  文言に「OPFS側ファイルは削除されておらず見えないだけ」を明記
- 検証: 単体テスト2件追加（メタより大きいチャンク、欠落・短小）。
  ヘッドレスChromeで実OPFSのチャンク末尾へ余分なバイトを足した
  状態から再起動し、OPFSのまま起動して既存ファイルが読める
  ことを確認

## スマホ版を別ページ展開（2026-12-19）

- 経緯: スマホ小画面ではIDE本体のエディタ幅が164px（390px幅時）
  しかなく実用困難。調査でA（小画面適応）/B（専用設定）/
  C（別ページ）を比較し、ユーザーがC案を選択した
- 入口: /mobile（mobile.html、Vite複数エントリ）。IDE本体の
  コマンド code-static.openMobile と、小画面（幅600px未満）起動時の
  誘導通知（強制遷移なし、「今後表示しない」可）から辿れる。
  スマホ版からIDE本体へのリンクもある
- 構成: ファイル一覧／単一エディタ（textarea＋行番号）／
  ターミナル／表示の下部タブ。タップ対象44px目安、
  visualViewportでキーボード表示時の高さ追随、ターミナル
  修飾キー行（Ctrl/Esc/Tab/矢印/^C/^D）
- 切り出し: workbench initializeは呼ばない。initWorkspace()
  （FS初期化＋seed＋avfs-files展開）、Shell＋
  dispatchExternalCommand、tools.tsの実行ハンドラ登録
  （builtin-extensionsの各activateと同内容をスマホ版側で登録。
  拡張の有効/無効は持たない）、display-tab.tsへ追加した
  スマホ用アタッチ口（attachMobileDisplayCanvas /
  mobileDisplayPointer / setDisplayWindowMappedHandler）を再利用。
  データは同一オリジンでOPFS/IndexedDB/トークンを共有する
- 軽量構成（iOSタブメモリ上限対策）: LSP・拡張・SCM・デバッグ・
  ハイライトなし。Python warmPool=0、実行プールとメモリ予算を
  小さく固定。実行系Workerは使う時だけ起動する。
  初期ファイル（deb/demos/feature-docs）の自動追加はスマホ版では
  行わない
- SAB: COOP/COEPは本体と同じcoi-serviceworkerが後付けする
  （WebKitはCOEP require-corp、iOSの他ブラウザもWebKitのため
  同じ）。初回訪問のSW登録→リロード待ちは本体と同じ判定。
  SAB不可でもFSデーモン接続（MessagePort）とファイル操作は
  成立するため、閲覧・編集保存のみの縮退で起動し、実行・表示が
  使えない旨を表示する（?nosab= で縮退を再現可能）
- SharedWorker不可（iOS 16未満等）は既存の単一タブ方式へ落ちる。
  OPFSはデーモンWorker内のsync access handle経由が前提で、
  createWritableには依存しない（既存実装のまま）
- Drive/Dropboxは接続状態表示のみ（トークン有無）。同期操作は
  IDE本体。旧版（github.io）は別オリジンのため対象外
- 検証: ヘッドレスChrome 390x844で起動・ファイル一覧・編集保存・
  ターミナル実行・Python実行・clangコンパイル実行・表示ビュー
  アタッチを確認。実機（iOS Safari/Android Chrome）のSAB成立、
  長押し選択、キーボード実挙動、メモリ上限は未検証

## 表示タブ/表示ビュー非表示時の描画停止（2026-12-20）

- 経緯: 表示タブはretainContextWhenHiddenで、別タブへ切り替えても
  コンポジタの描画が続いていた（静止時は定期描画なしだが、
  GUIが描き続ける間は非表示でも合成・canvas描画・
  フォールバックdataURL送信が続く）。ユーザーが非表示時停止を選択
- IDE本体: WebviewPanelのonDidChangeViewStateでvisible切替時に
  setRenderingEnabledを切り替える。直接canvas接続・
  フォールバック（dataURL）両経路とも非表示中は止まる
  （フォールバックは保留タイマも破棄し、送信直前にもvisibleを
  確認する）。タブ閉鎖時の既存挙動（detach＋描画停止、接続・
  プロセス継続、close要求なし）は不変
- スマホ版: ビュー切替でsetMobileDisplayVisibleを呼び、
  表示ビューを離れたら描画停止、戻ったら再開する。
  canvas接続待ちの間に別ビューへ移った場合も描画しない
- 非表示中もpresentのスナップショット取り込み・バッファ
  release・frame callback即時完了は行うため、描き続ける
  GUIアプリは固まらない。再表示時は全面再描画＋presentで
  最新画面になる。入力フォーカスは無効化時にleaveされ、
  再有効化時に前面surfaceへ戻る（コンポジタ既存挙動）
- 旧版（legacy/github-io）には仮想ディスプレイ自体が無いため
  対象外
## スマホ版シンタックスハイライト（2026-12-20）

- 段階2「ハイライトのみ」。textarea背面に色付け済みpreを重ねる
  定番方式（textarea文字は透明・キャレット表示、preが色付き文字を
  表示）。折り返しは従来どおり無効（white-space: pre）で、
  フォント・行高・パディング・tab-size: 4を両要素で揃える
- スクロール同期はscrollTop代入ではなくtransform追随
  （スクロールバー幅の分だけpre側の可動域が不足し、右端・下端で
  ずれる問題を回避。行番号も同じ方式に変更）
- トークナイザは自前簡易実装（src/mobile/highlight-core.js +
  .d.ts、TextMateエンジン不使用）。C/C++・Python・JS/TS・
  シェル・JSON・HTML/CSSを拡張子で判定し、コメント・文字列・
  キーワード・数値・関数名・プロパティ程度を色分けする。
  HTML内のscript/styleはJS/CSSとして色分け。不明言語と
  256KB超はプレーン表示。生成HTMLは全てエスケープ済みで、
  テキスト内容は入力と完全一致する（末尾改行・タブ・日本語・
  絵文字含む。tests/avfs/mobile-highlight.test.js）
- 制限: f文字列・テンプレートリテラルの埋め込み式、シェルの
  ヒアドキュメントと$(...)内、SCSS固有構文は色分けしない。
  JS正規表現と除算は直前トークンによるヒューリスティック判定
- IME変換中はハイライト層を隠して変換中の文字をそのまま表示し、
  確定後に再色付けする（日本語入力の二重表示回避）
## スマホ版エディタのインデント保持（2026-12-20）

- Enterで現在行のインデント（先頭の空白・タブ）を次行へ引き継ぐ。
  計算は純粋関数（src/mobile/indent-core.js + .d.ts、
  tests/avfs/mobile-indent.test.js）で、mobile.tsが適用する。
  適用はexecCommand('insertText')優先でundo履歴を残し、
  使えない環境ではsetRangeText+input通知へ落とす
- 追加インデント: 開き括弧{[(の後（全言語）、Pythonの行末:の後、
  シェルのthen/do/elseの後、HTMLの開始タグ（空要素除く）の後で
  一段深くする。{ | }の間では中間行を作り閉じ括弧側を元の深さへ
  戻す。単位は文書から推定（タブ字下げがあればタブ、空白は最小の
  正の字下げ幅を2〜4で頭打ち、判定不能時はTab挿入と同じ空白2つ）
- Backspaceはインデント末尾で一段分（タブ1つ、空白は単位境界まで）
  まとめて消す。選択範囲Enter・行途中Enter・空行Enterも保持対象。
  IME変換中（isComposing/keyCode 229）のEnter/Backspaceは素通し
- 入れていないもの: コメント継続の自動挿入、閉じ括弧を打った時点の
  自動デデント、Shift+Tab、文字列・コメント内の括弧や:の除外
  （行末判定の単純ヒューリスティック）
## スマホ版エディタのUndo/Redo（2026-12-20）

- Cmd/Ctrl+ZでUndo、Cmd/Ctrl+Shift+ZとCtrl+YでRedo。
  エディタ上部にUndo/Redoボタンも置く（スマホのソフトウェア
  キーボードでは修飾キーが無いため。無効時は淡色表示）
- textarea標準のundoはプログラム的変更（インデント保持の改行挿入、
  Tab挿入等）で履歴が壊れるため自前履歴スタック
  （src/mobile/undo-core.js + .d.ts、tests/avfs/mobile-undo.test.js）。
  状態は全文スナップショット＋選択範囲で、カーソル・選択も復元する
- まとめ方: 連続打鍵・連続削除は1単位（空白を打った直後・改行・
  区切る。時間間隔では区切らない）。改行・Tab・貼り付け・選択置換等は
  1回1単位。上限200単位・合計約400万文字で古いものから捨てる
- ファイル切替で履歴リセット、保存しても履歴は保持する。
  未保存表示は保存済み内容との比較で判定するため、保存状態まで
  Undoすると未保存表示が消える。IME変換中は介入しない。
  Undo/Redo適用時はinput経路でハイライト・行番号・診断を追随させる
## スマホ版C/C++ドライコンパイル診断（2026-12-20）

- C/C++ファイル（.c/.h/.cpp/.cc/.cxx/.hpp/.hh。.inoはArduino環境
  前提のため対象外）編集中、変更時1秒間隔（スロットル。打鍵が
  続いても期限は延びず実行時点の最新内容で走る）でドライコンパイル
  （構文チェックのみ）し、構文エラーをPyright診断と同じリスト・
  行番号色付けへ表示する。ファイルを開いた時点でも1回走る
- コマンドは設定code-static.mobile.c.compileCommand（IDE本体の
  設定UIにも登録、スマホ版はsettings.jsonから読むため変更は
  リロード後反映）。既定は単純clang（clang -fsyntax-only {file}、
  C++はclang++へ読み替え）。{file}へ未保存内容の一時ファイル、
  {dir}へ実ファイルのディレクトリが入り、{file}が無ければ末尾へ
  追加する。空文字で無効
- 未保存内容は実ファイルと同ディレクトリの一時ファイル
  （.<base>.code-static-dry<ext>）へ書いてチェックし、実ファイルは
  上書きしない。相対includeは実ファイル基準で解決する。一時ファイルは
  実行後に必ず消し、生成物は残さない。実行はターミナルと別Shell
  インスタンス（cwd・履歴を乱さない）。同時実行は1つまで、
  実行中の変更は完了後に改めて1秒間隔、世代管理で古い結果を破棄
- 診断解析はclang/gcc形式（path:line:col: severity: message）の
  うち対象ファイル分のerror/warningだけ（ヘッダ分・noteは行番号が
  対応しないため落とす）。解析できない失敗（clang取得失敗・
  コマンド不在等）はエラー表示して止め、打鍵ごとに再試行しない
  （再試行ボタン／ファイル再オープンで再開）。SAB不可縮退時は
  理由表示のみ。実行ボタンとは別Shell・別経路で競合しないが、
  clangプールは共有のため同時実行時は順番待ちになる場合がある
- 実装: src/mobile/c-diagnostics-core.js（判定・コマンド組み立て・
  診断解析の純粋関数）+ src/mobile/c-diagnostics.ts（間隔・世代・
  一時ファイル管理）。tests/avfs/mobile-c-diagnostics.test.js。
  clangドライバ互換層（src/avfs/runtimes/clang.js）へ
  -fsyntax-only対応を追加（cc1 -fsyntax-only、生成物なし。
  IDEターミナルでも使える）
## スマホ版 診断のみLSP（段階3、2026-12-20）

- .py/.pyiを開いた時だけPyrightを遅延起動し、診断のみ表示する
  （補完・ホバー・定義ジャンプ・clangdは入れない）。同時1サーバ、
  別言語ファイルへ切り替えて3分でアイドル停止、解析範囲は
  diagnosticMode: openFilesOnly（pyright.tsのconfiguration共通）
- bridge.ts（VSCode API変換）は使わず、LspClient＋pyrightDefinitionの
  上に診断コールバックとドキュメント同期だけの薄い層
  src/mobile/pyright-diagnostics.ts を置く。編集は300msデバウンスの
  全文didChange、保存時はflush＋didSave、開いた.pyは疑似オープンの
  まま残してimport解決の対象にする（IDE本体のsyncUnopenedFilesと同扱い）
- 設定読み取りの差し替え: pyright.ts / pyside6-stubs.ts の
  vscode.workspace.getConfigurationを src/lsp/config-reader.ts 経由にし、
  IDE本体はregisterLspServerがreaderを登録（従来どおりsettings.jsonを
  読む）、スマホ版は未登録のため既定値（typeCheckingMode=standard、
  PySide6スタブなし）で起動する。これでpyright.tsからvscode静的
  importが消えた。pyright本体は.pyを開いた時に動的importする
- 表示: エディタ下部診断リスト（行番号・深刻度・メッセージ・コード、
  タップで該当行へカーソル移動＋スクロール）と行番号色付け
  （updateLinesがspan化。行数・診断版数が変わらなければ再構築しない）
- Pyright WorkerはSAB不要のため、?nosab=1縮退でも診断は動く
  （ヘッドレスChrome 390x844で確認: 型エラー3件表示、タップで4行目へ
  移動、編集修正で診断消滅、.txt切替でパネル非表示、nosabでも診断表示。
  起動は初回約29秒（CDN取得込み）、2回目約20秒）
- 未検証: アイドル停止の実発火（3分待ち）、実機iOS Safariでの
  メモリ・起動時間、IDE本体のsettings.json変更反映（reader経由に
  変わったが読み取り経路自体は従来と同一）

## スマホ版 Drive/Dropbox同期（段階1、2026-12-20）

- 同期ロジックはIDE本体と1本化し、複製しない。通知・進捗・
  設定読み取り・ログだけを src/core/sync-host.js のUIアダプタで
  差し替える。ホスト未設定時（IDE本体）は従来どおりVSCode通知と
  workspace.getConfigurationを使うため本体挙動は不変。
  progress.tsもホスト経由に切り替わる
- スマホ版UI: ファイルビュー上部にDrive/Dropboxそれぞれ
  状態表示＋同期（未接続時は接続/再接続）ボタン、競合一覧と
  ローカル/リモート採用の2択。3-wayマージエディタ・変更履歴・
  復元は入れない。明示同期ボタン中心で、自動保存・定期同期は
  設定が有効な場合のみ既存タイマーが動く
- 設定はsettings.json（IndexedDB vscode-web-db /
  vscode-userdata-store の /User/settings.json）から同期関連
  キーだけ正規表現で読む（folderNameを誤読して別フォルダへ
  同期しないため）。Pyright診断の設定は既定値のまま
- トークン・baseline・ignoreはIDE本体と共有。同時同期は
  localStorageロック（心拍20秒、60秒で失効）で別ページの
  同期を中止する。Driveトークンは約1時間で失効するため
  再接続導線（認証専用ページ＋BroadcastChannel既存方式）を
  ボタンに出す。Dropboxはrefresh自動更新
- 未検証: 実アカウント同期、Drive再接続ポップアップが
  スマホブラウザで成立するか、実機iOS/Android

## workbenchスマホ版試作（2026-12-20）

- 経緯: スマホ版（/mobile）は軽量で、同期・ハイライト・診断LSPは
  段階1〜3で入ったが、補完・ホバー・clangd・SCM・拡張は無い。
  VSCode workbench資産をスマホ用構成で起動する別エントリ案を
  試作し実測した。fork改造はしない
- 入口: /mobile-workbench（mobile-workbench.html、Vite複数エントリ）。
  IDE本体のコマンド code-static.openMobileWorkbench からも開ける。
  現行スマホ版とIDE本体の挙動は変えない
- 構成: 同じinitializeを、スマホ専用configurationDefaults
  （単一エディタグループ、サイドバー・パネル初期非表示、ミニマップ・
  パンくず無効、フォント16px/行高24px、アクティビティバー・
  ステータスバー非表示、idleShutdown 3分）とdefaultLayoutで起動。
  自前DOMの下部タッチバー（ファイル/エディタ/ターミナル/表示/実行/
  保存/コマンド/SCM/拡張＋修飾キー行、44px以上）からレイアウト
  コマンドを叩く。サイドバーはCSSオーバーレイで88vw幅に広げる
  （increaseViewWidthは効かなかった。内部DOM依存で上流更新時に
  要再確認）。タブ高44px・ツリー行36pxもCSS上書き
- レイアウト状態の分離: ワークスペーススコープのストレージを
  メモリ内DBに差し替え、IDE本体のレイアウトを上書きしない。
  設定・拡張・Drive/Dropboxトークン・ワークスペースは同一オリジンで
  共有する。configurationDefaultsはユーザー設定より低優先度のため、
  settings.jsonで明示した項目はスマホ用既定値より優先される
- 初期ファイル自動追加は行わない。SAB必須で縮退動作は無い
  （不可時は旧版案内画面）
- 実測（ヘッドレスChrome、タッチエミュレーション、ローカルdist。
  VM負荷で起動時間は大きくばらつく）:
  - 390x844: 操作可能まで約8〜12秒（負荷時は50秒超）、転送約22MB、
    JSヒープ約133〜150MB。現行スマホ版は約2.7〜3.4秒・約8.3MB・
    約43〜45MB。IDE本体390px幅のエディタ164pxに対し、試作は
    エディタ382x749px（幅98%）、タブ99x44px、下部バー390x57px・
    ボタン44x56px、ツリー行36px、サイドバー表示時343px
  - 360x800: 操作可能まで約7.9秒、エディタ352px幅、タブ44px高
  - 成立: ファイル一覧・開く、編集保存、実行ボタン（Python実行で
    副作用ファイル生成を確認）、ターミナル表示・最大化、コマンド
    パレット（376px幅）、SCMビュー、拡張ビュー（Open VSX一覧）、
    表示タブ。リロード後も起動する（約13秒、パネルは開いたまま
    復元される場合がある）
- 判断: 試作として成立する。機能はIDE本体同等だが、転送量は現行
  スマホ版の約2.7倍、JSヒープ約3倍で、iOSタブメモリ上限では
  現行スマホ版より不利。現行スマホ版を置き換えず併存させる
- 未検証: 実機iOS Safari/Android ChromeでのSAB成立、長押し選択、
  キーボード実挙動、タブメモリ強制終了。Mac Safariで動いても
  iOSの保証にはならない

## スマホ版2種の併存と選択導線（2026-12-20）

- 経緯: workbenchスマホ版を実機で試した利用者から「使えないほどの
  重さではなかった」と報告があり、軽量版（/mobile）とworkbench版
  （/mobile-workbench）を並行で進め、利用者が選べる形にすることに
  なった。「試作」表記は外し、正式な併存として位置付ける
- 位置付け: 軽量版は高速起動で、SAB不可でも閲覧・編集保存・
  Drive/Dropbox同期・Pyright診断が使える。workbench版は補完・
  ホバー・clangd・SCM・拡張等IDE本体同等の全機能だが、転送量
  約22MB・JSヒープ約133〜150MBと重く、SAB必須で縮退が無い
- 導線:
  - 軽量版ヘッダに「workbench版」リンク、workbench版下部タッチ
    バーに「軽量版」ボタンを置き、相互に同一タブで移動する。
    未保存がある場合は保存確認を出す（軽量版はconfirmで保存して
    移動／留まる、workbench版は保存して移動／保存せず移動／留まる）
  - IDE本体コマンドは「スマホ版（軽量）を開く」「スマホ版
    （workbench・全機能）を開く」の2件（コマンドIDは不変）
  - 小画面（幅600px未満）でIDE本体を開いた時の誘導通知は両方を
    選択肢に出し、「今後表示しない」は維持する。強制遷移はしない
  - 前回使った方をlocalStorage `code-static.mobilePreferred`
    （light / workbench）に覚え、誘導通知の先頭ボタンにする。
    記憶は各スマホ版の起動時と、コマンド・通知・相互リンクでの
    選択時に更新する（src/core/mobile-choice.ts）
- 同時起動時の干渉: 同一オリジンでワークスペース（FSデーモン）・
  設定・拡張・Drive/Dropboxトークン・baselineを共有する。
  レイアウト状態はworkbench版側で分離済み。Drive/Dropboxの
  同時同期は既存のlocalStorageロックで止まる。残る干渉は、
  同じファイルを両版で未保存のまま編集した場合に後から保存した
  方で上書きされる点で、READMEに制限として明記した。
  SharedWorker不可環境（iOS 16未満等）では単一タブ方式へ落ち、
  後から開いた側がFSへ接続できない場合がある点も従来どおり

## サーボスライダー複合デモ（2026-12-20）

- `demos/composite/servo_slider/` に、Arduinoスケッチ
  （`servo_slider.ino`、Servoライブラリで9番ピン、シリアル9600bpsで
  角度0〜180を受け取り `ANGLE <角度>` 返答、起動時 `READY <角度>`）、
  `diagram.json`（Uno＋`wokwi-servo`、9→PWM / 5V→V+ / GND.1→GND）、
  Python tkinterアプリ（`servo_slider.py`、スライダー0〜180、接続状態と
  Arduino返答の角度表示）を追加した
- Pythonの接続先は既定sim（`arduinosim://`）。`--real`（ポート選択
  ピッカー）／`--port webserial:<番号>`／ウィンドウ上部の
  sim・実Arduino切り替えで実機へ切り替えられる。実機は開いた直後の
  リセット完了（`READY` 受信）を待ってから角度を送る。simは即送る
- 動作確認用に `--auto 30,150,90`（スライダー自動移動、返答一致で
  `DEMO_OK` を出して終了）を付けた
- demos zipは1.1.0へ上げ、初期ファイル世代3として配布する。
  完了済みプロファイルにも新しいdemos zipが一度届く（旧1.0.0 zipは
  削除されず残る）。seed READMEのファイル名変更に伴いavfs-filesは
  1.2.18へ再生成。feature-docs zipは同名で再生成（完了済み
  プロファイルへは再配布されない）
- サーボ部品はシミュレータでPWMパルス幅から角度を算出して表示する
  既存実装（`servoAngleFromPulseUs`）で動く

## ユーザーwasmコマンド（wasm-em / wasm32 .deb）とuplatex-wasm（2026-12-20/21）

設計・形式・生成方法の正本は
[deb-wasm-em/README.md](deb-wasm-em/README.md)。ここには決定と
実測だけを記録する。

- 形式: .deb容器、Architecture `wasm-em`（emscripten）/
  `wasm32`（純WASI、2026-12-21追加）、マニフェスト
  `/usr/share/code-static/packages/<package>.json`、グルーJS＋wasm組は
  `/usr/bin/<name>.js`＋`.wasm`（名前はマニフェストname、argv0は
  拡張子なし）。直接パス実行なし、名前実行のみ（組込み＞wasm＞
  rootfs ELF）。FS橋渡しはSAB同期RPC＋emscriptenカスタムFS
  バックエンド（OPFS同期ハンドル直接渡しは採らない。実体が
  デーモン所有チャンク化OPFSで排他・二重管理になるため）
- 権限モデルは無し（ユーザー決定）。マニフェストに権限宣言
  フィールドは入れず、aptと同じフル権限で動く。ただし
  インストール時の信頼確認（kindに応じた注意文・入手元・
  コマンド名を表示して承認）は入れる。wasm32は任意JSではないが
  FS全体・ネットワーク等のフル権限である旨を表示する
- 実例uplatex-wasm 1.0: euptex/dvipdfmx wasm＋tier1 texmf
  （jsarticle＋原ノ味、事前生成uplatex.fmt含む）。641ファイル、
  展開30,984,773バイト、.deb 20,960,720バイト（19.99MiB）、
  SHA-256 `c81cbb55a231c13f40c26351f9135f094622c8878c135ec56965e2f5592fb4f7`。
- 実例uplatex-wasm 1.1（2026-12-21、texmf不足への対応）:
  tier1の上に標準パッケージ群（jlreq、hyperref+pxjahyper、
  otf deluxe、tikz/tcolorbox、geometry、booktabs、enumitem、
  xcolor、listings、siunitx等と依存閉包。tex/latex 8→80
  ディレクトリ）を重ねた。2,337ファイル、展開65,276,560バイト、
  .deb 30,949,054バイト（29.52MiB）、
  SHA-256 `4857c133f02456ed4b96f9ef61b8b2fed123f85d909a54d2b502a06a3341eceb`。
  日本語フォントは原ノ味2書体へ代替（otf Light/Bold/Heavy→
  Regular/Medium）、Latin Modern type1部分収録（不足サイズは
  近傍pfbスケール）、jlreq字取りVF・bxjscls・biblatex・mintedは
  除外。サイズ上限は25→30MiBへ引き上げ（xzなら約22MiB実測だが
  インストール時CDN取得を避けるgzip判断を維持）。
  不足分は~/texmf（TEXMFHOME、ls-R不要）か.tex同フォルダで
  利用者が追加可能（wasm実行で確認）。検証: jlreq/jsarticle/
  縦書き/指定12パッケージ全入り文書をネイティブとwasm
  （Node直接実行）でuplatex→dvipdfmx→PDF確認。
  ヘッドレスChrome実IDEでの導入・組版は未検証
  生成は `scripts/build-uplatex-wasm-deb.py`（再現可能:
  mtime固定＋SOURCE_DATE_EPOCH、同一入力で同一SHA-256を確認）。
  shell_escape無効・mktex*無効・dvipdfmx.cfgのEPS→gs無効を
  バンドル生成側で実施。ライセンス文はdeb内
  `usr/share/doc/uplatex-wasm/licenses/` に一式同梱
  （原ノ味OFL 1.1、CMap Adobe BSD-3、euptex/ptexenc/jsclasses/
  platex base BSD-3、dvipdfmx GPL-2、kpathsea LGPL、
  Emscripten/musl等）。THIRD_PARTY_NOTICES.mdにも追記
- グルーは `-sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV` が必須。
  初版はENV未exportでマニフェストenv（TEXMFCNF等）が届かず
  警告が出た（組版自体はコンパイル時既定パスで成立）。
  再リンクして解消（グルー各+18バイト、wasm不変）。
  Node検証でjsarticle 1ページ uplatex→dvipdfmx→PDF
  22,023バイトを確認
- 配布（ユーザー決定）: 初期ファイルには入れず、リポジトリ内
  `deb-wasm-em/examples/uplatex-wasm/` に置き、GitHubから手動
  ダウンロードしてarchiveボタン / `dpkg -i` で導入する。
  約20MBを全利用者・完了済みプロファイルへ世代配布するには
  重く、任意JSのため明示取得が前提。public/に置くとpages.devへも
  配信されるため置かない。git容量は版ごとに約20MBのblobが
  履歴に残るが、既存のopenjdk21（約64MB）/pyside6（約84MB）と
  同種で許容。分割は手動DLの再結合を強いるため不採用、LFSも
  不採用。更新頻度が上がればReleaseアセットへ移しexamplesには
  README＋リンクを残す
- フェーズ2（未実装、設計はdeb-wasm-em/README.md）:
  `wasm install/list/remove`、zip補助形式（.deb経路へ寄せる）、
  展開高速化。apt list/apt経路は結論として可能で改修は小:
  自前リポジトリ（Release＋binary-wasm-em/Packages.gz＋pool）を
  配信し、索引取得の複数ソース化＋`apt list`利用可能一覧追加で
  `apt update/list/install` に乗る。照合・信頼確認は既存流用。
  ただし同一オリジン配信にするとpublic/配置＝pages.dev配信に
  なる点は手動DL決定とは別判断
- seed READMEへ導入手順を追記し、avfs-filesは1.2.19へ再生成
  （pin更新済み、テスト通過）
- wasm32（純WASI）経路（2026-12-21、ユーザー指示）:
  Architecture `wasm32` を許可し、マニフェスト kind `wasi` の
  単体.wasmを既存WASI runtime（`./prog.wasm`と同じ）で名前実行
  する。entry省略時の既定は `/usr/bin/<name>`、明示で
  `/usr/bin/<name>.wasm` 等も可。名前解決は組込み＞ユーザーwasm＞
  rootfs ELFのまま、直接パス実行は従来の `./prog.wasm` のみ
  （rootfs binに置かれただけのwasmは名前実行しない）。共有FS
  （preopen cwd＋`/`）・stdin/stdout/stderr・引数・env・cwd・
  終了コード・パイプライン段組みは通常プロセスと同じ経路。
  信頼確認はwasm-emと同様に入れ、文言はkindで出し分ける
  （判定は wasm-commands.js の wasmTrustNoteKinds）。
  `readonly` はemscripten読みキャッシュ専用でwasiでは無効。
  実例wcount-wasm 1.0（wc風、libc無しfreestanding C、
  preview1直接import、wasm 7,560バイト、.deb 4,422バイト、
  SHA-256 `a4cd3d949cdf9343e33348e402920441cd5267c57f0c5f62c4cb6adbe2967a2e`）を
  `deb-wasm-em/examples/wcount-wasm/` に生成スクリプト
  （build.py、python3＋clangのみ・再現ビルド）付きで置いた。
  単体テスト tests/avfs/wasm-commands.test.js でArchitecture
  許可・信頼確認判定・マニフェスト既定値・実例.deb中身と
  WASI runtime実行を検証。ブラウザ実検証は後段QA
- 追加texmfパッケージ（2026-12-21、ユーザー提案）: 不足
  パッケージの追加は本体uplatex-wasmへ取り込まず、コマンドを
  含まないファイル展開のみの追加.deb
  `uplatex-wasm-texmf-extra`（Architecture `all`、
  Depends: uplatex-wasm）へ累積して版を上げる。本体1.1入り
  標準群（指定12件含む）は分離し直さない（本体再DL・再導入を
  全員に強いる割に数MBしか軽くならない）。配置先は
  TEXMFLOCAL（`/usr/local/share/texmf`、ls-R同梱）で本体
  texmfと所有を重ねないため、本体更新の差分削除で消えず、
  追加側削除でも本体は壊れない。ls-R所有者を1パッケージに
  限るため追加分は分けず累積する。wasm・マニフェストを
  含まないため信頼確認は出ない。Dependsは警告のみで
  自動取得・順序強制はしない。v1.0はimport/mdframed/pdfpages
  と依存閉包（zref/eso-pic/pdflscape/count1to/pax）＋本体
  color.styが読むのに本体に無いmathcolor.ltx、46ファイル、
  .deb 82,924バイト、SHA-256
  `24be026895333c854dc2e886c715d82ea1406e1d6f3ba4fe72c874e0d08e65ab`。
  生成は `scripts/build-uplatex-texmf-extra-deb.py`、配布は
  `deb-wasm-em/examples/uplatex-wasm-texmf-extra/` から手動DL。
  pdfpages/graphicxのPDF取り込みは.xbb事前用意が必要
  （shell_escape無効・extractbb未収録）。方式比較の詳細は
  deb-wasm-em/README.md「追加 texmf パッケージ」

## オフライン一括ダウンロード（2027-01-01）

- コマンド `code-static.downloadOfflineCache`
  （「code-static: オフライン起動用キャッシュを一括ダウンロード」）。
  実行前にカテゴリ別の取得済み/未取得・容量、空き容量、
  永続化状態を表示して確認する。取得済み確認はこの事前表示が
  兼ね、専用コマンドは作らない。削除は既存の
  「キャッシュを全て削除して再読み込み」に任せる
- 方式: 専用キャッシュへ直接putせず、通常のfetchでService
  Workerの正しいキャッシュへ入れる。同一オリジンは
  `/assets/` がcache-first、その他はSWRでアプリキャッシュへ、
  CDNツールチェーン（固定バージョンURL）はtoolchainキャッシュへ
  cache-firstで入る。例外はPySide6 wheelのみで、専用キャッシュが
  正のためloaderと同じキー・形式で直接putする。
  初回追加ファイルは `ensureInitialFiles()` でワークスペースへ
  配置する
- アプリ本体の全資産は、ビルド時にdist全ファイルから生成する
  `offline-manifest.json`（約396ファイル・185MB）で列挙する。
  手書き一覧は資産追加のたびに漏れるため使わない。
  devでは生成しない
- 対象範囲: アプリ本体全資産、clang、clangd、Pyodide＋
  pygame-ce/micropip、Pyright、Arduino（avr-gcc資産・
  ヘッダ・example）、pdf.js＋副資産、xz/fzstd/avr8js/wokwi、
  Java、tkinter、PySide6 wheel、blink-fork、初回追加ファイル
  （cli-tools/demos/feature-docs）、インストール済みギャラリー
  Web拡張、プレビューホスト。合計300〜400MB。
  pdf.js副資産はjsDelivrの索引で列挙し、Arduinoは
  資産manifestで列挙する。typeshedスタブ（5,410ファイル）は
  当初、件数が支配的なため一括対象から外したが、全体を束ねた
  同一オリジンzip（約4.1MB、public/typeshed/<版>/）を置く形に
  変えてPyrightカテゴリで含めた（2027-01-02）。定義ジャンプ先
  スタブの供給も同じzipを読むため、オフラインでも開ける。
  1カテゴリの列挙失敗で全体を止めず、
  エラーとして集計・表示する
- 差分取得: 取得済みは再取得しない。SHA-256定義のある対象は
  キャッシュ内容を照合し、不一致なら捨てて取り直す。
  進捗・キャンセルあり。途中失敗・キャンセルでも取得済み分は
  残り、完了時に内訳と失敗一覧を表示する
- ギャラリーWeb拡張（方式B）: 実体はローカル保存されず起動・
  有効化のたびにopen-vsx.orgのunpkg配下から取得されるため、
  本体SWがこの配下を専用Cache Storageへcache-firstで保存・
  配信するようにし、一括取得時はVSIXを取得して全ファイルを
  列挙する。package.jsonのcontributesを辿る方式では動的importの
  チャンク・webview資産・wasm等を網羅できないため。
  VSIX自体は列挙にだけ使い、保存は各ファイルをunpkgから
  取得して行い、通常取得時にSWが保存する応答と揃える
- プレビューホスト: 別オリジンのキャッシュはIDE側から直接
  シードできない。オンライン時に通常のプレビュー同期と同じ
  隠しiframe（credentialless）でコントローラを開き、ホストSWの
  登録とコントローラ資産のprecache完了（ready受信）まで待って
  閉じる「温め」方式。トップレベルでホストを開いても
  分離パーティションは温まらない。失敗しても全体は落とさず
  理由を表示する
- Arduino索引フォールバック: ライブラリ索引は24時間TTLの
  Cache Storage保持だが、TTL切れキャッシュも捨てずに保持し、
  ネットワーク取得に失敗した場合は期限切れキャッシュで
  続行する（取得時刻は更新しないため次回またネットワークを
  試す）。捨てるとオフラインで索引検索・インストール済み判定が
  一切使えなくなるため
- 制限: pip/npm/aptの新規インストール、git/Drive/Dropbox/
  共同編集、Pyodideの任意パッケージ取得、プレビュー対象サイトの
  外部資源は対象外でオフライン不可。アプリ更新でシェル分は
  再取得が必要。永続化無効時は容量逼迫でブラウザに消される
  可能性があるため、事前表示で永続化状態を示す

## cache.zip 設計（2027-01-02、設計のみ）

詳細は `docs/cache-zip-design.md`。目的は低速通信環境での
アップデート（持ち込み適用）と、Cache Storage 消去で明示保存分を
失わないこと、IDE 起動不能時の入口である復旧ページからの適用。
同日改訂で、CORS プロキシ直接取得とバージョン固定は行わないと
決定した。適用した版は通常の更新条件で上書きされてよい。

- 取得は手動ダウンロード→復旧ページへファイル渡しのみ。
  GitHub Release 資産への直接 fetch は CORS 無しで不可（実測）
- 明示的なキャッシュ保存（コマンドパレット一括ダウンロード、
  zip 適用）は OPFS 専用 dir `code-static-cache/` へ保存する。
  本文は内容アドレス（`objects/<sha256>`）、URL 対応と
  SHA-256・Content-Type 等のメタデータは `index.json` に集約。
  通常利用時キャッシュ（cache-first / SWR / precache）は
  Cache Storage のまま。OPFS と重複する Cache Storage 側は
  保存完了時と SW activate 時に削除する
- SW は OPFS → Cache Storage → ネットワークの順で配信する。
  sync access handle は SW で使えないため非同期 API で読み、
  File をそのまま Response body にする。precache は OPFS の
  ハッシュが新マニフェストと一致する分を省略する
- offline-manifest.json へ per-file SHA-256 を追加し、一致時は
  fetch しない（SWR 再検証の抑制含む）。ファイル更新時は
  ハッシュ不一致・削除パスの OPFS エントリを外して GC する
- cache.zip は OPFS 索引と同形の振り分け形式で、per-file
  SHA-256 付き cache-manifest.json を同梱。タグは既存ビルド
  バージョンで `cache-<version12>`、prerelease 公開、CI 別
  ワークフローで生成。差分更新はファイル単位差分（差分 zip
  資産）が本命。プレビューホスト分は別オリジンのため含められず
  温め接続が別途必要
- OPFS はオリジン全体のクォータを共有するため、展開後容量と
  永続化無効時の Quota exceeded は解決しない。改善するのは
  Cache Storage 消去への耐性と重複保存の解消まで
- 任意 zip 適用は任意コード実行と等しいため、信頼確認と
  SHA-256 検証（zip 自体＋エントリ単位）を入れる

## PDF表示をブラウザ内蔵ビューアへ【2027-01-02】

彼の指示で、pdf.jsによる自前描画を廃止し、ブラウザ既存のPDF表示に
任せる形へ変更した。.pdfを開くと本文をblob URL化してiframeへ渡し、
ズーム・検索・印刷・ダウンロードはブラウザ側UIに任せる。
ファイル変更時は再読み込みする。カスタムUIは残さない。

- Webview内iframeでは表示できない。Chrome系はサンドボックス付き
  iframe内でPDFプラグインをブロックし（実測: http/blobいずれも
  壊れたアイコン）、FirefoxはWebviewのCSP下で内蔵ビューアが本文を
  読めない（実測: 0ページ）。そのためホストDOMへiframeを重ね、
  Webview要素の矩形に追従させる（見つからなければエディタグループ
  矩形で代用）。Chrome/Firefox実測で表示確認
- 内蔵ビューアが無い環境（navigator.pdfViewerEnabled === false）では
  ダウンロード／新規タブで開く導線を出す
- モバイル軽量版もiframe＋blob URLで表示し、不可時は同じ導線を出す
- pdf.js資産（本体・Worker・cmaps/standard_fonts/wasm副資産、計203件・
  約5.1MB）はオフライン一括ダウンロード対象・cache.zip・SWツール
  チェーンキャッシュ対象から外した。pdfjs-distは依存関係にも
  THIRD_PARTY_NOTICESにも残っていない（元々CDN遅延取得のみ）
- オフラインでも本文はVFS（OPFS/IndexedDB）から読むため表示できる
