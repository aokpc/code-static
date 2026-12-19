// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__codeStaticConfig へ渡す。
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
    ctx.fillText(window.__codeStaticConfig.plotWaiting, padL, padT + 16)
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
    connectBtn.textContent = connected ? window.__codeStaticConfig.disconnect : window.__codeStaticConfig.connect
    baudSelect.disabled = connected
    if (msg.baud) baudSelect.value = String(msg.baud)
  }
})
draw()
vscode.postMessage({ type: 'ready' })

export {}
