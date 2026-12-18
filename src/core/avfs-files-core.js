// avfs 同梱ファイル（C guest スタブ / Python シム / 初期 FS シード）。
//
// 従来は JS が ?raw で取り込んで FS へ供給していたが、zip として
// 同一オリジンに置き、起動時に SHA-256 照合して実 FS の管理
// ディレクトリへ展開する方式へ移した。生成は
// scripts/build-avfs-files-zip.py。内容を変えたら version を上げて
// 再生成し、bytes / sha256 を更新すること。

export const AVFS_FILES = {
  version: '1.0.0',
  assetPath: 'avfs-files/browser-ide-avfs-files-1.0.0.zip',
  bytes: 97401,
  sha256:
    '3dbcd8cc0ce84beacd5fdfc4337af101881d22b28ba95f09ff111cf15e626f05',
  // 実 FS 上の展開先。guest/ python-shim/ sample-workspace/ と
  // manifest.json（展開済みマーカー）が入る
  managedDir: '/home/user/.local/avfs-files'
}

/** 展開済みマーカーが現行 zip と一致するか。 */
export function isAvfsManifestCurrent(marker) {
  return marker != null &&
    marker.version === AVFS_FILES.version &&
    marker.zipSha256 === AVFS_FILES.sha256 &&
    marker.files != null &&
    typeof marker.files === 'object'
}

/**
 * 展開時のファイルごとの扱いを決める。
 * - existingHash が null（無い）: 'write'
 * - 既に新版と同一: 'keep'
 * - 旧マーカーの管理下で未変更: 'write'（新版へ更新）
 * - それ以外（利用者・apt 等が書き換えた）: 'skip-modified'
 *   上書きせず、マーカー側も旧ハッシュを残して次回も検出する
 */
export function avfsFileAction({ existingHash, markerHash, bundleHash }) {
  if (existingHash == null) return 'write'
  if (existingHash === bundleHash) return 'keep'
  if (markerHash != null && existingHash === markerHash) return 'write'
  return 'skip-modified'
}

/** manifest 内パスとして安全か（zip-slip 対策）。 */
export function isSafeAvfsPath(path) {
  return typeof path === 'string' &&
    /^[a-z0-9][a-z0-9._/-]*$/i.test(path) &&
    !path.includes('..') &&
    !path.includes('//')
}
