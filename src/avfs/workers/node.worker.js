// Node.js 互換ランタイム Worker（avfs）。
//
// トップレベル: ProcessManager から init（SAB 同期チャネル＋非同期
// ポート＋spawn 委譲チャネル）を受け取る。
// - child_process: spawn 委譲（ProcessManager）で子プロセスを起動。
//   fork / worker_threads の子は nested Worker として起動し、
//   親ゲストが FS プロキシになる（子の FS は親セッション共有）。
// - http 疑似サーバ: listen をホスト（NodeHostBridge）へ委譲し、
//   プレビュー SW 経由のリクエストを postMessage で受ける。
//   nested 子のホスト委譲メッセージは親が中継する（id = 子 pid）。
// - REPL: options.repl で対話評価（stdin 行駆動）。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import {
  createStdinChannel, createSyncChannel, StdinReader, StdinWriter
} from '../vfs/protocol.js'
import { SpawnClient } from '../process/spawn.js'
import {
  createHostClient, createNodeRuntime, EventEmitter, inspectValue,
  serveFsProxy
} from '../runtimes/node.js'
import { NetClient } from '../net/sockets.js'

// process.exit は例外で巻き戻す実装のため、タイマー等から呼ばれると
// 未捕捉例外になる。終了通知は送信済みなので握り潰す
self.addEventListener('error', (event) => {
  if (event.error?.__processExit != null) event.preventDefault()
})
self.addEventListener('unhandledrejection', (event) => {
  if (event.reason?.__processExit != null) event.preventDefault()
})

let nextChildPid = 1000
// nested 子 pid -> Worker（ホスト委譲返信の振り分け用）
const nestedWorkers = new Map()
let runtime = null
let exited = false
let ownPid = 1

function makeSpawnHost(guest) {
  return (spec) => {
    const worker = new Worker(new URL('./node.worker.js', import.meta.url), {
      type: 'module'
    })
    const pid = nextChildPid++
    nestedWorkers.set(pid, worker)
    const sab = createSyncChannel()
    const stdinSab = createStdinChannel()
    const stdinWriter = new StdinWriter(stdinSab)
    const stdinQueue = []
    let stdinCloseRequested = false
    const pumpStdin = () => {
      while (stdinQueue.length > 0) {
        if (stdinWriter.readerClosed) { stdinQueue.length = 0; break }
        const head = stdinQueue[0]
        const written = stdinWriter.write(head)
        if (written === 0) break
        if (written >= head.length) stdinQueue.shift()
        else stdinQueue[0] = head.subarray(written)
      }
      if (stdinQueue.length === 0 && stdinCloseRequested) stdinWriter.close()
    }
    const stopDrainWatch = stdinWriter.onDrain(pumpStdin)
    const fsChannel = new MessageChannel()
    const stopProxy = serveFsProxy(guest.fsAsync, sab, fsChannel.port2)
    const ipcChannel = spec.ipc ? new MessageChannel() : null

    const stdoutCbs = [], stderrCbs = [], exitCbs = [], messageCbs = []
    const errorCbs = []
    let exitedChild = false
    const fireExit = (code) => {
      if (exitedChild) return
      exitedChild = true
      nestedWorkers.delete(pid)
      stopDrainWatch()
      stdinWriter.close()
      stopProxy()
      for (const cb of exitCbs) cb(code)
    }
    worker.addEventListener('message', (event) => {
      const msg = event.data
      if (msg.type === 'stdout') for (const cb of stdoutCbs) cb(msg.data)
      else if (msg.type === 'stderr') for (const cb of stderrCbs) cb(msg.data)
      else if (msg.type === 'worker-error') {
        for (const cb of errorCbs) cb(msg.error)
      } else if (msg.type === 'exit') fireExit(msg.code ?? 0)
      else if (typeof msg.type === 'string' &&
          (msg.type.startsWith('node-host-') ||
           msg.type.startsWith('node-http-'))) {
        // nested 子のホスト委譲（http listen / shell exec）を
        // メインスレッドの bridge へ中継する。返信は id（子 pid）で
        // この Worker へ戻ってくる（下の message ハンドラ参照）
        self.postMessage(msg)
      }
    })
    worker.addEventListener('error', (event) => {
      for (const cb of stderrCbs) cb(String(event.message ?? event) + '\n')
      for (const cb of errorCbs) {
        cb({ message: String(event.message ?? event) })
      }
      fireExit(1)
    })
    if (ipcChannel != null) {
      ipcChannel.port1.addEventListener('message', (event) => {
        for (const cb of messageCbs) cb(event.data)
      })
      ipcChannel.port1.start?.()
    }
    const transfer = [fsChannel.port1]
    if (ipcChannel != null) transfer.push(ipcChannel.port2)
    worker.postMessage({
      type: 'init', pid,
      code: spec.code, argv: spec.argv ?? [],
      cwd: spec.cwd ?? guest.cwd, env: spec.env ?? guest.env,
      sab, stdinSab, fsPort: fsChannel.port1, stdinData: spec.stdinData,
      filename: spec.filename,
      // nested 子には spawn 委譲チャネルが無い（親の SAB を共有
      // できない）。child_process は nested / ホスト委譲へ回る
      spawnSab: null,
      spawnPipes: null,
      stdinIsTty: false,
      options: {
        workerData: spec.workerData,
        workerThread: spec.workerThread ?? false,
        threadId: spec.threadId ?? null,
        ipcPort: ipcChannel?.port2 ?? null
      }
    }, transfer)
    if (spec.stdinData != null) {
      stdinQueue.push(typeof spec.stdinData === 'string'
        ? new TextEncoder().encode(spec.stdinData)
        : new Uint8Array(spec.stdinData))
      stdinCloseRequested = true
      pumpStdin()
    }
    return {
      pid,
      onStdout: (cb) => stdoutCbs.push(cb),
      onStderr: (cb) => stderrCbs.push(cb),
      onExit: (cb) => exitCbs.push(cb),
      onMessage: (cb) => messageCbs.push(cb),
      onError: (cb) => errorCbs.push(cb),
      postMessage: (data, transfer) =>
        ipcChannel?.port1.postMessage(data, transfer),
      writeStdin: (data) => {
        stdinQueue.push(typeof data === 'string'
          ? new TextEncoder().encode(data) : new Uint8Array(data))
        pumpStdin()
      },
      closeStdin: () => { stdinCloseRequested = true; pumpStdin() },
      kill: () => { worker.terminate(); fireExit(137) }
    }
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  if (msg.type === 'stdin') {
    runtime?.stdinStream.emit('data', msg.data)
    return
  }
  if (msg.type === 'stdin-close') {
    runtime?.stdinStream.emit('end')
    return
  }
  if (msg.type === 'repl-interrupt') {
    runtime?.replInterrupt()
    return
  }
  if (typeof msg.type === 'string' &&
      (msg.type.startsWith('node-host-') ||
       msg.type.startsWith('node-http-') ||
       msg.type.startsWith('node-vscode-'))) {
    // ホスト委譲の返信。nested 子宛（id が子 pid）なら転送する
    const nested = msg.id != null && msg.id !== ownPid
      ? nestedWorkers.get(msg.id) : null
    if (nested != null) nested.postMessage(msg)
    else runtime?.handleHostMessage(msg)
    return
  }
  if (msg.type !== 'init') return

  ownPid = msg.pid ?? 1
  const cwd = msg.cwd ?? '/'
  const guest = {
    pid: ownPid,
    argv: msg.argv ?? [],
    cwd,
    env: msg.env ?? {},
    fsSync: new SyncFsClient(msg.sab, cwd),
    fsAsync: new AsyncFsClient(msg.fsPort, cwd)
  }
  const options = msg.options ?? {}

  let parentPort = null
  if (options.ipcPort != null) {
    const port = options.ipcPort
    parentPort = new EventEmitter()
    parentPort.postMessage = (data, transfer) =>
      port.postMessage(data, transfer)
    // transfer されて届いた実 MessagePort に Node 互換の
    // on/once/off を補う（postMessage/close/start は実物を使う）
    const wrapPorts = (value, seen = new Set()) => {
      if (value == null || typeof value !== 'object' || seen.has(value)) {
        return value
      }
      if (typeof MessagePort === 'function' &&
          value instanceof MessagePort) {
        if (typeof value.on !== 'function') {
          const listeners = new Map()
          value.on = (type, fn) => {
            const wrapped = (e) => fn(e.data)
            listeners.set(fn, wrapped)
            value.addEventListener(type, wrapped)
            value.start?.()
            return value
          }
          value.once = (type, fn) => {
            const wrapped = (e) => {
              value.removeEventListener(type, wrapped)
              fn(e.data)
            }
            value.addEventListener(type, wrapped)
            value.start?.()
            return value
          }
          value.off = (type, fn) => {
            const wrapped = listeners.get(fn)
            if (wrapped != null) value.removeEventListener(type, wrapped)
            return value
          }
          value.ref ??= () => value
          value.unref ??= () => value
        }
        return value
      }
      seen.add(value)
      if (Array.isArray(value)) {
        for (const el of value) wrapPorts(el, seen)
      } else if (!(value instanceof ArrayBuffer) &&
                 !ArrayBuffer.isView(value)) {
        for (const el of Object.values(value)) wrapPorts(el, seen)
      }
      return value
    }
    port.addEventListener('message',
      (e) => parentPort.emit('message', wrapPorts(e.data)))
    port.start?.()
  }

  const exit = (code) => {
    if (exited) return
    exited = true
    self.postMessage({ type: 'exit', code })
  }

  const hostClient = createHostClient({
    post: (message, transfer) => self.postMessage(message, transfer ?? []),
    runId: ownPid
  })
  const spawnClient = msg.spawnSab != null
    ? new SpawnClient({
        sab: msg.spawnSab,
        pipes: msg.spawnPipes ?? [],
        cwd,
        env: guest.env
      })
    : null

  runtime = createNodeRuntime({
    fsSync: guest.fsSync,
    fsAsync: guest.fsAsync,
    cwd,
    argv: guest.argv,
    env: guest.env,
    pid: guest.pid,
    filename: msg.filename ?? options.filename,
    stdout: {
      write: (data) => self.postMessage({
        type: 'stdout',
        data: typeof data === 'string' ? data : new Uint8Array(data)
      })
    },
    stderr: {
      write: (data) => self.postMessage({
        type: 'stderr',
        data: typeof data === 'string' ? data : new Uint8Array(data)
      })
    },
    spawnHost: makeSpawnHost(guest),
    // SAB localhost TCP/UDP（ProcessManager が netSab / netSlots を発行
    // した場合のみ。child_process / worker_threads の子には渡らない
    // ので、子では net / dgram が明示エラーになる）。
    netClient: msg.netSab != null
      ? new NetClient({ sab: msg.netSab, slots: msg.netSlots ?? [] })
      : null,
    spawnClient,
    hostClient,
    stdinIsTty: msg.stdinIsTty ?? false,
    stdoutIsTty: msg.stdoutIsTty ?? msg.stdinIsTty ?? false,
    stderrIsTty: msg.stderrIsTty ?? msg.stdinIsTty ?? false,
    terminalSize: msg.terminalSize ?? null,
    stdin: msg.stdinSab != null ? (() => {
      const reader = new StdinReader(msg.stdinSab)
      return {
        read: (n) => reader.read(n),
        readAvailable: (n) => reader.readAvailable(n),
        get available() { return reader.available },
        get eof() { return reader.eof },
        close: () => reader.close()
      }
    })() : undefined,
    isMainThread: !options.workerThread,
    parentPort,
    threadId: options.threadId ?? null,
    workerData: options.workerData ?? null,
    vscodeExtension: options.vscodeExtension ?? null,
    onExit: exit
  })

  if (msg.stdinData != null && msg.stdinSab == null) {
    const text = typeof msg.stdinData === 'string'
      ? msg.stdinData : new TextDecoder().decode(new Uint8Array(msg.stdinData))
    queueMicrotask(() => {
      runtime.stdinStream.emit('data', text)
      runtime.stdinStream.emit('end')
    })
  }

  try {
    let code
    if (options.repl === true) {
      code = await runtime.runRepl({
        welcome: options.replWelcome,
        help: options.replHelp
      })
      // REPL 終了後も http サーバ等が残っていれば生かす
      await runtime.waitIdle()
      code = runtime.process.exitCode ?? code
    } else if (options.printEval === true) {
      const result = await runtime.evaluate(msg.code ?? '')
      if (result !== undefined) {
        self.postMessage({
          type: 'stdout', data: `${inspectValue(result)}\n`
        })
      }
      await runtime.waitIdle()
      code = runtime.process.exitCode ?? 0
    } else {
      const filename = msg.filename ?? options.filename ?? `${cwd}/[eval]`
      code = await runtime.run(msg.code ?? '', filename, { esm: options.esm === true })
    }
    exit(code)
  } catch (e) {
    if (e?.__processExit != null) {
      exit(e.__processExit)
      return
    }
    self.postMessage({ type: 'stderr', data: `${e?.stack ?? e}\n` })
    if (options.workerThread) {
      // worker_threads の 'error' イベント用に構造化して送る
      self.postMessage({
        type: 'worker-error',
        error: {
          message: e?.message ?? String(e),
          name: e?.name,
          code: e?.code,
          stack: e?.stack
        }
      })
    }
    exit(1)
  }
})
