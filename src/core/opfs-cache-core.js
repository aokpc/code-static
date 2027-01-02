// OPFS 明示保存キャッシュのストア（cache.zip 設計 §2）。
//
// ページ（コマンドパレット一括ダウンロード）・復旧ページ・Service Worker
// の3者が共有する素JS。import を持たず、export は
// `export const/function/class 名前` の形だけにすること。SW
// （public/coi-serviceworker.js）へは vite.config.ts がこのファイルの
// 本文を IIFE 化して注入する（importScripts は使わない。注入方式は
// ツールチェーンURL・MIME表と同じ）。復旧ページはインライン完結のため
// 必要な部分を写す前提で、ここが正本になる。
//
// 配置: OPFS ルート直下 code-static-cache/
//   index.json                  索引 {format:1, generation, entries:{...}}
//                               （generation は二重スロットとの新旧判定用）
//   index-a.json / index-b.json move() 非対応環境の二重スロット代替
//   objects/<sha256先頭2桁>/<sha256>  本文（内容アドレス）
//
// 索引キー: "<区分>/<キー>"。区分 app は同一オリジン相対パス、
// toolchain は絶対URL、その他専用キャッシュは既存論理名を区分にする。
// エントリ: {sha256, bytes, contentType, source, savedAt, version}
//
// 書き込み規約:
// - 本文オブジェクトを索引より先に書き終える（putObject → updateIndex）。
//   索引が指す本文が欠ける状態を作らない
// - 索引更新は updateIndex 経由（Web Locks 直列化＋ロック内再読マージ）。
//   writeIndexAtomic はロックを取らない低レベルAPIで、updateIndex の
//   内部と単体テスト以外から直接呼ばないこと
// - gc はロック内で未参照オブジェクトを消す。ただし putObject 直後で
//   まだ索引に載っていない本文を消さないよう、既定で猶予期間
//   （最終更新から60秒）内のオブジェクトは残す

/** OPFS ルート直下の専用ディレクトリ名。 */
export const OPFS_CACHE_DIR = 'code-static-cache'

/** 索引更新を直列化する Web Locks の名前。 */
export const OPFS_CACHE_LOCK_NAME = 'code-static-cache-index'

/**
 * 索引更新後にページ→SW へ送る postMessage の type。
 * SW はこれを受けてメモリ索引を再読する（設計 §3）。
 */
export const OPFS_CACHE_UPDATED_MESSAGE = 'code-static-opfs-cache-updated'

/** 索引フォーマット版数。 */
export const OPFS_CACHE_INDEX_FORMAT = 1

const INDEX_FILE = 'index.json'
const INDEX_SLOT_FILES = ['index-a.json', 'index-b.json']
const OBJECTS_DIR = 'objects'
const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * @typedef {object} OpfsCacheEntry
 * @property {string} sha256 本文の SHA-256（小文字hex）
 * @property {number} bytes 本文バイト数
 * @property {string} contentType 配信時 Content-Type
 * @property {string} source 保存経路（'bulk' / 'zip' 等）
 * @property {string} savedAt 保存日時（ISO 8601）
 * @property {string} version 保存時のビルド version
 */

/**
 * @typedef {object} OpfsCacheIndex
 * @property {number} format
 * @property {Record<string, OpfsCacheEntry>} entries
 */

/** 索引キーを作る（区分 + '/' + キー）。 */
export function opfsCacheKey(category, key) {
  return category + '/' + key
}

/**
 * 索引キーを区分とキーへ分ける。区分に '/' は含まれない前提で
 * 最初の '/' で割る（toolchain の絶対URL内の '/' はキー側に残る）。
 * @returns {{category: string, key: string} | null}
 */
export function parseOpfsCacheKey(indexKey) {
  if (typeof indexKey !== 'string') return null
  const slash = indexKey.indexOf('/')
  if (slash <= 0 || slash === indexKey.length - 1) return null
  return { category: indexKey.slice(0, slash), key: indexKey.slice(slash + 1) }
}

/** SHA-256（小文字hex）を計算する。 */
export async function sha256Hex(data) {
  const buffer =
    data instanceof ArrayBuffer
      ? data
      : ArrayBuffer.isView(data)
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : await data.arrayBuffer()
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

function isNotFound(error) {
  return error != null && error.name === 'NotFoundError'
}

/** エントリ1件を検証・正規化する。不正なら null。 */
function normalizeEntry(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  if (typeof record.sha256 !== 'string' || !SHA256_RE.test(record.sha256)) {
    return null
  }
  if (
    typeof record.bytes !== 'number' ||
    !Number.isFinite(record.bytes) ||
    record.bytes < 0
  ) {
    return null
  }
  return {
    sha256: record.sha256,
    bytes: record.bytes,
    contentType:
      typeof record.contentType === 'string' && record.contentType !== ''
        ? record.contentType
        : 'application/octet-stream',
    source: typeof record.source === 'string' ? record.source : '',
    savedAt: typeof record.savedAt === 'string' ? record.savedAt : '',
    version: typeof record.version === 'string' ? record.version : ''
  }
}

/**
 * 索引オブジェクトを検証・正規化する。不正なエントリは落とし、
 * 索引自体の形が壊れていれば null を返す。
 * @param {unknown} value
 * @returns {OpfsCacheIndex | null}
 */
export function normalizeOpfsCacheIndex(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.format !== OPFS_CACHE_INDEX_FORMAT) return null
  if (
    record.entries == null ||
    typeof record.entries !== 'object' ||
    Array.isArray(record.entries)
  ) {
    return null
  }
  const entries = {}
  for (const [key, entry] of Object.entries(
    /** @type {Record<string, unknown>} */ (record.entries)
  )) {
    if (parseOpfsCacheKey(key) == null) continue
    const normalized = normalizeEntry(entry)
    if (normalized != null) entries[key] = normalized
  }
  return { format: OPFS_CACHE_INDEX_FORMAT, entries }
}

/**
 * OPFS ストアを作る。
 *
 * @param {object} [options]
 * @param {() => Promise<FileSystemDirectoryHandle>} [options.getRoot]
 *   OPFS ルート取得。既定は navigator.storage.getDirectory。
 *   単体テストではフェイクFSを渡す
 * @param {{request: (name: string, options: object, callback: () => Promise<unknown>) => Promise<unknown>} | null} [options.locks]
 *   Web Locks。既定は navigator.locks（無ければ同一コンテキスト内
 *   キュー＋再読マージのみで許容する。設計 §2）
 * @param {() => number} [options.now] 現在時刻（テスト用）
 */
export function createOpfsCacheStore(options = {}) {
  const getRoot =
    options.getRoot ??
    (() => {
      if (
        typeof navigator === 'undefined' ||
        navigator.storage == null ||
        typeof navigator.storage.getDirectory !== 'function'
      ) {
        return Promise.reject(new Error('OPFS is not available'))
      }
      return navigator.storage.getDirectory()
    })
  const locks =
    options.locks !== undefined
      ? options.locks
      : typeof navigator !== 'undefined' && navigator.locks != null
        ? navigator.locks
        : null
  const now = options.now ?? (() => Date.now())

  let probePromise = null
  let localQueue = /** @type {Promise<unknown>} */ (Promise.resolve())

  // ディレクトリハンドルのキャッシュ。小ファイル連続取得
  // （Arduinoヘッダ等）で毎回ルートから辿ると非同期APIが5段になる
  // ため、解決済みハンドルを再利用する（実測で約4割速い）。
  // 復旧ページ等が専用dirごと消した場合は古いハンドルが残るため、
  // 書き込み失敗時に無効化し、外部削除を知った呼び出し側は
  // resetHandles() で明示的に捨てること
  let cachedRoot = null
  let cachedCacheDir = null
  let cachedObjectsDir = null
  const cachedShards = new Map()

  function resetHandles() {
    cachedRoot = null
    cachedCacheDir = null
    cachedObjectsDir = null
    cachedShards.clear()
  }

  async function cacheDir(create) {
    if (cachedCacheDir != null) return cachedCacheDir
    cachedRoot ??= await getRoot()
    const dir = await cachedRoot.getDirectoryHandle(OPFS_CACHE_DIR, {
      create: !!create
    })
    cachedCacheDir = dir
    return dir
  }

  async function objectsDir(create) {
    if (cachedObjectsDir != null) return cachedObjectsDir
    const dir = await cacheDir(create)
    const objects = await dir.getDirectoryHandle(OBJECTS_DIR, {
      create: !!create
    })
    cachedObjectsDir = objects
    return objects
  }

  async function objectDir(sha256, create) {
    const shardName = sha256.slice(0, 2)
    const cached = cachedShards.get(shardName)
    if (cached != null) return cached
    const objects = await objectsDir(create)
    const shard = await objects.getDirectoryHandle(shardName, {
      create: !!create
    })
    cachedShards.set(shardName, shard)
    return shard
  }

  function assertSha256(sha256) {
    if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
      throw new Error('invalid sha256: ' + String(sha256))
    }
  }

  /**
   * OPFS が使えるか確認する（専用dir作成＋小ファイル書き込み＋削除）。
   * Safari プライベート等、getDirectory は成功しても書けない環境を
   * ここで弾く。結果はこのストアの寿命内キャッシュする。
   * @returns {Promise<boolean>}
   */
  function probe() {
    probePromise ??= (async () => {
      try {
        const dir = await cacheDir(true)
        const name =
          '.probe-' + Math.random().toString(36).slice(2, 10)
        const handle = await dir.getFileHandle(name, { create: true })
        const writable = await handle.createWritable()
        await writable.write('ok')
        await writable.close()
        await dir.removeEntry(name).catch(() => {})
        return true
      } catch {
        resetHandles()
        return false
      }
    })()
    return probePromise
  }

  async function readIndexFile(dir, name) {
    let handle
    try {
      handle = await dir.getFileHandle(name)
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
    const file = await handle.getFile()
    const text = await file.text()
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return { corrupt: true, generation: -1, index: null }
    }
    const index = normalizeOpfsCacheIndex(parsed)
    if (index == null) return { corrupt: true, generation: -1, index: null }
    const generation =
      parsed != null &&
      typeof parsed === 'object' &&
      typeof parsed.generation === 'number' &&
      Number.isFinite(parsed.generation)
        ? parsed.generation
        : 0
    return { corrupt: false, generation, index }
  }

  async function readCandidates(dir) {
    const candidates = []
    for (const name of [INDEX_FILE, ...INDEX_SLOT_FILES]) {
      const candidate = await readIndexFile(dir, name)
      if (candidate != null) candidates.push({ name, ...candidate })
    }
    return candidates
  }

  /**
   * 索引を読む。専用dir・索引が無ければ空索引を返す。
   * index.json と二重スロット（index-a/b.json）のうち、世代番号が
   * 最大の正常な候補を採用する（同世代は index.json 優先）。
   * 全候補が壊れている場合は例外を投げる（空索引として扱うと
   * gc が全本文を消しかねないため、呼び出し側でフォールスルーする）。
   * @returns {Promise<OpfsCacheIndex>}
   */
  async function readIndex() {
    let dir
    try {
      dir = await cacheDir(false)
    } catch (error) {
      if (isNotFound(error)) {
        return { format: OPFS_CACHE_INDEX_FORMAT, entries: {} }
      }
      throw error
    }
    const candidates = await readCandidates(dir)
    const valid = candidates.filter((candidate) => !candidate.corrupt)
    if (valid.length > 0) {
      valid.sort(
        (a, b) =>
          b.generation - a.generation ||
          (a.name === INDEX_FILE ? -1 : b.name === INDEX_FILE ? 1 : 0)
      )
      return valid[0].index
    }
    if (candidates.length === 0) {
      return { format: OPFS_CACHE_INDEX_FORMAT, entries: {} }
    }
    throw new Error('opfs cache index is corrupt')
  }

  async function writeFileAtomic(dir, name, text) {
    // 一時ファイルへ書いて move() で置換する。move 非対応・失敗時は
    // false を返し、呼び出し側が二重スロットへ落とす
    const tmpName =
      name + '.tmp-' + Math.random().toString(36).slice(2, 10)
    const tmp = await dir.getFileHandle(tmpName, { create: true })
    try {
      const writable = await tmp.createWritable()
      await writable.write(text)
      await writable.close()
      const movable = /** @type {any} */ (tmp)
      if (typeof movable.move !== 'function') return false
      await movable.move(name)
      return true
    } catch {
      return false
    } finally {
      await dir.removeEntry(tmpName).catch(() => {})
    }
  }

  async function writeFileDirect(dir, name, text) {
    const handle = await dir.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    await writable.write(text)
    await writable.close()
  }

  /**
   * 索引を原子的置換で書く（ロックは取らない。updateIndex 経由が原則）。
   * move() が使えれば index.json を置換する。使えなければ世代番号付き
   * 二重スロットの古い側へ書く（書き込み途中で壊れても、もう一方の
   * スロットが残る）。世代番号は候補全体の最大値+1 で、index.json にも
   * 書くため、古いスロットが残っていても新旧判定を誤らない。
   * @param {OpfsCacheIndex} index
   */
  async function writeIndexAtomic(index) {
    const normalized = normalizeOpfsCacheIndex(index)
    if (normalized == null) throw new Error('invalid opfs cache index')
    try {
      await writeIndexAtomicInner(normalized)
    } catch (error) {
      // 外部削除で古いハンドルを掴んでいた可能性があるため捨てる
      resetHandles()
      throw error
    }
  }

  async function writeIndexAtomicInner(normalized) {
    const dir = await cacheDir(true)
    const candidates = await readCandidates(dir).catch(() => [])
    const generation =
      candidates
        .filter((candidate) => !candidate.corrupt)
        .reduce((max, candidate) => Math.max(max, candidate.generation), 0) +
      1
    const text = JSON.stringify({ ...normalized, generation })
    if (await writeFileAtomic(dir, INDEX_FILE, text)) {
      for (const name of INDEX_SLOT_FILES) {
        await dir.removeEntry(name).catch(() => {})
      }
      return
    }
    // 二重スロット代替: 最新スロットでない側へ書く
    const slots = candidates.filter(
      (candidate) => candidate.name !== INDEX_FILE && !candidate.corrupt
    )
    slots.sort((a, b) => b.generation - a.generation)
    const target =
      slots.length > 0 && slots[0].name === INDEX_SLOT_FILES[0]
        ? INDEX_SLOT_FILES[1]
        : INDEX_SLOT_FILES[0]
    await writeFileDirect(dir, target, text)
  }

  /**
   * ロック付き索引更新。ロック取得後に索引を再読し、mutator へ
   * entries の複製を渡す。mutator は複製を直接書き換えるか、
   * 新しい entries を返す。完了後に原子的置換で書き戻す。
   * mutator 内から updateIndex / removeEntries / gc を呼ぶと
   * デッドロックするため呼ばないこと（putObject は可）。
   *
   * @param {(entries: Record<string, OpfsCacheEntry>) =>
   *   (Record<string, OpfsCacheEntry> | void |
   *    Promise<Record<string, OpfsCacheEntry> | void>)} mutator
   * @returns {Promise<OpfsCacheIndex>} 書き戻した索引
   */
  function updateIndex(mutator) {
    const run = async () => {
      const current = await readIndex()
      const draft = {}
      for (const [key, entry] of Object.entries(current.entries)) {
        draft[key] = { ...entry }
      }
      const returned = await mutator(draft)
      const next = {
        format: OPFS_CACHE_INDEX_FORMAT,
        entries: /** @type {Record<string, OpfsCacheEntry>} */ (
          returned ?? draft
        )
      }
      await writeIndexAtomic(next)
      return normalizeOpfsCacheIndex(next)
    }
    // 同一コンテキスト内はキューで直列化し、コンテキスト間は
    // Web Locks で直列化する。ロック取得後の再読で、他コンテキストの
    // 更新を取りこぼさない（再読マージ）
    const queued = localQueue.then(() =>
      locks != null
        ? /** @type {Promise<OpfsCacheIndex>} */ (
            locks.request(OPFS_CACHE_LOCK_NAME, { mode: 'exclusive' }, run)
          )
        : run()
    )
    localQueue = queued.catch(() => {})
    return queued
  }

  /**
   * 本文オブジェクトを書く。既に同じ sha256・同じサイズの本文があれば
   * 書き込みを省略する。ハッシュ照合は呼び出し側の責務
   * （取得時に照合済みの本文を渡す前提）。
   * @param {string} sha256
   * @param {Blob | ArrayBuffer | Uint8Array} data
   * @returns {Promise<{written: boolean, bytes: number}>}
   */
  async function putObject(sha256, data) {
    assertSha256(sha256)
    const bytes =
      data instanceof Blob
        ? data.size
        : data instanceof ArrayBuffer
          ? data.byteLength
          : data.byteLength
    const existing = await getObjectFile(sha256).catch(() => null)
    if (existing != null && existing.size === bytes) {
      return { written: false, bytes }
    }
    const dir = await objectDir(sha256, true)
    const handle = await dir.getFileHandle(sha256, { create: true })
    try {
      const writable = await handle.createWritable()
      await writable.write(/** @type {any} */ (data))
      await writable.close()
    } catch (error) {
      // 並行書き込み（createWritable の排他）で失敗しても、
      // 同じ本文が既に書けていれば成功として扱う
      const after = await getObjectFile(sha256).catch(() => null)
      if (after != null && after.size === bytes) {
        return { written: false, bytes }
      }
      resetHandles()
      throw error
    }
    return { written: true, bytes }
  }

  /**
   * 本文オブジェクトの File を返す。無ければ null。
   * @param {string} sha256
   * @returns {Promise<File | null>}
   */
  async function getObjectFile(sha256) {
    assertSha256(sha256)
    try {
      const dir = await objectDir(sha256, false)
      const handle = await dir.getFileHandle(sha256)
      return await handle.getFile()
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  /**
   * 本文オブジェクトがあるか。bytes 指定時はサイズ一致も見る
   * （途中まで書かれた本文を「ある」と誤認しないため）。
   */
  async function hasObject(sha256, bytes) {
    const file = await getObjectFile(sha256).catch(() => null)
    if (file == null) return false
    return bytes == null || file.size === bytes
  }

  /**
   * 索引エントリを外す（本文は gc で消える）。
   * @param {string[]} keys 索引キー一覧
   * @returns {Promise<string[]>} 実際に外したキー
   */
  async function removeEntries(keys) {
    if (keys.length === 0) return []
    const removed = []
    await updateIndex((entries) => {
      for (const key of keys) {
        if (key in entries) {
          delete entries[key]
          removed.push(key)
        }
      }
    })
    return removed
  }

  /**
   * 索引が指す本文が欠けている（無い／サイズ不一致）エントリの
   * キーを返す。本文欠落検出用。
   * @param {OpfsCacheIndex} [index] 省略時は索引を読み直す
   * @returns {Promise<string[]>}
   */
  async function findMissingEntries(index) {
    const target = index ?? (await readIndex())
    const missing = []
    for (const [key, entry] of Object.entries(target.entries)) {
      if (!(await hasObject(entry.sha256, entry.bytes))) missing.push(key)
    }
    return missing
  }

  /**
   * 未参照オブジェクトを削除する。ロック内で索引を再読してから
   * 判定するため、他コンテキストの索引更新と競合しない。
   * putObject 直後で索引未登録の本文を守るため、最終更新が
   * graceMs 以内のオブジェクトは残す（既定60秒）。
   *
   * @param {object} [gcOptions]
   * @param {number} [gcOptions.graceMs]
   * @returns {Promise<{removedObjects: number, removedBytes: number,
   *   keptObjects: number}>}
   */
  function gc(gcOptions = {}) {
    const graceMs = gcOptions.graceMs ?? 60_000
    const run = async () => {
      const index = await readIndex()
      const referenced = new Set(
        Object.values(index.entries).map((entry) => entry.sha256)
      )
      let objects
      try {
        objects = await objectsDir(false)
      } catch (error) {
        if (isNotFound(error)) {
          return { removedObjects: 0, removedBytes: 0, keptObjects: 0 }
        }
        throw error
      }
      let removedObjects = 0
      let removedBytes = 0
      let keptObjects = 0
      const cutoff = now() - graceMs
      for await (const shard of objects.values()) {
        if (shard.kind !== 'directory') continue
        let shardEmpty = true
        for await (const handle of shard.values()) {
          if (handle.kind !== 'file') continue
          if (referenced.has(handle.name)) {
            keptObjects++
            shardEmpty = false
            continue
          }
          const file = await handle.getFile().catch(() => null)
          if (file == null) continue
          if (graceMs > 0 && file.lastModified > cutoff) {
            keptObjects++
            shardEmpty = false
            continue
          }
          await shard.removeEntry(handle.name).catch(() => {})
          removedObjects++
          removedBytes += file.size
        }
        if (shardEmpty) {
          await objects.removeEntry(shard.name).catch(() => {})
        }
      }
      // 索引の一時ファイル残骸も掃除する
      try {
        const dir = await cacheDir(false)
        for await (const handle of dir.values()) {
          if (
            handle.kind === 'file' &&
            handle.name.includes('.tmp-')
          ) {
            const file = await handle.getFile().catch(() => null)
            if (file != null && (graceMs <= 0 || file.lastModified <= cutoff)) {
              await dir.removeEntry(handle.name).catch(() => {})
            }
          }
        }
      } catch {
        // 一時ファイル掃除の失敗は gc 本体を失敗させない
      }
      return { removedObjects, removedBytes, keptObjects }
    }
    const queued = localQueue.then(() =>
      locks != null
        ? /** @type {ReturnType<typeof run>} */ (
            locks.request(OPFS_CACHE_LOCK_NAME, { mode: 'exclusive' }, run)
          )
        : run()
    )
    localQueue = queued.catch(() => {})
    return queued
  }

  return {
    probe,
    resetHandles,
    readIndex,
    writeIndexAtomic,
    updateIndex,
    putObject,
    hasObject,
    getObjectFile,
    removeEntries,
    findMissingEntries,
    gc
  }
}
