// チャンク化保存バックエンド。
//
// 既存のレコードバックエンド（load/put/delete）をメタデータ用に使い、
// ファイルデータだけを固定サイズチャンクへ分割して別ストアへ置く。
// core は従来どおり inode レコード全体（data 込み）を put するが、
// ここで差分チャンクだけを書き、メタレコードには
// {chunked:{size, chunkSize, count}} を残す。これにより
// - 大きいファイルの 1 バイト書き換えで全体を書き直さない
// - 旧形式（data インライン）のレコードはそのまま読め、
//   次回 put でチャンク形式へ移行する（後方互換）
// が両立する。メモリ上の inode.data は依然として全体保持であり、
// 遅延読み込み（ページフォルト型）までは行わない（docs/backends.md 参照）。
//
// 書き込み順序は「チャンク → メタ」、削除は「メタ → チャンク」で、
// 途中クラッシュ時は孤児チャンクが残るだけでメタは壊れない。
// 孤児は gc() で回収できる。

export const DEFAULT_CHUNK_SIZE = 256 * 1024

function chunkKey(ino, index) {
  return `${ino}:${index}`
}

/** テスト・/tmp 用のメモリチャンクストア。 */
export class MemoryChunkStore {
  #chunks = new Map()
  async get(key) {
    const v = this.#chunks.get(key)
    return v == null ? null : v.slice()
  }
  async put(key, bytes) {
    this.#chunks.set(key, bytes.slice())
  }
  async delete(key) {
    this.#chunks.delete(key)
  }
  async keys() {
    return [...this.#chunks.keys()]
  }
  /** テスト用: 保存チャンク総数と合計バイト数。 */
  stats() {
    let bytes = 0
    for (const v of this.#chunks.values()) bytes += v.length
    return { count: this.#chunks.size, bytes }
  }
}

/**
 * IndexedDB チャンクストア。メタ用 DB とは別 DB にする
 * （既存 DB のバージョン上げを避けるため。原子性は上記の順序で担保）。
 */
export class IndexedDbChunkStore {
  #dbPromise = null
  #dbName
  #storeName = 'chunks'

  constructor(dbName = 'async-vfs-runtime-chunks') {
    this.#dbName = dbName
  }

  #db() {
    if (this.#dbPromise == null) {
      this.#dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.#dbName, 1)
        req.onupgradeneeded = () => {
          req.result.createObjectStore(this.#storeName)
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
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  }

  async get(key) {
    const v = await this.#tx('readonly', (s) => s.get(key))
    return v == null ? null : new Uint8Array(v)
  }
  async put(key, bytes) {
    await this.#tx('readwrite', (s) =>
      s.put(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), key))
  }
  async delete(key) {
    await this.#tx('readwrite', (s) => s.delete(key))
  }
  async keys() {
    return (await this.#tx('readonly', (s) => s.getAllKeys())) ?? []
  }
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export class ChunkedBackend {
  #meta
  #chunks
  #chunkSize
  #threshold
  // ino -> {count, hashes: Uint8Array[] 相当の前回チャンク内容}
  // 差分判定用。前回内容を保持する分メモリを使うため、
  // ハッシュではなく実体比較にしている（衝突回避を優先）。
  #lastChunks = new Map()
  #tails = new Map() // ino -> Promise（put/delete 直列化）

  /**
   * @param {{meta: object, chunks: object, chunkSize?: number, threshold?: number}}
   * threshold 未満のファイルはインライン保存のまま（小ファイルの
   * チャンク往復を避ける）。既定は chunkSize と同値。
   */
  constructor({ meta, chunks, chunkSize = DEFAULT_CHUNK_SIZE, threshold }) {
    this.#meta = meta
    this.#chunks = chunks
    this.#chunkSize = chunkSize
    this.#threshold = threshold ?? chunkSize
  }

  async load() {
    const records = await this.#meta.load()
    const out = []
    for (const rec of records) {
      if (rec.chunked == null) {
        out.push(rec) // 旧形式（インライン）そのまま
        continue
      }
      const { size, chunkSize, count } = rec.chunked
      if (!Number.isSafeInteger(size) || size < 0 ||
          !Number.isSafeInteger(chunkSize) || chunkSize <= 0 ||
          !Number.isSafeInteger(count) || count < 0) {
        throw new Error(
          `chunk metadata invalid: ino=${rec.ino} ` +
          `size=${size} chunkSize=${chunkSize} count=${count}`)
      }
      const data = new Uint8Array(size)
      const parts = []
      for (let i = 0; i < count; i++) {
        const offset = i * chunkSize
        const expected = Math.max(0, Math.min(chunkSize, size - offset))
        let part = await this.#chunks.get(chunkKey(rec.ino, i))
        if (part == null) {
          // チャンク欠落でFS全体を起動不能にしない。該当範囲は
          // ゼロ埋めで復旧し、次回putで実体へ書き戻す。
          console.warn(
            `chunk missing: ino=${rec.ino} index=${i}; ` +
            'zero-filling and continuing')
          part = new Uint8Array(expected)
        } else if (part.length !== expected) {
          // 書き込み途中の終了（リロード等）では「チャンク→メタ」の
          // 順序上、メタのsizeより大きいチャンクが残り得る。
          // そのままdata.setするとRangeError（offset is out of
          // bounds）で起動全体が失敗するため、メタのsizeへ切り詰める。
          // 短い場合も不足分はゼロのままにする。
          console.warn(
            `chunk size mismatch: ino=${rec.ino} index=${i} ` +
            `expected=${expected} actual=${part.length}; ` +
            'clamping to metadata size')
          part = part.slice(0, expected)
        }
        if (expected > 0) data.set(part, offset)
        parts.push(part)
      }
      this.#lastChunks.set(rec.ino, parts)
      const { chunked, ...rest } = rec
      out.push({
        ...rest,
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
      })
    }
    return out
  }

  async put(record) {
    return this.#enqueue(record.ino, () => this.#putInner(record))
  }

  #enqueue(ino, fn) {
    const prev = this.#tails.get(ino) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const tail = run.catch(() => {})
    this.#tails.set(ino, tail)
    tail.then(() => {
      if (this.#tails.get(ino) === tail) this.#tails.delete(ino)
    })
    return run
  }

  async #putInner(record) {
    const data = record.kind === 'file' && record.data != null
      ? new Uint8Array(record.data)
      : null
    if (data == null || data.length < this.#threshold) {
      // インライン保存。以前チャンク化されていたら掃除する。
      if (this.#lastChunks.has(record.ino)) {
        await this.#deleteChunks(record.ino, 0)
        this.#lastChunks.delete(record.ino)
      }
      await this.#meta.put(record)
      return
    }
    const count = Math.ceil(data.length / this.#chunkSize)
    const prev = this.#lastChunks.get(record.ino) ?? []
    const parts = []
    for (let i = 0; i < count; i++) {
      const part = data.slice(i * this.#chunkSize, (i + 1) * this.#chunkSize)
      parts.push(part)
      if (prev[i] == null || !bytesEqual(prev[i], part)) {
        await this.#chunks.put(chunkKey(record.ino, i), part)
      }
    }
    if (prev.length > count) await this.#deleteChunks(record.ino, count, prev.length)
    this.#lastChunks.set(record.ino, parts)
    const { data: _omit, ...meta } = record
    await this.#meta.put({
      ...meta,
      chunked: { size: data.length, chunkSize: this.#chunkSize, count }
    })
  }

  async #deleteChunks(ino, from, to) {
    if (to != null) {
      for (let i = from; i < to; i++) await this.#chunks.delete(chunkKey(ino, i))
      return
    }
    const prefix = `${ino}:`
    for (const key of await this.#chunks.keys()) {
      if (key.startsWith(prefix) && Number(key.slice(prefix.length)) >= from) {
        await this.#chunks.delete(key)
      }
    }
  }

  async delete(ino) {
    return this.#enqueue(ino, () => this.#deleteInner(ino))
  }

  async #deleteInner(ino) {
    await this.#meta.delete(ino)
    this.#lastChunks.delete(ino)
    await this.#deleteChunks(ino, 0)
  }

  /** メタから参照されていない孤児チャンクを回収する。 */
  async gc() {
    const records = await this.#meta.load()
    const live = new Set()
    for (const rec of records) {
      if (rec.chunked == null) continue
      for (let i = 0; i < rec.chunked.count; i++) live.add(chunkKey(rec.ino, i))
    }
    let removed = 0
    for (const key of await this.#chunks.keys()) {
      if (!live.has(key)) {
        await this.#chunks.delete(key)
        removed++
      }
    }
    return removed
  }
}
