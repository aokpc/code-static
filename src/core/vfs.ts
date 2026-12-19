// ZenFS を中核にした仮想FS。
//
// マウント構成:
//   /            InMemory（ルート。/workspace 等のシンボリックリンク置き場）
//   /home        VFSデーモンWorker所有の実体（第1.5段階: OPFS、
//                不可時はIndexedDBフォールバック。avfs-home.ts参照。
//                実体は /home/user/workspace、.bashrc・.bash_historyもここ。
//                旧IndexedDBストアbrowser-ide-homeは移行せず旧版側に残す。
//                SAB未対応環境はmain.tsが旧版案内画面で止める）
//   /workspace   /home/user/workspace へのシンボリックリンク
//   /usr, /etc等 rootfs（/home/user/.local/rootfs）のトップレベルを
//                / へシンボリック展開したもの（refreshRootfsLinks）。
//                apt/dpkgで入れた内容がシェル・エディタからも
//                /usr/bin/... の形で見える。ELFゲストへはデーモンの
//                rootfs overlay（/usr等）経由で見える
//   /workspace.code-workspace
//                /home/user/workspace.code-workspace へのシンボリックリンク
//   /tmp         デーモン所有（第7段階。ゲストと同一実体、
//                デーモン起動時に空になる）
//   /mnt         デーモン所有（第7段階）。/mnt/<name> は File System
//                Access で開いた実フォルダをデーモン内 WebAccess
//                としてマウントし、実行プロセス・他タブからも見える。
//                外部変更はデーモン側ポーリング→watch で通知される
//   /sysroot, /typeshed-fallback
//                builtinファイル（sysrootヘッダ/typeshedスタブ）の
//                読み取り専用供給（builtin-files.ts、遅延取得）
//
// VSCode側はオーバーレイFSプロバイダ（優先度1）として登録し、
// シェルも同じZenFSを共有する。どちらで変更しても onDidChangeFile を発火する。
import { t } from '../i18n'
import { configure, fs } from '@zenfs/core'
import {
  FileChangeType,
  FilePermission,
  FileSystemProviderCapabilities,
  FileSystemProviderError,
  FileSystemProviderErrorCode,
  FileType,
  registerFileSystemOverlay,
  type IFileChange
} from '@codingame/monaco-vscode-files-service-override'
import * as vscode from 'vscode'
import {
  isBuiltinPath,
  readBuiltinFile,
  readdirBuiltin,
  statBuiltin
} from './builtin-files'
import type { ShellFileSystem } from '../shell/shell'
import { RealFolderSync, type SyncedInfo } from './real-folder-sync'
import type { SyncEntry } from './real-folder-sync-core.js'
import { ROOTFS_DIR } from '../shell/tool-protocol'
import {
  ensureAvfsHome,
  mountDaemonWebAccess,
  setHomeBackendPreference,
  setHomeWatchHandler,
  unmountDaemonWebAccess,
  type HomeBackendInfo,
  type HomeBackendPreference
} from './avfs-home'

export const WORKSPACE_DIR = '/workspace'
export const WORKSPACE_FILE = vscode.Uri.file('/workspace.code-workspace')
export const HOME_DIR = '/home/user'
/** ワークスペースの実体。/workspace はここへのシンボリックリンク。 */
export const REAL_WORKSPACE_DIR = '/home/user/workspace'
export const BASHRC_PATH = '/home/user/.bashrc'
export const BASH_HISTORY_PATH = '/home/user/.bash_history'

/** 初期投入する .bashrc（無いときだけ書く。既存ユーザーのものは上書きしない）。 */
const DEFAULT_BASHRC = `# code-static shell の初期設定。シェル起動時に読み込まれます。
# alias や export を書くと新しいターミナルから効きます。
alias gcc='clang'
alias g++='clang++'
alias ll='ls -la'
`

/**
 * 同一実体を指す別名パス（/workspace ⇔ /home/user/workspace 等）。
 * 変更イベントは両方のパスで発火し、どちらの経路で開いていても
 * エクスプローラ・LSP・プレビューが更新に追従できるようにする。
 */
export function aliasPaths(path: string): string[] {
  const pairs: [string, string][] = [
    [WORKSPACE_DIR, REAL_WORKSPACE_DIR],
    ['/workspace.code-workspace', '/home/user/workspace.code-workspace']
  ]
  const result = [path]
  for (const [a, b] of pairs) {
    if (path === a || path.startsWith(`${a}/`)) result.push(b + path.slice(a.length))
    if (path === b || path.startsWith(`${b}/`)) result.push(a + path.slice(b.length))
  }
  // rootfs展開（/usr ⇔ /home/user/.local/rootfs/usr 等）も両表記で通知する
  const top = path.split('/')[1] ?? ''
  if (rootfsTopNames.has(top)) {
    result.push(ROOTFS_DIR + path)
  } else if (path === ROOTFS_DIR || path.startsWith(`${ROOTFS_DIR}/`)) {
    const rel = path.slice(ROOTFS_DIR.length)
    if (rel !== '' && rootfsTopNames.has(rel.split('/')[1] ?? '')) {
      result.push(rel)
    }
  }
  return result
}

/** / へ展開済みのrootfsトップレベル名（usr / etc / lib 等）。 */
const rootfsTopNames = new Set<string>()
/** 自分が張った展開リンク（後始末・上書き回避の判定用） */
const rootfsLinks = new Set<string>()
/** rootfs側に同名があっても展開しない名前（既存マウント・builtinと衝突） */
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

/**
 * rootfsのトップレベルを / へシンボリック展開する。
 * 既存の実体・他人のリンクは上書きしない。rootfsから消えた
 * トップレベルの展開リンクだけを外す。起動時とapt/dpkgの
 * インストール・削除後に呼ぶ。
 */
export async function refreshRootfsLinks(): Promise<void> {
  let names: string[] = []
  try {
    names = (await pfs.readdir(ROOTFS_DIR)).filter(
      (name) => !RESERVED_ROOT_NAMES.has(name)
    )
  } catch {
    names = [] // rootfs未作成
  }
  const wanted = new Set(names)
  for (const name of [...rootfsLinks]) {
    if (wanted.has(name)) continue
    const link = `/${name}`
    const target = await pfs.readlink(link).catch(() => null)
    if (target === `${ROOTFS_DIR}/${name}`) {
      await pfs.unlink(link).catch(() => {})
      notifyChange(link, FileChangeType.DELETED)
    }
    rootfsLinks.delete(name)
    rootfsTopNames.delete(name)
  }
  for (const name of names) {
    const link = `/${name}`
    const lst = await pfs.lstat(link).catch(() => null)
    if (lst != null) {
      // 既存が自分の展開リンクなら維持、それ以外は触らない
      const target = lst.isSymbolicLink()
        ? await pfs.readlink(link).catch(() => null)
        : null
      if (target === `${ROOTFS_DIR}/${name}`) {
        rootfsLinks.add(name)
        rootfsTopNames.add(name)
      }
      continue
    }
    try {
      await pfs.symlink(`${ROOTFS_DIR}/${name}`, link)
      rootfsLinks.add(name)
      rootfsTopNames.add(name)
      notifyChange(link, FileChangeType.ADDED)
    } catch {
      // 競合等は次回更新に任せる
    }
  }
}

/**
 * ZenFSの例外コンテキスト付与（kerium setUVMessage）は、元の例外が
 * DOMException等でmessageがgetterのみの場合に代入で失敗し、本来の
 * エラーを「Cannot set property message of #<DOMException> which has
 * only a getter」というTypeErrorで覆い隠す。
 * 発生経路は@zenfs/domのIndexedDB実装で、request.onerror経由の
 * エラーはconvertExceptionで変換される一方、db.transaction()・
 * tx.commit()/abort()・objectStore操作が同期的に投げる
 * InvalidStateError / TransactionInactiveError等は未変換のまま
 * ZenFS coreのrethrowへ届く（2026-12-16実機で断続的に発生。
 * 同期中の並行FS操作でトランザクションが競合する場面でも出た）。
 *
 * 対策はこのpfsプロキシに集約する（zenfsPromises / zenfsFs経由の
 * 全利用者が対象）:
 * - 覆い隠されたエラーは一過性の可能性があるため、読み取り系と
 *   冪等な書き込み系（writeFile / mkdir / chmod / utimes /
 *   truncate）は間隔を空けて数回再試行する。再実行しても結果が
 *   変わらないものだけに限る（appendFileの二重追記、rename/rmの
 *   二重実行は避ける）
 * - 再試行しても駄目な場合と、再試行対象外の場合は、生のTypeError
 *   ではなくcode='EIO'の意味の分かるエラーへ変換して投げる
 * - 未変換のまま届いたDOMExceptionも同様にEIOへ変換する
 *   （nameとmessageは残す）
 */
export function isMaskedStorageError(e: unknown): boolean {
  return (
    e instanceof TypeError &&
    /Cannot set property message .*only a getter/.test(e.message)
  )
}

const RETRYABLE_FS_METHODS = new Set([
  // 読み取り系
  'readdir',
  'stat',
  'lstat',
  'readFile',
  'readlink',
  'access',
  'realpath',
  // 冪等な書き込み系（同じ引数で再実行しても結果が変わらない）
  'writeFile',
  'mkdir',
  'chmod',
  'lchmod',
  'utimes',
  'lutimes',
  'truncate'
])

/** 再試行間隔（ms）。合計で約0.75秒まで粘る */
const FS_RETRY_DELAYS_MS = [50, 100, 200, 400]

function toStorageError(e: unknown): Error & { code: string } {
  const detail =
    e instanceof DOMException
      ? `${e.name}: ${e.message}`
      : t('vfs.storageError')
  const error = new Error(detail) as Error & { code: string }
  error.code = 'EIO'
  error.cause = e
  return error
}

const pfs: typeof fs.promises = new Proxy(fs.promises, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver)
    // watch（AsyncIterableを返す）とFileHandle（クラス）はPromiseを
    // 返す関数ではないため素通しする
    if (
      typeof value !== 'function' ||
      prop === 'watch' ||
      prop === 'FileHandle'
    ) {
      return value
    }
    const retryable = RETRYABLE_FS_METHODS.has(String(prop))
    return async (...args: unknown[]) => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await value.apply(target, args)
        } catch (e) {
          if (!isMaskedStorageError(e) && !(e instanceof DOMException)) {
            throw e
          }
          if (!retryable || attempt >= FS_RETRY_DELAYS_MS.length) {
            throw toStorageError(e)
          }
          await new Promise((resolve) =>
            setTimeout(resolve, FS_RETRY_DELAYS_MS[attempt])
          )
        }
      }
    }
  }
})

// --- 変更イベント ---
type ChangeListener = (changes: readonly IFileChange[]) => void
const changeListeners = new Set<ChangeListener>()

function fireChanges(changes: IFileChange[]): void {
  for (const listener of changeListeners) listener(changes)
}

function parentOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

export type VfsChangeType = 'created' | 'changed' | 'deleted'

/** LSP等の購読者向け変更イベント（親ディレクトリ更新は含まない生の変更）。 */
export function onVfsChange(
  listener: (path: string, type: VfsChangeType) => void
): { dispose(): void } {
  const wrapped: ChangeListener = (changes) => {
    for (const change of changes) {
      const type: VfsChangeType =
        change.type === FileChangeType.ADDED
          ? 'created'
          : change.type === FileChangeType.DELETED
            ? 'deleted'
            : 'changed'
      listener(change.resource.path, type)
    }
  }
  changeListeners.add(wrapped)
  return { dispose: () => changeListeners.delete(wrapped) }
}

const recentNotifications = new Map<string, number>()

/** 変更を通知する。親ディレクトリの更新も併せて通知してエクスプローラを再描画させる。 */
export function notifyChange(path: string, type: FileChangeType): void {
  // 自分の書き込みは操作側とデーモンwatchの両方から通知されるため、
  // 短時間の同一通知は1回にまとめる（最終状態は読み直される）
  const now = Date.now()
  const key = `${type}:${path}`
  if (now - (recentNotifications.get(key) ?? 0) < 50) return
  recentNotifications.set(key, now)
  if (recentNotifications.size > 4096) {
    for (const [k, at] of recentNotifications) {
      if (now - at > 1000) recentNotifications.delete(k)
    }
  }
  const changes: IFileChange[] = []
  for (const alias of aliasPaths(path)) {
    changes.push({ type, resource: vscode.Uri.file(alias) })
    if (alias !== '/') {
      changes.push({
        type: FileChangeType.UPDATED,
        resource: vscode.Uri.file(parentOf(alias))
      })
    }
  }
  fireChanges(changes)
}

// --- パス判定 ---
/** このプロバイダが担当するパスか。担当外は FileNotFound を投げて既定プロバイダへ委ねる。 */
function isHandled(path: string): boolean {
  return (
    path === '/' ||
    path === '/workspace.code-workspace' ||
    /^\/(workspace|home|tmp|mnt)(\/|$)/.test(path) ||
    // rootfs展開（/usr・/etc等。refreshRootfsLinksで確定した分）
    rootfsTopNames.has(path.split('/')[1] ?? '') ||
    isBuiltinPath(path)
  )
}

/** builtin（/sysroot・/typeshed-fallback）は読み取り専用。 */
function readonlyError(path: string): FileSystemProviderError {
  return FileSystemProviderError.create(
    t('vfs.builtinReadonly', { path }),
    FileSystemProviderErrorCode.NoPermissions
  )
}

function toProviderError(e: unknown): FileSystemProviderError {
  if (e instanceof FileSystemProviderError) return e
  if (isMaskedStorageError(e)) {
    // 元のストレージエラーはZenFS側で覆い隠されて復元できないため、
    // 対処可能な文言で返す（生のTypeErrorを見せない）
    return FileSystemProviderError.create(
      t('vfs.storageError'),
      FileSystemProviderErrorCode.Unavailable
    )
  }
  const code = (e as { code?: string })?.code
  const message = e instanceof Error ? e.message : String(e)
  switch (code) {
    case 'ENOENT':
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.FileNotFound)
    case 'EEXIST':
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.FileExists)
    case 'ENOTDIR':
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.FileNotADirectory)
    case 'EISDIR':
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.FileIsADirectory)
    case 'EACCES':
    case 'EPERM':
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.NoPermissions)
    default:
      return FileSystemProviderError.create(message, FileSystemProviderErrorCode.Unknown)
  }
}

function notHandled(path: string): FileSystemProviderError {
  return FileSystemProviderError.create(
    `not handled: ${path}`,
    FileSystemProviderErrorCode.FileNotFound
  )
}

interface ResourceLike {
  path: string
  fsPath?: string
}

function resourcePath(resource: ResourceLike): string {
  return resource.fsPath ?? decodeURIComponent(resource.path)
}

// --- 実フォルダ保存のバックグラウンド同期 ---
// /mnt 配下へのエディタ保存は即時完了し、実フォルダへの書き込みは
// 非同期に行う（real-folder-sync.ts）。シェル・実行プロセスからの
// 直接書き込みは従来どおり同期的に実フォルダへ書く。
function mountPointForPath(path: string): string | null {
  for (const mountPoint of mounts.keys()) {
    if (path.startsWith(`${mountPoint}/`)) return mountPoint
  }
  return null
}

async function writeRealFolderFile(
  path: string,
  content: Uint8Array,
  entry: SyncEntry
): Promise<SyncedInfo> {
  const actualSig = async (): Promise<string | null> => {
    const st = await pfs.stat(path).catch((e: { code?: string }) => {
      if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
      throw e
    })
    return st == null ? null : `${st.mtimeMs}:${st.size}`
  }
  if (entry.meta.baselineSig === undefined) {
    // 保存時点の実ファイル署名を基準として記録する（復元時の競合判定用）
    entry.meta.baselineSig = await actualSig()
    realFolderSync.persistBaseline(entry)
  } else if (!entry.force) {
    const baseline = entry.meta.baselineSig as string | null
    const current = await actualSig()
    if (current !== baseline) {
      // 保存後に実ファイルが変わっている。内容が同じなら同期済み扱い、
      // 違う場合は外部変更を上書きせず競合として失敗させる
      const existing =
        current == null
          ? null
          : new Uint8Array(await pfs.readFile(path).catch(() => new Uint8Array()))
      const same =
        existing != null &&
        existing.length === content.length &&
        existing.every((byte, i) => byte === content[i])
      if (!same) {
        throw new Error(t('folder.syncConflict', { path }))
      }
      return { sig: current as string, size: content.length }
    }
  }
  try {
    await pfs.writeFile(path, content)
  } catch (e) {
    if ((e as { code?: string })?.code !== 'ENOENT') throw e
    await pfs.mkdir(parentOf(path), { recursive: true })
    await pfs.writeFile(path, content)
  }
  const sig = (await actualSig()) ?? `0:${content.length}`
  notifyChange(path, FileChangeType.UPDATED)
  return { sig, size: content.length }
}

export const realFolderSync = new RealFolderSync(writeRealFolderFile)

/** 実フォルダ同期の失敗分を再試行する（コマンド・ステータスバー用）。 */
export function retryRealFolderSync(): void {
  realFolderSync.retryAll()
}

/** 検証用: 実フォルダ同期の状態。 */
export function realFolderSyncState(): {
  pending: number
  failed: number
  paths: string[]
} {
  return {
    pending: realFolderSync.pendingCount,
    failed: realFolderSync.queue.failedCount,
    paths: realFolderSync.entries().map((entry) => entry.path)
  }
}

// --- VSCode向けファイルシステムプロバイダ ---
class ZenFSProvider {
  capabilities =
    FileSystemProviderCapabilities.FileReadWrite |
    FileSystemProviderCapabilities.PathCaseSensitive

  onDidChangeCapabilities = (): { dispose(): void } => ({ dispose() {} })

  onDidChangeFile = (listener: ChangeListener): { dispose(): void } => {
    changeListeners.add(listener)
    return { dispose: () => changeListeners.delete(listener) }
  }

  watch(): { dispose(): void } {
    // 外部変更は /mnt 配下のポーリングで検知する（startPolling）
    return { dispose() {} }
  }

  async stat(resource: ResourceLike) {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) {
      try {
        const st = await statBuiltin(path)
        return {
          type: st.directory ? FileType.Directory : FileType.File,
          ctime: 0,
          mtime: 0,
          size: st.size,
          permissions: FilePermission.Readonly
        }
      } catch (e) {
        throw toProviderError(e)
      }
    }
    const pending = realFolderSync.get(path)
    if (pending != null) {
      return {
        type: FileType.File,
        ctime: pending.savedAt,
        mtime: pending.savedAt,
        size: pending.content.length
      }
    }
    try {
      const st = await pfs.stat(path)
      const overlay = realFolderSync.syncedOverlay.get(path)
      if (overlay != null && !st.isDirectory()) {
        if (overlay.sig === `${st.mtimeMs}:${st.size}`) {
          // バックグラウンド同期完了で実mtimeだけが進んでも、保存時点の
          // mtimeを返し続ける（エディタが外部変更と誤認しないため）
          return {
            type: FileType.File,
            ctime: overlay.savedAt,
            mtime: overlay.savedAt,
            size: overlay.size
          }
        }
        // 実ファイルが同期後に変わった（外部変更）。オーバーレイを外す
        realFolderSync.syncedOverlay.delete(path)
      }
      const lst = await pfs.lstat(path).catch(() => null)
      let type = st.isDirectory() ? FileType.Directory : FileType.File
      if (lst?.isSymbolicLink()) type |= FileType.SymbolicLink
      return {
        type,
        ctime: st.ctimeMs,
        mtime: st.mtimeMs,
        size: st.size
      }
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async readdir(resource: ResourceLike): Promise<[string, FileType][]> {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) {
      try {
        const entries = await readdirBuiltin(path)
        return entries.map(([name, directory]) => [
          name,
          directory ? FileType.Directory : FileType.File
        ])
      } catch (e) {
        throw toProviderError(e)
      }
    }
    if (path === '/') {
      // ルート一覧にbuiltinも見せる（エクスプローラのルートは/workspaceだが、
      // パス直打ちやファイルピッカー経由で辿れるように）
      const entries = await this.readdirZenfs(path)
      const names = new Set(entries.map(([name]) => name))
      for (const name of ['sysroot', 'typeshed-fallback', 'arduino', 'libraries']) {
        if (!names.has(name)) entries.push([name, FileType.Directory])
      }
      return entries
    }
    const entries: [string, FileType][] = await this.readdirZenfs(path).catch((e) => {
      // 未同期の新規ファイルだけがあるディレクトリは実体にまだ無い
      if ((e as { code?: string })?.code === 'ENOENT') return []
      throw e
    })
    const names = new Set(entries.map(([name]) => name))
    for (const entry of realFolderSync.entries()) {
      if (parentOf(entry.path) !== path) continue
      const name = entry.path.slice(path.length + 1)
      if (name !== '' && !name.includes('/') && !names.has(name)) {
        entries.push([name, FileType.File])
      }
    }
    return entries
  }

  private async readdirZenfs(path: string): Promise<[string, FileType][]> {
    try {
      const entries = await pfs.readdir(path, { withFileTypes: true })
      return Promise.all(
        entries.map(async (entry): Promise<[string, FileType]> => {
          if (entry.isSymbolicLink()) {
            // リンク先の種別も併せて返す（エクスプローラの展開可否判定用）
            const target = await pfs
              .stat(`${path}/${entry.name}`.replace('//', '/'))
              .catch(() => null)
            const base = target?.isDirectory() ? FileType.Directory : FileType.File
            return [entry.name, base | FileType.SymbolicLink]
          }
          return [
            entry.name,
            entry.isDirectory() ? FileType.Directory : FileType.File
          ]
        })
      )
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async readFile(resource: ResourceLike): Promise<Uint8Array> {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) {
      try {
        return await readBuiltinFile(path)
      } catch (e) {
        throw toProviderError(e)
      }
    }
    const pending = realFolderSync.get(path)
    if (pending != null) return new Uint8Array(pending.content)
    try {
      return new Uint8Array(await pfs.readFile(path))
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async writeFile(
    resource: ResourceLike,
    content: Uint8Array,
    opts: { create: boolean; overwrite: boolean }
  ): Promise<void> {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) throw readonlyError(path)
    const mountPoint = mountPointForPath(path)
    if (mountPoint != null) {
      // 実フォルダ保存は即時完了し、書き込みはバックグラウンド同期する
      const pending = realFolderSync.get(path)
      if (pending != null && !opts.overwrite) {
        throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileExists)
      }
      if (pending == null && (!opts.create || !opts.overwrite)) {
        const exists = await pathExists(path)
        if (!exists && !opts.create) {
          throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileNotFound)
        }
        if (exists && !opts.overwrite) {
          throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileExists)
        }
      }
      realFolderSync.enqueueSave(path, new Uint8Array(content), mountPoint)
      notifyChange(path, FileChangeType.UPDATED)
      return
    }
    try {
      const exists = await pathExists(path)
      if (!exists && !opts.create) {
        throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileNotFound)
      }
      if (exists && !opts.overwrite) {
        throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileExists)
      }
      await pfs.writeFile(path, content)
      notifyChange(path, exists ? FileChangeType.UPDATED : FileChangeType.ADDED)
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async mkdir(resource: ResourceLike): Promise<void> {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) throw readonlyError(path)
    try {
      const st = await pfs.stat(path).catch(() => null)
      if (st != null) {
        if (st.isDirectory()) return
        throw FileSystemProviderError.create(path, FileSystemProviderErrorCode.FileExists)
      }
      await pfs.mkdir(path, { recursive: true })
      notifyChange(path, FileChangeType.ADDED)
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async delete(resource: ResourceLike, opts: { recursive: boolean }): Promise<void> {
    const path = resourcePath(resource)
    if (!isHandled(path)) throw notHandled(path)
    if (isBuiltinPath(path)) throw readonlyError(path)
    try {
      // 未同期分を書き切ってから消す（削除後に同期が復活させないため）
      await realFolderSync.flush(path)
      realFolderSync.syncedOverlay.delete(path)
      await pfs.rm(path, { recursive: opts.recursive, force: false })
      notifyChange(path, FileChangeType.DELETED)
    } catch (e) {
      throw toProviderError(e)
    }
  }

  async rename(
    from: ResourceLike,
    to: ResourceLike,
    opts: { overwrite: boolean }
  ): Promise<void> {
    const fromPath = resourcePath(from)
    const toPath = resourcePath(to)
    if (!isHandled(fromPath) || !isHandled(toPath)) throw notHandled(fromPath)
    if (isBuiltinPath(fromPath) || isBuiltinPath(toPath)) {
      throw readonlyError(isBuiltinPath(fromPath) ? fromPath : toPath)
    }
    try {
      await realFolderSync.flush(fromPath)
      await realFolderSync.flush(toPath)
      realFolderSync.syncedOverlay.delete(fromPath)
      realFolderSync.syncedOverlay.delete(toPath)
      if (!opts.overwrite && (await pathExists(toPath))) {
        throw FileSystemProviderError.create(toPath, FileSystemProviderErrorCode.FileExists)
      }
      await movePath(fromPath, toPath)
      notifyChange(fromPath, FileChangeType.DELETED)
      notifyChange(toPath, FileChangeType.ADDED)
    } catch (e) {
      throw toProviderError(e)
    }
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await pfs.stat(path)
    return true
  } catch (e) {
    // 「無い」と断定できるのはENOENT/ENOTDIRだけ。ストレージ障害等を
    // 「無い」と誤認すると、seedの上書きや存在確認の誤判定になる
    const code = (e as { code?: string })?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw e
  }
}

/** マウントを跨ぐ移動にも対応する（rename失敗時はコピー+削除）。 */
export async function movePath(from: string, to: string): Promise<void> {
  try {
    await pfs.rename(from, to)
  } catch {
    await copyPath(from, to)
    await pfs.rm(from, { recursive: true, force: true })
  }
}

/** 絶対パスの字句正規化（. / .. を解決。ルートより上へは出ない）。 */
function normalizeAbsolute(path: string): string {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

/**
 * シンボリックリンクを解決した実パス（存在しない末尾は字句のまま）。
 * cp -r の自己包含・循環リンク判定用。リンク解決は上限回数で打ち切る。
 */
async function canonicalPath(path: string): Promise<string> {
  let current = normalizeAbsolute(path)
  for (let hops = 0; hops < 40; hops++) {
    const parts = current.split('/').filter(Boolean)
    let resolved = ''
    let restarted = false
    for (let i = 0; i < parts.length; i++) {
      const candidate = `${resolved}/${parts[i]}`
      const lst = await pfs.lstat(candidate).catch(() => null)
      if (lst?.isSymbolicLink()) {
        const target = (await pfs.readlink(candidate).catch(
          () => null
        )) as unknown as string | null
        if (target == null) return current
        const base = target.startsWith('/')
          ? target
          : `${resolved}/${target}`
        const rest = parts.slice(i + 1).join('/')
        current = normalizeAbsolute(rest ? `${base}/${rest}` : base)
        restarted = true
        break
      }
      resolved = candidate
    }
    if (!restarted) return current
  }
  return current
}

const MAX_COPY_FILES = 20000
const MAX_COPY_DEPTH = 64

export async function copyPath(from: string, to: string): Promise<void> {
  const state = { files: 0 }
  const copyInner = async (
    src: string,
    dst: string,
    depth: number,
    ancestors: ReadonlySet<string>
  ): Promise<void> => {
    if (depth > MAX_COPY_DEPTH) {
      throw new Error(t('vfs.cpTooDeep', { max: MAX_COPY_DEPTH, src }))
    }
    const st = await pfs.stat(src)
    if (!st.isDirectory()) {
      if (++state.files > MAX_COPY_FILES) {
        throw new Error(t('vfs.cpTooMany', { max: MAX_COPY_FILES }))
      }
      await pfs.mkdir(parentOf(dst), { recursive: true })
      await pfs.writeFile(dst, await pfs.readFile(src))
      return
    }
    // 自己包含（cp -r dir dir/sub 等）は、コピー先を作った瞬間に
    // コピー元配下へ現れて無限再帰になるため、実パスで判定して拒否する
    const [srcReal, dstReal] = await Promise.all([
      canonicalPath(src),
      canonicalPath(dst)
    ])
    if (dstReal === srcReal || dstReal.startsWith(`${srcReal}/`)) {
      throw new Error(t('vfs.cpSelf', { src, dst }))
    }
    // シンボリックリンクで祖先へ戻る循環も拒否する
    if (ancestors.has(srcReal)) {
      throw new Error(t('vfs.cpCircularLink', { src }))
    }
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(srcReal)
    await pfs.mkdir(dst, { recursive: true })
    for (const name of await pfs.readdir(src)) {
      await copyInner(`${src}/${name}`, `${dst}/${name}`, depth + 1, nextAncestors)
    }
  }
  await copyInner(from, to, 0, new Set())
}

// --- 初期化 ---
export interface InitVfsOptions {
  /**
   * 初回起動の場合だけサンプル投入を止める（?initgitrepo= のclone先
   * /workspace/<repo> とseedがワークスペース直下で混ざらないため）。
   * 起動済みでワークスペースが空の場合は従来どおり投入する。
   */
  skipSeedIfFirstLaunch?: boolean
  /** 起動済みマーカー（localStorage）があるか。初回判定に使う */
  knownInitialized?: boolean
  /**
   * /home実体の希望（設定code-static.runtime.fs.backend）。
   * 既定opfs。indexeddbはロールバック用で、OPFS側ワークスペースは
   * 自動では戻らない。変更はリロード後に効く。
   */
  homeBackendPreference?: HomeBackendPreference
}

export interface InitVfsResult {
  /** ワークスペース未作成の初回起動か */
  firstLaunch: boolean
  /** /home実体の情報 */
  homeBackend: HomeBackendInfo | null
  /**
   * 初期表示に使うワークスペースフォルダのパス。
   * 初回作成時は実体 ~/workspace（/home/user/workspace）。
   * 既存のworkspaceファイルがある場合は、そのfolders先頭を尊重する
   * （保存済みの選択を上書きしないため）。
   */
  workspaceDir: string
}

let initPromise: Promise<InitVfsResult> | null = null

export function initVfs(
  sampleFiles: Record<string, string>,
  options: InitVfsOptions = {}
): Promise<InitVfsResult> {
  // 並行呼び出しは同じ初期化を共有し、失敗時は次回再試行できるようにする
  initPromise ??= initVfsInner(sampleFiles, options).catch((e) => {
    initPromise = null
    throw e
  })
  return initPromise
}

/** ワークスペースが空ならサンプルを投入する。 */
export async function seedWorkspaceIfEmpty(
  sampleFiles: Record<string, string>
): Promise<void> {
  const existing = await pfs.readdir(REAL_WORKSPACE_DIR).catch(() => [])
  if (existing.length > 0) return
  await seedWorkspaceMissingFiles(sampleFiles)
}

/**
 * サンプルのうち存在しないファイルだけを投入する（既存は上書きしない）。
 * ?initgitrepo= 初回clone失敗時、clone残骸フォルダが残っていても
 * seedで通常起動できるようにするためのフォールバック用。
 */
export async function seedWorkspaceMissingFiles(
  sampleFiles: Record<string, string>
): Promise<void> {
  for (const [name, content] of Object.entries(sampleFiles)) {
    const path = `${REAL_WORKSPACE_DIR}/${name}`
    if (await pathExists(path)) continue
    await pfs.mkdir(parentOf(path), { recursive: true })
    await pfs.writeFile(path, content)
  }
  notifyChange(REAL_WORKSPACE_DIR, FileChangeType.UPDATED)
}

async function initVfsInner(
  sampleFiles: Record<string, string>,
  options: InitVfsOptions
): Promise<InitVfsResult> {
  // /home・/tmp・/mntはデーモンWorker所有の実体（SAB必須。
  // SAB未対応環境はmain.tsが起動前に旧版案内画面で止める。
  // OPFS不可時はデーモン側でIndexedDB新実体へフォールバック）
  setHomeBackendPreference(options.homeBackendPreference ?? 'opfs')
  // 実行プロセス等の書き込みをエディタ・LSPへ通知する
  setHomeWatchHandler((path, type) => {
    // 未同期の保存があるパスは、自分のバックグラウンド書き込みを
    // 外部変更として通知しない（競合は書き込み側の署名判定で検知）
    if (realFolderSync.get(path) != null) return
    notifyChange(
      path,
      type === 'create'
        ? FileChangeType.ADDED
        : type === 'delete'
          ? FileChangeType.DELETED
          : FileChangeType.UPDATED
    )
  })
  const home = await ensureAvfsHome().catch((e) => {
    if ((e as { code?: string })?.code === 'EBUSY') {
      throw new Error(t('homeBackend.locked'))
    }
    throw e
  })
  const homeBackend: HomeBackendInfo | null = home.info
  await configure({
    mounts: {
      '/home': home.fileSystem,
      '/tmp': home.tmpFileSystem,
      '/mnt': home.mntFileSystem
    }
  })
  // 初回判定はseed・.bashrc投入の前に行う。ワークスペースが空で、
  // .bashrcも無く、起動済みマーカーも無い場合だけ初回とみなす
  // （全ファイル削除後の再訪を初回扱いしてcloneで上書きしないため）
  const workspaceEntries = await pfs
    .readdir(REAL_WORKSPACE_DIR)
    .catch(() => null)
  const firstLaunch =
    (workspaceEntries == null || workspaceEntries.length === 0) &&
    !(await pathExists(BASHRC_PATH)) &&
    options.knownInitialized !== true
  await pfs.mkdir(REAL_WORKSPACE_DIR, { recursive: true })
  // サンプルはワークスペース実体が空のときだけ投入（編集内容を上書きしない）。
  // ?initgitrepo= 初回clone時は投入せず、直下はclone先フォルダのみにする
  if (!(firstLaunch && options.skipSeedIfFirstLaunch === true)) {
    await seedWorkspaceIfEmpty(sampleFiles)
  }
  // .bashrc / .bash_history は無いときだけ初期投入（既存は上書きしない）
  if (!(await pathExists(BASHRC_PATH))) {
    await pfs.writeFile(BASHRC_PATH, DEFAULT_BASHRC)
  }
  if (!(await pathExists(BASH_HISTORY_PATH))) {
    await pfs.writeFile(BASH_HISTORY_PATH, '')
  }
  // ワークスペースファイルの実体は /home/user 側に置く。
  // 無いとき（初回）だけ作成し、folders は実体 ~/workspace
  // （/home/user/workspace）を指す。/workspace は互換用リンクとして残す。
  // 既存ファイルは保存済みのワークスペース選択（folders・設定等）として
  // 上書きしない。空ファイルだけは壊れた残骸として作り直す。
  const workspaceFileReal = '/home/user/workspace.code-workspace'
  const existingWorkspaceFile = await pfs
    .readFile(workspaceFileReal, 'utf8')
    .catch(() => null)
  let workspaceDir = REAL_WORKSPACE_DIR
  if (existingWorkspaceFile == null || existingWorkspaceFile.trim() === '') {
    await pfs.writeFile(
      workspaceFileReal,
      JSON.stringify({ folders: [{ path: REAL_WORKSPACE_DIR }] }, null, 2)
    )
  } else {
    // 初期エディタのパスを保存済みfolders先頭に合わせる。
    // JSONC（コメント等）で解析できない場合は従来の /workspace 表記に倒す
    // （ファイル自体はそのまま残し、VSCode側の解釈に任せる）。
    try {
      const parsed = JSON.parse(existingWorkspaceFile) as {
        folders?: { path?: unknown }[]
      }
      const first = parsed.folders?.[0]?.path
      if (typeof first === 'string' && first.startsWith('/')) {
        workspaceDir = first
      } else {
        workspaceDir = WORKSPACE_DIR
      }
    } catch {
      workspaceDir = WORKSPACE_DIR
    }
  }
  // ルート（InMemory）にシンボリックリンクを張る。ZenFSはマウント跨ぎの
  // リンク解決に対応している（readdir/readFile/writeFileともリンク先へ届く）
  for (const [target, link] of [
    [REAL_WORKSPACE_DIR, WORKSPACE_DIR],
    [workspaceFileReal, '/workspace.code-workspace']
  ] as const) {
    await pfs.symlink(target, link).catch((e: { code?: string }) => {
      if (e?.code !== 'EEXIST') throw e
    })
  }
  // rootfs（apt/dpkg導入分）を / へ展開する。プロバイダ登録前に
  // 張り、isHandledの対象も確定させる
  await refreshRootfsLinks().catch(() => {})
  registerFileSystemOverlay(
    1,
    new ZenFSProvider() as Parameters<typeof registerFileSystemOverlay>[1]
  )
  return { firstLaunch, homeBackend, workspaceDir }
}

// --- シェル用FSアダプタ（同じZenFSを共有） ---
export const shellFileSystem: ShellFileSystem = {
  async list(dir) {
    const entries = await pfs.readdir(dir, { withFileTypes: true })
    return Promise.all(
      entries.map(async (entry) => {
        const child = `${dir}/${entry.name}`.replace('//', '/')
        if (!entry.isSymbolicLink()) {
          const st = await pfs.stat(child).catch(() => null)
          return {
            name: entry.name,
            directory: entry.isDirectory(),
            mode: st != null ? st.mode & 0o7777 : undefined
          }
        }
        const [target, linkTarget] = await Promise.all([
          pfs.stat(child).catch(() => null),
          pfs.readlink(child).catch(() => undefined)
        ])
        return {
          name: entry.name,
          directory: target?.isDirectory() ?? false,
          symlink: true,
          linkTarget,
          mode: target != null ? target.mode & 0o7777 : undefined
        }
      })
    )
  },
  async read(path) {
    return new TextDecoder().decode(await pfs.readFile(path))
  },
  async write(path, content, append) {
    const exists = await pathExists(path)
    if (append) await pfs.appendFile(path, content)
    else await pfs.writeFile(path, content)
    notifyChange(path, exists ? FileChangeType.UPDATED : FileChangeType.ADDED)
  },
  async mkdir(path, recursive) {
    await pfs.mkdir(path, { recursive })
    notifyChange(path, FileChangeType.ADDED)
  },
  async remove(path, recursive) {
    await pfs.rm(path, { recursive, force: false })
    notifyChange(path, FileChangeType.DELETED)
  },
  async copy(from, to) {
    await copyPath(from, to)
    notifyChange(to, FileChangeType.ADDED)
  },
  async move(from, to) {
    await movePath(from, to)
    notifyChange(from, FileChangeType.DELETED)
    notifyChange(to, FileChangeType.ADDED)
  },
  async stat(path) {
    let st
    try {
      st = await pfs.stat(path)
    } catch (e) {
      // 「無い」と断定できるのはENOENT/ENOTDIRだけ。ストレージ障害を
      // null（存在しない）に潰すと、lsが「存在しません」と誤報する
      const code = (e as { code?: string })?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw e
      // リンク切れでも lstat が取れればリンクとして返す（ls / rm 用）
      const lst = await pfs.lstat(path).catch(() => null)
      if (lst?.isSymbolicLink()) {
        return {
          directory: false,
          size: lst.size,
          mtime: lst.mtimeMs,
          symlink: true,
          linkTarget: await pfs.readlink(path).catch(() => undefined),
          mode: lst.mode & 0o7777
        }
      }
      return null
    }
    const lst = await pfs.lstat(path).catch(() => null)
    const symlink = lst?.isSymbolicLink() ?? false
    return {
      directory: st.isDirectory(),
      size: st.size,
      mtime: st.mtimeMs,
      symlink,
      linkTarget: symlink
        ? await pfs.readlink(path).catch(() => undefined)
        : undefined,
      mode: st.mode & 0o7777
    }
  },
  async chmod(path, mode) {
    // modeは/home実体（デーモン側inode）に保持され永続化される。
    // /mntの実フォルダはWebAccess側の扱いに従う
    await pfs.chmod(path, mode)
    notifyChange(path, FileChangeType.UPDATED)
  },
  async readHead(path, maxBytes) {
    const handle = await pfs.open(path, 'r')
    try {
      const buffer = new Uint8Array(maxBytes)
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0)
      return buffer.slice(0, bytesRead)
    } finally {
      await handle.close()
    }
  },
  async symlink(target, path) {
    await pfs.symlink(target, path)
    notifyChange(path, FileChangeType.ADDED)
  },
  async hardlink(target, path) {
    await pfs.link(target, path)
    notifyChange(path, FileChangeType.ADDED)
  },
  async readlink(path) {
    return pfs.readlink(path)
  },
  async touch(path) {
    if (await pathExists(path)) {
      const now = new Date()
      await pfs.utimes(path, now, now).catch(() => {})
      notifyChange(path, FileChangeType.UPDATED)
    } else {
      await pfs.writeFile(path, '')
      notifyChange(path, FileChangeType.ADDED)
    }
  }
}

// --- 実フォルダのマウント ---
const mounts = new Map<string, FileSystemDirectoryHandle>()

export function mountedFolders(): string[] {
  return [...mounts.keys()]
}

// mount/unmountの直列化キュー。同名フォルダを並行に開くと、どちらも
// mounts未登録のまま同じマウント先を選び、後発のfs.mountが競合する。
// またunmountとポーリングが競合すると削除済みマウントの変更通知や
// snapshot残留が起きるため、着脱は1つずつ処理する
let mountQueue: Promise<unknown> = Promise.resolve()
function enqueueMountOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mountQueue.then(operation, operation)
  mountQueue = result.catch(() => {})
  return result
}

/**
 * ディレクトリハンドルを /mnt/<name> にマウントする。
 * 同名が既にあれば連番を付ける。マウント先パスを返す。
 */
export function mountDirectoryHandle(
  handle: FileSystemDirectoryHandle,
  name: string
): Promise<string> {
  return enqueueMountOperation(() => mountDirectoryHandleInner(handle, name))
}

async function mountDirectoryHandleInner(
  handle: FileSystemDirectoryHandle,
  name: string
): Promise<string> {
  const base = name.replace(/[\\/:*?"<>|]/g, '_') || 'folder'
  let mountPoint = `/mnt/${base}`
  for (let i = 2; mounts.has(mountPoint); i++) {
    mountPoint = `/mnt/${base}-${i}`
  }
  // デーモン内 WebAccess としてマウントする。ZenFS /mnt は
  // デーモン実体そのもののため、別途 ZenFS マウントは張らない。
  // 外部変更ポーリングもデーモン側（watch 経由で通知）。
  // 他タブが同名でマウント済みの場合はデーモン側で差し替わる
  // （マウント名のタブ間調停は未対応。同一フォルダ前提では実害なし）
  await mountDaemonWebAccess(mountPoint, handle)
  mounts.set(mountPoint, handle)
  // 前回未同期だった保存分があれば再同期する
  void realFolderSync.restore(mountPoint)
  notifyChange(mountPoint, FileChangeType.ADDED)
  return mountPoint
}

/** /mnt/<name> のマウントを解除する。実フォルダ自体には触らない。 */
export function unmountDirectoryHandle(
  mountPoint: string
): Promise<boolean> {
  return enqueueMountOperation(() => unmountDirectoryHandleInner(mountPoint))
}

async function unmountDirectoryHandleInner(
  mountPoint: string
): Promise<boolean> {
  if (!mounts.has(mountPoint)) return false
  // 未同期分を書き切ってから解除する（失敗時はマウントを残す）
  await realFolderSync.flush(mountPoint)
  mounts.delete(mountPoint)
  await unmountDaemonWebAccess(mountPoint).catch(() => {})
  notifyChange(mountPoint, FileChangeType.DELETED)
  return true
}

/** バイナリ書き込み（clang出力・python書き戻し用）。親ディレクトリも作る。 */
export async function writeBytes(path: string, data: Uint8Array): Promise<void> {
  const exists = await pathExists(path)
  await pfs.mkdir(parentOf(path), { recursive: true })
  await pfs.writeFile(path, data)
  notifyChange(path, exists ? FileChangeType.UPDATED : FileChangeType.ADDED)
}

/**
 * 無い場合だけバイナリを書く（既存ファイル・リンクは上書きしない）。
 * 書いたら true、既にあったら false。
 */
export async function writeBytesIfAbsent(
  path: string,
  data: Uint8Array
): Promise<boolean> {
  await pfs.mkdir(parentOf(path), { recursive: true })
  try {
    await pfs.writeFile(path, data, { flag: 'wx' })
  } catch (e) {
    if ((e as { code?: string })?.code === 'EEXIST') return false
    throw e
  }
  notifyChange(path, FileChangeType.ADDED)
  return true
}

/**
 * パス削除（pip uninstallの書き戻し等）。無ければ何もしない。
 * lstatで判定する: シンボリックリンク（リンク切れ含む）はリンク自体を
 * unlinkし（リンク先のディレクトリを消さない）、ディレクトリは
 * recursive削除、通常ファイルはunlinkする。
 */
export async function deletePath(path: string): Promise<void> {
  const lst = await pfs.lstat(path).catch((e: { code?: string }) => {
    // 存在しない（親がファイルの場合のENOTDIR含む）は従来どおり無視
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
    throw e
  })
  if (lst == null) return
  if (lst.isDirectory() && !lst.isSymbolicLink()) {
    await pfs.rm(path, { recursive: true, force: true })
  } else {
    await pfs.unlink(path)
  }
  notifyChange(path, FileChangeType.DELETED)
}

/** テスト・デバッグ用にZenFSのpromises APIを公開する。 */
export const zenfsPromises = pfs

/**
 * isomorphic-git等、fsオブジェクト（.promises付き）を要求する
 * ライブラリ向け。.promisesは再試行・エラー変換付きのpfsへ差し替える
 * （生のfs.promisesだと覆い隠されたストレージエラーがそのまま出る）。
 */
export const zenfsFs: typeof fs = new Proxy(fs, {
  get(target, prop, receiver) {
    if (prop === 'promises') return pfs
    return Reflect.get(target, prop, receiver)
  }
})
