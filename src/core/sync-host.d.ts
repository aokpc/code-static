// sync-host.js の型宣言。
export type SyncNotifyKind = 'info' | 'warning' | 'error'
export interface SyncHost {
  notify: (kind: SyncNotifyKind, message: string) => void
  progress: <T>(
    title: string,
    task: (report: (message?: string) => void) => Promise<T>
  ) => Promise<T>
  /** 設定値。undefined を返したら既定値を使う */
  configValue: (section: string, key: string) => unknown
  log?: (line: string) => void
  /** 接続・同期・競合状態が変わったとき（UI再描画用） */
  stateChanged?: () => void
}
export function setSyncHost(next: SyncHost | null): void
export function getSyncHost(): SyncHost | null
export function syncNotify(
  kind: SyncNotifyKind,
  message: string,
  fallback: () => void
): void
export function syncStateChanged(): void
export function acquireSyncLock(service: string): (() => void) | null
