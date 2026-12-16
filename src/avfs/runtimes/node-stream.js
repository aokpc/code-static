// node:stream の最小互換実装（avfs Node ランタイム用）。
//
// http 疑似サーバ（IncomingMessage / ServerResponse）と
// child_process の stdio、一般的な pipe 処理が動く範囲を対象にする。
// legacy の node-stream-shim.ts（1221行）ほどの完全性は無いが、
// 次の意味論は守る:
// - Readable: push したデータは 'data' 購読開始まで保持され、
//   push(null) 後の 'end' はデータ排出後に一度だけ出る
// - Writable: write のコールバック順序、end 後の 'finish'、
//   _write / _final のサブクラス上書き（http が使う形）
// - pipe: data 転送と end 伝播、unpipe
// - async iterator / pipeline / finished
import { EventEmitter } from './node-events.js'
import { Buffer } from './node-buffer.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function toChunkBytes(chunk, encoding) {
  if (typeof chunk === 'string') {
    if (encoding === 'base64') {
      const bin = atob(chunk)
      const out = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
      return out
    }
    if (encoding === 'hex') {
      const out = Buffer.alloc(Math.floor(chunk.length / 2))
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(chunk.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }
    return Buffer.from(encoder.encode(chunk))
  }
  if (chunk instanceof Buffer) return chunk
  if (chunk instanceof Uint8Array) return Buffer.from(chunk)
  if (chunk instanceof ArrayBuffer) return Buffer.from(new Uint8Array(chunk))
  if (ArrayBuffer.isView(chunk)) {
    return Buffer.from(new Uint8Array(
      chunk.buffer, chunk.byteOffset, chunk.byteLength))
  }
  return Buffer.from(encoder.encode(String(chunk)))
}

export class Stream extends EventEmitter {
  pipe(dest, options = {}) {
    const onData = (chunk) => {
      if (dest.write(chunk) === false && typeof this.pause === 'function') {
        this.pause()
        dest.once?.('drain', () => this.resume?.())
      }
    }
    const onEnd = () => {
      if (options.end !== false) dest.end()
    }
    this.on('data', onData)
    this.on('end', onEnd)
    dest.emit?.('pipe', this)
    this._pipeDests ??= new Map()
    this._pipeDests.set(dest, { onData, onEnd })
    return dest
  }
  unpipe(dest) {
    if (dest == null) {
      for (const d of [...(this._pipeDests?.keys() ?? [])]) this.unpipe(d)
      return this
    }
    const entry = this._pipeDests?.get(dest)
    if (entry != null) {
      this.off('data', entry.onData)
      this.off('end', entry.onEnd)
      this._pipeDests.delete(dest)
      dest.emit?.('unpipe', this)
    }
    return this
  }
}

export class Readable extends Stream {
  constructor(options = {}) {
    super()
    this._readableOptions = options
    this._buffer = []
    this._bufferedBytes = 0
    this._ended = false // push(null) 済み
    this._endEmitted = false
    this._flowing = null
    this._encoding = options.encoding ?? null
    this._objectMode = options.objectMode === true
    this._readCalled = false
    this.destroyed = false
    this.readable = true
    this.readableEnded = false
    this.readableFlowing = null
    this.readableHighWaterMark = options.highWaterMark ?? 16384
    if (typeof options.read === 'function') this._read = options.read
    if (typeof options.destroy === 'function') {
      this._destroyImpl = options.destroy
    }
    this.on('newListener', (event) => {
      if (event === 'data' && this._flowing !== false) {
        // 購読開始で flowing へ。バッファ排出は次 tick
        // （リスナー登録直後の同期 emit で取りこぼさない）
        this._flowing = true
        this.readableFlowing = true
        queueMicrotask(() => this._pump())
      } else if (event === 'readable') {
        queueMicrotask(() => {
          if (this._buffer.length > 0 || this._ended) this.emit('readable')
        })
      }
    })
  }
  _read(_size) {}
  _ensureRead() {
    if (this._readCalled || this._ended) return
    this._readCalled = true
    try {
      this._read(this.readableHighWaterMark)
    } catch (e) {
      this.destroy(e instanceof Error ? e : new Error(String(e)))
    }
  }
  push(chunk, encoding) {
    if (this.destroyed) return false
    if (chunk === null) {
      this._ended = true
      queueMicrotask(() => this._pump())
      return false
    }
    const data = this._objectMode ? chunk : toChunkBytes(chunk, encoding)
    this._buffer.push(data)
    this._bufferedBytes += this._objectMode ? 1 : data.length
    if (this._flowing) queueMicrotask(() => this._pump())
    else if (this.listenerCount('readable') > 0) {
      queueMicrotask(() => this.emit('readable'))
    }
    return this._bufferedBytes < this.readableHighWaterMark
  }
  unshift(chunk, encoding) {
    if (chunk === null) return
    const data = this._objectMode ? chunk : toChunkBytes(chunk, encoding)
    this._buffer.unshift(data)
    this._bufferedBytes += this._objectMode ? 1 : data.length
    if (this._flowing) queueMicrotask(() => this._pump())
  }
  _emitChunk(data) {
    if (this._encoding != null && data instanceof Uint8Array) {
      this.emit('data', decoder.decode(data))
    } else {
      this.emit('data', data)
    }
  }
  _pump() {
    if (this.destroyed) return
    this._ensureRead()
    while (this._flowing && this._buffer.length > 0) {
      const data = this._buffer.shift()
      this._bufferedBytes -= this._objectMode ? 1 : data.length
      this._emitChunk(data)
      // data ハンドラ内で pause されたら止める
      if (!this._flowing) return
    }
    if (this._flowing && this._buffer.length === 0 && !this._ended) {
      // バッファが空になったら次の chunk を要求する
      // （fs.createReadStream 等の遅延生成型 Readable 用）
      this._readCalled = false
      this._ensureRead()
    }
    if (this._flowing && this._buffer.length === 0 && this._ended &&
        !this._endEmitted) {
      this._endEmitted = true
      this.readableEnded = true
      this.readable = false
      this.emit('end')
      this.emit('close')
    }
  }
  read(size) {
    this._ensureRead()
    if (this._buffer.length === 0) {
      if (this._ended && !this._endEmitted) {
        this._endEmitted = true
        this.readableEnded = true
        this.readable = false
        queueMicrotask(() => {
          this.emit('end')
          this.emit('close')
        })
      }
      return null
    }
    if (this._objectMode || size == null) {
      const data = this._buffer.shift()
      this._bufferedBytes -= this._objectMode ? 1 : data.length
      return this._encoding != null && data instanceof Uint8Array
        ? decoder.decode(data) : data
    }
    // size バイトまでまとめる
    const chunks = []
    let total = 0
    while (this._buffer.length > 0 && total < size) {
      const head = this._buffer[0]
      if (total + head.length <= size) {
        chunks.push(this._buffer.shift())
        total += head.length
      } else {
        const take = size - total
        chunks.push(head.subarray(0, take))
        this._buffer[0] = head.subarray(take)
        total += take
      }
    }
    this._bufferedBytes -= total
    const out = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) { out.set(c, offset); offset += c.length }
    return this._encoding != null ? decoder.decode(out) : out
  }
  setEncoding(encoding) {
    this._encoding = encoding
    return this
  }
  pause() {
    this._flowing = false
    this.readableFlowing = false
    this.emit('pause')
    return this
  }
  resume() {
    if (this._flowing !== true) {
      this._flowing = true
      this.readableFlowing = true
      this.emit('resume')
    }
    queueMicrotask(() => this._pump())
    return this
  }
  isPaused() { return this._flowing === false }
  destroy(err) {
    if (this.destroyed) return this
    this.destroyed = true
    this.readable = false
    const done = () => {
      if (err != null && this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      this.emit('close')
    }
    if (this._destroyImpl != null) this._destroyImpl(err ?? null, done)
    else queueMicrotask(done)
    return this
  }
  async *[Symbol.asyncIterator]() {
    const queue = []
    let ended = false
    let error = null
    let notify = null
    const wake = () => { notify?.(); notify = null }
    this.on('data', (chunk) => { queue.push(chunk); wake() })
    this.on('end', () => { ended = true; wake() })
    this.on('error', (e) => { error = e; ended = true; wake() })
    for (;;) {
      while (queue.length > 0) yield queue.shift()
      if (error != null) throw error
      if (ended) return
      await new Promise((r) => { notify = r })
    }
  }
  static from(iterable, options) {
    const readable = new Readable(options)
    ;(async () => {
      try {
        for await (const chunk of iterable) readable.push(chunk)
        readable.push(null)
      } catch (e) {
        readable.destroy(e instanceof Error ? e : new Error(String(e)))
      }
    })()
    return readable
  }
}

export class Writable extends Stream {
  constructor(options = {}) {
    super()
    this._writableOptions = options
    this._objectMode = options.objectMode === true
    this._queue = []
    this._writing = false
    this._ended = false
    this._finished = false
    this._corked = 0
    this.destroyed = false
    this.writable = true
    this.writableEnded = false
    this.writableFinished = false
    this.writableHighWaterMark = options.highWaterMark ?? 16384
    this.writableLength = 0
    if (typeof options.write === 'function') this._write = options.write
    if (typeof options.writev === 'function') this._writev = options.writev
    if (typeof options.final === 'function') this._final = options.final
    if (typeof options.destroy === 'function') {
      this._destroyImpl = options.destroy
    }
  }
  _write(_chunk, _encoding, cb) { cb() }
  _final(cb) { cb() }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
    if (this.destroyed || this._ended) {
      const err = new Error(
        this.destroyed ? 'write after destroy' : 'write after end')
      err.code = this.destroyed ? 'ERR_STREAM_DESTROYED' : 'ERR_STREAM_WRITE_AFTER_END'
      if (cb != null) queueMicrotask(() => cb(err))
      else if (this.listenerCount('error') > 0) {
        queueMicrotask(() => this.emit('error', err))
      }
      return false
    }
    const data = this._objectMode ? chunk : toChunkBytes(chunk, encoding)
    this.writableLength += this._objectMode ? 1 : data.length
    this._queue.push({ data, encoding, cb })
    this._process()
    return this.writableLength < this.writableHighWaterMark
  }
  _process() {
    if (this._writing || this._corked > 0 || this.destroyed) return
    const item = this._queue.shift()
    if (item == null) {
      if (this._ended && !this._finished) this._finish()
      return
    }
    this._writing = true
    let called = false
    const done = (err) => {
      if (called) return
      called = true
      this._writing = false
      this.writableLength -= this._objectMode ? 1 : item.data.length
      if (err != null) {
        item.cb?.(err)
        this.destroy(err)
        return
      }
      item.cb?.()
      if (this._queue.length === 0 && !this._ended) this.emit('drain')
      this._process()
    }
    try {
      this._write(item.data, item.encoding ?? 'buffer', done)
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)))
    }
  }
  _finish() {
    if (this._finished) return
    this._finished = true
    let called = false
    const done = (err) => {
      if (called) return
      called = true
      this.writable = false
      this.writableFinished = true
      if (err != null) {
        if (this.listenerCount('error') > 0) this.emit('error', err)
      } else {
        this.emit('finish')
      }
      this._endCallback?.(err ?? null)
      this.emit('close')
    }
    try {
      this._final(done)
    } catch (e) {
      done(e instanceof Error ? e : new Error(String(e)))
    }
  }
  end(chunk, encoding, cb) {
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined }
    else if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
    if (this._ended) {
      if (cb != null) queueMicrotask(() => cb())
      return this
    }
    this._endCallback = cb
    if (chunk != null) this.write(chunk, encoding)
    this._ended = true
    this.writableEnded = true
    this._process()
    return this
  }
  cork() { this._corked++ }
  uncork() {
    if (this._corked > 0) this._corked--
    this._process()
  }
  setDefaultEncoding() { return this }
  destroy(err) {
    if (this.destroyed) return this
    this.destroyed = true
    this.writable = false
    const done = () => {
      if (err != null && this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      this.emit('close')
    }
    if (this._destroyImpl != null) this._destroyImpl(err ?? null, done)
    else queueMicrotask(done)
    return this
  }
}

export class Duplex extends Readable {
  constructor(options = {}) {
    super(options)
    // Writable 側の状態を合成する（多重継承の代わり）
    const writable = new Writable(options)
    this._writableSide = writable
    for (const key of [
      'writable', 'writableEnded', 'writableFinished',
      'writableHighWaterMark', 'writableLength'
    ]) {
      Object.defineProperty(this, key, {
        get: () => writable[key],
        set: (v) => { writable[key] = v },
        configurable: true,
        enumerable: true
      })
    }
    if (typeof options.write === 'function') writable._write = options.write
    if (typeof options.final === 'function') writable._final = options.final
    // サブクラスが _write / _final を上書きした場合はそちらを使う
    const origProcess = writable._process.bind(writable)
    writable._process = () => {
      if (this._write !== Duplex.prototype._write &&
          typeof this._write === 'function') {
        writable._write = this._write.bind(this)
      }
      if (this._final !== Duplex.prototype._final &&
          typeof this._final === 'function') {
        writable._final = this._final.bind(this)
      }
      origProcess()
    }
    writable.on('finish', () => this.emit('finish'))
    writable.on('drain', () => this.emit('drain'))
    writable.on('error', (e) => {
      if (this.listenerCount('error') > 0) this.emit('error', e)
    })
  }
  _write(_chunk, _encoding, cb) { cb() }
  _final(cb) { cb() }
  write(chunk, encoding, cb) {
    return this._writableSide.write(chunk, encoding, cb)
  }
  end(chunk, encoding, cb) {
    // Duplex の end は書き込み側だけ閉じる（読み側は push(null) で終わる）
    this._writableSide.end(chunk, encoding, cb)
    return this
  }
  cork() { this._writableSide.cork() }
  uncork() { this._writableSide.uncork() }
  destroy(err) {
    this._writableSide.destroy()
    return super.destroy(err)
  }
}

export class Transform extends Duplex {
  constructor(options = {}) {
    super(options)
    if (typeof options.transform === 'function') {
      this._transform = options.transform
    }
    if (typeof options.flush === 'function') this._flush = options.flush
    this._writableSide._write = (chunk, encoding, cb) => {
      let called = false
      const done = (err, data) => {
        if (called) return
        called = true
        if (data != null) this.push(data)
        cb(err ?? null)
      }
      try {
        this._transform(chunk, encoding, done)
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)))
      }
    }
    this._writableSide._final = (cb) => {
      let called = false
      const done = (err, data) => {
        if (called) return
        called = true
        if (data != null) this.push(data)
        this.push(null)
        cb(err ?? null)
      }
      try {
        this._flush(done)
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)))
      }
    }
  }
  _transform(chunk, _encoding, cb) { cb(null, chunk) }
  _flush(cb) { cb() }
}

export class PassThrough extends Transform {}

export function finished(stream, optionsOrCb, maybeCb) {
  const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
  let done = false
  const cleanup = () => {
    stream.off?.('end', onEnd)
    stream.off?.('finish', onEnd)
    stream.off?.('error', onError)
    stream.off?.('close', onClose)
  }
  const settle = (err) => {
    if (done) return
    done = true
    cleanup()
    cb?.(err ?? null)
  }
  const onEnd = () => settle(null)
  const onError = (e) => settle(e)
  const onClose = () => {
    // end/finish 前の close は途中終了
    if (stream.readableEnded || stream.writableFinished) settle(null)
    else settle(new Error('stream closed prematurely'))
  }
  if (stream.readableEnded || stream.writableFinished) {
    queueMicrotask(() => settle(null))
  } else {
    stream.on('end', onEnd)
    stream.on('finish', onEnd)
    stream.on('error', onError)
    stream.on('close', onClose)
  }
  return () => { done = true; cleanup() }
}

export function pipeline(...args) {
  let cb = null
  if (typeof args[args.length - 1] === 'function') cb = args.pop()
  const streams = args.flat()
  if (streams.length < 2) {
    throw new TypeError('pipeline requires at least two streams')
  }
  let settled = false
  const settle = (err) => {
    if (settled) return
    settled = true
    if (err != null) {
      for (const s of streams) s.destroy?.()
    }
    cb?.(err ?? null)
  }
  for (let i = 0; i < streams.length - 1; i++) {
    streams[i].pipe(streams[i + 1])
  }
  for (const s of streams) s.on('error', settle)
  const last = streams[streams.length - 1]
  last.on('finish', () => settle(null))
  last.on('end', () => settle(null))
  return last
}

export const promises = {
  pipeline: (...args) => new Promise((resolve, reject) => {
    pipeline(...args, (err) => err ? reject(err) : resolve())
  }),
  finished: (stream, options) => new Promise((resolve, reject) => {
    finished(stream, options, (err) => err ? reject(err) : resolve())
  })
}

export function isReadable(stream) {
  return stream instanceof Readable && !stream.destroyed &&
    !stream.readableEnded
}
export function isWritable(stream) {
  return (stream instanceof Writable || stream instanceof Duplex) &&
    !stream.destroyed && !stream.writableEnded
}
export function isDestroyed(stream) { return stream?.destroyed === true }
export function isErrored(_stream) { return false }
export function getDefaultHighWaterMark(objectMode = false) {
  return objectMode ? 16 : 16384
}
export function setDefaultHighWaterMark() {}
export function addAbortSignal(_signal, stream) { return stream }
export function compose(...streams) {
  const flat = streams.flat()
  if (flat.length === 0) return new PassThrough()
  for (let i = 0; i < flat.length - 1; i++) flat[i].pipe(flat[i + 1])
  const duplex = new Duplex({
    write: (chunk, enc, cb) => { flat[0].write(chunk, enc, cb) },
    final: (cb) => { flat[0].end(cb) }
  })
  flat[flat.length - 1].on('data', (chunk) => duplex.push(chunk))
  flat[flat.length - 1].on('end', () => duplex.push(null))
  return duplex
}

const streamModule = Object.assign(Stream, {
  Stream, Readable, Writable, Duplex, Transform, PassThrough,
  pipeline, finished, promises, compose, addAbortSignal,
  getDefaultHighWaterMark, setDefaultHighWaterMark,
  isReadable, isWritable, isDestroyed, isErrored,
  default: Stream
})
export default streamModule
