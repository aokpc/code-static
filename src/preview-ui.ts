// プレビュー配信のUI（内蔵拡張 browser-ide.preview-ui）。
//
// iframeタブ（パネル）の表示、reload / 新規タブ / 停止ボタン、
// 配信中通知（停止ボタン付き）とステータスバー、フォルダ選択を担当する。
// 配信実体は preview-server.ts（browser-ide.preview-server）で、
// PreviewServerApi 経由でのみ連携する。この拡張を無効化しても
// 配信セッションは止まらない（パネルと通知が消えるだけ）。
import * as vscode from 'vscode'
import {
  PreviewHostConnectionError,
  getPreviewServerApi,
  type PreviewServerApi,
  type PreviewSessionInfo
} from './preview-server'
import { mountedFolders, zenfsPromises } from './vfs'

const pfs = zenfsPromises
const EXCLUDE_DIRS = new Set(['.git', 'node_modules'])

// --- フォルダ選択 ---

async function enumerateFolders(): Promise<string[]> {
  const roots = ['/workspace', ...mountedFolders()]
  const folders: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (folders.length >= 300) return
    folders.push(dir)
    if (depth <= 0) return
    const entries = await pfs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || EXCLUDE_DIRS.has(entry.name)) continue
      await walk(`${dir}/${entry.name}`, depth - 1)
    }
  }
  for (const root of roots) {
    if (await pfs.stat(root).catch(() => null)) await walk(root, 3)
  }
  return folders
}

async function pickFolder(api: typeof vscode): Promise<string | undefined> {
  const folders = await enumerateFolders()
  const picked = await api.window.showQuickPick(
    [
      ...folders.map((folder) => ({ label: folder })),
      { label: '$(edit) パスを直接入力…' }
    ],
    { placeHolder: 'プレビュー配信するフォルダを選択' }
  )
  if (!picked) return undefined
  if (picked.label.startsWith('$(edit)')) {
    const input = await api.window.showInputBox({
      prompt: '配信するフォルダのパス（/workspace/... または /mnt/...）',
      value: '/workspace'
    })
    return input?.replace(/\/+$/, '') || undefined
  }
  return picked.label
}

// --- プレビューパネル（iframeタブ） ---
// VSCode Webviewは内側iframeがCOOPでブロックされ使えないため、
// エディタ領域の右半分に重ねるiframeオーバーレイで表示する。

let panelEl: HTMLDivElement | undefined
let panelIframe: HTMLIFrameElement | undefined
let panelSession: PreviewSessionInfo | undefined
let panelStatusEl: HTMLSpanElement | undefined
let panelResizeObserver: ResizeObserver | undefined

function layoutPanel(): void {
  if (!panelEl) return
  const editor = document.querySelector('.part.editor')
  const rect = editor?.getBoundingClientRect()
  if (rect && rect.width > 200) {
    panelEl.style.left = `${rect.left + rect.width / 2}px`
    panelEl.style.top = `${rect.top}px`
    panelEl.style.width = `${rect.width / 2}px`
    panelEl.style.height = `${rect.height}px`
  } else {
    panelEl.style.left = '50%'
    panelEl.style.top = '0'
    panelEl.style.width = '50%'
    panelEl.style.height = '100%'
  }
}

function reloadPanel(): void {
  if (!panelIframe || !panelSession) return
  const url = new URL(panelSession.url)
  url.searchParams.set('__lr', String(Date.now()))
  panelIframe.src = url.href
}

function closePanel(): void {
  window.removeEventListener('resize', layoutPanel)
  panelResizeObserver?.disconnect()
  panelResizeObserver = undefined
  panelEl?.remove()
  panelEl = undefined
  panelIframe = undefined
  panelSession = undefined
  panelStatusEl = undefined
}

async function openExternal(
  api: typeof vscode,
  server: PreviewServerApi,
  session: PreviewSessionInfo
): Promise<void> {
  const target = await server.prepareExternal(session)
  window.open(target.url, '_blank')
  if (target.warning) void api.window.showWarningMessage(target.warning)
}

function showPanel(api: typeof vscode, session: PreviewSessionInfo): void {
  closePanel()
  panelSession = session
  const el = document.createElement('div')
  el.id = 'browser-ide-preview-panel'
  el.style.cssText =
    'position:fixed;z-index:100;display:flex;flex-direction:column;' +
    'background:#1e1e1e;border-left:1px solid #454545;box-sizing:border-box'
  const header = document.createElement('div')
  header.style.cssText =
    'display:flex;gap:.5rem;align-items:center;padding:.35rem .6rem;' +
    'color:#ccc;font-size:12px;font-family:system-ui,sans-serif'
  const label = document.createElement('code')
  label.id = 'browser-ide-preview-label'
  label.textContent = `${session.root} → ${session.url}`
  label.title = `${session.root} → ${session.url}` +
    (session.mode === 'same' ? '（同一オリジン）' : '（別オリジン）')
  label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  const status = document.createElement('span')
  status.id = 'browser-ide-preview-status'
  status.textContent = '配信中'
  status.style.cssText = 'color:#89d185;white-space:nowrap'
  panelStatusEl = status
  const makeButton = (id: string, text: string, onClick: () => void) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.id = id
    button.textContent = text
    button.style.cursor = 'pointer'
    button.addEventListener('click', onClick)
    return button
  }
  header.append(
    label,
    status,
    makeButton('browser-ide-preview-reload', '再読み込み', reloadPanel),
    makeButton('browser-ide-preview-external', '新規タブで開く', () => {
      const server = getPreviewServerApi()
      if (server) void openExternal(api, server, session)
    }),
    makeButton('browser-ide-preview-stop', '配信を停止', () => {
      void getPreviewServerApi()?.stop(session.root)
    }),
    makeButton('browser-ide-preview-close', '閉じる', closePanel)
  )
  const iframe = document.createElement('iframe')
  iframe.id = 'browser-ide-preview-iframe'
  if (session.mode === 'host') iframe.setAttribute('credentialless', '')
  iframe.src = session.url
  iframe.style.cssText = 'flex:1;border:0;background:#fff;width:100%'
  el.append(header, iframe)
  document.body.appendChild(el)
  panelEl = el
  panelIframe = iframe
  layoutPanel()
  const editor = document.querySelector('.part.editor')
  if (editor) {
    panelResizeObserver = new ResizeObserver(layoutPanel)
    panelResizeObserver.observe(editor)
  }
  window.addEventListener('resize', layoutPanel)
}

// --- コマンド ---

async function serveCommand(
  api: typeof vscode,
  arg?: unknown,
  external = false
): Promise<void> {
  const server = getPreviewServerApi()
  if (!server) {
    void api.window.showErrorMessage(
      'プレビューサーバー拡張（browser-ide.preview-server）が無効化されています。拡張機能タブで有効化してリロードしてください'
    )
    return
  }
  let root: string | undefined
  const argPath = (arg as { fsPath?: string; path?: string } | undefined)?.fsPath ??
    (arg as { path?: string } | undefined)?.path
  if (argPath) {
    const stat = await pfs.stat(argPath).catch(() => null)
    root = stat?.isDirectory() ? argPath : argPath.replace(/\/[^/]*$/, '') || '/workspace'
  } else {
    root = await pickFolder(api)
  }
  if (!root) return
  const stat = await pfs.stat(root).catch(() => null)
  if (!stat?.isDirectory()) {
    void api.window.showErrorMessage(`フォルダが見つかりません: ${root}`)
    return
  }
  try {
    let session: PreviewSessionInfo
    try {
      session = await server.start(root)
    } catch (e) {
      if (!(e instanceof PreviewHostConnectionError)) throw e
      const choice = await api.window.showErrorMessage(
        `別オリジンプレビューホストへの同期に失敗しました: ${e.message}` +
          '（初回はホストを一度直接開いてService Workerを登録する必要があります）',
        'ホストを開いて再試行',
        '同一オリジン版で開く'
      )
      if (choice === 'ホストを開いて再試行') {
        window.open(e.hostUrl, '_blank')
        session = await server.start(root, { waitForHostMs: 90000 })
      } else if (choice === '同一オリジン版で開く') {
        session = await server.start(root, { forceSameOrigin: true })
      } else {
        throw e
      }
    }
    if (external) await openExternal(api, server, session)
    else showPanel(api, session)
  } catch (e) {
    void api.window.showErrorMessage(
      `プレビュー配信に失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

/**
 * プレビューUIを有効化する（browser-ide.preview-ui拡張のactivate）。
 * 配信中はセッションごとに停止ボタン付き通知（進捗通知のキャンセル）と
 * ステータスバー表示を出し、停止・パネル後始末まで面倒を見る。
 */
export function registerPreviewUi(api: typeof vscode = vscode): vscode.Disposable {
  const statusBar = api.window.createStatusBarItem(
    'browser-ide.preview.status',
    api.StatusBarAlignment.Right,
    90
  )
  statusBar.command = 'browser-ide.preview.stop'
  statusBar.name = 'プレビュー配信'

  // 配信中通知: セッションごとに進捗通知を出し、キャンセルボタンで停止する。
  // 通知はセッションが止まるまで残る（resolveで消える）。
  const notifications = new Map<string, () => void>()
  let disposed = false

  function ensureNotification(session: PreviewSessionInfo): void {
    if (disposed || notifications.has(session.root)) return
    let resolveDone: () => void = () => {}
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    notifications.set(session.root, resolveDone)
    void api.window.withProgress(
      {
        location: api.ProgressLocation.Notification,
        title: `プレビュー配信中: ${session.root}`,
        cancellable: true
      },
      async (progress, token) => {
        progress.report({
          message:
            `${session.url}` +
            (session.mode === 'same' ? '（同一オリジン）' : '（別オリジン）') +
            ' — キャンセルで配信を停止'
        })
        token.onCancellationRequested(() => {
          void getPreviewServerApi()?.stop(session.root)
        })
        await done
      }
    )
  }

  function syncUiState(sessions: PreviewSessionInfo[]): void {
    const roots = new Set(sessions.map((s) => s.root))
    for (const session of sessions) ensureNotification(session)
    for (const [root, resolveDone] of [...notifications]) {
      if (!roots.has(root)) {
        notifications.delete(root)
        resolveDone()
      }
    }
    if (panelSession && !roots.has(panelSession.root)) closePanel()
    if (sessions.length === 0) {
      statusBar.hide()
    } else {
      statusBar.text = `$(globe) プレビュー配信中 ${sessions.length}`
      statusBar.tooltip =
        sessions.map((s) => `${s.root} → ${s.url}`).join('\n') +
        '\nクリックで停止するセッションを選択'
      statusBar.show()
    }
  }

  const server = getPreviewServerApi()
  const disposables: vscode.Disposable[] = [
    statusBar,
    api.commands.registerCommand('browser-ide.preview.serve', (arg?: unknown) =>
      serveCommand(api, arg)
    ),
    api.commands.registerCommand('browser-ide.preview.serveExternal', (arg?: unknown) =>
      serveCommand(api, arg, true)
    ),
    api.commands.registerCommand('browser-ide.preview.refresh', () => reloadPanel())
  ]
  if (server) {
    disposables.push(
      server.onDidChangeSessions(syncUiState),
      server.onDidUpdateSession((session) => {
        if (panelSession?.root === session.root && panelStatusEl) {
          const now = new Date()
          const hh = String(now.getHours()).padStart(2, '0')
          const mm = String(now.getMinutes()).padStart(2, '0')
          const ss = String(now.getSeconds()).padStart(2, '0')
          panelStatusEl.textContent = `配信中（${hh}:${mm}:${ss} 更新）`
        }
      })
    )
    // UI再有効化時に配信中セッションがあれば通知・ステータスを復元する
    syncUiState(server.list())
  }
  return {
    dispose: () => {
      disposed = true
      for (const disposable of disposables.reverse()) disposable.dispose()
      // 通知を消すだけ。配信セッション自体は止めない
      for (const resolveDone of notifications.values()) resolveDone()
      notifications.clear()
      closePanel()
    }
  }
}
