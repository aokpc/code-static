// async-vfs 新実行基盤の接続層（移行第2段階: ELF＋ProcessManager、
// 第3段階: Python/Jupyter）。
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
//
// 切替フラグ（browser-ide.runtime.<runtime>.engine）が 'avfs' の
// 実行系だけがここを通る。既定は 'legacy'。
import { ensureAvfsHome } from '../core/avfs-home'
import { createModuleWorker } from '../core/worker-blob'
import {
  PYODIDE_CDN_BASE,
  PYODIDE_MJS_SHA256
} from '../core/toolchain'
import { currentLocale } from '../i18n'
// 素JSモジュール。型宣言は src/avfs/index.d.ts
import { ProcessManager } from '../avfs/process/manager.js'
import type { ProcessManager as ProcessManagerType } from '../avfs/index.js'
import nodeWorkerUrl from '../avfs/workers/node.worker.js?worker&url'
import wasiWorkerUrl from '../avfs/workers/wasi.worker.js?worker&url'
import elfWorkerUrl from '../avfs/workers/elf.worker.js?worker&url'
import pythonWorkerUrl from '../avfs/workers/python.worker.js?worker&url'

export type RuntimeEngine = 'legacy' | 'avfs'

const engines: Record<string, RuntimeEngine> = {}

/** 設定 browser-ide.runtime.*.engine の反映先（builtin-extensions から）。 */
export function setRuntimeEngine(runtime: string, engine: RuntimeEngine): void {
  engines[runtime] = engine
}

export function runtimeEngine(runtime: string): RuntimeEngine {
  return engines[runtime] ?? 'legacy'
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
        python: pythonWorkerUrl
      },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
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
