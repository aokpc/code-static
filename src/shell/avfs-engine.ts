// async-vfs 新実行基盤の接続層（移行第2段階: ELF＋ProcessManager）。
//
// /home の正は VFS デーモン Worker（src/core/avfs-home.ts）が所有し、
// エディタ・シェル等の ZenFS 経路も同じ実体へ接続している。
// ここでは ProcessManager をそのデーモンへ接続し、Node/WASI/ELF
// プロセスが SAB 同期チャネルで同じファイル群を直接読み書きできる
// ようにする。ELF は blink fork（public/blink-fork/ へ移管した資産）を
// mountPath '/' で共有 FS 全体へ接続し、/usr 等はデーモンの
// rootfs overlay（apt/dpkg 導入先ツリーが上層）経由で見える。
//
// 切替フラグ（browser-ide.runtime.<runtime>.engine）が 'avfs' の
// 実行系だけがここを通る。既定は 'legacy'。
import { ensureAvfsHome } from '../core/avfs-home'
import { createModuleWorker } from '../core/worker-blob'
// 素JSモジュール。型宣言は src/avfs/index.d.ts
import { ProcessManager } from '../avfs/process/manager.js'
import type { ProcessManager as ProcessManagerType } from '../avfs/index.js'
import nodeWorkerUrl from '../avfs/workers/node.worker.js?worker&url'
import wasiWorkerUrl from '../avfs/workers/wasi.worker.js?worker&url'
import elfWorkerUrl from '../avfs/workers/elf.worker.js?worker&url'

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
// （elf 4 / node 8 / wasi 8）。
const poolLimits: Record<string, number> = {}

export function setRuntimePool(runtime: string, limit: number): void {
  if (Number.isFinite(limit) && limit >= 1) {
    poolLimits[runtime] = Math.floor(limit)
  }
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
        elf: elfWorkerUrl
      },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
      limits: { ...poolLimits },
      warmPool: {}
    }) as ProcessManagerType
    managerInstance = manager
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
