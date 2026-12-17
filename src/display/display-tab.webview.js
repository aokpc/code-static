// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__browserIdeConfig へ渡す。
const vscode = acquireVsCodeApi()
const canvas = document.getElementById('display')
// canvas はタブ内接矩形へ CSS で拡縮表示するだけ。左下の
// 拡大/縮小/フィットは表示倍率ではなく仮想ディスプレイの
// 解像度そのものを変える（ホストへ依頼し、設定へ書き戻される）:
// - 拡大/縮小: 比率維持で 10/9 倍 / 9/10 倍
// - フィット: 高さを基準に 幅 = 高さ ×（タブ表示領域の幅/高さ）
// 入力座標変換は canvas の実表示矩形（getBoundingClientRect）
// 基準のため、解像度によらず論理座標へ正しく写る
const resolutionLevel = document.getElementById('resolution-level')
const resolutionOutButton = document.getElementById('resolution-out')
const resolutionInButton = document.getElementById('resolution-in')
const resolutionFitButton = document.getElementById('resolution-fit')
// 解像度上下限（ホスト側 resolution.js / 設定の minimum・maximum と同値）
const MIN_WIDTH = 320
const MAX_WIDTH = 3840
const MIN_HEIGHT = 240
const MAX_HEIGHT = 2160
const applyFitDisplay = () => {
  const vw = document.documentElement.clientWidth
  const vh = document.documentElement.clientHeight
  const fit = Math.min(vw / canvas.width, vh / canvas.height)
  canvas.style.width = (canvas.width * fit) + 'px'
  canvas.style.height = (canvas.height * fit) + 'px'
  resolutionLevel.textContent = canvas.width + '×' + canvas.height
  // 比率維持の拡大/縮小はどちらか一方でも限界なら無変更になる
  resolutionOutButton.disabled =
    canvas.width <= MIN_WIDTH || canvas.height <= MIN_HEIGHT
  resolutionInButton.disabled =
    canvas.width >= MAX_WIDTH || canvas.height >= MAX_HEIGHT
  const fitWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH,
    Math.round(canvas.height * vw / vh)))
  resolutionFitButton.disabled = fitWidth === canvas.width
}
const requestResolution = (action) => {
  vscode.postMessage({
    type: 'resolution',
    action,
    tabWidth: document.documentElement.clientWidth,
    tabHeight: document.documentElement.clientHeight
  })
  canvas.focus()
}
resolutionOutButton.addEventListener('click', () =>
  requestResolution('zoom-out'))
resolutionInButton.addEventListener('click', () =>
  requestResolution('zoom-in'))
resolutionFitButton.addEventListener('click', () =>
  requestResolution('fit'))
// タブサイズ変更・解像度変更（canvas 実寸変更）へ追従する
new ResizeObserver(() => applyFitDisplay())
  .observe(document.documentElement)
new MutationObserver(() => applyFitDisplay())
  .observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] })
applyFitDisplay()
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
      img.onload = () => {
        if (canvas.width !== img.naturalWidth ||
            canvas.height !== img.naturalHeight) {
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
        }
        canvas.getContext('2d').drawImage(img, 0, 0)
      }
      img.src = msg.dataUrl
    }
  })
  vscode.postMessage({ type: 'ready-fallback' })
}
canvas.focus()

export {}
