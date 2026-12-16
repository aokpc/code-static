# async-vfs-runtime 移管計画（第0段階・第1段階）

> **状態: 第0段階（棚卸し・設計）＋第1段階の移管部分を実施中（2026-12-16）**
> 根拠文書は async-vfs-runtime 側 `docs/staticode-integration.md`
> （統合ステップ確定版、2026-12-16）。矛盾する場合はそちらを正とする。
> 本書はその第0段階・第1段階を、このリポジトリ
> （code-static-migration、ブランチ `async-vfs-migration`）で実施するための
> 棚卸し・切替フラグ設計・資産配信方針・検証手順を定める。
> 既存 `docs/async-vfs-adoption.md`（2026-12-15、方針のみ）は前身文書。

## 0. 前提（確定済み決定の再掲）

- **SAB必須**: 新実行基盤は SharedArrayBuffer 対応環境を必須とする。
  SAB未対応環境向けの互換モード（現行スナップショット方式フォールバック）は
  新版に残さない。SAB未対応環境は旧版
  （`https://aokpc.github.io/code-static/`、凍結版）で対応し、新版では
  検出時に旧版への案内通知を出す（§5）。
- **OPFSは第1.5段階**: 第1段階までのバックエンド実体は現行 IndexedDB。
  第1.5段階で OPFS へ切り替えるが、**IndexedDB からの移行はしない**
  （OPFSで新規開始、旧データは旧版側に残す）。async-vfs側に実装済みの
  初回 IndexedDB 移行機構は統合では使わない（無効化する）。
  OPFS不可環境（実作成テスト失敗）は新版のまま IndexedDB
  バックエンドへフォールバックして継続し、旧版案内の理由にしない。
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
| `src/vfs/backend-indexeddb.js` | `src/avfs/vfs/backend-indexeddb.js` | 第1段階の永続化実体 |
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
| `src/vfs/backend-opfs.js`、`src/vfs/backend-chunked.js` | 第1.5段階（OPFS移行）。初回 IndexedDB 移行機構は無効化して取り込む |
| `src/vfs/backend-webaccess.js` | 第7段階（`/mnt` のデーモン内化） |
| `src/vfs/multi-tab.js`、`src/vfs/multi-tab-shared.js` | 第7段階（マルチタブ共有の有効化時） |
| `src/runtimes/elf.js`、forks/blink 差分・再ビルド済み wasm | 第2段階。ISC著作権表示保持と再ビルド手順を併せて残す |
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
- **`workers/vfs-daemon.worker.js`**: OPFS（第1.5段階）・
  chunked（第1.5段階）・WebAccess（第7段階）への依存を除去し、
  バックエンド選択を「IndexedDB（あれば）→ memory」の第1段階形にする。
  overlay マウントの上層も chunked 経由ではなく
  IndexedDbBackend / MemoryBackend 直結にする。
  `mount-webaccess` メッセージは第7段階まで受け付けない。
  初回 IndexedDB→OPFS 移行機構は、決定通りそもそも使わない。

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
`browser-ide.runtime.*` 名前空間に置く。第1段階の移管時点では
まだ設定登録（`src/core/builtin-extensions.ts`）は行わず、
接続段階で登録する。以下は設計案であり、登録時に確定する。

| キー案 | 型 | 既定案 | 意味 |
|---|---|---|---|
| `browser-ide.runtime.fs.backend` | `"indexeddb" \| "opfs"` | 第1段階: `"indexeddb"`、第1.5段階完了後: `"opfs"` | デーモンの永続化実体。OPFS不可時は IndexedDB へ自動フォールバック（設定値は変えない） |
| `browser-ide.runtime.node.engine` | `"legacy" \| "avfs"` | 接続直後 `"legacy"`、検証後 `"avfs"` | Node実行経路（現行 memfs スナップショット / 共有FS直接） |
| `browser-ide.runtime.wasi.engine` | `"legacy" \| "avfs"` | 同上 | WASI実行経路 |
| `browser-ide.runtime.elf.engine` | `"legacy" \| "avfs"` | 同上 | blink 実行経路（第2段階） |
| `browser-ide.runtime.python.engine` | `"legacy" \| "avfs"` | 同上 | Python実行経路（第3段階） |
| `browser-ide.runtime.clang.engine` | `"legacy" \| "avfs"` | 同上 | clang実行経路（第4段階） |
| `browser-ide.runtime.display.enabled` | boolean | `false` → 検証後 `true` | 表示タブ（第5段階）。無効時は表示なしでプロセス継続 |
| `browser-ide.runtime.pool.<runtime>` | number | 実行系ごと（第2段階の実測で決定） | ProcessManager pool 上限。`<runtime>` は node/wasi/elf/python/clang |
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
  - blink fork wasm（約351KB）: ELF初回実行時に遅延取得（第2段階）。
    現行 `@specy/x86` のCDN取得を fork 資産の取得へ差し替える。
    ISC著作権表示を保持する。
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

## 4. 第1段階の接続点（移管の次に行う作業、本書の範囲外）

本作業は「移管コピー＋型宣言＋テスト移管」までであり、既存経路への
接続は行わない（`src/shell/`、`src/core/` の既存ファイルは触らない）。
接続は後続作業で以下を行う:

- `src/core/vfs.ts`（ZenFS）の背後にデーモンを立て、バックエンド実体は
  現行 IndexedDB `browser-ide-home` のまま中継型で開始する。
  エディタ・git・LSP・プレビューは現行 ZenFS 経路のまま共存する。
- シェルの node/wasi 実行経路と `src/workers/node-*.ts`・fs-sync・
  node-lazy-fs を差し替え、SAB遅延FSは本プロトコルへ吸収して撤去する。
- 切替フラグ（§2.2）を設定登録し、旧経路へ切り戻せる形にする。

## 5. SAB未対応時の案内

- 既存実装 `src/core/legacy-origin.ts` が既にこの案内を持っている:
  新版オリジン（`code-static.pages.dev`）で SAB 未対応を検出したら、
  旧版（`aokpc.github.io/code-static/`）へのリンク付き警告を
  非モーダル通知で出す。SAB判定は実測プローブ
  （`sharedMemoryProbe`、`src/shell/stdin-channel`）を再利用する。
- 新実行基盤の接続時もこの仕組みをそのまま使う。案内文面は
  「制限される」から「新実行基盤は利用できないため旧版へ」へ、
  接続段階で実態に合わせて更新する（i18n キー
  `sabUnsupported.warning` / `sabUnsupported.openLegacy`）。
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
- backends は overlay 部分のみ移管する。chunked / opfs / webaccess の
  テストは対応モジュールが第1.5・第7段階のため移管しない
  （移管ファイル冒頭にその旨を明記する）。
- spawn / stdin-pipeline は ProcessManager の重い統合テストのため
  第1段階では移管せず、第2段階（ProcessManager接続）で判断する。

### 6.2 接続段階で実施する検証（後続作業）

- FS適合テスト、2プロセス同時append、範囲外アクセス、
  append/rename/flock/watch、大きいファイルのストリーミング。
- node_modules require 性能比較、既存ワークスペースがそのまま見えること。
- headless Chrome 実CDN回帰（`scripts/qa-browser.mjs` の
  `launchQaBrowser()`、localhost は proxy なし）。
- フラグで旧 Node/WASI 経路へ切り戻せること。データ形式を変えていない
  ためワークスペースはそのまま使えること。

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
  データ形式は変えていないためワークスペースはそのまま。
