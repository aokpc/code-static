// node:stream の最小シム。memfs（@jsonjoy.com/fs-node）が
// FsReadStream/FsWriteStreamの基底として旧式の関数コンストラクタ呼び出し
// （Readable.call(this, options)）とutil.inheritsを使うため、
// ES classではなく関数コンストラクタで実装する。
// vite.configのresolve.aliasで node:stream -> このファイルへ向ける。
import EventEmitter from 'events'

type AnyFn = (...args: any[]) => void

function inherits(ctor: any, superCtor: any): void {
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
  Object.setPrototypeOf(ctor, superCtor)
}

export function Stream(this: any): void {
  EventEmitter.call(this)
}
inherits(Stream, EventEmitter)
Stream.prototype.pipe = function (dest: any): any {
  this.on('data', (chunk: unknown) => {
    dest.write(chunk)
  })
  this.on('end', () => {
    dest.end()
  })
  dest.emit('pipe', this)
  return dest
}
Stream.prototype.destroy = function (err?: Error): any {
  this.destroyed = true
  if (err != null) this.emit('error', err)
  this.emit('close')
  return this
}

export function Readable(this: any, options?: Record<string, unknown>): void {
  Stream.call(this)
  this.readable = true
  this._readableState = {
    buffer: [] as unknown[],
    ended: false,
    flowing: false,
    encoding: null as string | null,
    options: options ?? {}
  }
}
inherits(Readable, Stream)
Readable.prototype._read = function (_size: number): void {}
Readable.prototype.push = function (chunk: unknown): boolean {
  const state = this._readableState
  if (chunk === null) {
    if (!state.ended) {
      state.ended = true
      queueMicrotask(() => {
        if (!state.endEmitted) {
          state.endEmitted = true
          this.emit('end')
        }
      })
    }
    return false
  }
  let data = chunk
  if (state.encoding != null && chunk instanceof Uint8Array) {
    data = new TextDecoder().decode(chunk)
  }
  if (state.flowing) this.emit('data', data)
  else {
    state.buffer.push(data)
    queueMicrotask(() => this.emit('readable'))
  }
  return true
}
Readable.prototype.read = function (size?: number): unknown {
  const state = this._readableState
  if (state.buffer.length === 0 && !state.ended) {
    this._read(size ?? 16384)
  }
  return state.buffer.shift() ?? null
}
Readable.prototype.resume = function (): any {
  const state = this._readableState
  state.flowing = true
  const buffered = state.buffer
  state.buffer = []
  for (const chunk of buffered) this.emit('data', chunk)
  if (state.ended) {
    queueMicrotask(() => {
      if (!state.endEmitted) {
        state.endEmitted = true
        this.emit('end')
      }
    })
  } else this._read(16384)
  return this
}
Readable.prototype.pause = function (): any {
  this._readableState.flowing = false
  return this
}
Readable.prototype.setEncoding = function (encoding: string): any {
  this._readableState.encoding = encoding
  return this
}
const readableOn = EventEmitter.prototype.on
Readable.prototype.on = function (event: string | symbol, listener: AnyFn): any {
  readableOn.call(this, event, listener)
  if (event === 'data') this.resume()
  return this
}
Readable.prototype.addListener = Readable.prototype.on
;(Readable as any).from = function (
  iterable: Iterable<unknown> | AsyncIterable<unknown>
): any {
  const stream = new (Readable as any)()
  void (async () => {
    for await (const chunk of iterable as AsyncIterable<unknown>) {
      stream.push(chunk)
    }
    stream.push(null)
  })()
  return stream
}

export function Writable(this: any, options?: Record<string, unknown>): void {
  Stream.call(this)
  this.writable = true
  this._writableState = { options: options ?? {}, ended: false }
  if (options != null && typeof options.write === 'function') {
    this._write = options.write
  }
  if (options != null && typeof options.final === 'function') {
    this._final = options.final
  }
}
inherits(Writable, Stream)
Writable.prototype._write = function (
  _chunk: unknown,
  _encoding: unknown,
  cb: (err?: Error) => void
): void {
  cb()
}
Writable.prototype.write = function (
  chunk: unknown,
  encoding?: unknown,
  cb?: (err?: Error) => void
): boolean {
  if (typeof encoding === 'function') cb = encoding as (err?: Error) => void
  const enc = typeof encoding === 'string' ? encoding : 'utf8'
  this._write(chunk, enc, cb ?? (() => {}))
  return true
}
Writable.prototype.end = function (
  chunk?: unknown,
  encoding?: unknown,
  cb?: () => void
): any {
  if (typeof chunk === 'function') cb = chunk as () => void
  else if (chunk != null) this.write(chunk, encoding as string)
  const done = () => {
    this.emit('finish')
    cb?.()
  }
  if (typeof this._final === 'function') this._final(done)
  else done()
  return this
}
Writable.prototype.cork = function (): void {}
Writable.prototype.uncork = function (): void {}
Writable.prototype.setDefaultEncoding = function (): any {
  return this
}

export function Duplex(this: any, options?: Record<string, unknown>): void {
  Readable.call(this, options)
  this.writable = true
  this._writableState = { options: options ?? {}, ended: false }
  if (options != null && typeof options.write === 'function') {
    this._write = options.write
  }
  if (options != null && typeof options.read === 'function') {
    this._read = options.read
  }
}
inherits(Duplex, Readable)
Duplex.prototype._write = Writable.prototype._write
Duplex.prototype.write = Writable.prototype.write
Duplex.prototype.end = function (
  chunk?: unknown,
  encoding?: unknown,
  cb?: () => void
): any {
  if (typeof chunk === 'function') cb = chunk as () => void
  else if (chunk != null) this.write(chunk, encoding as string)
  this.push(null)
  this.emit('finish')
  cb?.()
  return this
}
Duplex.prototype.cork = function (): void {}
Duplex.prototype.uncork = function (): void {}

export function Transform(this: any, options?: Record<string, unknown>): void {
  Duplex.call(this, options)
  if (options != null && typeof options.transform === 'function') {
    this._transform = options.transform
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
Transform.prototype._write = function (
  chunk: unknown,
  encoding: unknown,
  cb: (err?: Error) => void
): void {
  this._transform(chunk, encoding, (err?: Error, data?: unknown) => {
    if (data != null) this.push(data)
    cb(err)
  })
}

export function PassThrough(this: any, options?: Record<string, unknown>): void {
  Transform.call(this, options)
}
inherits(PassThrough, Transform)

export function pipeline(...args: unknown[]): void {
  const cb = args[args.length - 1] as (err?: Error) => void
  const streams = args.slice(0, -1) as any[]
  let current = streams[0]
  for (const next of streams.slice(1)) {
    current.pipe(next)
    current = next
  }
  current.on('finish', () => cb())
  current.on('end', () => cb())
  for (const s of streams) {
    s.on('error', (err: Error) => cb(err))
  }
}

export function finished(
  stream: any,
  cb: (err?: Error) => void
): void {
  stream.on('finish', () => cb())
  stream.on('end', () => cb())
  stream.on('error', (err: Error) => cb(err))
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
  finished
})
export default streamModule
