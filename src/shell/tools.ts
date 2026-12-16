// 外部コマンド（clang / clang++ / ./a.out / python）のメインスレッド側実装。
// 各ツールは専用Workerで動き、stdinはSABチャネルでターミナルとつながる。
import { currentLocale, t } from '../i18n'
import { aptCommand, dpkgCommand, findRootfsCommand } from '../deb/deb'
import { npmCommand } from '../node/npm'
import { NodeHostBridge, type NestedNodeOptions } from '../node/host-bridge'
import type {
  NodeHostMessage,
  NodeHostReply
} from '../node/host-protocol'
import type {
  ExternalContext,
  PipelineContext,
  PipelineHandler,
  PipelineStageContext
} from './shell'
import type { SpawnSpec } from '../avfs/index.js'
import {
  NotebookInputWriter,
  StdinWriter,
  stdinChannelSupported
} from './stdin-channel'
import { createLazyFsHost } from './lazy-fs-host'
import type { LazyFsHost } from './lazy-fs-channel'
import {
  ROOTFS_DIR,
  SITE_PACKAGES_DIR,
  type FileSyncChange,
  type FileTree,
  type NotebookCellResult,
  type ToolRequest,
  type ToolResponse
} from './tool-protocol'
import { deletePath, onVfsChange, writeBytes, zenfsPromises } from '../core/vfs'

import clangWorkerUrl from '../workers/clang.worker?worker&url'
import elfWorkerUrl from '../workers/elf.worker?worker&url'
import pythonWorkerUrl from '../workers/python.worker?worker&url'
import nodeWorkerUrl from '../workers/node.worker?worker&url'
import wasmWorkerUrl from '../workers/wasm.worker?worker&url'
import { createModuleWorker } from '../core/worker-blob'
import {
  avfsSupported,
  clangWorkerOptions,
  createAvfsPythonWorker,
  elfModuleUrl,
  ensureClangAssets,
  ensureJavaAssets,
  getAvfsManager,
  getJavaGuiMode,
  isJavaEnabled,
  javaScriptUrl,
  javaWorkerOptions,
  pythonWorkerOptions,
  runtimeEngine
} from './avfs-engine'
import { JAVA_SCRIPT_SHA256 } from '../core/toolchain'
import { ensureAvfsHome } from '../core/avfs-home'
import {
  attachDisplay,
  displayEnabled,
  ensureDisplayCompositor
} from '../display/display-tab'
// 素JSモジュール。型宣言は src/avfs/vfs/protocol.d.ts
import {
  createStdinChannel,
  createSyncChannel,
  StdinWriter as AvfsStdinWriter
} from '../avfs/vfs/protocol.js'

export {
  setJavaEnabled,
  setJavaGuiMode,
  setMemoryBudgetMB,
  setPythonWarmPool,
  setRuntimeEngine,
  setRuntimePool
} from './avfs-engine'

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

/**
 * 実行前ファイル収集の上限。設定 browser-ide.fs.* から反映される
 * （既定は通常2000ファイル/64MB、Nodeはnode_modules込みのため
 * 20000ファイル/256MB）。site-packages/rootfs等のシステムデータは
 * ワークスペース規模と無関係なため内部定数のまま。
 */
/** 実行前ファイル収集の範囲（設定 browser-ide.fs.collectRoot）。 */
export type CollectRootMode = 'cwd' | 'home' | 'workspace'

export interface CollectLimits {
  maxFiles: number
  maxTotalMB: number
  nodeMaxFiles: number
  nodeMaxTotalMB: number
  root: CollectRootMode
}

const DEFAULT_COLLECT_LIMITS: CollectLimits = {
  maxFiles: 2000,
  maxTotalMB: 64,
  nodeMaxFiles: 20000,
  nodeMaxTotalMB: 256,
  root: 'cwd'
}

let collectLimits: CollectLimits = { ...DEFAULT_COLLECT_LIMITS }

/** 0・負数・非有限・1未満は既定値へフォールバックする。 */
function sanitizeLimit(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

export function setCollectLimits(limits: CollectLimits): void {
  collectLimits = {
    maxFiles: sanitizeLimit(limits.maxFiles, DEFAULT_COLLECT_LIMITS.maxFiles),
    maxTotalMB: sanitizeLimit(
      limits.maxTotalMB,
      DEFAULT_COLLECT_LIMITS.maxTotalMB
    ),
    nodeMaxFiles: sanitizeLimit(
      limits.nodeMaxFiles,
      DEFAULT_COLLECT_LIMITS.nodeMaxFiles
    ),
    nodeMaxTotalMB: sanitizeLimit(
      limits.nodeMaxTotalMB,
      DEFAULT_COLLECT_LIMITS.nodeMaxTotalMB
    ),
    root:
      limits.root === 'home' || limits.root === 'workspace'
        ? limits.root
        : 'cwd'
  }
}

const HOME_DIR = '/home/user'
const WORKSPACE_REAL_DIR = '/home/user/workspace'

/** /workspace（シンボリックリンク）表記を実体パスへ寄せる。 */
function normalizeWorkspaceAlias(path: string): string {
  if (path === '/workspace') return WORKSPACE_REAL_DIR
  if (path.startsWith('/workspace/')) {
    return `${WORKSPACE_REAL_DIR}${path.slice('/workspace'.length)}`
  }
  return path
}

/**
 * 設定 collectRoot から収集ルートとWorkerへ渡すcwdを決める。
 * 作業ディレクトリは従来どおりcwdで、収集範囲だけを広げる。
 * cwdが対象範囲の外（/mnt配下等）の場合は従来どおりcwd配下のみ。
 */
function resolveCollect(cwd: string): { root: string; cwd: string } {
  const mode = collectLimits.root
  if (mode === 'cwd') return { root: cwd, cwd }
  const normalized = normalizeWorkspaceAlias(cwd)
  const root = mode === 'home' ? HOME_DIR : WORKSPACE_REAL_DIR
  if (normalized === root || normalized.startsWith(`${root}/`)) {
    return { root, cwd: normalized }
  }
  return { root: cwd, cwd }
}

class Interrupted extends Error {
  constructor() {
    super('interrupted')
    this.name = 'Interrupted'
  }
}

/** Workerからホストへの委譲メッセージ（独自Node / ノートブックinput）。 */
export type HostMessage =
  | NodeHostMessage
  | { type: 'notebook-input'; id: number; prompt: string }

interface Pending {
  resolve: (result: {
    code: number
    files?: FileTree
    sitePackages?: FileTree
    notebook?: NotebookCellResult
  }) => void
  reject: (e: Error) => void
  onStdout: (data: Uint8Array) => void
  onStderr: (data: Uint8Array) => void
  onProgress: (message: string) => void
  onFsSync: (changes: FileSyncChange[]) => void
  /** 独自Nodeのホスト委譲（child_process / http）。対象外ツールは未設定 */
  onHostMessage?: (message: HostMessage) => void
}

/**
 * Workerを1つ保持し、リクエストをFIFO直列に処理する。
 * 複数ターミナルから同時に呼ばれてもWorker内では1件だけ実行され、
 * 残りはキューで待つ。割り込み（cancelActive）は実行中の1件だけを
 * 落とし、他ターミナルの待機中リクエストは新しいWorkerで続行する。
 * terminate（拡張無効化）は待機中も含めて全て打ち切る。
 */
class ToolWorker {
  private worker: Worker | null = null
  /** Worker再生成のたびに増える（site-packages再同期の判定用）。 */
  generation = 0
  private nextId = 1
  private active: { id: number; pending: Pending } | null = null
  private queue: Array<{
    request: Omit<ToolRequest, 'type' | 'id'>
    handlers: Pick<Pending, 'onStdout' | 'onStderr' | 'onProgress' | 'onFsSync' | 'onHostMessage'>
    resolve: Pending['resolve']
    reject: Pending['reject']
  }> = []

  constructor(private create: () => Worker) {}

  /** 次回callで使われるgeneration（未生成なら生成後の値）。 */
  peekGeneration(): number {
    return this.generation + (this.worker == null ? 1 : 0)
  }

  /** デバッグ情報用: 起動状態と実行中・待機中リクエスト数。 */
  get state(): string {
    if (this.worker == null && this.queue.length === 0) return 'stopped'
    const parts: string[] = []
    if (this.active != null) parts.push('running')
    if (this.queue.length > 0) parts.push(`queued(${this.queue.length})`)
    return parts.length > 0 ? parts.join('+') : 'idle'
  }

  private ensure(): Worker {
    if (this.worker == null) {
      this.generation++
      const worker = this.create()
      this.worker = worker
      worker.onmessage = (event: MessageEvent<ToolResponse>) => {
        if (this.worker !== worker) return
        const msg = event.data
        if (this.active == null || this.active.id !== msg.id) return
        const pending = this.active.pending
        if (msg.type.startsWith('node-') || msg.type === 'notebook-input') {
          pending.onHostMessage?.(msg as unknown as HostMessage)
          return
        }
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
          case 'fsync':
            pending.onFsSync(msg.changes)
            break
          case 'done':
            this.active = null
            pending.resolve({
              code: msg.code,
              files: msg.files,
              sitePackages: msg.sitePackages,
              notebook: msg.notebook
            })
            this.pump()
            break
          case 'error':
            this.active = null
            pending.reject(new Error(msg.message))
            this.pump()
            break
        }
      }
      worker.onerror = (event) => {
        if (this.worker !== worker) return
        // 実行中の1件だけを失敗させ、待機中は新しいWorkerで続行する
        // （全件rejectすると無関係なターミナルの実行まで巻き込む）
        this.worker = null
        const active = this.active
        this.active = null
        active?.pending.reject(new Error(event.message || t('tools.workerError')))
        this.pump()
      }
    }
    return this.worker
  }

  /** 実行中Workerへの追加メッセージ（独自Nodeのホスト委譲返信等）。 */
  postMessage(message: NodeHostReply, transfer: Transferable[] = []): void {
    this.worker?.postMessage(message, transfer)
  }

  call(
    request: Omit<ToolRequest, 'type' | 'id'>,
    handlers: Pick<Pending, 'onStdout' | 'onStderr' | 'onProgress' | 'onFsSync' | 'onHostMessage'>
  ): Promise<{
    code: number
    files?: FileTree
    sitePackages?: FileTree
    notebook?: NotebookCellResult
  }> {
    this.clearIdleTimer()
    return new Promise((resolve, reject) => {
      this.queue.push({
        request,
        handlers,
        resolve: (result) => {
          this.scheduleIdleShutdown()
          resolve(result)
        },
        reject: (error) => {
          this.scheduleIdleShutdown()
          reject(error)
        }
      })
      this.pump()
    })
  }

  private pump(): void {
    if (this.active != null) return
    const next = this.queue.shift()
    if (next == null) {
      this.scheduleIdleShutdown()
      return
    }
    let worker: Worker
    try {
      worker = this.ensure()
    } catch (e) {
      next.reject(e instanceof Error ? e : new Error(String(e)))
      this.pump()
      return
    }
    const id = this.nextId++
    this.active = {
      id,
      pending: { resolve: next.resolve, reject: next.reject, ...next.handlers }
    }
    // ファイル群のバッファはtransferしてメイン側のコピーを残さない
    // （構造化クローンだとcwd全体が両側に残る）。書き戻し比較は
    // 呼び出し側がハッシュで持つ
    const transfer = new Set<ArrayBuffer>()
    for (const tree of [next.request.files, next.request.sitePackages, next.request.rootfs]) {
      if (tree == null) continue
      for (const data of Object.values(tree)) {
        if (data.buffer instanceof ArrayBuffer) transfer.add(data.buffer)
      }
    }
    if (next.request.wasm?.buffer instanceof ArrayBuffer) {
      transfer.add(next.request.wasm.buffer)
    }
    try {
      worker.postMessage(
        {
          type: 'run',
          id,
          locale: currentLocale(),
          ...next.request
        } satisfies ToolRequest,
        [...transfer]
      )
    } catch (e) {
      this.active = null
      next.reject(e instanceof Error ? e : new Error(String(e)))
      this.pump()
    }
  }

  private idleTimer: ReturnType<typeof setTimeout> | null = null

  /** 設定変更時にアイドルタイマーを張り直す。 */
  refreshIdleTimer(): void {
    this.scheduleIdleShutdown()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer != null) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  /**
   * アイドルが続いたらWorkerを落として常駐メモリ（clang/Pyodideの
   * wasmメモリ等）を解放する。次回実行で再生成される（資産はSW
   * キャッシュから読むため再ダウンロードは無いが、初期化は数秒かかる。
   * Pythonのimport済みモジュール・REPL変数は失われる）。
   * 実行中・待機中は落とさない。
   */
  private scheduleIdleShutdown(): void {
    this.clearIdleTimer()
    if (
      idleShutdownMs <= 0 ||
      this.worker == null ||
      this.active != null ||
      this.queue.length > 0
    ) {
      return
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.active == null && this.queue.length === 0) this.terminate()
    }, idleShutdownMs)
  }

  /** Ctrl+C: 実行中の1件だけWorkerごと落とす。待機中は新Workerで続行。 */
  cancelActive(): void {
    this.clearIdleTimer()
    const active = this.active
    if (active == null) return
    this.active = null
    this.worker?.terminate()
    this.worker = null
    active.pending.reject(new Interrupted())
    this.pump()
  }

  /** 拡張無効化・アイドル停止: 待機中も含めて全て打ち切る。 */
  terminate(): void {
    this.clearIdleTimer()
    this.worker?.terminate()
    this.worker = null
    const active = this.active
    this.active = null
    active?.pending.reject(new Interrupted())
    for (const queued of this.queue.splice(0)) {
      queued.reject(new Interrupted())
    }
  }
}

const clangWorker = new ToolWorker(() => createModuleWorker(clangWorkerUrl))
const wasmWorker = new ToolWorker(() => createModuleWorker(wasmWorkerUrl))
const elfWorker = new ToolWorker(() => createModuleWorker(elfWorkerUrl))
const pythonWorker = new ToolWorker(() => createModuleWorker(pythonWorkerUrl))
const nodeWorker = new ToolWorker(() => createModuleWorker(nodeWorkerUrl))

/** アイドル時Worker停止までの時間（ms）。0以下で無効。設定から反映される。 */
let idleShutdownMs = 10 * 60_000

/** デバッグ情報用: 各実行Workerの状態。 */
export function getToolWorkerStates(): Record<string, string> {
  return {
    clang: clangWorker.state,
    wasm: wasmWorker.state,
    elf: elfWorker.state,
    python: pythonWorker.state,
    node: nodeWorker.state
  }
}

export function setIdleShutdownMinutes(minutes: number): void {
  idleShutdownMs = minutes > 0 ? minutes * 60_000 : 0
  for (const worker of [clangWorker, wasmWorker, pythonWorker, elfWorker, nodeWorker]) {
    worker.refreshIdleTimer()
  }
}


// --- コマンド全体の直列化 ---
// ToolWorker.callの直列化だけでは、収集（collectTree）→実行→書き戻しが
// 複数ターミナルで交錯し、古いスナップショットで書き戻してしまう。
// そのため収集から書き戻しまでをWorker単位でFIFO直列化する。
// 待機中も仮プロセスをattachし、stdinはバッファして開始時に再生、
// Ctrl+Cは待機を取り消す（実行中なら内側プロセスへ転送）。

interface ToolLockState {
  active: boolean
  queue: Array<{ grant: () => void; cancel: () => void }>
}
const toolLocks = new Map<ToolWorker, ToolLockState>()

async function withToolLock<T>(
  worker: ToolWorker,
  ctx: ExternalContext,
  onCancelled: () => T,
  fn: (ctx: ExternalContext) => Promise<T>
): Promise<T> {
  let state = toolLocks.get(worker)
  if (state == null) {
    state = { active: false, queue: [] }
    toolLocks.set(worker, state)
  }
  let started = false
  let cancelled = false
  let inner: { writeStdin(data: string): void; closeStdin(): void; interrupt(): void } | null =
    null
  const bufferedStdin: string[] = []
  let stdinClosed = false
  let cancelWait: (() => void) | null = null

  const placeholder = {
    writeStdin: (data: string) => {
      if (inner != null) inner.writeStdin(data)
      else bufferedStdin.push(data)
    },
    closeStdin: () => {
      stdinClosed = true
      inner?.closeStdin()
    },
    interrupt: () => {
      cancelled = true
      if (!started) cancelWait?.()
      else inner?.interrupt()
    }
  }
  ctx.attachProcess(placeholder)
  const wrapped: ExternalContext = {
    ...ctx,
    interrupted: () => cancelled,
    attachProcess: (proc) => {
      inner = proc
      if (proc == null) {
        ctx.attachProcess(placeholder)
        return
      }
      ctx.attachProcess(proc)
      for (const data of bufferedStdin.splice(0)) proc.writeStdin(data)
      if (stdinClosed) proc.closeStdin()
    }
  }
  try {
    if (state.active) {
      const granted = await new Promise<boolean>((resolve) => {
        const entry = {
          grant: () => resolve(true),
          cancel: () => resolve(false)
        }
        state.queue.push(entry)
        cancelWait = () => {
          const index = state.queue.indexOf(entry)
          if (index >= 0) state.queue.splice(index, 1)
          entry.cancel()
        }
      })
      if (!granted) return onCancelled()
      if (cancelled) {
        // grant直後にキャンセルされた場合は次の待機者へ権利を渡す
        // （渡さないとactiveが立ったまま後続が永久に待つ）
        const next = state.queue.shift()
        if (next != null) next.grant()
        else state.active = false
        return onCancelled()
      }
    }
    state.active = true
    started = true
    try {
      if (cancelled) return onCancelled()
      return await fn(wrapped)
    } finally {
      const next = state.queue.shift()
      if (next != null) next.grant()
      else state.active = false
    }
  } finally {
    ctx.attachProcess(null)
  }
}

// --- ファイルツリーの収集と書き戻し ---

interface CollectOptions {
  /** node_modulesを含める（Node実行用。永続化先がワークスペースのため） */
  includeNodeModules?: boolean
  /** Node用の緩和上限（設定 browser-ide.fs.nodeCollect*）を使う */
  relaxedLimits?: boolean
}

/** 並行度制限付きで非同期処理を実行する簡易セマフォ。 */
function makeLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiters: Array<() => void> = []
  return async (fn) => {
    if (running >= limit) await new Promise<void>((r) => waiters.push(r))
    running++
    try {
      return await fn()
    } finally {
      running--
      waiters.shift()?.()
    }
  }
}

interface CollectSpec {
  maxFiles: number
  maxBytes: number
  /** 上限超過エラーの末尾に付ける、変更可能な設定キーの案内 */
  limitHint?: string
  /** エントリを除外するか（名前・相対prefix・ディレクトリか） */
  exclude: (name: string, prefix: string, isDirectory: boolean) => boolean
  /** シンボリックリンクを links へ記録するか（rootfs用）。falseなら実体を辿る */
  recordLinks?: boolean
}

/**
 * ツリー収集の共通実装。readdir/stat/readFileを並行度制限付きで並行化し、
 * サイズ上限はreadFile前にstatで判定する（巨大ファイルを読み込んでから
 * 弾かない）。リンク切れ・読めないエントリ1つで全体を失敗させず飛ばす。
 */
async function collectFiles(
  root: string,
  spec: CollectSpec
): Promise<{ files: FileTree; links: Record<string, string> }> {
  const files: FileTree = {}
  const links: Record<string, string> = {}
  let total = 0
  let count = 0
  const limit = makeLimiter(8)
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        const path = `${dir}/${entry.name}`
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) {
          if (!spec.exclude(entry.name, prefix, true)) await walk(path, rel)
          return
        }
        if (spec.exclude(entry.name, prefix, false)) return
        if (entry.isSymbolicLink() && spec.recordLinks === true) {
          const target = await zenfsPromises.readlink(path).catch(() => null)
          if (target != null) links[rel] = target as unknown as string
          return
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) return
        // statで実体とサイズを先に確認（リンク切れは飛ばす）
        const stat = await limit(() =>
          zenfsPromises.stat(path).catch(() => null)
        )
        if (stat == null || !stat.isFile()) return
        if (++count > spec.maxFiles) {
          throw new Error(
            t('tools.tooManyFiles', { max: spec.maxFiles, hint: spec.limitHint ?? '' })
          )
        }
        total += stat.size
        if (total > spec.maxBytes) {
          throw new Error(
            t('tools.tooLarge', {
              maxMb: Math.round(spec.maxBytes / 1024 / 1024),
              hint: spec.limitHint ?? ''
            })
          )
        }
        const data = await limit(async () => {
          try {
            return new Uint8Array(await zenfsPromises.readFile(path))
          } catch {
            return null
          }
        })
        if (data != null) files[rel] = data
      })
    )
  }
  await walk(root, '')
  return { files, links }
}

async function collectTree(
  root: string,
  options: CollectOptions = {}
): Promise<FileTree> {
  const relaxed = options.relaxedLimits === true
  const { files } = await collectFiles(root, {
    maxFiles: relaxed ? collectLimits.nodeMaxFiles : collectLimits.maxFiles,
    maxBytes:
      (relaxed ? collectLimits.nodeMaxTotalMB : collectLimits.maxTotalMB) *
      1024 *
      1024,
    limitHint: relaxed
      ? t('tools.limitHintNode')
      : t('tools.limitHint'),
    exclude: (name, prefix) =>
      (EXCLUDE_DIRS.has(name) &&
        !(options.includeNodeModules === true && name === 'node_modules')) ||
      // ホーム全体を収集する場合、.local配下（rootfs / site-packages /
      // Arduinoライブラリ等のシステムデータ）は別経路で供給されるため
      // 二重に集めない。書き戻し・書き込み時同期でも同じ範囲を弾く
      (root === HOME_DIR && prefix === '' && name === '.local')
  })
  return files
}

/**
 * 実行前ツリーのダイジェスト（相対パス -> "長さ:ハッシュ"）。
 * ファイル群はWorkerへtransferしてしまうため、書き戻し比較用に
 * 本体ではなくハッシュだけをメイン側に残す。
 */
type TreeDigest = Map<string, string>

function digestBytes(data: Uint8Array): string {
  // FNV-1a 32bit x2（種違い）。変更検出用途で衝突は実質無視できる
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < data.length; i++) {
    h1 = Math.imul(h1 ^ data[i], 0x01000193)
    h2 = Math.imul(h2 ^ data[i], 0x811c9dc5)
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`
}

/**
 * ツリー全体のダイジェスト。大きいツリーでもメインスレッドを塞ぎ続けない
 * よう、一定バイトごとにイベントループへ譲る。
 */
async function digestTree(tree: FileTree): Promise<TreeDigest> {
  const out: TreeDigest = new Map()
  let sinceYield = 0
  for (const [rel, data] of Object.entries(tree)) {
    out.set(rel, digestBytes(data))
    sinceYield += data.length
    if (sinceYield >= 8 * 1024 * 1024) {
      sinceYield = 0
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return out
}


/**
 * 書き戻し相対パスとして安全か（収集ルート外・絶対・除外ディレクトリを
 * 弾く）。ゲスト（ELF/Python/wasm）が作ったパスは信頼しない。
 * ホーム全体が収集ルートの場合は .local配下（システムデータ）も弾く。
 */
function isSafeWriteBackRel(
  rel: string,
  allowNodeModules = false,
  base?: string
): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\0')) return false
  if (base === HOME_DIR && (rel === '.local' || rel.startsWith('.local/'))) {
    return false
  }
  return rel
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        (!EXCLUDE_DIRS.has(part) ||
          (allowNodeModules && part === 'node_modules'))
    )
}

/**
 * 祖先にシンボリックリンクがあるか（リンク配下へ書くとcwd外へ抜ける）。
 * 末尾自体がリンクの場合は書き込み前にリンクを外して通常ファイル化する。
 */
async function hasSymlinkAncestor(base: string, rel: string): Promise<boolean> {
  const parts = rel.split('/')
  let prefix = base
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = `${prefix}/${parts[i]}`
    const lst = await zenfsPromises.lstat(prefix).catch(() => null)
    if (lst?.isSymbolicLink()) return true
  }
  return false
}

async function writeBackFile(
  base: string,
  rel: string,
  data: Uint8Array,
  allowNodeModules = false
): Promise<boolean> {
  if (!isSafeWriteBackRel(rel, allowNodeModules, base)) return false
  if (await hasSymlinkAncestor(base, rel)) return false
  const dest = `${base}/${rel}`
  const lst = await zenfsPromises.lstat(dest).catch(() => null)
  if (lst?.isSymbolicLink()) await deletePath(dest)
  await writeBytes(dest, data)
  return true
}

async function deleteBackFile(
  base: string,
  rel: string,
  allowNodeModules = false
): Promise<boolean> {
  if (!isSafeWriteBackRel(rel, allowNodeModules, base)) return false
  if (await hasSymlinkAncestor(base, rel)) return false
  await deletePath(`${base}/${rel}`)
  return true
}

/**
 * 実行前ダイジェストと比較して、新規・変更ファイルだけZenFSへ書き戻す。
 * deleteMissing時は、実行前にあって実行後に無いファイルも削除する
 * （書き込み時同期で伝播し損ねた削除の保険。clangのように出力ツリーが
 * 全体を表さない実行系ではfalseにすること）。
 */
async function writeBackTree(
  base: string,
  before: TreeDigest,
  after: FileTree | undefined,
  deleteMissing = false,
  allowNodeModules = false
): Promise<void> {
  if (after == null) return
  let sinceYield = 0
  for (const [rel, data] of Object.entries(after)) {
    if (!isSafeWriteBackRel(rel, allowNodeModules, base)) continue
    sinceYield += data.length
    if (sinceYield >= 8 * 1024 * 1024) {
      sinceYield = 0
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    if (before.get(rel) === digestBytes(data)) continue
    await writeBackFile(base, rel, data, allowNodeModules)
  }
  if (deleteMissing) {
    for (const rel of before.keys()) {
      if (rel in after) continue
      await deleteBackFile(base, rel, allowNodeModules)
    }
  }
}

/** 書き込み時同期の相対パスとして安全か（収集ルート外・除外を弾く）。 */
function isSyncableRelPath(
  rel: string,
  allowNodeModules = false,
  base?: string
): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\\')) return false
  if (base === HOME_DIR && (rel === '.local' || rel.startsWith('.local/'))) {
    return false
  }
  const parts = rel.split('/')
  return parts.every(
    (part) =>
      part !== '' &&
      part !== '.' &&
      part !== '..' &&
      (!EXCLUDE_DIRS.has(part) ||
        (allowNodeModules && part === 'node_modules'))
  )
}

/**
 * 書き込み時同期の変更をZenFSへ適用する（全実行系共通。nodejsも同じ形）。
 * beforeは適用済み状態へ更新し、終了時の書き戻しで二重に書かない。
 * 逆方向（エディタ編集→ゲスト）は対象外で、実行中に同じファイルを
 * 編集するとゲスト側の書き込みで上書きされる。
 */
async function applyFsSync(
  base: string,
  before: TreeDigest,
  changes: FileSyncChange[],
  allowNodeModules = false
): Promise<void> {
  const syncable = (rel: string) =>
    isSyncableRelPath(rel, allowNodeModules, base)
  for (const change of changes) {
    if (change.kind === 'write') {
      if (!syncable(change.path)) continue
      const digest = digestBytes(change.data)
      if (before.get(change.path) === digest) continue
      if (await writeBackFile(base, change.path, change.data, allowNodeModules)) {
        before.set(change.path, digest)
      }
    } else if (change.kind === 'delete') {
      if (!syncable(change.path)) continue
      // 既知のファイルだけ消す（ディレクトリ削除通知で、ゲストに見えて
      // いない除外ファイルまで再帰削除しないため）
      if (!before.has(change.path)) continue
      if (await deleteBackFile(base, change.path, allowNodeModules)) {
        before.delete(change.path)
      }
    } else {
      if (!syncable(change.to)) continue
      if (change.data != null) {
        const digest = digestBytes(change.data)
        if (before.get(change.to) !== digest) {
          await writeBackFile(base, change.to, change.data, allowNodeModules)
        }
        before.set(change.to, digest)
      } else if (
        syncable(change.from) &&
        !(await hasSymlinkAncestor(base, change.from)) &&
        !(await hasSymlinkAncestor(base, change.to))
      ) {
        // 内容が送られていない場合はZenFS上のリネームで済ませる
        const digest = before.get(change.from)
        try {
          await zenfsPromises.rename(`${base}/${change.from}`, `${base}/${change.to}`)
          if (digest != null) before.set(change.to, digest)
        } catch {
          // 元が無ければ何もしない（終了時書き戻しが保険になる）
        }
      }
      if (
        change.from !== change.to &&
        syncable(change.from) &&
        before.has(change.from)
      ) {
        if (await deleteBackFile(base, change.from, allowNodeModules)) {
          before.delete(change.from)
        }
      }
    }
  }
}

// --- pip永続site-packagesの同期 ---

const MAX_SITE_PACKAGES_FILES = 20000
const MAX_SITE_PACKAGES_BYTES = 512 * 1024 * 1024

/** ZenFS上のsite-packages全体を集める（無ければ空）。 */
async function collectSitePackages(): Promise<FileTree> {
  const { files } = await collectFiles(SITE_PACKAGES_DIR, {
    maxFiles: MAX_SITE_PACKAGES_FILES,
    maxBytes: MAX_SITE_PACKAGES_BYTES,
    exclude: (name) => name === '__pycache__'
  })
  return files
}

/** pip install/uninstall後のsite-packagesをZenFSへ反映する（削除含む）。 */
async function writeBackSitePackages(
  before: TreeDigest,
  after: FileTree | undefined
): Promise<void> {
  if (after == null) return
  // site-packages配下でも ../ 等で外へ書かせない（__pycache__は許容）
  const isSafeSiteRel = (rel: string): boolean =>
    rel !== '' &&
    !rel.startsWith('/') &&
    !rel.includes('\0') &&
    rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  for (const rel of before.keys()) {
    if (!(rel in after) && isSafeSiteRel(rel)) {
      if (!(await hasSymlinkAncestor(SITE_PACKAGES_DIR, rel))) {
        await deletePath(`${SITE_PACKAGES_DIR}/${rel}`)
      }
    }
  }
  for (const [rel, data] of Object.entries(after)) {
    if (!isSafeSiteRel(rel)) continue
    if (before.get(rel) === digestBytes(data)) continue
    if (await hasSymlinkAncestor(SITE_PACKAGES_DIR, rel)) continue
    const dest = `${SITE_PACKAGES_DIR}/${rel}`
    const lst = await zenfsPromises.lstat(dest).catch(() => null)
    if (lst?.isSymbolicLink()) await deletePath(dest)
    await writeBytes(dest, data)
  }
}

/**
 * Workerへsite-packagesを同期済みの状態。
 * Worker再生成時と、pipで内容が変わった直後だけ全体を送り直す。
 */
let syncedSitePackages: { generation: number; version: number } | null = null
let sitePackagesVersion = 0

// pip以外（エディタ・シェル）でsite-packagesを直接編集した場合も
// 次回Python実行でWorkerへ再同期する。pip書き戻し自身の変更でも
// バージョンは進むが、書き戻し後にsyncedへ最新値を記録するため
// 無駄な再同期にはならない。
onVfsChange((path) => {
  if (path === SITE_PACKAGES_DIR || path.startsWith(`${SITE_PACKAGES_DIR}/`)) {
    sitePackagesVersion++
  }
})

// --- rootfs（dpkg / aptで導入した.deb）の同期 ---

const MAX_ROOTFS_FILES = 20000
const MAX_ROOTFS_BYTES = 512 * 1024 * 1024

/**
 * ZenFS上のrootfs全体を集める（無ければundefined）。
 * 毎回読み直す（dpkg導入直後の実行に反映するため。規模が大きい場合は
 * 上限でエラーにする）。
 */
async function collectRootfs(): Promise<
  { files: FileTree; links: Record<string, string> } | undefined
> {
  const { files, links } = await collectFiles(ROOTFS_DIR, {
    maxFiles: MAX_ROOTFS_FILES,
    maxBytes: MAX_ROOTFS_BYTES,
    // .wh.* は avfs overlay の whiteout（削除マーカー）で、旧経路の
    // ゲストへ実ファイルとして渡してはいけない
    exclude: (name, prefix) =>
      (prefix === '' && name === '.browser-ide') || name.startsWith('.wh.'),
    recordLinks: true
  })
  if (Object.keys(files).length === 0 && Object.keys(links).length === 0) {
    return undefined
  }
  return { files, links }
}

// --- 共通の実行ブリッジ ---

interface RunOptions {
  worker: ToolWorker
  request: Omit<
    ToolRequest,
    'type' | 'id' | 'stdinSab' | 'stdinBytes' | 'stdinIsTty' | 'interruptSab'
  >
  ctx: ExternalContext
  /** Ctrl+C時の挙動。既定はWorker terminate。 */
  onInterrupt?: (stdin: StdinWriter | null) => void
  /** Python割り込みバッファを使う場合に渡す */
  interruptSab?: SharedArrayBuffer
  /**
   * TUI対応（ELF実行）: 代替画面への出入りをstdoutで検出して
   * ターミナル入力をrawモードへ切り替え、出力は改行変換なしで流す。
   * blinkのfakettyはTCSETSを無視する（raw切替をゲストから検知できない）
   * ため、ncurses等が必ず出す代替画面シーケンスを合図にする。
   */
  tui?: boolean
  /**
   * 書き込み時同期の適用先。Workerから届くfsync変更をZenFSへ適用し、
   * before（実行前ダイジェスト）を適用済み状態へ更新する。
   */
  fsSync?: { base: string; before: TreeDigest; allowNodeModules?: boolean }
  /** 独自Nodeのホスト委譲メッセージ（child_process / http） */
  onHostMessage?: (message: HostMessage) => void
  /**
   * stdinをパイプとして開いたままにする（child_processの子node用）。
   * ctx.stdinのbytesは初期入力として書き、EOFはattachProcess経由で送る。
   * stdinIsTtyはfalseになる。
   */
  stdinStreaming?: boolean
  /** SAB遅延FSを有効化する（コピー範囲外アクセスをホストへ依頼） */
  lazyFs?: boolean
}

/**
 * Workerを1回実行し、stdout/stderr/stdinをターミナル（またはパイプ）とつなぐ。
 * 割り込み時は130を返す。
 */
async function runTool(
  options: RunOptions
): Promise<{
  code: number
  files?: FileTree
  sitePackages?: FileTree
  notebook?: NotebookCellResult
}> {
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
      if (options.stdinStreaming !== true) stdin.eof()
    }
  } else if (ctx.stdin.kind === 'terminal') {
    // SAB無し: 対話入力は不可（EOF）。パイプ/リダイレクト入力は
    // stdinBytesでそのまま渡すため警告なしで動く
    ctx.writeErr(
      t('tools.noInteractive')
    )
  }

  const lazyHost: LazyFsHost | null =
    options.lazyFs === true && stdinChannelSupported()
      ? createLazyFsHost()
      : null

  // TUI検出: 代替画面の出入り（DECSET/DECRST 1049・1047・47）を見る。
  // チャンク境界でシーケンスが割れても拾えるよう末尾を持ち越す
  const tuiEnabled =
    options.tui === true &&
    ctx.stdin.kind === 'terminal' &&
    ctx.setRawInput != null &&
    ctx.writeRaw != null
  let tuiActive = false
  let tuiTail = ''
  const ALT_ENTER = /\x1b\[\?(?:1049|1047|47)h/
  const ALT_EXIT = /\x1b\[\?(?:1049|1047|47)l/
  const writeStdout = (text: string) => {
    if (!tuiEnabled) {
      ctx.write(text)
      return
    }
    const probe = tuiTail + text
    tuiTail = probe.slice(-16)
    if (!tuiActive && ALT_ENTER.test(probe)) {
      tuiActive = true
      ctx.setRawInput!(true)
    }
    if (tuiActive) ctx.writeRaw!(text)
    else ctx.write(text)
    if (tuiActive && ALT_EXIT.test(probe)) {
      tuiActive = false
      ctx.setRawInput!(false)
    }
  }

  // 書き込み時同期: 届いた順に直列適用する（postMessageはFIFO）。
  // 割り込み・異常終了でも受信済みの変更は適用してから返す
  let fsSyncChain: Promise<void> = Promise.resolve()
  const onFsSync = (changes: FileSyncChange[]) => {
    const target = options.fsSync
    if (target == null) return
    fsSyncChain = fsSyncChain
      .then(() =>
        applyFsSync(
          target.base,
          target.before,
          changes,
          target.allowNodeModules === true
        )
      )
      .catch((e) => {
        console.warn('[browser-ide] 書き込み時同期の適用に失敗', e)
      })
  }

  let interrupted = false
  ctx.attachProcess({
    writeStdin: (data) => stdin?.writeText(data),
    closeStdin: () => stdin?.eof(),
    interrupt: () => {
      interrupted = true
      if (options.onInterrupt != null) options.onInterrupt(stdin)
      else options.worker.cancelActive()
    }
  })
  try {
    if (ctx.interrupted?.() === true) return { code: 130 }
    const result = await options.worker.call(
      {
        ...options.request,
        stdinSab: stdin?.sab,
        stdinBytes:
          stdin == null && ctx.stdin.kind === 'bytes'
            ? ctx.stdin.data
            : undefined,
        stdinIsTty:
          ctx.stdin.kind === 'terminal' && options.stdinStreaming !== true,
        interruptSab: options.interruptSab,
        lazyFsSab: lazyHost?.sab
      },
      {
        onStdout: (data) => {
          clearProgress()
          writeStdout(stdoutDecoder.decode(data, { stream: true }))
        },
        onStderr: (data) => {
          clearProgress()
          const text = stderrDecoder.decode(data, { stream: true })
          // TUI中はstderrも改行変換なし（画面描画を壊さない）
          if (tuiActive) ctx.writeRaw!(text)
          else ctx.writeErr(text)
        },
        onProgress: (message) => {
          ctx.writeErr(`\r\x1b[K${message}`)
          progressShown = true
        },
        onFsSync,
        onHostMessage: options.onHostMessage
      }
    )
    await fsSyncChain
    clearProgress()
    const restOut = stdoutDecoder.decode()
    if (restOut !== '') writeStdout(restOut)
    const restErr = stderrDecoder.decode()
    if (restErr !== '') ctx.writeErr(restErr)
    return interrupted ? { ...result, code: 130 } : result
  } catch (e) {
    await fsSyncChain
    clearProgress()
    if (e instanceof Interrupted) return { code: 130 }
    throw e
  } finally {
    // TUIが代替画面を戻さず終わっても端末状態を復元する
    if (tuiActive) {
      tuiActive = false
      ctx.setRawInput?.(false)
    }
    ctx.attachProcess(null)
    lazyHost?.dispose()
    // 64KB超入力の未供給キュー・再開待ちを残さない
    stdin?.dispose()
  }
}

// --- 各コマンド ---

async function runClangInner(ctx: ExternalContext): Promise<number> {
  const { root, cwd } = resolveCollect(ctx.cwd)
  const files = await collectTree(root)
  const before = await digestTree(files)
  const result = await runTool({
    worker: clangWorker,
    ctx,
    fsSync: { base: root, before },
    request: {
      args: [ctx.command, ...ctx.args],
      cwd,
      env: ctx.env,
      files,
      filesRoot: root
    }
  })
  await writeBackTree(root, before, result.files)
  if (result.code === 0) {
    // リンク出力（-o 指定、無ければa.out）に実行ビットを付ける。
    // ./a.out の直接実行は実行権限を判定するため、生成側で+xが要る。
    // -c（オブジェクト生成）や -shared（.so）の出力は対象外
    const isCompileOnly = ctx.args.some(
      (a) => a === '-c' || a === '-shared' || a === '-E' || a === '-S'
    )
    if (!isCompileOnly) {
      const outIndex = ctx.args.findIndex(
        (a) => a === '-o' || a.startsWith('-o')
      )
      const outName =
        outIndex >= 0
          ? ctx.args[outIndex] === '-o'
            ? ctx.args[outIndex + 1]
            : ctx.args[outIndex].slice(2)
          : 'a.out'
      if (outName != null && outName !== '') {
        const outPath = outName.startsWith('/')
          ? outName
          : `${ctx.cwd}/${outName.replace(/^\.\//, '')}`
        await zenfsPromises.chmod(outPath, 0o755).catch(() => {})
      }
    }
  }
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
    ctx.writeErr(t('tools.fileNotExist', { command: ctx.command }))
    return 127
  }
  if (
    wasm.length < 4 ||
    wasm[0] !== 0x00 ||
    wasm[1] !== 0x61 ||
    wasm[2] !== 0x73 ||
    wasm[3] !== 0x6d
  ) {
    ctx.writeErr(t('tools.notWasm', { command: ctx.command }))
    return 126
  }
  if (runtimeEngine('wasi') === 'avfs' && avfsSupported()) {
    return runAvfsWasi(ctx, path, wasm)
  }
  return withToolLock(wasmWorker, ctx, () => 130, (lockedCtx) =>
    runWasmExec(lockedCtx, path, wasm)
  )
}

/**
 * avfs プロセスの stdout/stderr をターミナルへ流す書き手。
 * ELF の TUI（代替画面）と termios raw 切替の両方で raw 入力へ
 * 切り替える。legacy 経路（runTool の tui）は代替画面検出のみ
 * だったが、blink fork は TCSETS を通知するため raw 判定が正確。
 */
class AvfsTerminalWriter {
  private stdoutDecoder = new TextDecoder()
  private stderrDecoder = new TextDecoder()
  private tuiActive = false
  private termiosRaw = false
  private rawApplied = false
  private tail = ''

  constructor(private ctx: ExternalContext) {}

  private get tuiEnabled(): boolean {
    return (
      this.ctx.stdin.kind === 'terminal' &&
      this.ctx.setRawInput != null &&
      this.ctx.writeRaw != null
    )
  }

  private applyRaw(): void {
    if (!this.tuiEnabled) return
    const raw = this.tuiActive || this.termiosRaw
    if (raw !== this.rawApplied) {
      this.rawApplied = raw
      this.ctx.setRawInput!(raw)
    }
  }

  onTermios(state: { canonical?: boolean }): void {
    this.termiosRaw = state.canonical === false
    this.applyRaw()
  }

  writeStdout(data: string | Uint8Array): void {
    const text =
      typeof data === 'string'
        ? data
        : this.stdoutDecoder.decode(data, { stream: true })
    if (!this.tuiEnabled) {
      this.ctx.write(text)
      return
    }
    const probe = this.tail + text
    this.tail = probe.slice(-16)
    if (!this.tuiActive && /\x1b\[\?(?:1049|1047|47)h/.test(probe)) {
      this.tuiActive = true
    }
    this.applyRaw()
    if (this.rawApplied) this.ctx.writeRaw!(text)
    else this.ctx.write(text)
    if (this.tuiActive && /\x1b\[\?(?:1049|1047|47)l/.test(probe)) {
      this.tuiActive = false
      this.applyRaw()
    }
  }

  writeStderr(data: string | Uint8Array): void {
    const text =
      typeof data === 'string'
        ? data
        : this.stderrDecoder.decode(data, { stream: true })
    if (this.rawApplied && this.ctx.writeRaw != null) {
      this.ctx.writeRaw(text)
    } else {
      this.ctx.writeErr(text)
    }
  }

  dispose(): void {
    const restOut = this.stdoutDecoder.decode()
    if (restOut !== '') this.writeStdout(restOut)
    const restErr = this.stderrDecoder.decode()
    if (restErr !== '') this.ctx.writeErr(restErr)
    this.tuiActive = false
    this.termiosRaw = false
    this.applyRaw()
  }
}

/** avfs spec の共通部分（stdin / cwd / 端末寸法）。 */
function avfsBaseSpec(input: {
  cwd: string
  env: Record<string, string>
  stdin: ExternalContext['stdin']
  terminalSize?: ExternalContext['terminalSize']
}): Pick<
  SpawnSpec,
  'cwd' | 'env' | 'stdinPipe' | 'stdinData' | 'stdinIsTty' | 'terminalSize'
> {
  return {
    cwd: normalizeWorkspaceAlias(input.cwd),
    env: input.env,
    stdinPipe: input.stdin.kind === 'terminal',
    stdinData: input.stdin.kind === 'bytes' ? input.stdin.data : undefined,
    stdinIsTty: input.stdin.kind === 'terminal',
    terminalSize: input.terminalSize?.() ?? undefined
  }
}

/** デーモン FS の範囲内か。第7段階で /mnt 実フォルダもデーモン内
 * WebAccess として見えるため、現状は全パスが対象。 */
function isAvfsPath(_path: string): boolean {
  return true
}

/**
 * avfs Python のマウントは /home・/tmp・/mnt（Pyodide FS の他領域は
 * MEMFS）。cwd がその外（/usr 等）の場合は legacy 経路へ回す。
 */
function isAvfsPythonPath(path: string): boolean {
  const normalized = normalizeWorkspaceAlias(path)
  return (
    normalized === '/home' ||
    normalized.startsWith('/home/') ||
    normalized === '/tmp' ||
    normalized.startsWith('/tmp/') ||
    normalized === '/mnt' ||
    normalized.startsWith('/mnt/')
  )
}

/**
 * ELF 実行 spec を作る。guestPath はゲストから見える実パス
 * （/usr/bin/sl / /home/user/workspace/prog 等）、realPath は
 * ZenFS 上の実体パス（rootfs 配下の場合に別名保護へ使う）。
 */
function buildAvfsElfSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
  },
  elf: Uint8Array,
  guestPath: string,
  realPath: string
): SpawnSpec {
  const env = { ...input.env }
  // rootfs の bin と multiarch ライブラリを検索対象にする
  env.PATH =
    `/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:` +
    `/usr/games:/usr/local/games${env.PATH ? `:${env.PATH}` : ''}`
  // /lib は同梱 glibc 専用（elf.worker が MEMFS へ shadow する）。
  // apt の libc6 が /usr/lib に入っていても同梱 ld-linux と
  // 組み合わせが壊れないよう、/lib を先に検索させる
  // （旧経路で rootfs 側の競合 soname を除外していたのと等価）。
  env.LD_LIBRARY_PATH =
    `/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu:/usr/local/lib` +
    `${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`
  env.TERM ??= 'xterm-256color'
  const size = input.terminalSize?.() ?? null
  if (size != null) {
    env.COLUMNS ??= String(size.cols)
    env.LINES ??= String(size.rows)
  }
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  // HOME は実在する /home/user のまま（legacy はゲスト FS に
  // 無かったため /root へ寄せていた）
  return {
    runtime: 'elf',
    elfBytes: elf,
    argv: [input.command, ...input.args],
    ...avfsBaseSpec(input),
    env,
    protectedPaths: [guestPath, realPath],
    options: { elfModuleUrl: elfModuleUrl(), protectedPath: guestPath }
  }
}

/**
 * Node 実行 spec。legacy と同じ引数解釈をする:
 * - 引数なし + ターミナル: REPL / 引数なし + パイプ: stdin スクリプト
 * - -e/--eval, -p/--print, -v/--version, -h/--help, -- 以降スクリプト
 * - スクリプトファイル（拡張子補完・ディレクトリ・不存在エラー）
 * http 疑似サーバのプレビュー登録と、spawn 委譲で解決できない
 * コマンドのホスト委譲は NodeHostBridge を spec へ接続する
 * （委譲子・nested 子からも同じ bridge へ届く）。
 * ESM エントリ（.mjs / --input-type=module）だけは null で旧経路へ。
 */
async function buildAvfsNodeSpec(input: {
  args: string[]
  cwd: string
  env: Record<string, string>
  stdin: ExternalContext['stdin']
  terminalSize?: ExternalContext['terminalSize']
  write?: (text: string) => void
  writeErr?: (text: string) => void
}): Promise<SpawnSpec | null> {
  const cwd = normalizeWorkspaceAlias(input.cwd)
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = cwd
  const options: Record<string, unknown> = {}
  let code = ''
  let filename = `${cwd}/[eval]`
  let scriptArgs: string[] = []
  let stdinOverride: Partial<SpawnSpec> | null = null

  const rest = [...input.args]
  let evalCode: string | null = null
  let printEval = false
  let decided = false
  while (rest.length > 0) {
    const arg = rest[0]
    if (arg === '-v' || arg === '--version') {
      code = `process.stdout.write('v22.0.0\\n')`
      decided = true
      rest.length = 0
      break
    }
    if (arg === '-h' || arg === '--help') {
      const help = t('worker.node.help')
      code = `process.stdout.write(${JSON.stringify(
        help.endsWith('\n') ? help : `${help}\n`
      )})`
      decided = true
      rest.length = 0
      break
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      printEval = arg === '-p' || arg === '--print'
      evalCode = rest[1] ?? ''
      scriptArgs = rest.slice(2)
      rest.length = 0
      break
    }
    if (arg === '--input-type=module') {
      // ESM 評価は旧経路（loadEsm）に残す
      return null
    }
    if (arg === '--') {
      rest.shift()
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      code =
        `process.stderr.write(${JSON.stringify(
          t('worker.node.unknownOption', { arg })
        )}); process.exitCode = 9`
      decided = true
      rest.length = 0
      break
    }
    break
  }

  if (evalCode != null) {
    code = evalCode
    filename = `${cwd}/[eval]`
    if (printEval) options.printEval = true
  } else if (!decided && rest.length === 0) {
    if (input.stdin.kind === 'terminal') {
      // REPL（対話実行）
      options.repl = true
      options.replWelcome = t('worker.node.replWelcome')
      options.replHelp = t('worker.node.replHelp')
      filename = `${cwd}/[repl]`
    } else {
      // パイプ入力はスクリプトとして実行する（実 Node と同じ）
      code = new TextDecoder().decode(input.stdin.data)
      filename = `${cwd}/[stdin]`
      stdinOverride = {
        stdinPipe: false,
        stdinData: undefined,
        stdinIsTty: false
      }
    }
  } else if (!decided) {
    const scriptArg = rest[0]
    scriptArgs = rest.slice(1)
    if (scriptArg.endsWith('.mjs')) return null
    const rawPath = scriptArg.startsWith('/')
      ? scriptArg
      : `${input.cwd}/${scriptArg.replace(/^\.\//, '')}`
    const path = normalizeWorkspaceAlias(rawPath)
    // ファイル / 拡張子補完 / ディレクトリの順で解決する
    let resolved: string | null = null
    let isDirectory = false
    for (const candidate of [path, `${path}.js`, `${path}.cjs`, `${path}.json`]) {
      const stat = await zenfsPromises.stat(candidate).catch(() => null)
      if (stat?.isFile()) {
        resolved = candidate
        break
      }
      if (candidate === path && stat?.isDirectory()) isDirectory = true
    }
    if (resolved != null) {
      try {
        code = await zenfsPromises.readFile(resolved, 'utf8')
      } catch {
        resolved = null
      }
      if (resolved != null) filename = resolved
    }
    if (resolved == null && isDirectory) {
      // package.json main / index.js はモジュール解決に任せる
      code = `require(${JSON.stringify(path)})`
      filename = path
      resolved = path
    }
    if (resolved == null) {
      code =
        `process.stderr.write(${JSON.stringify(
          t('worker.node.cannotFindModule', { path })
        )}); process.exitCode = 1`
      filename = path
    }
  }

  const bridge = new NodeHostBridge(0, {
    post: () => {},
    write: (text) => input.write?.(text),
    writeErr: (text) => input.writeErr?.(text),
    runNestedNode: (nestedOptions: NestedNodeOptions) =>
      runNestedNode(nestedOptions)
  })
  const spec: SpawnSpec = {
    runtime: 'node',
    code,
    filename,
    argv: scriptArgs,
    ...avfsBaseSpec(input),
    env,
    options,
    onWorkerMessage: (message, reply) => {
      if (
        message.type.startsWith('node-host-') ||
        message.type.startsWith('node-http-')
      ) {
        bridge.handle(
          message as unknown as NodeHostMessage,
          reply as (message: NodeHostReply, transfer?: Transferable[]) => void
        )
      }
    },
    onWorkerExit: (pid) => bridge.disposeFor(pid),
    onExit: () => bridge.dispose()
  }
  if (stdinOverride != null) Object.assign(spec, stdinOverride)
  return spec
}

/**
 * 表示チャネル（第5段階）を spec へ付ける。設定有効時のみ
 * python/wasi/elf へ発行され、解放は manager の終了処理
 * （_displayDispose）が行う。発行失敗時は表示なしで続行する。
 */
async function attachDisplayToSpec(spec: SpawnSpec): Promise<void> {
  try {
    const attached = await attachDisplay(spec.runtime)
    if (attached == null) return
    spec.display = attached.display
    spec.env = { ...(spec.env ?? {}), ...attached.env }
    spec._displayDispose = attached.dispose
  } catch (e) {
    console.warn('[browser-ide] display attach failed:', e)
  }
}

/** spec を1プロセス実行し、ターミナルへ接続する共通部。 */
async function runAvfsSpec(
  ctx: ExternalContext,
  spec: SpawnSpec,
  runOptions?: { repl?: boolean }
): Promise<number> {
  const manager = await getAvfsManager()
  const writer = new AvfsTerminalWriter(ctx)
  spec.onStdout = (data) => writer.writeStdout(data)
  spec.onStderr = (data) => writer.writeStderr(data)
  spec.onTermiosChange = (state) => writer.onTermios(state)
  spec.onProgress ??= (message) => ctx.writeErr(`\r\x1b[K${message}`)
  await attachDisplayToSpec(spec)
  const handle = await manager.spawn(spec)
  let interrupted = false
  let lastReplInterrupt = 0
  ctx.attachProcess({
    pid: handle.pid,
    writeStdin: (data) => handle.writeStdin(data),
    closeStdin: () => handle.closeStdin(),
    interrupt: () => {
      // REPL は初回 Ctrl+C で入力中行の破棄、2秒以内の2回目で終了
      // （legacy と同じ）。それ以外は即 kill
      const now = Date.now()
      if (runOptions?.repl === true && now - lastReplInterrupt > 2000) {
        lastReplInterrupt = now
        handle.postMessage({ type: 'repl-interrupt' })
        return
      }
      interrupted = true
      handle.kill()
    }
  })
  try {
    const result = await handle.exit
    return interrupted ? 130 : result.code
  } finally {
    writer.dispose()
    ctx.attachProcess(null)
  }
}

/** 新基盤（async-vfs）でWASIを実行する。FSはデーモン所有でZenFSと同一実体。 */
async function runAvfsWasi(
  ctx: ExternalContext,
  path: string,
  wasm: Uint8Array
): Promise<number> {
  return runAvfsSpec(ctx, {
    runtime: 'wasi',
    wasmBytes: wasm,
    argv: [ctx.command, ...ctx.args],
    ...avfsBaseSpec(ctx)
  })
}

/**
 * 新基盤（async-vfs）でNodeを実行する。
 * REPL（引数なし）/ -e / -p / -v / -h / スクリプト / http 疑似
 * サーバ / child_process 委譲まで対応。ESM エントリ等だけ null
 * を返し旧経路へ回す。
 */
async function runAvfsNode(
  ctx: ExternalContext,
  args: string[]
): Promise<number | null> {
  const spec = await buildAvfsNodeSpec({ ...ctx, args })
  if (spec == null) return null
  const repl = (spec.options as { repl?: boolean } | undefined)?.repl === true
  return runAvfsSpec(ctx, spec, { repl })
}

/**
 * Python 実行 spec。argv はコマンド名を除いた引数列で、Worker 側が
 * legacy と同じ解釈（スクリプト / -c / -m / REPL / pip）をする。
 * /workspace 表記のスクリプトパスは実体パスへ寄せる。
 */
function buildAvfsPythonSpec(
  input: {
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
  },
  interruptSab?: SharedArrayBuffer
): SpawnSpec {
  const args = [...input.args]
  if (args[0] != null && !args[0].startsWith('-')) {
    args[0] = normalizeWorkspaceAlias(args[0])
  }
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  return {
    runtime: 'python',
    argv: args,
    ...avfsBaseSpec(input),
    env,
    options: pythonWorkerOptions(interruptSab)
  }
}

/**
 * 新基盤（async-vfs）で Python を実行する。共有 FS 直接のため
 * 収集・書き戻し・site-packages 同期は無く、同時実行は
 * ProcessManager の pool（動的上限＋メモリ予算）で制御される。
 * Ctrl+C は割り込みバッファで KeyboardInterrupt を起こし、
 * 効かない場合（C 拡張内の無限ループ等）は猶予後に kill する。
 * REPL は 2 回目の Ctrl+C（2 秒以内）で kill する（legacy と同じ）。
 */
async function runAvfsPython(ctx: ExternalContext): Promise<number> {
  const manager = await getAvfsManager()
  const interruptSab = new SharedArrayBuffer(4)
  const interruptView = new Int32Array(interruptSab)
  const spec = buildAvfsPythonSpec(ctx, interruptSab)
  const writer = new AvfsTerminalWriter(ctx)
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  spec.onStdout = (data) => {
    clearProgress()
    writer.writeStdout(data)
  }
  spec.onStderr = (data) => {
    clearProgress()
    writer.writeStderr(data)
  }
  spec.onTermiosChange = (state) => writer.onTermios(state)
  spec.onProgress = (message) => {
    ctx.writeErr(`\r\x1b[K${message}`)
    progressShown = true
  }
  await attachDisplayToSpec(spec)
  const handle = await manager.spawn(spec)
  const isRepl = ctx.args.length === 0
  let interrupted = false
  let interruptCount = 0
  let lastInterruptAt = 0
  let finished = false
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  ctx.attachProcess({
    pid: handle.pid,
    writeStdin: (data) => handle.writeStdin(data),
    closeStdin: () => handle.closeStdin(),
    interrupt: () => {
      interrupted = true
      interruptCount++
      const now = Date.now()
      Atomics.store(interruptView, 0, 2)
      if (isRepl) {
        if (interruptCount >= 2 && now - lastInterruptAt < 2000) handle.kill()
      } else {
        if (graceTimer != null) clearTimeout(graceTimer)
        graceTimer = setTimeout(() => {
          graceTimer = null
          if (!finished) handle.kill()
        }, 1000)
      }
      lastInterruptAt = now
    }
  })
  try {
    const result = await handle.exit
    finished = true
    return interrupted && result.code === 137 ? 130 : result.code
  } finally {
    finished = true
    if (graceTimer != null) clearTimeout(graceTimer)
    clearProgress()
    writer.dispose()
    ctx.attachProcess(null)
    // warm pool を目標数まで補充する（初回実行で park された分に
    // 加えて prewarm 分を用意し、次回以降の起動を速くする）
    void manager
      .prewarm('python', pythonWorkerOptions())
      .catch(() => {})
  }
}

/**
 * 新基盤（async-vfs / blink fork）で ELF を実行する。
 * 共有 FS を mountPath '/' で直接見るため収集・書き戻しは無く、
 * rootfs はデーモンの overlay マウント（/usr 等）経由で見える。
 */
async function runAvfsElf(
  ctx: ExternalContext,
  command: string,
  args: string[],
  path: string,
  elf: Uint8Array
): Promise<number> {
  const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
    ? path.slice(ROOTFS_DIR.length)
    : normalizeWorkspaceAlias(path)
  const spec = buildAvfsElfSpec(
    { ...ctx, command, args },
    elf,
    guestPath,
    normalizeWorkspaceAlias(path)
  )
  return runAvfsSpec(ctx, spec)
}

/**
 * clang 実行 spec。argv はコマンド名込みで、Worker 側が
 * ドライバ引数互換層 compile()（wasm-ld / -cc1 は素の WASI 実行）
 * で解釈する。/workspace 表記のパス引数は実体パスへ寄せる。
 * 資産（llvm.core.wasm + sysroot overlay）は初回に用意する。
 */
async function buildAvfsClangSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
  },
  onProgress?: (message: string) => void
): Promise<SpawnSpec> {
  const assets = await ensureClangAssets(onProgress)
  const normalizeArg = (arg: string): string => {
    if (arg === '/workspace' || arg.startsWith('/workspace/')) {
      return normalizeWorkspaceAlias(arg)
    }
    const joined = /^(-o|-I|-L|--sysroot=|-isysroot)(\/workspace(?:\/.*)?)$/.exec(arg)
    return joined != null
      ? `${joined[1]}${normalizeWorkspaceAlias(joined[2])}`
      : arg
  }
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  return {
    runtime: 'clang',
    argv: [input.command, ...input.args.map(normalizeArg)],
    ...avfsBaseSpec(input),
    env,
    options: clangWorkerOptions(assets)
  }
}

/**
 * 新基盤（async-vfs）で clang / clang++ / wasm-ld を実行する。
 * 共有 FS 直接のため収集・書き戻しは無く、コンパイル中の
 * ソース編集もそのまま見える。同時実行は ProcessManager の
 * pool（既定2）で制御される。生成 wasm はそのまま
 * ./a.out（wasi engine）や Python ctypes（-shared の .so）で使える。
 */
async function runAvfsClang(ctx: ExternalContext): Promise<number> {
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    const spec = await buildAvfsClangSpec(ctx, (message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    return await runAvfsSpec(ctx, spec)
  } finally {
    clearProgress()
  }
}

// --- Java（移行第6段階） ---
//
// 振り分け規則（docs/async-vfs-migration.md 第6段階）:
// - javac / -version / -help / -Djava.awt.headless=true /
//   DISPLAY='' 指定は常に Worker（headless、kill 可能、共有 FS 直接）。
// - 表示タブ有効（browser-ide.runtime.display.enabled）時の
//   それ以外の java は GUI 経路（ページ main thread、協調 close
//   のみで強制終了不可、cwd ツリーのスナップショット入出力）。
//   GUI プログラムかどうかは事前に判定できないため、表示有効時は
//   コンソールプログラムも GUI 経路になる（stdin/stdout は接続する）。
// - guiMode=overlay は表示タブ不要のフォールバックのため、
//   表示無効でも GUI 経路になる。
// - 表示無効（xwayland/copy）では Worker headless 実行になり、
//   AWT/Swing ウィンドウは表示されない（headless 例外になる場合がある）。

function javaGuiRoute(ctx: ExternalContext): boolean {
  if (ctx.command === 'javac') return false
  if (
    ctx.args.some(
      (a) =>
        a === '-version' ||
        a === '--version' ||
        a === '-help' ||
        a === '--help' ||
        a === '-Djava.awt.headless=true'
    )
  ) {
    return false
  }
  if (ctx.env.DISPLAY === '') return false
  if (getJavaGuiMode() === 'overlay') return true
  return displayEnabled()
}

function normalizeJavaArgs(args: string[]): string[] {
  return args.map((a) =>
    a === '/workspace' || a.startsWith('/workspace/')
      ? normalizeWorkspaceAlias(a)
      : a
  )
}

async function buildAvfsJavaSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
  },
  onProgress?: (message: string) => void
): Promise<SpawnSpec> {
  await ensureJavaAssets(onProgress)
  const args =
    input.command === 'javac'
      ? ['-m', 'jdk.compiler/com.sun.tools.javac.Main', ...input.args]
      : input.args
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  env.DISPLAY = ''
  return {
    runtime: 'java',
    argv: normalizeJavaArgs(args),
    ...avfsBaseSpec(input),
    env,
    estimatedMemoryBytes: 464 * 1024 * 1024,
    options: javaWorkerOptions()
  }
}

async function runJavaGui(ctx: ExternalContext): Promise<number> {
  const mode = getJavaGuiMode()
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    await ensureJavaAssets((message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    const compositor =
      mode === 'overlay' ? undefined : await ensureDisplayCompositor()
    if (mode !== 'overlay' && compositor == null) {
      ctx.writeErr(t('tools.javaGuiNoDisplay') + '\n')
      return 1
    }
    // main thread では共有 FS へ同期接続できないため、収集ルート
    // 配下を MEMFS へスナップショット配置し、終了時に書き戻す
    const { root, cwd } = resolveCollect(ctx.cwd)
    const guestRoot = normalizeWorkspaceAlias(root)
    const guestCwd = normalizeWorkspaceAlias(cwd)
    const tree = await collectTree(root)
    const before = await digestTree(tree)
    const files = new Map<string, Uint8Array>(
      Object.entries(tree).map(([rel, data]) => [
        `${guestRoot}/${rel}`,
        data
      ])
    )
    const rootEl = document.createElement('div')
    rootEl.dataset.browserIdeJavaRoot = mode
    if (mode === 'overlay') {
      rootEl.style.cssText =
        'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);' +
        'width:min(1280px,95vw);height:min(800px,90vh);background:#fff;' +
        'z-index:10000;box-shadow:0 8px 40px rgba(0,0,0,.5);overflow:hidden'
    } else {
      rootEl.style.cssText =
        'position:fixed;left:0;top:0;width:1280px;height:800px;' +
        'opacity:0;pointer-events:none;z-index:-1;overflow:hidden'
    }
    document.body.appendChild(rootEl)
    try {
      const { startJavaGui } = await import(
        '../avfs/display/java-gui.js'
      )
      const env = { ...ctx.env }
      env.HOME ??= HOME_DIR
      env.PWD = guestCwd
      const handle = await startJavaGui({
        root: rootEl,
        scriptUrl: javaScriptUrl(),
        scriptSha256: JAVA_SCRIPT_SHA256,
        args: normalizeJavaArgs(ctx.args),
        files,
        cwd: guestCwd,
        collectRoot: guestRoot,
        env,
        mode,
        compositor: compositor ?? undefined,
        onStdout: (line) => ctx.write(line + '\n'),
        onStderr: (line) => ctx.writeErr(line + '\n'),
        log: (message) => console.info(`[browser-ide] ${message}`)
      })
      if (handle == null) {
        ctx.writeErr(t('tools.javaGuiAlreadyRunning') + '\n')
        return 1
      }
      if (ctx.stdin.kind === 'bytes') {
        handle.writeStdin(ctx.stdin.data)
        handle.closeStdin()
      }
      ctx.attachProcess({
        writeStdin: (data) => handle.writeStdin(data),
        closeStdin: () => handle.closeStdin(),
        interrupt: () => {
          // ページ内 JVM は強制終了できない。close 要求のみ送る
          handle.requestClose()
          ctx.writeErr(t('tools.javaGuiCloseRequested') + '\n')
        }
      })
      try {
        const result = await handle.exit
        await writeBackTree(
          root,
          before,
          Object.fromEntries(result.files),
          true
        )
        return result.code
      } finally {
        ctx.attachProcess(null)
      }
    } finally {
      rootEl.remove()
    }
  } finally {
    clearProgress()
  }
}

async function runJava(ctx: ExternalContext): Promise<number> {
  if (!isJavaEnabled() || !avfsSupported()) {
    ctx.writeErr(t('tools.javaDisabled') + '\n')
    return 1
  }
  if (javaGuiRoute(ctx)) return runJavaGui(ctx)
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    const spec = await buildAvfsJavaSpec(ctx, (message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    return await runAvfsSpec(ctx, spec)
  } finally {
    clearProgress()
  }
}

export const javaCommandHandler = (ctx: ExternalContext) => runJava(ctx)

/**
 * パイプライン1段分の avfs spec を解決する。
 * 全段が解決できた場合だけ ProcessManager.pipeline で同時実行し、
 * 1段でも対象外（legacy 実行系・ビルトイン・python 等）なら
 * null を返してシェルの逐次実行へ戻す。
 */
async function buildAvfsStageSpec(
  stage: PipelineStageContext
): Promise<SpawnSpec | null> {
  if (!avfsSupported() || !isAvfsPath(stage.cwd)) return null
  const { command, args } = stage
  const input = { ...stage }
  if (command === 'node') {
    if (runtimeEngine('node') !== 'avfs') return null
    // REPL（引数なし + ターミナル）はパイプライン段にしない
    if (args.length === 0 && stage.stdin.kind === 'terminal') return null
    return buildAvfsNodeSpec(input)
  }
  if (command === 'python' || command === 'python3' ||
      command === 'pip' || command === 'pip3') {
    if (runtimeEngine('python') !== 'avfs') return null
    if (!isAvfsPythonPath(stage.cwd)) return null
    // REPL（引数なし python）はパイプライン段にしない
    const args =
      command === 'pip' || command === 'pip3'
        ? ['-m', 'pip', ...stage.args]
        : stage.args
    if (args.length === 0) return null
    return buildAvfsPythonSpec({ ...input, args })
  }
  if (command === 'clang' || command === 'clang++' ||
      command === 'wasm-ld') {
    if (runtimeEngine('clang') !== 'avfs') return null
    return buildAvfsClangSpec(input)
  }
  if (command === 'java' || command === 'javac') {
    if (!isJavaEnabled()) return null
    return buildAvfsJavaSpec(input)
  }
  if (command === 'elf') {
    if (runtimeEngine('elf') !== 'avfs' || args.length === 0) return null
    const path = args[0].startsWith('/')
      ? args[0]
      : `${stage.cwd}/${args[0].replace(/^\.\//, '')}`
    if (!isAvfsPath(path)) return null
    const elf = await zenfsPromises
      .readFile(path)
      .then((data) => new Uint8Array(data))
      .catch(() => null)
    if (elf == null || !isElf(elf)) return null
    const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
      ? path.slice(ROOTFS_DIR.length)
      : normalizeWorkspaceAlias(path)
    return buildAvfsElfSpec(
      { ...input, command: args[0], args: args.slice(1) },
      elf,
      guestPath,
      normalizeWorkspaceAlias(path)
    )
  }
  // パス指定（./prog / /usr/bin/sl）: ELF / wasm を判定する
  let path: string | null = null
  if (command.includes('/')) {
    path = command.startsWith('/')
      ? command
      : `${stage.cwd}/${command.replace(/^\.\//, '')}`
  } else {
    // rootfs の bin（/usr/bin 等）にあるコマンド
    path = await findRootfsCommand(command).catch(() => null)
  }
  if (path == null || !isAvfsPath(path)) return null
  const data = await zenfsPromises
    .readFile(path)
    .then((bytes) => new Uint8Array(bytes))
    .catch(() => null)
  if (data == null) return null
  if (isElf(data)) {
    if (runtimeEngine('elf') !== 'avfs') return null
    if (data[4] !== 2 || data[18] !== 62 || data[19] !== 0) return null
    const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
      ? path.slice(ROOTFS_DIR.length)
      : normalizeWorkspaceAlias(path)
    return buildAvfsElfSpec(input, data, guestPath, normalizeWorkspaceAlias(path))
  }
  if (
    data.length >= 4 &&
    data[0] === 0x00 &&
    data[1] === 0x61 &&
    data[2] === 0x73 &&
    data[3] === 0x6d
  ) {
    if (runtimeEngine('wasi') !== 'avfs') return null
    return {
      runtime: 'wasi',
      wasmBytes: data,
      argv: [command, ...args],
      ...avfsBaseSpec(input)
    }
  }
  return null
}

/**
 * シェルのパイプラインを ProcessManager.pipeline へ接続する
 * ハンドラ（shell 拡張が登録する）。全段同時起動・バイナリ
 * パイプ・下流早期終了時の上流 kill（SIGPIPE 相当）は
 * ProcessManager 側の意味論を使う。
 */
export const avfsPipelineHandler: PipelineHandler = {
  canHandle(commands: string[]): boolean {
    if (!avfsSupported()) return false
    return commands.every(
      (command) =>
        command !== '' &&
        ((command === 'node' && runtimeEngine('node') === 'avfs') ||
          ((command === 'python' || command === 'python3' ||
            command === 'pip' || command === 'pip3') &&
            runtimeEngine('python') === 'avfs') ||
          (command === 'elf' && runtimeEngine('elf') === 'avfs') ||
          ((command === 'clang' || command === 'clang++' ||
            command === 'wasm-ld') &&
            runtimeEngine('clang') === 'avfs') ||
          ((command === 'java' || command === 'javac') &&
            isJavaEnabled()) ||
          command.includes('/') ||
          runtimeEngine('elf') === 'avfs')
    )
  },
  async run(ctx: PipelineContext): Promise<number | null> {
    const specs: SpawnSpec[] = []
    for (const stage of ctx.stages) {
      const spec = await buildAvfsStageSpec(stage)
      if (spec == null) return null
      specs.push(spec)
    }
    const manager = await getAvfsManager()
    const decoders = ctx.stages.map(() => new TextDecoder())
    specs.forEach((spec, i) => {
      const stage = ctx.stages[i]
      const isLast = i === specs.length - 1
      // 中間段の stdout はパイプへ流れるためターミナルへ出さない。
      // manager は onStdout への配送とリンク転送を両方行う
      spec.onStdout = isLast
        ? (data) =>
            stage.write(
              typeof data === 'string'
                ? data
                : decoders[i].decode(data, { stream: true })
            )
        : () => {}
      spec.onStderr = (data) =>
        stage.writeErr(
          typeof data === 'string'
            ? data
            : new TextDecoder().decode(data)
        )
    })
    for (const spec of specs) await attachDisplayToSpec(spec)
    const pipeline = await manager.pipeline(specs)
    let interrupted = false
    ctx.attachProcess({
      pid: pipeline.pids[0],
      writeStdin: (data) => pipeline.stages[0].writeStdin(data),
      closeStdin: () => pipeline.stages[0].closeStdin(),
      interrupt: () => {
        interrupted = true
        pipeline.kill()
      }
    })
    try {
      const result = await pipeline.exit
      const rest = decoders[decoders.length - 1].decode()
      if (rest !== '') ctx.stages[ctx.stages.length - 1].write(rest)
      return interrupted ? 130 : result.code
    } finally {
      ctx.attachProcess(null)
    }
  }
}

async function runWasmExec(
  ctx: ExternalContext,
  path: string,
  wasm: Uint8Array
): Promise<number> {
  const { root, cwd } = resolveCollect(ctx.cwd)
  const files = await collectTree(root)
  // 実行ファイル自体はpreopenに含めない（書き戻しで壊さないため）
  const execPath = normalizeWorkspaceAlias(path)
  const rel = execPath.startsWith(`${root}/`)
    ? execPath.slice(root.length + 1)
    : null
  if (rel != null) delete files[rel]
  const before = await digestTree(files)
  const result = await runTool({
    worker: wasmWorker,
    ctx,
    lazyFs: true,
    fsSync: { base: root, before },
    request: {
      args: [ctx.command, ...ctx.args],
      cwd,
      env: ctx.env,
      files,
      filesRoot: root,
      wasm
    }
  })
  await writeBackTree(root, before, result.files, true)
  return result.code
}

/** ELFかどうか（マジックのみ）。wasm実行との判別に使う。 */
function isElf(data: Uint8Array): boolean {
  return (
    data.length >= 20 &&
    data[0] === 0x7f &&
    data[1] === 0x45 && // E
    data[2] === 0x4c && // L
    data[3] === 0x46 // F
  )
}

/**
 * Linux x86-64 ELFをblink（ユーザーモードエミュレーション）で実行する。
 * ELFでなければnullを返し、wasm実行ハンドラへフォールスルーする
 * （explicit=trueのelfコマンドではエラーにする）。
 */
async function runElf(
  ctx: ExternalContext,
  command: string,
  args: string[],
  explicit: boolean,
  resolvedPath?: string
): Promise<number | null> {
  const path =
    resolvedPath ??
    (command.startsWith('/')
      ? command
      : `${ctx.cwd}/${command.replace(/^\.\//, '')}`)
  let elf: Uint8Array
  try {
    elf = new Uint8Array(await zenfsPromises.readFile(path))
  } catch {
    if (!explicit) return null
    ctx.writeErr(t('tools.fileNotExist', { command }))
    return 127
  }
  if (!isElf(elf)) {
    if (!explicit) return null
    ctx.writeErr(t('tools.notElf', { command }))
    return 126
  }
  // EI_CLASS(4)=2: 64bit、e_machine(18)=62: x86-64 のみ対応
  if (elf[4] !== 2 || elf[18] !== 62 || elf[19] !== 0) {
    ctx.writeErr(
      t('tools.elfOnlyX64', { command })
    )
    return 126
  }
  // 新基盤（blink fork + 共有FS）へ切替可能。/mnt 実フォルダも
  // デーモン内 WebAccess として見える（第7段階）
  if (
    runtimeEngine('elf') === 'avfs' &&
    avfsSupported() &&
    isAvfsPath(path) &&
    isAvfsPath(ctx.cwd)
  ) {
    return runAvfsElf(ctx, command, args, path, elf)
  }
  return withToolLock(elfWorker, ctx, () => 130, (lockedCtx) =>
    runElfExec(lockedCtx, command, args, path, elf)
  )
}

async function runElfExec(
  ctx: ExternalContext,
  command: string,
  args: string[],
  path: string,
  elf: Uint8Array
): Promise<number> {
  const { root, cwd } = resolveCollect(ctx.cwd)
  const files = await collectTree(root)
  // 実行ファイル自体は収集ツリーに含めない（書き戻しで壊さないため）
  const execPath = normalizeWorkspaceAlias(path)
  const rel = execPath.startsWith(`${root}/`)
    ? execPath.slice(root.length + 1)
    : null
  if (rel != null) delete files[rel]
  const before = await digestTree(files)
  const rootfs = await collectRootfs()
  const env = { ...ctx.env }
  if (rootfs != null) {
    // rootfsのbinとmultiarchライブラリを検索対象にする
    env.PATH = `/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:/usr/games:/usr/local/games${env.PATH ? `:${env.PATH}` : ''}`
    env.LD_LIBRARY_PATH = `/usr/lib/x86_64-linux-gnu:/lib/x86_64-linux-gnu:/usr/local/lib${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`
  }
  // TUI（ncurses等）向け端末環境。blinkのfakettyはTIOCGWINSZが
  // 80x24固定のため、実際の寸法はCOLUMNS/LINESで渡す
  // （ncursesは環境変数をwinsizeより優先する。実行中のリサイズは
  // SIGWINCHを届ける手段が無く未対応）
  env.TERM ??= 'xterm-256color'
  const size = ctx.terminalSize?.() ?? null
  if (size != null) {
    env.COLUMNS ??= String(size.cols)
    env.LINES ??= String(size.rows)
  }
  // ゲストのuidは0で、シェルのHOME（/home/user）はゲストFSに無い。
  // nanoの履歴等が書けるよう既定HOMEだけ/rootへ寄せる
  if (env.HOME === '/home/user') env.HOME = '/root'
  const result = await runTool({
    worker: elfWorker,
    ctx,
    lazyFs: true,
    tui: true,
    fsSync: { base: root, before },
    request: {
      args: [command, ...args],
      cwd,
      env,
      files,
      filesRoot: root,
      wasm: elf,
      rootfs: rootfs?.files,
      rootfsLinks: rootfs?.links
    }
  })
  await writeBackTree(root, before, result.files, true)
  return result.code
}

/** elf コマンド: `elf <path> [args...]` */
async function runElfCommand(ctx: ExternalContext): Promise<number> {
  if (ctx.args.length === 0) {
    ctx.writeErr(t('tools.elfUsage'))
    return 2
  }
  return (await runElf(ctx, ctx.args[0], ctx.args.slice(1), true)) ?? 126
}

async function runPythonInner(
  ctx: ExternalContext,
  worker: ToolWorker = pythonWorker
): Promise<number> {
  activePythonRuns++
  try {
    return await runPythonExec(ctx, worker)
  } finally {
    activePythonRuns--
  }
}

async function runPythonExec(
  ctx: ExternalContext,
  worker: ToolWorker
): Promise<number> {
  const { root, cwd } = resolveCollect(ctx.cwd)
  const files = await collectTree(root)
  const before = await digestTree(files)
  // site-packagesはWorker再生成後・pip更新後の初回だけ全体を同期する。
  // 専用Worker（subprocessの子python等）は常に全体を同期する
  const generation = worker.peekGeneration()
  const needSiteSync =
    worker !== pythonWorker ||
    syncedSitePackages == null ||
    syncedSitePackages.generation !== generation ||
    syncedSitePackages.version !== sitePackagesVersion
  const sitePackagesBefore = needSiteSync
    ? await collectSitePackages()
    : null
  const sitePackagesDigest =
    sitePackagesBefore != null ? await digestTree(sitePackagesBefore) : null
  const interruptSab = stdinChannelSupported() ? new SharedArrayBuffer(4) : undefined
  const interruptView = interruptSab != null ? new Int32Array(interruptSab) : null
  const isRepl = ctx.args.length === 0
  let interruptCount = 0
  let lastInterruptAt = 0
  let finished = false
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  // Python subprocessのホスト委譲。Node child_processと同じ
  // NodeHostBridgeでシェル外部コマンドレジストリへ実行依頼する。
  // 返信は同期SAB経由のためpostは不要（http等の応答は使わない）
  const bridge = new NodeHostBridge(0, {
    post: () => {},
    write: (text) => ctx.write(text),
    writeErr: (text) => ctx.writeErr(text),
    runNestedNode: (options: NestedNodeOptions) => runNestedNode(options)
  })
  const result = await runTool({
    worker,
    ctx,
    interruptSab,
    fsSync: { base: root, before },
    onHostMessage: (message) => {
      if (message.type === 'notebook-input') return
      bridge.setRunId(message.id)
      bridge.handle(message)
    },
    request: {
      args: ctx.args,
      cwd,
      env: ctx.env,
      files,
      filesRoot: root,
      sitePackages: sitePackagesBefore ?? undefined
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
        if (interruptCount >= 2 && now - lastInterruptAt < 2000) worker.cancelActive()
      } else {
        if (graceTimer != null) clearTimeout(graceTimer)
        graceTimer = setTimeout(() => {
          graceTimer = null
          if (!finished) worker.cancelActive()
        }, 1000)
      }
      lastInterruptAt = now
    }
  })
  finished = true
  bridge.dispose()
  if (graceTimer != null) clearTimeout(graceTimer)
  graceTimer = null
  await writeBackTree(root, before, result.files, true)
  if (result.sitePackages != null) {
    // pip install/uninstall: 永続化して、次回は再同期不要にする
    const digest =
      sitePackagesDigest ?? (await digestTree(await collectSitePackages()))
    await writeBackSitePackages(digest, result.sitePackages)
    sitePackagesVersion++
    if (worker === pythonWorker) {
      syncedSitePackages = { generation, version: sitePackagesVersion }
    }
  } else if (sitePackagesBefore != null && worker === pythonWorker) {
    syncedSitePackages = { generation, version: sitePackagesVersion }
  }
  return result.code
}

/** pip / pip3 コマンド（python -m pip へ委譲）。 */
async function runPip(ctx: ExternalContext): Promise<number> {
  return runPython({ ...ctx, command: 'python', args: ['-m', 'pip', ...ctx.args] })
}

function runClang(ctx: ExternalContext): Promise<number> {
  // 新基盤（共有FS + sysroot overlay + 同時実行）へ切替可能。
  if (
    runtimeEngine('clang') === 'avfs' &&
    avfsSupported() &&
    isAvfsPath(ctx.cwd)
  ) {
    return runAvfsClang(ctx)
  }
  return withToolLock(clangWorker, ctx, () => 130, runClangInner)
}

let activePythonRuns = 0
const ephemeralPythonWorkers = new Set<ToolWorker>()

function runPython(ctx: ExternalContext): Promise<number> {
  // 新基盤（共有FS + warm pool + 同時実行）へ切替可能。
  // cwd がマウント範囲外（/mnt 等）の場合は legacy へ回す
  if (
    runtimeEngine('python') === 'avfs' &&
    avfsSupported() &&
    isAvfsPythonPath(ctx.cwd)
  ) {
    return runAvfsPython(ctx)
  }
  // subprocessの子python等、既にpython実行が走っている場合は専用
  // Workerで並行実行する（同じWorkerの直列キューへ入れると、親が
  // SABで子完了を待ち、子は親の終了を待つデッドロックになる）
  if (activePythonRuns > 0) {
    const worker = new ToolWorker(() => createModuleWorker(pythonWorkerUrl))
    ephemeralPythonWorkers.add(worker)
    return runPythonInner(ctx, worker).finally(() => {
      ephemeralPythonWorkers.delete(worker)
      worker.terminate()
    })
  }
  return withToolLock(pythonWorker, ctx, () => 130, (lockedCtx) =>
    runPythonInner(lockedCtx, pythonWorker)
  )
}

export interface NotebookCellOptions {
  /** ノートブックファイルのあるディレクトリ（作業ディレクトリ） */
  cwd: string
  code: string
  /** カーネル再起動（変数リセット）を先に行う */
  restart?: boolean
  onStdout: (text: string) => void
  onStderr: (text: string) => void
  /** input()要求。nullを返すとEOFErrorになる */
  onInputRequest: (prompt: string) => Promise<string | null>
  /** 実行中断関数の登録先（NotebookCellExecutionのtoken連携用） */
  registerCancel?: (cancel: () => void) => void
}

/**
 * avfs Jupyter カーネルセッション。ProcessManager の spawn は
 * 1 init = 1 プロセス（warm pool 再利用で状態リセット）のため、
 * セル間で変数を保持するカーネルは pool 外の専用 Worker として
 * ここで管理し、デーモンへ直接 attach して共有 FS を見る。
 * ターミナル Python（warm pool）とは別 Worker のため Pyodide が
 * 1 個余分に常駐するが、site-packages・ワークスペースは同一実体。
 * セル実行は直列化し、再起動は変数・モジュールリセットのみ
 * （Worker 自体は再利用する）。kill 時は次回セルで再生成する。
 */
interface AvfsNotebookKernel {
  worker: Worker
  sab: SharedArrayBuffer
  stdinWriter: AvfsStdinWriter
  ready: Promise<void>
  chain: Promise<unknown>
  nextId: number
  displayDispose: (() => void) | null
  // subprocess 委譲（ProcessManager.serveDelegatedSpawn）。
  // parentSpec の出力先はセルごとに差し替える（inherit 出力用）
  spawnDispose: (() => void) | null
  spawnParentSpec: {
    cwd: string
    env: Record<string, string>
    options: Record<string, unknown>
    display: unknown
    onStdoutBytes: ((data: Uint8Array) => void) | null
    onStderrBytes: ((data: Uint8Array) => void) | null
  }
}

let avfsKernel: AvfsNotebookKernel | null = null

function shutdownAvfsKernel(): void {
  if (avfsKernel == null) return
  const kernel = avfsKernel
  avfsKernel = null
  kernel.stdinWriter.close()
  kernel.displayDispose?.()
  kernel.spawnDispose?.()
  kernel.worker.terminate()
  void ensureAvfsHome()
    .then((home) =>
      home.daemonPort.postMessage({ type: 'detach', sab: kernel.sab }))
    .catch(() => {})
}

async function ensureAvfsKernel(cwd: string): Promise<AvfsNotebookKernel> {
  if (avfsKernel != null) return avfsKernel
  const home = await ensureAvfsHome()
  const worker = createAvfsPythonWorker()
  const sab = createSyncChannel()
  const stdinSab = createStdinChannel()
  const channel = new MessageChannel()
  home.daemonPort.postMessage(
    { type: 'attach', sab, port: channel.port2 },
    [channel.port2]
  )
  // 表示チャネル（第5段階）はカーネル存続期間で保持し、
  // セル間でウィンドウを共有する。再起動時はウィンドウだけ畳む
  const displayAttached = await attachDisplay('python').catch(() => null)
  // subprocess 委譲チャネル。カーネルは pool 外のため manager の
  // spawn を通らず、ここで委譲だけ発行する。子の inherit 出力は
  // spawnParentSpec 経由で実行中セルの出力へ流す
  const manager = await getAvfsManager()
  const spawnParentSpec: AvfsNotebookKernel['spawnParentSpec'] = {
    cwd: normalizeWorkspaceAlias(cwd),
    env: { HOME: HOME_DIR },
    options: pythonWorkerOptions(),
    display: displayAttached?.display ?? null,
    onStdoutBytes: null,
    onStderrBytes: null
  }
  const delegated = manager.serveDelegatedSpawn(
    spawnParentSpec as Parameters<typeof manager.serveDelegatedSpawn>[0]
  )
  const kernel: AvfsNotebookKernel = {
    worker,
    sab,
    stdinWriter: new AvfsStdinWriter(stdinSab),
    ready: Promise.resolve(),
    chain: Promise.resolve(),
    nextId: 1,
    displayDispose: displayAttached?.dispose ?? null,
    spawnDispose: delegated.dispose,
    spawnParentSpec
  }
  kernel.ready = new Promise<void>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string; message?: string }
      if (msg.type === 'session-ready') {
        worker.removeEventListener('message', onMessage)
        resolve()
      } else if (msg.type === 'session-error') {
        worker.removeEventListener('message', onMessage)
        reject(new Error(msg.message ?? 'notebook kernel failed to start'))
      }
    }
    worker.addEventListener('message', onMessage)
    worker.postMessage(
      {
        type: 'session-init',
        sab,
        fsPort: channel.port1,
        stdinSab,
        spawnSab: delegated.spawnSab,
        spawnPipes: delegated.spawnPipes,
        cwd: normalizeWorkspaceAlias(cwd),
        display: displayAttached != null
          ? {
              c2s: displayAttached.display.channel.c2s,
              s2c: displayAttached.display.channel.s2c,
              poolSab: displayAttached.display.buffers[0]?.sab,
              poolHandle: displayAttached.display.buffers[0]?.handle ?? 1
            }
          : null,
        options: pythonWorkerOptions()
      },
      [channel.port1]
    )
  })
  avfsKernel = kernel
  try {
    await kernel.ready
  } catch (e) {
    shutdownAvfsKernel()
    throw e
  }
  return kernel
}

async function runAvfsNotebookCell(
  options: NotebookCellOptions
): Promise<NotebookCellResult> {
  const kernel = await ensureAvfsKernel(options.cwd)
  const run = async (): Promise<NotebookCellResult> => {
    const id = kernel.nextId++
    const interruptSab = new SharedArrayBuffer(4)
    const interruptView = new Int32Array(interruptSab)
    const inputWriter = new NotebookInputWriter()
    const stdoutDecoder = new TextDecoder()
    const stderrDecoder = new TextDecoder()
    // subprocess 子の inherit 出力をこのセルへ流す
    const childStdoutDecoder = new TextDecoder()
    const childStderrDecoder = new TextDecoder()
    kernel.spawnParentSpec.cwd = normalizeWorkspaceAlias(options.cwd)
    kernel.spawnParentSpec.onStdoutBytes = (data) =>
      options.onStdout(childStdoutDecoder.decode(data, { stream: true }))
    kernel.spawnParentSpec.onStderrBytes = (data) =>
      options.onStderr(childStderrDecoder.decode(data, { stream: true }))
    let finished = false
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let forceResolve: ((result: NotebookCellResult) => void) | null = null
    options.registerCancel?.(() => {
      Atomics.store(interruptView, 0, 2)
      inputWriter.respond(null)
      if (graceTimer != null) clearTimeout(graceTimer)
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!finished) {
          // Worker ごと落とす（変数は失われ、次回セルで再生成）
          shutdownAvfsKernel()
          forceResolve?.({
            displays: [],
            error: {
              name: 'KeyboardInterrupt',
              message: '',
              traceback: ['KeyboardInterrupt']
            }
          })
        }
      }, 1000)
    })
    try {
      return await new Promise<NotebookCellResult>((resolve, reject) => {
        forceResolve = resolve
        const onMessage = (event: MessageEvent) => {
          const msg = event.data as {
            type?: string
            id?: number
            data?: Uint8Array
            prompt?: string
            message?: string
            result?: NotebookCellResult
          }
          if (msg.id !== id) return
          if (msg.type === 'stdout' && msg.data != null) {
            options.onStdout(
              stdoutDecoder.decode(msg.data, { stream: true }))
          } else if (msg.type === 'stderr' && msg.data != null) {
            options.onStderr(
              stderrDecoder.decode(msg.data, { stream: true }))
          } else if (msg.type === 'progress') {
            // セル出力には混ぜない（legacy と同じ）
          } else if (msg.type === 'notebook-input') {
            void options
              .onInputRequest(msg.prompt ?? '')
              .then((text) => inputWriter.respond(text))
              .catch(() => inputWriter.respond(null))
          } else if (msg.type === 'session-result') {
            kernel.worker.removeEventListener('message', onMessage)
            const restOut = stdoutDecoder.decode()
            if (restOut !== '') options.onStdout(restOut)
            const restErr = stderrDecoder.decode()
            if (restErr !== '') options.onStderr(restErr)
            resolve(msg.result ?? { displays: [] })
          }
        }
        const onError = (event: ErrorEvent) => {
          kernel.worker.removeEventListener('message', onMessage)
          kernel.worker.removeEventListener('error', onError)
          shutdownAvfsKernel()
          reject(new Error(event.message || 'notebook kernel error'))
        }
        kernel.worker.addEventListener('message', onMessage)
        kernel.worker.addEventListener('error', onError)
        kernel.worker.postMessage({
          type: 'session-exec',
          id,
          code: options.code,
          cwd: normalizeWorkspaceAlias(options.cwd),
          restart: options.restart === true,
          inputSab: inputWriter.sab,
          options: pythonWorkerOptions(interruptSab)
        })
      })
    } finally {
      finished = true
      if (graceTimer != null) clearTimeout(graceTimer)
      kernel.spawnParentSpec.onStdoutBytes = null
      kernel.spawnParentSpec.onStderrBytes = null
    }
  }
  // セルは直列実行（カーネルは 1 セッション）
  const result = kernel.chain.then(run, run)
  kernel.chain = result.catch(() => {})
  return result
}

/**
 * Jupyterノートブックのセルを実行する。
 * engine=avfs（既定 legacy）では専用カーネルセッション Worker が
 * 共有 FS を直接見て実行し、変数はセル間で保持される。
 * legacy では既存Python Worker（Pyodide）と同じWorker・同じ
 * 直列化ロック・同じファイル収集/書き戻し/site-packages同期を使う。
 */
export async function runNotebookCell(
  options: NotebookCellOptions
): Promise<NotebookCellResult> {
  if (
    runtimeEngine('python') === 'avfs' &&
    avfsSupported() &&
    isAvfsPythonPath(options.cwd)
  ) {
    return runAvfsNotebookCell(options)
  }
  let attached: { interrupt(): void } | null = null
  let cancelled = false
  const ctx: ExternalContext = {
    command: 'python',
    args: [],
    cwd: options.cwd,
    env: {},
    stdin: { kind: 'bytes', data: new Uint8Array(0) },
    color: false,
    write: options.onStdout,
    // runToolの進捗表示（Pyodideロード中等）はターミナル向けの
    // 行消去シーケンス付きでwriteErrへ来る。セル出力には混ぜない
    writeErr: (text) => {
      if (text.startsWith('\r\x1b[K')) return
      options.onStderr(text)
    },
    attachProcess: (proc) => {
      attached = proc
    },
    interrupted: () => cancelled
  }
  options.registerCancel?.(() => {
    cancelled = true
    attached?.interrupt()
  })
  const result = await withToolLock(
    pythonWorker,
    ctx,
    () => ({ code: 130 }) as { code: number; notebook?: NotebookCellResult },
    async (lockedCtx) => {
      activePythonRuns++
      try {
      const { root, cwd } = resolveCollect(options.cwd)
      const files = await collectTree(root)
      const before = await digestTree(files)
      const generation = pythonWorker.peekGeneration()
      const needSiteSync =
        syncedSitePackages == null ||
        syncedSitePackages.generation !== generation ||
        syncedSitePackages.version !== sitePackagesVersion
      const sitePackagesBefore = needSiteSync
        ? await collectSitePackages()
        : null
      const interruptSab = stdinChannelSupported()
        ? new SharedArrayBuffer(4)
        : undefined
      const interruptView =
        interruptSab != null ? new Int32Array(interruptSab) : null
      const inputWriter = stdinChannelSupported()
        ? new NotebookInputWriter()
        : null
      let finished = false
      let graceTimer: ReturnType<typeof setTimeout> | null = null
      const bridge = new NodeHostBridge(0, {
        post: () => {},
        write: (text) => lockedCtx.write(text),
        writeErr: (text) => lockedCtx.writeErr(text),
        runNestedNode: (nested: NestedNodeOptions) => runNestedNode(nested)
      })
      const runResult = await runTool({
        worker: pythonWorker,
        ctx: lockedCtx,
        interruptSab,
        fsSync: { base: root, before },
        request: {
          args: [],
          cwd,
          env: {},
          files,
          filesRoot: root,
          sitePackages: sitePackagesBefore ?? undefined,
          notebook: {
            code: options.code,
            restart: options.restart === true,
            inputSab: inputWriter?.sab
          }
        },
        onInterrupt: (stdin) => {
          if (interruptView != null) Atomics.store(interruptView, 0, 2)
          stdin?.interrupt()
          // input()待ちで止まっている場合に備えて取消も送る
          inputWriter?.respond(null)
          if (graceTimer != null) clearTimeout(graceTimer)
          graceTimer = setTimeout(() => {
            graceTimer = null
            if (!finished) pythonWorker.cancelActive()
          }, 1000)
        },
        onHostMessage: (message) => {
          if (message.type !== 'notebook-input') {
            // Python subprocessのホスト委譲（ターミナル実行と同じ経路）
            bridge.setRunId(message.id)
            bridge.handle(message)
            return
          }
          void options
            .onInputRequest(message.prompt)
            .then((text) => inputWriter?.respond(text))
            .catch(() => inputWriter?.respond(null))
        }
      })
      finished = true
      bridge.dispose()
      if (graceTimer != null) clearTimeout(graceTimer)
      await writeBackTree(root, before, runResult.files, true)
      if (sitePackagesBefore != null) {
        syncedSitePackages = { generation, version: sitePackagesVersion }
      }
      return runResult
      } finally {
        activePythonRuns--
      }
    }
  )
  return (
    result.notebook ?? {
      displays: [],
      error:
        result.code === 130
          ? {
              name: 'KeyboardInterrupt',
              message: '',
              traceback: ['KeyboardInterrupt']
            }
          : undefined
    }
  )
}

/**
 * 内蔵拡張がシェルの外部コマンドレジストリへ登録するハンドラ群。
 * 無効化時は対応するWorkerをterminateする（次回有効化・実行で再生成）。
 */
export const clangCommandHandler = (ctx: ExternalContext) => runClang(ctx)
export const wasmCommandHandler = (ctx: ExternalContext) => runWasm(ctx)
export const elfCommandHandler = (ctx: ExternalContext) => runElfCommand(ctx)
/** ./prog のようなパス実行。ELFでなければnullでwasm実行へ回す。 */
export const elfPathHandler = (ctx: ExternalContext) =>
  runElf(ctx, ctx.command, ctx.args, false)
export const dpkgCommandHandler = (ctx: ExternalContext) => dpkgCommand(ctx)
export const aptCommandHandler = (ctx: ExternalContext) => aptCommand(ctx)
/** rootfsのbin（/usr/bin等）にあるコマンドをPATH解決して実行する。 */
export const rootfsPathHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  const path = await findRootfsCommand(ctx.command)
  if (path == null) return null
  // ELFでないもの（ps2pdf等のshebangスクリプト）はnullを返し、
  // シェルの名前解決スクリプト実行へ回す（126で止めない）
  return runElf(ctx, ctx.command, ctx.args, false, path)
}
export const pythonCommandHandler = (ctx: ExternalContext) => runPython(ctx)

/**
 * 独自Node.js互換ランタイム（node.worker）で実行する。
 * node_modulesはワークスペース内に永続化されるため、収集・書き戻し・
 * 書き込み時同期のいずれでも除外せず、上限も緩める。
 *
 * http疑似サーバのような長時間実行やchild_processの子nodeと
 * 競合しないよう、既にnode実行が走っている場合は専用Workerを
 * 追加生成して並行実行する（スナップショットは実行ごとに独立し、
 * 書き戻しは差分のみのため通常は競合しない）。
 */
let activeNodeRuns = 0
const ephemeralNodeWorkers = new Set<ToolWorker>()

async function runNode(
  ctx: ExternalContext,
  args: string[] = ctx.args
): Promise<number> {
  if (runtimeEngine('node') === 'avfs' && avfsSupported()) {
    const code = await runAvfsNode(ctx, args)
    if (code != null) return code
  }
  if (activeNodeRuns > 0) {
    const worker = new ToolWorker(() => createModuleWorker(nodeWorkerUrl))
    ephemeralNodeWorkers.add(worker)
    try {
      return await runNodeExec(ctx, args, worker)
    } finally {
      ephemeralNodeWorkers.delete(worker)
      worker.terminate()
    }
  }
  return withToolLock(nodeWorker, ctx, () => 130, (lockedCtx) =>
    runNodeExec(lockedCtx, args, nodeWorker)
  )
}

interface RunNodeExtra {
  fork?: boolean
  stdinStreaming?: boolean
  onIpc?: (message: unknown) => void
  onIpcDisconnect?: () => void
  setIpcSender?: (send: (message: unknown) => void) => void
  setIpcDisconnector?: (disconnect: () => void) => void
  onRunId?: (runId: number) => void
}

async function runNodeExec(
  ctx: ExternalContext,
  args: string[],
  worker: ToolWorker,
  extra: RunNodeExtra = {}
): Promise<number> {
  activeNodeRuns++
  const bridge = new NodeHostBridge(0, {
    post: (message, transfer) => worker.postMessage(message, transfer),
    write: (text) => ctx.write(text),
    writeErr: (text) => ctx.writeErr(text),
    runNestedNode: (options: NestedNodeOptions) => runNestedNode(options)
  })
  try {
    const { root, cwd } = resolveCollect(ctx.cwd)
    const files = await collectTree(root, {
      includeNodeModules: true,
      relaxedLimits: true
    })
    const before = await digestTree(files)
    const result = await runTool({
      worker,
      ctx,
      lazyFs: true,
      fsSync: { base: root, before, allowNodeModules: true },
      stdinStreaming: extra.stdinStreaming,
      onHostMessage: (message) => {
        if (message.type === 'notebook-input') return
        extra.onRunId?.(message.id)
        if (message.type === 'node-host-ipc' && extra.fork === true) {
          // fork子からのprocess.sendは親Workerへ中継する
          const payload = message.message as
            | { __browserIdeDisconnect?: boolean }
            | undefined
          if (payload?.__browserIdeDisconnect === true) {
            extra.onIpcDisconnect?.()
          } else {
            extra.onIpc?.(message.message)
          }
          return
        }
        bridge.setRunId(message.id)
        bridge.handle(message)
      },
      request: {
        args,
        cwd,
        env: ctx.env,
        files,
        filesRoot: root,
        nodeIpc: extra.fork === true || undefined
      }
    })
    await writeBackTree(root, before, result.files, true, true)
    return result.code
  } finally {
    bridge.dispose()
    activeNodeRuns--
  }
}

/**
 * child_process委譲の子node実行。常に専用Workerで走らせ、
 * 親nodeのロック・スナップショットと競合させない。
 */
async function runNestedNode(options: NestedNodeOptions): Promise<number> {
  // avfs 経路ではホスト委譲で来た node 子も avfs で実行する
  // （fork の IPC は旧経路に残す。ESM 等 null の場合も旧経路）
  if (
    options.fork !== true &&
    runtimeEngine('node') === 'avfs' &&
    avfsSupported() &&
    isAvfsPath(options.cwd)
  ) {
    const ctx: ExternalContext = {
      command: 'node',
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      stdin: { kind: 'bytes', data: new Uint8Array(0) },
      color: false,
      write: options.write,
      writeErr: options.writeErr,
      attachProcess: options.attachProcess
    }
    const code = await runAvfsNode(ctx, options.args)
    if (code != null) return code
  }
  const worker = new ToolWorker(() => createModuleWorker(nodeWorkerUrl))
  ephemeralNodeWorkers.add(worker)
  let runId = 0
  options.setIpcSender?.((message) => {
    worker.postMessage({
      type: 'node-host-event',
      id: runId,
      seq: 0,
      event: 'ipc',
      message
    })
  })
  options.setIpcDisconnector?.(() => {
    worker.postMessage({
      type: 'node-host-event',
      id: runId,
      seq: 0,
      event: 'disconnect'
    })
  })
  const ctx: ExternalContext = {
    command: 'node',
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    stdin: { kind: 'bytes', data: new Uint8Array(0) },
    color: false,
    write: options.write,
    writeErr: options.writeErr,
    attachProcess: options.attachProcess
  }
  try {
    return await runNodeExec(ctx, options.args, worker, {
      fork: options.fork,
      stdinStreaming: true,
      onIpc: options.onIpc,
      onIpcDisconnect: options.onIpcDisconnect,
      onRunId: (id) => {
        runId = id
      }
    })
  } finally {
    ephemeralNodeWorkers.delete(worker)
    worker.terminate()
  }
}

export const nodeCommandHandler = (ctx: ExternalContext) => runNode(ctx)
export const npmCommandHandler = (ctx: ExternalContext) => npmCommand(ctx)

/**
 * ./script.js / ./script.mjs / ./node_modules/.bin/<名前> の直接実行。
 * ELF/wasm判定より先に拾う。ファイルが無ければnullで次へ回す。
 */
export const nodePathHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  const path = ctx.command.startsWith('/')
    ? ctx.command
    : `${ctx.cwd}/${ctx.command.replace(/^\.\//, '')}`
  const stat = await zenfsPromises.stat(path).catch(() => null)
  if (stat == null || !stat.isFile()) return null
  return runNode(ctx, [ctx.command, ...ctx.args])
}

/**
 * node_modules/.bin/<名前> を名前だけで実行する（npm binシム）。
 * rootfs PATH解決より優先するが、無ければnullで次へ回す。
 */
export const nodeBinHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  if (ctx.command.includes('/')) return null
  const path = `${ctx.cwd}/node_modules/.bin/${ctx.command}`
  const stat = await zenfsPromises.stat(path).catch(() => null)
  if (stat == null || !stat.isFile()) return null
  return runNode(ctx, [`node_modules/.bin/${ctx.command}`, ...ctx.args])
}
export const pipCommandHandler = (ctx: ExternalContext) => runPip(ctx)

export function terminateClangWorkers(): void {
  clangWorker.terminate()
  wasmWorker.terminate()
}

export function terminatePythonWorker(): void {
  pythonWorker.terminate()
  shutdownAvfsKernel()
}

export function terminateElfWorker(): void {
  elfWorker.terminate()
}

export function terminateNodeWorker(): void {
  nodeWorker.terminate()
  for (const worker of [...ephemeralNodeWorkers]) worker.terminate()
  ephemeralNodeWorkers.clear()
}
