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
    assetPath: 'cli-tools/code-static-cli-tools_1.1+debian13_amd64.deb',
    fileName: 'code-static-cli-tools_1.1+debian13_amd64.deb',
    bytes: 3_090_398,
    sha256:
      '152c99c31eb752ac8ada70a04480af7c10e519efc517c27b24fa97b02d11a156',
    since: 1
  },
  {
    assetPath: 'demos/code-static-demos-1.1.0.zip',
    fileName: 'code-static-demos-1.1.0.zip',
    bytes: 1_052_838,
    sha256:
      'a4c6a7e4db8832c4619f8928a4dd957b731f2121c7616f9ab1986534a5974cd2',
    // 世代3: サーボスライダー複合デモ追加。完了済みプロファイルにも
    // 新しいdemos zipが一度届く
    since: 3
  },
  {
    assetPath: 'feature-docs/code-static-feature-docs-1.0.0.zip',
    fileName: 'code-static-feature-docs-1.0.0.zip',
    bytes: 40_178,
    sha256:
      'f4a3cfe04d41b239090f29186291fbc7ca605bd0cd40a688fcf1c4b4842201df',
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
