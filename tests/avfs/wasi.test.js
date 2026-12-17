// WASI import オブジェクトの単体テスト。
// 実 wasm は使わず、モック fsSync（Map ベース）と WebAssembly.Memory を
// 相手に imports を直接呼んで意味論を検証する。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWasiImports, WasiExit, ERRNO } from '../../src/avfs/runtimes/wasi.js'

// --- モック fsSync ---
// ノード: { kind, data?: Uint8Array, target?: string, ino, mode, mtimeMs }
function createMockFs() {
  const nodes = new Map()
  let nextIno = 1
  const now = () => 1_700_000_000_000
  const makeNode = (kind, extra = {}) => ({
    kind,
    ino: nextIno++,
    mode: kind === 'directory' ? 0o755 : 0o644,
    mtimeMs: now(),
    ctimeMs: now(),
    nlink: 1,
    ...extra,
  })
  nodes.set('/', makeNode('directory'))
  nodes.set('/work', makeNode('directory'))

  const fail = (code) => {
    const error = new Error(code)
    error.code = code
    throw error
  }
  const normalize = (path) => {
    const parts = []
    for (const part of String(path).split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    return `/${parts.join('/')}`
  }
  const parentOf = (path) => {
    const p = normalize(path)
    const index = p.lastIndexOf('/')
    return index === 0 ? '/' : p.slice(0, index)
  }
  function lookup(path, follow) {
    let current = normalize(path)
    for (let i = 0; i < 40; i++) {
      const node = nodes.get(current)
      if (node == null) fail('ENOENT')
      if (follow && node.kind === 'symlink') {
        current = node.target.startsWith('/')
          ? normalize(node.target)
          : normalize(`${parentOf(current)}/${node.target}`)
        continue
      }
      return { path: current, node }
    }
    fail('ELOOP')
  }
  const toStat = (node) => ({
    ino: node.ino,
    kind: node.kind,
    size: node.kind === 'file' ? node.data.length : 0,
    mode: node.mode,
    mtimeMs: node.mtimeMs,
    ctimeMs: node.ctimeMs,
    atimeMs: node.mtimeMs,
    nlink: node.nlink,
    version: 1,
  })

  const handles = new Map()
  let nextHandle = 1

  return {
    nodes,
    stat: (path) => toStat(lookup(path, true).node),
    lstat: (path) => toStat(lookup(path, false).node),
    readdir(path) {
      const { path: dir, node } = lookup(path, true)
      if (node.kind !== 'directory') fail('ENOTDIR')
      const prefix = dir === '/' ? '/' : `${dir}/`
      const entries = []
      for (const [p, child] of nodes) {
        if (!p.startsWith(prefix) || p === dir) continue
        const rest = p.slice(prefix.length)
        if (rest.includes('/')) continue
        entries.push({ name: rest, kind: child.kind, ino: child.ino })
      }
      return entries.sort((a, b) => a.name.localeCompare(b.name))
    },
    open(path, flags) {
      const p = normalize(path)
      let node = nodes.get(p)
      if (node?.kind === 'symlink') node = lookup(p, true).node
      if (node == null) {
        if (!flags.create) fail('ENOENT')
        const parent = nodes.get(parentOf(p))
        if (parent == null) fail('ENOENT')
        if (parent.kind !== 'directory') fail('ENOTDIR')
        node = makeNode('file', { data: new Uint8Array(0) })
        nodes.set(p, node)
      } else {
        if (flags.create && flags.exclusive) fail('EEXIST')
        if (node.kind === 'directory') fail('EISDIR')
        if (flags.truncate) node.data = new Uint8Array(0)
      }
      const handle = nextHandle++
      handles.set(handle, {
        node,
        offset: flags.append ? node.data.length : 0,
        flags,
      })
      return handle
    },
    close(handle) {
      if (!handles.delete(handle)) fail('EBADF')
    },
    pread(handle, offset, length) {
      const entry = handles.get(handle) ?? fail('EBADF')
      return entry.node.data.slice(offset, offset + length)
    },
    pwrite(handle, offset, data) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const at = entry.flags.append ? entry.node.data.length : offset
      const need = at + data.length
      if (need > entry.node.data.length) {
        const next = new Uint8Array(need)
        next.set(entry.node.data)
        entry.node.data = next
      }
      entry.node.data.set(data, at)
      return data.length
    },
    read(handle, length) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const data = entry.node.data.slice(entry.offset, entry.offset + length)
      entry.offset += data.length
      return data
    },
    write(handle, data) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const written = this.pwrite(handle, entry.offset, data)
      entry.offset = entry.flags.append
        ? entry.node.data.length
        : entry.offset + written
      return written
    },
    seek(handle, offset, whence) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const base =
        whence === 0 ? 0 : whence === 1 ? entry.offset : entry.node.data.length
      const position = base + offset
      if (position < 0) fail('EINVAL')
      entry.offset = position
      return position
    },
    truncateHandle(handle, length) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const next = new Uint8Array(length)
      next.set(entry.node.data.subarray(0, length))
      entry.node.data = next
    },
    fsync(handle) {
      if (!handles.has(handle)) fail('EBADF')
    },
    fstat(handle) {
      const entry = handles.get(handle) ?? fail('EBADF')
      return toStat(entry.node)
    },
    mkdir(path) {
      const p = normalize(path)
      if (nodes.has(p)) fail('EEXIST')
      nodes.set(p, makeNode('directory'))
    },
    unlink(path) {
      const p = normalize(path)
      const node = nodes.get(p) ?? fail('ENOENT')
      if (node.kind === 'directory') fail('EISDIR')
      nodes.delete(p)
    },
    rmdir(path) {
      const p = normalize(path)
      const node = nodes.get(p) ?? fail('ENOENT')
      if (node.kind !== 'directory') fail('ENOTDIR')
      nodes.delete(p)
    },
    rename(from, to) {
      const src = normalize(from)
      const dst = normalize(to)
      const node = nodes.get(src) ?? fail('ENOENT')
      nodes.delete(src)
      nodes.set(dst, node)
    },
    link(target, path) {
      const node = lookup(target, false).node
      const p = normalize(path)
      if (nodes.has(p)) fail('EEXIST')
      node.nlink++
      nodes.set(p, node)
    },
    symlink(target, path) {
      const p = normalize(path)
      if (nodes.has(p)) fail('EEXIST')
      nodes.set(p, makeNode('symlink', { target }))
    },
    readlink(path) {
      const node = lookup(path, false).node
      if (node.kind !== 'symlink') fail('EINVAL')
      return node.target
    },
    chmod(path, mode) {
      lookup(path, true).node.mode = mode
    },
    utimes(path, atimeMs, mtimeMs) {
      const node = lookup(path, true).node
      node.mtimeMs = mtimeMs
    },
  }
}

// --- テスト用ハーネス ---
function setup(overrides = {}) {
  const fsSync = createMockFs()
  const memory = new WebAssembly.Memory({ initial: 1 })
  const out = []
  const err = []
  let exitCode = null
  const { imports, ttyImports, setMemory } = createWasiImports({
    fsSync,
    args: ['prog', 'hello', '世界'],
    env: { PATH: '/usr/bin', HOME: '/home/user' },
    cwd: '/work',
    stdin: { read: () => new TextEncoder().encode('input-data') },
    stdout: { write: (bytes) => out.push(new Uint8Array(bytes)) },
    stderr: { write: (bytes) => err.push(new Uint8Array(bytes)) },
    onExit: (code) => {
      exitCode = code
    },
    ...overrides,
  })
  setMemory(memory)
  const dv = () => new DataView(memory.buffer)
  const mem = () => new Uint8Array(memory.buffer)
  const writeStr = (ptr, str) => {
    const data = new TextEncoder().encode(str)
    mem().set(data, ptr)
    return data.length
  }
  const readStr = (ptr, len) =>
    new TextDecoder().decode(mem().subarray(ptr, ptr + len))
  const readCString = (ptr) => {
    let end = ptr
    while (mem()[end] !== 0) end++
    return readStr(ptr, end - ptr)
  }
  return {
    fsSync, imports, ttyImports, memory, dv, mem, writeStr, readStr,
    readCString,
    out, err, exitCode: () => exitCode,
  }
}

// スクラッチ領域の割り当て（テスト内でのみ使う固定配置）。
const SCRATCH = 4096

test('args / environ の sizes と get', () => {
  const { imports, dv, readCString } = setup()
  assert.equal(imports.args_sizes_get(SCRATCH, SCRATCH + 4), 0)
  assert.equal(dv().getUint32(SCRATCH, true), 3)
  const bufSize = dv().getUint32(SCRATCH + 4, true)
  assert.equal(
    bufSize,
    ['prog', 'hello', '世界'].reduce(
      (sum, s) => sum + new TextEncoder().encode(s).length + 1,
      0
    )
  )
  assert.equal(imports.args_get(SCRATCH + 16, SCRATCH + 64), 0)
  const argv = [0, 1, 2].map((i) =>
    readCString(dv().getUint32(SCRATCH + 16 + i * 4, true))
  )
  assert.deepEqual(argv, ['prog', 'hello', '世界'])

  assert.equal(imports.environ_sizes_get(SCRATCH, SCRATCH + 4), 0)
  assert.equal(dv().getUint32(SCRATCH, true), 2)
  assert.equal(imports.environ_get(SCRATCH + 16, SCRATCH + 64), 0)
  const environ = [0, 1].map((i) =>
    readCString(dv().getUint32(SCRATCH + 16 + i * 4, true))
  )
  assert.deepEqual(environ, ['PATH=/usr/bin', 'HOME=/home/user'])
})

test('path_open -> fd_write -> fd_seek -> fd_read', () => {
  const { imports, dv, writeStr, readStr, fsSync } = setup()
  const pathPtr = SCRATCH
  const pathLen = writeStr(pathPtr, 'hello.txt')
  const openedPtr = SCRATCH + 256
  // oflags: CREAT=1、rights: FD_READ(2) | FD_WRITE(64)
  assert.equal(
    imports.path_open(3, 1, pathPtr, pathLen, 1, 2n | 64n, 0n, 0, openedPtr),
    0
  )
  const fd = dv().getUint32(openedPtr, true)
  assert.ok(fd >= 4)

  // fd_write: ciovs 1件
  const dataPtr = SCRATCH + 512
  const dataLen = writeStr(dataPtr, 'hello wasi')
  const iovPtr = SCRATCH + 1024
  dv().setUint32(iovPtr, dataPtr, true)
  dv().setUint32(iovPtr + 4, dataLen, true)
  const nwrittenPtr = SCRATCH + 2048
  assert.equal(imports.fd_write(fd, iovPtr, 1, nwrittenPtr), 0)
  assert.equal(dv().getUint32(nwrittenPtr, true), dataLen)
  // cwd（/work）配下に書かれている
  assert.equal(
    new TextDecoder().decode(fsSync.nodes.get('/work/hello.txt').data),
    'hello wasi'
  )

  // fd_tell は末尾、fd_seek で先頭へ戻して fd_read
  const tellPtr = SCRATCH + 2056
  assert.equal(imports.fd_tell(fd, tellPtr), 0)
  assert.equal(dv().getBigUint64(tellPtr, true), BigInt(dataLen))
  const seekPtr = SCRATCH + 2064
  assert.equal(imports.fd_seek(fd, 0n, 0, seekPtr), 0)
  assert.equal(dv().getBigUint64(seekPtr, true), 0n)

  const readBuf = SCRATCH + 3072
  dv().setUint32(iovPtr, readBuf, true)
  dv().setUint32(iovPtr + 4, 64, true)
  const nreadPtr = SCRATCH + 2072
  assert.equal(imports.fd_read(fd, iovPtr, 1, nreadPtr), 0)
  assert.equal(dv().getUint32(nreadPtr, true), dataLen)
  assert.equal(readStr(readBuf, dataLen), 'hello wasi')

  // EOF では 0 バイト
  assert.equal(imports.fd_read(fd, iovPtr, 1, nreadPtr), 0)
  assert.equal(dv().getUint32(nreadPtr, true), 0)

  assert.equal(imports.fd_close(fd), 0)
  // 閉じた fd は EBADF
  assert.equal(imports.fd_read(fd, iovPtr, 1, nreadPtr), ERRNO.BADF)
})

test('存在しないファイルの path_open は ENOENT(44)', () => {
  const { imports, writeStr } = setup()
  const pathLen = writeStr(SCRATCH, 'nope.txt')
  assert.equal(
    imports.path_open(3, 1, SCRATCH, pathLen, 0, 2n, 0n, 0, SCRATCH + 256),
    44
  )
})

test('fd_readdir: dirent 構造と cookie', () => {
  const { imports, dv, writeStr, readStr, fsSync } = setup()
  fsSync.mkdir('/work/sub')
  const handle = fsSync.open('/work/a.txt', { create: true, write: true })
  fsSync.write(handle, new TextEncoder().encode('a'))
  fsSync.close(handle)
  fsSync.symlink('a.txt', '/work/link')

  // '.' をディレクトリとして開く（oflags DIRECTORY=2）
  const pathLen = writeStr(SCRATCH, '.')
  const openedPtr = SCRATCH + 256
  assert.equal(
    imports.path_open(3, 1, SCRATCH, pathLen, 2, 2n, 0n, 0, openedPtr),
    0
  )
  const dirFd = dv().getUint32(openedPtr, true)

  const buf = SCRATCH + 1024
  const usedPtr = SCRATCH + 4096
  assert.equal(imports.fd_readdir(dirFd, buf, 4096, 0n, usedPtr), 0)
  const used = dv().getUint32(usedPtr, true)
  const entries = []
  let at = buf
  while (at < buf + used) {
    const next = dv().getBigUint64(at, true)
    const ino = dv().getBigUint64(at + 8, true)
    const namlen = dv().getUint32(at + 16, true)
    const type = dv().getUint8(at + 20)
    const name = readStr(at + 24, namlen)
    entries.push({ next, ino, name, type })
    at += 24 + namlen
  }
  assert.deepEqual(
    entries.map((e) => e.name),
    ['.', '..', 'a.txt', 'link', 'sub']
  )
  // d_type: directory=3, regular_file=4, symbolic_link=7
  assert.deepEqual(entries.map((e) => e.type), [3, 3, 4, 7, 3])
  assert.equal(entries[0].next, 1n)
  assert.ok(entries[2].ino > 0n)

  // cookie=3 から続きだけ読める
  assert.equal(imports.fd_readdir(dirFd, buf, 4096, 3n, usedPtr), 0)
  const used2 = dv().getUint32(usedPtr, true)
  const namlen = dv().getUint32(buf + 16, true)
  assert.equal(readStr(buf + 24, namlen), 'link')
  assert.ok(used2 < used)
})

test('path_filestat_get: filestat 構造', () => {
  const { imports, dv, writeStr, fsSync } = setup()
  const handle = fsSync.open('/work/data.bin', { create: true, write: true })
  fsSync.write(handle, new Uint8Array([1, 2, 3, 4, 5]))
  fsSync.close(handle)

  const pathLen = writeStr(SCRATCH, 'data.bin')
  const buf = SCRATCH + 1024
  assert.equal(imports.path_filestat_get(3, 1, SCRATCH, pathLen, buf), 0)
  assert.ok(dv().getBigUint64(buf + 8, true) > 0n) // ino
  assert.equal(dv().getUint8(buf + 16), 4) // regular_file
  assert.equal(dv().getBigUint64(buf + 24, true), 1n) // nlink
  assert.equal(dv().getBigUint64(buf + 32, true), 5n) // size
  // mtim は ns 単位
  assert.equal(
    dv().getBigUint64(buf + 48, true),
    1_700_000_000_000n * 1_000_000n
  )
})

test('fd_prestat: preopen は cwd', () => {
  const { imports, dv, readStr } = setup()
  const buf = SCRATCH
  assert.equal(imports.fd_prestat_get(3, buf), 0)
  assert.equal(dv().getUint8(buf), 0) // dir
  const nameLen = dv().getUint32(buf + 4, true)
  assert.equal(nameLen, '/work'.length)
  assert.equal(imports.fd_prestat_dir_name(3, buf + 64, nameLen), 0)
  assert.equal(readStr(buf + 64, nameLen), '/work')
  // cwd 外の絶対パス用に '/' も preopen されている
  assert.equal(imports.fd_prestat_get(4, buf), 0)
  const rootLen = dv().getUint32(buf + 4, true)
  assert.equal(imports.fd_prestat_dir_name(4, buf + 64, rootLen), 0)
  assert.equal(readStr(buf + 64, rootLen), '/')
  // preopen でない fd は EBADF
  assert.equal(imports.fd_prestat_get(0, buf), ERRNO.BADF)
})

test('標準入出力と proc_exit', () => {
  const { imports, dv, writeStr, readStr, out, exitCode } = setup()
  // fd_write(1, ...)
  const dataPtr = SCRATCH
  const dataLen = writeStr(dataPtr, 'to stdout')
  const iovPtr = SCRATCH + 512
  dv().setUint32(iovPtr, dataPtr, true)
  dv().setUint32(iovPtr + 4, dataLen, true)
  assert.equal(imports.fd_write(1, iovPtr, 1, SCRATCH + 1024), 0)
  assert.equal(new TextDecoder().decode(out[0]), 'to stdout')

  // fd_read(0, ...)
  const readBuf = SCRATCH + 2048
  dv().setUint32(iovPtr, readBuf, true)
  dv().setUint32(iovPtr + 4, 64, true)
  assert.equal(imports.fd_read(0, iovPtr, 1, SCRATCH + 1024), 0)
  const nread = dv().getUint32(SCRATCH + 1024, true)
  assert.equal(readStr(readBuf, nread), 'input-data')

  // proc_exit は onExit を呼んで WasiExit を投げる
  assert.throws(
    () => imports.proc_exit(42),
    (error) => error instanceof WasiExit && error.code === 42
  )
  assert.equal(exitCode(), 42)
})

test('clock / random / poll_oneoff / sock_*', () => {
  const { imports, dv, mem } = setup()
  assert.equal(imports.clock_time_get(0, 0n, SCRATCH), 0)
  assert.ok(dv().getBigUint64(SCRATCH, true) > 0n)
  assert.equal(imports.clock_time_get(1, 0n, SCRATCH), 0)
  assert.equal(imports.clock_res_get(1, SCRATCH), 0)
  assert.equal(imports.clock_time_get(99, 0n, SCRATCH), ERRNO.INVAL)

  assert.equal(imports.random_get(SCRATCH, 32), 0)
  assert.ok(mem().subarray(SCRATCH, SCRATCH + 32).some((b) => b !== 0))

  // poll_oneoff: fd_write ready は即時、タイマーは期限後に発火
  const inPtr = SCRATCH + 1024
  const outPtr = SCRATCH + 2048
  const neventsPtr = SCRATCH + 3072
  // subscription 0: fd_write(fd=1), userdata=7
  dv().setBigUint64(inPtr, 7n, true)
  dv().setUint8(inPtr + 8, 2)
  dv().setUint32(inPtr + 16, 1, true)
  assert.equal(imports.poll_oneoff(inPtr, outPtr, 1, neventsPtr), 0)
  assert.equal(dv().getUint32(neventsPtr, true), 1)
  assert.equal(dv().getBigUint64(outPtr, true), 7n)
  assert.equal(dv().getUint8(outPtr + 10), 2)

  // subscription: clock 相対 1ms, userdata=9
  dv().setBigUint64(inPtr, 9n, true)
  dv().setUint8(inPtr + 8, 0)
  dv().setUint32(inPtr + 16, 1, true) // monotonic
  dv().setBigUint64(inPtr + 24, 1_000_000n, true) // timeout ns
  dv().setBigUint64(inPtr + 32, 0n, true) // precision
  dv().setUint16(inPtr + 40, 0, true) // flags: 相対
  const started = Date.now()
  assert.equal(imports.poll_oneoff(inPtr, outPtr, 1, neventsPtr), 0)
  assert.ok(Date.now() - started >= 1)
  assert.equal(dv().getBigUint64(outPtr, true), 9n)

  assert.equal(imports.sock_shutdown(1, 3), ERRNO.NOTSUP)
  assert.equal(imports.sock_accept(1, 0, SCRATCH), ERRNO.NOTSUP)
})

test('tty: fd ごとの tty 性（stdout リダイレクト時は fd 1 のみ非 tty）', () => {
  const changes = []
  const { imports, ttyImports, dv } = setup({
    tty: {
      isTty: true, stdoutIsTty: false, stderrIsTty: true,
      cols: 100, rows: 30,
      onTermiosChange: (state) => changes.push(state)
    }
  })
  // tcgetattr: stdin/stderr は可、stdout は ENOTTY
  assert.equal(ttyImports.tcgetattr(0, SCRATCH), 0)
  assert.equal(ttyImports.tcgetattr(1, SCRATCH), ERRNO.NOTTY)
  assert.equal(ttyImports.tcgetattr(2, SCRATCH), 0)
  assert.equal(ttyImports.tiocgwinsz(1, SCRATCH), ERRNO.NOTTY)
  // fd_fdstat_get の filetype: CHARACTER_DEVICE=2 / UNKNOWN=0
  assert.equal(imports.fd_fdstat_get(0, SCRATCH), 0)
  assert.equal(dv().getUint8(SCRATCH), 2)
  assert.equal(imports.fd_fdstat_get(1, SCRATCH), 0)
  assert.equal(dv().getUint8(SCRATCH), 0)
  assert.equal(imports.fd_fdstat_get(2, SCRATCH), 0)
  assert.equal(dv().getUint8(SCRATCH), 2)
  // tcsetattr(0) で ICANON (0x2) を落とすと raw 通知が届く
  assert.equal(ttyImports.tcgetattr(0, SCRATCH), 0)
  const lflag = dv().getUint32(SCRATCH + 12, true)
  dv().setUint32(SCRATCH + 12, lflag & ~0x2, true)
  assert.equal(ttyImports.tcsetattr(0, 0, SCRATCH), 0)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].canonical, false)
  // stdout への tcsetattr は ENOTTY で通知も出ない
  assert.equal(ttyImports.tcsetattr(1, 0, SCRATCH), ERRNO.NOTTY)
  assert.equal(changes.length, 1)
})
