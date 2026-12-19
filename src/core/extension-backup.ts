// gallery（Open VSX）経由で入れた拡張のインストール記録バックアップ。
//
// 標準記録（extensions.json）が消えた場合の復旧用に、記録を自前の
// IndexedDBへ写しておく。ただしアンインストール時は必ず消すこと。
// 消し忘れると起動時の復旧（debug.tsのsyncExtensionBackup）が
// アンインストール済み拡張を再登録してしまう。
// Node拡張はギャラリー変換後に標準記録を外すため、バックアップが
// 残ると標準登録が復活し、変換済みNode拡張と二重に生き続ける。

const BACKUP_DB = 'code-static-gallery-backup'
const BACKUP_STORE = 'extensions'

export interface ExtensionBackupEntry {
  id: string
  version: string
  location: string
  savedAt: number
}

function backupDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKUP_DB, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BACKUP_STORE, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function putExtensionBackup(
  entry: ExtensionBackupEntry
): Promise<void> {
  const db = await backupDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readwrite')
      tx.objectStore(BACKUP_STORE).put(entry)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function deleteExtensionBackup(id: string): Promise<void> {
  // IDの大文字小文字が記録と一致しない場合があるため全件から探す
  const entries = await listExtensionBackups().catch(() => [])
  const targets = entries.filter(
    (entry) => entry.id.toLowerCase() === id.toLowerCase()
  )
  if (targets.length === 0) return
  const db = await backupDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readwrite')
      const store = tx.objectStore(BACKUP_STORE)
      for (const target of targets) store.delete(target.id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

export async function listExtensionBackups(): Promise<
  ExtensionBackupEntry[]
> {
  // ストア無しの空DBが作られて以後のputが失敗しないよう、
  // 必ずbackupDb（onupgradeneededでストア作成）経由で開く
  const db = await backupDb().catch(() => null)
  if (db == null) return []
  try {
    return await new Promise<ExtensionBackupEntry[]>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readonly')
      const request = tx.objectStore(BACKUP_STORE).getAll()
      request.onsuccess = () =>
        resolve(request.result as ExtensionBackupEntry[])
      request.onerror = () => reject(request.error)
    })
  } catch {
    return []
  } finally {
    db.close()
  }
}
