# async-vfs-runtime 移管計画（第0段階〜第7段階＋最終段階）

> **状態: 第0段階〜第7段階＋最終段階（SAB未対応互換・legacy
> engine・collect設定の完全撤去）完了（2026-12-17）。
> engine既定avfs（設定自体を撤去）・Java既定有効・表示タブ既定
> 有効・Python warmPool既定2（0で無効）。判断事項は §8 で
> 全て決定済み・実施済み。**
> 根拠文書は async-vfs-runtime 側 `docs/staticode-integration.md`
> （統合ステップ確定版、2026-12-16）。矛盾する場合はそちらを正とする。
> 本書はその第0段階〜第7段階を、このリポジトリ
> （code-static-migration、ブランチ `async-vfs-migration`）で実施するための
> 棚卸し・切替フラグ設計・資産配信方針・検証手順を定める。
> 既存 `docs/async-vfs-adoption.md`（2026-12-15、方針のみ）は前身文書。

## 0. 前提（確定済み決定の再掲）

- **SAB必須**: 新実行基盤は SharedArrayBuffer 対応環境を必須とする。
  SAB未対応環境向けの互換モード（スナップショット方式フォールバック）は
  新版に残さない。SAB未対応環境は旧版
  （`https://aokpc.github.io/code-static/`、凍結版）で対応し、新版では
  起動前に旧版案内画面で止める（§5、最終段階で実施済み）。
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
- **Javaは第6段階（実装済み）**: 既存 staticode に Java 実行経路は
  無かったため engine 切替ではなく新規追加とし、設定
  `code-static.runtime.java.enabled`（既定 true、2026-12-17決定。
  資産取得は初回実行時のみ）で有効化する。
  GUI は XWayland 経由既定、copy/overlay はフォールバック。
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
| `src/workers/wasi.worker.js` | `src/avfs/workers/wasi.worker.js` | 第1段階では表示依存を除去、第5段階で移管元の形へ復元（§1.3） |
| `src/workers/vfs-daemon.worker.js` | `src/avfs/workers/vfs-daemon.worker.js` | OPFS/WebAccess/chunked 依存を除去（§1.3） |

テストは `test/` のうち core / clients / backends（overlay部分）/ node /
wasi / process に対応するものを `tests/avfs/` へ移管する（§6）。

### 1.2 対象外（後段の段階で移管、または移管しない）

| 対象 | 扱い |
|---|---|
| （移管済み）`src/vfs/backend-opfs.js`、`src/vfs/backend-chunked.js` | 第1.5段階で移管済み。初回 IndexedDB 移行機構は無効化 |
| （移管済み）`src/vfs/backend-webaccess.js` | 第7段階で移管済み（`/mnt` のデーモン内化） |
| （移管済み）`src/vfs/multi-tab.js`、`src/vfs/multi-tab-shared.js` | 第7段階で移管・適応済み（SAB attach は自タブ中継方式へ変更、§4） |
| （移管済み）`src/runtimes/elf.js`、forks/blink 資産 subset | 第2段階で移管済み。ISC著作権表示保持（`public/blink-fork/LICENSE.md`）。資産配信は §3 の例外参照 |
| （移管済み）`src/runtimes/python.js`、threading 系シム | 第3段階で移管済み。python Worker は staticode 機能（pip/Jupyter/REPL）を統合した適応版。表示シム（cv2/tk/PySide6）は第5段階で移管済み |
| （移管済み）`src/runtimes/clang.js`、clang Worker、`src/guest/` スタブ群 | 第4段階で移管済み。compile() に legacy 互換引数（-E/-S、emscripten target、-fwasm-exceptions 等）を追加 |
| （移管済み）`src/display/`（compositor・protocol・wire・transport・client・xwayland-shim・java-xwayland-backend）、Python表示シム | 第5段階で表示基盤、第6段階で Java XWayland backend を移管済み（`gen_jp_glyphs.py` は未移管）。表示タブ本体は `src/display/display-tab.ts`、Java GUI 統合は `src/avfs/display/java-gui.js`（demo の適応版） |
| （移管済み）`src/runtimes/java.js`、java Worker、forks/openjdk 資産 subset | 第6段階で移管済み。資産は `public/openjdk21/`（§3 の例外参照）。JRE overlay ヘルパ（`mountJreOverlay` 等）は既定にしないため移管せず削除 |
| LLVM 自前ビルド資産（x86-64ターゲット） | **移管しない**（不採用確定） |
| `src/demo/` | 移管しない（検証用デモ） |
| 重いテスト（clang / python / java / elf / display / wayland / xwayland / webaccess-browser / multi-tab / spawn / stdin-pipeline） | 第1段階では移管しない。各段階で対応モジュールと一緒に移管を判断する |

### 1.3 移管時の意図的な差分（移管元との乖離）

移管元は並行修正中（Java XWayland 等）であり、後段モジュールへの依存が
第1段階対象ファイルに既に入っている。対象外モジュールをコピーしないため、
以下の2ファイルだけ依存を切り離して移管する。後段の段階で対象モジュールを
移管する際に移管元の形へ戻す。

- **`workers/wasi.worker.js`**: 第1段階では `../display/transport.js`
  の `sabClientEndpoint`（表示）への依存を除去し
  `createWasiImports` へ `display: null` を渡していたが、
  第5段階で移管元の形へ復元した（差分解消）。
  `runtimes/wasi.js` 自体は表示 import を持たず無改変。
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

第5段階で表示基盤へ加えた意図的な差分（タブライフサイクル対応。
移管元は常駐 canvas 前提のため）:

- **`display/compositor.js`**: `renderingEnabled` と
  `onWindowMapped` / `notifyWindowMapped`（Wayland は初回 map のみ、
  XWayland は MapWindow ごと）を追加。レンダリング無効時は
  canvas 描画だけを省き、snapshot 取り込み・バッファ即 release・
  frame callback 即時完了は行う（クライアントを固めない）。
  入力は配送せずフォーカス leave、mapped と `wl_output` enter は
  維持する（最小化相当、close 要求は送らない）。再有効化で全面
  再描画＋フォーカス復帰。`detachCanvas()` と入力リスナー解除
  （`attachCanvasInput` が detach 関数を返す）も追加。
  入力座標は `object-fit: contain` のレターボックスを差し引く。
- **`display/transport.js`**: コンポジタがメインスレッドで動くため
  `Atomics.wait` でブロックできない。`SabRingWriter.writeAvailable` /
  `waitWritable`（`Atomics.waitAsync`）と順序保証付き送信キュー
  `createRingSender` を追加し、コンポジタ→クライアント送信を
  非ブロック化した。
- **`display/xwayland-shim.js`**: トップレベル `MapWindow` で
  ウィンドウ生成を通知（接続・CreateWindow では通知しない。
  Unmap 後の再 Map でも通知）。接続 `close()`（所有ウィンドウ破棄）
  を追加。
- **`display/python-shim/bridge.js`**: `destroyAllWindows()`
  （接続を保ったまま全ウィンドウ破棄。Jupyter カーネル再起動用）
  を追加。
- **`process/manager.js`**: `spec.display` に `xChannel` / `port`
  を追加し Worker init へ渡す。終了時に `spec._displayDispose` を
  呼ぶ。委譲子（exec/posix_spawn）へは `displayFactory` 経由で
  新規表示チャネルを発行する（親が表示付きの場合のみ）。
- **`workers/elf.worker.js`**: AF_UNIX（Wayland
  `/run/user/1000/wayland-0`、X11 `/tmp/.X11-unix/X0`）と SAB
  リングのブリッジを追加。SCM_RIGHTS の memfd は内容を SAB へ
  コピーし、制御 MessagePort で登録して ack を待ってから
  ワイヤバイト列を流す（`wl_shm.create_pool` より前に登録が届く）。
  `MAP_SHARED` mmap の copy-back は未対応（pwrite 経路前提）。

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

既存の命名（`code-static.fs.*`、`code-static.memory.*` 等）に合わせ、
`code-static.runtime.*` 名前空間に置く。`node.engine` / `wasi.engine`
（第1段階）と `fs.backend`（第1.5段階）は
`src/core/builtin-extensions.ts` へ登録済み。残りは設計案。

| キー案 | 型 | 既定案 | 意味 |
|---|---|---|---|
| `code-static.runtime.fs.backend` | `"opfs" \| "indexeddb"` | `"opfs"`（第1.5段階で登録済み） | `/home` の永続化実体。OPFS不可時は IndexedDB へ自動フォールバック（設定値は変えない）。変更はリロード後、実体間のファイルは自動では戻らない |
| `code-static.runtime.node.engine` | `"legacy" \| "avfs"` | 接続直後 `"legacy"`、検証後 `"avfs"` | Node実行経路（現行 memfs スナップショット / 共有FS直接） |
| `code-static.runtime.wasi.engine` | `"legacy" \| "avfs"` | 同上 | WASI実行経路 |
| `code-static.runtime.elf.engine` | `"legacy" \| "avfs"` | `"legacy"`（第2段階で登録済み） | blink 実行経路。avfs は blink fork＋共有FS直接（rootfs overlay・同時実行・実行中保護） |
| `code-static.runtime.python.engine` | `"legacy" \| "avfs"` | `"legacy"`（第3段階で登録済み） | Python/Jupyter実行経路。avfs は共有FS直接・同時実行・warm pool |
| `code-static.runtime.clang.engine` | `"legacy" \| "avfs"` | `"legacy"`（第4段階で登録済み） | clang/clang++/wasm-ld実行経路。avfs は llvm.core.wasm 直接 WASI 実行＋sysroot overlay・共有FS直接・同時実行 |
| `code-static.runtime.display.enabled` | boolean | `false`（第5段階で登録済み。検証後に `true` 化を判断） | 表示タブ（第5段階）。無効時は表示チャネルを発行せず、プロセスは表示なしで継続する。有効化は次回実行から効き、実行中プロセス・既存タブには遡及しない |
| `code-static.runtime.pool.<runtime>` | number | elf 4 / node 8 / wasi 8（第2段階で登録済み）、python 0=自動（第3段階で登録済み。動的上限 2〜6）、clang 2（第4段階で登録済み） | ProcessManager pool 上限（同時実行数）。変更はリロード後。IDE実測での再決定は未実施で、async-vfs-runtime の既定を踏襲 |
| `code-static.runtime.python.warmPool` | number | `2`（`0` で無効、第3段階で登録済み） | Python warm pool 個数。常駐RSS約+130〜150MB。変更はリロード後 |
| `code-static.runtime.memoryBudgetMB` | number | `512`（Python分、第3段階で登録済み） | メモリ予算 admission control。変更はリロード後 |
| `code-static.runtime.java.enabled` | boolean | `false`（第6段階で登録済み） | Java実行の有効化。既存経路が無いため engine 切替ではなく有効化フラグ。初回のみ約66.5MB取得 |
| `code-static.runtime.java.guiMode` | `"xwayland" \| "copy" \| "overlay"` | `"xwayland"`（第6段階で登録済み） | Java GUI 表示方式。xwayland/copy は表示タブ有効時のみ、overlay は表示タブ不要 |
| `code-static.runtime.pool.java` | number | `1`（第6段階で登録済み） | 同時実行できる Java Worker 数（1プロセス約464MB級）。変更はリロード後 |

補足:

- `engine` 系は移行期のみのキーであり、最終段階（2026-12-17）で
  旧経路ごと撤去済み（§8）。`pool` / `warmPool` / `memoryBudgetMB` は恒常設定。
  上表の engine 行と既定値（legacy / display・java false）は
  移行期の記録であり、現行は engine 設定なし・display/java 既定 true。
- Java（第6段階）は既存経路が無いため `java.enabled`（既定 false）＋
  `java.guiMode`＋`pool.java` を登録した。無効化がロールバック手段。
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
  - clang 資産（YoWASP `llvm.core.wasm` 74,467,624 B＋sysroot tar
    29,634,560 B）: コンパイル初回時に遅延取得し SHA-256 照合する
    （第4段階で実施。URL・照合値は `toolchain.ts` の
    `CLANG_CORE_WASM_URL` / `CLANG_CORE_WASM_SHA256` /
    `SYSROOT_TAR_SHA256`）。SW キャッシュ対象は legacy bundle と
    同じ `CLANG_CDN_BASE` 配下のため、取得単位は変わるが
    キャッシュ機構は共通。gzip 換算の初回ダウンロードは約30MB
    （展開後約104MB。legacy bundle 経由は初回約23MB）。
    core.wasm はメインスレッドで1回だけ `WebAssembly.compile` し、
    Module を各 clang Worker へ渡す（Worker ごとの再取得・
    再コンパイル回避）。sysroot tar はデーモンへ渡して overlay
    下層へマージする（展開・永続化なし）。
  - Pyodide（約12MB）は初回使用時に遅延取得。warm pool は Python のみ既定2個。
  - Java 資産: **例外として同一オリジン同梱**（第6段階で実施）。
    emscripten-forge openjdk21 21.0.10 build1 の prelinked runtime
    4ファイル（`openjdk21.js` 428,166 B＋`openjdk21.wasm` 7,519,238 B＋
    `openjdk21-jre.json` 6,211 B＋`openjdk21-jre.data.gz` 58,528,229 B、
    計約66.5MB）を `public/openjdk21/` へ置く。個別ファイルの CDN
    配信が無く、conda パッケージ（125MB、再リンク用静的ライブラリ
    込み）から取得するしかないため。Java 初回実行時にメイン側が
    4ファイル全て遅延取得＋SHA-256 照合し（定義は `toolchain.ts` の
    `JAVA_ASSETS`）、実行側は同じ URL から読み直す（SW
    stale-while-revalidate＋HTTP キャッシュ。`openjdk21.js` は
    実行側でも照合）。出所・ライセンス（GPL-2.0＋Classpath例外他）は
    `public/openjdk21/README.md` と `licenses/`。CDN 配信へ移す場合の
    差し替え点は `src/shell/avfs-engine.ts` の `javaAssetUrl()`。
    JRE 展開回避（overlay マウント）は成立済みだが実行全体が
    通常経路より遅いため既定にせず、接続もしていない。
- デーモンWorker・ProcessManager核は小さいため起動時ロード可。
  実行系アダプタ・Worker は初回実行時、表示基盤は表示初回使用時に
  動的importする（コード分割は移管時に実施）。
- SHA-256照合に失敗した資産は実行せず、エラー表示して再取得を促す。
  バージョン更新時はURLと照合ハッシュを同時に更新する。

## 4. 第1段階・第1.5段階・第2段階・第3段階・第4段階・第5段階・第6段階の接続点（実施済み）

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
    `code-static.runtime.fs.backend` をワークスペース初期化前に読む。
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
- 第2段階（ELF）: 設定 `code-static.runtime.elf.engine=avfs` で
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

- 第3段階（Python / Jupyter）: 設定
  `code-static.runtime.python.engine=avfs` で Python 実行と
  Jupyter セル実行を新基盤へ切り替える（既定 legacy）。
  - `src/avfs/runtimes/python.js`（無改変移管）＋
    `src/avfs/workers/python.worker.js`: async-vfs 側 Worker を土台に、
    staticode 既存機能（スクリプト / `-c` / `-m` / `--version` /
    REPL / pip(micropip) / Jupyter セル、JS ブリッジ無効化、
    Pyodide 資産の SHA-256 照合、割り込みバッファ）を統合した適応版。
    カスタム Emscripten FS で `/home`・`/tmp` を共有 FS（OPFS 実体）へ
    直接マウントし、収集・書き戻し・site-packages 全体同期は無い。
    cwd がマウント範囲外（`/mnt`・`/usr` 等）の場合は legacy へ回す。
    Ctrl+C は割り込みバッファ＋猶予後 kill（REPL は 2 回目で kill）。
    パイプライン段にも python/pip を追加した。
  - warm pool: 既定 2 個を事前起動（engine=avfs のときだけ。
    Pyodide 約12MB取得＋常駐 RSS 約+130〜150MB）し、実行ごとに
    グローバル・追加 import モジュール・environ・sys.path・
    import キャッシュをリセットして再利用する（session 分離）。
    ヒープ 256MB 超・再利用 20 回で破棄。アイドル 10 分で停止。
    設定 `code-static.runtime.python.warmPool`（0 で無効）で調整可能。
    同時実行上限は動的（コア数・deviceMemory から 2〜6、
    `computePythonLimit`）。設定 `code-static.runtime.pool.python`
    （0=自動、1 以上で固定）とメモリ予算
    `code-static.runtime.memoryBudgetMB`（既定 512MB、
    admission control）で調整可能。いずれも変更はリロード後。
    並行 prewarm で目標数を超えて作る競合と、パイプライン下流段の
    `stdinData` 残存による即 EOF を本段階で修正した。
  - Jupyter: ProcessManager の spawn は 1 init = 1 プロセス
    （warm 再利用で状態リセット）のため、カーネル相当のセッションは
    pool 外の専用 Worker として `tools.ts` が管理し、デーモンへ
    直接 attach して共有 FS を見る。変数・モジュールはセル間で保持し、
    再起動は変数・モジュール・threading 世代のリセットのみ
    （Worker 再利用）。`input()` は従来の SAB 応答チャネル、
    matplotlib 図回収・`loadPackagesFromImports` も legacy と同じ。
    ターミナル Python（warm pool）とは別 Worker のため Pyodide が
    1 個余分に常駐する。セル実行は直列化する。
  - pip / site-packages: 配置先は共有 FS 上の同一パス
    `/home/user/.local/lib/python3.14/site-packages` で、
    **legacy 経路と同一実体を共有する**（移行・変換は不要。
    どちらで install しても他方からそのまま import できる。
    legacy 側は従来どおり全体同期で読み込む）。avfs 側は
    micropip が既定 site-packages（MEMFS）へ入れた差分を共有側へ
    コピーする（write-through のため完了時点で他プロセス・
    エディタから見える）。uninstall/list/freeze/show は共有側を
    直接操作する。実行開始時に `importlib.invalidate_caches()` し、
    他プロセスの install 直後でも import できるようにした。
  - threading シムの統合範囲: `src/avfs/display/python-shim/` へ
    threading 系（`_avfs_threading.py` / `threading.py` /
    `_thread.py` / `queue.py`）のみ無改変移管し、**表示チャネルの
    有無によらず常時設置**する（表示シムとは独立に使えることを
    QA で確認）。JSPI 前提で、JSPI 無し環境ではブロッキング操作・
    `Thread.start` が RuntimeError になる（非ブロッキング操作は可）。
    プリエンプションは無い。cv2 / tkinter / PySide6（QThread 含む）・
    opencv_imshow 等の表示シムは移管せず、第5段階で表示チャネル
    付き実行時のみ有効化する（設置先 `/avfs-shims` と sys.path
    先頭固定は本段階で用意済み）。
  - subprocess: 当初は未設置（残制限）だったが、2026-12-17 決定で
    再実装済み。`src/avfs/workers/python-subprocess.js` のシムが
    ProcessManager の exec / posix_spawn 委譲（SpawnClient）で
    実プロセスを起動する（run / Popen / capture_output / text /
    input / timeout / check、cwd / env、stderr=STDOUT、DEVNULL、
    ファイルリダイレクト、shell=True はシェルエンジン経由、
    sys.executable 読み替え、os.system / os.popen）。
    組み込みコマンド名（python / node / clang / java / pip / elf）は
    manager の委譲解決で pool limiter を通らず起動し、シェル
    組み込み・npm / apt 等は commandRunner（avfs-engine の
    シェルエンジン）へ回る。Jupyter カーネルも
    serveDelegatedSpawn で同じ経路。制約は legacy と同じく
    入出力バッファリング（inherit のみリアルタイム、各 8MB 上限）、
    対話 stdin 一括投入のみ、Popen.stdout の逐次読み不可。
    shell=True 経由の python / node は pool limiter を通るため
    深い入れ子では上限到達で待ち得る。
    REPL の Ctrl+C は入力待ち中は割り込みバッファが効かず、
    2 回目（2 秒以内）で Worker kill になる。ctypes `.so` 読み込みは
    第4段階（clang `-shared`）と対で検証する。

- 第4段階（clang）: 設定 `code-static.runtime.clang.engine=avfs` で
  clang / clang++ / wasm-ld 実行を新基盤へ切り替える（既定 legacy）。
  cwd が `/mnt`（実フォルダ）の場合は legacy へ回す。
  - `src/avfs/runtimes/clang.js`（移管＋適応）＋
    `src/avfs/workers/clang.worker.js`: YoWASP 資産
    `llvm.core.wasm`（素の preview1 multicall ドライバ）を直接
    WASI 実行し、ドライバ引数互換 `compile()` で `-cc1` →
    `wasm-ld` の2段階へ変換する。**wasm32 出力のみ**
    （x86-64 出力は不採用確定。`--target=x86_64-*` は明示エラー）。
    `-shared` は triple `wasm32-unknown-emscripten` の
    Emscripten side module 生成で、Pyodide `ctypes.CDLL` で
    読める（第3段階で残した検証と対で実施、§6.6）。
    `wasm-ld` と `-cc1` 直接指定は素の WASI 実行へ回す。
    共有 FS 直接のため収集・書き戻しは無く、コンパイル中の
    ソース編集もそのまま見える。同時実行は ProcessManager の
    pool（設定 `code-static.runtime.pool.clang`、既定2）で制御し、
    パイプライン段にも clang/clang++/wasm-ld を追加した。
    リンク出力には実行ビットを付ける（legacy と同じ）。
    compile() には legacy 互換として `-E` / `-S`、
    emscripten target、`-fwasm-exceptions`、`-mllvm
    -wasm-enable-sjlj`、`-sSIDE_MODULE=1` 等の読み捨て、
    `.S` / `.s` 入力を追加した。未対応引数は黙って無視せず
    明示エラーにする（移管元の意味論を維持）。
  - sysroot overlay: 初回コンパイル時にメインスレッドが
    `llvm.core.wasm` と `llvm-resources.tar` を CDN から遅延取得
    ＋SHA-256 照合し、core は1回だけコンパイルして Module を
    Worker へ渡す。sysroot tar はデーモン Worker の
    `mount-sysroot` で `/usr` overlay の下層へマージする
    （従来の基本ファイル下層＋sysroot＋guest スタブ。
    上層は apt/dpkg 導入先ツリーのままなので apt 導入ファイルが
    同名 sysroot ファイルより優先される）。tar は展開して
    永続化せず下層ツリーとして参照するだけなので、ファイル
    ごとの投入（OPFS 経由 284 秒の実測）は無い。マウントは
    冪等で、再訪時は SW キャッシュから取得して再マウントする
    （下層は永続化しない）。`/usr/include/wasm32-wasip1/stdio.h`
    等は共有 FS を見るゲスト（clang / ELF / Node / WASI）からは
    見えるが、エディタの ZenFS `/usr`（rootfs ツリーへの展開）
    からは見えない（上層の apt 導入分のみ見える）。
  - guest スタブ群（`src/avfs/guest/`: termios / spawn /
    sys/wait / wayland-client / wayland-egl / egl / gl）を移管し、
    sysroot 下層へヘッダ（`/usr/include/termios.h` 等、
    `EGL/egl.h`、`GLES2/gl2.h`）とソース
    （`/usr/share/avfs-guest/*.c`）として混ぜ込む。使い方は
    `clang main.c /usr/share/avfs-guest/termios.c -o main.wasm`
    のようにスタブソースを一緒にリンクする（再コンパイル＋
    スタブリンク前提。termios は avfs_tty、spawn は avfs_spawn
    拡張へ接続する。wayland/egl は表示チャネル前提で、
    有効化は第5段階）。
  - overlay 高速化（本段階で実施）: 下層子索引を構築時に作り
    readdir の全走査を廃止、whiteout 問い合わせは下層に
    エントリがある場合だけに限定した（sysroot 下層約2,500
    エントリでのヘッダ探索が律速になるため）。
  - 残制限: C++ 例外は sysroot の libc++abi が例外なし
    ビルドのため通常リンクでは未定義シンボルになる
    （`-shared` では `--allow-undefined` のため生成でき
    Pyodide 側で解決される）。ドライバ引数の対応範囲は
    compile() の実装範囲（`-MF` 等の依存ファイル生成、
    `-emit-llvm`、Objective-C 等は未対応で明示エラー）。
    stdin 入力（`clang -`）は未対応。avr-gcc（Arduino）は
    現行経路のまま共存する。

- 第5段階（表示タブ）: 設定 `code-static.runtime.display.enabled`
  （既定 `false`）を有効にすると、avfs 実行（Python / WASI / ELF、
  Jupyter、パイプライン各段、委譲子）へ表示チャネルを発行する。
  legacy 実行には付けない。表示基盤（`src/avfs/display/`）は
  初回使用時に動的 import し、XWayland シムは ELF の X 接続時に
  別途読み込む（Python/WASI のみなら読み込まない）。
  - タブライフサイクル（2026-12-16 ユーザー決定）: 表示タブは
    常駐させない。接続・registry だけでは開かず、ウィンドウ生成
    （Wayland は `xdg_toplevel` / popup の初回 map・commit、
    XWayland はトップレベル `MapWindow`）を検知して VSCode
    エディタタブ（WebviewPanel、全プロセス・全ウィンドウ共有の
    単一タブ）として開く。タブ閉鎖時はレンダリングだけ止め、
    接続・プロセスは継続し `xdg_toplevel close` /
    `WM_DELETE_WINDOW` は送らない。閉鎖中の commit は damage
    蓄積のみでバッファ即 release、frame callback は即時完了
    通知、入力は送らずフォーカス leave、`wl_output` enter/leave
    は維持する（最小化相当）。既存ウィンドウの commit/damage
    だけでは開き直さず、新規 window で再立ち上げして既存
    ウィンドウも再描画する。ウィンドウが無くなってもタブは
    自動で閉じない。コマンド「表示タブを開く」
    （`code-static.display.open`）で手動でも開ける。
  - 描画経路: Webview へは `postMessage` で `ImageBitmap` /
    `Uint8Array` / `SharedArrayBuffer` を渡せない（JSON 直列化
    される。実測済み）ため、主経路は Webview 内 canvas を
    `window.top.__codeStaticDisplayHost.attach(canvas)` で
    メインスレッドのコンポジタへ直接渡し、コンポジタが直接
    描く（monaco-vscode の同一オリジン Webview iframe 前提）。
    直接渡せない環境では入力を postMessage で送り、フレームを
    PNG dataURL で 10fps 転送するフォールバックへ落ちる。
    canvas は論理 1280x800、`object-fit: contain` 表示。
  - 入力競合の扱い: canvas フォーカス中はキー・マウスを全て
    ゲストへ配送する。Webview iframe がフォーカスを持つため
    VSCode キーバインドは効かない。タブを閉じる等の VSCode
    操作はタブバークリック、またはエディタ／ターミナルを
    クリックしてフォーカスを移してから行う。`Ctrl+W` 等の
    ブラウザ自体ショートカットはブラウザ側が優先する場合がある。
  - Python: 表示シム（`cv2` / `tkinter` / `PySide6` /
    `_avfs_display`）を threading シムと同じ `/avfs-shims` へ
    設置する。ブリッジは表示チャネル付き実行の間だけ
    `builtins.__avfs_display_bridge__` へ差し込み、終了時に
    外す（warm 再利用で漏らさない）。表示なし実行でシムを
    import すると `DisplayUnavailable`。Jupyter はカーネル
    単位でチャネルを持ち、再起動時はウィンドウだけ破棄して
    接続を保つ。プールは単一 16MB SAB を全ウィンドウで切り分ける。
  - C/WASI: guest スタブ `wayland-client.c` をリンクした
    プログラムが `avfs_display` 拡張（SAB リング＋arena
    16MB×2）で接続する。`clang main.c
    /usr/share/avfs-guest/wayland-client.c -o main.wasm` の形。
  - ELF: blink fork の AF_UNIX endpoint を SAB リングへ
    ブリッジし、Wayland ソケットと X11 ソケット
    （XWayland シム）の両方を受ける。環境変数は
    `DISPLAY=:0`、`WAYLAND_DISPLAY=/run/user/1000/wayland-0`、
    `XDG_RUNTIME_DIR=/run/user/1000` を全実行系へ渡す。
  - 残制限: Safari 実機未検証。直接 canvas 経路は上流
    monaco-vscode の iframe 構成変更でフォールバックへ落ちる
    （フォールバックは 10fps PNG で重く、実ブラウザ未検証）。
    ELF memfd は内容コピー方式で `MAP_SHARED` mmap 描画の
    copy-back 未対応。ELF 表示は 1 プロセスにつき Wayland
    接続 1 本・X11 接続 1 本を前提とし、再接続・複数同時接続は
    未検証。GL 描画・GLX/DRI3 は対象外。PySide6/QThread は
    移管済みだが実ブラウザ QA 未実施。表示設定は既定無効で、
    有効化しないと表示チャネルは付かない（Python 16MB /
    WASI arena 32MB の SAB 確保を無効時は避けるため）。

- 第6段階（Java）: 設定 `code-static.runtime.java.enabled=true`
  （既定 false）でシェルの `java` / `javac` を有効化する。
  既存 staticode に Java 経路は無かったため新規追加
  （内蔵拡張 `code-static.java`）。
  - 振り分け規則: `javac` / `-version` / `-help` /
    `-Djava.awt.headless=true` / `DISPLAY=''` 指定は常に Worker
    （headless、ProcessManager pool 既定1、kill 可能、共有 FS
    （`/home`・`/tmp`）直接、`-Xmx256m` 既定）。表示タブ有効時の
    それ以外の `java` は GUI 経路（ページ main thread、強制終了
    不可・協調 close のみ、Ctrl+C は close 要求）。GUI かどうかは
    事前判定できないため、表示有効時はコンソールプログラムも
    GUI 経路になる（stdin/stdout は接続）。`guiMode=overlay` は
    表示タブ不要のため表示無効でも GUI 経路。表示無効
    （xwayland/copy）では Worker headless になりウィンドウは出ない。
    パイプライン段の java/javac は常に Worker。
  - GUI 表示: 既定 xwayland（`java-xwayland-backend.js` が
    x11-wasm バックエンドを差し替え、XWayland シム経由で第5段階の
    単一表示タブへ。MapWindow 検知でタブが開く）。copy は
    window canvas の適応ポーリング＋差分検出コピー＋入力逆配送
    （FocusProxy/textarea フォーカス修正込み）、overlay は
    x11 root をページ上に重ねる（常に最前面、表示タブとは別系統）。
    いずれも 1ページ同時1JVM（終了後は再起動可）。
  - GUI の FS: main thread では `Atomics.wait` が使えず共有 FS へ
    同期接続できないため、収集ルート配下を MEMFS へスナップショット
    配置し、終了時に変更分を書き戻す（削除も伝播）。実行中の
    エディタ編集・収集ルート外への書き込みは反映されない。
    Worker 経路は共有 FS 直接でこの制限は無い。
  - `javac` は `-m jdk.compiler/com.sun.tools.javac.Main` へ変換する
    （`bin/javac` 相当ランチャがイメージに無いため）。
    stdout/stderr は行単位（バイナリ出力は不可）。`/mnt` 配下では
    実行できない。1プロセス約464MB級（`-Xmx256m` 時）。
  - QA で見つけて修正した不具合: XWayland backend の PutImage は
    X リクエスト長（u16、4バイト単位）が 420x300 全面 damage で
    溢れてストリームが壊れ MapWindow が失われていた。水平帯分割
    （最大約240KB/帯）へ修正した（移管元は小さいウィンドウで
    実測していたため未発現）。

- 第7段階（所有権移行・多タブ共有・掃除）:
  - 所有権移行: FS の正はデーモンに一本化済み。ZenFS は
    パス解決と既存 API 互換のための接続層であり、実体・
    キャッシュを持たない（`src/core/avfs-home.ts` の
    `AvfsDaemonFileSystem` が `/home`・`/tmp`・`/mnt` を
    AsyncFsClient 経由で公開する）。エディタ・シェル・git・
    LSP・プレビュー・共同編集・Arduino は従来どおり ZenFS
    経由だが、見ている実体はデーモン所有の同一実体であり
    二重管理は無い。`/tmp` は ZenFS InMemory からデーモン
    所有へ移し、ゲストと同一実体にした（デーモン起動時に
    空になる）。watch はデーモン全体（`/` 再帰）を購読し、
    実行プロセス・他タブ・`/mnt` 外部変更をエディタへ通知する。
    Arduino の AsyncFsClient 化は行わない（現行経路のまま
    同一実体を見ており、接続を変える利益が無いため）。
  - 多タブ共有: `src/avfs/vfs/multi-tab.js`（ホスト）＋
    `multi-tab-shared.js`（SharedWorker）を移管・適応した。
    Web Locks でリーダーを選出し、リーダーだけがデーモン
    Worker を起動する。フォロワーの attach（MessagePort 中継）
    と daemon メッセージ（mount-sysroot / mount-webaccess /
    protect 等、応答 id 対応付け付き）は SharedWorker 経由で
    リーダーへ転送される。第1.5段階の「2タブ目起動エラー」は
    解消した。リーダーが閉じると待機フォロワーが昇格して
    デーモンを起動し直し、中継・watch 再購読・protect・
    `/mnt` マウントを再生する。未応答の非同期要求と SAB
    同期要求は EIO で失敗させる（再送しない。書き込みが
    反映済みかは呼び出し側からは分からない）。開いたままの
    ファイルハンドルはセッションごと失われ EBADF になる。
    `/tmp` は交代で空になる。clang sysroot overlay は
    再生できないため交代時に資産キャッシュを無効化し、
    次回コンパイルで再マウントする。
    **SAB attach の制限**: SAB を含むメッセージは
    SharedWorker へ送れない（2026-12-17 実測: Chrome で
    黙って落ちる）。そのためフォロワータブでは SAB 同期
    チャネルを自タブのメインスレッドで受け
    （`serveSyncChannel` の waitAsync ループ）、AsyncFsClient
    中継経由でリーダーのデーモンへ流す。ACL grants は
    ゲストのものをそのまま使う。昇格時は自デーモンへ
    直接 attach し直す。フォロワー実行は中継分だけ遅くなる。
    SharedWorker / Web Locks が無い環境では単一タブ方式へ
    落ち、他タブは従来どおり EBUSY 案内になる。
    バックエンド設定（fs.backend）はリーダータブの値が
    全タブに効く（フォロワーの設定は次回リーダー時に反映）。
    マウント名のタブ間調停は未対応（同名 `/mnt/<name>` は
    後発が差し替える。同一フォルダ前提では実害なし）。
  - `/mnt` デーモン内化: `backend-webaccess.js` を移管し、
    デーモンが `mount-webaccess` で実フォルダを
    `/mnt/<name>` へマウントする。外部変更ポーリングは
    デーモン側へ移り watch 経由で通知される（メインスレッド
    ポーリングは SAB未対応時のみ）。新エンジンプロセスからも
    `/mnt` が見えるようになり、elf/clang/node/wasi/java の
    `/mnt` 除外と Python のマウント範囲（`/mnt` 追加）を
    解消した。WebAccess の制限（symlink/chmod/utimes/
    hardlink は EPERM、書き込みは close 時確定）は従来どおり。
    シェルの `chmod /mnt/...` は ZenFS touch のメタデータ
    同期で EPERM を握りつぶすため無効な成功になる
    （ゲストプロセスの chmod は EPERM のまま）。
  - 掃除: `window.__codeStatic` フックは常時設置をやめ、
    `?testhook=1` または localStorage
    `code-static.testHook`=`1` のときだけ設置する。
    SAB attach の detach 対応付けバグ（SAB は clone で
    同一性が失われ Map キーが一致しなかった）を attachId
    方式で修正した。スナップショット方式・collect 設定・
    legacy engine の撤去は §8 の判断事項として残す
    （撤去すると失われる機能があるため）。
  - 既定値: engine 既定（legacy）・表示無効・Java 無効は
    変更していない。判断材料は §8。


## 5. SAB未対応時の案内（最終段階で実施済み）

- `src/main.ts` が workbench 読み込み前に実測プローブ
  （`sharedMemoryProbe`、`src/shell/stdin-channel.ts` の
  `sabSupported()`）で判定し、SAB未対応時は IDE を起動せず
  旧版（`https://aokpc.github.io/code-static/`）へのリンク付き
  案内画面で止める。旧 IndexedDB 実体（`browser-ide-home`）で
  継続する経路は撤去済み（旧ストア自体は開かず旧版側に残る）。
- 初回訪問では coi-serviceworker の登録→リロードで隔離が成立して
  SAB が使えるようになるため、隔離未成立かつ SW リロード試行が
  残っている間は最大15秒リロードを待ってから案内する
  （使える環境を旧版へ誤誘導しない）。隔離成立済みで SAB 不可・
  SW 不可・試行上限到達のいずれかなら即案内する。
- OPFS不可は旧版案内の理由にしない（新実体 IndexedDB
  `code-static-home-avfs` へフォールバックして継続。SABとは独立）。
- 旧版オリジン（aokpc.github.io）で新版コードが動いた場合の
  新版案内通知（`legacy-origin.ts`）は残置。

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

### 6.5 第3段階で実施した検証

- `npm run typecheck` / `check-i18n`（978キー）/ `build` /
  `test:avfs`（77件。python アダプタのテスト15件を移管追加、
  実 Pyodide mmap の1件はローカル資産無しで skip）pass。
- ヘッドレスChrome QA（dist配信、COI有効、relay proxy経由で
  実CDN資産を取得しツールチェーンキャッシュへ事前投入。
  SW経由 jsDelivr fetch 504 の既知 QA 環境問題への対処で
  製品コードは無変更）24/24: 共有FS読み書き、同時2プロセス
  append 100行欠落なし、warm再利用の状態分離（変数・モジュール
  属性が漏れない）と idleWarm=2、動的上限（QA環境で4）、
  `input()`、終了コード7・例外時1、threading/ThreadPoolExecutor、
  `pip install six` 直後に別プロセスから import と
  site-packages の共有FS配置、Jupyterセル（変数保持・結果42・
  `input()`・共有FS書き込み・再起動で NameError・matplotlib図）、
  シェル経由 python/pip list、`python | python` パイプライン、
  legacy へ切り戻して同一 site-packages から import。
- 未検証: Safari実機（JSPI有無含む）、実機ブラウザでの
  Pyodide取得・SWキャッシュ、REPL対話の目視、ctypes `.so`
  （第4段階で検証済み、§6.6）。subprocess は 2026-12-17 に
  再実装し、単体テスト（tests/avfs/subprocess.test.js）と
  ヘッドレス Chrome QA（python / node / ELF / echo / shell=True /
  capture / stdin / cwd / env / timeout / Jupyter セル）で検証済み。

### 6.6 第4段階で実施した検証

- `npm run typecheck` / `check-i18n`（982キー、未使用0）/ `build` /
  `test:avfs`（79件中78 pass、実 Pyodide mmap の1件はローカル
  資産無しで skip。clang テスト2件を移管追加し、sysroot 投入は
  overlay 下層マウントへ置換。C/C++ コンパイル＋WASI 実行、
  `-shared`（legacy 互換指定込み）、`-E` / `-S`、termios スタブ
  リンク＋実行、x86-64 target・未知引数の明示エラーを含む）pass。
  clang テストはローカル YoWASP 資産が無い環境では skip する。
- ヘッドレスChrome QA（dist配信、COI有効、relay proxy 経由。
  SW経由 jsDelivr fetch 504 の既知 QA 環境問題のため、同一
  バージョンのローカル資産をツールチェーンキャッシュへ事前投入。
  製品コードの SHA-256 照合は有効なまま）: 初回コンパイル
  （資産取得＋照合＋Module コンパイル＋sysroot マウント込み）、
  sysroot overlay 初回マウント（下層2,486エントリ、マウント
  約1.1〜1.8秒。284秒の投入問題は解消）、2回目コンパイル、
  同時2コンパイル、C コンパイル→WASI 実行（終了コード42・
  実行ビット）、C++（iostream/vector）コンパイル→実行、
  `-shared`→avfs Python `ctypes.CDLL`（`add(20,22)=42`。
  第3段階で残した検証を対で実施）、`clang --version`、
  x86-64 target の明示エラー、ゲストから `/usr` sysroot 可視、
  `clang --version | node` パイプライン、legacy へ切り戻して
  `--version`。C++ コンパイルは QA 環境で約26〜59秒
  （CPU 競合で変動。Node 実測では iostream のみで約31秒）。
- 未検証: Safari実機、実機ブラウザでの資産取得・SWキャッシュ・
  オフライン再訪（下層は永続化しないため再訪時はキャッシュから
  再マウントする設計だが実機未確認）、同時コンパイル中の
  ソース編集競合、apt 導入ヘッダと sysroot の同名競合。


### 6.7 第5段階で実施した検証

- `npm run typecheck` / `check-i18n`（985キー、未使用0）/
  `build` / `test:avfs`（84件中83 pass、実 Pyodide mmap の
  1件はローカル資産無しで skip。表示テスト5件を追加:
  接続のみで開かない・初回 map 検知、閉鎖中の即時 release /
  frame callback・入力停止・再表示、SAB チャネル経由、
  XWayland MapWindow 検知と再 Map、canvas 入力リスナー
  登録・座標変換・detach）pass。表示基盤はコード分割され
  compositor 約46KB / xwayland-shim 約85KB の別チャンク。
- Webview 実測: `postMessage` は JSON 直列化され
  `ImageBitmap` / `Uint8Array` / `SharedArrayBuffer` は
  描画可能な値として渡せないこと、Webview 内は
  `crossOriginIsolated === true` で外側 iframe は同一
  オリジンであることを確認し、直接 canvas 経路＋
  dataURL フォールバックの二段構えにした。
- ヘッドレスChrome QA（dist配信、COI有効、relay proxy経由。
  SW経由 jsDelivr fetch 504 の既知 QA 環境問題のため同一
  バージョン資産をツールチェーンキャッシュへ事前投入。
  メモリ制約のため Python 部と C/ELF 部に分けて実施）
  Python部 14/14・C/ELF部 10/10:
  - Python: `import cv2`（接続のみ）ではタブが開かず、
    `imshow` で開いて赤描画、キー `q` 配送（`waitKey` 113）、
    タブ閉鎖後もプロセス継続し既存ウィンドウ commit では
    開き直さず、新規ウィンドウで再立ち上げ（単一タブ共有・
    青描画）、tkinter ウィンドウ表示・Canvas 赤矩形・
    ボタンクリック配送、終了コード0、ウィンドウ消滅後も
    タブが閉じないこと。
  - C/WASI: IDE 内 clang（avfs）で guest スタブをリンクして
    コンパイル、ウィンドウ表示、ボタン・キー配送、終了コード0。
  - ELF Wayland: AF_UNIX 接続・registry・memfd pool
    （SCM_RIGHTS）・2フレーム commit・frame callback・
    pointer/keyboard 入力・終了コード0。
  - ELF X11: XWayland シム経由で MapWindow 表示・青描画・
    ButtonPress/KeyPress 配送・終了コード0。
- QA で見つけて修正した不具合: `attachCanvasInput` の
  リスナー登録ヘルパが自己再帰して表示タブが描画有効化
  できなかった（回帰テスト追加）。入力座標の
  レターボックス補正も追加した。
- 未検証: Safari実機、dataURL フォールバック経路、
  PySide6/QThread の実ブラウザ表示、Jupyterセルからの
  表示、パイプライン段・委譲子の表示、warm 再利用後の
  ブリッジ漏れ、ELF の再接続・複数同時接続、
  `MAP_SHARED` mmap 描画、実機ブラウザでの目視・
  VSCode キーバインド競合の体感。

### 6.8 第6段階で実施した検証

- `npm run typecheck` / `check-i18n`（997キー、未使用0）/
  `build` / `test:avfs`（89件中88 pass、実 Pyodide mmap の1件は
  ローカル資産無しで skip。Java テスト5件を移管追加）pass。
- ヘッドレスChrome QA（dist配信、COI有効、localhost proxyなし。
  資産は同一オリジンのため実CDN不要）:
  - source-file: `Hello.java` が共有 FS の `input.txt` を読み
    `output.txt` を書き、終了コード7・引数・`user.dir` を確認
    （初回資産取得＋照合込み約25〜38秒）。
  - jar: `hello.jar` 実行（終了コード0、共有 FS 書き込み確認）。
  - `javac Hello.java` で `.class` が共有 FS へ書かれること、
    stdin（パイプ入力）で `Scanner.nextLine()` が読めること。
  - GUI xwayland: Swing JFrame が表示タブへ開き（MapWindow 検知）、
    JTextField クリック＋キー `hi` 配送、JButton クリックで
    `CLICKED hi`、装飾 close ボタンで終了コード0、終了時書き戻しで
    `clicked.txt=clicked:hi` を確認。
  - GUI copy / overlay: 同じ Swing プログラムでクリック・キー・
    close（copy は装飾ボタン、overlay は Ctrl+C 相当の協調 close）・
    書き戻しを確認。
- 未検証: Safari実機、実機ブラウザでの資産取得・SWキャッシュ・
  オフライン再訪、AWT（Swing 以外）・複数ウィンドウ・ドラッグ
  リサイズの実ブラウザ確認、GUI 実行中の強制終了不可の体感
  （協調 close のみ）、apktool 等の大きい jar（移管元で実測済みだが
  本移管では未実施）、同時 Java 実行（pool 既定1）。

### 6.9 第7段階で実施した検証

- `npm run typecheck` / `check-i18n`（996キー、未使用0）/
  `build` / `test:avfs`（93件中92 pass、実 Pyodide mmap の
  1件はローカル資産無しで skip。multi-tab テスト2件と
  webaccess テスト2件を追加）pass。
- ヘッドレスChrome QA（dist配信、COI有効、localhost
  proxyなし）20/20: tab1=leader / tab2=follower で同時起動
  （2タブ目エラー解消）、tab2 書き込み→tab1 可視、エディタ
  経路（VSCode FS provider）保存→tab2 可視、tab2 で
  `/mnt/qa-ext` マウント→tab1 一覧・読み取り可視、Node(avfs)
  をリーダー/フォロワー両タブで実行し書き込みが相互可視、
  Node cwd=`/mnt/qa-ext` で読み書き、tab1 を閉じて tab2
  昇格（FS 継続・`/mnt` 再生・Node 実行継続）、
  `?testhook=1` 無しでは `__codeStatic` が存在しないこと、
  3タブ目を開いてもリーダーが変わらないこと。
- 追加 QA（relay proxy 経由で実CDN）: フォロワータブから
  clang 資産取得＋sysroot overlay マウント転送
  （下層2,486エントリ）、Python(avfs) 実行成功。
- QA で見つけて修正した不具合: (1) `/mnt` 書き込みが ZenFS
  touch の chmod EPERM で壊れていた、(2) SAB を含む
  メッセージが SharedWorker で黙って落ち、フォロワーの
  ゲスト実行が固まっていた（自タブ中継方式へ変更）、
  (3) `__codeStatic` gating の置換漏れ。
- 未検証: Safari実機（SharedWorker / Web Locks / SAB）、
  実フォルダ（showDirectoryPicker）での `/mnt` マウントと
  権限再付与、リーダー交代中の実行プロセス継続（in-flight
  EIO の実ブラウザ確認）、3タブ以上の交代連鎖、ELF/clang
  コンパイル自体のフォロワー実行（資産取得と Node/Python
  で中継経路は確認済み）、メモリ常駐量の再測定、
  idle Worker 停止との整合（デーモンは常駐のまま）。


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
- 第2段階: 設定 `code-static.runtime.elf.engine=legacy`（既定）で
  旧 ELF 経路へ戻せる。rootfs ツリー・ワークスペースは同一実体のため
  データ移行は不要。ゲストが `/usr` 等へ書いた変更と whiteout は
  導入先ツリーに残る（旧経路の収集では whiteout を除外済み）。
- 第3段階: 設定 `code-static.runtime.python.engine=legacy`（既定）で
  旧 Python Worker 経路へ戻せる。site-packages・ワークスペースは
  同一実体のためデータ移行は不要（avfs で install したパッケージも
  legacy からそのまま使える）。
- 第4段階: 設定 `code-static.runtime.clang.engine=legacy`（既定）で
  旧 YoWASP bundle 経路へ戻せる。生成物・ワークスペースは同一実体
  のためデータ移行は不要。sysroot overlay 下層は永続化しておらず、
  legacy 経路は bundle 内蔵 sysroot を使うため影響しない
  （`/usr` から sysroot ヘッダが見える状態は次回リロードまで残る）。
- 第6段階: 設定 `code-static.runtime.java.enabled=false`
  （既定）で java/javac を無効化する。内蔵拡張の無効化でも撤去可能。
  ワークスペースデータには影響しない（GUI 書き戻し済みファイルは残る）。
- 第5段階: 設定 `code-static.runtime.display.enabled=false`
  （既定）で表示チャネル発行とタブ自動オープンを止める。
  実行中プロセス・既存タブには遡及せず、次回実行から効く。
  ワークスペースデータには影響しない。
- 第1.5段階: 設定 `code-static.runtime.fs.backend=indexeddb`＋
  リロードで IndexedDB 実体（`code-static-home-avfs`）へ戻せる。
  ただし **OPFS側で作った新規ワークスペースは自動では戻らない**
  （逆も同様）。旧ストア `browser-ide-home` 自体は無変更のため、
  旧版での利用は常に可能。

- 第7段階: 所有権移行のため原則切り戻し不可。ただし
  データ形式（OPFS 実体）は第1.5段階から変えていないため、
  第6段階までのビルドでも同じワークスペースを開ける
  （2タブ目は EBUSY に戻る、`/mnt` は ZenFS マウントに戻る、
  `/tmp` はタブ内 InMemory に戻る）。多タブ共有だけを
  切る設定は無い（SharedWorker が無い環境では自動で
  単一タブ方式になる）。

- 最終段階（legacy 撤去）: engine 設定・旧経路が無いため
  設定での切り戻しは不可。切り戻しは本段階のコミット revert
  （ワークスペース実体は同一のためデータ移行は不要。
  旧ストア `browser-ide-home` は無変更で旧版利用は常に可能）。

## 8. 判断事項（決定済み・実施済み）

2026-12-17 のユーザー決定に基づき、全項目を実施済み。

| # | 事項 | 決定・実施内容 |
|---|---|---|
| 1 | legacy engine 撤去 | **実施済み**。node/wasi/elf/python/clang の旧経路（`src/workers/*.worker.ts` 等・lazy-fs・fs-sync・ToolWorker/runTool・書き戻し/書き込み時同期・site-packages/rootfs 同期）と collect 設定を撤去。Node http/REPL/child_process・Python subprocess は事前に avfs へ移行済み（77d284d）。ESM エントリ（.mjs/.mts/`"type":"module"`/`--input-type=module`）・crypto・zlib・TypeScript 実行も legacy から avfs へ移行した（下記）。Java GUI の cwd スナップショット入出力だけは main thread 実行のため残置し、上限は内部固定値（2000ファイル/64MB） |
| 2 | engine 既定 | **avfs 既定化の上で設定自体を撤去**。`code-static.runtime.<runtime>.engine` は削除し、既存 settings.json に残っていても無視される（avfs 固定）。理由: 旧経路が無い以上、選択肢として残す意味が無く、残すと「legacy に戻せる」誤解を招くため |
| 3 | 表示タブ既定 | **既定 true**（`code-static.runtime.display.enabled`） |
| 4 | Java 有効化既定 | **既定 true**（`code-static.runtime.java.enabled`、資産取得は初回実行時のみ） |
| 5 | SAB未対応環境 | **完全撤去**。新版は SAB 必須で、未対応時は旧版案内画面で止め IDE を起動しない（§5）。旧 IndexedDB 実体での継続経路・ZenFS WebAccess マウント・外部変更ポーリングも撤去（/mnt はデーモン内 WebAccess のみ） |
| 6 | `__codeStatic` フック | **gating 残置**（`?testhook=1` 等の明示有効化時のみ設置）。削除は QA 手順が別入口へ移った時点で再判断 |

### collect 設定の定義（撤去済み。ユーザー質問対応の記録）

旧設定 `code-static.fs.collectRoot` / `collectMaxFiles` /
`collectMaxTotalMB` / `nodeCollectMaxFiles` / `nodeCollectMaxTotalMB`
は、legacy スナップショット方式における**実行前ファイル収集の
範囲と上限**の設定だった。

- legacy 実行系は Worker 内に独立 FS（memfs / Pyodide MEMFS 等）を
  持つため、実行開始前にホスト FS（ZenFS）からファイル群を
  コピーして投入し、終了時に差分を書き戻していた。
- `collectRoot` はコピー範囲: `cwd`（既定、カレント配下のみ）/
  `home`（`/home/user` 配下、`.local` 除外）/
  `workspace`（`/home/user/workspace` 配下）。範囲外ファイルは
  ゲストから見えなかった（Node/wasm/ELF は SAB 遅延 FS で一部補完）。
- `collectMaxFiles`（既定2000）/ `collectMaxTotalMB`（既定64）は
  clang/Python/ELF 等の収集ファイル数・合計サイズ上限、
  `nodeCollectMaxFiles`（既定20000）/ `nodeCollectMaxTotalMB`
  （既定256）は node_modules を含む Node 用の緩和上限。
  超過すると実行前にエラーになった。
- avfs では全実行系がデーモン所有の共有 FS を直接読み書きする
  ため、実行前コピー自体が無く、範囲・上限の設定は不要になった。
  既存 settings.json に残っていても無視される。
- 例外として Java GUI（ページ main thread 実行、共有 FS へ同期
  接続不可）の cwd スナップショットだけが残り、上限は旧既定値
  （2000ファイル/64MB）を内部定数で使う（設定ではない）。
  LSP（clangd/Pyright）のワークスペース収集とプレビュー配信の
  ファイル収集は別機構であり、本設定とは無関係に残置。

### ESM / 不足 builtin の扱い（最終段階で移行）

- **ESM**: legacy の acorn 解析＋指定子 Blob URL 書き換え方式を
  `src/avfs/runtimes/node-esm.js` へ移行。`.mjs` / `.mts` /
  `"type":"module"` 配下 `.js` エントリ、`--input-type=module`
  （-e / stdin）、静的 import/export・動的 import()・
  `import.meta`・CJS/builtin/JSON 相互運用・循環参照シム・
  exports の `import` 条件解決に対応。require(ESM) は
  `ERR_REQUIRE_ESM` の明示エラー（実 Node と同じ）。
- **crypto / zlib**: legacy 実装を `node-crypto.js` /
  `node-zlib.js` へ移行し builtin 登録（hash/HMAC/PBKDF2/
  scrypt/HKDF/乱数、gzip 等の非同期圧縮。zlib 同期版と
  brotli は明示エラー）。
- **TypeScript**: esbuild-wasm 変換を移行（`node-typescript.js`
  遅延ロード）。ESM 経由は都度変換、CJS 同期 require 用は
  実行開始前に cwd 配下（node_modules/.git 除外、上限200件/8MB）を
  走査して事前変換。実行中に生成された TS の同期 require は
  明示エラー。
- その他 legacy にあって avfs に無い builtin は無し
  （http/https/net 疑似実装・child_process・worker_threads・
  readline・repl 等は移行済み）。dns/tls/dgram/http2 等は
  従来どおり理由付き明示エラー。
- Python cwd がマウント範囲（/home・/tmp・/mnt）外の場合と、
  ホスト委譲 fork は明示エラー（legacy フォールバックは無い）。

### 最終段階の検証

- `npm run typecheck` / `check-i18n`（未使用キー0）/ `build` /
  `test:avfs`（ESM/crypto/zlib テスト追加）pass。
- ヘッドレス Chrome QA: 通常起動、Node（CJS/ESM/TS/crypto）/
  Python/ELF/clang 実行、SAB未対応を模した旧版案内表示、
  warmPool=0 で prewarm しないことを確認。
- Safari 実機・WebAccess 実ピッカーは従来どおり未検証（§6.3）。
