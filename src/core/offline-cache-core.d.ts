// offline-cache-core.js の型宣言。

export interface OfflineTarget {
  /** 取得URL（キャッシュキーと一致させる）。 */
  url: string
  /** カテゴリID（表示名は実行側で解決）。 */
  category: string
  /** 進捗・失敗一覧用の表示名。 */
  label?: string
  /** 既知のサイズ。不明なら省略。 */
  bytes?: number
  /** 既知のSHA-256（小文字hex）。 */
  sha256?: string
  /** 指定時はSW経由でなくこのキャッシュへ直接putする。 */
  cacheName?: string
}

export interface OfflineManifestFile {
  path: string
  bytes: number
  /** 本文のSHA-256（小文字hex）。旧形式manifestでは欠落する。 */
  sha256?: string
}

export interface OfflineManifest {
  version: string
  files: OfflineManifestFile[]
}

export interface OfflineCategorySummary {
  category: string
  total: number
  totalBytes: number
  totalUnknown: number
  cached: number
  cachedBytes: number
  cachedUnknown: number
  pending: number
  pendingBytes: number
  pendingUnknown: number
}

export declare const OFFLINE_MANIFEST_FILE: string

export declare function isOfflineManifestExcluded(path: string): boolean

export declare function isSha256Hex(value: unknown): value is string

export declare function buildOfflineManifest(
  version: string,
  files: OfflineManifestFile[]
): OfflineManifest

export declare function parseOfflineManifest(
  value: unknown
): OfflineManifest | null

export declare function dedupeOfflineTargets(
  targets: OfflineTarget[]
): OfflineTarget[]

export declare function summarizeOfflineTargets(
  targets: OfflineTarget[],
  cachedUrls: Set<string>
): { categories: OfflineCategorySummary[]; totals: OfflineCategorySummary }

export declare function selectPendingTargets(
  targets: OfflineTarget[],
  cachedUrls: Set<string>
): OfflineTarget[]

export declare function parseJsdelivrListing(
  value: unknown,
  prefixes: string[]
): { path: string; size: number }[]

export declare function resolvePyodideLockPackages(
  lock: unknown,
  names: string[]
): {
  packages: { name: string; fileName: string; sha256?: string }[]
  missing: string[]
}

export declare function arduinoManifestAssetPaths(manifest: {
  headerFiles?: string[]
  objectGroups?: Record<string, string[]>
  libs?: string[]
}): string[]

export declare function formatBytes(bytes: number): string
