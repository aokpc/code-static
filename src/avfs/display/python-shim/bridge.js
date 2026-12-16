// Python シム（cv2 / tkinter）用 JS ブリッジ。
//
// Python Worker 内で動き、SAB リング輸送層の上で同期 Wayland クライアント
// としてコンポジタ核に接続する。Python がブロック中（waitKey / mainloop）
// でも入力を受けられるよう、イベント待ちは SAB リング上で Atomics.wait
// する。Python 側へは builtins.__avfs_display_bridge__ として渡され、
// _avfs_display.py がラップする。
//
// wl_shm pool はチャネル生成時に登録された単一の共有バッファ
// （poolSab、ハンドル poolHandle）を全ウィンドウで切り分けて使う
// （fd 受け渡しの置換方式上、後からバッファを登録できないため）。
// ホスト側の用意:
//   const poolSab = new SharedArrayBuffer(64 * 1024 * 1024)
//   const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
//   attachSabChannel(compositor, channel)
//   init メッセージに display: { c2s: channel.c2s, s2c: channel.s2c,
//                                poolSab, poolHandle: 1 } を入れる

import { encodeMessage, MessageStream } from '../wire.js'
import { INTERFACES, SHM_FORMAT } from '../protocol.js'
import { SabRingWriter } from '../transport.js'

const RING_HEADER_INTS = 4

/** タイムアウト付きブロッキング read ができる SAB リングリーダ。 */
class TimedRingReader {
  constructor(sab) {
    this.header = new Int32Array(sab, 0, RING_HEADER_INTS)
    this.data = new Uint8Array(sab, RING_HEADER_INTS * 4)
  }

  get capacity() { return this.data.length }
  get available() {
    return Atomics.load(this.header, 0) - Atomics.load(this.header, 1)
  }
  get closed() { return Atomics.load(this.header, 2) !== 0 }

  #take(max) {
    const n = Math.min(max, this.available)
    if (n <= 0) return new Uint8Array(0)
    const readPos = Atomics.load(this.header, 1)
    const start = readPos % this.capacity
    const first = Math.min(n, this.capacity - start)
    const out = new Uint8Array(n)
    out.set(this.data.subarray(start, start + first), 0)
    if (n > first) out.set(this.data.subarray(0, n - first), first)
    Atomics.store(this.header, 1, readPos + n)
    Atomics.notify(this.header, 1)
    return out
  }

  /** timeoutMs まで待って読む。timeoutMs < 0 は無期限。空 = タイムアウト/EOF。 */
  read(timeoutMs) {
    const deadline = timeoutMs < 0 ? Infinity : Date.now() + timeoutMs
    while (this.available === 0 && !this.closed) {
      const remain = deadline - Date.now()
      if (remain <= 0) return new Uint8Array(0)
      Atomics.wait(this.header, 0, Atomics.load(this.header, 0),
        remain === Infinity ? undefined : remain)
    }
    return this.#take(this.capacity)
  }
}

export class DisplayBridge {
  /**
   * @param {{c2s: SharedArrayBuffer, s2c: SharedArrayBuffer,
   *          poolSab: SharedArrayBuffer, poolHandle?: number}} channel
   */
  constructor({ c2s, s2c, poolSab, poolHandle = 1 }) {
    this.writer = new SabRingWriter(c2s)
    this.reader = new TimedRingReader(s2c)
    this.pool = new Uint8Array(poolSab)
    this.poolHandle = poolHandle
    this.stream = new MessageStream()
    this.objects = new Map([[1, { interface: 'wl_display', version: 1 }]])
    this.nextId = 2
    this.globals = new Map()
    this.events = [] // Python へ渡す入力イベント列
    this.windows = new Map() // winId -> window record
    this.surfaceToWin = new Map()
    this.nextWinId = 1
    this.pointerWin = null
    this.pointerX = 0
    this.pointerY = 0
    this.keyboardWin = null
    this.modifiers = 0
    this.connected = false
    this.poolId = null
    // pool アロケータ（バンプ + フリーリスト）
    this.poolBump = 0
    this.poolFree = []
  }

  // --- ワイヤ層 ---

  _request(id, requestName, args = []) {
    const obj = this.objects.get(id)
    if (obj == null) throw new Error(`unknown object ${id}`)
    const requests = INTERFACES[obj.interface].requests
    const opcode = requests.findIndex((r) => r.name === requestName)
    if (opcode < 0) throw new Error(`no request ${obj.interface}.${requestName}`)
    const request = requests[opcode]
    const fullArgs = [...args]
    let newId = null
    const newIdIndex = request.signature.indexOf('n')
    if (newIdIndex >= 0) {
      newId = this.nextId++
      fullArgs.splice(newIdIndex, 0, newId)
      if (request.creates != null) {
        this.objects.set(newId, { interface: request.creates, version: obj.version })
      }
    }
    this.writer.write(encodeMessage(id, opcode, request.signature, fullArgs))
    return newId
  }

  _bind(interfaceName) {
    const global = this.globals.get(interfaceName)
    if (global == null) throw new Error(`global not found: ${interfaceName}`)
    const version = Math.min(global.version, INTERFACES[interfaceName].version)
    const newId = this.nextId++
    this.objects.set(newId, { interface: interfaceName, version })
    this.writer.write(encodeMessage(
      this.registryId, 0, 'usun', [global.name, interfaceName, version, newId]))
    return newId
  }

  /** 届いているイベントを処理する。timeoutMs まで最初の到着を待つ。 */
  _pump(timeoutMs) {
    let chunk = this.reader.read(timeoutMs)
    while (chunk.length > 0) {
      this.stream.push(chunk)
      for (;;) {
        const msg = this.stream.next((id, opcode) => {
          const obj = this.objects.get(id)
          return obj == null ? null
            : INTERFACES[obj.interface].events[opcode]?.signature ?? null
        })
        if (msg == null) break
        this._dispatch(msg)
      }
      chunk = this.reader.read(0)
    }
  }

  _dispatch({ id, opcode, args }) {
    const obj = this.objects.get(id)
    if (obj == null) return
    const event = INTERFACES[obj.interface].events[opcode]
    if (event == null) return
    const name = event.name
    switch (`${obj.interface}.${name}`) {
      case 'wl_registry.global':
        this.globals.set(args[1], { name: args[0], version: args[2] })
        break
      case 'wl_display.delete_id':
        this.objects.delete(args[0])
        break
      case 'wl_display.error':
        this.events.push({ type: 'error', object: args[0], code: args[1], message: args[2] })
        break
      case 'wl_callback.done':
        this._callbackDone?.(id, args[0])
        break
      case 'xdg_wm_base.ping':
        this._request(id, 'pong', [args[0]])
        break
      case 'xdg_surface.configure': {
        this._request(id, 'ack_configure', [args[0]])
        const win = [...this.windows.values()]
          .find((w) => w.xdgSurfaceId === id)
        if (win != null) win.configured = true
        break
      }
      case 'xdg_toplevel.configure': {
        const win = [...this.windows.values()]
          .find((w) => w.toplevelId === id)
        if (win != null && args[0] > 0 && args[1] > 0 &&
            (args[0] !== win.width || args[1] !== win.height)) {
          this.events.push({
            type: 'configure', win: win.winId,
            width: args[0], height: args[1]
          })
        }
        break
      }
      case 'xdg_toplevel.close': {
        const win = [...this.windows.values()]
          .find((w) => w.toplevelId === id)
        if (win != null) this.events.push({ type: 'close', win: win.winId })
        break
      }
      case 'wl_buffer.release': {
        for (const win of this.windows.values()) {
          const i = win.bufferIds.indexOf(id)
          if (i >= 0) win.released[i] = true
        }
        break
      }
      case 'wl_pointer.enter':
        this.pointerWin = this.surfaceToWin.get(args[1]) ?? null
        this.pointerX = args[2]
        this.pointerY = args[3]
        this.events.push({ type: 'pointer-enter', win: this.pointerWin, x: args[2], y: args[3] })
        break
      case 'wl_pointer.leave':
        this.events.push({
          type: 'pointer-leave',
          win: this.surfaceToWin.get(args[1]) ?? null
        })
        this.pointerWin = null
        break
      case 'wl_pointer.motion':
        this.pointerX = args[1]
        this.pointerY = args[2]
        this.events.push({ type: 'motion', win: this.pointerWin, x: args[1], y: args[2] })
        break
      case 'wl_pointer.button':
        this.events.push({
          type: 'button', win: this.pointerWin,
          x: this.pointerX, y: this.pointerY,
          button: args[2], state: args[3]
        })
        break
      case 'wl_pointer.axis':
        this.events.push({
          type: 'axis', win: this.pointerWin,
          x: this.pointerX, y: this.pointerY,
          axis: args[1], value: args[2]
        })
        break
      case 'wl_keyboard.enter':
        this.keyboardWin = this.surfaceToWin.get(args[1]) ?? null
        break
      case 'wl_keyboard.leave':
        this.keyboardWin = null
        break
      case 'wl_keyboard.key':
        this.events.push({
          type: 'key', win: this.keyboardWin,
          key: args[2], state: args[3], modifiers: this.modifiers
        })
        break
      case 'wl_keyboard.modifiers':
        this.modifiers = args[1]
        break
      default:
        break
    }
  }

  _roundtrip(timeoutMs = 5000) {
    const callbackId = this._request(1, 'sync')
    let done = false
    const prev = this._callbackDone
    this._callbackDone = (id) => { if (id === callbackId) done = true }
    const deadline = Date.now() + timeoutMs
    try {
      while (!done && Date.now() < deadline) {
        this._pump(Math.max(0, deadline - Date.now()))
      }
    } finally {
      this._callbackDone = prev
    }
    if (!done) throw new Error('display roundtrip timeout (compositor not responding)')
  }

  connect() {
    if (this.connected) return
    this.registryId = this._request(1, 'get_registry')
    this._roundtrip()
    this.compositorId = this._bind('wl_compositor')
    this.shmId = this._bind('wl_shm')
    this.wmBaseId = this._bind('xdg_wm_base')
    this.seatId = this._bind('wl_seat')
    this.pointerId = this._request(this.seatId, 'get_pointer')
    this.keyboardId = this._request(this.seatId, 'get_keyboard')
    this.poolId = this._request(
      this.shmId, 'create_pool', [this.poolHandle, this.pool.length])
    this._roundtrip()
    this.connected = true
  }

  // --- pool アロケータ ---

  _alloc(size) {
    const aligned = (size + 63) & ~63
    // best-fit: 拡大リサイズの繰り返しで小さい空きを先に消費して
    // 大きい空きを残す。空きは _free で隣接結合済み。
    let freeIndex = -1
    for (let i = 0; i < this.poolFree.length; i++) {
      const b = this.poolFree[i]
      if (b.size >= aligned &&
          (freeIndex < 0 || b.size < this.poolFree[freeIndex].size)) {
        freeIndex = i
      }
    }
    if (freeIndex >= 0) {
      const block = this.poolFree.splice(freeIndex, 1)[0]
      if (block.size > aligned + 4096) {
        this._free(
          { offset: block.offset + aligned, size: block.size - aligned })
        return { offset: block.offset, size: aligned }
      }
      return block
    }
    if (this.poolBump + aligned > this.pool.length) {
      throw new Error(
        `display pool exhausted (${this.pool.length} bytes); ` +
        'host must provide a larger poolSab')
    }
    const block = { offset: this.poolBump, size: aligned }
    this.poolBump += aligned
    return block
  }

  _free(block) {
    if (block == null) return
    // offset 順に挿入し、隣接ブロックを結合する。結合しないと
    // 拡大リサイズのたびに旧領域（新寸法より小さい）だけが空きに
    // 溜まり、再利用できないまま bump が進んで pool を枯渇させる。
    let { offset, size } = block
    let i = 0
    while (i < this.poolFree.length &&
           this.poolFree[i].offset < offset) i++
    const prev = this.poolFree[i - 1]
    if (prev != null && prev.offset + prev.size === offset) {
      offset = prev.offset
      size += prev.size
      this.poolFree.splice(i - 1, 1)
      i--
    }
    const next = this.poolFree[i]
    if (next != null && offset + size === next.offset) {
      size += next.size
      this.poolFree.splice(i, 1)
    }
    if (offset + size === this.poolBump) {
      // 末尾まで空いた分は bump を戻して再利用可能にする
      this.poolBump = offset
      return
    }
    this.poolFree.splice(i, 0, { offset, size })
  }

  _createBufferObjects(width, height, region) {
    const stride = width * 4
    const frameSize = stride * height
    return [0, 1].map((i) => this._request(
      this.poolId, 'create_buffer',
      [region.offset + i * frameSize, width, height,
        stride, SHM_FORMAT.ARGB8888]))
  }

  _makeBuffers(win) {
    const frameSize = win.width * 4 * win.height
    win.region = this._alloc(frameSize * 2)
    win.bufferIds = this._createBufferObjects(win.width, win.height, win.region)
    win.released = [true, true]
    win.current = 0
    win.frameSize = frameSize
  }

  _destroyBufferObjects(bufferIds) {
    for (const bufferId of bufferIds ?? []) {
      this._request(bufferId, 'destroy')
      this.objects.delete(bufferId)
    }
  }

  _dropBuffers(win) {
    this._destroyBufferObjects(win.bufferIds)
    this._free(win.region)
    win.bufferIds = []
    win.region = null
  }

  // --- Python 向け API ---

  createWindow(width, height, title = '') {
    this.connect()
    const surfaceId = this._request(this.compositorId, 'create_surface')
    const xdgSurfaceId = this._request(
      this.wmBaseId, 'get_xdg_surface', [surfaceId])
    const toplevelId = this._request(xdgSurfaceId, 'get_toplevel')
    if (title) this._request(toplevelId, 'set_title', [String(title)])
    const winId = this.nextWinId++
    const win = {
      winId, surfaceId, xdgSurfaceId, toplevelId,
      width, height, configured: false
    }
    this.windows.set(winId, win)
    this.surfaceToWin.set(surfaceId, winId)
    try {
      this._makeBuffers(win)
    } catch (e) {
      this.windows.delete(winId)
      this.surfaceToWin.delete(surfaceId)
      throw e
    }
    // 初期 configure を ack するまで commit は map されない
    const deadline = Date.now() + 5000
    while (!win.configured && Date.now() < deadline) {
      this._pump(Math.max(0, deadline - Date.now()))
    }
    if (!win.configured) throw new Error('display configure timeout')
    return winId
  }

  /**
   * BGRA8888（ARGB8888 のメモリ順）ピクセル列を描いて commit する。
   * width/height が渡されバッファ寸法と違う場合は先にリサイズを
   * 試みる。リサイズできなくても（pool 不足等）例外にせず、
   * 行単位で切り捨て／余白埋めして現寸法で描く。configure 通知と
   * 描画寸法のずれでプロセスを落とさないため。
   */
  drawWindow(winId, bgra, width = 0, height = 0) {
    const win = this.windows.get(winId)
    if (win == null) throw new Error(`unknown window ${winId}`)
    const bytes = bgra instanceof Uint8Array ? bgra
      : new Uint8Array(bgra)
    if (width > 0 && height > 0 &&
        (width !== win.width || height !== win.height)) {
      this.resizeWindow(winId, width, height)
    }
    this._pump(0)
    const i = win.released[win.current] ? win.current : 1 - win.current
    win.current = 1 - i
    win.released[i] = false
    const base = win.region.offset + i * win.frameSize
    if (bytes.length === win.frameSize) {
      this.pool.set(bytes, base)
    } else if (width > 0 && height > 0) {
      const srcStride = width * 4
      const dstStride = win.width * 4
      const copyW = Math.min(srcStride, dstStride)
      const copyH = Math.min(height, win.height)
      this.pool.fill(0, base, base + win.frameSize)
      for (let y = 0; y < copyH; y++) {
        const src = bytes.subarray(y * srcStride, y * srcStride + copyW)
        this.pool.set(src, base + y * dstStride)
      }
    } else {
      const n = Math.min(bytes.length, win.frameSize)
      this.pool.fill(0, base, base + win.frameSize)
      this.pool.set(bytes.subarray(0, n), base)
    }
    this._request(win.surfaceId, 'attach', [win.bufferIds[i], 0, 0])
    this._request(win.surfaceId, 'damage', [0, 0, win.width, win.height])
    this._request(win.surfaceId, 'commit')
  }

  /**
   * バッファ寸法を変更する。確保できなければ旧寸法のまま false を
   * 返し、ウィンドウを使える状態に保つ（例外で落とさない）。
   */
  resizeWindow(winId, width, height) {
    const win = this.windows.get(winId)
    if (win == null) throw new Error(`unknown window ${winId}`)
    width = Math.max(1, Math.floor(width))
    height = Math.max(1, Math.floor(height))
    if (win.width === width && win.height === height) return true
    const frameSize = width * 4 * height
    const needed = (frameSize * 2 + 63) & ~63
    if (win.region != null && needed > win.region.size) {
      // 領域の直後が空き／未使用ならその場で拡張する。拡大を
      // 繰り返すと空きと現領域が交互に並んで断片化し、合計では
      // 足りても連続確保できないため。
      const deficit = needed - win.region.size
      const end = win.region.offset + win.region.size
      const nextIndex = this.poolFree.findIndex((b) => b.offset === end)
      if (nextIndex >= 0 && this.poolFree[nextIndex].size >= deficit) {
        const next = this.poolFree.splice(nextIndex, 1)[0]
        win.region = { offset: win.region.offset, size: needed }
        if (next.size > deficit) {
          this._free({ offset: end + deficit, size: next.size - deficit })
        }
      } else if (end === this.poolBump &&
                 this.pool.length - this.poolBump >= deficit) {
        this.poolBump += deficit
        win.region = { offset: win.region.offset, size: needed }
      }
    }
    if (win.region != null && needed <= win.region.size) {
      // 既存領域に収まる場合は領域を再利用する
      const oldIds = win.bufferIds
      win.bufferIds = this._createBufferObjects(width, height, win.region)
      this._destroyBufferObjects(oldIds)
    } else {
      let region = null
      try {
        region = this._alloc(frameSize * 2)
      } catch {
        // 断片化で連続確保できない場合は旧領域を先に解放して
        // 再試行する。解放で隣接空きと結合すれば確保できることが
        // 多い。それでも駄目なら旧寸法で作り直して false。
        const oldIds = win.bufferIds
        const oldRegion = win.region
        const oldFrameSize = win.frameSize
        this._destroyBufferObjects(oldIds)
        this._free(oldRegion)
        try {
          region = this._alloc(frameSize * 2)
        } catch {
          win.region = this._alloc(oldFrameSize * 2)
          win.bufferIds = this._createBufferObjects(
            win.width, win.height, win.region)
          win.released = [true, true]
          win.current = 0
          return false
        }
        win.bufferIds = this._createBufferObjects(width, height, region)
        win.region = region
        win.width = width
        win.height = height
        win.frameSize = frameSize
        win.released = [true, true]
        win.current = 0
        return true
      }
      const oldIds = win.bufferIds
      const oldRegion = win.region
      win.bufferIds = this._createBufferObjects(width, height, region)
      win.region = region
      this._destroyBufferObjects(oldIds)
      this._free(oldRegion)
    }
    win.width = width
    win.height = height
    win.frameSize = frameSize
    win.released = [true, true]
    win.current = 0
    return true
  }

  setTitle(winId, title) {
    const win = this.windows.get(winId)
    if (win != null) this._request(win.toplevelId, 'set_title', [String(title)])
  }

  destroyWindow(winId) {
    const win = this.windows.get(winId)
    if (win == null) return
    this._dropBuffers(win)
    this._request(win.toplevelId, 'destroy')
    this._request(win.xdgSurfaceId, 'destroy')
    this._request(win.surfaceId, 'destroy')
    this.objects.delete(win.toplevelId)
    this.objects.delete(win.xdgSurfaceId)
    this.objects.delete(win.surfaceId)
    this.surfaceToWin.delete(win.surfaceId)
    this.windows.delete(winId)
    this._pump(0)
  }

  /**
   * 入力イベントを待つ。timeoutMs < 0 は無期限、0 は即時。
   * 戻り値は JSON 文字列（Python 側で json.loads する）。
   */
  pollEvents(timeoutMs) {
    if (this.events.length === 0) this._pump(timeoutMs)
    else this._pump(0)
    const out = this.events
    this.events = []
    return JSON.stringify(out)
  }

  /** 接続は保ったまま全ウィンドウを閉じる（カーネル再起動用）。 */
  destroyAllWindows() {
    for (const winId of [...this.windows.keys()]) this.destroyWindow(winId)
  }

  close() {
    this.destroyAllWindows()
    this.writer.close()
  }
}
