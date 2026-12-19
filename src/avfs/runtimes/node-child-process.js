// node:child_process（avfs Node）。
//
// 実行経路は3つ:
// 1. spawn 委譲（ProcessManager）: 実行ファイル（ELF/wasm/.js/.py/
//    shebang）・node スクリプト・python スクリプト・node -e /
//    python -c 等の仮想ランタイム。子は共有 FS を直接見る別
//    プロセスで、同期版（spawnSync 等）もここで実現する
//    （親がブロックしても子と FS デーモンは別 Worker のため
//    デッドロックしない。nested Worker 経路との決定的な違い）。
// 2. ホスト委譲（NodeHostBridge → IDE シェルエンジン）: shell:true /
//    exec() のコマンド文字列、シェル組み込み（echo/ls/cat 等）、
//    clang/npm/pip/java 等の外部コマンド。legacy と同じ意味論。
// 3. nested Worker（spawnHost）: fork（IPC 付き）と、spawn 委譲が
//    無い環境での node 実行。
//
// spawn 委譲で ENOENT/ENOEXEC/EAGAIN になったコマンドは、
// ホスト委譲があればそちらへフォールバックする（legacy では
// 全コマンドがシェル経由だったため）。
import { EventEmitter } from './node-events.js'
import streamModule from './node-stream.js'

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis)
const nativeSetInterval = globalThis.setInterval.bind(globalThis)
const nativeClearInterval = globalThis.clearInterval.bind(globalThis)

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const SIGNAL_NUMBERS = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5,
  SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
  SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15
}
const SIGNAL_NAMES = Object.fromEntries(
  Object.entries(SIGNAL_NUMBERS).map(([name, num]) => [num, name]))

// シェル組み込み＋IDE 外部コマンド。spawn 委譲（ファイル解決）では
// 見つからないため、ホスト委譲があれば最初からそちらへ回す。
const HOST_COMMANDS = new Set([
  'help', 'echo', 'printf', 'pwd', 'whoami', 'date', 'true', 'false',
  'clear', 'env', 'export', 'ls', 'cat', 'grep', 'wc', 'head', 'tail',
  'cd', 'mkdir', 'touch', 'rm', 'cp', 'mv', 'ln', 'tree', 'alias',
  'unalias', 'source', '.', 'bash', 'sh', 'exit', 'which', 'chmod',
  'test', '[', 'exec', 'dirname', 'basename', 'jobs', 'fg', 'bg',
  'wait', 'kill',
  'clang', 'clang++', 'wasm-ld', 'npm', 'npx', 'pip', 'pip3',
  'java', 'javac', 'elf', 'dpkg', 'apt', 'apt-get', 'man', 'git'
])

function shellQuote(arg) {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** 単純なシェル文字列を単語へ割る（クォート対応。演算子は null）。 */
export function splitShellCommand(command) {
  const parts = []
  let current = ''
  let quote = null
  let hasCurrent = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote != null) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i]
      } else current += c
      continue
    }
    if (c === '"' || c === "'") { quote = c; hasCurrent = true; continue }
    if (c === '\\' && i + 1 < command.length) {
      current += command[++i]
      hasCurrent = true
      continue
    }
    if (/\s/.test(c)) {
      if (hasCurrent || current !== '') {
        parts.push(current)
        current = ''
        hasCurrent = false
      }
      continue
    }
    if ('|&;<>$`\n'.includes(c)) return null
    current += c
    hasCurrent = true
  }
  if (quote != null) return null
  if (hasCurrent || current !== '') parts.push(current)
  return parts
}

function normalizeArgs(argsOrOptions, maybeOptions) {
  if (Array.isArray(argsOrOptions)) {
    return {
      args: argsOrOptions.map(String),
      options: maybeOptions ?? {}
    }
  }
  return { args: [], options: argsOrOptions ?? {} }
}

function stdioModes(options, forkMode) {
  const stdio = options.stdio ?? (forkMode
    ? (options.silent ? 'pipe' : 'inherit')
    : 'pipe')
  const mode = (index) => {
    if (typeof stdio === 'string') return stdio
    const value = stdio[index]
    if (typeof value === 'string') return value
    if (value === 'ipc') return 'ipc'
    return 'pipe'
  }
  const normalize = (m) => m === 'ignore' ? 'ignore' : m
  return [normalize(mode(0)), normalize(mode(1)), normalize(mode(2))]
}

/**
 * deps:
 * - Buffer, fsSync, getCwd, getEnv, trackActive
 * - spawnHost(spec): nested Worker 起動（fork / node フォールバック）
 * - spawnClient: SpawnClient（spawn 委譲）。無ければ null
 * - hostClient: createHostClient の戻り値。無ければ null
 * - writeStdout/writeStderr(bytes): stdio inherit の出力先
 */
export function createChildProcess(deps) {
  const Buffer = deps.Buffer
  const Readable = streamModule.Readable
  const Writable = streamModule.Writable
  const pathResolve = (cwd, p) => {
    const joined = String(p).startsWith('/') ? String(p) : `${cwd}/${p}`
    const parts = []
    for (const part of joined.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    return `/${parts.join('/')}`
  }
  const resolveCwd = (options) =>
    pathResolve(deps.getCwd(), options.cwd ?? deps.getCwd())
  const resolveEnv = (options) => ({ ...(options.env ?? deps.getEnv()) })

  function resolveBin(command, cwd) {
    let dir = cwd
    for (;;) {
      const candidate =
        `${dir === '/' ? '' : dir}/node_modules/.bin/${command}`
      try {
        if (deps.fsSync.stat(candidate).kind === 'file') return candidate
      } catch { /* 次へ */ }
      if (dir === '/') return null
      dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
    }
  }

  // --- 実行計画 ---
  // plan: {kind:'delegation', spec} | {kind:'nested', spec} |
  //       {kind:'host', request} | {kind:'error', error}
  function plan(command, args, options, forkMode) {
    const cwd = resolveCwd(options)
    const env = resolveEnv(options)
    const input = options.input != null
      ? (typeof options.input === 'string'
          ? encoder.encode(options.input)
          : new Uint8Array(options.input))
      : undefined

    if (forkMode) {
      return {
        kind: 'nested',
        spec: {
          scriptPath: pathResolve(cwd, command),
          argv: args, cwd, env, ipc: true, input
        }
      }
    }

    if (options.shell != null && options.shell !== false) {
      const shellCommand = args.length > 0
        ? [command, ...args.map(shellQuote)].join(' ')
        : command
      if (deps.spawnClient != null) {
        // manager の commandRunner（シェルエンジン）で実行する
        return {
          kind: 'delegation',
          spec: {
            path: command, argv: [command, ...args],
            shellCommand, cwd, env, input
          },
          fallbackHost: deps.hostClient != null
            ? { command, args, shellCommand, cwd, env, input } : null
        }
      }
      if (deps.hostClient != null) {
        return {
          kind: 'host',
          request: { command, args, shellCommand, cwd, env, input }
        }
      }
      const parts = splitShellCommand(shellCommand)
      if (parts == null || parts.length === 0) {
        return {
          kind: 'error',
          error: unsupportedShellError(shellCommand)
        }
      }
      return plan(parts[0], parts.slice(1), { ...options, shell: false },
        false)
    }

    if (deps.spawnClient != null) {
      // manager が組み込み実行系（node/python/clang/java/pip/elf）→
      // PATH 実行ファイル → commandRunner（シェル組み込み・npm 等）
      // の順で解決する。ここでは .bin と、manager の組み込み解決が
      // 扱わない node の形（-p / REPL / 未知オプション）だけ補う。
      if (!command.includes('/')) {
        const bin = resolveBin(command, cwd)
        if (bin != null) {
          return {
            kind: 'delegation',
            spec: { path: bin, argv: [bin, ...args], cwd, env, input }
          }
        }
      }
      const isNodeCmd = command === 'node' || command === 'nodejs' ||
        command.endsWith('/node')
      if (isNodeCmd) {
        const first = args[0]
        if (first === '-p' || first === '--print') {
          const code = 'Promise.resolve((async () => (' +
            (args[1] ?? '') + '))())' +
            '.then((v) => { if (v !== undefined) ' +
            "console.log(require('util').inspect(v)) })"
          return {
            kind: 'delegation',
            spec: {
              path: 'node', argv: ['node', '-e', code, ...args.slice(2)],
              cwd, env, input
            }
          }
        }
        if (first == null) {
          return {
            kind: 'delegation',
            spec: {
              runtime: 'node', code: "require('repl').start()",
              filename: `${cwd}/[repl]`, argv: [], cwd, env, input
            }
          }
        }
        if (first.startsWith('-') && first !== '-e' &&
            first !== '--eval' && first !== '-v' && first !== '--version') {
          return {
            kind: 'delegation',
            spec: {
              runtime: 'node',
              code: `console.error('node: unknown option: ' + ` +
                `${JSON.stringify(first)}); process.exitCode = 9`,
              filename: `${cwd}/[eval]`, argv: [], cwd, env, input
            }
          }
        }
      }
      return {
        kind: 'delegation',
        spec: { path: command, argv: [command, ...args], cwd, env, input },
        fallbackHost: deps.hostClient != null
          ? { command, args, cwd, env, input } : null
      }
    }

    const isNode = command === 'node' || command === 'nodejs' ||
      command.endsWith('/node')
    if (isNode) return planNode(args, options, cwd, env, input)

    const isPython = command === 'python' || command === 'python3' ||
      /^python[0-9.]+$/.test(command) || command.endsWith('/python') ||
      command.endsWith('/python3')
    if (isPython) return planPython(args, options, cwd, env, input)

    // スクリプトファイル直接指定
    if (/\.(js|mjs|cjs)$/.test(command)) {
      const script = pathResolve(cwd, command)
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: { path: script, argv: [script, ...args], cwd, env, input }
        }
      }
      return {
        kind: 'nested',
        spec: { scriptPath: script, argv: args, cwd, env, ipc: false, input }
      }
    }
    if (/\.py$/.test(command)) {
      const script = pathResolve(cwd, command)
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: { path: script, argv: [script, ...args], cwd, env, input }
        }
      }
      if (deps.hostClient != null) {
        return {
          kind: 'host',
          request: { command: 'python', args: [script, ...args], cwd, env, input }
        }
      }
      return { kind: 'error', error: noBackendError(command) }
    }

    // node_modules/.bin 解決（legacy と同じく名前だけのコマンド優先）
    if (!command.includes('/')) {
      const bin = resolveBin(command, cwd)
      if (bin != null) {
        if (deps.spawnClient != null) {
          return {
            kind: 'delegation',
            spec: { path: bin, argv: [bin, ...args], cwd, env, input }
          }
        }
        return {
          kind: 'nested',
          spec: { scriptPath: bin, argv: args, cwd, env, ipc: false, input }
        }
      }
      if (HOST_COMMANDS.has(command) && deps.hostClient != null) {
        return {
          kind: 'host',
          request: { command, args, cwd, env, input }
        }
      }
    }

    // 一般コマンド: spawn 委譲（PATH 解決は manager）→ ホスト委譲
    if (deps.spawnClient != null) {
      return {
        kind: 'delegation',
        spec: { path: command, argv: [command, ...args], cwd, env, input },
        fallbackHost: deps.hostClient != null
          ? { command, args, cwd, env, input } : null
      }
    }
    if (deps.hostClient != null) {
      return {
        kind: 'host',
        request: { command, args, cwd, env, input }
      }
    }
    return { kind: 'error', error: enoentError(command) }
  }

  function planNode(args, options, cwd, env, input) {
    const first = args[0]
    if (first === '-e' || first === '--eval' ||
        first === '-p' || first === '--print') {
      let code = args[1] ?? ''
      if (first === '-p' || first === '--print') {
        code = 'Promise.resolve((async () => (' + code + '))())' +
          '.then((v) => { if (v !== undefined) ' +
          "console.log(require('util').inspect(v)) })"
      }
      const rest = args.slice(2)
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: {
            runtime: 'node', code, filename: `${cwd}/[eval]`,
            argv: rest, cwd, env, input
          }
        }
      }
      return {
        kind: 'nested',
        spec: { code, filename: `${cwd}/[eval]`, argv: rest, cwd, env, ipc: false, input }
      }
    }
    if (first === '-v' || first === '--version') {
      const code = 'console.log(process.version)'
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: {
            runtime: 'node', code, filename: `${cwd}/[eval]`,
            argv: [], cwd, env, input
          }
        }
      }
      return {
        kind: 'nested',
        spec: { code, filename: `${cwd}/[eval]`, argv: [], cwd, env, ipc: false, input }
      }
    }
    if (first == null) {
      // 引数なし node: REPL（stdin がパイプなら repl 実装が
      // 行評価して EOF で終わる）
      const code = "require('repl').start()"
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: {
            runtime: 'node', code, filename: `${cwd}/[repl]`,
            argv: [], cwd, env, input
          }
        }
      }
      return {
        kind: 'nested',
        spec: { code, filename: `${cwd}/[repl]`, argv: [], cwd, env, ipc: false, input }
      }
    }
    if (first.startsWith('-')) {
      // 未知オプション等はホスト委譲（legacy Node のエラー表示）か
      // 仮想ランタイムでエラーにする
      const code =
        `console.error('node: unknown option: ' + ` +
        `${JSON.stringify(first)}); process.exitCode = 9`
      if (deps.spawnClient != null) {
        return {
          kind: 'delegation',
          spec: {
            runtime: 'node', code, filename: `${cwd}/[eval]`,
            argv: [], cwd, env, input
          }
        }
      }
      return {
        kind: 'nested',
        spec: { code, filename: `${cwd}/[eval]`, argv: [], cwd, env, ipc: false, input }
      }
    }
    const script = pathResolve(cwd, first)
    if (deps.spawnClient != null) {
      return {
        kind: 'delegation',
        spec: {
          path: script, argv: [script, ...args.slice(1)], cwd, env, input
        },
        // スクリプト不存在はホスト側の Cannot find module 表示へ
        fallbackHost: deps.hostClient != null
          ? { command: 'node', args, cwd, env, input } : null
      }
    }
    return {
      kind: 'nested',
      spec: {
        scriptPath: script, argv: args.slice(1), cwd, env,
        ipc: false, input
      }
    }
  }

  function planPython(args, options, cwd, env, input) {
    if (deps.spawnClient == null) {
      if (deps.hostClient != null) {
        return {
          kind: 'host',
          request: { command: 'python', args, cwd, env, input }
        }
      }
      return { kind: 'error', error: noBackendError('python') }
    }
    const first = args[0]
    if (first != null && !first.startsWith('-')) {
      const script = pathResolve(cwd, first)
      return {
        kind: 'delegation',
        spec: {
          path: script, argv: [script, ...args.slice(1)], cwd, env, input
        },
        fallbackHost: deps.hostClient != null
          ? { command: 'python', args, cwd, env, input } : null
      }
    }
    // -c / -m / --version / REPL（引数なし）は仮想ランタイム。
    // python Worker が argv を legacy と同じく解釈する
    return {
      kind: 'delegation',
      spec: { runtime: 'python', code: '', argv: args, cwd, env, input }
    }
  }

  function enoentError(command) {
    const err = new Error(`spawn ${command} ENOENT`)
    err.code = 'ENOENT'
    err.errno = -2
    err.syscall = `spawn ${command}`
    err.path = command
    return err
  }
  function noBackendError(command) {
    const err = new Error(
      `ERR_NOT_SUPPORTED: child_process '${command}' の起動先が無い環境`)
    err.code = 'ERR_NOT_SUPPORTED'
    return err
  }
  function unsupportedShellError(shellCommand) {
    const err = new Error(
      'ERR_NOT_SUPPORTED: シェル演算子を含むコマンドはホスト委譲が' +
      `必要な環境でのみ実行できる: ${shellCommand}`)
    err.code = 'ERR_NOT_SUPPORTED'
    return err
  }

  // --- ChildProcess ---

  class ChildProcess extends EventEmitter {
    constructor(command, args, options, forkMode = false) {
      super()
      this.spawnfile = command
      this.spawnargs = [command, ...args]
      this.pid = undefined
      this.exitCode = null
      this.signalCode = null
      this.killed = false
      this.connected = forkMode
      this._options = options
      this._forkMode = forkMode
      this._exited = false
      this._backend = null
      this._done = deps.trackActive?.() ?? null
      this._refed = true

      const modes = stdioModes(options, forkMode)
      this._modes = modes
      this.stdin = modes[0] === 'pipe'
        ? new Writable({
            write: (chunk, _enc, cb) => {
              this._backend?.writeStdin(
                chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk)))
              cb()
            },
            final: (cb) => {
              this._backend?.closeStdin()
              cb()
            }
          })
        : null
      this.stdout = modes[1] === 'pipe' ? new Readable() : null
      this.stderr = modes[2] === 'pipe' ? new Readable() : null
      this.stdio = [this.stdin, this.stdout, this.stderr]

      if (options.timeout != null && options.timeout > 0) {
        this._timeoutTimer = nativeSetTimeout(() => {
          if (!this._exited) this.kill(options.killSignal ?? 'SIGTERM')
        }, options.timeout)
        this._timeoutTimer.unref?.()
      }
      this._launch(command, args)
    }
    _pushStdout(bytes) {
      if (this._modes[1] === 'pipe') this.stdout.push(Buffer.from(bytes))
      else if (this._modes[1] === 'inherit') deps.writeStdout?.(bytes)
    }
    _pushStderr(bytes) {
      if (this._modes[2] === 'pipe') this.stderr.push(Buffer.from(bytes))
      else if (this._modes[2] === 'inherit') deps.writeStderr?.(bytes)
    }
    _finish(code, signal) {
      if (this._exited) return
      this._exited = true
      this.exitCode = code
      this.signalCode = signal
      this.connected = false
      if (this._timeoutTimer != null) nativeClearTimeout(this._timeoutTimer)
      this.stdout?.push(null)
      this.stderr?.push(null)
      this._done?.()
      this._done = null
      // stdio の data 排出（microtask）より後に exit/close を出す。
      // 同期に出すと close ハンドラで蓄積データが空になる
      queueMicrotask(() => {
        this.emit('exit', code, signal)
        this.emit('close', code, signal)
      })
    }
    _fail(error) {
      if (this._failed || this._exited) return
      this._failed = true
      // Node と同じく error の後に close が来る
      queueMicrotask(() => {
        if (this.listenerCount('error') > 0) this.emit('error', error)
        this._finish(null, null)
      })
    }
    _launch(command, args) {
      const planned = plan(command, args, this._options, this._forkMode)
      try {
        this._backend = launchPlanned(planned, this)
      } catch (e) {
        if (planned.fallbackHost != null &&
            ['ENOENT', 'ENOEXEC', 'EAGAIN', 'ENOTDIR'].includes(e?.code)) {
          try {
            this._backend = launchHost(planned.fallbackHost, this)
            queueMicrotask(() => this.emit('spawn'))
            return
          } catch { /* 元のエラーを出す */ }
        }
        this._fail(e instanceof Error ? e : new Error(String(e)))
        return
      }
      if (planned.kind === 'error') {
        this._fail(planned.error)
        return
      }
      queueMicrotask(() => this.emit('spawn'))
      // input は stdin パイプ経由で流して閉じる（collect 側の
      // stdin.end() と二重になっても Writable が吸収する）
      if (this._options.input != null && this.stdin != null) {
        this.stdin.end(this._options.input)
      }
    }
    kill(signal = 'SIGTERM') {
      if (this._exited) return false
      this.killed = true
      this._backend?.kill(signal)
      return true
    }
    send(message, sendHandleOrCb, _optionsOrCb, maybeCb) {
      if (!this.connected || this._backend?.sendIpc == null) return false
      this._backend.sendIpc(message)
      const cb = typeof sendHandleOrCb === 'function'
        ? sendHandleOrCb
        : typeof _optionsOrCb === 'function' ? _optionsOrCb : maybeCb
      if (cb != null) queueMicrotask(() => cb(null))
      return true
    }
    disconnect() {
      if (!this.connected) return
      this.connected = false
      this._backend?.disconnect?.()
      this.emit('disconnect')
    }
    ref() {
      if (!this._refed && !this._exited) {
        this._refed = true
        this._done = deps.trackActive?.() ?? null
      }
      return this
    }
    unref() {
      if (this._refed) {
        this._refed = false
        this._done?.()
        this._done = null
      }
      return this
    }
  }

  function launchPlanned(planned, child) {
    switch (planned.kind) {
      case 'delegation': return launchDelegation(planned.spec, child)
      case 'nested': return launchNested(planned.spec, child)
      case 'host': return launchHost(planned.request, child)
      default: return null
    }
  }

  // --- 経路1: spawn 委譲 ---

  function launchDelegation(spec, child) {
    const wantStdinPipe = child._modes[0] === 'pipe' || spec.input != null
    const handle = deps.spawnClient.spawn({
      path: spec.path,
      runtime: spec.runtime,
      code: spec.code,
      filename: spec.filename,
      shellCommand: spec.shellCommand,
      argv: spec.argv,
      cwd: spec.cwd,
      env: spec.env,
      stdin: wantStdinPipe ? 'pipe' : 'null',
      stdout: 'pipe',
      stderr: 'pipe'
    })
    child.pid = handle.pid
    let killedSignal = null
    let exitResult = null
    let exitAt = 0
    const stdinQueue = []
    let stdinCloseRequested = spec.input != null && child._modes[0] !== 'pipe'
    if (spec.input != null && child._modes[0] !== 'pipe') {
      stdinQueue.push(spec.input)
    }
    const pumpStdin = () => {
      if (handle.stdin == null) return
      while (stdinQueue.length > 0) {
        let written
        try {
          written = handle.stdin.writeAvailable(stdinQueue[0])
        } catch {
          stdinQueue.length = 0
          return
        }
        if (written === 0) break
        if (written >= stdinQueue[0].length) stdinQueue.shift()
        else stdinQueue[0] = stdinQueue[0].subarray(written)
      }
      if (stdinQueue.length === 0 && stdinCloseRequested) {
        handle.stdin.close()
      }
    }
    const drain = (reader, push) => {
      if (reader == null) return true
      for (;;) {
        const chunk = reader.readAvailable(65536)
        if (chunk.length === 0) break
        push(chunk)
      }
      return reader.eof
    }
    const timer = nativeSetInterval(() => {
      pumpStdin()
      const outEof = drain(handle.stdout, (c) => child._pushStdout(c))
      const errEof = drain(handle.stderr, (c) => child._pushStderr(c))
      if (exitResult == null) {
        try {
          exitResult = deps.spawnClient.wait(handle.pid, { nohang: true })
        } catch {
          exitResult = { pid: handle.pid, code: null, signal: null }
        }
        if (exitResult != null) exitAt = Date.now()
      }
      if (exitResult != null &&
          ((outEof && errEof) || Date.now() - exitAt > 2000)) {
        nativeClearInterval(timer)
        handle.stdout?.close()
        handle.stderr?.close()
        handle.stdin?.close()
        const signal = killedSignal ??
          (exitResult.signal != null
            ? SIGNAL_NAMES[exitResult.signal] ?? null : null)
        child._finish(signal != null ? null : exitResult.code, signal)
      }
    }, 5)
    return {
      writeStdin(data) {
        stdinQueue.push(
          data instanceof Uint8Array ? data : encoder.encode(String(data)))
        pumpStdin()
      },
      closeStdin() {
        stdinCloseRequested = true
        pumpStdin()
      },
      kill(signal = 'SIGTERM') {
        killedSignal = signal
        try {
          deps.spawnClient.kill(
            handle.pid, SIGNAL_NUMBERS[signal] ?? 15)
        } catch { /* 既に終了 */ }
      }
    }
  }

  // --- 経路2: ホスト委譲 ---

  function launchHost(request, child) {
    const handle = deps.hostClient.exec(request, {
      onStdout: (data) => child._pushStdout(
        data instanceof Uint8Array ? data : encoder.encode(String(data))),
      onStderr: (data) => child._pushStderr(
        data instanceof Uint8Array ? data : encoder.encode(String(data))),
      onIpc: (message) => child.emit('message', message),
      onDisconnect: () => {
        child.connected = false
        child.emit('disconnect')
      },
      onError: (err) => {
        if (child.listenerCount('error') > 0) child.emit('error', err)
        child._spawnError = err
      },
      onExit: (code, signal) => child._finish(code, signal)
    })
    // ホスト側 pid は返らないため仮 pid（legacy と同じ扱い）
    child.pid = nextFakePid++
    return {
      writeStdin: (data) => handle.writeStdin(data),
      closeStdin: () => handle.closeStdin(),
      kill: (signal) => handle.kill(signal),
      sendIpc: (message) => handle.sendIpc(message),
      disconnect: () => handle.disconnect()
    }
  }
  let nextFakePid = 100

  // --- 経路3: nested Worker（fork 等） ---

  function launchNested(spec, child) {
    if (deps.spawnHost == null) throw noBackendError('node')
    let code = spec.code
    let filename = spec.filename
    if (code == null) {
      filename = spec.scriptPath
      code = decoder.decode(deps.fsSync.readFile(filename))
    }
    const handle = deps.spawnHost({
      code,
      filename,
      argv: spec.argv,
      cwd: spec.cwd,
      env: spec.env,
      ipc: spec.ipc ?? false,
      stdinData: spec.input != null && child._modes[0] !== 'pipe'
        ? decoder.decode(spec.input) : undefined
    })
    child.pid = handle.pid
    handle.onStdout((data) => child._pushStdout(
      typeof data === 'string' ? encoder.encode(data) : data))
    handle.onStderr((data) => child._pushStderr(
      typeof data === 'string' ? encoder.encode(data) : data))
    handle.onMessage?.((data) => child.emit('message', data))
    handle.onExit((code) => child._finish(code, null))
    return {
      writeStdin: (data) => handle.writeStdin(decoder.decode(data)),
      closeStdin: () => handle.closeStdin(),
      kill: () => handle.kill(),
      sendIpc: (message) => handle.postMessage(message),
      disconnect: () => handle.postMessage(
        { __codeStaticDisconnect: true })
    }
  }

  // --- 非同期 API ---

  function spawn(command, argsOrOptions, maybeOptions) {
    const { args, options } = normalizeArgs(argsOrOptions, maybeOptions)
    return new ChildProcess(String(command), args, options)
  }

  function collect(child, options, cb) {
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutLength = 0
    let stderrLength = 0
    const maxBuffer = options.maxBuffer ?? 1024 * 1024
    let overflow = null
    child.stdout?.on('data', (chunk) => {
      stdoutLength += chunk.length
      if (stdoutLength > maxBuffer && overflow == null) {
        overflow = new Error('stdout maxBuffer length exceeded')
        overflow.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        child.kill(options.killSignal ?? 'SIGTERM')
      } else {
        stdoutChunks.push(new Uint8Array(chunk))
      }
    })
    child.stderr?.on('data', (chunk) => {
      stderrLength += chunk.length
      if (stderrLength > maxBuffer && overflow == null) {
        overflow = new Error('stderr maxBuffer length exceeded')
        overflow.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        child.kill(options.killSignal ?? 'SIGTERM')
      } else {
        stderrChunks.push(new Uint8Array(chunk))
      }
    })
    let spawnError = null
    child.on('error', (err) => { spawnError = err })
    child.on('close', (code, signal) => {
      const encoding = options.encoding ?? 'utf8'
      const stdoutBuf = Buffer.concat(stdoutChunks.map((c) => Buffer.from(c)))
      const stderrBuf = Buffer.concat(stderrChunks.map((c) => Buffer.from(c)))
      const stdout = encoding === 'buffer'
        ? stdoutBuf : stdoutBuf.toString(encoding)
      const stderr = encoding === 'buffer'
        ? stderrBuf : stderrBuf.toString(encoding)
      if (overflow != null) {
        overflow.stdout = stdout
        overflow.stderr = stderr
        cb(overflow, stdout, stderr)
      } else if (spawnError != null) {
        cb(spawnError, stdout, stderr)
      } else if (code !== 0) {
        const err = new Error(
          `Command failed: ${child.spawnargs.join(' ')}\n` +
          `${typeof stderr === 'string' ? stderr : ''}`)
        err.code = code
        err.signal = signal
        err.stdout = stdout
        err.stderr = stderr
        cb(err, stdout, stderr)
      } else {
        cb(null, stdout, stderr)
      }
    })
    // input は _launch で流し済み。stdin が残っていれば EOF を送る
    if (options.input == null) child.stdin?.end()
    return child
  }

  function exec(command, optionsOrCb, maybeCb) {
    const options = typeof optionsOrCb === 'object' && optionsOrCb != null
      ? optionsOrCb : {}
    const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
    // exec はシェル文字列。plan の shell 経路がホスト委譲 /
    // 単純分割 / 明示エラーを振り分ける
    const child = new ChildProcess(
      String(command), [], { ...options, shell: true })
    if (cb != null) collect(child, options, cb)
    else if (options.input == null) child.stdin?.end()
    return child
  }

  function execFile(file, argsOrOptions, optionsOrCb, maybeCb) {
    let args = []
    let options = {}
    let cb
    if (Array.isArray(argsOrOptions)) args = argsOrOptions.map(String)
    else if (typeof argsOrOptions === 'object' && argsOrOptions != null) {
      options = argsOrOptions
    } else if (typeof argsOrOptions === 'function') cb = argsOrOptions
    if (typeof optionsOrCb === 'object' && optionsOrCb != null) {
      options = optionsOrCb
    } else if (typeof optionsOrCb === 'function') cb = optionsOrCb
    if (typeof maybeCb === 'function') cb = maybeCb
    const child = new ChildProcess(String(file), args, options)
    if (cb != null) collect(child, options, cb)
    else if (options.input == null) child.stdin?.end()
    return child
  }

  function fork(modulePath, argsOrOptions, maybeOptions) {
    const { args, options } = normalizeArgs(argsOrOptions, maybeOptions)
    return new ChildProcess(String(modulePath), args, options, true)
  }

  // --- 同期 API ---

  function runSyncPlanned(planned, command, options) {
    if (planned.kind === 'error') {
      return {
        status: null, signal: null,
        stdout: new Uint8Array(0), stderr: new Uint8Array(0),
        error: planned.error
      }
    }
    if (planned.kind === 'delegation') {
      try {
        return runDelegationSync(planned.spec, options)
      } catch (e) {
        if (planned.fallbackHost != null &&
            ['ENOENT', 'ENOEXEC', 'EAGAIN', 'ENOTDIR'].includes(e?.code)) {
          return deps.hostClient.runSync(planned.fallbackHost, {
            timeout: options.timeout,
            killSignal: options.killSignal,
            maxBuffer: options.maxBuffer
          })
        }
        return {
          status: null, signal: null,
          stdout: new Uint8Array(0), stderr: new Uint8Array(0),
          error: e instanceof Error ? e : new Error(String(e))
        }
      }
    }
    if (planned.kind === 'host') {
      return deps.hostClient.runSync(planned.request, {
        timeout: options.timeout,
        killSignal: options.killSignal,
        maxBuffer: options.maxBuffer
      })
    }
    // nested 経路は親をブロックすると FS プロキシが止まるため不可
    const err = new Error(
      'ERR_NOT_SUPPORTED: 同期 child_process は spawn 委譲または' +
      'ホスト委譲が必要（nested Worker 経路ではデッドロックするため）')
    err.code = 'ERR_NOT_SUPPORTED'
    return {
      status: null, signal: null,
      stdout: new Uint8Array(0), stderr: new Uint8Array(0),
      error: err
    }
  }

  function runDelegationSync(spec, options) {
    const maxBuffer = options.maxBuffer ?? 1024 * 1024
    const modes = stdioModes(options, false)
    const handle = deps.spawnClient.spawn({
      path: spec.path,
      runtime: spec.runtime,
      code: spec.code,
      filename: spec.filename,
      shellCommand: spec.shellCommand,
      argv: spec.argv,
      cwd: spec.cwd,
      env: spec.env,
      stdin: spec.input != null ? 'pipe' : 'null',
      stdout: 'pipe',
      stderr: 'pipe'
    })
    if (spec.input != null && handle.stdin != null) {
      try {
        handle.stdin.write(spec.input)
      } catch { /* 子が先に終了（EPIPE） */ }
      handle.stdin.close()
    }
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutLength = 0
    let stderrLength = 0
    let truncated = false
    const drain = (reader, chunks, isStdout) => {
      if (reader == null) return true
      for (;;) {
        const chunk = reader.readAvailable(65536)
        if (chunk.length === 0) break
        if (isStdout) {
          stdoutLength += chunk.length
          if (stdoutLength <= maxBuffer) chunks.push(chunk)
          else truncated = true
        } else {
          stderrLength += chunk.length
          if (stderrLength <= maxBuffer) chunks.push(chunk)
          else truncated = true
        }
      }
      return reader.eof
    }
    const deadline = options.timeout != null && options.timeout > 0
      ? Date.now() + options.timeout : null
    const dummy = new Int32Array(new SharedArrayBuffer(4))
    let result = null
    let killedSignal = null
    for (;;) {
      const outEof = drain(handle.stdout, stdoutChunks, true)
      const errEof = drain(handle.stderr, stderrChunks, false)
      if (result == null) {
        try {
          result = deps.spawnClient.wait(handle.pid, { nohang: true })
        } catch {
          result = { pid: handle.pid, code: null, signal: null }
        }
      }
      if (result != null && outEof && errEof) break
      if (deadline != null && Date.now() > deadline &&
          killedSignal == null) {
        killedSignal = options.killSignal ?? 'SIGTERM'
        try {
          deps.spawnClient.kill(
            handle.pid, SIGNAL_NUMBERS[killedSignal] ?? 15)
        } catch { /* 無視 */ }
      }
      if (truncated && killedSignal == null) {
        killedSignal = options.killSignal ?? 'SIGTERM'
        try {
          deps.spawnClient.kill(
            handle.pid, SIGNAL_NUMBERS[killedSignal] ?? 15)
        } catch { /* 無視 */ }
      }
      // 忙殺を避けて短く待つ（Worker 内でのみ可能な Atomics.wait）
      Atomics.wait(dummy, 0, 0, 2)
    }
    handle.stdout?.close()
    handle.stderr?.close()
    handle.stdin?.close()
    const concat = (chunks) => {
      const total = chunks.reduce((n, c) => n + c.length, 0)
      const out = new Uint8Array(Math.min(total, maxBuffer))
      let offset = 0
      for (const c of chunks) {
        if (offset >= out.length) break
        out.set(c.subarray(0, out.length - offset), offset)
        offset += c.length
      }
      return out
    }
    const stdout = concat(stdoutChunks)
    const stderr = concat(stderrChunks)
    if (modes[1] === 'inherit') deps.writeStdout?.(stdout)
    if (modes[2] === 'inherit') deps.writeStderr?.(stderr)
    let error
    if (truncated) {
      error = new Error('spawnSync maxBuffer length exceeded')
      error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    }
    const signal = killedSignal ??
      (result.signal != null ? SIGNAL_NAMES[result.signal] ?? null : null)
    return {
      pid: handle.pid,
      status: signal != null ? null : result.code,
      signal,
      stdout: modes[1] === 'ignore' ? new Uint8Array(0) : stdout,
      stderr: modes[2] === 'ignore' ? new Uint8Array(0) : stderr,
      error
    }
  }

  function spawnSync(command, argsOrOptions, maybeOptions) {
    const { args, options } = normalizeArgs(argsOrOptions, maybeOptions)
    const planned = plan(String(command), args, options, false)
    const result = runSyncPlanned(planned, String(command), options)
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    const stderrBuf = Buffer.from(result.stderr)
    return {
      pid: result.pid ?? nextFakePid++,
      output: [null, stdoutBuf, stderrBuf],
      stdout: encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf,
      stderr: encoding != null ? stderrBuf.toString(encoding) : stderrBuf,
      status: result.status,
      signal: result.signal,
      error: result.error
    }
  }

  function execSync(command, options = {}) {
    let result
    if (deps.spawnClient != null) {
      const planned = plan(
        String(command), [], { ...options, shell: true }, false)
      result = runSyncPlanned(planned, String(command), options)
    } else if (deps.hostClient != null) {
      result = deps.hostClient.runSync(
        {
          command: String(command), args: [],
          shellCommand: String(command),
          cwd: resolveCwd(options), env: resolveEnv(options),
          input: options.input != null
            ? (typeof options.input === 'string'
                ? encoder.encode(options.input)
                : new Uint8Array(options.input))
            : undefined
        },
        {
          timeout: options.timeout,
          killSignal: options.killSignal,
          maxBuffer: options.maxBuffer
        })
    } else {
      const parts = splitShellCommand(String(command))
      if (parts == null || parts.length === 0) {
        throw unsupportedShellError(String(command))
      }
      const planned = plan(parts[0], parts.slice(1), options, false)
      result = runSyncPlanned(planned, parts[0], options)
    }
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    if (result.error != null || result.status !== 0) {
      const err = result.error ??
        new Error(`Command failed: ${command}`)
      err.status = result.status
      err.signal = result.signal
      err.stdout = encoding != null
        ? stdoutBuf.toString(encoding) : stdoutBuf
      err.stderr = encoding != null
        ? Buffer.from(result.stderr).toString(encoding)
        : Buffer.from(result.stderr)
      err.output = [null, err.stdout, err.stderr]
      throw err
    }
    return encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
  }

  function execFileSync(file, argsOrOptions, maybeOptions) {
    const { args, options } = normalizeArgs(argsOrOptions, maybeOptions)
    const planned = plan(String(file), args, options, false)
    const result = runSyncPlanned(planned, String(file), options)
    const encoding = options.encoding
    const stdoutBuf = Buffer.from(result.stdout)
    if (result.error != null || result.status !== 0) {
      const err = result.error ??
        new Error(`Command failed: ${file}`)
      err.status = result.status
      err.signal = result.signal
      err.stdout = encoding != null
        ? stdoutBuf.toString(encoding) : stdoutBuf
      err.stderr = encoding != null
        ? Buffer.from(result.stderr).toString(encoding)
        : Buffer.from(result.stderr)
      err.output = [null, err.stdout, err.stderr]
      throw err
    }
    return encoding != null ? stdoutBuf.toString(encoding) : stdoutBuf
  }

  return {
    spawn, exec, execFile, fork,
    spawnSync, execSync, execFileSync,
    ChildProcess
  }
}
