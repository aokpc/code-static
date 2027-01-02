// opfs-cache-core.js の型宣言。

export interface OpfsCacheEntry {
  /** 本文の SHA-256（小文字hex）。 */
  sha256: string
  /** 本文バイト数。 */
  bytes: number
  /** 配信時 Content-Type。 */
  contentType: string
  /** 保存経路（'bulk' / 'zip' 等）。 */
  source: string
  /** 保存日時（ISO 8601）。 */
  savedAt: string
  /** 保存時のビルド version。 */
  version: string
}

export interface OpfsCacheIndex {
  format: number
  /** キーは "<区分>/<キー>"（app=相対パス、toolchain=絶対URL）。 */
  entries: Record<string, OpfsCacheEntry>
}

export interface OpfsCacheStore {
  /** OPFS が使えるか（専用dir作成＋書き込み確認）。結果はキャッシュされる。 */
  probe(): Promise<boolean>
  /**
   * キャッシュしたディレクトリハンドルを捨てる。復旧ページ等が
   * 専用dirを外部削除した後に呼ぶ（SWは索引強制再読時に呼ぶ）。
   */
  resetHandles(): void
  /** 索引を読む。無ければ空索引、全候補破損時は例外。 */
  readIndex(): Promise<OpfsCacheIndex>
  /**
   * 索引を原子的置換で書く（move()、非対応時は二重スロット）。
   * ロックを取らないため、通常は updateIndex 経由で使う。
   */
  writeIndexAtomic(index: OpfsCacheIndex): Promise<void>
  /**
   * ロック付き索引更新。Web Locks 直列化＋ロック内再読マージ。
   * mutator は entries 複製を書き換えるか新しい entries を返す。
   * mutator 内から updateIndex / removeEntries / gc を呼ばないこと。
   */
  updateIndex(
    mutator: (
      entries: Record<string, OpfsCacheEntry>
    ) =>
      | Record<string, OpfsCacheEntry>
      | void
      | Promise<Record<string, OpfsCacheEntry> | void>
  ): Promise<OpfsCacheIndex>
  /**
   * 本文オブジェクトを書く。同一 sha256・同一サイズがあれば省略。
   * ハッシュ照合は呼び出し側の責務。
   */
  putObject(
    sha256: string,
    data: Blob | ArrayBuffer | Uint8Array
  ): Promise<{ written: boolean; bytes: number }>
  /** 本文オブジェクトがあるか。bytes 指定時はサイズ一致も見る。 */
  hasObject(sha256: string, bytes?: number): Promise<boolean>
  /** 本文オブジェクトの File。無ければ null。 */
  getObjectFile(sha256: string): Promise<File | null>
  /** 索引エントリを外す（本文は gc で消える）。外したキーを返す。 */
  removeEntries(keys: string[]): Promise<string[]>
  /** 本文が欠けている（無い／サイズ不一致）エントリのキー一覧。 */
  findMissingEntries(index?: OpfsCacheIndex): Promise<string[]>
  /**
   * 未参照オブジェクトを削除する。索引未登録の書き込み直後本文を
   * 守るため、最終更新が graceMs 以内のものは残す（既定60秒）。
   */
  gc(options?: { graceMs?: number }): Promise<{
    removedObjects: number
    removedBytes: number
    keptObjects: number
  }>
}

export declare const OPFS_CACHE_DIR: string
export declare const OPFS_CACHE_LOCK_NAME: string
export declare const OPFS_CACHE_UPDATED_MESSAGE: string
export declare const OPFS_CACHE_INDEX_FORMAT: number

export declare function opfsCacheKey(category: string, key: string): string

export declare function parseOpfsCacheKey(
  indexKey: string
): { category: string; key: string } | null

export declare function sha256Hex(
  data: Blob | ArrayBuffer | Uint8Array
): Promise<string>

export declare function normalizeOpfsCacheIndex(
  value: unknown
): OpfsCacheIndex | null

export declare function createOpfsCacheStore(options?: {
  getRoot?: () => Promise<FileSystemDirectoryHandle>
  locks?: {
    request: (
      name: string,
      options: object,
      callback: () => Promise<unknown>
    ) => Promise<unknown>
  } | null
  now?: () => number
}): OpfsCacheStore
