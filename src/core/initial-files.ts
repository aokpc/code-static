// 初回起動FSへの遅延追加。
//
// 大きめの追加ファイル（CLIツールdeb、デモzip）は初期FSの実体には
// 含めず、workbench起動後に「追加ファイルをダウンロードしています」
// の進捗通知を出しながら取得し、~/workspace/<file> へ追加する。
// 展開はしない。既存ファイルは上書きせず、不足分だけ取得する。
// 完了マーカーを付けたら以後は通知も取得もしない（削除されても
// 再追加しない）。取得失敗時は完了扱いにせず、エラー通知の
// 再試行ボタンか次回起動で不足分だけ再試行する。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { fetchBytesCapped, verifySha256 } from './integrity'
import {
  INITIAL_FILES,
  initialFilesToDownload,
  type InitialFile
} from './initial-files-core.js'
import { withNotificationProgress } from './progress'
import { REAL_WORKSPACE_DIR, writeBytesIfAbsent, zenfsPromises } from './vfs'

const COMPLETED_KEY = 'browser-ide.initialFiles.v1.completed'
const LOCK_NAME = 'browser-ide.initialFiles.v1'

function isCompleted(): boolean {
  try {
    return localStorage.getItem(COMPLETED_KEY) != null
  } catch {
    return false
  }
}

function markCompleted(): void {
  try {
    localStorage.setItem(COMPLETED_KEY, '1')
  } catch {
    // localStorage不可環境では既存ファイルの有無で判定する
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await zenfsPromises.lstat(path)
    return true
  } catch (e) {
    const code = (e as { code?: string })?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw e
  }
}

async function download(file: InitialFile): Promise<void> {
  const url = new URL(file.assetPath, document.baseURI).href
  const bytes = await fetchBytesCapped(url, file.bytes, file.fileName)
  if (bytes.length !== file.bytes) {
    throw new Error(
      t('initialFiles.sizeMismatch', {
        file: file.fileName,
        expected: file.bytes,
        actual: bytes.length
      })
    )
  }
  await verifySha256(bytes, file.sha256, file.fileName)
  await writeBytesIfAbsent(`${REAL_WORKSPACE_DIR}/${file.fileName}`, bytes)
}

async function ensureInitialFilesInner(): Promise<void> {
  if (isCompleted()) return
  const existingFileNames: string[] = []
  for (const file of INITIAL_FILES) {
    if (await pathExists(`${REAL_WORKSPACE_DIR}/${file.fileName}`)) {
      existingFileNames.push(file.fileName)
    }
  }
  const missing = initialFilesToDownload({
    completed: false,
    existingFileNames
  })
  if (missing.length === 0) {
    markCompleted()
    return
  }
  await withNotificationProgress(
    t('initialFiles.downloading'),
    async (progress) => {
      for (const file of missing) {
        progress.report({ message: file.fileName })
        await download(file)
      }
    }
  )
  markCompleted()
}

let inFlight: Promise<void> | null = null

/**
 * 追加ファイルを一度だけダウンロードして ~/workspace へ追加する。
 * 失敗時はエラー通知を出し、再試行ボタンで不足分だけやり直せる。
 */
export function ensureInitialFiles(): Promise<void> {
  inFlight ??= (async () => {
    try {
      // 複数タブ同時起動でも取得を1本にまとめる
      if (navigator.locks != null) {
        await navigator.locks.request(LOCK_NAME, ensureInitialFilesInner)
      } else {
        await ensureInitialFilesInner()
      }
    } catch (e) {
      const retry = t('initialFiles.retry')
      const action = await vscode.window.showErrorMessage(
        t('initialFiles.failed', {
          message: e instanceof Error ? e.message : String(e)
        }),
        retry
      )
      if (action === retry) {
        inFlight = null
        await ensureInitialFiles()
      }
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}
