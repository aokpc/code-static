// 表示タブ（移行第5段階）: Wayland コンポジタ＋XWayland シムを
// VSCode エディタタブ（WebviewPanel）として組み込む。
//
// ライフサイクル（2026-12-16 ユーザー決定、
// docs/async-vfs-migration.md 第5段階節）:
// - タブは常駐させない。クライアント接続だけでは開かず、
//   ウィンドウ生成（xdg_toplevel/popup の map・初回 commit、
//   XWayland のトップレベル MapWindow）を検知して開く。
//   全プロセス・全ウィンドウ共有の単一タブ。
// - タブを閉じても接続・プロセスは止めず、close 要求も送らない。
//   コンポジタのレンダリングだけ止める（commit は damage 蓄積のみ・
//   バッファ即 release、frame callback 即時完了、入力は送らず
//   フォーカス leave、wl_output enter/leave 維持）。
// - 閉じている間の既存ウィンドウ commit では開き直さない。
//   新規 window で再立ち上げし、既存ウィンドウも再描画する。
//   ウィンドウが無くなってもタブは自動で閉じない。
//
// 描画経路: コンポジタはメインスレッドで動き、Webview 内 canvas へ
// 直接描く。monaco-vscode の Webview は同一オリジン iframe
// （sandbox allow-same-origin）のため、Webview スクリプトが
// top のホスト口（window.__browserIdeDisplayHost）へ canvas を
// 渡せる。渡せない環境（上流変更等）では postMessage 経由の
// フレーム転送（dataURL・10fps）＋入力転送へフォールバックする。
// vscode Webview の postMessage は JSON 直列化のためバイナリは
// 送れない（実測）ことが、この二経路の理由。
//
// 入力競合の扱い: canvas フォーカス中はキー・マウスを全てゲストへ
// 配送し、VSCode キーバインドは効かない（Webview iframe が
// フォーカスを持つため workbench へ届かない）。タブを閉じる等の
// VSCode 操作はタブバーのクリックか、エディタ/ターミナルを
// クリックしてフォーカスを移してから行う。ブラウザ自体の
// ショートカット（Ctrl+W 等）はブラウザ側が優先する場合がある。
import * as vscode from 'vscode'
import { currentLocale, t } from '../i18n'
import type { Compositor, DisplaySurface } from '../avfs/display/compositor.js'
import type {
  SabChannel,
  SabRingReader as SabRingReaderType
} from '../avfs/display/transport.js'
import type { XConnection, XWaylandShim } from '../avfs/display/xwayland-shim.js'
import type { X11Channel } from '../avfs/display/x11-bridge.js'
import type { TkinterMode } from '../avfs/display/tkinter-mode.js'
import type { PySide6Mode } from '../avfs/display/pyside6-mode.js'
import type { QtWorkerDisplay } from '../avfs/display/qt-display-bridge.js'

export const DISPLAY_WIDTH = 640
export const DISPLAY_HEIGHT = 400
export const DISPLAY_MIN_WIDTH = 320
export const DISPLAY_MAX_WIDTH = 3840
export const DISPLAY_MIN_HEIGHT = 240
export const DISPLAY_MAX_HEIGHT = 2160
export const WAYLAND_SOCKET_PATH = '/run/user/1000/wayland-0'
export const X11_SOCKET_PATH = '/tmp/.X11-unix/X0'

type TransportModule = typeof import('../avfs/display/transport.js')
type CompositorModule = typeof import('../avfs/display/compositor.js')

export interface DisplayAttachment {
  /** ProcessManager spec.display へ渡す値 */
  display: {
    channel: SabChannel
    buffers: Array<{ handle: number; sab: SharedArrayBuffer }>
    xChannel?: SabChannel
    port?: MessagePort
    /** 本家 tkinter（native）用。python のみ */
    tkinter?: TkinterMode
    x11Channels?: X11Channel[]
    /** 本家 PySide6（native）用。python のみ */
    pyside6?: PySide6Mode
    qtDisplay?: QtWorkerDisplay
  }
  /** ゲスト環境変数へ足す値 */
  env: Record<string, string>
  dispose: () => void
}

let enabled = true
// tkinter 実装切替（設定 browser-ide.runtime.python.tkinter）。
// native は本家 Tcl/Tk（資産遅延取得・worker 破棄）で既定
let tkinterMode: TkinterMode = 'native'

export function setTkinterMode(value: string): void {
  tkinterMode = value === 'shim' ? 'shim' : 'native'
}

export function getTkinterMode(): TkinterMode {
  return tkinterMode
}
// PySide6 実装切替（設定 browser-ide.runtime.python.pyside6）。
// native は本家 Qt（分離配布パッケージを遅延取得・worker 破棄）。
// 既定は disabled（import 時に有効化を促して止める）
let pyside6Mode: PySide6Mode = 'disabled'

export function setPySide6Mode(value: string): void {
  pyside6Mode = value === 'native' || value === 'shim' ? value : 'disabled'
}

export function getPySide6Mode(): PySide6Mode {
  return pyside6Mode
}
// 仮想ディスプレイ解像度（設定 browser-ide.runtime.display.width/height
// で固定。タブサイズには追従せず、表示は CSS で拡縮する）
let displayWidth = DISPLAY_WIDTH
let displayHeight = DISPLAY_HEIGHT
let api: typeof vscode | null = null
let compositor: Compositor | null = null
let compositorPromise: Promise<Compositor> | null = null
let transport: TransportModule | null = null
let compositorModule: CompositorModule | null = null
let shim: XWaylandShim | null = null
let panel: vscode.WebviewPanel | null = null
let fallbackCanvas: HTMLCanvasElement | null = null
let fallbackTimer: ReturnType<typeof setInterval> | null = null
let attachmentCount = 0

export function setDisplayEnabled(value: boolean): void {
  enabled = value
}

export function displayEnabled(): boolean {
  return enabled
}

export function displayResolution(): { width: number; height: number } {
  return { width: displayWidth, height: displayHeight }
}

/**
 * 解像度を設定する。コンポジタ生成前は生成時の寸法になり、生成後は
 * 即時反映する（wl_output mode 再通知・X ルート追従・canvas 実寸変更）。
 * 実行中 Java GUI のルート寸法は起動時固定のため次回起動から効く。
 */
export function setDisplayResolution(width: number, height: number): void {
  const clamp = (v: number, min: number, max: number, fallback: number) =>
    Number.isFinite(v)
      ? Math.min(max, Math.max(min, Math.round(v)))
      : fallback
  displayWidth = clamp(width, DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH,
    DISPLAY_WIDTH)
  displayHeight = clamp(height, DISPLAY_MIN_HEIGHT, DISPLAY_MAX_HEIGHT,
    DISPLAY_HEIGHT)
  compositor?.resize(displayWidth, displayHeight)
  if (fallbackCanvas != null) {
    fallbackCanvas.width = displayWidth
    fallbackCanvas.height = displayHeight
  }
}

/**
 * Java GUI（第6段階）用にコンポジタを用意する。表示設定が無効なら
 * null。タブはここでは開かず、ウィンドウ生成検知
 * （XWayland MapWindow / copy surface 生成）で開く。
 */
export async function ensureDisplayCompositor(): Promise<Compositor | null> {
  if (!enabled) return null
  if (typeof SharedArrayBuffer === 'undefined' || !crossOriginIsolated) {
    return null
  }
  return ensureCompositor()
}

function displayEnv(): Record<string, string> {
  return {
    DISPLAY: ':0',
    WAYLAND_DISPLAY: WAYLAND_SOCKET_PATH,
    XDG_RUNTIME_DIR: '/run/user/1000'
  }
}

async function ensureCompositor(): Promise<Compositor> {
  compositorPromise ??= (async () => {
    // 表示基盤は初回使用時に動的 import する（コード分割）。
    // XWayland シムは ELF の X 接続時に別途読み込む。
    const [compMod, transMod] = await Promise.all([
      import('../avfs/display/compositor.js'),
      import('../avfs/display/transport.js')
    ])
    compositorModule = compMod
    transport = transMod
    const comp = new compMod.Compositor({
      width: displayWidth,
      height: displayHeight
    })
    comp.onWindowMapped = (surface) => {
      if (!enabled) return
      openDisplayPanel()
      comp.raiseSurface(surface)
    }
    // タブが開くまではレンダリングしない（接続だけでは開かない）
    comp.setRenderingEnabled(false)
    compositor = comp
    return comp
  })().catch((e) => {
    compositorPromise = null
    throw e
  })
  return compositorPromise
}

async function ensureShim(comp: Compositor): Promise<XWaylandShim> {
  if (shim == null) {
    const mod = await import('../avfs/display/xwayland-shim.js')
    shim = new mod.XWaylandShim(comp)
  }
  return shim
}

/**
 * Java GUI（Worker化）用に X プロトコル中継ポートを発行する。
 * Worker 内バックエンドのバイト列を既存 XWayland シムへ接続する。
 * dispose でシム接続を閉じ全 surface を破棄する（kill 時）。
 */
export async function attachJavaDisplay(): Promise<DisplayAttachment | null> {
  if (!enabled) return null
  if (typeof SharedArrayBuffer === 'undefined' || !crossOriginIsolated) {
    return null
  }
  const comp = await ensureCompositor()
  const xShim = await ensureShim(comp)
  const { attachJavaDisplayPort } = await import(
    '../avfs/display/java-xwayland-backend.js'
  )
  const channel = new MessageChannel()
  const attached = attachJavaDisplayPort(channel.port1, comp, { shim: xShim })
  let disposed = false
  return {
    display: {
      channel: null as unknown as SabChannel,
      buffers: [],
      port: channel.port2
    },
    env: displayEnv(),
    dispose: () => {
      if (disposed) return
      disposed = true
      try {
        attached.close()
      } catch {
        // 無視
      }
      channel.port1.close()
    }
  }
}

/**
 * プロセスへ表示チャネルを発行する。設定
 * browser-ide.runtime.display.enabled が有効で、実行系が
 * python / wasi / elf の場合のみ。無効・対象外は null
 * （表示なしでプロセス継続。wl_display_connect は NULL 等の
 * 既存挙動になる）。
 */
export async function attachDisplay(
  runtime: string
): Promise<DisplayAttachment | null> {
  if (!enabled) return null
  if (runtime !== 'python' && runtime !== 'wasi' && runtime !== 'elf') {
    return null
  }
  if (typeof SharedArrayBuffer === 'undefined' || !crossOriginIsolated) {
    return null
  }
  const comp = await ensureCompositor()
  const trans = transport as TransportModule
  const disposers: Array<() => void> = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    attachmentCount--
    for (const fn of disposers.reverse()) {
      try {
        fn()
      } catch {
        // 無視
      }
    }
  }
  attachmentCount++
  try {
    if (runtime === 'python') {
      // Python ブリッジは単一 pool SAB を全ウィンドウで切り分ける。
      // ダブルバッファのため 1 ウィンドウで寸法×8 バイト要る。
      // 640×400 で約2MB、1920×1080 で約16MB。拡大リサイズ時の
      // 新旧バッファ併存も見て 64MB 確保する（未使用ページは
      // 実メモリを消費しない）。
      const poolSab = new SharedArrayBuffer(64 * 1024 * 1024)
      const buffers = [{ handle: 1, sab: poolSab }]
      const channel = trans.createSabChannel({ buffers })
      const attached = trans.attachSabChannel(comp, channel)
      disposers.push(() => attached.close())
      // 本家 tkinter（native）は X11 SAB チャネルプールを spawn 前に
      // 配布する（connect() は Worker が C でブロック中に走るため）。
      // pump が既存 XWayland シムへ中継する
      let x11Channels: X11Channel[] | undefined
      if (tkinterMode === 'native') {
        const xShim = await ensureShim(comp)
        const [{ createX11Channels }, { attachX11Pump }] =
          await Promise.all([
            import('../avfs/display/x11-bridge.js'),
            import('../avfs/display/x11-pump.js')
          ])
        x11Channels = createX11Channels(4)
        const pump = attachX11Pump(xShim, x11Channels)
        disposers.push(() => pump.close())
      }
      // 本家 PySide6（native）は Qt プラグイン用に別 SAB チャネル
      // （Wayland ワイヤ + pool 64MB）を spawn 前に配布する。
      // プラグイン内 C++ が Worker ブロック中に直接話すため
      let qtDisplay: QtWorkerDisplay | undefined
      if (pyside6Mode === 'native') {
        const { createQtDisplay } = await import(
          '../avfs/display/qt-display-bridge.js'
        )
        const qt = createQtDisplay(comp, trans)
        qtDisplay = qt.spec.workerDisplay
        disposers.push(() => qt.close())
      }
      return {
        display: {
          channel, buffers, tkinter: tkinterMode, x11Channels,
          pyside6: pyside6Mode, qtDisplay
        },
        env: {
          ...displayEnv(),
          AVFS_TKINTER: tkinterMode,
          AVFS_PYSIDE6: pyside6Mode
        },
        dispose
      }
    }
    if (runtime === 'wasi') {
      // C/WASI スタブは arena から wl_shm pool を切り出す
      const arenas = trans.createDisplayArenaSet([
        16 * 1024 * 1024,
        16 * 1024 * 1024
      ])
      const channel = trans.createSabChannel({ arenas })
      const attached = trans.attachSabChannel(comp, channel)
      disposers.push(() => attached.close())
      return {
        display: { channel, buffers: [] },
        env: displayEnv(),
        dispose
      }
    }
    // elf: Wayland + X11 の2チャネルと memfd 登録用ポート
    const channel = trans.createSabChannel({ buffers: [] })
    const xChannel = trans.createSabChannel({
      buffers: [],
      serverBuffers: []
    })
    const attached = trans.attachSabChannel(comp, channel)
    disposers.push(() => attached.close())
    const xShim = await ensureShim(comp)
    const xWriter = new trans.SabRingWriter(xChannel.s2c)
    const xSender = trans.createRingSender(xWriter)
    const xConn: XConnection = xShim.connect((bytes) => xSender.send(bytes))
    const xReader: SabRingReaderType = new trans.SabRingReader(xChannel.c2s)
    let xClosed = false
    void (async () => {
      while (!xClosed) {
        await xReader.waitReadable()
        const chunk = xReader.readAvailable()
        if (chunk.length > 0) xConn.receive(chunk)
        if (xReader.closed && xReader.available === 0) break
      }
      xConn.close()
    })()
    disposers.push(() => {
      xClosed = true
      xWriter.close()
      xConn.close()
    })
    const portChannel = new MessageChannel()
    portChannel.port1.addEventListener('message', (event) => {
      const msg = event.data as {
        type?: string
        kind?: string
        handle?: number
        sab?: SharedArrayBuffer
        ackSab?: SharedArrayBuffer
        seq?: number
      }
      if (msg.type !== 'register-buffer' || msg.sab == null) return
      const view = new Uint8Array(msg.sab)
      if (msg.kind === 'x') xConn.registerBuffer(msg.handle ?? 0, view)
      else attached.connection.registerBuffer(msg.handle ?? 0, view)
      if (msg.ackSab != null && msg.seq != null) {
        const ack = new Int32Array(msg.ackSab)
        Atomics.store(ack, 0, msg.seq)
        Atomics.notify(ack, 0)
      }
    })
    portChannel.port1.start()
    disposers.push(() => portChannel.port1.close())
    return {
      display: { channel, buffers: [], xChannel, port: portChannel.port2 },
      env: displayEnv(),
      dispose
    }
  } catch (e) {
    dispose()
    throw e
  }
}

// --- タブ（WebviewPanel） ---

interface DisplayPanelMessage {
  type?: string
  kind?: string
  x?: number
  y?: number
  button?: number
  pressed?: boolean
  code?: string
  deltaY?: number
  id?: number
}

function displayPanelHtml(): string {
  return `<!DOCTYPE html>
<html lang="${currentLocale()}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<style>
  html, body { margin: 0; height: 100%; background: #202830; }
  body { overflow: auto; }
  /* フィット（倍率1）では canvas の CSS 寸法をタブ内接矩形に
     一致させ、拡大時は stage ごと広がってスクロールで全域へ届く */
  #stage { min-width: 100%; min-height: 100%;
    width: max-content; height: max-content;
    display: grid; place-items: center; }
  canvas { outline: none; background: #202830; }
  #zoom-controls { position: fixed; left: 8px; bottom: 8px; z-index: 1;
    display: flex; align-items: center; gap: 2px;
    background: rgba(32, 40, 48, 0.85); border: 1px solid #4a5560;
    border-radius: 6px; padding: 2px;
    font: 12px system-ui, sans-serif; color: #d6dde5;
    user-select: none; }
  #zoom-controls button { appearance: none; border: 0; border-radius: 4px;
    background: transparent; color: inherit; cursor: pointer;
    min-width: 26px; height: 24px; padding: 0 6px;
    font: inherit; line-height: 1; }
  #zoom-controls button:hover:not(:disabled) { background: #3a4652; }
  #zoom-controls button:disabled { opacity: 0.4; cursor: default; }
  #zoom-level { min-width: 44px; text-align: center;
    font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<div id="stage">
<canvas id="display" width="${displayWidth}" height="${displayHeight}" tabindex="0"></canvas>
</div>
<div id="zoom-controls">
  <button id="zoom-out" type="button"
    title="${t('display.zoomOut')}"
    aria-label="${t('display.zoomOut')}">−</button>
  <span id="zoom-level" role="status"
    aria-label="${t('display.zoomLevel')}">100%</span>
  <button id="zoom-in" type="button"
    title="${t('display.zoomIn')}"
    aria-label="${t('display.zoomIn')}">＋</button>
  <button id="zoom-fit" type="button"
    title="${t('display.zoomFit')}"
    aria-label="${t('display.zoomFit')}">${t('display.zoomFit').split('（')[0].split(' (')[0]}</button>
</div>
<script>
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
</script>
</body>
</html>`
}

function stopFallback(): void {
  if (fallbackTimer != null) clearInterval(fallbackTimer)
  fallbackTimer = null
  fallbackCanvas = null
}

function startFallback(): void {
  if (compositor == null || panel == null) return
  fallbackCanvas = document.createElement('canvas')
  fallbackCanvas.width = displayWidth
  fallbackCanvas.height = displayHeight
  compositor.attachCanvas(fallbackCanvas)
  compositor.setRenderingEnabled(true)
  const sendFrame = (): void => {
    if (panel == null || fallbackCanvas == null) return
    void panel.webview.postMessage({
      type: 'frame',
      dataUrl: fallbackCanvas.toDataURL('image/png')
    })
  }
  sendFrame()
  fallbackTimer = setInterval(sendFrame, 100)
}

function handlePanelMessage(msg: DisplayPanelMessage): void {
  if (compositor == null) return
  if (msg.type === 'ready-fallback') {
    startFallback()
    return
  }
  if (msg.type !== 'input') return
  const comp = compositor
  switch (msg.kind) {
    case 'motion':
      comp.pointerMotion(msg.x ?? 0, msg.y ?? 0)
      break
    case 'button':
      comp.pointerButton([0x110, 0x112, 0x111][msg.button ?? 0] ?? 0x110,
        msg.pressed === true)
      break
    case 'axis':
      comp.pointerAxis(0, msg.deltaY ?? 0)
      break
    case 'leave':
      comp.pointerLeave()
      break
    case 'key': {
      const code = compositorModule?.EVDEV_KEYS[msg.code ?? '']
      if (code != null) comp.key(code, msg.pressed === true)
      break
    }
  }
}

/** 表示タブを開く（既に開いていれば前面化する単一タブ）。 */
export function openDisplayPanel(): void {
  if (api == null) return
  if (panel != null) {
    panel.reveal(api.ViewColumn.Beside)
    return
  }
  void ensureCompositor().then(() => {
    if (api == null || panel != null) return
    const created = api.window.createWebviewPanel(
      'browser-ide.display',
      t('display.tabTitle'),
      api.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    )
    panel = created
    // 初期メッセージ（ready-fallback）を取りこぼさないよう
    // HTML 設定より前に受信登録する
    created.webview.onDidReceiveMessage(handlePanelMessage)
    created.webview.html = displayPanelHtml()
    created.onDidDispose(() => {
      if (panel === created) panel = null
      stopFallback()
      // タブ閉鎖: レンダリングだけ止める。接続・プロセスは継続し、
      // close 要求は送らない。新規 window で再立ち上げする
      compositor?.detachCanvas()
      compositor?.setRenderingEnabled(false)
    })
  })
}

/** 表示タブを閉じる（検証用。ユーザー操作の閉鎖と同等）。 */
export function closeDisplayPanel(): void {
  panel?.dispose()
}

/** 内蔵拡張から登録する（コマンド＋Webview 連携口）。 */
export function registerDisplay(
  vscodeApi: typeof vscode
): vscode.Disposable[] {
  api = vscodeApi
  const host = {
    attach(canvas: HTMLCanvasElement): boolean {
      if (compositor == null) return false
      compositor.attachCanvas(canvas)
      compositor.setRenderingEnabled(true)
      return true
    }
  }
  ;(window as unknown as Record<string, unknown>).__browserIdeDisplayHost =
    host
  return [
    vscodeApi.commands.registerCommand('browser-ide.display.open', () => {
      openDisplayPanel()
    })
  ]
}

/** 検証・デバッグ用状態。 */
export function displayState(): {
  enabled: boolean
  width: number
  height: number
  panelOpen: boolean
  renderingEnabled: boolean
  attachments: number
  surfaces: Array<{
    title: string
    role: string | null
    mapped: boolean
    x: number
    y: number
    width: number
    height: number
  }>
} {
  return {
    enabled,
    width: compositor?.width ?? displayWidth,
    height: compositor?.height ?? displayHeight,
    panelOpen: panel != null,
    renderingEnabled: compositor?.renderingEnabled ?? false,
    attachments: attachmentCount,
    surfaces: (compositor?.surfaces ?? [])
      .filter((s: DisplaySurface) => !s.destroyed)
      .map((s) => ({
        title: s.title,
        role: s.role,
        mapped: s.mapped,
        x: s.x,
        y: s.y,
        width: s.width,
        height: s.height
      }))
  }
}

/** 検証用: コンポジタ canvas のピクセルを読む。 */
export function displaySamplePixel(
  x: number,
  y: number
): number[] | null {
  const ctx = compositor?.ctx
  if (ctx == null) return null
  return [...ctx.getImageData(x, y, 1, 1).data]
}
