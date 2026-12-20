// avfs 同梱ファイル（C guest スタブ / Python シム / 初期 FS シード）。
//
// 従来は JS が ?raw で取り込んで FS へ供給していたが、zip として
// 同一オリジンに置き、起動時に SHA-256 照合して実 FS の管理
// ディレクトリへ展開する方式へ移した。生成は
// scripts/build-avfs-files-zip.py。内容を変えたら version を上げて
// 再生成し、bytes / sha256 を更新すること。

export const AVFS_FILES = {
  version: '1.2.19',
  assetPath: 'avfs-files/code-static-avfs-files-1.2.19.zip',
  bytes: 211405,
  sha256:
    'fe35f3aab9d7566771e429a1dc8fa9aaeff4463e7a59140df9018904121f0e71',
  // 実 FS 上の展開先。guest/ python-shim/ sample-workspace/ と
  // manifest.json（展開済みマーカー）が入る
  managedDir: '/home/user/.local/avfs-files'
}

// 実 FS 上の展開先サブディレクトリ。Python シム＋型スタブ（.pyi）と
// C guest スタブはここが実体で、Pyright の extraPaths や
// /usr/include 等のシンボリックリンクはこの実 path を指す
export const AVFS_PYTHON_SHIM_DIR = `${AVFS_FILES.managedDir}/python-shim`
export const AVFS_GUEST_DIR = `${AVFS_FILES.managedDir}/guest`
// PySide6 公式 .pyi の展開先（native 有効時のみ取得して書く）
export const AVFS_PYSIDE6_STUBS_DIR =
  `${AVFS_FILES.managedDir}/pyside6-stubs`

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

/**
 * C guest スタブ（guest/ 配下のファイル名 -> /usr 配下の提供 path 群）。
 * デーモンが rootfs 上層の実ファイルとして配置し、clangd は
 * /usr/include 配下のヘッダを実 path のまま読み込んで供給する。
 */
export const GUEST_STUB_FILES = {
  'termios.h': ['/include/termios.h', '/share/avfs-guest/termios.h'],
  'termios.c': ['/share/avfs-guest/termios.c'],
  'spawn.h': ['/include/spawn.h', '/share/avfs-guest/spawn.h'],
  'spawn.c': ['/share/avfs-guest/spawn.c'],
  'sys/wait.h': ['/include/sys/wait.h', '/share/avfs-guest/sys/wait.h'],
  'wayland-client.h': [
    '/include/wayland-client.h', '/share/avfs-guest/wayland-client.h'
  ],
  'wayland-client.c': ['/share/avfs-guest/wayland-client.c'],
  'wayland-egl.h': [
    '/include/wayland-egl.h', '/share/avfs-guest/wayland-egl.h'
  ],
  'egl.h': ['/include/EGL/egl.h', '/share/avfs-guest/egl.h'],
  'egl.c': ['/share/avfs-guest/egl.c'],
  'gl.h': ['/include/GLES2/gl2.h', '/share/avfs-guest/gl.h'],
  'socket.h': ['/include/socket.h', '/share/avfs-guest/socket.h'],
  'socket.c': ['/share/avfs-guest/socket.c']
}
