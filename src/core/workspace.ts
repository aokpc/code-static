import {
  initVfs,
  seedWorkspaceIfEmpty,
  seedWorkspaceMissingFiles,
  type InitVfsOptions,
  type InitVfsResult
} from './vfs'
import { ensureAvfsFiles } from './avfs-files'

export {
  BASHRC_PATH,
  BASH_HISTORY_PATH,
  HOME_DIR,
  REAL_WORKSPACE_DIR,
  WORKSPACE_DIR,
  WORKSPACE_FILE,
  shellFileSystem
} from './vfs'

/**
 * ZenFSを初期化し、オーバーレイFSプロバイダを登録する。
 * workbench初期化前に呼ぶ。
 *
 * 初期ファイル群（sample-workspace）は同梱 zip
 * （public/avfs-files/）から取得し、guest スタブ・Python シムと
 * 一緒に実 FS の管理ディレクトリへ展開する（avfs-files.ts）。
 * シード投入は展開後に行う（ワークスペースが空のときだけ。
 * 編集内容は上書きしない）。zip 取得に失敗しても起動は続ける
 * （シード・guest・シムが欠けるだけ）。
 */
export async function initWorkspace(
  options: InitVfsOptions = {}
): Promise<InitVfsResult> {
  const result = await initVfs({}, options)
  const sampleFiles = await ensureAvfsFiles()
    .then((r) => r.sampleFiles)
    .catch((e) => {
      console.warn(
        `avfs-files: unavailable (${e instanceof Error ? e.message : e})`
      )
      return {}
    })
  // ?initgitrepo= 初回clone時は投入せず、直下はclone先フォルダのみ
  if (!(result.firstLaunch && options.skipSeedIfFirstLaunch === true)) {
    await seedWorkspaceIfEmpty(sampleFiles)
  }
  return result
}

/**
 * サンプルのうち存在しないファイルだけを投入する（既存は上書きしない）。
 * 初回clone失敗時のフォールバック用で、clone残骸フォルダがあっても投入する。
 */
export async function seedSampleWorkspace(): Promise<void> {
  const { sampleFiles } = await ensureAvfsFiles()
  await seedWorkspaceMissingFiles(sampleFiles)
}
