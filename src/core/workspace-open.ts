// workspaceProvider.open の実処理。
//
// VSCode標準のターミナルリンク（ワークスペース外ディレクトリ）、
// 「フォルダを開く」「新規ウィンドウ」等は、最終的にここへ
// { folderUri } / { workspaceUri } / undefined の形で届く。
// 以前は無条件に location.reload() していたため、ターミナルで
// /usr/share/... のようなディレクトリリンクを押すとただ再読み込み
// されていた。再読み込みはせず、現在のウィンドウで処理する:
// - ディレクトリ: エクスプローラで表示（既存フォルダ配下でなければ
//   ワークスペースフォルダへ追加してから表示する）
// - ファイル: エディタで開く
// - 存在しない・開けない: 通知のみ
// - 空ウィンドウ要求（payload無し）: 同じIDEを新規タブで開く
import { t } from '../i18n'
import * as vscode from 'vscode'
import {
  isCoveredByFolders,
  isCurrentWorkspaceFile,
  normalizePath,
  planFolderOpen,
  planOpenPayload,
  workspaceFileFolders,
  type WorkspaceOpenPlan
} from './workspace-open-core.js'

interface UriLike {
  scheme?: string
  path?: string
  fsPath?: string
}

export interface WorkspaceToOpen {
  folderUri?: UriLike
  workspaceUri?: UriLike
}

function uriPath(uri: UriLike): string {
  if (typeof uri.fsPath === 'string' && uri.fsPath !== '') return uri.fsPath
  try {
    return decodeURIComponent(uri.path ?? '/')
  } catch {
    return uri.path ?? '/'
  }
}

function currentFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((folder) =>
    normalizePath(folder.uri.fsPath)
  )
}

async function targetKind(
  uri: vscode.Uri
): Promise<'directory' | 'file' | 'missing'> {
  try {
    const stat = await vscode.workspace.fs.stat(uri)
    return stat.type & vscode.FileType.Directory ? 'directory' : 'file'
  } catch {
    return 'missing'
  }
}

/** フォルダ追加がワークスペースへ反映されるまで少し待つ。 */
async function waitForFolder(path: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    if (isCoveredByFolders(path, currentFolderPaths())) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function revealFolder(path: string, addFolder: boolean): Promise<void> {
  const uri = vscode.Uri.file(path)
  if (addFolder) {
    const folders = vscode.workspace.workspaceFolders ?? []
    const name = path.split('/').filter(Boolean).pop() ?? path
    vscode.workspace.updateWorkspaceFolders(folders.length, 0, { uri, name })
    await waitForFolder(path)
  }
  // ワークスペース内フォルダのターミナルリンクと同じ経路で表示する
  await vscode.commands.executeCommand('revealInExplorer', uri)
}

async function executePlan(plan: WorkspaceOpenPlan): Promise<void> {
  switch (plan.type) {
    case 'reveal-folder':
      await revealFolder(plan.path, plan.addFolder)
      return
    case 'open-file':
      await vscode.commands.executeCommand(
        'vscode.open',
        vscode.Uri.file(plan.path)
      )
      return
    case 'notify-missing':
      void vscode.window.showWarningMessage(
        t('workspaceOpen.notFound', { path: plan.path })
      )
      return
    case 'notify-unsupported':
      void vscode.window.showWarningMessage(
        t('workspaceOpen.unsupported', { detail: plan.detail })
      )
      return
  }
}

async function openFolderUri(uri: UriLike): Promise<void> {
  if (uri.scheme != null && uri.scheme !== 'file') {
    await executePlan({
      type: 'notify-unsupported',
      detail: `${uri.scheme}:${uri.path ?? ''}`
    })
    return
  }
  const path = normalizePath(uriPath(uri))
  const kind = await targetKind(vscode.Uri.file(path))
  await executePlan(planFolderOpen(path, kind, currentFolderPaths()))
}

async function openWorkspaceUri(uri: UriLike): Promise<void> {
  if (uri.scheme != null && uri.scheme !== 'file') {
    await executePlan({
      type: 'notify-unsupported',
      detail: `${uri.scheme}:${uri.path ?? ''}`
    })
    return
  }
  const path = normalizePath(uriPath(uri))
  // 現在のワークスペースファイル自身なら何もしない（再読み込みしない）
  if (isCurrentWorkspaceFile(path)) return
  let content: string
  try {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(path))
    content = new TextDecoder().decode(bytes)
  } catch {
    await executePlan({ type: 'notify-missing', path })
    return
  }
  const folders = workspaceFileFolders(content, path)
  if (folders == null || folders.length === 0) {
    await executePlan({ type: 'notify-unsupported', detail: path })
    return
  }
  // ワークスペースファイルのフォルダ群を現在のワークスペースへ追加して
  // 先頭を表示する（設定等は取り込まない。ワークスペース自体の切替は
  // このIDEでは行わない）
  let firstExisting: string | null = null
  for (const folder of folders) {
    const kind = await targetKind(vscode.Uri.file(folder))
    if (kind !== 'directory') continue
    firstExisting ??= folder
    if (!isCoveredByFolders(folder, currentFolderPaths())) {
      const current = vscode.workspace.workspaceFolders ?? []
      const name = folder.split('/').filter(Boolean).pop() ?? folder
      vscode.workspace.updateWorkspaceFolders(current.length, 0, {
        uri: vscode.Uri.file(folder),
        name
      })
      await waitForFolder(folder)
    }
  }
  if (firstExisting == null) {
    await executePlan({ type: 'notify-missing', path: folders[0] })
    return
  }
  await vscode.commands.executeCommand(
    'revealInExplorer',
    vscode.Uri.file(firstExisting)
  )
}

/**
 * workspaceProvider.open 本体。戻り値falseは「新規タブがブロックされた」
 * 場合のみで、workbench側が再試行ダイアログを出す。
 */
export async function openWorkspaceInPlace(
  workspace: WorkspaceToOpen | undefined,
  options?: { reuse?: boolean; payload?: object }
): Promise<boolean> {
  try {
    if (workspace?.folderUri) {
      await openFolderUri(workspace.folderUri)
      return true
    }
    if (workspace?.workspaceUri) {
      await openWorkspaceUri(workspace.workspaceUri)
      return true
    }
    const payloadPlan = planOpenPayload(options?.payload)
    if (payloadPlan != null) {
      if (payloadPlan.type === 'open-file') {
        const kind = await targetKind(vscode.Uri.file(payloadPlan.path))
        await executePlan(
          planFolderOpen(payloadPlan.path, kind, currentFolderPaths())
        )
      } else {
        await executePlan(payloadPlan)
      }
      return true
    }
    // 本物の新規ウィンドウ要求: 現在のページは再読み込みせず、
    // 同じIDEを新規タブで開く
    return window.open(window.location.href, '_blank') != null
  } catch (e) {
    void vscode.window.showWarningMessage(
      t('workspaceOpen.openFailed', {
        detail: e instanceof Error ? e.message : String(e)
      })
    )
    return true
  }
}
