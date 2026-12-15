// フォルダのアップロード（エクスプローラ右クリック）。
//
// <input type="file" webkitdirectory> で選択したフォルダの中身を、
// 右クリックしたフォルダ配下へコピーする。File System Accessが
// 使えないブラウザでも動く互換方式（実フォルダの直接編集ではなくコピー）。
// - ディレクトリ構造を保持し、バイナリもそのままコピーする
// - 選択したフォルダ名のサブフォルダとして入る（VSCodeのアップロードと同じ）
// - .git 等も含めてすべてコピーする（選んだフォルダをそのまま持ってくる想定）
// - 空ディレクトリはwebkitdirectoryの仕様で取得できないため作られない
import { t } from '../i18n'
import * as vscode from 'vscode'
import { isBuiltinPath } from './builtin-files'
import { WORKSPACE_DIR, writeBytes, zenfsPromises } from './vfs'

export interface UploadFileEntry {
  /** 選択フォルダ名を含む相対パス（例: myproj/src/main.c） */
  relativePath: string
  data: Uint8Array
}

export interface UploadResult {
  copied: number
  skipped: number
  failed: number
  totalBytes: number
}

const WARN_FILE_COUNT = 2000
const WARN_TOTAL_BYTES = 256 * 1024 * 1024

function parentOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await zenfsPromises.stat(path)
    return true
  } catch {
    return false
  }
}

function isWritableDest(path: string): boolean {
  return (
    !isBuiltinPath(path) &&
    /^\/(workspace|home|tmp|mnt)(\/|$)/.test(path)
  )
}

/**
 * ファイル群を destDir 配下へコピーする本体（検証用フックからも使う）。
 * 衝突時は overwrite=false なら既存ファイルをスキップする。
 */
export async function uploadFolderFiles(
  destDir: string,
  files: UploadFileEntry[],
  options: {
    overwrite: boolean
    token?: vscode.CancellationToken
    onProgress?: (done: number, total: number, currentPath: string) => void
  }
): Promise<UploadResult> {
  let copied = 0
  let skipped = 0
  let failed = 0
  let totalBytes = 0
  for (const [index, file] of files.entries()) {
    if (options.token?.isCancellationRequested) break
    // パストラバーサル防止（webkitRelativePathは通常安全だが念のため）
    const rel = file.relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (rel === '' || rel.split('/').includes('..')) {
      skipped++
      continue
    }
    const dest = `${destDir.replace(/\/$/, '')}/${rel}`
    options.onProgress?.(index, files.length, rel)
    if (!options.overwrite && (await pathExists(dest))) {
      skipped++
      continue
    }
    try {
      await writeBytes(dest, file.data)
      copied++
      totalBytes += file.data.length
    } catch (e) {
      // 1件の失敗で全体を止めず、件数を数えて続ける
      failed++
      console.warn(`アップロード失敗 (${rel}):`, e)
    }
  }
  options.onProgress?.(files.length, files.length, '')
  return { copied, skipped, failed, totalBytes }
}

function pickFolderFiles(): Promise<File[] | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    // webkitdirectoryは標準型に無い
    ;(input as unknown as { webkitdirectory: boolean }).webkitdirectory = true
    input.style.display = 'none'
    document.body.appendChild(input)
    let settled = false
    const finish = (files: File[] | null): void => {
      if (settled) return
      settled = true
      input.remove()
      resolve(files)
    }
    input.addEventListener('change', () => {
      finish(input.files != null && input.files.length > 0 ? [...input.files] : null)
    })
    input.addEventListener('cancel', () => finish(null))
    // cancelイベント非対応ブラウザでは、ダイアログを閉じてフォーカスが
    // 戻った時点で未選択ならキャンセルとみなす（未解決のまま残さない）
    const onFocus = (): void => {
      setTimeout(() => {
        if (!settled && (input.files == null || input.files.length === 0)) {
          finish(null)
        }
      }, 500)
    }
    window.addEventListener('focus', onFocus, { once: true })
    input.click()
  })
}

/** 右クリック先（無ければワークスペースルート）へフォルダをアップロードする。 */
export async function uploadFolderCommand(target?: vscode.Uri): Promise<void> {
  let destDir = WORKSPACE_DIR
  if (target != null) {
    const stat = await Promise.resolve(vscode.workspace.fs.stat(target)).catch(
      () => null
    )
    destDir =
      stat != null && (stat.type & vscode.FileType.Directory) !== 0
        ? target.path
        : parentOf(target.path)
  }
  if (!isWritableDest(destDir)) {
    await vscode.window.showErrorMessage(
      t('upload.badDest', { dest: destDir })
    )
    return
  }

  const picked = await pickFolderFiles()
  if (picked == null || picked.length === 0) return

  // 全ファイルをメモリへ読む前に、件数・合計サイズで警告する
  const totalBytes = picked.reduce((sum, file) => sum + file.size, 0)
  if (picked.length > WARN_FILE_COUNT || totalBytes > WARN_TOTAL_BYTES) {
    const sizeMb = (totalBytes / 1024 / 1024).toFixed(1)
    const answer = await vscode.window.showWarningMessage(
      t('upload.confirmLarge', { count: picked.length, sizeMb }),
      { modal: true },
      t('common.continue')
    )
    if (answer !== t('common.continue')) return
  }

  // 既存ファイルとの衝突確認
  let overwrite = true
  const collisions: string[] = []
  for (const file of picked) {
    const relativePath = file.webkitRelativePath || file.name
    const dest = `${destDir.replace(/\/$/, '')}/${relativePath}`
    if (await pathExists(dest)) collisions.push(relativePath)
    if (collisions.length >= 5) break
  }
  if (collisions.length > 0) {
    const answer = await vscode.window.showWarningMessage(
      t('upload.collision', { example: collisions[0] }),
      { modal: true },
      t('upload.overwrite'),
      t('upload.skipExisting')
    )
    if (answer == null) return
    overwrite = answer === t('upload.overwrite')
  }

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t('upload.progress', { dest: destDir }),
      cancellable: true
    },
    async (progress, token) => {
      // 1件ずつ読んで書く（全件をメモリに保持しない）
      let copied = 0
      let skipped = 0
      let failed = 0
      let copiedBytes = 0
      let lastPercent = 0
      for (const [index, file] of picked.entries()) {
        if (token.isCancellationRequested) break
        const relativePath = file.webkitRelativePath || file.name
        const percent = Math.floor((index / picked.length) * 100)
        progress.report({
          increment: percent - lastPercent,
          message: `${index}/${picked.length} ${relativePath}`
        })
        lastPercent = percent
        try {
          const data = new Uint8Array(await file.arrayBuffer())
          const one = await uploadFolderFiles(
            destDir,
            [{ relativePath, data }],
            { overwrite }
          )
          copied += one.copied
          skipped += one.skipped
          failed += one.failed
          copiedBytes += one.totalBytes
        } catch (e) {
          failed++
          console.warn(`アップロード失敗 (${relativePath}):`, e)
        }
      }
      return { copied, skipped, failed, totalBytes: copiedBytes }
    }
  )
  const sizeMb = (result.totalBytes / 1024 / 1024).toFixed(1)
  await vscode.window.showInformationMessage(
    t('upload.done', { count: result.copied, sizeMb }) +
      (result.skipped > 0 ? t('upload.skipped', { count: result.skipped }) : '') +
      (result.failed > 0 ? t('upload.failedCount', { count: result.failed }) : '') +
      ` → ${destDir}`
  )
}
