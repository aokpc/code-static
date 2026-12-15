// 同期・走査系で共通する上限と除外ディレクトリの定義。
// 機能固有の上限（.deb展開・VSIX・Arduinoライブラリ等）は各モジュールに
// 残す。ここにあるのは複数箇所で同じ値・同じ意味で使われていたものだけ。

/** ワークスペース走査で除外するディレクトリ（LSP・共同編集・ツール同期）。 */
export const EXCLUDE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '__pycache__'
])

/**
 * プレビュー配信と/mntポーリングの除外（__pycache__は配信・通知対象に
 * 含めるため除く）。
 */
export const EXCLUDE_DIRS_KEEP_PYCACHE: ReadonlySet<string> = new Set([
  '.git',
  'node_modules'
])

/** 同期・走査対象ファイル数の共通上限（プレビュー・LSP・共同編集）。 */
export const SYNC_MAX_FILES = 2000
