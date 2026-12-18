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
  PipelineHandle,
  AvfsRuntime
} from './process/manager.js'

import type { FsGrant } from './vfs/clients.js'

/**
 * VFS デーモン Worker（workers/vfs-daemon.worker.js）への
 * メッセージ規約。第1.5段階形（OPFS実体、WebAccess は第7段階）。
 * 起動手順: new Worker(daemonWorkerUrl, {type:'module'}) し、
 * {type:'init', backend} を送って {type:'ready', ...} を待ってから
 * attach を送る。OPFS不可時は IndexedDB へフォールバックし、
 * ready.backend / fallbackReason で通知する（移行はしない）。
 * ProcessManager は daemonPort 経由で attach/detach を送る。
 */
export type VfsDaemonWorkerMessage =
  | { type: 'init'; backend: 'opfs' | 'indexeddb' }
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
  | { type: 'mount-sysroot'; tarBytes: ArrayBuffer | Uint8Array }
  | { type: 'ensure-guest-stubs'; path: string }
  | {
      type: 'mount-webaccess'
      path: string
      handle: FileSystemDirectoryHandle
    }
  | { type: 'unmount-webaccess'; path: string }
  | { type: 'unmount'; path: string }
  | { type: 'protect'; paths: string[] }
  | { type: 'unprotect'; paths: string[] }
  | { type: 'gc' }

export type VfsDaemonWorkerEvent =
  | {
      type: 'ready'
      backend: 'opfs' | 'indexeddb' | 'memory'
      requested: 'opfs' | 'indexeddb'
      fallbackReason: string | null
    }
  | { type: 'init-error'; for: string; code: string; message: string }
  | {
      type: 'mounted'
      path: string
      kind: 'overlay' | 'sysroot-overlay'
      already?: boolean
      entries?: number
      mountMs?: number
    }
  | { type: 'unmounted'; path: string }
  | { type: 'gc-done'; removed: number }
  | { type: 'daemon-error'; for: string; code: string; message: string }
