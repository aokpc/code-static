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

/** module Worker（Viteの ?worker&url で得たURL）をBlob経由で起動する。 */
export function createModuleWorker(url: string): Worker {
  const absolute = new URL(url, document.baseURI).href
  const blobUrl = URL.createObjectURL(
    new Blob([`import ${JSON.stringify(absolute)};`], {
      type: 'text/javascript'
    })
  )
  const worker = new Worker(blobUrl, { type: 'module' })
  // 起動後はBlob URLを保持する必要が無い（import完了前でも
  // Worker側が保持するためrevokeしてよい）
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000)
  return worker
}

/** classic WorkerをBlob経由で起動する（clangd等）。 */
export function createClassicWorker(url: string | URL): Worker {
  const absolute = new URL(url.toString(), document.baseURI).href
  const blobUrl = URL.createObjectURL(
    new Blob([`importScripts(${JSON.stringify(absolute)});`], {
      type: 'text/javascript'
    })
  )
  const worker = new Worker(blobUrl)
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60000)
  return worker
}
