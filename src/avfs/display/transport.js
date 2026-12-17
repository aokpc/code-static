// Wayland 輸送層。コンポジタ核（compositor.js）は send/receive の口
// だけを持つので、ここで MessagePort と SAB リングの2方式を接続する。
//
// - MessagePort: 非同期クライアント（同一ページ / Worker）用。
//   データは Uint8Array メッセージ、共有バッファ登録は
//   {type:'register-buffer', handle, buffer} 制御メッセージ
//   （クライアント→サーバの pool、サーバ→クライアントの keymap 共通）。
// - SAB リング: 同期クライアント（将来の C/WASI・ELF）用。
//   クライアント側は Atomics.wait でブロッキング読み書きできる。
//   共有バッファはチャネル生成時に {handle, sab} で両端へ渡す
//   （fd 受け渡しの置換。docs/wayland.md 参照）。
//   サーバ→クライアントの keymap 用バッファも生成時に予約する
//   （serverBuffers。動的な SAB 受け渡し経路が無いため）。

import { KEYMAP_HANDLE } from './protocol.js'

// keymap 実体（約8KB）が収まる予約サイズ
const SERVER_BUFFER_CAPACITY = 64 * 1024

const RING_HEADER_INTS = 4 // [writePos, readPos, closed, -]
const RING_CAPACITY = 256 * 1024

export function createSabRing(capacity = RING_CAPACITY) {
  return new SharedArrayBuffer(RING_HEADER_INTS * 4 + capacity)
}

function ringViews(sab) {
  return {
    header: new Int32Array(sab, 0, RING_HEADER_INTS),
    data: new Uint8Array(sab, RING_HEADER_INTS * 4)
  }
}

export class SabRingWriter {
  constructor(sab) { this.views = ringViews(sab) }

  get capacity() { return this.views.data.length }

  /** 空きが足りなければ待つ（Worker 内でのみ使用可）。 */
  write(bytes) {
    const { header, data } = this.views
    let offset = 0
    while (offset < bytes.length) {
      const writePos = Atomics.load(header, 0)
      const readPos = Atomics.load(header, 1)
      const free = this.capacity - (writePos - readPos)
      if (free === 0) {
        Atomics.wait(header, 1, readPos)
        continue
      }
      const n = Math.min(free, bytes.length - offset)
      const start = writePos % this.capacity
      const first = Math.min(n, this.capacity - start)
      data.set(bytes.subarray(offset, offset + first), start)
      if (n > first) data.set(bytes.subarray(offset + first, offset + n), 0)
      Atomics.store(header, 0, writePos + n)
      Atomics.notify(header, 0)
      offset += n
    }
  }

  close() {
    Atomics.store(this.views.header, 2, 1)
    Atomics.notify(this.views.header, 0)
  }

  /**
   * 空き分だけ書いて書けたバイト数を返す（待たない）。
   * メインスレッドでは Atomics.wait が使えないため、
   * コンポジタ側送信はこちら＋キューで送る（移行第5段階）。
   */
  writeAvailable(bytes) {
    const { header, data } = this.views
    const writePos = Atomics.load(header, 0)
    const readPos = Atomics.load(header, 1)
    const free = this.capacity - (writePos - readPos)
    const n = Math.min(free, bytes.length)
    if (n <= 0) return 0
    const start = writePos % this.capacity
    const first = Math.min(n, this.capacity - start)
    data.set(bytes.subarray(0, first), start)
    if (n > first) data.set(bytes.subarray(first, n), 0)
    Atomics.store(header, 0, writePos + n)
    Atomics.notify(header, 0)
    return n
  }

  /** 空きが出来るまで非同期に待つ（メインスレッド用）。 */
  async waitWritable() {
    const { header } = this.views
    for (;;) {
      const writePos = Atomics.load(header, 0)
      const readPos = Atomics.load(header, 1)
      if (this.capacity - (writePos - readPos) > 0) return
      if (typeof Atomics.waitAsync === 'function') {
        const result = Atomics.waitAsync(header, 1, readPos)
        if (result.async) await result.value
      } else {
        await new Promise((resolve) => setTimeout(resolve, 4))
      }
    }
  }
}

/**
 * メインスレッド安全なリング送信。リングが満杯でもブロックせず
 * キューへ積み、空き次第流す（順序は保つ）。
 */
export function createRingSender(writer) {
  const queue = []
  let queuedBytes = 0
  let pumping = false
  const pump = async () => {
    if (pumping) return
    pumping = true
    try {
      while (queue.length > 0) {
        const head = queue[0]
        const n = writer.writeAvailable(head)
        if (n === 0) {
          await writer.waitWritable()
          continue
        }
        queuedBytes -= n
        if (n >= head.length) queue.shift()
        else queue[0] = head.subarray(n)
      }
    } finally {
      pumping = false
    }
  }
  return {
    send(bytes) {
      queue.push(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
      queuedBytes += queue[queue.length - 1].length
      void pump()
    },
    get queuedBytes() { return queuedBytes }
  }
}

export class SabRingReader {
  constructor(sab) { this.views = ringViews(sab) }

  get capacity() { return this.views.data.length }
  get available() {
    return Atomics.load(this.views.header, 0) -
      Atomics.load(this.views.header, 1)
  }
  get closed() { return Atomics.load(this.views.header, 2) !== 0 }

  #take(max) {
    const { header, data } = this.views
    const n = Math.min(max, this.available)
    if (n <= 0) return new Uint8Array(0)
    const readPos = Atomics.load(header, 1)
    const start = readPos % this.capacity
    const first = Math.min(n, this.capacity - start)
    const out = new Uint8Array(n)
    out.set(data.subarray(start, start + first), 0)
    if (n > first) out.set(data.subarray(0, n - first), first)
    Atomics.store(header, 1, readPos + n)
    Atomics.notify(header, 1)
    return out
  }

  readAvailable(max = this.capacity) { return this.#take(max) }

  /** ブロッキング read（Worker 内でのみ使用可）。EOF で空を返す。 */
  read(max = this.capacity) {
    const { header } = this.views
    while (this.available === 0 && !this.closed) {
      Atomics.wait(header, 0, Atomics.load(header, 0))
    }
    return this.#take(max)
  }

  /**
   * タイムアウト付きブロッキング read（Worker 内でのみ使用可）。
   * timeoutMs < 0 は無期限。タイムアウト時は空、EOF でも空を返す
   * （closed で区別する）。
   */
  readTimeout(max = this.capacity, timeoutMs = -1) {
    const { header } = this.views
    const deadline = timeoutMs < 0 ? null : Date.now() + timeoutMs
    while (this.available === 0 && !this.closed) {
      const wait = deadline == null ? undefined
        : deadline - Date.now()
      if (wait != null && wait <= 0) break
      Atomics.wait(header, 0, Atomics.load(header, 0), wait)
    }
    return this.#take(max)
  }

  /** 読み側から閉じる。待機中の waitReadable を起こす（終了処理用）。 */
  close() {
    Atomics.store(this.views.header, 2, 1)
    Atomics.notify(this.views.header, 0)
  }

  /** 非同期にデータ到着を待つ（コンポジタ側ポンプ用）。 */
  async waitReadable() {
    const { header } = this.views
    while (this.available === 0 && !this.closed) {
      const writePos = Atomics.load(header, 0)
      if (typeof Atomics.waitAsync === 'function') {
        const result = Atomics.waitAsync(header, 0, writePos)
        if (result.async) await result.value
      } else {
        await new Promise((resolve) => setTimeout(resolve, 4))
      }
    }
  }
}

/**
 * SAB チャネル対を作る。buffers は [{handle, sab}] で、wl_shm pool の
 * fd ハンドルから引ける共有メモリ。serverBuffers はサーバ→
 * クライアントの共有バッファ（keymap）用で、既定で KEYMAP_HANDLE の
 * 予約バッファを1つ作る。serverBuffers: [] で無効化できる。
 */
export function createSabChannel(
  { buffers = [], arena = null, arenas = null, serverBuffers } = {}) {
  return {
    c2s: createSabRing(),
    s2c: createSabRing(),
    buffers,
    arena,
    arenas,
    serverBuffers: serverBuffers ?? [{
      handle: KEYMAP_HANDLE,
      sab: new SharedArrayBuffer(SERVER_BUFFER_CAPACITY)
    }]
  }
}

/**
 * wl_shm pool 用アリーナ。1つの SAB を slotSize 単位のビューとして
 * 事前登録し、クライアント側（wasi.js）が任意サイズを切り出せる
 * ようにする。動的登録メッセージ無しで順序保証が成立する。
 * handle は baseHandle + slot 番号。
 */
export function createDisplayArena(byteLength = 16 * 1024 * 1024,
                                   { baseHandle = 0x10000,
                                     slotSize = 64 * 1024 } = {}) {
  const slots = Math.floor(byteLength / slotSize)
  return {
    sab: new SharedArrayBuffer(slots * slotSize),
    baseHandle, slotSize, slots
  }
}

/**
 * 拡張可能な arena 群。単一 arena の上限を超える pool や、枯渇時の
 * 追加確保に備え、複数 arena を事前登録する（channel.arenas）。
 * baseHandle は arena ごとに重ならないよう割り振る。
 */
export function createDisplayArenaSet(byteLengths,
                                      { baseHandle = 0x10000,
                                        slotSize = 64 * 1024 } = {}) {
  const arenas = []
  let next = baseHandle
  for (const byteLength of byteLengths) {
    const arena = createDisplayArena(byteLength,
      { baseHandle: next, slotSize })
    arenas.push(arena)
    next += arena.slots
  }
  return arenas
}

/** コンポジタ側: SAB チャネルを接続し、ポンプを回す。 */
export function attachSabChannel(compositor, channel) {
  const reader = new SabRingReader(channel.c2s)
  const writer = new SabRingWriter(channel.s2c)
  // コンポジタはメインスレッドで動くため送信でブロックしない
  const sender = createRingSender(writer)
  const connection = compositor.connect((bytes) => sender.send(bytes))
  for (const { handle, sab } of channel.buffers ?? []) {
    connection.registerBuffer(handle, new Uint8Array(sab))
  }
  // サーバ→クライアント共有バッファ（keymap）は、予約 SAB へ
  // 書き込んでから keymap イベントがリングへ流れる（順序保証）。
  const serverBufferViews = new Map(
    (channel.serverBuffers ?? []).map(({ handle, sab }) =>
      [handle, new Uint8Array(sab)]))
  connection.onServerBuffer = (handle, buffer) => {
    const view = serverBufferViews.get(handle)
    if (view == null) return // 予約が無いハンドルは実体を渡せない
    view.set(buffer.subarray(0, Math.min(buffer.length, view.length)))
  }
  const arenas = [
    ...(channel.arena != null ? [channel.arena] : []),
    ...(channel.arenas ?? [])
  ]
  for (const arena of arenas) {
    const sab = arena.sab ?? arena.memory?.buffer
    const { baseHandle, slotSize, slots } = arena
    const base = arena.memoryOffset ?? 0
    for (let i = 0; i < slots; i++) {
      connection.registerBuffer(
        baseHandle + i, new Uint8Array(sab, base + i * slotSize))
    }
  }
  let stopped = false
  const done = (async () => {
    try {
      while (!stopped) {
        await reader.waitReadable()
        if (stopped) break
        const chunk = reader.readAvailable()
        if (chunk.length > 0) {
          // receive の例外でポンプを止めない。止まると c2s リングが
          // drain されず、満杯になった時点で Worker 側の書き込みが
          // Atomics.wait でブロックし続ける（Qt 終了時の teardown
          // 送信でも起き、exit 通知へ到達できずシェルが戻らない）。
          // chunk は読み出し済みなので、捨てても前進は保証される
          try {
            connection.receive(chunk)
          } catch (e) {
            console.error('display channel receive failed:', e)
          }
        }
        if (reader.closed && reader.available === 0) break
      }
    } finally {
      try { connection.close() } catch { /* 無視 */ }
    }
  })()
  return {
    connection,
    // ポンプ終了の Promise（検証用。close() 後は必ず解決する）
    done,
    close() {
      stopped = true
      // c2s 待ちのポンプを起こす。これが無いと Worker 終了後も
      // ポンプが接続と pool SAB（64MB 級）への参照を保持し続け、
      // 実行のたびにリークする（Safari では SAB が実メモリを
      // 占有しやすく、tkinter→Qt の連続実行で顕在化した）
      reader.close()
      writer.close()
      connection.close()
    }
  }
}

/**
 * クライアント側 SAB 端点（同期 API）。Worker 内で使う想定。
 * send は空き待ちでブロックし、receive は到着までブロックする。
 */
export function sabClientEndpoint(channel) {
  const writer = new SabRingWriter(channel.c2s)
  const reader = new SabRingReader(channel.s2c)
  const serverBuffers = new Map(
    (channel.serverBuffers ?? []).map(({ handle, sab }) =>
      [handle, new Uint8Array(sab)]))
  const dataListeners = new Set()
  let pumping = false
  const startPump = () => {
    if (pumping) return
    pumping = true
    ;(async () => {
      while (!reader.closed || reader.available > 0) {
        await reader.waitReadable()
        const chunk = reader.readAvailable()
        if (chunk.length > 0) {
          for (const listener of dataListeners) listener(chunk)
        }
      }
    })()
  }
  return {
    send: (bytes) => writer.write(bytes),
    receive: () => reader.read(),
    receiveAvailable: () => reader.readAvailable(),
    receiveTimeout: (max, timeoutMs) => reader.readTimeout(max, timeoutMs),
    // 読めるデータが来るまで待つ（消費しない）。timeoutMs<0 は無期限。
    waitReadable: (timeoutMs) => {
      reader.readTimeout(0, timeoutMs)
      return reader.available > 0
    },
    // 非同期クライアント（WaylandClient）用。登録時にポンプを開始する。
    // 同期 API（receive 系）と併用すると取り合いになるため排他で使う。
    onData: (listener) => {
      dataListeners.add(listener)
      startPump()
    },
    // サーバ登録共有バッファ（keymap）。予約 SAB のビューを即時再生する。
    onBuffer: (listener) => {
      for (const [handle, buffer] of serverBuffers) listener(handle, buffer)
    },
    serverBuffers,
    // SAB 輸送では pool バッファはチャネル生成時の事前登録が前提で、
    // 動的登録はできない（登録してもコンポジタへは届かない）。
    registerBuffer: () => {},
    get closed() { return reader.closed },
    close: () => writer.close()
  }
}

/** コンポジタ側: MessagePort を接続する。 */
export function attachMessagePort(compositor, port) {
  const connection = compositor.connect((bytes) => {
    port.postMessage(bytes)
  })
  // サーバ→クライアント共有バッファ（keymap）。同一ポートの FIFO で
  // keymap イベントより先に届く。
  connection.onServerBuffer = (handle, buffer) => {
    port.postMessage({ type: 'register-buffer', handle, buffer })
  }
  port.addEventListener('message', (event) => {
    const msg = event.data
    if (msg instanceof Uint8Array) {
      connection.receive(msg)
    } else if (msg?.type === 'register-buffer') {
      connection.registerBuffer(msg.handle, msg.buffer)
    } else if (msg?.type === 'close') {
      connection.close()
    }
  })
  port.start?.()
  return connection
}

/** クライアント側 MessagePort 端点。 */
export function messagePortClientEndpoint(port) {
  const listeners = new Set()
  const bufferListeners = new Set()
  const serverBuffers = new Map()
  port.addEventListener('message', (event) => {
    if (event.data instanceof Uint8Array) {
      for (const listener of listeners) listener(event.data)
    } else if (event.data?.type === 'register-buffer') {
      const { handle, buffer } = event.data
      const bytes = buffer instanceof Uint8Array ? buffer
        : new Uint8Array(buffer)
      serverBuffers.set(handle, bytes)
      for (const listener of bufferListeners) listener(handle, bytes)
    }
  })
  port.start?.()
  return {
    send: (bytes) => port.postMessage(bytes),
    onData: (listener) => listeners.add(listener),
    onBuffer: (listener) => {
      bufferListeners.add(listener)
      for (const [handle, buffer] of serverBuffers) listener(handle, buffer)
    },
    serverBuffers,
    registerBuffer: (handle, buffer) => {
      // SharedArrayBuffer は転送不要、ArrayBuffer はコピーで渡る
      port.postMessage({ type: 'register-buffer', handle, buffer })
    },
    close: () => port.postMessage({ type: 'close' })
  }
}
