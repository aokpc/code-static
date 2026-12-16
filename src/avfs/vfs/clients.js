// AsyncFsClient（MessagePort RPC）と SyncFsClient（SAB 同期 RPC）。
// どちらも同じ操作列を持ち、パスは cwd 基準で絶対化してから送る。
// 大きい読み書きと readdir はチャネル容量に合わせて分割する。
import { deserializeError } from './errors.js'
import { resolvePath } from './paths.js'
import { CHUNK_BYTES, syncCall } from './protocol.js'

const SIMPLE_OPS = [
  'stat', 'lstat', 'statMany', 'readlink', 'open', 'close', 'seek',
  'truncateHandle', 'truncate', 'fsync', 'fstat', 'mkdir', 'unlink',
  'rmdir', 'rename', 'link', 'symlink', 'chmod', 'utimes', 'lock', 'unlock'
]
// 引数のうちパスである位置（絶対化対象）。op -> 引数index配列
const PATH_ARGS = {
  stat: [0], lstat: [0], readlink: [0], open: [0], truncate: [0],
  mkdir: [0], unlink: [0], rmdir: [0], rename: [0, 1], link: [1],
  symlink: [1], chmod: [0], utimes: [0]
}

function absolutize(cwd, op, args) {
  const idx = PATH_ARGS[op]
  if (idx == null) return args
  const out = [...args]
  for (const i of idx) out[i] = resolvePath(cwd, out[i])
  return out
}

function concatBytes(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.length }
  return out
}

/** 同期ゲスト用クライアント。Worker 内でのみ使える（Atomics.wait）。 */
export class SyncFsClient {
  #sab
  cwd

  constructor(sab, cwd = '/') {
    this.#sab = sab
    this.cwd = cwd
  }

  callRaw(op, args, binary) {
    const { json, binary: resBin } = syncCall(
      this.#sab, { op, args: absolutize(this.cwd, op, args) }, binary)
    if (!json.ok) throw deserializeError(json.error)
    return { result: json.result, binary: resBin }
  }

  pread(handle, offset, length) {
    const chunks = []
    let done = 0
    while (done < length) {
      const want = Math.min(CHUNK_BYTES, length - done)
      const { binary } = this.callRaw('pread', [handle, offset + done, want])
      if (binary.length === 0) break
      chunks.push(binary)
      done += binary.length
      if (binary.length < want) break
    }
    return concatBytes(chunks)
  }

  read(handle, length) {
    const chunks = []
    let done = 0
    while (done < length) {
      const want = Math.min(CHUNK_BYTES, length - done)
      const { binary } = this.callRaw('read', [handle, want])
      if (binary.length === 0) break
      chunks.push(binary)
      done += binary.length
      if (binary.length < want) break
    }
    return concatBytes(chunks)
  }

  pwrite(handle, offset, data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    let done = 0
    while (done < bytes.length) {
      const chunk = bytes.subarray(done, done + CHUNK_BYTES)
      const { result } = this.callRaw('pwrite', [handle, offset + done], chunk)
      done += result
    }
    return done
  }

  write(handle, data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    let done = 0
    while (done < bytes.length) {
      const chunk = bytes.subarray(done, done + CHUNK_BYTES)
      const { result } = this.callRaw('write', [handle], chunk)
      done += result
    }
    return done
  }

  readdir(path) {
    const abs = resolvePath(this.cwd, path)
    const entries = []
    let cursor = 0
    for (;;) {
      const { result } = this.callRaw('readdir', [abs, cursor, 500])
      entries.push(...result.entries)
      if (result.nextCursor == null) return entries
      cursor = result.nextCursor
    }
  }

  readFile(path) {
    const handle = this.open(path, { read: true })
    try {
      const st = this.fstat(handle)
      return this.pread(handle, 0, st.size)
    } finally {
      this.close(handle)
    }
  }

  writeFile(path, data) {
    const handle = this.open(path, { write: true, create: true, truncate: true })
    try {
      this.write(handle, data)
    } finally {
      this.close(handle)
    }
  }

  exists(path) {
    try {
      this.stat(path)
      return true
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  }
}

for (const op of SIMPLE_OPS) {
  SyncFsClient.prototype[op] = function (...args) {
    return this.callRaw(op, args).result
  }
}

/** 非同期利用者用クライアント。port は MessagePort 互換オブジェクト。 */
export class AsyncFsClient {
  #port
  #nextId = 1
  #pending = new Map()
  #watchHandlers = new Map()
  cwd

  constructor(port, cwd = '/') {
    this.#port = port
    this.cwd = cwd
    const onMessage = (event) => {
      const msg = event.data ?? event
      if (msg.type === 'watch-event') {
        this.#watchHandlers.get(msg.watchId)?.(msg.event)
        return
      }
      const entry = this.#pending.get(msg.id)
      if (entry == null) return
      this.#pending.delete(msg.id)
      if (msg.ok) entry.resolve({ result: msg.result, binary: msg.binary })
      else entry.reject(deserializeError(msg.error))
    }
    if (typeof port.addEventListener === 'function') {
      port.addEventListener('message', onMessage)
      port.start?.()
    } else {
      port.onmessage = onMessage
    }
  }

  callRaw(op, args, binary) {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      const msg = { id, op, args: absolutize(this.cwd, op, args), binary }
      const transfer = binary instanceof Uint8Array && binary.byteOffset === 0 &&
        binary.buffer.byteLength === binary.byteLength ? [binary.buffer] : []
      this.#port.postMessage(msg, transfer)
    })
  }

  async pread(handle, offset, length) {
    const chunks = []
    let done = 0
    while (done < length) {
      const want = Math.min(CHUNK_BYTES, length - done)
      const { binary } = await this.callRaw('pread', [handle, offset + done, want])
      if (binary.length === 0) break
      chunks.push(binary)
      done += binary.length
      if (binary.length < want) break
    }
    return concatBytes(chunks)
  }

  async read(handle, length) {
    const chunks = []
    let done = 0
    while (done < length) {
      const want = Math.min(CHUNK_BYTES, length - done)
      const { binary } = await this.callRaw('read', [handle, want])
      if (binary.length === 0) break
      chunks.push(binary)
      done += binary.length
      if (binary.length < want) break
    }
    return concatBytes(chunks)
  }

  async pwrite(handle, offset, data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    let done = 0
    while (done < bytes.length) {
      const chunk = bytes.slice(done, done + CHUNK_BYTES)
      const { result } = await this.callRaw('pwrite', [handle, offset + done], chunk)
      done += result
    }
    return done
  }

  async write(handle, data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    let done = 0
    while (done < bytes.length) {
      const chunk = bytes.slice(done, done + CHUNK_BYTES)
      const { result } = await this.callRaw('write', [handle], chunk)
      done += result
    }
    return done
  }

  async readdir(path) {
    const abs = resolvePath(this.cwd, path)
    const entries = []
    let cursor = 0
    for (;;) {
      const { result } = await this.callRaw('readdir', [abs, cursor, 500])
      entries.push(...result.entries)
      if (result.nextCursor == null) return entries
      cursor = result.nextCursor
    }
  }

  async readFile(path) {
    const handle = await this.open(path, { read: true })
    try {
      const st = await this.fstat(handle)
      return await this.pread(handle, 0, st.size)
    } finally {
      await this.close(handle)
    }
  }

  async writeFile(path, data) {
    const handle = await this.open(path, { write: true, create: true, truncate: true })
    try {
      await this.write(handle, data)
    } finally {
      await this.close(handle)
    }
  }

  async exists(path) {
    try {
      await this.stat(path)
      return true
    } catch (e) {
      if (e.code === 'ENOENT') return false
      throw e
    }
  }

  /** watch 購読。解除関数を返す。 */
  async watch(path, options, cb) {
    const watchId = this.#nextId++
    this.#watchHandlers.set(watchId, cb)
    await this.callRaw('watch', [resolvePath(this.cwd, path), options ?? {}, watchId])
    return async () => {
      this.#watchHandlers.delete(watchId)
      await this.callRaw('unwatch', [watchId])
    }
  }
}

for (const op of SIMPLE_OPS) {
  AsyncFsClient.prototype[op] = async function (...args) {
    return (await this.callRaw(op, args)).result
  }
}
