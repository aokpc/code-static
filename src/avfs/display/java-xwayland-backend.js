// Java AWT/Swing → XWayland シム転送バックエンド（本採用経路）。
// copy 方式はフォールバックとして java-gui.js に残す。
//
// emscripten-forge openjdk21 の x11-wasm は、wasm 内 Xlib が JS
// バックエンドへ意味的呼び出し（createWindow/putImage/drawText 等）を
// 行う構造で、X プロトコルのバイト列は露出していない。ただし
// Module.x11WasmCreateBackend(module) がバックエンド差し替え点として
// 公開されているため、DOM canvas へ描く代わりに X プロトコルを
// 組み立てて XWayland シムへ送るバックエンドを注入できる。
//
// 描画は意味的呼び出しを OffscreenCanvas へ適用し、flush 時に
// damage 領域を PutImage でシムへ送る。ウィンドウ管理
// （create/map/configure/title/close）は X プロトコル経由で、
// 入力はシムの X イベントを module._X11WasmQueue* へ逆変換する。
import { XWaylandShim } from './xwayland-shim.js'

const ROOT_ID = 0x20
const ROOT_VISUAL = 0x21
const GC_ID = 0x400010
const WM_NAME = 39
const WM_PROTOCOLS_ATOM_HINT = 'WM_PROTOCOLS'

// X keycode（evdev+8）→ keysym の最小表。英数字と基本キーのみ。
const KEYSYM = (() => {
  const t = { 9: 0xff1b, 22: 0xff08, 23: 0xff09, 36: 0xff0d, 65: 0x20,
    50: 0xffe1, 62: 0xffe2, 37: 0xffe3, 105: 0xffe4, 64: 0xffe9,
    108: 0xffea, 111: 0xff52, 116: 0xff54, 113: 0xff51, 114: 0xff53,
    110: 0xff50, 115: 0xff57, 112: 0xff55, 117: 0xff56, 119: 0xffff }
  const digits = '1234567890'
  for (let i = 0; i < digits.length; i++) t[10 + i] = digits.charCodeAt(i)
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  const starts = [24, 38, 52]
  rows.forEach((row, r) => [...row].forEach((ch, i) => {
    t[starts[r] + i] = ch.charCodeAt(0)
  }))
  for (let i = 1; i <= 12; i++) t[(i <= 10 ? 66 + i : 84 + i)] = 0xffbe + i - 1
  return t
})()

function req(opcode, data, length, fill) {
  const buf = new Uint8Array(length)
  const view = new DataView(buf.buffer)
  buf[0] = opcode
  buf[1] = data
  view.setUint16(2, length / 4, true)
  fill?.(buf, view)
  return buf
}

const pad4 = (n) => (n + 3) & ~3

/**
 * バックエンドを作る。2つの接続形態:
 * - {compositor}: 同一スレッドの XWayland シムへ直接接続（ページ実行）
 * - {width, height, send}: X プロトコルバイト列を send(bytes) で外部
 *   （main thread のシム）へ送り、サーバ→クライアントは
 *   backend.onServerBytes(bytes) で受ける（Worker 実行）。
 *   OffscreenCanvas は Worker でも使えるため描画再現はそのまま動く。
 */
export function createXWaylandBackend({ compositor, width, height, send,
  log = () => {} }) {
  const shim = compositor ? new XWaylandShim(compositor) : null
  const stats = { calls: {}, events: {}, putImages: 0, errors: 0,
    titles: [] }
  const resources = new Map() // id -> {kind,parent,x,y,w,h,canvas,ctx,mapped,title,protocols,damage}
  let module = null
  let rootWindow = 0
  let rootW = compositor?.width ?? width ?? 800
  let rootH = compositor?.height ?? height ?? 450
  let drawStyle = { fontPixelSize: 12, fontFamily: 'sans-serif',
    backgroundPixel: 0xffffff, lineWidth: 1 }
  let clip = null
  let recvBuf = new Uint8Array(0)
  let setupDone = false
  let atoms = { WM_PROTOCOLS: 0, WM_DELETE_WINDOW: 0 }
  let atomSeq = 0
  const pendingAtoms = new Map() // seq -> name

  const conn = shim?.connect((bytes) => onServerBytes(bytes)) ?? null
  const sendBytes = conn ? (bytes) => conn.receive(bytes) : send

  function handshake() {
    const setup = new Uint8Array(12)
    setup[0] = 0x6c
    new DataView(setup.buffer).setUint16(2, 11, true)
    sendBytes(setup)
    // InternAtom WM_PROTOCOLS / WM_DELETE_WINDOW（seq 1,2）
    for (const name of ['WM_PROTOCOLS', 'WM_DELETE_WINDOW']) {
      atomSeq++
      pendingAtoms.set(atomSeq, name)
      const enc = new TextEncoder().encode(name)
      sendBytes(req(16, 0, 8 + pad4(enc.length), (buf, v) => {
        v.setUint16(4, enc.length, true)
        buf.set(enc, 8)
      }))
    }
    // CreateGC（PutImage 用）
    atomSeq++
    sendBytes(req(55, 0, 16, (buf, v) => {
      v.setUint32(4, GC_ID, true)
      v.setUint32(8, ROOT_ID, true)
      v.setUint32(12, 0, true)
    }))
  }

  function onServerBytes(bytes) {
    const merged = new Uint8Array(recvBuf.length + bytes.length)
    merged.set(recvBuf); merged.set(bytes, recvBuf.length)
    recvBuf = merged
    if (!setupDone) {
      if (recvBuf.length < 8) return
      const v = new DataView(recvBuf.buffer, recvBuf.byteOffset)
      const total = 8 + v.getUint16(6, true) * 4
      if (recvBuf.length < total) return
      recvBuf = recvBuf.subarray(total)
      setupDone = true
    }
    while (recvBuf.length >= 32) {
      const code = recvBuf[0]
      let size = 32
      const v = new DataView(recvBuf.buffer, recvBuf.byteOffset)
      if (code === 1 || code === 35) size = 32 + v.getUint32(4, true) * 4
      if (recvBuf.length < size) break
      const msg = recvBuf.subarray(0, size)
      recvBuf = recvBuf.subarray(size)
      handleServerMessage(code, msg)
    }
  }

  function handleServerMessage(code, msg) {
    const v = new DataView(msg.buffer, msg.byteOffset, msg.length)
    const detail = msg[1]
    const seq = v.getUint16(2, true)
    stats.events[code] = (stats.events[code] ?? 0) + 1
    if (code === 0) { stats.errors++; log(`xwayland error code=${detail} seq=${seq}`); return }
    if (code === 1) { // reply: InternAtom
      const name = pendingAtoms.get(seq)
      if (name) { atoms[name] = v.getUint32(8, true); pendingAtoms.delete(seq) }
      return
    }
    const time = v.getUint32(4, true)
    const rootX = v.getInt16(20, true)
    const rootY = v.getInt16(22, true)
    const state = v.getUint16(28, true)
    const q = (name) => module?.[name]
    if (code === 2 || code === 3) { // KeyPress/Release
      const keySym = KEYSYM[detail] ?? 0
      // 通常文字は DOM バックエンドでも key イベントではなく
      // テキストイベント（textarea input 経由）で配送される
      if (keySym >= 0x20 && keySym <= 0x7e) {
        q('_X11WasmQueueTextEventFields')?.(code, rootWindow, keySym, state, time)
      } else {
        const fields = q('_X11WasmQueueKeyEventFields')
        if (fields) fields(code, rootWindow, detail, keySym, state, rootX, rootY, time)
        else q('_X11WasmQueueKeyEvent')?.(code, rootWindow, keySym, state, time)
      }
    } else if (code === 4 || code === 5 || code === 6) {
      stats.lastPointer = { code, detail, rootX, rootY,
        eventWin: v.getUint32(12, true), eventX: v.getInt16(24, true),
        eventY: v.getInt16(26, true) }
      if ((code === 4) && (detail === 4 || detail === 5)) {
        q('_X11WasmQueueWheelEvent')?.(rootWindow,
          detail === 4 ? -120 : 120, state, rootX, rootY, time)
      } else {
        q('_X11WasmQueuePointerEvent')?.(code, rootWindow,
          code === 6 ? 0 : detail, state, rootX, rootY, time)
      }
    } else if (code === 7 || code === 8) { // Enter/Leave
      q('_X11WasmQueueCrossingEvent')?.(code, rootWindow, state, rootX, rootY, time)
    } else if (code === 9 || code === 10) { // FocusIn/Out
      const win = v.getUint32(12, true)
      q('_X11WasmQueueFocusEvent')?.(code, win || rootWindow, time)
    } else if (code === 33) { // ClientMessage: WM_DELETE_WINDOW
      const win = v.getUint32(4, true)
      const type = v.getUint32(8, true)
      const data0 = v.getUint32(12, true)
      log(`xwayland ClientMessage win=${win} type=${type} data0=${data0}`)
      if (type === atoms.WM_PROTOCOLS && data0 === atoms.WM_DELETE_WINDOW) {
        backend.requestWindowClose(win, time)
      }
    } else if (code === 22) { // ConfigureNotify
      const win = v.getUint32(8, true)
      const r = resources.get(win)
      if (r) {
        r.x = v.getInt16(16, true); r.y = v.getInt16(18, true)
        const w = v.getUint16(20, true), h = v.getUint16(22, true)
        if (w !== r.w || h !== r.h) resizeResource(r, w, h)
      }
    }
    // Expose(12) 等は描画済み backing があるため無視
  }

  function makeCanvas(w, h) {
    const canvas = new OffscreenCanvas(Math.max(1, w), Math.max(1, h))
    return { canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) }
  }

  function resizeResource(r, w, h) {
    const { canvas, ctx } = makeCanvas(w, h)
    ctx.drawImage(r.canvas, 0, 0)
    r.canvas = canvas; r.ctx = ctx; r.w = w; r.h = h
    markDamage(r, 0, 0, w, h)
  }

  function markDamage(r, x, y, w, h) {
    if (!r.damage) r.damage = { x, y, w, h }
    else {
      const x2 = Math.max(r.damage.x + r.damage.w, x + w)
      const y2 = Math.max(r.damage.y + r.damage.h, y + h)
      r.damage.x = Math.min(r.damage.x, x)
      r.damage.y = Math.min(r.damage.y, y)
      r.damage.w = x2 - r.damage.x
      r.damage.h = y2 - r.damage.y
    }
  }

  const css = (pixel) =>
    `rgb(${(pixel >> 16) & 255},${(pixel >> 8) & 255},${pixel & 255})`

  function flushResource(id, r) {
    if (!r.damage || r.kind !== 'window' || !r.mapped) return
    const d = r.damage
    r.damage = null
    const x = Math.max(0, d.x), y = Math.max(0, d.y)
    const w = Math.min(r.w - x, d.w), h = Math.min(r.h - y, d.h)
    if (w <= 0 || h <= 0) return
    const img = r.ctx.getImageData(x, y, w, h)
    const bytesPerLine = pad4(w * 4)
    const data = new Uint8Array(bytesPerLine * h)
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const s = (row * w + col) * 4
        const t = row * bytesPerLine + col * 4
        data[t] = img.data[s + 2]; data[t + 1] = img.data[s + 1]
        data[t + 2] = img.data[s]; data[t + 3] = 255
      }
    }
    stats.putImages++
    sendBytes(req(72, 2, 24 + data.length, (buf, v) => { // PutImage ZPixmap
      v.setUint32(4, id, true)
      v.setUint32(8, GC_ID, true)
      v.setUint16(12, w, true)
      v.setUint16(14, h, true)
      v.setInt16(16, x, true)
      v.setInt16(18, y, true)
      buf[20] = 0; buf[21] = 24
      buf.set(data, 24)
    }))
  }

  function setProperty(id, atom, type, format, data) {
    const unit = format / 8
    sendBytes(req(18, 0, 24 + pad4(data.length), (buf, v) => {
      v.setUint32(4, id, true)
      v.setUint32(8, atom, true)
      v.setUint32(12, type, true)
      buf[16] = format
      v.setUint32(20, data.length / unit, true)
      buf.set(data, 24)
    }))
  }

  const count = (name) => { stats.calls[name] = (stats.calls[name] ?? 0) + 1 }

  const backend = {
    stats, resources, shim,
    get module() { return module },
    attachModule(m) { module = m },
    // トランスポート形態: サーバ→クライアントのバイト列を受ける
    onServerBytes,
    close() { conn?.close() },

    init(width, height, rootXid) {
      count('init')
      rootWindow = rootXid
      // wasm 側は 1024x768 前提で init するが、ルート寸法は
      // コンポジタ寸法に合わせる（AWT の画面寸法・配置基準になる）
      rootW = compositor?.width ?? width ?? rootW
      rootH = compositor?.height ?? height ?? rootH
      stats.reportedRoot = { width, height }
      const { canvas, ctx } = makeCanvas(rootW, rootH)
      resources.set(rootXid, { kind: 'root', x: 0, y: 0, w: rootW, h: rootH,
        canvas, ctx, mapped: true, protocols: [] })
      handshake()
      log(`xwayland backend init root=${rootXid} ${rootW}x${rootH}`)
      return 1
    },
    getRootWidth() { return rootW },
    getRootHeight() { return rootH },
    getUserIdleTime() { return 0 },

    createWindow(id, parent, x, y, width, height, depth, eventMask, windowClass = 1) {
      count('createWindow')
      const { canvas, ctx } = makeCanvas(width, height)
      resources.set(id, { kind: 'window', parent, x, y, w: width, h: height,
        canvas, ctx, mapped: false, protocols: [], title: '' })
      const shimParent = parent === rootWindow ? ROOT_ID : parent
      const mask = (1 << 1) | (1 << 11) // background-pixel, event-mask
      sendBytes(req(1, depth || 24, 32 + 8, (buf, v) => {
        v.setUint32(4, id, true)
        v.setUint32(8, shimParent, true)
        v.setInt16(12, x, true); v.setInt16(14, y, true)
        v.setUint16(16, Math.max(1, width), true)
        v.setUint16(18, Math.max(1, height), true)
        v.setUint16(22, windowClass, true)
        v.setUint32(24, ROOT_VISUAL, true)
        v.setUint32(28, mask, true)
        v.setUint32(32, 0xffffff, true)
        v.setUint32(36, eventMask | 0x1c004f, true) // 入力+露出+構造を保証
      }))
      return 1
    },
    createPixmap(id, drawable, width, height, depth) {
      count('createPixmap')
      const { canvas, ctx } = makeCanvas(width, height)
      resources.set(id, { kind: 'pixmap', x: 0, y: 0, w: width, h: height,
        canvas, ctx, mapped: false, protocols: [] })
      return 1
    },
    destroyResource(id) {
      count('destroyResource')
      const r = resources.get(id)
      if (r?.kind === 'window') {
        sendBytes(req(4, 0, 8, (buf, v) => v.setUint32(4, id, true)))
      }
      resources.delete(id)
      return 1
    },
    mapWindow(id) {
      count('mapWindow')
      const r = resources.get(id)
      if (r) { r.mapped = true; markDamage(r, 0, 0, r.w, r.h) }
      sendBytes(req(8, 0, 8, (buf, v) => v.setUint32(4, id, true)))
      if (r) flushResource(id, r)
      return 1
    },
    unmapWindow(id) {
      count('unmapWindow')
      const r = resources.get(id)
      if (r) r.mapped = false
      sendBytes(req(10, 0, 8, (buf, v) => v.setUint32(4, id, true)))
      return 1
    },
    configureWindow(id, x, y, width, height, borderWidth, valueMask) {
      count('configureWindow')
      const r = resources.get(id)
      if (r) {
        if (valueMask & 1) r.x = x
        if (valueMask & 2) r.y = y
        if ((valueMask & 4) && width > 0 && width !== r.w ||
            (valueMask & 8) && height > 0 && height !== r.h) {
          resizeResource(r, (valueMask & 4) ? width : r.w,
            (valueMask & 8) ? height : r.h)
        }
      }
      sendBytes(req(12, 0, 12 + 16, (buf, v) => {
        v.setUint32(4, id, true)
        v.setUint16(8, valueMask & 0x7f, true)
        let off = 12
        const vals = [[1, x], [2, y], [4, width], [8, height],
          [16, borderWidth], [32, 0], [64, 0]]
        for (const [bit, val] of vals) {
          if (valueMask & bit) { v.setInt32(off, val, true); off += 4 }
        }
        v.setUint16(2, off / 4, true)
      }).subarray(0, 12 + 4 * [1,2,4,8,16,32,64]
        .filter((b) => valueMask & b).length))
      return 1
    },
    reparentWindow(id, parent, x, y) {
      count('reparentWindow')
      const r = resources.get(id)
      if (r) { r.parent = parent; r.x = x; r.y = y }
      sendBytes(req(7, 0, 16, (buf, v) => {
        v.setUint32(4, id, true)
        v.setUint32(8, parent === rootWindow ? ROOT_ID : parent, true)
        v.setInt16(12, x, true); v.setInt16(14, y, true)
      }))
      return 1
    },
    restackWindow() { count('restackWindow'); return 1 },

    setWindowTitle(id, title) {
      count('setWindowTitle')
      const r = resources.get(id)
      stats.titles.push(`${id}:${title}`)
      // AWT は WM_NAME にクラス名（例: sun.awt.X11.XFramePeer）を
      // 入れ、実タイトルは icon-name 側に入る。icon-name 受信後は
      // クラス名で WM_NAME を上書きしない（順序依存でタイトルが
      // クラス名になる問題の修正）。ドット区切りのクラス名らしい
      // 値も、実タイトル未受信なら仮置きのみで title には残さない
      const classLike = /^[\w$]+(\.[\w$]+)+$/.test(title)
      if (r?.iconName || classLike) return 1
      if (r) r.title = title
      setProperty(id, WM_NAME, 31, 8, new TextEncoder().encode(title))
      return 1
    },
    setWindowIconName(id, name) {
      count('setWindowIconName')
      const r = resources.get(id)
      if (r) { r.iconName = name; r.title = name }
      stats.titles.push(`icon:${id}:${name}`)
      setProperty(id, 37, 31, 8, new TextEncoder().encode(name))
      setProperty(id, WM_NAME, 31, 8, new TextEncoder().encode(name))
      return 1
    },
    setWindowProtocols(id, protocols) {
      count('setWindowProtocols')
      const r = resources.get(id)
      const list = Array.isArray(protocols) ? protocols
        : String(protocols ?? '').split(/[,\s]+/).filter(Boolean)
      if (r) r.protocols = list
      if (atoms.WM_PROTOCOLS && list.includes('WM_DELETE_WINDOW')) {
        const data = new Uint8Array(4)
        new DataView(data.buffer).setUint32(0, atoms.WM_DELETE_WINDOW, true)
        setProperty(id, atoms.WM_PROTOCOLS, 4, 32, data)
      }
      return 1
    },
    setWindowEventMask(id, eventMask) {
      count('setWindowEventMask')
      sendBytes(req(2, 0, 16, (buf, v) => { // ChangeWindowAttributes
        v.setUint32(4, id, true)
        v.setUint32(8, 1 << 11, true)
        v.setUint32(12, eventMask | 0x1c004f, true)
      }))
      return 1
    },

    // --- 描画（OffscreenCanvas へ適用、flush で PutImage） ---
    setDrawStyle(functionId, lineWidth, lineStyle, capStyle, joinStyle,
      dashOffset, dashLength, dashPattern, fillStyle, stipple, tile,
      tsOriginX, tsOriginY, backgroundPixel, fontPixelSize, fontFamily) {
      drawStyle = { functionId, lineWidth, backgroundPixel,
        fontPixelSize: fontPixelSize || 12,
        fontFamily: fontFamily || 'sans-serif' }
      return 1
    },
    setClipRect(enabled, x, y, width, height) {
      clip = enabled ? { x, y, width, height } : null
      return 1
    },
    setClipRects(enabled, rects) {
      clip = enabled && rects?.length
        ? { x: rects[0], y: rects[1], width: rects[2], height: rects[3] }
        : null
      return 1
    },
    setClipMask() { return 1 },
    clearWindow(id) {
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.fillStyle = css(drawStyle.backgroundPixel)
      r.ctx.fillRect(0, 0, r.w, r.h)
      markDamage(r, 0, 0, r.w, r.h)
      return 1
    },
    clearWindowArea(id, x, y, width, height) {
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.fillStyle = css(drawStyle.backgroundPixel)
      r.ctx.fillRect(x, y, width, height)
      markDamage(r, x, y, width, height)
      return 1
    },
    drawRectangle(id, pixel, x, y, width, height, fill) {
      count('drawRectangle')
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.fillStyle = css(pixel); r.ctx.strokeStyle = css(pixel)
      if (fill) r.ctx.fillRect(x, y, width, height)
      else r.ctx.strokeRect(x + 0.5, y + 0.5, width, height)
      markDamage(r, x, y, width + 1, height + 1)
      return 1
    },
    drawLine(id, pixel, x1, y1, x2, y2) {
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.strokeStyle = css(pixel)
      r.ctx.lineWidth = Math.max(1, drawStyle.lineWidth || 1)
      r.ctx.beginPath(); r.ctx.moveTo(x1 + 0.5, y1 + 0.5)
      r.ctx.lineTo(x2 + 0.5, y2 + 0.5); r.ctx.stroke()
      markDamage(r, Math.min(x1, x2), Math.min(y1, y2),
        Math.abs(x2 - x1) + 1, Math.abs(y2 - y1) + 1)
      return 1
    },
    drawArc(id, pixel, x, y, width, height, angle1, angle2, fill) {
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.fillStyle = css(pixel); r.ctx.strokeStyle = css(pixel)
      r.ctx.beginPath()
      r.ctx.ellipse(x + width / 2, y + height / 2, width / 2, height / 2,
        0, -angle1 * Math.PI / 180, -(angle1 + angle2) * Math.PI / 180,
        angle2 < 0)
      if (fill) r.ctx.fill(); else r.ctx.stroke()
      markDamage(r, x, y, width, height)
      return 1
    },
    fillPolygon(id, pixel, points) {
      const r = resources.get(id)
      if (!r || !points?.length) return 0
      r.ctx.fillStyle = css(pixel)
      r.ctx.beginPath()
      r.ctx.moveTo(points[0], points[1])
      for (let i = 2; i + 1 < points.length; i += 2) {
        r.ctx.lineTo(points[i], points[i + 1])
      }
      r.ctx.closePath(); r.ctx.fill()
      markDamage(r, 0, 0, r.w, r.h)
      return 1
    },
    drawText(id, pixel, x, y, text) {
      count('drawText')
      const r = resources.get(id)
      if (!r) return 0
      r.ctx.fillStyle = css(pixel)
      r.ctx.font = `${drawStyle.fontPixelSize}px ${drawStyle.fontFamily}`
      r.ctx.fillText(text, x, y)
      markDamage(r, x, y - drawStyle.fontPixelSize,
        r.ctx.measureText(text).width + 2, drawStyle.fontPixelSize + 4)
      return 1
    },
    measureText(fontPixelSize, fontFamily, text) {
      if (!text?.length) return 0
      const { ctx } = makeCanvas(1, 1)
      ctx.font = `${fontPixelSize}px ${fontFamily}`
      return Math.round(ctx.measureText(text).width)
    },
    textRunWidths(fontPixelSize, fontFamily, text) {
      const { ctx } = makeCanvas(1, 1)
      ctx.font = `${fontPixelSize}px ${fontFamily}`
      const widths = [0]
      for (let i = 1; i <= text.length; i++) {
        widths.push(Math.round(ctx.measureText(text.slice(0, i)).width))
      }
      return widths
    },
    putImage(id, bytes, srcX, srcY, destX, destY, width, height,
      bytesPerLine, bitsPerPixel) {
      count('putImage')
      const r = resources.get(id)
      if (!r || !bytes) return 0
      const img = r.ctx.createImageData(width, height)
      const bpp = Math.max(1, Math.floor(bitsPerPixel / 8))
      for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
          const s = (srcY + row) * bytesPerLine + (srcX + col) * bpp
          const t = (row * width + col) * 4
          if (bitsPerPixel >= 24) {
            img.data[t] = bytes[s + 2]; img.data[t + 1] = bytes[s + 1]
            img.data[t + 2] = bytes[s]; img.data[t + 3] = 255
          } else {
            const g = bytes[s] ?? 0
            img.data[t] = g; img.data[t + 1] = g; img.data[t + 2] = g
            img.data[t + 3] = 255
          }
        }
      }
      r.ctx.putImageData(img, destX, destY)
      markDamage(r, destX, destY, width, height)
      return 1
    },
    getImage(id, srcX, srcY, width, height, bytes, bytesPerLine, bitsPerPixel) {
      const r = resources.get(id)
      if (!r || !bytes) return 0
      bytes.fill(0)
      const w = Math.min(width, r.w - srcX), h = Math.min(height, r.h - srcY)
      if (w <= 0 || h <= 0) return 0
      const img = r.ctx.getImageData(srcX, srcY, w, h)
      const bpp = Math.max(1, Math.floor(bitsPerPixel / 8))
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
          const s = (row * w + col) * 4
          const t = row * bytesPerLine + col * bpp
          if (bitsPerPixel >= 24) {
            bytes[t] = img.data[s + 2]; bytes[t + 1] = img.data[s + 1]
            bytes[t + 2] = img.data[s]; if (bpp > 3) bytes[t + 3] = 255
          } else bytes[t] = img.data[s]
        }
      }
      return 1
    },
    copyArea(source, target, srcX, srcY, width, height, destX, destY) {
      count('copyArea')
      const s = resources.get(source), t = resources.get(target)
      if (!s || !t) return 0
      t.ctx.drawImage(s.canvas, srcX, srcY, width, height,
        destX, destY, width, height)
      markDamage(t, destX, destY, width, height)
      return 1
    },
    copyPlane(source, target, srcX, srcY, width, height, destX, destY,
      foreground, background) {
      const s = resources.get(source), t = resources.get(target)
      if (!s || !t) return 0
      const img = s.ctx.getImageData(srcX, srcY, width, height)
      for (let i = 0; i < img.data.length; i += 4) {
        const on = img.data[i] > 127
        const p = on ? foreground : background
        img.data[i] = (p >> 16) & 255; img.data[i + 1] = (p >> 8) & 255
        img.data[i + 2] = p & 255; img.data[i + 3] = 255
      }
      t.ctx.putImageData(img, destX, destY)
      markDamage(t, destX, destY, width, height)
      return 1
    },
    flush() {
      count('flush')
      for (const [id, r] of resources) flushResource(id, r)
      return 1
    },

    // --- close 要求（シム装飾ボタン / killJavaGui 共通） ---
    requestWindowClose(id, time = 0) {
      const r = resources.get(id)
      const queue = module?.['_X11WasmQueueWindowProtocol']
      if (!r || !queue) return 0
      const enc = new TextEncoder().encode('WM_DELETE_WINDOW')
      const ptr = module._malloc(enc.length + 1)
      module.HEAPU8.set(enc, ptr)
      module.HEAPU8[ptr + enc.length] = 0
      const result = queue(id, ptr, enc.length, time)
      module._free(ptr)
      return result
    },
    configureWindowManager(id, x, y, width, height, mask) {
      // コンポジタ側リサイズはシム経由（ConfigureWindow）で届くため、
      // ここでは X 側へ直接伝える
      return backend.configureWindow(id, x, y, width, height, 0, mask)
    },
    flushInputText() { return 1 }
  }

  // 残りの必須メソッドは受理のみ（戻り値 0/1）
  const stubs = ['bell', 'cancelComposition', 'clearWindowMetadata',
    'createCursor', 'focusInput', 'forceScreenSaver', 'setClipboardText',
    'setHostAccessControl', 'setInputContext', 'setKeyboardGrabState',
    'setManagerGeometryOwned', 'setPointerGrabCursor',
    'setPointerGrabState', 'setPointerState', 'setRequestState',
    'setScreenSaverSettings', 'setScreenSaverSuspended',
    'setSelectionOwner', 'setServerGrabState', 'setSynchronizeState',
    'setWindowAlpha', 'setWindowAttributes', 'setWindowClassHint',
    'setWindowClientMachine', 'setWindowColormap',
    'setWindowColormapWindows', 'setWindowCommand', 'setWindowIconPhoto',
    'setWindowIconSizes', 'setWindowSizeHints',
    'setWindowStandardColormaps', 'setWindowState', 'setWindowStyle',
    'setWindowTransientFor', 'setWindowTypes', 'setWindowWMHints',
    'setWindowWmState', 'setWindowZoomHints', 'warpPointer']
  for (const name of stubs) {
    if (!backend[name]) backend[name] = () => { count(name); return 1 }
  }
  return backend
}

/**
 * Worker 内 Java バックエンドからの X プロトコル中継ポートを、
 * main thread の XWayland シムへ接続する。
 * port のメッセージは Uint8Array（クライアント→サーバ）で、
 * サーバ→クライアントも Uint8Array で返す。{type:'close'} で切断。
 * 戻り値の close() はシム接続を閉じ全 surface を破棄する
 * （Worker kill 時に呼ぶ）。
 */
export function attachJavaDisplayPort(port, compositor, { shim } = {}) {
  const xshim = shim ?? new XWaylandShim(compositor)
  const conn = xshim.connect((bytes) => {
    const copy = new Uint8Array(bytes)
    port.postMessage(copy, [copy.buffer])
  })
  port.onmessage = (event) => {
    const data = event.data
    if (data?.type === 'close') { conn.close(); return }
    conn.receive(data instanceof Uint8Array ? data : new Uint8Array(data))
  }
  port.start?.()
  return { shim: xshim, conn, close: () => conn.close() }
}
