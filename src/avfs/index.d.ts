// src/avfs の型入口（最小API）。実装は素JSモジュール群であり、
// 本ファイルは型のみを提供する（対応する index.js は無い）。
// 使い方: import type { ProcessManager } from './avfs/index.js'
// 実体は各モジュールから import する:
//   import { ProcessManager } from './avfs/process/manager.js'
//   import { AsyncFsClient, SyncFsClient } from './avfs/vfs/clients.js'
// 詳細は docs/async-vfs-migration.md §1.4。

export type {
  AsyncFsClient,
  SyncFsClient,
  FsGrant,
  FsStat,
  FsDirEntry,
  OpenFlags,
  WatchEvent
} from './vfs/clients.js'
export type { VfsDaemon, AsyncVfsLike } from './vfs/daemon.js'
export type {
  ProcessManager,
  ProcessManagerOptions,
  SpawnSpec,
  ProcessHandle,
  AvfsRuntime
} from './process/manager.js'

import type { FsGrant } from './vfs/clients.js'

/**
 * VFS デーモン Worker（workers/vfs-daemon.worker.js）への
 * メッセージ規約。第1段階形（OPFS/WebAccess は後段）。
 * 起動手順: new Worker(daemonWorkerUrl, {type:'module'}) し、
 * {type:'ready', backend} を待ってから attach を送る。
 * ProcessManager は daemonPort 経由で attach/detach を送る。
 */
export type VfsDaemonWorkerMessage =
  | {
      type: 'attach'
      sab?: SharedArrayBuffer
      port?: MessagePort
      grants?: FsGrant[]
    }
  | { type: 'detach'; sab: SharedArrayBuffer }
  | {
      type: 'mount-overlay'
      path: string
      tarBytes?: ArrayBuffer | Uint8Array
      tree?: Record<string, unknown>
      upperDbName?: string
    }
  | { type: 'unmount'; path: string }
  | { type: 'gc' }

export type VfsDaemonWorkerEvent =
  | { type: 'ready'; backend: 'indexeddb' | 'memory' }
  | { type: 'mounted'; path: string; kind: 'overlay' }
  | { type: 'unmounted'; path: string }
  | { type: 'gc-done'; removed: number }
  | { type: 'daemon-error'; for: string; code: string; message: string }
