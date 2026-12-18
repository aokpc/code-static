# Node.js 互換実行

実 Node.js ではなく、Worker 上の独自 Node API 互換実装。
純 JS パッケージ中心に CJS / ESM・npm・http 疑似サーバ・
child_process・worker_threads・TypeScript 実行を扱う。

## 使い方

```sh
node hello.js arg1     # スクリプト実行（argv・終了コード対応）
node -e "console.log(1 + 1)"
node                   # REPL（変数保持、.exit で終了）
npm install lodash     # registry.npmjs.org から取得
npm run build          # package.json scripts（pre/post 対応）
npm exec <bin>         # node_modules/.bin 実行
node app.ts            # TypeScript も直接実行できる
```

```js
// CommonJS / ESM どちらも可（.mjs / type:module 判定あり）
const http = require('node:http')
const server = http.createServer((req, res) => res.end('hello'))
server.listen(3000)  // プレビュー URL がターミナルへ表示される
```

- 標準モジュール（サブセット）: `process` / `Buffer` /
  `console` / `timers` / `fs` / `path` / `events` / `util` /
  `stream`（objectMode・backpressure・pipeline・async
  iterator・Web Streams 変換等）/ `assert` / `url` /
  `querystring` / `string_decoder` / `os` / `tty` /
  `readline` / `crypto`（部分）/ `zlib`（非同期のみ）/
  `module` / `http` / `https` / `net` / `dgram` /
  `child_process` / `worker_threads`。
- `crypto` は `createHash` / `createHmac` / PBKDF2 /
  scrypt / HKDF / `timingSafeEqual` / `randomInt` 等の
  純 JS 実装。暗号化・署名・鍵生成は理由付きエラー。
- `net` / `dgram` は localhost ソケットとして実働する
  （[localhost-socket.md](localhost-socket.md) 参照）。
- `child_process` の `spawn` / `exec` / `execFile` / `fork`
  と同期版に対応。子は IDE シェルエンジンで実行され、
  組み込み・clang / python / npm 等がそのまま子になる。
- TypeScript（`.ts` / `.mts` / `.cts` / `.tsx` / `.jsx`）は
  esbuild-wasm の transform で変換して実行する（型検査なし）。
- import / require 時に、自前実装である旨の警告が
  標準エラーへモジュールごと初回のみ出る対象:
  `http` / `https` / `child_process` / `worker_threads` /
  `crypto` / `zlib` / `stream` / `events` / `buffer`
  （`node:` 前置・サブパスも親名へ寄せて検出。
  Buffer のグローバル利用では出ない）。

## code-static での実装方法

- 専用 Worker（`src/avfs/workers/node.worker.js`）+ 互換
  ランタイム（`src/avfs/runtimes/node.js` ほか）。fs は
  共有 FS 直接（callback / promises は非同期、`*Sync` は
  SAB 同期チャネル）で、スナップショット方式ではない。
- モジュールローダは自前実装: CJS は相対・絶対・bare、
  `node_modules` 探索、`package.json` の `main` / `exports`
  （条件・`*` パターン）、循環参照、`require.cache`、
  `node:` スキームに対応。ESM は acorn で解析し静的
  import / export-from の指定子を Blob URL へ書き換えて
  ネイティブ import で実行（live binding・top-level await
  有効）。動的 `import()`・`import.meta`・`#imports`・
  自己参照にも対応。
- npm はホスト側自前インストーラ（`src/node/npm.ts`）:
  registry の省略メタデータを semver 解決し、tarball の
  integrity（SHA-512、無ければ SHA-1）を照合してから
  展開する。配置はフラット hoisting + 競合時ネスト、
  `package-lock.json`（lockfileVersion 3）を書き出す。
  `bin` は `node_modules/.bin/` の JS シムとして配置。
- http / https 疑似サーバ: `listen()` でホストが同一
  オリジンプレビュー SW へ乱数 ID で登録し、
  `preview/<id>/...` へのリクエストを SW → IDE ページ →
  Worker へ postMessage 中継する。クライアント
  （`http.get` / `request`）は fetch 委譲（CORS 範囲内）で、
  localhost の自サーバ宛は Worker 内で直接ディスパッチ。
  https サーバは配信側 TLS 終端前提で http として扱う。
- child_process は spawn 委譲 + ホスト委譲（シェル
  組み込み等）+ nested Worker（fork、IPC はホスト中継）の
  3 経路。同期版は SAB + `Atomics.wait` で待つ。
- worker_threads は入れ子 Worker（[threading.md](threading.md)
  参照）。TS 変換は esbuild-wasm 0.28.2（wasm 約 14MB、
  遅延ロード・プリキャッシュ対象外）。

## 制限

- 実 Node ではないため互換範囲に天井がある。未対応は
  理由付きエラーになる（`dns` / `tls` 等のネットワーク・
  プロセス系、CJS からの `require(ESM)` は
  `ERR_REQUIRE_ESM`）。
- ネイティブアドオン（`.node`）は実行不可。含む
  パッケージは npm install 時に理由が表示される。
- npm の install スクリプトは実行されず警告のみ
  （ネイティブビルド不可のため）。peer 依存は警告のみ、
  任意依存は取得失敗時に省略される。
- http 疑似サーバの応答はバッファリング一括返却
  （本文上限 16MB）。ストリーミング応答・WebSocket
  upgrade は未対応。別オリジンプレビューホスト経由は
  対象外で、SW 未制御時はプレビュー URL が出ず
  ローカルディスパッチのみ有効。
- `zlib` は非同期版のみ（同期版・brotli はエラー）。
  `crypto` の暗号化・署名・鍵生成は未対応。
- child_process の `kill` は割り込み（Worker terminate /
  シェル中断）へ写すためシグナル配送の粒度は粗い。
  存在しないコマンドは `ENOENT` エラーイベント。
- ESM 循環参照はシム Blob 経由の近似で、評価中に循環先を
  読むと `undefined` になる。実行中に生成された TS の
  同期 require は理由付きエラー。
- 対話 stdin / REPL は SAB 前提（無い環境では警告 + EOF、
  パイプ入力は動作）。
