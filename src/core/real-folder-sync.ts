// 実フォルダ（/mnt/<name>）保存のバックグラウンド同期。
//
// エディタ保存はキューへ積んだ時点で完了し、実フォルダへの書き込みは
// 非同期に行う。未同期分はIndexedDBへも保存し、タブを閉じても次回
// マウント時に再同期する。離脱時は未同期があれば警告する。
import * as vscode from 'vscode'
import { t } from '../i18n'
import {
  BackgroundSyncQueue,
  type SyncEntry
} from './real-folder-sync-core.js'

export interface SyncedInfo {
  /** 実ファイルの署名 `${mtimeMs}:${size}` */
  sig: string
  size: number
}

type WriteActual = (
  path: string,
  content: Uint8Array,
  entry: SyncEntry
) => Promise<SyncedInfo>

const DB_NAME = 'code-static-real-folder-sync'
const STORE_NAME = 'pending'

interface PersistedEntry {
  path: string
  mountPoint: string
  content: Uint8Array
  savedAt: number
  baselineSig: string | null
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: 'path' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function idb<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode)
      const request = run(tx.objectStore(STORE_NAME))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export class RealFolderSync {
  readonly queue: BackgroundSyncQueue
  /** 同期完了直後の表示用オーバーレイ（path -> 保存時刻・署名） */
  readonly syncedOverlay = new Map<
    string,
    { savedAt: number; sig: string; size: number }
  >()
  #statusBar: vscode.StatusBarItem | null = null
  #notifiedFailures = new Set<string>()
  #beforeUnloadInstalled = false

  constructor(writeActual: WriteActual) {
    this.queue = new BackgroundSyncQueue({
      write: writeActual,
      onChange: () => this.#updateStatus(),
      onSynced: (path, entry, synced) => {
        const info = synced as SyncedInfo
        this.syncedOverlay.set(path, {
          savedAt: entry.savedAt,
          sig: info.sig,
          size: info.size
        })
        this.#notifiedFailures.delete(path)
        void idb('readwrite', (store) => store.delete(path)).catch(() => {})
      }
    })
  }

  /** 保存を受け付ける（即時完了）。 */
  enqueueSave(path: string, content: Uint8Array, mountPoint: string): void {
    this.#installBeforeUnload()
    const entry = this.queue.enqueue(path, content, { mountPoint })
    this.#persist(entry)
  }

  get(path: string): SyncEntry | null {
    return this.queue.get(path)
  }

  entries(): SyncEntry[] {
    return this.queue.entries()
  }

  get pendingCount(): number {
    return this.queue.pendingCount
  }

  /** path（配下含む）の同期完了を待つ。失敗時は例外。 */
  flush(path: string): Promise<void> {
    return this.queue.flush(path)
  }

  /** 失敗分を再試行する（競合時は保存内容で上書きする）。 */
  retryAll(): void {
    this.#notifiedFailures.clear()
    this.queue.retry(undefined, { force: true })
  }

  /**
   * マウント時に、前回未同期だった分を復元して再同期する。
   * 実ファイルが保存時点から変わっていた場合は書き込み側で
   * 競合として失敗し、通知から再試行（上書き）できる。
   */
  async restore(mountPoint: string): Promise<void> {
    let persisted: PersistedEntry[]
    try {
      persisted = await idb<PersistedEntry[]>('readonly', (store) =>
        store.getAll()
      )
    } catch {
      return
    }
    for (const item of persisted) {
      if (item.mountPoint !== mountPoint) continue
      if (this.queue.get(item.path) != null) continue
      this.#installBeforeUnload()
      const entry = this.queue.enqueue(item.path, item.content, {
        mountPoint,
        restored: true,
        baselineSig: item.baselineSig
      })
      entry.savedAt = item.savedAt
    }
  }

  #persist(entry: SyncEntry): void {
    const item: PersistedEntry = {
      path: entry.path,
      mountPoint: String(entry.meta.mountPoint ?? ''),
      content: entry.content,
      savedAt: entry.savedAt,
      baselineSig:
        typeof entry.meta.baselineSig === 'string'
          ? entry.meta.baselineSig
          : null
    }
    void idb('readwrite', (store) => store.put(item)).catch((e) =>
      console.warn('実フォルダ未同期分の保存に失敗:', e)
    )
  }

  /** 書き込み側が基準署名を確定したときに永続化へ反映する。 */
  persistBaseline(entry: SyncEntry): void {
    this.#persist(entry)
  }

  #installBeforeUnload(): void {
    if (this.#beforeUnloadInstalled) return
    this.#beforeUnloadInstalled = true
    window.addEventListener('beforeunload', (event) => {
      if (this.queue.pendingCount === 0) return
      // 未同期分はIndexedDBから次回再同期できるが、実フォルダへ
      // まだ書かれていないことは離脱前に知らせる
      event.preventDefault()
      event.returnValue = ''
    })
  }

  #updateStatus(): void {
    const pending = this.queue.pendingCount
    const failed = this.queue.failedCount
    if (pending === 0) {
      this.#statusBar?.hide()
      return
    }
    if (this.#statusBar == null) {
      this.#statusBar = vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Left,
        88
      )
      this.#statusBar.command = 'code-static.retryFolderSync'
    }
    if (failed > 0) {
      this.#statusBar.text = t('folder.syncFailedStatus', { count: failed })
      this.#statusBar.tooltip = t('folder.syncFailedTooltip')
      this.#statusBar.backgroundColor = new vscode.ThemeColor(
        'statusBarItem.errorBackground'
      )
      this.#notifyFailures()
    } else {
      this.#statusBar.text = t('folder.syncingStatus', { count: pending })
      this.#statusBar.tooltip = t('folder.syncingTooltip')
      this.#statusBar.backgroundColor = undefined
    }
    this.#statusBar.show()
  }

  #notifyFailures(): void {
    for (const entry of this.queue.entries()) {
      if (entry.state !== 'failed') continue
      if (this.#notifiedFailures.has(entry.path)) continue
      this.#notifiedFailures.add(entry.path)
      const detail =
        entry.error instanceof Error ? entry.error.message : String(entry.error)
      void vscode.window
        .showErrorMessage(
          t('folder.syncFailed', { path: entry.path, detail }),
          t('folder.syncRetry')
        )
        .then((action) => {
          if (action === t('folder.syncRetry')) this.retryAll()
        })
    }
  }
}
