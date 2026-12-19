// Open VSXギャラリーNode拡張のVSIX取得先解決（node-extensions.tsから
// 使う純粋関数）。
//
// Open VSX APIの実測（2026-12-19）:
// - universal版のみの拡張: GET /api/<pub>/<name>/<version> の
//   targetPlatform は "universal"、files.download は
//   /api/<pub>/<name>/<version>/file/<pub>.<name>-<version>.vsix
// - プラットフォーム別版のみの拡張: 同URLは任意のプラットフォーム
//   （例: alpine-arm64）を返し、files.download は
//   /api/<pub>/<name>/<platform>/<version>/file/
//   <pub>.<name>-<version>@<platform>.vsix 形式。プラットフォーム
//   無しの素のファイル名URLは404になる
// - プラットフォーム指定はパス形式 /api/<pub>/<name>/<platform>/
//   <version>（?targetPlatform= クエリは効かない）。無い組み合わせは
//   404で error フィールド付きJSONが返る
//
// code-staticの実行環境はブラウザWorker上の自前Nodeで、ネイティブ
// バイナリは原則動かない（ELFはx86-64 blinkのみ）。そのため
// universal版を優先し、プラットフォーム別しか無い場合はlinux-x64
// （blinkで動く可能性が残る唯一の組み合わせ）を選ぶ。

/** 試すtargetPlatformの優先順。 */
export const GALLERY_TARGET_PLATFORMS = ['universal', 'linux-x64']

/** メタデータ取得URL。 */
export function galleryMetadataUrl(publisher, name, version, platform) {
  const base =
    `https://open-vsx.org/api/${encodeURIComponent(publisher)}/` +
    `${encodeURIComponent(name)}`
  return platform === 'universal'
    ? `${base}/${encodeURIComponent(version)}`
    : `${base}/${encodeURIComponent(platform)}/${encodeURIComponent(version)}`
}

/**
 * メタデータ応答からVSIXダウンロードURLを取り出す。
 * 期待したプラットフォームと一致し、open-vsx.org配下のhttps URLで
 * ある場合のみ返す（想定外応答で任意URLを取得しないため）。
 */
export function galleryDownloadUrl(metadata, platform) {
  if (metadata == null || typeof metadata !== 'object') return null
  if (metadata.error != null) return null
  if (metadata.targetPlatform !== platform) return null
  const download = metadata.files?.download
  if (typeof download !== 'string') return null
  let url
  try {
    url = new URL(download)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.hostname !== 'open-vsx.org') {
    return null
  }
  return url.href
}

/** サイズガード判定。size不明（null）は取得時上限に委ねる。 */
export function galleryVsixTooLarge(sizeBytes, maxBytes) {
  return (
    typeof sizeBytes === 'number' &&
    Number.isFinite(sizeBytes) &&
    sizeBytes > maxBytes
  )
}
