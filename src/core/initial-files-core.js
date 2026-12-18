// 初回起動FSへの遅延追加ファイル。
//
// 初期FSの実体には含めず、起動後に通知を出しながら同一オリジンから
// 取得し、~/workspace/<file> へファイルとして追加する。deb / zip の
// 展開はここでは行わない（利用者が dpkg -i / unzip する）。
// 生成は scripts/build-cli-tools-deb.py と scripts/build-demos-zip.py。

export const INITIAL_FILES = [
  {
    assetPath: 'cli-tools/browser-ide-cli-tools_1.1+debian13_amd64.deb',
    fileName: 'browser-ide-cli-tools_1.1+debian13_amd64.deb',
    bytes: 3_090_406,
    sha256:
      'ba5d72f8c76f3805f887bbc6bed98b15fe3e6eff40fc5e2d27c7f930ff62502e'
  },
  {
    assetPath: 'demos/browser-ide-demos-1.0.0.zip',
    fileName: 'browser-ide-demos-1.0.0.zip',
    bytes: 1_048_229,
    sha256:
      'dbf295424ce820a15ccd07aae90c7d7f39c2b648c9671dc5aa4a486e54fac447'
  }
]

/**
 * 追加要否を決める。
 * completed（完了マーカーあり）なら、ファイルが削除されていても
 * 何もしない。未完了なら既存ファイルを除いた不足分だけを返す。
 */
export function initialFilesToDownload({ completed, existingFileNames }) {
  if (completed) return []
  const existing = new Set(existingFileNames)
  return INITIAL_FILES.filter((file) => !existing.has(file.fileName))
}
