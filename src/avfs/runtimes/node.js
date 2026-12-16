// Node.js 互換 fs 層。callback / promises は AsyncFsClient（真に非同期）、
// *Sync は SyncFsClient（SAB）。memfs スナップショットは持たない。
import { resolvePath } from '../vfs/paths.js'
import { serveSyncChannel } from '../vfs/protocol.js'

const decoder = new TextDecoder()
const encoder = new TextEncoder()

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
      for (const cb of listeners.data) cb(chunk)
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
 *          stdin?: object}} deps stdin は guest.stdin（fd 0 用）
 */
export function createNodeFs({ fsSync, fsAsync, getCwd, stdin }) {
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
    statSync(path) { return new Stats(fsSync.stat(abs(path))) },
    lstatSync(path) { return new Stats(fsSync.lstat(abs(path))) },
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
          if (e.code !== 'EEXIST') throw e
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
      fs.promises.readFile(path, options).then(
        (data) => cb(null, data), (e) => cb(e))
    },
    writeFile(path, data, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      fs.promises.writeFile(path, data).then(() => cb(null), (e) => cb(e))
    },
    stat(path, cb) {
      fs.promises.stat(path).then((st) => cb(null, st), (e) => cb(e))
    },
    readdir(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      fs.promises.readdir(path, options).then(
        (entries) => cb(null, entries), (e) => cb(e))
    },
    mkdir(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      fs.promises.mkdir(path, options).then(() => cb(null), (e) => cb(e))
    },
    unlink(path, cb) {
      fs.promises.unlink(path).then(() => cb(null), (e) => cb(e))
    },
    rename(from, to, cb) {
      fs.promises.rename(from, to).then(() => cb(null), (e) => cb(e))
    },
    access(path, mode, cb) {
      if (typeof mode === 'function') { cb = mode; mode = 0 }
      fs.promises.access(path).then(() => cb(null), (e) => cb(e))
    },
    realpath(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      fs.promises.realpath(path, options).then(
        (result) => cb(null, result), (e) => cb(e))
    },
    lstat(path, cb) {
      fs.promises.lstat(path).then((st) => cb(null, st), (e) => cb(e))
    },
    readlink(path, options, cb) {
      if (typeof options === 'function') { cb = options; options = undefined }
      fs.promises.readlink(path).then(
        (target) => cb(null, decodeRealpath(target, options)), (e) => cb(e))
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
            if (e.code !== 'EEXIST') throw e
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
  // Node の .native は OS 実装版。ここでは同じ成分走査が正規形なので同一。
  fs.realpathSync.native = fs.realpathSync
  fs.realpath.native = fs.realpath
  fs.promises.realpath.native = fs.promises.realpath
  return fs
}

// ---------------------------------------------------------------------------
// Buffer（最小形）
// ---------------------------------------------------------------------------

export class Buffer extends Uint8Array {
  static from(data, encoding) {
    if (typeof data === 'string') return new Buffer(encoder.encode(data))
    if (data instanceof ArrayBuffer) return new Buffer(new Uint8Array(data))
    return new Buffer(Uint8Array.from(data))
  }
  static alloc(size, fill = 0) {
    const buf = new Buffer(size)
    if (fill) buf.fill(typeof fill === 'string' ? fill.charCodeAt(0) : fill)
    return buf
  }
  static concat(list, totalLength) {
    const total = totalLength ?? list.reduce((n, b) => n + b.length, 0)
    const out = new Buffer(total)
    let at = 0
    for (const b of list) { out.set(b.subarray(0, total - at), at); at += b.length }
    return out
  }
  static isBuffer(value) { return value instanceof Buffer }
  static byteLength(data) {
    return typeof data === 'string' ? encoder.encode(data).length : data.length
  }
  toString(encoding = 'utf8') {
    if (encoding === 'hex') {
      return [...this].map((b) => b.toString(16).padStart(2, '0')).join('')
    }
    if (encoding === 'base64') {
      let bin = ''
      for (const b of this) bin += String.fromCharCode(b)
      return btoa(bin)
    }
    return decoder.decode(this)
  }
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
// events（最小形）
// ---------------------------------------------------------------------------

export class EventEmitter {
  #listeners = new Map()
  on(event, fn) {
    const list = this.#listeners.get(event) ?? []
    list.push(fn)
    this.#listeners.set(event, list)
    return this
  }
  once(event, fn) {
    const wrap = (...args) => { this.off(event, wrap); fn(...args) }
    return this.on(event, wrap)
  }
  off(event, fn) {
    const list = this.#listeners.get(event) ?? []
    this.#listeners.set(event, list.filter((f) => f !== fn))
    return this
  }
  removeListener(event, fn) { return this.off(event, fn) }
  addListener(event, fn) { return this.on(event, fn) }
  removeAllListeners(event) {
    if (event == null) this.#listeners.clear()
    else this.#listeners.delete(event)
    return this
  }
  emit(event, ...args) {
    const list = this.#listeners.get(event) ?? []
    if (event === 'error' && list.length === 0) {
      throw args[0] instanceof Error ? args[0] : new Error(String(args[0]))
    }
    for (const fn of [...list]) fn(...args)
    return list.length > 0
  }
  listenerCount(event) { return (this.#listeners.get(event) ?? []).length }
}

// ---------------------------------------------------------------------------
// 未対応 builtin（生ソケットが無いため http/net 等は明示エラー）
// ---------------------------------------------------------------------------

export const UNSUPPORTED_BUILTINS = new Map([
  ['http', 'ブラウザに生 TCP ソケットが無いため HTTP サーバ/クライアントを実装できない'],
  ['https', 'ブラウザに生 TCP ソケットが無いため HTTPS サーバ/クライアントを実装できない'],
  ['net', 'ブラウザに生 TCP ソケットが無い'],
  ['tls', 'ブラウザに生 TCP ソケットが無いため TLS を実装できない'],
  ['dgram', 'ブラウザに生 UDP ソケットが無い'],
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
// 未対応: .node（ネイティブアドオン）、ESM（.mjs / "type":"module"）、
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

export function createModuleSystem({ fsSync, builtins, getCwd, globals = {} }) {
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

  const CONDITIONS = new Set(['node', 'require', 'default'])

  // exports / imports ターゲットの解決。
  // 戻り値: {status:'target',value} | {status:'blocked'}（null 封鎖）|
  //         {status:'none'}（条件不一致）| {status:'invalid',value}
  // 条件オブジェクトはキー挿入順に評価する（Node と同じ）。
  // 一致した条件の値が null なら封鎖で確定し、後の条件へは進まない。
  // 入れ子の条件が全て不一致（none）の場合だけ次の条件へ進む。
  function resolveTarget(target, capture, kind) {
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
        const r = resolveTarget(entry, capture, kind)
        if (r.status === 'target') return r
        if (r.status === 'invalid') invalid ??= r
      }
      return invalid ?? { status: 'none' }
    }
    if (target != null && typeof target === 'object') {
      for (const [cond, value] of Object.entries(target)) {
        if (!CONDITIONS.has(cond)) continue
        const r = resolveTarget(value, capture, kind)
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
  function resolveExportsField(exp, subpath, dir) {
    let result
    if (typeof exp === 'string' || Array.isArray(exp)) {
      if (subpath !== '.') throw notExported(subpath, dir)
      result = resolveTarget(exp, null, 'exports')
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
        result = resolveTarget(exp[match.key], match.capture, 'exports')
      } else {
        if (subpath !== '.') throw notExported(subpath, dir)
        result = resolveTarget(exp, null, 'exports')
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
  function resolveImportsField(imports, name, dir, parentDir) {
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
    const result = resolveTarget(map[match.key], match.capture, 'imports')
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
  function resolvePackageDir(dir, subpath, seen = new Set()) {
    dir = canonicalOrSelf(dir)
    const seenKey = `${dir}\0${subpath}`
    if (seen.has(seenKey)) return null
    seen.add(seenKey)
    const pkg = readJson(`${dir === '/' ? '' : dir}/package.json`)
    if (pkg != null && 'exports' in pkg && pkg.exports != null) {
      const target = resolveExportsField(pkg.exports, subpath, dir)
      const resolved = resolveAsFileOrDir(joinRaw(dir, target), seen)
      if (resolved == null) throw moduleNotFound(joinRaw(dir, target), dir)
      return resolved
    }
    if (subpath === '.') {
      const main = typeof pkg?.main === 'string' ? pkg.main : 'index.js'
      return resolveAsFileOrDir(joinRaw(dir, main), seen) ??
        resolveAsFileOrDir(`${dir === '/' ? '' : dir}/index.js`, seen)
    }
    return resolveAsFileOrDir(joinRaw(dir, subpath), seen)
  }

  function resolveAsFileOrDir(p, seen = new Set()) {
    const base = absolutizeRaw(p).replace(/\/+$/, '') || '/'
    for (const candidate of [base, `${base}.js`, `${base}.json`, `${base}.node`]) {
      const canon = canonicalIfExists(candidate)
      if (canon != null && isFile(canon)) return canon
    }
    const canon = canonicalIfExists(base)
    if (canon != null && isDir(canon)) return resolvePackageDir(canon, '.', seen)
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

  function resolveBare(name, parentDir) {
    const { pkgName, subpath } = parseBare(name)
    // self-reference: 自パッケージ名 + exports があればそれを使う
    const scope = findPackageScope(parentDir)
    if (scope != null && scope.pkg.name === pkgName &&
        scope.pkg.exports != null) {
      return resolvePackageDir(scope.dir, subpath)
    }
    let dir = canonicalOrSelf(parentDir)
    for (;;) {
      if (!dir.endsWith('/node_modules')) {
        const candidate =
          `${dir === '/' ? '' : dir}/node_modules/${pkgName}`
        if (subpath === '.') {
          // ファイル形式（foo.js 等）とディレクトリ形式の両方を見る。
          // exports 封鎖は resolvePackageDir が例外で確定させる。
          const resolved = resolveAsFileOrDir(candidate)
          if (resolved != null) return resolved
        } else {
          const canon = canonicalIfExists(candidate)
          if (canon != null && isDir(canon)) {
            const resolved = resolvePackageDir(canon, subpath)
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
    if (UNSUPPORTED_BUILTINS.has(bare)) throw unsupportedError(name)
    if (name in builtins) return { builtin: name }
    if (`node:${bare}` in builtins) return { builtin: `node:${bare}` }
    if (bare in builtins) return { builtin: bare }
    return null
  }

  function resolveImports(name, parentDir) {
    const scope = findPackageScope(parentDir)
    if (scope == null || scope.pkg.imports == null) {
      throw notDefined(name, scope?.dir, parentDir)
    }
    const target = resolveImportsField(
      scope.pkg.imports, name, scope.dir, parentDir)
    if (target.startsWith('./')) {
      const resolved = resolveAsFileOrDir(joinRaw(scope.dir, target))
      if (resolved == null) throw moduleNotFound(name, parentDir)
      return { filename: resolved }
    }
    // bare specifier ターゲット（外部パッケージのみ。builtin 名は
    // resolveTarget で無効として弾いている）
    const resolved = resolveBare(target, scope.dir)
    if (resolved == null) throw moduleNotFound(name, parentDir)
    return { filename: resolved }
  }

  function resolve(name, parentDir) {
    if (name.startsWith('#')) return resolveImports(name, parentDir)
    const builtin = builtinResult(name)
    if (builtin != null) return builtin
    let resolved = null
    if (name.startsWith('./') || name.startsWith('../') ||
        name === '.' || name === '..') {
      resolved = resolveAsFileOrDir(joinRaw(parentDir, name))
    } else if (name.startsWith('/')) {
      resolved = resolveAsFileOrDir(name)
    } else {
      resolved = resolveBare(name, parentDir)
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
    if (filename.endsWith('.mjs')) {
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
        const fn = new Function(
          'exports', 'require', 'module', '__filename', '__dirname',
          'process', 'console', 'Buffer', 'setTimeout', 'clearTimeout',
          'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
          source)
        fn(mod.exports, localRequire, mod, filename, dirname,
          globals.process, globals.console, Buffer,
          globals.setTimeout, globals.clearTimeout,
          globals.setInterval, globals.clearInterval,
          globals.setImmediate, globals.clearImmediate)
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
      if (r.builtin) return builtins[r.builtin]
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
// ホスト（ProcessManager）へは直接届かないため、ゲスト Worker が nested
// Worker を起動し、親ゲストが FS プロキシになる（node.worker.js 参照）。
// spawnHost(spec) はその起動を抽象化した注入点:
//   spec: {code, filename, argv, cwd, env, workerData, ipc, stdinData}
//   戻り値 handle: {pid, onStdout(cb), onStderr(cb), onExit(cb), onMessage(cb),
//                   postMessage(data), writeStdin(data), closeStdin(), kill()}
// 子の FS は親のセッションを共有する（ACL・ハンドル名前空間も共有）。
// 同期版（execFileSync 等）は、親スレッドがブロックすると FS プロキシを
// 処理できずデッドロックするため明示エラーにする。
// ---------------------------------------------------------------------------

class PipeStream extends EventEmitter {
  constructor() { super(); this.encoding = null }
  setEncoding(enc) { this.encoding = enc; return this }
  push(data) {
    this.emit('data', this.encoding ? String(data) : Buffer.from(String(data)))
  }
}

export class ChildProcess extends EventEmitter {
  constructor(handle) {
    super()
    this.pid = handle.pid
    this.stdout = new PipeStream()
    this.stderr = new PipeStream()
    this.stdin = {
      write: (data) => { handle.writeStdin(String(data)); return true },
      end: (data) => {
        if (data != null) handle.writeStdin(String(data))
        handle.closeStdin()
      }
    }
    this._handle = handle
    handle.onStdout((data) => this.stdout.push(data))
    handle.onStderr((data) => this.stderr.push(data))
    handle.onMessage?.((data) => this.emit('message', data))
    handle.onExit((code) => {
      this.exitCode = code
      this.emit('exit', code, null)
      this.emit('close', code, null)
    })
  }
  kill() { this._handle.kill(); return true }
  send(data) { this._handle.postMessage(data); return true }
}

function syncChildError(api) {
  const e = new Error(
    `ERR_NOT_SUPPORTED: ${api} は未対応（親スレッドをブロックすると ` +
    '子への FS プロキシ処理が止まりデッドロックするため。非同期版を使うこと）')
  e.code = 'ERR_NOT_SUPPORTED'
  return e
}

export function createChildProcess({ spawnHost, fsSync, getCwd, getEnv, trackActive }) {
  const path = createPath(getCwd)

  function launchNode(args, options = {}) {
    // args: [scriptPath, ...rest] または ['-e', code, ...rest]
    let code, filename, argv
    if (args[0] === '-e' || args[0] === '--eval') {
      code = args[1] ?? ''
      filename = `${options.cwd ?? getCwd()}/[eval]`
      argv = args.slice(2)
    } else if (args[0] != null) {
      filename = path.resolve(options.cwd ?? getCwd(), args[0])
      code = decoder.decode(fsSync.readFile(filename))
      argv = args.slice(1)
    } else {
      code = ''
      filename = `${options.cwd ?? getCwd()}/[eval]`
      argv = []
    }
    if (spawnHost == null) {
      const e = new Error(
        'ERR_NOT_SUPPORTED: child_process の起動先（spawnHost）が無い環境')
      e.code = 'ERR_NOT_SUPPORTED'
      throw e
    }
    const done = trackActive?.()
    const handle = spawnHost({
      code, filename, argv,
      cwd: options.cwd ?? getCwd(),
      env: options.env ?? getEnv(),
      ipc: options.ipc ?? false,
      stdinData: options.input != null ? String(options.input) : undefined
    })
    const child = new ChildProcess(handle)
    child.on('exit', () => done?.())
    return child
  }

  function spawn(command, args = [], options = {}) {
    if (Array.isArray(args)) { /* ok */ } else { options = args; args = [] }
    const isNode = command === 'node' || command === 'nodejs' ||
      command.endsWith('/node') || command === globalThis.process?.execPath
    if (!isNode) {
      // Node の ENOENT 相当: error イベント + close(127)
      const child = new EventEmitter()
      child.pid = undefined
      child.stdout = new PipeStream()
      child.stderr = new PipeStream()
      child.stdin = { write: () => false, end: () => {} }
      child.kill = () => false
      queueMicrotask(() => {
        const e = new Error(`spawn ${command} ENOENT`)
        e.code = 'ENOENT'
        child.emit('error', e)
        child.emit('close', 127, null)
      })
      return child
    }
    return launchNode(args, options)
  }

  function execFile(file, args, options, callback) {
    if (typeof args === 'function') { callback = args; args = []; options = {} }
    if (typeof options === 'function') { callback = options; options = {} }
    const child = spawn(file, args ?? [], options ?? {})
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d })
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d })
    let settled = false
    child.on('error', (e) => {
      if (settled) return
      settled = true
      callback?.(e, stdout, stderr)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      if (code === 0) callback?.(null, stdout, stderr)
      else {
        const e = new Error(`Command failed: ${file} ${(args ?? []).join(' ')}\n${stderr}`)
        e.code = code
        callback?.(e, stdout, stderr)
      }
    })
    return child
  }

  function exec(command, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    // シェルは無い。単純な空白分割のみ（クォート・パイプ等は未対応）。
    const parts = String(command).trim().split(/\s+/)
    return execFile(parts[0], parts.slice(1), options ?? {}, callback)
  }

  function fork(modulePath, args = [], options = {}) {
    if (!Array.isArray(args)) { options = args; args = [] }
    return launchNode([modulePath, ...args], { ...options, ipc: true })
  }

  return {
    spawn, execFile, exec, fork,
    spawnSync: () => { throw syncChildError('spawnSync') },
    execFileSync: () => { throw syncChildError('execFileSync') },
    execSync: () => { throw syncChildError('execSync') }
  }
}

export function createWorkerThreads({ spawnHost, fsSync, getCwd, getEnv, trackActive, isMainThread, parentPort, workerData }) {
  const path = createPath(getCwd)
  class Worker extends EventEmitter {
    constructor(filename, options = {}) {
      super()
      let code, resolved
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
      const done = trackActive?.()
      this._handle = spawnHost({
        code, filename: resolved, argv: options.argv ?? [],
        cwd: getCwd(), env: options.env ?? getEnv(),
        workerData: options.workerData, ipc: true, workerThread: true
      })
      this.threadId = this._handle.pid
      this._handle.onMessage?.((data) => this.emit('message', data))
      this._handle.onStdout((data) => this.emit('stdout-data', data))
      this._handle.onStderr((data) => this.emit('stderr-data', data))
      this._handle.onExit((code) => {
        done?.()
        this.emit('exit', code)
      })
      queueMicrotask(() => this.emit('online'))
    }
    postMessage(data) { this._handle.postMessage(data) }
    terminate() {
      this._handle.kill()
      return Promise.resolve(1)
    }
  }
  return {
    Worker,
    isMainThread: isMainThread ?? true,
    parentPort: parentPort ?? null,
    workerData: workerData ?? null,
    threadId: 0
  }
}

// ---------------------------------------------------------------------------
// ランタイム組み立て
// ---------------------------------------------------------------------------

export function createNodeRuntime({
  fsSync, fsAsync, cwd = '/', argv = [], env = {}, pid = 1, filename,
  stdout, stderr, spawnHost, isMainThread = true, parentPort = null,
  workerData = null, onExit, stdin
}) {
  let currentCwd = cwd
  const getCwd = () => currentCwd
  const path = createPath(getCwd)
  const fs = createNodeFs({ fsSync, fsAsync, getCwd, stdin })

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
  const waitIdle = () => active === 0
    ? Promise.resolve()
    : new Promise((r) => idleWaiters.push(r))

  const timerDone = new Map()
  const armTimer = (fn, ms, args) => {
    const done = trackActive()
    const id = setTimeout(() => {
      timerDone.delete(id)
      done()
      fn(...args)
    }, ms)
    timerDone.set(id, done)
    return id
  }
  const disarmTimer = (id) => {
    clearTimeout(id)
    const done = timerDone.get(id)
    if (done != null) {
      timerDone.delete(id)
      done()
    }
  }
  const timers = {
    setTimeout: (fn, ms, ...args) => armTimer(fn, ms, args),
    clearTimeout: disarmTimer,
    setInterval: (fn, ms, ...args) => setInterval(fn, ms, ...args),
    clearInterval: (id) => clearInterval(id),
    setImmediate: (fn, ...args) => armTimer(fn, 0, args),
    clearImmediate: disarmTimer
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
      const r = origEmit(event, ...args)
      if (event === 'end') {
        stdinEnded = true
        updateStdinActive()
      }
      return r
    }
  }
  stdinStream.readable = true
  stdinStream.isTTY = false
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
    const timer = setInterval(() => {
      if (ended) return
      const chunk = stdin.readAvailable?.(65536) ?? new Uint8Array(0)
      if (chunk.length > 0) {
        stdinStream.emit('data',
          stdinEncoding ? decoder.decode(chunk) : chunk)
      }
      if (stdin.eof && (stdin.available ?? 0) === 0) {
        ended = true
        clearInterval(timer)
        stdinStream.emit('end')
      }
    }, 5)
    timer.unref?.()
  }

  const processShim = new EventEmitter()
  Object.assign(processShim, {
    argv: filename != null ? ['node', filename, ...argv] : ['node', ...argv],
    env, pid,
    execPath: 'node',
    platform: 'browser',
    arch: 'wasm32',
    version: 'v0.0.0-async-vfs',
    versions: { node: '0.0.0-async-vfs' },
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
    stdout: { write: (data) => { stdout.write(data); return true } },
    stderr: { write: (data) => { stderr.write(data); return true } },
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

  const consoleShim = {
    log: (...args) => stdout.write(args.map(formatArg).join(' ') + '\n'),
    info: (...args) => stdout.write(args.map(formatArg).join(' ') + '\n'),
    error: (...args) => stderr.write(args.map(formatArg).join(' ') + '\n'),
    warn: (...args) => stderr.write(args.map(formatArg).join(' ') + '\n')
  }
  function formatArg(a) {
    if (typeof a === 'string') return a
    if (a instanceof Error) return a.stack ?? String(a)
    try { return JSON.stringify(a) ?? String(a) } catch { return String(a) }
  }

  const childProcess = createChildProcess({
    spawnHost, fsSync, getCwd, getEnv: () => env, trackActive
  })
  const workerThreads = createWorkerThreads({
    spawnHost, fsSync, getCwd, getEnv: () => env, trackActive,
    isMainThread, parentPort: ipcPort, workerData
  })

  const util = {
    promisify: (fn) => (...args) => new Promise((resolve, reject) => {
      fn(...args, (err, ...rest) => err ? reject(err) : resolve(rest[0]))
    }),
    format: (...args) => args.map(formatArg).join(' '),
    inspect: (v) => formatArg(v),
    types: { isPromise: (v) => v instanceof Promise }
  }
  const os = {
    platform: () => 'browser',
    arch: () => 'wasm32',
    hostname: () => 'async-vfs',
    homedir: () => '/home/user',
    tmpdir: () => '/tmp',
    cpus: () => Array.from(
      { length: globalThis.navigator?.hardwareConcurrency ?? 4 },
      () => ({ model: 'wasm', speed: 0, times: {} })),
    totalmem: () => 0,
    freemem: () => 0,
    EOL: '\n'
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
  addBuiltin('events', { EventEmitter, default: EventEmitter })
  addBuiltin('util', util)
  addBuiltin('os', os)
  addBuiltin('child_process', childProcess)
  addBuiltin('worker_threads', workerThreads)
  addBuiltin('buffer', { Buffer })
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

  const moduleSystem = createModuleSystem({
    fsSync, builtins, getCwd,
    globals: { process: processShim, console: consoleShim, ...timers }
  })

  async function run(code, inputFilename) {
    // エントリも symlink 経由なら実パスにする（[eval] 等の仮想名はそのまま）
    let filename = inputFilename
    try {
      filename = moduleSystem.canonicalize(inputFilename) ?? inputFilename
    } catch (e) {
      if (e.code === 'ELOOP') throw e
    }
    const entryDir = path.dirname(filename)
    const require = moduleSystem.makeRequire(entryDir)
    const mod = { exports: {}, filename, id: filename }
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
    const fn = new AsyncFunction(
      'exports', 'require', 'module', '__filename', '__dirname',
      'process', 'console', 'Buffer', 'setTimeout', 'clearTimeout',
      'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate',
      code)
    try {
      await fn(mod.exports, require, mod, filename, entryDir,
        processShim, consoleShim, Buffer,
        timers.setTimeout, timers.clearTimeout,
        timers.setInterval, timers.clearInterval,
        timers.setImmediate, timers.clearImmediate)
    } catch (e) {
      if (e?.__processExit != null) return e.__processExit
      throw e
    }
    await waitIdle()
    return processShim.exitCode ?? 0
  }

  return {
    fs, path, process: processShim, console: consoleShim, Buffer,
    builtins, moduleSystem, timers, stdinStream,
    require: moduleSystem.makeRequire(currentCwd),
    run, waitIdle, trackActive,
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
