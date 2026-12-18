// .vsix / .zip / .deb 簡易カスタムエディタの純粋ロジック。
// 種別判定・zip展開先・エントリパスの安全性判定だけを持ち、
// FSやUIには触らない（単体テスト対象）。

/**
 * ファイルパスから種別を判定する。対象外は null。
 * @param {string} path
 * @returns {'vsix' | 'zip' | 'deb' | null}
 */
export function archiveKind(path) {
  const lower = path.toLowerCase()
  if (lower.endsWith('.vsix')) return 'vsix'
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.deb')) return 'deb'
  return null
}

/**
 * zipの展開先ディレクトリ。元ファイルと同じディレクトリ配下の
 * 「<拡張子を除いたファイル名>_unzipped」とする（元ファイルの隣に
 * 中身が散らからず、既存フォルダとも衝突しにくい）。
 * @param {string} zipPath
 * @returns {string}
 */
export function zipDestDir(zipPath) {
  const slash = zipPath.lastIndexOf('/')
  const dir = slash >= 0 ? zipPath.slice(0, slash) : ''
  const base = slash >= 0 ? zipPath.slice(slash + 1) : zipPath
  const stem = base.replace(/\.zip$/i, '') || 'archive'
  return `${dir}/${stem}_unzipped`
}

/**
 * zipエントリ名を展開先配下の相対パスへ正規化する。
 * パストラバーサル（..、絶対パス、ドライブレター）を含むものは
 * null を返して拒否する。バックスラッシュ区切り（Windows製zip）は
 * スラッシュへ寄せてから判定する。
 * @param {string} name
 * @returns {string | null}
 */
export function safeEntryPath(name) {
  const normalized = name.replace(/\\/g, '/')
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized)
  ) {
    return null
  }
  const parts = []
  for (const part of normalized.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  return parts.length > 0 ? parts.join('/') : null
}
