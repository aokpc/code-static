// ZenFS走査の共通処理（LSP・プレビュー・共同編集等で重複していた
// 再帰readdirの集約）。上限判定や内容読み取りは呼び出し側で行う。
import { zenfsPromises } from './vfs'

export interface WalkEntry {
  /** 絶対パス */
  path: string
  /** ルートからの相対パス */
  rel: string
  name: string
  directory: boolean
  /** 通常ファイルか（シンボリックリンクはfalse） */
  file: boolean
}

export interface WalkOptions {
  /**
   * trueの場合、読めないディレクトリを飛ばさずエラーを投げる。
   * 同期のように「一覧が欠けると削除と誤判定する」用途では必須
   * （2026-12-16実機: ルートのreaddir失敗を空一覧と誤認し、
   * SCMが全ファイル「ローカルで削除」表示になった）。
   */
  strict?: boolean
}

/**
 * root配下を深さ優先で走査する。excludeDirs名のディレクトリは辿らない
 * （エントリ自体も返さない）。読めないディレクトリは既定では飛ばし、
 * strict指定時はエラーを投げる。呼び出し側がbreakすれば走査を
 * 打ち切れる。
 */
export async function* walkZenfs(
  root: string,
  excludeDirs: ReadonlySet<string>,
  options: WalkOptions = {}
): AsyncGenerator<WalkEntry> {
  async function* walk(dir: string, prefix: string): AsyncGenerator<WalkEntry> {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch (e) {
      if (options.strict) throw e
      return
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const path = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        if (excludeDirs.has(entry.name)) continue
        yield { path, rel, name: entry.name, directory: true, file: false }
        yield* walk(path, rel)
      } else {
        yield { path, rel, name: entry.name, directory: false, file: entry.isFile() }
      }
    }
  }
  yield* walk(root, '')
}
