// node:stream の互換シム（独自Node第3段階で深掘り）。
//
// memfs（@jsonjoy.com/fs-node）がFsReadStream/FsWriteStreamの基底として
// 旧式の関数コンストラクタ呼び出し（Readable.call(this, options)）と
// util.inheritsを使うため、ES classではなく関数コンストラクタで実装する。
// vite.configのresolve.aliasで node:stream -> このファイルへ向ける。
//
// 対応範囲: objectMode / highWaterMarkとbackpressure（writeのfalseと
// drain）/ read(size)の分割 / readableイベント / async iterator /
// destroy・error・close / cork・uncork / setEncoding（マルチバイト分割）/
// pipe・unpipe / Transformのflush / pipeline・finished（cb一度だけ、
// エラー時は他ストリーム破棄）/ Readable.from / Web Streams変換。
// 未対応: pipelineへの関数渡し（async generator変換）、composeの
// 高度なエラー伝播、stream/promises以外の内部API。
import EventEmitter from 'events'

type AnyFn = (...args: any[]) => void
type Options = Record<string, any>

function inherits(ctor: any, superCtor: any): void {
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
  Object.setPrototypeOf(ctor, superCtor)
}

const encoder = new TextEncoder()

function toBytes(chunk: unknown, encoding?: string): Uint8Array {
  if (typeof chunk === 'string') {
    if (encoding === 'base64') {
      const bin = atob(chunk)
      const out = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
      return out
    }
    if (encoding === 'hex') {
      const out = new Uint8Array(Math.floor(chunk.length / 2))
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(chunk.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }
    if (encoding === 'latin1' || encoding === 'binary' || encoding === 'ascii') {
      const out = new Uint8Array(chunk.length)
      for (let i = 0; i < chunk.length; i++) out[i] = chunk.charCodeAt(i) & 0xff
      return out
    }
    return encoder.encode(chunk)
  }
  if (chunk instanceof Uint8Array) return chunk
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  }
  return encoder.encode(String(chunk))
}

/** Bufferが使える環境ではBufferとして返す（dataイベントの型互換） */
function asBuffer(bytes: Uint8Array): Uint8Array {
  const B = (globalThis as any).Buffer
  if (B != null && !(bytes instanceof B)) {
    return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  return bytes
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]
  const total = parts.reduce((sum, p) => sum + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function decoderFor(encoding: string): TextDecoder | null {
  const label =
    encoding === 'utf8' || encoding === 'utf-8'
      ? 'utf-8'
      : encoding === 'ucs2' || encoding === 'utf16le'
        ? 'utf-16le'
        : encoding === 'latin1' ||
            encoding === 'binary' ||
            encoding === 'ascii'
          ? 'iso-8859-1'
          : null
  return label != null ? new TextDecoder(label) : null
}

let defaultHighWaterMark = 16384
let defaultObjectHighWaterMark = 16

// --- Stream基底 ---

export function Stream(this: any): void {
  EventEmitter.call(this)
  this.destroyed = false
  // closeは一度だけ（memfsのclose()とdestroy側の二重発火を防ぐ）
  const originalEmit = this.emit.bind(this)
  let closeEmitted = false
  this.emit = (event: string | symbol, ...args: unknown[]): boolean => {
    if (event === 'close') {
      if (closeEmitted) return false
      closeEmitted = true
    }
    return originalEmit(event, ...args)
  }
}
inherits(Stream, EventEmitter)
Object.defineProperty(Stream.prototype, 'closed', {
  get(this: any): boolean {
    return (
      this._readableState?.closed === true ||
      this._writableState?.closed === true ||
      this.destroyed === true
    )
  }
})
Stream.prototype.destroy = function (err?: Error): any {
  if (this.destroyed) return this
  this.destroyed = true
  const readableState = this._readableState
  const writableState = this._writableState
  if (readableState != null) {
    readableState.closed = true
    readableState.readable = false
  }
  if (writableState != null) {
    writableState.closed = true
    writableState.writable = false
  }
  const done = (destroyErr?: Error | null): void => {
    const finalErr = err ?? destroyErr ?? undefined
    if (finalErr != null) this.emit('error', finalErr)
    this.emit('close')
  }
  if (typeof this._destroy === 'function') {
    try {
      this._destroy(err ?? null, done)
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)))
    }
  } else {
    queueMicrotask(() => done())
  }
  return this
}
Stream.prototype._destroy = function (
  _err: Error | null,
  cb: (err?: Error | null) => void
): void {
  cb()
}

// --- Readable ---

interface ReadableState {
  buffer: unknown[]
  length: number
  objectMode: boolean
  highWaterMark: number
  flowing: boolean | null
  ended: boolean
  endEmitted: boolean
  endRequested: boolean
  reading: boolean
  readable: boolean
  closed: boolean
  encoding: string | null
  decoder: TextDecoder | null
  pipes: any[]
  autoDestroy: boolean
  options: Options
}

function initReadable(stream: any, options: Options): void {
  const objectMode =
    options.objectMode === true || options.readableObjectMode === true
  stream._readableState = {
    buffer: [],
    length: 0,
    objectMode,
    highWaterMark:
      options.highWaterMark ??
      options.readableHighWaterMark ??
      (objectMode ? defaultObjectHighWaterMark : defaultHighWaterMark),
    flowing: null,
    ended: false,
    endEmitted: false,
    endRequested: false,
    reading: false,
    readable: true,
    closed: false,
    encoding: null,
    decoder: null,
    pipes: [],
    autoDestroy: options.autoDestroy !== false,
    options
  } as ReadableState
  if (typeof options.read === 'function') stream._read = options.read
  if (typeof options.destroy === 'function') stream._destroy = options.destroy
  if (options.encoding != null) stream.setEncoding(options.encoding)
}

export function Readable(this: any, options?: Options): void {
  Stream.call(this)
  initReadable(this, options ?? {})
}
inherits(Readable, Stream)

function readableLengthOf(state: ReadableState, chunk: unknown): number {
  if (state.objectMode) return 1
  return chunk instanceof Uint8Array ? chunk.length : 1
}

function checkEnd(stream: any): void {
  const state = stream._readableState as ReadableState
  if (
    state.ended &&
    state.buffer.length === 0 &&
    !state.endEmitted &&
    (state.flowing === true || state.endRequested)
  ) {
    state.endEmitted = true
    state.readable = false
    queueMicrotask(() => {
      stream.emit('end')
      if (state.autoDestroy && !stream.destroyed) stream.destroy()
    })
  }
}

function flow(stream: any): void {
  const state = stream._readableState as ReadableState
  while (state.flowing === true && state.buffer.length > 0) {
    const chunk = state.buffer.shift()
    state.length -= readableLengthOf(state, chunk)
    stream.emit('data', decodeChunk(state, chunk))
  }
  if (state.flowing === true && state.buffer.length === 0) {
    if (state.ended) checkEnd(stream)
    else maybeReadMore(stream)
  }
}

function maybeReadMore(stream: any): void {
  const state = stream._readableState as ReadableState
  if (state.ended || state.reading || stream.destroyed) return
  if (state.length >= state.highWaterMark && state.flowing !== true) return
  state.reading = true
  try {
    stream._read(state.highWaterMark)
  } catch (e) {
    stream.destroy(e instanceof Error ? e : new Error(String(e)))
  }
  // _readが同期pushした場合の再帰を避けるため解除は次tick
  queueMicrotask(() => {
    state.reading = false
    if (
      state.flowing === true &&
      state.buffer.length === 0 &&
      !state.ended &&
      !stream.destroyed
    ) {
      maybeReadMore(stream)
    }
  })
}

function decodeChunk(state: ReadableState, chunk: unknown): unknown {
  if (state.encoding == null || state.objectMode) return chunk
  if (chunk instanceof Uint8Array) {
    if (state.decoder != null) {
      return state.decoder.decode(chunk, { stream: true })
    }
    const B = (globalThis as any).Buffer
    return B != null
      ? B.from(chunk).toString(state.encoding)
      : new TextDecoder().decode(chunk)
  }
  return chunk
}

Readable.prototype._read = function (_size: number): void {}
Readable.prototype.push = function (chunk: unknown, encoding?: string): boolean {
  const state = this._readableState as ReadableState
  if (chunk === null) {
    if (!state.ended) {
      state.ended = true
      if (state.flowing !== true && state.buffer.length === 0) {
        queueMicrotask(() => this.emit('readable'))
      }
      checkEnd(this)
    }
    return false
  }
  if (state.ended || this.destroyed) return false
  let data: unknown = chunk
  if (!state.objectMode) {
    data = asBuffer(toBytes(chunk, encoding))
  }
  state.buffer.push(data)
  state.length += readableLengthOf(state, data)
  if (state.flowing === true) flow(this)
  else queueMicrotask(() => this.emit('readable'))
  return state.length < state.highWaterMark
}
Readable.prototype.unshift = function (chunk: unknown): void {
  const state = this._readableState as ReadableState
  if (chunk === null) return
  let data: unknown = chunk
  if (!state.objectMode) data = asBuffer(toBytes(chunk))
  state.buffer.unshift(data)
  state.length += readableLengthOf(state, data)
  if (state.flowing === true) flow(this)
  else queueMicrotask(() => this.emit('readable'))
}
Readable.prototype.read = function (size?: number): unknown {
  const state = this._readableState as ReadableState
  if (state.buffer.length === 0) {
    if (state.ended) {
      state.endRequested = true
      checkEnd(this)
      return null
    }
    maybeReadMore(this)
    if (state.buffer.length === 0) return null
  }
  if (state.objectMode) {
    const chunk = state.buffer.shift()
    state.length -= 1
    if (state.buffer.length === 0 && !state.ended) maybeReadMore(this)
    checkEnd(this)
    return chunk ?? null
  }
  const want =
    size == null || size < 0 ? state.length : Math.min(size, state.length)
  if (want === 0) return null
  const parts: Uint8Array[] = []
  let remaining = want
  while (remaining > 0 && state.buffer.length > 0) {
    const head = state.buffer[0] as Uint8Array
    if (head.length <= remaining) {
      parts.push(head)
      state.buffer.shift()
      remaining -= head.length
    } else {
      parts.push(head.subarray(0, remaining))
      state.buffer[0] = asBuffer(head.subarray(remaining))
      remaining = 0
    }
  }
  state.length -= want - remaining
  const result = asBuffer(concatBytes(parts))
  if (!state.ended && state.length < state.highWaterMark) {
    maybeReadMore(this)
  }
  checkEnd(this)
  return decodeChunk(state, result)
}
Readable.prototype.resume = function (): any {
  const state = this._readableState as ReadableState
  if (state.flowing !== true) {
    state.flowing = true
    queueMicrotask(() => flow(this))
  }
  return this
}
Readable.prototype.pause = function (): any {
  const state = this._readableState as ReadableState
  state.flowing = false
  return this
}
Readable.prototype.isPaused = function (): boolean {
  return (this._readableState as ReadableState).flowing !== true
}
Readable.prototype.setEncoding = function (encoding: string): any {
  const state = this._readableState as ReadableState
  state.encoding = encoding
  state.decoder = decoderFor(encoding)
  return this
}
const readableOn = EventEmitter.prototype.on
Readable.prototype.on = function (event: string | symbol, listener: AnyFn): any {
  readableOn.call(this, event, listener)
  if (event === 'data') this.resume()
  return this
}
Readable.prototype.addListener = Readable.prototype.on
Readable.prototype.pipe = function (dest: any, options?: Options): any {
  const state = this._readableState as ReadableState
  state.pipes.push(dest)
  const onData = (chunk: unknown): void => {
    if (dest.write(chunk) === false) {
      this.pause()
      dest.once('drain', () => this.resume())
    }
  }
  const onEnd = (): void => {
    cleanup()
    if (options?.end !== false) dest.end()
  }
  const cleanup = (): void => {
    this.removeListener('data', onData)
    this.removeListener('end', onEnd)
    const index = state.pipes.indexOf(dest)
    if (index >= 0) state.pipes.splice(index, 1)
  }
  ;(dest as any).__pipeCleanup = cleanup
  this.on('data', onData)
  this.on('end', onEnd)
  dest.emit('pipe', this)
  return dest
}
Readable.prototype.unpipe = function (dest?: any): any {
  const state = this._readableState as ReadableState
  const targets = dest != null ? [dest] : [...state.pipes]
  for (const target of targets) {
    target.__pipeCleanup?.()
    target.emit('unpipe', this)
  }
  if (state.pipes.length === 0) this.pause()
  return this
}
Readable.prototype.wrap = function (oldStream: any): any {
  oldStream.on('data', (chunk: unknown) => this.push(chunk))
  oldStream.on('end', () => this.push(null))
  oldStream.on('error', (err: Error) => this.destroy(err))
  return this
}
Readable.prototype[Symbol.asyncIterator] = function (): AsyncIterableIterator<unknown> {
  const stream = this
  const queue: unknown[] = []
  let ended = false
  let error: Error | null = null
  let waiter: ((result: IteratorResult<unknown>) => void) | null = null
  let rejecter: ((err: Error) => void) | null = null
  const settle = (): void => {
    if (waiter == null) return
    if (queue.length > 0) {
      const resolve = waiter
      waiter = null
      rejecter = null
      resolve({ value: queue.shift(), done: false })
    } else if (error != null) {
      const reject = rejecter
      waiter = null
      rejecter = null
      reject?.(error)
    } else if (ended) {
      const resolve = waiter
      waiter = null
      rejecter = null
      resolve({ value: undefined, done: true })
    }
  }
  stream.on('data', (chunk: unknown) => {
    queue.push(chunk)
    if (queue.length > 16) stream.pause()
    settle()
  })
  stream.on('end', () => {
    ended = true
    settle()
  })
  stream.on('error', (err: Error) => {
    error = err
    settle()
  })
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next(): Promise<IteratorResult<unknown>> {
      if (queue.length > 0) {
        const value = queue.shift()
        if (queue.length <= 16) stream.resume()
        return Promise.resolve({ value, done: false })
      }
      if (error != null) return Promise.reject(error)
      if (ended) return Promise.resolve({ value: undefined, done: true })
      stream.resume()
      return new Promise((resolve, reject) => {
        waiter = resolve
        rejecter = reject
      })
    },
    return(): Promise<IteratorResult<unknown>> {
      stream.destroy()
      return Promise.resolve({ value: undefined, done: true })
    }
  } as AsyncIterableIterator<unknown>
}
Object.defineProperties(Readable.prototype, {
  readable: {
    get(this: any): boolean {
      return this._readableState?.readable === true && !this.destroyed
    }
  },
  readableFlowing: {
    get(this: any): boolean | null {
      return this._readableState?.flowing ?? null
    }
  },
  readableLength: {
    get(this: any): number {
      return this._readableState?.length ?? 0
    }
  },
  readableEnded: {
    get(this: any): boolean {
      return this._readableState?.endEmitted === true
    }
  },
  readableObjectMode: {
    get(this: any): boolean {
      return this._readableState?.objectMode === true
    }
  },
  readableHighWaterMark: {
    get(this: any): number {
      return this._readableState?.highWaterMark ?? defaultHighWaterMark
    }
  },
  readableEncoding: {
    get(this: any): string | null {
      return this._readableState?.encoding ?? null
    }
  }
})
;(Readable as any).from = function (
  iterable: Iterable<unknown> | AsyncIterable<unknown>,
  options?: Options
): any {
  const stream = new (Readable as any)({ objectMode: true, ...options })
  void (async () => {
    try {
      for await (const chunk of iterable as AsyncIterable<unknown>) {
        if (!stream.push(chunk)) {
          await new Promise<void>((resolve) => {
            const check = (): void => {
              if (
                stream.readableLength < stream.readableHighWaterMark ||
                stream.destroyed
              ) {
                resolve()
              } else {
                setTimeout(check, 1)
              }
            }
            check()
          })
        }
        if (stream.destroyed) return
      }
      stream.push(null)
    } catch (e) {
      stream.destroy(e instanceof Error ? e : new Error(String(e)))
    }
  })()
  return stream
}
;(Readable as any).fromWeb = function (webStream: ReadableStream): any {
  const stream = new (Readable as any)()
  const reader = webStream.getReader()
  stream._read = (): void => {
    reader.read().then(
      ({ done, value }) => {
        if (done) stream.push(null)
        else stream.push(value)
      },
      (e: unknown) =>
        stream.destroy(e instanceof Error ? e : new Error(String(e)))
    )
  }
  return stream
}
;(Readable as any).toWeb = function (stream: any): ReadableStream {
  return new ReadableStream({
    start(controller) {
      stream.on('data', (chunk: unknown) => {
        controller.enqueue(
          chunk instanceof Uint8Array ? chunk : toBytes(chunk)
        )
        if ((controller.desiredSize ?? 1) <= 0) stream.pause()
      })
      stream.on('end', () => controller.close())
      stream.on('error', (err: Error) => controller.error(err))
    },
    pull() {
      stream.resume()
    },
    cancel() {
      stream.destroy()
    }
  })
}
Readable.prototype.toWeb = function (): ReadableStream {
  return (Readable as any).toWeb(this)
}

// --- Writable ---

interface WritableState {
  buffer: Array<{
    chunk: unknown
    encoding: string
    cb: (err?: Error) => void
  }>
  length: number
  objectMode: boolean
  highWaterMark: number
  writing: boolean
  corked: number
  ended: boolean
  finishEmitted: boolean
  needDrain: boolean
  writable: boolean
  closed: boolean
  decodeStrings: boolean
  defaultEncoding: string
  autoDestroy: boolean
  finalCallbacks: Array<() => void>
  options: Options
}

function initWritable(stream: any, options: Options): void {
  const objectMode =
    options.objectMode === true || options.writableObjectMode === true
  stream._writableState = {
    buffer: [],
    length: 0,
    objectMode,
    highWaterMark:
      options.highWaterMark ??
      options.writableHighWaterMark ??
      (objectMode ? defaultObjectHighWaterMark : defaultHighWaterMark),
    writing: false,
    corked: 0,
    ended: false,
    finishEmitted: false,
    needDrain: false,
    writable: true,
    closed: false,
    decodeStrings: options.decodeStrings !== false,
    defaultEncoding: options.defaultEncoding ?? 'utf8',
    autoDestroy: options.autoDestroy !== false,
    finalCallbacks: [],
    options
  } as WritableState
  if (typeof options.write === 'function') stream._write = options.write
  if (typeof options.writev === 'function') stream._writev = options.writev
  if (typeof options.final === 'function') stream._final = options.final
  if (typeof options.destroy === 'function') stream._destroy = options.destroy
}

export function Writable(this: any, options?: Options): void {
  Stream.call(this)
  initWritable(this, options ?? {})
}
inherits(Writable, Stream)
Writable.prototype._write = function (
  _chunk: unknown,
  _encoding: unknown,
  cb: (err?: Error) => void
): void {
  cb()
}
Writable.prototype._final = function (cb: (err?: Error) => void): void {
  cb()
}

function writableLengthOf(state: WritableState, chunk: unknown): number {
  if (state.objectMode) return 1
  return chunk instanceof Uint8Array ? chunk.length : 1
}

function processWritableQueue(stream: any): void {
  const state = stream._writableState as WritableState
  if (state.writing || state.corked > 0 || stream.destroyed) return
  const entry = state.buffer.shift()
  if (entry == null) {
    if (state.ended && !state.finishEmitted) {
      finishWritable(stream)
    } else if (state.needDrain) {
      state.needDrain = false
      queueMicrotask(() => stream.emit('drain'))
    }
    return
  }
  state.writing = true
  let called = false
  const cb = (err?: Error): void => {
    if (called) return
    called = true
    state.writing = false
    // lengthは書き込み完了まで含める（backpressure判定のため）
    state.length -= writableLengthOf(state, entry.chunk)
    entry.cb(err)
    if (err != null) {
      stream.destroy(err)
      return
    }
    processWritableQueue(stream)
  }
  try {
    stream._write(entry.chunk, entry.encoding, cb)
  } catch (e) {
    cb(e instanceof Error ? e : new Error(String(e)))
  }
}

function finishWritable(stream: any): void {
  const state = stream._writableState as WritableState
  if (state.finishEmitted) return
  const done = (err?: Error): void => {
    if (err != null) {
      stream.destroy(err)
      return
    }
    state.finishEmitted = true
    state.writable = false
    stream.emit('finish')
    for (const cb of state.finalCallbacks.splice(0)) cb()
    if (state.autoDestroy && !stream.destroyed) stream.destroy()
  }
  try {
    stream._final(done)
  } catch (e) {
    done(e instanceof Error ? e : new Error(String(e)))
  }
}

Writable.prototype.write = function (
  chunk: unknown,
  encoding?: unknown,
  cb?: (err?: Error) => void
): boolean {
  const state = this._writableState as WritableState
  if (typeof encoding === 'function') {
    cb = encoding as (err?: Error) => void
    encoding = undefined
  }
  const enc =
    typeof encoding === 'string' ? encoding : state.defaultEncoding
  if (state.ended || this.destroyed) {
    const err = new Error('write after end') as Error & { code?: string }
    err.code = 'ERR_STREAM_WRITE_AFTER_END'
    if (cb != null) queueMicrotask(() => cb(err))
    else queueMicrotask(() => this.emit('error', err))
    return false
  }
  let data: unknown = chunk
  if (!state.objectMode && state.decodeStrings && typeof chunk === 'string') {
    data = asBuffer(toBytes(chunk, enc))
  } else if (!state.objectMode && chunk instanceof Uint8Array) {
    data = asBuffer(chunk)
  }
  state.buffer.push({ chunk: data, encoding: enc, cb: cb ?? (() => {}) })
  state.length += writableLengthOf(state, data)
  processWritableQueue(this)
  const ok = state.length < state.highWaterMark
  if (!ok) state.needDrain = true
  return ok
}
Writable.prototype.end = function (
  chunk?: unknown,
  encoding?: unknown,
  cb?: () => void
): any {
  const state = this._writableState as WritableState
  if (typeof chunk === 'function') {
    cb = chunk as () => void
    chunk = undefined
  } else if (typeof encoding === 'function') {
    cb = encoding as () => void
    encoding = undefined
  }
  if (cb != null) {
    if (state.finishEmitted) queueMicrotask(cb)
    else state.finalCallbacks.push(cb)
  }
  if (state.ended) return this
  if (chunk != null) this.write(chunk, encoding as string)
  state.ended = true
  state.corked = 0
  processWritableQueue(this)
  return this
}
Writable.prototype.cork = function (): void {
  ;(this._writableState as WritableState).corked++
}
Writable.prototype.uncork = function (): void {
  const state = this._writableState as WritableState
  if (state.corked > 0) state.corked--
  if (state.corked === 0) processWritableQueue(this)
}
Writable.prototype.setDefaultEncoding = function (encoding: string): any {
  ;(this._writableState as WritableState).defaultEncoding = encoding
  return this
}
Object.defineProperties(Writable.prototype, {
  writable: {
    get(this: any): boolean {
      return this._writableState?.writable === true && !this.destroyed
    }
  },
  writableEnded: {
    get(this: any): boolean {
      return this._writableState?.ended === true
    }
  },
  writableFinished: {
    get(this: any): boolean {
      return this._writableState?.finishEmitted === true
    }
  },
  writableLength: {
    get(this: any): number {
      return this._writableState?.length ?? 0
    }
  },
  writableObjectMode: {
    get(this: any): boolean {
      return this._writableState?.objectMode === true
    }
  },
  writableHighWaterMark: {
    get(this: any): number {
      return this._writableState?.highWaterMark ?? defaultHighWaterMark
    }
  },
  writableCorked: {
    get(this: any): number {
      return this._writableState?.corked ?? 0
    }
  },
  writableNeedDrain: {
    get(this: any): boolean {
      return this._writableState?.needDrain === true
    }
  }
})
;(Writable as any).fromWeb = function (webStream: WritableStream): any {
  const writer = webStream.getWriter()
  return new (Writable as any)({
    write(chunk: unknown, _enc: unknown, cb: (err?: Error) => void) {
      writer.write(toBytes(chunk)).then(
        () => cb(),
        (e: unknown) => cb(e instanceof Error ? e : new Error(String(e)))
      )
    },
    final(cb: (err?: Error) => void) {
      writer.close().then(
        () => cb(),
        (e: unknown) => cb(e instanceof Error ? e : new Error(String(e)))
      )
    }
  })
}
;(Writable as any).toWeb = function (stream: any): WritableStream {
  return new WritableStream({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        const ok = stream.write(chunk, (err?: Error) => {
          if (err != null) reject(err)
        })
        if (ok) resolve()
        else stream.once('drain', () => resolve())
      })
    },
    close() {
      return new Promise<void>((resolve) => stream.end(() => resolve()))
    },
    abort(reason) {
      stream.destroy(
        reason instanceof Error ? reason : new Error(String(reason))
      )
    }
  })
}

// --- Duplex / Transform / PassThrough ---

export function Duplex(this: any, options?: Options): void {
  Stream.call(this)
  const opts = options ?? {}
  initReadable(this, opts)
  initWritable(this, opts)
  this.allowHalfOpen = opts.allowHalfOpen !== false
  if (!this.allowHalfOpen) {
    this.on('end', () => {
      if (!(this._writableState as WritableState).ended) this.end()
    })
  }
}
inherits(Duplex, Readable)
// DuplexはReadable継承のためwritable側メソッドを移植する
Duplex.prototype._write = Writable.prototype._write
Duplex.prototype._final = Writable.prototype._final
Duplex.prototype.write = Writable.prototype.write
Duplex.prototype.end = Writable.prototype.end
Duplex.prototype.cork = Writable.prototype.cork
Duplex.prototype.uncork = Writable.prototype.uncork
Duplex.prototype.setDefaultEncoding = Writable.prototype.setDefaultEncoding
for (const key of [
  'writable',
  'writableEnded',
  'writableFinished',
  'writableLength',
  'writableObjectMode',
  'writableHighWaterMark',
  'writableCorked',
  'writableNeedDrain'
]) {
  const descriptor = Object.getOwnPropertyDescriptor(Writable.prototype, key)
  if (descriptor != null) {
    Object.defineProperty(Duplex.prototype, key, descriptor)
  }
}
;(Duplex as any).fromWeb = function (pair: {
  readable: ReadableStream
  writable: WritableStream
}): any {
  const readable = (Readable as any).fromWeb(pair.readable)
  const writable = (Writable as any).fromWeb(pair.writable)
  const duplex = new (Duplex as any)({
    read() {
      readable.resume()
    },
    write(chunk: unknown, enc: unknown, cb: (err?: Error) => void) {
      writable.write(chunk, enc, cb)
    },
    final(cb: (err?: Error) => void) {
      writable.end(() => cb())
    }
  })
  readable.on('data', (chunk: unknown) => duplex.push(chunk))
  readable.on('end', () => duplex.push(null))
  return duplex
}
;(Duplex as any).toWeb = function (stream: any): {
  readable: ReadableStream
  writable: WritableStream
} {
  return {
    readable: (Readable as any).toWeb(stream),
    writable: (Writable as any).toWeb(stream)
  }
}

export function Transform(this: any, options?: Options): void {
  Duplex.call(this, options)
  if (options != null && typeof options.transform === 'function') {
    this._transform = options.transform
  }
  if (options != null && typeof options.flush === 'function') {
    this._flush = options.flush
  }
}
inherits(Transform, Duplex)
Transform.prototype._transform = function (
  chunk: unknown,
  _encoding: unknown,
  cb: (err?: Error, data?: unknown) => void
): void {
  cb(undefined, chunk)
}
Transform.prototype._flush = function (
  cb: (err?: Error, data?: unknown) => void
): void {
  cb()
}
Transform.prototype._write = function (
  chunk: unknown,
  encoding: unknown,
  cb: (err?: Error) => void
): void {
  let called = false
  const done = (err?: Error, data?: unknown): void => {
    if (called) return
    called = true
    if (data != null) this.push(data)
    cb(err)
  }
  try {
    this._transform(chunk, encoding, done)
  } catch (e) {
    done(e instanceof Error ? e : new Error(String(e)))
  }
}
Transform.prototype._final = function (cb: (err?: Error) => void): void {
  let called = false
  const done = (err?: Error, data?: unknown): void => {
    if (called) return
    called = true
    if (data != null) this.push(data)
    this.push(null)
    cb(err)
  }
  try {
    this._flush(done)
  } catch (e) {
    done(e instanceof Error ? e : new Error(String(e)))
  }
}

export function PassThrough(this: any, options?: Options): void {
  Transform.call(this, options)
}
inherits(PassThrough, Transform)

// --- pipeline / finished ---

export function finished(
  stream: any,
  optionsOrCb: Options | ((err?: Error) => void),
  maybeCb?: (err?: Error) => void
): () => void {
  const cb =
    typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
  let done = false
  const cleanup = (): void => {
    stream.removeListener('finish', onFinish)
    stream.removeListener('end', onFinish)
    stream.removeListener('error', onError)
    stream.removeListener('close', onClose)
  }
  const settle = (err?: Error): void => {
    if (done) return
    done = true
    cleanup()
    cb?.(err)
  }
  const onFinish = (): void => settle()
  const onError = (err: Error): void => settle(err)
  const onClose = (): void => {
    // finish/endより先にcloseしたら異常終了扱い（destroy等）
    const readableDone =
      stream._readableState == null ||
      stream._readableState.endEmitted === true
    const writableDone =
      stream._writableState == null ||
      stream._writableState.finishEmitted === true
    if (readableDone && writableDone) settle()
    else {
      const err = new Error('Premature close') as Error & { code?: string }
      err.code = 'ERR_STREAM_PREMATURE_CLOSE'
      settle(err)
    }
  }
  stream.on('finish', onFinish)
  stream.on('end', onFinish)
  stream.on('error', onError)
  stream.on('close', onClose)
  return cleanup
}

export function pipeline(...args: unknown[]): any {
  let cb: ((err?: Error) => void) | undefined
  if (typeof args[args.length - 1] === 'function') {
    cb = args.pop() as (err?: Error) => void
  }
  const streams = args.flat() as any[]
  for (const s of streams) {
    if (typeof s === 'function') {
      throw new Error(
        'stream.pipelineへの関数渡しはこの環境では未対応です（独自Node.js実装の範囲外）'
      )
    }
  }
  let settled = false
  const settle = (err?: Error): void => {
    if (settled) return
    settled = true
    if (err != null) {
      for (const s of streams) {
        if (!s.destroyed) s.destroy()
      }
    }
    cb?.(err)
  }
  for (const s of streams) {
    s.on('error', (err: Error) => settle(err))
  }
  let current = streams[0]
  for (const next of streams.slice(1)) {
    current.pipe(next)
    current = next
  }
  const last = streams[streams.length - 1]
  finished(last, (err?: Error) => settle(err))
  return last
}

export const promises = {
  pipeline: (...args: unknown[]): Promise<void> =>
    new Promise((resolve, reject) => {
      pipeline(...args, (err?: Error) => {
        if (err != null) reject(err)
        else resolve()
      })
    }),
  finished: (stream: any, options?: Options): Promise<void> =>
    new Promise((resolve, reject) => {
      finished(stream, options ?? {}, (err?: Error) => {
        if (err != null) reject(err)
        else resolve()
      })
    })
}

export function compose(...streams: any[]): any {
  const flat = streams.flat()
  const first = flat[0]
  const last = flat[flat.length - 1]
  let current = first
  for (const next of flat.slice(1)) {
    current.pipe(next)
    current = next
  }
  const duplex = new (Duplex as any)({
    objectMode: true,
    write(chunk: unknown, enc: unknown, cb: (err?: Error) => void) {
      first.write(chunk, enc, cb)
    },
    final(cb: (err?: Error) => void) {
      first.end(() => cb())
    },
    read() {
      last.resume()
    }
  })
  last.on('data', (chunk: unknown) => duplex.push(chunk))
  last.on('end', () => duplex.push(null))
  for (const s of flat) {
    s.on('error', (err: Error) => duplex.destroy(err))
  }
  return duplex
}

export function addAbortSignal(signal: AbortSignal, stream: any): any {
  if (signal.aborted) {
    queueMicrotask(() =>
      stream.destroy(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('The operation was aborted')
      )
    )
  } else {
    signal.addEventListener(
      'abort',
      () => {
        stream.destroy(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The operation was aborted')
        )
      },
      { once: true }
    )
  }
  return stream
}

export function getDefaultHighWaterMark(objectMode = false): number {
  return objectMode ? defaultObjectHighWaterMark : defaultHighWaterMark
}
export function setDefaultHighWaterMark(
  objectMode: boolean,
  value: number
): void {
  if (objectMode) defaultObjectHighWaterMark = value
  else defaultHighWaterMark = value
}
export function isReadable(stream: any): boolean {
  return stream?._readableState?.readable === true && !stream.destroyed
}
export function isWritable(stream: any): boolean {
  return stream?._writableState?.writable === true && !stream.destroyed
}
export function isDestroyed(stream: any): boolean {
  return stream?.destroyed === true
}
export function isErrored(stream: any): boolean {
  return stream?.errored != null
}
export function isDisturbed(stream: any): boolean {
  return (
    stream?._readableState?.flowing === true ||
    (stream?._readableState?.buffer?.length ?? 0) > 0
  )
}

// Nodeのstreamモジュール自体がStreamコンストラクタ関数で、
// send等が util.inherits(Sub, require('stream')) するため、
// 既定exportは関数に各クラスをぶら下げた形にする
const streamModule = Object.assign(Stream, {
  Stream,
  Readable,
  Writable,
  Duplex,
  Transform,
  PassThrough,
  pipeline,
  finished,
  promises,
  compose,
  addAbortSignal,
  getDefaultHighWaterMark,
  setDefaultHighWaterMark,
  isReadable,
  isWritable,
  isDestroyed,
  isErrored,
  isDisturbed
})
export default streamModule
