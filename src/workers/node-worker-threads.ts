// node:worker_threads の疑似実装（独自Node第3段階）。
//
// 入れ子Worker（node.worker自身をBlob経由で再import）として実行する。
// cwdスナップショット（収集ルート全体）を渡し、子のファイル変更は
// fsync中継で親memfsとホストへ反映する。http / child_process等の
// ホスト委譲メッセージは親Worker経由でホストへ中継し、返信は
// runIdで子へ振り分ける。
// 未対応: resourceLimitsの実効、getHeapSnapshot、
// receiveMessageOnPortのブロッキング待機（キュー済み分のみ）、
// SHARE_ENVの真の共有（コピーになる）。
import EventEmitter from 'events'
import streamShim from './node-stream-shim'
import { StdinWriter } from '../shell/stdin-channel'
import type { FileSyncChange, FileTree } from '../shell/tool-protocol'
import type { NodeHostMessage } from '../node/host-protocol'
import {
  isWorkerConsoleMessage,
  workerConsolePrelude
} from '../core/console-channel'

type AnyFn = (...args: any[]) => void

export interface WorkerThreadsDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Buffer: any
  /** node.worker自身のURL（入れ子Workerのentry） */
  entryUrl: string
  keepAlive: (delta: number) => void
  unsupported: (name: string) => Error
  /** 現在の実行コンテキストのスナップショット */
  snapshot: () => {
    files: FileTree
    cwd: string
    root: string
    env: Record<string, string>
    locale?: 'ja' | 'en'
  }
  /** 子のfsync変更を親memfsへ適用し、ホストへも転送する */
  applyChildFs: (changes: FileSyncChange[]) => void
  /** 子の最終ファイル群のうち、スナップショットから変わった分を親へ取り込む */
  mergeChildFiles: (
    snapshotHashes: Map<string, string>,
    files: FileTree
  ) => void
  /** ホスト委譲メッセージをホストへ中継する */
  postHost: (message: NodeHostMessage, transfer?: Transferable[]) => void
  /** ホスト返信の振り分け先として子を登録する */
  registerChild: (
    runId: number,
    post: (message: unknown, transfer?: Transferable[]) => void
  ) => void
  unregisterChild: (runId: number) => void
  writeStdout: (data: Uint8Array) => void
  writeStderr: (data: Uint8Array) => void
  /** 現在スレッドの情報 */
  threadId: number
  workerData: unknown
  parentPort: MessagePort | null
  environmentData: Map<string, unknown>
}

function hashBytes(data: Uint8Array): string {
  // FNV-1a（変更検出用、暗号用途ではない）
  let hash = 0x811c9dc5
  for (let i = 0; i < data.length; i++) {
    hash ^= data[i]
    hash = Math.imul(hash, 0x01000193)
  }
  return `${data.length}:${(hash >>> 0).toString(16)}`
}

export function hashFileTree(files: FileTree): Map<string, string> {
  const hashes = new Map<string, string>()
  for (const [rel, data] of Object.entries(files)) {
    hashes.set(rel, hashBytes(data))
  }
  return hashes
}

/** MessagePortをEventEmitter風にラップする（NodeのMessagePort相当） */
export class NodeMessagePort extends EventEmitter {
  private port: MessagePort
  private queue: unknown[] = []
  private listening = false
  private closed = false
  private refed = false
  private keepAlive: (delta: number) => void

  constructor(port: MessagePort, keepAlive: (delta: number) => void) {
    super()
    this.port = port
    this.keepAlive = keepAlive
    this.port.onmessage = (event: MessageEvent) => {
      if (this.listening) this.emit('message', event.data)
      else this.queue.push(event.data)
    }
    this.port.onmessageerror = () => {
      this.emit('messageerror', new Error('messageerror'))
    }
  }

  postMessage(value: unknown, transferList?: Transferable[]): void {
    if (this.closed) return
    this.port.postMessage(value, transferList ?? [])
  }

  start(): void {
    this.port.start()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.port.close()
    this.unref()
    this.emit('close')
  }

  ref(): this {
    if (!this.refed && !this.closed) {
      this.refed = true
      this.keepAlive(1)
    }
    return this
  }

  unref(): this {
    if (this.refed) {
      this.refed = false
      this.keepAlive(-1)
    }
    return this
  }

  hasRef(): boolean {
    return this.refed
  }

  override on(event: string | symbol, listener: AnyFn): this {
    super.on(event, listener)
    if (event === 'message' && !this.listening) {
      this.listening = true
      this.ref()
      const queued = this.queue
      this.queue = []
      queueMicrotask(() => {
        for (const message of queued) this.emit('message', message)
      })
    }
    return this
  }

  /** receiveMessageOnPort用: キュー済みメッセージを取り出す */
  receiveQueued(): { message: unknown } | undefined {
    if (this.queue.length === 0) return undefined
    return { message: this.queue.shift() }
  }
}

export function makeWorkerThreadsModule(
  deps: WorkerThreadsDeps
): Record<string, unknown> {
  const Readable = streamShim.Readable as unknown as new (
    options?: Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => any
  const Writable = streamShim.Writable as unknown as new (
    options?: Record<string, unknown>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => any

  const parentPort =
    deps.parentPort != null
      ? new NodeMessagePort(deps.parentPort, deps.keepAlive)
      : null

  let threadSeq = 0
  const activeWorkers = new Set<WorkerThread>()

  class WorkerThread extends EventEmitter {
    threadId: number
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stdin: any = null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stdout: any = null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    stderr: any = null
    resourceLimits: Record<string, unknown> = {}
    performance: Record<string, unknown> = {}
    private worker: Worker
    private port: NodeMessagePort
    private runId: number
    private exited = false
    private refed = true
    private stdinWriter: StdinWriter | null = null
    private snapshotHashes: Map<string, string>

    constructor(filename: unknown, options: Record<string, any> = {}) {
      super()
      threadSeq++
      this.threadId =
        deps.threadId === 0
          ? threadSeq
          : deps.threadId * 1000 + threadSeq
      this.runId = -this.threadId
      const snap = deps.snapshot()
      this.snapshotHashes = hashFileTree(snap.files)

      const channel = new MessageChannel()
      this.port = new NodeMessagePort(channel.port1, deps.keepAlive)
      this.port.on('message', (message: unknown) => {
        this.emit('message', message)
      })

      // stdin: options.stdin=trueなら書き込み口を公開、それ以外は即EOF
      this.stdinWriter = new StdinWriter()
      if (options.stdin === true) {
        const writer = this.stdinWriter
        this.stdin = new Writable({
          write(
            chunk: unknown,
            _enc: unknown,
            cb: (err?: Error) => void
          ): void {
            writer.write(
              chunk instanceof Uint8Array
                ? chunk
                : new TextEncoder().encode(String(chunk))
            )
            cb()
          },
          final(cb: (err?: Error) => void): void {
            writer.eof()
            cb()
          }
        })
      } else {
        this.stdinWriter.eof()
      }
      if (options.stdout === true) this.stdout = new Readable()
      if (options.stderr === true) this.stderr = new Readable()

      // console捕捉を先にimportし、入れ子Workerのconsole・エラーも
      // 親経由で出力チャンネル「console」へ転送する
      const preludeUrl = URL.createObjectURL(
        new Blob([workerConsolePrelude()], { type: 'text/javascript' })
      )
      const blob = new Blob(
        [
          `import ${JSON.stringify(preludeUrl)};\nimport ${JSON.stringify(deps.entryUrl)};`
        ],
        { type: 'text/javascript' }
      )
      this.worker = new Worker(URL.createObjectURL(blob), {
        type: 'module',
        name: typeof options.name === 'string' ? options.name : undefined
      })
      activeWorkers.add(this)
      deps.keepAlive(1)
      deps.registerChild(this.runId, (message, transfer) => {
        this.worker.postMessage(message, transfer ?? [])
      })

      this.worker.onmessage = (event: MessageEvent) => {
        this.handleChildMessage(event.data)
      }
      this.worker.onerror = (event: ErrorEvent) => {
        this.handleExit(
          1,
          new Error(event.message || 'worker error')
        )
      }

      const argv: string[] = Array.isArray(options.argv)
        ? options.argv.map(String)
        : []
      let args: string[]
      if (options.eval === true) {
        args = ['-e', String(filename), ...argv]
      } else {
        let file = String(filename)
        if (filename instanceof URL) {
          file = decodeURIComponent(filename.pathname)
        }
        if (!file.startsWith('/')) {
          file = `${snap.cwd}/${file}`.replace(/\/\.\//g, '/')
        }
        args = [file, ...argv]
      }
      const env =
        options.env != null && typeof options.env === 'object'
          ? { ...(options.env as Record<string, string>) }
          : { ...snap.env }
      const transfer: Transferable[] = [channel.port2]
      for (const data of Object.values(snap.files)) {
        if (data.buffer instanceof ArrayBuffer) {
          transfer.push(data.buffer)
        }
      }
      if (Array.isArray(options.transferList)) {
        transfer.push(...options.transferList)
      }
      this.worker.postMessage(
        {
          type: 'run',
          id: this.runId,
          locale: snap.locale,
          args,
          cwd: snap.cwd,
          env,
          files: snap.files,
          filesRoot: snap.root,
          stdinSab: this.stdinWriter.sab,
          stdinIsTty: false,
          nodeWorker: {
            threadId: this.threadId,
            workerData: options.workerData,
            parentPort: channel.port2,
            name: options.name,
            environmentData: [...deps.environmentData.entries()]
          }
        },
        transfer
      )
    }

    private handleChildMessage(message: any): void {
      if (message == null || typeof message !== 'object') return
      if (isWorkerConsoleMessage(message)) {
        // ホスト側のconsole転送購読へそのまま中継する
        const { level, text } = message.__browserIdeConsole
        ;(globalThis as unknown as Worker).postMessage({
          __browserIdeConsole: { level, text: `[worker_threads] ${text}` }
        })
        return
      }
      switch (message.type) {
        case 'stdout': {
          const data = message.data as Uint8Array
          if (this.stdout != null) this.stdout.push(deps.Buffer.from(data))
          else deps.writeStdout(data)
          break
        }
        case 'stderr': {
          const data = message.data as Uint8Array
          if (this.stderr != null) this.stderr.push(deps.Buffer.from(data))
          else deps.writeStderr(data)
          break
        }
        case 'fsync':
          deps.applyChildFs(message.changes as FileSyncChange[])
          break
        case 'node-worker-online':
          this.emit('online')
          break
        case 'node-worker-error': {
          const err = new Error(String(message.message ?? 'worker error'))
          if (typeof message.stack === 'string') err.stack = message.stack
          this.emit('error', err)
          break
        }
        case 'done': {
          if (message.files != null) {
            deps.mergeChildFiles(
              this.snapshotHashes,
              message.files as FileTree
            )
          }
          this.handleExit(typeof message.code === 'number' ? message.code : 0)
          break
        }
        case 'error':
          this.handleExit(1, new Error(String(message.message ?? 'error')))
          break
        default:
          // http / child_process等のホスト委譲は親経由でホストへ中継
          if (
            typeof message.type === 'string' &&
            message.type.startsWith('node-')
          ) {
            const transfer: Transferable[] = []
            if (message.body?.buffer instanceof ArrayBuffer) {
              transfer.push(message.body.buffer)
            }
            deps.postHost(message as NodeHostMessage, transfer)
          }
          break
      }
    }

    private handleExit(code: number, error?: Error): void {
      if (this.exited) return
      this.exited = true
      activeWorkers.delete(this)
      deps.unregisterChild(this.runId)
      if (this.refed) {
        this.refed = false
        deps.keepAlive(-1)
      }
      this.port.close()
      this.stdout?.push(null)
      this.stderr?.push(null)
      this.worker.terminate()
      if (error != null) this.emit('error', error)
      this.emit('exit', code)
    }

    postMessage(value: unknown, transferList?: Transferable[]): void {
      this.port.postMessage(value, transferList)
    }

    async terminate(): Promise<number> {
      if (this.exited) return 0
      this.handleExit(1)
      return 1
    }

    ref(): this {
      if (!this.refed && !this.exited) {
        this.refed = true
        deps.keepAlive(1)
      }
      return this
    }

    unref(): this {
      if (this.refed) {
        this.refed = false
        deps.keepAlive(-1)
      }
      return this
    }

    getHeapSnapshot(): never {
      throw deps.unsupported('worker.getHeapSnapshot')
    }

    cpuUsage(): { user: number; system: number } {
      return { user: 0, system: 0 }
    }
  }

  class MessageChannelWrapper {
    port1: NodeMessagePort
    port2: NodeMessagePort
    constructor() {
      const channel = new MessageChannel()
      this.port1 = new NodeMessagePort(channel.port1, deps.keepAlive)
      this.port2 = new NodeMessagePort(channel.port2, deps.keepAlive)
    }
  }

  const moduleObject: Record<string, unknown> = {
    isMainThread: deps.threadId === 0,
    threadId: deps.threadId,
    workerData: deps.workerData,
    parentPort,
    Worker: WorkerThread,
    MessageChannel: MessageChannelWrapper,
    MessagePort: NodeMessagePort,
    BroadcastChannel:
      typeof BroadcastChannel !== 'undefined' ? BroadcastChannel : undefined,
    SHARE_ENV: Symbol('SHARE_ENV'),
    resourceLimits: {},
    getEnvironmentData: (key: string) => deps.environmentData.get(key),
    setEnvironmentData: (key: string, value: unknown) => {
      if (value === undefined) deps.environmentData.delete(key)
      else deps.environmentData.set(key, value)
    },
    receiveMessageOnPort: (port: unknown) => {
      if (port instanceof NodeMessagePort) return port.receiveQueued()
      return undefined
    },
    markAsUntransferable: () => {},
    moveMessagePortToContext: () => {
      throw deps.unsupported('worker_threads.moveMessagePortToContext')
    },
    /** 実行終了時に残った子Workerを止める（node.worker内部用） */
    __terminateAll: () => {
      for (const worker of [...activeWorkers]) {
        void worker.terminate()
      }
    }
  }
  return moduleObject
}
