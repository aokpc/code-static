// 新規スケッチ／example作成時に、Unoのみの空のdiagram.jsonを置く。
// 既存のdiagram.jsonがある場合は上書きしない（example側の図を優先）。
import { writeBytes, zenfsPromises } from '../core/vfs'
import { EMPTY_DIAGRAM } from './emulator-core'

export async function ensureEmptyDiagram(dir: string): Promise<void> {
  const path = `${dir}/diagram.json`
  const exists = await zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
  if (exists) return
  const text = `${JSON.stringify(EMPTY_DIAGRAM, null, 2)}\n`
  await writeBytes(path, new TextEncoder().encode(text))
}
