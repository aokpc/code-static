// Wayland コンポジタ核（輸送層非依存）。
//
// クライアント接続は send(bytes) コールバックと receive(bytes) /
// registerBuffer(handle, buffer) の口だけを持つ。MessagePort / SAB
// リング等の輸送層は transport.js がこの口に接続する。
//
// 合成モデル: SAB 共有バッファは commit 時にコピーせず参照を保持し
// （ゼロコピー）、描画時に damage 範囲だけ BGRA→RGBA 変換する。
// present 後は変換済みスナップショットを保持して release するため、
// 単一バッファのクライアントでも release 待ちで止まらない
// （sabRelease: 'deferred' で従来の遅延 release に戻せる）。
// スナップショットは前フレームを引き継ぎ、damage 範囲だけ変換して
// 更新する（全面変換は初回・寸法変更・全面 damage のみ）。
// SAB でないバッファ（MessagePort 登録のコピー等）は commit 時に
// damage 範囲だけ RGBA へ変換コピーして即 release する。
//
// 装飾: toplevel にはサーバ側タイトルバー（高さ TITLE_BAR_HEIGHT、
// content の上側）を描き、タイトルバードラッグで移動、枠端ドラッグで
// リサイズ（xdg_toplevel configure で新寸法通知）、右上ボタンで
// close イベントを送る。surface.x/y は content 左上を指す。
//
// 再描画: damage 矩形・移動/前面化等のフレーム変化・カーソル移動を
// dirty 矩形として集め、交差する部分だけを再描画する。
//
// 表示タブのライフサイクル（移行第5段階で追加、移管元との差分）:
// - onWindowMapped(surface): ウィンドウ生成検知。xdg_toplevel/popup の
//   初回 map（commit＋ack）と、XWayland シムのトップレベル MapWindow
//   （notifyWindowMapped 経由）で呼ばれる。接続だけでは呼ばれない。
// - setRenderingEnabled(false): タブ閉鎖相当。canvas への描画だけを
//   止め、接続・プロセスは継続する。commit は damage 蓄積のみで
//   バッファは即 release（スナップショットへ取り込んでから）、
//   frame callback は即時完了通知、入力は配送せずフォーカスは
//   leave、wl_output enter/leave は維持する（最小化相当）。
//   既存ウィンドウの commit では onWindowMapped は再発火しない。
// - setRenderingEnabled(true): 蓄積 damage＋スナップショットから
//   全面再描画し、前面ウィンドウへフォーカスを戻す。

import { encodeMessage, MessageStream } from './wire.js'
import {
  INTERFACES, SHM_FORMAT, SEAT_CAPABILITY, BUTTON_STATE, KEY_STATE, BTN,
  KEYMAP_FORMAT, KEYMAP_HANDLE, XDG_TOPLEVEL_STATE, XDG_RESIZE_EDGE,
  buildKeymap
} from './protocol.js'

export const TITLE_BAR_HEIGHT = 24
export const TASKBAR_HEIGHT = 32
export const RESIZE_BORDER = 6
const CLOSE_BUTTON_SIZE = 16
const MIN_WINDOW_WIDTH = 32
const MIN_WINDOW_HEIGHT = 24

const BASE_GLOBALS = [
  { name: 1, interface: 'wl_compositor' },
  { name: 2, interface: 'wl_shm' },
  { name: 3, interface: 'xdg_wm_base' },
  { name: 4, interface: 'wl_seat' }
].map((g) => ({ ...g, version: INTERFACES[g.interface].version }))
// wl_output は output ごとに global を1つ持つ（name は 5 から連番）
const OUTPUT_GLOBAL_BASE = 5

const KEYMAP_BYTES = new TextEncoder().encode(buildKeymap() + '\0')

export class Surface {
  constructor(compositor, client) {
    this.compositor = compositor
    this.client = client // null = 内部 surface（XWayland シム等）
    this.objectId = 0
    this.x = 0
    this.y = 0
    this.width = 0
    this.height = 0
    this.pixels = null // RGBA Uint8ClampedArray（コピー経路/内部 surface）
    this.bufferRef = null // SAB 共有バッファ参照（ゼロコピー経路）
    this.maximized = false
    this.fullscreen = false
    this.minimized = false
    this._restoreRect = null // 最大化/全画面前の {x, y, width, height}
    this.pendingBuffer = undefined // undefined=変更なし, null=detach
    this.pendingDamage = [] // commit 前の damage 矩形（surface ローカル）
    this.damageRects = null // commit 済み damage。null = 全面
    this.frameCallbacks = []
    this.role = null // 'toplevel' | 'popup' | 'cursor' | null
    this.title = ''
    this.appId = ''
    this.mapped = false
    this.configureSerial = 0
    this.ackedSerial = 0
    this.xdgSurfaceId = 0
    this.toplevelId = 0
    this.minWidth = 0
    this.minHeight = 0
    this.maxWidth = 0
    this.maxHeight = 0
    this.destroyed = false
    this._enteredOutputs = new Set() // enter 送出済み wl_output id
    this._frameDirty = true // フレーム全体の再描画が必要
    this._snapshot = null // SAB release 後の再描画用 RGBA スナップショット
    this._snapshotStale = [] // スナップショット未反映の damage 矩形
    this._animation = null // 遷移アニメーション状態（有効時のみ）
    this.fullscreenOutput = null // set_fullscreen で指定された output
    this._taskbarSeq = 0 // タスクバー表示順（toplevel 化時に採番）
    this._windowAnnounced = false // onWindowMapped 発火済みか
  }

  contains(x, y) {
    return this.mapped && x >= this.x && y >= this.y &&
      x < this.x + this.width && y < this.y + this.height
  }

  /** 描画可能な content を持つか（コピー/ゼロコピー/内部 surface）。 */
  get hasContent() {
    return this.pixels != null || this.bufferRef != null
  }

  get decorated() {
    // 全画面では装飾を描かない
    return this.compositor.decorations && this.role === 'toplevel' &&
      !this.fullscreen
  }

  /** 装飾込みの外形矩形（content + タイトルバー）。 */
  frameRect() {
    const title = this.decorated ? TITLE_BAR_HEIGHT : 0
    return {
      x: this.x, y: this.y - title,
      width: this.width, height: this.height + title
    }
  }

  titleBarRect() {
    return {
      x: this.x, y: this.y - TITLE_BAR_HEIGHT,
      width: this.width, height: TITLE_BAR_HEIGHT
    }
  }

  /** 装飾ボタン矩形。indexFromRight: 0=閉じる, 1=最大化/復元, 2=最小化。 */
  decorationButtonRect(indexFromRight) {
    return {
      x: this.x + this.width - (CLOSE_BUTTON_SIZE + 4) * (indexFromRight + 1),
      y: this.y - TITLE_BAR_HEIGHT + (TITLE_BAR_HEIGHT - CLOSE_BUTTON_SIZE) / 2,
      width: CLOSE_BUTTON_SIZE, height: CLOSE_BUTTON_SIZE
    }
  }

  closeButtonRect() { return this.decorationButtonRect(0) }
  maximizeButtonRect() { return this.decorationButtonRect(1) }
  minimizeButtonRect() { return this.decorationButtonRect(2) }
}

function rectContains(rect, x, y) {
  return x >= rect.x && y >= rect.y &&
    x < rect.x + rect.width && y < rect.y + rect.height
}

function rectIntersect(a, b) {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x
  const height = Math.min(a.y + a.height, b.y + b.height) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

function mergeRects(rects) {
  const merged = []
  for (const rect of rects) {
    if (rect == null || rect.width <= 0 || rect.height <= 0) continue
    let current = { ...rect }
    let i = 0
    while (i < merged.length) {
      const other = merged[i]
      const touches =
        current.x <= other.x + other.width &&
        other.x <= current.x + current.width &&
        current.y <= other.y + other.height &&
        other.y <= current.y + current.height
      if (touches) {
        const x = Math.min(current.x, other.x)
        const y = Math.min(current.y, other.y)
        current = {
          x, y,
          width: Math.max(current.x + current.width,
            other.x + other.width) - x,
          height: Math.max(current.y + current.height,
            other.y + other.height) - y
        }
        merged.splice(i, 1)
        i = 0
      } else {
        i++
      }
    }
    merged.push(current)
  }
  return merged
}

/** rect から cut と重なる部分を取り除いた矩形列を返す。 */
function subtractRect(rect, cut) {
  const hit = rectIntersect(rect, cut)
  if (hit == null) return [rect]
  const pieces = []
  if (hit.y > rect.y) {
    pieces.push({ x: rect.x, y: rect.y, width: rect.width,
      height: hit.y - rect.y })
  }
  if (hit.y + hit.height < rect.y + rect.height) {
    pieces.push({ x: rect.x, y: hit.y + hit.height, width: rect.width,
      height: rect.y + rect.height - hit.y - hit.height })
  }
  if (hit.x > rect.x) {
    pieces.push({ x: rect.x, y: hit.y, width: hit.x - rect.x,
      height: hit.height })
  }
  if (hit.x + hit.width < rect.x + rect.width) {
    pieces.push({ x: hit.x + hit.width, y: hit.y,
      width: rect.x + rect.width - hit.x - hit.width,
      height: hit.height })
  }
  return pieces
}

export class Compositor {
  constructor({ width = 800, height = 600, autoPresent = true,
    decorations = true, outputs = null, taskbar = true,
    animations = false, animationDuration = 180,
    sabRelease = 'present' } = {}) {
    this.width = width
    this.height = height
    this.autoPresent = autoPresent
    this.decorations = decorations
    // 複数 output: 未指定なら canvas 全面の1つ。座標はコンポジタ空間
    // （canvas ピクセル）で、surface との交差で enter/leave を決める。
    this._outputsExplicit = outputs != null
    this.outputs = (outputs ?? [{}]).map((o, i) => ({
      x: o.x ?? 0, y: o.y ?? 0,
      width: o.width ?? width, height: o.height ?? height,
      scale: o.scale ?? 1, refresh: o.refresh ?? 60000,
      make: o.make ?? 'async-vfs-runtime', model: o.model ?? 'canvas',
      name: o.name ?? `output-${i + 1}`,
      description: o.description ?? `canvas output ${i + 1}`
    }))
    this.taskbar = taskbar
    this.animations = animations
    this.animationDuration = animationDuration
    this.sabRelease = sabRelease // 'present' | 'deferred'
    this._animationTimer = null
    this.surfaces = [] // スタック順（後ろが前面）
    this.clients = new Set()
    this.serial = 0
    this.ctx = null
    this.canvas = null
    this.onRender = null
    this.pointerFocus = null
    this.keyboardFocus = null
    this.pointerX = 0
    this.pointerY = 0
    this.pointerInside = false
    this.modifiers = 0
    this.cursor = null // {surface, hotspotX, hotspotY, client} | null=既定
    this.drag = null // 移動/リサイズドラッグ状態
    this.touches = new Map() // touch id -> surface
    this._presentQueued = false
    this._renderQueued = false
    this._toplevelCount = 0
    this._taskbarSeqCounter = 0
    this._dirtyRects = []
    this._fullRender = true
    this.renderingEnabled = true
    this.onWindowMapped = null // (surface) ウィンドウ生成検知
    this._resizeListeners = new Set() // (width, height) 解像度変更通知
    this._detachCanvasInput = null
  }

  nextSerial() { return ++this.serial }

  /** 解像度変更リスナーを登録する（XWayland シムのルート寸法追従用）。 */
  onResize(listener) {
    this._resizeListeners.add(listener)
    return () => this._resizeListeners.delete(listener)
  }

  /**
   * 仮想ディスプレイ解像度を変更する。単一 output（非明示）では
   * wl_output の mode/geometry を bind 済みクライアントへ再通知し、
   * 最大化/全画面ウィンドウへ configure を送り直す。canvas が
   * 接続済みなら実寸も合わせる（表示スケーリングは CSS 側）。
   */
  resize(width, height) {
    width = Math.max(1, Math.round(width))
    height = Math.max(1, Math.round(height))
    if (width === this.width && height === this.height) return false
    this.width = width
    this.height = height
    if (!this._outputsExplicit && this.outputs.length === 1) {
      const output = this.outputs[0]
      output.width = width
      output.height = height
      for (const client of this.clients) {
        for (const [id, obj] of client.objects) {
          if (obj.interface !== 'wl_output' ||
              obj.data.output !== output) continue
          client.sendEvent(id, 'wl_output', 'geometry',
            [output.x, output.y,
             Math.round(output.width * 25.4 / 96),
             Math.round(output.height * 25.4 / 96), 0,
             output.make, output.model, 0])
          client.sendEvent(id, 'wl_output', 'mode',
            [3, output.width, output.height, output.refresh])
          if (obj.version >= 2) {
            client.sendEvent(id, 'wl_output', 'done', [])
          }
        }
      }
    }
    if (this.canvas != null &&
        (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width
      this.canvas.height = height
      this.ctx = this.canvas.getContext('2d')
    }
    for (const surface of this.surfaces) {
      if (surface.destroyed) continue
      if (surface.maximized || surface.fullscreen) {
        this._applyWindowState(surface)
      } else if (surface.role === 'toplevel') {
        // 縮小時に画面外へ取り残されないよう位置を収める
        surface.x = Math.min(Math.max(0, surface.x),
          Math.max(0, width - surface.width))
        const title = surface.decorated ? TITLE_BAR_HEIGHT : 0
        surface.y = Math.min(Math.max(title, surface.y),
          Math.max(title, height - surface.height))
      }
    }
    for (const listener of this._resizeListeners) {
      try { listener(width, height) } catch { /* リスナー例外で落とさない */ }
    }
    this._fullRender = true
    this.requestPresent()
    return true
  }

  /** registry へ通知する global 一覧（output ごとに wl_output 1つ）。 */
  globals() {
    return [
      ...BASE_GLOBALS,
      ...this.outputs.map((output, i) => ({
        name: OUTPUT_GLOBAL_BASE + i,
        interface: 'wl_output',
        version: INTERFACES.wl_output.version,
        output
      }))
    ]
  }

  /** surface 中心を含む output（無ければ最も近いもの、先頭が既定）。 */
  outputForSurface(surface) {
    const cx = surface.x + surface.width / 2
    const cy = surface.y + surface.height / 2
    return this.outputs.find((o) =>
      cx >= o.x && cx < o.x + o.width &&
      cy >= o.y && cy < o.y + o.height) ?? this.outputs[0]
  }

  /** canvas へ合成し、入力イベントも拾う。 */
  attachCanvas(canvas) {
    this._detachCanvasInput?.()
    this.canvas = canvas
    // 解像度はコンポジタ側（設定で固定）が正。canvas 実寸を合わせ、
    // タブサイズへの追従は CSS の表示スケーリングに任せる
    if (canvas.width !== this.width || canvas.height !== this.height) {
      canvas.width = this.width
      canvas.height = this.height
    }
    this.ctx = canvas.getContext('2d')
    // カーソルはコンポジタ側で描くのでネイティブカーソルは隠す
    if (canvas.style != null) canvas.style.cursor = 'none'
    this._detachCanvasInput = attachCanvasInput(canvas, this)
    this._fullRender = true
    this.render()
  }

  /** canvas を切り離す（タブ閉鎖時）。接続・surface は残る。 */
  detachCanvas() {
    this._detachCanvasInput?.()
    this._detachCanvasInput = null
    this.canvas = null
    this.ctx = null
  }

  /**
   * レンダリングの有効/無効を切り替える（表示タブの開閉）。
   * 無効化では close 要求を送らず、入力フォーカスだけ leave する。
   * wl_output の enter/leave と mapped 状態は維持する。
   */
  setRenderingEnabled(enabled) {
    if (this.renderingEnabled === enabled) {
      if (enabled) this.present()
      return
    }
    this.renderingEnabled = enabled
    if (!enabled) {
      this.drag = null
      this.touches.clear()
      this.pointerLeave()
      this._setKeyboardFocus(null, this.nextSerial())
      this._dirtyRects = []
      this._fullRender = true
      return
    }
    this._fullRender = true
    const front = [...this.surfaces].reverse()
      .find((s) => s.mapped && !s.minimized)
    if (front != null) {
      this.raiseSurface(front)
      this._setKeyboardFocus(front, this.nextSerial())
    }
    this.present()
  }

  /**
   * ウィンドウ生成をホストへ通知する。Wayland 経路は初回 map のみ
   * （force=false）、XWayland 経路は MapWindow ごとに force=true で
   * 呼ぶ。既存ウィンドウの commit/damage では発火しない。
   */
  notifyWindowMapped(surface, { force = false } = {}) {
    if (surface == null || surface.destroyed) return
    if (!force && surface._windowAnnounced) return
    surface._windowAnnounced = true
    this.onWindowMapped?.(surface)
  }

  _maybeAnnounceWindow(surface) {
    if (surface.mapped &&
        (surface.role === 'toplevel' || surface.role === 'popup')) {
      this.notifyWindowMapped(surface)
    }
  }

  /**
   * クライアント接続を作る。send はサーバ→クライアントのバイト列配送。
   * 戻り値の receive / registerBuffer / close が輸送層との口。
   * サーバ→クライアントの共有バッファ（keymap）は
   * connection.onServerBuffer(handle, buffer) が設定されていれば
   * そちらへ登録する（ループバック輸送用）。
   */
  connect(send) {
    const client = new ClientConnection(this, send)
    this.clients.add(client)
    return client
  }

  /** XWayland シム等が直接使う内部 surface。 */
  createInternalSurface() {
    const surface = new Surface(this, null)
    surface.role = 'toplevel'
    surface._taskbarSeq = ++this._taskbarSeqCounter
    this._placeToplevel(surface)
    this.surfaces.push(surface)
    this._markTaskbarDirty()
    return surface
  }

  removeSurface(surface) {
    if (surface.destroyed) return
    this._addDirty(surface.frameRect())
    this._markTaskbarDirty()
    surface._animation = null
    // ゼロコピー保持中のバッファはここで release する
    if (surface.bufferRef != null) {
      surface.client?._releaseBuffer(surface.bufferRef)
      surface.bufferRef = null
    }
    this._sendSurfaceLeave(surface)
    surface.destroyed = true
    surface.mapped = false
    this.surfaces = this.surfaces.filter((s) => s !== surface)
    if (this.pointerFocus === surface) this.pointerFocus = null
    if (this.keyboardFocus === surface) this.keyboardFocus = null
    if (this.cursor?.surface === surface) this.cursor = null
    if (this.drag?.surface === surface) this.drag = null
    for (const [id, target] of this.touches) {
      if (target === surface) this.touches.delete(id)
    }
    this.requestPresent()
  }

  /**
   * ホスト側からウィンドウを閉じる。xdg_toplevel があれば close
   * イベントを送り、実際に閉じるかはクライアントに委ねる。
   * 内部 surface（XWayland シム等）は直接取り除く。
   */
  closeSurface(surface) {
    if (surface == null || surface.destroyed) return
    if (surface.onCloseRequest != null) {
      surface.onCloseRequest()
    } else if (surface.client != null && surface.toplevelId !== 0) {
      surface.client.sendEvent(surface.toplevelId, 'xdg_toplevel', 'close', [])
    } else {
      this.removeSurface(surface)
    }
  }

  // --- 最大化 / 全画面 / 最小化 ---

  _windowStates(surface) {
    const states = []
    if (surface.maximized) states.push(XDG_TOPLEVEL_STATE.MAXIMIZED)
    if (surface.fullscreen) states.push(XDG_TOPLEVEL_STATE.FULLSCREEN)
    states.push(XDG_TOPLEVEL_STATE.ACTIVATED)
    return states
  }

  /**
   * 現在の最大化/全画面状態に合わせて位置を決め、configure で
   * 目標寸法を通知する。実寸はクライアントの ack＋再描画で追従する。
   * 内部 surface は通知先が無いため位置だけ変わる（寸法はシム所有）。
   */
  _applyWindowState(surface, { restore = false } = {}) {
    this._addDirty(surface.frameRect())
    let targetWidth
    let targetHeight
    if (surface.fullscreen) {
      const output = surface.fullscreenOutput ??
        this.outputForSurface(surface)
      surface.x = output.x
      surface.y = output.y
      targetWidth = output.width
      targetHeight = output.height
    } else if (surface.maximized) {
      const output = this.outputForSurface(surface)
      const title = this.decorations ? TITLE_BAR_HEIGHT : 0
      surface.x = output.x
      surface.y = output.y + title
      targetWidth = output.width
      targetHeight = output.height - title
    } else if (restore && surface._restoreRect != null) {
      surface.x = surface._restoreRect.x
      surface.y = surface._restoreRect.y
      targetWidth = surface._restoreRect.width
      targetHeight = surface._restoreRect.height
    } else {
      targetWidth = surface.width
      targetHeight = surface.height
    }
    if (surface.maximized || surface.fullscreen) {
      this.raiseSurface(surface)
      this._setKeyboardFocus(surface, this.nextSerial())
    }
    surface.client?.sendToplevelConfigure(
      surface, targetWidth, targetHeight, this._windowStates(surface))
    surface._frameDirty = true
    this._addDirty({
      x: surface.x,
      y: surface.y - (surface.decorated ? TITLE_BAR_HEIGHT : 0),
      width: Math.max(surface.width, targetWidth),
      height: Math.max(surface.height, targetHeight) +
        (surface.decorated ? TITLE_BAR_HEIGHT : 0)
    })
    this.requestPresent()
  }

  _saveRestoreRect(surface) {
    if (!surface.maximized && !surface.fullscreen) {
      surface._restoreRect = {
        x: surface.x, y: surface.y,
        width: surface.width, height: surface.height
      }
    }
  }

  setMaximized(surface, on) {
    if (surface == null || surface.destroyed) return
    const fromRect = surface.frameRect()
    if (on) {
      this._saveRestoreRect(surface)
      surface.maximized = true
      surface.fullscreen = false
      if (surface.minimized) this.restoreSurface(surface)
    } else {
      if (!surface.maximized) return
      surface.maximized = false
      this._applyWindowState(surface, { restore: !surface.fullscreen })
      this._animateToFrame(surface, fromRect)
      return
    }
    this._applyWindowState(surface)
    this._animateToFrame(surface, fromRect)
  }

  /** 現在のフレーム矩形へ fromRect から遷移するアニメーションを開始。 */
  _animateToFrame(surface, fromRect) {
    if (!this.animations || surface.minimized) return
    const output = surface.fullscreen
      ? surface.fullscreenOutput ?? this.outputForSurface(surface)
      : surface.maximized ? this.outputForSurface(surface) : null
    const title = surface.decorated ? TITLE_BAR_HEIGHT : 0
    const toRect = output != null
      ? {
          x: output.x, y: output.y,
          width: output.width, height: output.height
        }
      : {
          x: surface.x, y: surface.y - title,
          width: surface._restoreRect?.width ?? surface.width,
          height: (surface._restoreRect?.height ?? surface.height) + title
        }
    this._startAnimation(surface, fromRect, toRect)
  }

  setFullscreen(surface, on, output = null) {
    if (surface == null || surface.destroyed) return
    if (output != null) surface.fullscreenOutput = output
    const fromRect = surface.frameRect()
    if (on) {
      this._saveRestoreRect(surface)
      surface.fullscreen = true
      if (surface.minimized) this.restoreSurface(surface)
    } else {
      if (!surface.fullscreen) return
      surface.fullscreen = false
      this._applyWindowState(surface, { restore: !surface.maximized })
      this._animateToFrame(surface, fromRect)
      return
    }
    this._applyWindowState(surface)
    this._animateToFrame(surface, fromRect)
  }

  setMinimized(surface, on) {
    if (surface == null || surface.destroyed) return
    if (!on) {
      this.restoreSurface(surface)
      return
    }
    if (surface.minimized) return
    const fromRect = surface.frameRect()
    surface.minimized = true
    this._addDirty(surface.frameRect())
    this._markTaskbarDirty()
    if (surface.mapped) {
      surface.mapped = false
      this._surfaceMappedChanged(surface)
    }
    const serial = this.nextSerial()
    if (this.pointerFocus === surface) {
      surface.client?.sendPointerLeave(surface, serial)
      surface.inputHandler?.leave?.(this.pointerX, this.pointerY)
      this.pointerFocus = null
    }
    if (this.keyboardFocus === surface) {
      surface.client?.sendKeyboardLeave(surface, serial)
      surface.inputHandler?.keyboardLeave?.()
      this.keyboardFocus = null
    }
    if (this.drag?.surface === surface) this.drag = null
    const item = this.taskbarItems()
      .find((i) => i.surface === surface)
    this._startAnimation(surface, fromRect,
      item?.rect ?? {
        x: this.width / 2 - 40, y: this.height - TASKBAR_HEIGHT,
        width: 80, height: TASKBAR_HEIGHT
      }, { fade: true })
    this.requestPresent()
  }

  /** 最小化から復元する（xdg には unset_minimized が無いためホスト API）。 */
  restoreSurface(surface) {
    if (surface == null || surface.destroyed || !surface.minimized) return
    const item = this.taskbarItems()
      .find((i) => i.surface === surface)
    surface.minimized = false
    this._markTaskbarDirty()
    this.raiseSurface(surface)
    this._setKeyboardFocus(surface, this.nextSerial())
    if (surface.hasContent &&
        surface.ackedSerial >= surface.configureSerial) {
      surface.mapped = true
      this._surfaceMappedChanged(surface)
      this._maybeAnnounceWindow(surface)
    }
    // 復元先の寸法・状態を再通知する
    this._applyWindowState(surface)
    if (item != null) {
      this._startAnimation(surface, item.rect, surface.frameRect())
    }
  }

  // --- タスクバー（全 toplevel 一覧・アクティブ表示・切替） ---

  minimizedSurfaces() {
    return this.surfaces.filter((s) => s.minimized && !s.destroyed)
  }

  /** タスクバーに載る全 toplevel（表示順は toplevel 化順で安定）。 */
  taskbarSurfaces() {
    return this.surfaces
      .filter((s) => s.role === 'toplevel' && !s.destroyed)
      .sort((a, b) => a._taskbarSeq - b._taskbarSeq)
  }

  /** アクティブ（キーボードフォーカスを持ち最小化中でない）か。 */
  _isActiveSurface(surface) {
    return this.keyboardFocus === surface && !surface.minimized
  }

  /** タスクバー矩形。無効時・toplevel が無い時は null。 */
  taskbarRect() {
    if (!this.taskbar || this.taskbarSurfaces().length === 0) return null
    return {
      x: 0, y: this.height - TASKBAR_HEIGHT,
      width: this.width, height: TASKBAR_HEIGHT
    }
  }

  /** タスクバー項目（全 toplevel）の矩形・ラベル・状態。 */
  taskbarItems() {
    const bar = this.taskbarRect()
    if (bar == null) return []
    const windows = this.taskbarSurfaces()
    const itemWidth = Math.min(180,
      Math.floor((bar.width - 8) / windows.length) - 4)
    return windows.map((surface, i) => ({
      surface,
      label: surface.title || surface.appId || 'window',
      active: this._isActiveSurface(surface),
      minimized: surface.minimized,
      rect: {
        x: 4 + i * (itemWidth + 4), y: bar.y + 4,
        width: itemWidth, height: TASKBAR_HEIGHT - 8
      }
    }))
  }

  _markTaskbarDirty() {
    if (this.taskbar) {
      this._addDirty({
        x: 0, y: this.height - TASKBAR_HEIGHT,
        width: this.width, height: TASKBAR_HEIGHT
      })
    }
  }

  /**
   * タスクバー項目クリックの切替: 最小化中は復元、アクティブなら
   * 最小化、それ以外は前面化＋フォーカス。
   */
  _taskbarActivate(surface) {
    if (surface.minimized) {
      this.restoreSurface(surface)
    } else if (this._isActiveSurface(surface)) {
      this.setMinimized(surface, true)
    } else {
      this.raiseSurface(surface)
      this._setKeyboardFocus(surface, this.nextSerial())
    }
    this._markTaskbarDirty()
  }

  _drawTaskbar(ctx, clip) {
    const bar = this.taskbarRect()
    if (bar == null) return
    const barArea = rectIntersect(bar, clip)
    if (barArea == null) return
    ctx.fillStyle = '#161c24'
    ctx.fillRect(barArea.x, barArea.y, barArea.width, barArea.height)
    for (const { rect, label, active, minimized } of this.taskbarItems()) {
      const area = rectIntersect(rect, clip)
      if (area == null) continue
      // アクティブは明るく＋下端アクセント、最小化中は暗く
      ctx.fillStyle = active ? '#3d5a80' : minimized ? '#232b36' : '#2e3947'
      ctx.fillRect(area.x, area.y, area.width, area.height)
      if (active) {
        const accent = rectIntersect(
          { x: rect.x, y: rect.y + rect.height - 3,
            width: rect.width, height: 3 }, clip)
        if (accent != null) {
          ctx.fillStyle = '#7fb2e5'
          ctx.fillRect(accent.x, accent.y, accent.width, accent.height)
        }
      }
      if (ctx.fillText) {
        ctx.save?.()
        if (ctx.beginPath && ctx.rect && ctx.clip) {
          ctx.beginPath()
          ctx.rect(clip.x, clip.y, clip.width, clip.height)
          ctx.clip()
        }
        ctx.fillStyle = minimized ? '#8a97a5' : '#d7e0ea'
        ctx.font = '12px sans-serif'
        ctx.textBaseline = 'middle'
        ctx.fillText(label, rect.x + 8, rect.y + rect.height / 2,
          Math.max(0, rect.width - 16))
        ctx.restore?.()
      }
    }
  }

  // --- 遷移アニメーション（最大化/最小化/復元） ---

  _snapshotPixels(surface) {
    if (!surface.hasContent) return null
    const pixels = surface.bufferRef != null
      ? convertBuffer(surface.bufferRef)
      : surface.pixels.slice()
    return { width: surface.width, height: surface.height, pixels }
  }

  _startAnimation(surface, fromRect, toRect, { fade = false } = {}) {
    if (!this.animations || this.animationDuration <= 0) return
    // content がまだ無くても開始し、遷移中に届いた content で描く
    const snapshot = this._snapshotPixels(surface)
    surface._animation = {
      from: { ...fromRect }, to: { ...toRect }, fade,
      snapshot, startTime: Date.now(),
      duration: this.animationDuration
    }
    this._addDirty(fromRect)
    this._addDirty(toRect)
    this._scheduleAnimationLoop()
    this.requestRender()
  }

  _animationProgress(surface, now = Date.now()) {
    const anim = surface._animation
    if (anim == null) return 1
    return Math.min(1, Math.max(0, (now - anim.startTime) / anim.duration))
  }

  _animationRect(surface, now = Date.now()) {
    const anim = surface._animation
    const t = this._animationProgress(surface, now)
    const eased = 1 - (1 - t) * (1 - t) // ease-out
    const lerp = (a, b) => a + (b - a) * eased
    return {
      x: lerp(anim.from.x, anim.to.x),
      y: lerp(anim.from.y, anim.to.y),
      width: Math.max(1, lerp(anim.from.width, anim.to.width)),
      height: Math.max(1, lerp(anim.from.height, anim.to.height)),
      alpha: anim.fade ? 1 - eased : 1,
      progress: t
    }
  }

  /**
   * アニメーションを now 時点まで進める。完了したものは解除し、
   * 進行中の数を返す。ブラウザではタイマが自動で呼ぶが、
   * テスト等から手動で進めることもできる。
   */
  advanceAnimations(now = Date.now()) {
    let active = 0
    for (const surface of this.surfaces) {
      if (surface._animation == null) continue
      this._addDirty(this._animationRect(surface, now))
      this._addDirty(surface.frameRect())
      if (this._animationProgress(surface, now) >= 1) {
        surface._animation = null
        surface._frameDirty = true
      } else {
        active++
      }
    }
    if (active > 0 || this.surfaces.some((s) => s._frameDirty)) {
      this.requestRender()
    }
    return active
  }

  _scheduleAnimationLoop() {
    if (!this.renderingEnabled) return
    if (this._animationTimer != null) return
    const step = () => {
      this._animationTimer = null
      if (this.advanceAnimations() > 0) this._scheduleAnimationLoop()
    }
    if (typeof requestAnimationFrame === 'function') {
      this._animationTimer = requestAnimationFrame(step)
    } else {
      this._animationTimer = setTimeout(step, 16)
    }
  }

  _drawAnimation(ctx, surface, clip) {
    const rect = this._animationRect(surface)
    if (rect.progress >= 1) {
      surface._animation = null
      return false
    }
    const area = rectIntersect({
      x: Math.floor(rect.x), y: Math.floor(rect.y),
      width: Math.ceil(rect.width), height: Math.ceil(rect.height)
    }, clip)
    if (area == null) return true
    // 実 content 追従: 遷移中にクライアントが再描画（commit や内部
    // surface の pixels 書き換え）したら最新 content で補間を続ける。
    // detach 済み等で content が無い間は直前のスナップショットを使う。
    if (surface.hasContent) {
      surface._animation.snapshot = this._snapshotPixels(surface)
    }
    const { snapshot } = surface._animation
    if (snapshot == null) return true
    const image = ctx.createImageData
      ? ctx.createImageData(area.width, area.height)
      : { data: new Uint8ClampedArray(area.width * area.height * 4),
          width: area.width, height: area.height }
    // 最近傍でスナップショットを矩形へスケールし、fade 分だけ薄める
    for (let row = 0; row < area.height; row++) {
      const sy = Math.min(snapshot.height - 1, Math.max(0, Math.floor(
        (area.y + row - rect.y) / rect.height * snapshot.height)))
      for (let col = 0; col < area.width; col++) {
        const sx = Math.min(snapshot.width - 1, Math.max(0, Math.floor(
          (area.x + col - rect.x) / rect.width * snapshot.width)))
        const src = (sy * snapshot.width + sx) * 4
        const dst = (row * area.width + col) * 4
        image.data[dst] = snapshot.pixels[src]
        image.data[dst + 1] = snapshot.pixels[src + 1]
        image.data[dst + 2] = snapshot.pixels[src + 2]
        image.data[dst + 3] = snapshot.pixels[src + 3] * rect.alpha
      }
    }
    this._putImageBlended(ctx, image, area)
    return true
  }

  _placeToplevel(surface) {
    const n = this._toplevelCount++
    surface.x = 16 + (n % 6) * 28
    surface.y = 16 + (n % 6) * 28 +
      (this.decorations ? TITLE_BAR_HEIGHT : 0)
  }

  raiseSurface(surface) {
    this._markTaskbarDirty()
    if (this.surfaces[this.surfaces.length - 1] === surface) return
    this.surfaces = this.surfaces.filter((s) => s !== surface)
    this.surfaces.push(surface)
    surface._frameDirty = true
    // 重なっていた下のウィンドウの露出部も描き直す
    this._addDirty(surface.frameRect())
  }

  /**
   * 合成して frame callback を発火する。
   * レンダリング無効時（タブ閉鎖中）は canvas 描画だけを省き、
   * スナップショット取り込み＋バッファ release＋frame callback
   * 即時完了は行う（クライアントを固めない）。
   */
  present() {
    if (this.renderingEnabled) this.render()
    // SAB バッファは描画済みスナップショットを保持して release する。
    // 単一バッファのクライアントも次の描画へ進める。再描画（露出等）は
    // スナップショットから行うため、release 後の書き換えは見えない。
    if (this.sabRelease === 'present') {
      for (const surface of this.surfaces) {
        if (surface.bufferRef == null) continue
        this._syncSnapshot(surface)
        const buffer = surface.bufferRef
        surface.pixels = surface._snapshot.pixels
        surface.bufferRef = null
        surface.client?._releaseBuffer(buffer)
      }
    }
    const time = Date.now() >>> 0
    for (const surface of this.surfaces) {
      const callbacks = surface.frameCallbacks
      surface.frameCallbacks = []
      for (const cb of callbacks) cb(time)
    }
    if (this.renderingEnabled) this.onRender?.()
  }

  requestPresent() {
    if (!this.autoPresent || this._presentQueued) return
    this._presentQueued = true
    queueMicrotask(() => {
      this._presentQueued = false
      this.present()
    })
  }

  /** frame callback を発火せず再描画だけする（カーソル移動等）。 */
  requestRender() {
    if (!this.renderingEnabled) return
    if (!this.autoPresent || this._renderQueued) return
    this._renderQueued = true
    queueMicrotask(() => {
      this._renderQueued = false
      this.render()
    })
  }

  _addDirty(rect) {
    if (!this.renderingEnabled) {
      // 閉じている間は dirty を溜めず、再表示時に全面再描画する
      this._fullRender = true
      return
    }
    if (rect != null && rect.width > 0 && rect.height > 0) {
      this._dirtyRects.push(rect)
    }
  }

  _cursorRect() {
    const cursor = this.cursor
    if (cursor?.surface?.hasContent) {
      return {
        x: this.pointerX - cursor.hotspotX,
        y: this.pointerY - cursor.hotspotY,
        width: cursor.surface.width, height: cursor.surface.height
      }
    }
    return { x: this.pointerX, y: this.pointerY, width: 12, height: 18 }
  }

  _markCursorDirty() {
    if (!this.pointerInside) return
    // 既定カーソルは stroke（lineWidth 1）が矩形の左・上へ 0.5px
    // はみ出し、アンチエイリアスでさらに外側のピクセルへ薄く乗る。
    // 矩形ちょうどだけ再描画すると、右へ動かしたときに左端の
    // ストローク列が消えず残像になる（2026-12-17 実測）。
    // 消去範囲を全方向へ 2px 広げる。
    const r = this._cursorRect()
    this._addDirty({
      x: r.x - 2, y: r.y - 2, width: r.width + 4, height: r.height + 4
    })
  }

  render(ctx = this.ctx) {
    if (!this.renderingEnabled) return
    if (ctx == null) return
    const full = this._fullRender || ctx !== this.ctx
    let dirty
    if (full) {
      dirty = [{ x: 0, y: 0, width: this.width, height: this.height }]
    } else {
      const rects = [...this._dirtyRects]
      for (const surface of this.surfaces) {
        if (surface._animation != null) {
          rects.push(this._animationRect(surface))
          continue
        }
        if (!surface.mapped || !surface.hasContent) continue
        if (surface._frameDirty || surface.damageRects == null) {
          rects.push(surface.frameRect())
        } else {
          for (const d of surface.damageRects) {
            rects.push({
              x: surface.x + d.x, y: surface.y + d.y,
              width: d.width, height: d.height
            })
          }
        }
      }
      dirty = mergeRects(rects)
        .map((r) => rectIntersect({
          // カーソル位置等の小数座標を整数矩形へ切り上げる
          x: Math.floor(r.x), y: Math.floor(r.y),
          width: Math.ceil(r.x + r.width) - Math.floor(r.x),
          height: Math.ceil(r.y + r.height) - Math.floor(r.y)
        }, { x: 0, y: 0, width: this.width, height: this.height }))
        .filter((r) => r != null)
    }
    this._dirtyRects = []
    this._fullRender = false
    for (const surface of this.surfaces) {
      surface._frameDirty = false
      surface.damageRects = []
    }
    if (dirty.length === 0) return
    for (const rect of dirty) this._renderRect(ctx, rect)
  }

  _renderRect(ctx, rect) {
    // canvas 描画領域（仮想ディスプレイ）の背景は青 #00f。
    // canvas 外の余白（レターボックス）は表示タブ側 CSS の暗色のままで、
    // 描画領域の境界が分かるように区別する
    ctx.fillStyle = '#00f'
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height)
    for (const surface of this.surfaces) {
      if (surface._animation != null) {
        this._drawAnimation(ctx, surface, rect)
        continue
      }
      if (!surface.mapped || !surface.hasContent) continue
      if (rectIntersect(surface.frameRect(), rect) == null) continue
      if (surface.decorated) this._drawDecoration(ctx, surface, rect)
      this._drawSurfacePixels(ctx, surface, rect)
    }
    this._drawTaskbar(ctx, rect)
    this._drawCursor(ctx, rect)
  }

  /**
   * surface の1行分を RGBA で out[dst..] へ書く。
   * ゼロコピー経路（bufferRef）は SAB 上の BGRA をその場で変換し、
   * コピー経路/内部 surface は pixels をそのまま複写する。
   */
  _readSurfaceRow(surface, sy, sx, width, out, dst) {
    const buffer = surface.bufferRef
    if (buffer != null) {
      const data = buffer.pool.data
      let src = buffer.offset + sy * buffer.stride + sx * 4
      const opaque = buffer.format === SHM_FORMAT.XRGB8888
      for (let x = 0; x < width; x++, src += 4, dst += 4) {
        out[dst] = data[src + 2]
        out[dst + 1] = data[src + 1]
        out[dst + 2] = data[src]
        out[dst + 3] = opaque ? 255 : data[src + 3]
      }
    } else {
      const src = (sy * surface.width + sx) * 4
      out.set(surface.pixels.subarray(src, src + width * 4), dst)
    }
  }

  /**
   * SAB バッファの RGBA スナップショットを用意する。
   * 新規作成時は空で用意し、全面を stale とする（変換は描画時と
   * _syncSnapshot で damage 範囲だけ行う。全面変換を毎フレーム
   * 走らせない）。
   */
  _ensureSnapshot(surface) {
    const snap = surface._snapshot
    if (snap != null && snap.width === surface.width &&
        snap.height === surface.height) return snap
    surface._snapshot = {
      width: surface.width, height: surface.height,
      pixels: new Uint8ClampedArray(surface.width * surface.height * 4)
    }
    surface._snapshotStale = [{
      x: 0, y: 0, width: surface.width, height: surface.height
    }]
    return surface._snapshot
  }

  /** stale な damage 範囲だけ SAB バッファから変換して取り込む。 */
  _syncSnapshot(surface) {
    const snap = this._ensureSnapshot(surface)
    if (surface.bufferRef != null) {
      for (const rect of surface._snapshotStale) {
        convertBufferRect(surface.bufferRef, snap.pixels, rect)
      }
    }
    surface._snapshotStale = []
    return snap
  }

  /** image を area へ描く。半透明ピクセルがあれば下地と alpha 合成。 */
  _putImageBlended(ctx, image, area) {
    let translucent = false
    for (let i = 3; i < image.data.length; i += 4) {
      if (image.data[i] !== 255) { translucent = true; break }
    }
    if (!translucent || !ctx.getImageData) {
      // 不透明、または下地を読めない ctx では上書き
      ctx.putImageData(image, area.x, area.y)
      return
    }
    const dst = ctx.getImageData(area.x, area.y, area.width, area.height)
    const srcData = image.data
    const dstData = dst.data
    for (let i = 0; i < srcData.length; i += 4) {
      const a = srcData[i + 3] / 255
      if (a === 1) {
        dstData[i] = srcData[i]
        dstData[i + 1] = srcData[i + 1]
        dstData[i + 2] = srcData[i + 2]
        dstData[i + 3] = 255
      } else if (a > 0) {
        // straight alpha の source-over（カーソル合成と同方式）
        dstData[i] = srcData[i] * a + dstData[i] * (1 - a)
        dstData[i + 1] = srcData[i + 1] * a + dstData[i + 1] * (1 - a)
        dstData[i + 2] = srcData[i + 2] * a + dstData[i + 2] * (1 - a)
        dstData[i + 3] = 255
      }
    }
    ctx.putImageData(dst, area.x, area.y)
  }

  _drawSurfacePixels(ctx, surface, clip) {
    const content = {
      x: surface.x, y: surface.y,
      width: surface.width, height: surface.height
    }
    const area = rectIntersect(content, clip)
    if (area == null) return
    const sx = area.x - surface.x
    const sy = area.y - surface.y
    // pixels が寸法に満たない場合（内部 surface の途中状態等）は
    // 読める範囲に切り詰める
    const maxRows = surface.bufferRef != null
      ? surface.height
      : Math.floor(surface.pixels.length / 4 / surface.width)
    if (sy >= maxRows) return
    area.height = Math.min(area.height, maxRows - sy)
    const image = ctx.createImageData
      ? ctx.createImageData(area.width, area.height)
      : { data: new Uint8ClampedArray(area.width * area.height * 4),
          width: area.width, height: area.height }
    for (let row = 0; row < area.height; row++) {
      this._readSurfaceRow(surface, sy + row, sx, area.width,
        image.data, row * area.width * 4)
    }
    if (surface.bufferRef != null && this.sabRelease === 'present') {
      // release 後の再描画用に、変換済み描画範囲をスナップショットへ
      // 取り込み、stale から除く。描かれなかった damage 範囲
      // （クリップ・露出なし）は present 時の _syncSnapshot が
      // その範囲だけ変換する。
      const snap = this._ensureSnapshot(surface)
      for (let row = 0; row < area.height; row++) {
        snap.pixels.set(
          image.data.subarray(row * area.width * 4,
            (row + 1) * area.width * 4),
          ((sy + row) * surface.width + sx) * 4)
      }
      const drawn = { x: sx, y: sy, width: area.width, height: area.height }
      surface._snapshotStale = surface._snapshotStale
        .flatMap((rect) => subtractRect(rect, drawn))
    }
    this._putImageBlended(ctx, image, area)
  }

  _drawDecoration(ctx, surface, clip) {
    const focused = surface === this.keyboardFocus ||
      surface === this.surfaces[this.surfaces.length - 1]
    const titleBar = rectIntersect(surface.titleBarRect(), clip)
    if (titleBar != null) {
      ctx.fillStyle = focused ? '#3a4656' : '#2a323e'
      ctx.fillRect(titleBar.x, titleBar.y, titleBar.width, titleBar.height)
    }
    // 枠線
    const frame = surface.frameRect()
    ctx.fillStyle = focused ? '#5a6a7e' : '#3c4654'
    const edges = [
      { x: frame.x, y: frame.y, width: frame.width, height: 1 },
      { x: frame.x, y: frame.y + frame.height - 1,
        width: frame.width, height: 1 },
      { x: frame.x, y: frame.y, width: 1, height: frame.height },
      { x: frame.x + frame.width - 1, y: frame.y,
        width: 1, height: frame.height }
    ]
    for (const edge of edges) {
      const area = rectIntersect(edge, clip)
      if (area != null) ctx.fillRect(area.x, area.y, area.width, area.height)
    }
    // タイトル文字列
    if (titleBar != null && surface.title && ctx.fillText) {
      ctx.save?.()
      if (ctx.beginPath && ctx.rect && ctx.clip) {
        ctx.beginPath()
        ctx.rect(clip.x, clip.y, clip.width, clip.height)
        ctx.clip()
      }
      ctx.fillStyle = focused ? '#e8eef4' : '#9aa6b2'
      ctx.font = '12px sans-serif'
      ctx.textBaseline = 'middle'
      ctx.fillText(surface.title, surface.x + 8,
        surface.y - TITLE_BAR_HEIGHT / 2,
        Math.max(0, surface.width - (CLOSE_BUTTON_SIZE + 4) * 3 - 12))
      ctx.restore?.()
    }
    // 装飾ボタン（最小化 / 最大化・復元 / 閉じる）
    const buttons = [
      { rect: surface.minimizeButtonRect(), kind: 'minimize', bg: '#46536a' },
      { rect: surface.maximizeButtonRect(), kind: 'maximize', bg: '#46536a' },
      { rect: surface.closeButtonRect(), kind: 'close', bg: '#c0504a' }
    ]
    for (const { rect: button, kind, bg } of buttons) {
      const buttonArea = rectIntersect(button, clip)
      if (buttonArea == null) continue
      ctx.fillStyle = bg
      ctx.fillRect(buttonArea.x, buttonArea.y,
        buttonArea.width, buttonArea.height)
      if (!(ctx.beginPath && ctx.moveTo && ctx.lineTo && ctx.stroke)) {
        continue
      }
      ctx.save?.()
      if (ctx.rect && ctx.clip) {
        ctx.beginPath()
        ctx.rect(clip.x, clip.y, clip.width, clip.height)
        ctx.clip()
      }
      ctx.strokeStyle = '#ffffff'
      ctx.lineWidth = 1.5
      const pad = 4
      ctx.beginPath()
      if (kind === 'close') {
        ctx.moveTo(button.x + pad, button.y + pad)
        ctx.lineTo(button.x + button.width - pad,
          button.y + button.height - pad)
        ctx.moveTo(button.x + button.width - pad, button.y + pad)
        ctx.lineTo(button.x + pad, button.y + button.height - pad)
      } else if (kind === 'minimize') {
        ctx.moveTo(button.x + pad, button.y + button.height - pad)
        ctx.lineTo(button.x + button.width - pad,
          button.y + button.height - pad)
      } else if (surface.maximized) {
        // 復元: 重なった四角
        ctx.rect?.(button.x + pad + 2, button.y + pad,
          button.width - pad * 2 - 2, button.height - pad * 2 - 2)
        ctx.rect?.(button.x + pad, button.y + pad + 2,
          button.width - pad * 2 - 2, button.height - pad * 2 - 2)
      } else {
        ctx.rect?.(button.x + pad, button.y + pad,
          button.width - pad * 2, button.height - pad * 2)
      }
      ctx.stroke()
      ctx.restore?.()
    }
  }

  _drawCursor(ctx, clip) {
    if (!this.pointerInside) return
    const cursor = this.cursor
    if (cursor != null) {
      const surface = cursor.surface
      if (surface == null || !surface.hasContent) return // 非表示指定
      const area = rectIntersect(this._cursorRect(), clip)
      if (area == null) return
      const sx = area.x - (this.pointerX - cursor.hotspotX)
      const sy = area.y - (this.pointerY - cursor.hotspotY)
      const image = ctx.createImageData
        ? ctx.createImageData(area.width, area.height)
        : { data: new Uint8ClampedArray(area.width * area.height * 4),
            width: area.width, height: area.height }
      for (let row = 0; row < area.height; row++) {
        this._readSurfaceRow(surface, sy + row, sx, area.width,
          image.data, row * area.width * 4)
      }
      this._putImageBlended(ctx, image, area)
      return
    }
    // 既定カーソル（矢印）
    if (!(ctx.beginPath && ctx.moveTo && ctx.lineTo && ctx.fill)) return
    if (rectIntersect(this._cursorRect(), clip) == null) return
    ctx.save?.()
    if (ctx.rect && ctx.clip) {
      ctx.beginPath()
      ctx.rect(clip.x, clip.y, clip.width, clip.height)
      ctx.clip()
    }
    const x = this.pointerX
    const y = this.pointerY
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x, y + 16)
    ctx.lineTo(x + 4.5, y + 12)
    ctx.lineTo(x + 7, y + 17)
    ctx.lineTo(x + 9, y + 16)
    ctx.lineTo(x + 6.5, y + 11)
    ctx.lineTo(x + 11, y + 11)
    ctx.closePath?.()
    ctx.fillStyle = '#ffffff'
    ctx.fill()
    ctx.strokeStyle = '#000000'
    ctx.lineWidth = 1
    ctx.stroke?.()
    ctx.restore?.()
  }

  topmostAt(x, y) {
    for (let i = this.surfaces.length - 1; i >= 0; i--) {
      if (this.surfaces[i].contains(x, y)) return this.surfaces[i]
    }
    return null
  }

  /**
   * 装飾込みのヒットテスト。前面から順に判定し、最初に当たった
   * surface のゾーンを返す:
   * 'close' | 'maximize' | 'minimize' | 'title' | 'resize' | 'content'
   */
  hitTest(x, y) {
    for (const item of this.taskbarItems()) {
      if (rectContains(item.rect, x, y)) {
        return { surface: item.surface, zone: 'taskbar', edges: 0 }
      }
    }
    for (let i = this.surfaces.length - 1; i >= 0; i--) {
      const surface = this.surfaces[i]
      if (!surface.mapped || !surface.hasContent) continue
      const frame = surface.frameRect()
      const expanded = surface.decorated &&
          !surface.maximized && !surface.fullscreen
        ? { x: frame.x - RESIZE_BORDER, y: frame.y,
            width: frame.width + RESIZE_BORDER * 2,
            height: frame.height + RESIZE_BORDER }
        : frame
      if (!rectContains(expanded, x, y)) continue
      if (!surface.decorated) return { surface, zone: 'content', edges: 0 }
      if (rectContains(surface.closeButtonRect(), x, y)) {
        return { surface, zone: 'close', edges: 0 }
      }
      if (rectContains(surface.maximizeButtonRect(), x, y)) {
        return { surface, zone: 'maximize', edges: 0 }
      }
      if (rectContains(surface.minimizeButtonRect(), x, y)) {
        return { surface, zone: 'minimize', edges: 0 }
      }
      let edges = 0
      if (!surface.maximized && !surface.fullscreen) {
        if (x < frame.x) edges |= XDG_RESIZE_EDGE.LEFT
        if (x >= frame.x + frame.width) edges |= XDG_RESIZE_EDGE.RIGHT
        if (y >= frame.y + frame.height) edges |= XDG_RESIZE_EDGE.BOTTOM
      }
      if (edges !== 0) return { surface, zone: 'resize', edges }
      if (rectContains(surface.titleBarRect(), x, y)) {
        return { surface, zone: 'title', edges: 0 }
      }
      return { surface, zone: 'content', edges: 0 }
    }
    return null
  }

  // --- wl_surface enter/leave ---

  _sendSurfaceEnter(surface) {
    if (surface.client == null || !surface.mapped) return
    this._updateSurfaceOutputs(surface)
  }

  /**
   * surface と各 output の交差で enter/leave を送り分ける。
   * 移動・リサイズ・map 変化のたびに呼ぶ。
   */
  _updateSurfaceOutputs(surface) {
    if (surface.client == null) return
    const frame = surface.frameRect()
    for (const outputId of surface.client.outputIds) {
      const output = surface.client.objects.get(outputId)?.data.output
      const inside = surface.mapped && output != null &&
        rectIntersect(frame, output) != null
      const entered = surface._enteredOutputs.has(outputId)
      if (inside && !entered) {
        surface._enteredOutputs.add(outputId)
        surface.client.sendEvent(surface.objectId, 'wl_surface', 'enter',
          [outputId])
      } else if (!inside && entered) {
        surface._enteredOutputs.delete(outputId)
        surface.client.sendEvent(surface.objectId, 'wl_surface', 'leave',
          [outputId])
      }
    }
  }

  _sendSurfaceLeave(surface) {
    if (surface.client == null) return
    for (const outputId of surface._enteredOutputs) {
      surface.client.sendEvent(surface.objectId, 'wl_surface', 'leave',
        [outputId])
    }
    surface._enteredOutputs.clear()
  }

  /** map 状態の変化を enter/leave と再描画に反映する。 */
  _surfaceMappedChanged(surface) {
    surface._frameDirty = true
    this._addDirty(surface.frameRect())
    if (surface.mapped) this._sendSurfaceEnter(surface)
    else this._sendSurfaceLeave(surface)
  }

  // --- 入力配送（canvas / テストから呼ばれる） ---

  pointerMotion(x, y, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    this._markCursorDirty()
    this.pointerX = x
    this.pointerY = y
    this.pointerInside = true
    if (this.drag != null) {
      this._dragMotion(x, y)
      this._markCursorDirty()
      this.requestPresent()
      return
    }
    const bar = this.taskbarRect()
    const target = bar != null && rectContains(bar, x, y)
      ? null : this.topmostAt(x, y)
    if (target !== this.pointerFocus) {
      const serial = this.nextSerial()
      this.pointerFocus?.client?.sendPointerLeave(this.pointerFocus, serial)
      this.pointerFocus?.inputHandler?.leave?.(x, y, time)
      this.pointerFocus = target
      if (target != null) {
        target.client?.sendPointerEnter(target, serial, x - target.x, y - target.y)
        target.inputHandler?.enter?.(x - target.x, y - target.y, x, y, time)
        this._setKeyboardFocus(target, serial)
      }
    }
    this.pointerFocus?.client?.sendPointerMotion(
      time, x - this.pointerFocus.x, y - this.pointerFocus.y)
    if (this.pointerFocus != null) {
      this.pointerFocus.inputHandler?.motion?.(
        x - this.pointerFocus.x, y - this.pointerFocus.y, x, y, time)
    }
    this._markCursorDirty()
    this.requestRender()
  }

  pointerLeave() {
    this._markCursorDirty()
    this.pointerInside = false
    if (this.pointerFocus != null) {
      const serial = this.nextSerial()
      this.pointerFocus.client?.sendPointerLeave(this.pointerFocus, serial)
      this.pointerFocus.inputHandler?.leave?.(this.pointerX, this.pointerY)
      this.pointerFocus = null
    }
    this.requestRender()
  }

  pointerButton(button, pressed, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    if (this.drag != null) {
      if (!pressed) this._endDrag()
      this.requestPresent()
      return
    }
    if (pressed && button === BTN.LEFT) {
      const hit = this.hitTest(this.pointerX, this.pointerY)
      if (hit?.zone === 'taskbar') {
        // アクティブ判定は前面化より前に行う（切替のため）
        this._taskbarActivate(hit.surface)
        this.requestPresent()
        return
      }
      // タスクバー領域（項目外）への入力はクライアントへ配送しない
      const bar = this.taskbarRect()
      if (bar != null && rectContains(bar, this.pointerX, this.pointerY)) {
        return
      }
      if (hit != null && hit.zone !== 'content') {
        const surface = hit.surface
        this.raiseSurface(surface)
        this._setKeyboardFocus(surface, this.nextSerial())
        if (hit.zone === 'close') {
          this.closeSurface(surface)
        } else if (hit.zone === 'maximize') {
          this.setMaximized(surface, !surface.maximized)
        } else if (hit.zone === 'minimize') {
          this.setMinimized(surface, true)
        } else if (hit.zone === 'title') {
          // タイトルバーダブルクリックで最大化/復元を切り替える
          const now = Date.now()
          if (this._lastTitleClick?.surface === surface &&
              now - this._lastTitleClick.time < 400) {
            this._lastTitleClick = null
            this.setMaximized(surface, !surface.maximized)
          } else {
            this._lastTitleClick = { surface, time: now }
            if (!surface.maximized && !surface.fullscreen) {
              this._startDrag(surface, 'move', 0)
            }
          }
        } else if (hit.zone === 'resize' &&
            (surface.client != null || surface.onResizeRequest != null)) {
          // 内部 surface は onResizeRequest（Java copy 統合等）が
          // ある場合のみドラッグリサイズ対象にする
          this._startDrag(surface, 'resize', hit.edges)
        }
        this.requestPresent()
        return
      }
    }
    const target = this.pointerFocus ?? this.topmostAt(this.pointerX, this.pointerY)
    if (target == null) return
    if (pressed) this.raiseSurface(target)
    target.client?.sendPointerButton(
      this.nextSerial(), time, button,
      pressed ? BUTTON_STATE.PRESSED : BUTTON_STATE.RELEASED)
    target.inputHandler?.button?.(
      button, pressed,
      this.pointerX - target.x, this.pointerY - target.y,
      this.pointerX, this.pointerY, time)
    this.requestPresent()
  }

  _startDrag(surface, mode, edges) {
    this.drag = {
      surface, mode, edges,
      startX: this.pointerX, startY: this.pointerY,
      origX: surface.x, origY: surface.y,
      origWidth: surface.width, origHeight: surface.height,
      lastWidth: surface.width, lastHeight: surface.height
    }
  }

  _dragMotion(x, y) {
    const drag = this.drag
    const surface = drag.surface
    const dx = x - drag.startX
    const dy = y - drag.startY
    this._addDirty(surface.frameRect())
    if (drag.mode === 'move') {
      surface.x = Math.round(Math.min(
        Math.max(drag.origX + dx, -surface.width + 40), this.width - 40))
      const minY = surface.decorated ? TITLE_BAR_HEIGHT : 0
      surface.y = Math.round(Math.min(
        Math.max(drag.origY + dy, minY), this.height - 8))
      surface._frameDirty = true
      this._addDirty(surface.frameRect())
      this._updateSurfaceOutputs(surface)
      return
    }
    // resize: 新寸法を configure で通知し、実寸はクライアントの
    // 次の commit で追従する。左端ドラッグでは右端を固定する。
    let width = drag.origWidth
    let height = drag.origHeight
    if (drag.edges & XDG_RESIZE_EDGE.RIGHT) width = drag.origWidth + dx
    if (drag.edges & XDG_RESIZE_EDGE.LEFT) width = drag.origWidth - dx
    if (drag.edges & XDG_RESIZE_EDGE.BOTTOM) height = drag.origHeight + dy
    if (drag.edges & XDG_RESIZE_EDGE.TOP) height = drag.origHeight - dy
    width = Math.round(Math.max(width,
      surface.minWidth || MIN_WINDOW_WIDTH))
    height = Math.round(Math.max(height,
      surface.minHeight || MIN_WINDOW_HEIGHT))
    if (surface.maxWidth > 0) width = Math.min(width, surface.maxWidth)
    if (surface.maxHeight > 0) height = Math.min(height, surface.maxHeight)
    if (drag.edges & XDG_RESIZE_EDGE.LEFT) {
      surface.x = drag.origX + (drag.origWidth - width)
    }
    if (drag.edges & XDG_RESIZE_EDGE.TOP) {
      surface.y = drag.origY + (drag.origHeight - height)
    }
    surface._frameDirty = true
    this._addDirty(surface.frameRect())
    if (width !== drag.lastWidth || height !== drag.lastHeight) {
      drag.lastWidth = width
      drag.lastHeight = height
      surface.client?.sendToplevelConfigure(surface, width, height,
        [XDG_TOPLEVEL_STATE.RESIZING, XDG_TOPLEVEL_STATE.ACTIVATED])
      surface.onResizeRequest?.(width, height, true)
    }
  }

  _endDrag() {
    const drag = this.drag
    this.drag = null
    if (drag.mode === 'resize') {
      drag.surface.client?.sendToplevelConfigure(
        drag.surface, drag.lastWidth, drag.lastHeight,
        [XDG_TOPLEVEL_STATE.ACTIVATED])
      drag.surface.onResizeRequest?.(
        drag.lastWidth, drag.lastHeight, false)
    }
  }

  pointerAxis(axis, value, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    this.pointerFocus?.client?.sendPointerAxis(time, axis, value)
    if (this.pointerFocus != null) {
      this.pointerFocus.inputHandler?.axis?.(
        axis, value,
        this.pointerX - this.pointerFocus.x,
        this.pointerY - this.pointerFocus.y,
        this.pointerX, this.pointerY, time)
    }
  }

  key(evdevCode, pressed, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    const target = this.keyboardFocus ??
      [...this.surfaces].reverse().find((s) => s.mapped)
    if (target == null || (target.client == null && target.inputHandler == null)) return
    const modBit = MODIFIER_BITS[evdevCode]
    if (modBit != null) {
      this.modifiers = pressed
        ? this.modifiers | modBit : this.modifiers & ~modBit
    }
    target.client?.sendKey(this.nextSerial(), time, evdevCode,
      pressed ? KEY_STATE.PRESSED : KEY_STATE.RELEASED)
    target.inputHandler?.key?.(evdevCode, pressed, this.modifiers, time)
    if (modBit != null) {
      target.client?.sendModifiers(this.nextSerial(), this.modifiers)
    }
  }

  // --- touch 配送 ---

  touchDown(id, x, y, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    const target = this.topmostAt(x, y)
    if (target == null) return
    this.touches.set(id, target)
    this.raiseSurface(target)
    this._setKeyboardFocus(target, this.nextSerial())
    target.client?.sendTouchDown(
      this.nextSerial(), time, id, target, x - target.x, y - target.y)
    this.requestPresent()
  }

  touchMotion(id, x, y, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    const target = this.touches.get(id)
    if (target == null) return
    target.client?.sendTouchMotion(time, id, x - target.x, y - target.y)
  }

  touchUp(id, time = Date.now() >>> 0) {
    if (!this.renderingEnabled) return
    const target = this.touches.get(id)
    if (target == null) return
    this.touches.delete(id)
    target.client?.sendTouchUp(this.nextSerial(), time, id)
  }

  touchCancel() {
    const targets = new Set(this.touches.values())
    this.touches.clear()
    for (const target of targets) target.client?.sendTouchCancel()
  }

  _setKeyboardFocus(surface, serial) {
    if (this.keyboardFocus === surface) return
    const previous = this.keyboardFocus
    this.keyboardFocus?.client?.sendKeyboardLeave(this.keyboardFocus, serial)
    this.keyboardFocus?.inputHandler?.keyboardLeave?.()
    this.keyboardFocus = surface
    surface?.client?.sendKeyboardEnter(surface, serial)
    surface?.inputHandler?.keyboardEnter?.()
    // 装飾のフォーカス色を更新する
    if (previous != null) previous._frameDirty = true
    if (surface != null) surface._frameDirty = true
    this._markTaskbarDirty() // アクティブ表示の更新
  }

  pingAll() {
    for (const client of this.clients) client.sendPing()
  }
}

// evdev キーコード → xkb モディファイアビット（最小限）
const MODIFIER_BITS = {
  42: 1, 54: 1, // Shift
  29: 4, 97: 4, // Ctrl
  56: 8, 100: 8, // Alt (mod1)
  125: 64, 126: 64 // Super (mod4)
}

class ClientConnection {
  constructor(compositor, send) {
    this.compositor = compositor
    this.send = send
    this.stream = new MessageStream()
    this.objects = new Map() // id -> {interface, version, data}
    this.buffers = new Map() // 登録ハンドル -> Uint8Array
    this.closed = false
    this.onError = null
    this.onServerBuffer = null // (handle, buffer) サーバ→クライアント登録
    this.pointerIds = []
    this.keyboardIds = []
    this.touchIds = []
    this.wmBaseIds = []
    this.outputIds = []
    this.objects.set(1, { interface: 'wl_display', version: 1, data: {} })
  }

  /** 共有バッファ登録（fd 受け渡しの置換）。 */
  registerBuffer(handle, buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer
      : new Uint8Array(buffer)
    this.buffers.set(handle, bytes)
  }

  receive(chunk) {
    if (this.closed) return
    this.stream.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
    for (;;) {
      let msg
      try {
        msg = this.stream.next((id, opcode) => {
          const obj = this.objects.get(id)
          return obj == null ? null
            : INTERFACES[obj.interface].requests[opcode]?.signature ?? null
        })
      } catch (e) {
        // 不正メッセージはプロトコルエラーとして接続を閉じる。
        // 例外を輸送ポンプへ伝播させてコンポジタ全体を落とさない。
        this._error(1, 0, e.message)
        return
      }
      if (msg == null) return
      this._dispatch(msg)
      if (this.closed) return
    }
  }

  close() {
    if (this.closed) return
    this.closed = true
    for (const obj of this.objects.values()) {
      if (obj.interface === 'wl_surface') {
        this.compositor.removeSurface(obj.data.surface)
      }
    }
    if (this.compositor.cursor?.client === this) {
      this.compositor.cursor = null
    }
    this.objects.clear()
    // pool SAB へのビューを残さない（接続オブジェクト自体が
    // どこかに保持されても大きな SAB を道連れにしない）
    this.buffers.clear()
    this.compositor.clients.delete(this)
  }

  sendEvent(id, interfaceName, eventName, args) {
    const events = INTERFACES[interfaceName].events
    const opcode = events.findIndex((e) => e.name === eventName)
    if (opcode < 0) throw new Error(`no event ${interfaceName}.${eventName}`)
    this.send(encodeMessage(id, opcode, events[opcode].signature, args))
  }

  _error(objectId, code, message) {
    this.sendEvent(1, 'wl_display', 'error', [objectId, code, message])
    this.onError?.(new Error(message))
    this.close()
  }

  _deleteObject(id) {
    this.objects.delete(id)
    this.sendEvent(1, 'wl_display', 'delete_id', [id])
  }

  _dispatch({ id, opcode, args }) {
    const obj = this.objects.get(id)
    if (obj == null) {
      this._error(id, 0, `unknown object ${id}`)
      return
    }
    const request = INTERFACES[obj.interface].requests[opcode]
    if (request == null) {
      this._error(id, 1, `invalid opcode ${opcode} for ${obj.interface}`)
      return
    }
    const handler = HANDLERS[obj.interface]?.[request.name]
    if (handler == null) {
      // 未実装リクエストは黙って無視する（接続は維持）。
      // new_id を作るものだけはオブジェクトを登録しておく。
      if (request.creates != null) {
        const newId = args[request.signature.indexOf('n')]
        this.objects.set(newId,
          { interface: request.creates, version: obj.version, data: {} })
      }
      return
    }
    handler(this, obj, id, args)
  }

  _createObject(id, interfaceName, version, data = {}) {
    this.objects.set(id, { interface: interfaceName, version, data })
    return this.objects.get(id)
  }

  _surfaceOf(id) {
    return this.objects.get(id)?.data.surface ?? null
  }

  /**
   * wl_buffer.release を送る（二重送信・destroy 済み・切断後は送らない）。
   * ゼロコピー保持中のバッファは、置き換わり/detach/destroy の時点で
   * ここから release される。それまでクライアントは再利用できない。
   */
  _releaseBuffer(buffer) {
    if (buffer == null || buffer.destroyed || buffer.released) return
    buffer.released = true
    if (!this.closed) {
      this.sendEvent(buffer.objectId, 'wl_buffer', 'release', [])
    }
  }

  /** xdg_toplevel + xdg_surface の configure を対で送る。 */
  sendToplevelConfigure(surface, width, height, states = []) {
    if (surface.toplevelId === 0) return
    const serial = this.compositor.nextSerial()
    surface.configureSerial = serial
    const stateBytes = new Uint8Array(states.length * 4)
    const view = new DataView(stateBytes.buffer)
    states.forEach((state, i) => view.setUint32(i * 4, state, true))
    this.sendEvent(surface.toplevelId, 'xdg_toplevel', 'configure',
      [width, height, stateBytes])
    if (surface.xdgSurfaceId !== 0) {
      this.sendEvent(surface.xdgSurfaceId, 'xdg_surface', 'configure',
        [serial])
    }
  }

  // --- サーバ→クライアントの入力イベント ---

  sendPointerEnter(surface, serial, x, y) {
    for (const id of this.pointerIds) {
      this.sendEvent(id, 'wl_pointer', 'enter', [serial, surface.objectId, x, y])
      this._pointerFrame(id)
    }
  }

  sendPointerLeave(surface, serial) {
    for (const id of this.pointerIds) {
      this.sendEvent(id, 'wl_pointer', 'leave', [serial, surface.objectId])
      this._pointerFrame(id)
    }
  }

  sendPointerMotion(time, x, y) {
    for (const id of this.pointerIds) {
      this.sendEvent(id, 'wl_pointer', 'motion', [time, x, y])
      this._pointerFrame(id)
    }
  }

  sendPointerButton(serial, time, button, state) {
    for (const id of this.pointerIds) {
      this.sendEvent(id, 'wl_pointer', 'button', [serial, time, button, state])
      this._pointerFrame(id)
    }
  }

  sendPointerAxis(time, axis, value) {
    for (const id of this.pointerIds) {
      this.sendEvent(id, 'wl_pointer', 'axis', [time, axis, value])
      this._pointerFrame(id)
    }
  }

  _pointerFrame(id) {
    if ((this.objects.get(id)?.version ?? 0) >= 5) {
      this.sendEvent(id, 'wl_pointer', 'frame', [])
    }
  }

  sendKeyboardEnter(surface, serial) {
    for (const id of this.keyboardIds) {
      this.sendEvent(id, 'wl_keyboard', 'enter',
        [serial, surface.objectId, new Uint8Array(0)])
    }
  }

  sendKeyboardLeave(surface, serial) {
    for (const id of this.keyboardIds) {
      this.sendEvent(id, 'wl_keyboard', 'leave', [serial, surface.objectId])
    }
  }

  sendKey(serial, time, key, state) {
    for (const id of this.keyboardIds) {
      this.sendEvent(id, 'wl_keyboard', 'key', [serial, time, key, state])
    }
  }

  sendModifiers(serial, depressed) {
    for (const id of this.keyboardIds) {
      this.sendEvent(id, 'wl_keyboard', 'modifiers',
        [serial, depressed, 0, 0, 0])
    }
  }

  sendTouchDown(serial, time, id, surface, x, y) {
    for (const touchId of this.touchIds) {
      this.sendEvent(touchId, 'wl_touch', 'down',
        [serial, time, surface.objectId, id, x, y])
      this.sendEvent(touchId, 'wl_touch', 'frame', [])
    }
  }

  sendTouchMotion(time, id, x, y) {
    for (const touchId of this.touchIds) {
      this.sendEvent(touchId, 'wl_touch', 'motion', [time, id, x, y])
      this.sendEvent(touchId, 'wl_touch', 'frame', [])
    }
  }

  sendTouchUp(serial, time, id) {
    for (const touchId of this.touchIds) {
      this.sendEvent(touchId, 'wl_touch', 'up', [serial, time, id])
      this.sendEvent(touchId, 'wl_touch', 'frame', [])
    }
  }

  sendTouchCancel() {
    for (const touchId of this.touchIds) {
      this.sendEvent(touchId, 'wl_touch', 'cancel', [])
    }
  }

  sendPing() {
    for (const id of this.wmBaseIds) {
      this.sendEvent(id, 'xdg_wm_base', 'ping', [this.compositor.nextSerial()])
    }
  }
}

function convertBuffer(buffer) {
  const pixels = new Uint8ClampedArray(buffer.width * buffer.height * 4)
  convertBufferRect(buffer, pixels,
    { x: 0, y: 0, width: buffer.width, height: buffer.height })
  return pixels
}

/** buffer の rect 範囲だけ BGRA→RGBA 変換して pixels へ書く。 */
function convertBufferRect(buffer, pixels, rect) {
  // wl_shm ARGB8888/XRGB8888 はリトルエンディアンで B,G,R,A の順。
  const { pool, offset, width, height, stride, format } = buffer
  const area = rectIntersect(rect, { x: 0, y: 0, width, height })
  if (area == null) return
  const opaque = format === SHM_FORMAT.XRGB8888
  for (let y = area.y; y < area.y + area.height; y++) {
    let src = offset + y * stride + area.x * 4
    let dst = (y * width + area.x) * 4
    for (let x = 0; x < area.width; x++, src += 4, dst += 4) {
      pixels[dst] = pool.data[src + 2]
      pixels[dst + 1] = pool.data[src + 1]
      pixels[dst + 2] = pool.data[src]
      pixels[dst + 3] = opaque ? 255 : pool.data[src + 3]
    }
  }
}

const HANDLERS = {
  wl_display: {
    sync(client, obj, id, [callbackId]) {
      client._createObject(callbackId, 'wl_callback', 1)
      client.sendEvent(callbackId, 'wl_callback', 'done',
        [client.compositor.serial])
      client._deleteObject(callbackId)
    },
    get_registry(client, obj, id, [registryId]) {
      client._createObject(registryId, 'wl_registry', 1)
      for (const global of client.compositor.globals()) {
        client.sendEvent(registryId, 'wl_registry', 'global',
          [global.name, global.interface, global.version])
      }
    }
  },
  wl_registry: {
    bind(client, obj, id, [name, interfaceName, version, newId]) {
      const global = client.compositor.globals()
        .find((g) => g.name === name)
      if (global == null || global.interface !== interfaceName) {
        client._error(id, 0, `invalid global ${name} ${interfaceName}`)
        return
      }
      const boundVersion = Math.min(version, global.version)
      client._createObject(newId, interfaceName, boundVersion,
        global.output != null ? { output: global.output } : {})
      const compositor = client.compositor
      if (interfaceName === 'wl_shm') {
        client.sendEvent(newId, 'wl_shm', 'format', [SHM_FORMAT.ARGB8888])
        client.sendEvent(newId, 'wl_shm', 'format', [SHM_FORMAT.XRGB8888])
      } else if (interfaceName === 'wl_seat') {
        client.sendEvent(newId, 'wl_seat', 'capabilities',
          [SEAT_CAPABILITY.POINTER | SEAT_CAPABILITY.KEYBOARD |
           SEAT_CAPABILITY.TOUCH])
        if (boundVersion >= 2) {
          client.sendEvent(newId, 'wl_seat', 'name', ['seat0'])
        }
      } else if (interfaceName === 'wl_output') {
        const output = global.output
        client.outputIds.push(newId)
        // 物理寸法は 96dpi 換算の mm
        client.sendEvent(newId, 'wl_output', 'geometry',
          [output.x, output.y,
           Math.round(output.width * 25.4 / 96),
           Math.round(output.height * 25.4 / 96), 0,
           output.make, output.model, 0])
        client.sendEvent(newId, 'wl_output', 'mode',
          [3, output.width, output.height, output.refresh])
        if (boundVersion >= 2) {
          client.sendEvent(newId, 'wl_output', 'scale', [output.scale])
        }
        if (boundVersion >= 4) {
          client.sendEvent(newId, 'wl_output', 'name', [output.name])
          client.sendEvent(newId, 'wl_output', 'description',
            [output.description])
        }
        if (boundVersion >= 2) {
          client.sendEvent(newId, 'wl_output', 'done', [])
        }
        // 既に map 済みの surface へ enter を送る
        for (const surface of compositor.surfaces) {
          if (surface.client === client) {
            compositor._sendSurfaceEnter(surface)
          }
        }
      } else if (interfaceName === 'xdg_wm_base') {
        client.wmBaseIds.push(newId)
      }
    }
  },
  wl_compositor: {
    create_surface(client, obj, id, [surfaceId]) {
      const surface = new Surface(client.compositor, client)
      surface.objectId = surfaceId
      client.compositor.surfaces.push(surface)
      client._createObject(surfaceId, 'wl_surface', obj.version, { surface })
    },
    create_region(client, obj, id, [regionId]) {
      client._createObject(regionId, 'wl_region', obj.version)
    }
  },
  wl_region: {
    destroy(client, obj, id) { client.objects.delete(id) }
  },
  wl_surface: {
    destroy(client, obj, id) {
      client.compositor.removeSurface(obj.data.surface)
      client.objects.delete(id)
    },
    attach(client, obj, id, [bufferId]) {
      obj.data.surface.pendingBuffer = bufferId === 0
        ? null : client.objects.get(bufferId)?.data.buffer ?? null
    },
    damage(client, obj, id, [x, y, width, height]) {
      obj.data.surface.pendingDamage.push({ x, y, width, height })
    },
    damage_buffer(client, obj, id, [x, y, width, height]) {
      // buffer scale/transform は 1/無し前提で surface 座標と同一
      obj.data.surface.pendingDamage.push({ x, y, width, height })
    },
    frame(client, obj, id, [callbackId]) {
      client._createObject(callbackId, 'wl_callback', 1)
      if (!client.compositor.renderingEnabled) {
        // タブ閉鎖中は描画完了を待たず即時完了通知する
        // （vsync 待ちで描画ループを固めない。再入回避に microtask）
        queueMicrotask(() => {
          if (client.closed) return
          client.sendEvent(callbackId, 'wl_callback', 'done',
            [Date.now() >>> 0])
          client._deleteObject(callbackId)
        })
        return
      }
      obj.data.surface.frameCallbacks.push((time) => {
        if (client.closed) return
        client.sendEvent(callbackId, 'wl_callback', 'done', [time])
        client._deleteObject(callbackId)
      })
    },
    set_opaque_region() {},
    set_input_region() {},
    set_buffer_transform() {},
    set_buffer_scale() {},
    commit(client, obj) {
      const surface = obj.data.surface
      const compositor = client.compositor
      // この commit の damage。未指定は全面（null）。
      const commitDamage = surface.pendingDamage.length > 0
        ? surface.pendingDamage : null
      const hadAttach = surface.pendingBuffer !== undefined
      if (hadAttach) {
        const buffer = surface.pendingBuffer
        surface.pendingBuffer = undefined
        const wasMapped = surface.mapped
        const previousHeld = surface.bufferRef
        if (buffer == null) {
          compositor._addDirty(surface.frameRect())
          surface.pixels = null
          surface.bufferRef = null
          surface._snapshot = null
          surface._snapshotStale = []
          surface.mapped = false
        } else {
          const sizeChanged = surface.width !== buffer.width ||
            surface.height !== buffer.height
          if (sizeChanged) compositor._addDirty(surface.frameRect())
          // SAB 共有バッファはコピーせず参照保持（ゼロコピー）。
          // release は次の commit で置き換わるまで遅らせる。
          // SAB でないバッファは登録時点でコピーが渡っているため
          // 参照保持してもクライアントの書き換えは見えず、従来どおり
          // 変換コピーして即 release する（単一バッファでも詰まらない）。
          const shared =
            buffer.pool.data.buffer instanceof SharedArrayBuffer
          if (shared) {
            surface.bufferRef = buffer
            surface.pixels = null
            buffer.released = false
            // スナップショットは寸法が同じなら前フレームを引き継ぎ、
            // damage 範囲だけ stale にする（変換は描画/present 時）。
            // 寸法変更・初回は全面 stale。
            const snap = surface._snapshot
            if (sizeChanged || snap == null ||
                snap.width !== buffer.width ||
                snap.height !== buffer.height) {
              surface._snapshot = null
              surface._snapshotStale = [{
                x: 0, y: 0, width: buffer.width, height: buffer.height
              }]
            } else if (commitDamage == null) {
              surface._snapshotStale = [{
                x: 0, y: 0, width: buffer.width, height: buffer.height
              }]
            } else {
              surface._snapshotStale = mergeRects([
                ...surface._snapshotStale, ...commitDamage
              ])
            }
          } else {
            // コピー経路も damage 範囲だけ変換する。前フレームの
            // pixels（SAB スナップショット含む）が同寸法で残っていれば
            // それを土台にする。
            const base = !sizeChanged && commitDamage != null &&
                surface.pixels != null &&
                surface.pixels.length === buffer.width * buffer.height * 4
              ? surface.pixels
              : !sizeChanged && commitDamage != null &&
                  surface._snapshot != null &&
                  surface._snapshot.width === buffer.width &&
                  surface._snapshot.height === buffer.height &&
                  surface._snapshotStale.length === 0
                ? surface._snapshot.pixels
                : null
            if (base != null) {
              for (const rect of commitDamage) {
                convertBufferRect(buffer, base, rect)
              }
              surface.pixels = base
            } else {
              surface.pixels = convertBuffer(buffer)
            }
            surface._snapshot = {
              width: buffer.width, height: buffer.height,
              pixels: surface.pixels
            }
            surface._snapshotStale = []
            surface.bufferRef = null
            client._releaseBuffer(buffer)
          }
          surface.width = buffer.width
          surface.height = buffer.height
          if (surface.role === 'toplevel' || surface.role === 'popup') {
            // 初期 configure を ack 済みで、最小化中でない場合のみ map
            surface.mapped = !surface.minimized &&
              surface.ackedSerial >= surface.configureSerial
          } else if (surface.role === 'cursor') {
            surface.mapped = false
            compositor._markCursorDirty()
          } else {
            surface.mapped = !surface.minimized
          }
          if (sizeChanged) surface._frameDirty = true
        }
        // 置き換わった保持バッファをここで release する
        if (previousHeld != null && previousHeld !== surface.bufferRef) {
          client._releaseBuffer(previousHeld)
        }
        if (surface.mapped !== wasMapped) {
          compositor._surfaceMappedChanged(surface)
        }
        if (surface.mapped && !wasMapped) {
          compositor._maybeAnnounceWindow(surface)
        }
      }
      if (!hadAttach && surface.bufferRef != null && commitDamage != null) {
        // attach 無しで保持バッファへ damage だけ来た場合も
        // スナップショット未反映範囲へ加える
        surface._snapshotStale = mergeRects([
          ...surface._snapshotStale, ...commitDamage
        ])
      }
      // damage: 明示されなければ全面、されればその矩形だけ
      if (surface.pendingDamage.length > 0) {
        surface.damageRects = surface.pendingDamage
      } else if (surface.damageRects == null || surface.damageRects.length === 0) {
        surface.damageRects = null
      }
      surface.pendingDamage = []
      if (compositor.renderingEnabled) {
        compositor.requestPresent()
      } else {
        // タブ閉鎖中: damage 蓄積のみでバッファを即 release し、
        // frame callback も即時完了させる（present の描画部は無効）
        compositor.present()
      }
    }
  },
  wl_shm: {
    create_pool(client, obj, id, [poolId, handle, size]) {
      const data = client.buffers.get(handle)
      if (data == null) {
        client._error(id, 0, `unregistered shared buffer handle ${handle}`)
        return
      }
      const pool = { data, size: Math.min(size, data.length) }
      client._createObject(poolId, 'wl_shm_pool', obj.version, { pool })
    }
  },
  wl_shm_pool: {
    create_buffer(client, obj, id,
      [bufferId, offset, width, height, stride, format]) {
      const buffer = {
        pool: obj.data.pool, offset, width, height, stride, format,
        objectId: bufferId, destroyed: false, released: false
      }
      client._createObject(bufferId, 'wl_buffer', 1, { buffer })
    },
    destroy(client, obj, id) { client.objects.delete(id) },
    resize(client, obj, id, [size]) {
      obj.data.pool.size = Math.min(size, obj.data.pool.data.length)
    }
  },
  wl_buffer: {
    destroy(client, obj, id) {
      obj.data.buffer.destroyed = true
      client.objects.delete(id)
    }
  },
  xdg_wm_base: {
    destroy(client, obj, id) {
      client.wmBaseIds = client.wmBaseIds.filter((x) => x !== id)
      client.objects.delete(id)
    },
    create_positioner(client, obj, id, [positionerId]) {
      client._createObject(positionerId, 'xdg_positioner', obj.version)
    },
    get_xdg_surface(client, obj, id, [xdgSurfaceId, surfaceId]) {
      const surface = client._surfaceOf(surfaceId)
      if (surface == null) {
        client._error(id, 0, `invalid surface ${surfaceId}`)
        return
      }
      surface.xdgSurfaceId = xdgSurfaceId
      client._createObject(xdgSurfaceId, 'xdg_surface', obj.version, { surface })
    },
    pong() {}
  },
  xdg_positioner: {
    destroy(client, obj, id) { client.objects.delete(id) }
  },
  xdg_surface: {
    destroy(client, obj, id) { client.objects.delete(id) },
    get_toplevel(client, obj, id, [toplevelId]) {
      const surface = obj.data.surface
      surface.role = 'toplevel'
      surface._windowAnnounced = false
      surface.toplevelId = toplevelId
      if (surface._taskbarSeq === 0) {
        surface._taskbarSeq = ++client.compositor._taskbarSeqCounter
      }
      client.compositor._markTaskbarDirty()
      client.compositor._placeToplevel(surface)
      client._createObject(toplevelId, 'xdg_toplevel', obj.version, { surface })
      client.sendToplevelConfigure(surface, 0, 0,
        [XDG_TOPLEVEL_STATE.ACTIVATED])
      client.sendPing()
    },
    get_popup(client, obj, id, [popupId]) {
      const surface = obj.data.surface
      surface.role = 'popup'
      surface._windowAnnounced = false
      client._createObject(popupId, 'xdg_popup', obj.version, { surface })
      const serial = client.compositor.nextSerial()
      surface.configureSerial = serial
      client.sendEvent(popupId, 'xdg_popup', 'configure',
        [surface.x, surface.y, surface.width, surface.height])
      client.sendEvent(id, 'xdg_surface', 'configure', [serial])
    },
    set_window_geometry() {},
    ack_configure(client, obj, id, [serial]) {
      const surface = obj.data.surface
      surface.ackedSerial = Math.max(surface.ackedSerial, serial)
      // ack 前に commit 済みだった場合はここで map する
      if (!surface.mapped && !surface.minimized && surface.hasContent &&
          (surface.role === 'toplevel' || surface.role === 'popup') &&
          surface.ackedSerial >= surface.configureSerial) {
        surface.mapped = true
        client.compositor._surfaceMappedChanged(surface)
        client.compositor._maybeAnnounceWindow(surface)
        client.compositor.requestPresent()
      }
    }
  },
  xdg_toplevel: {
    destroy(client, obj, id) {
      obj.data.surface.toplevelId = 0
      client.objects.delete(id)
    },
    set_parent() {},
    set_title(client, obj, id, [title]) {
      obj.data.surface.title = title ?? ''
      obj.data.surface._frameDirty = true
      client.compositor._markTaskbarDirty()
      client.compositor.requestRender()
    },
    set_app_id(client, obj, id, [appId]) {
      obj.data.surface.appId = appId ?? ''
      client.compositor._markTaskbarDirty()
      client.compositor.requestRender()
    },
    move(client, obj) {
      const compositor = client.compositor
      const surface = obj.data.surface
      compositor.raiseSurface(surface)
      if (!surface.maximized && !surface.fullscreen) {
        compositor._startDrag(surface, 'move', 0)
      }
    },
    resize(client, obj, id, [seatId, serial, edges]) {
      const compositor = client.compositor
      const surface = obj.data.surface
      compositor.raiseSurface(surface)
      if (!surface.maximized && !surface.fullscreen) {
        compositor._startDrag(surface, 'resize', edges)
      }
    },
    set_max_size(client, obj, id, [width, height]) {
      obj.data.surface.maxWidth = width
      obj.data.surface.maxHeight = height
    },
    set_min_size(client, obj, id, [width, height]) {
      obj.data.surface.minWidth = width
      obj.data.surface.minHeight = height
    },
    set_maximized(client, obj) {
      client.compositor.setMaximized(obj.data.surface, true)
    },
    unset_maximized(client, obj) {
      client.compositor.setMaximized(obj.data.surface, false)
    },
    set_fullscreen(client, obj, id, [outputId]) {
      const surface = obj.data.surface
      surface.fullscreenOutput = outputId !== 0
        ? client.objects.get(outputId)?.data.output ?? null : null
      client.compositor.setFullscreen(surface, true)
    },
    unset_fullscreen(client, obj) {
      client.compositor.setFullscreen(obj.data.surface, false)
    },
    set_minimized(client, obj) {
      client.compositor.setMinimized(obj.data.surface, true)
    }
  },
  xdg_popup: {
    destroy(client, obj, id) { client.objects.delete(id) }
  },
  wl_seat: {
    get_pointer(client, obj, id, [pointerId]) {
      client._createObject(pointerId, 'wl_pointer', obj.version)
      client.pointerIds.push(pointerId)
    },
    get_keyboard(client, obj, id, [keyboardId]) {
      client._createObject(keyboardId, 'wl_keyboard', obj.version)
      client.keyboardIds.push(keyboardId)
      // keymap 実体を共有バッファとして登録してから通知する。
      // 登録は輸送層が担う（ループバック/MessagePort は制御経路、
      // SAB はチャネル生成時に予約したサーバ用バッファへ書き込む）。
      client.onServerBuffer?.(KEYMAP_HANDLE, KEYMAP_BYTES)
      client.sendEvent(keyboardId, 'wl_keyboard', 'keymap',
        [KEYMAP_FORMAT.XKB_V1, KEYMAP_HANDLE, KEYMAP_BYTES.length])
      if (obj.version >= 4) {
        client.sendEvent(keyboardId, 'wl_keyboard', 'repeat_info', [25, 600])
      }
    },
    get_touch(client, obj, id, [touchId]) {
      client._createObject(touchId, 'wl_touch', obj.version)
      client.touchIds.push(touchId)
    },
    release(client, obj, id) { client.objects.delete(id) }
  },
  wl_pointer: {
    set_cursor(client, obj, id, [serial, surfaceId, hotspotX, hotspotY]) {
      const compositor = client.compositor
      compositor._markCursorDirty()
      if (surfaceId === 0) {
        // null surface = カーソル非表示
        compositor.cursor = { surface: null, hotspotX: 0, hotspotY: 0, client }
      } else {
        const surface = client._surfaceOf(surfaceId)
        if (surface == null) return
        surface.role = 'cursor'
        if (surface.mapped) {
          surface.mapped = false
          compositor._surfaceMappedChanged(surface)
        }
        compositor.cursor = { surface, hotspotX, hotspotY, client }
      }
      compositor._markCursorDirty()
      compositor.requestRender()
    },
    release(client, obj, id) {
      client.pointerIds = client.pointerIds.filter((x) => x !== id)
      client.objects.delete(id)
    }
  },
  wl_keyboard: {
    release(client, obj, id) {
      client.keyboardIds = client.keyboardIds.filter((x) => x !== id)
      client.objects.delete(id)
    }
  },
  wl_touch: {
    release(client, obj, id) {
      client.touchIds = client.touchIds.filter((x) => x !== id)
      client.objects.delete(id)
    }
  },
  wl_output: {
    release(client, obj, id) {
      client.outputIds = client.outputIds.filter((x) => x !== id)
      for (const surface of client.compositor.surfaces) {
        surface._enteredOutputs.delete(id)
      }
      client.objects.delete(id)
    }
  }
}

// --- canvas 入力 ---

// KeyboardEvent.code → evdev キーコード（最小限の対応表）
export const EVDEV_KEYS = (() => {
  const table = {
    Escape: 1, Backspace: 14, Tab: 15, Enter: 28, Space: 57,
    Minus: 12, Equal: 13, BracketLeft: 26, BracketRight: 27,
    Semicolon: 39, Quote: 40, Backquote: 41, Backslash: 43,
    Comma: 51, Period: 52, Slash: 53,
    ShiftLeft: 42, ShiftRight: 54, ControlLeft: 29, ControlRight: 97,
    AltLeft: 56, AltRight: 100, MetaLeft: 125, MetaRight: 126,
    CapsLock: 58, ArrowUp: 103, ArrowDown: 108, ArrowLeft: 105,
    ArrowRight: 106, Home: 102, End: 107, PageUp: 104, PageDown: 109,
    Insert: 110, Delete: 111
  }
  const digits = '1234567890'
  for (let i = 0; i < digits.length; i++) table[`Digit${digits[i]}`] = 2 + i
  const rows = [
    ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI',
     'KeyO', 'KeyP'],
    ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK',
     'KeyL'],
    ['KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM']
  ]
  const rowStarts = [16, 30, 44]
  rows.forEach((row, r) => row.forEach((code, i) => {
    table[code] = rowStarts[r] + i
  }))
  for (let i = 1; i <= 10; i++) table[`F${i}`] = 58 + i
  table.F11 = 87
  table.F12 = 88
  return table
})()

export function attachCanvasInput(canvas, compositor) {
  const listeners = []
  const on = (type, handler, options) => {
    canvas.addEventListener(type, handler, options)
    listeners.push([type, handler, options])
  }
  const pos = (event) => {
    // canvas は object-fit: contain で表示される前提で、
    // レターボックス分を差し引いて論理座標へ写す
    const rect = canvas.getBoundingClientRect()
    const scale = Math.min(rect.width / canvas.width,
      rect.height / canvas.height)
    const ox = rect.left + (rect.width - canvas.width * scale) / 2
    const oy = rect.top + (rect.height - canvas.height * scale) / 2
    return [(event.clientX - ox) / scale, (event.clientY - oy) / scale]
  }
  on('mousemove', (event) => {
    const [x, y] = pos(event)
    compositor.pointerMotion(x, y)
  })
  on('mousedown', (event) => {
    canvas.focus()
    const [x, y] = pos(event)
    compositor.pointerMotion(x, y)
    compositor.pointerButton(
      [BTN.LEFT, BTN.MIDDLE, BTN.RIGHT][event.button] ?? BTN.LEFT, true)
  })
  on('mouseup', (event) => {
    const [x, y] = pos(event)
    compositor.pointerMotion(x, y)
    compositor.pointerButton(
      [BTN.LEFT, BTN.MIDDLE, BTN.RIGHT][event.button] ?? BTN.LEFT, false)
  })
  on('mouseleave', () => compositor.pointerLeave())
  on('wheel', (event) => {
    event.preventDefault()
    compositor.pointerAxis(0, event.deltaY)
  }, { passive: false })
  on('contextmenu', (event) => event.preventDefault())
  on('keydown', (event) => {
    const code = EVDEV_KEYS[event.code]
    if (code != null) {
      event.preventDefault()
      compositor.key(code, true)
    }
  })
  on('keyup', (event) => {
    const code = EVDEV_KEYS[event.code]
    if (code != null) compositor.key(code, false)
  })
  const touchPos = (touch) => {
    const rect = canvas.getBoundingClientRect()
    return [
      (touch.clientX - rect.left) * (canvas.width / rect.width),
      (touch.clientY - rect.top) * (canvas.height / rect.height)
    ]
  }
  on('touchstart', (event) => {
    event.preventDefault()
    canvas.focus()
    for (const touch of event.changedTouches) {
      const [x, y] = touchPos(touch)
      compositor.touchDown(touch.identifier, x, y)
    }
  }, { passive: false })
  on('touchmove', (event) => {
    event.preventDefault()
    for (const touch of event.changedTouches) {
      const [x, y] = touchPos(touch)
      compositor.touchMotion(touch.identifier, x, y)
    }
  }, { passive: false })
  on('touchend', (event) => {
    event.preventDefault()
    for (const touch of event.changedTouches) {
      compositor.touchUp(touch.identifier)
    }
  }, { passive: false })
  on('touchcancel', (event) => {
    event.preventDefault()
    compositor.touchCancel()
  }, { passive: false })
  return () => {
    for (const [type, handler, options] of listeners) {
      canvas.removeEventListener(type, handler, options)
    }
    listeners.length = 0
  }
}
