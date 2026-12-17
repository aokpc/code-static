import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  PoolLimiter, ProcessManager, computePythonLimit
} from '../../src/avfs/process/manager.js'

const MB = 1024 * 1024

test('computePythonLimit: コア数と端末メモリで決まる', () => {
  assert.equal(computePythonLimit({ hardwareConcurrency: 16 }), 6)
  assert.equal(computePythonLimit({ hardwareConcurrency: 4 }), 4)
  assert.equal(computePythonLimit({ hardwareConcurrency: 1 }), 2)
  assert.equal(computePythonLimit({ hardwareConcurrency: 16, deviceMemoryGB: 2 }), 3)
  assert.equal(computePythonLimit({ hardwareConcurrency: 16, deviceMemoryGB: 4 }), 4)
  assert.equal(computePythonLimit({ hardwareConcurrency: 16, deviceMemoryGB: 8 }), 6)
})

test('PoolLimiter: 上限と interactive 優先キュー', async () => {
  const limiter = new PoolLimiter({ python: 1 })
  await limiter.acquire('python')
  const order = []
  const batch = limiter.acquire('python', { priority: 'batch' })
    .then(() => order.push('batch'))
  const interactive = limiter.acquire('python', { priority: 'interactive' })
    .then(() => order.push('interactive'))
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(limiter.queuedCount('python'), 2)
  limiter.release('python')
  await interactive
  assert.deepEqual(order, ['interactive'])
  limiter.release('python')
  await batch
  assert.deepEqual(order, ['interactive', 'batch'])
  limiter.release('python')
})

test('PoolLimiter: メモリ予算を超えるとキューへ回る', async () => {
  const limiter = new PoolLimiter({ python: 6 }, { python: 128 * MB })
  await limiter.acquire('python', { estimatedMemoryBytes: 100 * MB })
  let second = false
  const waiting = limiter.acquire('python', { estimatedMemoryBytes: 100 * MB })
    .then(() => { second = true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(second, false) // 100+100 > 128MB
  limiter.release('python', 100 * MB)
  await waiting
  assert.equal(second, true)
  limiter.release('python', 100 * MB)
})

// --- ProcessManager + warm pool（フェイク Worker） ---

class FakeWorker {
  constructor() {
    this.listeners = new Map()
    this.terminated = false
    this.initCount = 0
    this.heapBytes = 30 * MB
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((f) => f !== fn))
  }
  emit(type, data) {
    for (const fn of this.listeners.get(type) ?? []) fn({ data })
  }
  postMessage(msg) {
    if (msg.type === 'prewarm') {
      queueMicrotask(() => this.emit('message',
        { type: 'warm-ready', heapBytes: this.heapBytes }))
    } else if (msg.type === 'init') {
      this.initCount++
      queueMicrotask(() => this.emit('message', {
        type: 'exit', code: 0, heapBytes: this.heapBytes, reusable: true
      }))
    }
  }
  terminate() { this.terminated = true }
}

function makeManager(options = {}) {
  const created = []
  const manager = new ProcessManager({
    daemonPort: { postMessage() {} },
    workerUrls: { python: 'python.worker.js' },
    workerFactory: () => {
      const w = new FakeWorker()
      created.push(w)
      return w
    },
    limits: { python: 6 },
    warmPool: { python: 2 },
    warmIdleTimeoutMs: 0,
    ...options
  })
  return { manager, created }
}

test('warm pool: prewarm した Worker が再利用される', async () => {
  const { manager, created } = makeManager()
  await manager.prewarm('python')
  assert.equal(created.length, 2)
  assert.equal(manager.stats('python').idleWarm, 2)
  const proc = await manager.spawn({ runtime: 'python', code: 'pass' })
  const result = await proc.exit
  assert.equal(result.code, 0)
  assert.equal(created.length, 2) // 新規起動なし
  assert.equal(manager.stats('python').idleWarm, 2) // 戻ってきた
  const proc2 = await manager.spawn({ runtime: 'python', code: 'pass' })
  await proc2.exit
  assert.equal(created.length, 2)
})

test('warm pool: ヒープ閾値超でリサイクルされる', async () => {
  const { manager, created } = makeManager({ recycleHeapBytes: 64 * MB })
  await manager.prewarm('python')
  created[0].heapBytes = 300 * MB // 肥大した Worker
  created[1].heapBytes = 300 * MB
  const proc = await manager.spawn({ runtime: 'python', code: 'pass' })
  await proc.exit
  assert.ok(created.some((w) => w.terminated))
  // 補充が走る（非同期）
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(created.length >= 3)
})

test('session 指定は warm pool へ戻らない', async () => {
  const { manager, created } = makeManager()
  await manager.prewarm('python')
  const proc = await manager.spawn({
    runtime: 'python', code: 'pass', session: true
  })
  await proc.exit
  assert.equal(created.length, 3) // warm を使わず新規
  assert.ok(created[2].terminated)
})

test('stdinData が空でも EOF が届く（空キューで close が止まらない）', async () => {
  const { StdinReader } = await import('../../src/avfs/vfs/protocol.js')
  let initMsg = null
  const manager = new ProcessManager({
    daemonPort: { postMessage() {} },
    workerUrls: { elf: 'elf.worker.js' },
    workerFactory: () => ({
      addEventListener() {},
      removeEventListener() {},
      postMessage(msg) { if (msg.type === 'init') initMsg = msg },
      terminate() {}
    }),
    limits: { elf: 1 }
  })
  const proc = await manager.spawn({
    runtime: 'elf', stdinData: new Uint8Array(0)
  })
  assert.ok(initMsg?.stdinSab != null)
  const reader = new StdinReader(initMsg.stdinSab)
  assert.equal(reader.eof, true)
  assert.equal(reader.read(16).length, 0)
  proc.kill()
  await proc.exit
})

test('finish 後片付けで例外が出ても exit が解決する（終了後ハング防止）', async () => {
  const { manager } = makeManager({
    daemonPort: {
      postMessage(msg) {
        if (msg.type === 'detach') throw new Error('detach failed')
      }
    }
  })
  const proc = await manager.spawn({ runtime: 'python', code: 'pass' })
  const result = await Promise.race([
    proc.exit,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('exit not resolved')), 2000))
  ])
  assert.equal(result.code, 0)
})
