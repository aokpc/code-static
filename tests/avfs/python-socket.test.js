// Python socket シム（src/display/python-shim/socket.py）の実 Pyodide 検証。
// Node worker_threads 上で実 python.worker.js を 2 つ動かし、ホスト側
// SocketRegistry（src/net/sockets.js）を共有してプロセス間 TCP echo /
// UDP 送受信 / ECONNREFUSED 等を実測する。同一プロセス内 threading
// 併用（accept/recv ブロッキング中に他スレッドが進む）も測る。
// Pyodide ローカル資産が無い環境では skip する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSyncChannel } from '../../src/avfs/vfs/protocol.js'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import {
  createNetChannel, serveNetChannel, SocketRegistry
} from '../../src/avfs/net/sockets.js'

const PYODIDE_DIR = new URL(
  '../../code-static-qa-assets/pyodide/', import.meta.url)
const hasPyodide = existsSync(new URL('pyodide.mjs', PYODIDE_DIR))
// code-static の python.worker.js は Vite 前提（.ts / ?raw import）の
// ため Node ハーネスでは起動できない。Python socket はブラウザ QA で
// 確認する（DESIGN.md 参照）。
const skipReason = 'python worker requires Vite (.ts/?raw imports); browser QA'

const TCP_SERVER_CODE = `
import socket
print("shim-file", socket.__file__, flush=True)
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
print("reuseaddr", srv.getsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR),
      flush=True)
srv.bind(("127.0.0.1", 0))
srv.listen(4)
port = srv.getsockname()[1]
print("PORT", port, flush=True)
# 使用中ポートへの listen は EADDRINUSE(98)
dup = socket.socket()
dup.bind(("127.0.0.1", port))
try:
    dup.listen(1)
    print("dup-listen unexpected-ok", flush=True)
except OSError as e:
    print("dup-listen errno", e.errno, flush=True)
dup.close()
conn, addr = srv.accept()
print("accepted", addr, conn.getpeername(), conn.getsockname(), flush=True)
total = 0
while True:
    data = conn.recv(65536)
    if not data:
        break
    total += len(data)
    conn.sendall(data)
print("echoed", total, flush=True)
conn.close()
srv.close()
print("server-done", flush=True)
`

const TCP_CLIENT_CODE = (port) => `
import socket
# 接続先不在は ConnectionRefusedError / errno 111
refused = socket.socket()
try:
    refused.connect(("127.0.0.1", 59999))
    print("refused unexpected-ok", flush=True)
except ConnectionRefusedError as e:
    print("refused errno", e.errno, flush=True)
refused.close()
# 非 localhost IP は EADDRNOTAVAIL(99)
remote = socket.socket()
try:
    remote.connect(("192.168.1.1", 80))
    print("remote unexpected-ok", flush=True)
except OSError as e:
    print("remote errno", e.errno, flush=True)
remote.close()

sock = socket.create_connection(("localhost", ${port}), timeout=10)
print("connected", sock.getsockname(), sock.getpeername(), flush=True)
payload = bytes(range(256)) * 800  # 204800 バイト（リング容量超え）
sock.sendall(payload)
sock.shutdown(socket.SHUT_WR)
received = b""
while True:
    data = sock.recv(65536)
    if not data:
        break
    received += data
print("echo-ok", received == payload, len(received), flush=True)
sock.close()
print("client-done", flush=True)
`

const UDP_SERVER_CODE = `
import socket
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.bind(("0.0.0.0", 0))
print("UDP-PORT", sock.getsockname()[1], flush=True)
for _ in range(2):
    data, addr = sock.recvfrom(65536)
    print("udp-recv", data, addr, flush=True)
    sock.sendto(b"reply:" + data, addr)
sock.close()
print("udp-server-done", flush=True)
`

const UDP_CLIENT_CODE = (port) => `
import socket
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
sock.settimeout(10)
print("udp-sent", sock.sendto(b"one", ("127.0.0.1", ${port})), flush=True)
data, addr = sock.recvfrom(65536)
print("udp-reply", data, addr, sock.getsockname(), flush=True)
sock.sendto(b"two-two", ("localhost", ${port}))
data, addr = sock.recvfrom(65536)
print("udp-reply2", data, flush=True)
# settimeout: 受信が無ければ TimeoutError
sock.settimeout(0.2)
try:
    sock.recvfrom(65536)
    print("udp-timeout unexpected-ok", flush=True)
except TimeoutError:
    print("udp-timeout ok", sock.gettimeout(), flush=True)
# 非ブロッキングは BlockingIOError / errno 11
sock.setblocking(False)
try:
    sock.recvfrom(65536)
    print("udp-nonblock unexpected-ok", flush=True)
except BlockingIOError as e:
    print("udp-nonblock errno", e.errno, flush=True)
# 過大データグラムは EMSGSIZE(90)
try:
    sock.sendto(b"x" * 70000, ("127.0.0.1", ${port}))
    print("udp-emsgsize unexpected-ok", flush=True)
except OSError as e:
    print("udp-emsgsize errno", e.errno, flush=True)
sock.close()
print("udp-client-done", flush=True)
`

const THREADING_CODE = `
import socket
import threading

print("constants", int(socket.AF_INET), int(socket.SOCK_STREAM),
      int(socket.SOCK_DGRAM), socket.SOL_SOCKET, socket.SO_REUSEADDR,
      socket.SHUT_WR, flush=True)
print("getaddrinfo", socket.getaddrinfo("localhost", 80, socket.AF_INET,
      socket.SOCK_STREAM), flush=True)
print("gethostbyname", socket.gethostbyname("localhost"),
      socket.gethostname(), flush=True)

srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0))
srv.listen(1)
port = srv.getsockname()[1]
def serve():
    conn, addr = srv.accept()
    print("thread-accepted", addr, flush=True)
    data = conn.recv(1024)
    conn.sendall(b"echo:" + data)
    conn.close()
    srv.close()
thread = threading.Thread(target=serve)
thread.start()
client = socket.create_connection(("127.0.0.1", port), timeout=10)
client.sendall(b"hello-thread")
print("thread-recv", client.recv(1024), flush=True)
client.close()
thread.join(10)
print("thread-alive", thread.is_alive(), flush=True)

# accept timeout / 非ブロッキング accept
listener = socket.socket()
listener.bind(("127.0.0.1", 0))
listener.listen(1)
listener.settimeout(0.2)
try:
    listener.accept()
    print("accept-timeout unexpected-ok", flush=True)
except TimeoutError:
    print("accept-timeout ok", flush=True)
listener.settimeout(0)
try:
    listener.accept()
    print("accept-nonblock unexpected-ok", flush=True)
except BlockingIOError as e:
    print("accept-nonblock errno", e.errno, flush=True)
listener.close()

# socketpair + makefile
left, right = socket.socketpair()
left.sendall(b"pair-data")
print("socketpair", right.recv(1024), flush=True)
with right.makefile("rb") as f:
    left.sendall(b"line1\\nline2\\n")
    print("makefile", f.readline(), f.readline(), flush=True)
left.close()
right.close()
print("threading-done", flush=True)
`

async function makeHarness() {
  const shimDir = new URL('../../src/avfs/display/python-shim/', import.meta.url)
  const shimSources = {}
  for (const name of ['_avfs_threading.py', 'threading.py', '_thread.py',
    'queue.py', 'socket.py']) {
    shimSources[name] = readFileSync(new URL(name, shimDir), 'utf8')
  }
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  for (const dir of ['/home', '/home/user', '/tmp', '/mnt']) {
    await vfs.mkdir(root, dir)
  }
  const daemon = new VfsDaemon(vfs)
  const registry = new SocketRegistry()
  let nextPid = 1

  function makeWorker() {
    const workerUrl = new URL(
      '../../src/avfs/workers/python.worker.js', import.meta.url)
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads')
      globalThis.self = {
        addEventListener: (type, fn) => {
          if (type === 'message') {
            parentPort.on('message', (data) => fn({ data }))
          }
        },
        postMessage: (msg) => parentPort.postMessage(msg)
      }
      import(workerData.workerUrl).then(() => {
        parentPort.postMessage({ type: 'harness-ready' })
      })
    `, { eval: true, workerData: { workerUrl: workerUrl.href } })
    const stdout = []
    const waiters = []
    let exitMsg = null
    worker.on('message', (msg) => {
      if (msg.type === 'stdout') stdout.push(msg.data)
      if (msg.type === 'stderr') stdout.push('STDERR: ' + msg.data)
      if (msg.type === 'exit') exitMsg = msg
      for (const wake of waiters.splice(0)) wake()
    })
    const waitFor = async (predicate, what) => {
      const deadline = Date.now() + 240000
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(`timeout waiting for ${what}\n` + stdout.join(''))
        }
        await new Promise((resolve) => {
          waiters.push(resolve)
          setTimeout(resolve, 100)
        })
      }
    }
    // 実行を開始し、exit メッセージの Promise を返す（サーバ側は
    // クライアント起動前にポートを stdout で知らせる必要がある）
    function start(code) {
      exitMsg = null
      const pid = nextPid++
      const sab = createSyncChannel()
      daemon.attachSyncChannel(sab)
      const fsChannel = new MessageChannel()
      daemon.attachPort(fsChannel.port2)
      const netChannel = createNetChannel()
      const stopNet = serveNetChannel(registry, pid, netChannel)
      worker.postMessage({
        type: 'init',
        code,
        cwd: '/',
        sab,
        fsPort: fsChannel.port1,
        stdinSab: null,
        netSab: netChannel.sab,
        netSlots: netChannel.slots,
        options: {
          pyodideUrl: new URL('pyodide.mjs', PYODIDE_DIR).href,
          pyodideIndexURL: fileURLToPath(PYODIDE_DIR),
          shimSources
        }
      }, [fsChannel.port1])
      return (async () => {
        await waitFor(() => exitMsg != null, 'exit')
        stopNet()
        registry.releaseProcess(pid)
        return exitMsg
      })()
    }
    return {
      worker,
      stdout,
      start,
      output: () => stdout.join(''),
      waitForText: (text) =>
        waitFor(() => stdout.join('').includes(text), text)
    }
  }
  return { makeWorker, registry }
}

test('socket シム: プロセス間 TCP echo / ECONNREFUSED / EADDRINUSE',
  { skip: skipReason, timeout: 600000 },
  async () => {
    const h = await makeHarness()
    const server = h.makeWorker()
    const client = h.makeWorker()
    try {
      const serverExit = server.start(TCP_SERVER_CODE)
      await server.waitForText('PORT ')
      const port = Number(server.output().match(/PORT (\d+)/)[1])
      const clientExit = client.start(TCP_CLIENT_CODE(port))
      assert.equal((await clientExit).code, 0, client.output())
      assert.equal((await serverExit).code, 0, server.output())
      assert.match(server.output(), /shim-file \/avfs-shims\/socket\.py/)
      assert.match(server.output(), /reuseaddr 1/)
      assert.match(server.output(), /dup-listen errno 98/)
      assert.match(server.output(),
        new RegExp(`accepted \\('127\\.0\\.0\\.1', \\d+\\) ` +
          `\\('127\\.0\\.0\\.1', \\d+\\) \\('127\\.0\\.0\\.1', ${port}\\)`))
      assert.match(server.output(), /echoed 204800/)
      assert.match(server.output(), /server-done/)
      assert.match(client.output(), /refused errno 111/)
      assert.match(client.output(), /remote errno 99/)
      assert.match(client.output(),
        new RegExp(`connected \\('127\\.0\\.0\\.1', \\d+\\) ` +
          `\\('127\\.0\\.0\\.1', ${port}\\)`))
      assert.match(client.output(), /echo-ok True 204800/)
      assert.match(client.output(), /client-done/)

      // warm 再利用（同じ Worker で UDP）: ブリッジ・シムが張り替わる
      const udpServerExit = server.start(UDP_SERVER_CODE)
      await server.waitForText('UDP-PORT ')
      const udpPort = Number(
        server.output().match(/UDP-PORT (\d+)/)[1])
      const udpClientExit = client.start(UDP_CLIENT_CODE(udpPort))
      assert.equal((await udpClientExit).code, 0, client.output())
      assert.equal((await udpServerExit).code, 0, server.output())
      assert.match(server.output(),
        /udp-recv b'one' \('127\.0\.0\.1', \d+\)/)
      assert.match(server.output(), /udp-recv b'two-two'/)
      assert.match(server.output(), /udp-server-done/)
      assert.match(client.output(), /udp-sent 3/)
      assert.match(client.output(),
        new RegExp(`udp-reply b'reply:one' ` +
          `\\('127\\.0\\.0\\.1', ${udpPort}\\) \\('0\\.0\\.0\\.0', \\d+\\)`))
      assert.match(client.output(), /udp-reply2 b'reply:two-two'/)
      assert.match(client.output(), /udp-timeout ok 0\.2/)
      assert.match(client.output(), /udp-nonblock errno 11/)
      assert.match(client.output(), /udp-emsgsize errno 90/)
      assert.match(client.output(), /udp-client-done/)
    } finally {
      await server.worker.terminate()
      await client.worker.terminate()
    }
  })

test('socket シム: threading 併用・accept timeout・socketpair・makefile',
  { skip: skipReason, timeout: 600000 },
  async () => {
    const h = await makeHarness()
    const guest = h.makeWorker()
    try {
      const exit = await guest.start(THREADING_CODE)
      assert.equal(exit.code, 0, guest.output())
      const out = guest.output()
      assert.match(out, /constants 2 1 2 1 2 1/)
      assert.match(out, /getaddrinfo \[\('?<?AddressFamily\.AF_INET: 2>?/)
      assert.match(out, /gethostbyname 127\.0\.0\.1 localhost/)
      assert.match(out, /thread-accepted \('127\.0\.0\.1', \d+\)/)
      assert.match(out, /thread-recv b'echo:hello-thread'/)
      assert.match(out, /thread-alive False/)
      assert.match(out, /accept-timeout ok/)
      assert.match(out, /accept-nonblock errno 11/)
      assert.match(out, /socketpair b'pair-data'/)
      assert.match(out, /makefile b'line1\\n' b'line2\\n'/)
      assert.match(out, /threading-done/)
    } finally {
      await guest.worker.terminate()
    }
  })

const SELECT_CODE = `
import select, socket, threading
print("select-file", select.__file__, flush=True)
srv = socket.socket()
srv.bind(("127.0.0.1", 0))
srv.listen(2)
port = srv.getsockname()[1]
# timeout 付きで接続なしは空
print("select-empty", select.select([srv], [], [], 0.2), flush=True)
def client():
    with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
        s.sendall(b"select-data")
        print("client-got", s.recv(100), flush=True)
t = threading.Thread(target=client)
t.start()
r, w, x = select.select([srv], [], [], 10)
print("select-accept-ready", len(r), w, x, flush=True)
conn, _ = srv.accept()
r, _, _ = select.select([conn], [conn], [], 10)
print("select-conn-ready", len(r), flush=True)
data = conn.recv(100)
conn.sendall(b"ack:" + data)
conn.close()
srv.close()
t.join(10)
print("select-done", data, flush=True)
`

test('socket シム: select.select（accept / 受信 readiness）',
  { skip: skipReason, timeout: 600000 },
  async () => {
    const h = await makeHarness()
    const guest = h.makeWorker()
    try {
      const exit = await guest.start(SELECT_CODE)
      assert.equal(exit.code, 0, guest.output())
      const out = guest.output()
      assert.match(out, /select-file \/avfs-shims\/select\.py/)
      assert.match(out, /select-empty \(\[\], \[\], \[\]\)/)
      assert.match(out, /select-accept-ready 1 \[\] \[\]/)
      assert.match(out, /client-got b'ack:select-data'/)
      assert.match(out, /select-done b'select-data'/)
    } finally {
      await guest.worker.terminate()
    }
  })
