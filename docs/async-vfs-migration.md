# async-vfs-runtime 移管計画（第0段階・第1段階・第1.5段階・第2段階）

> **状態: 第0段階＋第1段階（移管・接続）＋第1.5段階（OPFS移行）＋
> 第2段階（ELF / rootfs overlay / apt接続 / パイプライン・jobs）完了
> （2026-12-16、既定は legacy のまま）**
> 根拠文書は async-vfs-runtime 側 `docs/staticode-integration.md`
> （統合ステップ確定版、2026-12-16）。矛盾する場合はそちらを正とする。
> 本書はその第0段階・第1段階・第1.5段階・第2段階を、このリポジトリ
> （code-static-migration、ブランチ `async-vfs-migration`）で実施するための
> 棚卸し・切替フラグ設計・資産配信方針・検証手順を定める。
> 既存 `docs/async-vfs-adoption.md`（2026-12-15、方針のみ）は前身文書。

## 0. 前提（確定済み決定の再掲）

- **SAB必須**: 新実行基盤は SharedArrayBuffer 対応環境を必須とする。
  SAB未対応環境向けの互換モード（現行スナップショット方式フォールバック）は
  新版に残さない。SAB未対応環境は旧版
  （`https://aokpc.github.io/code-static/`、凍結版）で対応し、新版では
  検出時に旧版への案内通知を出す（§5）。
- **OPFSは第1.5段階（実装済み）**: `/home` 全体をデーモンWorker所有の
  OPFS実体（`<OPFS>/code-static-home/{records,chunks}/`）とし、
  **IndexedDB からの移行はしない**（OPFSで新規開始、旧ストア
  `browser-ide-home` は削除も変換もせず旧版側に残し、新版では開かない）。
  async-vfs側の初回 IndexedDB 移行機構は統合では無効化済み
  （デーモンWorkerに移行コードは無い）。
  OPFS不可環境（実作成テスト失敗）は新版のまま IndexedDB
  （`code-static-home-avfs`＋`-chunks`）へフォールバックして継続し、
  旧版案内の理由にしない。VSCodeユーザーデータ・拡張記録・
  gitトークン等は従来どおり IndexedDB 側に残る。
- **Javaは後回し**: 採用可否は第6段階開始前に判断する。本移管には含めない。
- **x86-64出力なし**: clang は wasm32 出力のみ、ELF は既存バイナリ実行のみ。
  「gcc → ELF → blink 実行」経路は作らない。LLVM 自前ビルド資産は移管対象外。
- **取り込み方式**: IDEリポジトリへ移管統合し、段階ごとに出荷・切り戻しする
  部分採用。移管後は async-vfs-runtime 側を凍結し二重保守しない
  （ただし移管完了までは並行修正が入るため、移管時点のスナップショットである
  ことを各段階で明記する）。
- **新旧併存の原則**: 「実行系ごとに新旧どちらか一方」。FS の正を二重にしない。
- canvas 表示は VSCode のタブ（webview相当）として組み込む（第5段階）。

## 1. 移管対象／対象外の棚卸し

移管先は `src/avfs/` 配下に、移管元の相対配置
（`vfs/` `process/` `runtimes/` `workers/`）を保って置く。
相対 import が壊れないためであり、段階が進んで接続が安定した時点で
`src/vfs/` 等への再配置を判断する（第1段階では再配置しない）。

### 1.1 第1段階で移管するもの（本作業の範囲）

| 移管元（async-vfs-runtime） | 移管先 | 備考 |
|---|---|---|
| `src/vfs/core.js` | `src/avfs/vfs/core.js` | AsyncVFS 本体 |
| `src/vfs/protocol.js` | `src/avfs/vfs/protocol.js` | SAB同期RPC・stdinリング |
| `src/vfs/daemon.js` | `src/avfs/vfs/daemon.js` | VfsDaemon |
| `src/vfs/clients.js` | `src/avfs/vfs/clients.js` | AsyncFsClient / SyncFsClient |
| `src/vfs/errors.js` | `src/avfs/vfs/errors.js` | |
| `src/vfs/paths.js` | `src/avfs/vfs/paths.js` | |
| `src/vfs/backend-indexeddb.js` | `src/avfs/vfs/backend-indexeddb.js` | フォールバック/ロールバック実体 |
| `src/vfs/backend-opfs.js` | `src/avfs/vfs/backend-opfs.js` | 第1.5段階で移管。実作成テスト `probe()` を追加 |
| `src/vfs/backend-chunked.js` | `src/avfs/vfs/backend-chunked.js` | 第1.5段階で移管 |
| `src/vfs/backend-overlay.js` | `src/avfs/vfs/backend-overlay.js` | tar下層＋COW |
| `src/vfs/backend-memory.js` | `src/avfs/vfs/backend-memory.js` | テスト・揮発用 |
| `src/process/manager.js` | `src/avfs/process/manager.js` | ProcessManager（接続は第2段階だが移管は第1段階で先行） |
| `src/process/spawn.js` | `src/avfs/process/spawn.js` | exec/posix_spawn 委譲 |
| `src/runtimes/node.js` | `src/avfs/runtimes/node.js` | Node互換層 |
| `src/runtimes/wasi.js` | `src/avfs/runtimes/wasi.js` | WASI preview1 |
| `src/workers/guest.js` | `src/avfs/workers/guest.js` | ゲスト共通入口 |
| `src/workers/node.worker.js` | `src/avfs/workers/node.worker.js` | |
| `src/workers/wasi.worker.js` | `src/avfs/workers/wasi.worker.js` | 表示依存を除去（§1.3） |
| `src/workers/vfs-daemon.worker.js` | `src/avfs/workers/vfs-daemon.worker.js` | OPFS/WebAccess/chunked 依存を除去（§1.3） |

テストは `test/` のうち core / clients / backends（overlay部分）/ node /
wasi / process に対応するものを `tests/avfs/` へ移管する（§6）。

### 1.2 対象外（後段の段階で移管、または移管しない）

| 対象 | 扱い |
|---|---|
| （移管済み）`src/vfs/backend-opfs.js`、`src/vfs/backend-chunked.js` | 第1.5段階で移管済み。初回 IndexedDB 移行機構は無効化 |
| `src/vfs/backend-webaccess.js` | 第7段階（`/mnt` のデーモン内化） |
| `src/vfs/multi-tab.js`、`src/vfs/multi-tab-shared.js` | 第7段階（マルチタブ共有の有効化時） |
| （移管済み）`src/runtimes/elf.js`、forks/blink 資産 subset | 第2段階で移管済み。ISC著作権表示保持（`public/blink-fork/LICENSE.md`）。資産配信は §3 の例外参照 |
| `src/runtimes/python.js`、python Worker、threading/queue シム | 第3段階 |
| `src/runtimes/clang.js`、clang Worker、`src/guest/` スタブ群 | 第4段階（termios/spawn スタブは第2段階で先行する場合あり） |
| `src/display/`（compositor・protocol・wire・transport・client・xwayland-shim）、Python表示シム | 第5段階 |
| `src/runtimes/java.js`、java Worker、forks/openjdk | 第6段階の判断事項。**本移管には含めない** |
| LLVM 自前ビルド資産（x86-64ターゲット） | **移管しない**（不採用確定） |
| `src/demo/` | 移管しない（検証用デモ） |
| 重いテスト（clang / python / java / elf / display / wayland / xwayland / webaccess-browser / multi-tab / spawn / stdin-pipeline） | 第1段階では移管しない。各段階で対応モジュールと一緒に移管を判断する |

### 1.3 移管時の意図的な差分（移管元との乖離）

移管元は並行修正中（Java XWayland 等）であり、後段モジュールへの依存が
第1段階対象ファイルに既に入っている。対象外モジュールをコピーしないため、
以下の2ファイルだけ依存を切り離して移管する。後段の段階で対象モジュールを
移管する際に移管元の形へ戻す。

- **`workers/wasi.worker.js`**: `../display/transport.js` の
  `sabClientEndpoint`（第5段階・表示）への依存を除去し、
  `createWasiImports` へは `display: null` を渡す。
  表示チャネル付き実行は第5段階で有効化する。
  なお `runtimes/wasi.js` 自体は表示 import を持たず、表示は
  オプション注入のため無改変で移管できる。
- **`workers/vfs-daemon.worker.js`**: 第1段階では OPFS・chunked・
  WebAccess への依存を除去した形だったが、第1.5段階で
  OPFS＋chunked を移管し、選択ロジックを「設定 opfs（既定）→
  実作成テスト失敗時 IndexedDB → memory」「設定 indexeddb →
  IndexedDB → memory」へ書き換えた。移管元との差分は
  (1) 初回 IndexedDB→OPFS 移行機構を持たない（移行しない決定）、
  (2) 名前空間を staticode 用（`code-static-home` /
  `code-static-home-avfs`）へ読み替え、(3) `{type:'init'}` で
  希望バックエンドを受け取り ready で実体・フォールバック理由を返す、
  (4) Web Locks でデーモン所有権を1タブに限定し、他タブは
  init-error（EBUSY）で起動を止める（実体分裂防止。マルチタブ共有は
  第7段階）、(5) `/tmp` を起動時に空にする、の5点。
  `mount-webaccess` メッセージは第7段階まで受け付けない。
  overlay 上層は実体に合わせて OPFS / IndexedDB を選ぶ。

上記以外のファイルは無改変コピーとする。移管後に移管元へ入った修正は
自動では取り込まれないため、各段階の開始時に差分確認を行う。

### 1.4 TypeScript 化方針

- 移管モジュールは素JSのまま置く。`tsconfig.json` は strict、
  `include: ["src", "vite.config.ts"]`、`allowJs` なしの現行設定を維持し、
  JS 本体は型検査対象にしない（移管のたびに全面TS化すると差分追随が
  困難になるため）。
- TypeScript 側から使う入口には型宣言 `src/avfs/index.d.ts` を置き、
  ProcessManager・VfsDaemon 起動・AsyncFsClient / SyncFsClient の
  最小APIだけを型付けする。宣言は実装の実APIに合わせ、未使用の
  オプションまで網羅しない。接続が進んだ段階で宣言を拡張する。
- `npm run typecheck`（`tsc --noEmit`）が通ることを各段階の完了条件とする。

## 2. 切替フラグ設計

### 2.1 原則

- フラグは**実行系ごと**に置く。全体一括の新旧切替はしない
  （FS の正が二重になる組み合わせを作らないため、段階の順序で
  依存関係を守る: FS基盤 → Node/WASI → ProcessManager/ELF →
  Python → clang → 表示 → Java → 所有権移行）。
- 既定値は段階完了後に新方式へ寄せる。フラグ自体は最終段階
  （第7段階）で撤去を判断する。撤去までは旧経路を残し、
  フラグで切り戻せることを各段階のロールバック手段とする。
- フラグは起動時・実行開始時に読む。実行中のプロセスには遡及しない
  （切替は次回実行から効く）。設定変更で再起動を要求しない。
- SAB未対応環境ではフラグの値によらず新基盤を使わない（§5の案内のみ。
  互換モードは残さない）。

### 2.2 設定キー案

既存の命名（`browser-ide.fs.*`、`browser-ide.memory.*` 等）に合わせ、
`browser-ide.runtime.*` 名前空間に置く。`node.engine` / `wasi.engine`
（第1段階）と `fs.backend`（第1.5段階）は
`src/core/builtin-extensions.ts` へ登録済み。残りは設計案。

| キー案 | 型 | 既定案 | 意味 |
|---|---|---|---|
| `browser-ide.runtime.fs.backend` | `"opfs" \| "indexeddb"` | `"opfs"`（第1.5段階で登録済み） | `/home` の永続化実体。OPFS不可時は IndexedDB へ自動フォールバック（設定値は変えない）。変更はリロード後、実体間のファイルは自動では戻らない |
| `browser-ide.runtime.node.engine` | `"legacy" \| "avfs"` | 接続直後 `"legacy"`、検証後 `"avfs"` | Node実行経路（現行 memfs スナップショット / 共有FS直接） |
| `browser-ide.runtime.wasi.engine` | `"legacy" \| "avfs"` | 同上 | WASI実行経路 |
| `browser-ide.runtime.elf.engine` | `"legacy" \| "avfs"` | `"legacy"`（第2段階で登録済み） | blink 実行経路。avfs は blink fork＋共有FS直接（rootfs overlay・同時実行・実行中保護） |
| `browser-ide.runtime.python.engine` | `"legacy" \| "avfs"` | 同上 | Python実行経路（第3段階） |
| `browser-ide.runtime.clang.engine` | `"legacy" \| "avfs"` | 同上 | clang実行経路（第4段階） |
| `browser-ide.runtime.display.enabled` | boolean | `false` → 検証後 `true` | 表示タブ（第5段階）。無効時は表示なしでプロセス継続 |
| `browser-ide.runtime.pool.<runtime>` | number | elf 4 / node 8 / wasi 8（第2段階で登録済み） | ProcessManager pool 上限（同時実行数）。変更はリロード後。IDE実測での再決定は未実施で、async-vfs-runtime の既定を踏襲 |
| `browser-ide.runtime.python.warmPool` | number | `2`（`0` で無効） | Python warm pool 個数。常駐RSS約+130〜150MB |
| `browser-ide.runtime.memoryBudgetMB` | number | `512`（Python分） | メモリ予算 admission control |

補足:

- `engine` 系は移行期のみのキーであり、対応段階の完了＋安定確認後に
  旧経路ごと撤去する。`pool` / `warmPool` / `memoryBudgetMB` は恒常設定。
- Java（第6段階）は採用判断後に `browser-ide.runtime.java.enabled` 等を
  別途設計する。現時点ではキーを予約しない。
- FS所有権の最終移行（第7段階）は原則切り戻し不可のため、
  フラグではなく段階実施そのもので切り替える。

## 3. 資産配信方針

- **dist へ大きな資産を同梱しない**。ツールチェーン資産は現行
  `src/core/toolchain.ts` の方式（CDN遅延取得＋SHA-256照合＋SWキャッシュ）
  に統一する。資産URLと照合ハッシュは `toolchain.ts` に集約し、
  移管モジュール側にURLを埋め込まない。
- 対象資産と取得タイミング:
  - blink fork 資産: **例外として同一オリジン同梱**（第2段階で実施）。
    fork は CDN 未公開で、公開手段（アカウント操作・push）も移管作業の
    範囲外のため、`public/blink-fork/` へ実行に必要な最小 subset
    （`index.mjs`・`elf.mjs`・disassembler・`wasm/blinkenlib.js`・
    `wasm/nasm.mjs`・同梱 glibc 5点＋manifest＋ライセンス類、計約8.0MB）
    を置き、ELF初回実行時に Worker が遅延 import する。SW の
    stale-while-revalidate で2回目以降はキャッシュから読む。
    アセンブル機能の資産（nasm.wasm・gnu-as/gnu-ld/fasm ELF、計約6MB）は
    省略し、Worker 側で資産を持たないモードを注入するため
    アセンブル機能はこの経路では使えない。CDN 配信へ移す場合の
    差し替え点は `src/shell/avfs-engine.ts` の `elfModuleUrl()` と
    `src/core/toolchain.ts` の定義。ISC著作権表示を保持する。
    旧経路は従来どおり CDN の `@specy/x86@7.0.0` を使う。
  - clang 資産（YoWASP `core.wasm` 74MB級＋sysroot）: コンパイル初回時に
    遅延取得（第4段階）。現行 bundle 経由（初回約23MB圧縮）と取得単位が
    変わるため、圧縮後サイズ・オフライン再訪を実測し README の
    初回ダウンロード表を更新する。
  - Pyodide（約12MB）・Java JRE（58.5MB、第6段階で採用した場合）も
    各初回使用時に遅延取得。warm pool は Python のみ既定2個。
- デーモンWorker・ProcessManager核は小さいため起動時ロード可。
  実行系アダプタ・Worker は初回実行時、表示基盤は表示初回使用時に
  動的importする（コード分割は移管時に実施）。
- SHA-256照合に失敗した資産は実行せず、エラー表示して再取得を促す。
  バージョン更新時はURLと照合ハッシュを同時に更新する。

## 4. 第1段階・第1.5段階・第2段階の接続点（実施済み）

- 第1段階（接続）: メインスレッド VfsDaemon＋ZenFS 中継型で
  Node/WASI の切替フラグ（既定 legacy）を接続した。
- 第1.5段階: 中継型を撤去し、デーモンWorker＋OPFS実体へ切り替えた。
  - `src/core/avfs-home.ts`: デーモン起動（init/ready ハンドシェイク）、
    AsyncFsClient、ZenFS `/home` マウント用 FileSystem 実装
    （同期APIは ENOTSUP。キャッシュを持たず実行プロセスの書き込みで
    古くならない）、watch 中継、persist/estimate 取得。
  - `src/core/vfs.ts`: SAB対応時は `/home` をデーモン実体へマウント。
    SAB未対応時は従来の `browser-ide-home` で継続（旧版案内）。
    実行プロセスの変更は watch 経由でエディタ・LSPへ通知する。
  - `src/core/setup.ts`: settings.json（IndexedDBユーザーデータ）から
    `browser-ide.runtime.fs.backend` をワークスペース初期化前に読む。
  - `src/shell/avfs-engine.ts`: ProcessManager をデーモンWorkerへ接続。
  - 起動時案内（`src/core/legacy-origin.ts`）: 新規実体開始
    （旧データ未移行・持ち込み方法）、OPFSフォールバック／メモリ実体
    警告、クォータ使用量目安。デバッグ情報にも実体・persist・
    usage/quota を出す。クォータ超過は ENOSPC として保存エラーになる。
  - `public/recovery.html`: OPFS実体・IndexedDBフォールバック実体・
    旧実体を別項目として消去できる。
  - 残る共存: エディタ・git・LSP・プレビュー・共同編集・Arduino等は
    ZenFS 経由で同じ `/home` 実体を見る（所有権の最終移行は第7段階）。
    `/mnt` 実フォルダは現行マウントのまま（第7段階でデーモン内化）。
    旧 Node/WASI スナップショット経路も ZenFS 経由で OPFS 実体を見る。
- 第2段階（ELF）: 設定 `browser-ide.runtime.elf.engine=avfs` で
  ELF 実行を ProcessManager 経由へ切り替える（既定 legacy）。
  - `src/avfs/runtimes/elf.js`（無改変移管）＋
    `src/avfs/workers/elf.worker.js`: ゲスト FS を `mountPath '/'` で
    共有 VFS 全体へ直接マウントする（収集・書き戻しなし）。
    stdout/stderr はバイト列のまま送り、termios 通知と代替画面検出の
    両方で TUI raw 入力へ切り替える。Ctrl+C は kill で 130。
    `/mnt` 配下（実フォルダ）はデーモン FS に無いため旧経路へ回す。
    HOME は実在する `/home/user` のまま（旧経路の `/root` 寄せはしない）。
  - rootfs overlay: デーモン起動時にトップレベル
    `usr, etc, lib, lib64, bin, sbin, var, opt, root, srv` へ
    overlay マウントする。下層は基本ファイル
    （`src/avfs/vfs/rootfs-basics.js`: `/etc/passwd`・`/etc/group`・
    `/etc/papersize`・terminfo 2件・nano/一時ディレクトリの `.keep`）、
    上層は apt/dpkg の導入先ツリー `/home/user/.local/rootfs/<top>`
    （`backend-overlay.js` の `SubtreeVfs` アダプタ）。
    **apt/dpkg の書き込み先は従来どおりで無変更**であり、ゲストの
    `/usr/...` と同一実体を指す。ゲストが `/usr` へ書いた変更は
    導入先ツリーへ copy-on-write され、旧経路・エディタからも見える。
    下層ファイルの削除は whiteout（`.wh.*`）として上層に残るため、
    旧経路の rootfs 収集では `.wh.*` を除外する。
    `dev`/`proc`/`sys`/`run` は blink 側 MEMFS が持つためマウントしない。
  - 動的リンクの注意（実測で判明）: blink ローダは PT_INTERP を
    最初のゲスト命令の前に開いて mmap するため、`/lib`・`/lib64` が
    capability 側に解決されると load-fail になる。ELF Worker は
    `lib`/`lib64` を MEMFS 側へ shadow し、同梱 glibc が MEMFS に
    入るようにする。ゲストから見える `/lib`・`/lib64` は同梱 glibc
    専用で、apt 導入ライブラリは `/usr/lib` 経由で解決される
    （`LD_LIBRARY_PATH` は `/lib` を先頭にし、apt の libc6 が
    同梱 ld-linux と組み合わさらないようにする。旧経路で競合
    soname を除外していたのと等価）。
  - 実行中ファイル保護: fork の `protectedPath`（ゲスト自身の操作）に
    加え、デーモン core に参照数付き保護登録を持ち、他プロセス・
    エディタ・apt からの write/truncate を ETXTBSY、unlink/rmdir/
    rename（祖先含む）を EBUSY で止める。ProcessManager が spawn 時に
    登録し終了時に必ず解除する。ゲスト表記（`/usr/bin/sl`）と実体表記
    （`/home/user/.local/rootfs/usr/bin/sl`）の両方へ登録する。
    委譲子（exec/posix_spawn）でも ELF 子へ保護・端末寸法・
    stdinIsTty を継承する。
  - パイプライン: 全段が avfs 対象（elf/node/wasi の各 engine=avfs、
    リダイレクトなし）の場合だけ `ProcessManager.pipeline()` で
    同時起動する（バイナリパイプ、下流早期終了時の上流 kill）。
    1段でも対象外なら従来の逐次キャプチャ実行へ戻る。
  - ジョブ制御: シェルに `cmd &`・`jobs`・`fg`・`bg`・`wait`・
    `kill %n`・`$!` を追加した。背景ジョブの stdin は EOF で、
    `fg` しても入力は再開できない。停止ジョブ（Ctrl+Z）は無い。
    avfs プロセスは ProcessManager のジョブとしても登録され、
    `jobs` 表示に pid が出る。
  - 付随修正: `stdinData` が空の場合に EOF が届かない
    ProcessManager のキュー詰まりを修正した（空データは
    キューに残さない）。

## 5. SAB未対応時の案内

- 既存実装 `src/core/legacy-origin.ts` が既にこの案内を持っている:
  新版オリジン（`code-static.pages.dev`）で SAB 未対応を検出したら、
  旧版（`aokpc.github.io/code-static/`）へのリンク付き警告を
  非モーダル通知で出す。SAB判定は実測プローブ
  （`sharedMemoryProbe`、`src/shell/stdin-channel`）を再利用する。
- 案内文面は「新実行基盤は利用できないため旧版へ」へ更新済み
  （i18n キー `sabUnsupported.warning` / `sabUnsupported.openLegacy`）。
  SAB未対応時は `/home` も旧 IndexedDB 実体のまま継続する。
- OPFS不可は旧版案内の理由にしない（IndexedDB フォールバックで継続）。
  旧版案内の対象は SAB 未対応環境のみ。

## 6. 検証手順

### 6.1 移管時点（第1段階の移管部分）で実施する検証

1. **import解決確認**: 移管した全モジュールが Node で import できること
   （Worker入口は `self` 前提のため import 対象から除き、静的 import 先の
   存在確認で代替する）。移管元に未完成の変更が混ざっていないことも
   ここで確認する。
2. **型検査**: `npm run typecheck` が通ること。
3. **移管テスト**: `tests/avfs/` のテストを `node --test` で実行し、
   全件 pass すること（`package.json` の `test:avfs` スクリプト）。
   `TMPDIR` はプロジェクト内 `.scratch` を使う。
4. 既存経路に触れていないこと（`src/shell/`、`src/core/` 無変更）を
   `git status` / diff で確認する。

移管テストの範囲と注意:

- core / clients / node / wasi / process は無改変移管（import パスのみ
  `src/avfs/` へ向け直す）。
- backends は overlay（第1段階）＋chunked / opfs（第1.5段階、モック
  ハンドル＋probe 判定）を移管済み。webaccess は第7段階のため未移管。
- spawn / stdin-pipeline は ProcessManager の重い統合テストのため
  第1段階では移管せず、第2段階（ProcessManager接続）で判断する。

### 6.2 接続段階の検証（第1.5段階で実施したもの）

- `npm run typecheck` / `check-i18n` / `build` / `test:avfs`
  （53件）pass。
- ヘッドレスChrome QA（dist配信、COI有効、localhost proxyなし）:
  OPFS実体で起動（`actual=opfs`、records/chunks 作成、旧
  `browser-ide-home` は作られない）、エディタ経路
  （VSCode FSプロバイダ）保存、symlink・chmod・300KBファイル
  （チャンク化）往復、Node 2プロセス同時append 100行欠落なし、
  再読み込み後の保持を確認。
- OPFS入口を潰した状態で IndexedDB フォールバック
  （`code-static-home-avfs`、理由通知、再読み込み保持、旧ストアは
  開かない）を確認。設定 `fs.backend=indexeddb` への切替・再訪・
  opfs へ戻す往復で、実体間のファイルが混ざらないことを確認。
- 2タブ目はデーモン所有ロックで起動エラー（案内文表示）になること、
  recovery.html に OPFS／フォールバック／旧実体が表示されることを確認。

第2段階で実施した検証（§6.4）と、後続段階で実施する検証:

- FS適合テスト、2プロセス同時append、範囲外アクセス、
  append/rename/flock/watch、大きいファイルのストリーミング。
- node_modules require 性能比較、既存ワークスペースがそのまま見えること。
- headless Chrome 実CDN回帰（`scripts/qa-browser.mjs` の
  `launchQaBrowser()`、localhost は proxy なし）。
- フラグで旧 Node/WASI 経路へ切り戻せること。データ形式を変えていない
  ためワークスペースはそのまま使えること。

### 6.4 第2段階で実施した検証

- `npm run typecheck` / `check-i18n`（974キー）/ `build` /
  `test:avfs`（62件。rootfs overlay・実行中保護・空 stdinData の
  テストを追加）pass。
- ヘッドレスChrome QA（dist配信、COI有効、localhost proxyなし）20/20:
  静的ELFの argv/env/cwd・stdin・終了コード7・共有FS書き込み・
  `/etc/passwd` 読み取り・`/usr` 書き込みが rootfs ツリーへ見えること、
  rootfs overlay 経由の動的リンクELF（`/usr/bin/qaprog`）、
  実行中保護（ETXTBSY、解除後は書ける）、manager の jobs 一覧、
  `yes | head3` 同時実行パイプライン、シェル経由の ELF 実行・
  パイプライン・rootfs コマンド・`&`/`jobs`/`kill %1`/`wait`
  （waitcode=130）、legacy への切替。
- apt QA（relay proxy 経由、実 apt proxy）7/7: `apt update`
  （68824件）、`apt install sl hello`（libc6・libncurses6・
  libtinfo6 含む）、導入先ツリーへの配置、avfs 経路での
  `hello` 実行（`Hello, world!`、終了コード0）と `sl` 起動
  （stdout リダイレクト時は即終了。対話 TUI の目視確認は未実施）。
  なお QA 環境では SW 経由の jsDelivr fetch が 504 になるため、
  xz-decompress モジュールだけツールチェーンキャッシュへ
  事前投入して実施した（製品コードは無変更）。

### 6.3 このVMでは実施できない検証

- **Safari実機確認はこのVMでは不可**。SAB同期RPC・デーモンWorker常駐・
  JSPI有無・OPFS実作成テスト（ファイル作成・sync handle取得・quota表示）・
  WebAccess実ピッカーは実機確認が必要であり、未検証として残す。
  Safari で SAB が使えれば新版対象、使えなければ旧版案内とする判定は
  実機結果をもって確定する。
- 実CDN到達は headless Chrome＋relay proxy＋証明書無視で確認できるが、
  実機ブラウザでの資産取得・SWキャッシュ動作は別途確認が要る。

## 7. ロールバック

- 第0段階: 実装前であり不要。
- 第1段階の移管部分: 既存経路に接続していないため、移管コミットを
  revert すれば元に戻る。ワークスペースデータには影響しない。
- 第1段階の接続後: フラグ（§2.2）で旧 Node/WASI 経路へ戻せる。
- 第2段階: 設定 `browser-ide.runtime.elf.engine=legacy`（既定）で
  旧 ELF 経路へ戻せる。rootfs ツリー・ワークスペースは同一実体のため
  データ移行は不要。ゲストが `/usr` 等へ書いた変更と whiteout は
  導入先ツリーに残る（旧経路の収集では whiteout を除外済み）。
- 第1.5段階: 設定 `browser-ide.runtime.fs.backend=indexeddb`＋
  リロードで IndexedDB 実体（`code-static-home-avfs`）へ戻せる。
  ただし **OPFS側で作った新規ワークスペースは自動では戻らない**
  （逆も同様）。旧ストア `browser-ide-home` 自体は無変更のため、
  旧版での利用は常に可能。
