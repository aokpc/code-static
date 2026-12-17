// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__browserIdeConfig へ渡す。
const vscode = acquireVsCodeApi()
const output = document.getElementById('output')
const status = document.getElementById('status')
const connectBtn = document.getElementById('connect')
const baudSelect = document.getElementById('baud')
baudSelect.value = '9600'
let connected = false
let partial = ''
let outputLength = 0
let pendingText = ''
let flushScheduled = false
// 受信チャンクごとにtextContentへ追記すると、既存全文のコピーと
// scrollHeight取得（強制レイアウト）が毎回走りO(n^2)になる。
// rAFでまとめてテキストノードとして追記する
function appendText(text) {
  if (document.getElementById('timestamp').checked) {
    partial += text
    const lines = partial.split('\\n')
    partial = lines.pop()
    for (const line of lines) {
      const now = new Date()
      const ts = now.toTimeString().slice(0, 8) + '.' + String(now.getMilliseconds()).padStart(3, '0')
      pendingText += ts + ' -> ' + line + '\\n'
    }
  } else {
    pendingText += text
  }
  if (!flushScheduled) {
    flushScheduled = true
    requestAnimationFrame(flushText)
  }
}
function flushText() {
  flushScheduled = false
  if (pendingText === '') return
  output.appendChild(document.createTextNode(pendingText))
  outputLength += pendingText.length
  pendingText = ''
  // 出力欄が際限なく伸びないよう上限を設ける（切り捨て時のみ全文再設定）
  const MAX_OUTPUT_CHARS = 500000
  const KEEP_OUTPUT_CHARS = 400000
  if (outputLength > MAX_OUTPUT_CHARS) {
    output.textContent = output.textContent.slice(-KEEP_OUTPUT_CHARS)
    outputLength = output.textContent.length
  }
  if (document.getElementById('autoscroll').checked) {
    output.scrollTop = output.scrollHeight
  }
}
connectBtn.addEventListener('click', () => {
  vscode.postMessage({ type: connected ? 'disconnect' : 'connect', baud: Number(baudSelect.value) })
})
baudSelect.addEventListener('change', () => {
  vscode.postMessage({ type: 'baud', baud: Number(baudSelect.value) })
})
document.getElementById('clear').addEventListener('click', () => {
  output.textContent = ''; partial = ''; pendingText = ''; outputLength = 0
})
document.getElementById('openPlotter').addEventListener('click', () => {
  vscode.postMessage({ type: 'openPlotter' })
})
function send() {
  const input = document.getElementById('sendText')
  const ending = document.getElementById('lineEnding').value
    .replace('\\\\r', '\\r').replace('\\\\n', '\\n')
  vscode.postMessage({ type: 'send', text: input.value + ending })
  input.value = ''
  input.focus()
}
document.getElementById('send').addEventListener('click', send)
document.getElementById('sendText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) send()
})
window.addEventListener('message', (event) => {
  const msg = event.data
  if (msg.type === 'data') appendText(msg.text)
  else if (msg.type === 'status') {
    connected = msg.connected
    status.textContent = msg.text
    connectBtn.textContent = connected ? window.__browserIdeConfig.disconnect : window.__browserIdeConfig.connect
    baudSelect.disabled = connected
    if (msg.baud) baudSelect.value = String(msg.baud)
  }
})
vscode.postMessage({ type: 'ready' })

export {}
