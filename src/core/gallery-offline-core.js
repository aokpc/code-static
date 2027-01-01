// ギャラリー（Open VSX）Web拡張のオフライン用キャッシュの純粋ロジック。
// 本体は gallery-offline.ts（列挙・一括取得）と本体SW
// （public/coi-serviceworker.js の galleryCacheFirst）。
//
// ギャラリーWeb拡張の実体はローカルに保存されず、起動・有効化のたびに
// resourceUrlTemplate（src/core/setup.ts）で
// https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}
// から取得される。URLにバージョンが入るため、専用Cache Storageへ
// cache-firstで保存すれば陳腐化の心配なくオフラインで使える。

/**
 * ギャラリー拡張資源の専用キャッシュ名。
 * 本体SW（public/coi-serviceworker.js の GALLERY_CACHE）と一致させること。
 * Webview用SWの code-static-gallery-webview-v1 とは別キャッシュ
 * （あちらはMIME付け直し済み応答を保持する）。
 */
export const GALLERY_EXTENSION_CACHE = 'code-static-gallery-extensions-v1'

export const GALLERY_RESOURCE_PREFIX = 'https://open-vsx.org/vscode/unpkg/'

/**
 * 拡張ID（publisher.name）を分割する。publisherにドットは入らない
 * （VSCodeの命名規則）ため最初のドットで割る。不正ならnull。
 */
export function splitExtensionId(id) {
  if (typeof id !== 'string') return null
  const dot = id.indexOf('.')
  if (dot <= 0 || dot === id.length - 1) return null
  const publisher = id.slice(0, dot)
  const name = id.slice(dot + 1)
  if (/[\s/\\]/.test(publisher) || /[\s/\\]/.test(name)) return null
  return { publisher, name }
}

/**
 * インストール記録のlocationがギャラリー資源URLなら
 * publisher/name/versionを取り出す。そうでなければnull。
 * location例: https://open-vsx.org/vscode/unpkg/{pub}/{name}/{version}/extension
 */
export function parseGalleryLocation(location) {
  if (typeof location !== 'string') return null
  let url
  try {
    url = new URL(location)
  } catch {
    return null
  }
  if (url.origin !== 'https://open-vsx.org') return null
  const segments = url.pathname.split('/').filter((s) => s !== '')
  // ['vscode', 'unpkg', publisher, name, version, ...]
  if (segments[0] !== 'vscode' || segments[1] !== 'unpkg') return null
  const [publisher, name, version] = segments.slice(2, 5).map((s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  })
  if (!publisher || !name || !version) return null
  return { publisher, name, version }
}

/**
 * 拡張内ファイル（extension/配下の相対パス）の資源URL。
 * resourceUrlTemplateの {path} は extension/{relPath} になる。
 */
export function galleryResourceUrl(ref, relPath) {
  const encodedPath = relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  return (
    GALLERY_RESOURCE_PREFIX +
    `${encodeURIComponent(ref.publisher)}/${encodeURIComponent(ref.name)}/` +
    `${encodeURIComponent(ref.version)}/extension/${encodedPath}`
  )
}

/**
 * VSIX内エントリ名から資源の相対パスを取り出す。
 * extension/配下の通常ファイルだけが対象（extension.vsixmanifest等は
 * 実行時にunpkg経由で取得されない）。対象外・不正パスはnull。
 */
export function vsixEntryResourcePath(entryName) {
  if (typeof entryName !== 'string') return null
  // Windows製VSIXのバックスラッシュ区切りも受ける
  const normalized = entryName.replace(/\\/g, '/')
  if (!normalized.startsWith('extension/')) return null
  const relPath = normalized.slice('extension/'.length)
  if (relPath === '' || relPath.endsWith('/')) return null
  const segments = relPath.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  return relPath
}

/**
 * インストール記録（extensions.json）と記録バックアップから、
 * ギャラリーWeb拡張の一覧を作る。
 *
 * - 記録とバックアップはID（大小文字無視）で統合し、記録を優先する
 *   （バックアップは記録が消えた場合の復旧用で、通常は記録と一致する）
 * - 手動VSIX（locationがvsix-files配下）と自前管理分
 *   （storedIds: 手動VSIX・ギャラリー変換済みNode拡張。実体が
 *   IndexedDBにありオフライン可）は除く
 * - publisher/name/versionはlocationのURLを優先し、無ければ
 *   ID分割＋記録のversionで補う
 *
 * @param {Array<{id: string, version: string, location: string}>} records
 * @param {Array<{id: string, version: string, location: string}>} backups
 * @param {Iterable<string>} storedIds 自前管理分の拡張ID
 * @returns {Array<{id: string, publisher: string, name: string, version: string}>}
 */
export function mergeGalleryExtensionRefs(records, backups, storedIds) {
  const stored = new Set(
    [...storedIds].map((id) => String(id).toLowerCase())
  )
  const byId = new Map()
  // バックアップを先に入れ、記録で上書きする
  for (const entry of [...backups, ...records]) {
    if (entry == null || typeof entry.id !== 'string') continue
    byId.set(entry.id.toLowerCase(), entry)
  }
  const refs = []
  for (const entry of byId.values()) {
    if (stored.has(entry.id.toLowerCase())) continue
    const location = typeof entry.location === 'string' ? entry.location : ''
    if (location.includes('/vsix-files/')) continue
    const fromLocation = parseGalleryLocation(location)
    let ref = null
    if (fromLocation != null) {
      ref = { id: entry.id, ...fromLocation }
    } else if (location === '' || location === '(不明)') {
      const split = splitExtensionId(entry.id)
      const version = typeof entry.version === 'string' ? entry.version : ''
      if (split != null && version !== '' && version !== '(不明)') {
        ref = { id: entry.id, ...split, version }
      }
    }
    // locationがギャラリーでもvsix-filesでもない記録は対象外
    // （自前管理以外の入手元を誤って取得しない）
    if (ref != null) refs.push(ref)
  }
  refs.sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()))
  return refs
}
