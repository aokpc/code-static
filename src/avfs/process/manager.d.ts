// manager.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
import type { AsyncFsClient, FsGrant } from '../vfs/clients.js'

export type AvfsRuntime = 'node' | 'wasi' | 'elf' | 'python' | 'clang' | 'java'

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
  stdinIsTty?: boolean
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
  options?: Record<string, unknown>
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
}
