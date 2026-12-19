// Dropbox同期の純粋ロジック（dropbox.tsから使う）。
// .dbignore判定・同期計画・Dropbox content_hash計算を分離し、
// Nodeの単体テスト（tests/avfs/dropbox-sync.test.js）で
// Dropbox APIモック相当の検証ができるようにする。
// 仕様はGoogle Drive連携（.gdignore・基準状態・削除伝播・競合）に
// 揃える。Drive側は既存実装を壊さないため触らず、共通化は
// merge3（src/drive/merge.ts）の再利用に留める。

/** 常時除外ディレクトリ（.dbignoreの否定でも外せない）。 */
export const DROPBOX_EXCLUDE_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__'
])

export const DBIGNORE_NAME = '.dbignore'

function patternToRegex(pattern) {
  let body = pattern
  const anchored = body.startsWith('/') || body.slice(0, -1).includes('/')
  if (body.startsWith('/')) body = body.slice(1)
  let regex = anchored ? '^' : '(^|/)'
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '*') {
      if (body[i + 1] === '*') {
        if (body[i + 2] === '/') {
          regex += '(.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (c === '?') {
      regex += '[^/]'
    } else {
      regex += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${regex}(/.*)?$`)
}

/**
 * .dbignore（.gitignore互換の基本形）を解析する。
 * 空行・#コメント、!否定、末尾/でディレクトリのみ、先頭/または
 * 途中の/でルート基準、* ? ** のワイルドカード。
 * 最後にマッチしたパターンが勝つ。
 */
export function parseDbignore(text) {
  const rules = []
  for (const rawLine of String(text).split(/\r?\n/)) {
    let line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1)
    }
    const dirOnly = line.endsWith('/')
    if (dirOnly) line = line.slice(0, -1)
    if (line === '') continue
    rules.push({ negated, dirOnly, regex: patternToRegex(line) })
  }
  return rules
}

/**
 * 同期除外か。.dbignore自体は常に同期対象。
 * .git / node_modules / __pycache__ は常時除外で否定でも外せない。
 */
export function isDbignored(rel, rules) {
  if (rel === DBIGNORE_NAME) return false
  if (rel.split('/').some((part) => DROPBOX_EXCLUDE_DIRS.has(part))) {
    return true
  }
  let ignored = false
  for (const rule of rules) {
    if (rule.regex.test(rel)) ignored = !rule.negated
  }
  return ignored
}

/**
 * Dropbox content_hash: 4MiBブロックごとにSHA-256を取り、
 * その連結をさらにSHA-256した16進文字列（公式仕様）。
 * 空ファイルはブロック無しで、空入力のSHA-256になる。
 */
export async function dropboxContentHash(bytes) {
  const BLOCK = 4 * 1024 * 1024
  const digests = []
  for (let offset = 0; offset < bytes.byteLength; offset += BLOCK) {
    const block = bytes.subarray(offset, offset + BLOCK)
    digests.push(
      new Uint8Array(await crypto.subtle.digest('SHA-256', block))
    )
  }
  const joined = new Uint8Array(digests.length * 32)
  digests.forEach((digest, i) => joined.set(digest, i * 32))
  const final = new Uint8Array(
    await crypto.subtle.digest('SHA-256', joined)
  )
  return Array.from(final, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 同期計画を作る。
 *
 * local: Map<rel, {hash}>（ローカルSHA-256）
 * remote: Map<rel, {rev, contentHash}>
 * baseline: Record<rel, {rev, contentHash, localHash}>（前回同期時）
 * rules: parseDbignoreの結果
 * mode: 'sync'（双方向）| 'save'（アップロードのみ。Drive側更新・
 *   削除は取り込まない）
 *
 * 戻り値 actions: [{rel, type}]。typeは
 *   upload / download / deleteLocal / deleteRemote /
 *   bothChanged（内容比較・自動マージ・競合判定は呼び出し側）/
 *   conflict（削除と変更の衝突）/ none（基準維持）
 * preserved: .dbignore対象で基準状態を残すrel一覧。
 *   除外対象はアップロードもダウンロードも削除伝播もしない。
 *   基準を残すことで、除外を外したときに競合扱いにならない。
 */
export function planDropboxSync({ local, remote, baseline, rules, mode }) {
  const rels = new Set([
    ...local.keys(),
    ...remote.keys(),
    ...Object.keys(baseline)
  ])
  const actions = []
  const preserved = []
  for (const rel of [...rels].sort()) {
    if (isDbignored(rel, rules)) {
      if (baseline[rel]) preserved.push(rel)
      continue
    }
    const l = local.get(rel)
    const r = remote.get(rel)
    const b = baseline[rel]
    let type = 'none'
    if (l && r) {
      const localChanged = !b || l.hash !== b.localHash
      const remoteChanged =
        !b || r.rev !== b.rev || (r.contentHash ?? '') !== (b.contentHash ?? '')
      if (localChanged && remoteChanged) type = 'bothChanged'
      else if (localChanged) type = 'upload'
      else if (remoteChanged) type = mode === 'sync' ? 'download' : 'none'
    } else if (l && !r) {
      if (!b) type = 'upload'
      else if (l.hash === b.localHash) {
        // Dropbox側で削除され、ローカルは未変更
        type = mode === 'sync' ? 'deleteLocal' : 'none'
      } else type = 'conflict'
    } else if (!l && r) {
      if (!b) type = mode === 'sync' ? 'download' : 'none'
      else if (r.rev === b.rev) type = 'deleteRemote'
      else type = 'conflict'
    }
    actions.push({ rel, type })
  }
  return { actions, preserved }
}
