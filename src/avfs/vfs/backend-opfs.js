// OPFS（Origin Private File System）バックエンド。
//
// デーモン Worker が sync access handle を所有・多重化する前提。
// sync access handle は専用 Worker でしか作れず、ファイルごとに排他
// ロックがかかるため、所有者はデーモン1つに限定し、ここで LRU
// キャッシュして開きっぱなしにする（上限超過で古いものから閉じる）。
// sync handle が使えない環境（メインスレッド等）では
// createWritable / getFile の非同期経路へフォールバックする。
// OPFS 自体が無い環境では OpfsBackend.open() が null を返し、
// 呼び出し側が IndexedDB 等へ明示的にフォールバックする。
//
// 配置: <root>/<name>/records/ino-<ino>.bin、<root>/<name>/chunks/<key>.bin
// staticode統合（第1.5段階）では name='code-static-home' を使う。
// IndexedDBからの移行は行わない（新規開始。旧browser-ide-homeは無変更）。
// レコード符号化: [4B BE ヘッダ長][JSON メタ][data バイト列]

const MAX_OPEN_HANDLES = 32

function encodeRecord(record) {
  const { data, ...meta } = record
  const header = new TextEncoder().encode(JSON.stringify(meta))
  const body = data != null ? new Uint8Array(data) : new Uint8Array(0)
  const out = new Uint8Array(4 + header.length + body.length)
  new DataView(out.buffer).setUint32(0, header.length)
  out.set(header, 4)
  out.set(body, 4 + header.length)
  return out
}

function decodeRecord(bytes) {
  if (bytes.length < 4) {
    throw new Error(`record too short: ${bytes.length} bytes`)
  }
  const headerLen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
  if (headerLen > bytes.length - 4) {
    throw new Error(
      `record header out of bounds: header=${headerLen} total=${bytes.length}`)
  }
  const meta = JSON.parse(
    new TextDecoder().decode(bytes.slice(4, 4 + headerLen)))
  const body = bytes.slice(4 + headerLen)
  if (meta.kind === 'file' && meta.chunked == null) {
    meta.data = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
  }
  return meta
}

export class OpfsBackend {
  #root
  #name
  #dirs = null // {records, chunks}
  #handles = new Map() // path -> sync access handle（LRU順）
  #syncAvailable = null
  #locked = false // 別タブが sync handle を所有（読みは非同期経路へ）
  #pendingRecords = new Map() // locked 時の書き込み先（このタブ内のみ）
  #pendingChunks = new Map()
  #deletedInos = new Set()

  /** rootHandle: OPFS ルートの FileSystemDirectoryHandle（モック注入可） */
  constructor(rootHandle, { name = 'async-vfs-runtime' } = {}) {
    this.#root = rootHandle
    this.#name = name
  }

  /**
   * OPFS を開く。使えない環境では null（例外にしない）。
   * 理由が要る場合は openWithReason を使う。
   */
  static async open(options = {}) {
    const { backend } = await OpfsBackend.openWithReason(options)
    return backend
  }

  static async openWithReason({ name } = {}) {
    const storage = globalThis.navigator?.storage
    if (storage?.getDirectory == null) {
      return { backend: null, reason: 'navigator.storage.getDirectory unavailable' }
    }
    try {
      const root = await storage.getDirectory()
      return { backend: new OpfsBackend(root, { name }), reason: null }
    } catch (e) {
      return { backend: null, reason: `OPFS open failed: ${e?.message ?? e}` }
    }
  }

  get syncHandleAvailable() {
    return this.#syncAvailable
  }

  get name() {
    return this.#name
  }

  /**
   * 実作成テスト。APIの有無だけでは判定できない環境（Safariプライベート等）で
   * 実際にディレクトリ・ファイル・sync access handleの作成、書き込み、
   * 読み戻し、削除まで通るかを確認する。失敗時は例外を投げ、呼び出し側が
   * IndexedDBへフォールバックする。sync handleが無い環境も失敗扱いにする
   * （デーモンWorker所有のsync handleが本バックエンドの前提のため）。
   */
  async probe() {
    const { records } = await this.#ensureDirs()
    const probeName = `.probe-${Math.random().toString(36).slice(2)}`
    const payload = new TextEncoder().encode('code-static-opfs-probe')
    try {
      await this.#writeFile(records, probeName, payload)
      if (this.#syncAvailable !== true) {
        throw new Error('OPFS sync access handle unavailable')
      }
      if (this.#locked) {
        const e = new Error('OPFS is locked by another tab')
        e.name = 'NoModificationAllowedError'
        throw e
      }
      const read = await this.#readFile(records, probeName)
      if (read.length !== payload.length ||
          read.some((byte, i) => byte !== payload[i])) {
        throw new Error('OPFS probe readback mismatch')
      }
    } finally {
      await this.#removeFile(records, 'r', probeName).catch(() => {})
    }
  }

  /** 別タブ所有の sync handle ロックに当たったか（読み共有モード）。 */
  get lockedByOtherTab() {
    return this.#locked
  }

  async #ensureDirs() {
    if (this.#dirs != null) return this.#dirs
    const base = await this.#root.getDirectoryHandle(this.#name, { create: true })
    const records = await base.getDirectoryHandle('records', { create: true })
    const chunks = await base.getDirectoryHandle('chunks', { create: true })
    this.#dirs = { base, records, chunks }
    return this.#dirs
  }

  async #syncHandle(dir, fileName) {
    const key = `${dir === (await this.#ensureDirs()).records ? 'r' : 'c'}:${fileName}`
    const cached = this.#handles.get(key)
    if (cached != null) {
      this.#handles.delete(key)
      this.#handles.set(key, cached) // LRU 更新
      return cached
    }
    const fileHandle = await dir.getFileHandle(fileName, { create: true })
    if (typeof fileHandle.createSyncAccessHandle !== 'function') {
      this.#syncAvailable = false
      return null
    }
    let handle
    try {
      handle = await fileHandle.createSyncAccessHandle()
    } catch (e) {
      // 別タブのデーモンが sync handle を所有している場合。
      // 読み取りは getFile の非同期経路で成立する（マルチタブ読み共有）。
      // 書き込みは createWritable 側の排他に委ねる。
      if (e?.name === 'NoModificationAllowedError') {
        this.#locked = true
        this.#syncAvailable = false
        return null
      }
      throw e
    }
    this.#syncAvailable = true
    this.#handles.set(key, handle)
    while (this.#handles.size > MAX_OPEN_HANDLES) {
      const [oldKey, oldHandle] = this.#handles.entries().next().value
      this.#handles.delete(oldKey)
      try { oldHandle.close() } catch { /* 既に閉じている */ }
    }
    return handle
  }

  async #writeFile(dir, fileName, bytes) {
    const sync = await this.#syncHandle(dir, fileName)
    if (sync != null) {
      sync.truncate(0)
      if (bytes.length > 0) sync.write(bytes, { at: 0 })
      sync.flush()
      return
    }
    const fileHandle = await dir.getFileHandle(fileName, { create: true })
    const writable = await fileHandle.createWritable()
    await writable.write(bytes)
    await writable.close()
  }

  async #readFile(dir, fileName) {
    const sync = await this.#syncHandle(dir, fileName)
    if (sync != null) {
      const size = sync.getSize()
      const buf = new Uint8Array(size)
      if (size > 0) sync.read(buf, { at: 0 })
      return buf
    }
    const fileHandle = await dir.getFileHandle(fileName)
    const file = await fileHandle.getFile()
    return new Uint8Array(await file.arrayBuffer())
  }

  async #removeFile(dir, kind, fileName) {
    const key = `${kind}:${fileName}`
    const cached = this.#handles.get(key)
    if (cached != null) {
      this.#handles.delete(key)
      try { cached.close() } catch { /* ignore */ }
    }
    try {
      await dir.removeEntry(fileName)
    } catch (e) {
      if (e?.name !== 'NotFoundError') throw e
    }
  }

  async #listFiles(dir) {
    const names = []
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'file') names.push(name)
    }
    return names
  }

  // --- レコードバックエンド interface ---

  async load() {
    const { records } = await this.#ensureDirs()
    const out = []
    for (const name of await this.#listFiles(records)) {
      if (!name.startsWith('ino-')) continue
      const bytes = await this.#readFile(records, name)
      if (bytes.length === 0) continue // 作成直後の空ファイル
      try {
        out.push(decodeRecord(bytes))
      } catch (e) {
        // 書き込み途中の終了で壊れたレコード1件のためにFS全体を
        // 起動不能（IndexedDBフォールバック）にしない。実体は
        // 消さずに残し、そのレコードだけ読み飛ばす。
        console.warn(
          `OPFS record unreadable, skipping ${name}: ${e?.message ?? e}`)
      }
    }
    // locked（別タブ所有）時の自タブ書き込みを重ねる
    const byIno = new Map(out.map((r) => [r.ino, r]))
    for (const ino of this.#deletedInos) byIno.delete(ino)
    for (const [ino, rec] of this.#pendingRecords) byIno.set(ino, rec)
    return [...byIno.values()]
  }

  async put(record) {
    if (this.#locked) {
      this.#deletedInos.delete(record.ino)
      this.#pendingRecords.set(record.ino, record)
      return
    }
    const { records } = await this.#ensureDirs()
    await this.#writeFile(records, `ino-${record.ino}.bin`, encodeRecord(record))
  }

  async delete(ino) {
    if (this.#locked) {
      this.#pendingRecords.delete(ino)
      this.#deletedInos.add(ino)
      return
    }
    const { records } = await this.#ensureDirs()
    await this.#removeFile(records, 'r', `ino-${ino}.bin`)
  }

  // --- チャンクストア interface（ChunkedBackend 用） ---

  get chunkStore() {
    const self = this
    return {
      async get(key) {
        if (self.#pendingChunks.has(key)) return self.#pendingChunks.get(key)
        const { chunks } = await self.#ensureDirs()
        const name = `${key.replace(':', '-')}.bin`
        try {
          await chunks.getFileHandle(name)
        } catch (e) {
          if (e?.name === 'NotFoundError') return null
          throw e
        }
        return self.#readFile(chunks, name)
      },
      async put(key, bytes) {
        if (self.#locked) { self.#pendingChunks.set(key, bytes); return }
        const { chunks } = await self.#ensureDirs()
        await self.#writeFile(chunks, `${key.replace(':', '-')}.bin`, bytes)
      },
      async delete(key) {
        if (self.#locked) { self.#pendingChunks.delete(key); return }
        const { chunks } = await self.#ensureDirs()
        await self.#removeFile(chunks, 'c', `${key.replace(':', '-')}.bin`)
      },
      async keys() {
        const { chunks } = await self.#ensureDirs()
        const keys = new Set((await self.#listFiles(chunks))
          .filter((n) => n.endsWith('.bin'))
          .map((n) => n.slice(0, -4).replace('-', ':')))
        for (const key of self.#pendingChunks.keys()) keys.add(key)
        return [...keys]
      }
    }
  }

  /** 開いている sync handle を全て閉じる（デーモン終了時）。 */
  close() {
    for (const handle of this.#handles.values()) {
      try { handle.close() } catch { /* ignore */ }
    }
    this.#handles.clear()
  }
}
