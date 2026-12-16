// multi-tab.js の型宣言（最小API）。
import type { FsGrant } from './clients.js'

export interface DaemonReadyInfo {
  backend: 'opfs' | 'indexeddb' | 'memory'
  requested: 'opfs' | 'indexeddb'
  fallbackReason: string | null
}

export interface MultiTabFsHostOptions {
  /** SharedWorker の URL。null / 未対応環境では単一タブ方式 */
  sharedWorkerUrl?: string | null
  createDaemonWorker: () => Worker
  backend?: 'opfs' | 'indexeddb'
  lockName?: string
  onLeaderChange?: (event: {
    role: 'leader' | 'follower'
    info: DaemonReadyInfo | null
  }) => void
}

export class MultiTabFsHost {
  constructor(options: MultiTabFsHostOptions)
  role: 'leader' | 'follower' | null
  info: DaemonReadyInfo | null
  /** SharedWorker 共有が有効か（false は単一タブ方式） */
  shared: boolean
  start(): Promise<{
    role: 'leader' | 'follower'
    info: DaemonReadyInfo | null
  }>
  attachPort(port: MessagePort, grants?: FsGrant[]): unknown
  postDaemonMessage(msg: Record<string, unknown>, transfer?: unknown[]): void
  addDaemonListener(listener: (msg: Record<string, unknown>) => void): void
  removeDaemonListener(
    listener: (msg: Record<string, unknown>) => void
  ): void
  stop(): void
}
