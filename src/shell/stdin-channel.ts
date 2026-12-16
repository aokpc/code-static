// SharedArrayBuffer 実測プローブとノートブック input() チャネル。
//
// SAB必須化（2026-12-17）に伴い、legacy 実行系の stdin チャネル
// （StdinWriter / StdinReader 等）は撤去した。実行系の stdin は
// avfs protocol（src/avfs/vfs/protocol.js）が担う。ここに残るのは
// 起動時SAB判定（main.ts）・clangd起動判定・デバッグ情報で使う
// 実測プローブと、Jupyter カーネルの input() 同期チャネルのみ。

/** SAB対応か。stdinチャネル（sab＋複製可）とclangd（共有メモリ＋複製可）の両条件。 */
export function sabSupported(): boolean {
  const probe = sharedMemoryProbe()
  return probe.sab && probe.sharedMemory && probe.sabCloneable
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
