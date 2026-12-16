import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

async function makeVfs() {
  const backend = new MemoryBackend()
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  await vfs.mkdir(s, '/home')
  await vfs.mkdir(s, '/home/user')
  return { vfs, backend, s }
}

test('write-through: 別セッションから即座に見える', async () => {
  const { vfs, s } = await makeVfs()
  const other = vfs.createSession()
  const h = await vfs.open(s, '/home/user/a.txt', { write: true, create: true })
  await vfs.write(s, h, enc.encode('hello'))
  // close 前でも他セッションから読める
  assert.equal(dec.decode(await vfs.readFile(other, '/home/user/a.txt')), 'hello')
  await vfs.close(s, h)
})

test('append は同時実行でも混ざらない', async () => {
  const { vfs, s } = await makeVfs()
  const sessions = Array.from({ length: 8 }, () => vfs.createSession())
  await Promise.all(sessions.map(async (sess, i) => {
    const h = await vfs.open(sess, '/home/user/log.txt',
      { write: true, create: true, append: true })
    for (let n = 0; n < 50; n++) {
      await vfs.write(sess, h, enc.encode(`p${i}:${n}\n`))
    }
    await vfs.close(sess, h)
  }))
  const lines = dec.decode(await vfs.readFile(s, '/home/user/log.txt'))
    .trim().split('\n')
  assert.equal(lines.length, 400)
  for (const line of lines) assert.match(line, /^p\d+:\d+$/)
})

test('開いたまま unlink しても読み続けられる', async () => {
  const { vfs, s } = await makeVfs()
  const h = await vfs.open(s, '/home/user/x.txt', { read: true, write: true, create: true })
  await vfs.write(s, h, enc.encode('data'))
  await vfs.unlink(s, '/home/user/x.txt')
  await assert.rejects(vfs.stat(s, '/home/user/x.txt'), (e) => e.code === 'ENOENT')
  assert.equal(dec.decode(await vfs.pread(s, h, 0, 4)), 'data')
  await vfs.close(s, h)
})

test('rename / symlink / hardlink / readdir cursor', async () => {
  const { vfs, s } = await makeVfs()
  const h = await vfs.open(s, '/home/user/orig.txt', { write: true, create: true })
  await vfs.write(s, h, enc.encode('body'))
  await vfs.close(s, h)
  await vfs.link(s, '/home/user/orig.txt', '/home/user/hard.txt')
  await vfs.symlink(s, 'orig.txt', '/home/user/sym.txt')
  assert.equal(dec.decode(await vfs.readFile(s, '/home/user/sym.txt')), 'body')
  assert.equal((await vfs.lstat(s, '/home/user/sym.txt')).kind, 'symlink')
  await vfs.rename(s, '/home/user/orig.txt', '/home/user/moved.txt')
  // hardlink 経由では実体が残る
  assert.equal(dec.decode(await vfs.readFile(s, '/home/user/hard.txt')), 'body')
  const page1 = await vfs.readdir(s, '/home/user', 0, 2)
  assert.equal(page1.entries.length, 2)
  assert.notEqual(page1.nextCursor, null)
  const page2 = await vfs.readdir(s, '/home/user', page1.nextCursor, 10)
  assert.equal(page1.entries.length + page2.entries.length, 3)
})

test('flock: 排他ロックは解放まで待つ', async () => {
  const { vfs, s } = await makeVfs()
  const other = vfs.createSession()
  const h1 = await vfs.open(s, '/home/user/lock.txt', { write: true, create: true })
  const h2 = await vfs.open(other, '/home/user/lock.txt', { write: true })
  await vfs.lock(s, h1, 'exclusive')
  await assert.rejects(
    vfs.lock(other, h2, 'exclusive', false), (e) => e.code === 'EWOULDBLOCK')
  let acquired = false
  const waiting = vfs.lock(other, h2, 'exclusive', true)
    .then(() => { acquired = true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(acquired, false)
  await vfs.close(s, h1) // close で解放
  await waiting
  assert.equal(acquired, true)
  await vfs.close(other, h2)
})

test('ACL: grant 外は EACCES、readonly は EROFS', async () => {
  const backend = new MemoryBackend()
  const vfs = new AsyncVFS({ backend, readonlyPrefixes: ['/sysroot'] })
  await vfs.init()
  const root = vfs.createSession()
  await vfs.mkdir(root, '/home')
  await vfs.mkdir(root, '/sysroot')
  const guest = vfs.createSession([{ prefix: '/home', read: true, write: true }])
  await assert.rejects(vfs.stat(guest, '/sysroot'), (e) => e.code === 'EACCES')
  await assert.rejects(
    vfs.open(root, '/sysroot/x', { write: true, create: true }),
    (e) => e.code === 'EROFS')
})

test('watch: 変更イベントが届く', async () => {
  const { vfs, s } = await makeVfs()
  const events = []
  const unwatch = vfs.watch(s, '/home/user', { recursive: true },
    (e) => events.push(e))
  const h = await vfs.open(s, '/home/user/w.txt', { write: true, create: true })
  await vfs.write(s, h, enc.encode('x'))
  await vfs.close(s, h)
  unwatch()
  assert.ok(events.some((e) => e.type === 'create' && e.path === '/home/user/w.txt'))
  assert.ok(events.some((e) => e.type === 'change'))
})

test('永続化: backend から復元できる', async () => {
  const { vfs, backend, s } = await makeVfs()
  const h = await vfs.open(s, '/home/user/persist.txt', { write: true, create: true })
  await vfs.write(s, h, enc.encode('saved'))
  await vfs.close(s, h)
  const vfs2 = new AsyncVFS({ backend })
  await vfs2.init()
  const s2 = vfs2.createSession()
  assert.equal(
    dec.decode(await vfs2.readFile(s2, '/home/user/persist.txt')), 'saved')
})

test('statMany / version が書き込みで増える', async () => {
  const { vfs, s } = await makeVfs()
  const h = await vfs.open(s, '/home/user/v.txt', { write: true, create: true })
  const before = (await vfs.fstat(s, h)).version
  await vfs.write(s, h, enc.encode('x'))
  const after = (await vfs.fstat(s, h)).version
  assert.ok(after > before)
  await vfs.close(s, h)
  const many = await vfs.statMany(s, ['/home/user/v.txt', '/nope'])
  assert.equal(many[0].kind, 'file')
  assert.equal(many[1].error, 'ENOENT')
})

test('並行 writeFile 100ファイル: 親 persist 競合で失敗しない', async () => {
  // OPFS バックエンドの再現: 同一 ino への並行 put が
  // NoModificationAllowedError（legacy code 7）で失敗するバックエンド
  const records = new Map()
  const active = new Set()
  const backend = {
    async load() { return [...records.values()] },
    async put(record) {
      if (active.has(record.ino)) {
        const e = new Error('7')
        e.name = 'NoModificationAllowedError'
        e.code = 7
        throw e
      }
      active.add(record.ino)
      await new Promise((r) => setTimeout(r, 1))
      records.set(record.ino, record)
      active.delete(record.ino)
    },
    async delete(ino) { records.delete(ino) }
  }
  const vfs = new AsyncVFS({ backend })
  await vfs.init()
  const s = vfs.createSession()
  await vfs.mkdir(s, '/usr')
  await Promise.all(Array.from({ length: 100 }, async (_, i) => {
    const h = await vfs.open(s, `/usr/f${i}.h`, { write: true, create: true })
    await vfs.write(s, h, enc.encode(`file ${i}`))
    await vfs.close(s, h)
  }))
  const { entries } = await vfs.readdir(s, '/usr', 0, 1000)
  assert.equal(entries.length, 100)
  // 永続化レコードから復元しても全ファイル見える（親 children が欠けない）
  const vfs2 = new AsyncVFS({ backend })
  await vfs2.init()
  const s2 = vfs2.createSession()
  const restored = await vfs2.readdir(s2, '/usr', 0, 1000)
  assert.equal(restored.entries.length, 100)
  assert.equal(dec.decode(await vfs2.readFile(s2, '/usr/f42.h')), 'file 42')
})

test('バックエンド例外は EIO へ正規化される（数値 code を漏らさない）', async () => {
  const backend = {
    async load() { return [] },
    async put() {
      const e = new Error('7')
      e.name = 'NoModificationAllowedError'
      e.code = 7
      throw e
    },
    async delete() {}
  }
  const vfs = new AsyncVFS({ backend })
  await assert.rejects(vfs.init(), (e) =>
    e.code === 'EIO' && /NoModificationAllowedError/.test(e.message))
})
