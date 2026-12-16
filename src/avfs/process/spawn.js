// exec / posix_spawn 委譲のゲスト側クライアントと実行ファイル判定。
//
// 親ゲスト（C/WASI・ELF/blink・Node）は同期実行でブロックしているため、
// 子プロセス起動は postMessage では届かない。FS と同じ SAB 同期 RPC
// （createSyncChannel + syncCall）で ProcessManager へ委譲する。
// 親子間 pipe は stdin 用 SAB リング（createStdinChannel）を流用する:
//   子 stdin:  親が PipeWriter で書き、manager が子へポンプする
//   子 stdout/stderr: manager がリングへ書き、親が PipeReader で読む
// リングは起動時にまとめて発行される（spawn 中に SAB を受け渡せないため）。
// リングは pipe を close するまで再利用されない。close し忘れると
// いずれ EAGAIN になる（fd リークと同じ扱い）。
import {
  createStdinChannel, createSyncChannel, StdinReader, StdinWriter, syncCall
} from '../vfs/protocol.js'

export const SPAWN_PIPE_COUNT = 12
export const SPAWN_PIPE_CAPACITY = 32 * 1024

export function createSpawnChannel({
  pipeCount = SPAWN_PIPE_COUNT, pipeCapacity = SPAWN_PIPE_CAPACITY
} = {}) {
  return {
    sab: createSyncChannel(),
    pipes: Array.from({ length: pipeCount },
      () => createStdinChannel(pipeCapacity))
  }
}

function spawnError(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

function ringHeader(sab) {
  return new Int32Array(sab, 0, 4)
}

/** 子 stdout/stderr を読む側。ブロッキング read は Worker 内でのみ可。 */
export class PipeReader {
  #reader
  #onClose
  closed = false
  index

  constructor(sab, index, onClose) {
    this.#reader = new StdinReader(sab)
    this.index = index
    this.#onClose = onClose
  }

  get available() { return this.#reader.available }
  get eof() { return this.#reader.eof }

  /** データか EOF まで待つ。EOF は空 Uint8Array。 */
  read(length) {
    if (this.closed) return new Uint8Array(0)
    return this.#reader.read(length)
  }

  /** ノンブロッキング。データ無し・EOF ともに空（eof で判定）。 */
  readAvailable(length) {
    if (this.closed) return new Uint8Array(0)
    return this.#reader.readAvailable(length)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.#reader.close()
    this.#onClose?.()
  }
}

/** 子 stdin へ書く側。満杯時は空くまで Atomics.wait で待つ。 */
export class PipeWriter {
  #writer
  #header
  #onClose
  closed = false
  index

  constructor(sab, index, onClose) {
    this.#writer = new StdinWriter(sab)
    this.#header = ringHeader(sab)
    this.index = index
    this.#onClose = onClose
  }

  get readerClosed() { return this.#writer.readerClosed }

  /**
   * 全量書くまでブロックする。読み手が閉じたら EPIPE。
   * 戻り値は書けたバイト数（全量）。
   */
  write(data) {
    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array ? data : new Uint8Array(data)
    let done = 0
    while (done < bytes.length) {
      if (this.closed || this.#writer.readerClosed) {
        throw spawnError('EPIPE', 'pipe reader closed')
      }
      const written = this.#writer.write(bytes.subarray(done))
      done += written
      if (written === 0) {
        // readPos が進むか readerClosed が立つまで待つ
        Atomics.wait(this.#header, 1, Atomics.load(this.#header, 1), 1000)
      }
    }
    return done
  }

  /** ノンブロッキング書き込み。書けた分だけ返す（0 は満杯）。 */
  writeAvailable(data) {
    if (this.closed || this.#writer.readerClosed) {
      throw spawnError('EPIPE', 'pipe reader closed')
    }
    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data)
      : data instanceof Uint8Array ? data : new Uint8Array(data)
    return this.#writer.write(bytes)
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.#writer.close()
    this.#onClose?.()
  }
}

function normalizeStdio(spec) {
  if (spec == null) return { mode: 'inherit' }
  if (typeof spec === 'string') return { mode: spec }
  return spec
}

/**
 * ゲスト側 spawn クライアント。同期 API（Worker 内でのみ使える）。
 * cwd / env は既定値（spawn ごとに上書き可能）。
 */
export class SpawnClient {
  #sab
  #pipes
  #free
  cwd
  env

  constructor({ sab, pipes, cwd = '/', env = {} }) {
    this.#sab = sab
    this.#pipes = pipes
    this.#free = new Set(pipes.map((_, i) => i))
    this.cwd = cwd
    this.env = env
  }

  get freePipeCount() { return this.#free.size }

  #allocPipe() {
    const index = this.#free.values().next().value
    if (index == null) {
      throw spawnError('EAGAIN', 'spawn pipe rings exhausted (close pipes)')
    }
    this.#free.delete(index)
    return index
  }

  #releasePipe(index) {
    this.#free.add(index)
  }

  #call(request) {
    const { json } = syncCall(this.#sab, request)
    if (!json.ok) {
      throw spawnError(json.error?.code ?? 'EIO', json.error?.message)
    }
    return json
  }

  /**
   * 子プロセスを起動する。
   * spec: {path, argv, env, cwd, exec, stdin, stdout, stderr,
   *        shellCommand, runtime, code, filename}
   * runtime+code 指定時はファイル解決をせず、その実行系で
   * コードを直接実行する（node REPL / -p 等の仮想ランタイム）。
   * stdio: 'inherit' | 'pipe' | 'null' | {mode:'file', path, append}
   * stderr のみ 'stdout'（stdout へ合流。subprocess stderr=STDOUT）。
   * shellCommand 指定時は path 解決をせず、manager の
   * commandRunner（シェルエンジン）でコマンド文字列を実行する
   * （subprocess shell=True 用）。
   * 戻り値: {pid, stdin: PipeWriter|null, stdout: PipeReader|null,
   *          stderr: PipeReader|null}
   * 実行ファイルが無い・形式不明等は errno 文字列付き Error を投げる
   * （posix_spawn がエラーを同期的に返すのと同じ意味論）。
   */
  spawn(spec) {
    const stdio = {}
    const allocated = []
    try {
      for (const name of ['stdin', 'stdout', 'stderr']) {
        const s = normalizeStdio(spec[name])
        if (s.mode === 'pipe') {
          const index = this.#allocPipe()
          allocated.push(index)
          stdio[name] = { mode: 'pipe', ring: index }
        } else if (s.mode === 'file') {
          stdio[name] = { mode: 'file', path: s.path, append: !!s.append }
        } else if (s.mode === 'inherit' || s.mode === 'null' ||
            (name === 'stderr' && s.mode === 'stdout')) {
          stdio[name] = { mode: s.mode }
        } else {
          throw spawnError('EINVAL', `bad stdio mode: ${s.mode}`)
        }
      }
      const result = this.#call({
        op: 'spawn',
        path: spec.path,
        argv: spec.argv ?? [spec.path],
        env: spec.env ?? this.env,
        cwd: spec.cwd ?? this.cwd,
        exec: !!spec.exec,
        searchPath: spec.searchPath !== false,
        shellCommand: spec.shellCommand ?? null,
        runtime: spec.runtime ?? null,
        code: spec.code ?? null,
        filename: spec.filename ?? null,
        ...stdio
      })
      const make = (name) => {
        if (stdio[name].mode !== 'pipe') return null
        const index = stdio[name].ring
        const onClose = () => this.#releasePipe(index)
        return name === 'stdin'
          ? new PipeWriter(this.#pipes[index], index, onClose)
          : new PipeReader(this.#pipes[index], index, onClose)
      }
      return {
        pid: result.pid,
        stdin: make('stdin'),
        stdout: make('stdout'),
        stderr: make('stderr')
      }
    } catch (e) {
      for (const index of allocated) this.#releasePipe(index)
      throw e
    }
  }

  /**
   * 子の終了を待つ。pid=-1 で任意の子。
   * 戻り値 {pid, code, signal}。nohang / timeoutMs 経過で
   * 未終了なら null（子は回収されず、再度 wait できる）。
   * 子が居なければ ECHILD を投げる。回収済みの子は再度待てない。
   */
  wait(pid = -1, { nohang = false, timeoutMs = null } = {}) {
    const result = this.#call({ op: 'wait', pid, nohang, timeoutMs })
    return result.result ?? null
  }

  /** 子へシグナルを送る。対象が無ければ ESRCH。 */
  kill(pid, signal = 9) {
    this.#call({ op: 'kill', pid, signal })
    return true
  }
}

/**
 * 実行ファイル形式の判定。戻り値 {runtime} または null（ENOEXEC 相当）。
 * ELF→elf、wasm→wasi、.js 系→node、.py→python、shebang は
 * インタプリタ名で判定する（node / python のみ。sh 等は null）。
 */
export function detectExecutable(bytes, path = '') {
  if (bytes.length >= 4 &&
      bytes[0] === 0x7f && bytes[1] === 0x45 &&
      bytes[2] === 0x4c && bytes[3] === 0x46) {
    return { runtime: 'elf' }
  }
  if (bytes.length >= 4 &&
      bytes[0] === 0x00 && bytes[1] === 0x61 &&
      bytes[2] === 0x73 && bytes[3] === 0x6d) {
    return { runtime: 'wasi' }
  }
  if (bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21) {
    const line = new TextDecoder().decode(
      bytes.subarray(0, Math.min(bytes.length, 256))).split('\n')[0]
    const parts = line.slice(2).trim().split(/\s+/)
    let interpreter = parts[0]?.split('/').pop() ?? ''
    if (interpreter === 'env') interpreter = parts[1]?.split('/').pop() ?? ''
    if (interpreter === 'node' || interpreter === 'nodejs') {
      return { runtime: 'node', shebang: true }
    }
    if (/^python[0-9.]*$/.test(interpreter)) {
      return { runtime: 'python', shebang: true }
    }
    return null
  }
  if (/\.(mjs|cjs|js)$/.test(path)) return { runtime: 'node' }
  if (/\.py$/.test(path)) return { runtime: 'python' }
  if (/\.wasm$/.test(path)) return { runtime: 'wasi' }
  return null
}
