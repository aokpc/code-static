// emscripten グルー形式ユーザー wasm コマンドの単体テスト。
// マニフェスト解決（wasm-commands.js）、読みキャッシュ層、
// グルー読み込み、runEmscriptenModule の stdio / 終了コード /
// tty パッチをモック FS 相手に検証する。実グルー（euptex）は
// リポジトリ外資産のためここでは扱わない。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  guestPathToRealPath,
  listWasmCommandNames,
  parseWasmCommandManifest,
  resolveWasmCommand
} from '../../src/avfs/wasm-commands.js'
import {
  createCachingFsSync,
  loadGlueFactory,
  resolveGlueFactory,
  runEmscriptenModule,
  wrapGlueSource
} from '../../src/avfs/runtimes/emscripten.js'

// --- マニフェスト ---

test('manifest: emscripten / wasi の正規化と既定値', () => {
  const manifest = parseWasmCommandManifest(JSON.stringify({
    commands: [
      {
        name: 'uplatex', kind: 'emscripten',
        entry: '/usr/lib/uplatex-wasm/euptex.js',
        argv0: '/usr/bin/uplatex',
        env: { TEXMFROOT: '/usr/share/texlive', BAD: 1 }
      },
      { name: 'hello', kind: 'wasi' },
      { name: 'bad/name', kind: 'wasi' },
      { name: 'noentry', kind: 'emscripten' },
      { name: 'unknown', kind: 'elf', entry: '/usr/bin/x' }
    ],
    readonly: ['/usr/share/texlive', 'relative', '/']
  }), 'uplatex-wasm')
  assert.equal(manifest.package, 'uplatex-wasm')
  assert.deepEqual(manifest.readonly, ['/usr/share/texlive'])
  assert.equal(manifest.commands.length, 2)
  const [uplatex, hello] = manifest.commands
  assert.equal(uplatex.wasm, '/usr/lib/uplatex-wasm/euptex.wasm')
  assert.deepEqual(uplatex.env, { TEXMFROOT: '/usr/share/texlive' })
  assert.equal(hello.entry, '/usr/bin/hello')
  assert.equal(hello.argv0, '/usr/bin/hello')
  assert.equal(hello.wasm, null)
  assert.equal(parseWasmCommandManifest('{broken'), null)
  assert.equal(parseWasmCommandManifest('{"commands":{}}'), null)
})

test('manifest: 組込み名は上書きできず、同名はパッケージ名順で先勝ち', () => {
  const a = parseWasmCommandManifest({
    commands: [
      { name: 'python', kind: 'wasi', entry: '/usr/bin/python' },
      { name: 'tool', kind: 'wasi', entry: '/usr/bin/tool-a' }
    ]
  }, 'aaa')
  const b = parseWasmCommandManifest({
    commands: [{ name: 'tool', kind: 'wasi', entry: '/usr/bin/tool-b' }]
  }, 'bbb')
  const builtin = new Set(['python'])
  assert.equal(resolveWasmCommand([b, a], 'python', builtin), null)
  assert.equal(resolveWasmCommand([b, a], 'tool', builtin).entry,
    '/usr/bin/tool-a')
  assert.equal(resolveWasmCommand([a, b], 'missing', builtin), null)
  assert.deepEqual(listWasmCommandNames([a, b], builtin), ['tool'])
})

test('manifest: ゲストパス変換（権限宣言は持たない）', () => {
  // 旧形式の permissions フィールドがあっても無視される
  const manifest = parseWasmCommandManifest({
    commands: [{ name: 'tool', kind: 'wasi' }],
    permissions: { net: 'none', spawn: false }
  }, 'pkg')
  assert.equal('permissions' in manifest, false)
  assert.equal('permissions' in manifest.commands[0], false)
  const rootfs = '/home/user/.local/rootfs'
  assert.equal(
    guestPathToRealPath('/usr/lib/x/euptex.js', rootfs),
    `${rootfs}/usr/lib/x/euptex.js`)
  assert.equal(
    guestPathToRealPath('/home/user/work/a.tex', rootfs),
    '/home/user/work/a.tex')
  assert.equal(guestPathToRealPath('relative', rootfs), null)
  assert.equal(guestPathToRealPath('/usr/../etc/passwd', rootfs),
    `${rootfs}/etc/passwd`)
})

// --- モック fsSync ---

function makeMockFsSync() {
  const dirs = new Set(['/', '/home', '/home/user', '/tmp', '/usr',
    '/usr/share', '/usr/share/texlive'])
  const files = new Map()
  const links = new Map()
  const handles = new Map()
  let nextHandle = 1
  let nextIno = 1
  const inos = new Map()
  const inoOf = (path) => {
    if (!inos.has(path)) inos.set(path, nextIno++)
    return inos.get(path)
  }
  const fail = (code, path) => {
    const e = new Error(`${code}: ${path}`)
    e.code = code
    throw e
  }
  const statOf = (path) => {
    if (dirs.has(path)) {
      return {
        ino: inoOf(path), kind: 'directory', size: 0, mode: 0o40755,
        mtimeMs: 1000, ctimeMs: 1000, nlink: 2, version: 1
      }
    }
    if (files.has(path)) {
      return {
        ino: inoOf(path), kind: 'file', size: files.get(path).length,
        mode: 0o100644, mtimeMs: 1000, ctimeMs: 1000, nlink: 1, version: 1
      }
    }
    if (links.has(path)) {
      return {
        ino: inoOf(path), kind: 'symlink', size: links.get(path).length,
        mode: 0o120777, mtimeMs: 1000, ctimeMs: 1000, nlink: 1, version: 1
      }
    }
    fail('ENOENT', path)
  }
  const parentOf = (path) =>
    path.slice(0, path.lastIndexOf('/')) || '/'
  const fsSync = {
    cwd: '/',
    dirs, files, links,
    calls: { lstat: 0, pread: 0, readdir: 0 },
    stat: (path) => statOf(path),
    lstat(path) {
      fsSync.calls.lstat++
      return statOf(path)
    },
    readlink(path) {
      if (!links.has(path)) fail('EINVAL', path)
      return links.get(path)
    },
    readdir(path) {
      fsSync.calls.readdir++
      if (!dirs.has(path)) fail('ENOENT', path)
      const prefix = path === '/' ? '/' : `${path}/`
      const names = new Map()
      const add = (p, kind) => {
        if (!p.startsWith(prefix) || p === path) return
        const rest = p.slice(prefix.length)
        if (rest === '' || rest.includes('/')) return
        names.set(rest, { name: rest, ino: inoOf(p), kind })
      }
      for (const d of dirs) add(d, 'directory')
      for (const f of files.keys()) add(f, 'file')
      for (const l of links.keys()) add(l, 'symlink')
      return [...names.values()]
    },
    open(path, flags = {}) {
      if (dirs.has(path)) fail('EISDIR', path)
      if (!files.has(path)) {
        if (!flags.create) fail('ENOENT', path)
        files.set(path, new Uint8Array(0))
      } else if (flags.exclusive && flags.create) {
        fail('EEXIST', path)
      }
      if (flags.truncate) files.set(path, new Uint8Array(0))
      const handle = nextHandle++
      handles.set(handle, path)
      return handle
    },
    close(handle) {
      handles.delete(handle)
    },
    pread(handle, offset, length) {
      fsSync.calls.pread++
      const data = files.get(handles.get(handle))
      return data.slice(offset, offset + length)
    },
    read(handle, length) {
      return fsSync.pread(handle, 0, length)
    },
    pwrite(handle, offset, data) {
      const path = handles.get(handle)
      const current = files.get(path)
      const end = offset + data.length
      const next = new Uint8Array(Math.max(current.length, end))
      next.set(current)
      next.set(data, offset)
      files.set(path, next)
      return data.length
    },
    write(handle, data) {
      return fsSync.pwrite(handle, files.get(handles.get(handle)).length, data)
    },
    fstat: (handle) => statOf(handles.get(handle)),
    seek: () => 0,
    fsync: () => {},
    truncateHandle(handle, length) {
      const path = handles.get(handle)
      const next = new Uint8Array(length)
      next.set(files.get(path).subarray(0, length))
      files.set(path, next)
    },
    truncate(path, length) {
      const next = new Uint8Array(length)
      next.set(files.get(path).subarray(0, length))
      files.set(path, next)
    },
    mkdir(path) {
      if (dirs.has(path) || files.has(path)) fail('EEXIST', path)
      dirs.add(path)
    },
    unlink(path) {
      if (!files.delete(path) && !links.delete(path)) fail('ENOENT', path)
    },
    rmdir(path) {
      if (!dirs.delete(path)) fail('ENOENT', path)
    },
    rename(from, to) {
      const move = (map) => {
        for (const key of [...map.keys()]) {
          if (key === from || key.startsWith(`${from}/`)) {
            map.set(to + key.slice(from.length), map.get(key))
            map.delete(key)
          }
        }
      }
      if (files.has(from) || dirs.has(from) || links.has(from)) {
        move(files)
        move(links)
        for (const d of [...dirs]) {
          if (d === from || d.startsWith(`${from}/`)) {
            dirs.delete(d)
            dirs.add(to + d.slice(from.length))
          }
        }
      } else {
        fail('ENOENT', from)
      }
    },
    symlink(target, path) {
      if (dirs.has(path) || files.has(path) || links.has(path)) {
        fail('EEXIST', path)
      }
      links.set(path, target)
    },
    link(target, path) {
      if (!files.has(target)) fail('ENOENT', target)
      if (dirs.has(path) || files.has(path) || links.has(path)) {
        fail('EEXIST', path)
      }
      files.set(path, files.get(target))
    },
    chmod: () => {},
    utimes: () => {},
    readFile(path) {
      if (!files.has(path)) fail('ENOENT', path)
      return files.get(path).slice()
    },
    writeFile(path, data) {
      files.set(path, Uint8Array.from(data))
    },
    exists(path) {
      return dirs.has(path) || files.has(path) || links.has(path)
    }
  }
  return fsSync
}

// --- キャッシュ層 ---

test('cache: 読みブロック先読みで小さい pread が RPC 1回に集約される', () => {
  const fsSync = makeMockFsSync()
  const data = new Uint8Array(5000).map((_, i) => i % 251)
  fsSync.files.set('/home/user/big.bin', data)
  const caching = createCachingFsSync(fsSync, { blockBytes: 4096 })
  const handle = caching.open('/home/user/big.bin', { read: true })
  for (let offset = 0; offset + 100 <= 4096; offset += 100) {
    const chunk = caching.pread(handle, offset, 100)
    assert.deepEqual(chunk, data.subarray(offset, offset + 100))
  }
  assert.equal(fsSync.calls.pread, 1)
  assert.ok(caching._cacheStats.blockHits > 0)
  // ブロック境界を跨ぐ読みと EOF
  assert.deepEqual(
    caching.pread(handle, 4000, 2000), data.subarray(4000, 5000))
  assert.equal(caching.pread(handle, 9999, 10).length, 0)
  caching.close(handle)
})

test('cache: lookup 否定キャッシュと自プロセス変更での無効化・TTL', () => {
  const fsSync = makeMockFsSync()
  let now = 0
  const caching = createCachingFsSync(fsSync, {
    negativeCacheTtlMs: 1000, now: () => now
  })
  assert.throws(() => caching.lstat('/usr/share/texlive/nope.sty'),
    (e) => e.code === 'ENOENT')
  const callsAfterFirst = fsSync.calls.lstat
  assert.throws(() => caching.lstat('/usr/share/texlive/nope.sty'),
    (e) => e.code === 'ENOENT')
  assert.equal(fsSync.calls.lstat, callsAfterFirst) // RPC なし
  assert.equal(caching._cacheStats.negativeHits, 1)
  // 自プロセスで作れば即見える
  caching.writeFile('/usr/share/texlive/nope.sty', new Uint8Array([1]))
  assert.equal(caching.lstat('/usr/share/texlive/nope.sty').kind, 'file')
  // TTL 切れ後は再確認する
  assert.throws(() => caching.lstat('/tmp/gone'), (e) => e.code === 'ENOENT')
  now += 2000
  fsSync.files.set('/tmp/gone', new Uint8Array([2]))
  assert.equal(caching.lstat('/tmp/gone').kind, 'file')
})

test('cache: readonly 配下は stat / readdir / ブロックを強キャッシュ', () => {
  const fsSync = makeMockFsSync()
  fsSync.files.set('/usr/share/texlive/a.sty',
    new TextEncoder().encode('hello'))
  const caching = createCachingFsSync(fsSync, {
    readonly: ['/usr/share/texlive'], blockBytes: 64
  })
  caching.lstat('/usr/share/texlive/a.sty')
  const lstatCalls = fsSync.calls.lstat
  caching.lstat('/usr/share/texlive/a.sty')
  assert.equal(fsSync.calls.lstat, lstatCalls)
  caching.readdir('/usr/share/texlive')
  const readdirCalls = fsSync.calls.readdir
  caching.readdir('/usr/share/texlive')
  assert.equal(fsSync.calls.readdir, readdirCalls)
  // ハンドルを跨いでもブロックが効く
  const h1 = caching.open('/usr/share/texlive/a.sty', { read: true })
  assert.equal(new TextDecoder().decode(caching.pread(h1, 0, 5)), 'hello')
  caching.close(h1)
  const preadCalls = fsSync.calls.pread
  const h2 = caching.open('/usr/share/texlive/a.sty', { read: true })
  assert.equal(new TextDecoder().decode(caching.pread(h2, 0, 5)), 'hello')
  assert.equal(fsSync.calls.pread, preadCalls)
  caching.close(h2)
  // readonly 外は stat キャッシュしない
  fsSync.files.set('/tmp/x', new Uint8Array([1]))
  caching.lstat('/tmp/x')
  const before = fsSync.calls.lstat
  caching.lstat('/tmp/x')
  assert.equal(fsSync.calls.lstat, before + 1)
})

test('cache: 書き込みで読みブロックが無効化される', () => {
  const fsSync = makeMockFsSync()
  fsSync.files.set('/home/user/f.txt', new TextEncoder().encode('aaaa'))
  const caching = createCachingFsSync(fsSync, { blockBytes: 64 })
  const handle = caching.open('/home/user/f.txt',
    { read: true, write: true })
  assert.equal(new TextDecoder().decode(caching.pread(handle, 0, 4)), 'aaaa')
  caching.pwrite(handle, 0, new TextEncoder().encode('bbbb'))
  assert.equal(new TextDecoder().decode(caching.pread(handle, 0, 4)), 'bbbb')
  caching.close(handle)
})

// --- グルー読み込み ---

test('glue: CJS / ESM 形式のファクトリ解決', async () => {
  const importer = (source) =>
    import(`data:text/javascript,${encodeURIComponent(source)}`)
  const cjs = 'var createTool = async () => ({ callMain: () => 0 });\n' +
    'if (typeof exports === "object") { module.exports = createTool; }'
  const factory = await loadGlueFactory(cjs, importer)
  assert.equal(typeof factory, 'function')
  const esm = 'export default async () => ({ callMain: () => 1 })'
  assert.equal(wrapGlueSource(esm), esm)
  assert.equal(typeof await loadGlueFactory(esm, importer), 'function')
  assert.equal(resolveGlueFactory({ createX: () => {} }) != null, true)
  assert.equal(resolveGlueFactory({}), null)
  await assert.rejects(
    loadGlueFactory('var x = 1', importer), /MODULARIZE/)
})

// --- runEmscriptenModule ---

function makeFakeEmscriptenFs(fsSync) {
  class ErrnoError extends Error {
    constructor(errno) {
      super(String(errno))
      this.name = 'ErrnoError'
      this.errno = errno
    }
  }
  let nextId = 1
  const FS = {
    ErrnoError,
    streams: [null, null, null],
    mounts: [],
    symlinks: [],
    cwd: null,
    createNode(parent, name, mode, dev) {
      return { id: nextId++, parent, name, mode, dev, mount: parent?.mount }
    },
    isDir: (mode) => (mode & 0o170000) === 0o040000,
    isFile: (mode) => (mode & 0o170000) === 0o100000,
    isLink: (mode) => (mode & 0o170000) === 0o120000,
    getPath: (node) => node.guestPath ?? '/',
    lookupNode: () => { throw new ErrnoError(44) },
    hashRemoveNode: () => {},
    mkdirTree: () => {},
    mount(type, opts, mountpoint) {
      const root = type.mount({ opts, mountpoint })
      FS.mounts.push(mountpoint)
      return root
    },
    symlink(target, path) {
      FS.symlinks.push([target, path])
    },
    chdir(path) {
      FS.cwd = path
    },
    getStream: (fd) => FS.streams[fd]
  }
  void fsSync
  return FS
}

function makeGuestIo(stdinBytes = new Uint8Array(0)) {
  const stdoutChunks = []
  const stderrChunks = []
  let offset = 0
  return {
    stdin: {
      read(length) {
        const chunk = stdinBytes.slice(offset, offset + length)
        offset += chunk.length
        return chunk
      },
      readAvailable(length) {
        const chunk = stdinBytes.slice(offset, offset + length)
        offset += chunk.length
        return chunk
      },
      get eof() { return offset >= stdinBytes.length }
    },
    stdout: {
      write: (data) => stdoutChunks.push(
        typeof data === 'string'
          ? new TextEncoder().encode(data)
          : Uint8Array.from(data))
    },
    stderr: {
      write: (data) => stderrChunks.push(
        typeof data === 'string'
          ? new TextEncoder().encode(data)
          : Uint8Array.from(data))
    },
    stdoutBytes: () => Buffer.concat(stdoutChunks),
    stderrBytes: () => Buffer.concat(stderrChunks)
  }
}

test('run: マウント・cwd・env・argv0・stdin/stdout バイナリ・終了コード', async () => {
  const fsSync = makeMockFsSync()
  fsSync.links.set('/workspace', '/home/user/workspace')
  const FS = makeFakeEmscriptenFs(fsSync)
  const io = makeGuestIo(new Uint8Array([0x61, 0x00, 0xff, 0x62]))
  let seen = null
  const factory = async (config) => {
    const Module = {
      FS,
      ENV: {},
      callMain(args) {
        seen = {
          args,
          thisProgram: config.thisProgram,
          env: Module.ENV,
          cwd: FS.cwd,
          mounts: [...FS.mounts]
        }
        let byte
        const got = []
        while ((byte = config.stdin()) !== null) got.push(byte)
        for (const b of got) config.stdout(b)
        config.stdout(10)
        config.printErr('warn')
        return 42
      }
    }
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code, envApplied } = await runEmscriptenModule({
    factory,
    fsSync,
    ...io,
    argv: ['-interaction=nonstopmode', 'a.tex'],
    argv0: '/usr/bin/uplatex',
    env: { TEXMFROOT: '/usr/share/texlive', HOME: '/home/user' },
    cwd: '/home/user',
    readonly: ['/usr/share/texlive']
  })
  assert.equal(code, 42)
  assert.equal(envApplied, true)
  assert.deepEqual(seen.args, ['-interaction=nonstopmode', 'a.tex'])
  assert.equal(seen.thisProgram, '/usr/bin/uplatex')
  assert.equal(seen.env.TEXMFROOT, '/usr/share/texlive')
  assert.equal(seen.cwd, '/home/user')
  assert.ok(seen.mounts.includes('/home'))
  assert.ok(seen.mounts.includes('/usr'))
  assert.ok(seen.mounts.includes('/tmp'))
  assert.deepEqual(FS.symlinks, [['/home/user/workspace', '/workspace']])
  assert.deepEqual(
    [...io.stdoutBytes()], [0x61, 0x00, 0xff, 0x62, 10])
  assert.equal(io.stderrBytes().toString(), 'warn\n')
})

test('run: ExitStatus は終了コードになり、tty ストリームがパッチされる', async () => {
  const fsSync = makeMockFsSync()
  const FS = makeFakeEmscriptenFs(fsSync)
  FS.streams = [{}, {}, {}]
  const io = makeGuestIo()
  const termiosEvents = []
  const factory = async (config) => {
    const Module = {
      FS,
      callMain() {
        const error = new Error('exit')
        error.name = 'ExitStatus'
        error.status = 3
        throw error
      }
    }
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code } = await runEmscriptenModule({
    factory,
    fsSync,
    ...io,
    argv: [],
    argv0: '/usr/bin/tool',
    cwd: '/home/user',
    stdinIsTty: true,
    stdoutIsTty: true,
    stderrIsTty: false,
    terminalSize: { cols: 120, rows: 40 },
    onTermiosChange: (state) => termiosEvents.push(state)
  })
  assert.equal(code, 3)
  assert.ok(FS.streams[0].tty != null)
  assert.ok(FS.streams[1].tty != null)
  assert.equal(FS.streams[2].tty, undefined)
  assert.deepEqual(
    FS.streams[0].tty.ops.ioctl_tiocgwinsz(), [40, 120])
  const state = FS.streams[0].tty.ops.ioctl_tcgets()
  state.c_lflag &= ~0x2 // ICANON off
  FS.streams[0].tty.ops.ioctl_tcsets(FS.streams[0].tty, 0, state)
  assert.equal(termiosEvents.length, 1)
  assert.equal(termiosEvents[0].canonical, false)
})

test('run: FS 未 export のグルーは明示エラー', async () => {
  const fsSync = makeMockFsSync()
  const io = makeGuestIo()
  const factory = async (config) => {
    const Module = { callMain: () => 0 }
    for (const fn of config.preRun) fn(Module)
    return Module
  }
  await assert.rejects(
    runEmscriptenModule({
      factory, fsSync, ...io, argv: [], argv0: 'x', cwd: '/home/user'
    }),
    /EXPORTED_RUNTIME_METHODS=FS,callMain/)
})

test('run: ENV 未 export のグルーは警告し envApplied=false', async () => {
  const fsSync = makeMockFsSync()
  const FS = makeFakeEmscriptenFs(fsSync)
  const io = makeGuestIo()
  const factory = async (config) => {
    const Module = { FS, callMain: () => 0 }
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code, envApplied } = await runEmscriptenModule({
    factory, fsSync, ...io,
    argv: [], argv0: '/usr/bin/tool', cwd: '/home/user',
    env: { TEXMFROOT: '/usr/share/texlive' }
  })
  assert.equal(code, 0)
  assert.equal(envApplied, false)
  assert.match(io.stderrBytes().toString(), /does not export ENV/)
})

test('run: fd 0/1 はバルク読み書き（短い読み・バイナリ・EAGAIN）', async () => {
  const fsSync = makeMockFsSync()
  const FS = makeFakeEmscriptenFs(fsSync)
  FS.streams = [{ flags: 0 }, { flags: 1 }, { flags: 1 }]
  // 1 回目の read で 1 行だけ返し、次はまだ来ていないパイプを模す
  const chunks = [new TextEncoder().encode('abc\n')]
  let eof = false
  const io = makeGuestIo()
  io.stdin = {
    read() { return chunks.shift() ?? new Uint8Array(0) },
    readAvailable() { return chunks.shift() ?? new Uint8Array(0) },
    get eof() { return eof }
  }
  let readResult = null
  const factory = async (config) => {
    const Module = {
      FS,
      ENV: {},
      callMain() {
        const buffer = new Uint8Array(4096)
        const n = FS.streams[0].stream_ops.read(
          FS.streams[0], buffer, 0, 4096, 0)
        readResult = [...buffer.subarray(0, n)]
        // O_NONBLOCK でデータ無しは EAGAIN（errno 6）
        FS.streams[0].flags |= 2048
        assert.throws(
          () => FS.streams[0].stream_ops.read(
            FS.streams[0], buffer, 0, 4096, 0),
          (e) => e.errno === 6)
        eof = true
        FS.streams[0].flags &= ~2048
        assert.equal(FS.streams[0].stream_ops.read(
          FS.streams[0], buffer, 0, 4096, 0), 0) // EOF
        const written = FS.streams[1].stream_ops.write(
          FS.streams[1], new Uint8Array([0x00, 0xff, 0x0a]), 0, 3, 0)
        assert.equal(written, 3)
        assert.throws(
          () => FS.streams[1].stream_ops.llseek(FS.streams[1], 0, 0),
          (e) => e.errno === 70) // ESPIPE
        return 300 // 終了コードは 0-255 に丸める
      }
    }
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code } = await runEmscriptenModule({
    factory, fsSync, ...io,
    argv: [], argv0: '/usr/bin/tool', cwd: '/home/user'
  })
  assert.deepEqual(readResult, [0x61, 0x62, 0x63, 0x0a])
  assert.deepEqual([...io.stdoutBytes()], [0x00, 0xff, 0x0a])
  assert.equal(code, 44)
})

test('run: wasmBinary は instantiateWasm で渡る', async () => {
  const fsSync = makeMockFsSync()
  const FS = makeFakeEmscriptenFs(fsSync)
  const io = makeGuestIo()
  // 空モジュール \0asm 01 00 00 00
  const wasmBinary = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])
  let instance = null
  const factory = async (config) => {
    assert.equal(config.locateFile('tool.wasm', 'blob:x/'), 'tool.wasm')
    assert.equal(
      config.locateFile('tool.data', 'blob:x/'), 'blob:x/tool.data')
    const Module = { FS, ENV: {}, callMain: () => 0 }
    config.instantiateWasm({}, (inst) => { instance = inst })
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code } = await runEmscriptenModule({
    factory, fsSync, ...io,
    argv: [], argv0: '/usr/bin/tool', cwd: '/home/user', wasmBinary
  })
  assert.equal(code, 0)
  assert.ok(instance instanceof WebAssembly.Instance)
})

test('cache: stat / lstat は分離され、壊れた symlink で汚染しない', () => {
  const fsSync = makeMockFsSync()
  fsSync.links.set('/usr/share/texlive/broken.sty', '/nonexistent')
  const origStat = fsSync.stat
  fsSync.stat = (path) => {
    if (fsSync.links.has(path)) {
      const e = new Error(`ENOENT: ${path}`)
      e.code = 'ENOENT'
      throw e
    }
    return origStat(path)
  }
  const caching = createCachingFsSync(fsSync, {
    readonly: ['/usr/share/texlive']
  })
  assert.throws(() => caching.stat('/usr/share/texlive/broken.sty'),
    (e) => e.code === 'ENOENT')
  // lstat は否定キャッシュに引きずられず成功する
  assert.equal(
    caching.lstat('/usr/share/texlive/broken.sty').kind, 'symlink')
  assert.throws(() => caching.stat('/usr/share/texlive/broken.sty'),
    (e) => e.code === 'ENOENT')
})

test('cache: readonly 外の短いブロックは追記が見える', () => {
  const fsSync = makeMockFsSync()
  fsSync.files.set('/tmp/log', new TextEncoder().encode('aaa'))
  const caching = createCachingFsSync(fsSync, { blockBytes: 64 })
  const handle = caching.open('/tmp/log', { read: true })
  assert.equal(new TextDecoder().decode(caching.pread(handle, 0, 64)), 'aaa')
  // 他プロセスの追記
  fsSync.files.set('/tmp/log', new TextEncoder().encode('aaabbb'))
  assert.equal(
    new TextDecoder().decode(caching.pread(handle, 0, 64)), 'aaabbb')
  caching.close(handle)
})

test('cache: ディレクトリ rename で配下 readonly キャッシュが落ちる', () => {
  const fsSync = makeMockFsSync()
  fsSync.dirs.add('/usr/share/texlive/sub')
  fsSync.files.set('/usr/share/texlive/sub/a.sty',
    new TextEncoder().encode('x'))
  const caching = createCachingFsSync(fsSync, {
    readonly: ['/usr/share/texlive']
  })
  caching.lstat('/usr/share/texlive/sub/a.sty')
  caching.readdir('/usr/share/texlive/sub')
  const lstatCalls = fsSync.calls.lstat
  caching.rename('/usr/share/texlive/sub', '/usr/share/texlive/sub2')
  caching.lstat('/usr/share/texlive/sub2/a.sty')
  assert.ok(fsSync.calls.lstat > lstatCalls)
  // 旧パスは否定キャッシュではなく実 RPC で ENOENT になる
  assert.throws(() => caching.lstat('/usr/share/texlive/sub/a.sty'),
    (e) => e.code === 'ENOENT')
})

test('manifest: 不正な名前・env・entry を落とす', () => {
  const manifest = parseWasmCommandManifest({
    commands: [
      { name: 'has space', kind: 'wasi' },
      { name: 'root', kind: 'emscripten', entry: '/' },
      {
        name: 'ok', kind: 'emscripten', entry: '/usr/lib/ok.js',
        wasm: '/', env: { GOOD: '1', 'BAD\0KEY': '2', BADVAL: 'a\0b' }
      }
    ]
  }, 'pkg')
  assert.deepEqual(manifest.commands.map((c) => c.name), ['ok'])
  assert.equal(manifest.commands[0].wasm, '/usr/lib/ok.wasm')
  assert.deepEqual(manifest.commands[0].env, { GOOD: '1' })
})

test('run: ENV の届け方（旧グルーの config 読み / 新グルーの export 代入）', async () => {
  const fsSync = makeMockFsSync()
  // 旧グルー: config.ENV を本体で読む
  {
    const FS = makeFakeEmscriptenFs(fsSync)
    const io = makeGuestIo()
    let seenEnv = null
    const factory = async (config) => {
      seenEnv = config.ENV
      const Module = { FS, callMain: () => 0 }
      for (const fn of config.preRun) fn(Module)
      config.onRuntimeInitialized.call(Module)
      return Module
    }
    const { envApplied } = await runEmscriptenModule({
      factory, fsSync, ...io,
      argv: [], argv0: '/usr/bin/tool', cwd: '/home/user',
      env: { FOO: 'bar' }
    })
    assert.equal(envApplied, true)
    assert.equal(seenEnv.FOO, 'bar')
    assert.equal(io.stderrBytes().length, 0)
  }
  // 新グルー: 内部 ENV を config.ENV へ代入する（Module === config）
  {
    const FS = makeFakeEmscriptenFs(fsSync)
    const io = makeGuestIo()
    const internalEnv = {}
    const factory = async (config) => {
      config.ENV = internalEnv
      config.FS = FS
      config.callMain = () => 0
      for (const fn of config.preRun) fn(config)
      config.onRuntimeInitialized.call(config)
      return config
    }
    const { envApplied } = await runEmscriptenModule({
      factory, fsSync, ...io,
      argv: [], argv0: '/usr/bin/tool', cwd: '/home/user',
      env: { FOO: 'bar' }
    })
    assert.equal(envApplied, true)
    assert.equal(internalEnv.FOO, 'bar')
    assert.equal(io.stderrBytes().length, 0)
  }
})

// --- argv0 合成ファイル ---

function makeArgv0FsSync() {
  const fsSync = makeMockFsSync()
  fsSync.dirs.add('/usr/bin')
  fsSync.files.set('/usr/bin/uplatex.js', new TextEncoder().encode('glue'))
  fsSync.files.set('/usr/bin/uplatex.wasm', new Uint8Array([0, 1, 2]))
  return fsSync
}

test('argv0: 実体が無ければ空ファイルとして stat/lstat/open/read できる', () => {
  const fsSync = makeArgv0FsSync()
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex', readonly: ['/usr/bin']
  })
  const lstat = caching.lstat('/usr/bin/uplatex')
  assert.equal(lstat.kind, 'file')
  assert.equal(lstat.size, 0)
  assert.equal(lstat.mode, 0o100755)
  assert.equal(caching.stat('/usr/bin/uplatex').ino, lstat.ino)
  assert.equal(caching.exists('/usr/bin/uplatex'), true)
  // 否定キャッシュに汚染されず繰り返し引ける
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 0)
  assert.equal(caching._cacheStats.negativeHits, 0)
  const handle = caching.open('/usr/bin/uplatex', { read: true })
  assert.equal(caching.fstat(handle).size, 0)
  assert.equal(caching.pread(handle, 0, 16).length, 0)
  assert.equal(caching.read(handle, 16).length, 0)
  caching.close(handle)
  assert.equal(caching.readFile('/usr/bin/uplatex').length, 0)
  assert.deepEqual(caching.statMany(['/usr/bin/uplatex'])[0].size, 0)
  // readdir にも現れ、実 FS には作られない
  const names = caching.readdir('/usr/bin').map((e) => e.name)
  assert.ok(names.includes('uplatex'))
  assert.ok(names.includes('uplatex.js'))
  assert.equal(fsSync.files.has('/usr/bin/uplatex'), false)
  assert.throws(() => caching.readlink('/usr/bin/uplatex'),
    (e) => e.code === 'EINVAL')
  assert.throws(() => caching.lstat('/usr/bin/uplatex/child'),
    (e) => e.code === 'ENOTDIR')
  assert.throws(() => caching.readdir('/usr/bin/uplatex'),
    (e) => e.code === 'ENOTDIR')
})

test('argv0: 実ファイル・壊れた symlink があれば実物優先', () => {
  const fsSync = makeArgv0FsSync()
  fsSync.files.set('/usr/bin/uplatex', new TextEncoder().encode('real'))
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex'
  })
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 4)
  assert.equal(caching.lstat('/usr/bin/uplatex').mode, 0o100644)
  const handle = caching.open('/usr/bin/uplatex', { read: true })
  assert.equal(
    new TextDecoder().decode(caching.pread(handle, 0, 4)), 'real')
  caching.close(handle)
  // 外部で消えれば合成に戻り、現れれば再び実物優先
  fsSync.files.delete('/usr/bin/uplatex')
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 0)
  fsSync.files.set('/usr/bin/uplatex', new TextEncoder().encode('back!'))
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 5)

  const fsSync2 = makeArgv0FsSync()
  fsSync2.links.set('/usr/bin/uplatex', '/nonexistent')
  const origStat = fsSync2.stat
  fsSync2.stat = (path) => {
    if (fsSync2.links.has(path)) {
      const e = new Error(`ENOENT: ${path}`)
      e.code = 'ENOENT'
      throw e
    }
    return origStat(path)
  }
  const caching2 = createCachingFsSync(fsSync2, {
    argv0: '/usr/bin/uplatex'
  })
  assert.equal(caching2.lstat('/usr/bin/uplatex').kind, 'symlink')
  assert.equal(caching2.readlink('/usr/bin/uplatex'), '/nonexistent')
  assert.throws(() => caching2.stat('/usr/bin/uplatex'),
    (e) => e.code === 'ENOENT')
})

test('argv0: 書き込みは仮想ファイルへ copy-on-write しキャッシュと整合する', () => {
  const fsSync = makeArgv0FsSync()
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex', readonly: ['/usr/bin'], blockBytes: 4
  })
  caching.readdir('/usr/bin') // readonly readdir キャッシュを温める
  const handle = caching.open('/usr/bin/uplatex',
    { read: true, write: true })
  assert.equal(caching.pread(handle, 0, 4).length, 0)
  caching.pwrite(handle, 0, new TextEncoder().encode('hello'))
  assert.equal(
    new TextDecoder().decode(caching.pread(handle, 0, 5)), 'hello')
  assert.equal(caching.fstat(handle).size, 5)
  caching.close(handle)
  // readonly stat キャッシュ越しでも古くならない
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 5)
  assert.equal(
    new TextDecoder().decode(caching.readFile('/usr/bin/uplatex')),
    'hello')
  assert.equal(fsSync.files.has('/usr/bin/uplatex'), false)
  // truncate / chmod / utimes も仮想側で効く
  caching.truncate('/usr/bin/uplatex', 2)
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 2)
  caching.chmod('/usr/bin/uplatex', 0o700)
  assert.equal(caching.lstat('/usr/bin/uplatex').mode, 0o100700)
  caching.utimes('/usr/bin/uplatex', 1234, 5678)
  assert.equal(caching.lstat('/usr/bin/uplatex').mtimeMs, 5678)
  caching.writeFile('/usr/bin/uplatex', new TextEncoder().encode('xy'))
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 2)
  assert.equal(fsSync.files.has('/usr/bin/uplatex'), false)
})

test('argv0: 削除後は復活せず、再作成は実ファイルになる', () => {
  const fsSync = makeArgv0FsSync()
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex', readonly: ['/usr/bin']
  })
  caching.readdir('/usr/bin')
  caching.unlink('/usr/bin/uplatex')
  assert.throws(() => caching.lstat('/usr/bin/uplatex'),
    (e) => e.code === 'ENOENT')
  assert.equal(caching.exists('/usr/bin/uplatex'), false)
  assert.throws(() => caching.open('/usr/bin/uplatex', { read: true }),
    (e) => e.code === 'ENOENT')
  assert.equal(
    caching.readdir('/usr/bin').some((e) => e.name === 'uplatex'),
    false)
  assert.throws(() => caching.unlink('/usr/bin/uplatex'),
    (e) => e.code === 'ENOENT')
  // O_CREAT で作り直すと実ファイルになり、内容も実 FS へ書ける
  const handle = caching.open('/usr/bin/uplatex',
    { write: true, create: true, exclusive: true })
  caching.write(handle, new TextEncoder().encode('new'))
  caching.close(handle)
  assert.equal(
    new TextDecoder().decode(fsSync.files.get('/usr/bin/uplatex')),
    'new')
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 3)
  // 実 argv0 を消しても合成で復活しない
  caching.unlink('/usr/bin/uplatex')
  assert.throws(() => caching.lstat('/usr/bin/uplatex'),
    (e) => e.code === 'ENOENT')
})

test('argv0: rename / link / mkdir 等の扱い', () => {
  const fsSync = makeArgv0FsSync()
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex'
  })
  assert.throws(() => caching.mkdir('/usr/bin/uplatex'),
    (e) => e.code === 'EEXIST')
  assert.throws(() => caching.symlink('/x', '/usr/bin/uplatex'),
    (e) => e.code === 'EEXIST')
  assert.throws(
    () => caching.open('/usr/bin/uplatex',
      { write: true, create: true, exclusive: true }),
    (e) => e.code === 'EEXIST')
  assert.throws(() => caching.rmdir('/usr/bin/uplatex'),
    (e) => e.code === 'ENOTDIR')
  // link は同じ仮想実体を共有する
  caching.link('/usr/bin/uplatex', '/usr/bin/uplatex-link')
  assert.equal(caching.lstat('/usr/bin/uplatex').nlink, 2)
  caching.writeFile('/usr/bin/uplatex-link',
    new TextEncoder().encode('shared'))
  assert.equal(
    new TextDecoder().decode(caching.readFile('/usr/bin/uplatex')),
    'shared')
  caching.unlink('/usr/bin/uplatex-link')
  assert.equal(caching.lstat('/usr/bin/uplatex').nlink, 1)
  // rename で仮想実体が移り、旧パスは復活しない
  caching.rename('/usr/bin/uplatex', '/tmp/moved')
  assert.throws(() => caching.lstat('/usr/bin/uplatex'),
    (e) => e.code === 'ENOENT')
  assert.equal(
    new TextDecoder().decode(caching.readFile('/tmp/moved')), 'shared')
  assert.equal(fsSync.files.has('/tmp/moved'), false)
  // 実ファイルを合成パスへ rename すると実物が優先される
  fsSync.files.set('/tmp/real', new TextEncoder().encode('real!'))
  caching.rename('/tmp/real', '/usr/bin/uplatex')
  assert.equal(caching.lstat('/usr/bin/uplatex').size, 5)
  assert.equal(
    new TextDecoder().decode(fsSync.files.get('/usr/bin/uplatex')),
    'real!')
})

test('argv0: 仮想 rename で実ファイルを上書きしても削除で復活しない', () => {
  const fsSync = makeArgv0FsSync()
  fsSync.files.set('/tmp/dest', new TextEncoder().encode('dest'))
  const caching = createCachingFsSync(fsSync, {
    argv0: '/usr/bin/uplatex'
  })
  caching.writeFile('/usr/bin/uplatex', new TextEncoder().encode('virt'))
  caching.rename('/usr/bin/uplatex', '/tmp/dest')
  assert.equal(
    new TextDecoder().decode(caching.readFile('/tmp/dest')), 'virt')
  caching.unlink('/tmp/dest')
  assert.throws(() => caching.lstat('/tmp/dest'),
    (e) => e.code === 'ENOENT')
  // 再作成しても背後に隠れた実物は露出・上書きされない
  const handle = caching.open('/tmp/dest',
    { write: true, create: true, exclusive: true })
  caching.write(handle, new TextEncoder().encode('again'))
  caching.close(handle)
  assert.equal(
    new TextDecoder().decode(caching.readFile('/tmp/dest')), 'again')
  assert.equal(
    new TextDecoder().decode(fsSync.files.get('/tmp/dest')), 'dest')
  caching.unlink('/tmp/dest')
  assert.throws(() => caching.mkdir('/tmp/dest'),
    (e) => e.code === 'EROFS')
})

test('argv0: 祖先ディレクトリが欠けていても合成され、祖先は不変', () => {
  const fsSync = makeMockFsSync()
  const caching = createCachingFsSync(fsSync, {
    argv0: '/opt/tool/bin/tool'
  })
  assert.equal(caching.lstat('/opt').kind, 'directory')
  assert.equal(caching.lstat('/opt/tool/bin').kind, 'directory')
  assert.equal(caching.lstat('/opt/tool/bin/tool').kind, 'file')
  assert.deepEqual(
    caching.readdir('/opt').map((e) => e.name), ['tool'])
  assert.deepEqual(
    caching.readdir('/opt/tool/bin').map((e) => e.name), ['tool'])
  const handle = caching.open('/opt/tool/bin/tool', { read: true })
  assert.equal(caching.pread(handle, 0, 1).length, 0)
  caching.close(handle)
  assert.throws(() => caching.mkdir('/opt/tool'),
    (e) => e.code === 'EEXIST')
  assert.throws(() => caching.rmdir('/opt/tool/bin'),
    (e) => e.code === 'ENOTEMPTY')
  assert.throws(() => caching.rename('/opt/tool', '/tmp/tool'),
    (e) => e.code === 'EROFS')
  assert.throws(
    () => caching.open('/opt/tool/bin/other',
      { write: true, create: true }),
    (e) => e.code === 'EROFS')
  // 合成祖先配下でも argv0 自体の書き込み・削除・再作成はできる
  caching.writeFile('/opt/tool/bin/tool', new TextEncoder().encode('x'))
  assert.equal(caching.lstat('/opt/tool/bin/tool').size, 1)
  caching.unlink('/opt/tool/bin/tool')
  assert.throws(() => caching.lstat('/opt/tool/bin/tool'),
    (e) => e.code === 'ENOENT')
  const recreated = caching.open('/opt/tool/bin/tool',
    { write: true, create: true })
  caching.write(recreated, new TextEncoder().encode('y'))
  caching.close(recreated)
  assert.equal(
    new TextDecoder().decode(caching.readFile('/opt/tool/bin/tool')),
    'y')
})

test('run: argv0 実体が無くても FS バックエンド lookup/open が成立する', async () => {
  const fsSync = makeArgv0FsSync()
  const FS = makeFakeEmscriptenFs(fsSync)
  const types = new Map()
  const origMount = FS.mount
  FS.mount = (type, opts, mountpoint) => {
    types.set(mountpoint, type)
    return origMount(type, opts, mountpoint)
  }
  const io = makeGuestIo()
  let lookupSize = null
  let readLength = null
  const factory = async (config) => {
    const Module = {
      FS,
      ENV: {},
      callMain() {
        const type = types.get('/usr')
        const parent = {
          guestPath: '/usr/bin',
          mount: { opts: { root: '/usr' }, mountpoint: '/usr' }
        }
        const node = type.node_ops.lookup(parent, 'uplatex')
        node.guestPath = '/usr/bin/uplatex'
        node.mount = parent.mount
        lookupSize = type.node_ops.getattr(node).size
        const stream = { node, flags: 0, shared: {}, position: 0 }
        type.stream_ops.open(stream)
        readLength = type.stream_ops.read(
          stream, new Uint8Array(16), 0, 16, 0)
        type.stream_ops.close(stream)
        return 0
      }
    }
    for (const fn of config.preRun) fn(Module)
    config.onRuntimeInitialized.call(Module)
    return Module
  }
  const { code } = await runEmscriptenModule({
    factory, fsSync, ...io,
    argv: [], argv0: '/usr/bin/uplatex', cwd: '/home/user',
    readonly: ['/usr/share/texlive']
  })
  assert.equal(code, 0)
  assert.equal(lookupSize, 0)
  assert.equal(readLength, 0)
  assert.equal(fsSync.files.has('/usr/bin/uplatex'), false)
})
