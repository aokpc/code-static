// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__browserIdeConfig へ渡す。
const vscode = acquireVsCodeApi()
const canvas = document.getElementById('display')
// 表示倍率。1 = フィット（タブの大きさに一致する内接表示）。
// 拡大は 10/9 倍、縮小は 9/10 倍ずつ。入力座標変換は
// canvas の実表示矩形（getBoundingClientRect）基準のため、
// 倍率によらず論理座標へ正しく写る
const ZOOM_MIN = 0.1
const ZOOM_MAX = 10
let zoom = 1
const zoomLevel = document.getElementById('zoom-level')
const zoomOutButton = document.getElementById('zoom-out')
const zoomInButton = document.getElementById('zoom-in')
const applyZoom = (keepCenter) => {
  const vw = document.documentElement.clientWidth
  const vh = document.documentElement.clientHeight
  const fit = Math.min(vw / canvas.width, vh / canvas.height)
  // ズーム前後でビューポート中心の論理位置を保つ
  let cx = 0.5
  let cy = 0.5
  if (keepCenter) {
    const rect = canvas.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      cx = (vw / 2 - rect.left) / rect.width
      cy = (vh / 2 - rect.top) / rect.height
    }
  }
  canvas.style.width = (canvas.width * fit * zoom) + 'px'
  canvas.style.height = (canvas.height * fit * zoom) + 'px'
  zoomLevel.textContent = Math.round(zoom * 100) + '%'
  zoomOutButton.disabled = zoom <= ZOOM_MIN
  zoomInButton.disabled = zoom >= ZOOM_MAX
  if (keepCenter) {
    const rect = canvas.getBoundingClientRect()
    window.scrollTo(
      rect.left + window.scrollX + rect.width * cx - vw / 2,
      rect.top + window.scrollY + rect.height * cy - vh / 2)
  }
}
const setZoom = (next) => {
  zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next))
  applyZoom(true)
  canvas.focus()
}
zoomOutButton.addEventListener('click', () => setZoom(zoom * 9 / 10))
zoomInButton.addEventListener('click', () => setZoom(zoom * 10 / 9))
document.getElementById('zoom-fit').addEventListener('click', () => {
  zoom = 1
  applyZoom(false)
  window.scrollTo(0, 0)
  canvas.focus()
})
// タブサイズ変更・解像度変更（canvas 実寸変更）へ追従する
new ResizeObserver(() => applyZoom(false))
  .observe(document.documentElement)
new MutationObserver(() => applyZoom(false))
  .observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] })
applyZoom(false)
let direct = false
try {
  const host = window.top.__browserIdeDisplayHost
  if (host && host.attach(canvas)) direct = true
} catch (err) { /* フォールバックへ */ }
if (!direct) {
  // フォールバック: 入力を postMessage で送り、フレームを
  // dataURL で受け取る（直接 canvas を渡せない環境用）
  const pos = (event) => {
    const rect = canvas.getBoundingClientRect()
    const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height)
    const ox = rect.left + (rect.width - canvas.width * scale) / 2
    const oy = rect.top + (rect.height - canvas.height * scale) / 2
    return [(event.clientX - ox) / scale, (event.clientY - oy) / scale]
  }
  canvas.addEventListener('mousemove', (e) => {
    const [x, y] = pos(e)
    vscode.postMessage({ type: 'input', kind: 'motion', x, y })
  })
  canvas.addEventListener('mousedown', (e) => {
    canvas.focus()
    const [x, y] = pos(e)
    vscode.postMessage({ type: 'input', kind: 'motion', x, y })
    vscode.postMessage({ type: 'input', kind: 'button', button: e.button, pressed: true })
  })
  canvas.addEventListener('mouseup', (e) => {
    const [x, y] = pos(e)
    vscode.postMessage({ type: 'input', kind: 'motion', x, y })
    vscode.postMessage({ type: 'input', kind: 'button', button: e.button, pressed: false })
  })
  canvas.addEventListener('mouseleave', () =>
    vscode.postMessage({ type: 'input', kind: 'leave' }))
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault()
    vscode.postMessage({ type: 'input', kind: 'axis', deltaY: e.deltaY })
  }, { passive: false })
  canvas.addEventListener('contextmenu', (e) => e.preventDefault())
  canvas.addEventListener('keydown', (e) => {
    e.preventDefault()
    vscode.postMessage({ type: 'input', kind: 'key', code: e.code, pressed: true })
  })
  canvas.addEventListener('keyup', (e) =>
    vscode.postMessage({ type: 'input', kind: 'key', code: e.code, pressed: false }))
  window.addEventListener('message', (event) => {
    const msg = event.data
    if (msg && msg.type === 'frame' && typeof msg.dataUrl === 'string') {
      const img = new Image()
      img.onload = () => canvas.getContext('2d').drawImage(img, 0, 0)
      img.src = msg.dataUrl
    }
  })
  vscode.postMessage({ type: 'ready-fallback' })
}
canvas.focus()

export {}
