export interface SyncEntry {
  path: string
  content: Uint8Array
  generation: number
  savedAt: number
  state: 'pending' | 'writing' | 'failed'
  error: unknown
  force: boolean
  meta: Record<string, unknown>
  synced?: unknown
}

export class BackgroundSyncQueue {
  constructor(options: {
    write: (
      path: string,
      content: Uint8Array,
      entry: SyncEntry
    ) => Promise<unknown>
    onChange?: (queue: BackgroundSyncQueue) => void
    onSynced?: (path: string, entry: SyncEntry, synced: unknown) => void
  })
  enqueue(
    path: string,
    content: Uint8Array,
    meta?: Record<string, unknown>
  ): SyncEntry
  get(path: string): SyncEntry | null
  entries(): SyncEntry[]
  readonly pendingCount: number
  readonly failedCount: number
  retry(path?: string, options?: { force?: boolean }): void
  flush(path: string): Promise<void>
}
