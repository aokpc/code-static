// Node.js 互換ランタイム（avfs）。fs は callback / promises が
// AsyncFsClient（真に非同期）、*Sync が SyncFsClient（SAB）。
// memfs スナップショットは持たない。http/https/net 疑似サーバは
// node-http.js、stream は node-stream.js、events は node-events.js。
// child_process は spawn 委譲（ProcessManager）＋ホスト委譲
// （シェル組み込み等、NodeHostBridge）＋nested Worker（fork）の
// 3経路。REPL は runRepl（対話評価）。
import { resolvePath } from '../vfs/paths.js'
import { serveSyncChannel } from '../vfs/protocol.js'
import { EventEmitter } from './node-events.js'
import { Buffer } from './node-buffer.js'
import streamModule from './node-stream.js'
import { isIP, isIPv4, isIPv6, makeHttpModules } from './node-http.js'
import { createChildProcess } from './node-child-process.js'
import { createHostClient } from './node-host.js'
import { makeCryptoModule } from './node-crypto.js'
import { makeZlibModule } from './node-zlib.js'
import { createEsmLoader, rewriteDynamicImport } from './node-esm.js'
import { createVscodeModule } from './node-vscode.js'
import { cachedTransform, isTypeScriptFile } from './node-ts-cache.js'

export { createChildProcess, createHostClient }

export { EventEmitter, Buffer }

// 自前実装（シム）の builtin。require / import 時に console.warn で
// その旨を警告する（モジュールごとにプロセス内初回のみ）。
// fs / path 等の他 builtin は対象外（ユーザー指定の範囲）。
export const SHIM_BUILTIN_NAMES = new Set([
  'http', 'https', 'child_process', 'worker_threads',
  'crypto', 'zlib', 'stream', 'events', 'buffer'
])

/** builtin 名（node: 前置・stream/promises 等のサブパス可）→ 警告対象名。 */
export function shimBuiltinName(name) {
  const bare = String(name).replace(/^node:/, '').split('/')[0]
  return SHIM_BUILTIN_NAMES.has(bare) ? bare : null
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()

// REPL 評価は globalThis のタイマを guest 用へ差し替えるため、
// ランタイム内部は読込時点のネイティブタイマを使う
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis)
const nativeSetInterval = globalThis.setInterval.bind(globalThis)
const nativeClearInterval = globalThis.clearInterval.bind(globalThis)

function toBytes(data, encoding) {
  if (typeof data === 'string') return encoder.encode(data)
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  throw new TypeError('data must be string or Uint8Array')
}

function decode(bytes, options) {
  const encoding = typeof options === 'string' ? options : options?.encoding
  return encoding ? decoder.decode(bytes) : Buffer.from(bytes)
}

export class Stats {
  constructor(st) {
    this.ino = st.ino
    this.size = st.size
    this.mode = st.mode
    this.nlink = st.nlink
    this.mtime = new Date(st.mtimeMs)
    this.ctime = new Date(st.ctimeMs)
    this.mtimeMs = st.mtimeMs
    this.kind = st.kind
  }
  isFile() { return this.kind === 'file' }
  isDirectory() { return this.kind === 'directory' }
  isSymbolicLink() { return this.kind === 'symlink' }
}

function parseFlags(flags) {
  if (flags == null) return { read: true }
  if (typeof flags === 'object') return flags
  switch (flags) {
    case 'r': return { read: true }
    case 'r+': return { read: true, write: true }
    case 'w': return { write: true, create: true, truncate: true }
    case 'w+': return { read: true, write: true, create: true, truncate: true }
    case 'a': return { write: true, create: true, append: true }
    case 'a+': return { read: true, write: true, create: true, append: true }
    case 'wx': return { write: true, create: true, exclusive: true }
    case 'ax': return { write: true, create: true, append: true, exclusive: true }
    default: throw new TypeError(`unsupported flags: ${flags}`)
  }
}

/**
 * process.stdin 相当。同期 read（ブロッキング）と、ポーリングによる
 * 'data' / 'end' イベントの最小形。
 * @param {{read(n:number):Uint8Array, readAvailable?:Function,
 *          available?:number, eof?:boolean}} stdin
 */
export function createNodeStdin(stdin) {
  const listeners = { data: [], end: [] }
  let timer = null
  let ended = false
  const pump = () => {
    if (ended) return
    const chunk = stdin.readAvailable?.(65536) ?? new Uint8Array(0)
    if (chunk.length > 0) {
      // Node の stdin chunk は Buffer（Uint8Array のまま渡さない）
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const cb of listeners.data) cb(buf)
    }
    if (stdin.eof && (stdin.available ?? 0) === 0) {
      ended = true
      if (timer != null) clearInterval(timer)
      for (const cb of listeners.end) cb()
    }
  }
  return {
    isTTY: false,
    /** ブロッキングで最大 length バイト読む。EOF は空。 */
    readSync(length = 65536) { return stdin.read(length) },
    /** EOF までブロッキングで全部読む。 */
    readAllSync() {
      const chunks = []
      let total = 0
      for (;;) {
        const chunk = stdin.read(65536)
        if (chunk.length === 0) break
        chunks.push(chunk)
        total += chunk.length
      }
      const out = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length }
      return out
    },
    on(event, cb) {
      if (listeners[event] == null) return this
      listeners[event].push(cb)
      if (timer == null && !ended) timer = setInterval(pump, 5)
      return this
    },
    resume() { if (timer == null && !ended) timer = setInterval(pump, 5) },
    pause() { if (timer != null) { clearInterval(timer); timer = null } },
    setEncoding() {}
  }
}

/**
 * @param {{fsSync: object, fsAsync: object, getCwd: () => string,
 *          stdin?: object, trackActive?: () => () => void}} deps
 *          stdin は guest.stdin（fd 0 用）。trackActive は非同期 fs
 *          操作・ストリームが完了するまでプロセスを延命する。
 */
export function createNodeFs({ fsSync, fsAsync, getCwd, stdin, trackActive }) {
  const tracked = (promise) => {
    const done = trackActive?.()
    return Promise.resolve(promise).finally(() => done?.())
  }
  const trackedCallback = (promise, cb) => {
    const done = trackActive?.()
    Promise.resolve(promise).then(
      (value) => { try { cb(null, value) } finally { done?.() } },
      (e) => { try { cb(e) } finally { done?.() } })
  }
  const nodeStdin = stdin != null ? createNodeStdin(stdin) : null
  const abs = (p) => resolvePath(getCwd(), String(p))
  // realpath 用: .. を字句的に潰さず絶対化する（symlink 展開後の .. と
  // 字句的な .. は結果が違うため、解決は realpath 側の成分走査に任せる）
  const absRaw = (p) => {
    const s = String(p)
    return s.startsWith('/') ? s : `${getCwd()}/${s}`
  }
  const decodeRealpath = (result, options) => {
    const encoding = typeof options === 'string' ? options : options?.encoding
    return encoding === 'buffer' ? Buffer.from(result) : result
  }

  const fs = {
    constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },

    // --- 同期 API ---
    readFileSync(path, options) {
      if (path === 0) { // fs.readFileSync(0) は stdin を EOF まで読む
        if (nodeStdin == null) throw new Error('EBADF: stdin not available')
        return decode(nodeStdin.readAllSync(), options)
      }
      return decode(fsSync.readFile(abs(path)), options)
    },
    writeFileSync(path, data) {
      fsSync.writeFile(abs(path), toBytes(data))
    },
    appendFileSync(path, data) {
      const handle = fsSync.open(abs(path), { write: true, create: true, append: true })
      try { fsSync.write(handle, toBytes(data)) } finally { fsSync.close(handle) }
    },
    existsSync(path) { return fsSync.exists(abs(path)) },
    statSync(path, options) {
      try { return new Stats(fsSync.stat(abs(path))) } catch (e) {
        if (options?.throwIfNoEntry === false && e.code === 'ENOENT') {
          return undefined
        }
        throw e
      }
    },
    lstatSync(path, options) {
      try { return new Stats(fsSync.lstat(abs(path))) } catch (e) {
        if (options?.throwIfNoEntry === false && e.code === 'ENOENT') {
          return undefined
        }
        throw e
      }
    },
    readdirSync(path, options) {
      const entries = fsSync.readdir(abs(path))
      if (options?.withFileTypes) {
        return entries.map((e) => ({
          name: e.name,
          isFile: () => e.kind === 'file',
          isDirectory: () => e.kind === 'directory',
          isSymbolicLink: () => e.kind === 'symlink'
        }))
      }
      return entries.map((e) => e.name)
    },
    mkdirSync(path, options) {
      if (!options?.recursive) return fsSync.mkdir(abs(path))
      const parts = abs(path).split('/').filter(Boolean)
      let current = ''
      for (const part of parts) {
        current += '/' + part
        try { fsSync.mkdir(current) } catch (e) {
          // 既存ディレクトリ（overlay下層等）はEEXIST以外で返る場合が
          // あるため、実在確認できれば継続する
          let isDir = false
          try { isDir = fsSync.stat(current).kind === 'directory' } catch {}
          if (!isDir && e.code !== 'EEXIST') throw e
        }
      }
    },
    rmdirSync(path) { fsSync.rmdir(abs(path)) },
    unlinkSync(path) { fsSync.unlink(abs(path)) },
    renameSync(from, to) { fsSync.rename(abs(from), abs(to)) },
    copyFileSync(from, to) {
      fsSync.writeFile(abs(to), fsSync.readFile(abs(from)))
    },
    symlinkSync(target, path) { fsSync.symlink(String(target), abs(path)) },
    readlinkSync(path) { return fsSync.readlink(abs(path)) },
    realpathSync(path, options) {
      return decodeRealpath(realpathSyncWith(fsSync, absRaw(path)), options)
    },
    linkSync(target, path) { fsSync.link(abs(target), abs(path)) },
    chmodSync(path, mode) { fsSync.chmod(abs(path), mode) },
    truncateSync(path, length = 0) { fsSync.truncate(abs(path), length) },
    openSync(path, flags) { return fsSync.open(abs(path), parseFlags(flags)) },
    closeSync(handle) { fsSync.close(handle) },
    readSync(handle, buffer, offset, length, position) {
      if (handle === 0) {
        if (nodeStdin == null) throw new Error('EBADF: stdin not available')
        const data = nodeStdin.readSync(length ?? buffer.length - (offset ?? 0))
        buffer.set(data, offset ?? 0)
        return data.length
      }
      const data = position == null
        ? fsSync.read(handle, length)
        : fsSync.pread(handle, position, length)
      buffer.set(data, offset)
      return data.length
    },
    writeSync(handle, data, offset, length, position) {
      const bytes = typeof data === 'string'
        ? encoder.encode(data)
        : data.subarray(offset ?? 0, (offset ?? 0) + (length ?? data.length - (offset ?? 0)))
      return position == null
        ? fsSync.write(handle, bytes)
        : fsSync.pwrite(handle, position, bytes)
    },
    fsyncSync(handle) { fsSync.fsync(handle) },
    fstatSync(handle) { return new Stats(fsSync.fstat(handle)) },

    // --- callback API（非同期クライアント経由） ---
    readFile(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(fs.promises.readFile(path, options),
        (e, data) => cb(e, data))
    },
    writeFile(path, data, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(fs.promises.writeFile(path, data), (e) => cb(e))
    },
    stat(path, cb) {
      trackedCallback(fs.promises.stat(path), (e, st) => cb(e, st))
    },
    readdir(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(fs.promises.readdir(path, options),
        (e, entries) => cb(e, entries))
    },
    mkdir(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(fs.promises.mkdir(path, options), (e) => cb(e))
    },
    unlink(path, cb) {
      trackedCallback(fs.promises.unlink(path), (e) => cb(e))
    },
    rename(from, to, cb) {
      trackedCallback(fs.promises.rename(from, to), (e) => cb(e))
    },
    access(path, mode, cb) {
      if (typeof mode === 'function') { cb = mode; mode = 0 }
      trackedCallback(fs.promises.access(path), (e) => cb(e))
    },
    realpath(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(fs.promises.realpath(path, options),
        (e, result) => cb(e, result))
    },
    lstat(path, cb) {
      trackedCallback(fs.promises.lstat(path), (e, st) => cb(e, st))
    },
    readlink(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      trackedCallback(
        fs.promises.readlink(path).then(
          (target) => decodeRealpath(target, options)),
        (e, target) => cb(e, target))
    },

    // --- ストリーム API ---
    createReadStream(path, options) {
      const opts = typeof options === 'string'
        ? { encoding: options } : (options ?? {})
      const done = trackActive?.()
      let handle = opts.fd ?? null
      let position = opts.start ?? null
      let remaining = opts.start != null && opts.end != null
        ? opts.end - opts.start + 1 : Infinity
      let reading = false
      let openPromise = null
      // Node と同じく生成直後に open を始める。read 待ちにすると
      // 'data' を購読しない利用者へ open error（ENOENT 等）が届かない
      const ensureOpen = () => {
        if (handle != null) return Promise.resolve(handle)
        if (openPromise == null) {
          openPromise = (async () => {
            const h = await fsAsync.open(abs(path),
              parseFlags(opts.flags ?? 'r'))
            if (stream.destroyed) {
              await fsAsync.close(h).catch(() => {})
              return h
            }
            handle = h
            stream.fd = h
            stream.pending = false
            stream.emit('open', h)
            stream.emit('ready')
            return h
          })()
        }
        return openPromise
      }
      const stream = new streamModule.Readable({
        encoding: opts.encoding ?? null,
        highWaterMark: opts.highWaterMark,
        read: async (size) => {
          if (reading || stream.destroyed) return
          reading = true
          try {
            await ensureOpen()
            if (stream.destroyed) return
            if (remaining <= 0) { stream.push(null); return }
            const length = Math.min(size || 65536, remaining)
            const data = position == null
              ? await fsAsync.read(handle, length)
              : await fsAsync.pread(handle, position, length)
            if (stream.destroyed) return
            if (data.length === 0) { stream.push(null); return }
            if (position != null) position += data.length
            remaining -= data.length
            stream.bytesRead += data.length
            stream.push(data)
            if (remaining <= 0) stream.push(null)
          } catch (e) {
            stream.destroy(e instanceof Error ? e : new Error(String(e)))
          } finally {
            reading = false
          }
        },
        destroy: async (err, cb) => {
          try {
            // open 進行中なら完了を待つ（ensureOpen 側が破棄済みを
            // 見てハンドルを閉じる）
            if (openPromise != null) await openPromise.catch(() => {})
            if (handle != null && opts.autoClose !== false) {
              await fsAsync.close(handle)
            }
          } catch { /* close 失敗は元のエラーへ集約しない */ }
          handle = null
          cb(err)
        }
      })
      stream.path = path
      stream.fd = handle
      stream.bytesRead = 0
      stream.pending = handle == null
      stream.close = (cb) => {
        stream.destroy()
        if (cb != null) stream.once('close', () => cb())
      }
      let released = false
      const release = () => {
        if (released) return
        released = true
        stream.pending = false
        done?.()
      }
      stream.once('end', async () => {
        if (handle != null && opts.autoClose !== false) {
          const h = handle
          handle = null
          await fsAsync.close(h).catch(() => {})
        }
        release()
      })
      stream.once('close', release)
      stream.once('error', release)
      if (opts.fd == null) {
        queueMicrotask(() => {
          if (stream.destroyed) return
          ensureOpen().catch((e) => {
            stream.destroy(e instanceof Error ? e : new Error(String(e)))
          })
        })
      }
      return stream
    },
    createWriteStream(path, options) {
      const opts = typeof options === 'string'
        ? { encoding: options } : (options ?? {})
      const done = trackActive?.()
      let handle = opts.fd ?? null
      let position = opts.start ?? null
      const ensureOpen = async () => {
        if (handle != null) return handle
        handle = await fsAsync.open(abs(path),
          parseFlags(opts.flags ?? 'w'))
        stream.fd = handle
        stream.emit('open', handle)
        stream.emit('ready')
        return handle
      }
      const stream = new streamModule.Writable({
        highWaterMark: opts.highWaterMark,
        write: async (chunk, _encoding, cb) => {
          try {
            const h = await ensureOpen()
            const written = position == null
              ? await fsAsync.write(h, chunk)
              : await fsAsync.pwrite(h, position, chunk)
            if (position != null) position += written
            stream.bytesWritten += written
            cb()
          } catch (e) {
            cb(e instanceof Error ? e : new Error(String(e)))
          }
        },
        final: async (cb) => {
          try {
            await ensureOpen()
            if (handle != null && opts.autoClose !== false) {
              await fsAsync.close(handle)
              handle = null
            }
            cb()
          } catch (e) {
            cb(e instanceof Error ? e : new Error(String(e)))
          }
        },
        destroy: async (err, cb) => {
          try {
            if (handle != null && opts.autoClose !== false) {
              await fsAsync.close(handle)
            }
          } catch { /* close 失敗は元のエラーへ集約しない */ }
          handle = null
          cb(err)
        }
      })
      stream.path = path
      stream.fd = handle
      stream.bytesWritten = 0
      stream.pending = true
      stream.close = (cb) => {
        stream.end(cb)
      }
      let released = false
      const release = () => {
        if (released) return
        released = true
        stream.pending = false
        done?.()
      }
      stream.once('finish', release)
      stream.once('close', release)
      stream.once('error', release)
      return stream
    },

    // --- promises API ---
    promises: {
      async readFile(path, options) {
        return decode(await fsAsync.readFile(abs(path)), options)
      },
      async writeFile(path, data) {
        await fsAsync.writeFile(abs(path), toBytes(data))
      },
      async appendFile(path, data) {
        const handle = await fsAsync.open(abs(path),
          { write: true, create: true, append: true })
        try { await fsAsync.write(handle, toBytes(data)) } finally {
          await fsAsync.close(handle)
        }
      },
      async stat(path) { return new Stats(await fsAsync.stat(abs(path))) },
      async lstat(path) { return new Stats(await fsAsync.lstat(abs(path))) },
      async readdir(path, options) {
        const entries = await fsAsync.readdir(abs(path))
        if (options?.withFileTypes) {
          return entries.map((e) => ({
            name: e.name,
            isFile: () => e.kind === 'file',
            isDirectory: () => e.kind === 'directory',
            isSymbolicLink: () => e.kind === 'symlink'
          }))
        }
        return entries.map((e) => e.name)
      },
      async mkdir(path, options) {
        if (!options?.recursive) return fsAsync.mkdir(abs(path))
        const parts = abs(path).split('/').filter(Boolean)
        let current = ''
        for (const part of parts) {
          current += '/' + part
          try { await fsAsync.mkdir(current) } catch (e) {
            let isDir = false
            try { isDir = (await fsAsync.stat(current)).kind === 'directory' } catch {}
            if (!isDir && e.code !== 'EEXIST') throw e
          }
        }
      },
      async rmdir(path) { await fsAsync.rmdir(abs(path)) },
      async unlink(path) { await fsAsync.unlink(abs(path)) },
      async rename(from, to) { await fsAsync.rename(abs(from), abs(to)) },
      async copyFile(from, to) {
        await fsAsync.writeFile(abs(to), await fsAsync.readFile(abs(from)))
      },
      async symlink(target, path) { await fsAsync.symlink(String(target), abs(path)) },
      async readlink(path, options) {
        return decodeRealpath(await fsAsync.readlink(abs(path)), options)
      },
      async realpath(path, options) {
        return decodeRealpath(
          await realpathWith(fsAsync, absRaw(path)), options)
      },
      async link(target, path) { await fsAsync.link(abs(target), abs(path)) },
      async chmod(path, mode) { await fsAsync.chmod(abs(path), mode) },
      async truncate(path, length = 0) { await fsAsync.truncate(abs(path), length) },
      async access(path) { await fsAsync.stat(abs(path)) },
      async open(path, flags) {
        const handle = await fsAsync.open(abs(path), parseFlags(flags))
        return {
          fd: handle,
          read: async (buffer, offset, length, position) => {
            const data = position == null
              ? await fsAsync.read(handle, length)
              : await fsAsync.pread(handle, position, length)
            buffer.set(data, offset)
            return { bytesRead: data.length, buffer }
          },
          write: async (data) => {
            const bytesWritten = await fsAsync.write(handle, toBytes(data))
            return { bytesWritten, buffer: data }
          },
          stat: async () => new Stats(await fsAsync.fstat(handle)),
          close: async () => fsAsync.close(handle)
        }
      }
    }
  }
  // rm/cp/mkdtemp/opendir/watch等（同期クライアントで実装）
  const rmSyncImpl = (path, options) => {
    let st
    try { st = fsSync.lstat(abs(path)) } catch (e) {
      if (options?.force && e.code === 'ENOENT') return
      throw e
    }
    if (st.kind === 'directory') {
      if (!options?.recursive) {
        try { fsSync.rmdir(abs(path)); return } catch (e) {
          if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
            const err = new Error(`ENOTEMPTY: directory not empty, rmdir '${path}'`)
            err.code = 'ENOTEMPTY'; err.path = path; throw err
          }
          throw e
        }
      }
      for (const entry of fsSync.readdir(abs(path))) {
        rmSyncImpl(`${String(path).replace(/\/$/, '')}/${entry.name}`, options)
      }
      fsSync.rmdir(abs(path))
    } else {
      fsSync.unlink(abs(path))
    }
  }
  fs.rmSync = rmSyncImpl
  fs.rm = (path, options, cb) => {
    if (typeof options === 'function') { cb = options; options = undefined }
    trackedCallback(Promise.resolve().then(() => rmSyncImpl(path, options)),
      (e) => cb(e))
  }
  fs.promises.rm = async (path, options) => rmSyncImpl(path, options)
  const cpSyncImpl = (from, to, options) => {
    const st = fsSync.stat(abs(from))
    if (st.kind === 'directory') {
      if (!options?.recursive) {
        const err = new Error(`EISDIR: illegal operation on a directory, cp '${from}'`)
        err.code = 'EISDIR'; err.path = from; throw err
      }
      fs.mkdirSync(to, { recursive: true })
      for (const entry of fsSync.readdir(abs(from))) {
        cpSyncImpl(`${from}/${entry.name}`, `${to}/${entry.name}`, options)
      }
    } else {
      fsSync.writeFile(abs(to), fsSync.readFile(abs(from)))
    }
  }
  fs.cpSync = cpSyncImpl
  fs.cp = (from, to, options, cb) => {
    if (typeof options === 'function') { cb = options; options = undefined }
    trackedCallback(Promise.resolve().then(() => cpSyncImpl(from, to, options)),
      (e) => cb(e))
  }
  fs.promises.cp = async (from, to, options) => cpSyncImpl(from, to, options)
  fs.mkdtempSync = (prefix) => {
    for (let i = 0; i < 100; i++) {
      const dir = `${prefix}${Math.random().toString(36).slice(2, 8)}`
      try { fsSync.mkdir(abs(dir)); return dir } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
    }
    throw new Error('EEXIST: mkdtemp failed')
  }
  fs.mkdtemp = (prefix, cb) => {
    trackedCallback(Promise.resolve().then(() => fs.mkdtempSync(prefix)),
      (e, dir) => cb(e, dir))
  }
  fs.promises.mkdtemp = async (prefix) => fs.mkdtempSync(prefix)
  fs.opendirSync = (path) => {
    const entries = fs.readdirSync(path, { withFileTypes: true })
    let index = 0
    return {
      path,
      readSync: () => entries[index++] ?? null,
      closeSync: () => {},
      close: (cb) => cb?.(),
      [Symbol.asyncIterator]: async function* () {
        for (const entry of entries) yield entry
      }
    }
  }
  fs.opendir = (path, cb) => {
    trackedCallback(Promise.resolve().then(() => fs.opendirSync(path)),
      (e, dir) => cb(e, dir))
  }
  fs.promises.opendir = async (path) => fs.opendirSync(path)
  fs.watch = () => {
    const watcher = new EventEmitter()
    watcher.close = () => {}
    watcher.ref = () => watcher
    watcher.unref = () => watcher
    return watcher
  }
  fs.watchFile = () => ({})
  fs.unwatchFile = () => {}
  fs.promises.watch = async function* () {}
  fs.globSync = () => []
  fs.promises.glob = async function* () {}
  fs.exists = (path, cb) => cb(fs.existsSync(path))
  fs.ftruncateSync = (handle, length = 0) => fsSync.ftruncate?.(handle, length)
  fs.fchmodSync = () => {}
  fs.fchownSync = () => {}
  fs.chownSync = () => {}
  fs.lchownSync = () => {}
  fs.utimesSync = () => {}
  fs.lutimesSync = () => {}
  fs.futimesSync = () => {}
  fs.promises.utimes = async () => {}
  fs.promises.lutimes = async () => {}
  fs.promises.chown = async () => {}
  fs.promises.lchown = async () => {}
  fs.promises.truncate = async (path, length = 0) => fs.truncateSync(path, length)
  // promises API は完了までプロセスを延命する
  for (const [name, fn] of Object.entries(fs.promises)) {
    if (typeof fn === 'function') {
      fs.promises[name] = (...args) => tracked(fn(...args))
    }
  }
  // Node の .native は OS 実装版。ここでは同じ成分走査が正規形なので同一。
  fs.realpathSync.native = fs.realpathSync
  fs.realpath.native = fs.realpath
  fs.promises.realpath.native = fs.promises.realpath
  return fs
}


// ---------------------------------------------------------------------------
// path（posix 最小形）
// ---------------------------------------------------------------------------

function normalizePosix(p) {
  const absolute = p.startsWith('/')
  const parts = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop()
      else if (!absolute) parts.push('..')
      continue
    }
    parts.push(part)
  }
  const joined = parts.join('/')
  if (absolute) return '/' + joined
  return joined === '' ? '.' : joined
}

export function createPath(getCwd) {
  const path = {
    sep: '/',
    delimiter: ':',
    isAbsolute: (p) => String(p).startsWith('/'),
    normalize: (p) => normalizePosix(String(p)),
    join: (...parts) => normalizePosix(parts.filter(Boolean).join('/')),
    resolve: (...parts) => {
      let out = getCwd()
      for (const part of parts) {
        if (!part) continue
        out = String(part).startsWith('/') ? String(part) : `${out}/${part}`
      }
      return normalizePosix(out)
    },
    dirname: (p) => {
      const n = normalizePosix(String(p))
      const i = n.lastIndexOf('/')
      if (i === -1) return '.'
      return i === 0 ? '/' : n.slice(0, i)
    },
    basename: (p, ext) => {
      const n = normalizePosix(String(p))
      let base = n.slice(n.lastIndexOf('/') + 1)
      if (ext && base.endsWith(ext) && base.length > ext.length) {
        base = base.slice(0, -ext.length)
      }
      return base
    },
    extname: (p) => {
      const base = path.basename(p)
      const i = base.lastIndexOf('.')
      return i > 0 ? base.slice(i) : ''
    },
    relative: (from, to) => {
      const a = path.resolve(from).split('/').filter(Boolean)
      const b = path.resolve(to).split('/').filter(Boolean)
      let i = 0
      while (i < a.length && i < b.length && a[i] === b[i]) i++
      return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/')
    },
    parse: (p) => {
      const dir = path.dirname(p)
      const base = path.basename(p)
      const ext = path.extname(p)
      return { root: path.isAbsolute(p) ? '/' : '', dir, base, ext, name: base.slice(0, base.length - ext.length) }
    },
    format: (obj) => path.join(obj.dir ?? obj.root ?? '', obj.base ?? `${obj.name ?? ''}${obj.ext ?? ''}`)
  }
  path.posix = path
  return path
}

// ---------------------------------------------------------------------------
// realpath（成分走査による symlink 解決）
//
// VFS には realpath 操作が無いため、lstat / readlink で 1 成分ずつ辿る。
// 前提: lstat は末尾成分の symlink を辿らない（core の follow:false）。
// 解決済み prefix は symlink を含まない正規形に保つので、候補パスに
// 中間 symlink が混ざることはない。
// 意味論:
//  - 相対リンクはリンクのあるディレクトリ基準、絶対リンクはルート基準
//  - .. は symlink 展開後の位置から戻る（VFS core の #resolve と同じ。
//    ホスト glibc realpath の字句的 .. とは異なる場合がある）
//  - symlink 展開 40 回超で ELOOP（core と同じ上限）、不存在は ENOENT、
//    ファイルの下の名前成分は ENOTDIR
//  - 末尾スラッシュ・末尾の . / .. は Node と同じく許容する
// ---------------------------------------------------------------------------

const REALPATH_MAX_LINKS = 40

function realpathError(code, input) {
  const messages = {
    ELOOP: 'too many symbolic links encountered',
    ENOENT: 'no such file or directory',
    ENOTDIR: 'not a directory'
  }
  const e = new Error(
    `${code}: ${messages[code] ?? code}, realpath '${input}'`)
  e.code = code
  e.path = input
  e.syscall = 'realpath'
  return e
}

function enrichRealpathError(e, input) {
  if (e != null && typeof e === 'object') {
    e.path ??= input
    e.syscall ??= 'realpath'
  }
  return e
}

/**
 * 同期 realpath。input は絶対パス（.. を含んでよい）。
 * fsSync には lstat / readlink が必要。
 */
export function realpathSyncWith(fsSync, input) {
  if (typeof fsSync?.lstat !== 'function' ||
      typeof fsSync?.readlink !== 'function') {
    const e = new Error(
      'ERR_NOT_SUPPORTED: realpath には lstat / readlink が必要')
    e.code = 'ERR_NOT_SUPPORTED'
    throw e
  }
  const resolved = [] // {name, kind} symlink を含まない正規 prefix
  let queue = String(input).split('/')
  let links = 0
  while (queue.length > 0) {
    const part = queue.shift()
    if (part === '' || part === '.') continue
    if (part === '..') { resolved.pop(); continue }
    if (resolved.length > 0 &&
        resolved[resolved.length - 1].kind !== 'directory') {
      throw realpathError('ENOTDIR', input)
    }
    const candidate = '/' + [...resolved.map((r) => r.name), part].join('/')
    let st
    try { st = fsSync.lstat(candidate) } catch (e) {
      throw enrichRealpathError(e, input)
    }
    if (st.kind === 'symlink') {
      if (++links > REALPATH_MAX_LINKS) throw realpathError('ELOOP', input)
      let target
      try { target = fsSync.readlink(candidate) } catch (e) {
        throw enrichRealpathError(e, input)
      }
      if (typeof target !== 'string' || target === '') {
        throw realpathError('ENOENT', input)
      }
      if (target.startsWith('/')) resolved.length = 0
      queue = [...target.split('/'), ...queue]
      continue
    }
    resolved.push({ name: part, kind: st.kind })
  }
  return '/' + resolved.map((r) => r.name).join('/')
}

/** 非同期 realpath。fsAsync には lstat / readlink が必要。 */
export async function realpathWith(fsAsync, input) {
  if (typeof fsAsync?.lstat !== 'function' ||
      typeof fsAsync?.readlink !== 'function') {
    const e = new Error(
      'ERR_NOT_SUPPORTED: realpath には lstat / readlink が必要')
    e.code = 'ERR_NOT_SUPPORTED'
    throw e
  }
  const resolved = []
  let queue = String(input).split('/')
  let links = 0
  while (queue.length > 0) {
    const part = queue.shift()
    if (part === '' || part === '.') continue
    if (part === '..') { resolved.pop(); continue }
    if (resolved.length > 0 &&
        resolved[resolved.length - 1].kind !== 'directory') {
      throw realpathError('ENOTDIR', input)
    }
    const candidate = '/' + [...resolved.map((r) => r.name), part].join('/')
    let st
    try { st = await fsAsync.lstat(candidate) } catch (e) {
      throw enrichRealpathError(e, input)
    }
    if (st.kind === 'symlink') {
      if (++links > REALPATH_MAX_LINKS) throw realpathError('ELOOP', input)
      let target
      try { target = await fsAsync.readlink(candidate) } catch (e) {
        throw enrichRealpathError(e, input)
      }
      if (typeof target !== 'string' || target === '') {
        throw realpathError('ENOENT', input)
      }
      if (target.startsWith('/')) resolved.length = 0
      queue = [...target.split('/'), ...queue]
      continue
    }
    resolved.push({ name: part, kind: st.kind })
  }
  return '/' + resolved.map((r) => r.name).join('/')
}

// ---------------------------------------------------------------------------
// 未対応 builtin（生ソケットが無いものは明示エラー。http/https/net は
// node-http.js の疑似実装が builtin として登録されるため、ここには
// 残さない。ただし builtin 未登録のモジュールシステム単体では
// 従来どおり未対応エラーになるよう、名前だけ残す）
// ---------------------------------------------------------------------------

export const UNSUPPORTED_BUILTINS = new Map([
  ['http', 'ブラウザに生 TCP ソケットが無いため HTTP サーバ/クライアントを実装できない'],
  ['https', 'ブラウザに生 TCP ソケットが無いため HTTPS サーバ/クライアントを実装できない'],
  ['net', 'SAB localhost ソケットチャネル（netClient）が渡されていない'],
  ['tls', 'ブラウザに生 TCP ソケットが無いため TLS を実装できない'],
  ['dgram', 'SAB localhost ソケットチャネル（netClient）が渡されていない'],
  ['dns', 'ブラウザから DNS 解決 API が公開されていない'],
  ['http2', 'ブラウザに生 TCP ソケットが無いため HTTP/2 サーバを実装できない']
])

export function unsupportedError(name) {
  const reason = UNSUPPORTED_BUILTINS.get(name.replace(/^node:/, ''))
  const e = new Error(
    `ERR_NOT_SUPPORTED: '${name}' はこの実行環境では未対応` +
    (reason ? `（${reason}）` : ''))
  e.code = 'ERR_NOT_SUPPORTED'
  return e
}

// ---------------------------------------------------------------------------
// CommonJS モジュール解決・読み込み
//
// 共有 FS 上の実ファイルを SyncFsClient で読む（スナップショットにしない）。
// 対応: 相対/絶対パス、.js/.json、ディレクトリの package.json main/exports、
//       index.js、node_modules 上方探索、循環参照、require.cache。
// exports: 文字列/配列/条件オブジェクト（キーの挿入順に評価し、条件集合は
//       node / require / default。types / import 等は不一致として飛ばす）、
//       サブパス、パターン（./features/*.js、./features/* の * 置換。
//       最も長い prefix のパターンが優先し、空 capture は不一致）、
//       null による封鎖（ERR_PACKAGE_PATH_NOT_EXPORTED。より緩い
//       パターンや上位 node_modules へはフォールバックしない）、
//       自パッケージ名での self-reference。
// imports: #specifier（最寄り package.json の imports フィールド。
//       パターン・条件・null 封鎖は exports と同じ。ターゲットは ./ 相対か
//       外部パッケージの bare specifier のみで、../・絶対パス・node: は
//       ERR_INVALID_PACKAGE_TARGET、bare の builtin 名は
//       ERR_INVALID_URL_SCHEME、
//       未定義は ERR_PACKAGE_IMPORT_NOT_DEFINED）。
// symlink: 解決結果は realpath で正規化してからキャッシュするので、
//       リンク経由と実パス経由で同一モジュールになる（__filename /
//       __dirname も実パス。--preserve-symlinks 相当は無い）。
// 既存の緩さ（Node との差異）: exports / imports のターゲットでも
//       拡張子省略（.js / .json）とディレクトリ index を許容する。
//       ただし配列ターゲットは無効・null・条件不一致の要素だけを飛ばし、
//       実在しないファイルでは次の要素へフォールバックしない（Node と同じ）。
// ESM（.mjs / "type":"module"）は node-esm.js が import 条件で
// ここへ解決を委ねる。require からの ESM 読み込みは ERR_REQUIRE_ESM。
// 未対応: .node（ネイティブアドオン）、
//         末尾スラッシュのフォルダマッピング（Node でも削除済み）。
// ---------------------------------------------------------------------------

function moduleNotFound(name, parentDir) {
  const e = new Error(
    `Cannot find module '${name}'` +
    (parentDir ? `\nRequire stack:\n- ${parentDir}` : ''))
  e.code = 'MODULE_NOT_FOUND'
  return e
}

// imports ターゲットに bare で書けない Node builtin 名
// （実 Node では ERR_INVALID_URL_SCHEME。外部パッケージ名だけが許される）
const NODE_BUILTIN_NAMES = new Set([
  'assert', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console',
  'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'domain',
  'events', 'fs', 'http', 'http2', 'https', 'inspector', 'module', 'net',
  'os', 'path', 'perf_hooks', 'process', 'punycode', 'querystring',
  'readline', 'repl', 'sea', 'sqlite', 'stream', 'string_decoder', 'sys',
  'test', 'timers', 'tls', 'trace_events', 'tty', 'url', 'util', 'v8',
  'vm', 'wasi', 'worker_threads', 'zlib'
])

function packageError(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

export function createModuleSystem(
  { fsSync, builtins, getCwd, globals = {}, onBuiltinAccess }) {
  const cache = new Map() // realpath 済み filename -> module object
  const path = createPath(getCwd)

  const isFile = (p) => {
    try { return fsSync.stat(p).kind === 'file' } catch { return false }
  }
  const isDir = (p) => {
    try { return fsSync.stat(p).kind === 'directory' } catch { return false }
  }
  const readJson = (p) => {
    try { return JSON.parse(decoder.decode(fsSync.readFile(p))) } catch { return null }
  }
  // .. や . を字句的に潰さない結合（symlink 展開後の .. を realpath に任せる）
  const joinRaw = (base, rel) => {
    if (rel.startsWith('/')) return rel
    return `${base.replace(/\/+$/, '')}/${rel}`
  }
  const absolutizeRaw = (p) =>
    String(p).startsWith('/') ? String(p) : joinRaw(getCwd(), String(p))

  // 実在すれば realpath 済みパス、無ければ null。ELOOP はそのまま投げる。
  // lstat / readlink が無い FS（単体テストのフェイク等）では字句正規化で代用。
  function canonicalIfExists(p) {
    const abs = absolutizeRaw(p)
    if (typeof fsSync.lstat !== 'function' ||
        typeof fsSync.readlink !== 'function') {
      const normalized = normalizePosix(abs)
      return isFile(normalized) || isDir(normalized) ? normalized : null
    }
    // 不存在候補（拡張子探索の大半）は stat 1 回で落とす
    try {
      fsSync.stat(abs)
    } catch (e) {
      if (e.code === 'ELOOP') throw e
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
    }
    try {
      return realpathSyncWith(fsSync, abs)
    } catch (e) {
      if (e.code === 'ELOOP') throw e
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null
      // readlink 不可のマウント等では字句正規化に落とす
      const normalized = normalizePosix(abs)
      return isFile(normalized) || isDir(normalized) ? normalized : null
    }
  }
  const canonicalOrSelf = (p) =>
    canonicalIfExists(p) ?? normalizePosix(absolutizeRaw(p))

  const conditionsFor = (mode) => new Set(
    mode === 'import'
      ? ['node', 'import', 'default']
      : ['node', 'require', 'default'])

  // exports / imports ターゲットの解決。
  // 戻り値: {status:'target',value} | {status:'blocked'}（null 封鎖）|
  //         {status:'none'}（条件不一致）| {status:'invalid',value}
  // 条件オブジェクトはキー挿入順に評価する（Node と同じ）。
  // 一致した条件の値が null なら封鎖で確定し、後の条件へは進まない。
  // 入れ子の条件が全て不一致（none）の場合だけ次の条件へ進む。
  function resolveTarget(target, capture, kind, conditions) {
    if (typeof target === 'string') {
      let value = target
      if (capture != null) {
        if (!value.includes('*')) return { status: 'invalid', value: target }
        value = value.replaceAll('*', capture)
      }
      const segments = value.split('/')
      if (kind === 'exports') {
        if (!value.startsWith('./') || segments.includes('..') ||
            segments.includes('node_modules')) {
          return { status: 'invalid', value: target }
        }
      } else { // imports
        if (value.startsWith('./')) {
          if (segments.includes('..') || segments.includes('node_modules')) {
            return { status: 'invalid', value: target }
          }
        } else if (value.startsWith('/') || value.startsWith('#') ||
            value.startsWith('node:') || segments.includes('..') ||
            !/^(@[^/]+\/)?[^/]+/.test(value)) {
          return { status: 'invalid', value: target }
        } else if (NODE_BUILTIN_NAMES.has(segments[0]) ||
            value in builtins) {
          return {
            status: 'invalid', value: target, code: 'ERR_INVALID_URL_SCHEME'
          }
        }
      }
      return { status: 'target', value }
    }
    if (target === null) return { status: 'blocked' }
    if (Array.isArray(target)) {
      let invalid = null
      for (const entry of target) {
        const r = resolveTarget(entry, capture, kind, conditions)
        if (r.status === 'target') return r
        if (r.status === 'invalid') invalid ??= r
      }
      return invalid ?? { status: 'none' }
    }
    if (target != null && typeof target === 'object') {
      for (const [cond, value] of Object.entries(target)) {
        if (!conditions.has(cond)) continue
        const r = resolveTarget(value, capture, kind, conditions)
        if (r.status !== 'none') return r
      }
      return { status: 'none' }
    }
    return { status: 'invalid', value: target }
  }

  // サブパスマップ（exports / imports 共通）から最良のキーを選ぶ。
  // 完全一致が最優先。パターンは prefix が最も長いもの、同長なら
  // キー全体が長いもの（Node の PATTERN_KEY_COMPARE 相当）。
  function matchSubpathMap(map, subpath) {
    if (Object.hasOwn(map, subpath) && !subpath.includes('*')) {
      return { key: subpath, capture: null }
    }
    const patterns = []
    for (const key of Object.keys(map)) {
      const star = key.indexOf('*')
      if (star === -1) continue
      const prefix = key.slice(0, star)
      const suffix = key.slice(star + 1)
      if (subpath.length <= prefix.length + suffix.length) continue
      if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue
      patterns.push({
        key,
        capture: subpath.slice(prefix.length, subpath.length - suffix.length),
        prefixLength: prefix.length
      })
    }
    patterns.sort((a, b) =>
      b.prefixLength - a.prefixLength || b.key.length - a.key.length)
    return patterns[0] ?? null
  }

  function checkCapture(match, subpath, dir, kind) {
    if (match.capture != null && match.capture.split('/').includes('..')) {
      throw packageError('ERR_INVALID_MODULE_SPECIFIER',
        `Invalid module "${subpath}" request is not a valid match in ` +
        `pattern "${match.key}" for the "${kind}" resolution of ` +
        `${dir}/package.json`)
    }
  }

  function notExported(subpath, dir) {
    return packageError('ERR_PACKAGE_PATH_NOT_EXPORTED',
      subpath === '.'
        ? `No "exports" main defined in ${dir}/package.json`
        : `Package subpath '${subpath}' is not defined by "exports" ` +
          `in ${dir}/package.json`)
  }

  function invalidTarget(kind, value, dir) {
    return packageError('ERR_INVALID_PACKAGE_TARGET',
      `Invalid "${kind}" target ${JSON.stringify(value)} defined in ` +
      `the package config ${dir}/package.json`)
  }

  // exports フィールドからターゲット文字列（./ 相対）を得る。
  // 封鎖・未定義・無効は例外（上位へのフォールバックはしない）。
  function resolveExportsField(exp, subpath, dir, conditions) {
    let result
    if (typeof exp === 'string' || Array.isArray(exp)) {
      if (subpath !== '.') throw notExported(subpath, dir)
      result = resolveTarget(exp, null, 'exports', conditions)
    } else if (exp != null && typeof exp === 'object') {
      const keys = Object.keys(exp)
      const dotKeys = keys.filter((k) => k.startsWith('.'))
      if (dotKeys.length > 0) {
        if (dotKeys.length !== keys.length) {
          throw packageError('ERR_INVALID_PACKAGE_CONFIG',
            `Invalid package config ${dir}/package.json: "exports" ` +
            'cannot mix subpath keys and condition keys')
        }
        const match = matchSubpathMap(exp, subpath)
        if (match == null) throw notExported(subpath, dir)
        checkCapture(match, subpath, dir, 'exports')
        result = resolveTarget(exp[match.key], match.capture, 'exports', conditions)
      } else {
        if (subpath !== '.') throw notExported(subpath, dir)
        result = resolveTarget(exp, null, 'exports', conditions)
      }
    } else {
      throw packageError('ERR_INVALID_PACKAGE_CONFIG',
        `Invalid package config ${dir}/package.json: "exports" must be ` +
        'a string, array, or object')
    }
    if (result.status === 'target') return result.value
    if (result.status === 'invalid') {
      throw invalidTarget('exports', result.value, dir)
    }
    throw notExported(subpath, dir)
  }

  function notDefined(name, dir, parentDir) {
    return packageError('ERR_PACKAGE_IMPORT_NOT_DEFINED',
      `Package import specifier "${name}" is not defined` +
      (dir ? ` in package ${dir}/package.json` : '') +
      (parentDir ? ` imported from ${parentDir}` : ''))
  }

  // imports フィールドからターゲット文字列（./ 相対か bare）を得る。
  function resolveImportsField(imports, name, dir, parentDir, conditions) {
    if (imports == null || typeof imports !== 'object' ||
        Array.isArray(imports) || name === '#' || name.startsWith('#/')) {
      throw notDefined(name, dir, parentDir)
    }
    const map = {}
    for (const [key, value] of Object.entries(imports)) {
      if (key.startsWith('#') && key.length > 1 && !key.startsWith('#/')) {
        map[key] = value
      }
    }
    const match = matchSubpathMap(map, name)
    if (match == null) throw notDefined(name, dir, parentDir)
    checkCapture(match, name, dir, 'imports')
    const result = resolveTarget(map[match.key], match.capture, 'imports', conditions)
    if (result.status === 'target') return result.value
    if (result.status === 'invalid') {
      if (result.code != null) {
        throw packageError(result.code,
          `Invalid "imports" target ${JSON.stringify(result.value)} ` +
          `defined for '${name}' in the package config ${dir}/package.json`)
      }
      throw invalidTarget('imports', result.value, dir)
    }
    throw notDefined(name, dir, parentDir)
  }

  // 最寄りの package.json を持つディレクトリ（package scope）。
  function findPackageScope(parentDir) {
    let dir = canonicalOrSelf(parentDir)
    for (;;) {
      const pkg = readJson(`${dir === '/' ? '' : dir}/package.json`)
      if (pkg != null) return { dir, pkg }
      if (dir === '/') return null
      dir = path.dirname(dir)
    }
  }

  // ディレクトリ dir をパッケージとして解決。subpath は '.' または './x/y'。
  // exports がある場合は封鎖・ターゲット不存在も例外で確定させる。
  // exports が無く解決できない場合は null（上位 node_modules 探索を許す）。
  function resolvePackageDir(dir, subpath, seen = new Set(), conditions = conditionsFor('require')) {
    dir = canonicalOrSelf(dir)
    const seenKey = `${dir}\0${subpath}`
    if (seen.has(seenKey)) return null
    seen.add(seenKey)
    const pkg = readJson(`${dir === '/' ? '' : dir}/package.json`)
    if (pkg != null && 'exports' in pkg && pkg.exports != null) {
      const target = resolveExportsField(pkg.exports, subpath, dir, conditions)
      const resolved = resolveAsFileOrDir(joinRaw(dir, target), seen, conditions)
      if (resolved == null) throw moduleNotFound(joinRaw(dir, target), dir)
      return resolved
    }
    if (subpath === '.') {
      const main = typeof pkg?.main === 'string' ? pkg.main : 'index.js'
      return resolveAsFileOrDir(joinRaw(dir, main), seen, conditions) ??
        resolveAsFileOrDir(`${dir === '/' ? '' : dir}/index.js`, seen, conditions)
    }
    return resolveAsFileOrDir(joinRaw(dir, subpath), seen, conditions)
  }

  function resolveAsFileOrDir(p, seen = new Set(), conditions = conditionsFor('require')) {
    const base = absolutizeRaw(p).replace(/\/+$/, '') || '/'
    for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}.mjs`,
      `${base}.cjs`, `${base}.ts`, `${base}.tsx`, `${base}.mts`,
      `${base}.cts`, `${base}.jsx`, `${base}.node`]) {
      const canon = canonicalIfExists(candidate)
      if (canon != null && isFile(canon)) return canon
    }
    const canon = canonicalIfExists(base)
    if (canon != null && isDir(canon)) return resolvePackageDir(canon, '.', seen, conditions)
    return null
  }

  function parseBare(name) {
    const parts = name.split('/')
    if (name.startsWith('@')) {
      return {
        pkgName: parts.slice(0, 2).join('/'),
        subpath: parts.length > 2 ? './' + parts.slice(2).join('/') : '.'
      }
    }
    return {
      pkgName: parts[0],
      subpath: parts.length > 1 ? './' + parts.slice(1).join('/') : '.'
    }
  }

  function resolveBare(name, parentDir, conditions = conditionsFor('require')) {
    const { pkgName, subpath } = parseBare(name)
    // self-reference: 自パッケージ名 + exports があればそれを使う
    const scope = findPackageScope(parentDir)
    if (scope != null && scope.pkg.name === pkgName &&
        scope.pkg.exports != null) {
      return resolvePackageDir(scope.dir, subpath, new Set(), conditions)
    }
    let dir = canonicalOrSelf(parentDir)
    for (;;) {
      if (!dir.endsWith('/node_modules')) {
        const candidate =
          `${dir === '/' ? '' : dir}/node_modules/${pkgName}`
        if (subpath === '.') {
          // ファイル形式（foo.js 等）とディレクトリ形式の両方を見る。
          // exports 封鎖は resolvePackageDir が例外で確定させる。
          const resolved = resolveAsFileOrDir(candidate, new Set(), conditions)
          if (resolved != null) return resolved
        } else {
          const canon = canonicalIfExists(candidate)
          if (canon != null && isDir(canon)) {
            const resolved = resolvePackageDir(canon, subpath, new Set(), conditions)
            if (resolved != null) return resolved
          }
        }
      }
      if (dir === '/') return null
      dir = path.dirname(dir)
    }
  }

  function builtinResult(name) {
    const bare = name.replace(/^node:/, '')
    // 登録済み builtin（http 疑似実装等）を未対応表より優先する
    if (name in builtins) return { builtin: name }
    if (`node:${bare}` in builtins) return { builtin: `node:${bare}` }
    if (bare in builtins) return { builtin: bare }
    if (UNSUPPORTED_BUILTINS.has(bare)) throw unsupportedError(name)
    return null
  }

  function resolveImports(name, parentDir, conditions = conditionsFor('require')) {
    const scope = findPackageScope(parentDir)
    if (scope == null || scope.pkg.imports == null) {
      throw notDefined(name, scope?.dir, parentDir)
    }
    const target = resolveImportsField(
      scope.pkg.imports, name, scope.dir, parentDir, conditions)
    if (target.startsWith('./')) {
      const resolved = resolveAsFileOrDir(joinRaw(scope.dir, target), new Set(), conditions)
      if (resolved == null) throw moduleNotFound(name, parentDir)
      return { filename: resolved }
    }
    // bare specifier ターゲット（外部パッケージのみ。builtin 名は
    // resolveTarget で無効として弾いている）
    const resolved = resolveBare(target, scope.dir, conditions)
    if (resolved == null) throw moduleNotFound(name, parentDir)
    return { filename: resolved }
  }

  function resolve(name, parentDir, mode = 'require') {
    const conditions = conditionsFor(mode)
    if (name.startsWith('#')) return resolveImports(name, parentDir, conditions)
    const builtin = builtinResult(name)
    if (builtin != null) return builtin
    let resolved = null
    if (name.startsWith('./') || name.startsWith('../') ||
        name === '.' || name === '..') {
      resolved = resolveAsFileOrDir(joinRaw(parentDir, name), new Set(), conditions)
    } else if (name.startsWith('/')) {
      resolved = resolveAsFileOrDir(name, new Set(), conditions)
    } else {
      resolved = resolveBare(name, parentDir, conditions)
    }
    if (resolved == null) throw moduleNotFound(name, parentDir)
    return { filename: resolved }
  }

  function load(inputFilename) {
    // symlink 経由でも実パスでキャッシュする（Node の既定と同じ）
    const filename = canonicalOrSelf(inputFilename)
    const cached = cache.get(filename)
    if (cached) return cached.exports
    if (filename.endsWith('.node')) {
      const e = new Error(
        `ERR_NOT_SUPPORTED: ネイティブアドオン '${filename}' は読み込めない` +
        '（ブラウザでは .node バイナリを実行できない）')
      e.code = 'ERR_NOT_SUPPORTED'
      throw e
    }
    if (filename.endsWith('.mjs') || filename.endsWith('.mts')) {
      const e = new Error(
        `ERR_REQUIRE_ESM: '${filename}' は ES Module のため require できない`)
      e.code = 'ERR_REQUIRE_ESM'
      throw e
    }
    const mod = { exports: {}, filename, id: filename, loaded: false, children: [] }
    // 循環参照対策: 評価前にキャッシュへ入れる（Node と同じ意味論）
    cache.set(filename, mod)
    try {
      const source = decoder.decode(fsSync.readFile(filename))
      if (filename.endsWith('.json')) {
        mod.exports = JSON.parse(source)
      } else {
        // "type":"module" のパッケージ配下 .js は ESM として明示エラー
        let dir = path.dirname(filename)
        for (;;) {
          const pkg = readJson(`${dir === '/' ? '' : dir}/package.json`)
          if (pkg != null) {
            if (pkg.type === 'module') {
              const e = new Error(
                `ERR_REQUIRE_ESM: '${filename}' は "type":"module" 配下の ` +
                'ES Module のため require できない')
              e.code = 'ERR_REQUIRE_ESM'
              throw e
            }
            break
          }
          if (dir === '/') break
          dir = path.dirname(dir)
        }
        const dirname = path.dirname(filename)
        const localRequire = makeRequire(dirname)
        let jsSource = source
        if (isTypeScriptFile(filename)) {
          const transformed = cachedTransform(filename, source, 'cjs')
          if (transformed == null) {
            const e = new Error(
              `ERR_NOT_SUPPORTED: '${filename}' は事前変換されていない ` +
              'TypeScript のため同期 require できない' +
              '（実行中に生成された TS ファイルは未対応）')
            e.code = 'ERR_NOT_SUPPORTED'
            throw e
          }
          jsSource = transformed
        }
        const fn = new Function(
          'exports', 'require', 'module', '__filename', '__dirname',
          'process', 'console', 'Buffer', 'setTimeout', 'clearTimeout',
          'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
          'fetch', 'global',
          rewriteDynamicImport(
            jsSource.startsWith('#!')
              ? jsSource.replace(/^#![^\n]*/, '') : jsSource,
            filename))
        fn(mod.exports, localRequire, mod, filename, dirname,
          globals.process, globals.console, Buffer,
          globals.setTimeout, globals.clearTimeout,
          globals.setInterval, globals.clearInterval,
          globals.setImmediate, globals.clearImmediate,
          globals.fetch ?? globalThis.fetch, globalThis)
      }
      mod.loaded = true
      return mod.exports
    } catch (e) {
      cache.delete(filename)
      throw e
    }
  }

  function makeRequire(parentDir) {
    const require = (name) => {
      const r = resolve(String(name), parentDir)
      if (r.builtin) {
        onBuiltinAccess?.(r.builtin)
        return builtins[r.builtin]
      }
      return load(r.filename)
    }
    require.resolve = (name) => {
      const r = resolve(String(name), parentDir)
      return r.builtin ?? r.filename
    }
    require.cache = cache
    return require
  }

  return {
    makeRequire, cache, resolve, load,
    // 実在すれば realpath 済みパス、無ければ null（エントリ正規化用）
    canonicalize: (p) => canonicalIfExists(p)
  }
}

// ---------------------------------------------------------------------------
// child_process / worker_threads
//
// child_process 本体は node-child-process.js（spawn 委譲＋ホスト委譲＋
// nested Worker）。fork / worker_threads の nested Worker は親ゲストが
// FS プロキシになる（node.worker.js 参照）。spawnHost(spec) はその
// 起動を抽象化した注入点:
//   spec: {code, filename, argv, cwd, env, workerData, ipc, stdinData}
//   戻り値 handle: {pid, onStdout(cb), onStderr(cb), onExit(cb), onMessage(cb),
//                   postMessage(data), writeStdin(data), closeStdin(), kill()}
// 子の FS は親のセッションを共有する（ACL・ハンドル名前空間も共有）。
// ---------------------------------------------------------------------------

// Worker の threadId 採番（メインスレッドは 0、Worker は 1 から）。
// 子側へ spec.threadId で渡し、親の Worker.threadId と一致させる
let nextWorkerThreadId = 1

export function createWorkerThreads({ spawnHost, fsSync, getCwd, getEnv, trackActive, isMainThread, parentPort, workerData, threadId }) {
  const path = createPath(getCwd)
  // MessageChannel / MessagePort（Node worker_threads 互換サブセット）。
  // 同一プロセス内はキュー方式で receiveMessageOnPort の同期受信に
  // 応える。Worker へ transfer されたポートは実 MessageChannel へ
  // ブリッジし、相手側ポートとの送受信を中継する。
  class MessagePort extends EventEmitter {
    constructor() {
      super()
      this._peer = null
      this._queue = []
      this._closed = false
      this._nativeBridge = null // transfer 後に相手側を中継する実ポート
      this._drainScheduled = false
    }
    _deliver(value) {
      if (this._closed) return
      this._queue.push(value)
      this._scheduleDrain()
    }
    _scheduleDrain() {
      if (this._drainScheduled || this.listenerCount('message') === 0) return
      this._drainScheduled = true
      queueMicrotask(() => {
        this._drainScheduled = false
        while (!this._closed && this._queue.length > 0 &&
               this.listenerCount('message') > 0) {
          this.emit('message', this._queue.shift())
        }
      })
    }
    on(...args) {
      super.on(...args)
      if (args[0] === 'message') this._scheduleDrain()
      return this
    }
    postMessage(value, transferList) {
      if (this._closed) return
      if (this._nativeBridge != null) {
        this._nativeBridge.postMessage(value, transferList)
        return
      }
      this._peer?._deliver(value)
    }
    start() { this._scheduleDrain(); return this }
    close() {
      if (this._closed) return
      this._closed = true
      this._queue.length = 0
      try { this._nativeBridge?.close() } catch { /* 無視 */ }
      this._nativeBridge = null
      queueMicrotask(() => this.emit('close'))
    }
    ref() { return this }
    unref() { return this }
    hasRef() { return true }
  }
  class MessageChannel {
    constructor() {
      this.port1 = new MessagePort()
      this.port2 = new MessagePort()
      this.port1._peer = this.port2
      this.port2._peer = this.port1
    }
  }
  const receiveMessageOnPort = (port) => {
    if (port == null || !Array.isArray(port._queue) ||
        port._queue.length === 0) return undefined
    return { message: port._queue.shift() }
  }
  // transferList 中の MessagePort を実ポートへ置換した値と転送リストを返す
  const prepareTransfer = (value, transferList) => {
    if (!Array.isArray(transferList) || transferList.length === 0) {
      return { value, transfer: undefined }
    }
    const replacements = new Map()
    const transfer = []
    for (const item of transferList) {
      if (item instanceof MessagePort) {
        const native = new globalThis.MessageChannel()
        const peer = item._peer
        if (peer != null) {
          peer._nativeBridge = native.port2
          native.port2.addEventListener('message',
            (e) => peer._deliver(e.data))
          native.port2.start?.()
        }
        item._closed = true // 転送後は元のポートは使えない（Node 互換）
        replacements.set(item, native.port1)
        transfer.push(native.port1)
      } else {
        transfer.push(item)
      }
    }
    if (replacements.size === 0) return { value, transfer }
    const seen = new Map()
    const substitute = (v) => {
      if (replacements.has(v)) return replacements.get(v)
      if (v == null || typeof v !== 'object') return v
      if (seen.has(v)) return seen.get(v)
      if (Array.isArray(v)) {
        const out = []
        seen.set(v, out)
        for (const el of v) out.push(substitute(el))
        return out
      }
      if (v instanceof ArrayBuffer || ArrayBuffer.isView(v) ||
          (typeof globalThis.MessagePort === 'function' &&
           v instanceof globalThis.MessagePort)) return v
      const out = {}
      seen.set(v, out)
      for (const [k, el] of Object.entries(v)) out[k] = substitute(el)
      return out
    }
    return { value: substitute(value), transfer }
  }
  // 子から transfer されて届いた実 MessagePort に on/once/off を補う
  const wrapNativePorts = (value, seen = new Set()) => {
    if (value == null || typeof value !== 'object' || seen.has(value)) {
      return value
    }
    if (typeof globalThis.MessagePort === 'function' &&
        value instanceof globalThis.MessagePort) {
      if (typeof value.on !== 'function') {
        const listeners = new Map()
        value.on = (type, fn) => {
          const wrapped = (e) => fn(e.data)
          listeners.set(fn, wrapped)
          value.addEventListener(type, wrapped)
          value.start?.()
          return value
        }
        value.once = (type, fn) => {
          const wrapped = (e) => {
            value.removeEventListener(type, wrapped)
            fn(e.data)
          }
          value.addEventListener(type, wrapped)
          value.start?.()
          return value
        }
        value.off = (type, fn) => {
          const wrapped = listeners.get(fn)
          if (wrapped != null) value.removeEventListener(type, wrapped)
          return value
        }
        value.ref ??= () => value
        value.unref ??= () => value
      }
      return value
    }
    seen.add(value)
    if (Array.isArray(value)) {
      for (const el of value) wrapNativePorts(el, seen)
    } else if (!(value instanceof ArrayBuffer) &&
               !ArrayBuffer.isView(value) &&
               !(value instanceof MessagePort)) {
      for (const el of Object.values(value)) wrapNativePorts(el, seen)
    }
    return value
  }
  class Worker extends EventEmitter {
    constructor(filename, options = {}) {
      super()
      this.threadId = nextWorkerThreadId++
      this._handle = null
      this._exited = false
      this._exitCode = null
      this._errorEmitted = false
      this._refed = true
      this._done = trackActive?.() ?? null
      this._terminateResolve = null
      const releaseDone = () => {
        this._done?.()
        this._done = null
      }
      this._releaseDone = releaseDone
      // 起動失敗（ファイル不在・spawnHost 無し等）は Node と同じく
      // 同期 throw ではなく 'error' → 'exit'(1) で通知する
      const fail = (e) => {
        const err = e instanceof Error ? e : new Error(String(e))
        if (!options.eval && err.code === 'ENOENT') {
          err.code = 'MODULE_NOT_FOUND'
        }
        queueMicrotask(() => {
          try {
            this._emitError(err)
            this._emitExit(1)
          } finally {
            releaseDone()
          }
        })
      }
      let code, resolved
      try {
        if (options.eval) {
          code = String(filename)
          resolved = `${getCwd()}/[worker-eval]`
        } else {
          resolved = path.resolve(getCwd(), String(filename))
          code = decoder.decode(fsSync.readFile(resolved))
        }
        if (spawnHost == null) {
          throw unsupportedError('worker_threads')
        }
        this._handle = spawnHost({
          code, filename: resolved, argv: options.argv ?? [],
          cwd: getCwd(), env: options.env ?? getEnv(),
          workerData: options.workerData, ipc: true, workerThread: true,
          threadId: this.threadId
        })
      } catch (e) {
        fail(e)
        return
      }
      this._handle.onMessage?.((data) =>
        this.emit('message', wrapNativePorts(data)))
      this._handle.onStdout((data) => this.emit('stdout-data', data))
      this._handle.onStderr((data) => this.emit('stderr-data', data))
      // 子の未捕捉例外（spawnHost が onError で中継する）
      this._handle.onError?.((e) => this._emitError(e))
      this._handle.onExit((code) => {
        // 'exit' リスナー実行後に延命を解放する（解放が先だと
        // プロセス終了判定でリスナーが走らない事態を避ける）
        try {
          this._emitExit(code)
        } finally {
          releaseDone()
        }
      })
      queueMicrotask(() => {
        if (!this._exited) this.emit('online')
      })
    }
    _emitError(e) {
      if (this._errorEmitted || this._exited) return
      this._errorEmitted = true
      let err
      if (e instanceof Error) {
        err = e
      } else if (e != null && typeof e === 'object') {
        err = new Error(e.message ?? String(e))
        if (e.name != null) err.name = e.name
        if (e.code != null) err.code = e.code
        if (e.stack != null) err.stack = e.stack
      } else {
        err = new Error(String(e))
      }
      this.emit('error', err)
    }
    _emitExit(code) {
      if (this._exited) return
      this._exited = true
      this._exitCode = code
      this.emit('exit', code)
      this._terminateResolve?.(code)
      this._terminateResolve = null
    }
    postMessage(data, transferList) {
      if (this._handle == null || this._exited) return
      const prepared = prepareTransfer(data, transferList)
      this._handle.postMessage(prepared.value, prepared.transfer)
    }
    terminate() {
      if (this._exited) return Promise.resolve(this._exitCode ?? 1)
      if (this._handle == null) return Promise.resolve(1)
      const promise = new Promise((resolve) => {
        this._terminateResolve = resolve
      })
      this._handle.kill()
      // kill で同期に exit しなかった場合も待ち続けない
      if (!this._exited) {
        queueMicrotask(() => {
          if (!this._exited) this._emitExit(1)
          this._releaseDone()
        })
      }
      return promise
    }
    ref() {
      if (!this._refed && !this._exited) {
        this._refed = true
        this._done = trackActive?.() ?? null
      }
      return this
    }
    unref() {
      if (this._refed) {
        this._refed = false
        this._releaseDone()
      }
      return this
    }
  }
  return {
    Worker,
    MessageChannel,
    MessagePort,
    receiveMessageOnPort,
    isMainThread: isMainThread ?? true,
    parentPort: parentPort ?? null,
    workerData: workerData ?? null,
    // メインは 0。Worker 側は親が採番した spec.threadId を引き継ぐ
    // （渡されない旧経路では非メインを 1 とみなす）
    threadId: threadId ?? ((isMainThread ?? true) ? 0 : 1)
  }
}


// ---------------------------------------------------------------------------
// util.inspect / format（サブセット、legacy node.worker から移植）
// ---------------------------------------------------------------------------

export function inspectValue(value, depth = 0, seen = new Set()) {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') {
    return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') {
    return `[Function${value.name ? `: ${value.name}` : ' (anonymous)'}]`
  }
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  if (value instanceof Date) return value.toISOString()
  if (value instanceof RegExp) return value.toString()
  if (Buffer.isBuffer(value)) {
    const hex = [...value.subarray(0, 50)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
    return `<Buffer ${hex}${value.length > 50 ? ' ...' : ''}>`
  }
  if (value instanceof Uint8Array) {
    return `Uint8Array(${value.length}) [ ${[...value.subarray(0, 20)].join(', ')}${value.length > 20 ? ', ...' : ''} ]`
  }
  if (value instanceof Promise) return 'Promise { <pending> }'
  if (value instanceof Map) {
    const entries = [...value.entries()].slice(0, 20)
      .map(([k, v]) => `${inspectValue(k, depth + 1, seen)} => ${inspectValue(v, depth + 1, seen)}`)
    return `Map(${value.size}) { ${entries.join(', ')} }`
  }
  if (value instanceof Set) {
    const entries = [...value.values()].slice(0, 20)
      .map((v) => inspectValue(v, depth + 1, seen))
    return `Set(${value.size}) { ${entries.join(', ')} }`
  }
  if (seen.has(value)) return '[Circular]'
  if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return '[]'
      const items = value.slice(0, 100)
        .map((v) => inspectValue(v, depth + 1, seen))
      return `[ ${items.join(', ')}${value.length > 100 ? ', ...' : ''} ]`
    }
    const keys = Object.keys(value)
    if (keys.length === 0) return '{}'
    const items = keys.slice(0, 100).map((key) => {
      const label = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
        ? key : inspectValue(key, depth + 1, seen)
      let rendered
      try {
        rendered = inspectValue(value[key], depth + 1, seen)
      } catch {
        rendered = '[Getter]'
      }
      return `${label}: ${rendered}`
    })
    const ctor = value.constructor?.name
    const prefix = ctor != null && ctor !== 'Object' ? `${ctor} ` : ''
    return `${prefix}{ ${items.join(', ')}${keys.length > 100 ? ', ...' : ''} }`
  } finally {
    seen.delete(value)
  }
}

export function formatValue(...args) {
  if (args.length === 0) return ''
  const [first, ...rest] = args
  if (typeof first !== 'string') {
    return args.map((a) => typeof a === 'string' ? a : inspectValue(a))
      .join(' ')
  }
  let index = 0
  const formatted = first.replace(/%[%sdifjoO]/g, (spec) => {
    if (spec === '%%') return '%'
    if (index >= rest.length) return spec
    const value = rest[index++]
    switch (spec) {
      case '%s': return typeof value === 'object' && value !== null
        ? inspectValue(value) : String(value)
      case '%d': return String(Number(value))
      case '%i': return String(parseInt(value, 10))
      case '%f': return String(parseFloat(value))
      case '%j':
        try { return JSON.stringify(value) ?? 'undefined' } catch {
          return '[Circular]'
        }
      default: return inspectValue(value)
    }
  })
  const extra = rest.slice(index)
    .map((a) => typeof a === 'string' ? a : inspectValue(a))
  return extra.length > 0 ? `${formatted} ${extra.join(' ')}` : formatted
}

// ---------------------------------------------------------------------------
// net / dgram（SAB localhost ソケット中核 src/avfs/net/sockets.js への接続）
//
// 中核は同期 API（制御は SAB 同期 RPC、データ面はリング直接読み書き）
// だが、Node API は非ブロッキングでなければならないため、ここでは
// ブロッキング系（accept / read / recv / write の全量待ち）を一切使わず、
// accept({nohang:true}) / readAvailable / writeAvailable / recvAvailable
// を setInterval ポーリング（stdin ポーリングと同じ 5ms）で回す。
// 書き込みがリング満杯で入り切らない分はキューに積み、空いたら流して
// 'drain' を出す。アドレスは中核の制約どおり 127.0.0.1 / localhost /
// 0.0.0.0 のみで、それ以外は中核の EADDRNOTAVAIL がそのまま伝わる。
// サーバ / 接続ソケット / bind 済み dgram は trackActive でプロセスを
// 延命し、close で解放する（ref / unref もこの追跡の付け外しで表す）。
// ---------------------------------------------------------------------------

const NET_POLL_MS = 5
const NET_WRITE_HIGH_WATER_MARK = 16 * 1024
const NET_READ_BUFFER_CAP = 256 * 1024

function netModuleError(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

function stringToBytes(str, encoding) {
  if (encoding === 'hex') {
    const clean = str.replace(/[^0-9a-fA-F]/g, '')
    const out = new Uint8Array(Math.floor(clean.length / 2))
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    }
    return out
  }
  if (encoding === 'base64') {
    const bin = atob(str)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  }
  if (encoding === 'latin1' || encoding === 'binary') {
    const out = new Uint8Array(str.length)
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff
    return out
  }
  return encoder.encode(str)
}

function dataToBytes(data, encoding) {
  if (typeof data === 'string') return stringToBytes(data, encoding)
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  throw new TypeError('data must be string or Uint8Array')
}

// port 引数の正規化。数値文字列は数値化し、Unix ソケットパス等は明示エラー。
function normalizePort(port) {
  if (typeof port === 'string' && /^\d+$/.test(port)) return Number(port)
  if (typeof port === 'string') {
    throw netModuleError('ERR_NOT_SUPPORTED',
      `Unix ドメインソケットは未対応: ${port}`)
  }
  return port
}

// connect(port[, host][, cb]) / connect(options[, cb]) の解析
function parseConnectArgs(args) {
  let port, host, cb, options = {}
  if (args[0] != null && typeof args[0] === 'object') {
    options = args[0]
    port = options.port
    host = options.host ?? options.address
    cb = typeof args[1] === 'function' ? args[1] : options.onConnect
  } else {
    port = args[0]
    for (const arg of args.slice(1)) {
      if (typeof arg === 'string') host = arg
      else if (typeof arg === 'function') cb = arg
      else if (arg != null && typeof arg === 'object') options = arg
    }
  }
  return { port: normalizePort(port), host, cb, options }
}

// listen([port][, host][, backlog][, cb]) / listen(options[, cb]) の解析
function parseListenArgs(args) {
  let port = 0, host, backlog, cb
  for (const arg of args) {
    if (arg == null) continue
    if (typeof arg === 'function') cb = arg
    else if (typeof arg === 'object') {
      port = arg.port ?? port
      host = arg.host ?? arg.address ?? host
      backlog = arg.backlog ?? backlog
    } else if (typeof arg === 'string' && !/^\d+$/.test(arg)) host = arg
    else if (port === 0 && backlog == null && host == null) port = arg
    else backlog = arg
  }
  return { port: normalizePort(port), host, backlog, cb }
}

// ref / unref と trackActive の付け外し（各ソケットクラス共通の断片）。
// _handleActive() が「延命すべきハンドルが開いているか」を返す前提。
const refUnrefMixin = {
  _acquireTrack() {
    if (this._wantRef && this._trackDone == null) {
      this._trackDone = this._trackActive()
    }
  },
  _releaseTrack() {
    if (this._trackDone != null) {
      const done = this._trackDone
      this._trackDone = null
      done()
    }
  },
  ref() {
    this._wantRef = true
    this._timer?.ref?.()
    if (this._handleActive()) this._acquireTrack()
    return this
  },
  unref() {
    this._wantRef = false
    this._timer?.unref?.()
    this._releaseTrack()
    return this
  }
}

export function createNetModule({ netClient, trackActive = () => () => {} }) {
  class Socket extends EventEmitter {
    constructor(options = {}) {
      super()
      if (typeof options === 'function') options = {}
      this._netClient = netClient
      this._trackActive = trackActive
      this._wantRef = true
      this._trackDone = null
      this._core = options._core ?? null // accept 済みソケット用
      this._allowHalfOpen = options.allowHalfOpen ?? false
      this._timer = null
      this.timeout = 0
      this._timeoutTimer = null
      this._writeQueue = [] // {bytes, offset, cb}
      this._queuedBytes = 0
      this._needDrain = false
      this._readBuffer = [] // 'data' リスナー未登録時に溜める分
      this._readBufferedBytes = 0
      this._pendingEnd = false
      this._encoding = null
      this._textDecoder = null
      this._paused = false
      this._flowing = false
      this._connecting = false
      this._connected = false
      this._readableEnded = false
      this._writeEnded = false
      this._shutdownDone = false
      this._endCb = null
      this._closeEmitted = false
      this.destroyed = false
      this.readable = true
      this.writable = true
      this.pending = true
      this.connecting = false
      this.bytesRead = 0
      this.bytesWritten = 0
      this.remoteAddress = undefined
      this.remotePort = undefined
      this.remoteFamily = 'IPv4'
      this.localAddress = undefined
      this.localPort = undefined
      this.localFamily = 'IPv4'
      if (this._core != null) {
        // accept 済み: 接続確立状態で開始する
        this._connected = true
        this.pending = false
        this._syncAddresses()
        this._acquireTrack()
        this._startPoll()
      }
    }

    _handleActive() {
      return !this.destroyed && (this._connected || this._connecting)
    }

    _syncAddresses() {
      this.localPort = this._core.localPort ?? undefined
      this.remotePort = this._core.remotePort ?? undefined
      this.localAddress = '127.0.0.1'
      this.remoteAddress = '127.0.0.1'
    }

    get writableLength() { return this._queuedBytes }
    get bufferSize() { return this._queuedBytes }

    address() {
      if (this.localPort == null) return {}
      return { port: this.localPort, family: 'IPv4', address: '127.0.0.1' }
    }

    connect(...args) {
      if (this.destroyed || this._connected || this._connecting) {
        throw netModuleError('ERR_SOCKET_CLOSED', 'socket is already connected or closed')
      }
      const { port, host, cb, options } = parseConnectArgs(args)
      if (options.allowHalfOpen != null) {
        this._allowHalfOpen = options.allowHalfOpen
      }
      if (options.timeout != null) this.setTimeout(options.timeout)
      if (cb != null) this.once('connect', cb)
      this._connecting = true
      this.connecting = true
      this._acquireTrack()
      let core
      try {
        core = this._netClient.tcpSocket()
        core.connect(port, host ?? '127.0.0.1')
      } catch (e) {
        // ECONNREFUSED 等は Node と同じく非同期に 'error' で通知する
        // （呼び出し直後に付けたリスナーに届くようにする）。
        if (core != null && !core.closed) {
          try { core.close() } catch { /* 無視 */ }
        }
        queueMicrotask(() => this.destroy(e))
        return this
      }
      this._core = core
      this._connecting = false
      this.connecting = false
      this._connected = true
      this.pending = false
      this._syncAddresses()
      this._startPoll()
      this._noteActivity()
      this._flushWrites()
      queueMicrotask(() => {
        if (!this.destroyed) this.emit('connect')
      })
      return this
    }

    write(data, encoding, cb) {
      if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
      if (this.destroyed || this._writeEnded) {
        const e = netModuleError(
          this.destroyed ? 'ERR_SOCKET_CLOSED' : 'ERR_STREAM_WRITE_AFTER_END',
          this.destroyed ? 'socket is closed' : 'write after end')
        if (cb != null) queueMicrotask(() => cb(e))
        else queueMicrotask(() => { if (!this._closeEmitted) this.emit('error', e) })
        return false
      }
      const bytes = dataToBytes(data, encoding)
      if (bytes.length === 0) {
        if (cb != null) queueMicrotask(() => cb())
        return true
      }
      this._writeQueue.push({ bytes, offset: 0, cb })
      this._queuedBytes += bytes.length
      this._noteActivity()
      this._flushWrites()
      const ok = this._queuedBytes < NET_WRITE_HIGH_WATER_MARK
      if (!ok) this._needDrain = true
      return ok
    }

    end(data, encoding, cb) {
      if (typeof data === 'function') { cb = data; data = undefined }
      if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
      if (this.destroyed || this._writeEnded) {
        if (cb != null) queueMicrotask(() => cb())
        return this
      }
      if (data != null) this.write(data, encoding)
      this._writeEnded = true
      this.writable = false
      if (cb != null) this._endCb = cb
      this._flushWrites()
      return this
    }

    destroy(error) {
      if (this._closeEmitted) return this
      this.destroyed = true
      this.readable = false
      this.writable = false
      this._connecting = false
      this.connecting = false
      this._stopPoll()
      this._clearIdleTimeout()
      if (this._core != null) {
        try { this._core.close() } catch { /* 無視 */ }
        this._core = null
      }
      // 滞留中の書き込みコールバックへエラーを渡す
      const pending = this._writeQueue.splice(0)
      this._queuedBytes = 0
      for (const item of pending) {
        if (item.cb != null) {
          queueMicrotask(() => item.cb(error ??
            netModuleError('ERR_SOCKET_CLOSED', 'socket is closed')))
        }
      }
      if (this._endCb != null) {
        const endCb = this._endCb
        this._endCb = null
        queueMicrotask(() => endCb(error))
      }
      this._closeEmitted = true
      // close 通知を出してから延命を解放する（解放でプロセス終了判定が
      // 先に走り、'close' リスナーが実行されない事態を避ける）。
      if (error != null) this.emit('error', error)
      this.emit('close', error != null)
      this._releaseTrack()
      return this
    }

    setEncoding(encoding) {
      this._encoding = encoding
      this._textDecoder = encoding ? new TextDecoder() : null
      return this
    }

    pause() { this._paused = true; return this }
    resume() {
      this._paused = false
      this._flowing = true
      if (this._connected && !this.destroyed) {
        queueMicrotask(() => this._poll())
      }
      return this
    }

    // 実ソケットには無い概念なので no-op（呼び出し互換のためだけに置く）
    setNoDelay() { return this }
    setKeepAlive() { return this }

    // アイドルタイムアウト。timeout ms の間 送受信が無ければ
    // 'timeout' を出す（Node 同様、ソケットは自動では閉じない）。
    // 0 で無効化。送受信のたびに計測し直す
    setTimeout(timeout, cb) {
      if (typeof timeout === 'function') { cb = timeout; timeout = 0 }
      this.timeout = typeof timeout === 'number' && timeout > 0
        ? timeout : 0
      if (cb != null) this.once('timeout', cb)
      this._armIdleTimeout()
      return this
    }

    _armIdleTimeout() {
      if (this._timeoutTimer != null) {
        nativeClearTimeout(this._timeoutTimer)
        this._timeoutTimer = null
      }
      if (this.timeout <= 0 || this.destroyed ||
          (!this._connected && !this._connecting)) return
      this._timeoutTimer = nativeSetTimeout(() => {
        this._timeoutTimer = null
        if (!this.destroyed) this.emit('timeout')
      }, this.timeout)
      this._timeoutTimer.unref?.()
    }

    _noteActivity() {
      if (this.timeout > 0) this._armIdleTimeout()
    }

    _clearIdleTimeout() {
      if (this._timeoutTimer != null) {
        nativeClearTimeout(this._timeoutTimer)
        this._timeoutTimer = null
      }
    }

    pipe(dest) {
      this.on('data', (chunk) => { dest.write(chunk) })
      this.on('end', () => dest.end())
      return dest
    }

    _startPoll() {
      if (this._timer == null) {
        this._timer = setInterval(() => this._poll(), NET_POLL_MS)
        if (!this._wantRef) this._timer.unref?.()
      }
    }

    _stopPoll() {
      if (this._timer != null) {
        clearInterval(this._timer)
        this._timer = null
      }
    }

    _poll() {
      if (this.destroyed || !this._connected) return
      this._readPhase()
      if (!this.destroyed) this._flushWrites()
    }

    _canEmitData() {
      return !this._paused &&
        (this._flowing || this.listenerCount('data') > 0)
    }

    _emitChunk(chunk) {
      this._noteActivity()
      if (this._encoding) {
        const text = this._textDecoder.decode(chunk, { stream: true })
        if (text.length > 0) this.emit('data', text)
      } else {
        this.emit('data', Buffer.from(chunk))
      }
    }

    _readPhase() {
      if (this._readableEnded || this._paused) return
      // リスナー未登録時に溜めた分を先に流す
      while (this._readBuffer.length > 0 && this._canEmitData()) {
        const chunk = this._readBuffer.shift()
        this._readBufferedBytes -= chunk.length
        this._emitChunk(chunk)
        if (this.destroyed || this._paused) return
      }
      if (this._readBuffer.length === 0 && this._pendingEnd) {
        this._pendingEnd = false
        this._emitEnd()
        return
      }
      for (;;) {
        if (!this._canEmitData() &&
            this._readBufferedBytes >= NET_READ_BUFFER_CAP) {
          break // リングに残してフロー制御に任せる
        }
        const chunk = this._core.readAvailable(65536)
        if (chunk.length === 0) break
        this.bytesRead += chunk.length
        if (this._canEmitData()) this._emitChunk(chunk)
        else {
          this._noteActivity()
          this._readBuffer.push(chunk)
          this._readBufferedBytes += chunk.length
        }
        if (this.destroyed || this._paused) return
      }
      if (!this._readableEnded && this._core.eof) {
        this._readableEnded = true
        this.readable = false
        if (this._readBuffer.length === 0) this._emitEnd()
        else this._pendingEnd = true
      }
    }

    _emitEnd() {
      if (this._encoding && this._textDecoder != null) {
        const rest = this._textDecoder.decode()
        if (rest.length > 0 && this._canEmitData()) this.emit('data', rest)
      }
      this.emit('end')
      if (this.destroyed) return
      // allowHalfOpen=false: 読み終わったら書き込み側も閉じる。
      // 'end' ハンドラ内での write / end はこの前に済んでいる。
      if (!this._allowHalfOpen && !this._writeEnded) this.end()
      else this._checkClose()
    }

    _flushWrites() {
      if (!this._connected || this.destroyed) return
      const completed = []
      while (this._writeQueue.length > 0) {
        const head = this._writeQueue[0]
        let written
        try {
          written = this._core.writeAvailable(
            head.bytes.subarray(head.offset))
        } catch (e) {
          for (const cb of completed) queueMicrotask(cb)
          this.destroy(e) // EPIPE 等
          return
        }
        if (written === 0) break // リング満杯。次のポーリングで再試行
        head.offset += written
        this.bytesWritten += written
        this._queuedBytes -= written
        if (head.offset >= head.bytes.length) {
          this._writeQueue.shift()
          if (head.cb != null) completed.push(head.cb)
        }
      }
      for (const cb of completed) queueMicrotask(cb)
      if (this._writeQueue.length > 0) return
      if (this._needDrain) {
        this._needDrain = false
        this.emit('drain')
        if (this.destroyed) return
      }
      if (this._writeEnded && !this._shutdownDone) {
        this._shutdownDone = true
        try { this._core.shutdownWrite() } catch { /* 無視 */ }
        this.emit('finish')
        if (this._endCb != null) {
          const endCb = this._endCb
          this._endCb = null
          queueMicrotask(() => endCb())
        }
      }
      this._checkClose()
    }

    _checkClose() {
      if (this.destroyed || this._closeEmitted) return
      if (this._readableEnded && this._writeEnded &&
          this._writeQueue.length === 0 && this._shutdownDone) {
        this.destroyed = true
        this.readable = false
        this.writable = false
        this._stopPoll()
        this._clearIdleTimeout()
        if (this._core != null) {
          try { this._core.close() } catch { /* 無視 */ }
          this._core = null
        }
        this._closeEmitted = true
        this.emit('close', false)
        this._releaseTrack()
      }
    }
  }
  Object.assign(Socket.prototype, refUnrefMixin)

  class Server extends EventEmitter {
    constructor(options, connectionListener) {
      super()
      if (typeof options === 'function') {
        connectionListener = options
        options = {}
      }
      options ??= {}
      this._netClient = netClient
      this._trackActive = trackActive
      this._wantRef = true
      this._trackDone = null
      this._core = null
      this._timer = null
      this._connections = new Set()
      this._closeCb = null
      this._closePending = false // close() 済みで 'close' 通知待ち
      this._allowHalfOpen = options.allowHalfOpen ?? false
      this._pauseOnConnect = options.pauseOnConnect ?? false
      this.listening = false
      this.maxConnections = 0
      if (connectionListener != null) this.on('connection', connectionListener)
    }

    _handleActive() { return this.listening }

    listen(...args) {
      if (this.listening || this._core != null) {
        throw netModuleError('ERR_SERVER_ALREADY_LISTEN',
          'server is already listening')
      }
      const { port, host, backlog, cb } = parseListenArgs(args)
      let core
      try {
        core = this._netClient.tcpSocket()
        core.listen(port, { address: host, backlog })
      } catch (e) {
        // EADDRINUSE 等は Node と同じく非同期に 'error' で通知する
        if (core != null && !core.closed) {
          try { core.close() } catch { /* 無視 */ }
        }
        queueMicrotask(() => this.emit('error', e))
        return this
      }
      this._core = core
      this.listening = true
      this._closeCb = null
      this._closePending = false
      this._acquireTrack()
      this._timer = setInterval(() => this._acceptPhase(), NET_POLL_MS)
      if (!this._wantRef) this._timer.unref?.()
      queueMicrotask(() => {
        if (!this.listening) return
        this.emit('listening')
        cb?.()
      })
      return this
    }

    _acceptPhase() {
      if (!this.listening || this._core == null) return
      for (;;) {
        let accepted
        try {
          accepted = this._core.accept({ nohang: true })
        } catch (e) {
          // スロット枯渇（EMFILE）は接続が閉じれば解消するので、
          // エラーにせず次のポーリングで再試行する。
          if (e.code === 'EMFILE') return
          this.emit('error', e)
          return
        }
        if (accepted == null) return
        const socket = new Socket({
          _core: accepted,
          allowHalfOpen: this._allowHalfOpen
        })
        this._connections.add(socket)
        socket.once('close', () => {
          this._connections.delete(socket)
          this._checkCloseCb()
        })
        if (this._pauseOnConnect) socket.pause()
        this.emit('connection', socket)
        if (!this.listening) return
      }
    }

    address() {
      if (this._core == null) return null
      return {
        port: this._core.localPort, family: 'IPv4', address: '127.0.0.1'
      }
    }

    getConnections(cb) {
      queueMicrotask(() => cb(null, this._connections.size))
      return this
    }

    close(cb) {
      if (!this.listening || this._core == null) {
        if (cb != null) {
          const e = netModuleError('ERR_SERVER_NOT_RUNNING',
            'server is not running')
          queueMicrotask(() => cb(e))
        }
        return this
      }
      this.listening = false
      if (this._timer != null) {
        clearInterval(this._timer)
        this._timer = null
      }
      try { this._core.close() } catch { /* 無視 */ }
      this._core = null
      this._closeCb = cb ?? null
      this._closePending = true
      // 接続が残っていれば、その終了を待ってから close 通知する（Node 同様）。
      // 通知のキューイングを延命解放より先に行う（Socket.destroy と同じ理由）。
      this._checkCloseCb()
      this._releaseTrack()
      return this
    }

    _checkCloseCb() {
      if (this.listening || this._core != null) return
      if (this._connections.size > 0) return
      if (this._closeCb === null && !this._closePending) return
      const cb = this._closeCb
      this._closeCb = null
      this._closePending = false
      queueMicrotask(() => {
        this.emit('close')
        cb?.()
      })
    }
  }
  Object.assign(Server.prototype, refUnrefMixin)

  const createServer = (options, connectionListener) =>
    new Server(options, connectionListener)
  const connect = (...args) => new Socket().connect(...args)

  class SocketAddress {
    constructor(options = {}) {
      this.address = options.address ?? '127.0.0.1'
      this.port = options.port ?? 0
      this.family = options.family ?? (isIPv6(this.address) ? 'ipv6' : 'ipv4')
      this.flowlabel = options.flowlabel ?? 0
    }
  }
  class BlockList {
    #addresses = new Set()
    #ranges = []
    #subnets = []
    addAddress(address, type) { this.#addresses.add(String(address)) }
    addRange(start, end, type) { this.#ranges.push([String(start), String(end)]) }
    addSubnet(network, prefix, type) { this.#subnets.push([String(network), prefix]) }
    check(address, type) {
      const addr = String(address)
      if (this.#addresses.has(addr)) return true
      const toNum = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0)
      if (isIPv4(addr)) {
        const n = toNum(addr)
        for (const [start, end] of this.#ranges) {
          if (isIPv4(start) && isIPv4(end) && n >= toNum(start) && n <= toNum(end)) return true
        }
        for (const [network, prefix] of this.#subnets) {
          if (!isIPv4(network)) continue
          const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
          if ((n & mask) === (toNum(network) & mask)) return true
        }
      }
      return false
    }
    get rules() {
      return [
        ...[...this.#addresses].map((a) => `Address: ${a}`),
        ...this.#ranges.map(([a, b]) => `Range: ${a}-${b}`),
        ...this.#subnets.map(([a, p]) => `Subnet: ${a}/${p}`)
      ]
    }
  }
  return {
    createServer,
    connect,
    createConnection: connect,
    Socket,
    Server,
    isIP,
    isIPv4,
    isIPv6,
    BlockList,
    SocketAddress,
    getDefaultAutoSelectFamily: () => false,
    setDefaultAutoSelectFamily: () => {},
    getDefaultAutoSelectFamilyAttemptTimeout: () => 250,
    setDefaultAutoSelectFamilyAttemptTimeout: () => {}
  }
}

export function createDgramModule({ netClient, trackActive = () => () => {} }) {
  class Socket extends EventEmitter {
    constructor(options, cb) {
      super()
      if (typeof options === 'string') options = { type: options }
      options ??= {}
      const type = options.type ?? 'udp4'
      if (type !== 'udp4') {
        throw netModuleError('ERR_NOT_SUPPORTED',
          `dgram type '${type}' は未対応（udp4 のみ）`)
      }
      this._netClient = netClient
      this._trackActive = trackActive
      this._wantRef = true
      this._trackDone = null
      this._core = null
      this._timer = null
      this._bound = false
      this._closed = false
      this._connected = null // connect() 済み宛先 {port, address}
      this._sendQueue = [] // {bytes, port, address, cb}
      this._recvBufferSize = options.recvBufferSize ?? 65536
      this._sendBufferSize = options.sendBufferSize ?? 65536
      this._broadcast = false
      this._ttl = 64
      this._multicastTTL = 1
      this._multicastLoopback = true
      this._multicastInterface = null
      this._memberships = new Set()
      if (cb != null) this.on('message', cb)
    }

    _handleActive() { return this._bound && !this._closed }

    bind(...args) {
      if (this._closed) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_RUNNING',
          'socket is closed')
      }
      if (this._bound) {
        throw netModuleError('ERR_SOCKET_ALREADY_BOUND',
          'socket is already bound')
      }
      const { port, host, cb } = parseListenArgs(args)
      let core
      try {
        core = this._netClient.udpSocket()
        core.bind(port, host)
      } catch (e) {
        if (core != null && !core.closed) {
          try { core.close() } catch { /* 無視 */ }
        }
        queueMicrotask(() => this.emit('error', e))
        return this
      }
      this._core = core
      this._bound = true
      this._acquireTrack()
      this._startPoll()
      queueMicrotask(() => {
        if (this._closed) return
        this.emit('listening')
        cb?.()
      })
      return this
    }

    // send(msg, port[, address][, cb])
    // send(msg, offset, length, port[, address][, cb])
    send(msg, ...rest) {
      let offset = null, length = null, port, address, cb
      const numbers = []
      for (const arg of rest) {
        if (typeof arg === 'function') cb = arg
        else if (typeof arg === 'string') address = arg
        else if (typeof arg === 'number') numbers.push(arg)
        else if (arg != null && typeof arg === 'object') {
          port = arg.port
          address = arg.address ?? arg.host ?? address
        }
      }
      if (numbers.length >= 3) [offset, length, port] = numbers
      else if (numbers.length >= 1) [port] = numbers
      if (port == null && this._connected != null) {
        port = this._connected.port
        address ??= this._connected.address
      }
      if (port == null) {
        throw new TypeError('dgram send: port is required')
      }
      let bytes
      if (Array.isArray(msg)) {
        bytes = Buffer.concat(msg.map((m) => dataToBytes(m)))
      } else {
        bytes = dataToBytes(msg)
      }
      if (offset != null) bytes = bytes.subarray(offset, offset + length)
      if (this._closed) {
        const e = netModuleError('ERR_SOCKET_DGRAM_NOT_RUNNING',
          'socket is closed')
        if (cb != null) queueMicrotask(() => cb(e))
        else throw e
        return
      }
      this._sendQueue.push({
        bytes, port: normalizePort(port),
        address: address ?? '127.0.0.1', cb
      })
      this._flushSend()
    }

    _flushSend() {
      if (this._closed) return
      while (this._sendQueue.length > 0) {
        const head = this._sendQueue[0]
        try {
          if (this._core == null) this._core = this._netClient.udpSocket()
          // 満杯時は EAGAIN で受けてキューに残し、ポーリングで再送する
          // （ドロップさせない。宛先不在等のドロップは中核側の仕様）。
          this._core.send(head.bytes, head.port, head.address,
            { overflow: 'error' })
        } catch (e) {
          this._noteAutoBind()
          if (e.code === 'EAGAIN') return
          this._sendQueue.shift()
          if (head.cb != null) queueMicrotask(() => head.cb(e))
          else queueMicrotask(() => this.emit('error', e))
          continue
        }
        this._noteAutoBind()
        this._sendQueue.shift()
        if (head.cb != null) queueMicrotask(() => head.cb(null))
      }
    }

    // send による自動 bind を検出して延命・受信ポーリングを始める
    _noteAutoBind() {
      if (!this._bound && this._core?.localPort != null && !this._closed) {
        this._bound = true
        this._acquireTrack()
        this._startPoll()
        queueMicrotask(() => {
          if (!this._closed) this.emit('listening')
        })
      }
    }

    _startPoll() {
      if (this._timer == null) {
        this._timer = setInterval(() => this._poll(), NET_POLL_MS)
        if (!this._wantRef) this._timer.unref?.()
      }
    }

    _poll() {
      if (this._closed || this._core == null) return
      this._flushSend()
      // 'message' リスナーが無い間はリングに残す（カーネルバッファ相当。
      // 満杯になれば中核側でドロップされる）。
      if (this.listenerCount('message') === 0) return
      for (let i = 0; i < 64; i++) {
        const datagram = this._core.recvAvailable()
        if (datagram == null) return
        // connect 済みは接続先以外からのデータグラムを捨てる（Node 互換）
        if (this._connected != null &&
            (datagram.port !== this._connected.port ||
             (datagram.address ?? '127.0.0.1') !==
               this._connected.address)) continue
        this.emit('message', Buffer.from(datagram.data), {
          address: datagram.address,
          family: 'IPv4',
          port: datagram.port,
          size: datagram.data.length
        })
        if (this._closed) return
      }
    }

    address() {
      if (!this._bound || this._core == null) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_RUNNING',
          'socket is not bound')
      }
      return {
        port: this._core.localPort, family: 'IPv4', address: '127.0.0.1'
      }
    }

    // connect(port[, address][, callback]) — 接続済み UDP。
    // 以後の send は宛先省略可、受信は接続先からのものだけになる。
    connect(...args) {
      if (this._closed) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_RUNNING',
          'socket is closed')
      }
      if (this._connected != null) {
        throw netModuleError('ERR_SOCKET_DGRAM_IS_CONNECTED',
          'socket is already connected')
      }
      const { port, host, cb } = parseListenArgs(args)
      if (port == null || port === 0) {
        throw netModuleError('ERR_SOCKET_BAD_PORT',
          'connect: port is required')
      }
      this._connected = {
        port: normalizePort(port),
        address: host == null || host === 'localhost' || host === '0.0.0.0'
          ? '127.0.0.1' : host
      }
      // 未 bind なら自動 bind して受信できるようにする
      if (!this._bound) this.bind(0, '127.0.0.1')
      queueMicrotask(() => {
        if (this._closed) return
        this.emit('connect')
        cb?.()
      })
      return this
    }

    disconnect() {
      if (this._connected == null) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_CONNECTED',
          'socket is not connected')
      }
      this._connected = null
      return this
    }

    remoteAddress() {
      if (this._connected == null) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_CONNECTED',
          'socket is not connected')
      }
      return {
        port: this._connected.port, family: 'IPv4',
        address: this._connected.address
      }
    }

    close(cb) {
      if (this._closed) {
        if (cb != null) queueMicrotask(() => cb())
        return this
      }
      this._closed = true
      if (this._timer != null) {
        clearInterval(this._timer)
        this._timer = null
      }
      if (this._core != null) {
        try { this._core.close() } catch { /* 無視 */ }
        this._core = null
      }
      const pending = this._sendQueue.splice(0)
      for (const item of pending) {
        if (item.cb != null) {
          queueMicrotask(() => item.cb(netModuleError(
            'ERR_SOCKET_DGRAM_NOT_RUNNING', 'socket is closed')))
        }
      }
      // close 通知をキューしてから延命を解放する（Socket.destroy と同じ理由）
      queueMicrotask(() => {
        this.emit('close')
        cb?.()
      })
      this._releaseTrack()
      return this
    }

    // ブロードキャスト / マルチキャスト / TTL / バッファサイズは
    // localhost 専用中核では実効を持たないため、値を保持するだけの
    // stub にする（呼ぶだけで落ちるライブラリを避ける）。
    // 閉じたソケットへの操作は Node 同様 ERR_SOCKET_DGRAM_NOT_RUNNING
    _assertOpen() {
      if (this._closed) {
        throw netModuleError('ERR_SOCKET_DGRAM_NOT_RUNNING',
          'socket is closed')
      }
    }
    setBroadcast(flag) {
      this._assertOpen()
      this._broadcast = flag === true
    }
    setTTL(ttl) {
      this._assertOpen()
      if (typeof ttl === 'number' && ttl > 0) this._ttl = ttl
      return this._ttl
    }
    setMulticastTTL(ttl) {
      this._assertOpen()
      if (typeof ttl === 'number' && ttl >= 0) this._multicastTTL = ttl
      return this._multicastTTL
    }
    setMulticastLoopback(flag) {
      this._assertOpen()
      this._multicastLoopback = flag === true
      return this._multicastLoopback
    }
    setMulticastInterface(address) {
      this._assertOpen()
      this._multicastInterface = address ?? null
    }
    addMembership(multicastAddress, multicastInterface) {
      this._assertOpen()
      this._memberships.add(
        `${multicastAddress}@${multicastInterface ?? ''}`)
    }
    dropMembership(multicastAddress, multicastInterface) {
      this._assertOpen()
      this._memberships.delete(
        `${multicastAddress}@${multicastInterface ?? ''}`)
    }
    addSourceSpecificMembership(
      _sourceAddress, groupAddress, multicastInterface) {
      this.addMembership(groupAddress, multicastInterface)
    }
    dropSourceSpecificMembership(
      _sourceAddress, groupAddress, multicastInterface) {
      this.dropMembership(groupAddress, multicastInterface)
    }
    getRecvBufferSize() {
      this._assertOpen()
      return this._recvBufferSize
    }
    getSendBufferSize() {
      this._assertOpen()
      return this._sendBufferSize
    }
    setRecvBufferSize(size) {
      this._assertOpen()
      if (typeof size === 'number' && size > 0) this._recvBufferSize = size
    }
    setSendBufferSize(size) {
      this._assertOpen()
      if (typeof size === 'number' && size > 0) this._sendBufferSize = size
    }
    getSendQueueSize() {
      return this._sendQueue.reduce(
        (sum, item) => sum + item.bytes.length, 0)
    }
    getSendQueueCount() { return this._sendQueue.length }
    // Node 内部互換の別名
    sendto(...args) { return this.send(...args) }
  }
  Object.assign(Socket.prototype, refUnrefMixin)

  return {
    createSocket: (options, cb) => new Socket(options, cb),
    Socket
  }
}

// ---------------------------------------------------------------------------
// ランタイム組み立て
// ---------------------------------------------------------------------------

export function createNodeRuntime({
  fsSync, fsAsync, cwd = '/', argv = [], env = {}, pid = 1, filename,
  stdout, stderr, spawnHost, spawnClient = null, hostClient = null,
  isMainThread = true, parentPort = null, threadId = null,
  workerData = null, onExit, stdin, stdinIsTty = false,
  stdoutIsTty = null, stderrIsTty = null,
  terminalSize = null, fetchImpl = null,
  // SAB localhost ソケット中核のゲストクライアント（src/avfs/net/sockets.js
  // の NetClient）。渡された場合のみ実 net / dgram builtin を登録する。
  netClient = null,
  // Node拡張ホストとして起動する場合の拡張情報
  // {id, extensionPath, mainPath, manifest}。指定時のみ
  // builtin 'vscode' を登録する（通常のnode実行では未登録）
  vscodeExtension = null
}) {
  let currentCwd = cwd
  const getCwd = () => currentCwd
  const path = createPath(getCwd)

  // アクティブハンドル追跡（子プロセス・worker・タイマー）。
  // エントリ完了後も残っていればプロセスを終了させない。
  let active = 0
  const idleWaiters = []
  const trackActive = () => {
    active++
    let done = false
    return () => {
      if (done) return
      done = true
      active--
      if (active === 0) for (const w of idleWaiters.splice(0)) w()
    }
  }
  // active が 0 になっても即座に終了とはみなさない。ハンドル解放の
  // 直前にキューされたマイクロタスクが次のハンドルを作る場合がある
  // ため、起床後に再確認し、0 の場合もマイクロタスクを 1 回譲る。
  const waitIdle = async () => {
    for (;;) {
      if (active > 0) {
        await new Promise((r) => idleWaiters.push(r))
        continue
      }
      await Promise.resolve()
      if (active === 0) return
    }
  }
  const fs = createNodeFs({ fsSync, fsAsync, getCwd, stdin, trackActive })

  const timerDone = new Map()
  // NodeのTimeoutオブジェクト形（unref/ref/refresh/hasRef）。数値IDも
  // clear系で受け付ける
  class TimeoutHandle {
    constructor(id, kind, fn, ms, args) {
      this._id = id
      this._kind = kind
      this._fn = fn
      this._ms = ms
      this._args = args
      this._refed = true
      this._destroyed = false
    }
    unref() {
      if (this._refed) {
        this._refed = false
        const done = timerDone.get(this._id)
        if (done != null) { timerDone.delete(this._id); done() }
      }
      return this
    }
    ref() {
      if (!this._refed && !this._destroyed && this._kind !== 'interval') {
        this._refed = true
        timerDone.set(this._id, trackActive())
      }
      return this
    }
    hasRef() { return this._refed }
    refresh() {
      if (this._kind === 'timeout') {
        nativeClearTimeout(this._id)
        const done = timerDone.get(this._id)
        const id = nativeSetTimeout(() => {
          timerDone.delete(id)
          this._destroyed = true
          done?.()
          this._fn(...this._args)
        }, this._ms)
        this._id = id
        if (done != null) timerDone.set(id, done)
      }
      return this
    }
    [Symbol.toPrimitive]() { return this._id }
    valueOf() { return this._id }
  }
  const armTimer = (fn, ms, args) => {
    const done = trackActive()
    const handle = new TimeoutHandle(null, 'timeout', fn, ms, args)
    const id = nativeSetTimeout(() => {
      timerDone.delete(id)
      handle._destroyed = true
      done()
      fn(...args)
    }, ms)
    handle._id = id
    timerDone.set(id, done)
    return handle
  }
  const disarmTimer = (handle) => {
    const id = handle instanceof TimeoutHandle ? handle._id : handle
    if (handle instanceof TimeoutHandle) handle._destroyed = true
    nativeClearTimeout(id)
    const done = timerDone.get(id)
    if (done != null) {
      timerDone.delete(id)
      done()
    }
  }
  const timers = {
    setTimeout: (fn, ms, ...args) => armTimer(fn, ms, args),
    clearTimeout: disarmTimer,
    setInterval: (fn, ms, ...args) => new TimeoutHandle(
      nativeSetInterval(fn, ms, ...args), 'interval', fn, ms, args),
    clearInterval: (handle) => nativeClearInterval(
      handle instanceof TimeoutHandle ? handle._id : handle),
    setImmediate: (fn, ...args) => armTimer(fn, 0, args),
    clearImmediate: disarmTimer,
    Timeout: TimeoutHandle,
    Immediate: TimeoutHandle
  }

  const stdinStream = new EventEmitter()
  {
    // Node と同じく、flowing stdin（'data' リスナー）はプロセスを延命する。
    // EOF（'end'）またはリスナー除去で解放する。
    let stdinDone = null
    let stdinEnded = false
    const updateStdinActive = () => {
      const want = !stdinEnded && stdinStream.listenerCount('data') > 0
      if (want && stdinDone == null) stdinDone = trackActive()
      else if (!want && stdinDone != null) { stdinDone(); stdinDone = null }
    }
    for (const method of
      ['on', 'addListener', 'once', 'off', 'removeListener', 'removeAllListeners']) {
      const orig = stdinStream[method].bind(stdinStream)
      stdinStream[method] = (...args) => {
        const r = orig(...args)
        updateStdinActive()
        return r
      }
    }
    const origEmit = stdinStream.emit.bind(stdinStream)
    stdinStream.emit = (event, ...args) => {
      // SAB / ホスト経由の chunk は Uint8Array で届く。Node の
      // process.stdin chunk は Buffer なのでここで揃える
      // （setEncoding 済みなら文字列化する）
      if (event === 'data' && args[0] instanceof Uint8Array &&
          !Buffer.isBuffer(args[0])) {
        args[0] = stdinEncoding
          ? decoder.decode(args[0]) : Buffer.from(args[0])
      }
      const r = origEmit(event, ...args)
      if (event === 'end') {
        stdinEnded = true
        updateStdinActive()
      }
      return r
    }
  }
  stdinStream.readable = true
  stdinStream.isTTY = stdinIsTty === true
  stdinStream.fd = 0
  let stdinEncoding = null
  stdinStream.setEncoding = (enc) => { stdinEncoding = enc; return stdinStream }
  stdinStream.resume = () => stdinStream
  stdinStream.pause = () => stdinStream
  if (stdin != null) {
    // SAB リングバッファ stdin をポーリングして 'data' / 'end' に変換。
    // 同期 read（readFileSync(0) 等）は fs 側が直接 reader を使う。
    const nodeStdin = createNodeStdin(stdin)
    stdinStream.readSync = nodeStdin.readSync
    stdinStream.readAllSync = nodeStdin.readAllSync
    let ended = false
    // 'data' リスナー登録前に届いた分は失わずバッファする
    // （親が spawn 直後に stdin.end(data) する形で、子コードの
    // リスナー登録より先にデータが来るため）
    const pendingData = []
    let pendingEnd = false
    const flushStdin = () => {
      if (stdinStream.listenerCount('data') === 0) return
      while (pendingData.length > 0) {
        const chunk = pendingData.shift()
        stdinStream.emit('data',
          stdinEncoding ? decoder.decode(chunk) : chunk)
      }
      if (pendingEnd) {
        pendingEnd = false
        stdinStream.emit('end')
      }
    }
    for (const method of ['on', 'addListener', 'once']) {
      const orig = stdinStream[method].bind(stdinStream)
      stdinStream[method] = (...args) => {
        const r = orig(...args)
        if (args[0] === 'data') queueMicrotask(flushStdin)
        return r
      }
    }
    const timer = setInterval(() => {
      if (ended) return
      const chunk = stdin.readAvailable?.(65536) ?? new Uint8Array(0)
      if (chunk.length > 0) pendingData.push(chunk)
      if (stdin.eof && (stdin.available ?? 0) === 0) {
        ended = true
        clearInterval(timer)
        pendingEnd = true
      }
      flushStdin()
    }, 5)
    timer.unref?.()
  }

  const makeOutputStream = (sink, fd, isTty) => {
    const stream = new streamModule.Writable({
      write: (chunk, _enc, cb) => {
        sink.write(chunk)
        cb()
      }
    })
    stream.fd = fd
    stream.isTTY = (isTty ?? stdinIsTty) === true
    stream.columns = terminalSize?.cols ?? 80
    stream.rows = terminalSize?.rows ?? 24
    stream.write = (data, encoding, cb) => {
      if (typeof encoding === 'function') { cb = encoding; encoding = undefined }
      sink.write(data)
      if (typeof cb === 'function') cb()
      return true
    }
    return stream
  }
  const stdoutStream = makeOutputStream(stdout, 1, stdoutIsTty)
  const stderrStream = makeOutputStream(stderr, 2, stderrIsTty)

  const processShim = new EventEmitter()
  Object.assign(processShim, {
    argv: filename != null ? ['node', filename, ...argv] : ['node', ...argv],
    argv0: 'node',
    execArgv: [],
    env, pid,
    ppid: 1,
    title: 'node',
    execPath: '/usr/local/bin/node',
    platform: 'linux',
    arch: 'x64',
    version: 'v22.0.0',
    versions: { node: '22.0.0', v8: '12.0.0', modules: '127' },
    getuid: () => 1000,
    getgid: () => 1000,
    geteuid: () => 1000,
    getegid: () => 1000,
    umask: () => 0o022,
    memoryUsage: () => ({
      rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0
    }),
    uptime: () => performance.now() / 1000,
    cwd: getCwd,
    chdir: (dir) => {
      currentCwd = path.resolve(currentCwd, String(dir))
      fsSync.cwd = currentCwd
      fsAsync.cwd = currentCwd
    },
    exit: (code = 0) => {
      processShim.exitCode = code
      onExit?.(code)
      const e = new Error(`process.exit(${code})`)
      e.__processExit = code
      throw e
    },
    exitCode: undefined,
    stdout: stdoutStream,
    stderr: stderrStream,
    stdin: stdinStream,
    nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
    hrtime: Object.assign(
      () => {
        const ms = performance.now()
        return [Math.floor(ms / 1000), Math.floor((ms % 1000) * 1e6)]
      },
      { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) })
  })
  // fork / worker_threads の子側 IPC。
  // 実 Node と同じ意味論にする:
  //  - 'message' リスナーが付く前に届いたメッセージは捨てずにバッファする
  //    （MessagePort のキューイング相当。EventEmitter へ素通しすると、
  //     子の起動完了前に親が送ったメッセージが消える競合になる）
  //  - 'message' リスナーがある間はプロセスを延命する
  //    （worker_threads の parentPort / fork の IPC チャネル相当。
  //     リスナーが無ければ延命しないので、送るだけの fork 子は終了できる）
  let ipcPort = null
  if (parentPort != null) {
    ipcPort = new EventEmitter()
    ipcPort.postMessage = (data) => parentPort.postMessage(data)
    const buffered = []
    let flushScheduled = false
    let ipcDone = null
    const updateIpcActive = () => {
      const want = ipcPort.listenerCount('message') > 0
      if (want && ipcDone == null) ipcDone = trackActive()
      else if (!want && ipcDone != null) { ipcDone(); ipcDone = null }
    }
    const flush = () => {
      flushScheduled = false
      while (buffered.length > 0 && ipcPort.listenerCount('message') > 0) {
        ipcPort.emit('message', buffered.shift())
      }
    }
    const scheduleFlush = () => {
      if (!flushScheduled && buffered.length > 0) {
        flushScheduled = true
        queueMicrotask(flush)
      }
    }
    for (const method of
      ['on', 'addListener', 'once', 'off', 'removeListener', 'removeAllListeners']) {
      const orig = ipcPort[method].bind(ipcPort)
      ipcPort[method] = (...args) => {
        const r = orig(...args)
        updateIpcActive()
        scheduleFlush()
        return r
      }
    }
    parentPort.on('message', (data) => {
      if (buffered.length === 0 && ipcPort.listenerCount('message') > 0) {
        ipcPort.emit('message', data)
      } else {
        buffered.push(data)
        scheduleFlush()
      }
    })

    processShim.send = (data) => { parentPort.postMessage(data); return true }
    // process.on('message') が付いた時だけ転送を接続する（常時接続すると
    // リスナー無しの fork 子まで延命してしまう）。
    let forwarding = false
    const forwarder = (data) => processShim.emit('message', data)
    const syncForwarding = () => {
      const want = processShim.listenerCount('message') > 0
      if (want && !forwarding) {
        forwarding = true
        ipcPort.on('message', forwarder)
      } else if (!want && forwarding) {
        forwarding = false
        ipcPort.off('message', forwarder)
      }
    }
    for (const method of
      ['on', 'addListener', 'once', 'off', 'removeListener', 'removeAllListeners']) {
      const orig = processShim[method].bind(processShim)
      processShim[method] = (...args) => {
        const r = orig(...args)
        syncForwarding()
        return r
      }
    }
  }

  const timeStarts = new Map()
  const consoleShim = {
    log: (...args) => stdout.write(formatValue(...args) + '\n'),
    info: (...args) => stdout.write(formatValue(...args) + '\n'),
    debug: (...args) => stdout.write(formatValue(...args) + '\n'),
    error: (...args) => stderr.write(formatValue(...args) + '\n'),
    warn: (...args) => stderr.write(formatValue(...args) + '\n'),
    dir: (value) => stdout.write(inspectValue(value) + '\n'),
    trace: (...args) => stderr.write(
      `Trace: ${formatValue(...args)}\n${new Error().stack}\n`),
    assert: (value, ...args) => {
      if (!value) {
        stderr.write(`Assertion failed${args.length > 0
          ? `: ${formatValue(...args)}` : ''}\n`)
      }
    },
    count: (() => {
      const counts = new Map()
      return (label = 'default') => {
        const n = (counts.get(label) ?? 0) + 1
        counts.set(label, n)
        stdout.write(`${label}: ${n}\n`)
      }
    })(),
    time: (label = 'default') => {
      timeStarts.set(label, performance.now())
    },
    timeEnd: (label = 'default') => {
      const start = timeStarts.get(label)
      if (start != null) {
        timeStarts.delete(label)
        stdout.write(`${label}: ${(performance.now() - start).toFixed(3)}ms\n`)
      }
    },
    group: (...args) => {
      if (args.length > 0) stdout.write(formatValue(...args) + '\n')
    },
    groupEnd: () => {},
    table: (value) => stdout.write(inspectValue(value) + '\n'),
    clear: () => stdout.write('\x1b[2J\x1b[H')
  }

  const writeStdoutBytes = (bytes) => stdout.write(bytes)
  const writeStderrBytes = (bytes) => stderr.write(bytes)

  const childProcess = createChildProcess({
    Buffer,
    spawnHost,
    spawnClient,
    hostClient,
    fsSync,
    getCwd,
    getEnv: () => env,
    trackActive,
    writeStdout: writeStdoutBytes,
    writeStderr: writeStderrBytes
  })
  const workerThreads = createWorkerThreads({
    spawnHost, fsSync, getCwd, getEnv: () => env, trackActive,
    isMainThread, parentPort: ipcPort, workerData, threadId
  })

  // http/https/net 疑似サーバ。listen のプレビュー登録は
  // hostClient（NodeHostBridge）経由。無い環境ではローカル
  // ディスパッチのみ（http.get / fetch の localhost 自サーバ宛）。
  const httpModules = makeHttpModules({
    Buffer,
    trackActive,
    listen: hostClient != null
      ? (serverId, port, host) => hostClient.listen(serverId, port, host)
      : null,
    closeServer: hostClient != null
      ? (serverId) => hostClient.closeServer(serverId)
      : null,
    unsupported: (name) => unsupportedError(name),
    fetch: fetchImpl ?? undefined
  })
  if (hostClient != null) {
    hostClient.setHttpRequestHandler((message, reply) => {
      httpModules.handleRequest(message, reply)
    })
  }

  // fetch('http://localhost:<port>/...') は自プロセスの疑似サーバへ
  const baseFetch = fetchImpl ?? globalThis.fetch
  const fetchShim = (input, init) => {
    try {
      const url = new URL(
        typeof input === 'string' || input instanceof URL
          ? String(input) : input.url)
      const local = httpModules.dispatchLocalFetch(url, init ??
        (typeof input === 'object' && input != null &&
         typeof input.method === 'string'
          ? { method: input.method, headers: input.headers }
          : undefined))
      if (local != null) return local
    } catch { /* 通常 fetch へ */ }
    return baseFetch(input, init)
  }

  const util = {
    promisify: (fn) => (...args) => new Promise((resolve, reject) => {
      fn(...args, (err, ...rest) => {
        if (err) reject(err)
        else resolve(rest.length <= 1 ? rest[0] : rest)
      })
    }),
    callbackify: (fn) => (...args) => {
      const cb = args.pop()
      Promise.resolve()
        .then(() => fn(...args))
        .then((value) => cb(null, value), (err) => cb(err))
    },
    format: formatValue,
    inspect: inspectValue,
    types: {
      isPromise: (v) => v instanceof Promise,
      isDate: (v) => v instanceof Date,
      isRegExp: (v) => v instanceof RegExp,
      isNativeError: (v) => v instanceof Error,
      isMap: (v) => v instanceof Map,
      isSet: (v) => v instanceof Set,
      isTypedArray: (v) => ArrayBuffer.isView(v) && !(v instanceof DataView)
    },
    inherits: (ctor, superCtor) => {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
      Object.setPrototypeOf(ctor, superCtor)
      ctor.super_ = superCtor
    },
    deprecate: (fn) => fn,
    debuglog: () => () => {},
    TextEncoder,
    TextDecoder
  }
  util.inspect.custom = Symbol.for('nodejs.util.inspect.custom')
  util.inspect.defaultOptions = {}
  util.inspect.colors = {}
  util.inspect.styles = {}
  util.promisify.custom = Symbol.for('nodejs.util.promisify.custom')
  util.callbackify.custom = Symbol.for('nodejs.util.callbackify.custom')
  util.formatWithOptions = (options, ...args) => formatValue(...args)
  util.parseArgs = (config = {}) => {
    const args = config.args ?? processShim.argv.slice(2)
    const values = {}
    const positionals = []
    const options = config.options ?? {}
    for (let i = 0; i < args.length; i++) {
      const arg = String(args[i])
      if (arg.startsWith('--')) {
        const eq = arg.indexOf('=')
        const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
        const def = options[name]
        if (def?.type === 'boolean') values[name] = eq >= 0 ? arg.slice(eq + 1) !== 'false' : true
        else if (eq >= 0) values[name] = arg.slice(eq + 1)
        else values[name] = args[++i]
      } else if (arg.startsWith('-') && arg.length > 1) {
        for (const ch of arg.slice(1)) {
          const entry = Object.entries(options).find(([, d]) => d.short === ch)
          if (entry) values[entry[0]] = entry[1].type === 'boolean' ? true : args[++i]
        }
      } else positionals.push(arg)
    }
    for (const [name, def] of Object.entries(options)) {
      if (values[name] === undefined && def.default !== undefined) values[name] = def.default
    }
    return { values, positionals, tokens: [] }
  }
  util.styleText = (format, text) => String(text)
  util.stripVTControlCharacters = (text) =>
    String(text).replace(/\x1b\[[0-9;]*m/g, '')
  util.getCallSites = () => []
  util.MIMEType = class MIMEType {
    constructor(input) {
      const [essence, ...params] = String(input).split(';')
      const [type, subtype] = essence.trim().split('/')
      this.type = type ?? ''
      this.subtype = subtype ?? ''
      this.essence = `${this.type}/${this.subtype}`
      this.params = new Map(params.map((p) => {
        const [k, v] = p.split('=')
        return [k.trim(), (v ?? '').trim().replace(/^"|"$/g, '')]
      }))
    }
    toString() { return this.essence }
  }
  util.MIMEParams = class MIMEParams extends Map {}
  util.aborted = (signal) => new Promise((resolve) => {
    if (signal?.aborted) resolve()
    else signal?.addEventListener?.('abort', () => resolve(), { once: true })
  })
  util.transferableAbortSignal = (signal) => signal
  util.transferableAbortController = () => new AbortController()
  util.setTraceSigInt = () => {}
  util.debug = util.debuglog
  util.isDeepStrictEqual = (a, b) => {
    try { return JSON.stringify(a) === JSON.stringify(b) } catch { return a === b }
  }
  util.toUSVString = (value) => String(value)
  util._extend = (target, source) => Object.assign(target, source)
  Object.assign(util.types, {
    isAnyArrayBuffer: (v) => v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer),
    isArrayBuffer: (v) => v instanceof ArrayBuffer,
    isSharedArrayBuffer: (v) =>
      typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer,
    isArgumentsObject: (v) => Object.prototype.toString.call(v) === '[object Arguments]',
    isBigIntObject: (v) => Object.prototype.toString.call(v) === '[object BigInt]',
    isBooleanObject: (v) => Object.prototype.toString.call(v) === '[object Boolean]',
    isBoxedPrimitive: (v) => v != null && typeof v === 'object' &&
      ['String', 'Number', 'Boolean', 'BigInt', 'Symbol'].includes(v.constructor?.name),
    isDataView: (v) => v instanceof DataView,
    isExternal: () => false,
    isGeneratorFunction: (v) => v?.constructor?.name === 'GeneratorFunction',
    isGeneratorObject: (v) => v != null && typeof v.next === 'function' &&
      typeof v.throw === 'function',
    isAsyncFunction: (v) => v?.constructor?.name === 'AsyncFunction',
    isMapIterator: () => false,
    isSetIterator: () => false,
    isModuleNamespaceObject: () => false,
    isNumberObject: (v) => Object.prototype.toString.call(v) === '[object Number]',
    isStringObject: (v) => Object.prototype.toString.call(v) === '[object String]',
    isSymbolObject: (v) => Object.prototype.toString.call(v) === '[object Symbol]',
    isWeakMap: (v) => v instanceof WeakMap,
    isWeakSet: (v) => v instanceof WeakSet,
    isProxy: () => false,
    isKeyObject: () => false,
    isCryptoKey: () => false
  })
  const os = {
    platform: () => 'linux',
    arch: () => 'x64',
    type: () => 'Linux',
    release: () => '0.0.0-async-vfs',
    hostname: () => 'async-vfs',
    homedir: () => env.HOME ?? '/home/user',
    tmpdir: () => '/tmp',
    userInfo: () => ({
      username: 'user', uid: 1000, gid: 1000,
      shell: '/bin/sh', homedir: env.HOME ?? '/home/user'
    }),
    cpus: () => Array.from(
      { length: globalThis.navigator?.hardwareConcurrency ?? 4 },
      () => ({ model: 'wasm', speed: 0, times: {} })),
    totalmem: () => 0,
    freemem: () => 0,
    uptime: () => performance.now() / 1000,
    loadavg: () => [0, 0, 0],
    networkInterfaces: () => ({
      lo: [{
        address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4',
        mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8'
      }]
    }),
    EOL: '\n',
    version: () => 'async-vfs',
    machine: () => 'x86_64',
    availableParallelism: () =>
      globalThis.navigator?.hardwareConcurrency ?? 4,
    getPriority: () => 0,
    setPriority: () => {},
    devNull: '/dev/null',
    constants: {
      signals: {
        SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5,
        SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
        SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14,
        SIGTERM: 15, SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19,
        SIGTSTP: 20, SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23,
        SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27,
        SIGWINCH: 28, SIGIO: 29, SIGPWR: 30, SIGSYS: 31
      },
      errno: {
        EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, EIO: 5, ENXIO: 6,
        E2BIG: 7, ENOEXEC: 8, EBADF: 9, ECHILD: 10, EAGAIN: 11,
        ENOMEM: 12, EACCES: 13, EFAULT: 14, EBUSY: 16, EEXIST: 17,
        EXDEV: 18, ENODEV: 19, ENOTDIR: 20, EISDIR: 21, EINVAL: 22,
        ENFILE: 23, EMFILE: 24, ENOTTY: 25, EFBIG: 27, ENOSPC: 28,
        ESPIPE: 29, EROFS: 30, EMLINK: 31, EPIPE: 32, ERANGE: 34,
        ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39, ELOOP: 40,
        ENOMSG: 42, ENOTSOCK: 88, EDESTADDRREQ: 89, EMSGSIZE: 90,
        EPROTOTYPE: 91, ENOPROTOOPT: 92, EPROTONOSUPPORT: 93,
        EAFNOSUPPORT: 97, EADDRINUSE: 98, EADDRNOTAVAIL: 99,
        ENETDOWN: 100, ENETUNREACH: 101, ECONNABORTED: 103,
        ECONNRESET: 104, ENOBUFS: 105, EISCONN: 106, ENOTCONN: 107,
        ETIMEDOUT: 110, ECONNREFUSED: 111, EHOSTUNREACH: 113,
        EALREADY: 114, EINPROGRESS: 115
      },
      priority: {
        PRIORITY_LOW: 19, PRIORITY_BELOW_NORMAL: 10,
        PRIORITY_NORMAL: 0, PRIORITY_ABOVE_NORMAL: -7,
        PRIORITY_HIGH: -14, PRIORITY_HIGHEST: -20
      },
      dlopen: { RTLD_LAZY: 1, RTLD_NOW: 2, RTLD_GLOBAL: 256, RTLD_LOCAL: 0 }
    }
  }

  const builtins = {}
  const addBuiltin = (name, mod) => {
    builtins[name] = mod
    builtins[`node:${name}`] = mod
  }
  addBuiltin('fs', fs)
  builtins['fs/promises'] = fs.promises
  builtins['node:fs/promises'] = fs.promises
  addBuiltin('path', path)
  addBuiltin('events', Object.assign(EventEmitter, {
    EventEmitter,
    default: EventEmitter,
    once: (emitter, event) => new Promise((resolve, reject) => {
      const onError = (e) => { cleanup(); reject(e) }
      const onEvent = (...args) => { cleanup(); resolve(args) }
      const cleanup = () => {
        emitter.off?.(event, onEvent)
        if (event !== 'error') emitter.off?.('error', onError)
      }
      emitter.once(event, onEvent)
      if (event !== 'error') emitter.once('error', onError)
    }),
    on: async function* (emitter, event) {
      const queue = []
      let waiter = null
      const listener = (...args) => {
        if (waiter) { const w = waiter; waiter = null; w(args) }
        else queue.push(args)
      }
      emitter.on(event, listener)
      try {
        for (;;) {
          yield queue.length > 0
            ? queue.shift()
            : await new Promise((resolve) => { waiter = resolve })
        }
      } finally {
        emitter.off?.(event, listener)
      }
    },
    getEventListeners: (emitter, event) => emitter.listeners?.(event) ?? [],
    listenerCount: (emitter, event) => emitter.listenerCount?.(event) ?? 0,
    setMaxListeners: () => {},
    getMaxListeners: () => Infinity,
    EventEmitterAsyncResource: class extends EventEmitter {}
  }))
  addBuiltin('util', util)
  builtins['util/types'] = util.types
  builtins['node:util/types'] = util.types
  addBuiltin('os', os)
  addBuiltin('child_process', childProcess)
  addBuiltin('worker_threads', workerThreads)
  addBuiltin('buffer', Object.assign(Buffer, { Buffer, default: Buffer, constants: {}, kMaxLength: 2 ** 31 - 1, kStringMaxLength: 2 ** 29 - 24 }))
  addBuiltin('process', processShim)
  addBuiltin('timers', timers)
  addBuiltin('assert', Object.assign(
    (value, message) => { if (!value) throw new Error(message ?? 'Assertion failed') },
    {
      ok: (value, message) => { if (!value) throw new Error(message ?? 'Assertion failed') },
      strictEqual: (a, b, message) => {
        if (a !== b) throw new Error(message ?? `${a} !== ${b}`)
      },
      deepStrictEqual: (a, b, message) => {
        if (JSON.stringify(a) !== JSON.stringify(b)) {
          throw new Error(message ?? 'deepStrictEqual failed')
        }
      },
      notStrictEqual: (a, b, message) => {
        if (a === b) throw new Error(message ?? `${a} === ${b}`)
      },
      throws: (fn, validator, message) => {
        try { fn() } catch (e) {
          if (typeof validator === 'function' && !validator(e)) throw e
          return
        }
        throw new Error(message ?? 'Missing expected exception')
      },
      doesNotThrow: (fn) => { fn() },
      fail: (message) => { throw new Error(message ?? 'assert.fail') }
    }))


  addBuiltin('stream', streamModule)
  builtins['stream/promises'] = streamModule.promises
  builtins['node:stream/promises'] = streamModule.promises
  addBuiltin('http', httpModules.http)
  addBuiltin('https', httpModules.https)
  addBuiltin('net', httpModules.net)
  // SAB localhost ソケットがある環境では実 net / dgram で上書きする
  // （http 疑似サーバは net builtin に依存しない）。
  if (netClient != null) {
    addBuiltin('net', createNetModule({ netClient, trackActive }))
    addBuiltin('dgram', createDgramModule({ netClient, trackActive }))
  }
  // async_hooks: ブラウザには非同期コンテキスト追跡が無いため、
  // AsyncLocalStorageは「run中はstoreを保持し、Promiseが落ち着いたら
  // 戻す」近似。並行実行が混ざる場合は実Nodeと異なるが、拡張の
  // 有効化・単一タスク実行では実用になる（Clineがrequireする）
  addBuiltin('async_hooks', (() => {
    let nextAsyncId = 1
    class AsyncLocalStorage {
      #store = undefined
      #disabled = false
      run(store, callback, ...args) {
        const previous = this.#store
        this.#store = store
        let result
        try {
          result = callback(...args)
        } catch (e) {
          this.#store = previous
          throw e
        }
        if (result != null && typeof result.then === 'function') {
          return result.then(
            (value) => { this.#store = previous; return value },
            (e) => { this.#store = previous; throw e })
        }
        this.#store = previous
        return result
      }
      enterWith(store) { this.#store = store }
      exit(callback, ...args) { return this.run(undefined, callback, ...args) }
      getStore() { return this.#disabled ? undefined : this.#store }
      disable() { this.#disabled = true; this.#store = undefined }
      static bind(fn) { return fn }
      static snapshot() { return (fn, thisArg, ...args) => fn.apply(thisArg, args) }
    }
    class AsyncResource {
      constructor(type, options = {}) {
        this.type = type
        this._asyncId = nextAsyncId++
        this._triggerAsyncId = options.triggerAsyncId ?? 0
      }
      runInAsyncScope(fn, thisArg, ...args) { return fn.apply(thisArg, args) }
      asyncId() { return this._asyncId }
      triggerAsyncId() { return this._triggerAsyncId }
      emitDestroy() { return this }
      bind(fn) { return fn }
      static bind(fn) { return fn }
    }
    return {
      AsyncLocalStorage,
      AsyncResource,
      createHook: () => ({ enable() { return this }, disable() { return this } }),
      executionAsyncId: () => 0,
      triggerAsyncId: () => 0,
      executionAsyncResource: () => ({}),
      asyncWrapProviders: {}
    }
  })())
  addBuiltin('diagnostics_channel', (() => {
    const channels = new Map()
    const channel = (name) => {
      let ch = channels.get(name)
      if (ch == null) {
        const subscribers = new Set()
        ch = {
          name,
          get hasSubscribers() { return subscribers.size > 0 },
          subscribe: (fn) => subscribers.add(fn),
          unsubscribe: (fn) => subscribers.delete(fn),
          publish: (message) => {
            for (const fn of [...subscribers]) {
              try { fn(message, name) } catch { /* ignore */ }
            }
          },
          bindStore: () => {},
          unbindStore: () => {},
          runStores: (context, fn, thisArg, ...args) =>
            fn.apply(thisArg, args)
        }
        channels.set(name, ch)
      }
      return ch
    }
    return {
      channel,
      hasSubscribers: (name) => channel(name).hasSubscribers,
      subscribe: (name, fn) => channel(name).subscribe(fn),
      unsubscribe: (name, fn) => channel(name).unsubscribe(fn),
      tracingChannel: (name) => ({
        start: channel(`tracing:${name}:start`),
        end: channel(`tracing:${name}:end`),
        asyncStart: channel(`tracing:${name}:asyncStart`),
        asyncEnd: channel(`tracing:${name}:asyncEnd`),
        error: channel(`tracing:${name}:error`),
        subscribe: () => {},
        unsubscribe: () => {},
        traceSync: (fn, context, thisArg, ...args) => fn.apply(thisArg, args),
        tracePromise: (fn, context, thisArg, ...args) =>
          fn.apply(thisArg, args),
        traceCallback: (fn, position, context, thisArg, ...args) =>
          fn.apply(thisArg, args)
      })
    }
  })())
  addBuiltin('perf_hooks', {
    performance: globalThis.performance,
    PerformanceObserver: class {
      observe() {}
      disconnect() {}
      takeRecords() { return [] }
    },
    monitorEventLoopDelay: () => ({
      enable() {}, disable() {}, reset() {},
      mean: 0, stddev: 0, max: 0, min: 0, percentile: () => 0
    }),
    constants: {}
  })
  // tls / dns / http2 / vm: require自体で拡張有効化が落ちないよう
  // stubを返す。実操作は未対応として明示エラーにする（httpsは
  // fetch委譲の自前実装が別にあるため、通常経路はtlsを経由しない）
  addBuiltin('tls', {
    connect: () => { throw unsupportedError('tls') },
    createServer: () => { throw unsupportedError('tls') },
    createSecureContext: () => ({}),
    createSecurePair: () => { throw unsupportedError('tls') },
    TLSSocket: class TLSSocket extends streamModule.Duplex {
      constructor() {
        super()
        this.encrypted = true
        this.authorized = false
      }
      _read() {}
      _write(chunk, encoding, callback) { callback(unsupportedError('tls')) }
      getPeerCertificate() { return {} }
      getCipher() { return {} }
      getProtocol() { return null }
      setServername() {}
    },
    Server: class Server extends EventEmitter {
      listen() { throw unsupportedError('tls') }
      close(callback) { callback?.() }
    },
    getCiphers: () => [],
    rootCertificates: [],
    DEFAULT_MIN_VERSION: 'TLSv1.2',
    DEFAULT_MAX_VERSION: 'TLSv1.3',
    DEFAULT_CIPHERS: '',
    checkServerIdentity: () => undefined
  })
  addBuiltin('dns', (() => {
    const lookup = (hostname, options, callback) => {
      if (typeof options === 'function') { callback = options; options = {} }
      const host = String(hostname)
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
        const address = host === '::1' ? '::1' : '127.0.0.1'
        const family = host === '::1' ? 6 : 4
        if (options?.all) callback(null, [{ address, family }])
        else callback(null, address, family)
        return
      }
      const e = new Error(`getaddrinfo ENOTFOUND ${host}`)
      e.code = 'ENOTFOUND'
      e.hostname = host
      callback(e)
    }
    const notFound = (name) => (hostname, callback) => {
      const e = new Error(`query${name} ENOTFOUND ${hostname}`)
      e.code = 'ENOTFOUND'
      callback(e)
    }
    const promises = {
      lookup: (hostname, options) => new Promise((resolve, reject) => {
        lookup(hostname, options, (e, address, family) => {
          if (e) reject(e)
          else if (options?.all) resolve(address)
          else resolve({ address, family })
        })
      }),
      resolve: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
      resolve4: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
      resolve6: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
      reverse: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
      getServers: () => [],
      setServers: () => {}
    }
    return {
      lookup,
      lookupService: (address, port, callback) =>
        callback(null, String(address), String(port)),
      resolve: notFound('A'),
      resolve4: notFound('A'),
      resolve6: notFound('AAAA'),
      resolveTxt: notFound('Txt'),
      resolveMx: notFound('Mx'),
      resolveSrv: notFound('Srv'),
      resolveNs: notFound('Ns'),
      resolveCname: notFound('Cname'),
      reverse: notFound('Ptr'),
      getServers: () => [],
      setServers: () => {},
      promises,
      ADDRCONFIG: 32, V4MAPPED: 8, ALL: 16
    }
  })())
  builtins['dns/promises'] = builtins.dns.promises
  builtins['node:dns/promises'] = builtins.dns.promises
  addBuiltin('http2', {
    connect: () => { throw unsupportedError('http2') },
    createServer: () => { throw unsupportedError('http2') },
    createSecureServer: () => { throw unsupportedError('http2') },
    getDefaultSettings: () => ({}),
    getPackedSettings: () => Buffer.alloc(0),
    getUnpackedSettings: () => ({}),
    constants: {},
    sensitiveHeaders: Symbol('sensitiveHeaders')
  })
  addBuiltin('vm', (() => {
    class Script {
      constructor(code, options = {}) {
        this.code = String(code)
        this.filename = options.filename
      }
      runInThisContext() { return (0, eval)(this.code) }
      runInNewContext(sandbox = {}) {
        const keys = Object.keys(sandbox)
        const fn = new Function(...keys, `return eval(${JSON.stringify(this.code)})`)
        return fn(...keys.map((k) => sandbox[k]))
      }
      runInContext(context) { return this.runInNewContext(context) }
      createCachedData() { return Buffer.alloc(0) }
    }
    return {
      Script,
      createContext: (sandbox = {}) => sandbox,
      isContext: () => false,
      runInThisContext: (code) => (0, eval)(String(code)),
      runInNewContext: (code, sandbox) =>
        new Script(code).runInNewContext(sandbox),
      runInContext: (code, context) =>
        new Script(code).runInNewContext(context),
      compileFunction: (code, params = []) =>
        new Function(...params, String(code)),
      constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('loader') }
    }
  })())
  addBuiltin('v8', {
    getHeapStatistics: () => ({
      total_heap_size: 0, total_heap_size_executable: 0,
      total_physical_size: 0, total_available_size: 0,
      used_heap_size: 0, heap_size_limit: 0,
      malloced_memory: 0, peak_malloced_memory: 0,
      does_zap_garbage: 0, number_of_native_contexts: 1,
      number_of_detached_contexts: 0
    }),
    getHeapSpaceStatistics: () => [],
    getHeapCodeStatistics: () => ({}),
    setFlagsFromString: () => {},
    serialize: () => { throw unsupportedError('v8.serialize') },
    deserialize: () => { throw unsupportedError('v8.deserialize') },
    Serializer: class { writeHeader() {} writeValue() {} releaseBuffer() { return Buffer.alloc(0) } },
    Deserializer: class { readHeader() { return true } readValue() { return undefined } },
    DefaultSerializer: class { writeHeader() {} writeValue() {} releaseBuffer() { return Buffer.alloc(0) } },
    DefaultDeserializer: class { readHeader() { return true } readValue() { return undefined } },
    promiseHooks: { onInit: () => () => {}, onSettled: () => () => {}, onBefore: () => () => {}, onAfter: () => () => {} },
    startupSnapshot: { isBuildingSnapshot: () => false, addSerializeCallback: () => {}, addDeserializeCallback: () => {}, setDeserializeMainFunction: () => {} }
  })
  addBuiltin('domain', (() => {
    class Domain extends EventEmitter {
      run(fn) { return fn() }
      add() {}
      remove() {}
      bind(fn) { return fn }
      intercept(fn) { return fn }
      enter() {}
      exit() {}
    }
    return { create: () => new Domain(), createDomain: () => new Domain(), Domain, active: null }
  })())
  addBuiltin('inspector', {
    url: () => undefined,
    open: () => {},
    close: () => {},
    waitForDebugger: () => {},
    console: globalThis.console,
    Session: class extends EventEmitter {
      connect() {}
      connectToMainThread() {}
      disconnect() {}
      post(method, params, callback) {
        if (typeof params === 'function') callback = params
        callback?.(null, {})
      }
    }
  })
  addBuiltin('cluster', Object.assign(new EventEmitter(), {
    isPrimary: true, isMaster: true, isWorker: false,
    workers: {}, settings: {}, schedulingPolicy: 2,
    fork: () => { throw unsupportedError('cluster') },
    disconnect: (callback) => callback?.(),
    setupPrimary: () => {}, setupMaster: () => {}
  }))
  addBuiltin('trace_events', {
    createTracing: () => ({ enable() {}, disable() {}, enabled: false, categories: '' }),
    getEnabledCategories: () => undefined
  })
  addBuiltin('wasi', {
    WASI: class { constructor() { throw unsupportedError('wasi') } },
    getImportObject: () => ({})
  })
  addBuiltin('sea', {
    isSea: () => false,
    getAsset: () => { throw unsupportedError('sea') },
    getAssetAsBlob: () => { throw unsupportedError('sea') },
    getRawAsset: () => { throw unsupportedError('sea') }
  })
  addBuiltin('sqlite', {
    DatabaseSync: class { constructor() { throw unsupportedError('sqlite') } },
    StatementSync: class {}
  })
  addBuiltin('test', Object.assign(
    () => { throw unsupportedError('test') },
    {
      test: () => { throw unsupportedError('test') },
      describe: () => { throw unsupportedError('test') },
      it: () => { throw unsupportedError('test') },
      before: () => {}, after: () => {}, beforeEach: () => {}, afterEach: () => {},
      mock: { fn: () => () => {}, method: () => {}, getter: () => {}, setter: () => {}, timers: { enable() {}, reset() {} } }
    }))
  builtins['test/reporters'] = {}
  builtins['node:test/reporters'] = {}
  addBuiltin('repl', {
    start: () => { throw unsupportedError('repl') },
    REPLServer: class extends EventEmitter {},
    writer: { options: {} }
  })
  addBuiltin('sys', {})
  addBuiltin('punycode', {
    encode: (s) => String(s), decode: (s) => String(s),
    toASCII: (s) => String(s), toUnicode: (s) => String(s),
    ucs2: { decode: (s) => [...String(s)].map((c) => c.codePointAt(0)), encode: (a) => String.fromCodePoint(...a) },
    version: '2.3.1'
  })
  addBuiltin('console', consoleShim)
  addBuiltin('crypto', makeCryptoModule(Buffer, (name) => unsupportedError(name)))
  addBuiltin('zlib', makeZlibModule(Buffer,
    (name) => unsupportedError(name), trackActive))
  builtins['assert/strict'] = builtins.assert
  builtins['stream/web'] = {
    ReadableStream: globalThis.ReadableStream,
    WritableStream: globalThis.WritableStream,
    TransformStream: globalThis.TransformStream,
    ByteLengthQueuingStrategy: globalThis.ByteLengthQueuingStrategy,
    CountQueuingStrategy: globalThis.CountQueuingStrategy,
    TextEncoderStream: globalThis.TextEncoderStream,
    TextDecoderStream: globalThis.TextDecoderStream,
    CompressionStream: globalThis.CompressionStream,
    DecompressionStream: globalThis.DecompressionStream
  }
  builtins['node:stream/web'] = builtins['stream/web']
  builtins['stream/consumers'] = {
    text: async (stream) => { let out=''; for await (const c of stream) out += c; return out },
    json: async (stream) => JSON.parse(await builtins['stream/consumers'].text(stream)),
    buffer: async (stream) => { const parts=[]; for await (const c of stream) parts.push(Buffer.from(c)); return Buffer.concat(parts) },
    arrayBuffer: async (stream) => (await builtins['stream/consumers'].buffer(stream)).buffer,
    blob: async (stream) => new Blob([await builtins['stream/consumers'].buffer(stream)])
  }
  builtins['node:stream/consumers'] = builtins['stream/consumers']
  builtins['timers/promises'] ??= builtins['node:timers/promises']
  builtins['readline/promises'] = {
    createInterface: () => { throw unsupportedError('readline/promises') },
    Interface: class {}
  }
  builtins['node:readline/promises'] = builtins['readline/promises']
  builtins['fs/constants'] = fs.constants ?? {}
  builtins['node:fs/constants'] = builtins['fs/constants']
  builtins['path/win32'] = path
  builtins['node:path/win32'] = path
  builtins['worker_threads'] ??= builtins['node:worker_threads']
  builtins['node:assert/strict'] = builtins.assert
  builtins['path/posix'] = path
  builtins['node:path/posix'] = path
  addBuiltin('timers/promises', {
    setTimeout: (ms, value) => new Promise((resolve) => {
      timers.setTimeout(() => resolve(value), ms)
    }),
    setImmediate: (value) => new Promise((resolve) => {
      timers.setImmediate(() => resolve(value))
    }),
    setInterval: async function* (ms, value) {
      for (;;) {
        await new Promise((resolve) => timers.setTimeout(resolve, ms))
        yield value
      }
    }
  })
  addBuiltin('url', {
    URL,
    URLSearchParams,
    parse: (urlString) => {
      try {
        const u = new URL(urlString, 'http://localhost')
        return {
          protocol: u.protocol, hostname: u.hostname, host: u.host,
          port: u.port, pathname: u.pathname, path: u.pathname + u.search,
          search: u.search, query: u.search.replace(/^\?/, ''),
          hash: u.hash, href: u.href
        }
      } catch {
        return { pathname: String(urlString), path: String(urlString) }
      }
    },
    format: (obj) => {
      if (obj instanceof URL) return obj.href
      const protocol = obj.protocol ?? 'http:'
      const host = obj.host ?? obj.hostname ?? ''
      const pathname = obj.pathname ?? obj.path ?? '/'
      return `${protocol}//${host}${pathname}`
    },
    fileURLToPath: (url) => decodeURIComponent(new URL(url).pathname),
    pathToFileURL: (filepath) => new URL(
      `file://${path.resolve(filepath).split('/').map(encodeURIComponent).join('/')}`)
  })
  addBuiltin('querystring', {
    parse: (str) => Object.fromEntries(new URLSearchParams(str)),
    stringify: (obj) => new URLSearchParams(
      Object.entries(obj ?? {}).map(([k, v]) => [k, String(v)])).toString(),
    escape: encodeURIComponent,
    unescape: decodeURIComponent
  })
  addBuiltin('string_decoder', {
    StringDecoder: class StringDecoder {
      #decoder = new TextDecoder()
      constructor(encoding = 'utf8') { this.encoding = encoding }
      write(buffer) {
        return this.#decoder.decode(buffer, { stream: true })
      }
      end(buffer) {
        const head = buffer != null
          ? this.#decoder.decode(buffer, { stream: true }) : ''
        return head + this.#decoder.decode()
      }
    }
  })
  addBuiltin('tty', {
    isatty: (fd) => fd === 0 ? stdinIsTty === true
      : fd === 1 ? (stdoutIsTty ?? stdinIsTty) === true
      : fd === 2 ? (stderrIsTty ?? stdinIsTty) === true
      : false,
    ReadStream: streamModule.Readable,
    WriteStream: streamModule.Writable
  })
  addBuiltin('constants', {})
  addBuiltin('module', {
    createRequire: (from) => {
      const fromPath = String(from).startsWith('file://')
        ? decodeURIComponent(new URL(from).pathname) : String(from)
      return moduleSystem.makeRequire(path.dirname(fromPath))
    },
    get builtinModules() {
      return Object.keys(builtins).filter((name) => !name.startsWith('node:'))
    },
    Module: class Module {
      static get builtinModules() {
        return Object.keys(builtins)
          .filter((name) => !name.startsWith('node:'))
      }
      static createRequire(from) {
        const fromPath = String(from).startsWith('file://')
          ? decodeURIComponent(new URL(from).pathname) : String(from)
        return moduleSystem.makeRequire(path.dirname(fromPath))
      }
    }
  })

  // readline（legacy makeReadline 相当）
  const readlineModule = (() => {
    class Interface extends EventEmitter {
      constructor(options = {}) {
        super()
        this._options = options
        this._buffer = ''
        this._closed = false
        this._questionCb = null
        this._decoder = new TextDecoder()
        // async iterator 用キュー（iterator 開始後の行を溜める）
        this._iterQueue = []
        this._iterWaiters = []
        this._iterStarted = false
        this._iterError = null
        const input = options.input ?? stdinStream
        this._input = input
        this._onData = (chunk) => {
          this._buffer += typeof chunk === 'string'
            ? chunk : this._decoder.decode(chunk, { stream: true })
          let index
          while ((index = this._buffer.indexOf('\n')) >= 0) {
            const line = this._buffer.slice(0, index).replace(/\r$/, '')
            this._buffer = this._buffer.slice(index + 1)
            this._handleLine(line)
          }
        }
        this._onEnd = () => {
          this._buffer += this._decoder.decode()
          if (this._buffer !== '') {
            const line = this._buffer.replace(/\r$/, '')
            this._buffer = ''
            this._handleLine(line)
          }
          this.close()
        }
        this._onError = (e) => {
          this._iterError = e instanceof Error ? e : new Error(String(e))
          this._wakeIterators()
          const hasListener = this.listenerCount('error') > 0
          if (hasListener) this.emit('error', this._iterError)
          this.close()
          // iterator も error リスナーも無い場合は握り潰さない
          if (!hasListener && !this._iterStarted) throw this._iterError
        }
        input.on('data', this._onData)
        input.on('end', this._onEnd)
        input.on?.('error', this._onError)
        // stdin 以外の入力はプロセスを延命する（stdin は購読自体が数える）
        this._done = input === stdinStream ? null : trackActive()
      }
      _handleLine(line) {
        if (this._questionCb != null) {
          const cb = this._questionCb
          this._questionCb = null
          cb(line)
        } else {
          // 'line' イベントと async iterator の両方へ届ける（Node 同様）
          this.emit('line', line)
          if (this._iterStarted) {
            this._iterQueue.push(line)
            this._wakeIterators()
          }
        }
      }
      _wakeIterators() {
        const waiters = this._iterWaiters.splice(0)
        for (const wake of waiters) wake()
      }
      [Symbol.asyncIterator]() {
        this._iterStarted = true
        const self = this
        return {
          async next() {
            for (;;) {
              if (self._iterQueue.length > 0) {
                return { value: self._iterQueue.shift(), done: false }
              }
              if (self._iterError != null) throw self._iterError
              if (self._closed) return { value: undefined, done: true }
              await new Promise((resolve) => {
                self._iterWaiters.push(resolve)
              })
            }
          },
          async return() {
            // for-await の break は Interface を閉じる（Node 同様）
            self.close()
            return { value: undefined, done: true }
          },
          [Symbol.asyncIterator]() { return this }
        }
      }
      question(query, cb) {
        this._options.output?.write(query)
        if (cb != null) {
          this._questionCb = cb
          return undefined
        }
        return new Promise((resolve) => { this._questionCb = resolve })
      }
      setPrompt(prompt) { this._options.prompt = prompt }
      prompt() {
        this._options.output?.write(this._options.prompt ?? '> ')
      }
      write(data) { this._options.output?.write(data) }
      pause() { this._input.pause?.(); return this }
      resume() { this._input.resume?.(); return this }
      close() {
        if (this._closed) return
        this._closed = true
        this._input.off?.('data', this._onData)
        this._input.off?.('end', this._onEnd)
        this._input.off?.('error', this._onError)
        this._done?.()
        this._wakeIterators()
        this.emit('close')
      }
    }
    return {
      createInterface: (options) => new Interface(options),
      Interface,
      clearLine: () => true,
      clearScreenDown: () => true,
      cursorTo: () => true,
      moveCursor: () => true,
      emitKeypressEvents: () => {}
    }
  })()
  addBuiltin('readline', readlineModule)
  builtins['readline/promises'] = readlineModule
  builtins['node:readline/promises'] = readlineModule

  if (vscodeExtension != null && hostClient != null) {
    builtins.vscode = createVscodeModule({
      host: {
        post: (message) => hostClient.vscodePost(message),
        onEvent: (handler) => hostClient.onVscodeEvent(handler)
      },
      info: vscodeExtension,
      trackActive
    })
  }

  // repl（runRepl は下で定義。関数宣言のため巻き上げられる）
  addBuiltin('repl', {
    start: (options = {}) => {
      const server = new EventEmitter()
      server.context = globalThis
      void runRepl(options).then(() => server.emit('exit'))
      return server
    },
    REPLServer: class extends EventEmitter {}
  })

  // 自前実装 builtin の import 警告（モジュールごとに初回のみ）。
  // console.warn 経由＝標準エラーへ出すため標準出力を汚さない
  const warnedShimBuiltins = new Set()
  const onBuiltinAccess = (name) => {
    const shim = shimBuiltinName(name)
    if (shim == null || warnedShimBuiltins.has(shim)) return
    warnedShimBuiltins.add(shim)
    consoleShim.warn(
      `warning: '${shim}' is a code-static shim implementation, ` +
      'not the real Node.js module')
  }

  // クラスexportの補完（class X extends require('fs').ReadStream 等で
  // 有効化が落ちないよう、実Nodeにあるクラス名は一通り揃える）
  {
    class FsReadStream extends streamModule.Readable {
      constructor(path, options) {
        super()
        this.path = path
        this.fd = null
        this.bytesRead = 0
        this.pending = true
        const inner = fs.createReadStream(path, options)
        inner.on('data', (chunk) => this.push(chunk))
        inner.on('end', () => this.push(null))
        inner.on('error', (e) => this.destroy(e))
        inner.on('open', (fd) => { this.fd = fd; this.pending = false; this.emit('open', fd) })
        this._inner = inner
      }
      _read() { this._inner.resume() }
      close(callback) { this._inner.close(callback) }
    }
    class FsWriteStream extends streamModule.Writable {
      constructor(path, options) {
        super()
        this.path = path
        this.fd = null
        this.bytesWritten = 0
        this.pending = true
        this._inner = fs.createWriteStream(path, options)
        this._inner.on('error', (e) => this.destroy(e))
        this._inner.on('open', (fd) => { this.fd = fd; this.pending = false; this.emit('open', fd) })
      }
      _write(chunk, encoding, callback) { this._inner.write(chunk, encoding, callback) }
      _final(callback) { this._inner.end(callback) }
      close(callback) { this._inner.close(callback) }
    }
    fs.ReadStream = FsReadStream
    fs.WriteStream = FsWriteStream
    fs.FileReadStream = FsReadStream
    fs.FileWriteStream = FsWriteStream
    builtins.assert.AssertionError = class AssertionError extends Error {
      constructor(options = {}) {
        super(options.message ?? 'Assertion failed')
        this.name = 'AssertionError [ERR_ASSERTION]'
        this.code = 'ERR_ASSERTION'
        this.actual = options.actual
        this.expected = options.expected
        this.operator = options.operator
      }
    }
    builtins.dns.Resolver = class Resolver {
      constructor() { Object.assign(this, builtins.dns) }
      setServers() {}
      getServers() { return [] }
      cancel() {}
    }
    builtins.dns.promises.Resolver = builtins.dns.Resolver
    for (const name of ['Http2Session', 'ClientHttp2Session', 'ServerHttp2Session', 'Http2Stream', 'ClientHttp2Stream', 'ServerHttp2Stream', 'Http2Server', 'Http2SecureServer']) {
      builtins.http2[name] = class extends EventEmitter {
        constructor() { super(); throw unsupportedError('http2') }
      }
    }
    const zlibClasses = {
      Gzip: 'createGzip', Gunzip: 'createGunzip', Deflate: 'createDeflate',
      Inflate: 'createInflate', DeflateRaw: 'createDeflateRaw',
      InflateRaw: 'createInflateRaw', Unzip: 'createUnzip',
      BrotliCompress: 'createBrotliCompress',
      BrotliDecompress: 'createBrotliDecompress',
      ZstdCompress: 'createZstdCompress', ZstdDecompress: 'createZstdDecompress'
    }
    for (const [name, factory] of Object.entries(zlibClasses)) {
      builtins.zlib[name] ??= class extends streamModule.Transform {
        constructor(options) {
          super(options)
          const inner = builtins.zlib[factory]?.(options)
          if (inner == null) throw unsupportedError(`zlib.${name}`)
          inner.on('data', (chunk) => this.push(chunk))
          inner.on('end', () => this.push(null))
          inner.on('error', (e) => this.destroy(e))
          this._inner = inner
        }
        _transform(chunk, encoding, callback) { this._inner.write(chunk, encoding, callback) }
        _flush(callback) { this._inner.end(callback) }
      }
    }
    builtins.zlib.constants ??= {}
    builtins.zlib.codes ??= {}
    // http/https のクラスexport（common経由で入っている分以外）
    for (const mod of [builtins.http, builtins.https]) {
      mod.Server ??= class extends EventEmitter {
        listen() { throw unsupportedError('http.Server') }
        close(callback) { callback?.() }
      }
      mod.ClientRequest ??= class extends streamModule.Writable {}
      mod.IncomingMessage ??= class extends streamModule.Readable {}
      mod.OutgoingMessage ??= class extends streamModule.Writable {}
      mod.ServerResponse ??= class extends streamModule.Writable {}
    }
    builtins.module.Module._nodeModulePaths = (from) => {
      const parts = String(from).split('/')
      const paths = []
      for (let i = parts.length; i > 0; i--) {
        if (parts[i - 1] === 'node_modules') continue
        paths.push(`${parts.slice(0, i).join('/')}/node_modules`)
      }
      return paths
    }
    builtins.module.Module._resolveFilename = (request) => request
    builtins.module.Module.wrap = (script) =>
      `(function (exports, require, module, __filename, __dirname) { ${script}\n})`
    builtins.module.Module.wrapper = [
      '(function (exports, require, module, __filename, __dirname) { ', '\n})'
    ]
    builtins.module.globalPaths = []
    builtins.module.syncBuiltinESMExports = () => {}
    builtins.module.findPackageJSON = () => undefined
    builtins.module.findSourceMap = () => undefined
    builtins.module.SourceMap = class SourceMap {}
    builtins.module.constants = {}
  }

  const moduleSystem = createModuleSystem({
    fsSync, builtins, getCwd, onBuiltinAccess,
    globals: { process: processShim, console: consoleShim, fetch: fetchShim, ...timers }
  })

  // ESM（.mjs / "type":"module" / --input-type=module）と動的import。
  // Blob内コードから参照するため globalThis へ置く（1 Worker =
  // 1 ランタイム前提。nested 子は別 Worker）
  const esmLoader = createEsmLoader(
    { fsSync, builtins, moduleSystem, path, onBuiltinAccess })
  globalThis.__avfsDynamicImport = (spec, parentFilename) =>
    esmLoader.dynamicImport(spec, parentFilename)
  globalThis.__avfsImportMeta = (filename) => esmLoader.importMeta(filename)
  globalThis.__avfsEsmRegistry = esmLoader.registry
  // ESM Blob 内コードは wrapper 引数が無いため、console / process /
  // Buffer は global 経由でターミナルへ向ける（legacy と同じ）
  globalThis.console = consoleShim
  globalThis.process = processShim
  globalThis.Buffer = Buffer
  globalThis.global = globalThis

  // イベントループが空になるまで待つ。beforeExit を通知し、
  // 新たにスケジュールされたら待ち続ける（legacy と同じ）。
  async function waitEventLoopIdle() {
    for (;;) {
      await waitIdle()
      // マイクロタスク＋マクロタスクを流し切ってから判定する
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
      await Promise.resolve()
      if (active > 0) continue
      const before = active
      processShim.emit('beforeExit', processShim.exitCode ?? 0)
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
      if (active === before) return
    }
  }

  // CJS の同期 require で読まれる TS を事前に変換する。
  // cwd 配下（node_modules/.git 除外）を上限付きで走査し、
  // TS が無ければ esbuild-wasm は読み込まない
  async function preloadTypeScriptUnderCwd() {
    if (typeof fsSync.readdir !== 'function') return
    const files = []
    let entries = 0
    const walk = (dir) => {
      if (entries > 10000 || files.length >= 200) return
      let list
      try { list = fsSync.readdir(dir) } catch { return }
      for (const entry of list) {
        if (++entries > 10000) return
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        const child = `${dir === '/' ? '' : dir}/${entry.name}`
        if (entry.kind === 'directory') walk(child)
        else if (entry.kind === 'file' && isTypeScriptFile(entry.name)) {
          try {
            files.push({
              path: child,
              source: decoder.decode(fsSync.readFile(child))
            })
          } catch { /* 読めない分は実行時にエラーになる */ }
          if (files.length >= 200) return
        }
      }
    }
    walk(currentCwd)
    if (files.length === 0) return
    const { preloadTypeScript } = await import('./node-typescript.js')
    await preloadTypeScript(files)
  }

  async function run(code, inputFilename, runOptions = {}) {
    // --input-type=module の評価コード（ファイル実体は無い）
    if (runOptions.esm === true) {
      try {
        await esmLoader.loadEsm(inputFilename, code)
      } catch (e) {
        if (e?.__processExit != null) return e.__processExit
        throw e
      }
      await waitEventLoopIdle()
      return processShim.exitCode ?? 0
    }
    // エントリも symlink 経由なら実パスにする（[eval] 等の仮想名はそのまま）
    let filename = inputFilename
    try {
      filename = moduleSystem.canonicalize(inputFilename) ?? inputFilename
    } catch (e) {
      if (e.code === 'ELOOP') throw e
    }
    const entryDir = path.dirname(filename)
    const isRealFile = moduleSystem.canonicalize(filename) != null
    if (isRealFile) await preloadTypeScriptUnderCwd()
    // ESM エントリ（.mjs / "type":"module" 配下 .js 等）
    if (isRealFile && esmLoader.moduleTypeOf(filename) === 'esm') {
      try {
        await esmLoader.loadEsm(filename)
      } catch (e) {
        if (e?.__processExit != null) return e.__processExit
        throw e
      }
      await waitEventLoopIdle()
      return processShim.exitCode ?? 0
    }
    let jsCode = code
    if (isTypeScriptFile(filename)) {
      const cached = cachedTransform(filename, code, 'cjs')
      if (cached != null) {
        jsCode = cached
      } else {
        const { transformTypeScript } = await import('./node-typescript.js')
        jsCode = await transformTypeScript(code, filename, 'cjs')
      }
    }
    const require = moduleSystem.makeRequire(entryDir)
    const mod = { exports: {}, filename, id: filename }
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
    const fn = new AsyncFunction(
      'exports', 'require', 'module', '__filename', '__dirname',
      'process', 'console', 'Buffer', 'setTimeout', 'clearTimeout',
      'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
      'fetch',
      rewriteDynamicImport(
        jsCode.startsWith('#!') ? jsCode.replace(/^#![^\n]*/, '') : jsCode,
        filename))
    try {
      await fn(mod.exports, require, mod, filename, entryDir,
        processShim, consoleShim, Buffer,
        timers.setTimeout, timers.clearTimeout,
        timers.setInterval, timers.clearInterval,
        timers.setImmediate, timers.clearImmediate,
        fetchShim)
    } catch (e) {
      if (e?.__processExit != null) return e.__processExit
      throw e
    }
    await waitEventLoopIdle()
    return processShim.exitCode ?? 0
  }

  // --- REPL / 対話評価 ---
  //
  // legacy runRepl と同じ意味論（welcome / '> ' / '... ' 継続 /
  // .exit / .help / let・const を var へ寄せて次回も参照可能 /
  // 結果の inspect 表示）。legacy は同期 readLine でブロックしたが、
  // avfs では stdinStream の行イベントで駆動するため、REPL 中に
  // 起動した http サーバやタイマーも並行して動く。
  let replState = null

  function setupEvalGlobals() {
    const g = globalThis
    g.require = moduleSystem.makeRequire(currentCwd)
    g.module = { exports: {} }
    g.exports = g.module.exports
    g.__dirname = currentCwd
    g.__filename = '[repl]'
    g.process = processShim
    g.console = consoleShim
    g.Buffer = Buffer
    g.fetch = fetchShim
    g.setTimeout = timers.setTimeout
    g.clearTimeout = timers.clearTimeout
    g.setInterval = timers.setInterval
    g.clearInterval = timers.clearInterval
    g.setImmediate = timers.setImmediate
    g.clearImmediate = timers.clearImmediate
  }

  /** 完了値を返す評価（REPL / -p 用）。Promise は解決値まで待つ。 */
  async function evaluate(code) {
    setupEvalGlobals()
    const transformed = rewriteDynamicImport(
      String(code).replace(/^(\s*)(let|const)\s+/gm, '$1var '),
      `${currentCwd}/[repl]`)
    let result
    try {
      result = (0, eval)(transformed)
    } catch (e) {
      // トップレベル await は async ラッパで再試行する
      if (e instanceof SyntaxError && /\bawait\b/.test(transformed)) {
        const AsyncFunction =
          Object.getPrototypeOf(async () => {}).constructor
        try {
          result = await new AsyncFunction(
            `return (${transformed})`)()
          return result
        } catch {
          result = await new AsyncFunction(transformed)()
          return result
        }
      }
      throw e
    }
    if (result instanceof Promise) return await result
    return result
  }

  function bracketBalance(code) {
    let balance = 0
    let quote = null
    for (let i = 0; i < code.length; i++) {
      const c = code[i]
      if (quote != null) {
        if (c === '\\') i++
        else if (c === quote) quote = null
        continue
      }
      if (c === '"' || c === "'" || c === '`') quote = c
      else if ('{[( '.includes(c) && c !== ' ') balance++
      else if ('}])'.includes(c)) balance--
    }
    return balance
  }

  async function runRepl(options = {}) {
    if (replState != null) return replState.done
    const welcome = options.welcome ??
      'Welcome to Node.js v22.0.0 (code-static custom implementation).\n' +
      'Type ".help" for more information.\n'
    const help = options.help ??
      '.exit  Exit the REPL\n.help  This help\n'
    const promptText = options.prompt ?? '> '
    setupEvalGlobals()
    if (welcome !== '') stdout.write(welcome)

    const done = trackActive()
    let resolveDone
    const finished = new Promise((r) => { resolveDone = r })
    const state = {
      pending: '',
      buffer: '',
      evaluating: false,
      queue: [],
      closed: false,
      done: finished,
      interrupt() {
        if (state.closed) return
        if (state.pending !== '' || state.buffer !== '') {
          state.pending = ''
          state.buffer = ''
          stdout.write('\n')
          stdout.write(promptText)
        } else {
          stdout.write(
            '\n(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n')
          stdout.write(promptText)
        }
      }
    }
    replState = state

    const close = () => {
      if (state.closed) return
      state.closed = true
      stdinStream.off('data', onData)
      stdinStream.off('end', onEnd)
      done()
      if (replState === state) replState = null
      resolveDone(processShim.exitCode ?? 0)
    }
    state.close = close

    const processLine = async (line) => {
      const trimmed = line.trim()
      if (state.pending === '' && trimmed === '.exit') {
        close()
        return
      }
      if (state.pending === '' && trimmed === '.help') {
        stdout.write(help)
        stdout.write(promptText)
        return
      }
      if (state.pending === '' && trimmed === '') {
        stdout.write(promptText)
        return
      }
      state.pending = state.pending === ''
        ? line : `${state.pending}\n${line}`
      let result
      try {
        result = await evaluate(state.pending)
      } catch (e) {
        if (e?.__processExit != null) {
          close()
          return
        }
        if (e instanceof SyntaxError &&
            /unexpected end|Unexpected token|Unexpected end/.test(e.message) &&
            state.pending.split('\n').length < 20 &&
            (/[{[(]$/.test(trimmed) || bracketBalance(state.pending) > 0)) {
          stdout.write('... ')
          return
        }
        state.pending = ''
        stderr.write(
          `${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
        stdout.write(promptText)
        return
      }
      state.pending = ''
      if (result !== undefined) {
        stdout.write(`${inspectValue(result)}\n`)
      }
      if (!state.closed) stdout.write(promptText)
    }

    const pumpQueue = async () => {
      if (state.evaluating) return
      state.evaluating = true
      try {
        while (state.queue.length > 0 && !state.closed) {
          await processLine(state.queue.shift())
        }
      } finally {
        state.evaluating = false
      }
    }

    const onData = (chunk) => {
      state.buffer += typeof chunk === 'string'
        ? chunk : decoder.decode(chunk)
      let index
      while ((index = state.buffer.indexOf('\n')) >= 0) {
        const line = state.buffer.slice(0, index).replace(/\r$/, '')
        state.buffer = state.buffer.slice(index + 1)
        state.queue.push(line)
      }
      void pumpQueue()
    }
    const onEnd = () => {
      if (state.buffer !== '') {
        state.queue.push(state.buffer.replace(/\r$/, ''))
        state.buffer = ''
      }
      void pumpQueue().then(() => {
        if (!state.closed) {
          stdout.write('\n')
          close()
        }
      })
    }
    stdinStream.on('data', onData)
    stdinStream.on('end', onEnd)
    stdout.write(promptText)
    return finished
  }

  return {
    fs, path, process: processShim, console: consoleShim, Buffer,
    builtins, moduleSystem, timers, stdinStream,
    stdoutStream, stderrStream,
    childProcess, httpModules, hostClient,
    require: moduleSystem.makeRequire(currentCwd),
    run, evaluate, runRepl,
    replInterrupt: () => replState?.interrupt(),
    handleHostMessage: (msg) => hostClient?.handleMessage(msg) ?? false,
    closeHttp: () => httpModules.closeAll(),
    waitIdle, trackActive,
    getCwd
  }
}

/**
 * 子プロセスの FS 要求を親の fsAsync へ中継する（FS プロキシ）。
 * 子は親の FS セッションを共有する。停止関数を返す。
 */
export function serveFsProxy(fsAsync, sab, port) {
  const serialize = (e) => ({ code: e?.code ?? 'EIO', message: e?.message ?? String(e) })
  const stopSync = serveSyncChannel(sab, async (req, binary) => {
    try {
      const { result, binary: resBin } = await fsAsync.callRaw(req.op, req.args, binary)
      return { json: { ok: true, result: result ?? null }, binary: resBin }
    } catch (e) {
      return { json: { ok: false, error: serialize(e) }, binary: null }
    }
  })
  const onMessage = async (event) => {
    const msg = event.data ?? event
    try {
      const { result, binary } = await fsAsync.callRaw(msg.op, msg.args, msg.binary)
      port.postMessage({ id: msg.id, ok: true, result, binary })
    } catch (e) {
      port.postMessage({ id: msg.id, ok: false, error: serialize(e) })
    }
  }
  if (typeof port.addEventListener === 'function') {
    port.addEventListener('message', onMessage)
    port.start?.()
  } else {
    port.onmessage = onMessage
  }
  return () => {
    stopSync()
    port.removeEventListener?.('message', onMessage)
  }
}
