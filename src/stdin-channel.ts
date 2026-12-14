// SharedArrayBuffer + Atomics.wait によるブロッキングstdinチャネル。
//
// メインスレッド（ターミナル入力）→ Worker（scanf / input() 等のブロッキング読み取り）
// の一方向バイトストリーム。cross-origin isolation（coi-serviceworkerで有効化）が前提。
//
// レイアウト:
//   Int32 header[0] writePos（累計書き込みバイト数）
//   Int32 header[1] eof（1でEOF）
//   Int32 header[2] interrupt（1で割り込み要求。読み取り側を起こす）
//   Uint8 data[CAPACITY] リングバッファ（headerの後ろ）

const HEADER_BYTES = 16
const CAPACITY = 64 * 1024

export function stdinChannelSupported(): boolean {
  // SABグローバル有無やCOIフラグではなく、生成＋Workerへの複製可否で判定
  // （SafariはSABグローバルが無くても共有メモリ経由で使える場合がある）
  const probe = sharedMemoryProbe()
  return probe.sab && probe.sabCloneable
}

export interface SharedMemoryProbe {
  /** SharedArrayBufferグローバルが最初から存在したか（Safariでは無い場合がある） */
  sabGlobal: boolean
  /** SABを実際に生成できるか（ポリフィル後含む） */
  sab: boolean
  /** WebAssembly.Memory({shared:true}) が生成できるか */
  sharedMemory: boolean
  /** SABをpostMessageで複製できるか（Workerへ渡せるか） */
  sabCloneable: boolean
  crossOriginIsolated: boolean
  error: string | null
}

let probeCache: SharedMemoryProbe | null = null

/**
 * SharedArrayBufferグローバルが無い環境向けポリフィル。
 * Safari（WebKit）はSABコンストラクタを公開しない一方、
 * new WebAssembly.Memory({shared:true}).buffer はSharedArrayBufferとして
 * 返るため、そのconstructorをグローバルへ補う。Emscriptenのpthread
 * グルーコード等、グローバル参照前提のコードを動かすため。
 * 補えたらtrue。
 */
export function ensureSharedArrayBufferGlobal(): boolean {
  if (typeof SharedArrayBuffer !== 'undefined') return true
  try {
    const memory = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 })
    const ctor = (memory.buffer as object).constructor as typeof SharedArrayBuffer
    if (typeof ctor !== 'function') return false
    ;(globalThis as unknown as { SharedArrayBuffer?: typeof SharedArrayBuffer }).SharedArrayBuffer =
      ctor
    return typeof SharedArrayBuffer !== 'undefined'
  } catch {
    return false
  }
}

/**
 * 共有メモリの実測プローブ。typeof SharedArrayBufferや
 * crossOriginIsolatedフラグだけでは判定しない（Safariでは
 * SABグローバルが無くても共有wasmメモリは生成できるため）。
 */
export function sharedMemoryProbe(): SharedMemoryProbe {
  if (probeCache != null) return probeCache
  const sabGlobal = typeof SharedArrayBuffer !== 'undefined'
  let sharedMemory = false
  let error: string | null = null
  try {
    const memory = new WebAssembly.Memory({ shared: true, initial: 1, maximum: 1 })
    sharedMemory = memory.buffer != null && memory.buffer.byteLength === 65536
  } catch (e) {
    error = `WebAssembly.Memory(shared): ${String(e)}`
  }
  const polyfilled = sharedMemory && ensureSharedArrayBufferGlobal()
  let sab = false
  let sabCloneable = false
  if (polyfilled) {
    try {
      const buf = new SharedArrayBuffer(4)
      sab = buf.byteLength === 4
      // Workerへ渡せるか（postMessage複製可否）も実測する
      const channel = new MessageChannel()
      channel.port1.postMessage(buf)
      channel.port1.close()
      channel.port2.close()
      sabCloneable = true
    } catch (e) {
      error = error ?? `SharedArrayBuffer生成/複製: ${String(e)}`
    }
  }
  probeCache = {
    sabGlobal,
    sab,
    sharedMemory,
    sabCloneable,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    error
  }
  return probeCache
}

/** メインスレッド側の書き込み口。 */
export class StdinWriter {
  readonly sab: SharedArrayBuffer
  private header: Int32Array
  private data: Uint8Array
  private writePos = 0
  private closed = false

  constructor() {
    this.sab = new SharedArrayBuffer(HEADER_BYTES + CAPACITY)
    this.header = new Int32Array(this.sab, 0, 4)
    this.data = new Uint8Array(this.sab, HEADER_BYTES, CAPACITY)
  }

  write(bytes: Uint8Array): void {
    if (this.closed || bytes.length === 0) return
    // リングバッファ容量を超える分は切り捨てる（ターミナル入力・パイプ想定では十分）
    const chunk = bytes.length > CAPACITY ? bytes.subarray(bytes.length - CAPACITY) : bytes
    for (let i = 0; i < chunk.length; i++) {
      this.data[(this.writePos + i) % CAPACITY] = chunk[i]
    }
    this.writePos += chunk.length
    Atomics.store(this.header, 0, this.writePos)
    Atomics.notify(this.header, 0)
  }

  writeText(text: string): void {
    this.write(new TextEncoder().encode(text))
  }

  eof(): void {
    if (this.closed) return
    this.closed = true
    Atomics.store(this.header, 1, 1)
    Atomics.notify(this.header, 0)
  }

  /** 読み取り側を起こして割り込みを伝える（PythonのCtrl+C等）。 */
  interrupt(): void {
    Atomics.store(this.header, 2, 1)
    Atomics.notify(this.header, 0)
  }
}

/** Worker側stdin読み取り口の共通形（SAB版とバッファ版）。 */
export interface StdinSource {
  read(max: number): Uint8Array
  readLine(): string | null
}

/**
 * SABが使えない環境向け: パイプ/リダイレクトで確定済みの入力バイト列を
 * そのまま読ませる（対話入力は不可だが、echo x | prog 等は動く）。
 */
export class BufferedStdin implements StdinSource {
  private pos = 0

  constructor(private data: Uint8Array) {}

  read(max: number): Uint8Array {
    const out = this.data.subarray(this.pos, this.pos + max)
    this.pos += out.length
    return new Uint8Array(out)
  }

  readLine(): string | null {
    if (this.pos >= this.data.length) return null
    const nl = this.data.indexOf(0x0a, this.pos)
    const end = nl >= 0 ? nl : this.data.length
    const line = new TextDecoder().decode(this.data.subarray(this.pos, end))
    this.pos = nl >= 0 ? nl + 1 : this.data.length
    return line.replace(/\r$/, '')
  }
}

export class StdinInterrupted extends Error {
  constructor() {
    super('stdin interrupted')
    this.name = 'StdinInterrupted'
  }
}

/** Worker側のブロッキング読み取り口。 */
export class StdinReader implements StdinSource {
  private header: Int32Array
  private data: Uint8Array
  private readPos = 0
  private pending = new Uint8Array(0)

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, 4)
    this.data = new Uint8Array(sab, HEADER_BYTES, CAPACITY)
  }

  /**
   * 最大maxバイト読む。データが無ければブロックする。
   * EOFなら空配列。割り込み要求があれば StdinInterrupted を投げる
   * （ただし未読データがある場合はそちらを優先する）。
   */
  read(max: number): Uint8Array {
    for (;;) {
      const writePos = Atomics.load(this.header, 0)
      const available = writePos - this.readPos
      if (available > 0) {
        const n = Math.min(available, max, CAPACITY)
        const out = new Uint8Array(n)
        for (let i = 0; i < n; i++) {
          out[i] = this.data[(this.readPos + i) % CAPACITY]
        }
        this.readPos += n
        return out
      }
      if (Atomics.load(this.header, 1) === 1) return new Uint8Array(0)
      if (Atomics.load(this.header, 2) === 1) {
        Atomics.store(this.header, 2, 0)
        throw new StdinInterrupted()
      }
      Atomics.wait(this.header, 0, writePos)
    }
  }

  /** 1行読む（末尾の改行は含めない）。EOFでnull。割り込みは StdinInterrupted。 */
  readLine(): string | null {
    const decoder = new TextDecoder()
    for (;;) {
      const nl = this.pending.indexOf(0x0a)
      if (nl >= 0) {
        const line = this.pending.subarray(0, nl)
        this.pending = this.pending.slice(nl + 1)
        return decoder.decode(line).replace(/\r$/, '')
      }
      const chunk = this.read(4096)
      if (chunk.length === 0) {
        if (this.pending.length === 0) return null
        const line = decoder.decode(this.pending)
        this.pending = new Uint8Array(0)
        return line.replace(/\r$/, '')
      }
      const merged = new Uint8Array(this.pending.length + chunk.length)
      merged.set(this.pending)
      merged.set(chunk, this.pending.length)
      this.pending = merged
    }
  }
}
