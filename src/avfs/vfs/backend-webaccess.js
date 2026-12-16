// /mnt WebAccess マウントプロバイダ。
//
// File System Access API の FileSystemDirectoryHandle を AsyncVFS の
// マウントとして接続する（Chromium 系のみ）。実フォルダを編集する形で、
// ファイル実体はホスト側にある。
//
// 権限: ハンドル取得（showDirectoryPicker）と requestPermission は
// ユーザージェスチャが要るためメインスレッド側の責務。取得済み
// ハンドルは structured clone でデーモン Worker へ渡せる。
// デーモン側では queryPermission で確認し、未許可なら EACCES を返す
// （ホストへ再取得を促す。デーモンから request はしない）。
//
// 外部変更検出: ポーリングで (path,size,mtime) スナップショットを
// 比較し、差分を onExternalChange へ流す。FileSystemObserver が
// 使える環境でも、互換性のため現状はポーリングに統一する。
//
// 制限: symlink / chmod / utimes / hardlink は API に無いため EPERM。
// 書き込みは createWritable({keepExistingData:true}) の位置書きで、
// close 時に確定する（開いている間の他プロセス可視性は保証しない）。
import { fsError } from './errors.js'
import { basename, dirname, normalizePath } from './paths.js'

const KIND_MODE = { file: 0o100644, directory: 0o040755 }

function mapDomError(e, path) {
  switch (e?.name) {
    case 'NotFoundError': return fsError('ENOENT', path)
    case 'NotAllowedError': return fsError('EACCES', path)
    case 'TypeMismatchError': return fsError('ENOTDIR', path)
    case 'InvalidModificationError': return fsError('ENOTEMPTY', path)
    case 'QuotaExceededError': return fsError('ENOSPC', path)
    default: return e?.code != null ? e : fsError('EIO', path)
  }
}

export class WebAccessProvider {
  #root
  #handles = new Map() // id -> {rel, fileHandle, writable}
  #nextHandle = 1
  #inoByPath = new Map()
  #nextIno = 1
  #pollTimer = null
  #snapshot = null
  onExternalChange = null
  watchExternal = true

  constructor(directoryHandle) {
    this.#root = directoryHandle
  }

  /** 権限状態を確認する。'granted' 以外は EACCES。 */
  async ensurePermission(write = false) {
    if (typeof this.#root.queryPermission !== 'function') return
    const state = await this.#root.queryPermission(
      { mode: write ? 'readwrite' : 'read' })
    if (state !== 'granted') throw fsError('EACCES', '/')
  }

  #ino(rel) {
    let ino = this.#inoByPath.get(rel)
    if (ino == null) {
      ino = 0x40000000 + this.#nextIno++
      this.#inoByPath.set(rel, ino)
    }
    return ino
  }

  async #dirHandle(rel, { create = false } = {}) {
    let dir = this.#root
    for (const part of normalizePath(rel).split('/').filter(Boolean)) {
      try {
        dir = await dir.getDirectoryHandle(part, { create })
      } catch (e) {
        throw mapDomError(e, rel)
      }
    }
    return dir
  }

  async #entryHandle(rel, { create = false } = {}) {
    const p = normalizePath(rel)
    if (p === '/') return { handle: this.#root, kind: 'directory' }
    const parent = await this.#dirHandle(dirname(p))
    const name = basename(p)
    try {
      return { handle: await parent.getFileHandle(name, { create }), kind: 'file' }
    } catch (e) {
      if (create) throw mapDomError(e, rel)
      try {
        return { handle: await parent.getDirectoryHandle(name), kind: 'directory' }
      } catch {
        throw mapDomError(e, rel)
      }
    }
  }

  async stat(rel) {
    await this.ensurePermission(false)
    const { handle, kind } = await this.#entryHandle(rel)
    if (kind === 'directory') {
      return {
        ino: this.#ino(normalizePath(rel)), kind, size: 0,
        mode: KIND_MODE.directory, mtimeMs: 0, ctimeMs: 0, nlink: 2, version: 1
      }
    }
    const file = await handle.getFile()
    return {
      ino: this.#ino(normalizePath(rel)), kind, size: file.size,
      mode: KIND_MODE.file, mtimeMs: file.lastModified,
      ctimeMs: file.lastModified, nlink: 1, version: file.lastModified
    }
  }

  async readdir(rel, cursor = 0, limit = 1000) {
    await this.ensurePermission(false)
    const dir = await this.#dirHandle(rel)
    const all = []
    for await (const [name, handle] of dir.entries()) {
      all.push({ name, kind: handle.kind === 'directory' ? 'directory' : 'file' })
    }
    all.sort((a, b) => a.name.localeCompare(b.name))
    const slice = all.slice(cursor, cursor + limit)
    const base = normalizePath(rel)
    const entries = slice.map((e) => ({
      ...e, ino: this.#ino(base === '/' ? `/${e.name}` : `${base}/${e.name}`)
    }))
    const next = cursor + slice.length
    return { entries, nextCursor: next < all.length ? next : null }
  }

  async open(rel, flags = {}) {
    const wantWrite = flags.write === true || flags.append === true
    await this.ensurePermission(wantWrite || flags.create === true)
    const p = normalizePath(rel)
    let entry
    try {
      entry = await this.#entryHandle(p, { create: flags.create === true })
    } catch (e) {
      if (e.code === 'ENOENT' && flags.create) throw e
      throw e
    }
    if (entry.kind === 'directory') {
      if (wantWrite) throw fsError('EISDIR', rel)
      const id = this.#nextHandle++
      this.#handles.set(id, { rel: p, directory: true })
      return { handle: id, ino: this.#ino(p), size: 0 }
    }
    if (flags.create && flags.exclusive) {
      // create:true で既存が返るため、サイズ 0 以外は存在したとみなす
      // （厳密な排他は API では保証できない）
      const file = await entry.handle.getFile()
      if (file.size > 0) throw fsError('EEXIST', rel)
    }
    const id = this.#nextHandle++
    const file = await entry.handle.getFile()
    this.#handles.set(id, { rel: p, fileHandle: entry.handle, writable: null })
    return { handle: id, ino: this.#ino(p), size: file.size }
  }

  #desc(handle) {
    const desc = this.#handles.get(handle)
    if (desc == null) throw fsError('EBADF')
    return desc
  }

  async #writable(desc) {
    if (desc.writable == null) {
      desc.writable = await desc.fileHandle.createWritable(
        { keepExistingData: true })
    }
    return desc.writable
  }

  async pread(handle, offset, length) {
    const desc = this.#desc(handle)
    if (desc.directory) throw fsError('EISDIR', desc.rel)
    // 未確定の書き込みがある場合は先に確定してから読む
    if (desc.writable != null) {
      await desc.writable.close()
      desc.writable = null
    }
    const file = await desc.fileHandle.getFile()
    return new Uint8Array(
      await file.slice(offset, offset + length).arrayBuffer())
  }

  async pwrite(handle, offset, bytes) {
    const desc = this.#desc(handle)
    if (desc.directory) throw fsError('EISDIR', desc.rel)
    const writable = await this.#writable(desc)
    await writable.write({ type: 'write', position: offset, data: bytes })
    return bytes.length
  }

  async truncateHandle(handle, length) {
    const desc = this.#desc(handle)
    const writable = await this.#writable(desc)
    await writable.truncate(length)
  }

  async fsync(handle) {
    const desc = this.#desc(handle)
    if (desc.writable != null) {
      await desc.writable.close()
      desc.writable = null
    }
  }

  async fstat(handle) {
    const desc = this.#desc(handle)
    if (desc.writable != null) await this.fsync(handle)
    return this.stat(desc.rel)
  }

  async close(handle) {
    const desc = this.#desc(handle)
    this.#handles.delete(handle)
    if (desc.writable != null) await desc.writable.close()
  }

  async mkdir(rel) {
    await this.ensurePermission(true)
    const p = normalizePath(rel)
    try {
      await this.stat(p)
      throw fsError('EEXIST', rel)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await this.#dirHandle(p, { create: true })
  }

  async unlink(rel) {
    await this.ensurePermission(true)
    const st = await this.stat(rel)
    if (st.kind === 'directory') throw fsError('EISDIR', rel)
    const parent = await this.#dirHandle(dirname(normalizePath(rel)))
    try {
      await parent.removeEntry(basename(normalizePath(rel)))
    } catch (e) {
      throw mapDomError(e, rel)
    }
  }

  async rmdir(rel) {
    await this.ensurePermission(true)
    const st = await this.stat(rel)
    if (st.kind !== 'directory') throw fsError('ENOTDIR', rel)
    const { entries } = await this.readdir(rel, 0, 1)
    if (entries.length > 0) throw fsError('ENOTEMPTY', rel)
    const parent = await this.#dirHandle(dirname(normalizePath(rel)))
    try {
      await parent.removeEntry(basename(normalizePath(rel)))
    } catch (e) {
      throw mapDomError(e, rel)
    }
  }

  async rename(fromRel, toRel) {
    await this.ensurePermission(true)
    const from = normalizePath(fromRel)
    const to = normalizePath(toRel)
    const { handle, kind } = await this.#entryHandle(from)
    // handle.move() があれば使う（Chromium 122+ 相当）
    if (typeof handle.move === 'function' && dirname(from) === dirname(to)) {
      try {
        await handle.move(basename(to))
        return
      } catch { /* コピー方式へ */ }
    }
    if (kind === 'file') {
      const file = await handle.getFile()
      const data = new Uint8Array(await file.arrayBuffer())
      const opened = await this.open(to, { write: true, create: true })
      try {
        await this.truncateHandle(opened.handle, 0)
        await this.pwrite(opened.handle, 0, data)
      } finally {
        await this.close(opened.handle)
      }
      await this.unlink(from)
      return
    }
    // ディレクトリは再帰コピー＋削除
    await this.mkdir(to)
    const { entries } = await this.readdir(from, 0, Number.MAX_SAFE_INTEGER)
    for (const entry of entries) {
      await this.rename(`${from}/${entry.name}`, `${to}/${entry.name}`)
    }
    await this.rmdir(from)
  }

  // symlink / link / chmod / utimes は core 側で EPERM になる（未実装）

  // --- 外部変更ポーリング ---

  async #takeSnapshot() {
    const snap = new Map()
    const walk = async (dir, rel) => {
      for await (const [name, handle] of dir.entries()) {
        const childRel = rel === '/' ? `/${name}` : `${rel}/${name}`
        if (handle.kind === 'directory') {
          snap.set(childRel, 'dir')
          await walk(handle, childRel)
        } else {
          const file = await handle.getFile()
          snap.set(childRel, `${file.size}:${file.lastModified}`)
        }
      }
    }
    await walk(this.#root, '/')
    return snap
  }

  /** ポーリング開始。差分は onExternalChange(rel, type) へ流す。 */
  startPolling(intervalMs = 3000) {
    if (this.#pollTimer != null) return
    const tick = async () => {
      try {
        const next = await this.#takeSnapshot()
        if (this.#snapshot != null) {
          for (const [rel, sig] of next) {
            if (!this.#snapshot.has(rel)) this.onExternalChange?.(rel, 'create')
            else if (this.#snapshot.get(rel) !== sig) {
              this.onExternalChange?.(rel, 'change')
            }
          }
          for (const rel of this.#snapshot.keys()) {
            if (!next.has(rel)) this.onExternalChange?.(rel, 'delete')
          }
        }
        this.#snapshot = next
      } catch { /* 権限失効等は次回に委ねる */ }
    }
    tick()
    this.#pollTimer = setInterval(tick, intervalMs)
    this.#pollTimer.unref?.()
  }

  dispose() {
    if (this.#pollTimer != null) clearInterval(this.#pollTimer)
    this.#pollTimer = null
  }
}

// --- ハンドル永続化・再許可（メインスレッド側ヘルパー） ---
// DirectoryHandle は structured clone 可能で IndexedDB に保存できる。
// 再訪時は queryPermission が 'prompt' になるため、ユーザージェスチャ
// 内で requestPermission を呼ぶ再許可 UI が必要になる。

function openHandleDb(dbName) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1)
    req.onupgradeneeded = () => req.result.createObjectStore('handles')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function idbOp(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', mode)
    const req = fn(tx.objectStore('handles'))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** DirectoryHandle を IndexedDB へ保存する（再訪時の復元用）。 */
export async function saveDirectoryHandle(key, handle,
    { dbName = 'async-vfs-webaccess' } = {}) {
  const db = await openHandleDb(dbName)
  try { await idbOp(db, 'readwrite', (s) => s.put(handle, key)) }
  finally { db.close() }
}

/** 保存済み DirectoryHandle を読む。無ければ null。 */
export async function loadDirectoryHandle(key,
    { dbName = 'async-vfs-webaccess' } = {}) {
  const db = await openHandleDb(dbName)
  try { return await idbOp(db, 'readonly', (s) => s.get(key)) ?? null }
  finally { db.close() }
}

/**
 * 権限状態を返し、'prompt' の場合は再許可を要求する。
 * requestPermission はユーザージェスチャ内でのみ成功するため、
 * ボタンクリック等のハンドラから呼ぶこと。
 * 戻り値: 'granted' | 'denied' | 'prompt'（要求しなかった場合）
 */
export async function ensureHandlePermission(handle,
    { write = true, request = true } = {}) {
  const mode = write ? 'readwrite' : 'read'
  if (typeof handle.queryPermission !== 'function') return 'granted'
  let state = await handle.queryPermission({ mode })
  if (state === 'prompt' && request &&
      typeof handle.requestPermission === 'function') {
    state = await handle.requestPermission({ mode })
  }
  return state
}

/**
 * 実ピッカーでフォルダを選ばせ、IndexedDB へ保存して返す。
 * ユーザージェスチャ内で呼ぶこと。キャンセル（AbortError）は
 * null を返す。picker はテスト用に差し替え可能（既定は
 * globalThis.showDirectoryPicker。無い環境では TypeError）。
 */
export async function pickAndSaveDirectoryHandle(key,
    { dbName, picker, pickerOptions, save = saveDirectoryHandle } = {}) {
  const pick = picker ?? globalThis.showDirectoryPicker
  if (typeof pick !== 'function') {
    throw new TypeError(
      'showDirectoryPicker unavailable (File System Access API required)')
  }
  let handle
  try {
    handle = await pick(pickerOptions)
  } catch (e) {
    if (e?.name === 'AbortError') return null
    throw e
  }
  await save(key, handle, { dbName })
  return handle
}

/**
 * 保存済みハンドルを復元し、権限状態を確認する。
 * 再訪時は 'prompt' になることがあるため、ユーザージェスチャ内で
 * request:true（既定）で再許可を要求できる。ジェスチャ外では
 * request:false で状態だけ見て、UI のボタン押下時に再度呼ぶ。
 * 戻り値: { handle, permission }（保存が無ければ handle:null）
 */
export async function restoreDirectoryHandle(key,
    { dbName, write = true, request = true,
      load = loadDirectoryHandle } = {}) {
  const handle = await load(key, { dbName })
  if (handle == null) return { handle: null, permission: null }
  const permission = await ensureHandlePermission(
    handle, { write, request })
  return { handle, permission }
}
