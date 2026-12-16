// 実行系まわりの共通定数・型。
// legacy スナップショット方式の Worker プロトコル
// （ToolRequest / ToolResponse / FileSyncChange）は撤去済み。

/**
 * pipのインストール先（ZenFS上、永続化される）。
 * Python実行時は共有FSの同じパスがsys.pathに載り、
 * basedpyrightにも同じパスを見せる。
 */
export const SITE_PACKAGES_DIR =
  '/home/user/.local/lib/python3.14/site-packages'

/**
 * dpkg / aptで導入した.debの展開先（ZenFS上、永続化される）。
 * ELF実行時はデーモンのrootfs overlay経由で /usr/bin等が
 * PATHから実行できるようになる。
 */
export const ROOTFS_DIR = '/home/user/.local/rootfs'

/**
 * ファイル群。キーは基準ルートからの相対パス。
 * Java GUI のスナップショット入出力で使う。
 */
export type FileTree = Record<string, Uint8Array>

/** ノートブック出力のMIMEバンドル（値はテキスト、image/png等はbase64）。 */
export type NotebookMimeBundle = Record<string, string>

export interface NotebookCellResult {
  /** 最後の式の結果（execute_result相当）。無ければundefined */
  result?: NotebookMimeBundle
  /** display()・matplotlib図などの表示出力（順序保持） */
  displays: NotebookMimeBundle[]
  /** 例外（ename / evalue / traceback行） */
  error?: { name: string; message: string; traceback: string[] }
}
