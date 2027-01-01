// 初回起動FSへの遅延追加。
//
// 大きめの追加ファイル（CLIツールdeb、デモzip、機能ドキュメントzip）は
// 初期FSの実体には含めず、workbench起動後に「追加ファイルを
// ダウンロードしています」の進捗通知を出しながら取得し、
// ~/workspace/<file> へ追加する。展開はしない。既存ファイルは
// 上書きせず、不足分だけ取得する。
// 完了判定は世代番号（initial-files-core.js の since）で行う。
// 完了済み世代以下のファイルは削除されても再追加せず、後から
// 追加された新しい世代のファイルだけが完了済みプロファイルにも
// 一度届く。取得失敗時は完了扱いにせず、エラー通知の再試行
// ボタンか次回起動で不足分だけ再試行する。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { fetchBytesCapped, verifySha256 } from './integrity'
import {
  INITIAL_FILES,
  INITIAL_FILES_VERSION,
  initialFilesToDownload,
  type InitialFile
} from './initial-files-core.js'
import { withNotificationProgress } from './progress'
import { REAL_WORKSPACE_DIR, writeBytesIfAbsent, zenfsPromises } from './vfs'

const COMPLETED_VERSION_KEY = 'code-static.initialFiles.completedVersion'
// 世代管理導入前の完了マーカー。あれば世代1完了として扱う。
const LEGACY_COMPLETED_KEY = 'code-static.initialFiles.v1.completed'
const LOCK_NAME = 'code-static.initialFiles.v1'

function completedVersion(): number {
  try {
    const stored = Number(localStorage.getItem(COMPLETED_VERSION_KEY))
    if (Number.isInteger(stored) && stored > 0) return stored
    if (localStorage.getItem(LEGACY_COMPLETED_KEY) != null) return 1
  } catch {
    // localStorage不可環境では既存ファイルの有無で判定する
  }
  return 0
}

function markCompleted(): void {
  try {
    localStorage.setItem(
      COMPLETED_VERSION_KEY,
      String(INITIAL_FILES_VERSION)
    )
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

/**
 * まだワークスペースへ配置されていない追加ファイル一覧。
 * オフライン一括取得の事前表示・完了確認で使う。
 */
export async function initialFilesPending(): Promise<InitialFile[]> {
  const done = completedVersion()
  if (done >= INITIAL_FILES_VERSION) return []
  const existingFileNames: string[] = []
  for (const file of INITIAL_FILES) {
    if (file.since <= done) continue
    if (await pathExists(`${REAL_WORKSPACE_DIR}/${file.fileName}`)) {
      existingFileNames.push(file.fileName)
    }
  }
  return initialFilesToDownload({
    completedVersion: done,
    existingFileNames
  })
}

async function ensureInitialFilesInner(): Promise<void> {
  if (completedVersion() >= INITIAL_FILES_VERSION) return
  const missing = await initialFilesPending()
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
