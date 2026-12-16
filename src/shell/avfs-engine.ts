// async-vfs 新実行基盤の接続層（移行第1.5段階: デーモンWorker＋OPFS実体）。
//
// /home の正は VFS デーモン Worker（src/core/avfs-home.ts）が所有し、
// エディタ・シェル等の ZenFS 経路も同じ実体へ接続している。
// ここでは ProcessManager をそのデーモンへ接続し、Node/WASI プロセスが
// SAB 同期チャネルで同じファイル群を直接読み書きできるようにする。
// 第1段階の中継型（メインスレッド VfsDaemon＋ZenFS 中継）は撤去済み。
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

// --- ProcessManager（遅延初期化シングルトン） ---

let managerPromise: Promise<ProcessManagerType> | null = null

export function getAvfsManager(): Promise<ProcessManagerType> {
  managerPromise ??= (async () => {
    const home = await ensureAvfsHome()
    return new ProcessManager({
      // デーモン Worker 自体が attach/detach の送り先になる
      daemonPort: home.daemonPort as unknown as MessagePort,
      workerUrls: { node: nodeWorkerUrl, wasi: wasiWorkerUrl },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
      warmPool: {}
    }) as ProcessManagerType
  })().catch((e) => {
    managerPromise = null
    throw e
  })
  return managerPromise
}
