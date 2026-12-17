// 同期ゲスト用 SAB チャネルのレイアウト。
//
// ヘッダ Int32[8]: [state, reqJsonLen, reqBinLen, resJsonLen, resBinLen, seq, -, -]
// state: 0=空き 1=要求あり 2=応答あり
// データ領域: JSON（UTF-8）+ バイナリの順で詰める。要求と応答で同じ領域を再利用。
// 大きい読み書きはクライアント側でチャンク分割する（CHUNK_BYTES）。
export const HEADER_INTS = 8
export const DATA_CAPACITY = 256 * 1024
export const CHUNK_BYTES = 192 * 1024

export function createSyncChannel() {
  return new SharedArrayBuffer(HEADER_INTS * 4 + DATA_CAPACITY)
}

export function channelViews(sab) {
  return {
    header: new Int32Array(sab, 0, HEADER_INTS),
    data: new Uint8Array(sab, HEADER_INTS * 4, DATA_CAPACITY)
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function writePayload(views, jsonObj, binary) {
  const json = encoder.encode(JSON.stringify(jsonObj))
  const bin = binary == null ? new Uint8Array(0)
    : binary instanceof Uint8Array ? binary : new Uint8Array(binary)
  if (json.length + bin.length > DATA_CAPACITY) {
    const e = new Error('E2BIG: payload exceeds sync channel capacity')
    e.code = 'E2BIG'
    throw e
  }
  views.data.set(json, 0)
  views.data.set(bin, json.length)
  return { jsonLen: json.length, binLen: bin.length }
}

function readPayload(views, jsonLen, binLen) {
  const json = JSON.parse(decoder.decode(views.data.slice(0, jsonLen)))
  const binary = views.data.slice(jsonLen, jsonLen + binLen)
  return { json, binary }
}

/** ゲスト側: 要求を書いて state=1 にし、応答を待つ（Worker 内でのみ可）。 */
export function syncCall(sab, request, binary) {
  const views = channelViews(sab)
  const { header } = views
  const { jsonLen, binLen } = writePayload(views, request, binary)
  Atomics.store(header, 1, jsonLen)
  Atomics.store(header, 2, binLen)
  Atomics.add(header, 5, 1)
  Atomics.store(header, 0, 1)
  Atomics.notify(header, 0)
  while (Atomics.load(header, 0) !== 2) {
    Atomics.wait(header, 0, 1)
  }
  const res = readPayload(views, Atomics.load(header, 3), Atomics.load(header, 4))
  Atomics.store(header, 0, 0)
  Atomics.notify(header, 0)
  return res
}

/**
 * デーモン側: チャネルを1つ処理するループを回す。
 * handler(request, binary) -> {json, binary} を返す async 関数。
 * 戻り値の stop() で終了する。
 */
export function serveSyncChannel(sab, handler) {
  const views = channelViews(sab)
  const { header } = views
  let stopped = false
  ;(async () => {
    while (!stopped) {
      const state = Atomics.load(header, 0)
      if (state !== 1) {
        if (typeof Atomics.waitAsync === 'function') {
          const { async: isAsync, value } = Atomics.waitAsync(header, 0, state, 1000)
          if (isAsync) await value
        } else {
          await new Promise((r) => setTimeout(r, 2))
        }
        continue
      }
      const { json, binary } = readPayload(
        views, Atomics.load(header, 1), Atomics.load(header, 2))
      let response
      try {
        response = await handler(json, binary)
      } catch (e) {
        response = {
          json: { ok: false, error: { code: 'EIO', message: String(e) } },
          binary: null
        }
      }
      const { jsonLen, binLen } = writePayload(views, response.json, response.binary)
      Atomics.store(header, 3, jsonLen)
      Atomics.store(header, 4, binLen)
      Atomics.store(header, 0, 2)
      Atomics.notify(header, 0)
    }
  })()
  return () => { stopped = true }
}

// --- stdin SAB リングバッファ ---
//
// レイアウト: ヘッダ Int32[4] = [writePos, readPos, writerClosed, readerClosed]
// + データ領域（容量は SAB サイズから逆算）。pos は単調増加カウンタで、
// 実位置は pos % capacity。空き = capacity - (writePos - readPos)。
// 方針:
// - ゲスト read はブロッキング（Atomics.wait）。データが来るか writerClosed
//   でバッファが空になる（EOF）まで待つ。
// - ホスト write はノンブロッキングで、入った分だけ返す（メインスレッドは
//   Atomics.wait できないため）。溢れ分のキューイングは ProcessManager 側
//   （上限・drain 通知もそちら。StdinWriter 自体はリング容量が上限）。
// - readerClosed（ゲストが fd 0 を閉じた）後の write は 0 を返す（EPIPE 相当）。

export const STDIN_CAPACITY = 64 * 1024
const STDIN_HEADER_INTS = 4

export function createStdinChannel(capacity = STDIN_CAPACITY) {
  return new SharedArrayBuffer(STDIN_HEADER_INTS * 4 + capacity)
}

function stdinViews(sab) {
  return {
    header: new Int32Array(sab, 0, STDIN_HEADER_INTS),
    data: new Uint8Array(sab, STDIN_HEADER_INTS * 4)
  }
}

/** ホスト側（書き手）。メインスレッドでも使える。 */
export class StdinWriter {
  #header
  #data
  #closed = false

  constructor(sab) {
    const views = stdinViews(sab)
    this.#header = views.header
    this.#data = views.data
  }

  get capacity() { return this.#data.length }
  get readerClosed() { return Atomics.load(this.#header, 3) !== 0 }
  get buffered() {
    return Atomics.load(this.#header, 0) - Atomics.load(this.#header, 1)
  }
  get free() { return this.capacity - this.buffered }

  /**
   * 入る分だけ書いて書けたバイト数を返す。閉じていたら 0。
   * ArrayBuffer / TypedArray / DataView も受け付け、view の
   * byteOffset・byteLength を尊重してバイト列のまま書く。
   */
  write(bytes) {
    if (this.#closed || this.readerClosed) return 0
    const data = bytes instanceof Uint8Array ? bytes
      : bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new Uint8Array(bytes)
    const n = Math.min(data.length, this.free)
    if (n <= 0) return 0
    const writePos = Atomics.load(this.#header, 0)
    const start = writePos % this.capacity
    const first = Math.min(n, this.capacity - start)
    this.#data.set(data.subarray(0, first), start)
    if (n > first) this.#data.set(data.subarray(first, n), 0)
    Atomics.store(this.#header, 0, writePos + n)
    Atomics.notify(this.#header, 0)
    return n
  }

  /** EOF を通知する。以後の write は 0。 */
  close() {
    if (this.#closed) return
    this.#closed = true
    Atomics.store(this.#header, 2, 1)
    Atomics.notify(this.#header, 0)
  }

  get closed() { return this.#closed }

  /**
   * 空きが出るか読み手が閉じるまで待つ。timeoutMs 指定時は期限で
   * false、書ける状態になれば true。timeoutMs=null は無期限。
   */
  waitWritable(timeoutMs = null) {
    const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
    while (this.free === 0 && !this.readerClosed && !this.#closed) {
      if (deadline == null) {
        Atomics.wait(this.#header, 1, Atomics.load(this.#header, 1))
      } else {
        const remain = deadline - Date.now()
        if (remain <= 0) return false
        Atomics.wait(this.#header, 1, Atomics.load(this.#header, 1), remain)
      }
    }
    return true
  }

  /** readPos が進んだら呼ばれる（waitAsync があれば）。戻り値は解除関数。 */
  onDrain(callback) {
    let active = true
    const watch = async () => {
      while (active) {
        const readPos = Atomics.load(this.#header, 1)
        if (typeof Atomics.waitAsync === 'function') {
          const { async: isAsync, value } =
            Atomics.waitAsync(this.#header, 1, readPos, 1000)
          if (isAsync) await value
        } else {
          await new Promise((r) => setTimeout(r, 2))
        }
        if (active) callback()
      }
    }
    watch()
    return () => { active = false }
  }
}

/** ゲスト側（読み手）。Worker 内でのみブロッキング read 可。 */
export class StdinReader {
  #header
  #data

  constructor(sab) {
    const views = stdinViews(sab)
    this.#header = views.header
    this.#data = views.data
  }

  get capacity() { return this.#data.length }
  get available() {
    return Atomics.load(this.#header, 0) - Atomics.load(this.#header, 1)
  }
  get writerClosed() { return Atomics.load(this.#header, 2) !== 0 }
  get eof() { return this.writerClosed && this.available === 0 }

  #take(length) {
    const n = Math.min(length, this.available)
    if (n <= 0) return new Uint8Array(0)
    const readPos = Atomics.load(this.#header, 1)
    const start = readPos % this.capacity
    const first = Math.min(n, this.capacity - start)
    const out = new Uint8Array(n)
    out.set(this.#data.subarray(start, start + first), 0)
    if (n > first) out.set(this.#data.subarray(0, n - first), first)
    Atomics.store(this.#header, 1, readPos + n)
    Atomics.notify(this.#header, 1)
    return out
  }

  /** ノンブロッキング read。無ければ空（EOF かどうかは eof で判定）。 */
  readAvailable(length) {
    return this.#take(length)
  }

  /** 消費せずに先頭を覗く（MSG_PEEK 用）。無ければ空。 */
  peek(length) {
    const n = Math.min(length, this.available)
    if (n <= 0) return new Uint8Array(0)
    const readPos = Atomics.load(this.#header, 1)
    const start = readPos % this.capacity
    const out = new Uint8Array(n)
    const first = Math.min(n, this.capacity - start)
    out.set(this.#data.subarray(start, start + first), 0)
    if (n > first) out.set(this.#data.subarray(0, n - first), first)
    return out
  }

  /**
   * データか EOF が来るまで待つ。timeoutMs 指定時は期限で false、
   * 来れば true。timeoutMs=null は無期限。
   */
  waitReadable(timeoutMs = null) {
    const deadline = timeoutMs == null ? null : Date.now() + timeoutMs
    while (this.available === 0 && !this.writerClosed) {
      if (deadline == null) {
        Atomics.wait(this.#header, 0, Atomics.load(this.#header, 0))
      } else {
        const remain = deadline - Date.now()
        if (remain <= 0) return false
        Atomics.wait(this.#header, 0, Atomics.load(this.#header, 0), remain)
      }
    }
    return true
  }

  /** ブロッキング read。データか EOF まで Atomics.wait で待つ。 */
  read(length) {
    while (this.available === 0 && !this.writerClosed) {
      Atomics.wait(this.#header, 0, Atomics.load(this.#header, 0))
    }
    return this.#take(length)
  }

  /**
   * termios 非canonical の VMIN/VTIME 意味論で読む。
   * - vmin>0, vtimeMs=0: vmin バイト集まるまで待つ
   * - vmin>0, vtimeMs>0: 最初の1バイト後、バイトごとにタイマを
   *   リスタートし、vtimeMs 以内に次が来なければ集まった分で返す
   * - vmin=0, vtimeMs>0: vtimeMs 待って無ければ空で返す
   * - vmin=0, vtimeMs=0: 即時返却
   * EOF（writerClosed）は常に即時返却の条件になる。
   */
  readTimed(length, { vmin = 1, vtimeMs = 0 } = {}) {
    const want = Math.min(length, Math.max(vmin, 1))
    if (vmin === 0 && vtimeMs === 0) return this.#take(length)
    const chunks = []
    let total = 0
    let deadline = null
    if (vmin === 0) deadline = Date.now() + vtimeMs
    while (total < want && !this.writerClosed) {
      if (this.available > 0) {
        const data = this.#take(Math.min(length - total, this.available))
        chunks.push(data)
        total += data.length
        if (vmin > 0 && vtimeMs > 0 && total < want) {
          deadline = Date.now() + vtimeMs
        }
        continue
      }
      if (deadline != null) {
        const remain = deadline - Date.now()
        if (remain <= 0) break
        Atomics.wait(this.#header, 0, Atomics.load(this.#header, 0), remain)
      } else {
        Atomics.wait(this.#header, 0, Atomics.load(this.#header, 0))
      }
    }
    if (total === 0 && this.available > 0) return this.#take(length)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
    return out
  }

  /** fd 0 を閉じる。以後のホスト write は 0 になる。 */
  close() {
    Atomics.store(this.#header, 3, 1)
    Atomics.notify(this.#header, 1)
  }
}
