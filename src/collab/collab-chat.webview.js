// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__browserIdeConfig へ渡す。
const vscode = acquireVsCodeApi()
const input = document.getElementById('msg')
const fileInput = document.getElementById('file')
const send = () => { if (input.value.trim()) { vscode.postMessage({ type: 'chat', text: input.value }); input.value = '' } }
document.getElementById('send').addEventListener('click', send)
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } })
const sendFile = (file) => {
  if (!file) return
  if (file.size > window.__browserIdeConfig.maxChatFileBytes) {
    vscode.postMessage({ type: 'fileTooLarge', name: file.name, size: file.size })
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    const bytes = new Uint8Array(/** @type {ArrayBuffer} */ (reader.result))
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    vscode.postMessage({ type: 'file', name: file.name, size: file.size, data: btoa(binary) })
  }
  reader.readAsArrayBuffer(file)
}
document.getElementById('attach').addEventListener('click', () => fileInput.click())
fileInput.addEventListener('change', () => { sendFile(fileInput.files[0]); fileInput.value = '' })
document.body.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragover') })
document.body.addEventListener('dragleave', () => document.body.classList.remove('dragover'))
document.body.addEventListener('drop', e => {
  e.preventDefault(); document.body.classList.remove('dragover')
  sendFile(e.dataTransfer.files[0])
})
document.getElementById('messages').addEventListener('click', (e) => {
  const save = e.target.closest('[data-save]')
  if (save) { vscode.postMessage({ type: 'saveFile', index: Number(save.dataset.save) }); return }
  const download = e.target.closest('[data-download]')
  if (download) { vscode.postMessage({ type: 'downloadFile', index: Number(download.dataset.download) }); return }
  const range = e.target.closest('[data-range]')
  if (range) vscode.postMessage({ type: 'openRange', index: Number(range.dataset.range) })
})
// 差分更新: HTML全体を差し替えると入力中の下書き・フォーカス・
// スクロール位置が失われるため、参加者とメッセージだけを更新する
let firstRender = true
window.addEventListener('message', (event) => {
  const msg = event.data
  if (msg.type !== 'render') return
  const nearBottom =
    window.innerHeight + window.scrollY >= document.body.scrollHeight - 80
  document.getElementById('people').innerHTML = msg.people
  document.getElementById('messages').innerHTML =
    msg.messages || '<p>' + window.__browserIdeConfig.noMessagesHtml + '</p>'
  if (firstRender || nearBottom) window.scrollTo(0, document.body.scrollHeight)
  firstRender = false
})
vscode.postMessage({ type: 'ready' })

export {}
