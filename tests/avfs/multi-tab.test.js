// multi-tab テスト（第7段階）。
// SharedWorker 本体（multi-tab-shared.js）はブラウザ QA で確認し、
// ここでは同じプロトコルのモックハブ＋Web Locks モックで
// ホスト側（選出・中継・昇格・EIO・再生）を検証する。
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { MultiTabFsHost } from '../../src/avfs/vfs/multi-tab.js'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import { AsyncFsClient } from '../../src/avfs/vfs/clients.js'
import { createSyncChannel } from '../../src/avfs/vfs/protocol.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

// --- SharedWorker モック（multi-tab-shared.js と同じ規約） ---
class MockSharedHub {
  leaderPort = null
  leaderInfo = null
  ports = new Set()
  pendingAttach = []
  pendingDaemon = []
  replyTargets = new Map()

  connect() {
    const channel = new MessageChannel()
    const hubPort = channel.port2
    this.ports.add(hubPort)
    hubPort.addEventListener('message', (e) => {
      const msg = e.data
      if (msg.type === 'register') {
        hubPort.postMessage({
          type: 'registered',
          leaderInfo: this.leaderPort != null && this.leaderPort !== hubPort
            ? this.leaderInfo
            : null
        })
      } else if (msg.type === 'claim-leader') {
        this.leaderPort = hubPort
        this.leaderInfo = msg.info
        for (const item of this.pendingAttach.splice(0)) {
          hubPort.postMessage(
            { type: 'forward-attach', grants: item.grants }, [item.port])
        }
        for (const item of this.pendingDaemon.splice(0)) {
          hubPort.postMessage({
            type: 'forward-daemon-message', id: item.id, msg: item.msg
          })
        }
        for (const p of this.ports) {
          if (p !== hubPort) {
            p.postMessage({ type: 'leader-changed', info: this.leaderInfo })
          }
        }
      } else if (msg.type === 'attach') {
        const item = { port: e.ports[0], grants: msg.grants }
        if (this.leaderPort != null && this.leaderPort !== hubPort) {
          this.leaderPort.postMessage(
            { type: 'forward-attach', grants: item.grants }, [item.port])
        } else if (this.leaderPort === hubPort) {
          hubPort.postMessage(
            { type: 'forward-attach', grants: item.grants }, [item.port])
        } else {
          this.pendingAttach.push(item)
        }
      } else if (msg.type === 'daemon-message') {
        if (msg.id != null) this.replyTargets.set(msg.id, hubPort)
        if (this.leaderPort != null && this.leaderPort !== hubPort) {
          this.leaderPort.postMessage({
            type: 'forward-daemon-message', id: msg.id, msg: msg.msg
          })
        } else if (this.leaderPort == null) {
          this.pendingDaemon.push({ id: msg.id, msg: msg.msg })
        }
      } else if (msg.type === 'daemon-reply') {
        const target = this.replyTargets.get(msg.id)
        this.replyTargets.delete(msg.id)
        if (target != null && target !== hubPort) {
          target.postMessage(
            { type: 'daemon-reply', id: msg.id, msg: msg.msg })
        }
      }
    })
    hubPort.start()
    hubPort.unref?.()
    channel.port1.unref?.()
    return { port: channel.port1 }
  }
}

// --- Web Locks モック（排他・待機列） ---
class MockLocks {
  #held = false
  #queue = []

  async request(_name, options, callback) {
    if (typeof options === 'function') {
      callback = options
      options = {}
    }
    if (this.#held) {
      if (options.ifAvailable) return callback(null)
      await new Promise((resolve) => this.#queue.push(resolve))
    }
    this.#held = true
    try {
      return await callback({ name: _name })
    } finally {
      this.#held = false
      this.#queue.shift()?.()
    }
  }
}

// --- デーモン Worker モック ---
let daemonSeq = 0
class MockDaemon {
  listeners = new Set()
  received = []
  terminated = false
  initDelayMs = 0

  constructor() {
    this.id = ++daemonSeq
    this.vfs = new AsyncVFS({ backend: new MemoryBackend() })
    this.daemon = null
  }

  addEventListener(_type, listener) { this.listeners.add(listener) }
  removeEventListener(_type, listener) { this.listeners.delete(listener) }
  terminate() {
    this.terminated = true
    for (const detachers of this.detachById?.values() ?? []) {
      for (const detach of detachers) void detach()
    }
    this.detachById?.clear()
  }

  emit(data) {
    for (const listener of [...this.listeners]) listener({ data })
  }

  postMessage(msg, _transfer) {
    if (this.terminated) return
    this.received.push(msg)
    void (async () => {
      if (msg.type === 'init') {
        if (this.initDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.initDelayMs))
        }
        await this.vfs.init()
        const s = this.vfs.createSession()
        await this.vfs.mkdir(s, '/home').catch(() => {})
        this.daemon = new VfsDaemon(this.vfs)
        this.emit({
          type: 'ready', backend: 'memory',
          requested: msg.backend, fallbackReason: null
        })
      } else if (msg.type === 'attach') {
        const detachers = []
        if (msg.port != null) {
          msg.port.unref?.()
          detachers.push(this.daemon.attachPort(msg.port, msg.grants))
        }
        if (msg.sab != null) {
          detachers.push(this.daemon.attachSyncChannel(msg.sab, msg.grants))
          this.detachById ??= new Map()
          this.detachById.set(msg.attachId, detachers)
        }
      } else if (msg.type === 'detach') {
        for (const detach of this.detachById?.get(msg.attachId) ?? []) {
          await detach()
        }
        this.detachById?.delete(msg.attachId)
      } else if (msg.type === 'mount-webaccess') {
        this.emit({
          type: 'mounted', path: msg.path, kind: 'webaccess', id: msg.id
        })
      } else if (msg.type === 'mount-sysroot') {
        this.emit({
          type: 'mounted', path: '/usr', kind: 'sysroot-overlay',
          id: msg.id, mountMs: 1, entries: 2
        })
      }
    })()
  }
}

function installGlobals(hub, locks) {
  const prevShared = globalThis.SharedWorker
  const prevNavigator = globalThis.navigator
  globalThis.SharedWorker = class {
    constructor() { return hub.connect() }
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: { locks },
    configurable: true
  })
  return () => {
    globalThis.SharedWorker = prevShared
    Object.defineProperty(globalThis, 'navigator', {
      value: prevNavigator,
      configurable: true
    })
  }
}

test('multi-tab: リーダー/フォロワー選出と共有FS・昇格・再生', async () => {
  const hub = new MockSharedHub()
  const locks = new MockLocks()
  const restore = installGlobals(hub, locks)
  const daemons = []
  const makeHost = (onLeaderChange) => new MultiTabFsHost({
    sharedWorkerUrl: 'mock://shared',
    createDaemonWorker: () => {
      const daemon = new MockDaemon()
      daemons.push(daemon)
      return daemon
    },
    backend: 'opfs',
    onLeaderChange
  })
  try {
    const leaderChanges = []
    const hostA = makeHost((e) => leaderChanges.push(['A', e.role]))
    const hostB = makeHost((e) => leaderChanges.push(['B', e.role]))
    const a = await hostA.start()
    assert.equal(a.role, 'leader')
    assert.equal(a.info.backend, 'memory')
    const b = await hostB.start()
    assert.equal(b.role, 'follower')
    assert.equal(b.info.backend, 'memory')
    assert.equal(daemons.length, 1)

    // フォロワーのクライアントがリーダーのデーモンへ届く
    const channelB = new MessageChannel()
    hostB.attachPort(channelB.port2, [{ prefix: '/', read: true, write: true }])
    const clientB = new AsyncFsClient(channelB.port1, '/')
    await clientB.writeFile('/home/from-b.txt', enc.encode('hello'))
    assert.equal(
      dec.decode(await clientB.readFile('/home/from-b.txt')), 'hello')

    // watch 購読（昇格後の再購読を確認する）
    const watchEvents = []
    await clientB.watch('/home', { recursive: true },
      (e) => watchEvents.push(e))

    // フォロワーからの daemon メッセージ転送と応答
    const replies = []
    hostB.addDaemonListener((msg) => replies.push(msg))
    hostB.postDaemonMessage({
      type: 'mount-webaccess', path: '/mnt/ext', handle: { name: 'ext' }
    })
    hostB.postDaemonMessage({ type: 'protect', paths: ['/home/from-b.txt'] })
    const sab = createSyncChannel()
    hostB.postDaemonMessage({ type: 'attach', sab, grants: undefined })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(replies.some(
      (m) => m.type === 'mounted' && m.kind === 'webaccess'))
    assert.ok(daemons[0].received.some(
      (m) => m.type === 'mount-webaccess' && m.path === '/mnt/ext'))
    // SAB は SharedWorker へ送れないためフォロワーでは自タブ中継。
    // リーダーのデーモンへ SAB attach は届かない
    assert.ok(!daemons[0].received.some(
      (m) => m.type === 'attach' && m.sab instanceof SharedArrayBuffer))

    // リーダー終了 → フォロワー昇格。昇格中デーモン起動を遅らせ、
    // その間に送った要求が EIO になることを確認する
    const origMake = daemons.length
    hostA.stop()
    // 昇格は非同期。新しいデーモンが作られるまで待つ
    for (let i = 0; i < 100 && daemons.length === origMake; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(daemons.length, origMake + 1)
    for (let i = 0; i < 100 && hostB.role !== 'leader'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(hostB.role, 'leader')
    await new Promise((r) => setTimeout(r, 50))

    // 再生: protect / mount-webaccess / SAB attach が新デーモンへ届く
    const newDaemon = daemons[daemons.length - 1]
    assert.ok(newDaemon.received.some(
      (m) => m.type === 'protect' && m.paths.includes('/home/from-b.txt')))
    assert.ok(newDaemon.received.some(
      (m) => m.type === 'mount-webaccess' && m.path === '/mnt/ext'))
    assert.ok(newDaemon.received.some(
      (m) => m.type === 'attach' && m.sab instanceof SharedArrayBuffer))

    // 同じクライアントで新デーモンへ読み書きできる（中継張り替え）
    await clientB.writeFile('/home/after.txt', enc.encode('promoted'))
    assert.equal(
      dec.decode(await clientB.readFile('/home/after.txt')), 'promoted')
    // watch 再購読で変更イベントが届く
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(watchEvents.some((e) => e.path === '/home/after.txt'))
    assert.ok(leaderChanges.some(([who, role]) => who === 'B' && role === 'leader'))
    hostB.postDaemonMessage({ type: 'detach', sab })
    await new Promise((r) => setTimeout(r, 30))
    hostB.stop()
    channelB.port1.close()
    channelB.port2.close()
    for (const port of hub.ports) port.close()
  } finally {
    restore()
  }
})

test('multi-tab: SharedWorker 無しでは単一タブ方式', async () => {
  const prevShared = globalThis.SharedWorker
  globalThis.SharedWorker = undefined
  try {
    const host = new MultiTabFsHost({
      sharedWorkerUrl: 'mock://shared',
      createDaemonWorker: () => new MockDaemon(),
      backend: 'indexeddb'
    })
    const { role, info } = await host.start()
    assert.equal(role, 'leader')
    assert.equal(host.shared, false)
    assert.equal(info.requested, 'indexeddb')
    host.stop()
  } finally {
    globalThis.SharedWorker = prevShared
  }
})

// モック内の MessagePort / Atomics.waitAsync ループが Node の
// イベントループを保持し続けるため、テスト完了後に明示終了する
// （実ブラウザでは Worker 終了で全て破棄される）
after(() => {
  setTimeout(() => process.exit(0), 50).unref()
})
