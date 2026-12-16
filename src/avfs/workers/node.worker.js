// Node.js 互換ランタイム Worker。
//
// トップレベル: ProcessManager から init（SAB 同期チャネル＋非同期ポート）
// を受け取る。child_process / worker_threads の子は、この Worker が
// nested Worker として起動し、親ゲストが FS プロキシになる:
//   子の同期チャネル（SAB）は serveSyncChannel で受け、親の fsAsync へ中継
//   子の非同期ポートも同様に中継
// これにより manager.js を変更せずに子プロセスが共有 FS を使える。
// 制限: 子は親の FS セッション（ACL・ハンドル名前空間）を共有する。
//       親が同期処理でブロックしている間、子の FS アクセスは待たされる。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import {
  createStdinChannel, createSyncChannel, StdinReader, StdinWriter
} from '../vfs/protocol.js'
import { createNodeRuntime, EventEmitter, serveFsProxy } from '../runtimes/node.js'

let nextChildPid = 1000

function makeSpawnHost(guest) {
  return (spec) => {
    const worker = new Worker(new URL('./node.worker.js', import.meta.url), {
      type: 'module'
    })
    const pid = nextChildPid++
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
    let exited = false
    const fireExit = (code) => {
      if (exited) return
      exited = true
      stopDrainWatch()
      stdinWriter.close()
      stopProxy()
      for (const cb of exitCbs) cb(code)
    }
    worker.addEventListener('message', (event) => {
      const msg = event.data
      if (msg.type === 'stdout') for (const cb of stdoutCbs) cb(msg.data)
      else if (msg.type === 'stderr') for (const cb of stderrCbs) cb(msg.data)
      else if (msg.type === 'exit') fireExit(msg.code ?? 0)
    })
    worker.addEventListener('error', (event) => {
      for (const cb of stderrCbs) cb(String(event.message ?? event) + '\n')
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
      options: {
        workerData: spec.workerData,
        workerThread: spec.workerThread ?? false,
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
      postMessage: (data) => ipcChannel?.port1.postMessage(data),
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

let runtime = null
let exited = false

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
  if (msg.type !== 'init') return

  const cwd = msg.cwd ?? '/'
  const guest = {
    pid: msg.pid,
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
    parentPort.postMessage = (data) => port.postMessage(data)
    port.addEventListener('message', (e) => parentPort.emit('message', e.data))
    port.start?.()
  }

  const exit = (code) => {
    if (exited) return
    exited = true
    self.postMessage({ type: 'exit', code })
  }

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
        data: typeof data === 'string' ? data : new TextDecoder().decode(data)
      })
    },
    stderr: {
      write: (data) => self.postMessage({
        type: 'stderr',
        data: typeof data === 'string' ? data : new TextDecoder().decode(data)
      })
    },
    spawnHost: makeSpawnHost(guest),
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
    workerData: options.workerData ?? null,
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
    const filename = msg.filename ?? options.filename ?? `${cwd}/[eval]`
    const code = await runtime.run(msg.code ?? '', filename)
    exit(code)
  } catch (e) {
    self.postMessage({ type: 'stderr', data: `${e?.stack ?? e}\n` })
    exit(1)
  }
})
