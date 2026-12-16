// ワイヤプロトコルを直接話す JS クライアント。
// テストと demo 用。将来の C クライアント（libwayland パッチ版）が
// 同じバイト列を話す想定で、ここはその参照実装でもある。

import { encodeMessage, MessageStream } from './wire.js'
import { INTERFACES, SHM_FORMAT } from './protocol.js'

/** コンポジタへ直接つなぐループバック端点（テスト用）。 */
export function loopbackEndpoint(compositor) {
  const listeners = new Set()
  const bufferListeners = new Set()
  const serverBuffers = new Map()
  const connection = compositor.connect((bytes) => {
    for (const listener of listeners) listener(bytes)
  })
  // サーバ→クライアント共有バッファ（keymap 等）の登録経路
  connection.onServerBuffer = (handle, buffer) => {
    serverBuffers.set(handle, buffer)
    for (const listener of bufferListeners) listener(handle, buffer)
  }
  return {
    connection,
    send: (bytes) => connection.receive(bytes),
    onData: (listener) => listeners.add(listener),
    registerBuffer: (handle, buffer) =>
      connection.registerBuffer(handle, buffer),
    onBuffer: (listener) => {
      bufferListeners.add(listener)
      for (const [handle, buffer] of serverBuffers) listener(handle, buffer)
    },
    close: () => connection.close()
  }
}

export class WaylandClient {
  constructor(endpoint) {
    this.endpoint = endpoint
    this.stream = new MessageStream()
    this.objects = new Map([[1, { interface: 'wl_display', version: 1 }]])
    this.nextId = 2
    this.globals = new Map() // interface -> {name, version}（先勝ち）
    this.globalsList = [] // 全 global（wl_output 複数対応）
    this.handlers = new Map() // `${id}:${event}` -> Set<fn>
    this.backlog = new Map() // 同期配送で取りこぼす一回性イベント用
    this.nextBufferHandle = 1
    this.serverBuffers = new Map() // サーバ登録共有バッファ（keymap 等）
    this.keymap = null // wl_keyboard.keymap で受け取った xkb 文字列
    this.pointerEnterSerial = 0
    endpoint.onData((chunk) => this._receive(chunk))
    endpoint.onBuffer?.((handle, buffer) => {
      this.serverBuffers.set(handle, buffer)
    })
  }

  on(id, eventName, handler) {
    const key = `${id}:${eventName}`
    if (!this.handlers.has(key)) this.handlers.set(key, new Set())
    this.handlers.get(key).add(handler)
    // ループバック輸送ではリクエスト送信中にイベントが同期配送され、
    // ハンドラ登録前に届くことがある。一回性イベントは再生する。
    for (const args of this.backlog.get(key) ?? []) handler(...args)
    this.backlog.delete(key)
    return () => this.handlers.get(key)?.delete(handler)
  }

  _receive(chunk) {
    this.stream.push(chunk)
    for (;;) {
      const msg = this.stream.next((id, opcode) => {
        const obj = this.objects.get(id)
        return obj == null ? null
          : INTERFACES[obj.interface].events[opcode]?.signature ?? null
      })
      if (msg == null) return
      const obj = this.objects.get(msg.id)
      if (obj == null) continue
      const event = INTERFACES[obj.interface].events[msg.opcode]
      if (event == null) continue
      if (obj.interface === 'wl_registry' && event.name === 'global') {
        const [name, interfaceName, version] = msg.args
        if (!this.globals.has(interfaceName)) {
          this.globals.set(interfaceName, { name, version })
        }
        this.globalsList.push({ name, interface: interfaceName, version })
      }
      if (obj.interface === 'wl_display' && event.name === 'delete_id') {
        this.objects.delete(msg.args[0])
      }
      if (obj.interface === 'wl_keyboard' && event.name === 'keymap') {
        const [format, handle, size] = msg.args
        const buffer = this.serverBuffers.get(handle)
        if (format === 1 && buffer != null) {
          this.keymap = new TextDecoder()
            .decode(buffer.subarray(0, size)).replace(/\0.*$/s, '')
        }
      }
      if (obj.interface === 'wl_pointer' && event.name === 'enter') {
        this.pointerEnterSerial = msg.args[0]
      }
      const key = `${msg.id}:${event.name}`
      const handlers = this.handlers.get(key)
      if (handlers == null || handlers.size === 0) {
        if (['done', 'configure', 'geometry', 'mode', 'scale', 'name',
             'description', 'capabilities', 'format'].includes(event.name)) {
          if (!this.backlog.has(key)) this.backlog.set(key, [])
          this.backlog.get(key).push(msg.args)
        }
        continue
      }
      for (const handler of handlers) handler(...msg.args)
    }
  }

  /** リクエスト送信。new_id を含む場合は割り当てた id を返す。 */
  request(id, requestName, args = []) {
    const obj = this.objects.get(id)
    if (obj == null) throw new Error(`unknown object ${id}`)
    const requests = INTERFACES[obj.interface].requests
    const opcode = requests.findIndex((r) => r.name === requestName)
    if (opcode < 0) {
      throw new Error(`no request ${obj.interface}.${requestName}`)
    }
    const request = requests[opcode]
    const fullArgs = [...args]
    let newId = null
    const newIdIndex = request.signature.indexOf('n')
    if (newIdIndex >= 0) {
      newId = this.nextId++
      fullArgs.splice(newIdIndex, 0, newId)
      if (request.creates != null) {
        this.objects.set(newId,
          { interface: request.creates, version: obj.version })
      }
    }
    this.endpoint.send(encodeMessage(id, opcode, request.signature, fullArgs))
    return newId
  }

  async roundtrip() {
    const callbackId = this.request(1, 'sync')
    await new Promise((resolve) => this.on(callbackId, 'done', resolve))
  }

  /** registry を取得して global 一覧を待つ。 */
  async getRegistry() {
    this.registryId = this.request(1, 'get_registry')
    await this.roundtrip()
    return this.globals
  }

  /** global を bind する。globalName 指定で同名インターフェース
   * （wl_output 複数等）の個別 global を選べる。 */
  bind(interfaceName, globalName = null) {
    const global = globalName != null
      ? this.globalsList.find(
          (g) => g.name === globalName && g.interface === interfaceName)
      : this.globals.get(interfaceName)
    if (global == null) throw new Error(`global not found: ${interfaceName}`)
    const version = Math.min(global.version, INTERFACES[interfaceName].version)
    // bind は generic new_id: (name, interface, version, new_id)
    const newId = this.nextId++
    this.objects.set(newId, { interface: interfaceName, version })
    this.endpoint.send(encodeMessage(
      this.registryId, 0, 'usun', [global.name, interfaceName, version, newId]))
    return newId
  }

  /**
   * toplevel ウィンドウを作る高レベルヘルパ。
   * draw(rgbaPixels) → commit の繰り返しで描画する。
   */
  async createToplevel({ width, height, title = '', appId = '',
    shared = false }) {
    if (this.compositorId == null) {
      await this.getRegistry()
      this.compositorId = this.bind('wl_compositor')
      this.shmId = this.bind('wl_shm')
      this.wmBaseId = this.bind('xdg_wm_base')
      this.seatId = this.bind('wl_seat')
      this.outputId = this.bind('wl_output')
      this.pointerId = this.request(this.seatId, 'get_pointer')
      this.keyboardId = this.request(this.seatId, 'get_keyboard')
      this.touchId = this.request(this.seatId, 'get_touch')
      this.on(this.wmBaseId, 'ping', (serial) =>
        this.request(this.wmBaseId, 'pong', [serial]))
      await this.roundtrip()
    }
    const surfaceId = this.request(this.compositorId, 'create_surface')
    const xdgSurfaceId = this.request(
      this.wmBaseId, 'get_xdg_surface', [surfaceId])
    const toplevelId = this.request(xdgSurfaceId, 'get_toplevel')
    if (title) this.request(toplevelId, 'set_title', [title])
    if (appId) this.request(toplevelId, 'set_app_id', [appId])

    // ダブルバッファ用 shm pool（resize で作り直す）
    let stride = width * 4
    let poolData = null
    let poolId = 0
    let bufferIds = []
    let released = [true, true]
    let current = 0
    let winRef = null // win 生成後に poolData/bufferIds を同期する
    const allocateBuffers = (w, h) => {
      stride = w * 4
      // shared: SAB 上に pool を置く（コンポジタのゼロコピー経路。
      // release は次の commit で置き換わるまで遅れる）
      poolData = shared
        ? new Uint8Array(new SharedArrayBuffer(stride * h * 2))
        : new Uint8Array(stride * h * 2)
      const handle = this.nextBufferHandle++
      this.endpoint.registerBuffer(handle, poolData)
      poolId = this.request(this.shmId, 'create_pool',
        [handle, poolData.length])
      bufferIds = [0, 1].map((i) => this.request(poolId, 'create_buffer',
        [i * stride * h, w, h, stride, SHM_FORMAT.ARGB8888]))
      released = [true, true]
      current = 0
      if (winRef != null) {
        winRef.poolData = poolData
        winRef.bufferIds = bufferIds
      }
      bufferIds.forEach((bufferId, i) => {
        this.on(bufferId, 'release', () => { released[i] = true })
      })
    }
    allocateBuffers(width, height)

    const win = {
      surfaceId, xdgSurfaceId, toplevelId, width, height,
      configureSerial: 0,
      configuredWidth: 0, configuredHeight: 0,
      configureStates: [], // 直近 configure の states（u32 配列）
      poolData: null, bufferIds: [],
      _onConfigure: null,
      /** RGBA ピクセル列を描いて commit する。damage 省略時は全面。 */
      draw: (rgba, damage = null) => {
        const w = win.width
        const h = win.height
        const i = released[current] ? current : 1 - current
        current = 1 - i
        released[i] = false
        const offset = i * stride * h
        for (let p = 0; p < w * h; p++) {
          const src = p * 4
          const dst = offset + p * 4
          poolData[dst] = rgba[src + 2]
          poolData[dst + 1] = rgba[src + 1]
          poolData[dst + 2] = rgba[src]
          poolData[dst + 3] = rgba[src + 3]
        }
        this.request(surfaceId, 'attach', [bufferIds[i], 0, 0])
        if (damage != null) {
          this.request(surfaceId, 'damage',
            [damage.x, damage.y, damage.width, damage.height])
        } else {
          this.request(surfaceId, 'damage', [0, 0, w, h])
        }
        this.request(surfaceId, 'commit')
      },
      /** バッファを作り直して新しい寸法にする（configure 応答用）。 */
      resize: (w, h) => {
        if (w === win.width && h === win.height) return
        for (const bufferId of bufferIds) {
          this.request(bufferId, 'destroy')
        }
        this.request(poolId, 'destroy')
        win.width = w
        win.height = h
        allocateBuffers(w, h)
      },
      /** 次フレーム描画可能タイミングで cb(time) を呼ぶ。 */
      frame: (cb) => {
        const callbackId = this.request(surfaceId, 'frame')
        this.on(callbackId, 'done', cb)
      },
      onPointer: (eventName, cb) => this.on(this.pointerId, eventName, cb),
      onKey: (cb) => this.on(this.keyboardId, 'key', cb),
      onTouch: (eventName, cb) => this.on(this.touchId, eventName, cb),
      /** xdg_toplevel configure（リサイズ通知等）を受ける。 */
      onConfigure: (cb) => { win._onConfigure = cb },
      /** ホスト側からの close 要求を受ける。 */
      onClose: (cb) => this.on(toplevelId, 'close', cb),
      setMaximized: () => this.request(toplevelId, 'set_maximized'),
      unsetMaximized: () => this.request(toplevelId, 'unset_maximized'),
      setFullscreen: () => this.request(toplevelId, 'set_fullscreen', [0]),
      unsetFullscreen: () => this.request(toplevelId, 'unset_fullscreen'),
      setMinimized: () => this.request(toplevelId, 'set_minimized'),
      onSurfaceEnter: (cb) => this.on(surfaceId, 'enter', cb),
      onSurfaceLeave: (cb) => this.on(surfaceId, 'leave', cb),
      /** クライアント指定カーソル（RGBA）を設定する。 */
      setCursor: (rgba, w, h, hotspotX = 0, hotspotY = 0) => {
        if (win._cursorSurfaceId == null) {
          win._cursorSurfaceId = this.request(
            this.compositorId, 'create_surface')
        }
        const cursorStride = w * 4
        const cursorPool = new Uint8Array(cursorStride * h)
        for (let p = 0; p < w * h; p++) {
          const src = p * 4
          cursorPool[src] = rgba[src + 2]
          cursorPool[src + 1] = rgba[src + 1]
          cursorPool[src + 2] = rgba[src]
          cursorPool[src + 3] = rgba[src + 3]
        }
        const handle = this.nextBufferHandle++
        this.endpoint.registerBuffer(handle, cursorPool)
        const cursorPoolId = this.request(this.shmId, 'create_pool',
          [handle, cursorPool.length])
        const cursorBufferId = this.request(cursorPoolId, 'create_buffer',
          [0, w, h, cursorStride, SHM_FORMAT.ARGB8888])
        this.request(win._cursorSurfaceId, 'attach', [cursorBufferId, 0, 0])
        this.request(win._cursorSurfaceId, 'damage', [0, 0, w, h])
        this.request(win._cursorSurfaceId, 'commit')
        this.request(this.pointerId, 'set_cursor',
          [this.pointerEnterSerial, win._cursorSurfaceId, hotspotX, hotspotY])
      },
      hideCursor: () => {
        this.request(this.pointerId, 'set_cursor',
          [this.pointerEnterSerial, 0, 0, 0])
      },
      destroy: () => {
        this.request(toplevelId, 'destroy')
        this.request(xdgSurfaceId, 'destroy')
        this.request(surfaceId, 'destroy')
      }
    }
    winRef = win
    win.poolData = poolData
    win.bufferIds = bufferIds
    this.on(toplevelId, 'configure', (w, h, states) => {
      win.configuredWidth = w
      win.configuredHeight = h
      const view = new DataView(
        new Uint8Array(states).buffer)
      win.configureStates = Array.from(
        { length: Math.floor(states.length / 4) },
        (_, i) => view.getUint32(i * 4, true))
      // ack 前に描画 commit すると map されないため、xdg_surface
      // configure の ack 後に onConfigure を呼ぶ
      win._pendingConfigure = [w, h, states]
    })
    const configured = new Promise((resolve) => {
      this.on(xdgSurfaceId, 'configure', (serial) => {
        win.configureSerial = serial
        this.request(xdgSurfaceId, 'ack_configure', [serial])
        if (win._pendingConfigure != null) {
          const pending = win._pendingConfigure
          win._pendingConfigure = null
          win._onConfigure?.(...pending)
        }
        resolve(serial)
      })
    })
    await configured
    return win
  }
}
