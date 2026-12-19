// ?initgitrepo=<https URL> による初回clone。
//
// - clone先は初回・起動済みを問わず常にワークスペース内のサブフォルダ
//   /workspace/<repo>（repo名はURL末尾から導出、.git除去。同名の
//   非空フォルダ・ファイルがあれば連番で回避し、上書きしない）。
// - 初回起動（ワークスペース未作成）: サンプルを投入せずcloneしてから
//   起動する（直下にrepoフォルダだけが並び、seedと混ざらない）。
//   clone失敗時はサンプルを投入して通常起動し、理由を起動後に表示する。
// - 起動済み: 起動後にcloneするかモーダルダイアログで確認し、承認時のみ
//   cloneする。
// - URLはhttpsのみ許可（認証情報埋め込み・平文http・その他スキーム拒否）。
//   認証は既存の保存トークン経路（ホスト紐付け）を使う。
// - パラメーターは処理前にURLから除去し、再読み込みで繰り返さない。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { cloneRepository, repoNameFromUrl } from '../git/git'
import { REAL_WORKSPACE_DIR, WORKSPACE_DIR, zenfsPromises } from './vfs'
import { seedSampleWorkspace } from './workspace'

export const INIT_GIT_REPO_PARAM = 'initgitrepo'
const INITIALIZED_KEY = 'code-static.initialized'

type Pending =
  | { kind: 'clone'; url: string }
  | { kind: 'error'; message: string }

let pending: Pending | null = null

/** 起動済みマーカーがあるか（初回判定用）。 */
export function knownInitialized(): boolean {
  try {
    return localStorage.getItem(INITIALIZED_KEY) != null
  } catch {
    return false
  }
}

export function markInitialized(): void {
  try {
    localStorage.setItem(INITIALIZED_KEY, '1')
  } catch {
    // localStorage不可環境ではワークスペース実体で判定する
  }
}

/**
 * ?initgitrepo= の値を検証する。https URLで、認証情報が埋め込まれて
 * いないものだけ許可する（任意スキーム・平文・資格情報付きURLで
 * トークンを漏らしたりローカル経路を開いたりしないため）。
 */
export function validateInitGitRepoUrl(raw: string): string | null {
  if (raw.length === 0 || raw.length > 2048) return null
  if (/[\s\u0000-\u001f]/.test(raw)) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.hostname === '') return null
  return url.toString()
}

/**
 * URLから ?initgitrepo= を取り除いて値を返す（無ければnull）。
 * 処理の成否によらず除去し、再読み込みで繰り返さない。
 */
export function takeInitGitRepoParam(): string | null {
  const url = new URL(window.location.href)
  const raw = url.searchParams.get(INIT_GIT_REPO_PARAM)
  if (raw == null) return null
  url.searchParams.delete(INIT_GIT_REPO_PARAM)
  window.history.replaceState(null, '', url.toString())
  return raw
}

function setLoadingMessage(message: string): void {
  const element = document.getElementById('loading-msg')
  if (element != null) element.textContent = message
}

/**
 * ワークスペース初期化後・workbench初期化前に呼ぶ。
 * 初回起動ならcloneまで済ませ、起動済みならダイアログ用に保留する。
 */
export async function prepareInitGitRepo(
  raw: string | null,
  firstLaunch: boolean
): Promise<void> {
  if (raw == null) return
  const url = validateInitGitRepoUrl(raw)
  if (url == null) {
    pending = { kind: 'error', message: t('initRepo.invalidUrl') }
    return
  }
  if (!firstLaunch) {
    pending = { kind: 'clone', url }
    return
  }
  setLoadingMessage(t('initRepo.cloning', { url }))
  try {
    await cloneRepository(
      url,
      await uniqueCloneDir(url),
      (progress) =>
        setLoadingMessage(t('initRepo.cloningProgress', { url, progress })),
      // workbench初期化前はトークン入力を出せない（保存トークンのみ）
      { promptForToken: false }
    )
  } catch (e) {
    // clone失敗時はサンプル投入で通常起動し、理由は起動後に表示する。
    // 中途半端なclone残骸フォルダは残し、seedは存在しない分だけ投入する
    await seedSampleWorkspace().catch(() => {})
    pending = {
      kind: 'error',
      message: t('initRepo.cloneFailed', {
        url,
        detail: e instanceof Error ? e.message : String(e)
      })
    }
  }
}

/** 表示用パス（実体 /home/user/workspace/<repo> → /workspace/<repo>）。 */
function displayDir(dir: string): string {
  return dir.startsWith(`${REAL_WORKSPACE_DIR}/`)
    ? WORKSPACE_DIR + dir.slice(REAL_WORKSPACE_DIR.length)
    : dir
}

/**
 * clone先サブフォルダ /workspace/<repo> の実体パスを決める
 * （同名の非空フォルダ・ファイルがあれば連番で回避し、上書きしない）。
 */
async function uniqueCloneDir(url: string): Promise<string> {
  let rawName = repoNameFromUrl(url)
  try {
    rawName = decodeURIComponent(rawName)
  } catch {
    // 不正な%エスケープはそのまま使う
  }
  const sanitized = rawName.replace(/[\\/:*?"<>|]/g, '_')
  const base =
    sanitized === '' || sanitized === '.' || sanitized === '..'
      ? 'repository'
      : sanitized
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`
    const dir = `${REAL_WORKSPACE_DIR}/${name}`
    const stat = await zenfsPromises.stat(dir).catch(() => null)
    if (stat == null) return dir
    if (stat.isDirectory()) {
      const entries = await zenfsPromises.readdir(dir).catch(() => [])
      if (entries.length === 0) return dir
    }
  }
}

/**
 * 起動後（workbench初期化・拡張有効化後）に呼ぶ。
 * 起動済みの場合のclone確認ダイアログと、エラー表示を行う。
 */
export async function promptPendingInitGitRepo(): Promise<void> {
  const current = pending
  pending = null
  if (current == null) return
  if (current.kind === 'error') {
    await vscode.window.showErrorMessage(current.message)
    return
  }
  const url = current.url
  const dir = await uniqueCloneDir(url)
  const action = await vscode.window.showInformationMessage(
    t('initRepo.confirm', { url, dir: displayDir(dir) }),
    { modal: true },
    t('initRepo.clone')
  )
  if (action !== t('initRepo.clone')) return
  try {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('initRepo.cloning', { url }),
        cancellable: false
      },
      async (progress) => {
        await cloneRepository(url, dir, (message) =>
          progress.report({ message })
        )
      }
    )
    await vscode.window.showInformationMessage(
      t('initRepo.cloned', { dir: displayDir(dir) })
    )
  } catch (e) {
    await vscode.window.showErrorMessage(
      t('initRepo.cloneFailed', {
        url,
        detail: e instanceof Error ? e.message : String(e)
      })
    )
  }
}
