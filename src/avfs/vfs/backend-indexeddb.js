// IndexedDB バックエンド。inode レコード単位で write-through する。
// デーモン Worker が所有する前提（メインスレッドからも動く）。
export class IndexedDbBackend {
  #dbPromise = null
  #dbName
  #storeName

  constructor(dbName = 'async-vfs-runtime', storeName = 'inodes') {
    this.#dbName = dbName
    this.#storeName = storeName
  }

  #db() {
    if (this.#dbPromise == null) {
      this.#dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.#dbName, 1)
        req.onupgradeneeded = () => {
          req.result.createObjectStore(this.#storeName, { keyPath: 'ino' })
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      })
    }
    return this.#dbPromise
  }

  async #tx(mode, fn) {
    const db = await this.#db()
    return new Promise((resolve, reject) => {
      const tx = db.transaction(this.#storeName, mode)
      const store = tx.objectStore(this.#storeName)
      let result
      const req = fn(store)
      if (req != null) {
        req.onsuccess = () => (result = req.result)
        req.onerror = () => reject(req.error)
      }
      tx.oncomplete = () => resolve(result)
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction error'))
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
    })
  }

  async load() {
    return (await this.#tx('readonly', (s) => s.getAll())) ?? []
  }
  async put(record) {
    await this.#tx('readwrite', (s) => s.put(record))
  }
  async delete(ino) {
    await this.#tx('readwrite', (s) => s.delete(ino))
  }
}
