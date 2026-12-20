// ProcessManager: 1プロセス＝1 Worker。同時実行数の上限は実行系ごとの
// pool サイズとメモリ予算で決め、FS の都合で直列化しない。
// 各プロセスには専用 SAB 同期チャネルと非同期ポートを発行し、
// デーモン側でセッション（ACL）として接続する。
//
// Python は起動が重いため、動的上限（コア数・端末メモリ）＋
// warm pool（事前起動 Worker の再利用、ヒープ閾値でリサイクル）を持つ。
// 詳細は docs/python-concurrency.md。
import {
  createStdinChannel, createSyncChannel, serveSyncChannel,
  StdinReader, StdinWriter
} from '../vfs/protocol.js'
import { AsyncFsClient } from '../vfs/clients.js'
import { createSpawnChannel, detectExecutable } from './spawn.js'
import {
  createNetChannel, serveNetChannel, SocketRegistry
} from '../net/sockets.js'

const MB = 1024 * 1024

/**
 * stdin JS キュー（SAB リングに入りきらない分の滞留）の既定上限。
 * spec.stdinQueueLimitBytes で変更でき、Infinity で無制限（従来挙動）。
 * 上限は高水位マーク: writeStdin はデータを受け付けた上で false を返し、
 * キューが上限未満に減ったら drain 通知が来る（Node stream と同じ意味論）。
 */
export const DEFAULT_STDIN_QUEUE_LIMIT_BYTES = 1 * MB

function validateStdinQueueLimit(value, name = 'stdinQueueLimitBytes') {
  if (value == null) return DEFAULT_STDIN_QUEUE_LIMIT_BYTES
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative number or Infinity`)
  }
  return value
}

/** stdout/stderr のバイナリ表現を所有コピーの Uint8Array に正規化する。 */
function toOwnedBytes(data) {
  if (data instanceof Uint8Array) return data.slice()
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0))
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(
      data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
  }
  return null
}

function isBinaryData(data) {
  return data instanceof Uint8Array || data instanceof ArrayBuffer ||
    ArrayBuffer.isView(data)
}

/**
 * 子 stdout/stderr を親の pipe リングへ流す書き手。
 * リングが満杯の間はキューに保持し、親が読んで空いたら流す。
 * close はキューを流し切ってから EOF を通知する。親が読み側を
 * 閉じたら滞留分は捨てる。キュー自体に上限は無い（親が読まない
 * まま子が出力し続けると manager 側に溜まる）。
 */
function makeRingWriter(sab) {
  const writer = new StdinWriter(sab)
  const queue = []
  let closeRequested = false
  let stopped = false
  const pump = () => {
    if (stopped) return
    while (queue.length > 0) {
      if (writer.readerClosed) {
        queue.length = 0
        break
      }
      const head = queue[0]
      const written = writer.write(head)
      if (written === 0) break
      if (written >= head.length) queue.shift()
      else queue[0] = head.subarray(written)
    }
    if (queue.length === 0 && closeRequested) {
      writer.close()
      stopped = true
      stopDrain()
    }
  }
  const stopDrain = writer.onDrain(pump)
  return {
    write(bytes) {
      if (stopped || closeRequested) return
      queue.push(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
      pump()
    },
    close() {
      closeRequested = true
      pump()
    }
  }
}

/**
 * 親が書く pipe リングから子の stdin へポンプする。
 * 親が書き側を閉じたら子の stdin を閉じる（EOF）。
 * 子が先に終了したら読み側を閉じて親の書き込みに EPIPE を返す。
 */
async function pumpRingToChild(sab, handle, isAlive) {
  const reader = new StdinReader(sab)
  const header = new Int32Array(sab, 0, 4)
  for (;;) {
    const data = reader.readAvailable(64 * 1024)
    if (data.length > 0) {
      handle.writeStdin(data)
      continue
    }
    if (reader.eof) {
      handle.closeStdin()
      return
    }
    if (!isAlive()) {
      reader.close()
      return
    }
    if (typeof Atomics.waitAsync === 'function') {
      const { async: isAsync, value } = Atomics.waitAsync(
        header, 0, Atomics.load(header, 0), 1000)
      if (isAsync) await value
    } else {
      await new Promise((r) => setTimeout(r, 2))
    }
  }
}

/** Python 同時実行数の動的上限。 */
export function computePythonLimit({ hardwareConcurrency, deviceMemoryGB } = {}) {
  const cores = hardwareConcurrency ??
    (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined) ?? 4
  let limit = Math.max(2, Math.min(6, cores))
  const mem = deviceMemoryGB ??
    (typeof navigator !== 'undefined' ? navigator.deviceMemory : undefined)
  if (mem != null) {
    if (mem <= 2) limit = Math.min(limit, 3)
    else if (mem <= 4) limit = Math.min(limit, 4)
  }
  return limit
}

export class PoolLimiter {
  #limits
  #memoryBudgets
  #running = new Map()
  #memoryUsed = new Map()
  #queues = new Map()
  #waiters = new Set()

  /**
   * limits: {runtime: number}
   * memoryBudgets: {runtime: bytes} 実行中プロセスの推定メモリ合計上限
   */
  constructor(limits = {}, memoryBudgets = {}) {
    this.#limits = {
      node: 8, wasi: 8, elf: 4, python: computePythonLimit(), clang: 2,
      // Java は1プロセス約464MB級のため既定1（設定 pool.java）
      java: 1,
      // emscripten グルー形式ユーザー wasm コマンド（wasi と同格）
      emscripten: 8,
      ...limits
    }
    this.#memoryBudgets = { python: 512 * MB, ...memoryBudgets }
  }

  limit(runtime) {
    return this.#limits[runtime] ?? 4
  }

  #canRun(runtime, estimatedMemoryBytes) {
    const running = this.#running.get(runtime) ?? 0
    if (running >= this.limit(runtime)) return false
    const budget = this.#memoryBudgets[runtime]
    if (budget != null && running > 0 &&
        (this.#memoryUsed.get(runtime) ?? 0) + estimatedMemoryBytes > budget) {
      return false
    }
    return true
  }

  #take(runtime, estimatedMemoryBytes) {
    this.#running.set(runtime, (this.#running.get(runtime) ?? 0) + 1)
    this.#memoryUsed.set(
      runtime, (this.#memoryUsed.get(runtime) ?? 0) + estimatedMemoryBytes)
  }

  /**
   * スロット取得。priority: 'interactive'（既定）は 'batch' より先に通す。
   * estimatedMemoryBytes: このプロセスの推定メモリ（予算判定用）。
   */
  async acquire(runtime, { priority = 'interactive', estimatedMemoryBytes = 0 } = {}) {
    const queue = this.#queues.get(runtime) ?? []
    if (queue.length === 0 && this.#canRun(runtime, estimatedMemoryBytes)) {
      this.#take(runtime, estimatedMemoryBytes)
      return
    }
    const entry = { priority, estimatedMemoryBytes, reserved: false }
    await new Promise((resolve) => {
      entry.resolve = resolve
      if (priority === 'interactive') {
        const firstBatch = queue.findIndex((e) => e.priority === 'batch')
        if (firstBatch === -1) queue.push(entry)
        else queue.splice(firstBatch, 0, entry)
      } else {
        queue.push(entry)
      }
      this.#queues.set(runtime, queue)
    })
    if (!entry.reserved) this.#take(runtime, estimatedMemoryBytes)
  }

  release(runtime, estimatedMemoryBytes = 0) {
    this.#running.set(runtime, Math.max(0, (this.#running.get(runtime) ?? 1) - 1))
    this.#memoryUsed.set(runtime, Math.max(
      0, (this.#memoryUsed.get(runtime) ?? 0) - estimatedMemoryBytes))
    const queue = this.#queues.get(runtime) ?? []
    // 先頭から、予算に収まるものを通す（interactive 優先の順序は維持）。
    // スロットはここで予約し、acquire 側の継続では二重計上しない。
    while (queue.length > 0 &&
        this.#canRun(runtime, queue[0].estimatedMemoryBytes)) {
      const next = queue.shift()
      next.reserved = true
      this.#take(runtime, next.estimatedMemoryBytes)
      next.resolve()
    }
    for (const waiter of [...this.#waiters]) {
      this.#waiters.delete(waiter)
      waiter()
    }
  }

  /**
   * 複数スロットを一括取得する（パイプライン用。全段が同時に走れないと
   * 上流がパイプ詰まりで止まり、下流がスロット待ちになるため）。
   * entries: [{runtime, estimatedMemoryBytes}]
   */
  async acquireAll(entries) {
    const aggregate = new Map()
    for (const e of entries) {
      const a = aggregate.get(e.runtime) ?? { count: 0, memory: 0 }
      a.count++
      a.memory += e.estimatedMemoryBytes ?? 0
      aggregate.set(e.runtime, a)
    }
    const fits = () => {
      for (const [runtime, a] of aggregate) {
        if ((this.#queues.get(runtime) ?? []).length > 0) return false
        if ((this.#running.get(runtime) ?? 0) + a.count > this.limit(runtime)) {
          return false
        }
        const budget = this.#memoryBudgets[runtime]
        if (budget != null && (this.#running.get(runtime) ?? 0) > 0 &&
            (this.#memoryUsed.get(runtime) ?? 0) + a.memory > budget) {
          return false
        }
      }
      return true
    }
    while (!fits()) {
      await new Promise((resolve) => {
        const waiter = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(() => {
          this.#waiters.delete(waiter)
          resolve()
        }, 50)
        timer.unref?.()
        this.#waiters.add(waiter)
      })
    }
    for (const e of entries) this.#take(e.runtime, e.estimatedMemoryBytes ?? 0)
  }

  runningCount(runtime) {
    return this.#running.get(runtime) ?? 0
  }

  queuedCount(runtime) {
    return (this.#queues.get(runtime) ?? []).length
  }
}

const DEFAULT_ESTIMATED_MEMORY = {
  python: 64 * MB, clang: 256 * MB, elf: 64 * MB, node: 32 * MB, wasi: 32 * MB,
  java: 464 * MB, emscripten: 32 * MB
}

/**
 * ブラウザ用 ProcessManager。
 * daemonPort: VFS デーモン Worker への MessagePort（attach 要求を送る）
 * workerUrls: {node: URL, wasi: URL, python: URL, elf: URL, clang: URL}
 * workerFactory: テスト用に差し替え可能
 * warmPool: {runtime: 個数} 事前起動して再利用する Worker 数（既定 python:2）
 * recycleHeapBytes: 再利用 Worker のヒープ上限（超えたら破棄）
 * maxReuse: 再利用回数上限
 * warmIdleTimeoutMs: warm Worker のアイドル停止時間
 */
// rootfs overlay の別名: ゲスト /usr/bin/sl と実体
// /home/user/.local/rootfs/usr/bin/sl は同一ファイルのため、
// 実行中保護は両表記へ登録する（デーモン側 mountRootfsOverlays 参照）。
const ROOTFS_TOPS = new Set([
  'usr', 'etc', 'lib', 'lib64', 'bin', 'sbin', 'var', 'opt', 'root', 'srv'
])
const ROOTFS_DIR = '/home/user/.local/rootfs'
export function protectedPathAliases(paths) {
  const out = new Set()
  for (const path of paths ?? []) {
    if (typeof path !== 'string' || !path.startsWith('/')) continue
    out.add(path)
    const top = path.split('/')[1]
    if (ROOTFS_TOPS.has(top)) out.add(ROOTFS_DIR + path)
    if (path.startsWith(ROOTFS_DIR + '/')) {
      const rel = path.slice(ROOTFS_DIR.length)
      if (ROOTFS_TOPS.has(rel.split('/')[1])) out.add(rel)
    }
  }
  return [...out]
}

export class ProcessManager {
  #daemonPort
  #workerUrls
  #workerFactory
  #limiter
  #warmPool
  #recycleHeapBytes
  #maxReuse
  #warmIdleTimeoutMs
  #fsAsync
  #readFile
  #maxDelegatedChildren
  #spawnPipeCount
  #spawnPipeCapacity
  #displayFactory
  #serialFactory
  #runtimeOptions
  #commandRunner
  #delegatedRunning = 0
  #socketRegistry = new SocketRegistry()
  #autoFsByGrants = new Map()
  #nextPid = 1
  #processes = new Map()
  #jobs = new Map() // pid -> {pid, runtime, state, exit, handle}
  #idleWarm = new Map() // runtime -> [{worker, reuseCount, idleTimer}]
  // 第3段階: prewarm の並行呼び出しで目標数を超えて作らないための
  // 作成中カウント（idle + creating で目標判定する）
  #warmCreating = new Map() // runtime -> number

  /**
   * fsAsync / readFile: exec・posix_spawn 委譲で子実行ファイルを読むため。
   * どちらも無ければ委譲時に daemonPort へ親の grants で attach して
   * AsyncFsClient を作る。fsAsync を渡す場合はそのセッション権限で
   * 読む（親ゲストの grants より広い可能性がある点に注意）。
   * maxDelegatedChildren: 委譲で同時実行できる子プロセス総数。
   * 委譲子は pool limiter を通らない（親がスロットを保持したまま
   * wait するため、通すとデッドロックし得る）。代わりにこの総数と
   * 深さ上限（8）で fork bomb を抑える。
   * runtimeOptions: {runtime: options | (runtime, ctx) => options|null}
   * 委譲子（python / node / clang / java 等の組み込みコマンド名・
   * 実行ファイル）の Worker options。資産 URL・SHA・locale 等、
   * 親 spec の options では足りない実行系固有値を注入する。
   * null を返した実行系は組み込みコマンドとして扱わず、
   * commandRunner / ENOENT へ回す（java 無効時等）。
   * ctx: {parentSpec, command, args, cwd, env, onStderrBytes}
   * commandRunner: (spec) => Promise<handle|null>
   * ファイル・組み込み実行系で解決できないコマンド（シェル
   * 組み込み・npm / apt 等）と shellCommand（subprocess
   * shell=True）をホスト側シェルエンジンで実行する注入点。
   * spec: {command, args, shellCommand, cwd, env,
   *        onStdoutBytes, onStderrBytes}
   * handle: {exit: Promise<{code}>, kill(), writeStdin(data),
   *          closeStdin()}。コマンド不在なら null（ENOENT になる）。
   */
  constructor({
    daemonPort, workerUrls, workerFactory, limits, memoryBudgets,
    warmPool = { python: 2 },
    recycleHeapBytes = 256 * MB,
    maxReuse = 20,
    warmIdleTimeoutMs = 10 * 60 * 1000,
    fsAsync = null,
    readFile = null,
    maxDelegatedChildren = 32,
    spawnPipeCount = undefined,
    spawnPipeCapacity = undefined,
    displayFactory = null,
    serialFactory = null,
    runtimeOptions = null,
    commandRunner = null
  }) {
    this.#daemonPort = daemonPort
    this.#workerUrls = workerUrls
    this.#workerFactory = workerFactory ??
      ((url) => new Worker(url, { type: 'module' }))
    this.#limiter = new PoolLimiter(limits, memoryBudgets)
    this.#warmPool = warmPool
    this.#recycleHeapBytes = recycleHeapBytes
    this.#maxReuse = maxReuse
    this.#warmIdleTimeoutMs = warmIdleTimeoutMs
    this.#fsAsync = fsAsync
    this.#readFile = readFile
    this.#maxDelegatedChildren = maxDelegatedChildren
    this.#spawnPipeCount = spawnPipeCount
    this.#spawnPipeCapacity = spawnPipeCapacity
    this.#displayFactory = displayFactory
    this.#serialFactory = serialFactory
    this.#runtimeOptions = runtimeOptions
    this.#commandRunner = commandRunner
  }

  /** ジョブ一覧。終了済みは wait(pid) で回収するまで残る。 */
  list() {
    return [...this.#jobs.values()].map(({ pid, runtime, state }) =>
      ({ pid, runtime, state }))
  }

  /** 終了を待ってジョブを回収する。未知の pid は null。 */
  async wait(pid) {
    const job = this.#jobs.get(pid)
    if (job == null) return null
    const result = await job.exit
    this.#jobs.delete(pid)
    return result
  }

  /** pid 指定で kill する。対象が無ければ false。 */
  kill(pid) {
    const job = this.#jobs.get(pid)
    if (job == null || job.state !== 'running') return false
    job.handle?.kill()
    return true
  }

  stats(runtime) {
    return {
      limit: this.#limiter.limit(runtime),
      running: this.#limiter.runningCount(runtime),
      queued: this.#limiter.queuedCount(runtime),
      idleWarm: (this.#idleWarm.get(runtime) ?? []).length
    }
  }

  /** warm Worker を事前起動する（Python の起動コスト償却）。 */
  async prewarm(runtime, options = {}) {
    const target = this.#warmPool[runtime] ?? 0
    // 直列に作る。並行だと warmPool 個数分の wasm コンパイル
    // （Pyodide 等）が同時に走り、初回読み込み時の CPU ピークが
    // 個数倍になる（Chrome 約2秒280%台・Safari数秒300%台の報告）。
    // 2個目以降は急がないため、ピーク抑制を優先する
    while ((this.#idleWarm.get(runtime) ?? []).length +
        (this.#warmCreating.get(runtime) ?? 0) < target) {
      await this.#createWarm(runtime, options)
    }
  }

  async #createWarm(runtime, options = {}) {
    // 作成中カウントは同期的に進める（並行 prewarm の二重作成防止）
    this.#warmCreating.set(
      runtime, (this.#warmCreating.get(runtime) ?? 0) + 1)
    try {
      const worker = this.#workerFactory(this.#workerUrls[runtime])
      const entry = { worker, reuseCount: 0, idleTimer: null }
      await new Promise((resolve) => {
        const onMessage = (event) => {
          if (event.data?.type === 'warm-ready') {
            worker.removeEventListener?.('message', onMessage)
            resolve()
          }
        }
        worker.addEventListener('message', onMessage)
        worker.postMessage({ type: 'prewarm', options })
      })
      this.#parkWarm(runtime, entry)
      return entry
    } finally {
      this.#warmCreating.set(
        runtime, Math.max(0, (this.#warmCreating.get(runtime) ?? 1) - 1))
    }
  }

  #parkWarm(runtime, entry) {
    const idle = this.#idleWarm.get(runtime) ?? []
    // 目標数を超えた分は常駐させず破棄する（実行中プロセスの
    // park と prewarm 補充が重なった場合の上限超過防止）
    const target = this.#warmPool[runtime] ?? 0
    if (target > 0 && idle.length >= target) {
      entry.worker.terminate?.()
      return
    }
    idle.push(entry)
    this.#idleWarm.set(runtime, idle)
    if (this.#warmIdleTimeoutMs > 0) {
      entry.idleTimer = setTimeout(() => {
        const list = this.#idleWarm.get(runtime) ?? []
        const i = list.indexOf(entry)
        if (i !== -1) {
          list.splice(i, 1)
          entry.worker.terminate?.()
        }
      }, this.#warmIdleTimeoutMs)
      entry.idleTimer.unref?.()
    }
  }

  #takeWarm(runtime) {
    const idle = this.#idleWarm.get(runtime) ?? []
    const entry = idle.shift()
    if (entry?.idleTimer != null) clearTimeout(entry.idleTimer)
    return entry ?? null
  }

  #replenishWarm(runtime, options) {
    const target = this.#warmPool[runtime] ?? 0
    if (target === 0) return
    const idle = (this.#idleWarm.get(runtime) ?? []).length +
      (this.#warmCreating.get(runtime) ?? 0)
    if (idle < target) {
      // 補充は非同期でよい。失敗しても次回 spawn が新規起動する。
      this.#createWarm(runtime, options).catch(() => {})
    }
  }

  /**
   * プロセスを起動する。spec: {runtime, code?, wasmBytes?, argv, cwd, env,
   * grants, onStdout, onStderr, stdinData, stdinPipe, priority,
   * estimatedMemoryBytes, session}
   * - stdinData: 起動時に流して EOF する（従来互換）
   * - stdinPipe: true なら対話 stdin を開いたままにし、writeStdin /
   *   closeStdin で操作する。どちらも無ければ即 EOF。
   * - stdinQueueLimitBytes: stdin JS キューの上限（既定 1MiB、
   *   Infinity で無制限）。writeStdin は上限到達で false を返し
   *   （データ自体は受け付ける）、上限未満に戻ると onStdinDrain /
   *   handle.onStdinDrain(cb) / handle.waitStdinDrain() で通知する。
   * - onStdout / onStderr: テキストは文字列のまま、worker が
   *   Uint8Array / ArrayBuffer / TypedArray で送ったバイナリは
   *   文字列化せず Uint8Array のまま渡す。onStdoutBytes /
   *   onStderrBytes を指定すると全出力をバイト列で受け取る
   *   （テキストは UTF-8 エンコード）。stdoutBinary: true でも
   *   onStdout へ常に Uint8Array が渡る。
   * - display: {channel, buffers, xChannel?, port?} Wayland SAB
   *   チャネル対と wl_shm pool 用事前登録バッファ。xChannel は
   *   X11（XWayland シム）用 SAB チャネル対、port は ELF の
   *   memfd 動的登録用 MessagePort（移行第5段階）。
   *   コンポジタ側への attach は呼び出し側が行う。
   * - net: SAB localhost TCP/UDP チャネルを発行するか。既定は
   *   wasi / elf / node / python / emscripten で有効、false で無効。
   *   ゲスト側は
   *   init の netSab / netSlots から NetClient を作る
   *   （src/avfs/net/sockets.js）。127.0.0.1 のみ。
   * - session=true はセッション固定（再利用プールへ戻さない）。
   * - spawn: exec / posix_spawn 委譲チャネルを発行するか。既定は
   *   wasi / elf / node / python / emscripten で有効、false で無効。
   *   ゲスト側は
   *   init の spawnSab / spawnPipes から SpawnClient を作る
   *   （src/process/spawn.js）。委譲した子は親終了時に kill される。
   * - onWorkerMessage(msg, reply, pid): stdout/stderr/exit/termios/
   *   progress 以外の Worker メッセージ（Node http 疑似サーバの
   *   ホスト委譲等）。reply(msg, transfer?) はその Worker への返信。
   *   委譲子へも継承され、reply は子 Worker を指す。
   * - onWorkerExit(pid): プロセス終了通知（委譲子へも継承）。
   *   onExit(code, pid) はこのプロセス自身の終了のみ（継承しない）。
   * 戻り値: {pid, exit: Promise<{code, heapBytes}>, kill(), writeStdin,
   * closeStdin}。exit を待たなければバックグラウンド実行になる。
   */
  async spawn(spec) {
    const stdinQueueLimitBytes =
      validateStdinQueueLimit(spec.stdinQueueLimitBytes)
    const pid = this.#nextPid++
    const estimatedMemoryBytes = spec.estimatedMemoryBytes ??
      DEFAULT_ESTIMATED_MEMORY[spec.runtime] ?? 0
    if (!spec._preAcquired) {
      await this.#limiter.acquire(spec.runtime, {
        priority: spec.priority ?? 'interactive',
        estimatedMemoryBytes
      })
    }
    const warmEntry = spec.session ? null : this.#takeWarm(spec.runtime)
    const worker = warmEntry?.worker ??
      this.#workerFactory(this.#workerUrls[spec.runtime])
    const reuseCount = warmEntry?.reuseCount ?? 0
    const sab = createSyncChannel()
    const stdinSab = spec._stdinSab ?? createStdinChannel(spec.stdinCapacity)
    const stdinWriter = new StdinWriter(stdinSab)
    // exec / posix_spawn 委譲チャネル（SAB 同期 RPC + pipe リング群）
    const spawnEnabled = spec.spawn ??
      ['wasi', 'elf', 'node', 'python', 'emscripten'].includes(spec.runtime)
    const delegated = spawnEnabled
      ? this.#createDelegatedChannel(spec, stdinSab)
      : null
    const spawnChannel = delegated?.channel ?? null
    // SAB localhost TCP/UDP（src/avfs/net/sockets.js）。全プロセスで
    // 1つの SocketRegistry（= 1つの localhost 名前空間）を共有する。
    const netEnabled = spec.net ??
      ['wasi', 'elf', 'node', 'python', 'emscripten'].includes(spec.runtime)
    const netChannel = netEnabled ? createNetChannel() : null
    let stopNetChannel = null
    const channel = new MessageChannel()
    this.#daemonPort.postMessage(
      { type: 'attach', sab, port: channel.port2, grants: spec.grants },
      [channel.port2])
    // 実行中ファイル保護（ETXTBSY/EBUSY）。終了時に必ず外す
    const protectedPaths = protectedPathAliases(
      spec.protectedPaths ??
        (spec.protectedPath != null ? [spec.protectedPath] : []))
    if (protectedPaths.length > 0) {
      this.#daemonPort.postMessage(
        { type: 'protect', paths: protectedPaths })
    }
    const proc = { pid, runtime: spec.runtime, state: 'running', worker }
    this.#processes.set(pid, proc)
    let resolveExit
    const exit = new Promise((r) => (resolveExit = r))
    const job = { pid, runtime: spec.runtime, state: 'running', exit, handle: null }
    this.#jobs.set(pid, job)
    // 回収されない終了ジョブが溜まりすぎたら古いものから捨てる
    const exited = [...this.#jobs.values()].filter((j) => j.state === 'exited')
    for (const old of exited.slice(0, Math.max(0, exited.length - 128))) {
      this.#jobs.delete(old.pid)
    }

    // stdin キュー: リングバッファ（64KiB）に入らない分はここで待ち、
    // ゲストが読んで空いたら onDrain で流し込む。ドロップはしない。
    // 上限（stdinQueueLimitBytes）は高水位マークで、到達後は writeStdin が
    // false を返し、上限未満に戻った時点で drain を通知する。false を
    // 無視して書き続ければキューは上限を超えて伸びる（互換優先。
    // pipeline 内部では上限で滞留を止める）。
    const stdinQueue = []
    let stdinQueuedBytes = 0
    let stdinCloseRequested = false
    let finished = false
    let stdinBackpressured = false
    const drainCallbacks = new Set()
    if (spec.onStdinDrain != null) drainCallbacks.add(spec.onStdinDrain)
    let drainWaiters = []
    const computeBackpressured = () =>
      Number.isFinite(stdinQueueLimitBytes) &&
      (stdinQueueLimitBytes === 0
        ? stdinQueuedBytes > 0
        : stdinQueuedBytes >= stdinQueueLimitBytes)
    // drain 通知は非同期（コールバック内 writeStdin の再入を避ける）。
    const notifyDrain = (closed) => {
      const info = {
        queuedBytes: stdinQueuedBytes,
        limitBytes: stdinQueueLimitBytes,
        closed
      }
      const waiters = drainWaiters
      drainWaiters = []
      queueMicrotask(() => {
        for (const resolve of waiters) resolve(!closed)
        for (const cb of [...drainCallbacks]) cb(info)
      })
    }
    const updateBackpressure = () => {
      const now = computeBackpressured()
      if (stdinBackpressured && !now) {
        stdinBackpressured = false
        notifyDrain(finished || stdinWriter.readerClosed)
      } else {
        stdinBackpressured = now
      }
    }
    const pumpStdin = () => {
      while (stdinQueue.length > 0) {
        if (stdinWriter.readerClosed) {
          stdinQueue.length = 0
          stdinQueuedBytes = 0
          break
        }
        const head = stdinQueue[0]
        // 空データ（stdinData: 空Uint8Array等）は書くものが無い。
        // キューに残すと closeStdin が永遠に届かず EOF にならない
        if (head.length === 0) {
          stdinQueue.shift()
          continue
        }
        const written = stdinWriter.write(head)
        if (written === 0) break
        stdinQueuedBytes -= written
        if (written >= head.length) stdinQueue.shift()
        else stdinQueue[0] = head.subarray(written)
      }
      if (stdinQueue.length === 0 && stdinCloseRequested) stdinWriter.close()
      updateBackpressure()
    }
    const stopDrainWatch = stdinWriter.onDrain(pumpStdin)
    const legacyStdinMessages = spec.legacyStdinMessages ??
      (spec.runtime === 'java')
    const writeStdin = (data) => {
      if (finished) return false
      // バイナリは所有コピーをキューする（呼び手の後続変更・view の
      // byteOffset に影響されない）。文字列は UTF-8。
      const bytes = typeof data === 'string'
        ? new TextEncoder().encode(data)
        : toOwnedBytes(data) ?? new Uint8Array(data)
      stdinQueue.push(bytes)
      stdinQueuedBytes += bytes.length
      pumpStdin()
      if (legacyStdinMessages) {
        worker.postMessage({ type: 'stdin', data })
      }
      if (stdinWriter.readerClosed) return false
      return !stdinBackpressured
    }
    const onStdinDrain = (cb) => {
      drainCallbacks.add(cb)
      return () => drainCallbacks.delete(cb)
    }
    /** バックプレッシャ解除で true、終了/readerClosed で false。 */
    const waitStdinDrain = () => {
      if (!stdinBackpressured) {
        return Promise.resolve(!finished && !stdinWriter.readerClosed)
      }
      return new Promise((resolve) => drainWaiters.push(resolve))
    }
    const closeStdin = () => {
      stdinCloseRequested = true
      pumpStdin()
      if (legacyStdinMessages) worker.postMessage({ type: 'stdin-close' })
    }

    const finish = (code, msg = {}) => {
      if (finished) return
      finished = true
      proc.state = 'exited'
      job.state = 'exited'
      this.#processes.delete(pid)
      // 後片付けのどこかで例外が出ても exit 解決は必ず行う。
      // ここで例外が漏れると handle.exit が永遠に解決せず、
      // シェルがプロンプトへ戻らない（プロセス終了後ハング）。
      try {
      stopDrainWatch()
      stdinQueue.length = 0
      stdinQueuedBytes = 0
      updateBackpressure()
      // 上限未到達のまま終了した場合も待機者を解放する
      if (drainWaiters.length > 0) notifyDrain(true)
      stdinWriter.close()
      // 委譲した子は親と運命を共にする（孤児化させない）。
      // exec 近似では親が wait 済みなので通常ここには残らない。
      delegated?.dispose()
      stopNetChannel?.()
      this.#socketRegistry.releaseProcess(pid)
      try { spec.onWorkerExit?.(pid) } catch { /* 無視 */ }
      try { spec.onExit?.(code, pid) } catch { /* 無視 */ }
      try { spec._displayDispose?.() } catch { /* 無視 */ }
      try { spec._serialDispose?.() } catch { /* 無視 */ }
      worker.removeEventListener?.('message', onMessage)
      worker.removeEventListener?.('error', onError)
      if (protectedPaths.length > 0) {
        this.#daemonPort.postMessage(
          { type: 'unprotect', paths: protectedPaths })
      }
      this.#daemonPort.postMessage({ type: 'detach', sab })
      if (spec._limiterCounted !== false) {
        this.#limiter.release(spec.runtime, estimatedMemoryBytes)
      }
      const reusable = !spec.session && msg.reusable === true &&
        (this.#warmPool[spec.runtime] ?? 0) > 0 &&
        (msg.heapBytes ?? 0) <= this.#recycleHeapBytes &&
        reuseCount + 1 < this.#maxReuse
      if (reusable) {
        this.#parkWarm(spec.runtime, { worker, reuseCount: reuseCount + 1, idleTimer: null })
      } else {
        worker.terminate?.()
        this.#replenishWarm(spec.runtime, spec.options ?? {})
      }
      } catch (e) {
        console.error('process finish cleanup failed:', e)
      }
      resolveExit({ code, heapBytes: msg.heapBytes })
    }
    // stdout/stderr 配送: バイナリ（Uint8Array/ArrayBuffer/view）は
    // 文字列化せず Uint8Array のまま渡す。テキストは従来どおり文字列。
    // onStdoutBytes 指定時はテキストも UTF-8 バイト列で渡す。
    const deliverOutput = (kind, data) => {
      const bytesCallback =
        kind === 'stdout' ? spec.onStdoutBytes : spec.onStderrBytes
      const textCallback = kind === 'stdout' ? spec.onStdout : spec.onStderr
      if (isBinaryData(data)) {
        const bytes = toOwnedBytes(data)
        if (bytesCallback != null) bytesCallback(bytes)
        else textCallback?.(bytes)
      } else if (bytesCallback != null) {
        bytesCallback(new TextEncoder().encode(String(data)))
      } else if (kind === 'stdout' && spec.stdoutBinary) {
        textCallback?.(new TextEncoder().encode(String(data)))
      } else {
        textCallback?.(data)
      }
    }
    const onMessage = (event) => {
      const msg = event.data
      if (msg.type === 'stdout') deliverOutput('stdout', msg.data)
      else if (msg.type === 'stderr') deliverOutput('stderr', msg.data)
      else if (msg.type === 'termios') spec.onTermiosChange?.(msg)
      // 第3段階: Python の Pyodide ロード中などの進捗表示
      else if (msg.type === 'progress') spec.onProgress?.(msg.message)
      else if (msg.type === 'exit') finish(msg.code ?? 0, msg)
      else if (spec.onWorkerMessage != null) {
        // Node http 疑似サーバ等のホスト委譲。reply はこの Worker 宛
        spec.onWorkerMessage(
          msg,
          (replyMsg, transfer) => worker.postMessage(replyMsg, transfer),
          pid)
      }
    }
    const onError = (event) => {
      spec.onStderr?.(String(event.message ?? event))
      finish(1)
    }
    worker.addEventListener('message', onMessage)
    worker.addEventListener('error', onError)
    delegated?.start()
    if (netChannel != null) {
      stopNetChannel = serveNetChannel(this.#socketRegistry, pid, netChannel)
    }
    worker.postMessage({
      type: 'init', pid,
      code: spec.code, wasmBytes: spec.wasmBytes, elfBytes: spec.elfBytes,
      filename: spec.filename,
      argv: spec.argv ?? [], cwd: spec.cwd ?? '/', env: spec.env ?? {},
      sab, stdinSab, fsPort: channel.port1, stdinData: spec.stdinData,
      spawnSab: spawnChannel?.sab ?? null,
      spawnPipes: spawnChannel?.pipes ?? null,
      netSab: netChannel?.sab ?? null,
      netSlots: netChannel?.slots ?? null,
      stdinIsTty: spec.stdinIsTty ?? false,
      stdoutIsTty: spec.stdoutIsTty ?? spec.stdinIsTty ?? false,
      stderrIsTty: spec.stderrIsTty ?? spec.stdinIsTty ?? false,
      terminalSize: spec.terminalSize ?? null,
      displayChannel: spec.display?.channel ?? null,
      displayBuffers: spec.display?.buffers ?? null,
      displayXChannel: spec.display?.xChannel ?? null,
      displayPort: spec.display?.port ?? null,
      displayX11Channels: spec.display?.x11Channels ?? null,
      displayPySide6: spec.display?.pyside6 ?? null,
      displayQtDisplay: spec.display?.qtDisplay ?? null,
      serialSab: spec.serial?.sab ?? null,
      serialRxSab: spec.serial?.rxSab ?? null,
      options: spec.options ?? {}
    }, spec.display?.port != null
      ? [channel.port1, spec.display.port]
      : [channel.port1])
    if (spec.stdinData != null) {
      writeStdin(spec.stdinData)
      closeStdin()
    } else if (!spec.stdinPipe) {
      closeStdin()
    }
    const handle = {
      pid,
      exit,
      kill: () => finish(137),
      writeStdin,
      closeStdin,
      onStdinDrain,
      waitStdinDrain,
      get stdinQueuedBytes() { return stdinQueuedBytes },
      get stdinBufferedBytes() {
        return stdinQueuedBytes + stdinWriter.buffered
      },
      get stdinBackpressured() { return stdinBackpressured },
      get stdinQueueLimitBytes() { return stdinQueueLimitBytes },
      get stdinReaderClosed() { return stdinWriter.readerClosed },
      resizeTerminal: (cols, rows) =>
        worker.postMessage({ type: 'terminal-resize', cols, rows }),
      postMessage: (msg, transfer) => worker.postMessage(msg, transfer)
    }
    job.handle = handle
    return handle
  }

  // --- exec / posix_spawn 委譲 ---
  //
  // 親ゲストは SAB 同期 RPC（spawn.js の SpawnClient）で要求する。
  // 子は通常の spawn() で起動するが、pool limiter は通らない
  // （親がスロット保持のまま wait するため）。代わりに
  // maxDelegatedChildren と深さ上限で抑える。
  // 実行ファイル解決・形式判定は起動前に済ませ、ENOENT / ENOEXEC を
  // 同期的に返す（posix_spawn のエラー報告と同じ意味論）。
  // 解決順序はシェルと同じ: 組み込み実行系コマンド名
  // （python / node / clang / java / pip / elf 等）→ PATH 上の
  // 実行ファイル（ELF / wasm / .js / .py / shebang）→
  // commandRunner（シェル組み込み・npm / apt・shellCommand）。

  #createDelegatedChannel(parentSpec, parentStdinSab = null) {
    const channel = createSpawnChannel({
      pipeCount: this.#spawnPipeCount,
      pipeCapacity: this.#spawnPipeCapacity
    })
    const children = new Map() // pid -> child record
    let stop = null
    return {
      channel,
      children,
      start: () => {
        stop ??= serveSyncChannel(channel.sab, (request) =>
          this.#handleSpawnRequest(
            parentSpec, parentStdinSab, channel, children, request))
      },
      dispose: () => {
        stop?.()
        stop = null
        for (const child of children.values()) {
          if (child.result == null) child.handle.kill()
        }
      }
    }
  }

  /**
   * spawn() を通らない常駐ゲスト（Jupyter カーネルセッション等）へ
   * exec / posix_spawn 委譲チャネルを発行する。ゲスト Worker の
   * init に spawnSab / spawnPipes を渡し、SpawnClient を作らせる。
   * parentSpec は spawn spec と同じ形（cwd / env / grants /
   * onStdoutBytes / onStderrBytes / display / options 等）。
   * onStdoutBytes 等は spawn 要求時点で読むため、呼び出し側が
   * parentSpec を書き換えれば次の子から反映される（セルごとの
   * 出力先切替用）。dispose で未終了の委譲子を kill する。
   */
  /**
   * spawn() を通らない常駐ゲスト（Jupyter カーネル等）へ SAB
   * localhost TCP/UDP チャネルを発行する。init に netSab /
   * netSlots を渡し、NetClient を作らせる。dispose で全ソケットを
   * 解放する（相手へ EOF、listen/bind ポート解放）。
   */
  serveNetChannel() {
    const pid = this.#nextPid++
    const channel = createNetChannel()
    const stop = serveNetChannel(this.#socketRegistry, pid, channel)
    return {
      netSab: channel.sab,
      netSlots: channel.slots,
      dispose: () => {
        stop()
        this.#socketRegistry.releaseProcess(pid)
      }
    }
  }

  serveDelegatedSpawn(parentSpec = {}) {
    const delegated = this.#createDelegatedChannel(parentSpec)
    delegated.start()
    return {
      spawnSab: delegated.channel.sab,
      spawnPipes: delegated.channel.pipes,
      dispose: () => delegated.dispose()
    }
  }

  #spawnFs(grants) {
    if (this.#fsAsync != null) return this.#fsAsync
    if (this.#readFile != null) return null
    const key = grants ?? null
    let fs = this.#autoFsByGrants.get(key)
    if (fs == null) {
      const channel = new MessageChannel()
      this.#daemonPort.postMessage(
        { type: 'attach', port: channel.port2, grants }, [channel.port2])
      fs = new AsyncFsClient(channel.port1, '/')
      this.#autoFsByGrants.set(key, fs)
    }
    return fs
  }

  async #readExecutableFile(path, grants) {
    const fs = this.#spawnFs(grants)
    if (fs != null) return fs.readFile(path)
    return this.#readFile(path)
  }

  async #resolveExecutable(path, cwd, env, grants, searchPath = true) {
    const fail = (code, message) => {
      const e = new Error(message ?? code)
      e.code = code
      throw e
    }
    if (typeof path !== 'string' || path === '') fail('ENOENT', 'empty path')
    const normalize = (p) => {
      const parts = []
      for (const part of String(p).split('/')) {
        if (part === '' || part === '.') continue
        if (part === '..') parts.pop()
        else parts.push(part)
      }
      return `/${parts.join('/')}`
    }
    const resolve = (p) => normalize(p.startsWith('/') ? p : `${cwd}/${p}`)
    let candidates
    if (path.includes('/') || !searchPath) {
      candidates = [resolve(path)]
    } else {
      const pathEnv = env.PATH ?? '/usr/local/bin:/usr/bin:/bin'
      candidates = String(pathEnv).split(':')
        .map((dir) => resolve(`${dir === '' ? cwd : dir}/${path}`))
    }
    let lastError = null
    for (const candidate of candidates) {
      let bytes
      try {
        bytes = await this.#readExecutableFile(candidate, grants)
      } catch (e) {
        if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
          lastError = e
          continue
        }
        throw e
      }
      bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
      const detected = detectExecutable(bytes, candidate)
      if (detected == null) {
        fail('ENOEXEC', `exec format error: ${candidate}`)
      }
      return { path: candidate, bytes, runtime: detected.runtime }
    }
    throw lastError ?? Object.assign(
      new Error(`no such file: ${path}`), { code: 'ENOENT' })
  }

  async #handleSpawnRequest(parentSpec, parentStdinSab, channel, children, request) {
    try {
      let result
      if (request.op === 'spawn') {
        result = await this.#delegatedSpawn(
          parentSpec, parentStdinSab, channel, children, request)
      } else if (request.op === 'wait') {
        result = await this.#delegatedWait(children, request)
      } else if (request.op === 'kill') {
        result = this.#delegatedKill(children, request)
      } else {
        const e = new Error(`unknown spawn op: ${request.op}`)
        e.code = 'ENOSYS'
        throw e
      }
      return { json: { ok: true, ...result }, binary: null }
    } catch (e) {
      return {
        json: {
          ok: false,
          error: { code: e?.code ?? 'EIO', message: String(e?.message ?? e) }
        },
        binary: null
      }
    }
  }

  /**
   * 委譲子の Worker options。runtimeOptions 注入があればそれを、
   * 無ければ親 options の資産系キー引き継ぎを使う。
   * 戻り値 null は「この実行系は組み込みとして扱わない」
   * （java 無効時等。commandRunner / ENOENT へ回す）。
   */
  async #runtimeOptionsFor(runtime, ctx) {
    const parentOptions = ctx.parentSpec.options ?? {}
    const inherited = {}
    for (const key of [
      'pyodideUrl', 'pyodideIndexURL', 'pyodideSha256', 'locale',
      'elfModuleUrl', 'wasmModule', 'wasmUrl', 'wasmSha256',
      'javaScriptUrl', 'javaScriptSha256', 'progressMessage'
    ]) {
      if (parentOptions[key] != null) inherited[key] = parentOptions[key]
    }
    const entry = this.#runtimeOptions?.[runtime]
    if (entry == null) return inherited
    const value = typeof entry === 'function'
      ? await entry(runtime, ctx)
      : entry
    if (value == null) return null
    return { ...inherited, ...value }
  }

  /**
   * 組み込み実行系コマンド名（python / node / clang / java / pip /
   * elf）を子 spec へ解決する。対象外・無効化された実行系は null
   * （PATH 解決 → commandRunner の順でフォールバックする）。
   * シェルの名前解決（外部コマンドが rootfs より優先）と同じ順序。
   */
  async #builtinChildSpec(command, args, ctx) {
    const { cwd, env, parentSpec } = ctx
    const fail = (code, message) => {
      const e = new Error(message ?? code)
      e.code = code
      throw e
    }
    const normalizeAlias = (p) => p === '/workspace'
      ? '/home/user/workspace'
      : p.startsWith('/workspace/')
        ? `/home/user/workspace${p.slice('/workspace'.length)}`
        : p
    let runtime = null
    let spec = null
    if (command === 'python' || command === 'python3') {
      runtime = 'python'
      spec = { argv: args.map(normalizeAlias) }
    } else if (command === 'pip' || command === 'pip3') {
      runtime = 'python'
      spec = { argv: ['-m', 'pip', ...args] }
    } else if (command === 'node' || command === 'nodejs') {
      runtime = 'node'
      if (args[0] === '-e' || args[0] === '--eval') {
        if (args[1] == null) fail('EINVAL', 'node -e requires code')
        spec = {
          code: args[1],
          filename: `${cwd}/[eval]`,
          argv: args.slice(2)
        }
      } else if (args[0] === '--version' || args[0] === '-v') {
        spec = {
          code: 'console.log(process.version)',
          filename: `${cwd}/[eval]`,
          argv: []
        }
      } else if (args[0] != null && !args[0].startsWith('-')) {
        const path = normalizeAlias(args[0].startsWith('/')
          ? args[0]
          : `${cwd}/${args[0].replace(/^\.\//, '')}`)
        let code
        try {
          code = new TextDecoder().decode(
            await this.#readExecutableFile(path, parentSpec.grants))
        } catch (e) {
          if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e
          // 実 Node と同じく起動後にエラー終了する（Popen 自体は成功）
          code = 'console.error(' +
            JSON.stringify(`Error: Cannot find module '${path}'`) +
            '); process.exit(1)'
        }
        spec = { code, filename: path, argv: args.slice(1) }
      } else {
        return null // REPL・その他オプションは commandRunner へ
      }
    } else if (command === 'clang' || command === 'clang++' ||
        command === 'wasm-ld' || command === 'cc' || command === 'c++' ||
        command === 'gcc' || command === 'g++') {
      // cc / gcc 等は clang へ写像する（make の既定 CC=cc / CXX=g++
      // や直接 exec でも動くように。argv[0] はドライバ判定用に
      // clang / clang++ へ寄せる）
      runtime = 'clang'
      const driver = command === 'c++' || command === 'g++'
        ? 'clang++'
        : command === 'wasm-ld' ? 'wasm-ld' : 'clang'
      spec = { argv: [driver, ...args.map(normalizeAlias)] }
    } else if (command === 'java' || command === 'javac') {
      runtime = 'java'
      spec = {
        argv: (command === 'javac'
          ? ['-m', 'jdk.compiler/com.sun.tools.javac.Main', ...args]
          : args).map(normalizeAlias)
      }
      env.DISPLAY = ''
    } else if (command === 'elf') {
      if (args[0] == null) return null
      const exe = await this.#resolveExecutable(
        normalizeAlias(args[0]), cwd, env, parentSpec.grants)
      if (exe.runtime !== 'elf') {
        fail('ENOEXEC', `exec format error: ${exe.path}`)
      }
      runtime = 'elf'
      spec = {
        elfBytes: exe.bytes,
        argv: [args[0], ...args.slice(1)],
        protectedPaths: [exe.path]
      }
    } else {
      return null
    }
    if (this.#workerUrls[runtime] == null) return null
    const options = await this.#runtimeOptionsFor(runtime, ctx)
    if (options == null) return null
    env.HOME ??= '/home/user'
    env.PWD = cwd
    return { runtime, ...spec, options }
  }

  async #delegatedSpawn(parentSpec, parentStdinSab, channel, children, request) {
    // 表示チャネルは委譲子にも新規発行する（displayFactory が
    // 設定され親が表示付きの場合のみ。移行第5段階）
    const fail = (code, message) => {
      const e = new Error(message ?? code)
      e.code = code
      throw e
    }
    const depth = parentSpec._spawnDepth ?? 0
    if (depth >= 8) fail('EAGAIN', 'spawn depth limit')
    if (this.#delegatedRunning >= this.#maxDelegatedChildren) {
      fail('EAGAIN', 'too many delegated children')
    }
    const normalizeAlias = (p) => typeof p !== 'string' ? p
      : p === '/workspace'
        ? '/home/user/workspace'
        : p.startsWith('/workspace/')
          ? `/home/user/workspace${p.slice('/workspace'.length)}`
          : p
    const cwd = normalizeAlias(request.cwd ?? parentSpec.cwd ?? '/')
    const env = Array.isArray(request.env)
      ? Object.fromEntries(request.env.map((entry) => {
          const i = String(entry).indexOf('=')
          return i === -1
            ? [String(entry), '']
            : [String(entry).slice(0, i), String(entry).slice(i + 1)]
        }))
      : { ...(request.env ?? parentSpec.env ?? {}) }
    const command = normalizeAlias(request.path ?? '')
    const argv = (request.argv ?? [command]).map(String)
    const args = argv.slice(1)
    const shellCommand = request.shellCommand ?? null
    const fs = this.#spawnFs(parentSpec.grants)
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()

    // --- stdio 配線（解決失敗時も後始末できるよう先に張る） ---
    const closers = [] // 子終了時に閉じるもの
    const flushers = [] // 子終了後に完了を待つもの（ファイル書き込み）
    const ringOf = (stdio) => {
      const ring = channel.pipes[stdio.ring]
      if (ring == null) fail('EINVAL', `bad pipe ring: ${stdio.ring}`)
      // リングを初期化する（親は spawn 応答までブロックしている）
      new Int32Array(ring, 0, 4).fill(0)
      return ring
    }
    // 戻り値 {onBytes, onText, preferText}: preferText は親の
    // onStdout（テキスト）へそのまま流す inherit の場合のみ。
    const wireOutput = async (name, stdio) => {
      const mode = stdio?.mode ?? 'inherit'
      if (mode === 'null') return { onBytes: null, onText: null }
      if (mode === 'inherit') {
        const bytesCb = name === 'stdout'
          ? parentSpec.onStdoutBytes : parentSpec.onStderrBytes
        const textCb = name === 'stdout'
          ? parentSpec.onStdout : parentSpec.onStderr
        if (bytesCb != null) {
          return {
            onBytes: bytesCb,
            onText: (text) => bytesCb(encoder.encode(text)),
            inherit: true
          }
        }
        if (textCb != null) {
          return {
            onBytes: (bytes) => textCb(bytes),
            onText: textCb,
            preferText: true,
            inherit: true
          }
        }
        return { onBytes: null, onText: null, inherit: true }
      }
      if (mode === 'pipe') {
        const writer = makeRingWriter(ringOf(stdio))
        closers.push(() => writer.close())
        return {
          onBytes: writer.write,
          onText: (text) => writer.write(encoder.encode(text))
        }
      }
      if (mode === 'file') {
        if (fs == null) fail('ENOSYS', 'file stdio needs fsAsync')
        const path = normalizeAlias(stdio.path.startsWith('/')
          ? stdio.path : `${cwd}/${stdio.path}`)
        const fileHandle = await fs.open(path, {
          write: true, create: true,
          truncate: !stdio.append, append: !!stdio.append
        })
        let chain = Promise.resolve()
        const write = (bytes) => {
          chain = chain.then(() => fs.write(fileHandle, bytes))
            .catch(() => {})
        }
        flushers.push(async () => {
          await chain
          await fs.close(fileHandle).catch(() => {})
        })
        return {
          onBytes: write,
          onText: (text) => write(encoder.encode(text))
        }
      }
      fail('EINVAL', `bad ${name} mode: ${mode}`)
    }
    let stdoutWire
    let stderrWire
    try {
      stdoutWire = await wireOutput('stdout', request.stdout)
      // stderr=STDOUT（subprocess の合流指定）は stdout と同じ配線
      stderrWire = request.stderr?.mode === 'stdout'
        ? stdoutWire
        : await wireOutput('stderr', request.stderr)
    } catch (e) {
      for (const close of closers) close()
      for (const flush of flushers) await flush().catch(() => {})
      throw e
    }
    const cleanupWiring = async () => {
      for (const close of closers) close()
      for (const flush of flushers) await flush().catch(() => {})
    }
    const ctx = {
      parentSpec, command, args, cwd, env,
      onStderrBytes: stderrWire.onBytes ?? (() => {})
    }

    let childSpec = null
    let runnerSpec = null
    try {
      if (request.runtime != null) {
        // 仮想ランタイム（node REPL / -p 等、ファイルの無いコード実行）
        const runtime = request.runtime
        if (this.#workerUrls[runtime] == null) {
          fail('ENOSYS', `no worker for runtime: ${runtime}`)
        }
        const options = await this.#runtimeOptionsFor(runtime, ctx) ?? {}
        childSpec = {
          runtime,
          code: typeof request.code === 'string' ? request.code : '',
          filename: request.filename ?? undefined,
          argv: Array.isArray(request.argv) ? request.argv.map(String) : [],
          options
        }
        env.HOME ??= '/home/user'
        env.PWD = cwd
      } else if (shellCommand != null) {
        if (typeof this.#commandRunner !== 'function') {
          fail('ENOSYS', 'shell command requires commandRunner')
        }
        runnerSpec = { command: 'sh', args: [], shellCommand }
      } else {
        if (!command.includes('/')) {
          childSpec = await this.#builtinChildSpec(command, args, ctx)
        }
        if (childSpec == null) {
          let exe = null
          try {
            exe = await this.#resolveExecutable(
              command, cwd, env, parentSpec.grants,
              request.searchPath !== false)
          } catch (e) {
            if (e?.code !== 'ENOENT' && e?.code !== 'ENOEXEC') throw e
            // システム bin パス（/bin/sh、execvp の PATH 候補
            // /usr/bin/cc 等）は実ファイルが無ければ basename で
            // 組み込み実行系・シェル組み込みへ寄せる（make の
            // レシピ実行は /bin/sh -c と execvp 候補で来る。
            // apt で実物を入れた場合は上の解決で見つかる）
            const binPath =
              /^\/(?:usr\/local\/bin|usr\/bin|bin)\/([^/]+)$/.exec(command)
            const baseName = binPath != null
              ? (binPath[1] === 'dash' ? 'sh' : binPath[1])
              : null
            if (baseName != null) {
              childSpec = await this.#builtinChildSpec(baseName, args, ctx)
            }
            if (childSpec == null &&
                typeof this.#commandRunner === 'function') {
              // シェル組み込み・npm / apt・shebang スクリプト等。
              // runner が null を返したら元の ENOENT / ENOEXEC。
              runnerSpec = {
                command: baseName ?? command,
                args,
                shellCommand: null,
                cause: e
              }
            } else if (childSpec == null) {
              throw e
            }
          }
          if (exe != null) {
            if (this.#workerUrls[exe.runtime] == null) {
              fail('ENOSYS', `no worker for runtime: ${exe.runtime}`)
            }
            const options = await this.#runtimeOptionsFor(
              exe.runtime, ctx) ?? {}
            childSpec = {
              runtime: exe.runtime,
              options: {
                ...options,
                ...(exe.runtime === 'elf'
                  ? { protectedPath: exe.path } : {})
              },
              protectedPaths: exe.runtime === 'elf'
                ? [exe.path] : undefined
            }
            if (exe.runtime === 'elf') {
              childSpec.elfBytes = exe.bytes
              childSpec.argv = argv
            } else if (exe.runtime === 'wasi') {
              childSpec.wasmBytes = exe.bytes
              childSpec.argv = argv
            } else if (exe.runtime === 'node') {
              childSpec.code = decoder.decode(exe.bytes)
              childSpec.filename = exe.path
              childSpec.argv = argv.slice(1)
            } else if (exe.runtime === 'python') {
              childSpec.code = decoder.decode(exe.bytes)
              // sys.argv[0] は解決済み実パス（PATH 上のスクリプトでも
              // run_path が開ける。従来は argv[0] のまま未接続だった）
              childSpec.argv = [exe.path, ...argv.slice(1)]
              env.HOME ??= '/home/user'
              env.PWD = cwd
            }
          }
        }
      }

      // --- stdin 配線 ---
      const stdinMode = request.stdin?.mode ?? 'inherit'
      let stdinRing = null
      let stdinData = null
      let inheritStdinSab = null
      if (stdinMode === 'pipe') {
        stdinRing = ringOf(request.stdin)
      } else if (stdinMode === 'file') {
        const path = normalizeAlias(request.stdin.path.startsWith('/')
          ? request.stdin.path : `${cwd}/${request.stdin.path}`)
        stdinData = await this.#readExecutableFile(path, parentSpec.grants)
      } else if (stdinMode === 'inherit' && request.exec &&
          parentStdinSab != null && runnerSpec == null) {
        // exec 近似: 親は wait でブロックしているので stdin リングを
        // そのまま子へ渡す。子終了でリングは閉じる（親も直後に終了する
        // 前提）。非 exec の inherit stdin は EOF（親と競合するため）。
        inheritStdinSab = parentStdinSab
      } else if (stdinMode !== 'inherit' && stdinMode !== 'null') {
        fail('EINVAL', `bad stdin mode: ${stdinMode}`)
      }

      this.#delegatedRunning++
      let handle
      try {
        if (runnerSpec != null) {
          const runnerHandle = await this.#commandRunner({
            command: runnerSpec.command,
            args: runnerSpec.args,
            shellCommand: runnerSpec.shellCommand,
            cwd,
            env,
            onStdoutBytes: stdoutWire.onBytes ?? (() => {}),
            onStderrBytes: stderrWire.onBytes ?? (() => {})
          })
          if (runnerHandle == null) {
            throw runnerSpec.cause ?? Object.assign(
              new Error(`no such file: ${command}`), { code: 'ENOENT' })
          }
          handle = { pid: this.#nextPid++, ...runnerHandle }
          if (stdinData != null) {
            handle.writeStdin(stdinData)
            handle.closeStdin()
          } else if (stdinRing == null) {
            handle.closeStdin()
          }
        } else {
          if (childSpec.runtime === 'elf') {
            // rootfs の bin / ライブラリ検索（tools.ts の
            // buildAvfsElfSpec と同じ既定。/lib は同梱 glibc 専用）
            env.PATH =
              '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:' +
              '/usr/sbin:/sbin:/usr/games:/usr/local/games' +
              (env.PATH ? `:${env.PATH}` : '')
            env.LD_LIBRARY_PATH =
              '/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu:' +
              '/usr/local/lib' +
              (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : '')
            env.TERM ??= 'xterm-256color'
          }
          Object.assign(childSpec, {
            cwd,
            env,
            grants: parentSpec.grants,
            spawn: true,
            _preAcquired: true,
            _limiterCounted: false,
            _spawnDepth: depth + 1,
            terminalSize: parentSpec.terminalSize,
            // tty 性は inherit した stdio だけ引き継ぐ
            // （pipe/file/null へ差し替えた段は tty ではない）
            stdinIsTty: inheritStdinSab != null
              ? parentSpec.stdinIsTty : false,
            stdoutIsTty: stdoutWire.inherit === true
              ? (parentSpec.stdoutIsTty ?? parentSpec.stdinIsTty)
              : false,
            stderrIsTty: stderrWire.inherit === true
              ? (parentSpec.stderrIsTty ?? parentSpec.stdinIsTty)
              : false,
            // http 疑似サーバ等のホスト委譲と進捗・termios は
            // 委譲子からも親と同じ宛先へ届ける（onExit は継承しない）
            onWorkerMessage: parentSpec.onWorkerMessage,
            onWorkerExit: parentSpec.onWorkerExit,
            onProgress: parentSpec.onProgress,
            onTermiosChange: parentSpec.onTermiosChange
          })
          const applyWire = (name, wire) => {
            if (wire.preferText) {
              childSpec[name === 'stdout' ? 'onStdout' : 'onStderr'] =
                wire.onText
            } else if (wire.onBytes != null) {
              childSpec[name === 'stdout'
                ? 'onStdoutBytes' : 'onStderrBytes'] = wire.onBytes
            }
          }
          applyWire('stdout', stdoutWire)
          if (stderrWire !== stdoutWire) applyWire('stderr', stderrWire)
          else if (stdoutWire.preferText) {
            childSpec.onStderr = stdoutWire.onText
          } else if (stdoutWire.onBytes != null) {
            childSpec.onStderrBytes = stdoutWire.onBytes
          }
          if (parentSpec.display != null &&
              typeof this.#displayFactory === 'function') {
            try {
              const attached = await this.#displayFactory(
                childSpec.runtime, env)
              if (attached?.display != null) {
                childSpec.display = attached.display
                Object.assign(env, attached.env ?? {})
                childSpec._displayDispose = attached.dispose ?? null
              }
            } catch { /* 表示なしで続行 */ }
          }
          if (childSpec.runtime === 'python' &&
              typeof this.#serialFactory === 'function') {
            try {
              const attached = await this.#serialFactory()
              if (attached?.serial != null) {
                childSpec.serial = attached.serial
                childSpec._serialDispose = attached.dispose ?? null
              }
            } catch { /* シリアルなしで続行 */ }
          }
          if (stdinRing != null) childSpec.stdinPipe = true
          else if (stdinData != null) childSpec.stdinData = stdinData
          else if (inheritStdinSab != null) {
            childSpec._stdinSab = inheritStdinSab
            childSpec.stdinPipe = true
          }
          handle = await this.spawn(childSpec)
        }
      } catch (e) {
        this.#delegatedRunning--
        throw e
      }
      const record = { pid: handle.pid, handle, result: null, signal: null }
      record.exit = handle.exit.then(async ({ code }) => {
        record.result = { pid: handle.pid, code, signal: record.signal }
        this.#delegatedRunning--
        for (const close of closers) close()
        for (const flush of flushers) await flush()
        return record.result
      })
      children.set(handle.pid, record)
      if (stdinRing != null) {
        pumpRingToChild(stdinRing, handle, () => record.result == null)
      }
      return { pid: handle.pid }
    } catch (e) {
      await cleanupWiring()
      throw e
    }
  }

  async #delegatedWait(children, request) {
    const fail = (code, message) => {
      const e = new Error(message ?? code)
      e.code = code
      throw e
    }
    const pid = request.pid ?? -1
    let records
    if (pid === -1) {
      records = [...children.values()]
    } else if (pid > 0) {
      const record = children.get(pid)
      records = record != null ? [record] : []
    } else {
      fail('EINVAL', 'process-group wait is not supported')
    }
    if (records.length === 0) fail('ECHILD', 'no child processes')
    const done = records.find((r) => r.result != null)
    if (done != null) {
      children.delete(done.pid)
      return { result: done.result }
    }
    if (request.nohang) return { result: null }
    const exits = records.map((r) => r.exit)
    let result
    if (request.timeoutMs != null && request.timeoutMs >= 0) {
      // タイムアウト時は回収せず result:null（subprocess の
      // wait(timeout=) / communicate(timeout=) 用）
      result = await Promise.race([
        ...exits,
        new Promise((resolve) =>
          setTimeout(() => resolve(null), request.timeoutMs))
      ])
      if (result == null) return { result: null, timeout: true }
    } else {
      result = await Promise.race(exits)
    }
    children.delete(result.pid)
    return { result }
  }

  #delegatedKill(children, request) {
    const fail = (code, message) => {
      const e = new Error(message ?? code)
      e.code = code
      throw e
    }
    const record = children.get(request.pid)
    if (record == null || record.result != null) {
      fail('ESRCH', `no such child: ${request.pid}`)
    }
    const signal = request.signal ?? 9
    if (signal === 0) return {}
    if (![1, 2, 6, 9, 15].includes(signal)) {
      fail('EINVAL', `unsupported signal: ${signal}`)
    }
    record.signal = signal
    record.handle.kill()
    return {}
  }

  /**
   * パイプライン: 全段を同時起動し、前段 stdout を後段 stdin へ流す。
   * スロットは acquireAll で一括確保するので、段数分の同時実行が
   * 保証されない限り起動しない（パイプ詰まりデッドロック回避）。
   * - バイナリ stdout（Uint8Array 等）は文字列化せずバイト列のまま
   *   次段 stdin へ流す。テキストは従来どおり。
   * - 段が終了したら次段の stdin を閉じる（EOF 伝播。滞留分を
   *   流し切ってから閉じる）。
   * - 下流が先に終了し、上流がさらに書こうとしたら上流を kill する
   *   （SIGPIPE 相当。options.sigpipe=false で無効化、その場合書き込みは
   *   ドロップされる）。
   * - バックプレッシャ: 下流 stdin キューが上限
   *   （下流 spec.stdinQueueLimitBytes、無ければ
   *   options.stdinQueueLimitBytes、既定 1MiB）に達したら、後続
   *   チャンクはリンク側 pending に保留し、下流 drain で再開する。
   *   pending も上限を超える場合は滞留を際限なく増やさないため
   *   options.stdinOverflow で処理する: 'kill'（既定、上流を kill し
   *   保留分は流し切る）/ 'drop'（超過分を捨て上流は継続）/
   *   'buffer'（従来どおり無制限に溜める）。sigpipe=false の既定は
   *   'drop'。上限 Infinity でも無制限になる。
   *   worker へ stdout 停止を伝える経路が無いため、無損失・有界・
   *   上流継続の三立はできない（docs/stdin-pipeline.md 参照）。
   * - 終了コードは最終段。options.pipefail=true なら最初の非0。
   * 戻り値: {pids, stages, links, exit: Promise<{code, codes}>, kill()}
   * links[i]: {pendingBytes, blocked, overflowed} の読み取り専用ビュー。
   */
  async pipeline(specs, options = {}) {
    if (specs.length === 0) throw new Error('pipeline: empty specs')
    const overflowMode = options.stdinOverflow ??
      (options.sigpipe === false ? 'drop' : 'kill')
    if (!['kill', 'drop', 'buffer'].includes(overflowMode)) {
      throw new RangeError(
        "stdinOverflow must be 'kill', 'drop' or 'buffer'")
    }
    // スロット確保前に検証する（不正値でスロットを漏らさない）
    const linkLimits = specs.slice(1).map((spec) =>
      validateStdinQueueLimit(
        spec.stdinQueueLimitBytes ?? options.stdinQueueLimitBytes))
    for (const spec of specs) {
      validateStdinQueueLimit(spec.stdinQueueLimitBytes)
    }
    await this.#limiter.acquireAll(specs.map((spec) => ({
      runtime: spec.runtime,
      estimatedMemoryBytes: spec.estimatedMemoryBytes ??
        DEFAULT_ESTIMATED_MEMORY[spec.runtime] ?? 0
    })))
    let stages = null
    const encoder = new TextEncoder()
    const chunkBytes = (data) => typeof data === 'string'
      ? encoder.encode(data).length
      : data.byteLength ?? data.length ?? 0
    const links = linkLimits.map((limitBytes, index) => ({
      index, limitBytes, target: null, pending: [], pendingBytes: 0,
      broken: false, blocked: false, overflowed: false,
      upstreamExited: false, downstreamClosed: false,
      killUpstreamPending: false
    }))
    const killUpstream = (link) => {
      if (stages != null) stages[link.index]?.kill()
      else link.killUpstreamPending = true
    }
    const maybeCloseDownstream = (link) => {
      if (link.upstreamExited && link.pending.length === 0 &&
          link.target != null && !link.downstreamClosed) {
        link.downstreamClosed = true
        link.target.closeStdin()
      }
    }
    const flushLink = (link) => {
      if (link.target == null || link.broken) return
      if (link.blocked) { maybeCloseDownstream(link); return }
      while (link.pending.length > 0) {
        const data = link.pending.shift()
        link.pendingBytes -= chunkBytes(data)
        const ok = link.target.writeStdin(data)
        if (!ok) {
          if (link.target.stdinBackpressured) {
            link.blocked = true
            break
          }
          // readerClosed / 終了済み: SIGPIPE 相当
          link.broken = true
          link.pending.length = 0
          link.pendingBytes = 0
          if (options.sigpipe !== false) killUpstream(link)
          return
        }
      }
      if (link.pending.length === 0) link.blocked = false
      maybeCloseDownstream(link)
    }
    const onLinkData = (link, data) => {
      if (link.broken) {
        if (options.sigpipe !== false) killUpstream(link)
        return
      }
      if (link.overflowed) return // 超過分は捨てる（kill/drop 共通）
      if (link.target != null && !link.blocked &&
          link.pending.length === 0) {
        const ok = link.target.writeStdin(data)
        if (!ok) {
          if (link.target.stdinBackpressured) link.blocked = true
          else {
            link.broken = true
            if (options.sigpipe !== false) killUpstream(link)
          }
        }
        return
      }
      const size = chunkBytes(data)
      if (overflowMode !== 'buffer' && Number.isFinite(link.limitBytes) &&
          link.pending.length > 0 &&
          link.pendingBytes + size > link.limitBytes) {
        link.overflowed = true
        if (overflowMode === 'kill') killUpstream(link)
        return
      }
      link.pending.push(data)
      link.pendingBytes += size
    }
    const stageSpecs = specs.map((spec, i) => ({
      ...spec,
      _preAcquired: true,
      stdinPipe: i > 0 ? true : spec.stdinPipe,
      // 下流段の stdin はパイプ、上流段の stdout はパイプ
      stdinIsTty: i > 0 ? false : spec.stdinIsTty,
      stdoutIsTty: i < specs.length - 1 ? false : spec.stdoutIsTty,
      // 下流段の stdin はリンクが所有する。spec.stdinData が残ると
      // spawn 時に即 EOF になりパイプデータが届かない（第3段階で発見）
      stdinData: i > 0 ? undefined : spec.stdinData,
      stdinQueueLimitBytes: i > 0
        ? linkLimits[i - 1] : spec.stdinQueueLimitBytes,
      // onStdoutBytes 指定時もリンクへ流すため両経路を横取りする。
      // spawn 側の配送でバイナリは Uint8Array 化済み、テキストは
      // 文字列（onStdoutBytes 時は UTF-8 バイト列）のまま届く。
      onStdout: (data) => {
        spec.onStdout?.(data)
        if (i < links.length) onLinkData(links[i], data)
      },
      onStdoutBytes: spec.onStdoutBytes == null ? undefined : (data) => {
        spec.onStdoutBytes(data)
        if (i < links.length) onLinkData(links[i], data)
      }
    }))
    stages = await Promise.all(stageSpecs.map((spec) => this.spawn(spec)))
    links.forEach((link, i) => {
      link.target = stages[i + 1]
      link.target.onStdinDrain(() => {
        link.blocked = false
        flushLink(link)
      })
      if (link.killUpstreamPending) stages[i].kill()
      stages[i].exit.then(() => {
        link.upstreamExited = true
        flushLink(link)
        maybeCloseDownstream(link)
      })
      stages[i + 1].exit.then(() => {
        link.broken = true
        link.pending.length = 0
        link.pendingBytes = 0
      })
      flushLink(link)
    })
    const exit = Promise.all(stages.map((s) => s.exit)).then((results) => {
      const codes = results.map((r) => r.code)
      const code = options.pipefail
        ? (codes.find((c) => c !== 0) ?? 0)
        : codes[codes.length - 1]
      return { code, codes }
    })
    return {
      pids: stages.map((s) => s.pid),
      stages,
      links: links.map((link) => ({
        get pendingBytes() { return link.pendingBytes },
        get blocked() { return link.blocked },
        get overflowed() { return link.overflowed }
      })),
      exit,
      kill: () => { for (const s of stages) s.kill() }
    }
  }

}
