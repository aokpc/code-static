// SharedArrayBuffer + Atomics.wait によるブロッキングstdinチャネル。
//
// メインスレッド（ターミナル入力）→ Worker（scanf / input() 等のブロッキング読み取り）
// の一方向バイトストリーム。cross-origin isolation（coi-serviceworkerで有効化）が前提。
//
// レイアウト:
//   Int32 header[0] writePos（累計書き込みバイト数）
//   Int32 header[1] eof（1でEOF）
//   Int32 header[2] interrupt（1で割り込み要求。読み取り側を起こす）
//   Int32 header[3] readPos（累計読み取りバイト数。書き込み側のフロー制御用）
//   Uint8 data[CAPACITY] リングバッファ（headerの後ろ）
//
// フロー制御: 書き込み側は未読分（writePos - readPos）がCAPACITYを
// 超えない範囲だけリングへ入れ、超過分はWriter内のキューに保持して
// 読み取りが進むたびに分割供給する。64KB超のパイプ入力やペーストでも
// 切り捨て・上書き破壊は起きない。メインスレッドはAtomics.waitで
// ブロックできないため、再開はAtomics.waitAsync（無ければタイマー
// ポーリング）で readPos の変化を待って行う。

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
  private eofRequested = false
  private disposed = false
  /** リングに入りきらない分の待ち行列（先頭チャンクは queueOffset から未供給）。 */
  private queue: Uint8Array[] = []
  private queueOffset = 0
  private pumpScheduled = false
  private pumpTimer: ReturnType<typeof setTimeout> | null = null

  constructor() {
    this.sab = new SharedArrayBuffer(HEADER_BYTES + CAPACITY)
    this.header = new Int32Array(this.sab, 0, 4)
    this.data = new Uint8Array(this.sab, HEADER_BYTES, CAPACITY)
  }

  write(bytes: Uint8Array): void {
    if (this.closed || this.disposed || bytes.length === 0) return
    if (this.queue.length === 0) {
      // 空きに収まる分はコピーせず直接リングへ。残りだけ複製してキューへ
      // （呼び出し側がバッファを再利用しても壊れないように）
      const written = this.writeToRing(bytes)
      if (written < bytes.length) this.queue.push(bytes.slice(written))
    } else {
      // 順序維持のため、キューがある間は直接書かず後ろに並べる
      this.queue.push(bytes.slice())
    }
    this.pump()
  }

  writeText(text: string): void {
    this.write(new TextEncoder().encode(text))
  }

  eof(): void {
    if (this.closed) return
    this.closed = true
    this.eofRequested = true
    // キューが残っている間はEOFを通知しない（全バイト供給後に通知する）
    this.pump()
  }

  /** 読み取り側を起こして割り込みを伝える（PythonのCtrl+C等）。 */
  interrupt(): void {
    // 未供給のキューは破棄する（端末のCtrl+Cが入力キューを流すのと同じ。
    // リング内の未読分は従来どおり割り込みより優先される）
    this.queue = []
    this.queueOffset = 0
    this.cancelScheduledPump()
    Atomics.store(this.header, 2, 1)
    Atomics.notify(this.header, 0)
    this.finishEofIfDrained()
  }

  /** 実行終了時の後始末。未供給キューと再開待ちを捨てる。 */
  dispose(): void {
    this.disposed = true
    this.queue = []
    this.queueOffset = 0
    this.cancelScheduledPump()
  }

  /** 空き容量の範囲でリングへ書き、書けたバイト数を返す。 */
  private writeToRing(bytes: Uint8Array): number {
    const readPos = Atomics.load(this.header, 3)
    const free = CAPACITY - (this.writePos - readPos)
    const n = Math.min(free, bytes.length)
    if (n <= 0) return 0
    const start = this.writePos % CAPACITY
    const first = Math.min(n, CAPACITY - start)
    this.data.set(bytes.subarray(0, first), start)
    if (n > first) this.data.set(bytes.subarray(first, n), 0)
    this.writePos += n
    Atomics.store(this.header, 0, this.writePos)
    Atomics.notify(this.header, 0)
    return n
  }

  /** キューから空き容量分をリングへ移し、残れば readPos の変化を待って再開する。 */
  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0]
      const written = this.writeToRing(head.subarray(this.queueOffset))
      if (written === 0) break
      this.queueOffset += written
      if (this.queueOffset >= head.length) {
        this.queue.shift()
        this.queueOffset = 0
      }
    }
    if (this.queue.length === 0) {
      this.finishEofIfDrained()
      return
    }
    this.schedulePump()
  }

  private finishEofIfDrained(): void {
    if (!this.eofRequested || this.queue.length > 0) return
    this.eofRequested = false
    Atomics.store(this.header, 1, 1)
    Atomics.notify(this.header, 0)
  }

  private schedulePump(): void {
    if (this.pumpScheduled || this.disposed) return
    this.pumpScheduled = true
    const resume = () => {
      this.pumpScheduled = false
      this.pumpTimer = null
      if (!this.disposed) this.pump()
    }
    // readPos が進んだら起こしてもらう。waitAsync が無い環境は
    // キューが残っている間だけ短間隔ポーリングに落とす
    const waitAsync = (
      Atomics as {
        waitAsync?: (
          array: Int32Array,
          index: number,
          value: number
        ) => { async: boolean; value: Promise<string> | string }
      }
    ).waitAsync
    if (waitAsync != null) {
      const result = waitAsync.call(Atomics, this.header, 3, Atomics.load(this.header, 3))
      if (result.async) {
        void (result.value as Promise<string>).then(resume)
        return
      }
      // 既に readPos が変わっていた。再試行は次のタスクで（再帰回避）
      this.pumpTimer = setTimeout(resume, 0)
      return
    }
    this.pumpTimer = setTimeout(resume, 10)
  }

  private cancelScheduledPump(): void {
    if (this.pumpTimer != null) clearTimeout(this.pumpTimer)
    this.pumpTimer = null
    this.pumpScheduled = false
    // waitAsync の待ち自体は取り消せないが、起きたときの pump は
    // キューが空なら何もしない（後から張り直した待ちと重なっても無害）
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
        // 書き込み側のフロー制御用に読み取り位置を公開して起こす
        Atomics.store(this.header, 3, this.readPos)
        Atomics.notify(this.header, 3)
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

/**
 * ノートブックのinput()用同期チャネル。
 * Workerがプロンプトをホストへ送ってブロックし、ホストが入力ボックスの
 * 結果をSABへ書いて起こす。1回分の応答専用（セル実行ごとに作る）。
 * レイアウト: header[0]=状態(0待ち/1応答/2取消), header[1]=バイト数,
 * 以降がUTF-8本文（上限64KB。超えた分は切り捨てる）。
 */
const NOTEBOOK_INPUT_CAPACITY = 64 * 1024

export class NotebookInputWriter {
  readonly sab: SharedArrayBuffer
  private header: Int32Array
  private data: Uint8Array

  constructor() {
    this.sab = new SharedArrayBuffer(8 + NOTEBOOK_INPUT_CAPACITY)
    this.header = new Int32Array(this.sab, 0, 2)
    this.data = new Uint8Array(this.sab, 8, NOTEBOOK_INPUT_CAPACITY)
  }

  /** 入力結果を書く。nullは取消（Worker側でEOFError）。 */
  respond(text: string | null): void {
    if (text == null) {
      Atomics.store(this.header, 0, 2)
    } else {
      const bytes = new TextEncoder().encode(text)
      const n = Math.min(bytes.length, NOTEBOOK_INPUT_CAPACITY)
      this.data.set(bytes.subarray(0, n))
      Atomics.store(this.header, 1, n)
      Atomics.store(this.header, 0, 1)
    }
    Atomics.notify(this.header, 0)
  }
}

/** Worker側: input()の応答をブロックして待つ。取消ならnull。 */
export function waitNotebookInput(sab: SharedArrayBuffer): string | null {
  const header = new Int32Array(sab, 0, 2)
  const data = new Uint8Array(sab, 8, NOTEBOOK_INPUT_CAPACITY)
  for (;;) {
    const state = Atomics.load(header, 0)
    if (state === 1) {
      const n = Atomics.load(header, 1)
      const text = new TextDecoder().decode(data.slice(0, n))
      Atomics.store(header, 0, 0)
      Atomics.store(header, 1, 0)
      return text
    }
    if (state === 2) {
      Atomics.store(header, 0, 0)
      return null
    }
    Atomics.wait(header, 0, 0)
  }
}
