// WASI snapshot_preview1 の import オブジェクト生成。
//
// ゲスト（clang でコンパイルした C プログラム等）の同期 syscall を、
// 同期 FS クライアント（fsSync）へ写すアダプタ。fsSync の実体は
// VFS デーモンへの SAB 同期 RPC でも、テスト用モックでもよい。
// このファイル自体は FS の実体を持たず、fd 表と WASI 意味論だけを持つ。
//
// 使い方:
//   const { imports, setMemory } = createWasiImports({
//     fsSync, args: ['prog', 'a'], env: { PATH: '/usr/bin' },
//     cwd: '/home/user/workspace',
//     stdin: { read: (n) => Uint8Array },
//     stdout: { write: (bytes) => {} },
//     stderr: { write: (bytes) => {} },
//     onExit: (code) => {},
//   })
//   const { instance } = await WebAssembly.instantiate(bytes, {
//     wasi_snapshot_preview1: imports,
//   })
//   setMemory(instance.exports.memory)
//   instance.exports._start()  // proc_exit で WasiExit が投げられる

/** proc_exit 時に投げる例外。code が終了コード。 */
export class WasiExit extends Error {
  constructor(code) {
    super(`proc_exit(${code})`)
    this.name = 'WasiExit'
    this.code = code
  }
}

// WASI errno（preview1 標準値）。
export const ERRNO = {
  SUCCESS: 0,
  '2BIG': 1,
  ACCES: 2,
  ADDRINUSE: 3,
  ADDRNOTAVAIL: 4,
  AFNOSUPPORT: 5,
  AGAIN: 6,
  ALREADY: 7,
  BADF: 8,
  BADMSG: 9,
  BUSY: 10,
  CANCELED: 11,
  CHILD: 12,
  CONNABORTED: 13,
  CONNREFUSED: 14,
  CONNRESET: 15,
  DEADLK: 16,
  DESTADDRREQ: 17,
  DOM: 18,
  DQUOT: 19,
  EXIST: 20,
  FAULT: 21,
  FBIG: 22,
  HOSTUNREACH: 23,
  IDRM: 24,
  ILSEQ: 25,
  INPROGRESS: 26,
  INTR: 27,
  INVAL: 28,
  IO: 29,
  ISCONN: 30,
  ISDIR: 31,
  LOOP: 32,
  MFILE: 33,
  MLINK: 34,
  MSGSIZE: 35,
  MULTIHOP: 36,
  NAMETOOLONG: 37,
  NETDOWN: 38,
  NETRESET: 39,
  NETUNREACH: 40,
  NFILE: 41,
  NOBUFS: 42,
  NODEV: 43,
  NOENT: 44,
  NOEXEC: 45,
  NOLCK: 46,
  NOLINK: 47,
  NOMEM: 48,
  NOMSG: 49,
  NOPROTOOPT: 50,
  NOSPC: 51,
  NOSYS: 52,
  NOTCONN: 53,
  NOTDIR: 54,
  NOTEMPTY: 55,
  NOTRECOVERABLE: 56,
  NOTSOCK: 57,
  NOTSUP: 58,
  NOTTY: 59,
  NXIO: 60,
  OVERFLOW: 61,
  OWNERDEAD: 62,
  PERM: 63,
  PIPE: 64,
  PROTO: 65,
  PROTONOSUPPORT: 66,
  PROTOTYPE: 67,
  RANGE: 68,
  ROFS: 69,
  SPIPE: 70,
  SRCH: 71,
  STALE: 72,
  TIMEDOUT: 73,
  TXTBSY: 74,
  XDEV: 75,
  NOTCAPABLE: 76,
}

// fsSync 側の errno 文字列（'ENOENT' 等）から WASI errno への変換。
// 'EOPNOTSUPP' / 'ENOTSUP' はどちらも WASI NOTSUP に寄せる。
const ERRNO_BY_NAME = {}
for (const [name, value] of Object.entries(ERRNO)) {
  if (name !== 'SUCCESS') ERRNO_BY_NAME[`E${name}`] = value
}
ERRNO_BY_NAME.EOPNOTSUPP = ERRNO.NOTSUP
ERRNO_BY_NAME.ENOTSUP = ERRNO.NOTSUP
ERRNO_BY_NAME.EAGAIN = ERRNO.AGAIN
ERRNO_BY_NAME.EWOULDBLOCK = ERRNO.AGAIN

export const FILETYPE = {
  UNKNOWN: 0,
  BLOCK_DEVICE: 1,
  CHARACTER_DEVICE: 2,
  DIRECTORY: 3,
  REGULAR_FILE: 4,
  SOCKET_DGRAM: 5,
  SOCKET_STREAM: 6,
  SYMBOLIC_LINK: 7,
}

const FDFLAGS = { APPEND: 1, DSYNC: 2, NONBLOCK: 4, RSYNC: 8, SYNC: 16 }
const OFLAGS = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 }
const LOOKUPFLAGS = { SYMLINK_FOLLOW: 1 }

// rights ビット（u64）。
const RIGHTS = {
  FD_DATASYNC: 1n << 0n,
  FD_READ: 1n << 1n,
  FD_SEEK: 1n << 2n,
  FD_FDSTAT_SET_FLAGS: 1n << 3n,
  FD_SYNC: 1n << 4n,
  FD_TELL: 1n << 5n,
  FD_WRITE: 1n << 6n,
  FD_ADVISE: 1n << 7n,
  FD_ALLOCATE: 1n << 8n,
  PATH_CREATE_DIRECTORY: 1n << 9n,
  PATH_CREATE_FILE: 1n << 10n,
  PATH_LINK_SOURCE: 1n << 11n,
  PATH_LINK_TARGET: 1n << 12n,
  PATH_OPEN: 1n << 13n,
  FD_READDIR: 1n << 14n,
  PATH_READLINK: 1n << 15n,
  PATH_RENAME_SOURCE: 1n << 16n,
  PATH_RENAME_TARGET: 1n << 17n,
  PATH_FILESTAT_GET: 1n << 18n,
  PATH_FILESTAT_SET_TIMES: 1n << 19n,
  FD_FILESTAT_GET: 1n << 20n,
  FD_FILESTAT_SET_SIZE: 1n << 21n,
  FD_FILESTAT_SET_TIMES: 1n << 22n,
  PATH_SYMLINK: 1n << 23n,
  PATH_REMOVE_DIRECTORY: 1n << 24n,
  PATH_UNLINK_FILE: 1n << 25n,
  POLL_FD_READWRITE: 1n << 26n,
  SOCK_SHUTDOWN: 1n << 27n,
  SOCK_ACCEPT: 1n << 28n,
}
const ALL_RIGHTS = (1n << 29n) - 1n

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function errnoOf(error) {
  if (error instanceof WasiExit) throw error
  const code = error?.code
  if (typeof code === 'number') return code
  if (typeof code === 'string' && code in ERRNO_BY_NAME) {
    return ERRNO_BY_NAME[code]
  }
  // メモリ範囲外アクセス（DataView の RangeError 等）は EFAULT。
  if (error instanceof RangeError) return ERRNO.FAULT
  return ERRNO.IO
}

function fail(code) {
  const error = new Error(code)
  error.code = code
  throw error
}

/** 絶対パスを正規化する（'.' / '..' 解決、末尾スラッシュ除去）。 */
function normalizeAbsolute(path) {
  const parts = []
  for (const part of String(path).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

function parentPath(path) {
  const normalized = normalizeAbsolute(path)
  if (normalized === '/') return '/'
  const index = normalized.lastIndexOf('/')
  return index === 0 ? '/' : normalized.slice(0, index)
}

function filetypeOfKind(kind) {
  switch (kind) {
    case 'file':
      return FILETYPE.REGULAR_FILE
    case 'directory':
      return FILETYPE.DIRECTORY
    case 'symlink':
      return FILETYPE.SYMBOLIC_LINK
    default:
      return FILETYPE.UNKNOWN
  }
}

/**
 * WASI import オブジェクトを生成する。
 *
 * @param {object} options
 * @param {object} options.fsSync 同期 FS クライアント（前提インターフェース参照）
 * @param {string[]} [options.args] argv（args[0] がプログラム名）
 * @param {Record<string,string>|string[]|Map<string,string>} [options.env]
 * @param {string} [options.cwd] 作業ディレクトリ。preopenPath 未指定時は
 *   これを preopen（fd 3）として見せる（wasi-libc の初期 cwd になる）。
 * @param {string} [options.preopenPath] preopen するパス。既定は cwd ?? '/'。
 *   '/' 全体を見せたい場合は明示的に '/' を渡す。
 * @param {{read(length:number):Uint8Array}} [options.stdin]
 * @param {{write(bytes:Uint8Array):void}} [options.stdout]
 * @param {{write(bytes:Uint8Array):void}} [options.stderr]
 * @param {(code:number)=>void} [options.onExit] proc_exit 時に呼ばれる
 * @param {{isTty?:boolean, cols?:number, rows?:number,
 *   onTermiosChange?:(state:object)=>void}} [options.tty]
 *   avfs_tty 拡張（termios/winsize）。未指定時は従来挙動
 *   （stdio は character device、ttyImports は ENOTTY）。
 * @param {{endpoint: object, buffers?: {handle:number, sab:SharedArrayBuffer}[],
 *   arena?: object, arenas?: object[],
 *   registerBuffer?: (handle:number, sab:SharedArrayBuffer)=>void}} [options.display]
 *   avfs_display 拡張（Wayland）。endpoint は SAB リング輸送層の
 *   クライアント端点（send / receiveTimeout / closed）。buffers は
 *   コンポジタへ事前登録済みの wl_shm pool 用共有バッファ。
 *   arena があれば任意サイズを切り出して割り当てる（コンポジタ側は
 *   slot ビューを事前登録済みなので順序保証付き）。
 *   registerBuffer があれば不足分を動的確保して同期登録する。
 *   未指定時は displayImports.available() が 0 を返す。
 * @param {object} [options.spawn] avfs_spawn 拡張（exec / posix_spawn
 *   委譲）。src/process/spawn.js の SpawnClient。未指定時は
 *   spawnImports.available() が 0 を返し、spawn は ENOSYS。
 * @param {number} [options.pid] 自プロセス pid（getpid 用）。
 * @returns {{imports: object, ttyImports: object, displayImports: object,
 *   spawnImports: object,
 *   setMemory: (memory: WebAssembly.Memory)=>void,
 *   setTerminalSize: (cols:number, rows:number)=>void}}
 */
export function createWasiImports(options = {}) {
  const {
    fsSync,
    args = [],
    env = {},
    cwd,
    stdin = { read: () => new Uint8Array(0) },
    stdout = { write: () => {} },
    stderr = { write: () => {} },
    onExit,
    tty = null,
    display = null,
    spawn = null,
    pid = 1,
  } = options
  if (fsSync == null) throw new Error('createWasiImports: fsSync is required')
  const preopenPath = normalizeAbsolute(options.preopenPath ?? cwd ?? '/')

  const argv = [...args].map(String)
  const environ =
    env instanceof Map
      ? [...env].map(([k, v]) => `${k}=${v}`)
      : Array.isArray(env)
        ? env.map(String)
        : Object.entries(env).map(([k, v]) => `${k}=${v}`)

  let memory = null
  const setMemory = (mem) => {
    memory = mem
  }

  // メモリビューは毎回作り直す（memory.grow で buffer が差し替わるため）。
  function view() {
    if (memory == null) fail('EFAULT')
    return new DataView(memory.buffer)
  }
  function bytes() {
    if (memory == null) fail('EFAULT')
    return new Uint8Array(memory.buffer)
  }
  function checkRange(ptr, length) {
    if (
      !Number.isInteger(ptr) ||
      !Number.isInteger(length) ||
      ptr < 0 ||
      length < 0 ||
      ptr + length > bytes().length
    ) {
      fail('EFAULT')
    }
  }
  const getU8 = (ptr) => view().getUint8(ptr)
  const getU16 = (ptr) => view().getUint16(ptr, true)
  const getU32 = (ptr) => view().getUint32(ptr, true)
  const getU64 = (ptr) => view().getBigUint64(ptr, true)
  const setU8 = (ptr, v) => view().setUint8(ptr, v)
  const setU16 = (ptr, v) => view().setUint16(ptr, v, true)
  const setU32 = (ptr, v) => view().setUint32(ptr, v >>> 0, true)
  const setU64 = (ptr, v) => view().setBigUint64(ptr, BigInt(v), true)

  function readString(ptr, length) {
    checkRange(ptr, length)
    return decoder.decode(bytes().subarray(ptr, ptr + length))
  }
  function writeBytes(ptr, data) {
    checkRange(ptr, data.length)
    bytes().set(data, ptr)
  }

  // --- fd 表 ---
  // entry: { kind, path?, handle?, read, write, append, handleAppend,
  //          flags, rightsBase, rightsInheriting, dirOffset }
  const fds = new Map()
  let nextFd = 4
  const stdioRights = (read, write) =>
    (read ? RIGHTS.FD_READ : 0n) |
    (write ? RIGHTS.FD_WRITE : 0n) |
    RIGHTS.FD_FDSTAT_SET_FLAGS |
    RIGHTS.POLL_FD_READWRITE
  fds.set(0, {
    kind: 'stdin', read: true, write: false, flags: 0,
    rightsBase: stdioRights(true, false), rightsInheriting: 0n,
  })
  fds.set(1, {
    kind: 'stdout', read: false, write: true, flags: 0,
    rightsBase: stdioRights(false, true), rightsInheriting: 0n,
  })
  fds.set(2, {
    kind: 'stderr', read: false, write: true, flags: 0,
    rightsBase: stdioRights(false, true), rightsInheriting: 0n,
  })
  fds.set(3, {
    kind: 'preopen', path: preopenPath, read: true, write: false, flags: 0,
    rightsBase: ALL_RIGHTS, rightsInheriting: ALL_RIGHTS, dirOffset: 0,
  })
  // cwd の preopen だけだと、wasi-libc の最長 prefix 一致で
  // cwd 外の絶対パス（/tmp 等）が解決できない。'/' も preopen
  // しておく（アクセス可否の最終判定は VFS の ACL）。
  if (preopenPath !== '/') {
    fds.set(4, {
      kind: 'preopen', path: '/', read: true, write: false, flags: 0,
      rightsBase: ALL_RIGHTS, rightsInheriting: ALL_RIGHTS, dirOffset: 0,
    })
    nextFd = 5
  }

  function entryOf(fd) {
    const entry = fds.get(fd)
    if (entry == null) fail('EBADF')
    return entry
  }
  function dirEntryOf(fd) {
    const entry = entryOf(fd)
    if (entry.kind !== 'preopen' && entry.kind !== 'dir') fail('ENOTDIR')
    return entry
  }

  /**
   * dir fd 基準でパスを絶対パスへ解決する。
   * 絶対パスはそのまま、相対パスは dir のパスへ連結する。
   * '..' で preopen の外へ出ることも許す（アクセス可否の最終判定は
   * fsSync 側＝VFS デーモンの ACL が行う前提）。
   */
  function resolvePath(dirEntry, path) {
    if (path === '') fail('ENOENT')
    if (path.startsWith('/')) return normalizeAbsolute(path)
    return normalizeAbsolute(`${dirEntry.path}/${path}`)
  }

  function writeFilestat(ptr, stat, kindOverride) {
    checkRange(ptr, 64)
    const dv = view()
    dv.setBigUint64(ptr + 0, 1n, true) // st_dev（固定値）
    dv.setBigUint64(ptr + 8, BigInt(stat?.ino ?? 0), true)
    dv.setUint8(ptr + 16, filetypeOfKind(kindOverride ?? stat?.kind))
    // +17..23 は padding（0 のままにするため明示的に消す）
    for (let i = 17; i < 24; i++) dv.setUint8(ptr + i, 0)
    dv.setBigUint64(ptr + 24, BigInt(stat?.nlink ?? 1), true)
    dv.setBigUint64(ptr + 32, BigInt(stat?.size ?? 0), true)
    const atim = BigInt(Math.round((stat?.atimeMs ?? stat?.mtimeMs ?? 0) * 1e6))
    const mtim = BigInt(Math.round((stat?.mtimeMs ?? 0) * 1e6))
    const ctim = BigInt(Math.round((stat?.ctimeMs ?? stat?.mtimeMs ?? 0) * 1e6))
    dv.setBigUint64(ptr + 40, atim, true)
    dv.setBigUint64(ptr + 48, mtim, true)
    dv.setBigUint64(ptr + 56, ctim, true)
  }

  function readIovecs(iovs, iovsLen) {
    checkRange(iovs, iovsLen * 8)
    const list = []
    for (let i = 0; i < iovsLen; i++) {
      list.push({ ptr: getU32(iovs + i * 8), len: getU32(iovs + i * 8 + 4) })
    }
    return list
  }

  // 例外を errno へ変換するラッパ。WasiExit は素通しする。
  const wrap = (fn) => (...callArgs) => {
    try {
      return fn(...callArgs) ?? ERRNO.SUCCESS
    } catch (error) {
      return errnoOf(error)
    }
  }

  function writeStringTable(strings, tablePtr, bufPtr) {
    let offset = bufPtr
    strings.forEach((str, i) => {
      const data = encoder.encode(`${str}\0`)
      setU32(tablePtr + i * 4, offset)
      writeBytes(offset, data)
      offset += data.length
    })
  }
  const stringTableSize = (strings) =>
    strings.reduce((sum, s) => sum + encoder.encode(s).length + 1, 0)

  const imports = {
    // --- args / environ ---
    args_sizes_get: wrap((argcPtr, argvBufSizePtr) => {
      setU32(argcPtr, argv.length)
      setU32(argvBufSizePtr, stringTableSize(argv))
    }),
    args_get: wrap((argvPtr, argvBufPtr) => {
      writeStringTable(argv, argvPtr, argvBufPtr)
    }),
    environ_sizes_get: wrap((countPtr, sizePtr) => {
      setU32(countPtr, environ.length)
      setU32(sizePtr, stringTableSize(environ))
    }),
    environ_get: wrap((environPtr, environBufPtr) => {
      writeStringTable(environ, environPtr, environBufPtr)
    }),

    // --- fd 基本 ---
    fd_close: wrap((fd) => {
      const entry = entryOf(fd)
      fds.delete(fd)
      if (entry.kind === 'file' && entry.handle != null) {
        fsSync.close(entry.handle)
      }
      if (entry.kind === 'stdin') stdin.close?.()
      if (entry.kind === 'spawn-pipe-read' ||
          entry.kind === 'spawn-pipe-write') {
        entry.pipe.close()
      }
    }),
    fd_renumber: wrap((from, to) => {
      const entry = entryOf(from)
      if (from === to) return
      const target = fds.get(to)
      if (target?.kind === 'file' && target.handle != null) {
        try { fsSync.close(target.handle) } catch { /* 無視 */ }
      }
      if (target?.kind === 'spawn-pipe-read' ||
          target?.kind === 'spawn-pipe-write') {
        target.pipe.close()
      }
      fds.delete(from)
      fds.set(to, entry)
    }),
    fd_fdstat_get: wrap((fd, buf) => {
      const entry = entryOf(fd)
      checkRange(buf, 24)
      const dv = view()
      const filetype =
        entry.kind === 'preopen' || entry.kind === 'dir'
          ? FILETYPE.DIRECTORY
          : entry.kind === 'file'
            ? FILETYPE.REGULAR_FILE
            : tty != null && !tty.isTty
              ? FILETYPE.UNKNOWN
              : FILETYPE.CHARACTER_DEVICE
      dv.setUint8(buf + 0, filetype)
      dv.setUint8(buf + 1, 0)
      dv.setUint16(buf + 2, entry.flags ?? 0, true)
      dv.setUint32(buf + 4, 0, true)
      dv.setBigUint64(buf + 8, entry.rightsBase ?? 0n, true)
      dv.setBigUint64(buf + 16, entry.rightsInheriting ?? 0n, true)
    }),
    fd_fdstat_set_flags: wrap((fd, flags) => {
      const entry = entryOf(fd)
      entry.flags = flags
      entry.append = (flags & FDFLAGS.APPEND) !== 0
    }),
    fd_prestat_get: wrap((fd, buf) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'preopen') fail('EBADF')
      checkRange(buf, 8)
      setU8(buf, 0) // prestat type: dir
      setU8(buf + 1, 0)
      setU16(buf + 2, 0)
      setU32(buf + 4, encoder.encode(entry.path).length)
    }),
    fd_prestat_dir_name: wrap((fd, pathPtr, pathLen) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'preopen') fail('EBADF')
      const data = encoder.encode(entry.path)
      writeBytes(pathPtr, data.subarray(0, Math.min(pathLen, data.length)))
    }),

    fd_filestat_get: wrap((fd, buf) => {
      const entry = entryOf(fd)
      if (entry.kind === 'file') {
        writeFilestat(buf, fsSync.fstat(entry.handle))
      } else if (entry.kind === 'preopen' || entry.kind === 'dir') {
        writeFilestat(buf, fsSync.stat(entry.path))
      } else {
        // 標準入出力は character device、サイズ0。
        writeFilestat(
          buf,
          { ino: fd, kind: 'file', size: 0, nlink: 1, mtimeMs: 0, ctimeMs: 0 },
          'character'
        )
        setU8(buf + 16, FILETYPE.CHARACTER_DEVICE)
      }
    }),
    fd_filestat_set_size: wrap((fd, size) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'file') fail('EBADF')
      fsSync.truncateHandle(entry.handle, Number(size))
    }),
    fd_filestat_set_times: wrap((fd, atim, mtim, fstFlags) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'file' && entry.kind !== 'dir' && entry.kind !== 'preopen') {
        fail('EBADF')
      }
      applyTimes(entry.path, atim, mtim, fstFlags, true)
    }),

    // --- fd 読み書き ---
    fd_read: wrap((fd, iovs, iovsLen, nreadPtr) => {
      const entry = entryOf(fd)
      let total = 0
      for (const iov of readIovecs(iovs, iovsLen)) {
        if (iov.len === 0) continue
        const data = readFrom(entry, iov.len)
        writeBytes(iov.ptr, data)
        total += data.length
        if (data.length < iov.len) break // 短い読み取り / EOF
      }
      setU32(nreadPtr, total)
    }),
    fd_pread: wrap((fd, iovs, iovsLen, offset, nreadPtr) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'file') fail(entry.kind === 'dir' || entry.kind === 'preopen' ? 'EISDIR' : 'ESPIPE')
      if (!entry.read) fail('EBADF')
      let total = 0
      let at = Number(offset)
      for (const iov of readIovecs(iovs, iovsLen)) {
        if (iov.len === 0) continue
        const data = fsSync.pread(entry.handle, at, iov.len)
        writeBytes(iov.ptr, data)
        total += data.length
        at += data.length
        if (data.length < iov.len) break
      }
      setU32(nreadPtr, total)
    }),
    fd_write: wrap((fd, ciovs, ciovsLen, nwrittenPtr) => {
      const entry = entryOf(fd)
      let total = 0
      for (const iov of readIovecs(ciovs, ciovsLen)) {
        if (iov.len === 0) continue
        checkRange(iov.ptr, iov.len)
        // 書き込み中にメモリが差し替わっても壊れないようコピーする。
        const data = bytes().slice(iov.ptr, iov.ptr + iov.len)
        total += writeTo(entry, data)
      }
      setU32(nwrittenPtr, total)
    }),
    fd_pwrite: wrap((fd, ciovs, ciovsLen, offset, nwrittenPtr) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'file') fail(entry.kind === 'dir' || entry.kind === 'preopen' ? 'EISDIR' : 'ESPIPE')
      if (!entry.write) fail('EBADF')
      let total = 0
      let at = Number(offset)
      for (const iov of readIovecs(ciovs, ciovsLen)) {
        if (iov.len === 0) continue
        checkRange(iov.ptr, iov.len)
        const data = bytes().slice(iov.ptr, iov.ptr + iov.len)
        const written = fsSync.pwrite(entry.handle, at, data)
        total += written
        at += written
        if (written < data.length) break
      }
      setU32(nwrittenPtr, total)
    }),
    fd_seek: wrap((fd, offset, whence, newOffsetPtr) => {
      const entry = entryOf(fd)
      if (whence !== 0 && whence !== 1 && whence !== 2) fail('EINVAL')
      let position
      if (entry.kind === 'file') {
        position = fsSync.seek(entry.handle, Number(offset), whence)
      } else if (entry.kind === 'dir' || entry.kind === 'preopen') {
        // seekdir 相当。readdir cookie の基準として保持する。
        const base = whence === 0 ? 0 : whence === 1 ? (entry.dirOffset ?? 0) : 0
        position = base + Number(offset)
        if (position < 0) fail('EINVAL')
        entry.dirOffset = position
      } else {
        fail('ESPIPE')
      }
      setU64(newOffsetPtr, BigInt(position))
    }),
    fd_tell: wrap((fd, offsetPtr) => {
      const entry = entryOf(fd)
      let position
      if (entry.kind === 'file') position = fsSync.seek(entry.handle, 0, 1)
      else if (entry.kind === 'dir' || entry.kind === 'preopen') {
        position = entry.dirOffset ?? 0
      } else fail('ESPIPE')
      setU64(offsetPtr, BigInt(position))
    }),
    fd_sync: wrap((fd) => syncEntry(entryOf(fd))),
    fd_datasync: wrap((fd) => syncEntry(entryOf(fd))),
    fd_advise: wrap((fd) => {
      entryOf(fd)
    }),
    fd_allocate: wrap((fd, offset, len) => {
      const entry = entryOf(fd)
      if (entry.kind !== 'file') fail('EBADF')
      const need = Number(offset) + Number(len)
      const stat = fsSync.fstat(entry.handle)
      if (need > stat.size) fsSync.truncateHandle(entry.handle, need)
    }),

    fd_readdir: wrap((fd, buf, bufLen, cookie, bufusedPtr) => {
      const entry = dirEntryOf(fd)
      const start = Number(cookie)
      const list = readdirEntries(entry.path)
      // cookie 以降を直列化し、bufLen で切り詰める（仕様上、最後の
      // エントリや名前が途中で切れることが許される）。
      const chunks = []
      let total = 0
      for (let i = start; i < list.length; i++) {
        const item = list[i]
        const name = encoder.encode(item.name)
        const header = new Uint8Array(24)
        const dv = new DataView(header.buffer)
        dv.setBigUint64(0, BigInt(i + 1), true) // d_next
        dv.setBigUint64(8, BigInt(item.ino ?? 0), true) // d_ino
        dv.setUint32(16, name.length, true) // d_namlen
        dv.setUint8(20, filetypeOfKind(item.kind)) // d_type
        chunks.push(header, name)
        total += header.length + name.length
        if (total >= bufLen) break
      }
      const flat = new Uint8Array(total)
      let at = 0
      for (const chunk of chunks) {
        flat.set(chunk, at)
        at += chunk.length
      }
      const used = Math.min(bufLen, flat.length)
      writeBytes(buf, flat.subarray(0, used))
      entry.dirOffset = start
      setU32(bufusedPtr, used)
    }),

    // --- path 系 ---
    path_create_directory: wrap((fd, pathPtr, pathLen) => {
      const dir = dirEntryOf(fd)
      fsSync.mkdir(resolvePath(dir, readString(pathPtr, pathLen)))
    }),
    path_remove_directory: wrap((fd, pathPtr, pathLen) => {
      const dir = dirEntryOf(fd)
      fsSync.rmdir(resolvePath(dir, readString(pathPtr, pathLen)))
    }),
    path_unlink_file: wrap((fd, pathPtr, pathLen) => {
      const dir = dirEntryOf(fd)
      const path = resolvePath(dir, readString(pathPtr, pathLen))
      const stat = fsSync.lstat(path)
      if (stat.kind === 'directory') fail('EISDIR')
      fsSync.unlink(path)
    }),
    path_filestat_get: wrap((fd, flags, pathPtr, pathLen, buf) => {
      const dir = dirEntryOf(fd)
      const path = resolvePath(dir, readString(pathPtr, pathLen))
      const stat =
        (flags & LOOKUPFLAGS.SYMLINK_FOLLOW) !== 0
          ? fsSync.stat(path)
          : fsSync.lstat(path)
      writeFilestat(buf, stat)
    }),
    path_filestat_set_times: wrap(
      (fd, flags, pathPtr, pathLen, atim, mtim, fstFlags) => {
        const dir = dirEntryOf(fd)
        const path = resolvePath(dir, readString(pathPtr, pathLen))
        applyTimes(
          path, atim, mtim, fstFlags,
          (flags & LOOKUPFLAGS.SYMLINK_FOLLOW) !== 0
        )
      }
    ),
    path_link: wrap(
      (oldFd, oldFlags, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen) => {
        const oldDir = dirEntryOf(oldFd)
        const newDir = dirEntryOf(newFd)
        let target = resolvePath(oldDir, readString(oldPathPtr, oldPathLen))
        const path = resolvePath(newDir, readString(newPathPtr, newPathLen))
        if ((oldFlags & LOOKUPFLAGS.SYMLINK_FOLLOW) !== 0) {
          target = followSymlinks(target)
        }
        fsSync.link(target, path)
      }
    ),
    path_symlink: wrap((oldPathPtr, oldPathLen, fd, newPathPtr, newPathLen) => {
      const dir = dirEntryOf(fd)
      // リンク先文字列は解決せずそのまま保存する。
      const target = readString(oldPathPtr, oldPathLen)
      const path = resolvePath(dir, readString(newPathPtr, newPathLen))
      fsSync.symlink(target, path)
    }),
    path_readlink: wrap((fd, pathPtr, pathLen, buf, bufLen, nreadPtr) => {
      const dir = dirEntryOf(fd)
      const path = resolvePath(dir, readString(pathPtr, pathLen))
      const data = encoder.encode(fsSync.readlink(path))
      const used = Math.min(bufLen, data.length)
      writeBytes(buf, data.subarray(0, used))
      setU32(nreadPtr, used)
    }),
    path_rename: wrap(
      (oldFd, oldPathPtr, oldPathLen, newFd, newPathPtr, newPathLen) => {
        const oldDir = dirEntryOf(oldFd)
        const newDir = dirEntryOf(newFd)
        fsSync.rename(
          resolvePath(oldDir, readString(oldPathPtr, oldPathLen)),
          resolvePath(newDir, readString(newPathPtr, newPathLen))
        )
      }
    ),
    path_open: wrap(
      (
        fd, dirflags, pathPtr, pathLen, oflags,
        rightsBase, rightsInheriting, fdflags, openedFdPtr
      ) => {
        const dir = dirEntryOf(fd)
        const path = resolvePath(dir, readString(pathPtr, pathLen))
        const follow = (dirflags & LOOKUPFLAGS.SYMLINK_FOLLOW) !== 0
        const wantDirectory = (oflags & OFLAGS.DIRECTORY) !== 0
        const wantWrite = (rightsBase & RIGHTS.FD_WRITE) !== 0n
        const wantRead = (rightsBase & RIGHTS.FD_READ) !== 0n

        // 既存エントリの種別を先に確認し、ディレクトリは handle を
        // 開かずパス保持の entry にする（fsSync.open のディレクトリ
        // 対応に依存しないため）。
        let existing = null
        try {
          existing = follow ? fsSync.stat(path) : fsSync.lstat(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (existing != null && !follow && existing.kind === 'symlink') {
          fail('ELOOP')
        }
        if (existing?.kind === 'directory') {
          if ((oflags & OFLAGS.CREAT) !== 0 && (oflags & OFLAGS.EXCL) !== 0) {
            fail('EEXIST')
          }
          if (wantWrite || (oflags & OFLAGS.TRUNC) !== 0) fail('EISDIR')
          const newFd = nextFd++
          fds.set(newFd, {
            kind: 'dir', path, read: true, write: false, flags: fdflags,
            rightsBase, rightsInheriting, dirOffset: 0,
          })
          setU32(openedFdPtr, newFd)
          return
        }
        if (existing != null && wantDirectory) fail('ENOTDIR')
        if (existing == null && wantDirectory && (oflags & OFLAGS.CREAT) === 0) {
          fail('ENOENT')
        }

        const append = (fdflags & FDFLAGS.APPEND) !== 0
        const handle = fsSync.open(path, {
          // rights がどちらも無い場合は読み取りとして開く
          // （wasi-libc は通常どちらかを立てる）。
          read: wantRead || !wantWrite,
          write: wantWrite,
          create: (oflags & OFLAGS.CREAT) !== 0,
          exclusive: (oflags & OFLAGS.EXCL) !== 0,
          truncate: (oflags & OFLAGS.TRUNC) !== 0,
          append,
        })
        const newFd = nextFd++
        fds.set(newFd, {
          kind: 'file', path, handle,
          read: wantRead || !wantWrite, write: wantWrite,
          append, handleAppend: append, flags: fdflags,
          rightsBase, rightsInheriting,
        })
        setU32(openedFdPtr, newFd)
      }
    ),

    // --- プロセス / 時計 / 乱数 ---
    proc_exit: (code) => {
      for (const entry of fds.values()) {
        if (entry.kind === 'spawn-pipe-read' ||
            entry.kind === 'spawn-pipe-write') {
          entry.pipe.close()
        }
      }
      try {
        onExit?.(code)
      } finally {
        throw new WasiExit(code)
      }
    },
    proc_raise: wrap(() => fail('ENOTSUP')),
    sched_yield: wrap(() => {}),
    clock_res_get: wrap((id, resultPtr) => {
      if (id < 0 || id > 3) fail('EINVAL')
      setU64(resultPtr, 1000n) // 1us 相当として申告
    }),
    clock_time_get: wrap((id, _precision, resultPtr) => {
      let ns
      if (id === 0) ns = BigInt(Date.now()) * 1_000_000n
      else if (id >= 1 && id <= 3) {
        ns = BigInt(Math.floor(performance.now() * 1e6))
      } else fail('EINVAL')
      setU64(resultPtr, ns)
    }),
    random_get: wrap((buf, bufLen) => {
      checkRange(buf, bufLen)
      const target = bytes().subarray(buf, buf + bufLen)
      // getRandomValues は1回 65536 バイトまで。
      for (let at = 0; at < target.length; at += 65536) {
        crypto.getRandomValues(target.subarray(at, at + 65536))
      }
    }),

    poll_oneoff: wrap((inPtr, outPtr, nsubscriptions, neventsPtr) => {
      if (nsubscriptions === 0) fail('EINVAL')
      checkRange(inPtr, nsubscriptions * 48)
      const subscriptions = []
      for (let i = 0; i < nsubscriptions; i++) {
        const base = inPtr + i * 48
        const type = getU8(base + 8)
        subscriptions.push({
          userdata: getU64(base),
          type,
          clockId: type === 0 ? getU32(base + 16) : 0,
          timeout: type === 0 ? getU64(base + 24) : 0n,
          clockFlags: type === 0 ? getU16(base + 40) : 0,
          fd: type === 1 || type === 2 ? getU32(base + 16) : -1,
        })
      }
      // fd_write とファイル fd_read は即時 ready。stdin の fd_read は
      // リングバッファの available / eof で判定し、どちらも無く
      // タイマーも無ければ stdin 到着までブロックする。
      const stdinReady = () =>
        typeof stdin.available !== 'number' || stdin.available > 0 || stdin.eof
      const pipeReady = (fd) => {
        const entry = fds.get(fd)
        return entry?.kind !== 'spawn-pipe-read' ||
          entry.pipe.available > 0 || entry.pipe.eof
      }
      let fdReady = subscriptions.filter((s) =>
        s.type === 2 || (s.type === 1 &&
          (fds.get(s.fd)?.kind !== 'stdin' || stdinReady()) &&
          pipeReady(s.fd)))
      const clocks = subscriptions.filter((s) => s.type === 0)
      if (fdReady.length + clocks.length !== subscriptions.length) {
        fail('EINVAL')
      }
      let readyClocks = []
      if (clocks.length > 0) {
        const deadlines = clocks.map((s) => ({
          sub: s,
          waitMs: clockWaitMs(s),
        }))
        const earliest = Math.min(...deadlines.map((d) => d.waitMs))
        // fd が ready なら待たない。タイマーだけなら最早期限まで寝る。
        if (fdReady.length === 0 && earliest > 0) sleepMs(earliest)
        const elapsed = fdReady.length === 0 ? earliest : 0
        readyClocks = deadlines
          .filter((d) => d.waitMs <= elapsed)
          .map((d) => d.sub)
        if (readyClocks.length === 0 && fdReady.length === 0) {
          readyClocks = [deadlines[0].sub]
        }
      }
      if (fdReady.length === 0 && readyClocks.length === 0) {
        const pipeSub = subscriptions.find((s) =>
          s.type === 1 && fds.get(s.fd)?.kind === 'spawn-pipe-read')
        const stdinSub = subscriptions.find((s) =>
          s.type === 1 && fds.get(s.fd)?.kind === 'stdin')
        if (pipeSub != null && stdinSub == null) {
          // データか EOF まで待つ（消費はしない: 1バイト読んで戻せない
          // ため、available が立つまで短く待つ）
          const pipe = fds.get(pipeSub.fd).pipe
          while (pipe.available === 0 && !pipe.eof) sleepMs(1)
        } else {
          stdin.read(0) // データか EOF まで待つ（消費はしない）
        }
        fdReady = subscriptions.filter((s) =>
          s.type === 2 || (s.type === 1 && pipeReady(s.fd)))
      }
      const events = [...readyClocks, ...fdReady]
      checkRange(outPtr, events.length * 32)
      events.forEach((sub, i) => {
        const base = outPtr + i * 32
        setU64(base, sub.userdata)
        setU16(base + 8, 0) // error
        setU8(base + 10, sub.type)
        setU8(base + 11, 0)
        setU32(base + 12, 0)
        if (sub.type === 1 || sub.type === 2) {
          setU64(base + 16, BigInt(readyBytes(sub)))
          setU16(base + 24, 0) // fd_readwrite flags（hangup 無し）
          setU16(base + 26, 0)
          setU32(base + 28, 0)
        } else {
          setU64(base + 16, 0n)
          setU64(base + 24, 0n)
        }
      })
      setU32(neventsPtr, events.length)
    }),

    // --- ソケット（未対応） ---
    sock_accept: wrap(() => fail('ENOTSUP')),
    sock_recv: wrap(() => fail('ENOTSUP')),
    sock_send: wrap(() => fail('ENOTSUP')),
    sock_shutdown: wrap(() => fail('ENOTSUP')),
  }

  function readFrom(entry, length) {
    if (entry.kind === 'stdin') {
      const data = tty?.isTty && (termiosState.c_lflag & 0x2) === 0 &&
          typeof stdin.readTimed === 'function'
        ? stdin.readTimed(length, {
            vmin: termiosState.c_cc[6],
            vtimeMs: termiosState.c_cc[5] * 100 })
        : stdin.read(length)
      return data instanceof Uint8Array ? data : new Uint8Array(data ?? [])
    }
    if (entry.kind === 'spawn-pipe-read') {
      return (entry.flags & FDFLAGS.NONBLOCK) !== 0
        ? entry.pipe.readAvailable(length)
        : entry.pipe.read(length)
    }
    if (entry.kind === 'dir' || entry.kind === 'preopen') fail('EISDIR')
    if (entry.kind !== 'file' || !entry.read) fail('EBADF')
    return fsSync.read(entry.handle, length)
  }

  function writeTo(entry, data) {
    if (entry.kind === 'stdout') {
      stdout.write(data)
      return data.length
    }
    if (entry.kind === 'stderr') {
      stderr.write(data)
      return data.length
    }
    if (entry.kind === 'spawn-pipe-write') {
      if ((entry.flags & FDFLAGS.NONBLOCK) !== 0) {
        const written = entry.pipe.writeAvailable(data)
        if (written === 0 && data.length > 0) fail('EAGAIN')
        return written
      }
      return entry.pipe.write(data)
    }
    if (entry.kind === 'dir' || entry.kind === 'preopen') fail('EISDIR')
    if (entry.kind !== 'file' || !entry.write) fail('EBADF')
    // fd_fdstat_set_flags で後から append 化された場合は末尾へ寄せる。
    // 逆（append で開いて後から外す）は handle 側の性質を変えられない。
    if (entry.append && !entry.handleAppend) {
      fsSync.seek(entry.handle, 0, 2)
    }
    const written = fsSync.write(entry.handle, data)
    if ((entry.flags & (FDFLAGS.DSYNC | FDFLAGS.SYNC | FDFLAGS.RSYNC)) !== 0) {
      fsSync.fsync(entry.handle)
    }
    return written
  }

  function syncEntry(entry) {
    if (entry.kind === 'file') fsSync.fsync(entry.handle)
    // 標準入出力・ディレクトリは no-op で成功扱い。
  }

  function readdirEntries(path) {
    const entries = fsSync.readdir(path)
    let selfIno = 0
    let parentIno = 0
    try { selfIno = fsSync.stat(path).ino ?? 0 } catch { /* 無視 */ }
    try { parentIno = fsSync.stat(parentPath(path)).ino ?? 0 } catch { /* 無視 */ }
    return [
      { name: '.', kind: 'directory', ino: selfIno },
      { name: '..', kind: 'directory', ino: parentIno },
      ...entries,
    ]
  }

  function followSymlinks(path) {
    let current = path
    for (let i = 0; i < 40; i++) {
      const stat = fsSync.lstat(current)
      if (stat.kind !== 'symlink') return current
      const target = fsSync.readlink(current)
      current = target.startsWith('/')
        ? normalizeAbsolute(target)
        : normalizeAbsolute(`${parentPath(current)}/${target}`)
    }
    fail('ELOOP')
  }

  // fst_flags: atim=1, atim_now=2, mtim=4, mtim_now=8。
  // 指定の無い側は既存値を保持する。
  function applyTimes(path, atimNs, mtimNs, fstFlags, follow) {
    const now = Date.now()
    const current = follow ? fsSync.stat(path) : fsSync.lstat(path)
    let atimeMs = current.atimeMs ?? current.mtimeMs ?? now
    let mtimeMs = current.mtimeMs ?? now
    if ((fstFlags & 2) !== 0) atimeMs = now
    else if ((fstFlags & 1) !== 0) atimeMs = Number(atimNs) / 1e6
    if ((fstFlags & 8) !== 0) mtimeMs = now
    else if ((fstFlags & 4) !== 0) mtimeMs = Number(mtimNs) / 1e6
    fsSync.utimes(path, atimeMs, mtimeMs)
  }

  function clockWaitMs(sub) {
    const timeoutMs = Number(sub.timeout) / 1e6
    if ((sub.clockFlags & 1) === 0) return Math.max(0, timeoutMs) // 相対
    // 絶対時刻: realtime は epoch、monotonic 系は performance 基準。
    const nowMs = sub.clockId === 0 ? Date.now() : performance.now()
    return Math.max(0, timeoutMs - nowMs)
  }

  function sleepMs(ms) {
    // Worker / Node では Atomics.wait で寝られる。ブラウザのメイン
    // スレッドでは例外になるため、その場合は待たずに戻る
    // （poll_oneoff のタイマーが早く発火する妥協）。
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
    } catch {
      /* 待てない環境では即時発火 */
    }
  }

  function readyBytes(sub) {
    const entry = fds.get(sub.fd)
    if (entry == null) return 0
    if (sub.type === 2) return 65536 // 書き込み可能量の目安
    if (entry.kind === 'file') {
      try {
        const stat = fsSync.fstat(entry.handle)
        const position = fsSync.seek(entry.handle, 0, 1)
        return Math.max(0, stat.size - position)
      } catch {
        return 0
      }
    }
    if (entry.kind === 'stdin' && typeof stdin.available === 'number') {
      return stdin.available
    }
    if (entry.kind === 'spawn-pipe-read') return entry.pipe.available
    return 1
  }


  // --- avfs_tty 拡張（termios / winsize） ---
  // ゲスト側スタブは src/guest/termios.{h,c}。struct termios の
  // レイアウトは同ヘッダと一致させること（size 60）。
  const termiosState = {
    c_iflag: 0x100 | 0x400, c_oflag: 0x1 | 0x2,
    c_cflag: 0x30 | 0x80 | 0x400,
    c_lflag: 0x1 | 0x2 | 0x8 | 0x10 | 0x20 | 0x8000,
    c_line: 0,
    c_cc: (() => {
      const cc = new Array(32).fill(0)
      cc[0] = 3; cc[1] = 28; cc[2] = 127; cc[3] = 21; cc[4] = 4
      cc[6] = 1; cc[8] = 17; cc[9] = 19; cc[10] = 26
      cc[12] = 18; cc[13] = 15; cc[14] = 23; cc[15] = 22
      return cc
    })(),
    c_ispeed: 38400, c_ospeed: 38400
  }
  const terminalSize = { cols: tty?.cols ?? 80, rows: tty?.rows ?? 24 }
  const setTerminalSize = (cols, rows) => {
    terminalSize.cols = cols
    terminalSize.rows = rows
  }
  const ttyCheck = (fd) => {
    if (tty == null || !tty.isTty || fd < 0 || fd > 2) return ERRNO.NOTTY
    return 0
  }
  const ttyImports = {
    tcgetattr: (fd, ptr) => {
      const e = ttyCheck(fd)
      if (e !== 0) return e
      checkRange(ptr, 60)
      setU32(ptr + 0, termiosState.c_iflag)
      setU32(ptr + 4, termiosState.c_oflag)
      setU32(ptr + 8, termiosState.c_cflag)
      setU32(ptr + 12, termiosState.c_lflag)
      setU8(ptr + 16, termiosState.c_line)
      for (let i = 0; i < 32; i++) setU8(ptr + 17 + i, termiosState.c_cc[i])
      setU32(ptr + 52, termiosState.c_ispeed)
      setU32(ptr + 56, termiosState.c_ospeed)
      return 0
    },
    tcsetattr: (fd, action, ptr) => {
      const e = ttyCheck(fd)
      if (e !== 0) return e
      checkRange(ptr, 60)
      termiosState.c_iflag = getU32(ptr + 0)
      termiosState.c_oflag = getU32(ptr + 4)
      termiosState.c_cflag = getU32(ptr + 8)
      termiosState.c_lflag = getU32(ptr + 12)
      termiosState.c_line = getU8(ptr + 16)
      for (let i = 0; i < 32; i++) termiosState.c_cc[i] = getU8(ptr + 17 + i)
      termiosState.c_ispeed = getU32(ptr + 52)
      termiosState.c_ospeed = getU32(ptr + 56)
      tty?.onTermiosChange?.({
        type: 'termios',
        canonical: (termiosState.c_lflag & 0x2) !== 0,
        echo: (termiosState.c_lflag & 0x8) !== 0,
        isig: (termiosState.c_lflag & 0x1) !== 0,
        lflag: termiosState.c_lflag,
        iflag: termiosState.c_iflag,
        oflag: termiosState.c_oflag
      })
      return 0
    },
    tiocgwinsz: (fd, ptr) => {
      const e = ttyCheck(fd)
      if (e !== 0) return e
      checkRange(ptr, 8)
      setU16(ptr + 0, terminalSize.rows)
      setU16(ptr + 2, terminalSize.cols)
      setU16(ptr + 4, 0)
      setU16(ptr + 6, 0)
      return 0
    },
    tiocswinsz: (fd, ptr) => {
      const e = ttyCheck(fd)
      if (e !== 0) return e
      checkRange(ptr, 8)
      terminalSize.rows = getU16(ptr + 0)
      terminalSize.cols = getU16(ptr + 2)
      return 0
    }
  }


  // --- avfs_display 拡張（Wayland クライアント接続） ---
  // ゲスト側スタブは src/guest/wayland-client.{h,c}。ワイヤプロトコルは
  // スタブが組み立て、ここは輸送（SAB リング）と wl_shm pool 用
  // 共有バッファの割当・同期だけを担う。
  const displayBuffers = new Map() // handle -> {sab, used}
  const displayArenas = [
    ...(display?.arena != null ? [display.arena] : []),
    ...(display?.arenas ?? [])
  ].map((arena) => ({
    ...arena,
    sab: arena.sab ?? arena.memory?.buffer,
    used: new Uint8Array(arena.slots)
  }))
  const arenaAllocs = new Map() // handle -> {arena, offset, slots, zeroCopy}
  const displayStats = {
    syncCopies: 0, syncBytes: 0, syncSkips: 0, zeroCopyAllocs: 0
  }
  let nextDisplayHandle = 1
  for (const { handle, sab } of display?.buffers ?? []) {
    displayBuffers.set(handle, { sab, used: false })
    nextDisplayHandle = Math.max(nextDisplayHandle, handle + 1)
  }
  const displayImports = {
    available: () => (display?.endpoint != null ? 1 : 0),
    send: (ptr, len) => {
      if (display?.endpoint == null) return -1
      checkRange(ptr, len)
      // ゲストメモリは grow で差し替わり得るのでコピーして渡す
      display.endpoint.send(bytes().slice(ptr, ptr + len))
      return 0
    },
    // timeoutMs < 0 は無期限。戻り値: 読んだバイト数 / 0 タイムアウト /
    // -1 切断・エラー。
    recv: (ptr, cap, timeoutMs) => {
      if (display?.endpoint == null) return -1
      checkRange(ptr, cap)
      const chunk = display.endpoint.receiveTimeout(cap, timeoutMs)
      if (chunk.length === 0) return display.endpoint.closed ? -1 : 0
      bytes().set(chunk, ptr)
      return chunk.length
    },
    // ptrPtr が非 0 の場合、ゼロコピー経路ではゲストアドレス空間の
    // pool データ位置を書き込む（0 ならゲスト側で通常確保する）。
    shm_alloc: (size, handlePtr, ptrPtr = 0) => {
      if (display?.endpoint == null || size <= 0) return -1
      if (ptrPtr !== 0) setU32(ptrPtr, 0)
      for (const arena of displayArenas) {
        const { sab, baseHandle, slotSize, slots, used } = arena
        const need = Math.ceil(size / slotSize)
        if (need > slots) continue
        let run = 0
        for (let i = 0; i < slots; i++) {
          run = used[i] ? 0 : run + 1
          if (run >= need) {
            const start = i - need + 1
            for (let j = start; j < start + need; j++) used[j] = 1
            const handle = baseHandle + start
            const zeroCopy = arena.memoryOffset != null &&
              memory?.buffer === sab
            arenaAllocs.set(handle, {
              arena, offset: start * slotSize, slots: need, zeroCopy
            })
            displayBuffers.set(handle, { sab, used: true })
            if (zeroCopy) {
              displayStats.zeroCopyAllocs++
              if (ptrPtr !== 0) {
                setU32(ptrPtr, arena.memoryOffset + start * slotSize)
              }
              new Uint8Array(sab, arena.memoryOffset + start * slotSize,
                size).fill(0)
            }
            setU32(handlePtr, handle)
            return 0
          }
        }
      }
      for (const [handle, entry] of displayBuffers) {
        if (!entry.used && entry.sab.byteLength >= size) {
          entry.used = true
          setU32(handlePtr, handle)
          return 0
        }
      }
      if (typeof display.registerBuffer === 'function') {
        const sab = new SharedArrayBuffer(size)
        const handle = nextDisplayHandle++
        display.registerBuffer(handle, sab)
        displayBuffers.set(handle, { sab, used: true })
        setU32(handlePtr, handle)
        return 0
      }
      return -1
    },
    shm_sync: (handle, ptr, len) => {
      const alloc = arenaAllocs.get(handle)
      if (alloc?.zeroCopy) {
        // pool データは既に arena SAB 上にある。コピー不要。
        displayStats.syncSkips++
        return 0
      }
      const entry = displayBuffers.get(handle)
      if (entry == null) return -1
      checkRange(ptr, len)
      const offset = alloc != null
        ? (alloc.arena.memoryOffset ?? 0) + alloc.offset : 0
      const n = Math.min(len, entry.sab.byteLength - offset)
      new Uint8Array(entry.sab, offset, n).set(bytes().subarray(ptr, ptr + n))
      displayStats.syncCopies++
      displayStats.syncBytes += n
      return 0
    },
    shm_free: (handle) => {
      const alloc = arenaAllocs.get(handle)
      if (alloc != null) {
        const start = alloc.offset / alloc.arena.slotSize
        for (let j = start; j < start + alloc.slots; j++) {
          alloc.arena.used[j] = 0
        }
        arenaAllocs.delete(handle)
        displayBuffers.delete(handle)
        return 0
      }
      const entry = displayBuffers.get(handle)
      if (entry != null) entry.used = false
      return 0
    },
    // 統計を u32 x4 で書き込む（syncCopies/syncBytes/syncSkips/
    // zeroCopyAllocs）。ゼロコピー検証用。
    shm_stats: (ptr) => {
      checkRange(ptr, 16)
      setU32(ptr, displayStats.syncCopies)
      setU32(ptr + 4, displayStats.syncBytes)
      setU32(ptr + 8, displayStats.syncSkips)
      setU32(ptr + 12, displayStats.zeroCopyAllocs)
      return 0
    },
    // 読めるデータが来るまで待つ（消費しない）。
    // 戻り値: 1 読める / 0 タイムアウト / -1 切断・エラー。
    poll: (timeoutMs) => {
      if (display?.endpoint == null) return -1
      if (typeof display.endpoint.waitReadable !== 'function') return -1
      if (display.endpoint.waitReadable(timeoutMs)) return 1
      return display.endpoint.closed ? -1 : 0
    }
  }
  displayImports._stats = displayStats


  // --- avfs_spawn 拡張（exec / posix_spawn 委譲） ---
  // ゲスト側スタブは src/guest/spawn.{h,c}。要求は JSON で渡す:
  // {path, argv, env|null, cwd|null, exec,
  //  stdin|stdout|stderr: {mode:'inherit'|'pipe'|'null'|'file',
  //                        path?, append?}}
  // 結果は i32 x4 [pid, stdinFd, stdoutFd, stderrFd]（pipe でない
  // ものは -1）。pipe fd は通常の WASI fd として read/write/close/
  // poll_oneoff が使える。戻り値は WASI errno。
  const spawnErrno = (e) => ERRNO_BY_NAME[e?.code] ?? ERRNO.IO
  const spawnImports = {
    available: () => (spawn != null ? 1 : 0),
    getpid: () => pid,
    spawn: (reqPtr, reqLen, resultPtr) => {
      if (spawn == null) return ERRNO.NOSYS
      try {
        checkRange(reqPtr, reqLen)
        checkRange(resultPtr, 16)
        const request = JSON.parse(readString(reqPtr, reqLen))
        const child = spawn.spawn({
          path: request.path,
          argv: request.argv ?? undefined,
          env: request.env ?? undefined,
          cwd: request.cwd ?? undefined,
          exec: !!request.exec,
          stdin: request.stdin ?? 'inherit',
          stdout: request.stdout ?? 'inherit',
          stderr: request.stderr ?? 'inherit'
        })
        const registerPipe = (pipe, write) => {
          if (pipe == null) return -1
          const fd = nextFd++
          fds.set(fd, {
            kind: write ? 'spawn-pipe-write' : 'spawn-pipe-read',
            pipe,
            read: !write,
            write,
            flags: 0,
            rightsBase: stdioRights(!write, write),
            rightsInheriting: 0n
          })
          return fd
        }
        setU32(resultPtr, child.pid)
        setU32(resultPtr + 4, registerPipe(child.stdin, true))
        setU32(resultPtr + 8, registerPipe(child.stdout, false))
        setU32(resultPtr + 12, registerPipe(child.stderr, false))
        return ERRNO.SUCCESS
      } catch (e) {
        return spawnErrno(e)
      }
    },
    // options: WNOHANG=1。statusPtr には wait status
    // （終了コード<<8 | シグナル）、pidPtr には回収した pid
    // （WNOHANG で未終了なら 0）を書く。
    wait: (waitPid, options, statusPtr, pidPtr) => {
      if (spawn == null) return ERRNO.NOSYS
      try {
        const result = spawn.wait(waitPid, { nohang: (options & 1) !== 0 })
        if (result == null) {
          if (pidPtr !== 0) setU32(pidPtr, 0)
          return ERRNO.SUCCESS
        }
        if (statusPtr !== 0) {
          setU32(statusPtr,
            result.signal != null
              ? result.signal & 0x7f
              : (result.code & 0xff) << 8)
        }
        if (pidPtr !== 0) setU32(pidPtr, result.pid)
        return ERRNO.SUCCESS
      } catch (e) {
        return spawnErrno(e)
      }
    },
    kill: (targetPid, signal) => {
      if (spawn == null) return ERRNO.NOSYS
      try {
        spawn.kill(targetPid, signal)
        return ERRNO.SUCCESS
      } catch (e) {
        return spawnErrno(e)
      }
    }
  }

  // 便宜上 imports 側にも付け、インスタンス化後に差し替えられるようにする。
  imports._setMemory = setMemory
  return {
    imports, ttyImports, displayImports, spawnImports,
    setMemory, setTerminalSize
  }
}
