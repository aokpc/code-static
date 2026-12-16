// daemon.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
import type { FsGrant } from './clients.js'

/** AsyncVFS 実体（core.js）。型は最小限に留める。 */
export interface AsyncVfsLike {
  createSession(grants?: FsGrant[]): unknown
  closeSession(session: unknown): Promise<void>
}

export declare class VfsDaemon {
  constructor(vfs: AsyncVfsLike)
  readonly vfs: AsyncVfsLike
  /** 同期ゲスト用 SAB チャネルを接続する。切断関数を返す。 */
  attachSyncChannel(
    sab: SharedArrayBuffer,
    grants?: FsGrant[]
  ): () => Promise<void>
  /** 非同期ポート（MessagePort 互換）を接続する。切断関数を返す。 */
  attachPort(
    port: MessagePort,
    grants?: FsGrant[]
  ): () => Promise<void>
}
