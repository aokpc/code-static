// SAB による localhost（127.0.0.1）専用 TCP / UDP。
//
// 構成:
// - ホスト側 SocketRegistry（main thread）が接続管理を持つ。ポート表
//   （TCP listen / UDP bind）、accept 待ちキュー、データ中継ポンプ。
// - ゲスト（Worker）は起動時にソケットスロット群を事前配布される。
//   1 スロット = TCP 用 SAB リング対（tx/rx）+ UDP 用データグラム
//   リング対（tx/rx）。SAB は実行中のゲストへ後から渡せないため
//   （spawn pipe と同じ制約）、スロット数は同時ソケット数の上限になる。
// - 制御（bind/listen/connect/accept/close）は SAB 同期 RPC
//   （createSyncChannel + syncCall）。データ面はリング直接読み書き。
// - TCP ペアの中継はホストポンプが tx→相手 rx へコピーする。
//   フロー制御はリング容量そのもの: 受信側が読まなければ rx が満杯に
//   なり、ポンプが止まり、送信側 tx が満杯になって write がブロック
//   （または EAGAIN）する。切断・半閉鎖はリングの writerClosed /
//   readerClosed フラグで伝播する。
// - UDP は順序固定。データグラムは長さプレフィックス付きレコードで
//   リングに順に詰め、ホストポンプが宛先ポートの rx へ中継する。
//   境界保持のみ保証し、再送・輻輳制御は無い。宛先不在・受信リング
//   満杯時はドロップする。送信リング満杯時はブロック / EAGAIN /
//   ドロップを選択できる（ゲスト API のオプション）。
// - アドレスは 127.0.0.1 のみ。localhost / 0.0.0.0 / 未指定は
//   127.0.0.1 として扱い、それ以外は EADDRNOTAVAIL。
import {
  createStdinChannel, createSyncChannel, serveSyncChannel,
  StdinReader, StdinWriter, syncCall
} from '../vfs/protocol.js'

export const NET_SLOT_COUNT = 8
export const TCP_RING_CAPACITY = 64 * 1024
export const UDP_RING_CAPACITY = 64 * 1024
export const UDP_MAX_PAYLOAD = UDP_RING_CAPACITY - 8
const EPHEMERAL_START = 49152
const BACKLOG_DEFAULT = 16

export function netError(code, message) {
  const e = new Error(message ?? code)
  e.code = code
  return e
}

/** localhost として受け付けるアドレスか。null/未指定は可。 */
export function isLocalhostAddress(address) {
  return address == null || address === '' ||
    address === '127.0.0.1' || address === 'localhost' ||
    address === '0.0.0.0' || address === '::1' || address === '::'
}

export function assertLocalhost(address) {
  if (!isLocalhostAddress(address)) {
    throw netError('EADDRNOTAVAIL',
      `only 127.0.0.1 is supported: ${address}`)
  }
}

function assertPort(port, { allowZero = true } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 ||
      (!allowZero && port === 0)) {
    throw netError('EINVAL', `bad port: ${port}`)
  }
}

/** ゲストへ事前配布するソケットスロット群を作る。 */
export function createNetChannel({
  slotCount = NET_SLOT_COUNT,
  tcpCapacity = TCP_RING_CAPACITY,
  udpCapacity = UDP_RING_CAPACITY
} = {}) {
  return {
    sab: createSyncChannel(),
    slots: Array.from({ length: slotCount }, () => ({
      tcpTx: createStdinChannel(tcpCapacity),
      tcpRx: createStdinChannel(tcpCapacity),
      udpTx: createStdinChannel(udpCapacity),
      udpRx: createStdinChannel(udpCapacity)
    }))
  }
}

// --- データグラムリング ---
// stdin リングと同じヘッダ [writePos, readPos, writerClosed, readerClosed]。
// レコード: [u32 payloadLen][u16 srcPort][u16 dstPort][payload]（LE）。
// レコードはリング境界を跨いでよい（バイト列として読み書きする）。

function ringViews(sab) {
  return {
    header: new Int32Array(sab, 0, 4),
    data: new Uint8Array(sab, 16)
  }
}

function ringWriteBytes(views, bytes) {
  const capacity = views.data.length
  const writePos = Atomics.load(views.header, 0)
  const start = writePos % capacity
  const first = Math.min(bytes.length, capacity - start)
  views.data.set(bytes.subarray(0, first), start)
  if (bytes.length > first) views.data.set(bytes.subarray(first), 0)
  Atomics.store(views.header, 0, writePos + bytes.length)
  Atomics.notify(views.header, 0)
}

function ringPeekBytes(views, offset, length) {
  const capacity = views.data.length
  const readPos = Atomics.load(views.header, 1) + offset
  const start = readPos % capacity
  const out = new Uint8Array(length)
  const first = Math.min(length, capacity - start)
  out.set(views.data.subarray(start, start + first), 0)
  if (length > first) out.set(views.data.subarray(0, length - first), first)
  return out
}

function ringConsume(views, length) {
  const readPos = Atomics.load(views.header, 1)
  Atomics.store(views.header, 1, readPos + length)
  Atomics.notify(views.header, 1)
}

export class DatagramRing {
  #views

  constructor(sab) {
    this.sab = sab
    this.#views = ringViews(sab)
  }

  get capacity() { return this.#views.data.length }
  get buffered() {
    return Atomics.load(this.#views.header, 0) -
      Atomics.load(this.#views.header, 1)
  }
  get free() { return this.capacity - this.buffered }
  get writerClosed() { return Atomics.load(this.#views.header, 2) !== 0 }
  get readerClosed() { return Atomics.load(this.#views.header, 3) !== 0 }
  get header() { return this.#views.header }

  /** 入れば書いて true、満杯なら false（ドロップ判断は呼び手）。 */
  trySend(payload, srcPort, dstPort) {
    if (payload.length > UDP_MAX_PAYLOAD ||
        payload.length + 8 > this.capacity) {
      throw netError('EMSGSIZE', `datagram too large: ${payload.length}`)
    }
    if (this.writerClosed || this.readerClosed) return false
    if (this.free < payload.length + 8) return false
    const record = new Uint8Array(8 + payload.length)
    const dv = new DataView(record.buffer)
    dv.setUint32(0, payload.length, true)
    dv.setUint16(4, srcPort, true)
    dv.setUint16(6, dstPort, true)
    record.set(payload, 8)
    ringWriteBytes(this.#views, record)
    return true
  }

  /** 先頭データグラムを取り出す。無ければ null。 */
  tryReceive() {
    const datagram = this.peekReceive()
    if (datagram == null) return null
    ringConsume(this.#views, 8 + datagram.data.length)
    return datagram
  }

  /** 先頭データグラムを消費せずに覗く（MSG_PEEK 用）。無ければ null。 */
  peekReceive() {
    if (this.buffered < 8) return null
    const head = ringPeekBytes(this.#views, 0, 8)
    const dv = new DataView(head.buffer)
    const length = dv.getUint32(0, true)
    if (this.buffered < 8 + length) return null // 書き込み途中（通常起きない）
    const payload = ringPeekBytes(this.#views, 8, length)
    const srcPort = dv.getUint16(4, true)
    const dstPort = dv.getUint16(6, true)
    return { data: payload, srcPort, dstPort }
  }

  closeWrite() {
    Atomics.store(this.#views.header, 2, 1)
    Atomics.notify(this.#views.header, 0)
  }

  closeRead() {
    Atomics.store(this.#views.header, 3, 1)
    Atomics.notify(this.#views.header, 1)
  }

  reset() {
    this.#views.header.fill(0)
  }
}

// --- ホスト側レジストリ ---

async function waitHeader(header, index, value, timeoutMs = 1000) {
  if (typeof Atomics.waitAsync === 'function') {
    const { async: isAsync, value: promise } =
      Atomics.waitAsync(header, index, value, timeoutMs)
    if (isAsync) await promise
  } else {
    await new Promise((r) => setTimeout(r, 2))
  }
}

/**
 * TCP 一方向ポンプ: srcTx リング → dstRx リング。
 * src の writerClosed かつ空になったら dstRx へ EOF。
 * dst の readerClosed なら srcTx の読み側を閉じて送信側へ EPIPE を返す。
 */
function pumpTcpDirection(srcTxSab, dstRxSab) {
  const reader = new StdinReader(srcTxSab)
  const writer = new StdinWriter(dstRxSab)
  const srcHeader = new Int32Array(srcTxSab, 0, 4)
  const dstHeader = new Int32Array(dstRxSab, 0, 4)
  let pending = null
  const state = { stopped: false }
  // close 時に同期的に流し切る（入る分だけ）。スロット再利用時の
  // リング初期化とポンプが競合しないよう、close RPC 完了時点で
  // ポンプを止めるための仕組み。相手 rx が満杯で入らない分は捨てる
  // （RST 相当）。
  const drainSync = (forceEof = false) => {
    for (;;) {
      if (pending == null || pending.length === 0) {
        pending = reader.readAvailable(64 * 1024)
      }
      if (pending.length === 0) break
      const written = writer.write(pending)
      if (written === 0) break
      pending = pending.subarray(written)
    }
    // pending が残っている間は EOF を出さない（受信側が残りを
    // 読む前に end を見て捨ててしまうため）。forceEof は
    // プロセス終了等の最終手段で、残りは捨てる。
    if (forceEof || (reader.eof && reader.available === 0 &&
        (pending == null || pending.length === 0))) {
      writer.close()
    }
  }
  // close 時に相手 rx が満杯でも捨てず、相手が読むまで待って流し切る。
  // 相手が読まず閉じもしない場合は timeout で打ち切り残りを捨てる
  // （RST 相当）。待つ間ゲストの close RPC がブロックする（linger 相当）。
  const drainAsync = async (timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      drainSync(false)
      const hasPending = pending != null && pending.length > 0
      if (!hasPending && reader.available === 0) break
      if (writer.readerClosed) break
      if (Date.now() >= deadline) break
      await waitHeader(dstHeader, 1, Atomics.load(dstHeader, 1), 100)
    }
    writer.close()
  }
  ;(async () => {
    while (!state.stopped) {
      if (writer.readerClosed) {
        reader.close()
        return
      }
      if (pending == null || pending.length === 0) {
        pending = reader.readAvailable(64 * 1024)
      }
      if (pending.length > 0) {
        const written = writer.write(pending)
        if (written > 0) {
          pending = pending.subarray(written)
          continue
        }
        // dstRx 満杯: 受信側が読むまで待つ
        await waitHeader(dstHeader, 1, Atomics.load(dstHeader, 1))
        continue
      }
      if (reader.eof) {
        writer.close()
        return
      }
      await waitHeader(srcHeader, 0, Atomics.load(srcHeader, 0))
    }
  })()
  return { drainSync, drainAsync, stop: () => { state.stopped = true } }
}

export class SocketRegistry {
  #tcpListeners = new Map() // port -> listener record
  #udpBindings = new Map() // port -> slot record
  #slots = new Map() // `${pid}:${slot}` -> slot record
  #nextEphemeral = EPHEMERAL_START
  #stats = { udpDropped: 0, tcpConnections: 0 }

  get stats() { return { ...this.#stats } }

  #allocEphemeral(inUse) {
    for (let i = 0; i < 65536 - EPHEMERAL_START; i++) {
      const port = this.#nextEphemeral
      this.#nextEphemeral =
        EPHEMERAL_START + ((port - EPHEMERAL_START + 1) %
          (65536 - EPHEMERAL_START))
      if (!inUse.has(port)) return port
    }
    throw netError('EADDRINUSE', 'no ephemeral port available')
  }

  #slotRecord(pid, slotIndex, slotSabs) {
    const key = `${pid}:${slotIndex}`
    let record = this.#slots.get(key)
    if (record == null) {
      record = {
        key, pid, slotIndex, sabs: slotSabs,
        kind: null, // 'tcp-listen' | 'tcp-conn' | 'udp'
        localPort: null, remotePort: null,
        peer: null, pumpState: null,
        udpPumpState: null, udpLocalPort: null
      }
      this.#slots.set(key, record)
    }
    return record
  }

  /**
   * ゲストの制御 RPC を処理する。manager が serveSyncChannel で呼ぶ。
   * request: {op, slot, ...}。slotSabs はそのプロセスのスロット群。
   */
  async handle(pid, slotSabs, request) {
    try {
      const result = await this.#dispatch(pid, slotSabs, request)
      return { json: { ok: true, ...result }, binary: null }
    } catch (e) {
      return {
        json: {
          ok: false,
          error: { code: e?.code ?? 'EIO', message: String(e?.message ?? e) }
        },
        binary: null
      }
    }
  }

  async #dispatch(pid, slotSabs, request) {
    const slotIndex = request.slot
    if (!Number.isInteger(slotIndex) || slotSabs[slotIndex] == null) {
      throw netError('EINVAL', `bad slot: ${slotIndex}`)
    }
    const record = this.#slotRecord(pid, slotIndex, slotSabs[slotIndex])
    switch (request.op) {
      case 'tcp-listen': return this.#tcpListen(record, request)
      case 'tcp-connect': return this.#tcpConnect(record, request)
      case 'tcp-accept': return this.#tcpAccept(pid, slotSabs, record, request)
      case 'udp-bind': return this.#udpBind(record, request)
      case 'close': return this.#closeSlot(record)
      default: throw netError('ENOSYS', `unknown net op: ${request.op}`)
    }
  }

  #tcpListen(record, { port = 0, address, backlog = BACKLOG_DEFAULT }) {
    assertLocalhost(address)
    assertPort(port)
    if (record.kind != null) throw netError('EINVAL', 'socket already in use')
    let localPort = port
    if (localPort === 0) {
      localPort = this.#allocEphemeral(this.#tcpListeners)
    } else if (this.#tcpListeners.has(localPort)) {
      throw netError('EADDRINUSE', `port in use: ${localPort}`)
    }
    record.kind = 'tcp-listen'
    record.localPort = localPort
    record.backlog = Math.max(1, backlog | 0)
    record.pending = [] // accept 待ち client record
    record.acceptWaiters = []
    this.#tcpListeners.set(localPort, record)
    return { localPort }
  }

  #tcpConnect(record, { port, address, localPort = 0 }) {
    assertLocalhost(address)
    assertPort(port, { allowZero: false })
    assertPort(localPort)
    if (record.kind != null) throw netError('EISCONN', 'socket already in use')
    const listener = this.#tcpListeners.get(port)
    if (listener == null) {
      throw netError('ECONNREFUSED', `connection refused: 127.0.0.1:${port}`)
    }
    if (listener.pending.length >= listener.backlog) {
      throw netError('ECONNREFUSED', 'listen backlog full')
    }
    if (localPort !== 0) {
      // bind 済みクライアントポート。listen 中・使用中の接続と
      // 同じローカルポートは使えない（TIME_WAIT は無い）。
      if (this.#tcpListeners.has(localPort)) {
        throw netError('EADDRINUSE', `port in use: ${localPort}`)
      }
      for (const other of this.#slots.values()) {
        if (other.kind === 'tcp-conn' && other.localPort === localPort) {
          throw netError('EADDRINUSE', `port in use: ${localPort}`)
        }
      }
    }
    record.kind = 'tcp-conn'
    record.remotePort = port
    record.localPort = localPort !== 0
      ? localPort
      : this.#allocEphemeral(new Set())
    listener.pending.push(record)
    this.#stats.tcpConnections++
    // accept 準備状態を listener の rx リングへ1バイトで知らせる
    // （ゲスト側 poll が acceptReady で読む。accept が1バイト消費）。
    new StdinWriter(listener.sabs.tcpRx).write(new Uint8Array([1]))
    const waiter = listener.acceptWaiters.shift()
    waiter?.()
    return { localPort: record.localPort, remotePort: port }
  }

  async #tcpAccept(pid, slotSabs, listener, { newSlot, nohang = false }) {
    if (listener.kind !== 'tcp-listen') {
      throw netError('EINVAL', 'not a listening socket')
    }
    if (!Number.isInteger(newSlot) || slotSabs[newSlot] == null) {
      throw netError('EINVAL', `bad slot: ${newSlot}`)
    }
    while (listener.pending.length === 0) {
      if (nohang) return { accepted: false }
      if (listener.kind !== 'tcp-listen') {
        throw netError('EINVAL', 'listener closed')
      }
      await new Promise((resolve) => listener.acceptWaiters.push(resolve))
    }
    const client = listener.pending.shift()
    // connect 時の accept 準備信号を1バイト消費する
    new StdinReader(listener.sabs.tcpRx).readAvailable(1)
    const server = this.#slotRecord(pid, newSlot, slotSabs[newSlot])
    if (server.kind != null) throw netError('EINVAL', 'accept slot in use')
    server.kind = 'tcp-conn'
    server.localPort = listener.localPort
    server.remotePort = client.localPort
    client.peer = server
    server.peer = client
    // データ面ポンプ開始。client が accept 前に書いた分は tx リングに
    // 溜まっているので、ここから流れ始める。
    client.pumpOut = pumpTcpDirection(client.sabs.tcpTx, server.sabs.tcpRx)
    server.pumpOut = pumpTcpDirection(server.sabs.tcpTx, client.sabs.tcpRx)
    return {
      accepted: true,
      localPort: server.localPort,
      remotePort: server.remotePort
    }
  }

  #udpBind(record, { port = 0, address }) {
    assertLocalhost(address)
    assertPort(port)
    if (record.udpLocalPort != null) {
      throw netError('EINVAL', 'udp socket already bound')
    }
    let localPort = port
    if (localPort === 0) {
      localPort = this.#allocEphemeral(this.#udpBindings)
    } else if (this.#udpBindings.has(localPort)) {
      throw netError('EADDRINUSE', `port in use: ${localPort}`)
    }
    record.udpLocalPort = localPort
    if (record.kind == null) record.kind = 'udp'
    this.#udpBindings.set(localPort, record)
    this.#startUdpPump(record)
    return { localPort }
  }

  #startUdpPump(record) {
    if (record.udpPumpState != null) return
    const state = { stopped: false }
    record.udpPumpState = state
    const tx = new DatagramRing(record.sabs.udpTx)
    const routeOne = () => {
      const datagram = tx.tryReceive()
      if (datagram == null) return false
      const dest = this.#udpBindings.get(datagram.dstPort)
      if (dest == null || dest.udpPumpState?.stopped) {
        this.#stats.udpDropped++
        return true
      }
      const rx = new DatagramRing(dest.sabs.udpRx)
      const ok = rx.trySend(
        datagram.data, record.udpLocalPort ?? datagram.srcPort,
        datagram.dstPort)
      if (!ok) this.#stats.udpDropped++
      return true
    }
    record.udpDrainSync = () => { while (routeOne()) {} }
    ;(async () => {
      while (!state.stopped) {
        if (routeOne()) continue
        if (tx.writerClosed) return
        await waitHeader(tx.header, 0, Atomics.load(tx.header, 0))
      }
    })()
  }

  async #closeSlot(record) {
    // TCP 接続は未中継分を相手が読むまで待って流し切ってから解放する
    // （満杯 rx への同期 drain だけだと負荷時に末尾が捨てられる）。
    if (record.kind === 'tcp-conn' && record.pumpOut != null) {
      await record.pumpOut.drainAsync()
    }
    this.#releaseRecord(record)
    return {}
  }

  #releaseRecord(record) {
    if (record.kind === 'tcp-listen') {
      if (this.#tcpListeners.get(record.localPort) === record) {
        this.#tcpListeners.delete(record.localPort)
      }
      // accept 待ち client へは EOF（rx を閉じる）
      for (const client of record.pending ?? []) {
        new StdinWriter(client.sabs.tcpRx).close()
        client.peer = null
      }
      record.pending = []
      for (const waiter of record.acceptWaiters ?? []) waiter()
      record.acceptWaiters = []
    }
    if (record.kind === 'tcp-conn') {
      // 自 tx の残りを相手 rx へ同期的に流してからポンプを止める。
      // これで close RPC 完了後にスロットを再利用しても競合しない。
      record.pumpOut?.drainSync(true)
      record.pumpOut?.stop()
      record.pumpOut = null
      record.peer = null
    }
    if (record.udpLocalPort != null) {
      if (this.#udpBindings.get(record.udpLocalPort) === record) {
        this.#udpBindings.delete(record.udpLocalPort)
      }
      record.udpLocalPort = null
    }
    if (record.udpPumpState != null) {
      record.udpDrainSync?.()
      record.udpPumpState.stopped = true
      record.udpPumpState = null
      record.udpDrainSync = null
    }
    record.kind = null
    record.localPort = null
    record.remotePort = null
    this.#slots.delete(record.key)
  }

  /** プロセス終了時: その pid の全スロットを解放し、相手へ EOF。 */
  releaseProcess(pid) {
    for (const record of [...this.#slots.values()]) {
      if (record.pid !== pid) continue
      if (record.kind === 'tcp-conn') {
        // 送信側が消えたので tx を閉じ、ポンプに残りを流させる。
        // 受信側も消えるので rx readerClosed で相手 write を EPIPE に。
        new StdinWriter(record.sabs.tcpTx).close()
        new StdinReader(record.sabs.tcpRx).close()
      }
      this.#releaseRecord(record)
    }
  }
}

// --- ゲスト側クライアント ---

function toBytes(data) {
  if (typeof data === 'string') return new TextEncoder().encode(data)
  if (data instanceof Uint8Array) return data
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data)
}

export class TcpSocket {
  #client
  #slot
  #tx
  #rx
  #txHeader
  closed = false
  listening = false
  localPort = null
  remotePort = null
  remoteAddress = '127.0.0.1'
  localAddress = '127.0.0.1'

  constructor(client, slotIndex, sabs) {
    this.#client = client
    this.#slot = slotIndex
    this.#tx = new StdinWriter(sabs.tcpTx)
    this.#rx = new StdinReader(sabs.tcpRx)
    this.#txHeader = new Int32Array(sabs.tcpTx, 0, 4)
  }

  get slot() { return this.#slot }
  get available() { return this.#rx.available }
  get eof() { return this.#rx.eof }
  /** listen 中で accept 待ち接続があるか（poll 用）。 */
  get acceptReady() { return this.listening && this.#rx.available > 0 }

  listen(port = 0, { address, backlog } = {}) {
    const result = this.#client.call({
      op: 'tcp-listen', slot: this.#slot, port, address, backlog
    })
    this.listening = true
    this.localPort = result.localPort
    return this
  }

  connect(port, address = '127.0.0.1', { localPort = 0 } = {}) {
    const result = this.#client.call({
      op: 'tcp-connect', slot: this.#slot, port, address, localPort
    })
    this.localPort = result.localPort
    this.remotePort = result.remotePort
    return this
  }

  /**
   * accept。nohang で接続が無ければ null。ブロッキング時は接続が
   * 来るまで RPC 内で待つ（Worker スレッドが止まる）。
   */
  accept({ nohang = false } = {}) {
    const accepted = this.#client.allocSlot()
    try {
      const result = this.#client.call({
        op: 'tcp-accept', slot: this.#slot,
        newSlot: accepted.index, nohang
      })
      if (!result.accepted) {
        this.#client.freeSlot(accepted.index)
        return null
      }
      const socket = new TcpSocket(this.#client, accepted.index, accepted.sabs)
      socket.localPort = result.localPort
      socket.remotePort = result.remotePort
      return socket
    } catch (e) {
      this.#client.freeSlot(accepted.index)
      throw e
    }
  }

  /** ブロッキング read。EOF は空。 */
  read(length = 65536) {
    if (this.closed) return new Uint8Array(0)
    return this.#rx.read(length)
  }

  /** ノンブロッキング read。無ければ空（eof で判定）。 */
  readAvailable(length = 65536) {
    if (this.closed) return new Uint8Array(0)
    return this.#rx.readAvailable(length)
  }

  /** 消費せずに覗く（MSG_PEEK 用）。無ければ空（eof で判定）。 */
  peekAvailable(length = 65536) {
    if (this.closed) return new Uint8Array(0)
    return this.#rx.peek(length)
  }

  /**
   * データか EOF まで待つ。timeoutMs 指定時は期限で false。
   * listen 中は accept 準備信号も「読める」に数える。
   */
  waitReadable(timeoutMs = null) {
    if (this.closed) return true
    return this.#rx.waitReadable(timeoutMs)
  }

  /** 送信リングに空きが出るまで待つ。期限切れは false。 */
  waitWritable(timeoutMs = null) {
    if (this.closed) return true
    return this.#tx.waitWritable(timeoutMs)
  }

  /**
   * timeoutMs 以内にデータが来れば読んで返し、来なければ null。
   * EOF は空。timeoutMs=null は通常のブロッキング read。
   */
  readTimed(length = 65536, timeoutMs = null) {
    if (this.closed) return new Uint8Array(0)
    if (timeoutMs == null) return this.#rx.read(length)
    const data = this.#rx.readTimed(length, { vmin: 0, vtimeMs: timeoutMs })
    if (data.length === 0 && !this.#rx.eof) return null
    return data
  }

  /** 全量書くまでブロック。相手が閉じたら EPIPE。 */
  write(data) {
    const bytes = toBytes(data)
    let done = 0
    while (done < bytes.length) {
      if (this.closed || this.#tx.readerClosed) {
        throw netError('EPIPE', 'socket closed by peer')
      }
      const written = this.#tx.write(bytes.subarray(done))
      done += written
      if (written === 0) {
        Atomics.wait(this.#txHeader, 1, Atomics.load(this.#txHeader, 1), 1000)
      }
    }
    return done
  }

  /** ノンブロッキング write。書けた分を返す（0 は満杯）。 */
  writeAvailable(data) {
    if (this.closed || this.#tx.readerClosed) {
      throw netError('EPIPE', 'socket closed by peer')
    }
    return this.#tx.write(toBytes(data))
  }

  get writable() { return !this.closed && !this.#tx.readerClosed }
  get writeFree() { return this.#tx.free }

  /** 半閉鎖: 送信終了（相手は残りを読んで EOF）。 */
  shutdownWrite() {
    this.#tx.close()
  }

  /** 半閉鎖: 受信終了（相手 write は EPIPE）。 */
  shutdownRead() {
    this.#rx.close()
  }

  close() {
    if (this.closed) return
    this.closed = true
    try { this.#tx.close() } catch { /* 無視 */ }
    try { this.#rx.close() } catch { /* 無視 */ }
    try {
      this.#client.call({ op: 'close', slot: this.#slot })
    } catch { /* ホスト側はプロセス終了でも解放する */ }
    this.#client.freeSlot(this.#slot)
  }
}

export class UdpSocket {
  #client
  #slot
  #tx
  #rx
  closed = false
  localPort = null
  localAddress = '127.0.0.1'
  /** 送信リング満杯時の既定挙動: 'block' | 'drop' | 'error' */
  overflow = 'block'

  constructor(client, slotIndex, sabs) {
    this.#client = client
    this.#slot = slotIndex
    this.#tx = new DatagramRing(sabs.udpTx)
    this.#rx = new DatagramRing(sabs.udpRx)
  }

  get slot() { return this.#slot }
  get available() { return this.#rx.buffered }

  bind(port = 0, address) {
    const result = this.#client.call({
      op: 'udp-bind', slot: this.#slot, port, address
    })
    this.localPort = result.localPort
    return this
  }

  #ensureBound() {
    if (this.localPort == null) this.bind(0)
  }

  /**
   * データグラム送信。overflow: 'block'（空くまで待つ）/
   * 'drop'（捨てて 0）/ 'error'（EAGAIN）。戻り値は送れたバイト数。
   */
  send(data, port, address = '127.0.0.1', { overflow } = {}) {
    assertLocalhost(address)
    assertPort(port, { allowZero: false })
    this.#ensureBound()
    const bytes = toBytes(data)
    const mode = overflow ?? this.overflow
    for (;;) {
      if (this.closed) throw netError('EBADF', 'socket closed')
      if (this.#tx.trySend(bytes, this.localPort, port)) return bytes.length
      if (mode === 'drop') return 0
      if (mode === 'error') throw netError('EAGAIN', 'udp send ring full')
      Atomics.wait(this.#tx.header, 1, Atomics.load(this.#tx.header, 1), 1000)
    }
  }

  /** ブロッキング受信。{data, port, address}。close で null。 */
  recv(length = 65536) {
    for (;;) {
      const datagram = this.#rx.tryReceive()
      if (datagram != null) {
        return {
          data: datagram.data.subarray(0, length),
          port: datagram.srcPort,
          address: '127.0.0.1'
        }
      }
      if (this.closed || this.#rx.writerClosed) return null
      Atomics.wait(this.#rx.header, 0, Atomics.load(this.#rx.header, 0), 100)
    }
  }

  /** ノンブロッキング受信。無ければ null。 */
  recvAvailable(length = 65536) {
    const datagram = this.#rx.tryReceive()
    if (datagram == null) return null
    return {
      data: datagram.data.subarray(0, length),
      port: datagram.srcPort,
      address: '127.0.0.1'
    }
  }

  /** 消費せずに先頭データグラムを覗く（MSG_PEEK / FIONREAD 用）。 */
  peekAvailable(length = 65536) {
    const datagram = this.#rx.peekReceive()
    if (datagram == null) return null
    return {
      data: datagram.data.subarray(0, length),
      fullLength: datagram.data.length,
      port: datagram.srcPort,
      address: '127.0.0.1'
    }
  }

  /** データグラムが来るまで待つ。timeoutMs 指定時は期限で false。 */
  waitReadable(timeoutMs = null) {
    const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
    while (!this.closed && !this.#rx.writerClosed &&
           this.#rx.peekReceive() == null) {
      if (deadline == null) {
        Atomics.wait(this.#rx.header, 0, Atomics.load(this.#rx.header, 0), 100)
      } else {
        const remain = deadline - Date.now()
        if (remain <= 0) return false
        Atomics.wait(this.#rx.header, 0, Atomics.load(this.#rx.header, 0),
          Math.min(remain, 100))
      }
    }
    return true
  }

  /** 送信リングに空きが出るまで待つ。期限切れは false。 */
  waitWritable(timeoutMs = null) {
    const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
    while (!this.closed && this.#tx.free === 0) {
      if (deadline == null) {
        Atomics.wait(this.#tx.header, 1, Atomics.load(this.#tx.header, 1), 100)
      } else {
        const remain = deadline - Date.now()
        if (remain <= 0) return false
        Atomics.wait(this.#tx.header, 1, Atomics.load(this.#tx.header, 1),
          Math.min(remain, 100))
      }
    }
    return true
  }

  /**
   * timeoutMs 以内にデータグラムが来れば返し、来なければ null。
   * timeoutMs=null は通常のブロッキング recv。
   */
  recvTimed(length = 65536, timeoutMs = null) {
    if (timeoutMs == null) return this.recv(length)
    if (!this.waitReadable(timeoutMs)) return null
    return this.recvAvailable(length)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.#tx.closeWrite()
    this.#rx.closeRead()
    try {
      this.#client.call({ op: 'close', slot: this.#slot })
    } catch { /* 無視 */ }
    this.#client.freeSlot(this.#slot)
  }
}

/**
 * ゲスト側ネットクライアント。同期 API（Worker 内でのみ使える）。
 * スロットは close で返却され再利用される。再利用時はリングを
 * 初期化する（前使用者の残データ・close フラグを消す）。
 */
export class NetClient {
  #sab
  #slots
  #free

  constructor({ sab, slots }) {
    this.#sab = sab
    this.#slots = slots
    this.#free = new Set(slots.map((_, i) => i))
  }

  get freeSlotCount() { return this.#free.size }

  call(request) {
    const { json } = syncCall(this.#sab, request)
    if (!json.ok) {
      throw netError(json.error?.code ?? 'EIO', json.error?.message)
    }
    return json
  }

  allocSlot() {
    const index = this.#free.values().next().value
    if (index == null) {
      throw netError('EMFILE',
        'socket slots exhausted (close sockets)')
    }
    this.#free.delete(index)
    const sabs = this.#slots[index]
    // 再利用スロットの初期化。ホストポンプが前使用者分で動いている
    // 場合は close 済みのはずで、ヘッダ初期化で止まる。
    for (const sab of Object.values(sabs)) {
      new Int32Array(sab, 0, 4).fill(0)
    }
    return { index, sabs }
  }

  freeSlot(index) {
    this.#free.add(index)
  }

  tcpSocket() {
    const { index, sabs } = this.allocSlot()
    return new TcpSocket(this, index, sabs)
  }

  udpSocket() {
    const { index, sabs } = this.allocSlot()
    return new UdpSocket(this, index, sabs)
  }
}

/** ホスト側: ゲストの制御 RPC チャネルを serve する。停止関数を返す。 */
export function serveNetChannel(registry, pid, channel) {
  return serveSyncChannel(channel.sab, (request) =>
    registry.handle(pid, channel.slots, request))
}
