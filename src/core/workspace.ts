import {
  initVfs,
  seedWorkspaceMissingFiles,
  type InitVfsOptions,
  type InitVfsResult
} from './vfs'

export {
  BASHRC_PATH,
  BASH_HISTORY_PATH,
  HOME_DIR,
  REAL_WORKSPACE_DIR,
  WORKSPACE_DIR,
  WORKSPACE_FILE,
  shellFileSystem
} from './vfs'

// 初期ファイル群は src/sample-workspace/ 配下の実ファイルとして定義し、
// ビルド時に文字列として取り込む。ドットファイルも漏れないよう
// 明示パターンを併記する（現行サンプルにドットファイルはない）
const sampleModules = import.meta.glob<string>(
  ['../sample-workspace/**/*', '../sample-workspace/**/.*'],
  { query: '?raw', import: 'default', eager: true }
)

const SAMPLE_FILES: Record<string, string> = Object.fromEntries(
  Object.entries(sampleModules)
    .map(([path, content]) => [path.replace('../sample-workspace/', ''), content])
    .sort(([a], [b]) => a.localeCompare(b))
)

/** ZenFSを初期化し、オーバーレイFSプロバイダを登録する。workbench初期化前に呼ぶ。 */
export async function initWorkspace(
  options: InitVfsOptions = {}
): Promise<InitVfsResult> {
  return initVfs(SAMPLE_FILES, options)
}

/**
 * サンプルのうち存在しないファイルだけを投入する（既存は上書きしない）。
 * 初回clone失敗時のフォールバック用で、clone残骸フォルダがあっても投入する。
 */
export async function seedSampleWorkspace(): Promise<void> {
  await seedWorkspaceMissingFiles(SAMPLE_FILES)
}
