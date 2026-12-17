// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__browserIdeConfig へ渡す。
const vscode = acquireVsCodeApi()
const iframe = document.getElementById('browser-ide-preview-iframe')
const status = document.getElementById('status')
document.getElementById('browser-ide-preview-reload').addEventListener('click', () => {
  const url = new URL(iframe.src)
  url.searchParams.set('__lr', String(Date.now()))
  iframe.src = url.href
})
document.getElementById('browser-ide-preview-external').addEventListener('click', () => {
  vscode.postMessage({ type: 'openExternal' })
})
document
  .getElementById('browser-ide-preview-open-settings')
  ?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' })
  })
window.addEventListener('message', (event) => {
  // VSCode Webviewホスト（親）からの指示だけ受ける。プレビュー
  // iframe内のコンテンツからの偽装status/reloadを無視する
  if (event.source !== window.parent) return
  const data = event.data
  if (data && data.type === 'status') status.textContent = data.text
  if (data && data.type === 'reload') {
    const url = new URL(iframe.src)
    url.searchParams.set('__lr', String(Date.now()))
    iframe.src = url.href
  }
})

export {}
