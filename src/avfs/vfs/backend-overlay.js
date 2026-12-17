// rootfs overlay マウントプロバイダ。
//
// 読み取り専用下層（tar 展開 / 静的ツリー）＋書き込み上層
// （AsyncVFS、copy-on-write）のマージ。ELF/clang の sysroot を
// 下層に置き、生成物や変更だけ上層へ書く用途を想定する。
//
// - 下層ファイルへの書き込み・chmod・utimes は上層へコピーアップしてから行う
// - 下層ファイルの削除は上層に whiteout（.wh.<name>）を作る
// - readdir は下層＋上層をマージし、whiteout と .wh.* を隠す
// - ディレクトリの opaque 化（.wh..wh..opq）は未対応（下層の子は常に見える）
// - rename は対象ツリーを上層へ実体化してから上層内で rename する
import { AsyncVFS } from './core.js'
import { MemoryBackend } from './backend-memory.js'
import { fsError } from './errors.js'
import { basename, dirname, normalizePath } from './paths.js'

const KIND_MODE = { file: 0o100000, directory: 0o040000, symlink: 0o120000 }
const WHITEOUT_PREFIX = '.wh.'

function whiteoutPath(rel) {
  const dir = dirname(rel)
  return (dir === '/' ? '' : dir) + '/' + WHITEOUT_PREFIX + basename(rel)
}

/** ustar / GNU tar / pax（path 上書きのみ）を下層ツリーへ展開する。 */
export function parseTar(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const dec = new TextDecoder()
  const tree = new Map()
  const field = (off, len) =>
    dec.decode(data.slice(off, off + len)).replace(/\0.*$/, '').trim()
  const octal = (off, len) => {
    const s = field(off, len)
    return s === '' ? 0 : parseInt(s, 8)
  }
  let offset = 0
  let longName = null
  let paxPath = null
  while (offset + 512 <= data.length) {
    const header = data.slice(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    let name = field(offset, 100)
    const prefix = field(offset + 345, 155)
    if (prefix !== '') name = `${prefix}/${name}`
    const mode = octal(offset + 100, 8)
    const size = octal(offset + 124, 12)
    const mtimeMs = octal(offset + 136, 12) * 1000
    const type = String.fromCharCode(data[offset + 156] || 0x30)
    const linkName = field(offset + 157, 100)
    const body = data.slice(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'L') { // GNU longname
      longName = dec.decode(body).replace(/\0.*$/, '')
      continue
    }
    if (type === 'x' || type === 'g') { // pax
      const text = dec.decode(body)
      const m = text.match(/\d+ path=([^\n]*)\n/)
      if (m != null) paxPath = m[1]
      continue
    }
    if (longName != null) { name = longName; longName = null }
    if (paxPath != null) { name = paxPath; paxPath = null }
    const rel = normalizePath('/' + name.replace(/^\.\//, ''))
    if (rel === '/') continue
    if (type === '5') {
      tree.set(rel, { kind: 'directory', mode: mode || 0o755, mtimeMs })
    } else if (type === '2') {
      tree.set(rel, { kind: 'symlink', target: linkName, mode: 0o777, mtimeMs })
    } else if (type === '1') {
      const target = tree.get(normalizePath('/' + linkName.replace(/^\.\//, '')))
      if (target?.kind === 'file') {
        tree.set(rel, { kind: 'file', data: target.data, mode: mode || 0o644, mtimeMs })
      }
    } else if (type === '0' || type === '\0') {
      tree.set(rel, {
        kind: 'file', data: body.slice(), mode: mode || 0o644, mtimeMs
      })
    }
    // その他（デバイス等）は無視する
  }
  return tree
}

/** 静的ツリー（{path: {kind, data?, target?, mode?}}）を下層形式へ。 */
export function staticTree(entries) {
  const tree = new Map()
  const enc = new TextEncoder()
  for (const [path, node] of Object.entries(entries)) {
    const rel = normalizePath(path.startsWith('/') ? path : '/' + path)
    tree.set(rel, {
      kind: node.kind ?? 'file',
      data: node.data == null ? undefined
        : typeof node.data === 'string' ? enc.encode(node.data) : node.data,
      target: node.target,
      mode: node.mode ?? (node.kind === 'directory' ? 0o755 : 0o644),
      mtimeMs: node.mtimeMs ?? 0
    })
  }
  return tree
}

export class OverlayProvider {
  #lower // Map rel -> node（親ディレクトリ合成済み）
  #upper
  #session
  #mountPrefix // ゲスト絶対パスでのマウント先（例 '/usr'）。絶対リンク解決用
  #external // マウント外を指す絶対リンクの委譲先 {vfs, session}
  #handles = new Map()
  #nextHandle = 1
  #lowerIno = new Map()
  #lowerChildren = new Map() // dir -> Map(name -> {kind, ino})
  onExternalChange = null

  /**
   * @param {{lower: Map, upper?: AsyncVFS, mountPrefix?: string,
   *   external?: {vfs: AsyncVFS, session: object}}} options
   * lower は parseTar / staticTree の戻り値。upper 省略時はメモリ上層。
   * mountPrefix は絶対シンボリックリンクの解決に使う。マウント外を
   * 指すリンクは external（コア VFS）へ委譲する。external が無い
   * 場合は絶対リンクをマウント相対として扱う（単体利用時の従来互換）。
   */
  constructor({ lower, upper, mountPrefix = null, external = null }) {
    this.#mountPrefix = mountPrefix == null ? null : normalizePath(mountPrefix)
    this.#external = external
    this.#lower = new Map(lower)
    // 親ディレクトリを合成する
    for (const rel of [...this.#lower.keys()]) {
      let dir = dirname(rel)
      while (dir !== '/') {
        if (!this.#lower.has(dir)) {
          this.#lower.set(dir, { kind: 'directory', mode: 0o755, mtimeMs: 0 })
        }
        dir = dirname(dir)
      }
    }
    this.#upper = upper ?? new AsyncVFS({ backend: new MemoryBackend() })
    this.#session = this.#upper.createSession()
    let i = 1
    for (const rel of this.#lower.keys()) this.#lowerIno.set(rel, 0x20000000 + i++)
    // readdir 用の子索引。下層は不変なので構築時に1回だけ作る
    // （sysroot 下層は約2,500エントリあり、readdir ごとの全走査は
    // clang のヘッダ探索で律速になる）
    for (const [rel, node] of this.#lower) {
      const dir = dirname(rel)
      let children = this.#lowerChildren.get(dir)
      if (children == null) {
        children = new Map()
        this.#lowerChildren.set(dir, children)
      }
      children.set(basename(rel), {
        kind: node.kind, ino: this.#lowerIno.get(rel) ?? 0
      })
    }
  }

  async init() {
    await this.#upper.init()
  }

  get upper() { return this.#upper }
  get upperSession() { return this.#session }

  async #upperStat(rel) {
    try {
      return await this.#upper.lstat(this.#session, rel)
    } catch (e) {
      if (e.code === 'ENOENT') return null
      throw e
    }
  }

  async #isWhiteout(rel) {
    if (rel === '/') return false
    return (await this.#upperStat(whiteoutPath(rel))) != null
  }

  #lowerNode(rel) {
    if (rel === '/') return { kind: 'directory', mode: 0o755, mtimeMs: 0 }
    return this.#lower.get(rel) ?? null
  }

  #lowerStat(rel, node) {
    return {
      ino: this.#lowerIno.get(rel) ?? 0x20000000,
      kind: node.kind,
      size: node.kind === 'file' ? node.data.length
        : node.kind === 'symlink' ? node.target.length : 0,
      mode: KIND_MODE[node.kind] | node.mode,
      mtimeMs: node.mtimeMs, ctimeMs: node.mtimeMs,
      nlink: node.kind === 'directory' ? 2 : 1, version: 1
    }
  }

  /** 末尾リンクを辿らないマージ済み lstat（解決済みパス前提）。 */
  async #lstatMerged(rel) {
    const p = normalizePath(rel)
    const upper = await this.#upperStat(p)
    if (upper != null) return upper
    const node = this.#lowerNode(p)
    if (node == null) throw fsError('ENOENT', rel)
    // whiteout は下層エントリを隠すためだけにある。下層に無い
    // パスでは上層への問い合わせ自体を省略できる（ヘッダ探索の
    // 大量の ENOENT で効く）
    if (await this.#isWhiteout(p)) throw fsError('ENOENT', rel)
    return this.#lowerStat(p, node)
  }

  async #readlinkMerged(rel) {
    const p = normalizePath(rel)
    const upper = await this.#upperStat(p)
    if (upper != null) return this.#upper.readlink(this.#session, p)
    const node = this.#lowerNode(p)
    if (node == null) throw fsError('ENOENT', rel)
    if (await this.#isWhiteout(p)) throw fsError('ENOENT', rel)
    if (node.kind !== 'symlink') throw fsError('EINVAL', rel)
    return node.target
  }

  /** マウント外のゲスト絶対パスへ委譲すべきことを示すエラー。 */
  #redirect(guestPath) {
    const e = fsError('ENOENT', guestPath)
    e.redirectPath = normalizePath(guestPath)
    return e
  }

  /**
   * パス解決。途中コンポーネントの symlink（上層・下層とも）を辿り、
   * followLast の場合は末尾リンクも辿る。絶対リンクは mountPrefix
   * 配下ならマウント相対へ直し、マウント外なら #redirect を投げる
   * （呼び出し側が external へ委譲する）。戻り値は解決済み rel。
   */
  async #resolve(rel, followLast = true) {
    let parts = normalizePath(rel).split('/').filter(Boolean)
    const resolved = []
    let links = 0
    while (parts.length > 0) {
      const part = parts.shift()
      if (part === '.') continue
      if (part === '..') {
        resolved.pop()
        continue
      }
      const candidate = '/' + [...resolved, part].join('/')
      const isLast = parts.length === 0
      const st = await this.#lstatMerged(candidate)
      if (st.kind === 'symlink' && (followLast || !isLast)) {
        if (++links > 40) throw fsError('ELOOP', rel)
        const target = await this.#readlinkMerged(candidate)
        if (target.startsWith('/')) {
          const prefix = this.#mountPrefix
          if (prefix == null) {
            // 単体利用時: 絶対リンクはマウント相対として扱う
            resolved.length = 0
            parts = [...target.split('/').filter(Boolean), ...parts]
          } else if (target === prefix || target.startsWith(prefix + '/')) {
            resolved.length = 0
            parts = [
              ...target.slice(prefix.length).split('/').filter(Boolean),
              ...parts
            ]
          } else {
            throw this.#redirect(
              parts.length > 0 ? `${target}/${parts.join('/')}` : target)
          }
        } else {
          parts = [...target.split('/').filter((s) => s !== ''), ...parts]
        }
        continue
      }
      if (!isLast && st.kind !== 'directory') throw fsError('ENOTDIR', rel)
      resolved.push(part)
    }
    return '/' + resolved.join('/')
  }

  /** 親ディレクトリだけ解決した rel（作成・削除・rename 用）。 */
  async #resolveParent(rel) {
    const p = normalizePath(rel)
    if (p === '/') return p
    try {
      const parent = await this.#resolve(dirname(p), true)
      return (parent === '/' ? '' : parent) + '/' + basename(p)
    } catch (e) {
      if (e.redirectPath != null) {
        throw this.#redirect(`${e.redirectPath}/${basename(p)}`)
      }
      throw e
    }
  }

  /** redirect を external へ委譲し、無ければ ENOENT にする。 */
  async #externalCall(e, method, ...args) {
    if (e.redirectPath == null || this.#external == null) throw e
    return this.#external.vfs[method](
      this.#external.session, e.redirectPath, ...args)
  }

  async stat(rel) {
    try {
      return await this.#lstatMerged(await this.#resolve(rel, true))
    } catch (e) {
      return this.#externalCall(e, 'stat')
    }
  }

  async lstat(rel) {
    try {
      return await this.#lstatMerged(await this.#resolve(rel, false))
    } catch (e) {
      return this.#externalCall(e, 'lstat')
    }
  }

  async readlink(rel) {
    try {
      return await this.#readlinkMerged(await this.#resolve(rel, false))
    } catch (e) {
      return this.#externalCall(e, 'readlink')
    }
  }

  async #mergedChildren(rel) {
    const p = normalizePath(rel)
    const names = new Map(this.#lowerChildren.get(p) ?? [])
    // 上層の子（whiteout 適用）
    let cursor = 0
    for (;;) {
      let page
      try {
        page = await this.#upper.readdir(this.#session, p, cursor, 1000)
      } catch (e) {
        if (e.code === 'ENOENT') break
        throw e
      }
      for (const entry of page.entries) {
        if (entry.name.startsWith(WHITEOUT_PREFIX)) {
          names.delete(entry.name.slice(WHITEOUT_PREFIX.length))
        } else {
          names.set(entry.name, { kind: entry.kind, ino: entry.ino })
        }
      }
      if (page.nextCursor == null) break
      cursor = page.nextCursor
    }
    return names
  }

  async readdir(rel, cursor = 0, limit = 1000) {
    let resolved
    try {
      resolved = await this.#resolve(rel, true)
    } catch (e) {
      return this.#externalCall(e, 'readdir', cursor, limit)
    }
    const st = await this.#lstatMerged(resolved)
    if (st.kind !== 'directory') throw fsError('ENOTDIR', rel)
    const names = [...(await this.#mergedChildren(resolved)).entries()]
      .sort(([a], [b]) => a.localeCompare(b))
    const slice = names.slice(cursor, cursor + limit)
    const next = cursor + slice.length
    return {
      entries: slice.map(([name, v]) => ({ name, kind: v.kind, ino: v.ino })),
      nextCursor: next < names.length ? next : null
    }
  }

  async #ensureUpperParents(rel) {
    const parts = dirname(normalizePath(rel)).split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      try {
        await this.#upper.mkdir(this.#session, cur)
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
      // 親の whiteout があれば消す
      try {
        await this.#upper.unlink(this.#session, whiteoutPath(cur))
      } catch { /* 無ければよい */ }
    }
  }

  async #removeWhiteout(rel) {
    try {
      await this.#upper.unlink(this.#session, whiteoutPath(rel))
    } catch { /* 無ければよい */ }
  }

  /** 下層エントリを上層へ実体化する（ファイル/symlink/ディレクトリ）。 */
  async #copyUp(rel) {
    const p = normalizePath(rel)
    if ((await this.#upperStat(p)) != null) return
    const node = this.#lowerNode(p)
    if (node == null) throw fsError('ENOENT', rel)
    await this.#ensureUpperParents(p)
    await this.#removeWhiteout(p)
    if (node.kind === 'directory') {
      await this.#upper.mkdir(this.#session, p, node.mode)
    } else if (node.kind === 'symlink') {
      await this.#upper.symlink(this.#session, node.target, p)
    } else {
      const h = await this.#upper.open(this.#session, p,
        { write: true, create: true, mode: node.mode })
      try {
        if (node.data.length > 0) await this.#upper.write(this.#session, h, node.data)
      } finally {
        await this.#upper.close(this.#session, h)
      }
      if (node.mtimeMs) await this.#upper.utimes(this.#session, p, null, node.mtimeMs)
    }
  }

  /** ディレクトリ以下を再帰的に実体化する（rename 用）。 */
  async #copyUpTree(rel) {
    const p = normalizePath(rel)
    const st = await this.lstat(p)
    await this.#copyUp(p)
    if (st.kind === 'directory') {
      const children = await this.#mergedChildren(p)
      for (const name of children.keys()) {
        await this.#copyUpTree(p === '/' ? `/${name}` : `${p}/${name}`)
      }
    }
  }

  async #openExternal(guestPath, flags) {
    if (this.#external == null) throw fsError('ENOENT', guestPath)
    const handle = await this.#external.vfs.open(
      this.#external.session, guestPath, flags)
    const st = await this.#external.vfs.fstat(this.#external.session, handle)
    const id = this.#nextHandle++
    this.#handles.set(id, { type: 'external', handle, rel: guestPath })
    return { handle: id, ino: st.ino, size: st.size }
  }

  async open(rel, flags = {}) {
    let p
    try {
      p = await this.#resolve(rel, true)
    } catch (e) {
      if (e.redirectPath != null) return this.#openExternal(e.redirectPath, flags)
      if (e.code !== 'ENOENT' || !flags.create) throw e
      // 新規作成: 親を解決してから上層へ作る。末尾がリンク切れ
      // symlink の場合はリンク先へ作る（POSIX の O_CREAT 意味論）
      try {
        p = await this.#resolveParent(rel)
      } catch (e2) {
        if (e2.redirectPath != null) {
          return this.#openExternal(e2.redirectPath, flags)
        }
        throw e2
      }
      const lst = await this.#lstatMerged(p).catch(() => null)
      if (lst?.kind === 'symlink') {
        const target = await this.#readlinkMerged(p)
        if (target.startsWith('/')) {
          const prefix = this.#mountPrefix
          if (prefix != null &&
              target !== prefix && !target.startsWith(prefix + '/')) {
            return this.#openExternal(target, flags)
          }
          const targetRel = prefix == null
            ? normalizePath(target)
            : normalizePath(target.slice(prefix.length) || '/')
          return this.open(targetRel, flags)
        }
        return this.open(normalizePath(`${dirname(p)}/${target}`), flags)
      }
      if (lst != null && flags.exclusive) throw fsError('EEXIST', rel)
    }
    const wantWrite = flags.write === true || flags.append === true
    const upper = await this.#upperStat(p)
    if (upper == null) {
      let node = this.#lowerNode(p)
      if (node != null && await this.#isWhiteout(p)) node = null
      if (node == null) {
        if (!flags.create) throw fsError('ENOENT', rel)
        await this.#ensureUpperParents(p)
        await this.#removeWhiteout(p)
        // 上層で新規作成へ進む
      } else if (flags.create && flags.exclusive) {
        throw fsError('EEXIST', rel)
      } else if (node.kind === 'directory') {
        if (wantWrite) throw fsError('EISDIR', rel)
        const id = this.#nextHandle++
        this.#handles.set(id, { type: 'lower-dir', rel: p })
        return { handle: id, ino: this.#lowerIno.get(p) ?? 0, size: 0 }
      } else if (!wantWrite && !flags.truncate) {
        // 下層を直接読む（symlink は #resolve で解決済み）
        const data = node.data
        const id = this.#nextHandle++
        this.#handles.set(id, { type: 'lower', rel: p, data })
        return { handle: id, ino: this.#lowerIno.get(p) ?? 0, size: data.length }
      } else {
        await this.#copyUp(p) // copy-on-write
      }
    } else if (flags.create && flags.exclusive) {
      throw fsError('EEXIST', rel)
    }
    const handle = await this.#upper.open(this.#session, p, flags)
    const st = await this.#upper.fstat(this.#session, handle)
    const id = this.#nextHandle++
    this.#handles.set(id, { type: 'upper', handle, rel: p })
    return { handle: id, ino: st.ino, size: st.size }
  }

  #desc(handle) {
    const desc = this.#handles.get(handle)
    if (desc == null) throw fsError('EBADF')
    return desc
  }

  async pread(handle, offset, length) {
    const desc = this.#desc(handle)
    if (desc.type === 'lower') return desc.data.slice(offset, offset + length)
    if (desc.type === 'lower-dir') throw fsError('EISDIR', desc.rel)
    if (desc.type === 'external') {
      return this.#external.vfs.pread(
        this.#external.session, desc.handle, offset, length)
    }
    return this.#upper.pread(this.#session, desc.handle, offset, length)
  }

  async pwrite(handle, offset, bytes) {
    const desc = this.#desc(handle)
    if (desc.type === 'external') {
      return this.#external.vfs.pwrite(
        this.#external.session, desc.handle, offset, bytes)
    }
    if (desc.type !== 'upper') throw fsError('EROFS', desc.rel)
    return this.#upper.pwrite(this.#session, desc.handle, offset, bytes)
  }

  async truncateHandle(handle, length) {
    const desc = this.#desc(handle)
    if (desc.type === 'external') {
      return this.#external.vfs.truncateHandle(
        this.#external.session, desc.handle, length)
    }
    if (desc.type !== 'upper') throw fsError('EROFS', desc.rel)
    return this.#upper.truncateHandle(this.#session, desc.handle, length)
  }

  async fsync(handle) {
    const desc = this.#desc(handle)
    if (desc.type === 'upper') await this.#upper.fsync(this.#session, desc.handle)
    if (desc.type === 'external') {
      await this.#external.vfs.fsync(this.#external.session, desc.handle)
    }
  }

  async fstat(handle) {
    const desc = this.#desc(handle)
    if (desc.type === 'upper') return this.#upper.fstat(this.#session, desc.handle)
    if (desc.type === 'external') {
      return this.#external.vfs.fstat(this.#external.session, desc.handle)
    }
    return this.lstat(desc.rel)
  }

  async close(handle) {
    const desc = this.#desc(handle)
    this.#handles.delete(handle)
    if (desc.type === 'upper') await this.#upper.close(this.#session, desc.handle)
    if (desc.type === 'external') {
      await this.#external.vfs.close(this.#external.session, desc.handle)
    }
  }

  async mkdir(rel, mode = 0o755) {
    let p
    try {
      p = await this.#resolveParent(rel)
    } catch (e) {
      return this.#externalCall(e, 'mkdir', mode)
    }
    try {
      await this.lstat(p)
      throw fsError('EEXIST', rel)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await this.#ensureUpperParents(p)
    await this.#removeWhiteout(p)
    await this.#upper.mkdir(this.#session, p, mode)
  }

  async #whiteout(rel) {
    await this.#ensureUpperParents(rel)
    const h = await this.#upper.open(this.#session, whiteoutPath(rel),
      { write: true, create: true })
    await this.#upper.close(this.#session, h)
  }

  async unlink(rel) {
    let p
    try {
      p = await this.#resolveParent(rel)
    } catch (e) {
      return this.#externalCall(e, 'unlink')
    }
    const st = await this.lstat(p)
    if (st.kind === 'directory') throw fsError('EISDIR', rel)
    const upper = await this.#upperStat(p)
    if (upper != null) await this.#upper.unlink(this.#session, p)
    if (this.#lowerNode(p) != null) await this.#whiteout(p)
  }

  async rmdir(rel) {
    let p
    try {
      p = await this.#resolveParent(rel)
    } catch (e) {
      return this.#externalCall(e, 'rmdir')
    }
    const st = await this.lstat(p)
    if (st.kind !== 'directory') throw fsError('ENOTDIR', rel)
    const children = await this.#mergedChildren(p)
    if (children.size > 0) throw fsError('ENOTEMPTY', rel)
    const upper = await this.#upperStat(p)
    if (upper != null) {
      try {
        await this.#upper.rmdir(this.#session, p)
      } catch (e) {
        // 上層に whiteout 等が残っていて空でない場合はそのまま残す
        if (e.code !== 'ENOTEMPTY') throw e
      }
    }
    if (this.#lowerNode(p) != null && p !== '/') await this.#whiteout(p)
  }

  async rename(fromRel, toRel) {
    let from
    let to
    try {
      from = await this.#resolveParent(fromRel)
      to = await this.#resolveParent(toRel)
    } catch (e) {
      if (e.redirectPath != null) throw fsError('EXDEV', toRel)
      throw e
    }
    const srcStat = await this.lstat(from)
    // 宛先の既存エントリ処理
    try {
      const dstStat = await this.lstat(to)
      if (dstStat.kind === 'directory' && srcStat.kind !== 'directory') {
        throw fsError('EISDIR', toRel)
      }
      if (dstStat.kind !== 'directory' && srcStat.kind === 'directory') {
        throw fsError('ENOTDIR', toRel)
      }
      if (dstStat.kind === 'directory') await this.rmdir(to)
      else await this.unlink(to)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await this.#copyUpTree(from)
    await this.#ensureUpperParents(to)
    await this.#removeWhiteout(to)
    await this.#upper.rename(this.#session, from, to)
    if (this.#lowerNode(from) != null) await this.#whiteout(from)
  }

  async link(targetRel, rel) {
    let p
    let target
    try {
      p = await this.#resolveParent(rel)
      target = await this.#resolve(targetRel, true)
    } catch (e) {
      if (e.redirectPath != null) throw fsError('EXDEV', rel)
      throw e
    }
    try {
      await this.lstat(p)
      throw fsError('EEXIST', rel)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await this.#copyUp(target)
    await this.#ensureUpperParents(p)
    await this.#removeWhiteout(p)
    await this.#upper.link(this.#session, target, p)
  }

  async symlink(target, rel) {
    let p
    try {
      p = await this.#resolveParent(rel)
    } catch (e) {
      if (e.redirectPath == null || this.#external == null) throw e
      return this.#external.vfs.symlink(
        this.#external.session, target, e.redirectPath)
    }
    try {
      await this.lstat(p)
      throw fsError('EEXIST', rel)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    await this.#ensureUpperParents(p)
    await this.#removeWhiteout(p)
    await this.#upper.symlink(this.#session, target, p)
  }

  async chmod(rel, mode) {
    let p
    try {
      p = await this.#resolve(rel, true)
    } catch (e) {
      return this.#externalCall(e, 'chmod', mode)
    }
    await this.#copyUp(p)
    await this.#upper.chmod(this.#session, p, mode)
  }

  async utimes(rel, atimeMs, mtimeMs) {
    let p
    try {
      p = await this.#resolve(rel, true)
    } catch (e) {
      return this.#externalCall(e, 'utimes', atimeMs, mtimeMs)
    }
    await this.#copyUp(p)
    await this.#upper.utimes(this.#session, p, atimeMs, mtimeMs)
  }
}

/**
 * 既存 AsyncVFS のサブツリーを、OverlayProvider の上層として
 * 使える形へ写すアダプタ（第2段階 rootfs overlay 用）。
 *
 * デーモンは /usr /etc 等へ「下層=基本ファイル（rootfs-basics.js）、
 * 上層=このアダプタ経由の /home/user/.local/rootfs/<top>」を
 * overlay マウントする。apt/dpkg の書き込み先（rootfs ツリー）は
 * 従来どおりで、ゲストの /usr/... と同一実体を指す。ゲストが
 * /usr へ書いた変更も rootfs ツリーへ copy-on-write されるため、
 * legacy 経路・エディタからも同じ内容が見える（FS の正は1つ）。
 *
 * 上層ルート（rootfs/<top>）がまだ無い場合は空ディレクトリとして
 * 見せ、書き込み時に親ごと作成する。
 */
export class SubtreeVfs {
  #vfs
  #prefix
  #session

  constructor(vfs, prefix, session) {
    this.#vfs = vfs
    this.#prefix = normalizePath(prefix)
    this.#session = session ?? vfs.createSession()
  }

  async init() {}

  createSession() {
    return this.#session
  }

  #map(rel) {
    const p = normalizePath(rel)
    return p === '/' ? this.#prefix : this.#prefix + p
  }

  #rootStat() {
    return {
      ino: 0, kind: 'directory', size: 0, mode: 0o40755,
      mtimeMs: 0, ctimeMs: 0, nlink: 2, version: 1
    }
  }

  async #ensureDir(absPath) {
    const parts = absPath.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      try {
        await this.#vfs.mkdir(this.#session, cur)
      } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
    }
  }

  async #ensureParents(rel) {
    await this.#ensureDir(dirname(this.#map(rel)))
  }

  async stat(_session, rel) {
    try {
      return await this.#vfs.stat(this.#session, this.#map(rel))
    } catch (e) {
      if (e.code === 'ENOENT' && normalizePath(rel) === '/') {
        return this.#rootStat()
      }
      throw e
    }
  }

  async lstat(_session, rel) {
    try {
      return await this.#vfs.lstat(this.#session, this.#map(rel))
    } catch (e) {
      if (e.code === 'ENOENT' && normalizePath(rel) === '/') {
        return this.#rootStat()
      }
      throw e
    }
  }

  async readlink(_session, rel) {
    return this.#vfs.readlink(this.#session, this.#map(rel))
  }

  async readdir(_session, rel, cursor = 0, limit = 1000) {
    try {
      return await this.#vfs.readdir(
        this.#session, this.#map(rel), cursor, limit)
    } catch (e) {
      if (e.code === 'ENOENT' && normalizePath(rel) === '/') {
        return { entries: [], nextCursor: null }
      }
      throw e
    }
  }

  async open(_session, rel, flags = {}) {
    if (normalizePath(rel) === '/') await this.#ensureDir(this.#prefix)
    else if (flags.create) await this.#ensureParents(rel)
    return this.#vfs.open(this.#session, this.#map(rel), flags)
  }

  async close(_session, handle) {
    return this.#vfs.close(this.#session, handle)
  }

  async pread(_session, handle, offset, length) {
    return this.#vfs.pread(this.#session, handle, offset, length)
  }

  async pwrite(_session, handle, offset, bytes) {
    return this.#vfs.pwrite(this.#session, handle, offset, bytes)
  }

  async write(_session, handle, bytes) {
    return this.#vfs.write(this.#session, handle, bytes)
  }

  async truncateHandle(_session, handle, length) {
    return this.#vfs.truncateHandle(this.#session, handle, length)
  }

  async fsync(_session, handle) {
    return this.#vfs.fsync(this.#session, handle)
  }

  async fstat(_session, handle) {
    return this.#vfs.fstat(this.#session, handle)
  }

  async mkdir(_session, rel, mode = 0o755) {
    await this.#ensureParents(rel)
    return this.#vfs.mkdir(this.#session, this.#map(rel), mode)
  }

  async unlink(_session, rel) {
    return this.#vfs.unlink(this.#session, this.#map(rel))
  }

  async rmdir(_session, rel) {
    return this.#vfs.rmdir(this.#session, this.#map(rel))
  }

  async rename(_session, fromRel, toRel) {
    await this.#ensureParents(toRel)
    return this.#vfs.rename(
      this.#session, this.#map(fromRel), this.#map(toRel))
  }

  async link(_session, targetRel, rel) {
    await this.#ensureParents(rel)
    return this.#vfs.link(
      this.#session, this.#map(targetRel), this.#map(rel))
  }

  async symlink(_session, target, rel) {
    await this.#ensureParents(rel)
    return this.#vfs.symlink(this.#session, target, this.#map(rel))
  }

  async chmod(_session, rel, mode) {
    return this.#vfs.chmod(this.#session, this.#map(rel), mode)
  }

  async utimes(_session, rel, atimeMs, mtimeMs) {
    return this.#vfs.utimes(this.#session, this.#map(rel), atimeMs, mtimeMs)
  }
}
