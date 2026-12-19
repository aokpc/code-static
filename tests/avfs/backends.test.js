// backends テストの移管分: overlay（第1段階）＋chunked / opfs
// （第1.5段階）＋webaccess（第7段階、モックハンドル）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { OverlayProvider, parseTar, staticTree } from '../../src/avfs/vfs/backend-overlay.js'
import { ChunkedBackend, MemoryChunkStore } from '../../src/avfs/vfs/backend-chunked.js'
import { OpfsBackend } from '../../src/avfs/vfs/backend-opfs.js'
import { WebAccessProvider } from '../../src/avfs/vfs/backend-webaccess.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

async function makeMounted(provider, mountPath = '/mnt/ext') {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const s = vfs.createSession()
  await vfs.mkdir(s, '/mnt')
  await vfs.mkdir(s, mountPath)
  vfs.mount(mountPath, provider)
  return { vfs, s }
}


// ---------- overlay ----------

function lowerTree() {
  return staticTree({
    '/usr/include/stdio.h': { data: '/* stdio */' },
    '/usr/lib/libc.a': { data: new Uint8Array(100).fill(1) },
    '/etc/config': { data: 'lower' },
    '/bin/sh': { kind: 'symlink', target: '/usr/bin/sh' },
    '/usr/bin/sh': { data: 'ELF' }
  })
}

test('overlay: 下層読み取り・copy-on-write・whiteout・readdirマージ', async () => {
  const provider = new OverlayProvider({ lower: lowerTree() })
  await provider.init()
  const { vfs, s } = await makeMounted(provider, '/mnt/rootfs')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/usr/include/stdio.h')),
    '/* stdio */')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/bin/sh')), 'ELF')
  assert.equal(await vfs.readlink(s, '/mnt/rootfs/bin/sh'), '/usr/bin/sh')
  // 上書きは上層へ。下層は不変
  const h = await vfs.open(s, '/mnt/rootfs/etc/config', { write: true })
  await vfs.write(s, h, enc.encode('upper!'))
  await vfs.close(s, h)
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/etc/config')), 'upper!')
  const provider2 = new OverlayProvider({ lower: lowerTree() })
  await provider2.init()
  assert.equal(dec.decode(await provider2.open('/etc/config', {})
    .then(async (o) => {
      const d = await provider2.pread(o.handle, 0, 100)
      await provider2.close(o.handle)
      return d
    })), 'lower')
  // 削除は whiteout
  await vfs.unlink(s, '/mnt/rootfs/usr/lib/libc.a')
  await assert.rejects(vfs.stat(s, '/mnt/rootfs/usr/lib/libc.a'),
    (e) => e.code === 'ENOENT')
  const { entries } = await vfs.readdir(s, '/mnt/rootfs/usr/lib')
  assert.deepEqual(entries, [])
  // 新規作成とマージ表示
  await vfs.mkdir(s, '/mnt/rootfs/usr/local')
  const h2 = await vfs.open(s, '/mnt/rootfs/usr/local/new.txt',
    { write: true, create: true })
  await vfs.write(s, h2, enc.encode('new'))
  await vfs.close(s, h2)
  const usr = await vfs.readdir(s, '/mnt/rootfs/usr')
  assert.deepEqual(usr.entries.map((e) => e.name), ['bin', 'include', 'lib', 'local'])
  // whiteout 後に同名再作成
  const h3 = await vfs.open(s, '/mnt/rootfs/usr/lib/libc.a',
    { write: true, create: true })
  await vfs.write(s, h3, enc.encode('rebuilt'))
  await vfs.close(s, h3)
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/usr/lib/libc.a')),
    'rebuilt')
})

test('overlay: rename（下層ファイル/ディレクトリ）と rmdir', async () => {
  const provider = new OverlayProvider({ lower: lowerTree() })
  await provider.init()
  const { vfs, s } = await makeMounted(provider, '/mnt/rootfs')
  await vfs.rename(s, '/mnt/rootfs/etc/config', '/mnt/rootfs/etc/config.bak')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/etc/config.bak')),
    'lower')
  await assert.rejects(vfs.stat(s, '/mnt/rootfs/etc/config'),
    (e) => e.code === 'ENOENT')
  await vfs.rename(s, '/mnt/rootfs/usr/include', '/mnt/rootfs/usr/headers')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/usr/headers/stdio.h')),
    '/* stdio */')
  await assert.rejects(vfs.rmdir(s, '/mnt/rootfs/usr/headers'),
    (e) => e.code === 'ENOTEMPTY')
  await vfs.unlink(s, '/mnt/rootfs/usr/headers/stdio.h')
  await vfs.rmdir(s, '/mnt/rootfs/usr/headers')
  await assert.rejects(vfs.stat(s, '/mnt/rootfs/usr/headers'),
    (e) => e.code === 'ENOENT')
})

function makeTar(files) {
  const blocks = []
  const enc2 = new TextEncoder()
  for (const { name, data = '', type = '0', linkname = '' } of files) {
    const body = typeof data === 'string' ? enc2.encode(data) : data
    const header = new Uint8Array(512)
    const put = (off, str) => header.set(enc2.encode(str), off)
    put(0, name)
    put(100, '0000644\0')
    put(124, body.length.toString(8).padStart(11, '0') + '\0')
    put(136, '00000000000\0')
    header[156] = type.charCodeAt(0)
    if (linkname) put(157, linkname)
    put(257, 'ustar\0')
    blocks.push(header, body)
    const pad = (512 - (body.length % 512)) % 512
    if (pad) blocks.push(new Uint8Array(pad))
  }
  blocks.push(new Uint8Array(1024))
  const total = blocks.reduce((n, b) => n + b.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const b of blocks) { out.set(b, off); off += b.length }
  return out
}

test('overlay: tar 下層の展開', async () => {
  const tar = makeTar([
    { name: 'usr/', type: '5' },
    { name: 'usr/include/stdio.h', data: '/* tar stdio */' },
    { name: 'usr/lib/libc.so', type: '2', linkname: 'libc.so.6' },
    { name: 'usr/lib/libc.so.6', data: 'SO' }
  ])
  const tree = parseTar(tar)
  assert.equal(tree.get('/usr/include/stdio.h').kind, 'file')
  assert.equal(tree.get('/usr/lib/libc.so').kind, 'symlink')
  const provider = new OverlayProvider({ lower: tree })
  await provider.init()
  const { vfs, s } = await makeMounted(provider, '/mnt/rootfs')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/usr/include/stdio.h')),
    '/* tar stdio */')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/rootfs/usr/lib/libc.so')), 'SO')
})

test('overlay: 絶対・中間ディレクトリ・マウント外リンクの解決', async () => {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const s = vfs.createSession()
  await vfs.mkdir(s, '/etc')
  const ph = await vfs.open(s, '/etc/passwd', { write: true, create: true })
  await vfs.write(s, ph, enc.encode('passwd-content'))
  await vfs.close(s, ph)
  const lower = staticTree({
    '/bin/real': { data: 'real-content' },
    '/bin/abs-link': { kind: 'symlink', target: '/usr/bin/real' },
    '/bin/out-link': { kind: 'symlink', target: '/etc/passwd' },
    '/bin/dir-link': { kind: 'symlink', target: '/usr/share' },
    '/share/data.txt': { data: 'share-data' },
    '/bin/share-rel': { kind: 'symlink', target: '../share' },
    '/bin/loop1': { kind: 'symlink', target: 'loop2' },
    '/bin/loop2': { kind: 'symlink', target: 'loop1' },
    '/bin/dangling': { kind: 'symlink', target: 'nowhere' }
  })
  const provider = new OverlayProvider({
    lower, mountPrefix: '/usr', external: { vfs, session: s }
  })
  await provider.init()
  await vfs.mkdir(s, '/usr')
  vfs.mount('/usr', provider)
  // 下層の絶対リンク（マウント内・マウント外）と中間ディレクトリリンク
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/abs-link')),
    'real-content')
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/out-link')),
    'passwd-content')
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/dir-link/data.txt')),
    'share-data')
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/share-rel/data.txt')),
    'share-data')
  assert.equal((await vfs.lstat(s, '/usr/bin/abs-link')).kind, 'symlink')
  assert.equal(await vfs.readlink(s, '/usr/bin/abs-link'), '/usr/bin/real')
  assert.deepEqual(
    (await vfs.readdir(s, '/usr/bin/dir-link')).entries.map((e) => e.name),
    ['data.txt'])
  await assert.rejects(vfs.stat(s, '/usr/bin/loop1'),
    (e) => e.code === 'ELOOP')
  await assert.rejects(vfs.readFile(s, '/usr/bin/dangling'),
    (e) => e.code === 'ENOENT')
  // ディレクトリリンク配下への書き込みはリンク先へ
  const wh = await vfs.open(s, '/usr/bin/share-rel/new.txt',
    { write: true, create: true })
  await vfs.write(s, wh, enc.encode('new'))
  await vfs.close(s, wh)
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/share/new.txt')), 'new')
  // リンク切れ symlink への O_CREAT はリンク先を作る
  const dh = await vfs.open(s, '/usr/bin/dangling',
    { write: true, create: true })
  await vfs.write(s, dh, enc.encode('created'))
  await vfs.close(s, dh)
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/nowhere')), 'created')
})

// ---------- チャンク化保存（第1.5段階で移管） ----------

test('chunked: 大きいファイルが分割保存され復元できる', async () => {
  const meta = new MemoryBackend()
  const chunks = new MemoryChunkStore()
  const backend = new ChunkedBackend({ meta, chunks, chunkSize: 1024 })
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  const data = new Uint8Array(5000).map((_, i) => i % 251)
  const h = await vfs.open(s, '/big.bin', { write: true, create: true })
  await vfs.write(s, h, data)
  await vfs.close(s, h)
  assert.equal(chunks.stats().count, 5) // ceil(5000/1024)
  const metaRecords = await meta.load()
  const bigMeta = metaRecords.find((r) => r.chunked != null)
  assert.equal(bigMeta.data, undefined)
  assert.equal(bigMeta.chunked.size, 5000)

  const vfs2 = new AsyncVFS({
    backend: new ChunkedBackend({ meta, chunks, chunkSize: 1024 })
  })
  await vfs2.init()
  const s2 = vfs2.createSession()
  assert.deepEqual(await vfs2.readFile(s2, '/big.bin', 100000), data)
})

test('chunked: 部分書き換えでは変更チャンクだけ書く', async () => {
  const meta = new MemoryBackend()
  const inner = new MemoryChunkStore()
  let chunkPuts = 0
  const chunks = {
    get: (k) => inner.get(k),
    put: async (k, v) => { chunkPuts++; await inner.put(k, v) },
    delete: (k) => inner.delete(k),
    keys: () => inner.keys()
  }
  const backend = new ChunkedBackend({ meta, chunks, chunkSize: 1024 })
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  const h = await vfs.open(s, '/big.bin', { write: true, create: true })
  await vfs.write(s, h, new Uint8Array(4096).fill(7))
  assert.equal(chunkPuts, 4)
  chunkPuts = 0
  await vfs.pwrite(s, h, 1500, enc.encode('X')) // 2番目のチャンクだけ
  assert.equal(chunkPuts, 1)
  await vfs.close(s, h)
  // 縮小で余分チャンクが消える
  await vfs.truncate(s, '/big.bin', 100)
  assert.equal((await inner.keys()).length, 0) // threshold 未満でインライン化
  assert.equal(dec.decode(await vfs.readFile(s, '/big.bin')).length, 100)
})

test('chunked: 旧形式（インライン）レコードを読めて移行する', async () => {
  const meta = new MemoryBackend()
  // 旧バックエンドで直接書く
  const old = new AsyncVFS({ backend: meta })
  await old.init()
  const so = old.createSession()
  const h = await old.open(so, '/legacy.bin', { write: true, create: true })
  await old.write(so, h, new Uint8Array(3000).fill(3))
  await old.close(so, h)

  const chunks = new MemoryChunkStore()
  const backend = new ChunkedBackend({ meta, chunks, chunkSize: 1024 })
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  assert.equal((await vfs.readFile(s, '/legacy.bin', 100000)).length, 3000)
  // 次回書き込みでチャンク形式へ移行
  const h2 = await vfs.open(s, '/legacy.bin', { write: true })
  await vfs.pwrite(s, h2, 0, enc.encode('Y'))
  await vfs.close(s, h2)
  assert.equal(chunks.stats().count, 3)
  // 孤児 GC
  await chunks.put('999:0', new Uint8Array(10))
  assert.equal(await backend.gc(), 1)
})

test('chunked: メタより大きいチャンクが残っても起動できる', async () => {
  // 書き込み途中の終了では「チャンク→メタ」順序のため、
  // メタのsizeより大きいチャンクが残り得る。以前はloadの
  // data.setがRangeError（offset is out of bounds）になり、
  // FS全体がIndexedDBフォールバックしていた。
  const chunks = new MemoryChunkStore()
  await chunks.put('5:0', new Uint8Array(3000).fill(65))
  await chunks.put('5:1', new Uint8Array(500).fill(66))
  const meta = {
    load: async () => [{
      ino: 5, kind: 'file',
      chunked: { size: 2600, chunkSize: 2048, count: 2 }
    }],
    put: async () => {},
    delete: async () => {}
  }
  const backend = new ChunkedBackend({ meta, chunks })
  const records = await backend.load()
  const data = new Uint8Array(records[0].data)
  assert.equal(data.length, 2600)
  assert.equal(data[0], 65)
  assert.equal(data[2048], 66)
  assert.equal(data[2547], 66)
  assert.equal(data[2599], 0) // 短いチャンクの不足分はゼロ
})

test('chunked: チャンク欠落・短小でもゼロ埋めで起動できる', async () => {
  const chunks = new MemoryChunkStore()
  await chunks.put('5:0', new Uint8Array(100).fill(65))
  const meta = {
    load: async () => [{
      ino: 5, kind: 'file',
      chunked: { size: 2600, chunkSize: 2048, count: 2 }
    }],
    put: async () => {},
    delete: async () => {}
  }
  const backend = new ChunkedBackend({ meta, chunks })
  const records = await backend.load()
  const data = new Uint8Array(records[0].data)
  assert.equal(data.length, 2600)
  assert.equal(data[99], 65)
  assert.equal(data[100], 0)
  assert.equal(data[2599], 0)
})


// ---------- OPFS（モックハンドル、第1.5段階で移管） ----------

class MockSyncHandle {
  constructor(file) { this.file = file }
  getSize() { return this.file.data.length }
  read(buf, { at }) {
    buf.set(this.file.data.slice(at, at + buf.length))
    return Math.min(buf.length, Math.max(0, this.file.data.length - at))
  }
  write(bytes, { at }) {
    const need = at + bytes.length
    if (need > this.file.data.length) {
      const next = new Uint8Array(need)
      next.set(this.file.data)
      this.file.data = next
    }
    this.file.data.set(bytes, at)
    return bytes.length
  }
  truncate(size) {
    const next = new Uint8Array(size)
    next.set(this.file.data.slice(0, size))
    this.file.data = next
  }
  flush() {}
  close() { this.file.open = false }
}
class MockFileHandle {
  constructor(name) {
    this.kind = 'file'
    this.name = name
    this.data = new Uint8Array(0)
    this.lastModified = Date.now()
    this.open = false
  }
  async createSyncAccessHandle() {
    if (this.open) {
      const e = new Error('locked'); e.name = 'NoModificationAllowedError'; throw e
    }
    this.open = true
    return new MockSyncHandle(this)
  }
  async getFile() {
    const data = this.data
    return {
      size: data.length, lastModified: this.lastModified,
      arrayBuffer: async () => data.buffer.slice(0),
      slice: (a, b) => ({
        arrayBuffer: async () => data.slice(a, b).buffer
      })
    }
  }
  async createWritable({ keepExistingData = false } = {}) {
    const file = this
    let buf = keepExistingData ? file.data.slice() : new Uint8Array(0)
    return {
      async write(arg) {
        const { position = buf.length, data } = typeof arg === 'object' && arg.type === 'write'
          ? arg : { data: arg }
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
        const need = position + bytes.length
        if (need > buf.length) {
          const next = new Uint8Array(need)
          next.set(buf)
          buf = next
        }
        buf.set(bytes, position)
      },
      async truncate(size) {
        const next = new Uint8Array(size)
        next.set(buf.slice(0, size))
        buf = next
      },
      async close() {
        file.data = buf
        file.lastModified = Date.now()
      }
    }
  }
}
class MockDirHandle {
  constructor(name = '') {
    this.kind = 'directory'
    this.name = name
    this.children = new Map()
    this.permission = 'granted'
  }
  async queryPermission() { return this.permission }
  async getDirectoryHandle(name, { create = false } = {}) {
    let child = this.children.get(name)
    if (child == null) {
      if (!create) { const e = new Error(name); e.name = 'NotFoundError'; throw e }
      child = new MockDirHandle(name)
      this.children.set(name, child)
    }
    if (child.kind !== 'directory') {
      const e = new Error(name); e.name = 'TypeMismatchError'; throw e
    }
    return child
  }
  async getFileHandle(name, { create = false } = {}) {
    let child = this.children.get(name)
    if (child == null) {
      if (!create) { const e = new Error(name); e.name = 'NotFoundError'; throw e }
      child = new MockFileHandle(name)
      this.children.set(name, child)
    }
    if (child.kind !== 'file') {
      const e = new Error(name); e.name = 'TypeMismatchError'; throw e
    }
    return child
  }
  async removeEntry(name) {
    if (!this.children.delete(name)) {
      const e = new Error(name); e.name = 'NotFoundError'; throw e
    }
  }
  async *entries() {
    for (const [name, handle] of this.children) yield [name, handle]
  }
}


test('opfs: モックハンドルでレコード＋チャンク保存が往復する', async () => {
  const root = new MockDirHandle()
  const opfs = new OpfsBackend(root, { name: 'test-vfs' })
  const backend = new ChunkedBackend({ meta: opfs, chunks: opfs.chunkStore, chunkSize: 512 })
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  await vfs.mkdir(s, '/home')
  const h = await vfs.open(s, '/home/big.bin', { write: true, create: true })
  await vfs.write(s, h, new Uint8Array(2000).fill(9))
  await vfs.close(s, h)
  assert.equal(opfs.syncHandleAvailable, true)
  opfs.close()

  const opfs2 = new OpfsBackend(root, { name: 'test-vfs' })
  const vfs2 = new AsyncVFS({
    backend: new ChunkedBackend({ meta: opfs2, chunks: opfs2.chunkStore, chunkSize: 512 })
  })
  await vfs2.init()
  const s2 = vfs2.createSession()
  const data = await vfs2.readFile(s2, '/home/big.bin', 100000)
  assert.equal(data.length, 2000)
  assert.equal(data[1999], 9)
  await vfs2.unlink(s2, '/home/big.bin')
  assert.deepEqual(await opfs2.chunkStore.keys(), [])
  opfs2.close()
})

test('opfs: 別タブ所有ロック時は読み共有＋自タブ書き込み分離', async () => {
  const root = new MockDirHandle()
  const opfs1 = new OpfsBackend(root, { name: 'test-vfs' })
  const vfs1 = new AsyncVFS({
    backend: new ChunkedBackend({ meta: opfs1, chunks: opfs1.chunkStore, chunkSize: 512 })
  })
  await vfs1.init()
  const s1 = vfs1.createSession()
  const h = await vfs1.open(s1, '/shared.bin', { write: true, create: true })
  await vfs1.write(s1, h, new Uint8Array(2000).fill(7))
  await vfs1.close(s1, h)
  // opfs1 の sync handle を開いたまま = 別タブ所有状態
  const opfs2 = new OpfsBackend(root, { name: 'test-vfs' })
  const vfs2 = new AsyncVFS({
    backend: new ChunkedBackend({ meta: opfs2, chunks: opfs2.chunkStore, chunkSize: 512 })
  })
  await vfs2.init()
  assert.equal(opfs2.lockedByOtherTab, true)
  const s2 = vfs2.createSession()
  const data = await vfs2.readFile(s2, '/shared.bin', 100000)
  assert.equal(data.length, 2000)
  assert.equal(data[1999], 7)
  // 2タブ目の書き込みは自タブ内 pending に入り、再 load で見える
  const h2 = await vfs2.open(s2, '/tab2.txt', { write: true, create: true })
  await vfs2.write(s2, h2, enc.encode('tab2'))
  await vfs2.close(s2, h2)
  const records = await opfs2.load()
  assert.ok(records.length >= 3)
  opfs1.close(); opfs2.close()
})


test('opfs: 使えない環境では open が null を返す', async () => {
  const { backend, reason } = await OpfsBackend.openWithReason()
  if (globalThis.navigator?.storage?.getDirectory == null) {
    assert.equal(backend, null)
    assert.match(reason, /unavailable/)
  }
})


test('opfs: probe は実作成・読み戻し・削除まで通る', async () => {
  const root = new MockDirHandle()
  const opfs = new OpfsBackend(root, { name: 'code-static-home' })
  await opfs.probe()
  assert.equal(opfs.syncHandleAvailable, true)
  assert.equal(opfs.lockedByOtherTab, false)
  // probe ファイルは残らない
  const base = await root.getDirectoryHandle('code-static-home')
  const records = await base.getDirectoryHandle('records')
  const names = []
  for await (const [name] of records.entries()) names.push(name)
  assert.deepEqual(names, [])
  opfs.close()
})

test('opfs: probe は sync handle が無い環境で失敗する（フォールバック判定）', async () => {
  const root = new MockDirHandle()
  const opfs = new OpfsBackend(root, { name: 'code-static-home' })
  // sync access handle を作れない環境を模す
  const base = await root.getDirectoryHandle('code-static-home', { create: true })
  const records = await base.getDirectoryHandle('records', { create: true })
  const original = records.getFileHandle.bind(records)
  records.getFileHandle = async (name, options) => {
    const handle = await original(name, options)
    handle.createSyncAccessHandle = undefined
    return handle
  }
  await assert.rejects(opfs.probe(), /sync access handle unavailable/)
  opfs.close()
})


// ---------- WebAccess（第7段階、モックハンドル） ----------

test('webaccess: マウント配下で読み書き・mkdir・rename・削除', async () => {
  const root = new MockDirHandle('ext')
  const provider = new WebAccessProvider(root)
  const { vfs, s } = await makeMounted(provider)
  const h = await vfs.open(s, '/mnt/ext/hello.txt', { write: true, create: true })
  await vfs.write(s, h, enc.encode('hello webaccess'))
  await vfs.close(s, h)
  const fileHandle = await root.getFileHandle('hello.txt')
  assert.equal(
    dec.decode(new Uint8Array(
      await (await fileHandle.getFile()).arrayBuffer())),
    'hello webaccess')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/ext/hello.txt')),
    'hello webaccess')
  await vfs.mkdir(s, '/mnt/ext/sub')
  const h2 = await vfs.open(s, '/mnt/ext/sub/a.txt', { write: true, create: true })
  await vfs.write(s, h2, enc.encode('A'))
  await vfs.close(s, h2)
  const { entries } = await vfs.readdir(s, '/mnt/ext')
  assert.deepEqual(entries.map((e) => e.name), ['hello.txt', 'sub'])
  await vfs.rename(s, '/mnt/ext/hello.txt', '/mnt/ext/sub/hello.txt')
  assert.equal(dec.decode(await vfs.readFile(s, '/mnt/ext/sub/hello.txt')),
    'hello webaccess')
  await assert.rejects(vfs.symlink(s, 'x', '/mnt/ext/link'),
    (e) => e.code === 'EPERM')
  await assert.rejects(vfs.rename(s, '/mnt/ext/sub/a.txt', '/outside.txt'),
    (e) => e.code === 'EXDEV')
  await vfs.unlink(s, '/mnt/ext/sub/a.txt')
  await assert.rejects(vfs.stat(s, '/mnt/ext/sub/a.txt'),
    (e) => e.code === 'ENOENT')
})

test('webaccess: 権限が無ければ EACCES、外部変更をポーリング検出', async () => {
  const root = new MockDirHandle('ext')
  const provider = new WebAccessProvider(root)
  const { vfs, s } = await makeMounted(provider)
  root.permission = 'prompt'
  await assert.rejects(vfs.stat(s, '/mnt/ext'), (e) => e.code === 'EACCES')
  root.permission = 'granted'
  const events = []
  vfs.watch(s, '/mnt/ext', { recursive: true }, (e) => events.push(e))
  provider.startPolling(20)
  await new Promise((r) => setTimeout(r, 60))
  const fh = await root.getFileHandle('external.txt', { create: true })
  fh.data = enc.encode('from outside')
  fh.lastModified = Date.now() + 1000
  await new Promise((r) => setTimeout(r, 80))
  provider.dispose()
  assert.ok(events.some(
    (e) => e.path === '/mnt/ext/external.txt' && e.type === 'create'))
})
