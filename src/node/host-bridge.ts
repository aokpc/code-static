// 独自Node.jsランタイムのホスト側ブリッジ（第2段階）。
//
// node.workerからの委譲要求を処理する:
// - child_process: IDEのシェルエンジンで実行する（組み込み・
//   clang / python / npm等の外部コマンド）。node実行は別Worker
//   （tools.tsのrunNestedNode）へ回し、親Workerのロックと競合させない。
// - http疑似サーバ: プレビューSWへ登録し、リクエストをWorkerへ中継する。
import { t } from '../i18n'
import { shellFileSystem, zenfsPromises } from '../core/vfs'
import {
  Shell,
  dispatchExternalCommand,
  type RunningProcess,
  type ShellIO
} from '../shell/shell'
import {
  SYNC_HEADER_BYTES,
  type NodeExecRequest,
  type NodeExecSyncMeta,
  type NodeHostMessage,
  type NodeHostReply
} from './host-protocol'
import {
  registerNodeHttpPreview,
  type NodeHttpPreviewRegistration,
  type NodeHttpPreviewResponse
} from './http-preview'

export interface NestedNodeOptions {
  args: string[]
  cwd: string
  env: Record<string, string>
  fork?: boolean
  write: (text: string) => void
  writeErr: (text: string) => void
  attachProcess: (proc: RunningProcess | null) => void
  onIpc?: (message: unknown) => void
  onIpcDisconnect?: () => void
  setIpcSender?: (send: (message: unknown) => void) => void
  setIpcDisconnector?: (disconnect: () => void) => void
}

export interface NodeHostBridgeDeps {
  /** Workerへ返信する */
  post: (message: NodeHostReply, transfer?: Transferable[]) => void
  /** ターミナルへの通知（httpプレビューURL等） */
  write: (text: string) => void
  writeErr: (text: string) => void
  runNestedNode: (options: NestedNodeOptions) => Promise<number>
}

type BridgePost = (
  message: NodeHostReply,
  transfer?: Transferable[]
) => void

interface ExecState {
  /** 委譲元 Worker の実行ID（avfs では pid。親・子で seq が衝突するため） */
  runId: number
  /** 委譲元 Worker への返信先 */
  post: BridgePost
  request: NodeExecRequest
  proc: RunningProcess | null
  stdinQueue: string[]
  stdinEof: boolean
  lineWaiters: ((line: string | null) => void)[]
  lineBuffer: string
  killedSignal: string | null
  finished: boolean
  syncStdout: Uint8Array[]
  syncStderr: Uint8Array[]
  syncStdoutLength: number
  syncStderrLength: number
  ipcSender: ((message: unknown) => void) | null
  ipcDisconnector: (() => void) | null
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

export class NodeHostBridge {
  // キーは `${runId}:${seq}`。avfs では親・委譲子・nested 子が
  // 同じ bridge を共有し、seq は Worker ごとに独立している
  private execs = new Map<string, ExecState>()
  private httpServers = new Map<
    string,
    {
      registration: NodeHttpPreviewRegistration
      port: number
      runId: number
      post: BridgePost
    }
  >()
  private httpPending = new Map<
    number,
    {
      resolve: (response: NodeHttpPreviewResponse) => void
      timer: ReturnType<typeof setTimeout>
      serverId: string
    }
  >()
  private httpReqSeq = 0
  private disposed = false

  constructor(
    private runId: number,
    private deps: NodeHostBridgeDeps
  ) {}

  /** Worker側の実行IDを確定する（最初の委譲メッセージで分かる）。 */
  setRunId(runId: number): void {
    this.runId = runId
  }

  /**
   * Workerからのメッセージを処理する（対象外ならfalse）。
   * postOverride は avfs 経路で委譲子・nested 子からの返信先を
   * 指定するために使う（未指定は deps.post）。
   */
  handle(message: NodeHostMessage, postOverride?: BridgePost): boolean {
    const post = postOverride ?? this.deps.post
    const runId = message.id ?? this.runId
    switch (message.type) {
      case 'node-host-request': {
        const request = message.request
        if (request.kind === 'exec') {
          void this.startExec(request, runId, post)
        } else if (request.kind === 'http-listen') {
          void this.httpListen(
            request.seq, request.serverId, request.port, runId, post)
        } else if (request.kind === 'http-close') {
          void this.httpClose(request.seq, request.serverId, runId, post)
        }
        return true
      }
      case 'node-host-stdin': {
        const state = this.execs.get(`${runId}:${message.seq}`)
        if (state != null) {
          if (message.data != null) {
            this.feedStdin(state, decoder.decode(message.data))
          }
          if (message.eof === true) this.feedStdinEof(state)
        }
        return true
      }
      case 'node-host-kill': {
        const state = this.execs.get(`${runId}:${message.seq}`)
        if (state != null && !state.finished) {
          state.killedSignal = message.signal ?? 'SIGTERM'
          state.proc?.interrupt()
        }
        return true
      }
      case 'node-host-ipc': {
        const state = this.execs.get(`${runId}:${message.seq}`)
        if (state != null) {
          const payload = message.message as
            | { __codeStaticDisconnect?: boolean }
            | undefined
          if (payload?.__codeStaticDisconnect === true) {
            state.ipcDisconnector?.()
          } else {
            state.ipcSender?.(message.message)
          }
        }
        return true
      }
      case 'node-http-response': {
        const pending = this.httpPending.get(message.reqId)
        if (pending != null) {
          this.httpPending.delete(message.reqId)
          clearTimeout(pending.timer)
          pending.resolve({
            status: message.status,
            statusMessage: message.statusMessage,
            headers: message.headers,
            body: message.body
          })
        }
        return true
      }
      default:
        return false
    }
  }

  dispose(): void {
    this.disposed = true
    for (const state of this.execs.values()) {
      if (!state.finished) {
        state.killedSignal = 'SIGTERM'
        state.proc?.interrupt()
      }
    }
    for (const { registration } of this.httpServers.values()) {
      void registration.dispose()
    }
    this.httpServers.clear()
    for (const pending of this.httpPending.values()) {
      clearTimeout(pending.timer)
      pending.resolve({
        status: 503,
        headers: [['Content-Type', 'text/plain; charset=utf-8']],
        body: encoder.encode('server stopped')
      })
    }
    this.httpPending.clear()
  }

  /** 特定 Worker（runId）の委譲だけ後始末する（avfs の子終了時）。 */
  disposeFor(runId: number): void {
    for (const [key, state] of [...this.execs.entries()]) {
      if (state.runId !== runId) continue
      this.execs.delete(key)
      if (!state.finished) {
        state.killedSignal = 'SIGTERM'
        state.proc?.interrupt()
      }
    }
    for (const [serverId, entry] of [...this.httpServers.entries()]) {
      if (entry.runId !== runId) continue
      this.httpServers.delete(serverId)
      void entry.registration.dispose()
      for (const [reqId, pending] of [...this.httpPending.entries()]) {
        if (pending.serverId !== serverId) continue
        this.httpPending.delete(reqId)
        clearTimeout(pending.timer)
        pending.resolve({
          status: 503,
          headers: [['Content-Type', 'text/plain; charset=utf-8']],
          body: encoder.encode('server stopped')
        })
      }
    }
  }

  // --- child_process ---

  private feedStdin(state: ExecState, text: string): void {
    if (state.proc != null) state.proc.writeStdin(text)
    else state.stdinQueue.push(text)
    // シェル組み込みのreadLine用にも行単位で保持する
    state.lineBuffer += text
    let index: number
    while ((index = state.lineBuffer.indexOf('\n')) >= 0) {
      const line = state.lineBuffer.slice(0, index).replace(/\r$/, '')
      state.lineBuffer = state.lineBuffer.slice(index + 1)
      const waiter = state.lineWaiters.shift()
      if (waiter != null) waiter(line)
      else state.stdinQueue.push(`\0line:${line}`)
    }
  }

  private feedStdinEof(state: ExecState): void {
    state.stdinEof = true
    state.proc?.closeStdin()
    for (const waiter of state.lineWaiters.splice(0)) {
      waiter(state.lineBuffer !== '' ? state.lineBuffer : null)
      state.lineBuffer = ''
    }
  }

  private emitOutput(
    state: ExecState,
    event: 'stdout' | 'stderr',
    data: Uint8Array
  ): void {
    // Python subprocessのstderr=STDOUT: 合流してstdout側へ積む
    if (event === 'stderr' && state.request.mergeStderr === true) {
      event = 'stdout'
    }
    if (state.request.syncSab != null) {
      const maxBuffer = state.request.maxBuffer ?? 1024 * 1024
      if (event === 'stdout') {
        if (state.syncStdoutLength < maxBuffer) {
          const take = data.slice(0, maxBuffer - state.syncStdoutLength)
          state.syncStdout.push(take)
        }
        state.syncStdoutLength += data.length
      } else {
        if (state.syncStderrLength < maxBuffer) {
          const take = data.slice(0, maxBuffer - state.syncStderrLength)
          state.syncStderr.push(take)
        }
        state.syncStderrLength += data.length
      }
      return
    }
    const copy = new Uint8Array(data)
    state.post(
      {
        type: 'node-host-event',
        id: state.runId,
        seq: state.request.seq,
        event,
        data: copy
      },
      [copy.buffer as ArrayBuffer]
    )
  }

  private finishExec(
    state: ExecState,
    code: number | null,
    error?: { message: string; code?: string }
  ): void {
    if (state.finished) return
    state.finished = true
    this.execs.delete(`${state.runId}:${state.request.seq}`)
    const signal = state.killedSignal
    const finalCode = signal != null ? null : code
    if (state.request.syncSab != null) {
      const maxBuffer = state.request.maxBuffer ?? 1024 * 1024
      const meta: NodeExecSyncMeta = {
        code: finalCode,
        signal,
        error: error?.message,
        errorCode: error?.code,
        stdoutTruncated: state.syncStdoutLength > maxBuffer,
        stderrTruncated: state.syncStderrLength > maxBuffer
      }
      const metaBytes = encoder.encode(JSON.stringify(meta))
      const stdout = concatBytes(state.syncStdout)
      const stderr = concatBytes(state.syncStderr)
      const sab = state.request.syncSab
      const bytes = new Uint8Array(sab)
      bytes.set(metaBytes, SYNC_HEADER_BYTES)
      bytes.set(stdout, SYNC_HEADER_BYTES + metaBytes.length)
      bytes.set(stderr, SYNC_HEADER_BYTES + metaBytes.length + stdout.length)
      const header = new Int32Array(sab, 0, 4)
      Atomics.store(header, 1, metaBytes.length)
      Atomics.store(header, 2, stdout.length)
      Atomics.store(header, 3, stderr.length)
      Atomics.store(header, 0, 1)
      Atomics.notify(header, 0)
      return
    }
    if (error != null) {
      state.post({
        type: 'node-host-event',
        id: state.runId,
        seq: state.request.seq,
        event: 'error',
        message: error.message
      })
    }
    state.post({
      type: 'node-host-event',
      id: state.runId,
      seq: state.request.seq,
      event: 'exit',
      code: finalCode,
      signal
    })
  }

  private async startExec(
    request: NodeExecRequest,
    runId: number,
    post: BridgePost
  ): Promise<void> {
    const state: ExecState = {
      runId,
      post,
      request,
      proc: null,
      stdinQueue: [],
      stdinEof: false,
      lineWaiters: [],
      lineBuffer: '',
      killedSignal: null,
      finished: false,
      syncStdout: [],
      syncStderr: [],
      syncStdoutLength: 0,
      syncStderrLength: 0,
      ipcSender: null,
      ipcDisconnector: null
    }
    this.execs.set(`${runId}:${request.seq}`, state)
    const attachProcess = (proc: RunningProcess | null) => {
      state.proc = proc
      if (proc != null) {
        for (const queued of state.stdinQueue.splice(0)) {
          if (queued.startsWith('\0line:')) continue
          proc.writeStdin(queued)
        }
        if (state.stdinEof) proc.closeStdin()
        if (state.killedSignal != null) proc.interrupt()
      }
    }
    try {
      const cwdStat = await zenfsPromises.stat(request.cwd).catch(() => null)
      if (cwdStat == null || !cwdStat.isDirectory()) {
        this.finishExec(state, null, {
          message: `spawn ${request.command} ENOENT: cwd does not exist: ${request.cwd}`,
          code: 'ENOENT'
        })
        return
      }
      if (request.input != null && request.input.length > 0) {
        this.feedStdin(state, decoder.decode(request.input))
      }
      const env: Record<string, string> = {
        HOME: '/home/user',
        USER: 'user',
        ...request.env,
        PWD: request.cwd
      }
      const binDir = `${request.cwd}/node_modules/.bin`
      env.PATH = env.PATH != null && env.PATH !== ''
        ? `${binDir}:${env.PATH}`
        : binDir

      const markStarted = () => {
        if (request.syncSab != null) {
          const header = new Int32Array(request.syncSab, 0, 8)
          Atomics.store(header, 4, 1)
          Atomics.notify(header, 4)
        }
      }
      const isNodeCommand =
        request.fork === true ||
        request.command === 'node' ||
        request.command === 'nodejs' ||
        request.command.endsWith('/node')
      if (isNodeCommand && request.shellCommand == null) {
        markStarted()
        const code = await this.deps.runNestedNode({
          args: request.args,
          cwd: request.cwd,
          env,
          fork: request.fork,
          write: (text) => this.emitOutput(state, 'stdout', encoder.encode(text)),
          writeErr: (text) =>
            this.emitOutput(state, 'stderr', encoder.encode(text)),
          attachProcess,
          onIpc: (message) => {
            state.post({
              type: 'node-host-event',
              id: state.runId,
              seq: request.seq,
              event: 'ipc',
              message
            })
          },
          onIpcDisconnect: () => {
            state.post({
              type: 'node-host-event',
              id: state.runId,
              seq: request.seq,
              event: 'disconnect'
            })
          },
          setIpcSender: (send) => {
            state.ipcSender = send
          },
          setIpcDisconnector: (disconnect) => {
            state.ipcDisconnector = disconnect
          }
        })
        this.finishExec(state, code)
        return
      }

      // シェル委譲。存在しないコマンドはENOENTとして返す
      // （実Nodeのspawnエラー相当。シェルの127表示にしない）
      if (request.shellCommand == null) {
        const exists = await this.commandExists(request, env)
        if (!exists) {
          this.finishExec(state, null, {
            message: `spawn ${request.command} ENOENT`,
            code: 'ENOENT'
          })
          return
        }
      }
      markStarted()
      const shell = new Shell(shellFileSystem, dispatchExternalCommand)
      shell.cwd = request.cwd
      shell.env = env
      const io: ShellIO = {
        write: (text) => this.emitOutput(state, 'stdout', encoder.encode(text)),
        writeErr: (text) =>
          this.emitOutput(state, 'stderr', encoder.encode(text)),
        clear: () => {},
        attachProcess,
        readLine: () =>
          new Promise<string | null>((resolve) => {
            const queuedIndex = state.stdinQueue.findIndex((entry) =>
              entry.startsWith('\0line:')
            )
            if (queuedIndex >= 0) {
              const [entry] = state.stdinQueue.splice(queuedIndex, 1)
              resolve(entry.slice('\0line:'.length))
            } else if (state.stdinEof) {
              resolve(state.lineBuffer !== '' ? state.lineBuffer : null)
              state.lineBuffer = ''
            } else {
              state.lineWaiters.push(resolve)
            }
          }),
        writeRaw: (text) =>
          this.emitOutput(state, 'stdout', encoder.encode(text)),
        setRawInput: () => {},
        terminalSize: () => null,
        stdinIsTerminal: false,
        stdoutIsTerminal: false,
        stderrIsTerminal: false
      }
      const line =
        request.shellCommand ??
        [request.command, ...request.args.map(shellQuote)].join(' ')
      await shell.exec(line, io)
      this.finishExec(state, shell.lastExit)
    } catch (e) {
      this.finishExec(state, null, {
        message: e instanceof Error ? e.message : String(e)
      })
    }
  }

  private async commandExists(
    request: NodeExecRequest,
    env: Record<string, string>
  ): Promise<boolean> {
    const command = request.command
    if (command.includes('/')) {
      const path = command.startsWith('/')
        ? command
        : `${request.cwd}/${command.replace(/^\.\//, '')}`
      const stat = await zenfsPromises.stat(path).catch(() => null)
      return stat != null && !stat.isDirectory()
    }
    // シェルのwhichで解決可否を見る（組み込み・外部・rootfs・PATH）
    const shell = new Shell(shellFileSystem, dispatchExternalCommand)
    shell.cwd = request.cwd
    shell.env = env
    let found = false
    const io: ShellIO = {
      write: (text) => {
        if (text.trim() !== '') found = true
      },
      writeErr: () => {},
      clear: () => {},
      attachProcess: () => {},
      readLine: async () => null
    }
    await shell.exec(`which ${shellQuote(command)}`, io).catch(() => {})
    return found && shell.lastExit === 0
  }

  // --- http疑似サーバ ---

  private async httpListen(
    seq: number,
    serverId: string,
    port: number,
    runId: number,
    post: BridgePost
  ): Promise<void> {
    try {
      const registration = await registerNodeHttpPreview(async (request) => {
        if (this.disposed) {
          return {
            status: 503,
            headers: [['Content-Type', 'text/plain; charset=utf-8']],
            body: encoder.encode('server stopped')
          }
        }
        const reqId = ++this.httpReqSeq
        const body = new Uint8Array(request.body)
        // SW経由ではcontent-length / hostが落ちることがある。
        // body-parserのhasBody判定やexpressのhostname解決のため補う
        const headers = { ...request.headers }
        if (body.length > 0 && headers['content-length'] == null) {
          headers['content-length'] = String(body.length)
        }
        headers.host ??= `localhost:${port}`
        const response = await new Promise<NodeHttpPreviewResponse>(
          (resolve) => {
            const timer = setTimeout(() => {
              this.httpPending.delete(reqId)
              resolve({
                status: 504,
                statusMessage: 'Gateway Timeout',
                headers: [['Content-Type', 'text/plain; charset=utf-8']],
                body: encoder.encode('http handler timeout')
              })
            }, 60000)
            this.httpPending.set(reqId, { resolve, timer, serverId })
            post(
              {
                type: 'node-http-request',
                id: runId,
                serverId,
                reqId,
                method: request.method,
                url: request.url,
                headers,
                body
              },
              [body.buffer as ArrayBuffer]
            )
          }
        )
        return response
      })
      this.httpServers.set(serverId, { registration, port, runId, post })
      if (registration.url != null) {
        this.deps.writeErr(
          t('node.httpListening', { port, url: registration.url })
        )
      } else {
        this.deps.writeErr(t('node.httpPreviewNoSw', { port }))
      }
      post({
        type: 'node-host-response',
        id: runId,
        seq,
        ok: true,
        result: { port, url: registration.url }
      })
    } catch (e) {
      post({
        type: 'node-host-response',
        id: runId,
        seq,
        ok: false,
        error: e instanceof Error ? e.message : String(e)
      })
    }
  }

  private async httpClose(
    seq: number,
    serverId: string,
    runId: number,
    post: BridgePost
  ): Promise<void> {
    const entry = this.httpServers.get(serverId)
    if (entry != null) {
      this.httpServers.delete(serverId)
      await entry.registration.dispose().catch(() => {})
    }
    post({
      type: 'node-host-response',
      id: runId,
      seq,
      ok: true,
      result: {}
    })
  }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}
