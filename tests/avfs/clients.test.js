import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { AsyncFsClient } from '../../src/avfs/vfs/clients.js'
import { createSyncChannel } from '../../src/avfs/vfs/protocol.js'
import { createNodeFs } from '../../src/avfs/runtimes/node.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

async function makeDaemon() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  await vfs.mkdir(root, '/home')
  await vfs.mkdir(root, '/home/user')
  return { vfs, daemon: new VfsDaemon(vfs) }
}

test('AsyncFsClient: MessageChannel 経由で読み書き・watch', async () => {
  const { daemon } = await makeDaemon()
  const channel = new MessageChannel()
  const detach = daemon.attachPort(channel.port2)
  const client = new AsyncFsClient(channel.port1, '/home/user')
  await client.writeFile('a.txt', enc.encode('async hello'))
  assert.equal(dec.decode(await client.readFile('a.txt')), 'async hello')
  const events = []
  const unwatch = await client.watch('/home/user', { recursive: true },
    (e) => events.push(e))
  await client.writeFile('b.txt', enc.encode('x'))
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(events.some((e) => e.path === '/home/user/b.txt'))
  await unwatch()
  await detach()
  channel.port1.close()
  channel.port2.close()
})

test('SyncFsClient: 2つのゲスト Worker が同一ファイルへ同時 append', async () => {
  const { vfs, daemon } = await makeDaemon()
  const clientsUrl = new URL('../../src/avfs/vfs/clients.js', import.meta.url).href
  const guestCode = `
    const { workerData, parentPort } = await import('node:worker_threads')
    const { SyncFsClient } = await import(workerData.clientsUrl)
    const fs = new SyncFsClient(workerData.sab, '/home/user')
    const h = fs.open('shared.log', { write: true, create: true, append: true })
    for (let i = 0; i < 100; i++) {
      fs.write(h, new TextEncoder().encode('g' + workerData.id + ':' + i + '\\n'))
    }
    fs.close(h)
    parentPort.postMessage('done')
  `
  const runs = [0, 1].map(async (id) => {
    const sab = createSyncChannel()
    const detach = daemon.attachSyncChannel(sab)
    const worker = new Worker(guestCode, {
      eval: true, type: 'module', workerData: { sab, clientsUrl, id }
    })
    await new Promise((resolve, reject) => {
      worker.on('message', resolve)
      worker.on('error', reject)
    })
    await worker.terminate()
    await detach()
  })
  await Promise.all(runs)
  const root = vfs.createSession()
  const lines = dec.decode(await vfs.readFile(root, '/home/user/shared.log'))
    .trim().split('\n')
  assert.equal(lines.length, 200)
  for (const line of lines) assert.match(line, /^g\d+:\d+$/)
})

test('Node fs 層: sync と promises が同じ実体を見る', async () => {
  const { daemon } = await makeDaemon()
  const channel = new MessageChannel()
  const detach = daemon.attachPort(channel.port2)
  const fsAsync = new AsyncFsClient(channel.port1, '/home/user')
  // sync 側は同一プロセスでは Atomics.wait できないため、
  // ここでは promises + callback のみ検証する（sync は上記 Worker テストで検証）
  const fs = createNodeFs({
    fsSync: null, fsAsync, getCwd: () => '/home/user'
  })
  await fs.promises.writeFile('node.txt', 'from promises')
  assert.equal(await fs.promises.readFile('node.txt', 'utf8'), 'from promises')
  const viaCallback = await new Promise((resolve, reject) => {
    fs.readFile('node.txt', 'utf8', (e, data) => (e ? reject(e) : resolve(data)))
  })
  assert.equal(viaCallback, 'from promises')
  const st = await fs.promises.stat('node.txt')
  assert.ok(st.isFile())
  assert.deepEqual(await fs.promises.readdir('.'), ['node.txt'])

  // createReadStream / createWriteStream（pipeline 相当の pipe）
  let active = 0
  const trackedFs = createNodeFs({
    fsSync: null, fsAsync, getCwd: () => '/home/user',
    trackActive: () => { active++; return () => { active-- } }
  })
  await trackedFs.promises.writeFile('stream-in.txt', 'x'.repeat(100000))
  assert.equal(active, 0)
  const source = trackedFs.createReadStream('stream-in.txt',
    { highWaterMark: 4096 })
  const dest = trackedFs.createWriteStream('stream-out.txt')
  assert.ok(active > 0)
  await new Promise((resolve, reject) => {
    source.on('error', reject)
    dest.on('error', reject)
    dest.on('finish', resolve)
    source.pipe(dest)
  })
  assert.equal(source.bytesRead, 100000)
  assert.equal(dest.bytesWritten, 100000)
  assert.equal(
    (await trackedFs.promises.readFile('stream-out.txt', 'utf8')).length,
    100000)
  // start/end 指定と encoding
  let text = ''
  for await (const chunk of trackedFs.createReadStream('stream-in.txt',
    { encoding: 'utf8', start: 10, end: 19 })) text += chunk
  assert.equal(text, 'x'.repeat(10))
  await detach()
  channel.port1.close()
  channel.port2.close()
})
