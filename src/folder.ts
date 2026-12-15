// Chromeのフォルダを開く（File System Access API）。
// 選んだフォルダは /mnt/<名前> にZenFSマウントして直接編集する（edit-in-place）。
// ハンドルはIndexedDBに保存し、再訪時に権限再付与して復元できる。
import * as vscode from 'vscode'
import { uploadFolderFiles } from './upload'
import {
  mountDirectoryHandle,
  mountedFolders,
  unmountDirectoryHandle,
  zenfsPromises
} from './vfs'

interface DirectoryPickerOptions {
  mode?: 'read' | 'readwrite'
}
type ShowDirectoryPicker = (
  options?: DirectoryPickerOptions
) => Promise<FileSystemDirectoryHandle>

interface PermissionCapableHandle extends FileSystemDirectoryHandle {
  queryPermission?: (options: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
  requestPermission?: (options: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>
}

function getPicker(): ShowDirectoryPicker | null {
  const picker = (window as { showDirectoryPicker?: ShowDirectoryPicker })
    .showDirectoryPicker
  return typeof picker === 'function' ? picker.bind(window) : null
}

// --- ハンドルの永続化（IndexedDBに構造化クローンで保存） ---
const DB_NAME = 'browser-ide'
const STORE_NAME = 'handles'
const LAST_FOLDER_KEY = 'lastFolder'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openDb()
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const request = db.transaction(STORE_NAME).objectStore(STORE_NAME).get(key)
      request.onsuccess = () => resolve((request.result as T) ?? null)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

interface SavedFolder {
  handle: FileSystemDirectoryHandle
  name: string
}

// --- マウントしてワークスペースフォルダに追加 ---
export async function mountAndAddFolder(
  handle: FileSystemDirectoryHandle,
  name: string
): Promise<string> {
  const mountPoint = await mountDirectoryHandle(handle, name)
  const folders = vscode.workspace.workspaceFolders ?? []
  const already = folders.some((f) => f.uri.path === mountPoint)
  if (!already) {
    vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
      uri: vscode.Uri.file(mountPoint),
      name
    })
  }
  return mountPoint
}

async function ensurePermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const capable = handle as PermissionCapableHandle
  if (typeof capable.queryPermission !== 'function') return true // OPFS等
  const options = { mode: 'readwrite' as const }
  if ((await capable.queryPermission(options)) === 'granted') return true
  if (typeof capable.requestPermission !== 'function') return false
  // requestPermission はユーザー操作起点でないと拒否される（コマンド実行時は可）
  return (await capable.requestPermission(options)) === 'granted'
}

// --- コマンド ---
export async function openFolderCommand(): Promise<void> {
  const picker = getPicker()
  if (picker == null) {
    await vscode.window.showErrorMessage(
      'このブラウザは File System Access API に対応していないため、フォルダを開けません（Chrome / Edge で利用可能）。'
    )
    return
  }
  let handle: FileSystemDirectoryHandle
  try {
    handle = await picker({ mode: 'readwrite' })
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') return
    await vscode.window.showErrorMessage(
      `フォルダ選択に失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
    return
  }
  try {
    const mountPoint = await mountAndAddFolder(handle, handle.name)
    // 保存失敗でマウント自体を失敗扱いにしない
    await idbSet(LAST_FOLDER_KEY, { handle, name: handle.name } satisfies SavedFolder).catch(
      (e) => console.warn('フォルダハンドルの保存に失敗:', e)
    )
    await vscode.window.showInformationMessage(
      `フォルダ「${handle.name}」を ${mountPoint} にマウントしました。編集は実フォルダへ直接反映されます。`
    )
  } catch (e) {
    await vscode.window.showErrorMessage(
      `フォルダを開けませんでした: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

export async function reopenFolderCommand(): Promise<void> {
  const saved = await idbGet<SavedFolder>(LAST_FOLDER_KEY).catch(() => null)
  if (saved == null) {
    await vscode.window.showInformationMessage('前回開いたフォルダがありません。')
    return
  }
  if (mountedFolders().some((m) => m === `/mnt/${saved.name}`)) {
    await vscode.window.showInformationMessage(
      `フォルダ「${saved.name}」は既にマウントされています。`
    )
    return
  }
  try {
    if (!(await ensurePermission(saved.handle))) {
      await vscode.window.showWarningMessage(
        `フォルダ「${saved.name}」へのアクセス権限が許可されませんでした。`
      )
      return
    }
    const mountPoint = await mountAndAddFolder(saved.handle, saved.name)
    await vscode.window.showInformationMessage(
      `フォルダ「${saved.name}」を ${mountPoint} に再度マウントしました。`
    )
  } catch (e) {
    await vscode.window.showErrorMessage(
      `フォルダを再度開けませんでした: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

/** File System Access API（フォルダマウント）が使えるブラウザか。 */
export function folderMountSupported(): boolean {
  return getPicker() != null
}

/**
 * マウント解除。右クリック対象が /mnt/<name> 配下ならそのマウントを、
 * 対象が無い/範囲外ならマウント一覧から選ばせる。
 */
export async function unmountFolderCommand(
  uri?: vscode.Uri
): Promise<void> {
  const mounts = mountedFolders()
  if (mounts.length === 0) {
    await vscode.window.showInformationMessage(
      'マウント中のフォルダがありません。'
    )
    return
  }
  let mountPoint: string | undefined
  if (uri) {
    mountPoint = mounts.find(
      (m) => uri.path === m || uri.path.startsWith(`${m}/`)
    )
  }
  if (!mountPoint) {
    mountPoint = await vscode.window.showQuickPick(mounts, {
      placeHolder: 'マウント解除するフォルダを選択'
    })
    if (!mountPoint) return
  }
  const name = mountPoint.replace(/^\/mnt\//, '')
  try {
    await unmountDirectoryHandle(mountPoint)
  } catch (e) {
    await vscode.window.showErrorMessage(
      `マウント解除に失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
    return
  }
  const folders = vscode.workspace.workspaceFolders ?? []
  const index = folders.findIndex((f) => f.uri.path === mountPoint)
  if (index >= 0) {
    vscode.workspace.updateWorkspaceFolders(index, 1)
  }
  await vscode.window.showInformationMessage(
    `フォルダ「${name}」のマウントを解除しました（実フォルダの内容はそのままです）。`
  )
}

/** 起動時: 前回のフォルダがあれば通知から復元できるようにする。 */
export async function promptReopenLastFolder(): Promise<void> {
  const saved = await idbGet<SavedFolder>(LAST_FOLDER_KEY).catch(() => null)
  if (saved == null) return
  const action = await vscode.window.showInformationMessage(
    `前回開いたフォルダ「${saved.name}」があります。`,
    '再度開く'
  )
  if (action === '再度開く') {
    await reopenFolderCommand()
  }
}

/** 検証・デバッグ用フック（ヘッドレス検証でOPFSハンドルをマウントする等）。 */
export function installTestHook(): void {
  ;(window as unknown as { __browserIde: unknown }).__browserIde = {
    mountDirectoryHandle: mountAndAddFolder,
    mountedFolders,
    fs: zenfsPromises,
    vscode,
    uploadFolderFiles: (
      destDir: string,
      files: { relativePath: string; data: number[] }[],
      overwrite: boolean
    ) =>
      uploadFolderFiles(
        destDir,
        files.map((file) => ({
          relativePath: file.relativePath,
          data: new Uint8Array(file.data)
        })),
        { overwrite }
      )
  }
}
