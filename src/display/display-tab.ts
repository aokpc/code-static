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
// top のホスト口（window.__codeStaticDisplayHost）へ canvas を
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
import type { PySide6Mode } from '../avfs/display/pyside6-mode.js'
import type { QtWorkerDisplay } from '../avfs/display/qt-display-bridge.js'
import displayTabScript from './display-tab.webview.js?raw'
import {
  DISPLAY_HEIGHT,
  DISPLAY_WIDTH,
  clampDisplayResolution,
  fitDisplayResolution,
  scaleDisplayResolution
} from './resolution.js'

export {
  DISPLAY_HEIGHT,
  DISPLAY_MAX_HEIGHT,
  DISPLAY_MAX_WIDTH,
  DISPLAY_MIN_HEIGHT,
  DISPLAY_MIN_WIDTH,
  DISPLAY_WIDTH
} from './resolution.js'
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
    /** 本家 tkinter 用。python のみ */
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
// tkinter は本家 Tcl/Tk 固定（自前シムは撤去済み。資産遅延取得・
// worker 破棄）。設定は無い
// PySide6 実装切替（設定 code-static.runtime.python.pyside6）。
// native は本家 Qt（分離配布パッケージを遅延取得・worker 破棄）。
// 既定は disabled（import 時に有効化を促して止める）
let pyside6Mode: PySide6Mode = 'disabled'

export function setPySide6Mode(value: string): void {
  pyside6Mode = value === 'native' ? value : 'disabled'
}

export function getPySide6Mode(): PySide6Mode {
  return pyside6Mode
}
// 仮想ディスプレイ解像度（設定 code-static.runtime.display.width/height。
// 表示はタブへ内接表示するだけだが、表示タブ左下の拡大/縮小/フィット
// ボタンは解像度そのものを変えて設定へ書き戻す）
let displayWidth = DISPLAY_WIDTH
let displayHeight = DISPLAY_HEIGHT
let api: typeof vscode | null = null
let compositor: Compositor | null = null
let compositorPromise: Promise<Compositor> | null = null
let transport: TransportModule | null = null
let compositorModule: CompositorModule | null = null
let shim: XWaylandShim | null = null
let panel: vscode.WebviewPanel | null = null
// 表示タブが前面にあるか。非表示（別タブ表示中）は描画を止める
// （2026-12-20 ユーザー選択）。タブ閉鎖時と同じく接続・プロセスは
// 継続し、present のスナップショット取り込み・バッファ release・
// frame callback 即時完了でクライアントを固めない
let panelVisible = false
// スマホ版表示ビューが前面にあるか／canvas 接続済みか
let mobileVisible = false
let mobileAttached = false
let fallbackCanvas: HTMLCanvasElement | null = null
let fallbackTimer: ReturnType<typeof setTimeout> | null = null
let fallbackDirty = false
let fallbackLastDataUrl: string | null = null
let attachmentCount = 0
// スマホ版用: ウィンドウ生成時の通知先（表示ビュー切替）
let windowMappedHandler: (() => void) | null = null
export function setDisplayWindowMappedHandler(
  handler: (() => void) | null
): void {
  windowMappedHandler = handler
}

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
let configResolutionTimer: ReturnType<typeof setTimeout> | null = null

export function setDisplayResolution(width: number, height: number): void {
  if (configResolutionTimer != null) {
    clearTimeout(configResolutionTimer)
    configResolutionTimer = null
  }
  const next = clampDisplayResolution(width, height)
  displayWidth = next.width
  displayHeight = next.height
  compositor?.resize(displayWidth, displayHeight)
  if (fallbackCanvas != null) {
    fallbackCanvas.width = displayWidth
    fallbackCanvas.height = displayHeight
  }
}

/**
 * 設定変更通知からの解像度反映。ボタン操作の書き戻しは幅・高さの
 * 2回の update になるため、片方だけ反映された中間値
 * （例 640×444）で比率が一時的に崩れないよう少し待って
 * 最新値だけを適用する。ボタン側の即時反映が優先される。
 */
export function setDisplayResolutionFromConfig(
  width: number, height: number
): void {
  if (configResolutionTimer != null) clearTimeout(configResolutionTimer)
  configResolutionTimer = setTimeout(() => {
    configResolutionTimer = null
    setDisplayResolution(width, height)
  }, 250)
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
      // スマホ版（WebviewPanel無し）では表示ビューへの切替を通知する
      if (api == null && windowMappedHandler != null) windowMappedHandler()
      else openDisplayPanel()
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
 * code-static.runtime.display.enabled が有効で、実行系が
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
      // 解像度比例（画素×64B、下限16MB・上限64MB）にする:
      // Safari は SAB の未使用分も実メモリを占有しやすく、
      // 一律64MB×2（Qt分）確保がメモリ急増の一因だった。
      // 既定640×400では約16MB。pool 不足時の拡大リサイズは
      // 旧寸法維持で継続する（bridge 側の既存挙動）。
      const poolBytes = Math.min(64 * 1024 * 1024,
        Math.max(16 * 1024 * 1024, displayWidth * displayHeight * 64))
      const poolSab = new SharedArrayBuffer(poolBytes)
      const buffers = [{ handle: 1, sab: poolSab }]
      const channel = trans.createSabChannel({ buffers })
      const attached = trans.attachSabChannel(comp, channel)
      disposers.push(() => attached.close())
      // 本家 tkinter は X11 SAB チャネルプールを spawn 前に
      // 配布する（connect() は Worker が C でブロック中に走るため）。
      // pump が既存 XWayland シムへ中継する
      const xShim = await ensureShim(comp)
      const [{ createX11Channels }, { attachX11Pump }] =
        await Promise.all([
          import('../avfs/display/x11-bridge.js'),
          import('../avfs/display/x11-pump.js')
        ])
      const x11Channels = createX11Channels(4)
      const pump = attachX11Pump(xShim, x11Channels)
      disposers.push(() => pump.close())
      // 本家 PySide6（native）は Qt プラグイン用に別 SAB チャネル
      // （Wayland ワイヤ + pool）を spawn 前に配布する。
      // プラグイン内 C++ が Worker ブロック中に直接話すため
      let qtDisplay: QtWorkerDisplay | undefined
      if (pyside6Mode === 'native') {
        const { createQtDisplay } = await import(
          '../avfs/display/qt-display-bridge.js'
        )
        const qt = createQtDisplay(comp, trans, { poolBytes })
        qtDisplay = qt.spec.workerDisplay
        disposers.push(() => qt.close())
      }
      return {
        display: {
          channel, buffers, x11Channels,
          pyside6: pyside6Mode, qtDisplay
        },
        env: {
          ...displayEnv(),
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
      // c2s 待ちの読みループを起こして参照を解放させる
      xReader.close()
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
  action?: string
  tabWidth?: number
  tabHeight?: number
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
  /* canvas はタブ内接矩形へ CSS で拡縮表示するだけ。解像度自体は
     左下ボタン（拡大/縮小/フィット）で変更する */
  #stage { width: 100%; height: 100%;
    display: grid; place-items: center; }
  canvas { outline: none; background: #202830;
    max-width: 100%; max-height: 100%; }
  #resolution-controls { position: fixed; left: 8px; bottom: 8px; z-index: 1;
    display: flex; align-items: center; gap: 2px;
    background: rgba(32, 40, 48, 0.85); border: 1px solid #4a5560;
    border-radius: 6px; padding: 2px;
    font: 12px system-ui, sans-serif; color: #d6dde5;
    user-select: none; }
  #resolution-controls button { appearance: none; border: 0; border-radius: 4px;
    background: transparent; color: inherit; cursor: pointer;
    min-width: 26px; height: 24px; padding: 0 6px;
    font: inherit; line-height: 1; }
  #resolution-controls button:hover:not(:disabled) { background: #3a4652; }
  #resolution-controls button:disabled { opacity: 0.4; cursor: default; }
  #resolution-level { min-width: 64px; text-align: center;
    font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<div id="stage">
<canvas id="display" width="${displayWidth}" height="${displayHeight}" tabindex="0"></canvas>
</div>
<div id="resolution-controls">
  <button id="resolution-out" type="button"
    title="${t('display.zoomOut')}"
    aria-label="${t('display.zoomOut')}">−</button>
  <span id="resolution-level" role="status"
    aria-label="${t('display.resolution')}">${displayWidth}×${displayHeight}</span>
  <button id="resolution-in" type="button"
    title="${t('display.zoomIn')}"
    aria-label="${t('display.zoomIn')}">＋</button>
  <button id="resolution-fit" type="button"
    title="${t('display.zoomFit')}"
    aria-label="${t('display.zoomFit')}">${t('display.zoomFit').split('（')[0].split(' (')[0]}</button>
</div>
<script type="module">${displayTabScript}</script>
</body>
</html>`
}

function stopFallback(): void {
  if (fallbackTimer != null) clearTimeout(fallbackTimer)
  fallbackTimer = null
  fallbackDirty = false
  fallbackLastDataUrl = null
  fallbackCanvas = null
  if (compositor != null) compositor.onRender = null
}

function startFallback(): void {
  if (compositor == null || panel == null) return
  fallbackCanvas = document.createElement('canvas')
  fallbackCanvas.width = displayWidth
  fallbackCanvas.height = displayHeight
  compositor.attachCanvas(fallbackCanvas)
  compositor.setRenderingEnabled(panelVisible)
  // フレームは描画があった時だけ送る（最大10fpsへ間引き）。
  // 旧実装は無条件に100ms間隔で toDataURL(PNG)＋postMessage して
  // いたため、無操作でもペイントとメモリ churn が続いた
  // （Safari の直接 canvas 接続が使えない環境では常時この経路）。
  const sendFrame = (): void => {
    fallbackTimer = null
    if (!fallbackDirty) return
    // 非表示中は dataURL 化も送信もしない。再表示時の present が
    // onRender 経由で最新フレームを送り直す
    if (!panelVisible) return
    fallbackDirty = false
    if (panel == null || fallbackCanvas == null) return
    const dataUrl = fallbackCanvas.toDataURL('image/png')
    if (dataUrl === fallbackLastDataUrl) return
    fallbackLastDataUrl = dataUrl
    void panel.webview.postMessage({ type: 'frame', dataUrl })
  }
  const scheduleFrame = (): void => {
    fallbackDirty = true
    fallbackTimer ??= setTimeout(sendFrame, 100)
  }
  compositor.onRender = scheduleFrame
  scheduleFrame()
}

/**
 * 表示タブ左下ボタンによる解像度変更。拡大/縮小は比率維持で
 * 10/9 倍 / 9/10 倍、フィットは高さを基準に幅をタブ表示領域の
 * 比率へ合わせる。即時反映し、設定へも書き戻す（設定変更通知で
 * 同値が再適用されるだけ）。
 */
function applyResolutionAction(msg: DisplayPanelMessage): void {
  const current = { width: displayWidth, height: displayHeight }
  let next = current
  if (msg.action === 'zoom-in') {
    next = scaleDisplayResolution(current, 10 / 9)
  } else if (msg.action === 'zoom-out') {
    next = scaleDisplayResolution(current, 9 / 10)
  } else if (msg.action === 'fit') {
    next = fitDisplayResolution(
      current, msg.tabWidth ?? 0, msg.tabHeight ?? 0)
  } else {
    return
  }
  if (next.width === current.width && next.height === current.height) return
  setDisplayResolution(next.width, next.height)
  if (api != null) {
    const config = api.workspace.getConfiguration(
      'code-static.runtime.display')
    const target = api.ConfigurationTarget.Global
    if (next.width !== current.width) {
      void config.update('width', next.width, target)
    }
    if (next.height !== current.height) {
      void config.update('height', next.height, target)
    }
  }
}

function handlePanelMessage(msg: DisplayPanelMessage): void {
  if (msg.type === 'resolution') {
    applyResolutionAction(msg)
    return
  }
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

/**
 * 表示タブの表示/非表示切替。非表示では合成・canvas 描画・
 * フォールバックの dataURL 送信を止める。再表示では
 * setRenderingEnabled(true) が全面再描画＋present するため
 * 最新画面になる。入力フォーカスは無効化時に leave され、
 * 再有効化時に前面 surface へ戻る（コンポジタ側の既存挙動）。
 */
function applyPanelVisibility(visible: boolean): void {
  panelVisible = visible
  if (!visible && fallbackTimer != null) {
    clearTimeout(fallbackTimer)
    fallbackTimer = null
  }
  compositor?.setRenderingEnabled(visible)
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
      'code-static.display',
      t('display.tabTitle'),
      api.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    )
    panel = created
    panelVisible = created.visible
    // 初期メッセージ（ready-fallback）を取りこぼさないよう
    // HTML 設定より前に受信登録する
    created.webview.onDidReceiveMessage(handlePanelMessage)
    created.onDidChangeViewState((e) => {
      if (panel === created) applyPanelVisibility(e.webviewPanel.visible)
    })
    created.webview.html = displayPanelHtml()
    created.onDidDispose(() => {
      if (panel === created) panel = null
      panelVisible = false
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
      compositor.setRenderingEnabled(panelVisible)
      return true
    }
  }
  ;(window as unknown as Record<string, unknown>).__codeStaticDisplayHost =
    host
  return [
    vscodeApi.commands.registerCommand('code-static.display.open', () => {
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
  panelVisible: boolean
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
    panelVisible,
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

/**
 * スマホ版表示ビュー用: コンポジタを生成して canvas へ直接描く。
 * WebviewPanel 経路（registerDisplay）とは排他で、スマホ版ページ
 * からのみ呼ぶ。入力は mobileDisplayInput で送る。
 */
export async function attachMobileDisplayCanvas(
  canvas: HTMLCanvasElement
): Promise<boolean> {
  if (!enabled) return false
  if (typeof SharedArrayBuffer === 'undefined' || !crossOriginIsolated) {
    return false
  }
  const comp = await ensureCompositor()
  canvas.width = displayWidth
  canvas.height = displayHeight
  comp.attachCanvas(canvas)
  mobileAttached = true
  // 接続待ちの間に別ビューへ移っていたら描画しない
  comp.setRenderingEnabled(mobileVisible)
  return true
}

export function detachMobileDisplayCanvas(): void {
  mobileAttached = false
  mobileVisible = false
  compositor?.detachCanvas()
  compositor?.setRenderingEnabled(false)
}

/**
 * スマホ版表示ビューの表示/非表示切替。非表示では描画を止め、
 * 再表示で全面再描画＋present して最新画面にする。
 */
export function setMobileDisplayVisible(visible: boolean): void {
  mobileVisible = visible
  if (mobileAttached) compositor?.setRenderingEnabled(visible)
}

/** スマホ版表示ビューからのポインタ入力（座標は仮想ディスプレイ座標）。 */
export function mobileDisplayPointer(
  kind: 'motion' | 'button' | 'leave',
  x = 0,
  y = 0,
  button = 0,
  pressed = false
): void {
  if (compositor == null) return
  if (kind === 'motion') compositor.pointerMotion(x, y)
  else if (kind === 'leave') compositor.pointerLeave()
  else {
    compositor.pointerMotion(x, y)
    compositor.pointerButton(
      [0x110, 0x112, 0x111][button] ?? 0x110, pressed)
  }
}
