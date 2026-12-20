// async-vfs 新実行基盤の接続層（移行第2段階: ELF＋ProcessManager、
// 第3段階: Python/Jupyter、第4段階: clang）。
//
// /home の正は VFS デーモン Worker（src/core/avfs-home.ts）が所有し、
// エディタ・シェル等の ZenFS 経路も同じ実体へ接続している。
// ここでは ProcessManager をそのデーモンへ接続し、Node/WASI/ELF/
// Python プロセスが SAB 同期チャネルで同じファイル群を直接読み書き
// できるようにする。ELF は blink fork（public/blink-fork/ へ移管した
// 資産）を mountPath '/' で共有 FS 全体へ接続し、/usr 等はデーモンの
// rootfs overlay（apt/dpkg 導入先ツリーが上層）経由で見える。
// Python はカスタム Emscripten FS で /home・/tmp を共有 FS へ直接
// マウントし、warm pool（既定2 prewarm）で再利用する。
// 表示（第5段階）は src/display/display-tab.ts が単一タブの
// コンポジタを持ち、ここでは委譲子向け displayFactory だけ渡す。
// Java（第6段階）は emscripten-forge openjdk21 を Worker で
// headless 実行し（共有 FS 直接・kill 可能）、GUI はページ
// main thread（src/display/java-gui.ts 経由、協調 close のみ）。
// 資産約66.5MBは同一オリジン public/openjdk21/ から初回実行時に
// 遅延取得＋SHA-256 照合する（toolchain.ts が単一定義）。
// clang は YoWASP llvm.core.wasm を直接 WASI 実行し、sysroot
// （llvm-resources.tar）を /usr overlay の下層へマウントして
// 共有 FS 上でコンパイルする（wasm32 のみ、-shared は
// Emscripten side module）。資産は初回コンパイル時に遅延取得＋
// SHA-256 照合し、コンパイル済み Module を Worker へ渡す。
//
// engine 切替フラグと legacy 経路は撤去済み（2026-12-17決定）。
// 全実行系がここを通る。SAB未対応環境はmain.tsが旧版案内画面で止める。
import { ensureAvfsHome, onHomeLeaderChange } from '../core/avfs-home'
import { shellFileSystem, zenfsPromises } from '../core/vfs'
import {
  Shell,
  dispatchExternalCommand,
  type RunningProcess,
  type ShellIO
} from './shell'
import {
  attachDisplay,
  getPySide6Mode
} from '../display/display-tab'
import { createModuleWorker } from '../core/worker-blob'
import { attachSerial } from '../serial/web-serial-host'
import {
  CLANG_CORE_WASM_SHA256,
  CLANG_CORE_WASM_URL,
  JAVA_ASSET_DIR,
  JAVA_ASSETS,
  JAVA_SCRIPT_SHA256,
  PYODIDE_CDN_BASE,
  PYODIDE_MJS_SHA256,
  SYSROOT_TAR_SHA256,
  PYSIDE6_ASSET_DIR,
  PYSIDE6_MANIFEST_SHA256,
  TKINTER_ASSETS,
  TKINTER_ASSET_DIR,
  SYSROOT_TAR_URL
} from '../core/toolchain'
import { verifySha256 } from '../core/integrity'
import { fetchWithTimeout } from '../core/net'
import { currentLocale, t } from '../i18n'
// 素JSモジュール。型宣言は src/avfs/index.d.ts
import { ProcessManager } from '../avfs/process/manager.js'
import type { ProcessManager as ProcessManagerType } from '../avfs/index.js'
import nodeWorkerUrl from '../avfs/workers/node.worker.js?worker&url'
import wasiWorkerUrl from '../avfs/workers/wasi.worker.js?worker&url'
import elfWorkerUrl from '../avfs/workers/elf.worker.js?worker&url'
import pythonWorkerUrl from '../avfs/workers/python.worker.js?worker&url'
import clangWorkerUrl from '../avfs/workers/clang.worker.js?worker&url'
import javaWorkerUrl from '../avfs/workers/java.worker.js?worker&url'
import emscriptenWorkerUrl from '../avfs/workers/emscripten.worker.js?worker&url'

// --- Java（第6段階） ---
// 既存 staticode に Java 実行経路は無いため engine 切替ではなく
// 有効化フラグ（code-static.runtime.java.enabled、既定 true。資産取得は初回実行時のみ）。
// guiMode は GUI 表示方式（xwayland 既定 / copy / overlay）。
export type JavaGuiMode = 'xwayland' | 'copy' | 'overlay'
let javaEnabled = true
let javaGuiMode: JavaGuiMode = 'xwayland'

export function setJavaEnabled(value: boolean): void {
  javaEnabled = value
}

export function isJavaEnabled(): boolean {
  return javaEnabled
}

export function setJavaGuiMode(mode: string): void {
  javaGuiMode =
    mode === 'copy' || mode === 'overlay' ? mode : 'xwayland'
}

export function getJavaGuiMode(): JavaGuiMode {
  return javaGuiMode
}

// --- pool 上限（設定 code-static.runtime.pool.*） ---
// ProcessManager 生成時に固定されるため、生成後の変更は次回
// リロードから効く。既定は async-vfs-runtime の実測既定
// （elf 4 / node 8 / wasi 8）。python は未設定時に動的上限
// （computePythonLimit: コア数・deviceMemory から 2〜6）を使うため、
// 設定 pool.python が 1 以上のときだけ固定上限として渡す
// （設定値 0 = 自動）。
const poolLimits: Record<string, number> = {}

export function setRuntimePool(runtime: string, limit: number): void {
  if (Number.isFinite(limit) && limit >= 1) {
    poolLimits[runtime] = Math.floor(limit)
  } else if (runtime === 'python') {
    delete poolLimits.python
  }
}

// --- Python warm pool / メモリ予算 ---
// warmPool: 事前起動して再利用する Pyodide Worker 数（既定2、0で無効）。
// 常駐 RSS は約 +130〜150MB（2個）。memoryBudgetMB: 実行中 Python の
// 推定メモリ合計上限（admission control、既定512MB）。どちらも
// ProcessManager 生成時に固定され、変更はリロード後に効く。
let pythonWarmPool = 2
let memoryBudgetMB = 512

export function setPythonWarmPool(count: number): void {
  if (Number.isFinite(count) && count >= 0) {
    pythonWarmPool = Math.floor(count)
  }
}

export function setMemoryBudgetMB(mb: number): void {
  if (Number.isFinite(mb) && mb >= 64) {
    memoryBudgetMB = Math.floor(mb)
  }
}

/**
 * avfs Python Worker へ渡すオプション。Pyodide 資産は現行 CDN
 * 遅延取得＋SHA-256 照合のまま（toolchain.ts が単一定義）。
 * interruptSab は Ctrl+C（SIGINT=2）用で実行ごとに渡す。
 */
export function pythonWorkerOptions(
  interruptSab?: SharedArrayBuffer
): Record<string, unknown> {
  return {
    pyodideUrl: `${PYODIDE_CDN_BASE}pyodide.mjs`,
    pyodideIndexURL: PYODIDE_CDN_BASE,
    pyodideSha256: PYODIDE_MJS_SHA256,
    locale: currentLocale(),
    // tkinter は本家固定。資産 URL/照合値は渡すだけ
    // （取得は表示実行時のみ Worker 側）
    tkinterAssets: {
      soUrl: new URL(
        `${TKINTER_ASSET_DIR}${TKINTER_ASSETS[0].name}`, document.baseURI
      ).href,
      soSha256: TKINTER_ASSETS[0].sha256,
      soBytes: TKINTER_ASSETS[0].bytes,
      zipUrl: new URL(
        `${TKINTER_ASSET_DIR}${TKINTER_ASSETS[1].name}`, document.baseURI
      ).href,
      zipSha256: TKINTER_ASSETS[1].sha256,
      zipBytes: TKINTER_ASSETS[1].bytes
    },
    // PySide6 実装切替（設定 code-static.runtime.python.pyside6）。
    // 分離配布パッケージの manifest/ローダー URL と pin は渡すだけ
    // （取得は native 実行時のみ Worker 側）
    pyside6: getPySide6Mode(),
    pyside6Assets: {
      manifestUrl: new URL(
        `${PYSIDE6_ASSET_DIR}manifest.json`, document.baseURI
      ).href,
      manifestSha256: PYSIDE6_MANIFEST_SHA256,
      loaderUrl: new URL(
        `${PYSIDE6_ASSET_DIR}pyside6-loader.mjs`, document.baseURI
      ).href
    },
    ...(interruptSab != null ? { interruptSab } : {})
  }
}

/** Jupyter カーネルセッション用 Worker の生成（pool 外の専用 Worker）。 */
export function createAvfsPythonWorker(): Worker {
  return createModuleWorker(pythonWorkerUrl)
}

/**
 * blink fork 資産（public/blink-fork/index.mjs）の絶対URL。
 * fork は CDN 未公開のため同一オリジンへ移管し、ELF 初回実行時に
 * Worker が遅延 import する（SW の stale-while-revalidate で
 * 2回目以降はキャッシュから読む）。CDN 配信へ移す場合は
 * ここ（と toolchain.ts の定義）を差し替える。
 */
export function elfModuleUrl(): string {
  return new URL('blink-fork/index.mjs', document.baseURI).href
}

// --- clang 資産（llvm.core.wasm + sysroot overlay） ---
//
// 初回コンパイル時に CDN から遅延取得する（SW キャッシュ対象は
// CLANG_CDN_BASE 配下）。取得したバイト列は
// SHA-256 照合してから使う。core.wasm はメインスレッドで1回だけ
// WebAssembly.compile し、Module を各 clang Worker へ渡す
// （Worker ごとの再取得・再コンパイルを避ける。Module は
// structured clone 可能）。sysroot tar はデーモン Worker へ渡して
// /usr overlay の下層へマージする（展開・永続化はしない）。

export interface ClangAssets {
  module: WebAssembly.Module
  /** sysroot overlay の初回マウント時間（ms）。既マウント時は 0 */
  sysrootMountMs: number
  sysrootEntries: number
}

let clangAssetsPromise: Promise<ClangAssets> | null = null
let clangAssetsInfo: ClangAssets | null = null

// リーダー交代でデーモンが入れ替わると sysroot overlay は消える
// （tar バッファは転送済みで再生できない）。次回コンパイル時に
// 資産取得（SWキャッシュ）から再マウントさせる
onHomeLeaderChange(() => {
  clangAssetsPromise = null
  clangAssetsInfo = null
})

/** 進捗付き fetch（expectedBytes は展開後サイズ。gzip 配信でも
 * 受信バイト列は展開後になるため割合が取れる）。 */
async function fetchAsset(
  url: string,
  expectedBytes: number,
  label: string,
  onProgress?: (message: string) => void,
  timeoutMs = 60_000,
  progressKey:
    | 'worker.clang.avfsDownloading'
    | 'worker.java.downloading' = 'worker.clang.avfsDownloading'
): Promise<Uint8Array> {
  const response = await fetchWithTimeout(url, {}, timeoutMs)
  if (!response.ok) {
    throw new Error(`${label}: fetch failed (${response.status}) ${url}`)
  }
  if (response.body == null) {
    return new Uint8Array(await response.arrayBuffer())
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  let lastPercent = -1
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    received += value.length
    if (received > expectedBytes * 2) {
      await reader.cancel().catch(() => {})
      throw new Error(`${label}: asset too large`)
    }
    const percent = Math.min(
      100, Math.floor((received / expectedBytes) * 100))
    if (percent !== lastPercent) {
      lastPercent = percent
      onProgress?.(t(progressKey, { percent }))
    }
  }
  const out = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/** sysroot tar をデーモンへ渡して /usr overlay 下層へマージする。 */
async function mountSysroot(
  tarBytes: Uint8Array
): Promise<{ mountMs: number; entries: number }> {
  const home = await ensureAvfsHome()
  const worker = home.daemonPort
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('clang sysroot mount timed out'))
    }, 120_000)
    const cleanup = () => {
      clearTimeout(timer)
      worker.removeEventListener('message', onMessage)
    }
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as {
        type?: string
        kind?: string
        for?: string
        message?: string
        mountMs?: number
        entries?: number
      }
      if (msg.type === 'mounted' && msg.kind === 'sysroot-overlay') {
        cleanup()
        resolve({ mountMs: msg.mountMs ?? 0, entries: msg.entries ?? 0 })
      } else if (msg.type === 'daemon-error' && msg.for === 'mount-sysroot') {
        cleanup()
        reject(new Error(msg.message ?? 'clang sysroot mount failed'))
      }
    }
    worker.addEventListener('message', onMessage)
    // tar はこの後使わないため転送する
    const buffer = tarBytes.buffer as ArrayBuffer
    worker.postMessage({ type: 'mount-sysroot', tarBytes: buffer }, [buffer])
  })
}

/**
 * clang 資産を用意する（遅延初期化シングルトン）。
 * 失敗時は次回呼び出しで再試行できる。
 */
export function ensureClangAssets(
  onProgress?: (message: string) => void
): Promise<ClangAssets> {
  clangAssetsPromise ??= (async () => {
    const [coreBytes, tarBytes] = await Promise.all([
      fetchAsset(
        CLANG_CORE_WASM_URL, 74_467_624, 'clang llvm.core.wasm', onProgress),
      // 進捗は大きい core.wasm 側だけ出す（並行取得で割合が
      // 行き来しないように）
      fetchAsset(SYSROOT_TAR_URL, 29_634_560, 'clang llvm-resources.tar')
    ])
    await verifySha256(
      coreBytes, CLANG_CORE_WASM_SHA256, 'clang llvm.core.wasm')
    await verifySha256(
      tarBytes, SYSROOT_TAR_SHA256, 'clang llvm-resources.tar')
    const [module, mounted] = await Promise.all([
      WebAssembly.compile(coreBytes as BufferSource),
      mountSysroot(tarBytes)
    ])
    const assets: ClangAssets = {
      module,
      sysrootMountMs: mounted.mountMs,
      sysrootEntries: mounted.entries
    }
    clangAssetsInfo = assets
    console.info(
      `[code-static] clang(avfs) assets ready sysrootMount=` +
        `${mounted.mountMs}ms entries=${mounted.entries}`)
    return assets
  })().catch((e) => {
    clangAssetsPromise = null
    throw e
  })
  return clangAssetsPromise
}

/** 取得済みなら clang 資産情報、未取得なら null（検証・デバッグ用）。 */
export function peekClangAssets(): ClangAssets | null {
  return clangAssetsInfo
}

/** avfs clang Worker へ渡すオプション。 */
export function clangWorkerOptions(
  assets: ClangAssets
): Record<string, unknown> {
  return {
    wasmModule: assets.module,
    // Module が渡せない経路（委譲子等）用のフォールバック取得先
    wasmUrl: CLANG_CORE_WASM_URL,
    wasmSha256: CLANG_CORE_WASM_SHA256,
    locale: currentLocale()
  }
}

// --- Java 資産（openjdk21 prelinked runtime、約66.5MB） ---
//
// 初回 Java 実行時に同一オリジンから遅延取得し、4ファイル全て
// SHA-256 照合してから使う。照合済みバイト列自体は保持せず、
// 実行側（Worker / ページ）が同じ URL から読み直す
// （SW stale-while-revalidate＋HTTP キャッシュで2回目以降は
// キャッシュから読む）。openjdk21.js だけは実行側でも照合する。

export function javaAssetUrl(name: string): string {
  return new URL(`${JAVA_ASSET_DIR}${name}`, document.baseURI).href
}

export function javaScriptUrl(): string {
  return javaAssetUrl('openjdk21.js')
}

let javaAssetsPromise: Promise<void> | null = null
let javaAssetsReady = false

export function ensureJavaAssets(
  onProgress?: (message: string) => void
): Promise<void> {
  javaAssetsPromise ??= (async () => {
    await Promise.all(
      JAVA_ASSETS.map(async (asset) => {
        const bytes = await fetchAsset(
          javaAssetUrl(asset.name),
          asset.bytes,
          `java ${asset.name}`,
          // 進捗は最大の jre.data.gz だけ出す
          asset.name.includes('.data.gz') ? onProgress : undefined,
          300_000,
          'worker.java.downloading'
        )
        await verifySha256(bytes, asset.sha256, `java ${asset.name}`)
      })
    )
    javaAssetsReady = true
    console.info('[code-static] java assets ready (sha256 verified)')
  })().catch((e) => {
    javaAssetsPromise = null
    throw e
  })
  return javaAssetsPromise
}

/** 資産照合済みか（検証・デバッグ用）。 */
export function peekJavaAssetsReady(): boolean {
  return javaAssetsReady
}

/** avfs Java Worker へ渡すオプション。 */
export function javaWorkerOptions(): Record<string, unknown> {
  return {
    javaScriptUrl: javaScriptUrl(),
    javaScriptSha256: JAVA_SCRIPT_SHA256,
    progressMessage: t('worker.java.starting'),
    locale: currentLocale()
  }
}

// --- 委譲子のコマンドランナー（シェルエンジン） ---
//
// Python subprocess / Node child_process 等の spawn 委譲で、
// 組み込み実行系（python / node / clang / java 等）と PATH 上の
// 実行ファイルで解決できないコマンド（シェル組み込み echo / ls、
// npm / apt / dpkg、sh / bash、shebang スクリプト）と
// shellCommand（subprocess shell=True）を、legacy ホスト委譲
// （src/node/host-bridge.ts）と同じくシェルエンジンで実行する。
// コマンド不在は null を返し、manager が ENOENT にする
// （Popen コンストラクタの FileNotFoundError 相当）。

interface DelegatedCommandSpec {
  command: string
  args: string[]
  shellCommand: string | null
  cwd: string
  env: Record<string, string>
  onStdoutBytes: (data: Uint8Array) => void
  onStderrBytes: (data: Uint8Array) => void
}

interface DelegatedCommandHandle {
  exit: Promise<{ code: number }>
  kill(): void
  writeStdin(data: string | Uint8Array): void
  closeStdin(): void
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

async function shellCommandExists(
  command: string,
  cwd: string,
  env: Record<string, string>
): Promise<boolean> {
  if (command.includes('/')) {
    const path = command.startsWith('/')
      ? command
      : `${cwd}/${command.replace(/^\.\//, '')}`
    const stat = await zenfsPromises.stat(path).catch(() => null)
    return stat != null && !stat.isDirectory()
  }
  // シェルの which で解決可否を見る（組み込み・外部・rootfs・PATH）
  const shell = new Shell(shellFileSystem, dispatchExternalCommand)
  shell.cwd = cwd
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

async function runDelegatedShellCommand(
  spec: DelegatedCommandSpec
): Promise<DelegatedCommandHandle | null> {
  const cwdStat = await zenfsPromises.stat(spec.cwd).catch(() => null)
  if (cwdStat == null || !cwdStat.isDirectory()) {
    const e = new Error(
      `spawn ${spec.command} ENOENT: cwd does not exist: ${spec.cwd}`
    ) as Error & { code?: string }
    e.code = 'ENOENT'
    throw e
  }
  const env: Record<string, string> = {
    HOME: '/home/user',
    USER: 'user',
    ...spec.env,
    PWD: spec.cwd
  }
  const binDir = `${spec.cwd}/node_modules/.bin`
  env.PATH = env.PATH != null && env.PATH !== ''
    ? `${binDir}:${env.PATH}`
    : binDir
  if (spec.shellCommand == null) {
    const exists = await shellCommandExists(spec.command, spec.cwd, env)
    if (!exists) return null
  }

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let proc: RunningProcess | null = null
  let killed = false
  let finished = false
  const stdinQueue: string[] = []
  let stdinEof = false
  let lineBuffer = ''
  const lineWaiters: ((line: string | null) => void)[] = []

  const feedStdin = (text: string): void => {
    if (proc != null) proc.writeStdin(text)
    else stdinQueue.push(text)
    // シェル組み込みの readLine 用にも行単位で保持する
    lineBuffer += text
    let index: number
    while ((index = lineBuffer.indexOf('\n')) >= 0) {
      const line = lineBuffer.slice(0, index).replace(/\r$/, '')
      lineBuffer = lineBuffer.slice(index + 1)
      const waiter = lineWaiters.shift()
      if (waiter != null) waiter(line)
      else stdinQueue.push(`\0line:${line}`)
    }
  }
  const feedStdinEof = (): void => {
    stdinEof = true
    proc?.closeStdin()
    for (const waiter of lineWaiters.splice(0)) {
      waiter(lineBuffer !== '' ? lineBuffer : null)
      lineBuffer = ''
    }
  }
  const attachProcess = (next: RunningProcess | null): void => {
    proc = next
    if (proc != null) {
      for (const queued of stdinQueue.splice(0)) {
        if (queued.startsWith('\0line:')) continue
        proc.writeStdin(queued)
      }
      if (stdinEof) proc.closeStdin()
      if (killed) proc.interrupt()
    }
  }

  const shell = new Shell(shellFileSystem, dispatchExternalCommand)
  shell.cwd = spec.cwd
  shell.env = env
  const io: ShellIO = {
    write: (text) => spec.onStdoutBytes(encoder.encode(text)),
    writeErr: (text) => spec.onStderrBytes(encoder.encode(text)),
    clear: () => {},
    attachProcess,
    readLine: () =>
      new Promise<string | null>((resolve) => {
        const queuedIndex = stdinQueue.findIndex((entry) =>
          entry.startsWith('\0line:')
        )
        if (queuedIndex >= 0) {
          const [entry] = stdinQueue.splice(queuedIndex, 1)
          resolve(entry.slice('\0line:'.length))
        } else if (stdinEof) {
          resolve(lineBuffer !== '' ? lineBuffer : null)
          lineBuffer = ''
        } else {
          lineWaiters.push(resolve)
        }
      }),
    writeRaw: (text) => spec.onStdoutBytes(encoder.encode(text)),
    setRawInput: () => {},
    terminalSize: () => null,
    stdinIsTerminal: false,
    stdoutIsTerminal: false,
    stderrIsTerminal: false
  }
  const line =
    spec.shellCommand ??
    [spec.command, ...spec.args.map(shellQuote)].join(' ')
  const exit = (async (): Promise<{ code: number }> => {
    try {
      await shell.exec(line, io)
      return { code: shell.lastExit }
    } catch (e) {
      spec.onStderrBytes(
        encoder.encode(`${e instanceof Error ? e.message : String(e)}\n`))
      return { code: 1 }
    } finally {
      finished = true
    }
  })()
  return {
    exit,
    kill: () => {
      if (finished) return
      killed = true
      proc?.interrupt()
    },
    writeStdin: (data) => {
      feedStdin(typeof data === 'string' ? data : decoder.decode(data))
    },
    closeStdin: () => feedStdinEof()
  }
}

// --- ProcessManager（遅延初期化シングルトン） ---

let managerPromise: Promise<ProcessManagerType> | null = null
let managerInstance: ProcessManagerType | null = null

export function getAvfsManager(): Promise<ProcessManagerType> {
  managerPromise ??= (async () => {
    const home = await ensureAvfsHome()
    const manager = new ProcessManager({
      // デーモン Worker 自体が attach/detach の送り先になる
      daemonPort: home.daemonPort as unknown as MessagePort,
      workerUrls: {
        node: nodeWorkerUrl,
        wasi: wasiWorkerUrl,
        elf: elfWorkerUrl,
        python: pythonWorkerUrl,
        clang: clangWorkerUrl,
        java: javaWorkerUrl,
        emscripten: emscriptenWorkerUrl
      },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
      // exec/posix_spawn 委譲子にも表示チャネルを発行する（第5段階）
      displayFactory: (runtime: string) => attachDisplay(runtime),
      // 委譲子の Python にも WebSerial チャネルを発行する
      serialFactory: async () => attachSerial(),
      // 委譲子（subprocess の python / clang / java 等）の資産
      // オプション。clang / java は初回に資産取得（進捗は子の
      // stderr へ）。java 無効時は null でシェル経路（無効表示）へ
      runtimeOptions: {
        python: () => pythonWorkerOptions(),
        elf: () => ({ elfModuleUrl: elfModuleUrl() }),
        clang: async (
          _runtime: string,
          ctx: { onStderrBytes: (data: Uint8Array) => void }
        ) => {
          const encoder = new TextEncoder()
          let last = ''
          const assets = await ensureClangAssets((message) => {
            if (message !== last) {
              last = message
              ctx.onStderrBytes(encoder.encode(`${message}\n`))
            }
          })
          return clangWorkerOptions(assets)
        },
        java: async (
          _runtime: string,
          ctx: { onStderrBytes: (data: Uint8Array) => void }
        ) => {
          if (!isJavaEnabled()) return null
          const encoder = new TextEncoder()
          let last = ''
          await ensureJavaAssets((message) => {
            if (message !== last) {
              last = message
              ctx.onStderrBytes(encoder.encode(`${message}\n`))
            }
          })
          return javaWorkerOptions()
        }
      },
      // シェル組み込み・npm / apt・shell=True はシェルエンジンで
      commandRunner: runDelegatedShellCommand,
      limits: { ...poolLimits },
      memoryBudgets: { python: memoryBudgetMB * 1024 * 1024 },
      warmPool: { python: pythonWarmPool }
    }) as ProcessManagerType
    managerInstance = manager
    // Python warm pool を事前起動する（設定 warmPool、既定2、0で無効）。
    // Pyodide 約12MB取得＋常駐RSSが発生する。
    // 失敗しても初回 spawn が新規起動するので握りつぶす。
    if (pythonWarmPool > 0) {
      void manager
        .prewarm('python', pythonWorkerOptions())
        .catch(() => {})
    }
    return manager
  })().catch((e) => {
    managerPromise = null
    throw e
  })
  return managerPromise
}

/** 生成済みなら ProcessManager、未生成なら null（jobs 表示用）。 */
export function peekAvfsManager(): ProcessManagerType | null {
  return managerInstance
}
