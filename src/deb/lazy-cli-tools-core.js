// 遅延バイナリ読み込み（browser-ide-cli-tools）の判定ロジック。
// 初期 FS には実体を置かず、対象コマンドの初回実行時に単一 deb を
// 取得・展開して永続 rootfs へ入れる（配線は lazy-cli-tools.ts）。
// ここは単体テスト可能な純粋判定だけを持つ。

/** 遅延読み込み対象コマンド（deb の usr/bin 配下にあるもの）。 */
export const LAZY_CLI_COMMANDS = [
  'nano',
  'find',
  'tar',
  'zip',
  'unzip',
  'vi',
  'vim'
]

export function isLazyCliCommand(name) {
  return LAZY_CLI_COMMANDS.includes(name)
}

/**
 * 取得・展開が要るか。
 * - 対象コマンドでなければ不要
 * - 設定で無効なら不要（未導入ならコマンド不在として扱う）
 * - rootfs に実体が既にあれば不要（apt で個別導入した場合を含む。
 *   既存実体を遅延 deb で上書きしない）
 * - 実体が欠けていれば取得する（未導入・dpkg -r 後・破損からの復旧）
 */
export function lazyCliToolsAction({ command, enabled, rootfsPath }) {
  if (!isLazyCliCommand(command)) return 'not-target'
  if (rootfsPath != null) return 'run-existing'
  if (!enabled) return 'disabled'
  return 'fetch'
}
