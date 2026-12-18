// Python serial シム（pyserial 互換、WebSerial / arduinosim://
// 中継）の検証。ホスト側チャネル（src/avfs/serial/web-serial.js）
// を偽 SerialPort / 偽エミュレータ端点で動かし、SAB 同期 RPC +
// rx リングの往復を実測する。Python 側シムはホスト CPython +
// 偽ブリッジで API 意味論を確認する（python.worker.js は Vite
// 前提のためブラウザ QA が本線）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createSerialChannel } from '../../src/avfs/serial/web-serial.js'
import { Worker } from 'node:worker_threads'

function fakePort() {
  let controller
  const written = []
  const signals = []
  const port = {
    readable: new ReadableStream({
      start(c) { controller = c }
    }),
    writable: new WritableStream({
      write(chunk) { written.push(new Uint8Array(chunk)) }
    }),
    openedWith: null,
    closed: false,
    async open(options) {
      this.openedWith = options
      // 実 SerialPort は再 open で新しいストリームになる
      this.readable = new ReadableStream({
        start(c) { controller = c }
      })
      this.writable = new WritableStream({
        write(chunk) { written.push(new Uint8Array(chunk)) }
      })
    },
    async close() { this.closed = true },
    async setSignals(s) { signals.push(s) },
    async getSignals() {
      return {
        clearToSend: true, dataSetReady: false,
        ringIndicator: false, dataCarrierDetect: true
      }
    },
    getInfo() { return { usbVendorId: 0x2341, usbProductId: 0x0043 } },
    emit(bytes) { controller.enqueue(new Uint8Array(bytes)) },
    written,
    signals
  }
  return port
}

// syncCall は Atomics.wait でブロックするためゲスト役は Worker で動かす
const protocolUrl = new URL(
  '../../src/avfs/vfs/protocol.js', import.meta.url).href
function makeGuest(channel) {
  const worker = new Worker(`
    import { parentPort, workerData } from 'node:worker_threads'
    import { StdinReader, syncCall } from ${JSON.stringify(protocolUrl)}
    const reader = new StdinReader(workerData.rxSab)
    parentPort.on('message', (msg) => {
      if (msg.op === 'readAvailable') {
        parentPort.postMessage({
          id: msg.id, data: [...reader.readAvailable(msg.length)]
        })
        return
      }
      if (msg.op === 'available') {
        parentPort.postMessage({ id: msg.id, data: reader.available })
        return
      }
      const binary = msg.binary == null
        ? null : new Uint8Array(msg.binary)
      const res = syncCall(workerData.sab, msg.request, binary)
      parentPort.postMessage({ id: msg.id, json: res.json })
    })
  `, {
    eval: true,
    type: 'module',
    workerData: { sab: channel.sab, rxSab: channel.rxSab }
  })
  let nextId = 1
  const pending = new Map()
  worker.on('message', (msg) => {
    pending.get(msg.id)?.(msg)
    pending.delete(msg.id)
  })
  const send = (msg) => new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    worker.postMessage({ ...msg, id })
  })
  return {
    call: async (op, payload = {}, binary = null) =>
      (await send({
        request: { op, ...payload },
        binary: binary == null ? null : [...binary]
      })).json,
    readAvailable: async (length) =>
      (await send({ op: 'readAvailable', length })).data,
    available: async () => (await send({ op: 'available' })).data,
    terminate: () => worker.terminate()
  }
}

test('serial channel: list/open/write/rx/signals/close', async () => {
  const port = fakePort()
  const serialApi = {
    getPorts: async () => [port],
    requestPort: async () => port
  }
  const channel = createSerialChannel({ serialApi })
  const guest = makeGuest(channel)
  try {
    const list = await guest.call('list')
    assert.equal(list.ok, true)
    assert.equal(list.ports[0].device, 'webserial:0')
    assert.equal(list.ports[0].vid, 0x2341)

    const opened = await guest.call('open', {
      port: 'webserial:0', baudRate: 115200, dataBits: 8,
      stopBits: 1, parity: 'none', flowControl: 'none'
    })
    assert.equal(opened.ok, true)
    assert.equal(port.openedWith.baudRate, 115200)

    port.emit([104, 105, 10])
    // ポンプは非同期。リングへ入るまで待つ
    for (let i = 0; i < 100 && await guest.available() < 3; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.deepEqual(await guest.readAvailable(3), [104, 105, 10])

    const written = await guest.call('write', {},
      new TextEncoder().encode('hello'))
    assert.equal(written.ok, true)
    assert.equal(written.written, 5)
    assert.equal(new TextDecoder().decode(port.written[0]), 'hello')

    const sig = await guest.call('setSignals', { dataTerminalReady: false })
    assert.equal(sig.ok, true)
    assert.deepEqual(port.signals[0], { dataTerminalReady: false })

    const got = await guest.call('getSignals')
    assert.equal(got.signals.cts, true)
    assert.equal(got.signals.cd, true)

    const closed = await guest.call('close')
    assert.equal(closed.ok, true)
    assert.equal(port.closed, true)

    // 再 open で rx リングがリセットされ再利用できる
    const reopened = await guest.call('open', {
      port: '/dev/ttyUSB0', baudRate: 9600
    })
    assert.equal(reopened.ok, true)
    port.emit([65])
    for (let i = 0; i < 100 && await guest.available() < 1; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.deepEqual(await guest.readAvailable(1), [65])
    await guest.call('close')
  } finally {
    await guest.terminate()
    channel.dispose()
  }
})

test('serial channel: unsupported browser', async () => {
  const channel = createSerialChannel({ serialApi: null })
  const guest = makeGuest(channel)
  try {
    assert.deepEqual((await guest.call('list')).ports, [])
    const opened = await guest.call('open', { port: 'webserial', baudRate: 9600 })
    assert.equal(opened.ok, false)
    assert.match(opened.error, /not supported/)
  } finally {
    await guest.terminate()
    channel.dispose()
  }
})

function fakeSim() {
  const dataListeners = new Set()
  const closeListeners = new Set()
  return {
    ready: false,
    written: [],
    isReady() { return this.ready },
    write(data) {
      if (!this.ready) return false
      this.written.push(new Uint8Array(data))
      return true
    },
    subscribe(onData) {
      dataListeners.add(onData)
      return () => dataListeners.delete(onData)
    },
    subscribeClose(onClose) {
      closeListeners.add(onClose)
      return () => closeListeners.delete(onClose)
    },
    emit(bytes) {
      for (const listener of dataListeners) {
        listener(new Uint8Array(bytes))
      }
    },
    stop() {
      this.ready = false
      for (const listener of closeListeners) listener()
    },
    get listenerCount() { return dataListeners.size }
  }
}

test('serial channel: arduinosim:// open/write/rx/close', async () => {
  const sim = fakeSim()
  // WebSerial 非対応ブラウザでも arduinosim:// は使える
  const channel = createSerialChannel({
    serialApi: null,
    arduinoSim: () => sim
  })
  const guest = makeGuest(channel)
  try {
    // エミュレータ未起動: list に出ず、open はエラー
    assert.deepEqual((await guest.call('list')).ports, [])
    const notReady = await guest.call('open', {
      port: 'arduinosim://', backend: 'arduinosim', baudRate: 9600
    })
    assert.equal(notReady.ok, false)
    assert.match(notReady.error, /emulator is not running/)

    sim.ready = true
    const list = await guest.call('list')
    assert.equal(list.ports[0].device, 'arduinosim://')

    const opened = await guest.call('open', {
      port: 'arduinosim://', backend: 'arduinosim', baudRate: 9600
    })
    assert.equal(opened.ok, true)

    // Python -> スケッチ Serial 入力
    const written = await guest.call('write', {},
      new TextEncoder().encode('ping\n'))
    assert.equal(written.ok, true)
    assert.equal(written.written, 5)
    assert.equal(new TextDecoder().decode(sim.written[0]), 'ping\n')

    // スケッチ Serial 出力 -> Python
    sim.emit([112, 111, 110, 103, 10])
    for (let i = 0; i < 100 && await guest.available() < 5; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.deepEqual(await guest.readAvailable(5),
      [112, 111, 110, 103, 10])

    // 設定変更・信号線は受け付けて無視、getSignals は固定値
    assert.equal((await guest.call('reconfigure',
      { baudRate: 115200 })).ok, true)
    assert.equal((await guest.call('setSignals',
      { dataTerminalReady: false })).ok, true)
    const got = await guest.call('getSignals')
    assert.equal(got.signals.cts, true)
    assert.equal(got.signals.ri, false)
    assert.equal((await guest.call('flush')).ok, true)

    // 実ポートとの排他（同時には開けない）
    const second = await guest.call('open', {
      port: 'arduinosim://', backend: 'arduinosim', baudRate: 9600
    })
    assert.equal(second.ok, false)
    assert.match(second.error, /already open/)

    const closed = await guest.call('close')
    assert.equal(closed.ok, true)
    assert.equal(sim.listenerCount, 0)

    // 再 open 後、実行中にエミュレータが終了したら write はエラー
    assert.equal((await guest.call('open', {
      port: 'arduinosim://', backend: 'arduinosim', baudRate: 9600
    })).ok, true)
    sim.stop()
    const afterStop = await guest.call('write', {},
      new TextEncoder().encode('x'))
    assert.equal(afterStop.ok, false)
    assert.match(afterStop.error, /not open/)
    await guest.call('close')
  } finally {
    await guest.terminate()
    channel.dispose()
  }
})

test('python serial shim API (host CPython + fake bridge)', () => {
  const shimDir = fileURLToPath(
    new URL('../../src/avfs/display/python-shim/', import.meta.url))
  const code = `
import builtins, json, sys
sys.path.insert(0, ${JSON.stringify(shimDir)})

class FakeBridge:
    def __init__(self):
        self.rx = bytearray(b"pong\\n")
        self.tx = []
        self.opened = None
    def call(self, op, payload, data):
        req = json.loads(payload)
        if op == "open":
            self.opened = req
            return (json.dumps({"ok": True}), b"")
        if op == "write":
            self.tx.append(bytes(data))
            return (json.dumps({"ok": True, "written": len(data)}), b"")
        if op == "list":
            return (json.dumps({"ok": True, "ports": [
                {"device": "webserial:0", "description": "WebSerial port",
                 "hwid": "USB VID:PID=2341:0043", "vid": 0x2341,
                 "pid": 0x43}]}), b"")
        if op == "getSignals":
            return (json.dumps({"ok": True, "signals": {"cts": True}}), b"")
        return (json.dumps({"ok": True}), b"")
    def readAvailable(self, n):
        data = bytes(self.rx[:n]); del self.rx[:n]; return data
    def available(self):
        return len(self.rx)
    def discardRx(self):
        self.rx.clear()
    def waitMs(self, ms):
        import time; time.sleep(ms / 1000)

bridge = FakeBridge()
builtins.__avfs_serial_bridge__ = bridge

import serial
from serial.tools import list_ports
ports = list_ports.comports()
assert ports[0].device == "webserial:0", ports
assert ports[0].vid == 0x2341

ser = serial.Serial("webserial:0", 115200, timeout=1)
assert ser.is_open
assert bridge.opened["baudRate"] == 115200, bridge.opened
assert ser.write(b"ping") == 4
assert bridge.tx == [b"ping"]
assert ser.readline() == b"pong\\n"
assert ser.in_waiting == 0
assert ser.read(1) == b""  # timeout
assert ser.cts is True
ser.dtr = False
ser.close()
assert not ser.is_open

loop = serial.serial_for_url("loop://", timeout=1)
loop.write(b"hello")
assert loop.read(5) == b"hello"
loop.close()

sim = serial.serial_for_url("arduinosim://", 9600, timeout=1)
assert isinstance(sim, serial.ArduinoSimSerial)
assert bridge.opened["backend"] == "arduinosim", bridge.opened
assert bridge.opened["port"] == "arduinosim://", bridge.opened
sim.write(b"ping")
assert bridge.tx[-1] == b"ping"
sim.close()
print("serial-shim-ok")
`
  const out = execFileSync('python3', ['-c', code], { encoding: 'utf8' })
  assert.match(out, /serial-shim-ok/)
})
