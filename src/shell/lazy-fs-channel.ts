// SAB遅延FSチャネル。
//
// 実行Workerがコピー範囲（collectRoot配下のスナップショット）外の
// パスへアクセスしたとき、SharedArrayBuffer + Atomics.wait で
// ホスト（メインスレッド）へ同期依頼し、ZenFSから読んで返す。
// stdinチャネルと同じ前提（cross-origin isolation）で、SABが
// 使えない環境ではチャネル自体を作らず現行挙動にフォールバックする。
//
// レイアウト:
//   Int32 header[0] state（0=空き、1=依頼あり、2=応答あり）
//   Int32 header[1] 依頼バイト数 / [2] 依頼JSON長
//   Int32 header[3] 応答バイト数 / [4] 応答JSON長
//   Uint8 data[CAPACITY] 依頼/応答の共用バッファ（JSON + バイナリ）
//
// ファイル内容はチャンクで往復する。一度読んだファイルはWorker側FSに
// キャッシュされ、再アクセスでは往復しない。

export const LAZY_FS_CAPACITY = 256 * 1024
const HEADER_BYTES = 32
export const LAZY_FS_CHUNK = 192 * 1024

export type LazyFsOp =
  | 'stat'
  | 'readdir'
  | 'read'
  | 'write'
  | 'mkdir'
  | 'unlink'
  | 'rmdir'
  | 'rename'
  | 'readMany'

export interface LazyFsRequest {
  op: LazyFsOp
  path: string
  /** readMany対象パス群 */
  paths?: string[]
  to?: string
  offset?: number
  length?: number
  truncate?: boolean
}

export interface LazyFsStat {
  kind: 'file' | 'directory'
  size: number
  mtimeMs: number
  mode: number
}

export interface LazyFsEntry {
  name: string
  kind: 'file' | 'directory'
}

export interface LazyFsResponse {
  ok: boolean
  code?: string
  stat?: LazyFsStat
  entries?: LazyFsEntry[]
  bytes?: number
  size?: number
  /** readMany: 各ファイルのサイズ（nullは取得不可）。binaryへ連結 */
  sizes?: Array<number | null>
  /** readMany: 今回詰めた件数（容量上限で残りは次回） */
  packed?: number
}

function encodeMessage(
  data: Uint8Array,
  json: unknown,
  binary?: Uint8Array
): { total: number; jsonLen: number } {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const binLen = binary?.length ?? 0
  if (jsonBytes.length + binLen > data.length) {
    throw new Error('lazy-fs message too large')
  }
  data.set(jsonBytes, 0)
  if (binary != null && binLen > 0) data.set(binary, jsonBytes.length)
  return { total: jsonBytes.length + binLen, jsonLen: jsonBytes.length }
}

function decodeMessage<T>(
  data: Uint8Array,
  total: number,
  jsonLen: number
): { json: T; binary: Uint8Array } {
  // ChromeのTextDecoderはSABビューを受け付けないためコピーしてから読む
  const json = JSON.parse(
    new TextDecoder().decode(new Uint8Array(data.subarray(0, jsonLen)))
  ) as T
  return { json, binary: data.slice(jsonLen, total) }
}

/** Worker側クライアント。呼び出しはブロッキング（Atomics.wait）。 */
export class LazyFsClient {
  private header: Int32Array
  private data: Uint8Array
  roundTrips = 0

  constructor(sab: SharedArrayBuffer) {
    this.header = new Int32Array(sab, 0, 8)
    this.data = new Uint8Array(sab, HEADER_BYTES, LAZY_FS_CAPACITY)
  }

  private call(
    request: LazyFsRequest,
    binary?: Uint8Array
  ): { response: LazyFsResponse; binary: Uint8Array } {
    const { total, jsonLen } = encodeMessage(this.data, request, binary)
    Atomics.store(this.header, 1, total)
    Atomics.store(this.header, 2, jsonLen)
    Atomics.store(this.header, 0, 1)
    Atomics.notify(this.header, 0)
    this.roundTrips++
    for (;;) {
      const state = Atomics.load(this.header, 0)
      if (state === 2) break
      Atomics.wait(this.header, 0, state)
    }
    const decoded = decodeMessage<LazyFsResponse>(
      this.data,
      Atomics.load(this.header, 3),
      Atomics.load(this.header, 4)
    )
    Atomics.store(this.header, 0, 0)
    Atomics.notify(this.header, 0)
    return { response: decoded.json, binary: decoded.binary }
  }

  stat(path: string): LazyFsStat | null {
    const { response } = this.call({ op: 'stat', path })
    return response.ok ? (response.stat ?? null) : null
  }

  readdir(path: string): LazyFsEntry[] | null {
    const { response } = this.call({ op: 'readdir', path })
    return response.ok ? (response.entries ?? []) : null
  }

  readFile(path: string): Uint8Array | null {
    const chunks: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const { response, binary } = this.call({
        op: 'read',
        path,
        offset,
        length: LAZY_FS_CHUNK
      })
      if (!response.ok) return null
      chunks.push(binary)
      offset += binary.length
      if (binary.length === 0 || offset >= (response.size ?? 0)) break
    }
    if (chunks.length === 1) return chunks[0]
    const out = new Uint8Array(offset)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  }

  writeFile(path: string, data: Uint8Array): boolean {
    if (data.length === 0) {
      return this.call(
        { op: 'write', path, offset: 0, truncate: true },
        new Uint8Array(0)
      ).response.ok
    }
    for (let offset = 0; offset < data.length; offset += LAZY_FS_CHUNK) {
      const { response } = this.call(
        { op: 'write', path, offset, truncate: offset === 0 },
        data.subarray(offset, offset + LAZY_FS_CHUNK)
      )
      if (!response.ok) return false
    }
    return true
  }

  /**
   * 複数ファイルを一括取得する。ホスト側で並行読み取りするため、
   * 小ファイル大量アクセス（node_modules等）で1件ずつ往復するより速い。
   */
  readMany(paths: string[]): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>()
    let index = 0
    while (index < paths.length) {
      const batch = paths.slice(index, index + 64)
      const { response, binary } = this.call({
        op: 'readMany',
        path: '',
        paths: batch
      })
      if (!response.ok || response.sizes == null) break
      const packed = response.packed ?? batch.length
      let at = 0
      for (let i = 0; i < packed; i++) {
        const size = response.sizes[i]
        if (size == null) continue
        out.set(batch[i], binary.slice(at, at + size))
        at += size
      }
      if (packed === 0) break
      index += packed
    }
    return out
  }

  mkdir(path: string): boolean {
    return this.call({ op: 'mkdir', path }).response.ok
  }

  unlink(path: string): boolean {
    return this.call({ op: 'unlink', path }).response.ok
  }

  rmdir(path: string): boolean {
    return this.call({ op: 'rmdir', path }).response.ok
  }

  rename(from: string, to: string): boolean {
    return this.call({ op: 'rename', path: from, to }).response.ok
  }
}

/**
 * ホスト側サーバ。メインスレッドはAtomics.waitでブロックできないため
 * Atomics.waitAsync（無ければ短間隔ポーリング）で依頼を待つ。
 */
export class LazyFsHost {
  readonly sab: SharedArrayBuffer
  private header: Int32Array
  private data: Uint8Array
  private disposed = false

  constructor(
    private handler: (
      request: LazyFsRequest,
      binary: Uint8Array
    ) => Promise<{ response: LazyFsResponse; binary?: Uint8Array }>
  ) {
    this.sab = new SharedArrayBuffer(HEADER_BYTES + LAZY_FS_CAPACITY)
    this.header = new Int32Array(this.sab, 0, 8)
    this.data = new Uint8Array(this.sab, HEADER_BYTES, LAZY_FS_CAPACITY)
    void this.loop()
  }

  dispose(): void {
    this.disposed = true
    Atomics.notify(this.header, 0)
  }

  private async waitForRequest(): Promise<boolean> {
    for (;;) {
      if (this.disposed) return false
      const state = Atomics.load(this.header, 0)
      if (state === 1) return true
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
        const result = waitAsync.call(Atomics, this.header, 0, state)
        if (result.async) await result.value
      } else {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
  }

  private async loop(): Promise<void> {
    while (await this.waitForRequest()) {
      let response: LazyFsResponse
      let binary: Uint8Array | undefined
      try {
        const decoded = decodeMessage<LazyFsRequest>(
          this.data,
          Atomics.load(this.header, 1),
          Atomics.load(this.header, 2)
        )
        const result = await this.handler(decoded.json, decoded.binary)
        response = result.response
        binary = result.binary
      } catch (e) {
        response = {
          ok: false,
          code:
            e != null && typeof e === 'object' && 'code' in e
              ? String((e as { code: unknown }).code)
              : 'EIO'
        }
      }
      if (this.disposed) return
      try {
        const encoded = encodeMessage(this.data, response, binary)
        Atomics.store(this.header, 3, encoded.total)
        Atomics.store(this.header, 4, encoded.jsonLen)
      } catch {
        const encoded = encodeMessage(this.data, { ok: false, code: 'EIO' })
        Atomics.store(this.header, 3, encoded.total)
        Atomics.store(this.header, 4, encoded.jsonLen)
      }
      Atomics.store(this.header, 0, 2)
      Atomics.notify(this.header, 0)
    }
  }
}
