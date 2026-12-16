// protocol.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
// Jupyter カーネルセッション（tools.ts）がデーモンへ直接 attach する際に使う。

export declare function createSyncChannel(): SharedArrayBuffer
export declare function createStdinChannel(
  capacity?: number
): SharedArrayBuffer

export declare class StdinWriter {
  constructor(sab: SharedArrayBuffer)
  readonly readerClosed: boolean
  write(data: Uint8Array): number
  close(): void
}
