// node:child_process の委譲実装（独自Node第2段階）。
//
// 実プロセスは作れないため、ホスト（メインスレッド）へ委譲して
// IDEのシェルエンジンで実行する。シェル組み込み・clang / python /
// npm等の外部コマンド・node（別Worker）がそのまま子プロセスになる。
// 同期版（spawnSync等）はSAB＋Atomics.waitでホスト完了を待つ
// （Workerスレッド内でのみ可能なブロッキング）。
// forkはnodeモジュールを別Workerで実行し、process.sendのIPCを
// ホスト中継で往復させる。
import EventEmitter from 'events'
import streamShim from './node-stream-shim'
import {
  SYNC_HEADER_BYTES,
  type NodeExecRequest,
  type NodeExecSyncMeta,
  type NodeHostMessage,
  type NodeHostReply
} from '../node/host-protocol'

type AnyFn = (...args: any[]) => void

export interface NodeChildProcessDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Buffer: any
  keepAlive: (delta: number) => void
  /** ホストへメッセージを送る */
  post: (message: NodeHostMessage, transfer?: Transferable[]) => void
  runId: () => number
  cwd: () => string
  env: () => Record<string, string>
  /** node_modules/.bin/<name> 等の解決（実在すれば絶対パス） */
  resolveBin: (command: string, cwd: string) => string | null
  /** stdio:'inherit' の出力先 */
  writeStdout: (data: Uint8Array) => void
  writeStderr: (data: Uint8Array) => void
  unsupported: (name: string) => Error
}

interface SpawnOptions {
  cwd?: string
  env?: Record<string, string>
  stdio?: string | unknown[]
  shell?: boolean | string
  detached?: boolean
  timeout?: number
  maxBuffer?: number
  encoding?: string
  input?: string | Uint8Array
  killSignal?: string
  argv0?: string
  uid?: number
  gid?: number
  windowsHide?: boolean
}

let nextPid = 100

export function makeChildProcessModule(deps: NodeChildProcessDeps): {
  module: Record<string, unknown>
  handleReply: (message: NodeHostReply) => void
  killAll: () => void
} {
  const Buffer = deps.Buffer
  const Readable = streamShim.Readable as unknown as new (
    options?: Record<string, unknown>
  ) => any
  const Writable = streamShim.Writable as unknown as new (
    options?: Record<string, unknown>
  ) => any

  let seqCounter = 0
  const children = new Map<number, ChildProcess>()

  class ChildProcess extends EventEmitter {
    pid: number | undefined = undefined
    stdin: any = null
    stdout: any = null
    stderr: any = null
    stdio: unknown[] = []
    exitCode: number | null = null
    signalCode: string | null = null
    killed = false
    connected = false
    spawnfile: string
    spawnargs: string[]
    private seq: number
    private counted = false
    private refed = true
    private exited = false
    private inheritStdout = false
    private inheritStderr = false
    constructor(
      command: string,
      args: string[],
      private options: SpawnOptions,
      private forkMode = false
    ) {
      super()
      this.spawnfile = command
      this.spawnargs = [command, ...args]
      this.seq = ++seqCounter
      children.set(this.seq, this)
      this.pid = nextPid++

      // forkは既定でstdio継承（silent:false相当）
      const stdio = options.stdio ?? (forkMode ? 'inherit' : 'pipe')
      const stdioMode = (index: number): string => {
        if (typeof stdio === 'string') return stdio
        const value = stdio[index]
        return typeof value === 'string' ? value : 'pipe'
      }
      if (stdioMode(0) === 'pipe') {
        const seq = this.seq
        this.stdin = new Writable({
          write: (chunk: unknown, _enc: unknown, cb: AnyFn) => {
            const data =
              typeof chunk === 'string'
                ? new Uint8Array(Buffer.from(chunk))
                : chunk instanceof Uint8Array
                  ? new Uint8Array(chunk)
                  : new Uint8Array(Buffer.from(String(chunk)))
            deps.post(
              { type: 'node-host-stdin', id: deps.runId(), seq, data },
              [data.buffer as ArrayBuffer]
            )
            cb()
          },
          final: (cb: AnyFn) => {
            deps.post({
              type: 'node-host-stdin',
              id: deps.runId(),
              seq,
              eof: true
            })
            cb()
          }
        })
      }
      if (stdioMode(1) === 'pipe') this.stdout = new Readable()
      else if (stdioMode(1) === 'inherit') this.inheritStdout = true
      if (stdioMode(2) === 'pipe') this.stderr = new Readable()
      else if (stdioMode(2) === 'inherit') this.inheritStderr = true
      this.stdio = [this.stdin, this.stdout, this.stderr]
      this.connected = forkMode

      if (!this.counted) {
        this.counted = true
        deps.keepAlive(1)
      }
      this.start(command, args)
    }
    private start(command: string, args: string[]): void {
      const options = this.options
      const cwd = options.cwd ?? deps.cwd()
      const env = options.env ?? deps.env()
      let execCommand = command
      let execArgs = args
      let shellCommand: string | undefined
      if (this.forkMode) {
        execCommand = 'node'
        execArgs = [command, ...args]
      } else if (options.shell != null && options.shell !== false) {
        shellCommand = [command, ...args.map(shellQuote)].join(' ')
      } else {
        // .bin解決: 名前だけのコマンドはnode_modules/.binを優先する
        if (!command.includes('/')) {
          const bin = deps.resolveBin(command, cwd)
          if (bin != null) {
            execCommand = 'node'
            execArgs = [bin, ...args]
          }
        } else if (/\.(js|mjs|cjs|ts|mts|cts)$/.test(command)) {
          execCommand = 'node'
          execArgs = [command, ...args]
        }
      }
      const request: NodeExecRequest = {
        kind: 'exec',
        seq: this.seq,
        command: execCommand,
        args: execArgs,
        shellCommand,
        cwd,
        env: { ...env },
        fork: this.forkMode || undefined,
        input:
          options.input != null
            ? typeof options.input === 'string'
              ? new Uint8Array(Buffer.from(options.input))
              : new Uint8Array(options.input)
            : undefined
      }
      deps.post({ type: 'node-host-request', id: deps.runId(), request })
      queueMicrotask(() => this.emit('spawn'))
      if (options.timeout != null && options.timeout > 0) {
        setTimeout(() => {
          if (!this.exited) this.kill(options.killSignal ?? 'SIGTERM')
        }, options.timeout)
      }
    }
    kill(signal: string = 'SIGTERM'): boolean {
      if (this.exited) return false
      this.killed = true
      deps.post({
        type: 'node-host-kill',
        id: deps.runId(),
        seq: this.seq,
        signal
      })
      return true
    }
    send(
      message: unknown,
      sendHandleOrCb?: unknown,
      _optionsOrCb?: unknown,
      maybeCb?: AnyFn
    ): boolean {
      if (!this.forkMode || !this.connected) return false
      deps.post({
        type: 'node-host-ipc',
        id: deps.runId(),
        seq: this.seq,
        message
      })
      const cb =
        typeof sendHandleOrCb === 'function'
          ? (sendHandleOrCb as AnyFn)
          : typeof _optionsOrCb === 'function'
            ? (_optionsOrCb as AnyFn)
            : maybeCb
      if (cb != null) queueMicrotask(() => cb(null))
      return true
    }
    disconnect(): void {
      if (!this.connected) return
      this.connected = false
      deps.post({
        type: 'node-host-ipc',
        id: deps.runId(),
        seq: this.seq,
        message: { __browserIdeDisconnect: true }
      })
      this.emit('disconnect')
    }
    ref(): this {
      if (!this.refed) {
        this.refed = true
        if (this.counted) deps.keepAlive(1)
      }
      return this
    }
    unref(): this {
      if (this.refed) {
        this.refed = false
        if (this.counted) deps.keepAlive(-1)
      }
      return this
    }
    /** ホストからのイベント処理 */
    handleEvent(message: Extract<NodeHostReply, { type: 'node-host-event' }>): void {
      switch (message.event) {
        case 'stdout':
          if (message.data != null) {
            if (this.inheritStdout) deps.writeStdout(message.data)
            else this.stdout?.push(Buffer.from(message.data))
          }
          break
        case 'stderr':
          if (message.data != null) {
            if (this.inheritStderr) deps.writeStderr(message.data)
            else this.stderr?.push(Buffer.from(message.data))
          }
          break
        case 'ipc':
          this.emit('message', message.message)
          break
        case 'disconnect':
          this.connected = false
          this.emit('disconnect')
          break
        case 'error': {
          const err = new Error(
            typeof message.message === 'string'
              ? message.message
              : 'spawn failed'
          ) as Error & { code?: string }
          err.code = 'ENOENT'
          if (this.listenerCount('error') > 0) this.emit('error', err)
          this.finish(null, null)
          break
        }
        case 'exit':
          this.finish(message.code ?? null, message.signal ?? null)
          break
      }
    }
    private finish(code: number | null, signal: string | null): void {
      if (this.exited) return
      this.exited = true
      this.exitCode = code
      this.signalCode = signal
      this.connected = false
      children.delete(this.seq)
      this.stdout?.push(null)
      this.stderr?.push(null)
      if (this.counted) {
        this.counted = false
        if (this.refed) deps.keepAlive(-1)
      }
      this.emit('exit', code, signal)
      this.emit('close', code, signal)
    }
  }

  function shellQuote(arg: string): string {
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
    return `'${arg.replace(/'/g, `'\\''`)}'`
  }

  function normalizeArgs(
    command: string,
    argsOrOptions: unknown,
    maybeOptions: unknown
  ): { args: string[]; options: SpawnOptions } {
    if (Array.isArray(argsOrOptions)) {
      return {
        args: argsOrOptions.map(String),
        options: (maybeOptions as SpawnOptions) ?? {}
      }
    }
    return {
      args: [],
      options: (argsOrOptions as SpawnOptions) ?? {}
    }
  }

  function spawn(
    command: string,
    argsOrOptions?: unknown,
    maybeOptions?: unknown
  ): ChildProcess {
    const { args, options } = normalizeArgs(command, argsOrOptions, maybeOptions)
    return new ChildProcess(command, args, options)
  }

  function collect(
    child: ChildProcess,
    options: SpawnOptions,
    cb: AnyFn
  ): ChildProcess {
    const stdoutChunks: Uint8Array[] = []
    const stderrChunks: Uint8Array[] = []
    let stdoutLength = 0
    let stderrLength = 0
    const maxBuffer = options.maxBuffer ?? 1024 * 1024
    let overflow: Error | null = null
    child.stdout?.on('data', (chunk: Uint8Array) => {
      stdoutLength += chunk.length
      if (stdoutLength > maxBuffer && overflow == null) {
        overflow = new Error('stdout maxBuffer length exceeded') as Error & {
          code?: string
        }
        ;(overflow as Error & { code?: string }).code =
          'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        child.kill(options.killSignal ?? 'SIGTERM')
      } else {
        stdoutChunks.push(new Uint8Array(chunk))
      }
    })
    child.stderr?.on('data', (chunk: Uint8Array) => {
      stderrLength += chunk.length
      if (stderrLength > maxBuffer && overflow == null) {
        overflow = new Error('stderr maxBuffer length exceeded')
        child.kill(options.killSignal ?? 'SIGTERM')
      } else {
        stderrChunks.push(new Uint8Array(chunk))
      }
    })
    let spawnError: Error | null = null
    child.on('error', (err: Error) => {
      spawnError = err
    })
    child.on('close', (code: number | null, signal: string | null) => {
      const encoding = options.encoding ?? 'utf8'
      const stdoutBuf = Buffer.concat(stdoutChunks.map((c) => Buffer.from(c)))
      const stderrBuf = Buffer.concat(stderrChunks.map((c) => Buffer.from(c)))
      const stdout =
        encoding === 'buffer' ? stdoutBuf : stdoutBuf.toString(encoding)
      const stderr =
        encoding === 'buffer' ? stderrBuf : stderrBuf.toString(encoding)
      if (overflow != null) {
        const err = overflow as Error & Record<string, unknown>
        err.stdout = stdout
        err.stderr = stderr
        cb(err, stdout, stderr)
      } else if (spawnError != null) {
        cb(spawnError, stdout, stderr)
      } else if (code !== 0) {
        const err = new Error(
          `Command failed: ${child.spawnargs.join(' ')}\n${typeof stderr === 'string' ? stderr : ''}`
        ) as Error & Record<string, unknown>
        err.code = code
        err.signal = signal
        err.stdout = stdout
        err.stderr = stderr
        cb(err, stdout, stderr)
      } else {
        cb(null, stdout, stderr)
      }
    })
    // inputはホスト委譲リクエストで送済み。ここではEOFだけ送る
    child.stdin?.end()
    return child
  }

  function exec(
    command: string,
    optionsOrCb?: unknown,
    maybeCb?: unknown
  ): ChildProcess {
    const options =
      typeof optionsOrCb === 'object' && optionsOrCb != null
        ? (optionsOrCb as SpawnOptions)
        : {}
    const cb =
      typeof optionsOrCb === 'function'
        ? (optionsOrCb as AnyFn)
        : (maybeCb as AnyFn)
    const child = new ChildProcess(command, [], { ...options, shell: true })
    if (cb != null) collect(child, options, cb)
    return child
  }

  function execFile(
    file: string,
    argsOrOptions?: unknown,
    optionsOrCb?: unknown,
    maybeCb?: unknown
  ): ChildProcess {
    let args: string[] = []
    let options: SpawnOptions = {}
    let cb: AnyFn | undefined
    if (Array.isArray(argsOrOptions)) args = argsOrOptions.map(String)
    else if (typeof argsOrOptions === 'object' && argsOrOptions != null) {
      options = argsOrOptions as SpawnOptions
    } else if (typeof argsOrOptions === 'function') {
      cb = argsOrOptions as AnyFn
    }
    if (typeof optionsOrCb === 'object' && optionsOrCb != null) {
      options = optionsOrCb as SpawnOptions
    } else if (typeof optionsOrCb === 'function') {
      cb = optionsOrCb as AnyFn
    }
    if (typeof maybeCb === 'function') cb = maybeCb as AnyFn
    const child = new ChildProcess(file, args, options)
    if (cb != null) collect(child, options, cb)
    return child
  }

  function fork(
    modulePath: string,
    argsOrOptions?: unknown,
    maybeOptions?: unknown
  ): ChildProcess {
    const { args, options } = normalizeArgs(
      modulePath,
      argsOrOptions,
      maybeOptions
    )
    return new ChildProcess(modulePath, args, options, true)
  }

  // --- 同期版（SAB＋Atomics.wait） ---

  function runSync(
    command: string,
    args: string[],
    options: SpawnOptions,
    shellCommand?: string
  ): {
    status: number | null
    signal: string | null
    stdout: Uint8Array
    stderr: Uint8Array
    error?: Error
  } {
    if (typeof SharedArrayBuffer === 'undefined') {
      throw deps.unsupported('child_process.spawnSync')
    }
    const maxBuffer = options.maxBuffer ?? 1024 * 1024
    const sab = new SharedArrayBuffer(
      SYNC_HEADER_BYTES + 65536 + maxBuffer * 2
    )
    const cwd = options.cwd ?? deps.cwd()
    let execCommand = command
    let execArgs = args
    if (shellCommand == null) {
      if (!command.includes('/')) {
        const bin = deps.resolveBin(command, cwd)
        if (bin != null) {
          execCommand = 'node'
          execArgs = [bin, ...args]
        }
      } else if (/\.(js|mjs|cjs|ts|mts|cts)$/.test(command)) {
        execCommand = 'node'
        execArgs = [command, ...args]
      }
    }
    const seq = ++seqCounter
    const request: NodeExecRequest = {
      kind: 'exec',
      seq,
      command: execCommand,
      args: execArgs,
      shellCommand,
      cwd,
      env: { ...(options.env ?? deps.env()) },
      input:
        options.input != null
          ? typeof options.input === 'string'
            ? new Uint8Array(Buffer.from(options.input))
            : new Uint8Array(options.input)
          : undefined,
      syncSab: sab,
      maxBuffer
    }
    deps.post({ type: 'node-host-request', id: deps.runId(), request })
    const header = new Int32Array(sab, 0, 4)
    const timeout = options.timeout != null && options.timeout > 0
      ? options.timeout
      : undefined
    const waitResult = Atomics.wait(header, 0, 0, timeout)
    if (waitResult === 'timed-out') {
      deps.post({
        type: 'node-host-kill',
        id: deps.runId(),
        seq,
        signal: options.killSignal ?? 'SIGTERM'
      })
      // 終了書き込みを少し待ってから諦める
      Atomics.wait(header, 0, 0, 5000)
      if (Atomics.load(header, 0) === 0) {
        const err = new Error(
          `spawnSync ${command} ETIMEDOUT`
        ) as Error & { code?: string }
        err.code = 'ETIMEDOUT'
        return {
          status: null,
          signal: options.killSignal ?? 'SIGTERM',
          stdout: new Uint8Array(0),
          stderr: new Uint8Array(0),
          error: err
        }
      }
    }
    const metaLength = Atomics.load(header, 1)
    const stdoutLength = Atomics.load(header, 2)
    const stderrLength = Atomics.load(header, 3)
    const bytes = new Uint8Array(sab)
    const meta = JSON.parse(
      new TextDecoder().decode(
        bytes.slice(SYNC_HEADER_BYTES, SYNC_HEADER_BYTES + metaLength)
      )
    ) as NodeExecSyncMeta
    const stdout = bytes.slice(
      SYNC_HEADER_BYTES + metaLength,
      SYNC_HEADER_BYTES + metaLength + stdoutLength
    )
    const stderr = bytes.slice(
      SYNC_HEADER_BYTES + metaLength + stdoutLength,
      SYNC_HEADER_BYTES + metaLength + stdoutLength + stderrLength
    )
    let error: Error | undefined
    if (meta.error != null) {
      error = new Error(meta.error) as Error & { code?: string }
      ;(error as Error & { code?: string }).code = meta.errorCode
    } else if (meta.stdoutTruncated || meta.stderrTruncated) {
      error = new Error('spawnSync maxBuffer length exceeded') as Error & {
        code?: string
      }
      ;(error as Error & { code?: string }).code =
        'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    }
    return { status: meta.code, signal: meta.signal, stdout, stderr, error }
  }

  function spawnSync(
    command: string,
    argsOrOptions?: unknown,
    maybeOptions?: unknown
  ): Record<string, unknown> {
    const { args, options } = normalizeArgs(command, argsOrOptions, maybeOptions)
    const shellCommand =
      options.shell != null && options.shell !== false
        ? [command, ...args.map(shellQuote)].join(' ')
        : undefined
    const result = runSync(command, args, options, shellCommand)
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    const stderrBuf = Buffer.from(result.stderr)
    return {
      pid: nextPid++,
      output: [null, stdoutBuf, stderrBuf],
      stdout: encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf,
      stderr: encoding != null ? stderrBuf.toString(encoding) : stderrBuf,
      status: result.status,
      signal: result.signal,
      error: result.error
    }
  }

  function execSync(command: string, options: SpawnOptions = {}): unknown {
    const result = runSync(command, [], options, command)
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    if (result.error != null || result.status !== 0) {
      const err = (result.error ??
        new Error(`Command failed: ${command}`)) as Error &
        Record<string, unknown>
      err.status = result.status
      err.signal = result.signal
      err.stdout =
        encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
      err.stderr =
        encoding != null
          ? Buffer.from(result.stderr).toString(encoding)
          : Buffer.from(result.stderr)
      err.output = [null, err.stdout, err.stderr]
      throw err
    }
    return encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
  }

  function execFileSync(
    file: string,
    argsOrOptions?: unknown,
    maybeOptions?: unknown
  ): unknown {
    const { args, options } = normalizeArgs(file, argsOrOptions, maybeOptions)
    const result = runSync(file, args, options)
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    if (result.error != null || result.status !== 0) {
      const err = (result.error ??
        new Error(`Command failed: ${file}`)) as Error &
        Record<string, unknown>
      err.status = result.status
      err.signal = result.signal
      err.stdout =
        encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
      err.stderr =
        encoding != null
          ? Buffer.from(result.stderr).toString(encoding)
          : Buffer.from(result.stderr)
      throw err
    }
    return encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
  }

  return {
    module: {
      spawn,
      exec,
      execFile,
      fork,
      spawnSync,
      execSync,
      execFileSync,
      ChildProcess
    },
    handleReply: (message) => {
      if (message.type === 'node-host-event') {
        children.get(message.seq)?.handleEvent(message)
      }
    },
    killAll: () => {
      for (const child of [...children.values()]) child.kill('SIGTERM')
    }
  }
}
