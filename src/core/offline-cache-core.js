// オフライン一括ダウンロードの純ロジック（対象リスト生成・差分判定・
// 容量集計）。ブラウザAPI（Cache Storage / fetch / VSCode）には触れず、
// tests/avfs/offline-cache.test.js で直接検証できる形にする。
// 実行側は src/core/offline-cache.ts、固定URL定義は
// src/core/toolchain.ts、同一オリジン資産一覧はビルド時に
// vite.config.ts が offline-manifest.json へ書き出す。

/**
 * 一括ダウンロード対象1件。
 * @typedef {object} OfflineTarget
 * @property {string} url 取得URL（キャッシュキーと一致させる）
 * @property {string} category カテゴリID（表示名は実行側で解決）
 * @property {string} [label] 進捗・失敗一覧用の表示名
 * @property {number} [bytes] 既知のサイズ。不明なら省略
 * @property {string} [sha256] 既知のSHA-256（小文字hex）
 * @property {string} [cacheName] 指定時はSW経由でなくこのキャッシュへ直接putする
 */

/** ビルド成果物一覧ファイル名（dist直下）。 */
export const OFFLINE_MANIFEST_FILE = 'offline-manifest.json'

// offline-manifest.json から除く同一オリジンファイル。
// - coi-serviceworker.js: SW自体。ブラウザが更新確認で取得する
// - _headers: Cloudflare Pages設定。配信されない
// - offline-manifest.json: 自分自身
// - drive-auth / dropbox-auth / privacy: SW素通しページ。
//   キャッシュへ入れてもSWが横取りしないため意味が無い
// - corresponding-source/: PySide6対応ソース（約74MB）。
//   オフライン起動には不要で容量が大きい
// recovery.htmlは除外しない: SWがnetwork-first＋OPFS/Cache
// フォールバックで配信するため、明示保存（OPFS）に入れておかないと
// Cache Storage消去後にオフラインで復旧ページ自体が開けなくなる
const EXCLUDED_PATHS = new Set([
  'coi-serviceworker.js',
  '_headers',
  OFFLINE_MANIFEST_FILE,
  'drive-auth.html',
  'dropbox-auth.html',
  'privacy.html'
])

/** offline-manifest.json の対象外パスか。 */
export function isOfflineManifestExcluded(path) {
  if (EXCLUDED_PATHS.has(path)) return true
  return path.split('/').includes('corresponding-source')
}

/** SHA-256（小文字hex 64桁）として妥当か。 */
export function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/**
 * distファイル一覧（相対パス＋bytes＋任意でsha256）から
 * offline-manifest.json の中身を作る。除外対象を取り除き、パス順に並べる。
 * sha256 は妥当な形式のものだけ載せる（欠落manifestも読める後方互換は
 * parseOfflineManifest 側で担保する）。
 * @param {string} version ビルドバージョン
 * @param {{path: string, bytes: number, sha256?: string}[]} files
 */
export function buildOfflineManifest(version, files) {
  const byPath = new Map()
  for (const file of files) {
    if (isOfflineManifestExcluded(file.path)) continue
    byPath.set(file.path, {
      path: file.path,
      bytes: file.bytes,
      ...(isSha256Hex(file.sha256) ? { sha256: file.sha256 } : {})
    })
  }
  return {
    version,
    files: [...byPath.values()].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0
    )
  }
}

/**
 * offline-manifest.json の中身を検証する。不正なら null。
 * 除外対象が混ざっていても取り除いて返す（古い生成物への防御）。
 * sha256 は欠落を許す（旧形式manifestの後方互換）が、
 * 存在して形式が不正なものは全体を不正とする。
 * @param {unknown} value
 * @returns {{version: string,
 *   files: {path: string, bytes: number, sha256?: string}[]} | null}
 */
export function parseOfflineManifest(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  if (typeof record.version !== 'string' || !Array.isArray(record.files)) {
    return null
  }
  const files = []
  for (const entry of record.files) {
    if (entry == null || typeof entry !== 'object') return null
    const { path, bytes, sha256 } =
      /** @type {Record<string, unknown>} */ (entry)
    if (typeof path !== 'string' || path === '') return null
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
      return null
    }
    if (sha256 !== undefined && !isSha256Hex(sha256)) return null
    if (isOfflineManifestExcluded(path)) continue
    files.push({
      path,
      bytes,
      ...(sha256 === undefined ? {} : { sha256 })
    })
  }
  return { version: record.version, files }
}

/**
 * URL重複を取り除く。先勝ちだが、bytes / sha256 / label / cacheName が
 * 先行側に無く後続側にある場合は補う（固定リストと動的列挙の重なり用）。
 * @param {OfflineTarget[]} targets
 * @returns {OfflineTarget[]}
 */
export function dedupeOfflineTargets(targets) {
  const byUrl = new Map()
  for (const target of targets) {
    const existing = byUrl.get(target.url)
    if (existing == null) {
      byUrl.set(target.url, { ...target })
      continue
    }
    existing.bytes ??= target.bytes
    existing.sha256 ??= target.sha256
    existing.label ??= target.label
    existing.cacheName ??= target.cacheName
  }
  return [...byUrl.values()]
}

/**
 * カテゴリ別・全体の件数と容量を集計する。bytes不明の対象は
 * 件数だけ数え、容量は既知分の合計（下限）になる。
 * @param {OfflineTarget[]} targets
 * @param {Set<string>} cachedUrls 取得済みURL集合
 */
export function summarizeOfflineTargets(targets, cachedUrls) {
  const categories = []
  const byCategory = new Map()
  const blank = (category) => ({
    category,
    total: 0,
    totalBytes: 0,
    totalUnknown: 0,
    cached: 0,
    cachedBytes: 0,
    cachedUnknown: 0,
    pending: 0,
    pendingBytes: 0,
    pendingUnknown: 0
  })
  const totals = blank('')
  for (const target of targets) {
    let row = byCategory.get(target.category)
    if (row == null) {
      row = blank(target.category)
      byCategory.set(target.category, row)
      categories.push(row)
    }
    const cached = cachedUrls.has(target.url)
    for (const acc of [row, totals]) {
      acc.total++
      if (target.bytes == null) acc.totalUnknown++
      else acc.totalBytes += target.bytes
      if (cached) {
        acc.cached++
        if (target.bytes == null) acc.cachedUnknown++
        else acc.cachedBytes += target.bytes
      } else {
        acc.pending++
        if (target.bytes == null) acc.pendingUnknown++
        else acc.pendingBytes += target.bytes
      }
    }
  }
  return { categories, totals }
}

/**
 * 未取得分だけを返す（差分取得の対象）。
 * @param {OfflineTarget[]} targets
 * @param {Set<string>} cachedUrls
 * @returns {OfflineTarget[]}
 */
export function selectPendingTargets(targets, cachedUrls) {
  return targets.filter((target) => !cachedUrls.has(target.url))
}

/**
 * jsDelivr data API の平坦一覧（{files: [{name, size}]}) から
 * 指定prefix配下だけを取り出す。pathは先頭スラッシュ無し。
 * @param {unknown} value
 * @param {string[]} prefixes 例: ['/dist/typeshed-fallback/']
 * @returns {{path: string, size: number}[]}
 */
export function parseJsdelivrListing(value, prefixes) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return []
  }
  const files = /** @type {Record<string, unknown>} */ (value).files
  if (!Array.isArray(files)) return []
  const out = []
  for (const entry of files) {
    if (entry == null || typeof entry !== 'object') continue
    const { name, size } = /** @type {Record<string, unknown>} */ (entry)
    if (typeof name !== 'string') continue
    if (!prefixes.some((prefix) => name.startsWith(prefix))) continue
    out.push({
      path: name.replace(/^\//, ''),
      size: typeof size === 'number' && Number.isFinite(size) ? size : 0
    })
  }
  return out
}

/**
 * Pyodide lock（pyodide-lock.json）から指定パッケージと依存閉包を解決する。
 * @param {unknown} lock
 * @param {string[]} names
 * @returns {{packages: {name: string, fileName: string, sha256?: string}[],
 *            missing: string[]}}
 */
export function resolvePyodideLockPackages(lock, names) {
  const packages = []
  const missing = []
  const table =
    lock != null && typeof lock === 'object' && !Array.isArray(lock)
      ? /** @type {Record<string, unknown>} */ (lock).packages
      : null
  const seen = new Set()
  const visit = (name) => {
    if (seen.has(name)) return
    seen.add(name)
    const entry =
      table != null && typeof table === 'object' && !Array.isArray(table)
        ? /** @type {Record<string, unknown>} */ (table)[name]
        : null
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) {
      missing.push(name)
      return
    }
    const record = /** @type {Record<string, unknown>} */ (entry)
    if (typeof record.file_name !== 'string' || record.file_name === '') {
      missing.push(name)
      return
    }
    packages.push({
      name,
      fileName: record.file_name,
      sha256:
        typeof record.sha256 === 'string' ? record.sha256 : undefined
    })
    const depends = Array.isArray(record.depends) ? record.depends : []
    for (const dep of depends) {
      if (typeof dep === 'string') visit(dep)
    }
  }
  for (const name of names) visit(name)
  return { packages, missing }
}

/**
 * Arduino manifest（@horang-corp/avr-gcc-wasm assets/manifest.json）から
 * 取得すべき相対パス一覧（CDNベース相対）を作る。
 * ヘッダは assets/fs<path>、オブジェクト・ライブラリは assets<path>。
 * manifest自体・リンカスクリプト・core_abi.o（manifest未収録だが
 * コンパイルWorkerが取得する）も含める。ツール本体（tools/*.mjs|wasm）は
 * 固定リスト側（toolchain.ts）で持つ。
 * @param {{headerFiles?: string[],
 *          objectGroups?: Record<string, string[]>,
 *          libs?: string[]}} manifest
 * @returns {string[]}
 */
export function arduinoManifestAssetPaths(manifest) {
  const paths = new Set([
    'assets/manifest.json',
    'assets/ldscripts/avr5.xn',
    'assets/objects/core_abi.o'
  ])
  for (const path of manifest.headerFiles ?? []) {
    paths.add(`assets/fs${path}`)
  }
  for (const group of Object.values(manifest.objectGroups ?? {})) {
    for (const path of group) paths.add(`assets${path}`)
  }
  for (const path of manifest.libs ?? []) {
    paths.add(`assets${path}`)
  }
  return [...paths]
}

/** バイト数を短く表示する（1024進、KB/MB/GB）。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = units[0]
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024
    unit = units[i]
  }
  const text = value >= 100 ? value.toFixed(0) : value.toFixed(1)
  return `${text.replace(/\.0$/, '')} ${unit}`
}
