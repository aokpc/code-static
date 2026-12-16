// Worker生成のCOEP対策。
//
// crossOriginIsolatedなページからWorkerを起動すると、Workerスクリプトの
// レスポンスにCOEPヘッダが無い場合に「not-set
// cross-origin-embedder-policy」でブロックされる。通常はSW
// （coi-serviceworker）が同一オリジン資産へCOEPを付けるが、SW未制御・
// 更新途中・respondWith例外時のネットワークフォールバック等で
// ヘッダ無し配信になると起動できない（実機でelf/python Workerで報告）。
//
// Blob URLのWorkerは所有者（ページ）のポリシーを継承するため、
// Workerスクリプト自体のCOEP判定を受けない。実体は絶対URLの
// import / importScriptsで読み込む（import.meta.urlや相対chunk解決は
// 実URL基準のまま）。内側の取得はCORSモードで、GitHub Pagesは
// ACAO:* を返すためSWを経由しなくても通る。
//
// あわせてBlob先頭へconsole捕捉コードを注入し、Worker内のconsole・
// 未捕捉エラー・unhandledrejectionを出力チャンネル「console」へ
// 転送する（console-channel.ts）。読み込み失敗も捕捉して再throwする。
import {
  attachWorkerConsoleForwarding,
  attachWorkerErrorForwarding,
  workerConsolePrelude
} from './console-channel'

/** module Worker（Viteの ?worker&url で得たURL）をBlob経由で起動する。 */
export function createModuleWorker(url: string, name?: string): Worker {
  const absolute = new URL(url, document.baseURI).href
  // preludeを別Blobとして先に静的importする（import評価順で先に走る）。
  // top-level awaitの動的importだと、初期化完了前に届いたホストの
  // 初期メッセージがonmessage未登録で取りこぼされる恐れがある
  const preludeUrl = URL.createObjectURL(
    new Blob([workerConsolePrelude()], { type: 'text/javascript' })
  )
  const blobUrl = URL.createObjectURL(
    new Blob(
      [`import ${JSON.stringify(preludeUrl)};\nimport ${JSON.stringify(absolute)};`],
      { type: 'text/javascript' }
    )
  )
  setTimeout(() => URL.revokeObjectURL(preludeUrl), 60000)
  const worker = new Worker(blobUrl, { type: 'module', name })
  attachWorkerConsoleForwarding(worker, name ?? 'worker')
  attachWorkerErrorForwarding(worker, name ?? 'worker')
  // 起動後はBlob URLを保持する必要が無い（import完了前でも
  // Worker側が保持するためrevokeしてよい）
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000)
  return worker
}

/** classic WorkerをBlob経由で起動する（clangd等）。 */
export function createClassicWorker(url: string | URL, name?: string): Worker {
  const absolute = new URL(url.toString(), document.baseURI).href
  const blobUrl = URL.createObjectURL(
    new Blob(
      [
        workerConsolePrelude() +
          `try { importScripts(${JSON.stringify(absolute)}); } catch (error) {` +
          ` console.error('Worker読み込み失敗:', error); throw error; }`
      ],
      { type: 'text/javascript' }
    )
  )
  const worker = new Worker(blobUrl, { name })
  attachWorkerConsoleForwarding(worker, name ?? 'worker')
  attachWorkerErrorForwarding(worker, name ?? 'worker')
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000)
  return worker
}
