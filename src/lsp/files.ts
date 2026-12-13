// ワークスペース（/workspace と /mnt/<名前>）から対象ファイルを集める共通処理。
import { WORKSPACE_DIR, mountedFolders, zenfsPromises } from '../vfs'

const MAX_FILES = 2000
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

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

  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (EXCLUDE_DIRS.has(entry.name)) continue
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path)
        continue
      }
      const lower = entry.name.toLowerCase()
      const matched =
        extensions.some((ext) => lower.endsWith(ext)) || extraNames.includes(entry.name)
      if (!matched) continue
      if (++count > MAX_FILES) return
      try {
        const data = await zenfsPromises.readFile(path)
        total += data.length
        if (total > MAX_TOTAL_BYTES) return
        files[path] = decoder.decode(data)
      } catch {
        // 読めないファイルは飛ばす
      }
    }
  }

  for (const root of roots) await walk(root)
  return { files, roots }
}

export async function readWorkspaceFile(path: string): Promise<string | null> {
  try {
    return new TextDecoder().decode(await zenfsPromises.readFile(path))
  } catch {
    return null
  }
}
