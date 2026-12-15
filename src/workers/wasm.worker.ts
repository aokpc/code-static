// コンパイル済みwasm（./a.out等）をWASIシムで実行するWorker。
// stdinはSharedArrayBufferチャネルでブロッキング読み取りする（scanf対話対応）。
// cwd配下のファイルはpreopenディレクトリ '.' として渡し、変更分を返す。
import { setLocaleOverride, t } from '../i18n'
import { postToMain, serialMessageHandler } from './post'
import {
  Directory,
  Fd,
  File,
  OpenDirectory,
  OpenFile,
  PreopenDirectory,
  WASI,
  WASIProcExit,
  wasi as wasiDefs,
  type Inode
} from '@bjorn3/browser_wasi_shim'
import { BufferedStdin, StdinReader, type StdinSource } from '../shell/stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from '../shell/tool-protocol'
import { WriteSyncReporter } from './fs-sync'
import { LazyFsClient } from '../shell/lazy-fs-channel'

const post = postToMain<ToolResponse>

class StdinFd extends Fd {
  constructor(
    private reader: StdinSource | null,
    private onBeforeRead?: () => void
  ) {
    super()
  }
  override fd_fdstat_get() {
    const fdstat = new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0)
    fdstat.fs_rights_base = BigInt(wasiDefs.RIGHTS_FD_READ)
    return { ret: 0, fdstat }
  }
  override fd_filestat_get() {
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(0n, wasiDefs.FILETYPE_CHARACTER_DEVICE, 0n)
    }
  }
  override fd_read(size: number) {
    if (this.reader == null) return { ret: 0, data: new Uint8Array(0) } // EOF
    // 入力待ちでブロックする前に未送信の変更を同期する
    this.onBeforeRead?.()
    return { ret: 0, data: this.reader.read(size) }
  }
}

class OutputFd extends Fd {
  constructor(private emit: (data: Uint8Array) => void) {
    super()
  }
  override fd_fdstat_get() {
    const fdstat = new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0)
    fdstat.fs_rights_base = BigInt(wasiDefs.RIGHTS_FD_WRITE)
    return { ret: 0, fdstat }
  }
  override fd_filestat_get() {
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(0n, wasiDefs.FILETYPE_CHARACTER_DEVICE, 0n)
    }
  }
  override fd_write(data: Uint8Array) {
    this.emit(new Uint8Array(data))
    return { ret: 0, nwritten: data.byteLength }
  }
}

/** フラットなファイル群からshimのDirectoryツリーを作る。 */
function buildDirectory(files: FileTree): Map<string, Inode> {
  const root = new Map<string, Inode>()
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split('/')
    let dir = root
    for (let i = 0; i < parts.length - 1; i++) {
      let next = dir.get(parts[i])
      if (!(next instanceof Directory)) {
        next = new Directory(new Map())
        dir.set(parts[i], next)
      }
      dir = (next as Directory).contents
    }
    dir.set(parts[parts.length - 1], new File(new Uint8Array(data)))
  }
  return root
}

/**
 * ゲストパス（cwd相対、または収集ルート配下の絶対パス）を収集ルート
 * 相対パスへ変換する。収集範囲外へ出る場合はnull。
 * offsetはcwdの収集ルートからの相対パス（''ならcwd=ルート）。
 */
function guestToRootRel(
  path: string,
  root: string,
  offset: string
): string | null {
  if (path.startsWith('/')) {
    if (path === root) return ''
    if (path.startsWith(`${root}/`)) {
      return guestToRootRel(path.slice(root.length + 1), root, '')
    }
    return null
  }
  const parts = offset === '' ? [] : offset.split('/')
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.pop() == null) return null
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}

/**
 * 書き込み時同期フック付きpreopen。
 * path_openで返るfdの書き込み系メソッドを包み、削除・リネームも通知する。
 * shimのrenameはpath_unlink→path_linkの組のため、その組を検出する。
 */
class SyncPreopenDirectory extends PreopenDirectory {
  /** cwdの収集ルートからの相対パス（''ならcwd=ルート） */
  private offset: string

  private lazyFiles = new Map<string, File>()
  private lazyNegative = new Set<string>()

  constructor(
    contents: Map<string, Inode>,
    private sync: WriteSyncReporter,
    private root: string,
    private cwd: string,
    private lazy: LazyFsClient | null = null
  ) {
    super('.', contents)
    this.offset =
      cwd === root
        ? ''
        : cwd.startsWith(`${root}/`)
          ? cwd.slice(root.length + 1)
          : ''
    // cwd配下にファイルが無い場合も '.' を開けるようディレクトリを作る
    let dir = contents
    for (const part of this.offset === '' ? [] : this.offset.split('/')) {
      let next = dir.get(part)
      if (!(next instanceof Directory)) {
        next = new Directory(new Map())
        dir.set(part, next)
      }
      dir = (next as Directory).contents
    }
  }

  /** ゲストパスをshimへ渡す収集ルート相対パスへ変換する。 */
  private transform(path: string): string {
    const rel = guestToRootRel(path, this.root, this.offset)
    if (rel == null) return path
    return rel === '' ? '.' : rel
  }

  private rootRel(path: string): string | null {
    return guestToRootRel(path, this.root, this.offset)
  }

  /** ゲストパスを絶対パスへ解決する（..でルート外へ出る場合も含む）。 */
  private guestAbs(path: string): string {
    const base = path.startsWith('/') ? [] : this.cwd.split('/').filter(Boolean)
    const parts = [...base]
    for (const part of path.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    return `/${parts.join('/')}`
  }

  /** 遅延取得対象か（ルート外、または除外ディレクトリ配下）。 */
  private isLazyAbs(abs: string): boolean {
    if (this.lazy == null) return false
    if (
      abs !== '/home/user' &&
      !abs.startsWith('/home/user/') &&
      abs !== '/mnt' &&
      !abs.startsWith('/mnt/')
    ) {
      return false
    }
    if (abs === this.root || abs.startsWith(`${this.root}/`)) {
      const rel = abs.slice(this.root.length + 1)
      return rel
        .split('/')
        .some((part) => part === '.git' || part === '__pycache__')
    }
    return true
  }

  /** 範囲外ファイルを遅延取得してFileとして返す（キャッシュ付き）。 */
  private lazyFile(abs: string, create: boolean): File | null {
    const cached = this.lazyFiles.get(abs)
    if (cached != null) return cached
    if (this.lazy == null || this.lazyNegative.has(abs)) {
      if (!create || this.lazy == null) return null
    }
    const data = this.lazy!.readFile(abs)
    if (data == null) {
      if (!create) {
        this.lazyNegative.add(abs)
        return null
      }
      const file = new File(new Uint8Array(0))
      this.lazyFiles.set(abs, file)
      this.lazyNegative.delete(abs)
      return file
    }
    const file = new File(data)
    this.lazyFiles.set(abs, file)
    return file
  }

  /** 範囲外ディレクトリの一覧から合成Directoryを作る。 */
  private lazyDirectory(abs: string): Directory | null {
    if (this.lazy == null) return null
    const entries = this.lazy.readdir(abs)
    if (entries == null) return null
    const contents = new Map<string, Inode>()
    for (const entry of entries) {
      contents.set(
        entry.name,
        entry.kind === 'directory'
          ? new Directory(new Map())
          : (this.lazyFiles.get(`${abs}/${entry.name}`) ??
            new File(new Uint8Array(0)))
      )
    }
    return new Directory(contents)
  }

  /** 範囲外パスのopen。書き込みはclose/syncでホストへ書き戻す。 */
  lazyOpen(
    abs: string,
    oflags: number,
    fdFlags: number
  ): { ret: number; fd_obj: Fd | null } {
    if (this.lazy == null) return { ret: wasiDefs.ERRNO_NOENT, fd_obj: null }
    const stat = this.lazy.stat(abs)
    if (stat?.kind === 'directory') {
      const dir = this.lazyDirectory(abs)
      if (dir == null) return { ret: wasiDefs.ERRNO_NOENT, fd_obj: null }
      return {
        ret: 0,
        fd_obj: new LazyOpenDirectory(dir, abs, this)
      }
    }
    const create = (oflags & wasiDefs.OFLAGS_CREAT) !== 0
    if (stat == null && !create) {
      return { ret: wasiDefs.ERRNO_NOENT, fd_obj: null }
    }
    if (stat != null && (oflags & wasiDefs.OFLAGS_EXCL) !== 0 && create) {
      return { ret: wasiDefs.ERRNO_EXIST, fd_obj: null }
    }
    const file = this.lazyFile(abs, create)
    if (file == null) return { ret: wasiDefs.ERRNO_NOENT, fd_obj: null }
    if ((oflags & wasiDefs.OFLAGS_TRUNC) !== 0) {
      file.data = new Uint8Array(0)
    }
    const fd = new OpenFile(file)
    if ((fdFlags & wasiDefs.FDFLAGS_APPEND) !== 0) {
      fd.fd_seek(0n, wasiDefs.WHENCE_END)
    }
    let dirty =
      create || (oflags & wasiDefs.OFLAGS_TRUNC) !== 0
    const flush = () => {
      if (!dirty) return
      if (this.lazy!.writeFile(abs, new Uint8Array(file.data))) {
        dirty = false
      }
    }
    const origWrite = fd.fd_write.bind(fd)
    fd.fd_write = (data: Uint8Array) => {
      const result = origWrite(data)
      if (result.ret === 0 && result.nwritten > 0) dirty = true
      return result
    }
    const origPwrite = fd.fd_pwrite.bind(fd)
    fd.fd_pwrite = (data: Uint8Array, offset: bigint) => {
      const result = origPwrite(data, offset)
      if (result.ret === 0 && result.nwritten > 0) dirty = true
      return result
    }
    const origSync = fd.fd_sync.bind(fd)
    fd.fd_sync = () => {
      flush()
      return origSync()
    }
    const origClose = fd.fd_close.bind(fd)
    fd.fd_close = () => {
      flush()
      return origClose()
    }
    return { ret: 0, fd_obj: fd }
  }

  lazyStat(abs: string): { ret: number; filestat: wasiDefs.Filestat | null } {
    if (this.lazy == null) return { ret: wasiDefs.ERRNO_NOENT, filestat: null }
    const cached = this.lazyFiles.get(abs)
    if (cached != null) return { ret: 0, filestat: cached.stat() }
    const stat = this.lazy.stat(abs)
    if (stat == null) return { ret: wasiDefs.ERRNO_NOENT, filestat: null }
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(
        0n,
        stat.kind === 'directory'
          ? wasiDefs.FILETYPE_DIRECTORY
          : wasiDefs.FILETYPE_REGULAR_FILE,
        BigInt(stat.size)
      )
    }
  }

  override fd_readdir_single(cookie: bigint) {
    if (this.offset === '') return super.fd_readdir_single(cookie)
    const node = this.resolve(this.offset)
    if (node instanceof Directory) {
      return new OpenDirectory(node).fd_readdir_single(cookie)
    }
    return super.fd_readdir_single(cookie)
  }

  override path_filestat_get(flags: number, path_str: string) {
    const abs = this.guestAbs(path_str)
    if (this.isLazyAbs(abs)) return this.lazyStat(abs)
    const result = super.path_filestat_get(flags, this.transform(path_str))
    if (result.ret !== 0 && this.isLazyAbs(abs)) return this.lazyStat(abs)
    return result
  }

  override path_create_directory(path: string) {
    const abs = this.guestAbs(path)
    if (this.isLazyAbs(abs)) {
      return this.lazy!.mkdir(abs) ? 0 : wasiDefs.ERRNO_IO
    }
    return super.path_create_directory(this.transform(path))
  }

  override path_remove_directory(path_str: string) {
    const abs = this.guestAbs(path_str)
    if (this.isLazyAbs(abs)) {
      return this.lazy!.rmdir(abs) ? 0 : wasiDefs.ERRNO_IO
    }
    return super.path_remove_directory(this.transform(path_str))
  }

  private resolve(path: string): Inode | null {
    let node: Inode = this.dir
    for (const part of path.split('/')) {
      if (!(node instanceof Directory)) return null
      const next = node.contents.get(part)
      if (next == null) return null
      node = next
    }
    return node
  }

  private markWrite(path: string): void {
    this.sync.write(path, () => {
      const node = this.resolve(path)
      return node instanceof File ? node.data : null
    })
  }

  override path_open(
    dirflags: number,
    path_str: string,
    oflags: number,
    fs_rights_base: bigint,
    fs_rights_inheriting: bigint,
    fd_flags: number
  ) {
    const abs = this.guestAbs(path_str)
    if (this.isLazyAbs(abs)) {
      return this.lazyOpen(abs, oflags, fd_flags)
    }
    const result = super.path_open(
      dirflags,
      this.transform(path_str),
      oflags,
      fs_rights_base,
      fs_rights_inheriting,
      fd_flags
    )
    const rel = this.rootRel(path_str)
    if (result.ret !== 0 || result.fd_obj == null || rel == null || rel === '') {
      return result
    }
    const node = this.resolve(rel)
    if (!(node instanceof File)) return result
    if (
      (oflags & wasiDefs.OFLAGS_CREAT) !== 0 ||
      (oflags & wasiDefs.OFLAGS_TRUNC) !== 0
    ) {
      this.markWrite(rel)
    }
    const fd = result.fd_obj
    const origWrite = fd.fd_write.bind(fd)
    fd.fd_write = (data: Uint8Array) => {
      const written = origWrite(data)
      if (written.ret === 0 && written.nwritten > 0) this.markWrite(rel)
      return written
    }
    const origPwrite = fd.fd_pwrite.bind(fd)
    fd.fd_pwrite = (data: Uint8Array, offset: bigint) => {
      const written = origPwrite(data, offset)
      if (written.ret === 0 && written.nwritten > 0) this.markWrite(rel)
      return written
    }
    const origSetSize = fd.fd_filestat_set_size.bind(fd)
    fd.fd_filestat_set_size = (size: bigint) => {
      const ret = origSetSize(size)
      if (ret === 0) this.markWrite(rel)
      return ret
    }
    const origAllocate = fd.fd_allocate.bind(fd)
    fd.fd_allocate = (offset: bigint, len: bigint) => {
      const ret = origAllocate(offset, len)
      if (ret === 0) this.markWrite(rel)
      return ret
    }
    const origSync = fd.fd_sync.bind(fd)
    fd.fd_sync = () => {
      const ret = origSync()
      this.sync.flushPath(rel)
      return ret
    }
    const origClose = fd.fd_close.bind(fd)
    fd.fd_close = () => {
      const ret = origClose()
      this.sync.flushPath(rel)
      return ret
    }
    return result
  }

  override path_unlink_file(path_str: string): number {
    const abs = this.guestAbs(path_str)
    if (this.isLazyAbs(abs)) {
      this.lazyFiles.delete(abs)
      this.lazyNegative.add(abs)
      return this.lazy!.unlink(abs) ? 0 : wasiDefs.ERRNO_NOENT
    }
    const ret = super.path_unlink_file(this.transform(path_str))
    const rel = this.rootRel(path_str)
    if (ret === 0 && rel != null && rel !== '') this.sync.delete(rel)
    return ret
  }

  // shimのrenameはpath_unlink→path_linkの組で実装されるため、
  // unlinkしたinodeを控えてlink時にリネームとして同期する
  private pendingRename = new Map<Inode, string>()

  override path_unlink(path_str: string) {
    const result = super.path_unlink(this.transform(path_str))
    const rel = this.rootRel(path_str)
    if (result.ret === 0 && result.inode_obj != null && rel != null && rel !== '') {
      this.pendingRename.set(result.inode_obj, rel)
      // shimのrenameはunlink→linkを同期的に続ける。linkが来なければ
      // 通常の削除として確定し、残留エントリが後の無関係なlinkを
      // リネームと誤認しないようにする
      const inode = result.inode_obj
      queueMicrotask(() => {
        if (this.pendingRename.get(inode) === rel) {
          this.pendingRename.delete(inode)
          this.sync.delete(rel)
        }
      })
    }
    return result
  }

  override path_link(path_str: string, inode: Inode, allow_dir: boolean): number {
    const ret = super.path_link(this.transform(path_str), inode, allow_dir)
    const rel = this.rootRel(path_str)
    if (ret !== 0 || rel == null || rel === '') return ret
    const from = this.pendingRename.get(inode)
    this.pendingRename.delete(inode)
    if (inode instanceof Directory) {
      const walk = (dir: Directory, srcPrefix: string | null, dstPrefix: string) => {
        for (const [name, child] of dir.contents) {
          if (child instanceof Directory) {
            walk(
              child,
              srcPrefix == null ? null : `${srcPrefix}/${name}`,
              `${dstPrefix}/${name}`
            )
          } else if (child instanceof File) {
            const dst = `${dstPrefix}/${name}`
            const read = () => {
              const current = this.resolve(dst)
              return current instanceof File ? current.data : null
            }
            if (srcPrefix != null) this.sync.rename(`${srcPrefix}/${name}`, dst, read)
            else this.sync.write(dst, read)
          }
        }
      }
      walk(inode, from ?? null, rel)
    } else if (inode instanceof File) {
      const read = () => {
        const current = this.resolve(rel)
        return current instanceof File ? current.data : null
      }
      if (from != null && from !== rel) this.sync.rename(from, rel, read)
      else this.markWrite(rel)
    }
    return ret
  }
}

/** 遅延取得した範囲外ディレクトリ。相対openも遅延経路へ回す。 */
class LazyOpenDirectory extends OpenDirectory {
  constructor(
    dir: Directory,
    private abs: string,
    private preopen: SyncPreopenDirectory
  ) {
    super(dir)
  }

  override path_open(
    _dirflags: number,
    path_str: string,
    oflags: number,
    _fs_rights_base: bigint,
    _fs_rights_inheriting: bigint,
    fd_flags: number
  ) {
    const child = path_str.startsWith('/')
      ? path_str
      : `${this.abs}/${path_str}`
    return this.preopen.lazyOpen(child, oflags, fd_flags)
  }

  override path_filestat_get(_flags: number, path_str: string) {
    const child = path_str.startsWith('/')
      ? path_str
      : `${this.abs}/${path_str}`
    return this.preopen.lazyStat(child)
  }
}

function flattenDirectory(contents: Map<string, Inode>, prefix: string, out: FileTree): void {
  for (const [name, inode] of contents) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (inode instanceof Directory) flattenDirectory(inode.contents, path, out)
    else if (inode instanceof File) out[path] = new Uint8Array(inode.data)
  }
}

self.onmessage = serialMessageHandler<ToolRequest>(async (event) => {
  const req = event.data
  if (req.type !== 'run') return
  setLocaleOverride(req.locale ?? null)
  const { id } = req
  try {
    if (req.wasm == null) throw new Error(t('worker.wasm.noBinary'))
    const sync = new WriteSyncReporter((changes, transfer) =>
      post({ type: 'fsync', id, changes }, transfer)
    )
    const preopen = new SyncPreopenDirectory(
      buildDirectory(req.files),
      sync,
      req.filesRoot ?? req.cwd,
      req.cwd,
      req.lazyFsSab != null ? new LazyFsClient(req.lazyFsSab) : null
    )
    const env = Object.entries(req.env).map(([k, v]) => `${k}=${v}`)
    const wasi = new WASI(req.args, env, [
      new StdinFd(
        req.stdinSab != null
          ? new StdinReader(req.stdinSab)
          : req.stdinBytes != null
            ? new BufferedStdin(req.stdinBytes)
            : null,
        () => sync.flushNow()
      ),
      new OutputFd((data) => post({ type: 'stdout', id, data }, [data.buffer as ArrayBuffer])),
      new OutputFd((data) => post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])),
      preopen
    ])
    const { instance } = (await WebAssembly.instantiate(req.wasm, {
      wasi_snapshot_preview1: wasi.wasiImport
    })) as unknown as WebAssembly.WebAssemblyInstantiatedSource
    let code = 0
    try {
      code = wasi.start(instance as Parameters<WASI['start']>[0])
    } catch (e) {
      if (e instanceof WASIProcExit) code = e.code
      else throw e
    }
    sync.flushNow()
    const files: FileTree = {}
    flattenDirectory(preopen.dir.contents, '', files)
    post(
      { type: 'done', id, code, files },
      Object.values(files).map((data) => data.buffer as ArrayBuffer)
    )
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  }
})
