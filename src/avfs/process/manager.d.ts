// manager.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
import type { AsyncFsClient, FsGrant } from '../vfs/clients.js'

export type AvfsRuntime =
  | 'node' | 'wasi' | 'elf' | 'python' | 'clang' | 'java' | 'emscripten'

export interface ProcessManagerOptions {
  /** VFS デーモン Worker への MessagePort（attach 要求を送る） */
  daemonPort: MessagePort
  workerUrls: Partial<Record<AvfsRuntime, URL | string>>
  workerFactory?: (url: URL | string) => Worker
  limits?: Partial<Record<AvfsRuntime, number>>
  memoryBudgets?: Partial<Record<AvfsRuntime, number>>
  warmPool?: Partial<Record<AvfsRuntime, number>>
  recycleHeapBytes?: number
  maxReuse?: number
  warmIdleTimeoutMs?: number
  fsAsync?: AsyncFsClient | null
  readFile?: ((path: string) => Promise<Uint8Array>) | null
  maxDelegatedChildren?: number
  spawnPipeCount?: number
  spawnPipeCapacity?: number
  /** exec/posix_spawn 委譲子へ表示チャネルを新規発行する（第5段階） */
  displayFactory?: (
    runtime: AvfsRuntime,
    env: Record<string, string>
  ) => Promise<{
    display: SpawnSpec['display']
    env?: Record<string, string>
    dispose?: () => void
  } | null>
  /** exec/posix_spawn 委譲子の Python へ WebSerial チャネルを発行する */
  serialFactory?: () => Promise<{
    serial: SpawnSpec['serial']
    dispose?: () => void
  } | null>
  /**
   * 委譲子（組み込みコマンド名・実行ファイル）の Worker options。
   * null を返した実行系は組み込みとして扱わず commandRunner /
   * ENOENT へ回す（java 無効時等）。
   */
  runtimeOptions?: Partial<Record<
    AvfsRuntime,
    | Record<string, unknown>
    | ((
        runtime: AvfsRuntime,
        ctx: {
          parentSpec: SpawnSpec
          command: string
          args: string[]
          cwd: string
          env: Record<string, string>
          onStderrBytes: (data: Uint8Array) => void
        }
      ) => Promise<Record<string, unknown> | null> |
        Record<string, unknown> | null)
  >>
  /**
   * ファイル・組み込み実行系で解決できないコマンドと
   * shellCommand（subprocess shell=True）をホスト側で実行する。
   * コマンド不在なら null（ENOENT になる）。
   */
  commandRunner?: (spec: {
    command: string
    args: string[]
    shellCommand: string | null
    cwd: string
    env: Record<string, string>
    onStdoutBytes: (data: Uint8Array) => void
    onStderrBytes: (data: Uint8Array) => void
  }) => Promise<{
    exit: Promise<{ code: number }>
    kill(): void
    writeStdin(data: string | Uint8Array): void
    closeStdin(): void
  } | null>
}

export interface SpawnSpec {
  runtime: AvfsRuntime
  code?: string
  wasmBytes?: Uint8Array | ArrayBuffer
  elfBytes?: Uint8Array | ArrayBuffer
  filename?: string
  argv?: string[]
  cwd?: string
  env?: Record<string, string>
  grants?: FsGrant[]
  onStdout?: (data: string | Uint8Array) => void
  onStderr?: (data: string | Uint8Array) => void
  onStdoutBytes?: (data: Uint8Array) => void
  onStderrBytes?: (data: Uint8Array) => void
  stdoutBinary?: boolean
  stdinData?: string | Uint8Array
  stdinPipe?: boolean
  stdinQueueLimitBytes?: number
  onStdinDrain?: () => void
  priority?: 'interactive' | 'background'
  estimatedMemoryBytes?: number
  session?: boolean
  spawn?: boolean
  /** SAB localhost TCP/UDP（127.0.0.1のみ）。既定 wasi/elf/node/python で有効 */
  net?: boolean
  stdinIsTty?: boolean
  stdoutIsTty?: boolean
  stderrIsTty?: boolean
  terminalSize?: { cols: number; rows: number } | null
  /** 実行中ファイル保護（ETXTBSY/EBUSY）。別名は自動展開される */
  protectedPath?: string
  protectedPaths?: string[]
  /** Worker からの進捗表示（Pyodide ロード中等） */
  onProgress?: (message: string) => void
  onTermiosChange?: (state: {
    type: 'termios'
    canonical?: boolean
    echo?: boolean
    [key: string]: unknown
  }) => void
  /**
   * stdout/stderr/exit/termios/progress 以外の Worker メッセージ
   * （Node http 疑似サーバのホスト委譲等）。reply はその Worker
   * への返信。委譲子へも継承される。
   */
  onWorkerMessage?: (
    message: { type: string; [key: string]: unknown },
    reply: (message: unknown, transfer?: Transferable[]) => void,
    pid: number
  ) => void
  /** プロセス終了通知（委譲子へも継承） */
  onWorkerExit?: (pid: number) => void
  /** このプロセス自身の終了のみ（委譲子へ継承しない） */
  onExit?: (code: number, pid: number) => void
  options?: Record<string, unknown>
  /** 表示チャネル（第5段階）。コンポジタ側 attach は呼び出し側 */
  display?: {
    channel: unknown
    buffers: Array<{ handle: number; sab: SharedArrayBuffer }>
    xChannel?: unknown
    port?: MessagePort
  } | null
  /** プロセス終了時に呼ばれる後始末（表示チャネル解放等） */
  _displayDispose?: (() => void) | null
  /** WebSerial 中継チャネル（Python serial シム用） */
  serial?: { sab: SharedArrayBuffer; rxSab: SharedArrayBuffer } | null
  _serialDispose?: (() => void) | null
  [key: string]: unknown
}

export interface PipelineHandle {
  pids: number[]
  stages: ProcessHandle[]
  links: Array<{
    readonly pendingBytes: number
    readonly blocked: boolean
    readonly overflowed: boolean
  }>
  exit: Promise<{ code: number; codes: number[] }>
  kill(): void
}

export interface ProcessHandle {
  pid: number
  exit: Promise<{ code: number; heapBytes?: number }>
  kill(): void
  /** 上限到達で false（データ自体は受け付ける） */
  writeStdin(data: string | Uint8Array): boolean
  closeStdin(): void
  onStdinDrain(cb: () => void): () => void
  waitStdinDrain(): Promise<boolean>
  readonly stdinQueuedBytes: number
  readonly stdinBufferedBytes: number
  resizeTerminal(cols: number, rows: number): void
  postMessage(message: unknown, transfer?: Transferable[]): void
}

export declare const DEFAULT_STDIN_QUEUE_LIMIT_BYTES: number

export declare function computePythonLimit(options?: {
  hardwareConcurrency?: number
  deviceMemoryGB?: number
}): number

export declare class ProcessManager {
  constructor(options: ProcessManagerOptions)
  spawn(spec: SpawnSpec): Promise<ProcessHandle>
  pipeline(
    specs: SpawnSpec[],
    options?: {
      pipefail?: boolean
      sigpipe?: boolean
      stdinQueueLimitBytes?: number
      stdinOverflow?: 'kill' | 'drop' | 'buffer'
    }
  ): Promise<PipelineHandle>
  list(): Array<{ pid: number; runtime: AvfsRuntime; state: string }>
  wait(pid: number): Promise<{ code: number; heapBytes?: number } | null>
  kill(pid: number): boolean
  stats(runtime: AvfsRuntime): {
    limit: number
    running: number
    queued: number
    idleWarm: number
  }
  prewarm(runtime: AvfsRuntime, options?: Record<string, unknown>): Promise<void>
  /**
   * spawn() を通らない常駐ゲスト（Jupyter カーネル等）へ
   * exec/posix_spawn 委譲チャネルを発行する。
   */
  serveDelegatedSpawn(parentSpec?: SpawnSpec): {
    spawnSab: SharedArrayBuffer
    spawnPipes: SharedArrayBuffer[]
    dispose(): void
  }
  /** 常駐ゲスト（Jupyter カーネル等）へ SAB localhost TCP/UDP を発行する */
  serveNetChannel(): {
    netSab: SharedArrayBuffer
    netSlots: SharedArrayBuffer[]
    dispose(): void
  }
}
