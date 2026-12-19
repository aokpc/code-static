// Node拡張アンインストール判定の純粋ロジック（単体テスト用）。
//
// Node拡張は標準の拡張管理（extensions.json）に登録せず自前管理する
// ため、標準UIのアンインストールだけでは保存済みVSIX・展開ファイルが
// 残り、リロード時に再登録されて復活する。標準のアンインストール
// イベントを受けたら自前管理分も消す。ただしギャラリー変換時は
// 自分で標準登録を外す（実体はNodeホストへ移行済み）ため、その
// 内部アンインストールでは消してはいけない。

/**
 * 標準のアンインストールイベントで自前管理分も消すべきか。
 * @param {{ id: string, error?: unknown, suppressedIds: Set<string>,
 *   knownIds: Iterable<string> }} input
 *   suppressedIds: 内部都合で標準登録を外したID（小文字）
 *   knownIds: 自前管理しているNode拡張ID
 */
export function shouldCleanupOnStandardUninstall(input) {
  if (input.error != null) return false
  const id = input.id.toLowerCase()
  if (input.suppressedIds.has(id)) return false
  for (const known of input.knownIds) {
    if (known.toLowerCase() === id) return true
  }
  return false
}

/**
 * Node拡張のMemento／secrets用localStorageキーか。
 * キー形式: code-static.nodeExt.<global|workspace|secret>.<id>[.<key>]
 * IDの大文字小文字は保存時の表記のままなので大小無視で比べる。
 */
export function isNodeExtensionStorageKey(key, id) {
  const lowerKey = key.toLowerCase()
  const lowerId = id.toLowerCase()
  for (const kind of ['global', 'workspace', 'secret']) {
    const prefix = `code-static.nodeext.${kind}.${lowerId}`
    if (lowerKey === prefix || lowerKey.startsWith(`${prefix}.`)) {
      return true
    }
  }
  return false
}
