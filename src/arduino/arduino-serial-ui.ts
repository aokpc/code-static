// シリアルモニタ／シリアルプロッタのWebview HTMLと、プロッタ用
// 数値パーサ（Arduino IDE 2.xのシリアルプロッタ仕様に準拠）。
//
// プロッタ入力形式:
// - 1行に1サンプル。複数系列は空白・タブ・カンマ・セミコロン区切り
//   （例: "1.5 2.5" / "1.5,2.5"）
// - ラベル付きは `ラベル:値`（例: "temp:25.3 hum:60"）。ラベルが
//   凡例の系列名になる。ラベル無しは系列1, 2, …と自動命名
// - 数値でないトークンは無視する。数値が1つも無い行はサンプルにしない

import { currentLocale, t } from '../i18n'

export interface PlotPoint {
  label: string
  value: number
}

export function parsePlotLine(line: string): PlotPoint[] {
  const points: PlotPoint[] = []
  let autoIndex = 1
  for (const token of line.split(/[\s,;]+/)) {
    if (token === '') continue
    const labeled = token.match(/^([^:=\s]+)[:=](.+)$/)
    const rawValue = labeled ? labeled[2] : token
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue
    points.push({
      label: labeled ? labeled[1] : t('arduino.series', { index: autoIndex }),
      value
    })
    autoIndex++
  }
  return points
}

const SHARED_STYLE = `
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
    background: var(--vscode-editor-background); margin: 0; padding: 8px;
    display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  button, select, input[type="text"] {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px;
    padding: 3px 10px; font-size: 12px; }
  select, input[type="text"] {
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border-color: var(--vscode-input-border, transparent); }
  button:disabled { opacity: 0.5; }
  label { font-size: 12px; display: inline-flex; gap: 3px; align-items: center; }
  #status { font-size: 12px; opacity: 0.85; }
  .spacer { flex: 1; }
`

export function serialMonitorHtml(supported: boolean): string {
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>${SHARED_STYLE}
  #output { flex: 1; overflow: auto; white-space: pre-wrap; word-break: break-all;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
    border: 1px solid var(--vscode-panel-border, #444); padding: 6px; margin: 0; }
  #sendText { flex: 1; min-width: 120px; }
</style></head><body>
<div class="row">
  <button id="connect">${supported ? t('arduino.connect') : t('arduino.connectUnsupported')}</button>
  <select id="baud">
    <option>300</option><option>1200</option><option>2400</option>
    <option>4800</option><option>9600</option><option>19200</option>
    <option>38400</option><option>57600</option><option>74880</option>
    <option>115200</option><option>230400</option><option>250000</option>
    <option>500000</option><option>1000000</option><option>2000000</option>
  </select>
  <span id="status">${t('arduino.notConnected')}</span>
  <span class="spacer"></span>
  <label><input type="checkbox" id="autoscroll" checked>${t('arduino.autoscroll')}</label>
  <label><input type="checkbox" id="timestamp">${t('arduino.timestamp')}</label>
  <button id="clear">${t('arduino.clear')}</button>
  <button id="openPlotter">${t('arduino.serialPlotter')}</button>
</div>
<pre id="output"></pre>
<div class="row">
  <input type="text" id="sendText" placeholder="${t('arduino.sendPlaceholder')}">
  <select id="lineEnding">
    <option value="">${t('arduino.noLineEnding')}</option>
    <option value="\\n" selected>LF</option>
    <option value="\\r">CR</option>
    <option value="\\r\\n">CR+LF</option>
  </select>
  <button id="send">${t('collab.send')}</button>
</div>
<script>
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
    connectBtn.textContent = connected ? ${JSON.stringify(t('arduino.disconnect'))} : ${JSON.stringify(t('arduino.connect'))}
    baudSelect.disabled = connected
    if (msg.baud) baudSelect.value = String(msg.baud)
  }
})
vscode.postMessage({ type: 'ready' })
</script></body></html>`
}

export function serialPlotterHtml(supported: boolean): string {
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>${SHARED_STYLE}
  #wrap { flex: 1; position: relative; min-height: 120px; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; }
  .swatch { display: inline-block; width: 10px; height: 10px; margin-right: 4px; }
</style></head><body>
<div class="row">
  <button id="connect">${supported ? t('arduino.connect') : t('arduino.connectUnsupported')}</button>
  <select id="baud">
    <option>9600</option><option>19200</option><option>38400</option>
    <option>57600</option><option>115200</option><option>230400</option>
    <option>250000</option><option>500000</option><option>1000000</option>
  </select>
  <span id="status">${t('arduino.notConnected')}</span>
  <span class="spacer"></span>
  <label><input type="checkbox" id="pause">${t('arduino.pause')}</label>
  <button id="clear">${t('arduino.clear')}</button>
  <button id="openMonitor">${t('arduino.serialMonitor')}</button>
</div>
<div id="legend"></div>
<div id="wrap"><canvas id="plot"></canvas></div>
<script>
const vscode = acquireVsCodeApi()
const status = document.getElementById('status')
const connectBtn = document.getElementById('connect')
const baudSelect = document.getElementById('baud')
baudSelect.value = '9600'
let connected = false
const MAX_POINTS = 500
const COLORS = ['#4ec9b0','#dcdcaa','#c586c0','#9cdcfe','#ce9178','#b5cea8','#f44747','#569cd6','#d7ba7d','#6a9955']
const series = new Map() // label -> {color, values: (number|null)[]}
let sampleCount = 0
function ensureSeries(label) {
  if (!series.has(label)) {
    series.set(label, {
      color: COLORS[series.size % COLORS.length],
      values: new Array(Math.min(sampleCount, MAX_POINTS)).fill(null)
    })
    renderLegend()
  }
  return series.get(label)
}
function renderLegend() {
  const legend = document.getElementById('legend')
  legend.innerHTML = ''
  for (const [label, s] of series) {
    const span = document.createElement('span')
    const sw = document.createElement('span')
    sw.className = 'swatch'; sw.style.background = s.color
    span.appendChild(sw)
    span.appendChild(document.createTextNode(label))
    legend.appendChild(span)
  }
}
function addSample(points) {
  if (document.getElementById('pause').checked) return
  const seen = new Set()
  for (const p of points) {
    ensureSeries(p.label).values.push(p.value)
    seen.add(p.label)
  }
  for (const [label, s] of series) {
    if (!seen.has(label)) s.values.push(null)
    if (s.values.length > MAX_POINTS) s.values.splice(0, s.values.length - MAX_POINTS)
  }
  sampleCount++
  scheduleDraw()
}
let drawScheduled = false
function scheduleDraw() {
  if (drawScheduled) return
  drawScheduled = true
  requestAnimationFrame(() => {
    drawScheduled = false
    draw()
  })
}
function draw() {
  const canvas = document.getElementById('plot')
  const wrap = document.getElementById('wrap')
  const dpr = window.devicePixelRatio || 1
  const w = wrap.clientWidth, h = wrap.clientHeight
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr; canvas.height = h * dpr
  }
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, h)
  let min = Infinity, max = -Infinity, len = 0
  for (const s of series.values()) {
    len = Math.max(len, s.values.length)
    for (const v of s.values) {
      if (v == null) continue
      if (v < min) min = v
      if (v > max) max = v
    }
  }
  const padL = 56, padR = 8, padT = 8, padB = 18
  const plotW = Math.max(10, w - padL - padR)
  const plotH = Math.max(10, h - padT - padB)
  ctx.strokeStyle = 'rgba(128,128,128,0.4)'
  ctx.fillStyle = 'rgba(160,160,160,0.9)'
  ctx.font = '11px sans-serif'
  if (!Number.isFinite(min)) {
    ctx.fillText(${JSON.stringify(t('arduino.plotWaiting'))}, padL, padT + 16)
    return
  }
  if (min === max) { min -= 1; max += 1 }
  const margin = (max - min) * 0.05
  min -= margin; max += margin
  // グリッドとY軸ラベル（自動スケール）
  for (let i = 0; i <= 4; i++) {
    const v = min + (max - min) * i / 4
    const y = padT + plotH - plotH * i / 4
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke()
    ctx.fillText(String(Math.round(v * 100) / 100), 4, y + 4)
  }
  // 右端を最新サンプルとしてスクロール表示
  const xAt = (i) => padL + plotW - plotW * (len - 1 - i) / (MAX_POINTS - 1)
  const yAt = (v) => padT + plotH - plotH * (v - min) / (max - min)
  for (const s of series.values()) {
    ctx.strokeStyle = s.color
    ctx.lineWidth = 1.5
    ctx.beginPath()
    let pen = false
    s.values.forEach((v, i) => {
      if (v == null) { pen = false; return }
      const x = xAt(i), y = yAt(v)
      if (!pen) { ctx.moveTo(x, y); pen = true } else ctx.lineTo(x, y)
    })
    ctx.stroke()
  }
}
new ResizeObserver(scheduleDraw).observe(document.getElementById('wrap'))
connectBtn.addEventListener('click', () => {
  vscode.postMessage({ type: connected ? 'disconnect' : 'connect', baud: Number(baudSelect.value) })
})
document.getElementById('clear').addEventListener('click', () => {
  series.clear(); sampleCount = 0; renderLegend(); draw()
})
document.getElementById('openMonitor').addEventListener('click', () => {
  vscode.postMessage({ type: 'openMonitor' })
})
window.addEventListener('message', (event) => {
  const msg = event.data
  if (msg.type === 'sample') addSample(msg.points)
  else if (msg.type === 'status') {
    connected = msg.connected
    status.textContent = msg.text
    connectBtn.textContent = connected ? ${JSON.stringify(t('arduino.disconnect'))} : ${JSON.stringify(t('arduino.connect'))}
    baudSelect.disabled = connected
    if (msg.baud) baudSelect.value = String(msg.baud)
  }
})
draw()
vscode.postMessage({ type: 'ready' })
</script></body></html>`
}
