// workspaceProvider.open（フォルダ/ワークスペースを別ウィンドウで開く要求）
// の振り分け判定（workspace-open.tsから使う純粋関数）。
//
// 背景: VSCode標準のターミナルリンクは、ワークスペース外のディレクトリ
// （例: /usr/share/texlive/texmf-dist/tex/latex/）を
// LocalFolderOutsideWorkspace として hostService.openWindow へ渡し、
// 最終的に workspaceProvider.open({ folderUri }) が呼ばれる。
// 以前はここで無条件に location.reload() していたため、リンクを押すと
// ただページが再読み込みされていた。再読み込みはせず、現在のウィンドウで
// エクスプローラ表示（必要ならワークスペースフォルダ追加）に寄せる。

/** rootfs展開の対象外トップレベル（vfs.tsのRESERVED_ROOT_NAMESと同じ）。 */
const RESERVED_ROOT_NAMES = new Set([
  'home',
  'workspace',
  'workspace.code-workspace',
  'tmp',
  'mnt',
  'sysroot',
  'typeshed-fallback',
  'arduino',
  'libraries',
  '.code-static'
])

const ROOTFS_DIR = '/home/user/.local/rootfs'

/** 末尾スラッシュを除いた絶対パスに正規化する（ルートは '/' のまま）。 */
export function normalizePath(path) {
  if (typeof path !== 'string' || path === '') return '/'
  const normalized = path.replace(/\/+$/, '')
  return normalized === '' ? '/' : normalized
}

/**
 * 同一実体を指す別名パス一覧（自分自身を含む）。
 * - /workspace ⇔ /home/user/workspace
 * - /workspace.code-workspace ⇔ /home/user/workspace.code-workspace
 * - rootfs展開: /usr/... ⇔ /home/user/.local/rootfs/usr/...
 *   （予約名トップレベルは展開されないため対象外）
 */
export function pathAliases(path) {
  const target = normalizePath(path)
  const aliases = new Set([target])
  const pairs = [
    ['/workspace', '/home/user/workspace'],
    ['/workspace.code-workspace', '/home/user/workspace.code-workspace']
  ]
  for (const [a, b] of pairs) {
    if (target === a || target.startsWith(`${a}/`)) {
      aliases.add(normalizePath(b + target.slice(a.length)))
    }
    if (target === b || target.startsWith(`${b}/`)) {
      aliases.add(normalizePath(a + target.slice(b.length)))
    }
  }
  if (target === ROOTFS_DIR) {
    aliases.add('/')
  } else if (target.startsWith(`${ROOTFS_DIR}/`)) {
    const rel = target.slice(ROOTFS_DIR.length)
    if (!RESERVED_ROOT_NAMES.has(rel.split('/')[1] ?? '')) {
      aliases.add(normalizePath(rel))
    }
  } else if (target !== '/') {
    const top = target.split('/')[1] ?? ''
    if (!RESERVED_ROOT_NAMES.has(top)) {
      aliases.add(normalizePath(ROOTFS_DIR + target))
    }
  }
  return [...aliases]
}

function isWithin(path, folder) {
  const target = normalizePath(path)
  const root = normalizePath(folder)
  return root === '/' || target === root || target.startsWith(`${root}/`)
}

/** pathが既存ワークスペースフォルダ（別名表記含む）の配下にあるか。 */
export function isCoveredByFolders(path, folders) {
  const targetAliases = pathAliases(path)
  return (folders ?? []).some((folder) =>
    pathAliases(folder).some((folderAlias) =>
      targetAliases.some((alias) => isWithin(alias, folderAlias))
    )
  )
}

/** 現在開いているワークスペースファイル自身か（別名表記含む）。 */
export function isCurrentWorkspaceFile(path) {
  return pathAliases(path).includes('/workspace.code-workspace')
}

/**
 * フォルダとして開く要求の振り分け。
 * targetKind: 'directory' | 'file' | 'missing'
 * - ディレクトリ: エクスプローラで表示する。既存フォルダ配下でなければ
 *   ワークスペースフォルダへ追加してから表示する（追加しないと
 *   エクスプローラに現れないため）
 * - ファイル: エディタで開く
 * - 存在しない: 通知のみ（再読み込みしない）
 */
export function planFolderOpen(path, targetKind, folders) {
  const target = normalizePath(path)
  if (targetKind === 'directory') {
    return {
      type: 'reveal-folder',
      path: target,
      addFolder: !isCoveredByFolders(target, folders)
    }
  }
  if (targetKind === 'file') {
    return { type: 'open-file', path: target }
  }
  return { type: 'notify-missing', path: target }
}

/**
 * 空ウィンドウ要求に付くpayload（BrowserHostServiceが
 * ファイルを別ウィンドウで開く場合等に付ける [key, value] 列）の解釈。
 * openFileがあれば現在のウィンドウでそのファイルを開く。
 * diff/merge等の未対応payloadは通知に寄せ、payload無しは
 * 本物の新規ウィンドウ要求としてnullを返す。
 */
export function planOpenPayload(payload) {
  if (!Array.isArray(payload) || payload.length === 0) return null
  const entries = new Map(
    payload.filter(
      (entry) =>
        Array.isArray(entry) &&
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'string'
    )
  )
  const openFile = entries.get('openFile')
  if (openFile != null) {
    try {
      const url = new URL(openFile)
      if (url.protocol === 'file:') {
        return { type: 'open-file', path: normalizePath(decodeURIComponent(url.pathname)) }
      }
    } catch {
      // 不正なURIは未対応として通知する
    }
    return { type: 'notify-unsupported', detail: openFile }
  }
  const unsupportedKeys = [...entries.keys()].filter(
    (key) => key !== 'gotoLineMode'
  )
  if (unsupportedKeys.length > 0) {
    return { type: 'notify-unsupported', detail: unsupportedKeys.join(', ') }
  }
  return null
}

/**
 * .code-workspace の folders を絶対パス一覧へ解決する。
 * 相対パスはワークスペースファイルのあるディレクトリ基準。
 * 解析できない・foldersが無い場合はnull。
 */
export function workspaceFileFolders(content, workspaceFilePath) {
  let parsed
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  if (!Array.isArray(parsed?.folders)) return null
  const base = normalizePath(workspaceFilePath).replace(/\/[^/]*$/, '') || '/'
  const folders = []
  for (const folder of parsed.folders) {
    const raw = folder?.path
    if (typeof raw !== 'string' || raw === '') continue
    if (raw.startsWith('/')) {
      folders.push(normalizePath(raw))
    } else {
      // 相対パス解決（. / .. を潰す。ルートより上へは行かない）
      const parts = base.split('/').filter(Boolean)
      for (const part of raw.split('/')) {
        if (part === '' || part === '.') continue
        if (part === '..') parts.pop()
        else parts.push(part)
      }
      folders.push(normalizePath(`/${parts.join('/')}`))
    }
  }
  return folders
}
