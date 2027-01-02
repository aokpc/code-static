// opfs-cache-core.js（フェーズ1担当が実装中）の仮型宣言。
// 共通契約: OPFS dir code-static-cache/、
// objects/<sha256先頭2桁>/<sha256>、
// index.json {format:1, entries:{"<区分>/<キー>": OpfsCacheEntry}}。
// 実装がマージされたら本宣言は実装側の型に合わせて調整する
// （フェーズ2はこの契約でimportする形に書いてある）。

export interface OpfsCacheEntry {
  sha256: string
  bytes: number
  contentType: string
  /** 保存経路（'bulk' / 'zip'）。 */
  source: string
  /** 保存日時（ISO 8601）。 */
  savedAt: string
  /** 保存時のビルドversion。 */
  version: string
}

export interface OpfsCacheIndex {
  format: 1
  entries: Record<string, OpfsCacheEntry>
}

/** OPFS専用dirが使えるか（API有無・書き込み可否のprobe）。 */
export declare function probe(): Promise<boolean>

/** 索引を読む。未作成なら空の索引（またはnull）を返す想定。 */
export declare function readIndex(): Promise<OpfsCacheIndex | null>

/** 索引を原子的置換で書く。 */
export declare function writeIndexAtomic(
  index: OpfsCacheIndex
): Promise<void>

/**
 * 本文オブジェクトを書く。sha256は本文のSHA-256（呼び出し側で
 * 照合済み）。既存オブジェクトの省略判定は hasObject 側で行う。
 */
export declare function putObject(
  sha256: string,
  data: Uint8Array
): Promise<void>

/** 本文オブジェクトが存在するか。 */
export declare function hasObject(sha256: string): Promise<boolean>

/** 本文オブジェクトのFileを返す。無ければnull。 */
export declare function getObjectFile(
  sha256: string
): Promise<File | null>

/** 索引エントリを取り除く（本文はgc対象になる）。 */
export declare function removeEntries(keys: string[]): Promise<void>

/** 索引から参照されていない本文オブジェクトを削除する。 */
export declare function gc(): Promise<void>
