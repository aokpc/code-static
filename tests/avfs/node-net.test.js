// Node.js net / dgram（SAB localhost ソケット中核への接続）のテスト。
// 実 Worker 経由（ProcessManager + VfsDaemon + worker_threads シム）で、
// サーバ・クライアント別プロセスの TCP echo / UDP 送受信、同一プロセス内
// echo、書き込みキュー + drain、ECONNREFUSED / EADDRINUSE /
// EADDRNOTAVAIL、netClient 無し環境での明示エラーを確認する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { ProcessManager } from '../../src/avfs/process/manager.js'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import {
  createNodeRuntime, createWorkerThreads
} from '../../src/avfs/runtimes/node.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const workersBase = new URL('../../src/avfs/workers/', import.meta.url).href

// test/stdin-pipeline.test.js と同じハーネス（worker URL は相対解決）
async function makeManager() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  await vfs.mkdir(root, '/home')
  await vfs.mkdir(root, '/home/user')
  await vfs.mkdir(root, '/tmp')
  await vfs.mkdir(root, '/mnt')
  const daemon = new VfsDaemon(vfs)
  const detach = new Map()
  const daemonPort = {
    postMessage(msg) {
      if (msg.type === 'attach') {
        const detachers = []
        if (msg.sab != null) {
          detachers.push(daemon.attachSyncChannel(msg.sab, msg.grants))
        }
        if (msg.port != null) {
          detachers.push(daemon.attachPort(msg.port, msg.grants))
        }
        if (msg.sab != null) detach.set(msg.sab, detachers)
      } else if (msg.type === 'detach') {
        for (const fn of detach.get(msg.sab) ?? []) fn()
        detach.delete(msg.sab)
      }
    }
  }
  return new ProcessManager({
    daemonPort,
    workerUrls: { node: 'node.worker.js', wasi: 'wasi.worker.js' },
    warmPool: {},
    workerFactory: (url) => {
      const worker = new Worker(`
        import { parentPort } from 'node:worker_threads'
        globalThis.self = {
          addEventListener: (type, fn) =>
            parentPort.on('message', (data) => fn({ data })),
          postMessage: (msg) => parentPort.postMessage(msg)
        }
        await import('${workersBase}${url}')
      `, { eval: true, type: 'module' })
      // ProcessManager はブラウザ Worker 形（addEventListener/postMessage）を期待
      return {
        addEventListener: (type, fn) => {
          if (type === 'message') worker.on('message', (data) => fn({ data }))
          else if (type === 'error') worker.on('error', fn)
        },
        removeEventListener: () => {},
        postMessage: (msg, transfer) => worker.postMessage(msg, transfer),
        terminate: () => worker.terminate()
      }
    }
  })
}

async function spawnNode(manager, code, spec = {}) {
  let out = ''
  let err = ''
  const proc = await manager.spawn({
    runtime: 'node',
    cwd: '/home/user',
    code,
    onStdout: (d) => { out += d },
    onStderr: (d) => { err += d },
    ...spec
  })
  return { proc, out: () => out, err: () => err }
}

async function waitExit(guest, label, timeoutMs = 20000) {
  let timer
  try {
    const result = await Promise.race([
      guest.proc.exit,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(
          `${label} timeout\nstdout:\n${guest.out()}\nstderr:\n${guest.err()}`)),
        timeoutMs)
      })
    ])
    assert.equal(guest.err(), '', `${label} stderr`)
    assert.equal(result.code, 0,
      `${label} exit code\nstdout:\n${guest.out()}\nstderr:\n${guest.err()}`)
    return result
  } catch (e) {
    guest.proc.kill()
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function waitForOutput(guest, pattern, label, timeoutMs = 20000) {
  const start = Date.now()
  for (;;) {
    const match = guest.out().match(pattern)
    if (match) return match
    if (Date.now() - start > timeoutMs) {
      guest.proc.kill()
      throw new Error(
        `${label}: output ${pattern} not seen\n` +
        `stdout:\n${guest.out()}\nstderr:\n${guest.err()}`)
    }
    await sleep(20)
  }
}

test('TCP echo: サーバ・クライアント別プロセス（半閉鎖・アドレス確認）', async () => {
  const manager = await makeManager()
  const server = await spawnNode(manager, `
    const net = require('node:net')
    const server = net.createServer((sock) => {
      console.log('CONN ' + sock.remoteAddress + ':' + sock.remotePort +
        ' -> ' + sock.localPort)
      sock.on('data', (d) => sock.write(d))
      sock.on('end', () => server.close(() => console.log('SERVER_CLOSED')))
    })
    server.on('error', (e) => console.log('SERVER_ERROR ' + e.code))
    server.listen(0, '127.0.0.1', () => {
      console.log('PORT=' + server.address().port +
        ' listening=' + server.listening)
    })
  `)
  const [, portText] = await waitForOutput(server, /PORT=(\d+)/, 'tcp server')
  const port = Number(portText)
  const client = await spawnNode(manager, `
    const net = require('net')
    const sock = net.connect(${port}, '127.0.0.1', () => {
      console.log('CONNECTED local=' + sock.localPort +
        ' remote=' + sock.remoteAddress + ':' + sock.remotePort +
        ' readable=' + sock.readable + ' writable=' + sock.writable)
      sock.end('hello tcp')
    })
    sock.setEncoding('utf8')
    let received = ''
    sock.on('data', (d) => { received += d })
    sock.on('end', () => console.log('GOT:' + received))
    sock.on('close', () => console.log('CLIENT_CLOSED'))
    sock.on('error', (e) => console.log('CLIENT_ERROR ' + e.code))
  `)
  await waitExit(client, 'tcp client')
  await waitExit(server, 'tcp server')
  assert.match(client.out(), /CONNECTED local=\d+ remote=127\.0\.0\.1:\d+/)
  assert.ok(client.out().includes(`remote=127.0.0.1:${port}`), client.out())
  assert.ok(client.out().includes('GOT:hello tcp'), client.out())
  assert.ok(client.out().includes('CLIENT_CLOSED'), client.out())
  assert.match(server.out(), /CONN 127\.0\.0\.1:\d+ -> \d+/)
  assert.ok(server.out().includes('listening=true'), server.out())
  assert.ok(server.out().includes('SERVER_CLOSED'), server.out())
})

test('TCP echo: 同一プロセス内サーバ+クライアント（options形式・createConnection）', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const net = require('net')
    const server = net.createServer((sock) => {
      sock.setEncoding('utf8')
      sock.on('data', (d) => sock.write('echo:' + d))
      sock.on('end', () => server.close())
    })
    server.listen(0, () => {
      const port = server.address().port
      const sock = net.createConnection({ port, host: 'localhost' })
      sock.setEncoding('utf8')
      let received = ''
      sock.on('connect', () => sock.end('same process'))
      sock.on('data', (d) => { received += d })
      sock.on('end', () => console.log('SAME_OK ' + received))
      sock.on('error', (e) => console.log('SAME_ERROR ' + e.code))
    })
  `)
  await waitExit(guest, 'same-process tcp')
  assert.ok(guest.out().includes('SAME_OK echo:same process'), guest.out())
})

test('TCP: リング容量超の書き込みはキュー + drain で全量届く', async () => {
  const manager = await makeManager()
  const size = 256 * 1024
  const guest = await spawnNode(manager, `
    const net = require('net')
    const SIZE = ${size}
    const payload = Buffer.alloc(SIZE)
    let expectedSum = 0
    for (let i = 0; i < SIZE; i++) {
      payload[i] = i % 251
      expectedSum = (expectedSum + payload[i]) % 1000000007
    }
    const server = net.createServer((sock) => {
      sock.on('data', (d) => sock.write(d))
      sock.on('end', () => server.close())
    })
    server.listen(0, '127.0.0.1', () => {
      const sock = net.connect(server.address().port, '127.0.0.1')
      let received = 0
      let sum = 0
      let drains = 0
      let writeReturned = null
      sock.on('drain', () => { drains++ })
      sock.on('connect', () => { writeReturned = sock.write(payload) })
      sock.on('data', (d) => {
        received += d.length
        for (const b of d) sum = (sum + b) % 1000000007
        if (received === SIZE) sock.end()
      })
      sock.on('end', () => {
        console.log('LARGE received=' + received + ' sumOk=' +
          (sum === expectedSum) + ' writeReturned=' + writeReturned +
          ' drains=' + drains)
      })
      sock.on('error', (e) => console.log('LARGE_ERROR ' + e.code))
    })
  `)
  await waitExit(guest, 'large tcp')
  assert.ok(guest.out().includes(
    `LARGE received=${size} sumOk=true writeReturned=false drains=1`),
  guest.out())
})

test('UDP: 別プロセス送受信（自動bind・rinfo・返信）', async () => {
  const manager = await makeManager()
  const server = await spawnNode(manager, `
    const dgram = require('node:dgram')
    const sock = dgram.createSocket('udp4')
    sock.on('error', (e) => console.log('UDP_SERVER_ERROR ' + e.code))
    sock.on('message', (msg, rinfo) => {
      console.log('MSG ' + msg.toString() + ' from ' +
        rinfo.address + ':' + rinfo.port + ' size=' + rinfo.size)
      sock.send('pong:' + msg.toString(), rinfo.port, rinfo.address, (err) => {
        console.log('REPLIED err=' + err)
        sock.close(() => console.log('UDP_SERVER_CLOSED'))
      })
    })
    sock.bind(0, '127.0.0.1', () => {
      console.log('PORT=' + sock.address().port)
    })
  `)
  const [, portText] = await waitForOutput(server, /PORT=(\d+)/, 'udp server')
  const client = await spawnNode(manager, `
    const dgram = require('dgram')
    const sock = dgram.createSocket('udp4', (msg, rinfo) => {
      console.log('GOT ' + msg.toString() + ' from ' +
        rinfo.address + ':' + rinfo.port)
      sock.close(() => console.log('UDP_CLIENT_CLOSED'))
    })
    sock.on('error', (e) => console.log('UDP_CLIENT_ERROR ' + e.code))
    sock.send('ping udp', ${Number(portText)}, '127.0.0.1', (err) => {
      console.log('SENT err=' + err + ' local=' + sock.address().port)
    })
  `)
  await waitExit(client, 'udp client')
  await waitExit(server, 'udp server')
  assert.match(server.out(), /MSG ping udp from 127\.0\.0\.1:\d+ size=8/)
  assert.ok(server.out().includes('REPLIED err=null'), server.out())
  assert.ok(server.out().includes('UDP_SERVER_CLOSED'), server.out())
  assert.ok(client.out().includes('GOT pong:ping udp'), client.out())
  assert.match(client.out(), /SENT err=null local=\d+/)
  assert.ok(client.out().includes('UDP_CLIENT_CLOSED'), client.out())
})

test('エラー: ECONNREFUSED / EADDRINUSE / EADDRNOTAVAIL は error イベント', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const net = require('net')
    const dgram = require('dgram')
    ;(async () => {
      // 待ち受けの無いポートへの connect
      const refused = await new Promise((resolve) => {
        const sock = net.connect(54321, '127.0.0.1',
          () => resolve('CONNECTED?!'))
        sock.on('error', (e) => resolve(e.code))
      })
      console.log('REFUSED=' + refused)
      // localhost 以外は中核が拒否する
      const notAvail = await new Promise((resolve) => {
        const sock = net.connect(54321, '192.0.2.1',
          () => resolve('CONNECTED?!'))
        sock.on('error', (e) => resolve(e.code))
      })
      console.log('NOTAVAIL=' + notAvail)
      // TCP listen のポート競合
      const server1 = net.createServer()
      await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve))
      const tcpInUse = await new Promise((resolve) => {
        const server2 = net.createServer()
        server2.on('error', (e) => resolve(e.code))
        server2.listen(server1.address().port, '127.0.0.1',
          () => resolve('LISTENED?!'))
      })
      console.log('TCP_INUSE=' + tcpInUse)
      await new Promise((resolve) => server1.close(resolve))
      // UDP bind のポート競合
      const udp1 = dgram.createSocket('udp4')
      await new Promise((resolve) => udp1.bind(0, '127.0.0.1', resolve))
      const udpInUse = await new Promise((resolve) => {
        const udp2 = dgram.createSocket('udp4')
        udp2.on('error', (e) => resolve(e.code))
        udp2.bind(udp1.address().port, '127.0.0.1',
          () => resolve('BOUND?!'))
      })
      console.log('UDP_INUSE=' + udpInUse)
      udp1.close()
      console.log('ERRORS_DONE')
    })().catch((e) => console.log('UNEXPECTED ' + (e.stack ?? e)))
  `)
  await waitExit(guest, 'net errors')
  assert.ok(guest.out().includes('REFUSED=ECONNREFUSED'), guest.out())
  assert.ok(guest.out().includes('NOTAVAIL=EADDRNOTAVAIL'), guest.out())
  assert.ok(guest.out().includes('TCP_INUSE=EADDRINUSE'), guest.out())
  assert.ok(guest.out().includes('UDP_INUSE=EADDRINUSE'), guest.out())
  assert.ok(guest.out().includes('ERRORS_DONE'), guest.out())
})

test('追加API: allowHalfOpen・接続前write・dgram offset/length/EMSGSIZE・unref', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const net = require('net')
    const dgram = require('dgram')
    ;(async () => {
      // allowHalfOpen: クライアントの FIN 後もサーバが応答できる
      const server = net.createServer({ allowHalfOpen: true }, (sock) => {
        let received = ''
        sock.setEncoding('utf8')
        sock.on('data', (d) => { received += d })
        sock.on('end', () => sock.end('reply-to:' + received))
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const reply = await new Promise((resolve, reject) => {
        const sock = new net.Socket()
        sock.setEncoding('utf8')
        let received = ''
        sock.on('data', (d) => { received += d })
        sock.on('end', () => resolve(received))
        sock.on('error', reject)
        // connect 前の write / end はキューされ、接続後に流れる
        sock.write('pre-connect ')
        sock.end('data')
        sock.connect(server.address().port, '127.0.0.1')
      })
      console.log('HALFOPEN ' + reply)
      await new Promise((resolve) => server.close(resolve))

      // dgram: offset/length 形式と EMSGSIZE のコールバックエラー
      const udpServer = dgram.createSocket('udp4')
      await new Promise((resolve) => udpServer.bind(0, '127.0.0.1', resolve))
      const udpClient = dgram.createSocket('udp4')
      const got = new Promise((resolve) => {
        udpServer.once('message', (msg) => resolve(msg.toString()))
      })
      udpClient.send(Buffer.from('xxHELLOyy'), 2, 5,
        udpServer.address().port, '127.0.0.1')
      console.log('UDP_OFFSET ' + await got)
      const tooBig = await new Promise((resolve) => {
        udpClient.send(Buffer.alloc(70000), udpServer.address().port,
          '127.0.0.1', (err) => resolve(err?.code))
      })
      console.log('UDP_TOO_BIG=' + tooBig)
      udpClient.close()
      udpServer.close()
      console.log('EXTRA_DONE')
    })().catch((e) => console.log('UNEXPECTED ' + (e.stack ?? e)))
  `)
  await waitExit(guest, 'extra api')
  assert.ok(guest.out().includes('HALFOPEN reply-to:pre-connect data'),
    guest.out())
  assert.ok(guest.out().includes('UDP_OFFSET HELLO'), guest.out())
  assert.ok(guest.out().includes('UDP_TOO_BIG=EMSGSIZE'), guest.out())
  assert.ok(guest.out().includes('EXTRA_DONE'), guest.out())

  // unref したサーバはプロセスを延命しない
  const unrefGuest = await spawnNode(manager, `
    const net = require('net')
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      console.log('UNREF_LISTENING ' + server.address().port)
      server.unref()
    })
  `)
  await waitExit(unrefGuest, 'unref server')
  assert.match(unrefGuest.out(), /UNREF_LISTENING \d+/)
})

test('netClient 無し（net:false）では実 net/dgram が使えない', async () => {
  // code-static では http 疑似サーバと net 疑似モジュール（createServer
  // 等は明示エラー）が常時登録される。netClient 無しでは実ソケット
  // 経路にならず、dgram は明示エラーになる。
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    try {
      require('net').createServer()
      console.log('net=LOADED?!')
    } catch (e) {
      console.log('net=' + e.code)
    }
    try {
      require('node:dgram')
      console.log('node:dgram=LOADED?!')
    } catch (e) {
      console.log('node:dgram=' + e.code)
    }
  `, { net: false })
  await waitExit(guest, 'no netClient')
  assert.ok(guest.out().includes('net=ERR_NOT_SUPPORTED'), guest.out())
  assert.ok(guest.out().includes('node:dgram=ERR_NOT_SUPPORTED'), guest.out())
})

test('createNodeRuntime: netClient 無しでは dgram が無く net は疑似のみ', async () => {
  const runtime = createNodeRuntime({
    fsSync: {}, fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: () => {} }, stderr: { write: () => {} }
  })
  assert.equal(runtime.builtins.dgram, undefined)
  assert.throws(() => runtime.builtins.net.createServer(),
    (e) => e.code === 'ERR_NOT_SUPPORTED')
  await assert.rejects(runtime.run("require('dgram')", '/app/main.js'),
    (e) => e.code === 'ERR_NOT_SUPPORTED')
})

test('dgram connect: 宛先省略 send・remoteAddress・disconnect', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const dgram = require('node:dgram')
    ;(async () => {
      const server = dgram.createSocket('udp4')
      server.on('message', (msg, rinfo) =>
        server.send(Buffer.from('pong:' + msg), rinfo.port, rinfo.address))
      await new Promise((resolve) => server.bind(0, '127.0.0.1', resolve))
      const client = dgram.createSocket('udp4')
      const reply = new Promise((resolve) =>
        client.once('message', (msg) => resolve(msg.toString())))
      await new Promise((resolve) =>
        client.connect(server.address().port, '127.0.0.1', resolve))
      console.log('REMOTE ' + JSON.stringify(client.remoteAddress()))
      client.send(Buffer.from('ping'))
      console.log('REPLY ' + await reply)
      client.disconnect()
      try {
        client.remoteAddress()
        console.log('REMOTE_AFTER_DISCONNECT ?!')
      } catch (e) {
        console.log('REMOTE_AFTER_DISCONNECT=' + e.code)
      }
      client.close()
      server.close()
      console.log('DGRAM_CONNECT_DONE')
    })().catch((e) => console.log('UNEXPECTED ' + (e.stack ?? e)))
  `)
  await waitExit(guest, 'dgram connect')
  assert.ok(guest.out().includes('REPLY pong:ping'), guest.out())
  assert.ok(guest.out().includes(
    'REMOTE_AFTER_DISCONNECT=ERR_SOCKET_DGRAM_NOT_CONNECTED'), guest.out())
  assert.ok(guest.out().includes('DGRAM_CONNECT_DONE'), guest.out())
})

test('worker_threads MessageChannel: 同期受信と Worker への transfer', async () => {
  let handleMessage = null
  const wt = createWorkerThreads({
    spawnHost: (spec) => ({
      pid: 4242,
      onMessage: () => {},
      onStdout: () => {},
      onStderr: () => {},
      onExit: () => {},
      postMessage: (data, transfer) => { handleMessage = { data, transfer } },
      kill: () => {}
    }),
    fsSync: { readFile: () => new TextEncoder().encode('') },
    getCwd: () => '/home/user',
    getEnv: () => ({}),
    trackActive: () => () => {},
    isMainThread: true,
    parentPort: null,
    workerData: null
  })
  // receiveMessageOnPort の同期受信（公式 example 形）
  const { port1, port2 } = new wt.MessageChannel()
  port1.postMessage({ hello: 'world' })
  assert.deepEqual(wt.receiveMessageOnPort(port2),
    { message: { hello: 'world' } })
  assert.equal(wt.receiveMessageOnPort(port2), undefined)
  // 'message' リスナーへの非同期配送
  const delivered = new Promise((resolve) => port2.once('message', resolve))
  port1.postMessage('async-hi')
  assert.equal(await delivered, 'async-hi')
  port1.close()
  port2.close()

  // Worker への MessagePort transfer: 子側の実ポートから返信できる
  const worker = new wt.Worker('/home/user/w.js')
  const sub = new wt.MessageChannel()
  const reply = new Promise((resolve) => sub.port2.once('message', resolve))
  worker.postMessage({ hereIsYourPort: sub.port1 }, [sub.port1])
  assert.ok(handleMessage.transfer.length === 1)
  const childPort = handleMessage.data.hereIsYourPort
  assert.equal(typeof childPort.postMessage, 'function')
  childPort.postMessage('the worker is sending this')
  assert.equal(await reply, 'the worker is sending this')
  sub.port2.postMessage('back to worker')
  const back = await new Promise((resolve) => {
    childPort.addEventListener('message', (e) => resolve(e.data))
    childPort.start?.()
  })
  assert.equal(back, 'back to worker')
  sub.port2.close()
})

test('zlib createGzip pipe: 圧縮完了までプロセスが延命する', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const fs = require('node:fs')
    const zlib = require('node:zlib')
    fs.writeFileSync('gzip-in.txt', 'gzip-me '.repeat(100))
    const ws = fs.createWriteStream('gzip-out.txt.gz')
    fs.createReadStream('gzip-in.txt').pipe(zlib.createGzip()).pipe(ws)
    ws.on('finish', () => {
      zlib.gunzip(fs.readFileSync('gzip-out.txt.gz'), (err, out) => {
        console.log('GZIP_ROUNDTRIP ' + (err ? err.message : out.length))
        console.log('GZIP_DONE')
      })
    })
  `)
  // zlib シム警告が stderr に出るため waitExit の stderr 空判定は使わない
  const result = await guest.proc.exit
  assert.equal(result.code, 0, guest.out() + guest.err())
  assert.ok(guest.out().includes('GZIP_ROUNDTRIP 800'), guest.out())
  assert.ok(guest.out().includes('GZIP_DONE'), guest.out())
})

test('child_process spawn stdin: 即時 end でもデータが失われない', async () => {
  const manager = await makeManager()
  const guest = await spawnNode(manager, `
    const { spawn } = require('node:child_process')
    const child = spawn('node', ['-e',
      'let d="";process.stdin.on("data",c=>d+=c);' +
      'process.stdin.on("end",()=>console.log("words " + ' +
      'd.trim().split(/\\\\s+/).length + " [" + d + "]"))'])
    let out = ''
    child.stdout.on('data', (c) => { out += c })
    child.on('close', (code) =>
      console.log('CP_STDIN code=' + code + ' ' + out.trim()))
    child.stdin.end('one two three four')
  `)
  const result = await guest.proc.exit
  assert.equal(result.code, 0, guest.out() + guest.err())
  assert.ok(guest.out().includes('words 4 [one two three four]'),
    guest.out() + guest.err())
})
