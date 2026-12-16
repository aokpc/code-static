// backends テストの移管分（第1段階）: overlay のみ。
// chunked / opfs は第1.5段階、webaccess は第7段階のモジュールのため
// 対応テストは移管していない（docs/async-vfs-migration.md §6.1）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { OverlayProvider, parseTar, staticTree } from '../../src/avfs/vfs/backend-overlay.js'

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

