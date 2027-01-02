// オフライン一括ダウンロードの OPFS 保存に関する純ロジック
// （索引キー生成・差分判定・索引書き込みの直列化）。
// ブラウザAPIには触れず、OPFSストア（opfs-cache-core.js、
// フェーズ1担当）の readIndex / writeIndexAtomic を注入して使う。
// 実行側は src/core/offline-cache.ts。設計は docs/cache-zip-design.md
// §1・§2・§4。

/**
 * 一括ダウンロード対象1件（offline-cache-core.js の OfflineTarget）。
 * @typedef {object} OfflineTargetLike
 * @property {string} url 取得URL
 * @property {string} [category]
 * @property {string} [label]
 * @property {number} [bytes] 既知のサイズ。不明なら省略
 * @property {string} [sha256] 既知のSHA-256（小文字hex）
 * @property {string} [cacheName] 専用キャッシュの論理名（PySide6 wheel等）
 */

/**
 * OPFS索引エントリ（index.json の entries 値）。
 * @typedef {object} OpfsCacheEntry
 * @property {string} sha256 本文のSHA-256（小文字hex）
 * @property {number} bytes 本文サイズ
 * @property {string} contentType 配信時のContent-Type
 * @property {string} source 保存経路（'bulk' / 'zip'）
 * @property {string} savedAt 保存日時（ISO 8601）
 * @property {string} version 保存時のビルドversion
 */

/**
 * OPFS索引キー「<区分>/<キー>」を作る。
 * - 専用キャッシュ分（cacheName指定）: 区分はその論理名。
 *   キーは同一オリジンなら相対パス、他オリジンなら絶対URL
 * - 同一オリジン: `app/<相対パス>`（pages.devルートと
 *   github.ioサブパスでキーが変わらないよう baseHref 相対にする。
 *   パスはURLのpercent-encodingのまま保持する）
 * - 他オリジン（CDN）: `toolchain/<絶対URL>`（query含む）
 * @param {OfflineTargetLike} target
 * @param {string} baseHref document.baseURI 相当
 * @returns {string}
 */
export function opfsCacheKey(target, baseHref) {
  const url = new URL(target.url)
  const base = new URL(baseHref)
  let relative = null
  if (url.origin === base.origin) {
    const baseDir = base.pathname.slice(0, base.pathname.lastIndexOf('/') + 1)
    relative = url.pathname.startsWith(baseDir)
      ? url.pathname.slice(baseDir.length)
      : url.pathname.replace(/^\//, '')
    if (relative === '') relative = 'index.html'
    relative += url.search
  }
  if (target.cacheName) {
    // PySide6 wheelの専用キャッシュ名は版ハッシュ付きだが、OPFS区分は
    // cache.zip（build-cache-zip.mjs）と揃えて論理名 pyside6 にする
    const category = target.cacheName.startsWith('pyside6-')
      ? 'pyside6'
      : target.cacheName
    return `${category}/${relative ?? target.url}`
  }
  if (relative != null) return `app/${relative}`
  return `toolchain/${target.url}`
}

/**
 * OPFS索引エントリが対象の既知ハッシュ・サイズと一致するか
 * （差分判定。設計§4-1）。
 * - 既知SHA-256があればハッシュ一致が必須（bytes既知ならサイズも）
 * - ハッシュ不明ならbytes一致で判定し、bytesも不明なら存在で判定する
 *   （同一サイズのまま内容が変わった場合は検出できない。
 *   同一オリジン分は offline-manifest の sha256 が入れば解消する）
 * @param {OpfsCacheEntry | undefined | null} entry
 * @param {OfflineTargetLike} target
 * @returns {boolean}
 */
export function opfsEntryMatchesTarget(entry, target) {
  if (entry == null || typeof entry.sha256 !== 'string' || entry.sha256 === '') {
    return false
  }
  if (target.sha256 != null) {
    if (entry.sha256 !== target.sha256) return false
    return target.bytes == null || entry.bytes === target.bytes
  }
  if (target.bytes != null) return entry.bytes === target.bytes
  return true
}

/**
 * 索引へ保存するContent-Typeを決める。拡張子から分かる型
 * （fallbackMime が octet-stream 以外）を優先し、SPAフォールバック
 * HTML等の誤ったヘッダを掴んでもモジュールimportやwasmコンパイルが
 * 弾かれないようにする。拡張子で分からないものは取得時のヘッダを
 * そのまま使い、無ければ application/octet-stream。
 * @param {string | null | undefined} headerValue 取得時のContent-Type
 * @param {string} url 対象URL（拡張子判定用）
 * @param {(path: string) => string} fallbackMime 拡張子→MIME（mime.ts）
 * @returns {string}
 */
export function pickOpfsContentType(headerValue, url, fallbackMime) {
  let pathname = url
  try {
    pathname = new URL(url).pathname
  } catch {
    // 相対パス等はそのまま拡張子判定に使う
  }
  const byExtension = fallbackMime(pathname)
  if (byExtension !== 'application/octet-stream') return byExtension
  const header = headerValue?.trim()
  return header ? header : 'application/octet-stream'
}

/**
 * OPFS索引エントリを組み立てる。
 * @param {OpfsCacheEntry} entry
 * @returns {OpfsCacheEntry}
 */
export function buildOpfsEntry(entry) {
  return {
    sha256: entry.sha256,
    bytes: entry.bytes,
    contentType: entry.contentType,
    source: entry.source,
    savedAt: entry.savedAt,
    version: entry.version
  }
}

/**
 * OPFS索引の書き込み直列化とバッチflush。
 *
 * 本文オブジェクトを書き終えた対象から add() で索引エントリを
 * 受け取り、flushEvery 件ごとにまとめて writeIndexAtomic する
 * （1件ごとに数百KBの索引全体を書かないため）。flush時は索引を
 * 再読して自分の変更分をマージするので、実行中にSWのGCや
 * zip適用が書いた分を上書きで消さない。
 *
 * 途中失敗・キャンセル時は flush() を呼べば保存済み分だけが
 * 索引に残る。flush失敗時は変更分を保持したまま例外を投げ、
 * 次の flush() で再試行できる（索引が指す本文が欠ける状態は
 * 作らない。本文は add() の前に書き終えている前提）。
 */
export class OpfsIndexWriter {
  #readIndex
  #writeIndexAtomic
  #flushEvery
  #onFlush
  /** @type {Map<string, OpfsCacheEntry>} 現在の索引（未flush分含む） */
  #entries
  /** @type {Map<string, {entry: OpfsCacheEntry, label: string}>} */
  #dirty = new Map()
  /** @type {Set<string>} 索引ファイルへ書き込み済みのキー */
  #persisted
  #chain = Promise.resolve()
  #wrote = false

  /**
   * @param {object} options
   * @param {() => Promise<{format: number, entries: Record<string, OpfsCacheEntry>} | null>} options.readIndex
   * @param {(index: {format: 1, entries: Record<string, OpfsCacheEntry>}) => Promise<void>} options.writeIndexAtomic
   * @param {Record<string, OpfsCacheEntry>} [options.initialEntries] 開始時点の索引
   * @param {number} [options.flushEvery] 何件ごとに索引を書くか
   * @param {(keys: string[]) => void} [options.onFlush] 索引書き込み完了キー通知（重複削除用）
   */
  constructor(options) {
    this.#readIndex = options.readIndex
    this.#writeIndexAtomic = options.writeIndexAtomic
    this.#flushEvery = Math.max(1, options.flushEvery ?? 25)
    this.#onFlush = options.onFlush
    this.#entries = new Map(Object.entries(options.initialEntries ?? {}))
    this.#persisted = new Set(this.#entries.keys())
  }

  /** 索引を1回でも書き込んだか（SWへの再読通知要否）。 */
  get wroteIndex() {
    return this.#wrote
  }

  /** 未flushの変更が残っているか。 */
  get hasDirty() {
    return this.#dirty.size > 0
  }

  /**
   * 現在の索引エントリ（未flush分含む）。
   * @param {string} key
   * @returns {OpfsCacheEntry | undefined}
   */
  entryFor(key) {
    return this.#entries.get(key)
  }

  /**
   * そのキーのエントリが索引ファイルへ書き込み済みか。
   * @param {string} key
   * @returns {boolean}
   */
  isPersisted(key) {
    return this.#persisted.has(key) && !this.#dirty.has(key)
  }

  /** 未flush分のキーと表示名（最終flush失敗時の失敗一覧用）。 */
  dirtyLabels() {
    return [...this.#dirty.entries()].map(([key, value]) => ({
      key,
      label: value.label
    }))
  }

  /**
   * 保存完了した対象のエントリを登録する。本文オブジェクトは
   * 呼び出し前に書き終えていること。flushEvery 件に達したら
   * 索引を書き、その完了（または失敗）を返す。
   * @param {string} key
   * @param {OpfsCacheEntry} entry
   * @param {string} label 失敗一覧用の表示名
   * @returns {Promise<void>}
   */
  add(key, entry, label) {
    this.#entries.set(key, entry)
    this.#dirty.set(key, { entry, label })
    this.#persisted.delete(key)
    if (this.#dirty.size >= this.#flushEvery) return this.flush()
    return Promise.resolve()
  }

  /**
   * 未flush分を索引へ書く。並行呼び出しは直列化される。
   * 失敗時は変更分を保持して例外を投げる。
   * @returns {Promise<void>}
   */
  flush() {
    const run = this.#chain.then(() => this.#flushOnce())
    // 次のflushが失敗で止まらないよう、チェーン自体は継続させる
    this.#chain = run.catch(() => {})
    return run
  }

  async #flushOnce() {
    if (this.#dirty.size === 0) return
    const snapshot = new Map(this.#dirty)
    const fresh = await this.#readIndex()
    const merged = { ...(fresh?.entries ?? {}) }
    for (const [key, value] of snapshot) merged[key] = value.entry
    await this.#writeIndexAtomic({ format: 1, entries: merged })
    this.#wrote = true
    // flush中にaddされた分は未flushのまま残し、索引表示へ重ねる
    this.#entries = new Map(Object.entries(merged))
    for (const [key, value] of this.#dirty) {
      if (snapshot.get(key)?.entry === value.entry) {
        this.#dirty.delete(key)
      } else {
        this.#entries.set(key, value.entry)
      }
    }
    this.#persisted = new Set(Object.keys(merged))
    for (const key of this.#dirty.keys()) this.#persisted.delete(key)
    this.#onFlush?.([...snapshot.keys()])
  }
}
