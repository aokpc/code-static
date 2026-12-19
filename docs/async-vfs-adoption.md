# async-vfs-runtime 取り込み方針

> **状態: 方針のみ（2026-12-15）**
> 別プロジェクト `~/workspace/async-vfs-runtime/`（リポジトリ外・
> git未初期化）で進めている実行環境を、本IDEへ取り込む作業の
> 方針を定める。本文書は判断材料と段階計画であり、取り込み実装は
> まだ開始しない。開始はユーザーの明示指示による。

## 1. 前提: 両プロジェクトの現状

### 1.1 async-vfs-runtime（取り込み元）

同一の非同期FS基盤（AsyncVFS）の上で Node / C(WASI) / Python /
Linux ELF / clang / Java を同時実行するプロトタイプ。
`npm test` 66/66 pass（2026-12-15時点）。

- **AsyncVFSコア**: inode / handle（open file description）/
  原子的append / rename / unlink-open / flock / watch / ACL /
  mount / 永続化。VFSデーモンWorkerが所有し、同期ゲストは
  プロセス専用SAB＋`Atomics.wait`、非同期利用者はMessagePortで接続
- **バックエンド**: OPFS / IndexedDB / チャンク化保存 /
  WebAccess（実フォルダ）/ rootfs overlay（下層ro＋上層rw）
- **ProcessManager**: 1プロセス＝1Worker、実行系ごとのpool
  （node 8 / wasi 8 / elf 4 / python動的2〜6・メモリ予算512MB /
  clang 2）、優先度、Python warm pool（事前起動2・ヒープ256MB超で
  リサイクル）、パイプライン全段同時起動、jobs、対話stdin
  SABリングバッファ
- **アダプタ**: Node互換層（fs / require解決 / child_process /
  worker_threads、サブセット）、WASI preview1 import自前実装、
  PyodideカスタムEmscripten FS、blink fork（capability拡張・
  任意マウント・envp・termios、wasm再ビルド済み）、clang
  （YoWASP llvm.core.wasm抽出・直接WASI実行・ドライバ引数互換層、
  C/C++・`-shared`をPyodide ctypesで読めることまで実測）、
  Java（OpenJDK 21 Zero/Emscripten、javac・class実行を
  headless Chromeで実測）
- **書き込みはwrite syscallごとのwrite-through**。スナップショット
  収集・終了時書き戻しが無く、別プロセス・エディタから即座に見える

既知の制約・未検証:

- LLVM自前ビルド（x86-64ターゲット追加）は調査のみ・未実行。
  資産は現行74MB＋30MBに対し95〜115MB級の見積もり。
  現行clangはwasm32-wasiのみ、C++例外不可
  （libc++abiが例外なしビルド）
- Python: mmap未対応（ENODEV）、対話stdin未接続（規約のみ）、
  Emscriptenノードキャッシュの鮮度問題
- ELF: flockがTS層に届かず実ロックされない、fork/pipe・
  sockets・exec委譲は未変更、SIGWINCH実配送未検証、`/`マウント未検証
- Java: 1プロセス464MB級・起動が重い（JRE 58.5MB取得＋展開）、
  1インスタンス1実行でwarm再利用不可、stdin・jar・AWT/Swing未検証
- Node: http/netは明示エラー、exportsパターン・realpath未対応
- FS: 複数タブ共有未実装、WebAccess実ピッカー未検証、
  チャンク化は保存のみでメモリ上は全体保持、sysroot投入が遅い
- シグナル配送・シェル本体は無い。Safari/Firefox・実機未検証

### 1.2 code-static（取り込み先）

- 実行系は `collectTree` スナップショット（cwd配下をWorkerへ
  コピー）＋書き込み時同期＋終了時差分書き戻し。収集範囲は
  設定 `code-static.fs.collectRoot`、上限は
  `code-static.fs.collectMaxFiles` 等で変更可能
- SAB遅延FS（2026-12-15）でコピー範囲外アクセスを補うが、
  パス単位・全体読み書き・キャッシュ無効化なしであり、
  スナップショット骨格は残る。Python・clangは未接続
- 同時実行は実行系単位の直列化ロックが基本
  （古いスナップショットによる上書き防止のため必須）。
  パイプラインは逐次キャプチャ、バックグラウンド実行なし。
  子プロセス（child_process / subprocess）の書き込みは
  親から次回実行時まで見えない
- 内蔵拡張構成、コマンドID・設定キーは既存ユーザーの
  設定・キーバインドが依存するため維持が原則
- 凍結事項: OPFS化は凍結（再開は明示指示のみ）、
  Nodeエージェントtodoは手動再開、検証用フック
  `window.__codeStatic` は完成時に削除

## 2. 目的と非目的

### 目的

1. **同時実行**: 複数ターミナル・複数プロセスで同じ実行系を
   並行に走らせる。直列化ロックを廃止し、上限はメモリ予算による
   admission controlだけにする
2. **スナップショット廃止**: 開始時コピー（Node最大256MB級、
   rootfs最大512MB級の収集）と終了時差分計算を無くし、
   アクセスした分だけ転送する。収集上限・collectRootの
   「見えないファイル」問題を構造的に消す
3. **同一FS**: 全実行系・エディタ・シェル・git・LSPが同じ
   inode/handle意味論のFSを共有し、書き込みが即座に他者へ
   見える。子の書き込みが親に見える、実行中編集が上書きで
   消えない、append/rename/flockがPOSIX通りに働く
4. **パイプライン・jobs**: 全段同時起動、backpressure、
   バックグラウンド実行、fd継承をプロセス意味論として持つ

### 非目的

- シェル言語・UI・内蔵拡張の作り直し（接続先を差し替えるのみ）
- デバッガ、Remote SSH等のVSCode機能差の解消
- Java・LLVM x86-64の採用そのもの（判断事項として分離。6章）
- OPFS化の全面実施（4.3参照。凍結解除は別判断）
- SAB不可環境での完全な同時実行（6章の判断事項。
  当面は現行方式フォールバックを残す前提で計画する）

## 3. 取り込み方式の選択肢と比較

| 観点 | (a) 依存として取り込む | (b) IDEリポジトリへ移管して統合 | (c) 部分採用 |
|---|---|---|---|
| 形 | async-vfs-runtimeを別リポジトリ化しnpm/GitHub依存、またはサブモジュール | コードをIDEの `src/vfs/` `src/process/` 等へ移しTypeScript化 | FS基盤のみ先行、実行系は1つずつ差し替え |
| 前提作業 | git初期化・公開範囲・バージョン付け・ビルド/型定義の整備 | 移管時のTS化・lint・i18n・SWキャッシュ・内蔵拡張への組み込み | (a)/(b)どちらかと組み合わせる実施順序の話 |
| 追随 | upstream更新を取り込みやすい。ただしIDE側の接続コードとの版ずれ管理が要る | 単一リポジトリで一括検証・出荷できる。独立プロジェクトとしての開発は終わる | 段階ごとに出荷・切り戻しでき、リスクが分散する |
| 検証 | 両リポジトリのCI/テスト連携が要る | 既存のtypecheck/check-i18n/build/QA手順に乗る | 実行系ごとに回帰範囲を限定できる |
| 資産 | blink fork wasm・clang資産・Java資産の配布先を別途決める必要がある | `src/core/toolchain.ts` のCDN遅延取得＋SHA-256照合の既存方式に統一できる | 採用した実行系の資産だけが増える |

**推奨: (b)移管統合を本命とし、実施は(c)部分採用の順序で行う。**
理由は、取り込み元がgit未初期化の単独開発プロトタイプであり、
依存として分離する利益（他利用者・独立リリース）が現時点で無く、
一方でIDE側接続（内蔵拡張、設定、i18n、SW、QA）が密結合になるため。
移管後はasync-vfs-runtime側を凍結し、二重保守をしない。
ただし移管は一括ではなく、段階ごとに必要な部分だけを移す
（5章）。未採用部分（Java等）は移管しない。

### ライセンスと配布形態への影響

- **blink fork**: 全体ISC、著作権表示の保持が条件。forkの
  wasm再ビルド成果物を配布する場合、ソース（改造差分）と
  ビルド再現手順をリポジトリに残すこと。現行 `@specy/x86`
  CDN取得から、自前ビルド資産の配信（CDN遅延取得＋SHA照合、
  またはPages同梱）への切り替えになる
- **clang（YoWASP抽出）**: 現行もYoWASP資産をCDN遅延取得して
  いる。直接WASI実行へ移っても資産の出所は同じだが、
  core.wasm 74MB＋resources 30MBの取得・キャッシュ戦略が要る
  （現行bundle経由の初回約23MB圧縮と比べ、取得単位が変わる）。
  ライセンス表記は現行READMEの使用ライブラリ節を更新する
- **Java（emscripten-forge OpenJDK）**: OpenJDKは
  GPL-2.0＋Classpath例外他。資産約66.5MB。採用する場合は
  配布形態（CDN遅延取得のままか自前配信か）と表記・
  ソース入手性の確認が必須。採用可否自体を判断事項とする
- **Pyodide**: 現行と同じCDN遅延取得。カスタムFS接続は
  自前コードであり配布形態は変わらない
- 共通: dist現行約52MBへ大きな資産を同梱しない。
  ツールチェーンは従来通りCDN遅延取得＋SWキャッシュ＋
  SHA-256照合とし、初回ダウンロード増は採用実行系ごとに
  READMEへ明記する

## 4. 互換性

### 4.1 ワークスペースデータ

- **移行は原則不要とする。** 第1段階ではVFSデーモンの
  バックエンド実体を現行ZenFS（IndexedDB `code-static-home`）
  のまま中継型で立て、データ形式を変えない。
  デーモン所有へ移す段階でも、同じIndexedDBストアを
  バックエンドとして読める形を維持し、既存ユーザーの
  ワークスペース・`.local`（rootfs/site-packages/Arduino
  ライブラリ）・履歴がそのまま見えることを完了条件にする
- seedファイルは現行通り「無い場合のみ投入、上書きしない」
- recovery.htmlの対象ストア一覧は、ストアが増減する段階で
  同時に更新する

### 4.2 コマンドID・設定キー・拡張・トークン

- コマンドIDは変更しない。実行系の差し替えは内蔵拡張の
  内部実装として行い、無効化時の挙動も現行通りとする
- 設定 `code-static.fs.collectRoot` / `collectMax*` は、
  スナップショット廃止後も当面は残し、意味が無くなる段階で
  「互換モード（SAB不可フォールバック）用」として説明を
  更新するか、非推奨として残す。キーの削除はしない
- 新規設定は最小限（例: 実行系ごとのpool上限、移行期の
  新旧切替フラグ）。切替フラグは段階完了後に既定を新方式へ
  寄せ、最終段階で撤去を判断する
- インストール済み拡張、gitトークン（IndexedDB
  `code-static-secrets`）、ユーザー設定・キーバインドには
  触れない。秘密をFS上に置かない現行方針を維持し、
  デーモンACLで `.git` / `~/.local` の現行ポリシー
  （読み取り可・書き込み制限）を一元化する

### 4.3 OPFS化凍結との関係

async-vfs-runtimeにはOPFSバックエンドが実装済みだが、
**この取り込みでOPFS化凍結を自動的には解除しない。**
初期段階のバックエンドは現行IndexedDBとし、OPFSは
「デーモン内部バックエンドの候補」として、採用判断を
別途明示的に行う（6章）。理由は、凍結時の前提
（現行で通常用途は十分、OPFSは規模拡大時の投資）と、
Safariの排他ロック・createWritable制約が未解消のため。
取り込みの主目的（同時実行・スナップショット廃止）は
IndexedDBバックエンドでも達成できる。

## 5. 段階計画

各段階は単独で検証・出荷でき、切替フラグで旧方式へ
切り戻せる形にする。新旧併存期間は「実行系ごとに新旧
どちらか一方」であり、同一実行系の新旧同時稼働はしない
（FSの正が二重になるため）。バックエンド実体は全段階を通じ
同一ストアを指す。

### 第0段階: 移管準備と不確実性の除去

- 範囲: 移管対象コードの棚卸し、TypeScript化方針、
  テスト（66件）の移管方法、資産配布（blink fork wasm、
  clang資産）の置き場所とSHA照合方式の決定。
  Safari実機でのSAB同期RPC・デーモンWorker動作の確認
- 完了条件: 移管対象/対象外の一覧と、段階ごとの
  切替フラグ設計が文書化されている
- 検証: 既存テストがIDEリポジトリのCI相当
  （typecheck/build）で回る見通し
- 切り戻し: 実装前であり不要

### 第1段階: FS基盤（中継型デーモン）＋Node/WASI

- 範囲: `src/vfs/`（protocol、daemon Worker、Sync/Async
  クライアント、ロック、watch）を移管。バックエンドは
  メインスレッドZenFSへの中継。NodeとWASI実行を
  handle単位アダプタへ差し替え、SAB遅延FSを本プロトコルへ吸収
- 完了条件: Node/WASIがスナップショットなしで動作し、
  範囲外アクセス・append・rename・flock・watchが
  適合テストを通る。既存ワークスペースがそのまま見える
- 検証: FS適合テスト、2プロセス同時append、大きいファイルの
  ストリーミング、node_modules requireの性能比較、
  ヘッドレスChrome実CDN回帰（シェル/node/clang/python）
- 切り戻し: フラグで旧Node/WASI経路へ戻せる

### 第2段階: ProcessManagerと同時実行

- 範囲: ToolWorker＋直列化ロックをProcessManager＋poolへ置換。
  パイプライン同時起動、jobs/バックグラウンド、fd継承、
  child_process/subprocess/worker_threadsのspawn統一。
  ELFをblink forkアダプタへ差し替え、rootfs overlay化
  （実行ごとの全体収集廃止）
- 完了条件: 複数ターミナルで同一実行系を同時実行でき、
  `yes | head` 型の早期終了、親子ファイル受け渡し、
  httpサーバ＋別ターミナル作業の並行が通る。
  nano/less等のTUI、ps2pdf級の長時間ELFが回帰しない
- 検証: 同時実行・パイプライン・TUI・apt/dpkg・sl/man回帰、
  メモリ実測（pool上限の既定値決定）
- 切り戻し: 実行系ごとにフラグで旧経路へ。ただし
  パイプライン/jobsのシェル意味論は新方式前提のため、
  切り戻し時は逐次実行へ戻ることを明記する

### 第3段階: PythonとJupyter

- 範囲: PyodideカスタムFSマウント、site-packages全体同期の
  廃止、warm pool、REPL/Jupyterカーネルのセッション固定。
  対話stdin接続（現行未接続部分の実装）
- 完了条件: pip install直後に別プロセスからimportでき、
  Jupyterセル実行・変数保持・matplotlib・input()が回帰せず、
  同時Python実行で変数が混ざらない
- 検証: Jupyter回帰一式、ctypes `.so` 読み込み、
  subprocess親子、warm再利用時のグローバルリセット
- 切り戻し: フラグで旧Python Worker経路へ

### 第4段階: clang直接実行

- 範囲: YoWASP資産の直接WASI実行へ移行し、sysrootを
  読み取り専用マウント化。`-shared` 2段階変換と
  wasm-ldコマンド露出を維持。同時コンパイル対応
- 完了条件: C/C++コンパイル、Arduino向けclangd連携、
  ctypes用サイドモジュール生成が回帰せず、
  コンパイル中のソース編集が検出できる
- 検証: fib等の通常ビルド、`-shared`→ctypes、
  同時コンパイル、初回ダウンロード量とキャッシュ動作
- 切り戻し: フラグで旧YoWASP bundle経路へ

### 第5段階: 所有権移行と後片付け

- 範囲: マウント所有をデーモンへ移し、エディタ・シェル・
  git・LSP・プレビュー・共同編集をAsyncFsClient化。
  `/mnt`ポーリングをデーモン内へ。watch統一で
  ライブリロード・外部変更検出を置換。
  `collectTree`/`writeBackTree`/遅延FSの撤去
  （SAB不可フォールバックを残す場合は互換モードとして隔離）
- 完了条件: 全利用者が同一FSを見て、collect系設定が
  互換モード専用として整理されている。検証用フック
  `window.__codeStatic` の削除判断と合わせて行う
- 検証: 全実行系・git・プレビュー・共同編集・LSPの
  総合回帰、Safari実機、メモリ常駐量の再測定
- 切り戻し: この段階は原則切り戻し不可（所有権移行のため）。
  実施前にデータ形式が旧方式でも読めることを確認し、
  読めない変更は入れない

### 任意段階（判断後に別途）

- **Java**: 内蔵拡張として追加するか。464MB級メモリと
  66.5MB資産、GPL表記、stdin/jar未検証を踏まえた判断が先
- **LLVM自前ビルド（x86-64）**: IDE内でELFをコンパイル
  できるようになるが、資産95〜115MB級とビルド維持コストが
  大きい。承認後に toolchain 取得・ビルド・実測から始める
- **OPFSバックエンド**: 4.3の通り凍結解除の明示判断が先

### 接続順序の理由

Node/WASIはアダプタが単純で効果（同時実行・範囲外問題の解消）が
大きく先行する。ELFはblink fork資産配布が絡むため第2段階。
PythonはJupyter・pip・ctypesとの結合が強く、基盤安定後の
第3段階。clangは資産取得形態の変更を伴うため第4段階。
Arduino（avr-gcc）は当面現行経路を維持し、第5段階の
所有権移行時に接続を判断する。git/プレビュー/共同編集/LSPは
実行系ではなくFS利用者であり、最後にAsync化する。

## 6. リスクと未検証項目

- **Safari/実機**: SAB同期RPC、デーモンWorker常駐、
  warm poolのメモリ、require-corp下の資産取得は未検証。
  第0段階で実機確認を入れる。SAB不可環境のフォールバック
  範囲は判断事項
- **メモリ**: IDE全体で既に約1.2GB級。pool上限とwarm poolは
  実測で既定値を決め、メモリ予算超過時はキューへ回す。
  Python重いimport・Javaは単体で数百MB級になり得る
- **資産サイズと初回ダウンロード**: clang直接実行で
  取得単位が74MB＋30MB級に変わる。圧縮後サイズ、SWキャッシュ、
  オフライン再訪を実測し、READMEの初回ダウンロード表を更新する
- **upstream追随**: blink forkはupstream（Specy/x86）との
  差分維持が恒常コストになる。差分を最小化し、再ビルド手順を
  自動化する。YoWASP/Pyodide更新時はアダプタ互換を再検証する
- **意味論の差**: WebAccess（実フォルダ）のrename/symlink/
  mode/時刻、Emscriptenノードキャッシュ鮮度、flock未達など、
  バックエンドごとに揃わない操作はerrnoで正直に返し、
  README制約へ明記する
- **移管時の品質**: 取り込み元は素JS・テスト66件。
  TS化で型が付く範囲と、テスト移管漏れによる回帰見逃しに注意する

## 7. 判断が必要な事項

| # | 事項 | 選択肢 | 推奨 |
|---|---|---|---|
| 1 | 取り込み方式 | (a)依存 (b)移管統合 (c)部分採用のみ | (b)＋実施順序は(c) |
| 2 | 開始時期と優先度 | 即開始 / 他作業後 / 凍結 | 第0段階だけ先行し、実機確認と棚卸しを済ませる |
| 3 | OPFSバックエンド | 凍結維持（IndexedDBで開始）/ 凍結解除して採用 | 凍結維持。採用は別判断 |
| 4 | SAB不可環境 | 現行方式フォールバックを残す / 切り捨てる | 残す（Safari旧版・教育現場の端末差のため） |
| 5 | Java採用 | 採用 / 見送り / 別途検討 | 見送り。需要とメモリ・ライセンス確認後に再判断 |
| 6 | LLVM自前ビルド | 実施 / 見送り | 見送り。ELFコンパイル需要が具体化したら承認制で |
| 7 | blink fork資産の配信 | CDN遅延取得（自前配信先）/ Pages同梱 | CDN遅延取得＋SHA照合の現行方式に統一 |
| 8 | pool上限の既定値 | 取り込み元の既定 / IDE実測で再決定 | IDE実測で再決定（全体メモリ予算と連動） |
| 9 | `.git`/`~/.local` ACL既定 | 現行ポリシー維持 / 緩和 | 現行維持（読み取り可・書き込み制限） |
| 10 | 検証用フック削除 | 第5段階で削除 / それ以前 | 第5段階完了時に削除（完成時削除の指示通り） |
