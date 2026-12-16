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
// 切替フラグ（browser-ide.runtime.<runtime>.engine）が 'avfs' の
// 実行系だけがここを通る。既定は 'legacy'。
import { ensureAvfsHome, onHomeLeaderChange } from '../core/avfs-home'
import { attachDisplay } from '../display/display-tab'
import { createModuleWorker } from '../core/worker-blob'
import {
  CLANG_CORE_WASM_SHA256,
  CLANG_CORE_WASM_URL,
  JAVA_ASSET_DIR,
  JAVA_ASSETS,
  JAVA_SCRIPT_SHA256,
  PYODIDE_CDN_BASE,
  PYODIDE_MJS_SHA256,
  SYSROOT_TAR_SHA256,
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

export type RuntimeEngine = 'legacy' | 'avfs'

const engines: Record<string, RuntimeEngine> = {}

/** 設定 browser-ide.runtime.*.engine の反映先（builtin-extensions から）。 */
export function setRuntimeEngine(runtime: string, engine: RuntimeEngine): void {
  engines[runtime] = engine
}

export function runtimeEngine(runtime: string): RuntimeEngine {
  return engines[runtime] ?? 'legacy'
}

// --- Java（第6段階） ---
// 既存 staticode に Java 実行経路は無いため engine 切替ではなく
// 有効化フラグ（browser-ide.runtime.java.enabled、既定 false）。
// guiMode は GUI 表示方式（xwayland 既定 / copy / overlay）。
export type JavaGuiMode = 'xwayland' | 'copy' | 'overlay'
let javaEnabled = false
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

/** SAB 同期RPCが使えるか。新エンジンは SAB 必須（未対応は旧版案内）。 */
export function avfsSupported(): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && crossOriginIsolated
}

// --- pool 上限（設定 browser-ide.runtime.pool.*） ---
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
// legacy bundle と同じ CLANG_CDN_BASE 配下）。取得したバイト列は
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
      `[browser-ide] clang(avfs) assets ready sysrootMount=` +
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
          asset.name.endsWith('.data.gz') ? onProgress : undefined,
          300_000,
          'worker.java.downloading'
        )
        await verifySha256(bytes, asset.sha256, `java ${asset.name}`)
      })
    )
    javaAssetsReady = true
    console.info('[browser-ide] java assets ready (sha256 verified)')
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
        java: javaWorkerUrl
      },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
      // exec/posix_spawn 委譲子にも表示チャネルを発行する（第5段階）
      displayFactory: (runtime: string) => attachDisplay(runtime),
      limits: { ...poolLimits },
      memoryBudgets: { python: memoryBudgetMB * 1024 * 1024 },
      warmPool: { python: pythonWarmPool }
    }) as ProcessManagerType
    managerInstance = manager
    // Python が avfs のときだけ warm pool を事前起動する
    // （Pyodide 約12MB取得＋常駐RSSが発生するため legacy 時は起動しない）。
    // 失敗しても初回 spawn が新規起動するので握りつぶす。
    if (runtimeEngine('python') === 'avfs' && pythonWarmPool > 0) {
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
