// 独自Node.js互換ランタイム（PoC）。
//
// 専用Worker上でV8が直接JSを実行し、Node API互換層を自前で被せる。
// - fs: memfs（Apache-2.0）のインメモリFSへcwdスナップショットを投入し、
//   書き込み・削除・リネームをフックして書き込み時同期（fs-sync）へ流す
// - 標準モジュール: events / path-browserify / buffer（いずれもMIT）の
//   polyfillと、自作シム（process / console / util / stream / assert /
//   url / querystring / string_decoder / os / tty / readline / timers /
//   crypto一部 / module）
// - モジュールローダ: CommonJS自前解決（node_modules探索、
//   package.jsonのmain/exports、循環参照、require.cache）
// - stdinはSABチャネル（対話・パイプ両対応）、Ctrl+Cはホスト側の
//   Worker terminateで止める
// ESM（第1段階）: acornで解析し、import指定子をBlob URLへ書き換えて
// ネイティブimportで実行する（top-level await可）。CJS/builtin/JSONは
// 相互運用用Blobモジュールを生成する。循環参照はシムBlob経由で解決する。
// 第2段階: http/https疑似サーバ（プレビューSW横取り→postMessage→
// Workerハンドラ、応答はバッファリング）、child_processのシェル
// 外部コマンド委譲（spawn/exec/execFile/fork＋同期版はSAB待機）、
// crypto拡充（createHash/createHmac/PBKDF2/scrypt/HKDFを純JS実装）。
// 第3段階: worker_threads（入れ子Worker）、stream互換の深掘り、
// TS実行（esbuild-wasm遅延ロード）。
// 未対応（理由付きエラー）: dgram / cluster / dns / tls / vm、
// netの実ソケット、ネイティブアドオン（.node）、
// CJSからのrequire(ESM)。
import { setLocaleOverride, t } from '../i18n'
import './node-globals'
import * as acorn from 'acorn'
import bufferPackage from 'buffer'

const Buffer = bufferPackage.Buffer
import EventEmitter from 'events'
import { memfs, type Volume } from 'memfs'
import path from 'path-browserify'
import { BufferedStdin, StdinReader, type StdinSource } from '../shell/stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from '../shell/tool-protocol'
import { WriteSyncReporter } from './fs-sync'
import { LazyFsClient } from '../shell/lazy-fs-channel'
import { NodeLazyFs } from './node-lazy-fs'
import streamShim from './node-stream-shim'
import { makeCryptoModule } from './node-crypto'
import { makeHttpModules } from './node-http'
import { makeChildProcessModule } from './node-child-process'
import { makeZlibModule } from './node-zlib'
import {
  makeWorkerThreadsModule,
  hashFileTree
} from './node-worker-threads'
import {
  isTypeScriptFile,
  preloadTypeScript,
  cachedTransform,
  transformTypeScript
} from './node-typescript'
import type {
  NodeHostMessage,
  NodeHostReply,
  NodeHttpListenResult
} from '../node/host-protocol'

function post(message: ToolResponse, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

class ProcessExit extends Error {
  constructor(readonly code: number) {
    super(`process.exit(${code})`)
    this.name = 'ProcessExit'
  }
}

function unsupported(name: string): Error {
  const e = new Error(
    t('worker.node.unsupportedModule', { name })
  ) as Error & { code?: string }
  e.code = 'ERR_NOT_SUPPORTED'
  return e
}

// --- util.inspect / format（サブセット） ---

function inspectValue(value: unknown, depth = 0, seen = new Set<unknown>()): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `'${value.replace(/'/g, "\\'")}'`
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') {
    return `[Function${value.name ? `: ${value.name}` : ' (anonymous)'}]`
  }
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  if (value instanceof Date) return value.toISOString()
  if (value instanceof RegExp) return value.toString()
  if (Buffer.isBuffer(value)) {
    const hex = [...(value as Uint8Array).subarray(0, 50)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ')
    return `<Buffer ${hex}${value.length > 50 ? ' ...' : ''}>`
  }
  if (value instanceof Uint8Array) {
    return `Uint8Array(${value.length}) [ ${[...value.subarray(0, 20)].join(', ')}${value.length > 20 ? ', ...' : ''} ]`
  }
  if (seen.has(value)) return '[Circular]'
  if (depth > 3) return Array.isArray(value) ? '[Array]' : '[Object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (value.length === 0) return '[]'
      const items = value
        .slice(0, 100)
        .map((item) => inspectValue(item, depth + 1, seen))
      return `[ ${items.join(', ')}${value.length > 100 ? ', ...' : ''} ]`
    }
    if (value instanceof Map) {
      const items = [...value.entries()].map(
        ([k, v]) =>
          `${inspectValue(k, depth + 1, seen)} => ${inspectValue(v, depth + 1, seen)}`
      )
      return `Map(${value.size}) { ${items.join(', ')} }`
    }
    if (value instanceof Set) {
      const items = [...value.values()].map((v) =>
        inspectValue(v, depth + 1, seen)
      )
      return `Set(${value.size}) { ${items.join(', ')} }`
    }
    const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null
    const ctorName =
      proto != null && proto !== Object.prototype ? proto.constructor?.name : null
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([k, v]) =>
        `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : inspectValue(k)}: ${inspectValue(v, depth + 1, seen)}`
    )
    const body = entries.length === 0 ? '{}' : `{ ${entries.join(', ')} }`
    return ctorName != null && ctorName !== 'Object' ? `${ctorName} ${body}` : body
  } finally {
    seen.delete(value)
  }
}

function formatArgs(args: unknown[]): string {
  if (args.length === 0) return ''
  const [first, ...rest] = args
  if (typeof first !== 'string') {
    return args.map((a) => (typeof a === 'string' ? a : inspectValue(a))).join(' ')
  }
  let i = 0
  const out = first.replace(/%[%sdifjoO]/g, (spec) => {
    if (spec === '%%') return '%'
    if (i >= rest.length) return spec
    const value = rest[i++]
    switch (spec) {
      case '%s':
        return typeof value === 'object' && value !== null
          ? inspectValue(value)
          : String(value)
      case '%d':
        return String(Number(value))
      case '%i':
        return String(parseInt(String(value), 10))
      case '%f':
        return String(parseFloat(String(value)))
      case '%j':
        try {
          return JSON.stringify(value) ?? 'undefined'
        } catch {
          return '[Circular]'
        }
      default:
        return inspectValue(value)
    }
  })
  const extra = rest
    .slice(i)
    .map((a) => (typeof a === 'string' ? a : inspectValue(a)))
  return extra.length > 0 ? `${out} ${extra.join(' ')}` : out
}

// --- stream（node-stream-shimへ統一） ---

type AnyFn = (...args: any[]) => void

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShimReadable = any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ShimWritable = any

const ReadableCtor = streamShim.Readable as unknown as new (
  options?: Record<string, unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => any
const WritableCtor = streamShim.Writable as unknown as new (
  options?: Record<string, unknown>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => any

// --- 実行コンテキスト ---

interface RunContext {
  id: number
  cwd: string
  /** 収集ルート（filesツリーの根）。書き込み時同期・回収の基準 */
  root: string
  env: Record<string, string>
  stdin: StdinSource | null
  stdinSab?: SharedArrayBuffer
  stdinIsTty: boolean
  reporter: WriteSyncReporter
  /** SAB遅延FS（コピー範囲外アクセス）。SAB不可時はnull */
  lazy: NodeLazyFs | null
  vol: Volume
  fs: ReturnType<typeof memfs>['fs']
  exitCode: number
  /** イベントループを生かす要素（タイマー・readline・stdin購読）の数 */
  keepAlive: number
  /** 進行中の非同期操作（fsコールバック・fetch・fsストリーム）の数 */
  pendingOps: number
  processObj: Record<string, unknown> & EventEmitter
  stdout: ShimWritable & { isTTY: boolean; fd: number }
  stderr: ShimWritable & { isTTY: boolean; fd: number }
  stdinStream: ShimReadable & { isTTY: boolean; fd: number }
  consoleObj: Record<string, (...args: unknown[]) => void>
  moduleCache: Map<string, { exports: unknown }>
  esmCache: Map<string, EsmRecord>
  blobCache: Map<string, string>
  esmRegistry: Map<string, unknown>
  esmTokenSeq: number
  mainModule: { exports: unknown } | null
  startedAt: number
  httpModules: ReturnType<typeof makeHttpModules> | null
  childProcess: ReturnType<typeof makeChildProcessModule> | null
  hostSeq: number
  hostPending: Map<
    number,
    { resolve: (value: unknown) => void; reject: (e: Error) => void }
  >
  ipcEnabled: boolean
  ipcConnected: boolean
  threadId: number
  workerData: unknown
  parentPortRaw: MessagePort | null
  environmentData: Map<string, unknown>
  workerThreads: Record<string, unknown> | null
  /** 入れ子Workerへのホスト返信振り分け（runId -> postMessage） */
  childWorkerPosts: Map<
    number,
    (message: unknown, transfer?: Transferable[]) => void
  >
  locale?: 'ja' | 'en'
}

let ctx: RunContext | null = null

function emitStdout(data: Uint8Array): void {
  if (ctx == null) return
  post({ type: 'stdout', id: ctx.id, data: new Uint8Array(data) })
}

function emitStderr(data: Uint8Array): void {
  if (ctx == null) return
  post({ type: 'stderr', id: ctx.id, data: new Uint8Array(data) })
}

function makeOutputStream(
  emit: (data: Uint8Array) => void,
  isTTY: boolean,
  fd: number
): ShimWritable & { isTTY: boolean; fd: number } {
  const stream = new WritableCtor({
    write(
      chunk: unknown,
      _encoding: unknown,
      cb: (err?: Error) => void
    ): void {
      const bytes =
        typeof chunk === 'string'
          ? encoder.encode(chunk)
          : chunk instanceof Uint8Array
            ? chunk
            : encoder.encode(String(chunk))
      emit(bytes)
      cb()
    }
  }) as ShimWritable & { isTTY: boolean; fd: number }
  stream.isTTY = isTTY
  stream.fd = fd
  return stream
}

/**
 * stdinストリーム。SABチャネルをAtomics.waitAsyncで非同期に汲み上げ、
 * 'data'イベントとして流す（Workerスレッドを塞がない）。
 * SABが無い場合は確定済みバイト列（パイプ入力）を流してEOFにする。
 */
function makeStdinStream(
  sab: SharedArrayBuffer | undefined,
  buffered: BufferedStdin | null,
  isTTY: boolean
): ShimReadable & { isTTY: boolean; fd: number } {
  const stream = new ReadableCtor({
    read(): void {
      startPump()
    }
  }) as ShimReadable & {
    isTTY: boolean
    fd: number
  }
  stream.isTTY = isTTY
  stream.fd = 0
  let pumping = false
  let counted = false
  let stopped = false
  // EOF到達後に再開するとSABを先頭から読み直して二重配送になるため、
  // ポンプは一度きりにする（購読時点でデータ＋EOFが揃っている場合に
  // resume内のstartPumpが同期完了し、on側のstartPumpが再起動していた）
  let finished = false
  const releaseKeepAlive = () => {
    if (counted && ctx != null) ctx.keepAlive--
    counted = false
  }
  ;(stream as unknown as Record<string, unknown>).__releaseKeepAlive = () => {
    stopped = true
    releaseKeepAlive()
  }
  function startPump(): void {
    if (pumping || stopped || finished) return
    pumping = true
    if (!counted && ctx != null) {
      counted = true
      ctx.keepAlive++
    }
    void (async () => {
      try {
        if (sab != null) {
          const header = new Int32Array(sab, 0, 4)
          const data = new Uint8Array(sab, 16, 64 * 1024)
          let readPos = 0
          for (;;) {
            if (stopped) break
            const writePos = Atomics.load(header, 0)
            const available = writePos - readPos
            if (available > 0) {
              const n = Math.min(available, 64 * 1024)
              const out = new Uint8Array(n)
              for (let i = 0; i < n; i++) {
                out[i] = data[(readPos + i) % (64 * 1024)]
              }
              readPos += n
              Atomics.store(header, 3, readPos)
              Atomics.notify(header, 3)
              stream.push(Buffer.from(out))
              continue
            }
            if (Atomics.load(header, 1) === 1) break
            const waitAsync = (
              Atomics as {
                waitAsync?: (
                  array: Int32Array,
                  index: number,
                  value: number
                ) => { async: boolean; value: Promise<string> | string }
              }
            ).waitAsync
            if (waitAsync != null) {
              const result = waitAsync.call(Atomics, header, 0, writePos)
              if (result.async) await result.value
            } else {
              await new Promise((r) => setTimeout(r, 10))
            }
          }
        } else if (buffered != null) {
          for (;;) {
            const chunk = buffered.read(65536)
            if (chunk.length === 0) break
            stream.push(Buffer.from(chunk))
          }
        }
      } finally {
        pumping = false
        finished = true
        if (!stopped) stream.push(null)
        releaseKeepAlive()
      }
    })()
  }
  const originalResume = stream.resume.bind(stream)
  stream.resume = () => {
    startPump()
    return originalResume()
  }
  const originalOn = stream.on.bind(stream)
  stream.on = (event: string | symbol, listener: AnyFn) => {
    const result = originalOn(event, listener)
    if (event === 'data' || event === 'readable') startPump()
    return result
  }
  return stream
}

// --- fs（memfs）＋書き込み時同期フック ---

function relToRoot(absPath: string): string | null {
  if (ctx == null) return null
  const normalized = path.normalize(absPath)
  if (normalized === ctx.root) return ''
  if (normalized.startsWith(`${ctx.root}/`)) {
    const rel = normalized.slice(ctx.root.length + 1)
    // ホーム全体が収集ルートの場合、.local配下はシステムデータのため
    // 同期対象にしない
    if (ctx.root === '/home/user' && (rel === '.local' || rel.startsWith('.local/'))) {
      return null
    }
    return rel
  }
  return null
}

function toAbs(p: unknown): string {
  const s = String(p)
  return path.isAbsolute(s) ? path.normalize(s) : path.resolve(ctx!.cwd, s)
}

/**
 * memfsのfsへ書き込み系メソッドのフックを被せる。
 * 収集ルート配下の変更だけをWriteSyncReporterへ流す（範囲外は対象外）。
 */
function hookFs(fs: RunContext['fs']): void {
  const anyFs = fs as unknown as Record<string, unknown>
  // fsストリームはcloseまでプロセスを生かす（実Nodeのイベントループ相当）
  const trackStream = (stream: EventEmitter): void => {
    if (ctx == null) return
    ctx.pendingOps++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (ctx != null) ctx.pendingOps--
    }
    stream.on('close', release as AnyFn)
    stream.on('error', release as AnyFn)
  }
  const reporter = () => ctx!.reporter
  const readBack = (abs: string) => () => {
    try {
      return new Uint8Array(fs.readFileSync(abs) as Uint8Array)
    } catch {
      return null
    }
  }
  const notifyWrite = (p: unknown, flush = false) => {
    const abs = toAbs(p)
    const rel = relToRoot(abs)
    if (rel != null && rel !== '') reporter().write(rel, readBack(abs))
    else if (flush) ctx!.lazy?.writeBack(abs)
  }
  const notifyDelete = (p: unknown) => {
    const abs = toAbs(p)
    const rel = relToRoot(abs)
    if (rel != null && rel !== '') reporter().delete(rel)
    else ctx!.lazy?.unlink(abs)
  }
  const notifyRename = (from: unknown, to: unknown) => {
    const absTo = toAbs(to)
    const relFrom = relToRoot(toAbs(from))
    const relTo = relToRoot(absTo)
    if (relFrom != null && relTo != null && relTo !== '') {
      reporter().rename(relFrom, relTo, readBack(absTo))
    } else if (relTo != null && relTo !== '') {
      notifyWrite(to)
    } else if (relFrom != null && relFrom !== '') {
      notifyDelete(from)
    }
    if (relFrom == null || relTo == null) {
      ctx!.lazy?.rename(toAbs(from), absTo)
    }
  }

  // fd -> パス（writeSync/closeSyncの通知用）
  const fdPaths = new Map<number, string>()
  const wrapSync = (name: string, after: (...args: unknown[]) => void) => {
    const original = anyFs[name] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') return
    anyFs[name] = (...args: unknown[]) => {
      const result = original.apply(fs, args)
      after(...args)
      return result
    }
  }
  const wrapAsync = (name: string, after: (...args: unknown[]) => void) => {
    const original = anyFs[name] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') return
    anyFs[name] = (...args: unknown[]) => {
      const cb = args[args.length - 1]
      if (typeof cb === 'function') {
        args[args.length - 1] = (...cbArgs: unknown[]) => {
          if (cbArgs[0] == null) after(...args)
          ;(cb as (...a: unknown[]) => void)(...cbArgs)
        }
      }
      return original.apply(fs, args)
    }
  }

  for (const name of ['writeFileSync', 'appendFileSync', 'truncateSync']) {
    wrapSync(name, (p) => {
      notifyWrite(p)
      const rel = relToRoot(toAbs(p))
      if (rel != null) reporter().flushPath(rel)
    })
  }
  for (const name of ['writeFile', 'appendFile', 'truncate']) {
    wrapAsync(name, (p) => notifyWrite(p))
  }
  wrapSync('unlinkSync', (p) => notifyDelete(p))
  wrapAsync('unlink', (p) => notifyDelete(p))
  wrapSync('renameSync', (from, to) => notifyRename(from, to))
  wrapAsync('rename', (from, to) => notifyRename(from, to))
  wrapSync('rmSync', (p) => notifyDelete(p))
  wrapAsync('rm', (p) => notifyDelete(p))
  wrapSync('copyFileSync', (_src, dest) => notifyWrite(dest))
  wrapAsync('copyFile', (_src, dest) => notifyWrite(dest))
  wrapSync('cpSync', (_src, dest) => notifyWrite(dest))

  const originalOpenSync = anyFs.openSync as (
    p: unknown,
    flags?: unknown,
    mode?: unknown
  ) => number
  anyFs.openSync = (p: unknown, flags?: unknown, mode?: unknown) => {
    const fd = originalOpenSync.call(fs, p, flags, mode)
    fdPaths.set(fd, toAbs(p))
    if (typeof flags === 'string' && /[wa+]/.test(flags)) notifyWrite(p)
    return fd
  }
  const originalOpen = anyFs.open as (...args: unknown[]) => void
  anyFs.open = (...args: unknown[]) => {
    const cb = args[args.length - 1] as (err: unknown, fd?: number) => void
    args[args.length - 1] = (err: unknown, fd?: number) => {
      if (err == null && fd != null) {
        fdPaths.set(fd, toAbs(args[0]))
        if (typeof args[1] === 'string' && /[wa+]/.test(args[1])) {
          notifyWrite(args[0])
        }
      }
      cb(err, fd)
    }
    originalOpen.apply(fs, args)
  }
  for (const name of ['writeSync', 'ftruncateSync']) {
    wrapSync(name, (fd) => {
      const abs = fdPaths.get(fd as number)
      if (abs != null) notifyWrite(abs)
    })
  }
  wrapSync('closeSync', (fd) => {
    const abs = fdPaths.get(fd as number)
    if (abs != null) {
      notifyWrite(abs)
      const rel = relToRoot(abs)
      if (rel != null) reporter().flushPath(rel)
      fdPaths.delete(fd as number)
    }
  })
  wrapAsync('close', (fd) => {
    const abs = fdPaths.get(fd as number)
    if (abs != null) {
      notifyWrite(abs)
      fdPaths.delete(fd as number)
    }
  })

  const originalCreateWriteStream = anyFs.createWriteStream as (
    p: unknown,
    opts?: unknown
  ) => EventEmitter
  anyFs.createWriteStream = (p: unknown, opts?: unknown) => {
    if (typeof p === 'string') ctx!.lazy?.ensureParent(toAbs(p))
    const stream = originalCreateWriteStream.call(fs, p, opts)
    trackStream(stream)
    stream.on('close', (() => {
      notifyWrite(p, true)
      const rel = relToRoot(toAbs(p))
      if (rel != null) reporter().flushPath(rel)
    }) as AnyFn)
    return stream
  }
  const originalCreateReadStream = anyFs.createReadStream as (
    p: unknown,
    opts?: unknown
  ) => EventEmitter
  if (typeof originalCreateReadStream === 'function') {
    anyFs.createReadStream = (p: unknown, opts?: unknown) => {
      if (typeof p === 'string') ctx!.lazy?.ensure(toAbs(p))
      const stream = originalCreateReadStream.call(fs, p, opts)
      trackStream(stream)
      return stream
    }
  }


  // --- SAB遅延FS: コピー範囲外アクセスの取り込み ---
  const lazy = () => ctx!.lazy
  const ensurePath = (p: unknown, listing = false): void => {
    const l = lazy()
    if (l == null || typeof p !== 'string') return
    const abs = toAbs(p)
    if (!l.isLazyPath(abs)) return
    if (listing) l.ensureListing(abs)
    else l.ensure(abs)
  }
  const wrapEnsureSync = (name: string, listing = false) => {
    const original = anyFs[name] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') return
    anyFs[name] = (...args: unknown[]) => {
      ensurePath(args[0], listing)
      return original.apply(fs, args)
    }
  }
  for (const name of [
    'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'accessSync',
    'openSync', 'realpathSync'
  ]) {
    // openSyncは既に上で包まれているため、ここで包むと取り込みが先に走る
    wrapEnsureSync(name)
  }
  wrapEnsureSync('readdirSync', true)
  const wrapEnsureAsync = (name: string, listing = false) => {
    const original = anyFs[name] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') return
    anyFs[name] = (...args: unknown[]) => {
      ensurePath(args[0], listing)
      return original.apply(fs, args)
    }
  }
  for (const name of ['readFile', 'stat', 'lstat', 'access', 'open', 'exists']) {
    wrapEnsureAsync(name)
  }
  wrapEnsureAsync('readdir', true)
  // 書き込み系: 範囲外でも親ディレクトリを用意して書けるようにする
  const wrapEnsureParentSync = (name: string) => {
    const original = anyFs[name] as ((...args: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') return
    anyFs[name] = (...args: unknown[]) => {
      const l = lazy()
      if (l != null && typeof args[0] === 'string') {
        l.ensureParent(toAbs(args[0]))
      }
      return original.apply(fs, args)
    }
  }
  for (const name of ['writeFileSync', 'appendFileSync']) {
    wrapEnsureParentSync(name)
  }
  wrapSync('mkdirSync', (p) => {
    if (typeof p === 'string') lazy()?.mkdir(toAbs(p))
  })

  // fs.promises
  const promises = anyFs.promises as Record<string, unknown> | undefined
  if (promises != null) {
    const wrapPromise = (name: string, after: (...args: unknown[]) => void) => {
      const original = promises[name] as
        | ((...args: unknown[]) => Promise<unknown>)
        | undefined
      if (typeof original !== 'function') return
      promises[name] = async (...args: unknown[]) => {
        const result = await original.apply(promises, args)
        after(...args)
        return result
      }
    }
    wrapPromise('writeFile', (p) => notifyWrite(p))
    wrapPromise('appendFile', (p) => notifyWrite(p))
    wrapPromise('unlink', (p) => notifyDelete(p))
    wrapPromise('rename', (from, to) => notifyRename(from, to))
    wrapPromise('rm', (p) => notifyDelete(p))
    wrapPromise('copyFile', (_src, dest) => notifyWrite(dest))
    wrapPromise('truncate', (p) => notifyWrite(p))
  }
}

/** fs非同期操作のpending追跡（hookFsから呼ばれる） */
function trackFsPending(fs: RunContext['fs']): void {
  const anyFs = fs as unknown as Record<string, unknown>
  // クラス（Stats / ReadStream / FileHandle等）を包むとinstanceofが
  // 壊れるため、非同期メソッド名の許可リストだけを包む
  const asyncNames = new Set([
    'access', 'appendFile', 'chmod', 'chown', 'close', 'copyFile', 'cp',
    'exists', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync',
    'ftruncate', 'futimes', 'lchmod', 'lchown', 'link', 'lstat', 'mkdir',
    'mkdtemp', 'open', 'opendir', 'read', 'readFile', 'readdir',
    'readlink', 'readv', 'realpath', 'rename', 'rm', 'rmdir', 'stat',
    'statfs', 'symlink', 'truncate', 'unlink', 'utimes', 'write',
    'writeFile', 'writev', 'glob'
  ])
  for (const name of Object.keys(anyFs)) {
    if (!asyncNames.has(name)) continue
    const original = anyFs[name]
    if (typeof original !== 'function') continue
    anyFs[name] = (...args: unknown[]) => {
      const cb = args[args.length - 1]
      if (typeof cb !== 'function') {
        return (original as (...a: unknown[]) => unknown).apply(fs, args)
      }
      if (ctx != null) ctx.pendingOps++
      args[args.length - 1] = (...cbArgs: unknown[]) => {
        if (ctx != null) ctx.pendingOps--
        ;(cb as (...a: unknown[]) => void)(...cbArgs)
      }
      return (original as (...a: unknown[]) => unknown).apply(fs, args)
    }
  }
  const promises = anyFs.promises as Record<string, unknown> | undefined
  if (promises != null) {
    for (const name of Object.keys(promises)) {
      if (!asyncNames.has(name)) continue
      const original = promises[name]
      if (typeof original !== 'function') continue
      promises[name] = (...args: unknown[]) => {
        const result = (
          original as (...a: unknown[]) => unknown
        ).apply(promises, args)
        if (result instanceof Promise && ctx != null) {
          ctx.pendingOps++
          void result.then(
            () => {
              if (ctx != null) ctx.pendingOps--
            },
            () => {
              if (ctx != null) ctx.pendingOps--
            }
          )
        }
        return result
      }
    }
  }
}

/** スナップショットをmemfsへ投入する。 */
function populateFs(files: FileTree): void {
  const { vol, cwd, root } = ctx!
  vol.mkdirSync(root, { recursive: true })
  vol.mkdirSync(cwd, { recursive: true })
  vol.mkdirSync('/tmp', { recursive: true })
  vol.mkdirSync('/home/user', { recursive: true })
  for (const [rel, data] of Object.entries(files)) {
    const abs = `${root}/${rel}`
    vol.mkdirSync(path.dirname(abs), { recursive: true })
    vol.writeFileSync(abs, data)
  }
}

/** 終了時に収集ルート配下全体を回収する（書き戻しの保険）。 */
function collectFs(): FileTree {
  const { vol, root } = ctx!
  const out: FileTree = {}
  const walk = (dir: string, prefix: string) => {
    let entries: string[]
    try {
      entries = vol.readdirSync(dir) as string[]
    } catch {
      return
    }
    for (const name of entries) {
      // ホーム全体が収集ルートの場合、.local配下は回収しない
      if (root === '/home/user' && prefix === '' && name === '.local') continue
      const abs = `${dir}/${name}`
      const rel = prefix === '' ? name : `${prefix}/${name}`
      if (ctx!.lazy?.fetched.has(abs)) continue
      const stat = vol.lstatSync(abs)
      if (stat.isDirectory()) walk(abs, rel)
      else if (stat.isFile()) {
        out[rel] = new Uint8Array(vol.readFileSync(abs) as Uint8Array)
      }
    }
  }
  walk(root, '')
  return out
}

// --- process / console / timers ---

const originalSetTimeout = globalThis.setTimeout.bind(globalThis)
const originalClearTimeout = globalThis.clearTimeout.bind(globalThis)
const originalSetInterval = globalThis.setInterval.bind(globalThis)
const originalClearInterval = globalThis.clearInterval.bind(globalThis)

function installTimers(): void {
  const g = globalThis as unknown as Record<string, unknown>
  const active = new Set<unknown>()
  g.setTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ctx != null) ctx.keepAlive++
    const id = originalSetTimeout(() => {
      active.delete(id)
      if (ctx != null) ctx.keepAlive--
      cb(...args)
    }, ms)
    active.add(id)
    // NodeのTimeoutオブジェクト相当（unref/refを生やす）
    const timer = id as unknown as Record<string, unknown>
    if (typeof timer === 'object' && timer !== null) {
      timer.unref = () => timer
      timer.ref = () => timer
      timer.hasRef = () => true
      timer.refresh = () => timer
    }
    return id
  }
  g.clearTimeout = (id: unknown) => {
    if (active.delete(id) && ctx != null) ctx.keepAlive--
    originalClearTimeout(id as ReturnType<typeof setTimeout>)
  }
  g.setInterval = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ctx != null) ctx.keepAlive++
    const id = originalSetInterval(() => cb(...args), ms)
    active.add(id)
    return id
  }
  g.clearInterval = (id: unknown) => {
    if (active.delete(id) && ctx != null) ctx.keepAlive--
    originalClearInterval(id as ReturnType<typeof setInterval>)
  }
  g.setImmediate = (cb: (...args: unknown[]) => void, ...args: unknown[]) => {
    if (ctx != null) ctx.keepAlive++
    const id = originalSetTimeout(() => {
      active.delete(id)
      if (ctx != null) ctx.keepAlive--
      cb(...args)
    }, 0)
    active.add(id)
    return id
  }
  g.clearImmediate = g.clearTimeout
}

function makeConsole(): RunContext['consoleObj'] {
  const timers = new Map<string, number>()
  const counters = new Map<string, number>()
  let indent = ''
  const writeOut = (text: string) => emitStdout(encoder.encode(`${text}\n`))
  const writeErr = (text: string) => emitStderr(encoder.encode(`${text}\n`))
  return {
    log: (...args) => writeOut(indent + formatArgs(args)),
    info: (...args) => writeOut(indent + formatArgs(args)),
    debug: (...args) => writeOut(indent + formatArgs(args)),
    warn: (...args) => writeErr(indent + formatArgs(args)),
    error: (...args) => writeErr(indent + formatArgs(args)),
    dir: (value) => writeOut(indent + inspectValue(value)),
    trace: (...args) => {
      writeErr(`Trace: ${formatArgs(args)}`)
      writeErr(new Error().stack ?? '')
    },
    assert: (condition, ...args) => {
      if (!condition) {
        writeErr(`Assertion failed${args.length > 0 ? `: ${formatArgs(args)}` : ''}`)
      }
    },
    time: (label = 'default') => {
      timers.set(String(label), performance.now())
    },
    timeEnd: (label = 'default') => {
      const start = timers.get(String(label))
      if (start != null) {
        writeOut(`${String(label)}: ${(performance.now() - start).toFixed(3)}ms`)
        timers.delete(String(label))
      }
    },
    timeLog: (label = 'default', ...args) => {
      const start = timers.get(String(label))
      if (start != null) {
        writeOut(
          `${String(label)}: ${(performance.now() - start).toFixed(3)}ms ${formatArgs(args)}`
        )
      }
    },
    count: (label = 'default') => {
      const next = (counters.get(String(label)) ?? 0) + 1
      counters.set(String(label), next)
      writeOut(`${String(label)}: ${next}`)
    },
    countReset: (label = 'default') => {
      counters.delete(String(label))
    },
    group: (...args) => {
      if (args.length > 0) writeOut(indent + formatArgs(args))
      indent += '  '
    },
    groupCollapsed: (...args) => {
      if (args.length > 0) writeOut(indent + formatArgs(args))
      indent += '  '
    },
    groupEnd: () => {
      indent = indent.slice(0, -2)
    },
    clear: () => emitStdout(encoder.encode('\x1b[2J\x1b[H')),
    table: (value) => writeOut(indent + inspectValue(value))
  }
}

function makeProcess(argv: string[]): RunContext['processObj'] {
  const proc = new EventEmitter() as RunContext['processObj']
  const c = ctx!
  Object.assign(proc, {
    argv,
    argv0: 'node',
    execPath: '/usr/local/bin/node',
    execArgv: [],
    env: { ...c.env },
    version: 'v22.0.0',
    versions: { node: '22.0.0', v8: '12.0.0', modules: '127' },
    platform: 'linux',
    arch: 'x64',
    pid: 1,
    ppid: 0,
    title: 'node',
    stdin: c.stdinStream,
    stdout: c.stdout,
    stderr: c.stderr,
    cwd: () => c.cwd,
    chdir: (dir: string) => {
      const abs = toAbs(dir)
      const stat = c.vol.statSync(abs)
      if (!stat.isDirectory()) {
        throw new Error(`ENOTDIR: not a directory, chdir '${dir}'`)
      }
      c.cwd = abs
    },
    exit: (code?: number) => {
      throw new ProcessExit(code ?? c.exitCode)
    },
    nextTick: (cb: (...args: unknown[]) => void, ...args: unknown[]) => {
      queueMicrotask(() => cb(...args))
    },
    hrtime: Object.assign(
      (start?: [number, number]) => {
        const now = performance.now() / 1000
        const sec = Math.floor(now)
        const nsec = Math.floor((now - sec) * 1e9)
        if (start == null) return [sec, nsec]
        let dSec = sec - start[0]
        let dNsec = nsec - start[1]
        if (dNsec < 0) {
          dSec--
          dNsec += 1e9
        }
        return [dSec, dNsec]
      },
      { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }
    ),
    uptime: () => (Date.now() - c.startedAt) / 1000,
    memoryUsage: () => ({
      rss: 0,
      heapTotal: 0,
      heapUsed: 0,
      external: 0,
      arrayBuffers: 0
    }),
    cpuUsage: () => ({ user: 0, system: 0 }),
    kill: () => {
      throw unsupported('process.kill')
    },
    abort: () => {
      throw new ProcessExit(134)
    },
    emitWarning: (warning: unknown) => {
      emitStderr(encoder.encode(`(node) Warning: ${String(warning)}\n`))
    },
    on: proc.on.bind(proc),
    once: proc.once.bind(proc),
    off: proc.off.bind(proc),
    removeListener: proc.removeListener.bind(proc),
    emit: proc.emit.bind(proc)
  })
  Object.defineProperty(proc, 'exitCode', {
    get: () => c.exitCode,
    set: (value: number) => {
      c.exitCode = value
    }
  })
  return proc
}

// --- 標準モジュール ---

function makeUtil(): Record<string, unknown> {
  return {
    format: (...args: unknown[]) => formatArgs(args),
    inspect: (value: unknown) => inspectValue(value),
    promisify: (fn: (...args: unknown[]) => void) =>
      (...args: unknown[]) =>
        new Promise((resolve, reject) => {
          fn(...args, (err: unknown, ...values: unknown[]) => {
            if (err != null) reject(err as Error)
            else resolve(values.length <= 1 ? values[0] : values)
          })
        }),
    callbackify: (fn: (...args: unknown[]) => Promise<unknown>) =>
      (...args: unknown[]) => {
        const cb = args.pop() as (err: unknown, value?: unknown) => void
        fn(...args).then(
          (value) => cb(null, value),
          (err) => cb(err)
        )
      },
    inherits: (ctor: { prototype: object }, superCtor: { prototype: object }) => {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
      ;(ctor as unknown as Record<string, unknown>).super_ = superCtor
    },
    deprecate: (fn: unknown) => fn,
    debuglog: () => () => {},
    isDeepStrictEqual: (a: unknown, b: unknown) =>
      JSON.stringify(a) === JSON.stringify(b),
    types: {
      isDate: (v: unknown) => v instanceof Date,
      isRegExp: (v: unknown) => v instanceof RegExp,
      isPromise: (v: unknown) => v instanceof Promise,
      isNativeError: (v: unknown) => v instanceof Error,
      isArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
      isTypedArray: (v: unknown) => ArrayBuffer.isView(v),
      isMap: (v: unknown) => v instanceof Map,
      isSet: (v: unknown) => v instanceof Set
    },
    TextEncoder,
    TextDecoder,
    parseArgs: () => {
      throw unsupported('util.parseArgs')
    }
  }
}

function makeAssert(): Record<string, unknown> & ((...args: unknown[]) => void) {
  const fail = (message?: unknown): never => {
    throw new Error(
      typeof message === 'string' ? message : 'Assertion failed'
    )
  }
  const assert = ((value: unknown, message?: unknown) => {
    if (!value) fail(message)
  }) as Record<string, unknown> & ((...args: unknown[]) => void)
  assert.ok = assert
  assert.equal = (a: unknown, b: unknown, message?: unknown) => {
    if (a != b) fail(message ?? `${inspectValue(a)} != ${inspectValue(b)}`)
  }
  assert.strictEqual = (a: unknown, b: unknown, message?: unknown) => {
    if (!Object.is(a, b)) {
      fail(message ?? `${inspectValue(a)} !== ${inspectValue(b)}`)
    }
  }
  assert.notStrictEqual = (a: unknown, b: unknown, message?: unknown) => {
    if (Object.is(a, b)) fail(message)
  }
  assert.deepEqual = (a: unknown, b: unknown, message?: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) fail(message)
  }
  assert.deepStrictEqual = assert.deepEqual
  assert.throws = (fn: () => void, _expected?: unknown, message?: unknown) => {
    try {
      fn()
    } catch {
      return
    }
    fail(message ?? 'Missing expected exception')
  }
  assert.doesNotThrow = (fn: () => void) => fn()
  assert.rejects = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch {
      return
    }
    fail('Missing expected rejection')
  }
  assert.fail = fail
  assert.ifError = (err: unknown) => {
    if (err != null) throw err as Error
  }
  assert.match = (value: string, regexp: RegExp, message?: unknown) => {
    if (!regexp.test(value)) fail(message)
  }
  assert.doesNotMatch = (value: string, regexp: RegExp, message?: unknown) => {
    if (regexp.test(value)) fail(message)
  }
  assert.strict = assert
  return assert
}

function makeReadline(): Record<string, unknown> {
  class Interface extends EventEmitter {
    private buffer = ''
    private closed = false
    private questionCb: ((answer: string) => void) | null = null
    constructor(
      private options: {
        input?: ShimReadable & { isTTY?: boolean }
        output?: ShimWritable
        prompt?: string
        terminal?: boolean
      } = {}
    ) {
      super()
      const input = options.input ?? ctx!.stdinStream
      // stdin購読自体がkeepAliveを数えるため、二重に数えない
      if (input !== ctx!.stdinStream && ctx != null) ctx.keepAlive++
      input.on('data', ((chunk: unknown) => {
        this.buffer +=
          typeof chunk === 'string' ? chunk : decoder.decode(chunk as Uint8Array)
        let index: number
        while ((index = this.buffer.indexOf('\n')) >= 0) {
          const line = this.buffer.slice(0, index).replace(/\r$/, '')
          this.buffer = this.buffer.slice(index + 1)
          this.handleLine(line)
        }
      }) as AnyFn)
      input.on('end', (() => {
        if (this.buffer !== '') {
          const line = this.buffer.replace(/\r$/, '')
          this.buffer = ''
          this.handleLine(line)
        }
        this.close()
      }) as AnyFn)
    }
    private handleLine(line: string): void {
      if (this.questionCb != null) {
        const cb = this.questionCb
        this.questionCb = null
        cb(line)
      } else {
        this.emit('line', line)
      }
    }
    question(query: string, cb?: (answer: string) => void): Promise<string> | void {
      this.options.output?.write(query)
      if (cb != null) {
        this.questionCb = cb
        return
      }
      return new Promise((resolve) => {
        this.questionCb = resolve
      })
    }
    setPrompt(prompt: string): void {
      this.options.prompt = prompt
    }
    prompt(): void {
      this.options.output?.write(this.options.prompt ?? '> ')
    }
    write(data: string): void {
      this.options.output?.write(data)
    }
    pause(): this {
      return this
    }
    resume(): this {
      return this
    }
    close(): void {
      if (this.closed) return
      this.closed = true
      const input = this.options.input ?? ctx!.stdinStream
      if (input === ctx!.stdinStream) {
        const release = (input as unknown as Record<string, unknown>).__releaseKeepAlive as (() => void) | undefined
        release?.()
      } else if (ctx != null) {
        ctx.keepAlive--
      }
      this.emit('close')
    }
  }
  return {
    createInterface: (options: ConstructorParameters<typeof Interface>[0]) =>
      new Interface(options),
    Interface,
    clearLine: () => true,
    clearScreenDown: () => true,
    cursorTo: () => true,
    moveCursor: () => true,
    emitKeypressEvents: () => {}
  }
}

// --- ホスト委譲（child_process / http疑似サーバ） ---

function postHost(message: NodeHostMessage, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

function hostRequest(
  request:
    | { kind: 'http-listen'; serverId: string; port: number; host?: string }
    | { kind: 'http-close'; serverId: string }
): Promise<unknown> {
  const c = ctx!
  const seq = ++c.hostSeq
  return new Promise((resolve, reject) => {
    c.hostPending.set(seq, { resolve, reject })
    postHost({
      type: 'node-host-request',
      id: c.id,
      request: { ...request, seq }
    })
  })
}

/** node_modules/.bin/<command> をcwdから上へ探す。 */
function resolveBin(command: string, cwd: string): string | null {
  let dir = cwd
  for (;;) {
    const candidate = `${dir === '/' ? '' : dir}/node_modules/.bin/${command}`
    if (isFile(candidate)) return candidate
    if (dir === '/') return null
    dir = path.dirname(dir)
  }
}

function makeHttpAndChild(): void {
  const c = ctx!
  c.httpModules = makeHttpModules({
    Buffer,
    keepAlive: (delta) => {
      if (ctx != null) ctx.keepAlive += delta
    },
    listen: async (serverId, port, host) =>
      (await hostRequest({
        kind: 'http-listen',
        serverId,
        port,
        host
      })) as NodeHttpListenResult,
    closeServer: async (serverId) => {
      await hostRequest({ kind: 'http-close', serverId })
    },
    unsupported
  })
  c.childProcess = makeChildProcessModule({
    Buffer,
    keepAlive: (delta) => {
      if (ctx != null) ctx.keepAlive += delta
    },
    post: (message, transfer) => postHost(message, transfer),
    runId: () => ctx!.id,
    cwd: () => ctx!.cwd,
    env: () => ({ ...(ctx!.processObj.env as Record<string, string>) }),
    resolveBin,
    writeStdout: emitStdout,
    writeStderr: emitStderr,
    unsupported
  })
}

function applyChildFs(
  changes: import('../shell/tool-protocol').FileSyncChange[]
): void {
  const c = ctx!
  for (const change of changes) {
    if (change.kind === 'delete') {
      try {
        c.vol.unlinkSync(`${c.root}/${change.path}`)
      } catch {
        // 既に無い場合は無視
      }
      c.reporter.delete(change.path)
    } else if (change.kind === 'rename') {
      const abs = `${c.root}/${change.to}`
      if (change.data != null) {
        c.vol.mkdirSync(path.dirname(abs), { recursive: true })
        c.vol.writeFileSync(abs, change.data)
      }
      try {
        c.vol.unlinkSync(`${c.root}/${change.from}`)
      } catch {
        // 既に無い場合は無視
      }
      c.reporter.rename(change.from, change.to, () =>
        new Uint8Array(c.vol.readFileSync(abs) as Uint8Array)
      )
    } else {
      const abs = `${c.root}/${change.path}`
      c.vol.mkdirSync(path.dirname(abs), { recursive: true })
      c.vol.writeFileSync(abs, change.data)
      c.reporter.write(change.path, () =>
        new Uint8Array(c.vol.readFileSync(abs) as Uint8Array)
      )
    }
  }
}

function mergeChildFiles(
  snapshotHashes: Map<string, string>,
  files: FileTree
): void {
  const c = ctx!
  const finalHashes = hashFileTree(files)
  for (const [rel, data] of Object.entries(files)) {
    if (snapshotHashes.get(rel) === finalHashes.get(rel)) continue
    const abs = `${c.root}/${rel}`
    c.vol.mkdirSync(path.dirname(abs), { recursive: true })
    c.vol.writeFileSync(abs, data)
    c.reporter.write(rel, () =>
      new Uint8Array(c.vol.readFileSync(abs) as Uint8Array)
    )
  }
  // 子で削除されたファイル（スナップショットにあり最終に無い）は
  // fsync経由で反映済みのはずなので、ここでは触らない
  // （親の同時変更を消さないため）
}

function makeWorkerThreads(): void {
  const c = ctx!
  c.workerThreads = makeWorkerThreadsModule({
    Buffer,
    entryUrl: import.meta.url,
    keepAlive: (delta) => {
      if (ctx != null) ctx.keepAlive += delta
    },
    unsupported,
    snapshot: () => ({
      files: collectFs(),
      cwd: c.cwd,
      root: c.root,
      env: { ...(c.processObj.env as Record<string, string>) },
      locale: c.locale
    }),
    applyChildFs,
    mergeChildFiles,
    postHost: (message, transfer) => postHost(message, transfer),
    registerChild: (runId, postFn) => {
      c.childWorkerPosts.set(runId, postFn)
    },
    unregisterChild: (runId) => {
      c.childWorkerPosts.delete(runId)
    },
    writeStdout: emitStdout,
    writeStderr: emitStderr,
    threadId: c.threadId,
    workerData: c.workerData,
    parentPort: c.parentPortRaw,
    environmentData: c.environmentData
  })
}

const UNSUPPORTED_MODULES = new Set([
  'http2',
  'dgram',
  'cluster',
  'dns',
  'tls',
  'vm',
  'inspector',
  'perf_hooks',
  'v8',
  'async_hooks',
  'diagnostics_channel',
  'wasi'
])

function builtinModule(name: string): unknown {
  const c = ctx!
  switch (name) {
    case 'fs':
      return c.fs
    case 'fs/promises':
      return c.fs.promises
    case 'path':
      return path
    case 'events':
      return EventEmitter
    case 'buffer':
      return { Buffer, constants: { MAX_LENGTH: 2 ** 31 - 1 } }
    case 'process':
      return c.processObj
    case 'console':
      return c.consoleObj
    case 'util':
      return makeUtil()
    case 'assert':
    case 'assert/strict':
      return makeAssert()
    case 'stream':
      return streamShim
    case 'stream/promises':
      return streamShim.promises
    case 'url':
      return {
        URL,
        URLSearchParams,
        parse: (urlString: string) => {
          try {
            const u = new URL(urlString)
            return {
              protocol: u.protocol,
              hostname: u.hostname,
              port: u.port,
              pathname: u.pathname,
              search: u.search,
              hash: u.hash,
              href: u.href,
              query: u.search.replace(/^\?/, '')
            }
          } catch {
            return { pathname: urlString, href: urlString }
          }
        },
        format: (obj: { href?: string }) => obj.href ?? '',
        fileURLToPath: (url: string | URL) =>
          decodeURIComponent(new URL(url).pathname),
        pathToFileURL: (p: string) => new URL(`file://${p}`)
      }
    case 'querystring':
      return {
        parse: (qs: string) =>
          Object.fromEntries(new URLSearchParams(qs).entries()),
        stringify: (obj: Record<string, unknown>) =>
          new URLSearchParams(
            Object.entries(obj).map(([k, v]) => [k, String(v)])
          ).toString(),
        escape: encodeURIComponent,
        unescape: decodeURIComponent
      }
    case 'string_decoder':
      return {
        // iconv-lite等がStringDecoder.call(this, enc)と旧式に呼ぶため
        // ES classではなく関数コンストラクタにする
        StringDecoder: (() => {
          function StringDecoder(
            this: any,
            encoding = 'utf8'
          ): void {
            this.encoding = encoding
            const label =
              encoding === 'utf8' || encoding === 'utf-8'
                ? 'utf-8'
                : encoding === 'ucs2' || encoding === 'utf16le'
                  ? 'utf-16le'
                  : encoding === 'latin1' || encoding === 'binary'
                    ? 'iso-8859-1'
                    : encoding === 'ascii'
                      ? 'iso-8859-1'
                      : null
            this._decoder =
              label != null ? new TextDecoder(label) : null
          }
          StringDecoder.prototype.write = function (
            buf: Uint8Array
          ): string {
            if (this._decoder != null) {
              return this._decoder.decode(buf, { stream: true })
            }
            return Buffer.from(buf).toString(this.encoding)
          }
          StringDecoder.prototype.end = function (
            buf?: Uint8Array
          ): string {
            if (this._decoder != null) {
              return buf != null ? this._decoder.decode(buf) : ''
            }
            return buf != null
              ? Buffer.from(buf).toString(this.encoding)
              : ''
          }
          return StringDecoder
        })()
      }
    case 'os':
      return {
        platform: () => 'linux',
        arch: () => 'x64',
        type: () => 'Linux',
        release: () => '0.0.0',
        hostname: () => 'browser-ide',
        homedir: () => '/home/user',
        tmpdir: () => '/tmp',
        EOL: '\n',
        cpus: () =>
          Array.from({ length: navigator.hardwareConcurrency || 1 }, () => ({
            model: 'browser',
            speed: 0,
            times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
          })),
        totalmem: () => 0,
        freemem: () => 0,
        uptime: () => (Date.now() - c.startedAt) / 1000,
        userInfo: () => ({
          username: 'user',
          uid: 1000,
          gid: 1000,
          shell: '/bin/sh',
          homedir: '/home/user'
        }),
        networkInterfaces: () => ({}),
        constants: { signals: {}, errno: {} }
      }
    case 'tty':
      return {
        isatty: (fd: number) =>
          fd === 0 ? c.stdinIsTty : fd === 1 || fd === 2 ? c.stdinIsTty : false,
        ReadStream: streamShim.Readable,
        WriteStream: streamShim.Writable
      }
    case 'timers':
      return {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
        setInterval: globalThis.setInterval,
        clearInterval: globalThis.clearInterval,
        setImmediate: (globalThis as Record<string, unknown>).setImmediate,
        clearImmediate: (globalThis as Record<string, unknown>).clearImmediate
      }
    case 'timers/promises':
      return {
        setTimeout: (ms: number, value?: unknown) =>
          new Promise((resolve) =>
            globalThis.setTimeout(() => resolve(value), ms)
          ),
        setImmediate: (value?: unknown) =>
          new Promise((resolve) =>
            originalSetTimeout(() => resolve(value), 0)
          )
      }
    case 'readline':
      return makeReadline()
    case 'crypto':
      return makeCryptoModule(Buffer, unsupported)
    case 'http':
      return c.httpModules!.http
    case 'https':
      return c.httpModules!.https
    case 'net':
      return c.httpModules!.net
    case 'child_process':
      return c.childProcess!.module
    case 'worker_threads':
      return c.workerThreads!
    case 'zlib':
      return makeZlibModule(Buffer, unsupported)
    case 'module':
      return {
        createRequire: (from: string) =>
          makeRequire(
            from.startsWith('file://')
              ? path.dirname(decodeURIComponent(new URL(from).pathname))
              : path.dirname(from)
          ),
        builtinModules: [...BUILTIN_NAMES],
        Module: class {
          static builtinModules = [...BUILTIN_NAMES]
          static createRequire = (from: string) =>
            makeRequire(path.dirname(from))
        }
      }
    case 'constants':
      return (c.fs as unknown as Record<string, unknown>).constants ?? {}
    default:
      if (UNSUPPORTED_MODULES.has(name)) throw unsupported(name)
      return undefined
  }
}

const BUILTIN_NAMES = new Set([
  'fs',
  'fs/promises',
  'path',
  'events',
  'buffer',
  'process',
  'console',
  'util',
  'assert',
  'assert/strict',
  'stream',
  'stream/promises',
  'url',
  'querystring',
  'string_decoder',
  'os',
  'tty',
  'timers',
  'timers/promises',
  'readline',
  'crypto',
  'http',
  'https',
  'net',
  'child_process',
  'worker_threads',
  'zlib',
  'module',
  'constants',
  ...UNSUPPORTED_MODULES
])

// --- CommonJSモジュールローダ ---

function isFile(p: string): boolean {
  try {
    ctx!.lazy?.ensure(p)
    return ctx!.vol.statSync(p).isFile()
  } catch {
    return false
  }
}

function isDirectory(p: string): boolean {
    ctx!.lazy?.ensureListing(p)
  try {
    return ctx!.vol.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readJsonFile(p: string): Record<string, unknown> | null {
  try {
    ctx!.lazy?.ensure(p)
    return JSON.parse(
      decoder.decode(ctx!.vol.readFileSync(p) as Uint8Array)
    ) as Record<string, unknown>
  } catch {
    return null
  }
}

/** ファイルとして解決（拡張子補完・.node拒否）。 */
function loadAsFile(p: string, extraExts: string[] = []): string | null {
  if (isFile(p)) {
    if (p.endsWith('.node')) {
      throw new Error(
        t('worker.node.nativeAddon', { path: p })
      )
    }
    return p
  }
  for (const ext of [
    '.js',
    '.json',
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.jsx',
    ...extraExts
  ]) {
    if (isFile(p + ext)) return p + ext
  }
  // NodeNext形式: ./foo.js が ./foo.ts を指す場合
  const jsExt = /\.(?:js|mjs|cjs)$/.exec(p)
  if (jsExt != null) {
    const base = p.slice(0, -jsExt[0].length)
    for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.jsx']) {
      if (isFile(base + ext)) return base + ext
    }
  }
  if (isFile(`${p}.node`)) {
    throw new Error(
      t('worker.node.nativeAddon', { path: `${p}.node` })
    )
  }
  return null
}

/** package.jsonのexports解決（conditions: node/require/default、*パターン対応）。 */
function resolveExports(
  exportsField: unknown,
  subpath: string,
  conditions: string[] = ['node', 'require', 'default']
): string | null {
  const pick = (value: unknown): string | null => {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) {
      // exportsの配列形式（フォールバック列）: 先頭から解決できたものを使う
      for (const entry of value) {
        const picked = pick(entry)
        if (picked != null) return picked
      }
      return null
    }
    if (value != null && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      for (const condition of conditions) {
        if (condition in obj) {
          const picked = pick(obj[condition])
          if (picked != null) return picked
        }
      }
    }
    return null
  }
  if (typeof exportsField === 'string') {
    return subpath === '.' ? exportsField : null
  }
  if (exportsField == null || typeof exportsField !== 'object') return null
  const obj = exportsField as Record<string, unknown>
  const keys = Object.keys(obj)
  if (!keys.some((k) => k.startsWith('.'))) {
    // 条件オブジェクトそのもの（"."相当）
    return subpath === '.' ? pick(obj) : null
  }
  if (subpath in obj) return pick(obj[subpath])
  // "./features/*.js" のようなパターン
  for (const key of keys) {
    const star = key.indexOf('*')
    if (star < 0) continue
    const prefix = key.slice(0, star)
    const suffix = key.slice(star + 1)
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
      const matched = subpath.slice(prefix.length, subpath.length - suffix.length)
      const target = pick(obj[key])
      if (target != null) return target.replace('*', matched)
    }
  }
  return null
}

/** ディレクトリとして解決（package.json main/exports、index）。 */
function loadAsDirectory(
  dir: string,
  conditions: string[] = ['node', 'require', 'default']
): string | null {
  const pkg = readJsonFile(`${dir}/package.json`)
  if (pkg != null) {
    if (pkg.exports != null) {
      const target = resolveExports(pkg.exports, '.', conditions)
      if (target != null) {
        const resolved = loadAsFile(path.resolve(dir, target))
        if (resolved != null) return resolved
      }
    }
    if (typeof pkg.main === 'string') {
      const mainPath = path.resolve(dir, pkg.main)
      const resolved = loadAsFile(mainPath) ?? loadAsDirectory(mainPath, conditions)
      if (resolved != null) return resolved
    }
  }
  return loadAsFile(`${dir}/index`)
}

/** bare specifierをnode_modules探索で解決する。 */
function resolveBare(
  request: string,
  parentDir: string,
  conditions: string[] = ['node', 'require', 'default']
): string | null {
  const parts = request.split('/')
  const packageName = request.startsWith('@')
    ? parts.slice(0, 2).join('/')
    : parts[0]
  const subpathParts = parts.slice(packageName.split('/').length)
  const subpath = subpathParts.length === 0 ? '.' : `./${subpathParts.join('/')}`

  let dir = parentDir
  for (;;) {
    if (path.basename(dir) !== 'node_modules') {
      const candidate = `${dir === '/' ? '' : dir}/node_modules/${packageName}`
      if (isDirectory(candidate)) {
        const pkg = readJsonFile(`${candidate}/package.json`)
        if (pkg?.exports != null) {
          const target = resolveExports(pkg.exports, subpath, conditions)
          if (target != null) {
            const resolved = loadAsFile(path.resolve(candidate, target))
            if (resolved != null) return resolved
          }
          throw new Error(
            `Package subpath '${subpath}' is not defined by "exports" in ${candidate}/package.json`
          )
        }
        if (subpath === '.') {
          const resolved = loadAsDirectory(candidate, conditions)
          if (resolved != null) return resolved
        } else {
          const target = path.resolve(candidate, subpath)
          const resolved = loadAsFile(target) ?? loadAsDirectory(target, conditions)
          if (resolved != null) return resolved
        }
      }
    }
    if (dir === '/') return null
    dir = path.dirname(dir)
  }
}

function resolveRequest(
  request: string,
  parentDir: string,
  conditions: string[] = ['node', 'require', 'default']
): string {
  const bare = request.startsWith('node:') ? request.slice(5) : request
  if (BUILTIN_NAMES.has(bare)) return `builtin:${bare}`
  let resolved: string | null = null
  if (
    request.startsWith('./') ||
    request.startsWith('../') ||
    request === '.' ||
    request === '..' ||
    path.isAbsolute(request)
  ) {
    const target = path.resolve(parentDir, request)
    resolved =
      loadAsFile(target, conditions.includes('import') ? ['.mjs'] : []) ??
      loadAsDirectory(target, conditions)
  } else {
    resolved = resolveBare(request, parentDir, conditions)
  }
  if (resolved == null) {
    const e = new Error(
      `Cannot find module '${request}'\nRequire stack:\n- ${parentDir}`
    ) as Error & { code?: string }
    e.code = 'MODULE_NOT_FOUND'
    throw e
  }
  return resolved
}

interface ModuleRecord {
  exports: unknown
  filename: string
  loaded: boolean
}

function loadModule(filename: string): unknown {
  const c = ctx!
  if (filename.startsWith('builtin:')) {
    return builtinModule(filename.slice('builtin:'.length))
  }
  const cached = c.moduleCache.get(filename) as ModuleRecord | undefined
  if (cached != null) return cached.exports

  const record: ModuleRecord = { exports: {}, filename, loaded: false }
  // 循環参照のため実行前にキャッシュへ入れる
  c.moduleCache.set(filename, record)

  if (filename.endsWith('.json')) {
    record.exports = JSON.parse(
      decoder.decode(c.vol.readFileSync(filename) as Uint8Array)
    ) as unknown
    record.loaded = true
    return record.exports
  }
  if (moduleTypeOf(filename) === 'esm') {
    const e = new Error(
      `require() of ES Module ${filename} not supported. ` +
        t('worker.node.esmUseImport')
    ) as Error & { code?: string }
    e.code = 'ERR_REQUIRE_ESM'
    c.moduleCache.delete(filename)
    throw e
  }
  const rawSource = decoder
    .decode(c.vol.readFileSync(filename) as Uint8Array)
    .replace(/^#!.*\n/, '\n')
  let jsSource = rawSource
  if (isTypeScriptFile(filename)) {
    const transformed = cachedTransform(filename, rawSource, 'cjs')
    if (transformed == null) {
      c.moduleCache.delete(filename)
      throw new Error(t('worker.node.tsNotPreloaded', { path: filename }))
    }
    jsSource = transformed
  }
  const source = rewriteDynamicImport(jsSource, filename)
  const dirname = path.dirname(filename)
  const localRequire = makeRequire(dirname)
  const moduleObj = {
    exports: record.exports,
    filename,
    id: filename,
    path: dirname,
    loaded: false,
    children: [] as unknown[],
    paths: [] as string[]
  }
  const wrapper = new Function(
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
    `${source}\n//# sourceURL=${filename}`
  ) as (...args: unknown[]) => void
  try {
    wrapper.call(
      record.exports,
      record.exports,
      localRequire,
      moduleObj,
      filename,
      dirname
    )
  } catch (e) {
    c.moduleCache.delete(filename)
    throw e
  }
  record.exports = moduleObj.exports
  record.loaded = true
  moduleObj.loaded = true
  return record.exports
}

function makeRequire(parentDir: string): {
  (request: string): unknown
  resolve: (request: string) => string
  cache: Map<string, { exports: unknown }>
  main: { exports: unknown } | null
} {
  const req = ((request: string) =>
    loadModule(resolveRequest(request, parentDir))) as {
    (request: string): unknown
    resolve: (request: string) => string
    cache: Map<string, { exports: unknown }>
    main: { exports: unknown } | null
  }
  req.resolve = (request: string) => resolveRequest(request, parentDir)
  req.cache = ctx!.moduleCache
  req.main = ctx!.mainModule
  return req
}

// --- ESMローダ（acorn解析＋指定子書き換え＋Blob URL） ---
//
// 静的import/export-fromの指定子を、依存先のBlob URLへ書き換えて
// ネイティブimportで実行する。変換はacornのAST位置に基づく文字列置換
// のみで、export構文自体は残すためlive bindingが保たれる。
// - CJS/builtin/JSON依存: 相互運用Blob（default=module.exports、
//   named=キー列挙）を生成する
// - 循環参照: 作成中のモジュールへの参照はシムBlob（export名の
//   let束縛）へ向け、実モジュール読み込み後に値を流し込む。
//   循環先を評価中に読むとundefinedになる（TDZとは異なる近似）
// - 動的import()はglobalThis.__nodeDynamicImportへ書き換え、
//   CJS内でも相対・bare・node:指定子を解決できるようにする
// - import.metaはglobalThis.__nodeImportMeta(filename)へ書き換える

interface EsmRecord {
  filename: string
  source: string
  exportNames: Set<string>
  blobUrl: string | null
  shimUrl: string | null
  creating: boolean
  shimPopulated: boolean
}

type AstNode = Record<string, unknown> & {
  type: string
  start: number
  end: number
}

function walkAst(node: unknown, visit: (node: AstNode) => void): void {
  if (node == null || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  if (typeof record.type === 'string') visit(record as AstNode)
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit)
    } else if (value != null && typeof value === 'object') {
      walkAst(value, visit)
    }
  }
}

interface SourceEdit {
  start: number
  end: number
  text: string
}

function applyEdits(source: string, edits: SourceEdit[]): string {
  let out = source
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end)
  }
  return out
}

/** 動的import()の書き換え用editを集める（CJS/ESM共通）。 */
function dynamicImportEdits(
  ast: unknown,
  source: string,
  filename: string
): SourceEdit[] {
  const edits: SourceEdit[] = []
  walkAst(ast, (node) => {
    if (node.type !== 'ImportExpression') return
    const sourceNode = node.source as AstNode
    const specText = source.slice(sourceNode.start, sourceNode.end)
    edits.push({
      start: node.start,
      end: node.end,
      text: `globalThis.__nodeDynamicImport((${specText}), ${JSON.stringify(filename)})`
    })
  })
  return edits
}

/** CJSソースの動的import()だけを書き換える。解析失敗時は原文のまま。 */
function rewriteDynamicImport(source: string, filename: string): string {
  if (!source.includes('import')) return source
  try {
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: false
    })
    const edits = dynamicImportEdits(ast, source, filename)
    return edits.length > 0 ? applyEdits(source, edits) : source
  } catch {
    return source
  }
}

/** 最寄りのpackage.json（dirから上へ）。 */
function nearestPackageJson(
  dir: string
): { dir: string; pkg: Record<string, unknown> } | null {
  let current = dir
  for (;;) {
    const pkg = readJsonFile(`${current === '/' ? '' : current}/package.json`)
    if (pkg != null) return { dir: current, pkg }
    if (current === '/') return null
    current = path.dirname(current)
  }
}

function moduleTypeOf(filename: string): 'esm' | 'cjs' | 'json' {
  if (filename.endsWith('.mjs') || filename.endsWith('.mts')) return 'esm'
  if (filename.endsWith('.cjs') || filename.endsWith('.cts')) return 'cjs'
  if (filename.endsWith('.json')) return 'json'
  if (
    filename.endsWith('.js') ||
    filename.endsWith('.ts') ||
    filename.endsWith('.tsx') ||
    filename.endsWith('.jsx')
  ) {
    const nearest = nearestPackageJson(path.dirname(filename))
    return nearest?.pkg.type === 'module' ? 'esm' : 'cjs'
  }
  return 'cjs'
}

type ResolvedSpecifier =
  | { kind: 'builtin'; name: string }
  | { kind: 'file'; filename: string }

function resolveSpecifier(
  request: string,
  parentDir: string
): ResolvedSpecifier {
  const conditions = ['node', 'import', 'default']
  if (request.startsWith('file://')) {
    const filename = decodeURIComponent(new URL(request).pathname)
    const resolved =
      loadAsFile(filename, ['.mjs']) ?? loadAsDirectory(filename, conditions)
    if (resolved == null) throw moduleNotFound(request, parentDir)
    return { kind: 'file', filename: resolved }
  }
  if (request.startsWith('data:')) {
    throw new Error(t('worker.node.dataUrlUnsupported'))
  }
  const bare = request.startsWith('node:') ? request.slice(5) : request
  if (BUILTIN_NAMES.has(bare)) return { kind: 'builtin', name: bare }
  // package.json "imports"（#指定子）と自己参照
  if (request.startsWith('#')) {
    const nearest = nearestPackageJson(parentDir)
    const imports = nearest?.pkg.imports
    if (nearest != null && imports != null) {
      const target = resolveExports(
        { [request]: (imports as Record<string, unknown>)[request] },
        request,
        conditions
      )
      if (target != null) {
        const resolved = loadAsFile(path.resolve(nearest.dir, target), ['.mjs'])
        if (resolved != null) return { kind: 'file', filename: resolved }
      }
    }
    throw moduleNotFound(request, parentDir)
  }
  if (
    !request.startsWith('./') &&
    !request.startsWith('../') &&
    !path.isAbsolute(request)
  ) {
    const nearest = nearestPackageJson(parentDir)
    const parts = request.split('/')
    const packageName = request.startsWith('@')
      ? parts.slice(0, 2).join('/')
      : parts[0]
    if (
      nearest != null &&
      nearest.pkg.name === packageName &&
      nearest.pkg.exports != null
    ) {
      const subpath =
        parts.length === packageName.split('/').length
          ? '.'
          : `./${parts.slice(packageName.split('/').length).join('/')}`
      const target = resolveExports(nearest.pkg.exports, subpath, conditions)
      if (target != null) {
        const resolved = loadAsFile(path.resolve(nearest.dir, target), ['.mjs'])
        if (resolved != null) return { kind: 'file', filename: resolved }
      }
    }
  }
  const resolved = resolveRequest(request, parentDir, conditions)
  if (resolved.startsWith('builtin:')) {
    return { kind: 'builtin', name: resolved.slice('builtin:'.length) }
  }
  return { kind: 'file', filename: resolved }
}

function moduleNotFound(request: string, parentDir: string): Error {
  const e = new Error(
    `Cannot find module '${request}' imported from ${parentDir}`
  ) as Error & { code?: string }
  e.code = 'ERR_MODULE_NOT_FOUND'
  return e
}

const IDENT_RE = /^[A-Za-z_$][\w$]*$/

/** CJS/builtin/JSONの相互運用Blob URLを作る（キャッシュ付き）。 */
function interopBlobUrl(cacheKey: string, value: unknown): string {
  const c = ctx!
  const cached = c.blobCache.get(cacheKey)
  if (cached != null) return cached
  const token = `t${c.esmTokenSeq++}`
  c.esmRegistry.set(token, value)
  const keys =
    value != null && (typeof value === 'object' || typeof value === 'function')
      ? Object.keys(value as Record<string, unknown>).filter(
          (k) => IDENT_RE.test(k) && k !== 'default'
        )
      : []
  const lines = [
    `const __m = globalThis.__nodeEsmRegistry.get(${JSON.stringify(token)})`,
    'export default __m',
    ...keys.map((k) => `export const ${k} = __m[${JSON.stringify(k)}]`)
  ]
  const url = URL.createObjectURL(
    new Blob([lines.join('\n')], { type: 'text/javascript' })
  )
  c.blobCache.set(cacheKey, url)
  return url
}

function collectPatternNames(node: AstNode, out: Set<string>): void {
  switch (node.type) {
    case 'Identifier':
      out.add(node.name as string)
      break
    case 'ObjectPattern':
      for (const prop of node.properties as AstNode[]) {
        collectPatternNames(
          (prop.type === 'RestElement' ? prop.argument : prop.value) as AstNode,
          out
        )
      }
      break
    case 'ArrayPattern':
      for (const el of node.elements as (AstNode | null)[]) {
        if (el != null) collectPatternNames(el, out)
      }
      break
    case 'RestElement':
      collectPatternNames(node.argument as AstNode, out)
      break
    case 'AssignmentPattern':
      collectPatternNames(node.left as AstNode, out)
      break
  }
}

function parseEsm(source: string, filename: string): AstNode {
  try {
    return acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowHashBang: true
    }) as unknown as AstNode
  } catch (e) {
    throw new Error(
      `${filename}: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

function collectExportNames(
  ast: AstNode,
  filename: string,
  visited: Set<string>
): Set<string> {
  const names = new Set<string>()
  for (const node of ast.body as AstNode[]) {
    if (node.type === 'ExportDefaultDeclaration') {
      names.add('default')
    } else if (node.type === 'ExportNamedDeclaration') {
      const declaration = node.declaration as AstNode | null
      if (declaration != null) {
        if (declaration.type === 'VariableDeclaration') {
          for (const decl of declaration.declarations as AstNode[]) {
            collectPatternNames(decl.id as AstNode, names)
          }
        } else if (declaration.id != null) {
          names.add((declaration.id as AstNode).name as string)
        }
      }
      for (const spec of node.specifiers as AstNode[]) {
        const exported = spec.exported as AstNode
        names.add(
          exported.type === 'Identifier'
            ? (exported.name as string)
            : String(exported.value)
        )
      }
    } else if (node.type === 'ExportAllDeclaration') {
      const exported = node.exported as AstNode | null
      if (exported != null) {
        names.add(exported.name as string)
      } else {
        // export * from '...' は依存先の名前を辿る（default除く）
        const spec = (node.source as AstNode).value as string
        try {
          const resolved = resolveSpecifier(spec, path.dirname(filename))
          if (resolved.kind === 'file' && !visited.has(resolved.filename)) {
            visited.add(resolved.filename)
            if (moduleTypeOf(resolved.filename) === 'esm') {
              const depSource = decoder.decode(
                ctx!.vol.readFileSync(resolved.filename) as Uint8Array
              )
              const depNames = collectExportNames(
                parseEsm(depSource, resolved.filename),
                resolved.filename,
                visited
              )
              for (const name of depNames) {
                if (name !== 'default') names.add(name)
              }
            }
          }
        } catch {
          // 解決できない場合は本体の読み込み時にエラーになる
        }
      }
    }
  }
  return names
}

function shimBlobUrl(record: EsmRecord): string {
  if (record.shimUrl != null) return record.shimUrl
  const names = [...record.exportNames].filter((n) => IDENT_RE.test(n))
  const lines: string[] = []
  const bindings = names.map((name, i) => {
    lines.push(`let __v${i}`)
    return `__v${i} as ${name}`
  })
  if (bindings.length > 0) lines.push(`export { ${bindings.join(', ')} }`)
  lines.push(
    `export function __nodeSet(ns) { ${names
      .map((name, i) => `__v${i} = ns[${JSON.stringify(name)}]`)
      .join('; ')} }`
  )
  record.shimUrl = URL.createObjectURL(
    new Blob([lines.join('\n')], { type: 'text/javascript' })
  )
  return record.shimUrl
}

/** 依存指定子をBlob URLへ解決する（ESMは再帰的にBlob化）。 */
function dependencyBlobUrl(spec: string, parentDir: string): string {
  const resolved = resolveSpecifier(spec, parentDir)
  if (resolved.kind === 'builtin') {
    return interopBlobUrl(`builtin:${resolved.name}`, builtinModule(resolved.name))
  }
  const type = moduleTypeOf(resolved.filename)
  if (type === 'esm') return createEsmBlob(resolved.filename)
  if (type === 'json') {
    const data = JSON.parse(
      decoder.decode(ctx!.vol.readFileSync(resolved.filename) as Uint8Array)
    ) as unknown
    return interopBlobUrl(`json:${resolved.filename}`, data)
  }
  return interopBlobUrl(
    `cjs:${resolved.filename}`,
    loadModule(resolved.filename)
  )
}

function createEsmBlob(filename: string, sourceOverride?: string): string {
  const c = ctx!
  let record = c.esmCache.get(filename)
  if (record?.blobUrl != null) return record.blobUrl
  if (record?.creating === true) {
    // 循環参照: シム経由で束縛だけ先に用意する
    return shimBlobUrl(record)
  }
  let source =
    sourceOverride ??
    decoder.decode(c.vol.readFileSync(filename) as Uint8Array)
  if (sourceOverride == null && isTypeScriptFile(filename)) {
    const transformed = cachedTransform(filename, source, 'esm')
    if (transformed == null) {
      throw new Error(t('worker.node.tsNotPreloaded', { path: filename }))
    }
    source = transformed
  }
  const ast = parseEsm(source, filename)
  record = {
    filename,
    source,
    exportNames: collectExportNames(ast, filename, new Set([filename])),
    blobUrl: null,
    shimUrl: null,
    creating: true,
    shimPopulated: false
  }
  c.esmCache.set(filename, record)
  try {
    const edits: SourceEdit[] = []
    const parentDir = path.dirname(filename)
    for (const node of ast.body as AstNode[]) {
      const sourceNode = node.source as AstNode | null | undefined
      if (
        (node.type === 'ImportDeclaration' ||
          node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration') &&
        sourceNode != null
      ) {
        const spec = sourceNode.value as string
        edits.push({
          start: sourceNode.start,
          end: sourceNode.end,
          text: JSON.stringify(dependencyBlobUrl(spec, parentDir))
        })
      }
    }
    edits.push(...dynamicImportEdits(ast, source, filename))
    walkAst(ast, (node) => {
      if (node.type === 'MetaProperty') {
        edits.push({
          start: node.start,
          end: node.end,
          text: `globalThis.__nodeImportMeta(${JSON.stringify(filename)})`
        })
      }
    })
    const transformed = applyEdits(source.replace(/^#!.*\n/, '\n'), edits)
    record.blobUrl = URL.createObjectURL(
      new Blob([transformed], { type: 'text/javascript' })
    )
    return record.blobUrl
  } finally {
    record.creating = false
  }
}

/** 循環用シムへ実モジュールの値を流し込む。 */
async function populateShims(): Promise<void> {
  for (const record of ctx!.esmCache.values()) {
    if (record.shimUrl == null || record.blobUrl == null) continue
    if (record.shimPopulated) continue
    record.shimPopulated = true
    const ns = (await import(
      /* @vite-ignore */ record.blobUrl
    )) as Record<string, unknown>
    const shim = (await import(
      /* @vite-ignore */ record.shimUrl
    )) as { __nodeSet: (ns: Record<string, unknown>) => void }
    shim.__nodeSet(ns)
  }
}

async function loadEsm(
  filename: string,
  sourceOverride?: string
): Promise<Record<string, unknown>> {
  if (sourceOverride == null && isTypeScriptFile(filename)) {
    const raw = decoder.decode(
      ctx!.vol.readFileSync(filename) as Uint8Array
    )
    if (cachedTransform(filename, raw, 'esm') == null) {
      // ESM経路は非同期なので都度変換できる
      sourceOverride = await transformTypeScript(raw, filename, 'esm')
    }
  }
  const url = createEsmBlob(filename, sourceOverride)
  const ns = (await import(
    /* @vite-ignore */ url
  )) as Record<string, unknown>
  await populateShims()
  return ns
}

function namespaceOf(value: unknown): Record<string, unknown> {
  const ns: Record<string, unknown> = { default: value }
  if (
    value != null &&
    (typeof value === 'object' || typeof value === 'function')
  ) {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (!(key in ns)) ns[key] = (value as Record<string, unknown>)[key]
    }
  }
  return ns
}

/** 動的import()の実体（CJS/ESM双方の書き換え先）。 */
async function dynamicImport(
  spec: unknown,
  parentFilename: string
): Promise<Record<string, unknown>> {
  const c = ctx!
  c.keepAlive++
  try {
    if (typeof spec !== 'string') {
      throw new TypeError(t('worker.node.importArgType'))
    }
    const resolved = resolveSpecifier(spec, path.dirname(parentFilename))
    if (resolved.kind === 'builtin') {
      return namespaceOf(builtinModule(resolved.name))
    }
    const type = moduleTypeOf(resolved.filename)
    if (type === 'esm') return await loadEsm(resolved.filename)
    if (type === 'json') {
      return namespaceOf(
        JSON.parse(
          decoder.decode(
            c.vol.readFileSync(resolved.filename) as Uint8Array
          )
        ) as unknown
      )
    }
    return namespaceOf(loadModule(resolved.filename))
  } finally {
    c.keepAlive--
  }
}

function importMeta(filename: string): Record<string, unknown> {
  return {
    url: `file://${filename}`,
    dirname: path.dirname(filename),
    filename,
    resolve: (spec: string) => {
      const resolved = resolveSpecifier(spec, path.dirname(filename))
      return resolved.kind === 'builtin'
        ? `node:${resolved.name}`
        : `file://${resolved.filename}`
    }
  }
}

// --- REPL ---

function runRepl(): void {
  const c = ctx!
  if (c.stdin == null) {
    throw new Error(
      t('worker.node.noInteractive')
    )
  }
  const g = globalThis as unknown as Record<string, unknown>
  g.require = makeRequire(c.cwd)
  g.module = { exports: {} }
  g.exports = (g.module as { exports: unknown }).exports
  g.__dirname = c.cwd
  g.__filename = '[repl]'
  emitStdout(
    encoder.encode(
      t('worker.node.replWelcome')
    )
  )
  let pending = ''
  for (;;) {
    emitStdout(encoder.encode(pending === '' ? '> ' : '... '))
    c.reporter.flushNow()
    const line = c.stdin.readLine()
    if (line == null) {
      emitStdout(encoder.encode('\n'))
      return
    }
    const trimmed = line.trim()
    if (pending === '' && trimmed === '.exit') return
    if (pending === '' && trimmed === '.help') {
      emitStdout(encoder.encode(t('worker.node.replHelp')))
      continue
    }
    pending = pending === '' ? line : `${pending}\n${line}`
    // let/const宣言をvarへ寄せて次回評価でも参照できるようにする
    const code = rewriteDynamicImport(
      pending.replace(/^(\s*)(let|const)\s+/gm, '$1var '),
      `${c.cwd}/[repl].js`
    )
    let result: unknown
    try {
      result = (0, eval)(code) as unknown
    } catch (e) {
      if (
        e instanceof SyntaxError &&
        /unexpected end|Unexpected token/.test(e.message) &&
        pending.split('\n').length < 20 &&
        /[{[(]$/.test(trimmed)
      ) {
        continue
      }
      pending = ''
      emitStderr(
        encoder.encode(
          `${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`
        )
      )
      continue
    }
    pending = ''
    if (result !== undefined) {
      emitStdout(encoder.encode(`${inspectValue(result)}\n`))
    }
  }
}

// --- 実行エントリ ---

async function waitEventLoopIdle(): Promise<void> {
  const c = ctx!
  const alive = (): number => c.keepAlive + c.pendingOps
  // beforeExitを通知し、新たにスケジュールされたら待ち続ける
  for (;;) {
    while (alive() > 0) {
      await new Promise((r) => originalSetTimeout(r, 10))
    }
    // マイクロタスク＋マクロタスクを流し切ってから判定する
    // （fsストリーム等の連鎖が次tickでpendingを増やす場合に備える）
    await Promise.resolve()
    await new Promise((r) => originalSetTimeout(r, 0))
    await Promise.resolve()
    if (alive() > 0) continue
    const before = alive()
    c.processObj.emit('beforeExit', c.exitCode)
    await Promise.resolve()
    await new Promise((r) => originalSetTimeout(r, 0))
    if (alive() === before) return
  }
}

async function run(request: ToolRequest): Promise<void> {
  // memfsの相対パス解決はprocess.cwd()基準。chdirに追随させるため
  // ctx.cwdを参照するprocess相当オブジェクトを渡す
  const { fs, vol } = memfs(undefined, {
    cwd: request.cwd,
    process: {
      cwd: () => ctx?.cwd ?? request.cwd,
      platform: 'linux',
      env: request.env,
      pid: 1,
      getuid: () => 1000,
      getgid: () => 1000
    } as never
  })
  const reporter = new WriteSyncReporter((changes, transfer) => {
    post({ type: 'fsync', id: request.id, changes }, transfer)
  })
  const stdin: StdinSource | null =
    request.stdinSab != null
      ? new StdinReader(request.stdinSab)
      : request.stdinBytes != null
        ? new BufferedStdin(request.stdinBytes)
        : null

  ctx = {
    id: request.id,
    cwd: request.cwd,
    root: request.filesRoot ?? request.cwd,
    env: request.env,
    stdin,
    stdinSab: request.stdinSab,
    stdinIsTty: request.stdinIsTty,
    reporter,
    lazy:
      request.lazyFsSab != null
        ? new NodeLazyFs(
            new LazyFsClient(request.lazyFsSab),
            vol as never,
            request.filesRoot ?? request.cwd
          )
        : null,
    vol,
    fs,
    exitCode: 0,
    keepAlive: 0,
    pendingOps: 0,
    processObj: null as unknown as RunContext['processObj'],
    stdout: null as unknown as RunContext['stdout'],
    stderr: null as unknown as RunContext['stderr'],
    stdinStream: null as unknown as RunContext['stdinStream'],
    consoleObj: null as unknown as RunContext['consoleObj'],
    moduleCache: new Map(),
    esmCache: new Map(),
    blobCache: new Map(),
    esmRegistry: new Map(),
    esmTokenSeq: 0,
    mainModule: null,
    startedAt: Date.now(),
    httpModules: null,
    childProcess: null,
    hostSeq: 1000000,
    hostPending: new Map(),
    ipcEnabled: request.nodeIpc === true,
    ipcConnected: request.nodeIpc === true,
    threadId: request.nodeWorker?.threadId ?? 0,
    workerData: request.nodeWorker?.workerData,
    parentPortRaw: request.nodeWorker?.parentPort ?? null,
    environmentData: new Map(request.nodeWorker?.environmentData ?? []),
    workerThreads: null,
    childWorkerPosts: new Map(),
    locale: request.locale
  }
  const c = ctx
  c.stdout = makeOutputStream(emitStdout, request.stdinIsTty, 1)
  c.stderr = makeOutputStream(emitStderr, request.stdinIsTty, 2)
  c.stdinStream = makeStdinStream(
    request.stdinSab,
    request.stdinBytes != null ? new BufferedStdin(request.stdinBytes) : null,
    request.stdinIsTty
  )
  c.consoleObj = makeConsole()
  c.processObj = makeProcess(['node'])
  makeHttpAndChild()
  makeWorkerThreads()
  if (request.nodeWorker != null) {
    post({
      type: 'node-worker-online',
      id: request.id
    } as unknown as ToolResponse)
  }
  if (c.ipcEnabled) {
    // fork子: IPCチャネルがプロセスを生かす（disconnectで解放）
    c.keepAlive++
    const proc = c.processObj as unknown as Record<string, unknown>
    proc.connected = true
    proc.send = (
      message: unknown,
      sendHandleOrCb?: unknown,
      _optionsOrCb?: unknown,
      maybeCb?: (err: unknown) => void
    ): boolean => {
      if (!c.ipcConnected) return false
      postHost({ type: 'node-host-ipc', id: c.id, seq: 0, message })
      const cb =
        typeof sendHandleOrCb === 'function'
          ? (sendHandleOrCb as (err: unknown) => void)
          : typeof _optionsOrCb === 'function'
            ? (_optionsOrCb as (err: unknown) => void)
            : maybeCb
      if (cb != null) queueMicrotask(() => cb(null))
      return true
    }
    proc.disconnect = (): void => {
      if (!c.ipcConnected) return
      c.ipcConnected = false
      proc.connected = false
      c.keepAlive--
      postHost({
        type: 'node-host-ipc',
        id: c.id,
        seq: 0,
        message: { __browserIdeDisconnect: true }
      })
      c.processObj.emit('disconnect')
    }
  }

  populateFs(request.files)
  hookFs(fs)
  trackFsPending(fs)
  installTimers()

  const g = globalThis as unknown as Record<string, unknown>
  g.process = c.processObj
  g.Buffer = Buffer
  g.console = c.consoleObj
  g.global = globalThis
  g.__nodeDynamicImport = dynamicImport
  g.__nodeImportMeta = importMeta
  g.__nodeEsmRegistry = c.esmRegistry
  // fetch('http://localhost:<port>/...') は自プロセスの疑似サーバへ回す
  const originalFetch = globalThis.fetch.bind(globalThis)
  g.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
    try {
      const url = new URL(
        typeof input === 'string' || input instanceof URL
          ? String(input)
          : (input as Request).url
      )
      const local = c.httpModules?.dispatchLocalFetch(
        url,
        init ??
          (input instanceof Request
            ? {
                method: input.method,
                headers: input.headers
              }
            : undefined)
      )
      if (local != null) return local
    } catch {
      // URL解析失敗は通常fetchへ任せる
    }
    const promise = originalFetch(input as RequestInfo, init)
    c.pendingOps++
    void promise.then(
      () => c.pendingOps--,
      () => c.pendingOps--
    )
    return promise
  }

  const onUnhandled = (event: PromiseRejectionEvent) => {
    c.exitCode = 1
    const reason = event.reason as unknown
    emitStderr(
      encoder.encode(
        `${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`
      )
    )
  }
  self.addEventListener('unhandledrejection', onUnhandled)

  // TypeScript事前変換（CJS同期require対応のため実行前に走査する）
  const tsFiles = Object.entries(request.files)
    .filter(([rel]) => isTypeScriptFile(rel))
    .sort(([a], [b]) => {
      const aNm = a.includes('node_modules/') ? 1 : 0
      const bNm = b.includes('node_modules/') ? 1 : 0
      return aNm - bNm
    })
    .map(([rel, data]) => ({
      path: `${c.root}/${rel}`,
      source: decoder.decode(data)
    }))
  if (tsFiles.length > 0) {
    c.pendingOps++
    try {
      await preloadTypeScript(tsFiles)
    } catch (e) {
      emitStderr(
        encoder.encode(
          `[node] TypeScript事前変換に失敗: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`
        )
      )
    } finally {
      c.pendingOps--
    }
  }

  let code = 0
  try {
    code = await executeArgs(request.args)
  } catch (e) {
    if (e instanceof ProcessExit) {
      code = e.code
    } else {
      code = 1
      const uncaught = c.processObj.listenerCount('uncaughtException')
      if (uncaught > 0) {
        c.processObj.emit('uncaughtException', e)
        code = c.exitCode === 0 ? 1 : c.exitCode
      } else {
        emitStderr(
          encoder.encode(
            `${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`
          )
        )
        if (request.nodeWorker != null) {
          post({
            type: 'node-worker-error',
            id: request.id,
            message: e instanceof Error ? e.message : String(e),
            stack: e instanceof Error ? e.stack : undefined
          } as unknown as ToolResponse)
        }
      }
    }
  } finally {
    self.removeEventListener('unhandledrejection', onUnhandled)
  }
  c.httpModules?.closeAll()
  c.childProcess?.killAll()
  ;(c.workerThreads?.__terminateAll as (() => void) | undefined)?.()
  try {
    c.processObj.emit('exit', code)
  } catch {
    // exitハンドラの例外は無視する（Nodeも同様に握り潰す）
  }
  reporter.flushNow()
  const files = collectFs()
  const transfer = Object.values(files)
    .map((data) => data.buffer)
    .filter((b): b is ArrayBuffer => b instanceof ArrayBuffer)
  post({ type: 'done', id: request.id, code, files }, transfer)
  ctx = null
}

async function executeArgs(args: string[]): Promise<number> {
  const c = ctx!
  const rest = [...args]
  let evalCode: string | null = null
  let printEval = false
  let inputTypeModule = false
  while (rest.length > 0) {
    const arg = rest[0]
    if (arg === '-v' || arg === '--version') {
      emitStdout(encoder.encode('v22.0.0\n'))
      return 0
    }
    if (arg === '-h' || arg === '--help') {
      emitStdout(
        encoder.encode(
          t('worker.node.help')
        )
      )
      return 0
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      printEval = arg === '-p' || arg === '--print'
      evalCode = rest[1] ?? ''
      rest.splice(0, 2)
      break
    }
    if (arg === '--input-type=module') {
      inputTypeModule = true
      rest.shift()
      continue
    }
    if (arg === '--') {
      rest.shift()
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      emitStderr(encoder.encode(t('worker.node.unknownOption', { arg })))
      return 9
    }
    break
  }

  if (evalCode != null) {
    ;(c.processObj as Record<string, unknown>).argv = ['node', ...rest]
    if (inputTypeModule) {
      const ns = await loadEsm(`${c.cwd}/[eval].mjs`, evalCode)
      if (printEval && ns.default !== undefined) {
        emitStdout(encoder.encode(`${inspectValue(ns.default)}\n`))
      }
      await waitEventLoopIdle()
      return c.exitCode
    }
    const g = globalThis as unknown as Record<string, unknown>
    g.require = makeRequire(c.cwd)
    g.module = { exports: {} }
    g.exports = (g.module as { exports: unknown }).exports
    g.__dirname = c.cwd
    g.__filename = '[eval]'
    const result = (0, eval)(rewriteDynamicImport(evalCode, `${c.cwd}/[eval].js`)) as unknown
    if (printEval && result !== undefined) {
      emitStdout(encoder.encode(`${inspectValue(result)}\n`))
    }
    await waitEventLoopIdle()
    return c.exitCode
  }

  if (rest.length === 0) {
    if (!c.stdinIsTty) {
      // パイプ入力はスクリプトとして実行する（実Nodeと同じ）
      if (c.stdin == null) return 0
      const chunks: Uint8Array[] = []
      for (;;) {
        const chunk = c.stdin.read(65536)
        if (chunk.length === 0) break
        chunks.push(chunk)
      }
      const source = decoder.decode(
        chunks.reduce((acc, chunk) => {
          const merged = new Uint8Array(acc.length + chunk.length)
          merged.set(acc)
          merged.set(chunk, acc.length)
          return merged
        }, new Uint8Array(0))
      )
      const g = globalThis as unknown as Record<string, unknown>
      g.require = makeRequire(c.cwd)
      g.module = { exports: {} }
      g.exports = (g.module as { exports: unknown }).exports
      g.__dirname = c.cwd
      g.__filename = '[stdin]'
      ;(0, eval)(rewriteDynamicImport(source, `${c.cwd}/[stdin].js`))
      await waitEventLoopIdle()
      return c.exitCode
    }
    runRepl()
    return c.exitCode
  }

  const scriptArg = rest[0]
  const scriptPath = path.resolve(c.cwd, scriptArg)
  const resolved = loadAsFile(scriptPath) ?? loadAsDirectory(scriptPath)
  if (resolved == null) {
    emitStderr(
      encoder.encode(
        t('worker.node.cannotFindModule', { path: scriptPath })
      )
    )
    return 1
  }
  ;(c.processObj as Record<string, unknown>).argv = [
    'node',
    resolved,
    ...rest.slice(1)
  ]
  c.mainModule = { exports: {} }
  if (moduleTypeOf(resolved) === 'esm') {
    await loadEsm(resolved)
  } else {
    loadModule(resolved)
  }
  await waitEventLoopIdle()
  return c.exitCode
}

self.addEventListener(
  'message',
  (event: MessageEvent<ToolRequest | NodeHostReply>) => {
    const request = event.data
    if (request.type !== 'run') {
      const reply = request as NodeHostReply
      const c = ctx
      if (c == null) return
      // 入れ子Worker宛のホスト返信はそのまま転送する
      if (reply.id !== c.id) {
        const forward = c.childWorkerPosts.get(reply.id)
        if (forward != null) {
          const transfer: Transferable[] = []
          const body = (reply as { body?: Uint8Array }).body
          if (body?.buffer instanceof ArrayBuffer) {
            transfer.push(body.buffer)
          }
          forward(reply, transfer)
          return
        }
      }
      if (reply.type === 'node-host-response') {
        const pending = c.hostPending.get(reply.seq)
        if (pending != null) {
          c.hostPending.delete(reply.seq)
          if (reply.ok) pending.resolve(reply.result)
          else {
            const err = new Error(reply.error ?? 'host request failed') as Error & {
              code?: string
            }
            err.code = reply.code
            pending.reject(err)
          }
        }
      } else if (reply.type === 'node-host-event') {
        if (reply.event === 'ipc' && c.ipcEnabled) {
          c.processObj.emit('message', reply.message)
        } else if (reply.event === 'disconnect' && c.ipcEnabled) {
          if (c.ipcConnected) {
            c.ipcConnected = false
            ;(c.processObj as unknown as Record<string, unknown>).connected =
              false
            c.keepAlive--
            c.processObj.emit('disconnect')
          }
        } else {
          c.childProcess?.handleReply(reply)
        }
      } else if (reply.type === 'node-http-request') {
        c.httpModules?.handleRequest(reply, (response) => {
          const body = new Uint8Array(response.body)
          postHost(
            {
              type: 'node-http-response',
              id: c.id,
              reqId: response.reqId,
              status: response.status,
              statusMessage: response.statusMessage,
              headers: response.headers,
              body
            },
            [body.buffer as ArrayBuffer]
          )
        })
      }
      return
    }
    setLocaleOverride(request.locale ?? null)
    run(request).catch((e) => {
      post({
        type: 'error',
        id: request.id,
        message: e instanceof Error ? e.message : String(e)
      })
      ctx = null
    })
  }
)
