// 初回起動FSへの遅延追加ファイル。
//
// 初期FSの実体には含めず、起動後に通知を出しながら同一オリジンから
// 取得し、~/workspace/<file> へファイルとして追加する。deb / zip の
// 展開はここでは行わない（利用者が dpkg -i / unzip する）。
// 生成は scripts/build-cli-tools-deb.py、scripts/build-demos-zip.py、
// scripts/build-feature-docs-zip.py。
//
// since は追加世代。完了済みプロファイル（completedVersion が
// その世代以上）には再配布しない。後から世代を上げてファイルを追加
// すると、完了済みプロファイルにも新しい世代の分だけ一度届き、
// 削除済みの旧世代ファイルは再追加されない。

export const INITIAL_FILES = [
  {
    assetPath: 'cli-tools/browser-ide-cli-tools_1.1+debian13_amd64.deb',
    fileName: 'browser-ide-cli-tools_1.1+debian13_amd64.deb',
    bytes: 3_090_406,
    sha256:
      'ba5d72f8c76f3805f887bbc6bed98b15fe3e6eff40fc5e2d27c7f930ff62502e',
    since: 1
  },
  {
    assetPath: 'demos/browser-ide-demos-1.0.0.zip',
    fileName: 'browser-ide-demos-1.0.0.zip',
    bytes: 1_048_229,
    sha256:
      'dbf295424ce820a15ccd07aae90c7d7f39c2b648c9671dc5aa4a486e54fac447',
    since: 1
  },
  {
    assetPath: 'feature-docs/browser-ide-feature-docs-1.0.0.zip',
    fileName: 'browser-ide-feature-docs-1.0.0.zip',
    bytes: 38_907,
    sha256:
      '63e2a1e12c67282c58027371ffa900dcef2ca5c24b20bf6087fe6cf5f6bd7fe8',
    since: 2
  }
]

/** 現在の最新世代。完了マーカーへこの値を記録する。 */
export const INITIAL_FILES_VERSION = Math.max(
  ...INITIAL_FILES.map((file) => file.since)
)

/**
 * 追加要否を決める。
 * completedVersion 以下の世代は、ファイルが削除されていても
 * 何もしない。それより新しい世代のうち、既存ファイルを除いた
 * 不足分だけを返す。
 */
export function initialFilesToDownload({ completedVersion, existingFileNames }) {
  const existing = new Set(existingFileNames)
  return INITIAL_FILES.filter(
    (file) => file.since > completedVersion && !existing.has(file.fileName)
  )
}
