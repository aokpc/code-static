// 外部コマンド（clang / clang++ / ./a.out / python）のメインスレッド側実装。
// 各ツールは専用Workerで動き、stdinはSABチャネルでターミナルとつながる。
import type { ExternalContext } from './shell'
import { StdinWriter, stdinChannelSupported } from './stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from './tool-protocol'
import { writeBytes, zenfsPromises } from './vfs'

import ClangWorker from './workers/clang.worker?worker'
import PythonWorker from './workers/python.worker?worker'
import WasmWorker from './workers/wasm.worker?worker'

const MAX_FILES = 2000
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

class Interrupted extends Error {
  constructor() {
    super('interrupted')
    this.name = 'Interrupted'
  }
}

interface Pending {
  resolve: (result: { code: number; files?: FileTree }) => void
  reject: (e: Error) => void
  onStdout: (data: Uint8Array) => void
  onStderr: (data: Uint8Array) => void
  onProgress: (message: string) => void
}

/** Workerを1つ保持し、リクエストを直列に処理する。terminateで割り込みできる。 */
class ToolWorker {
  private worker: Worker | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()

  constructor(private create: () => Worker) {}

  private ensure(): Worker {
    if (this.worker == null) {
      this.worker = this.create()
      this.worker.onmessage = (event: MessageEvent<ToolResponse>) => {
        const msg = event.data
        const pending = this.pending.get(msg.id)
        if (pending == null) return
        switch (msg.type) {
          case 'stdout':
            pending.onStdout(msg.data)
            break
          case 'stderr':
            pending.onStderr(msg.data)
            break
          case 'progress':
            pending.onProgress(msg.message)
            break
          case 'done':
            this.pending.delete(msg.id)
            pending.resolve({ code: msg.code, files: msg.files })
            break
          case 'error':
            this.pending.delete(msg.id)
            pending.reject(new Error(msg.message))
            break
        }
      }
      this.worker.onerror = (event) => {
        const error = new Error(event.message || 'Workerエラー')
        for (const pending of this.pending.values()) pending.reject(error)
        this.pending.clear()
        this.worker = null
      }
    }
    return this.worker
  }

  call(
    request: Omit<ToolRequest, 'type' | 'id'>,
    handlers: Pick<Pending, 'onStdout' | 'onStderr' | 'onProgress'>
  ): Promise<{ code: number; files?: FileTree }> {
    const worker = this.ensure()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...handlers })
      worker.postMessage({ type: 'run', id, ...request } satisfies ToolRequest)
    })
  }

  /** Ctrl+C: Workerごと落とす。次回呼び出しで再生成される。 */
  terminate(): void {
    this.worker?.terminate()
    this.worker = null
    for (const pending of this.pending.values()) pending.reject(new Interrupted())
    this.pending.clear()
  }
}

const clangWorker = new ToolWorker(() => new ClangWorker())
const wasmWorker = new ToolWorker(() => new WasmWorker())
const pythonWorker = new ToolWorker(() => new PythonWorker())

// --- ファイルツリーの収集と書き戻し ---

async function collectTree(cwd: string): Promise<FileTree> {
  const out: FileTree = {}
  let total = 0
  let count = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (EXCLUDE_DIRS.has(entry.name)) continue
      const path = `${dir}/${entry.name}`
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path, rel)
      } else if (
        entry.isSymbolicLink() &&
        (await zenfsPromises.stat(path).catch(() => null))?.isDirectory()
      ) {
        // ディレクトリへのシンボリックリンクは辿らない（循環防止）
        continue
      } else {
        if (++count > MAX_FILES) {
          throw new Error(`ファイル数が上限（${MAX_FILES}）を超えています`)
        }
        const data = new Uint8Array(await zenfsPromises.readFile(path))
        total += data.length
        if (total > MAX_TOTAL_BYTES) {
          throw new Error(`合計サイズが上限（${MAX_TOTAL_BYTES / 1024 / 1024}MB）を超えています`)
        }
        out[rel] = data
      }
    }
  }
  await walk(cwd, '')
  return out
}

/** 実行前ツリーと比較して、新規・変更ファイルだけZenFSへ書き戻す。 */
async function writeBackTree(
  cwd: string,
  before: FileTree,
  after: FileTree | undefined
): Promise<void> {
  if (after == null) return
  for (const [rel, data] of Object.entries(after)) {
    if (rel.split('/').some((part) => EXCLUDE_DIRS.has(part))) continue
    const prev = before[rel]
    if (
      prev != null &&
      prev.length === data.length &&
      prev.every((byte, i) => byte === data[i])
    ) {
      continue
    }
    await writeBytes(`${cwd}/${rel}`, data)
  }
}

// --- 共通の実行ブリッジ ---

interface RunOptions {
  worker: ToolWorker
  request: Omit<ToolRequest, 'type' | 'id' | 'stdinSab' | 'stdinIsTty' | 'interruptSab'>
  ctx: ExternalContext
  /** Ctrl+C時の挙動。既定はWorker terminate。 */
  onInterrupt?: (stdin: StdinWriter | null) => void
  /** Python割り込みバッファを使う場合に渡す */
  interruptSab?: SharedArrayBuffer
}

/**
 * Workerを1回実行し、stdout/stderr/stdinをターミナル（またはパイプ）とつなぐ。
 * 割り込み時は130を返す。
 */
async function runTool(options: RunOptions): Promise<{ code: number; files?: FileTree }> {
  const { ctx } = options
  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }

  // stdinチャネル: 対話でもパイプでもSAB経由（パイプは書いてEOF）
  let stdin: StdinWriter | null = null
  if (stdinChannelSupported()) {
    stdin = new StdinWriter()
    if (ctx.stdin.kind === 'bytes') {
      stdin.write(ctx.stdin.data)
      stdin.eof()
    }
  } else if (ctx.stdin.kind === 'terminal') {
    ctx.writeErr(
      '警告: cross-origin isolationが無効なため対話入力は使えません（stdinはEOF）\n'
    )
  }

  let interrupted = false
  ctx.attachProcess({
    writeStdin: (data) => stdin?.writeText(data),
    closeStdin: () => stdin?.eof(),
    interrupt: () => {
      interrupted = true
      if (options.onInterrupt != null) options.onInterrupt(stdin)
      else options.worker.terminate()
    }
  })
  try {
    const result = await options.worker.call(
      {
        ...options.request,
        stdinSab: stdin?.sab,
        stdinIsTty: ctx.stdin.kind === 'terminal',
        interruptSab: options.interruptSab
      },
      {
        onStdout: (data) => {
          clearProgress()
          ctx.write(stdoutDecoder.decode(data, { stream: true }))
        },
        onStderr: (data) => {
          clearProgress()
          ctx.writeErr(stderrDecoder.decode(data, { stream: true }))
        },
        onProgress: (message) => {
          ctx.writeErr(`\r\x1b[K${message}`)
          progressShown = true
        }
      }
    )
    clearProgress()
    const restOut = stdoutDecoder.decode()
    if (restOut !== '') ctx.write(restOut)
    const restErr = stderrDecoder.decode()
    if (restErr !== '') ctx.writeErr(restErr)
    return interrupted ? { ...result, code: 130 } : result
  } catch (e) {
    clearProgress()
    if (e instanceof Interrupted) return { code: 130 }
    throw e
  } finally {
    ctx.attachProcess(null)
  }
}

// --- 各コマンド ---

async function runClang(ctx: ExternalContext): Promise<number> {
  const files = await collectTree(ctx.cwd)
  const result = await runTool({
    worker: clangWorker,
    ctx,
    request: {
      args: [ctx.command, ...ctx.args],
      cwd: ctx.cwd,
      env: ctx.env,
      files
    }
  })
  await writeBackTree(ctx.cwd, files, result.files)
  return result.code
}

async function runWasm(ctx: ExternalContext): Promise<number | null> {
  const path = ctx.command.startsWith('/')
    ? ctx.command
    : `${ctx.cwd}/${ctx.command.replace(/^\.\//, '')}`
  let wasm: Uint8Array
  try {
    wasm = new Uint8Array(await zenfsPromises.readFile(path))
  } catch {
    ctx.writeErr(`${ctx.command}: ファイルが存在しません\n`)
    return 127
  }
  if (
    wasm.length < 4 ||
    wasm[0] !== 0x00 ||
    wasm[1] !== 0x61 ||
    wasm[2] !== 0x73 ||
    wasm[3] !== 0x6d
  ) {
    ctx.writeErr(`${ctx.command}: wasmバイナリではありません\n`)
    return 126
  }
  const files = await collectTree(ctx.cwd)
  // 実行ファイル自体はpreopenに含めない（書き戻しで壊さないため）
  const rel = path.startsWith(`${ctx.cwd}/`) ? path.slice(ctx.cwd.length + 1) : null
  if (rel != null) delete files[rel]
  const result = await runTool({
    worker: wasmWorker,
    ctx,
    request: {
      args: [ctx.command, ...ctx.args],
      cwd: ctx.cwd,
      env: ctx.env,
      files,
      wasm
    }
  })
  await writeBackTree(ctx.cwd, files, result.files)
  return result.code
}

async function runPython(ctx: ExternalContext): Promise<number> {
  const files = await collectTree(ctx.cwd)
  const interruptSab = stdinChannelSupported() ? new SharedArrayBuffer(4) : undefined
  const interruptView = interruptSab != null ? new Int32Array(interruptSab) : null
  const isRepl = ctx.args.length === 0
  let interruptCount = 0
  let lastInterruptAt = 0
  let finished = false
  const result = await runTool({
    worker: pythonWorker,
    ctx,
    interruptSab,
    request: {
      args: ctx.args,
      cwd: ctx.cwd,
      env: ctx.env,
      files
    },
    onInterrupt: (stdin) => {
      interruptCount++
      const now = Date.now()
      // 割り込みバッファでKeyboardInterruptを起こし、stdin読み取りも起こす。
      // スクリプト実行で効かない場合（C拡張内の無限ループ等）は猶予後にWorkerを落とす。
      // REPLは2回目のCtrl+C（2秒以内）で落とす。
      if (interruptView != null) Atomics.store(interruptView, 0, 2)
      stdin?.interrupt()
      if (isRepl) {
        if (interruptCount >= 2 && now - lastInterruptAt < 2000) pythonWorker.terminate()
      } else {
        setTimeout(() => {
          if (!finished) pythonWorker.terminate()
        }, 1000)
      }
      lastInterruptAt = now
    }
  })
  finished = true
  await writeBackTree(ctx.cwd, files, result.files)
  return result.code
}

/**
 * 内蔵拡張がシェルの外部コマンドレジストリへ登録するハンドラ群。
 * 無効化時は対応するWorkerをterminateする（次回有効化・実行で再生成）。
 */
export const clangCommandHandler = (ctx: ExternalContext) => runClang(ctx)
export const wasmCommandHandler = (ctx: ExternalContext) => runWasm(ctx)
export const pythonCommandHandler = (ctx: ExternalContext) => runPython(ctx)

export function terminateClangWorkers(): void {
  clangWorker.terminate()
  wasmWorker.terminate()
}

export function terminatePythonWorker(): void {
  pythonWorker.terminate()
}
