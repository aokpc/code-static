import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createEmscriptenFsType,
  mountPyodideFs,
  probePyodideFs
} from '../../src/avfs/runtimes/python.js'

// 最小の Emscripten FS スタブ
function makeFs() {
  class ErrnoError extends Error {
    constructor(errno) {
      super(String(errno))
      this.name = 'ErrnoError'
      this.errno = errno
    }
  }
  let nextId = 1
  return {
    ErrnoError,
    createNode(parent, name, mode, dev) {
      return { id: nextId++, parent, name, mode, dev, mount: parent?.mount }
    },
    isDir: (mode) => (mode & 0o170000) === 0o040000,
    isFile: (mode) => (mode & 0o170000) === 0o100000,
    isLink: (mode) => (mode & 0o170000) === 0o120000,
    getPath: (node) => node.guestPath ?? '/home/user',
    lookupNode: () => { throw new ErrnoError(44) },
    hashRemoveNode: () => {}
  }
}

function fsError(code) {
  const e = new Error(code)
  e.code = code
  return e
}

test('mknod: 作成競合で既存ファイルがあれば成功扱い（同時 open(a)）', () => {
  const FS = makeFs()
  let chmodCalled = false
  const fsSync = {
    lstat: () => ({ ino: 9, kind: 'file', size: 0, mode: 0o100644 }),
    open: () => { throw fsError('EEXIST') }, // 他プロセスが先に作成
    chmod: () => { chmodCalled = true }
  }
  const type = createEmscriptenFsType(FS, fsSync)
  const parent = { guestPath: '/home/user', mount: { opts: {}, mountpoint: '/home' } }
  const node = type.node_ops.mknod(parent, 'shared.log', 0o100666, 0)
  assert.equal(node.name, 'shared.log')
  assert.equal(chmodCalled, false) // 他プロセスのファイルの mode を変えない
})

test('mknod: 既存がディレクトリなら EEXIST のまま', () => {
  const FS = makeFs()
  const fsSync = {
    lstat: () => ({ ino: 9, kind: 'directory', size: 0, mode: 0o40755 }),
    open: () => { throw fsError('EEXIST') }
  }
  const type = createEmscriptenFsType(FS, fsSync)
  const parent = { guestPath: '/home/user', mount: { opts: {}, mountpoint: '/home' } }
  assert.throws(
    () => type.node_ops.mknod(parent, 'x', 0o100666, 0),
    (e) => e.name === 'ErrnoError' && e.errno === 20)
})

test('mknod: mkdir 競合は EEXIST のまま', () => {
  const FS = makeFs()
  const fsSync = {
    lstat: () => ({ ino: 9, kind: 'directory', size: 0, mode: 0o40755 }),
    open: () => { throw new Error('unreachable') },
    mkdir: () => { throw fsError('EEXIST') }
  }
  const type = createEmscriptenFsType(FS, fsSync)
  const parent = { guestPath: '/home/user', mount: { opts: {}, mountpoint: '/home' } }
  assert.throws(
    () => type.node_ops.mknod(parent, 'd', 0o40777, 0),
    (e) => e.name === 'ErrnoError' && e.errno === 20)
})

// ---- mmap (コピーベース擬似実装) ----

function makeMmapFsSync(data, { shortPwrite = 0 } = {}) {
  const state = { data: Uint8Array.from(data), pwriteCalls: [] }
  const fsSync = {
    lstat: () => ({ ino: 9, kind: 'file', size: state.data.length, mode: 0o100644 }),
    open: () => 1,
    pread: (handle, offset, length) =>
      state.data.slice(offset, offset + length),
    pwrite: (handle, offset, chunk) => {
      const n = shortPwrite > 0 ? Math.min(shortPwrite, chunk.length) : chunk.length
      state.pwriteCalls.push({ offset, length: n })
      const end = offset + n
      if (end > state.data.length) {
        const grown = new Uint8Array(end)
        grown.set(state.data)
        state.data = grown
      }
      state.data.set(chunk.subarray(0, n), offset)
      return n
    }
  }
  return { fsSync, state }
}

function makeFakeModule({ allocFails = false, growOnAlloc = false } = {}) {
  const calls = { memalign: [], free: [] }
  let bump = 65536
  const mod = {
    HEAPU8: new Uint8Array(1 << 20).fill(0xaa),
    _emscripten_builtin_memalign: (align, size) => {
      calls.memalign.push({ align, size })
      if (allocFails) return 0
      if (growOnAlloc) {
        // メモリ成長で HEAPU8 が差し替わる状況の再現
        mod.HEAPU8 = new Uint8Array(1 << 21).fill(0xbb)
      }
      const ptr = Math.ceil(bump / align) * align
      bump = ptr + size
      return ptr
    },
    _emscripten_builtin_free: (ptr) => { calls.free.push(ptr) }
  }
  return { mod, calls }
}

function mmapStream(mode = 0o100644) {
  return { node: { mode }, shared: { avfsHandle: 1 }, flags: 2 }
}

test('mmap: ヒープへコピーし {ptr, allocated:true} を返す（EOF 超えはゼロ）', () => {
  const FS = makeFs()
  const { fsSync } = makeMmapFsSync([10, 20, 30, 40])
  const { mod, calls } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  assert.equal(type.canMmap, true)
  const res = type.stream_ops.mmap(mmapStream(), 8, 2, 3, 1)
  assert.equal(res.allocated, true)
  assert.equal(res.ptr % 65536, 0)
  // mmapAlloc と同じく 65536 単位へ切り上げて確保する
  assert.deepEqual(calls.memalign, [{ align: 65536, size: 65536 }])
  // position=2 から 2 バイト + EOF 超えゼロ埋め（0xaa が残らない）
  assert.deepEqual([...mod.HEAPU8.subarray(res.ptr, res.ptr + 8)],
    [30, 40, 0, 0, 0, 0, 0, 0])
})

test('mmap: ヒープ経路が無ければ ENODEV、ディレクトリも ENODEV、長さ0は EINVAL', () => {
  const FS = makeFs()
  const { fsSync } = makeMmapFsSync([1, 2, 3])
  const noHeap = createEmscriptenFsType(FS, fsSync)
  assert.equal(noHeap.canMmap, false)
  assert.throws(() => noHeap.stream_ops.mmap(mmapStream(), 3, 0, 1, 1),
    (e) => e.name === 'ErrnoError' && e.errno === 43)
  const { mod } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  assert.throws(() => type.stream_ops.mmap(mmapStream(0o40755), 3, 0, 1, 1),
    (e) => e.errno === 43)
  assert.throws(() => type.stream_ops.mmap(mmapStream(), 0, 0, 1, 1),
    (e) => e.errno === 28)
  assert.throws(() => type.stream_ops.mmap(mmapStream(), 3, -1, 1, 1),
    (e) => e.errno === 28)
})

test('mmap: 確保失敗は ENOMEM、コピー失敗時は確保分を解放する', () => {
  const FS = makeFs()
  const { fsSync } = makeMmapFsSync([1, 2, 3])
  const fail = makeFakeModule({ allocFails: true })
  const t1 = createEmscriptenFsType(FS, fsSync, { module: fail.mod })
  assert.throws(() => t1.stream_ops.mmap(mmapStream(), 3, 0, 1, 1),
    (e) => e.errno === 48)
  const broken = {
    ...fsSync,
    pread: () => { throw fsError('EIO') }
  }
  const ok = makeFakeModule()
  const t2 = createEmscriptenFsType(FS, broken, { module: ok.mod })
  assert.throws(() => t2.stream_ops.mmap(mmapStream(), 3, 0, 1, 1),
    (e) => e.errno === 29)
  assert.equal(ok.calls.free.length, 1)
})

test('mmap: 確保時のメモリ成長で差し替わった HEAPU8 へ書く', () => {
  const FS = makeFs()
  const { fsSync } = makeMmapFsSync([7, 8, 9])
  const { mod } = makeFakeModule({ growOnAlloc: true })
  const oldHeap = mod.HEAPU8
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  const res = type.stream_ops.mmap(mmapStream(), 3, 0, 1, 1)
  assert.notEqual(mod.HEAPU8, oldHeap)
  assert.deepEqual([...mod.HEAPU8.subarray(res.ptr, res.ptr + 3)], [7, 8, 9])
})

test('mmap: mmapAlloc / heapU8 の直接指定でも動く', () => {
  const FS = makeFs()
  const { fsSync } = makeMmapFsSync([5, 6])
  const heap = new Uint8Array(1 << 20)
  const type = createEmscriptenFsType(FS, fsSync, {
    mmapAlloc: () => 131072,
    heapU8: () => heap
  })
  const res = type.stream_ops.mmap(mmapStream(), 2, 0, 1, 1)
  assert.deepEqual([...heap.subarray(res.ptr, res.ptr + 2)], [5, 6])
})

test('mmap: 1MiB を超える長さも分割コピーする', () => {
  const FS = makeFs()
  const size = 1500000
  const data = Uint8Array.from({ length: size }, (_, i) => i % 251)
  const { fsSync } = makeMmapFsSync(data)
  const heap = new Uint8Array(4 << 20)
  const type = createEmscriptenFsType(FS, fsSync, {
    mmapAlloc: () => 65536,
    heapU8: () => heap
  })
  const res = type.stream_ops.mmap(mmapStream(), size, 0, 1, 1)
  assert.deepEqual(heap.subarray(res.ptr, res.ptr + size), data)
})

test('msync: offset 位置へ書き戻し、短い pwrite は繰り返す', () => {
  const FS = makeFs()
  const { fsSync, state } = makeMmapFsSync([0, 0, 0, 0, 0, 0], { shortPwrite: 2 })
  const { mod } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  const ret = type.stream_ops.msync(
    mmapStream(), new Uint8Array([1, 2, 3, 4, 5]), 1, 5, 1)
  assert.equal(ret, 0)
  assert.deepEqual([...state.data], [0, 1, 2, 3, 4, 5])
  assert.deepEqual(state.pwriteCalls.map((c) => c.offset), [1, 3, 5])
})

test('msync: 差分ランだけ書き、外部変更した未変更バイトを上書きしない', () => {
  const FS = makeFs()
  const { fsSync, state } = makeMmapFsSync([1, 2, 3, 4, 5, 6, 7, 8])
  const { mod } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  const stream = mmapStream()
  const res = type.stream_ops.mmap(stream, 8, 0, 3, 1)
  // 他プロセスが index 2 を変更し、自プロセスは index 5 だけ変更
  state.data[2] = 99
  mod.HEAPU8[res.ptr + 5] = 66
  const buffer = mod.HEAPU8.slice(res.ptr, res.ptr + 8)
  type.stream_ops.msync(stream, buffer, 0, 8, 1)
  // 外部変更 99 が残り、自変更 66 だけが書かれる
  assert.deepEqual([...state.data], [1, 2, 99, 4, 5, 66, 7, 8])
  assert.deepEqual(state.pwriteCalls, [{ offset: 5, length: 1 }])
  // 変更なしの再 msync は pwrite しない
  type.stream_ops.msync(stream, buffer, 0, 8, 1)
  assert.equal(state.pwriteCalls.length, 1)
})

test('msync: 部分 flush でも差分だけ書く', () => {
  const FS = makeFs()
  const { fsSync, state } = makeMmapFsSync([1, 2, 3, 4, 5, 6, 7, 8])
  const { mod } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  const stream = mmapStream()
  const res = type.stream_ops.mmap(stream, 8, 0, 3, 1)
  state.data[6] = 77 // 外部変更（flush 範囲内・未変更バイト）
  mod.HEAPU8[res.ptr + 4] = 55
  // Python flush(offset=4, size=4) 相当
  const buffer = mod.HEAPU8.slice(res.ptr + 4, res.ptr + 8)
  type.stream_ops.msync(stream, buffer, 4, 4, 1)
  assert.deepEqual([...state.data], [1, 2, 3, 4, 55, 6, 77, 8])
  assert.deepEqual(state.pwriteCalls, [{ offset: 4, length: 1 }])
})

test('msync: MAP_PRIVATE は書き戻さない', () => {
  const FS = makeFs()
  const { fsSync, state } = makeMmapFsSync([9, 9, 9])
  const { mod } = makeFakeModule()
  const type = createEmscriptenFsType(FS, fsSync, { module: mod })
  type.stream_ops.msync(mmapStream(), new Uint8Array([1, 1, 1]), 0, 3, 2)
  assert.deepEqual([...state.data], [9, 9, 9])
  assert.equal(state.pwriteCalls.length, 0)
})

test('probePyodideFs: _module のヒープ経路で canMmap を判定する', () => {
  const FS = { filesystems: {} }
  const { mod } = makeFakeModule()
  assert.equal(probePyodideFs({ FS, _module: mod }).canMmap, true)
  assert.equal(probePyodideFs({ FS }).canMmap, false)
  assert.equal(probePyodideFs({}).canMmap, false)
})

// ---- 実 Pyodide での mmap 実測 ----

const PYODIDE_DIR = new URL(
  '../../code-static-qa-assets/pyodide/', import.meta.url)
const hasPyodide = existsSync(new URL('pyodide.mjs', PYODIDE_DIR))

// Map ベースの最小 fsSync（アダプタの前提インターフェース実装）
function makeMockFsSync() {
  const files = new Map()
  const handles = new Map()
  let nextHandle = 1
  let nextIno = 1
  const put = (path, kind, data = new Uint8Array(0)) => {
    files.set(path, {
      kind, data: Uint8Array.from(data),
      mode: kind === 'directory' ? 0o40755 : 0o100644,
      ino: nextIno++, mtimeMs: Date.now()
    })
  }
  const statOf = (path) => {
    const f = files.get(path)
    if (!f) throw fsError('ENOENT')
    return {
      ino: f.ino, kind: f.kind, size: f.data.length, mode: f.mode,
      mtimeMs: f.mtimeMs, ctimeMs: f.mtimeMs, nlink: 1
    }
  }
  const fsSync = {
    lstat: statOf,
    stat: statOf,
    readdir: (path) => {
      if (!files.has(path)) throw fsError('ENOENT')
      const prefix = path === '/' ? '/' : `${path}/`
      const out = []
      for (const [p, f] of files) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          out.push({ name: p.slice(prefix.length), kind: f.kind, ino: f.ino })
        }
      }
      return out
    },
    open: (path, flags = {}) => {
      if (!files.has(path)) {
        if (!flags.create) throw fsError('ENOENT')
        put(path, 'file')
      } else if (flags.create && flags.exclusive) {
        throw fsError('EEXIST')
      }
      const id = nextHandle++
      handles.set(id, { path })
      return id
    },
    close: (id) => { handles.delete(id) },
    pread: (id, offset, length) => {
      const f = files.get(handles.get(id).path)
      return f.data.slice(offset, offset + length)
    },
    pwrite: (id, offset, chunk) => {
      const f = files.get(handles.get(id).path)
      const end = offset + chunk.length
      if (end > f.data.length) {
        const grown = new Uint8Array(end)
        grown.set(f.data)
        f.data = grown
      }
      f.data.set(chunk, offset)
      f.mtimeMs = Date.now()
      return chunk.length
    },
    fstat: (id) => statOf(handles.get(id).path),
    truncateHandle: (id, length) => {
      const f = files.get(handles.get(id).path)
      const next = new Uint8Array(length)
      next.set(f.data.subarray(0, length))
      f.data = next
    },
    fsync: () => {},
    mkdir: (path) => {
      if (files.has(path)) throw fsError('EEXIST')
      put(path, 'directory')
    },
    unlink: (path) => {
      if (!files.delete(path)) throw fsError('ENOENT')
    },
    rmdir: (path) => {
      if (!files.delete(path)) throw fsError('ENOENT')
    },
    rename: (from, to) => {
      const f = files.get(from)
      if (!f) throw fsError('ENOENT')
      files.delete(from)
      files.set(to, f)
    },
    chmod: (path, mode) => {
      const f = files.get(path)
      if (!f) throw fsError('ENOENT')
      f.mode = (f.mode & 0o170000) | (mode & 0o7777)
    },
    utimes: (path, atimeMs, mtimeMs) => {
      const f = files.get(path)
      if (!f) throw fsError('ENOENT')
      f.mtimeMs = mtimeMs
    },
    symlink: () => { throw fsError('ENOSYS') },
    readlink: () => { throw fsError('EINVAL') }
  }
  return { fsSync, files, put }
}

test('実Pyodide: mmap 読み書き・flush・close・private・offset',
  { skip: !hasPyodide && 'pyodide local assets not found', timeout: 180000 },
  async () => {
    const { loadPyodide } = await import(new URL('pyodide.mjs', PYODIDE_DIR).href)
    const pyodide = await loadPyodide({ indexURL: fileURLToPath(PYODIDE_DIR) })
    assert.equal(probePyodideFs(pyodide).canMmap, true)
    const { fsSync, files, put } = makeMockFsSync()
    put('/avfs', 'directory')
    put('/avfs/a.bin', 'file', new TextEncoder().encode('0123456789ABCDEF'))
    put('/avfs/big.bin', 'file',
      Uint8Array.from({ length: 70000 }, (_, i) => i % 251))
    put('/avfs/empty.bin', 'file')
    const { canMmap } = mountPyodideFs(pyodide, fsSync, [{ path: '/avfs' }])
    assert.equal(canMmap, true)

    const summary = pyodide.runPython(`
import mmap, os, json
out = {}

# MAP_SHARED 読み書き + seek/read/write + flush が close 前に見える
fd = os.open('/avfs/a.bin', os.O_RDWR)
m = mmap.mmap(fd, 0, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
assert len(m) == 16 and m[:4] == b'0123'
m.seek(3); assert m.read(4) == b'3456' and m.tell() == 7
m.seek(0); m.write(b'WXYZ')
assert m.find(b'4567') == 4
m.flush()
assert open('/avfs/a.bin','rb').read() == b'WXYZ456789ABCDEF', 'flush visible'
m.close(); os.close(fd)
out['shared_flush'] = True

# close (munmap) だけでも書き戻る
fd = os.open('/avfs/a.bin', os.O_RDWR)
m = mmap.mmap(fd, 0, access=mmap.ACCESS_WRITE)
m[0:2] = b'WW'
m.close(); os.close(fd)
assert open('/avfs/a.bin','rb').read()[:2] == b'WW'
out['close_writeback'] = True

# MAP_PRIVATE / ACCESS_COPY は flush + close しても反映されない
for kwargs in [dict(flags=mmap.MAP_PRIVATE, prot=mmap.PROT_READ|mmap.PROT_WRITE),
               dict(access=mmap.ACCESS_COPY)]:
    fd = os.open('/avfs/a.bin', os.O_RDWR)
    m = mmap.mmap(fd, 0, **kwargs)
    m[0:2] = b'PP'; m.flush(); m.close(); os.close(fd)
    assert open('/avfs/a.bin','rb').read()[:2] == b'WW', kwargs
out['private_no_writeback'] = True

# 読み取り専用: 読めるが書けない、flush/close は成功
fd = os.open('/avfs/a.bin', os.O_RDONLY)
m = mmap.mmap(fd, 0, access=mmap.ACCESS_READ)
assert m[:2] == b'WW'
try:
    m[0:1] = b'X'; raise AssertionError('readonly write should fail')
except TypeError:
    pass
m.flush(); m.close(); os.close(fd)
out['readonly'] = True

# PROT_WRITE + MAP_SHARED を O_RDONLY で開くと EACCES(2)、O_WRONLY も EACCES
for mode, prot in [(os.O_RDONLY, mmap.PROT_READ|mmap.PROT_WRITE),
                   (os.O_WRONLY, mmap.PROT_READ)]:
    fd = os.open('/avfs/a.bin', mode)
    try:
        mmap.mmap(fd, 0, mmap.MAP_SHARED, prot)
        raise AssertionError('should fail')
    except PermissionError as e:
        assert e.errno == 2, e.errno
    os.close(fd)
out['eacces'] = True

# offset=PAGESIZE の部分マップ + flush 位置
fd = os.open('/avfs/big.bin', os.O_RDWR)
m = mmap.mmap(fd, 100, mmap.MAP_SHARED,
              mmap.PROT_READ | mmap.PROT_WRITE, offset=mmap.PAGESIZE)
assert len(m) == 100
assert m[0] == 65536 % 251
m[0:2] = b'ZZ'; m.flush(); m.close(); os.close(fd)
data = open('/avfs/big.bin','rb').read()
assert data[65536:65538] == b'ZZ' and len(data) == 70000
out['offset'] = True

# 空ファイル / サイズ超過は Python 層が ValueError で弾く
fd = os.open('/avfs/empty.bin', os.O_RDWR)
try:
    mmap.mmap(fd, 0); raise AssertionError('empty should fail')
except ValueError:
    pass
os.close(fd)
fd = os.open('/avfs/a.bin', os.O_RDWR)
try:
    mmap.mmap(fd, 17); raise AssertionError('oversize should fail')
except ValueError:
    pass
os.close(fd)
out['value_errors'] = True

# コピー意味論: 外部書き込みはマップに見えない（読み取りコヒーレンス
# 無し）が、差分書き戻しにより未変更バイトへの外部変更は close で
# 上書きされない。自プロセスの変更バイトだけが書かれる。
with open('/avfs/a.bin','r+b') as f: f.write(b'0123456789ABCDEF')
fd = os.open('/avfs/a.bin', os.O_RDWR)
m = mmap.mmap(fd, 0, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
with open('/avfs/a.bin','r+b') as f: f.write(b'EXT')
assert m[:3] == b'012', 'no read coherence (copy semantics)'
m[5:6] = b'Q'
m.close(); os.close(fd)
data = open('/avfs/a.bin','rb').read()
assert data[:3] == b'EXT', 'external change preserved'
assert data[5:6] == b'Q', 'own change written'
out['copy_semantics'] = True

# 繰り返し mmap/close で壊れない（確保・解放の対応確認）
for i in range(50):
    fd = os.open('/avfs/big.bin', os.O_RDWR)
    m = mmap.mmap(fd, 65536, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
    m[0] = i % 256
    m.close(); os.close(fd)
assert open('/avfs/big.bin','rb').read()[0] == 49
out['repeat'] = True

# 匿名 mmap はアダプタを通らず C 側で動く
m = mmap.mmap(-1, 16)
m[0:2] = b'ab'
assert m[:2] == b'ab'
m.close()
out['anonymous'] = True

# resize は未対応（Emscripten 側で OSError になる。MEMFS でも同じ）
fd = os.open('/avfs/a.bin', os.O_RDWR)
m = mmap.mmap(fd, 0, mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
try:
    m.resize(32)
    out['resize'] = 'ok'
except OSError as e:
    out['resize'] = f'OSError errno={e.errno}'
m.close(); os.close(fd)

json.dumps(out)
`)
    const parsed = JSON.parse(summary)
    for (const key of ['shared_flush', 'close_writeback',
      'private_no_writeback', 'readonly', 'eacces', 'offset',
      'value_errors', 'copy_semantics', 'repeat', 'anonymous']) {
      assert.equal(parsed[key], true, key)
    }
    // resize の実測値を固定する（変わったら docs の更新が必要）
    assert.match(parsed.resize, /^OSError errno=\d+$/)
    // backend 側にも反映されている
    assert.equal(files.get('/avfs/big.bin').data[65536], 0x5a) // 'Z'
  })
