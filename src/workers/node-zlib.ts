// node:zlib の非同期サブセット（独自Node第2段階で追加）。
//
// CompressionStream / DecompressionStream（gzip / deflate /
// deflate-raw）へ委譲する。同期版（gzipSync等）はブラウザAPIが
// 非同期のみのため理由付きエラー。brotli / zstdは未対応。
// express依存ツリー等、require('zlib')自体を通すことが主目的で、
// compressionミドルウェアのようなストリーム利用も動く。
import streamShim from './node-stream-shim'

type AnyFn = (...args: any[]) => void

async function transformBytes(
  data: Uint8Array,
  format: string,
  compress: boolean
): Promise<Uint8Array> {
  const stream = compress
    ? new CompressionStream(format as CompressionFormat)
    : new DecompressionStream(format as CompressionFormat)
  const writer = stream.writable.getWriter()
  void writer.write(new Uint8Array(data))
  void writer.close()
  const chunks: Uint8Array[] = []
  const reader = stream.readable.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value != null) chunks.push(value)
  }
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[n] = c >>> 0
  }
  return table
})()

export function makeZlibModule(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Buffer: any,
  unsupported: (name: string) => Error
): Record<string, unknown> {
  const Transform = streamShim.Transform as unknown as new (
    options?: Record<string, unknown>
  ) => any

  const toBytes = (data: unknown): Uint8Array =>
    typeof data === 'string'
      ? new Uint8Array(Buffer.from(data))
      : data instanceof Uint8Array
        ? data
        : new Uint8Array(Buffer.from(String(data)))

  const asyncFn =
    (format: string, compress: boolean) =>
    (
      data: unknown,
      optionsOrCb: unknown,
      maybeCb?: AnyFn
    ): void => {
      const cb =
        typeof optionsOrCb === 'function'
          ? (optionsOrCb as AnyFn)
          : maybeCb
      transformBytes(toBytes(data), format, compress).then(
        (out) => cb?.(null, Buffer.from(out)),
        (e: unknown) => cb?.(e instanceof Error ? e : new Error(String(e)))
      )
    }

  class ZlibTransform extends Transform {
    private chunks: Uint8Array[] = []
    private format: string
    private compress: boolean
    constructor(format: string, compress: boolean) {
      super()
      this.format = format
      this.compress = compress
    }
    _transform = (
      chunk: unknown,
      _encoding: unknown,
      cb: (err?: Error) => void
    ): void => {
      this.chunks.push(toBytes(chunk))
      cb()
    }
    end = (chunk?: unknown, encoding?: unknown, cb?: AnyFn): this => {
      if (typeof chunk === 'function') {
        cb = chunk as AnyFn
        chunk = undefined
      } else if (typeof encoding === 'function') {
        cb = encoding as AnyFn
      }
      if (chunk != null) this.chunks.push(toBytes(chunk))
      const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
      const joined = new Uint8Array(total)
      let offset = 0
      for (const part of this.chunks) {
        joined.set(part, offset)
        offset += part.length
      }
      this.chunks = []
      transformBytes(joined, this.format, this.compress).then(
        (out) => {
          this.push(Buffer.from(out))
          this.push(null)
          this.emit('finish')
          cb?.()
        },
        (e: unknown) => {
          this.emit('error', e instanceof Error ? e : new Error(String(e)))
          cb?.()
        }
      )
      return this
    }
  }

  const syncUnsupported = (name: string) => () => {
    throw unsupported(name)
  }

  return {
    gzip: asyncFn('gzip', true),
    gunzip: asyncFn('gzip', false),
    deflate: asyncFn('deflate', true),
    inflate: asyncFn('deflate', false),
    deflateRaw: asyncFn('deflate-raw', true),
    inflateRaw: asyncFn('deflate-raw', false),
    unzip: asyncFn('gzip', false),
    createGzip: () => new ZlibTransform('gzip', true),
    createGunzip: () => new ZlibTransform('gzip', false),
    createDeflate: () => new ZlibTransform('deflate', true),
    createInflate: () => new ZlibTransform('deflate', false),
    createDeflateRaw: () => new ZlibTransform('deflate-raw', true),
    createInflateRaw: () => new ZlibTransform('deflate-raw', false),
    createUnzip: () => new ZlibTransform('gzip', false),
    gzipSync: syncUnsupported('zlib.gzipSync'),
    gunzipSync: syncUnsupported('zlib.gunzipSync'),
    deflateSync: syncUnsupported('zlib.deflateSync'),
    inflateSync: syncUnsupported('zlib.inflateSync'),
    deflateRawSync: syncUnsupported('zlib.deflateRawSync'),
    inflateRawSync: syncUnsupported('zlib.inflateRawSync'),
    unzipSync: syncUnsupported('zlib.unzipSync'),
    brotliCompress: syncUnsupported('zlib.brotliCompress'),
    brotliDecompress: syncUnsupported('zlib.brotliDecompress'),
    createBrotliCompress: syncUnsupported('zlib.createBrotliCompress'),
    createBrotliDecompress: syncUnsupported('zlib.createBrotliDecompress'),
    crc32: (data: unknown, value = 0): number => {
      const bytes = toBytes(data)
      let crc = (value ^ 0xffffffff) >>> 0
      for (const byte of bytes) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
      }
      return (crc ^ 0xffffffff) >>> 0
    },
    constants: {
      Z_NO_FLUSH: 0,
      Z_PARTIAL_FLUSH: 1,
      Z_SYNC_FLUSH: 2,
      Z_FULL_FLUSH: 3,
      Z_FINISH: 4,
      Z_BLOCK: 5,
      Z_TREES: 6,
      Z_OK: 0,
      Z_STREAM_END: 1,
      Z_NEED_DICT: 2,
      Z_ERRNO: -1,
      Z_STREAM_ERROR: -2,
      Z_DATA_ERROR: -3,
      Z_MEM_ERROR: -4,
      Z_BUF_ERROR: -5,
      Z_VERSION_ERROR: -6,
      Z_NO_COMPRESSION: 0,
      Z_BEST_SPEED: 1,
      Z_BEST_COMPRESSION: 9,
      Z_DEFAULT_COMPRESSION: -1,
      Z_FILTERED: 1,
      Z_HUFFMAN_ONLY: 2,
      Z_RLE: 3,
      Z_FIXED: 4,
      Z_DEFAULT_STRATEGY: 0,
      Z_DEFLATED: 8
    }
  }
}
