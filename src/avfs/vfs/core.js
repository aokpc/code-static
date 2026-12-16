// AsyncVFS: 同一非同期FS基盤のコア。
//
// 単一の所有者（デーモン Worker）の中で動くことを前提に、inode 表・
// open file description・advisory lock・watch・ACL を一元管理する。
// 全操作は async で、バックエンド（IndexedDB 等）への書き込みは
// 操作ごとに write-through する。読み取りは並行に走り、変更操作は
// inode / ディレクトリ単位のキー付きミューテックスで直列化する。
//
// 一貫性の約束（docs/DESIGN.md 3.3）:
// - pwrite が返った時点で他セッションの pread/stat から見える
// - append は inode ロック下で EOF を決めるため原子的
// - rename は同一ツリー内で原子的
// - 開いたまま unlink しても最後の close まで実体が残る
import { fsError } from './errors.js'
import { basename, dirname, isUnder, normalizePath } from './paths.js'

const KIND_MODE = { file: 0o100000, directory: 0o040000, symlink: 0o120000 }

/** キー付き非同期ミューテックス。複数キーはソートして取得しデッドロックを避ける。 */
class KeyedMutex {
  #tails = new Map()
  async run(keys, fn) {
    const sorted = [...new Set(keys)].sort()
    const releases = []
    try {
      for (const key of sorted) {
        const prev = this.#tails.get(key) ?? Promise.resolve()
        let release
        const current = new Promise((r) => (release = r))
        this.#tails.set(key, prev.then(() => current))
        await prev
        releases.push(release)
      }
      return await fn()
    } finally {
      for (const release of releases.reverse()) release()
    }
  }
}

export class AsyncVFS {
  #inodes = new Map() // ino -> inode
  #handles = new Map() // handleId -> description
  #locks = new Map() // ino -> {shared:Set, exclusive, waiters:[]}
  #watchers = new Set()
  #mutex = new KeyedMutex()
  #persistTails = new Map() // ino -> Promise（バックエンド書き込み直列化）
  #nextIno = 1
  #nextHandle = 1
  #backend
  #readonlyPrefixes
  #mounts = [] // [{prefix, provider}] 長い prefix 優先
  // 実行中ファイルの保護（第2段階）: path -> 参照数。
  // ProcessManager が ELF 実行中だけ登録し、書き込み open / truncate は
  // ETXTBSY、unlink / rmdir / rename（祖先含む）は EBUSY で拒否する。
  // blink fork の protectedPath（ゲスト自身の操作）に対する、
  // 他プロセス・エディタ・apt からの上書き防止にあたる。
  #protectedPaths = new Map()

  /**
   * @param {{backend?: object, readonlyPrefixes?: string[]}} options
   * backend: {load():Promise<record[]>, put(record):Promise<void>, delete(ino):Promise<void>}
   */
  constructor(options = {}) {
    this.#backend = options.backend ?? null
    this.#readonlyPrefixes = (options.readonlyPrefixes ?? []).map(normalizePath)
    const now = Date.now()
    this.#inodes.set(1, {
      ino: 1, kind: 'directory', mode: 0o755, mtimeMs: now, ctimeMs: now,
      nlink: 2, version: 1, children: new Map(), data: null, target: null,
      openCount: 0, deleted: false
    })
    this.#nextIno = 2
  }

  async init() {
    if (this.#backend == null) return
    const records = await this.#backend.load()
    if (records.length === 0) {
      await this.#persist(this.#inodes.get(1))
      return
    }
    this.#inodes.clear()
    let maxIno = 0
    for (const rec of records) {
      const inode = {
        ino: rec.ino, kind: rec.kind, mode: rec.mode,
        mtimeMs: rec.mtimeMs, ctimeMs: rec.ctimeMs, nlink: rec.nlink,
        version: rec.version,
        children: rec.kind === 'directory' ? new Map(rec.children) : null,
        data: rec.kind === 'file' ? new Uint8Array(rec.data ?? new ArrayBuffer(0)) : null,
        target: rec.target ?? null, openCount: 0, deleted: false
      }
      this.#inodes.set(inode.ino, inode)
      maxIno = Math.max(maxIno, inode.ino)
    }
    this.#nextIno = maxIno + 1
  }

  /** セッション（プロセス）を作る。grants: [{prefix, read, write}] */
  createSession(grants = [{ prefix: '/', read: true, write: true }]) {
    return {
      id: Math.random().toString(36).slice(2),
      grants: grants.map((g) => ({
        prefix: normalizePath(g.prefix),
        read: g.read !== false,
        write: g.write === true
      }))
    }
  }

  /**
   * マウントプロバイダを prefix 配下へ接続する（WebAccess / overlay 等）。
   * provider interface（rel はマウントルート基準の絶対パス）:
   *   stat(rel), lstat?(rel), readdir(rel, cursor, limit), readlink(rel),
   *   open(rel, flags) -> {handle, ino, size}, close(handle),
   *   pread(handle, offset, length), pwrite(handle, offset, bytes),
   *   truncateHandle(handle, length), fsync(handle), fstat(handle),
   *   mkdir(rel, mode), unlink(rel), rmdir(rel), rename(fromRel, toRel),
   *   link?(targetRel, rel), symlink?(target, rel), chmod?(rel, mode),
   *   utimes?(rel, atimeMs, mtimeMs)
   * stat 系の戻り値は core の #statOf と同じ形。
   * provider.onExternalChange(rel, type) を設定すると watch へ中継する。
   */
  mount(prefix, provider) {
    const pre = normalizePath(prefix)
    if (pre === '/') throw fsError('EINVAL', pre)
    if (this.#mounts.some((m) => m.prefix === pre)) throw fsError('EBUSY', pre)
    const entry = { prefix: pre, provider }
    this.#mounts.push(entry)
    this.#mounts.sort((a, b) => b.prefix.length - a.prefix.length)
    if ('onExternalChange' in provider || provider.watchExternal) {
      provider.onExternalChange = (rel, type) => {
        this.#emit(rel === '/' ? pre : pre + rel, type ?? 'change', 0)
      }
    }
    return entry
  }

  unmount(prefix) {
    const pre = normalizePath(prefix)
    const i = this.#mounts.findIndex((m) => m.prefix === pre)
    if (i === -1) throw fsError('EINVAL', pre)
    const [entry] = this.#mounts.splice(i, 1)
    entry.provider.dispose?.()
  }

  listMounts() {
    return this.#mounts.map((m) => m.prefix)
  }

  /** 実行中ファイルを保護する（参照数。同じパスの並行実行可）。 */
  protectPath(path) {
    const p = normalizePath(path)
    this.#protectedPaths.set(p, (this.#protectedPaths.get(p) ?? 0) + 1)
  }

  unprotectPath(path) {
    const p = normalizePath(path)
    const count = (this.#protectedPaths.get(p) ?? 0) - 1
    if (count <= 0) this.#protectedPaths.delete(p)
    else this.#protectedPaths.set(p, count)
  }

  protectedPaths() {
    return [...this.#protectedPaths.keys()]
  }

  /**
   * 保護対象への操作を拒否する。ancestor=true では保護対象の祖先
   * ディレクトリへの操作（unlink/rename 等）も含める。
   */
  #checkProtected(path, code, ancestor = false) {
    const p = normalizePath(path)
    for (const protectedPath of this.#protectedPaths.keys()) {
      if (
        protectedPath === p ||
        (ancestor && protectedPath.startsWith(p + '/'))
      ) {
        throw fsError(code, p)
      }
    }
  }

  /** path を担当するマウントと相対パスを返す。無ければ null。 */
  #mountFor(path) {
    const p = normalizePath(path)
    for (const m of this.#mounts) {
      if (p === m.prefix) return { ...m, rel: '/' }
      if (p.startsWith(m.prefix + '/')) {
        return { ...m, rel: p.slice(m.prefix.length) }
      }
    }
    return null
  }

  // --- 内部ヘルパ ---

  #checkAcl(session, path, write) {
    const p = normalizePath(path)
    // マウントポイント自体の作成は許可し、配下への書き込みを拒否する
    if (write && this.#readonlyPrefixes.some((pre) => p !== pre && isUnder(p, pre))) {
      throw fsError('EROFS', p)
    }
    const ok = session.grants.some(
      (g) => isUnder(p, g.prefix) && (write ? g.write : g.read)
    )
    if (!ok) throw fsError('EACCES', p)
  }

  // バックエンド書き込みを ino 単位で直列化する。
  // 同一ディレクトリへの並行作成では親 inode の persist が競合し、
  // OPFS バックエンドでは同一ファイルへの createSyncAccessHandle 同時
  // 呼び出しが NoModificationAllowedError（DOMException legacy code 7）
  // で失敗していた。レコードは呼び出し時点で確定させ、実行順序は
  // 呼び出し順を保つため、古いスナップショットが新しいものを
  // 上書きすることもない。
  #enqueuePersist(ino, fn) {
    const prev = this.#persistTails.get(ino) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    // 失敗しても後続を止めない。掃除は自分が末尾のときだけ。
    const tail = run.catch(() => {})
    this.#persistTails.set(ino, tail)
    tail.then(() => {
      if (this.#persistTails.get(ino) === tail) this.#persistTails.delete(ino)
    })
    return run
  }

  // バックエンド例外を errno 文字列へ正規化する。DOMException の
  // 数値 code（legacy code 7 等）がそのまま FsError.code になるのを防ぐ。
  #backendError(e) {
    if (e != null && typeof e.code === 'string' && /^[A-Z][A-Z0-9]+$/.test(e.code)) {
      return e
    }
    if (e?.name === 'QuotaExceededError') {
      const quota = fsError('ENOSPC')
      quota.message = `ENOSPC: storage quota exceeded: ${e.message ?? e}`
      quota.cause = e
      return quota
    }
    const wrapped = fsError('EIO')
    wrapped.message = `EIO: backend write failed: ${e?.name ?? ''} ${e?.message ?? e}`.trim()
    wrapped.cause = e
    return wrapped
  }

  async #persist(inode) {
    if (this.#backend == null || inode.deleted) return
    const record = {
      ino: inode.ino, kind: inode.kind, mode: inode.mode,
      mtimeMs: inode.mtimeMs, ctimeMs: inode.ctimeMs, nlink: inode.nlink,
      version: inode.version,
      children: inode.kind === 'directory' ? [...inode.children.entries()] : undefined,
      data: inode.kind === 'file'
        ? inode.data.buffer.slice(inode.data.byteOffset, inode.data.byteOffset + inode.data.byteLength)
        : undefined,
      target: inode.target ?? undefined
    }
    try {
      await this.#enqueuePersist(inode.ino, () => this.#backend.put(record))
    } catch (e) {
      throw this.#backendError(e)
    }
  }

  async #persistDelete(ino) {
    if (this.#backend == null) return
    try {
      await this.#enqueuePersist(ino, () => this.#backend.delete(ino))
    } catch (e) {
      throw this.#backendError(e)
    }
  }

  #statOf(inode) {
    return {
      ino: inode.ino, kind: inode.kind,
      size: inode.kind === 'file' ? inode.data.length
        : inode.kind === 'symlink' ? inode.target.length : 0,
      mode: KIND_MODE[inode.kind] | inode.mode,
      mtimeMs: inode.mtimeMs, ctimeMs: inode.ctimeMs,
      nlink: inode.nlink, version: inode.version
    }
  }

  /**
   * パス解決。symlink を辿る（follow=false の場合は末尾のみ辿らない）。
   * 戻り値: {inode, parent, name, path} path は symlink 解決後の正規パス。
   */
  #resolve(path, { follow = true } = {}) {
    let current = this.#inodes.get(1)
    let parent = null
    let name = ''
    const stack = [] // {inode, name} ディレクトリの積み重ね（.. 用）
    let parts = normalizePath(path).split('/').filter(Boolean)
    let links = 0
    let resolvedParts = []
    while (parts.length > 0) {
      const part = parts.shift()
      if (part === '..') {
        const top = stack.pop()
        if (top != null) {
          current = top.inode
          resolvedParts = top.parts
        }
        parent = stack.length > 0 ? stack[stack.length - 1].inode : null
        name = resolvedParts[resolvedParts.length - 1] ?? ''
        continue
      }
      if (current.kind !== 'directory') throw fsError('ENOTDIR', path)
      const childIno = current.children.get(part)
      if (childIno == null) throw fsError('ENOENT', path)
      const child = this.#inodes.get(childIno)
      const isLast = parts.length === 0
      if (child.kind === 'symlink' && (follow || !isLast)) {
        if (++links > 40) throw fsError('ELOOP', path)
        const targetParts = child.target.split('/').filter((s) => s !== '')
        if (child.target.startsWith('/')) {
          current = this.#inodes.get(1)
          stack.length = 0
          resolvedParts = []
          parent = null
          name = ''
        }
        parts = [...targetParts, ...parts]
        continue
      }
      parent = current
      name = part
      if (child.kind === 'directory' && !isLast) {
        stack.push({ inode: current, parts: resolvedParts })
        resolvedParts = [...resolvedParts, part]
        current = child
      } else {
        resolvedParts = [...resolvedParts, part]
        current = child
      }
    }
    return { inode: current, parent, name, path: '/' + resolvedParts.join('/') }
  }

  /** 親ディレクトリと末尾名を解決する（作成・削除・rename 用）。 */
  #resolveParent(path) {
    const p = normalizePath(path)
    if (p === '/') throw fsError('EINVAL', p)
    const { inode: parent, path: parentPath } = this.#resolve(dirname(p))
    if (parent.kind !== 'directory') throw fsError('ENOTDIR', p)
    return { parent, name: basename(p), parentPath, path: p }
  }

  #newInode(kind, mode) {
    const now = Date.now()
    const inode = {
      ino: this.#nextIno++, kind, mode, mtimeMs: now, ctimeMs: now,
      nlink: kind === 'directory' ? 2 : 1, version: 1,
      children: kind === 'directory' ? new Map() : null,
      data: kind === 'file' ? new Uint8Array(0) : null,
      target: null, openCount: 0, deleted: false
    }
    this.#inodes.set(inode.ino, inode)
    return inode
  }

  #touch(inode) {
    inode.mtimeMs = Date.now()
    inode.ctimeMs = inode.mtimeMs
    inode.version++
  }

  #emit(path, type, ino) {
    for (const w of this.#watchers) {
      if (w.recursive ? isUnder(path, w.path) : dirname(path) === w.path || path === w.path) {
        try { w.cb({ path, type, ino }) } catch { /* 購読者の例外で壊さない */ }
      }
    }
  }

  async #maybeFree(inode) {
    if (inode.deleted && inode.openCount === 0) {
      this.#inodes.delete(inode.ino)
      await this.#persistDelete(inode.ino)
    }
  }

  // --- メタデータ ---

  async stat(session, path) {
    this.#checkAcl(session, path, false)
    const m = this.#mountFor(path)
    if (m != null) return m.provider.stat(m.rel)
    return this.#statOf(this.#resolve(path).inode)
  }

  async lstat(session, path) {
    this.#checkAcl(session, path, false)
    const m = this.#mountFor(path)
    if (m != null) return (m.provider.lstat ?? m.provider.stat).call(m.provider, m.rel)
    return this.#statOf(this.#resolve(path, { follow: false }).inode)
  }

  async statMany(session, paths) {
    const out = []
    for (const path of paths) {
      try {
        out.push(await this.stat(session, path))
      } catch (e) {
        out.push({ error: e.code ?? 'EIO' })
      }
    }
    return out
  }

  async readdir(session, path, cursor = 0, limit = 1000) {
    this.#checkAcl(session, path, false)
    const m = this.#mountFor(path)
    if (m != null) return m.provider.readdir(m.rel, cursor, limit)
    const { inode } = this.#resolve(path)
    if (inode.kind !== 'directory') throw fsError('ENOTDIR', path)
    const names = [...inode.children.keys()].sort()
    const slice = names.slice(cursor, cursor + limit)
    const entries = slice.map((name) => {
      const child = this.#inodes.get(inode.children.get(name))
      return { name, kind: child.kind, ino: child.ino }
    })
    const next = cursor + slice.length
    return { entries, nextCursor: next < names.length ? next : null }
  }

  async readlink(session, path) {
    this.#checkAcl(session, path, false)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.provider.readlink == null) throw fsError('EINVAL', path)
      return m.provider.readlink(m.rel)
    }
    const { inode } = this.#resolve(path, { follow: false })
    if (inode.kind !== 'symlink') throw fsError('EINVAL', path)
    return inode.target
  }

  // --- open / 読み書き ---

  async open(session, path, flags = {}) {
    const wantWrite = flags.write === true || flags.append === true
    this.#checkAcl(session, path, wantWrite || flags.create === true)
    if (wantWrite || flags.truncate === true) {
      this.#checkProtected(path, 'ETXTBSY')
    }
    const mount = this.#mountFor(path)
    if (mount != null) {
      const opened = await mount.provider.open(mount.rel, flags)
      const handle = this.#nextHandle++
      this.#handles.set(handle, {
        ino: opened.ino ?? 0, mount, providerHandle: opened.handle,
        offset: flags.append ? opened.size ?? 0 : 0,
        append: flags.append === true, read: flags.read !== false,
        write: wantWrite, sessionId: session.id,
        path: normalizePath(path)
      })
      if (flags.truncate && wantWrite) {
        await mount.provider.truncateHandle(opened.handle, 0)
        this.#emit(normalizePath(path), 'change', opened.ino ?? 0)
      }
      return handle
    }
    return this.#mutex.run([`path:${normalizePath(path)}`], async () => {
      let inode
      let resolvedPath
      try {
        const r = this.#resolve(path)
        inode = r.inode
        resolvedPath = r.path
        if (flags.create && flags.exclusive) throw fsError('EEXIST', path)
      } catch (e) {
        if (e.code !== 'ENOENT' || !flags.create) throw e
        const { parent, name, parentPath } = this.#resolveParent(path)
        inode = this.#newInode('file', flags.mode ?? 0o644)
        parent.children.set(name, inode.ino)
        resolvedPath = parentPath === '/' ? `/${name}` : `${parentPath}/${name}`
        await this.#persist(inode)
        await this.#persist(parent)
        this.#emit(resolvedPath, 'create', inode.ino)
      }
      if (inode.kind === 'directory' && wantWrite) throw fsError('EISDIR', path)
      // symlink 経由で実行中ファイルへ書く場合も止める
      if (wantWrite || flags.truncate === true) {
        this.#checkProtected(resolvedPath, 'ETXTBSY')
      }
      if (flags.truncate && inode.kind === 'file') {
        inode.data = new Uint8Array(0)
        this.#touch(inode)
        await this.#persist(inode)
        this.#emit(resolvedPath, 'change', inode.ino)
      }
      inode.openCount++
      const handle = this.#nextHandle++
      this.#handles.set(handle, {
        ino: inode.ino, offset: flags.append ? inode.data?.length ?? 0 : 0,
        append: flags.append === true, read: flags.read !== false,
        write: wantWrite, sessionId: session.id, path: resolvedPath
      })
      return handle
    })
  }

  #desc(session, handle) {
    const desc = this.#handles.get(handle)
    if (desc == null || desc.sessionId !== session.id) throw fsError('EBADF')
    return desc
  }

  async close(session, handle) {
    const desc = this.#desc(session, handle)
    this.#handles.delete(handle)
    await this.#unlockHandle(handle)
    if (desc.mount != null) {
      await desc.mount.provider.close(desc.providerHandle)
      return
    }
    const inode = this.#inodes.get(desc.ino)
    if (inode != null) {
      inode.openCount--
      await this.#maybeFree(inode)
    }
  }

  /** セッション終了時に全 handle / lock を解放する（プロセス終了）。 */
  async closeSession(session) {
    for (const [handle, desc] of [...this.#handles]) {
      if (desc.sessionId === session.id) await this.close(session, handle)
    }
    for (const w of [...this.#watchers]) {
      if (w.sessionId === session.id) this.#watchers.delete(w)
    }
  }

  async pread(session, handle, offset, length) {
    const desc = this.#desc(session, handle)
    if (!desc.read) throw fsError('EBADF')
    if (desc.mount != null) {
      return desc.mount.provider.pread(desc.providerHandle, offset, length)
    }
    const inode = this.#inodes.get(desc.ino)
    if (inode.kind === 'directory') throw fsError('EISDIR', desc.path)
    return inode.data.slice(offset, offset + length)
  }

  async read(session, handle, length) {
    const desc = this.#desc(session, handle)
    const data = await this.pread(session, handle, desc.offset, length)
    desc.offset += data.length
    return data
  }

  async pwrite(session, handle, offset, data) {
    const desc = this.#desc(session, handle)
    if (!desc.write) throw fsError('EBADF')
    // 保護開始前に開いた handle からの書き込みも止める
    this.#checkProtected(desc.path, 'ETXTBSY')
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    if (desc.mount != null) {
      return this.#mutex.run([`path:${desc.path}`], async () => {
        const at = desc.append
          ? (await desc.mount.provider.fstat(desc.providerHandle)).size
          : offset
        const n = await desc.mount.provider.pwrite(desc.providerHandle, at, bytes)
        this.#emit(desc.path, 'change', desc.ino)
        return n
      })
    }
    return this.#mutex.run([`ino:${desc.ino}`], async () => {
      const inode = this.#inodes.get(desc.ino)
      if (inode.kind !== 'file') throw fsError('EINVAL', desc.path)
      const at = desc.append ? inode.data.length : offset
      const need = at + bytes.length
      if (need > inode.data.length) {
        const next = new Uint8Array(need)
        next.set(inode.data)
        inode.data = next
      }
      inode.data.set(bytes, at)
      this.#touch(inode)
      await this.#persist(inode)
      this.#emit(desc.path, 'change', inode.ino)
      return bytes.length
    })
  }

  async write(session, handle, data) {
    const desc = this.#desc(session, handle)
    const n = await this.pwrite(session, handle, desc.offset, data)
    desc.offset = desc.append
      ? (desc.mount != null
        ? (await desc.mount.provider.fstat(desc.providerHandle)).size
        : this.#inodes.get(desc.ino).data.length)
      : desc.offset + n
    return n
  }

  async seek(session, handle, offset, whence = 0) {
    const desc = this.#desc(session, handle)
    const size = desc.mount != null
      ? (await desc.mount.provider.fstat(desc.providerHandle)).size
      : (() => {
          const inode = this.#inodes.get(desc.ino)
          return inode.kind === 'file' ? inode.data.length : 0
        })()
    const base = whence === 1 ? desc.offset : whence === 2 ? size : 0
    const next = base + offset
    if (next < 0) throw fsError('EINVAL')
    desc.offset = next
    return next
  }

  async truncateHandle(session, handle, length) {
    const desc = this.#desc(session, handle)
    if (!desc.write) throw fsError('EBADF')
    this.#checkProtected(desc.path, 'ETXTBSY')
    if (desc.mount != null) {
      await desc.mount.provider.truncateHandle(desc.providerHandle, length)
      this.#emit(desc.path, 'change', desc.ino)
      return
    }
    return this.#mutex.run([`ino:${desc.ino}`], async () => {
      const inode = this.#inodes.get(desc.ino)
      const next = new Uint8Array(length)
      next.set(inode.data.slice(0, length))
      inode.data = next
      this.#touch(inode)
      await this.#persist(inode)
      this.#emit(desc.path, 'change', inode.ino)
    })
  }

  async truncate(session, path, length) {
    const handle = await this.open(session, path, { write: true })
    try {
      await this.truncateHandle(session, handle, length)
    } finally {
      await this.close(session, handle)
    }
  }

  async fsync(session, handle) {
    const desc = this.#desc(session, handle)
    if (desc.mount != null) {
      await desc.mount.provider.fsync?.(desc.providerHandle)
      return
    }
    const inode = this.#inodes.get(desc.ino)
    await this.#persist(inode)
  }

  async fstat(session, handle) {
    const desc = this.#desc(session, handle)
    if (desc.mount != null) return desc.mount.provider.fstat(desc.providerHandle)
    return this.#statOf(this.#inodes.get(desc.ino))
  }

  /** 小ファイル一括読み取り（モジュール解決用、上限付き）。 */
  async readFile(session, path, maxBytes = 16 * 1024 * 1024) {
    const handle = await this.open(session, path, { read: true })
    try {
      const st = await this.fstat(session, handle)
      if (st.size > maxBytes) throw fsError('EFBIG', path)
      return await this.pread(session, handle, 0, st.size)
    } finally {
      await this.close(session, handle)
    }
  }

  // --- 名前空間変更 ---

  async mkdir(session, path, mode = 0o755) {
    this.#checkAcl(session, path, true)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.rel === '/') throw fsError('EEXIST', path)
      await m.provider.mkdir(m.rel, mode)
      this.#emit(normalizePath(path), 'create', 0)
      return
    }
    return this.#mutex.run([`path:${normalizePath(path)}`], async () => {
      const { parent, name, parentPath } = this.#resolveParent(path)
      if (parent.children.has(name)) throw fsError('EEXIST', path)
      const inode = this.#newInode('directory', mode)
      parent.children.set(name, inode.ino)
      parent.nlink++
      await this.#persist(inode)
      await this.#persist(parent)
      this.#emit(parentPath === '/' ? `/${name}` : `${parentPath}/${name}`, 'create', inode.ino)
    })
  }

  async #unlinkCommon(session, path, wantDir) {
    this.#checkAcl(session, path, true)
    this.#checkProtected(path, 'EBUSY', true)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.rel === '/') throw fsError('EBUSY', path)
      if (wantDir) await m.provider.rmdir(m.rel)
      else await m.provider.unlink(m.rel)
      this.#emit(normalizePath(path), 'delete', 0)
      return
    }
    return this.#mutex.run([`path:${normalizePath(path)}`], async () => {
      const { parent, name, parentPath } = this.#resolveParent(path)
      const ino = parent.children.get(name)
      if (ino == null) throw fsError('ENOENT', path)
      const inode = this.#inodes.get(ino)
      if (wantDir) {
        if (inode.kind !== 'directory') throw fsError('ENOTDIR', path)
        if (inode.children.size > 0) throw fsError('ENOTEMPTY', path)
      } else if (inode.kind === 'directory') {
        throw fsError('EISDIR', path)
      }
      parent.children.delete(name)
      if (inode.kind === 'directory') parent.nlink--
      inode.nlink--
      inode.deleted = inode.nlink <= 0
      await this.#persist(parent)
      if (!inode.deleted) await this.#persist(inode)
      await this.#maybeFree(inode)
      this.#emit(parentPath === '/' ? `/${name}` : `${parentPath}/${name}`, 'delete', ino)
    })
  }

  async unlink(session, path) { return this.#unlinkCommon(session, path, false) }
  async rmdir(session, path) { return this.#unlinkCommon(session, path, true) }

  async rename(session, from, to) {
    this.#checkAcl(session, from, true)
    this.#checkAcl(session, to, true)
    this.#checkProtected(from, 'EBUSY', true)
    this.#checkProtected(to, 'EBUSY', true)
    const mFrom = this.#mountFor(from)
    const mTo = this.#mountFor(to)
    if (mFrom != null || mTo != null) {
      if (mFrom == null || mTo == null || mFrom.prefix !== mTo.prefix) {
        throw fsError('EXDEV', to)
      }
      if (mFrom.rel === '/' || mTo.rel === '/') throw fsError('EBUSY', from)
      await mFrom.provider.rename(mFrom.rel, mTo.rel)
      this.#emit(normalizePath(from), 'delete', 0)
      this.#emit(normalizePath(to), 'create', 0)
      return
    }
    return this.#mutex.run(
      [`path:${normalizePath(from)}`, `path:${normalizePath(to)}`],
      async () => {
        const src = this.#resolveParent(from)
        const dst = this.#resolveParent(to)
        const ino = src.parent.children.get(src.name)
        if (ino == null) throw fsError('ENOENT', from)
        const inode = this.#inodes.get(ino)
        if (inode.kind === 'directory' && isUnder(normalizePath(to), normalizePath(from)) &&
            normalizePath(to) !== normalizePath(from)) {
          throw fsError('EINVAL', to)
        }
        const existingIno = dst.parent.children.get(dst.name)
        if (existingIno != null && existingIno !== ino) {
          const existing = this.#inodes.get(existingIno)
          if (existing.kind === 'directory' && inode.kind !== 'directory') {
            throw fsError('EISDIR', to)
          }
          if (existing.kind !== 'directory' && inode.kind === 'directory') {
            throw fsError('ENOTDIR', to)
          }
          if (existing.kind === 'directory' && existing.children.size > 0) {
            throw fsError('ENOTEMPTY', to)
          }
          existing.nlink--
          existing.deleted = existing.nlink <= 0
          if (existing.kind === 'directory') dst.parent.nlink--
          await this.#maybeFree(existing)
        }
        src.parent.children.delete(src.name)
        if (inode.kind === 'directory' && src.parent !== dst.parent) {
          src.parent.nlink--
          dst.parent.nlink++
        }
        dst.parent.children.set(dst.name, ino)
        inode.ctimeMs = Date.now()
        inode.version++
        await this.#persist(src.parent)
        if (dst.parent !== src.parent) await this.#persist(dst.parent)
        await this.#persist(inode)
        this.#emit(normalizePath(from), 'delete', ino)
        this.#emit(normalizePath(to), 'create', ino)
      }
    )
  }

  async link(session, target, path) {
    this.#checkAcl(session, path, true)
    const mTarget = this.#mountFor(target)
    const mPath = this.#mountFor(path)
    if (mTarget != null || mPath != null) {
      if (mTarget == null || mPath == null || mTarget.prefix !== mPath.prefix) {
        throw fsError('EXDEV', path)
      }
      if (mPath.provider.link == null) throw fsError('EPERM', path)
      await mPath.provider.link(mTarget.rel, mPath.rel)
      this.#emit(normalizePath(path), 'create', 0)
      return
    }
    const { inode } = this.#resolve(target)
    if (inode.kind === 'directory') throw fsError('EPERM', target)
    const { parent, name } = this.#resolveParent(path)
    if (parent.children.has(name)) throw fsError('EEXIST', path)
    parent.children.set(name, inode.ino)
    inode.nlink++
    await this.#persist(parent)
    await this.#persist(inode)
    this.#emit(normalizePath(path), 'create', inode.ino)
  }

  async symlink(session, target, path) {
    this.#checkAcl(session, path, true)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.provider.symlink == null) throw fsError('EPERM', path)
      await m.provider.symlink(target, m.rel)
      this.#emit(normalizePath(path), 'create', 0)
      return
    }
    const { parent, name } = this.#resolveParent(path)
    if (parent.children.has(name)) throw fsError('EEXIST', path)
    const inode = this.#newInode('symlink', 0o777)
    inode.target = target
    parent.children.set(name, inode.ino)
    await this.#persist(inode)
    await this.#persist(parent)
    this.#emit(normalizePath(path), 'create', inode.ino)
  }

  async chmod(session, path, mode) {
    this.#checkAcl(session, path, true)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.provider.chmod == null) throw fsError('EPERM', path)
      await m.provider.chmod(m.rel, mode)
      this.#emit(normalizePath(path), 'change', 0)
      return
    }
    const { inode, path: resolved } = this.#resolve(path)
    inode.mode = mode & 0o7777
    inode.ctimeMs = Date.now()
    inode.version++
    await this.#persist(inode)
    this.#emit(resolved, 'change', inode.ino)
  }

  async utimes(session, path, atimeMs, mtimeMs) {
    this.#checkAcl(session, path, true)
    const m = this.#mountFor(path)
    if (m != null) {
      if (m.provider.utimes == null) throw fsError('EPERM', path)
      await m.provider.utimes(m.rel, atimeMs, mtimeMs)
      this.#emit(normalizePath(path), 'change', 0)
      return
    }
    const { inode, path: resolved } = this.#resolve(path)
    if (mtimeMs != null) inode.mtimeMs = mtimeMs
    inode.ctimeMs = Date.now()
    inode.version++
    await this.#persist(inode)
    this.#emit(resolved, 'change', inode.ino)
  }

  // --- advisory lock（flock 相当） ---

  async lock(session, handle, kind = 'exclusive', wait = true) {
    const desc = this.#desc(session, handle)
    const ino = desc.ino
    for (;;) {
      let state = this.#locks.get(ino)
      if (state == null) {
        state = { shared: new Set(), exclusive: null, waiters: [] }
        this.#locks.set(ino, state)
      }
      const conflict = kind === 'exclusive'
        ? (state.exclusive != null && state.exclusive !== handle) ||
          [...state.shared].some((h) => h !== handle)
        : state.exclusive != null && state.exclusive !== handle
      if (!conflict) {
        if (kind === 'exclusive') state.exclusive = handle
        else state.shared.add(handle)
        return true
      }
      if (!wait) throw fsError('EWOULDBLOCK')
      await new Promise((resolve) => state.waiters.push(resolve))
    }
  }

  async unlock(session, handle) {
    this.#desc(session, handle)
    await this.#unlockHandle(handle)
  }

  async #unlockHandle(handle) {
    for (const state of this.#locks.values()) {
      let changed = false
      if (state.exclusive === handle) { state.exclusive = null; changed = true }
      if (state.shared.delete(handle)) changed = true
      if (changed) {
        const waiters = state.waiters.splice(0)
        for (const wake of waiters) wake()
      }
    }
  }

  // --- watch ---

  watch(session, path, { recursive = false } = {}, cb) {
    this.#checkAcl(session, path, false)
    const watcher = { path: normalizePath(path), recursive, cb, sessionId: session.id }
    this.#watchers.add(watcher)
    return () => this.#watchers.delete(watcher)
  }
}
