// ワークスペース（/workspace と /mnt/<名前>）から対象ファイルを集める共通処理。
import { EXCLUDE_DIRS, SYNC_MAX_FILES } from '../core/limits'
import { WORKSPACE_DIR, mountedFolders, zenfsPromises } from '../core/vfs'
import { walkZenfs } from '../core/walk'

const MAX_TOTAL_BYTES = 32 * 1024 * 1024

export function workspaceRoots(): string[] {
  return [WORKSPACE_DIR, ...mountedFolders()]
}

export interface CollectedFiles {
  /** 絶対パス -> テキスト内容 */
  files: Record<string, string>
  roots: string[]
}

/** 指定拡張子（ドット付き小文字）のテキストファイルを集める。 */
export async function collectWorkspaceFiles(
  extensions: string[],
  extraNames: string[] = []
): Promise<CollectedFiles> {
  const roots = workspaceRoots()
  const files: Record<string, string> = {}
  let total = 0
  let count = 0
  const decoder = new TextDecoder()

  for (const root of roots) {
    for await (const entry of walkZenfs(root, EXCLUDE_DIRS)) {
      if (entry.directory) continue
      const lower = entry.name.toLowerCase()
      const matched =
        extensions.some((ext) => lower.endsWith(ext)) ||
        extraNames.includes(entry.name)
      if (!matched) continue
      if (++count > SYNC_MAX_FILES) return { files, roots }
      try {
        // 巨大ファイルは読む前にstatで弾く（リンク切れもここで飛ばす）
        const stat = await zenfsPromises.stat(entry.path).catch(() => null)
        if (stat == null || !stat.isFile()) continue
        if (total + stat.size > MAX_TOTAL_BYTES) continue
        const data = await zenfsPromises.readFile(entry.path)
        total += data.length
        files[entry.path] = decoder.decode(data)
      } catch {
        // 読めないファイルは飛ばす
      }
    }
  }
  return { files, roots }
}

export async function readWorkspaceFile(path: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await zenfsPromises.readFile(path))
  } catch {
    return null
  }
}
