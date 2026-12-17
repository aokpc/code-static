// SAB localhost TCP/UDP 中核（src/net/sockets.js）のテスト。
// ゲストは worker_threads の Worker（Atomics.wait 可）で NetClient を
// 使い、ホスト側 SocketRegistry が中継する。プロセス間 echo、
// listen/accept、切断・半閉鎖、満杯時挙動、UDP 境界・ドロップを実測。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import {
  createNetChannel, DatagramRing, serveNetChannel, SocketRegistry
} from '../../src/avfs/net/sockets.js'

const socketsUrl = new URL('../../src/avfs/net/sockets.js', import.meta.url).href

// ゲスト Worker を起動し、結果メッセージを待つ。
// code は (client) => result の関数文字列。結果は postMessage される。
function runGuest(registry, pid, code, { tcpCapacity, udpCapacity } = {}) {
  const channel = createNetChannel({ tcpCapacity, udpCapacity })
  const stop = serveNetChannel(registry, pid, channel)
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    ;(async () => {
      const { NetClient } = await import(workerData.socketsUrl)
      const client = new NetClient({
        sab: workerData.sab, slots: workerData.slots
      })
      try {
        const fn = eval(workerData.code)
        const result = await fn(client, parentPort)
        parentPort.postMessage({ ok: true, result })
      } catch (e) {
        parentPort.postMessage({
          ok: false, code: e?.code ?? null, message: String(e?.stack ?? e)
        })
      }
    })()
  `, {
    eval: true,
    workerData: {
      socketsUrl, sab: channel.sab, slots: channel.slots, code
    }
  })
  const messages = []
  const waiters = []
  worker.on('message', (msg) => {
    const resolve = waiters.shift()
    if (resolve) resolve(msg)
    else messages.push(msg)
  })
  const nextMessage = () => messages.length > 0
    ? Promise.resolve(messages.shift())
    : new Promise((r) => waiters.push(r))
  return {
    worker,
    channel,
    nextMessage,
    async finish() {
      const msg = await nextMessage()
      stop()
      registry.releaseProcess(pid)
      await worker.terminate()
      if (!msg.ok) {
        const e = new Error(msg.message)
        e.code = msg.code
        throw e
      }
      return msg.result
    },
    async kill() {
      stop()
      registry.releaseProcess(pid)
      await worker.terminate()
    }
  }
}

test('TCP: プロセス間 echo と半閉鎖', async () => {
  const registry = new SocketRegistry()
  const server = runGuest(registry, 1, `(client, port) => {
    const listener = client.tcpSocket()
    listener.listen(0)
    port.postMessage({ listening: listener.localPort })
    const conn = listener.accept()
    const chunks = []
    for (;;) {
      const data = conn.read(65536)
      if (data.length === 0) break
      chunks.push(new TextDecoder().decode(data))
      conn.write(data)
    }
    conn.close()
    listener.close()
    return { received: chunks.join(''), remotePort: conn.remotePort }
  }`)
  const { listening } = await server.nextMessage()
  const clientGuest = runGuest(registry, 2, `(client) => {
    const sock = client.tcpSocket()
    sock.connect(${listening}, '127.0.0.1')
    sock.write('hello ')
    sock.write('tcp')
    sock.shutdownWrite()
    let received = ''
    for (;;) {
      const data = sock.read(65536)
      if (data.length === 0) break
      received += new TextDecoder().decode(data)
    }
    const localPort = sock.localPort
    sock.close()
    return { received, localPort }
  }`)
  const clientResult = await clientGuest.finish()
  const serverResult = await server.finish()
  assert.equal(clientResult.received, 'hello tcp')
  assert.equal(serverResult.received, 'hello tcp')
  assert.equal(serverResult.remotePort, clientResult.localPort)
})

test('TCP: ECONNREFUSED / EADDRINUSE / 非 localhost 拒否', async () => {
  const registry = new SocketRegistry()
  const guest = runGuest(registry, 1, `(client) => {
    const out = {}
    const a = client.tcpSocket()
    try { a.connect(59999, '127.0.0.1') } catch (e) { out.refused = e.code }
    a.close()
    const b = client.tcpSocket()
    try { b.connect(80, '192.168.1.1') } catch (e) { out.notLocal = e.code }
    b.close()
    const listener = client.tcpSocket()
    listener.listen(0)
    const dup = client.tcpSocket()
    try { dup.listen(listener.localPort) } catch (e) { out.inUse = e.code }
    dup.close()
    listener.close()
    return out
  }`)
  const result = await guest.finish()
  assert.deepEqual(result, {
    refused: 'ECONNREFUSED',
    notLocal: 'EADDRNOTAVAIL',
    inUse: 'EADDRINUSE'
  })
})

test('TCP: リング満杯で writeAvailable が止まり、読むと進む', async () => {
  const registry = new SocketRegistry()
  // 小さいリングで満杯を作る
  const server = runGuest(registry, 1, `(client, port) => {
    const listener = client.tcpSocket()
    listener.listen(0)
    port.postMessage({ listening: listener.localPort })
    const conn = listener.accept()
    // まず読まずに待つ（クライアント側で満杯を観測させる）
    const deadline = Date.now() + 300
    while (Date.now() < deadline) {}
    let total = 0
    for (;;) {
      const data = conn.read(65536)
      if (data.length === 0) break
      total += data.length
    }
    conn.close()
    listener.close()
    return { total }
  }`, { tcpCapacity: 4096 })
  const { listening } = await server.nextMessage()
  const clientGuest = runGuest(registry, 2, `(client) => {
    const sock = client.tcpSocket()
    sock.connect(${listening})
    const payload = new Uint8Array(4096).fill(65)
    let sent = 0
    let sawFull = false
    const deadline = Date.now() + 5000
    while (sent < 65536 && Date.now() < deadline) {
      const written = sock.writeAvailable(payload.subarray(0, 4096))
      if (written === 0) {
        sawFull = true
        // 少し待って再試行（サーバが読み始める）
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        continue
      }
      sent += written
    }
    sock.close()
    return { sent, sawFull }
  }`, { tcpCapacity: 4096 })
  const clientResult = await clientGuest.finish()
  const serverResult = await server.finish()
  assert.equal(clientResult.sawFull, true)
  assert.equal(clientResult.sent, 65536)
  assert.equal(serverResult.total, 65536)
})

test('UDP: 境界保持・順序固定・宛先不在ドロップ', async () => {
  const registry = new SocketRegistry()
  const receiver = runGuest(registry, 1, `(client, port) => {
    const sock = client.udpSocket()
    sock.bind(0)
    port.postMessage({ bound: sock.localPort })
    const got = []
    for (let i = 0; i < 3; i++) {
      const dg = sock.recv(65536)
      got.push({
        text: new TextDecoder().decode(dg.data),
        port: dg.port, address: dg.address
      })
    }
    sock.close()
    return got
  }`)
  const { bound } = await receiver.nextMessage()
  const sender = runGuest(registry, 2, `(client) => {
    const sock = client.udpSocket()
    sock.send('one', ${bound})
    sock.send('two-two', ${bound}, 'localhost')
    sock.send('three', ${bound})
    sock.send('nowhere', 59998) // 宛先不在はドロップ
    const localPort = sock.localPort
    sock.close()
    return { localPort }
  }`)
  const senderResult = await sender.finish()
  const got = await receiver.finish()
  assert.deepEqual(got.map((g) => g.text), ['one', 'two-two', 'three'])
  assert.ok(got.every((g) => g.port === senderResult.localPort))
  assert.ok(got.every((g) => g.address === '127.0.0.1'))
  assert.equal(registry.stats.udpDropped, 1)
})

test('UDP: 送信リング満杯で drop / error を選択できる', async () => {
  // DatagramRing 単体で満杯挙動を測る（ホスト側でも使える）
  const { createStdinChannel } = await import('../../src/avfs/vfs/protocol.js')
  const ring = new DatagramRing(createStdinChannel(1024))
  const payload = new Uint8Array(500).fill(66)
  assert.equal(ring.trySend(payload, 1000, 2000), true)
  assert.equal(ring.trySend(payload, 1000, 2000), true)
  assert.equal(ring.trySend(payload, 1000, 2000), false) // 満杯
  const dg = ring.tryReceive()
  assert.equal(dg.data.length, 500)
  assert.equal(dg.srcPort, 1000)
  assert.equal(ring.trySend(payload, 1000, 2000), true)
  assert.throws(
    () => ring.trySend(new Uint8Array(70000), 1, 2),
    (e) => e.code === 'EMSGSIZE')
})

test('TCP: 相手プロセス終了で EOF', async () => {
  const registry = new SocketRegistry()
  const server = runGuest(registry, 1, `(client, port) => {
    const listener = client.tcpSocket()
    listener.listen(0)
    port.postMessage({ listening: listener.localPort })
    const conn = listener.accept()
    conn.write('bye')
    // close せずに終了する（manager の releaseProcess 相当を
    // テスト側で呼ぶ）
    return { done: true }
  }`)
  const { listening } = await server.nextMessage()
  const clientGuest = runGuest(registry, 2, `(client) => {
    const sock = client.tcpSocket()
    sock.connect(${listening})
    let received = ''
    for (;;) {
      const data = sock.read(65536)
      if (data.length === 0) break
      received += new TextDecoder().decode(data)
    }
    sock.close()
    return { received }
  }`)
  await server.nextMessage() // done
  registry.releaseProcess(1)
  const result = await clientGuest.finish()
  assert.equal(result.received, 'bye')
  await server.kill()
})
