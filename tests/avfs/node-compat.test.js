// Node 互換性の回帰テスト（検証で見つかった問題群）。
// http Server.close cb / net Socket.setTimeout / isIP 検証 /
// dgram stub / http Agent keepAlive / stdin chunk Buffer 化 /
// worker_threads error・threadId / readline async iterator /
// fs.createReadStream の遅延 open error。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  Buffer as VfsBuffer, createDgramModule, createNetModule,
  createNodeFs, createNodeRuntime, createWorkerThreads
} from '../../src/avfs/runtimes/node.js'
import { makeHttpModules } from '../../src/avfs/runtimes/node-http.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeRuntime(extra = {}) {
  const out = []
  const runtime = createNodeRuntime({
    fsSync: {}, fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out.push(String(d)) },
    stderr: { write: (d) => out.push(String(d)) },
    ...extra
  })
  return { runtime, out }
}

async function withTimeout(promise, ms = 5000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

// --- isIP 検証 ---

test('isIP/isIPv4/isIPv6: 厳密検証（net 実装と http 疑似 net の両方）', () => {
  const fakeCore = () => ({
    connect() {}, listen() {}, close() {}, closed: false
  })
  const net = createNetModule({ netClient: { tcpSocket: fakeCore } })
  const httpModules = makeHttpModules({
    Buffer: VfsBuffer,
    unsupported: (name) => new Error(name)
  })
  const cases = [
    ['1.2.3.4', 4], ['0.0.0.0', 4], ['255.255.255.255', 4],
    ['256.1.1.1', 0], ['01.2.3.4', 0], ['1.2.3', 0], ['1.2.3.4.5', 0],
    ['1.2.3.04', 0], [' 1.2.3.4', 0],
    ['::1', 6], ['::', 6], ['fe80::1%eth0', 6], ['fe80::1%', 0],
    ['1:2:3:4:5:6:7:8', 6], ['1:2:3:4:5:6:7:8:9', 0],
    ['1::2::3', 0], ['gggg::1', 0], ['12345::', 0], [':', 0],
    ['::ffff:1.2.3.4', 6], ['::1.2.3.4', 6], [':::1.2.3.4', 0],
    ['::ffff:256.1.1.1', 0], ['::ffff:01.2.3.4', 0],
    ['1:2:3:4:5:6:1.2.3.4', 6], ['1:2:3:4:5:1.2.3.4', 0],
    ['1:2:3:4:5:6::8', 6], ['1:2:3:4:5:6:7::8', 0],
    ['', 0], ['localhost', 0], [null, 0], [123, 0], [undefined, 0]
  ]
  for (const mod of [net, httpModules.net]) {
    for (const [input, expected] of cases) {
      assert.equal(mod.isIP(input), expected, `isIP(${String(input)})`)
      assert.equal(mod.isIPv4(input), expected === 4,
        `isIPv4(${String(input)})`)
      assert.equal(mod.isIPv6(input), expected === 6,
        `isIPv6(${String(input)})`)
    }
  }
})

// --- http Server.close / Agent ---

test('http Server.close: cb は延命解放より先に届く', async () => {
  const order = []
  const { http } = makeHttpModules({
    Buffer: VfsBuffer,
    trackActive: () => () => order.push('release'),
    listen: async (_id, port) => ({ port }),
    closeServer: async () => { await sleep(30) },
    unsupported: (name) => new Error(name)
  })
  const server = http.createServer(() => {})
  await new Promise((resolve) => server.listen(0, resolve))
  const closed = new Promise((resolve) => {
    server.close(() => { order.push('cb'); resolve() })
  })
  await sleep(10)
  // ホスト解除完了前は延命が解放されていない
  assert.deepEqual(order, [])
  await withTimeout(closed)
  assert.deepEqual(order, ['cb', 'release'])
  assert.equal(server.address(), null)
  // 二重 close は ERR_SERVER_NOT_RUNNING を cb で受ける
  const err = await new Promise((resolve) => server.close(resolve))
  assert.equal(err.code, 'ERR_SERVER_NOT_RUNNING')
})

test('http Server.close: listen 登録完了前でも cb が届き復活しない', async () => {
  const { http } = makeHttpModules({
    Buffer: VfsBuffer,
    trackActive: () => () => {},
    listen: async (_id, port) => { await sleep(30); return { port } },
    closeServer: async () => {},
    unsupported: (name) => new Error(name)
  })
  const server = http.createServer(() => {})
  let listening = false
  server.on('listening', () => { listening = true })
  server.listen(0)
  const err = await withTimeout(
    new Promise((resolve) => server.close(resolve)))
  assert.equal(err, undefined)
  await sleep(50)
  assert.equal(listening, false)
  assert.equal(server.listening, false)
  assert.equal(server.address(), null)
})

test('http Server.close: 未 listen でも cb が届く', async () => {
  const { http } = makeHttpModules({
    Buffer: VfsBuffer,
    unsupported: (name) => new Error(name)
  })
  const server = http.createServer(() => {})
  const err = await withTimeout(
    new Promise((resolve) => server.close(resolve)))
  assert.equal(err.code, 'ERR_SERVER_NOT_RUNNING')
})

test('http Agent: keepAlive 等のオプションを保持する', () => {
  const { http, https } = makeHttpModules({
    Buffer: VfsBuffer,
    unsupported: (name) => new Error(name)
  })
  const agent = new http.Agent({
    keepAlive: true, keepAliveMsecs: 1234,
    maxSockets: 5, maxFreeSockets: 2, scheduling: 'fifo'
  })
  assert.equal(agent.keepAlive, true)
  assert.equal(agent.keepAliveMsecs, 1234)
  assert.equal(agent.maxSockets, 5)
  assert.equal(agent.maxFreeSockets, 2)
  assert.equal(agent.scheduling, 'fifo')
  assert.equal(agent.options.keepAlive, true)
  assert.equal(agent.protocol, 'http:')
  assert.equal(agent.defaultPort, 80)
  const httpsAgent = new https.Agent({ keepAlive: true })
  assert.equal(httpsAgent.keepAlive, true)
  assert.equal(httpsAgent.protocol, 'https:')
  assert.equal(httpsAgent.defaultPort, 443)
  assert.notEqual(http.globalAgent, https.globalAgent)
  assert.equal(http.globalAgent.keepAlive, true)
})

// --- net Socket.setTimeout ---

function fakeNetClient() {
  return {
    tcpSocket: () => ({
      localPort: null, remotePort: null, eof: false, closed: false,
      connect(port) { this.localPort = 40000; this.remotePort = port },
      readAvailable: () => new Uint8Array(0),
      writeAvailable: (bytes) => bytes.length,
      shutdownWrite() {},
      close() { this.closed = true }
    })
  }
}

test('net Socket.setTimeout: アイドルで timeout、活動でリセット、0 で無効', async () => {
  const net = createNetModule({ netClient: fakeNetClient() })
  const socket = net.connect(12345)
  await new Promise((resolve) => socket.once('connect', resolve))
  let timeouts = 0
  socket.on('timeout', () => { timeouts++ })
  socket.setTimeout(60)
  assert.equal(socket.timeout, 60)
  await sleep(30)
  socket.write('ping') // 活動で計測し直し
  await sleep(40)
  assert.equal(timeouts, 0)
  await sleep(50)
  assert.equal(timeouts, 1)
  // ソケットは自動では閉じない
  assert.equal(socket.destroyed, false)
  // 0 で無効化
  socket.setTimeout(20)
  socket.setTimeout(0)
  assert.equal(socket.timeout, 0)
  await sleep(40)
  assert.equal(timeouts, 1)
  // cb 形式
  const cbFired = new Promise((resolve) => socket.setTimeout(20, resolve))
  await withTimeout(cbFired)
  socket.destroy()
})

// --- dgram stub ---

test('dgram: 欠落メソッド stub が存在し値を保持する', async () => {
  const dgram = createDgramModule({
    netClient: {
      udpSocket: () => ({
        localPort: null, closed: false,
        bind(port) { this.localPort = port || 40001 },
        send() {},
        recvAvailable: () => null,
        close() { this.closed = true }
      })
    }
  })
  const socket = dgram.createSocket({ type: 'udp4', recvBufferSize: 8192 })
  for (const method of [
    'addMembership', 'dropMembership', 'addSourceSpecificMembership',
    'dropSourceSpecificMembership', 'setBroadcast', 'setTTL',
    'setMulticastTTL', 'setMulticastLoopback', 'setMulticastInterface',
    'getRecvBufferSize', 'getSendBufferSize', 'setRecvBufferSize',
    'setSendBufferSize', 'getSendQueueSize', 'getSendQueueCount'
  ]) {
    assert.equal(typeof socket[method], 'function', method)
  }
  assert.equal(socket.getRecvBufferSize(), 8192)
  socket.setRecvBufferSize(16384)
  assert.equal(socket.getRecvBufferSize(), 16384)
  socket.setSendBufferSize(4096)
  assert.equal(socket.getSendBufferSize(), 4096)
  socket.setBroadcast(true)
  assert.equal(socket.setTTL(5), 5)
  assert.equal(socket.setMulticastTTL(2), 2)
  assert.equal(socket.setMulticastLoopback(false), false)
  socket.setMulticastInterface('127.0.0.1')
  socket.addMembership('224.0.0.1', '127.0.0.1')
  socket.dropMembership('224.0.0.1', '127.0.0.1')
  socket.addSourceSpecificMembership('127.0.0.1', '224.0.0.1')
  socket.dropSourceSpecificMembership('127.0.0.1', '224.0.0.1')
  assert.equal(socket.getSendQueueSize(), 0)
  assert.equal(socket.getSendQueueCount(), 0)
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  await new Promise((resolve) => socket.close(resolve))
  assert.throws(() => socket.setBroadcast(true),
    (e) => e.code === 'ERR_SOCKET_DGRAM_NOT_RUNNING')
})

// --- stdin chunk / readline / createReadStream ---

test('stdin: data chunk は Buffer で届く', async () => {
  let sent = false
  let eof = false
  const stdin = {
    read: () => new Uint8Array(0),
    readAvailable: () => {
      if (sent) return new Uint8Array(0)
      sent = true
      return new TextEncoder().encode('hello')
    },
    get available() { return sent ? 0 : 5 },
    get eof() { return eof }
  }
  const { runtime, out } = makeRuntime({ stdin })
  const runPromise = runtime.run(`
    process.stdin.on('data', (chunk) => {
      console.log('isBuffer ' + Buffer.isBuffer(chunk) + ' ' + chunk)
    })
    process.stdin.on('end', () => console.log('end'))
  `, '/app/main.js')
  await sleep(50)
  eof = true
  assert.equal(await withTimeout(runPromise), 0)
  assert.ok(out.join('').includes('isBuffer true hello'), out.join(''))
})

test('readline: async iterator で行を受け取れる', async () => {
  const { runtime, out } = makeRuntime()
  const code = await withTimeout(runtime.run(`
    const readline = require('readline')
    const { Readable } = require('stream')
    ;(async () => {
      const rl = readline.createInterface({
        input: Readable.from(['one\\ntw', 'o\\r\\nthree'])
      })
      const seen = []
      rl.on('line', (line) => seen.push('event:' + line))
      for await (const line of rl) seen.push('iter:' + line)
      console.log(seen.join(','))
      const rl2 = readline.createInterface({
        input: Readable.from(['a\\nb\\nc\\n'])
      })
      for await (const line of rl2) {
        console.log('first ' + line)
        break
      }
      console.log('done')
    })()
  `, '/app/main.js'))
  assert.equal(code, 0)
  const text = out.join('')
  assert.ok(text.includes(
    'event:one,iter:one,event:two,iter:two,event:three,iter:three'),
  text)
  assert.ok(text.includes('first a'), text)
  assert.ok(text.includes('done'), text)
})

test('fs.createReadStream: data 購読なしでも open error が届く', async () => {
  const enoent = new Error("ENOENT: no such file '/app/nope.txt'")
  enoent.code = 'ENOENT'
  const fs = createNodeFs({
    fsSync: {},
    fsAsync: {
      open: async () => { throw enoent },
      read: async () => new Uint8Array(0),
      close: async () => {}
    },
    getCwd: () => '/app'
  })
  const stream = fs.createReadStream('/app/nope.txt')
  assert.equal(stream.pending, true)
  const closePromise = new Promise((resolve) => stream.on('close', resolve))
  const err = await withTimeout(
    new Promise((resolve) => stream.on('error', resolve)))
  assert.equal(err.code, 'ENOENT')
  await withTimeout(closePromise)
  assert.equal(stream.pending, false)
})

test('fs.createReadStream: open イベントとデータが届く', async () => {
  let opened = false
  let reads = 0
  const fs = createNodeFs({
    fsSync: {},
    fsAsync: {
      open: async () => { opened = true; return 7 },
      read: async () => {
        if (!opened) throw new Error('read before open')
        reads++
        return reads === 1
          ? new TextEncoder().encode('data!') : new Uint8Array(0)
      },
      close: async () => {}
    },
    getCwd: () => '/app'
  })
  const stream = fs.createReadStream('/app/file.txt')
  const events = []
  stream.on('open', (fd) => events.push(`open:${fd}:${stream.pending}`))
  const chunks = []
  stream.on('data', (chunk) => chunks.push(String(chunk)))
  await withTimeout(new Promise((resolve) => stream.on('end', resolve)))
  assert.deepEqual(events, ['open:7:false'])
  assert.equal(chunks.join(''), 'data!')
})

// --- worker_threads ---

test('worker_threads: 起動失敗は error → exit(1)、threadId は子と一致', async () => {
  const specs = []
  const handles = []
  const spawnHost = (spec) => {
    specs.push(spec)
    const cbs = { message: [], stdout: [], stderr: [], exit: [], error: [] }
    const handle = {
      pid: 1000 + specs.length,
      cbs,
      onMessage: (cb) => cbs.message.push(cb),
      onStdout: (cb) => cbs.stdout.push(cb),
      onStderr: (cb) => cbs.stderr.push(cb),
      onExit: (cb) => cbs.exit.push(cb),
      onError: (cb) => cbs.error.push(cb),
      postMessage() {},
      writeStdin() {},
      closeStdin() {},
      kill() { for (const cb of cbs.exit) cb(137) }
    }
    handles.push(handle)
    return handle
  }
  const fsSync = {
    readFile(path) {
      if (path.endsWith('/ok.js')) return new TextEncoder().encode('// ok')
      const e = new Error(`ENOENT: ${path}`)
      e.code = 'ENOENT'
      throw e
    }
  }
  const wt = createWorkerThreads({
    spawnHost, fsSync, getCwd: () => '/app', getEnv: () => ({}),
    trackActive: () => () => {}, isMainThread: true
  })
  assert.equal(wt.threadId, 0)

  // ファイル不在: 同期 throw せず error → exit(1)
  const missing = new wt.Worker('missing.js')
  const missingEvents = []
  missing.on('error', (e) => missingEvents.push(`error:${e.code}`))
  const missingExit = await withTimeout(
    new Promise((resolve) => missing.on('exit', resolve)))
  assert.equal(missingExit, 1)
  assert.deepEqual(missingEvents, ['error:MODULE_NOT_FOUND'])

  // 正常起動: threadId が spec 経由で子へ渡り、子側の値と一致する
  const worker = new wt.Worker('ok.js', { workerData: { n: 1 } })
  assert.equal(specs.length, 1)
  assert.equal(specs[0].threadId, worker.threadId)
  assert.ok(worker.threadId > 0)
  const childWt = createWorkerThreads({
    spawnHost, fsSync, getCwd: () => '/app', getEnv: () => ({}),
    trackActive: () => () => {}, isMainThread: false,
    threadId: specs[0].threadId
  })
  assert.equal(childWt.threadId, worker.threadId)

  // 子の未捕捉例外: onError 経由で 'error' が届き、exit が続く
  const workerEvents = []
  worker.on('error', (e) => workerEvents.push(`error:${e.message}`))
  const exitPromise = new Promise((resolve) => {
    worker.on('exit', (code) => {
      workerEvents.push(`exit:${code}`)
      resolve(code)
    })
  })
  for (const cb of handles[0].cbs.error) {
    cb({ message: 'boom', name: 'Error', stack: 'Error: boom' })
  }
  for (const cb of handles[0].cbs.exit) cb(1)
  assert.equal(await withTimeout(exitPromise), 1)
  assert.deepEqual(workerEvents, ['error:boom', 'exit:1'])

  // threadId は Worker ごとに異なる
  const worker2 = new wt.Worker('ok.js')
  assert.notEqual(worker2.threadId, worker.threadId)
  assert.equal(await withTimeout(worker2.terminate()), 137)
})
