// プレビュー配信のUI（内蔵拡張 browser-ide.preview-ui）。
//
// プレビュータブ（WebviewPanel）の表示、reload / 新規タブボタン、
// 配信中通知（停止ボタン付き）とステータスバー、フォルダ選択を担当する。
// 停止はタブ内には置かず、配信中通知とステータスバーから行う。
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
import { mountedFolders, zenfsPromises } from '../core/vfs'

const pfs = zenfsPromises
const EXCLUDE_DIRS = new Set(['.git', 'node_modules'])

// --- フォルダ選択 ---

async function enumerateFolders(): Promise<string[]> {
  const roots = ['/workspace', '/home/user', ...mountedFolders()]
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
      prompt: '配信するフォルダのパス（/workspace/...、/home/user/... または /mnt/...）',
      value: '/workspace'
    })
    return input?.replace(/\/+$/, '') || undefined
  }
  return picked.label
}

// --- プレビュータブ（WebviewPanel） ---
// エディタエリアの本物のタブとして表示する（移動・分割・閉じるは
// VSCode標準どおり）。以前はWebview内側iframeがCOOPでブロックされたため
// オーバーレイ表示だったが、SW側でCOOPをトップレベル時のみに限定した
// 現在はWebview経由でも表示できる。
// タブを閉じても配信セッションは継続する（停止は通知/ステータスバーから）。

interface PreviewTab {
  panel: vscode.WebviewPanel
  session: PreviewSessionInfo
}

const previewTabs = new Map<string, PreviewTab>()

// Webview HTMLへ埋め込む文字列（フォルダパス・URL）のエスケープ。
// パスに " や < を含むフォルダ名（cloneしたリポジトリ等）で
// 属性・要素を抜けてWebview内スクリプト注入にならないようにする
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function previewTabHtml(session: PreviewSessionInfo): string {
  const modeLabel = session.mode === 'same' ? '同一オリジン' : '別オリジン'
  // 別オリジンホストはcredentialless属性で埋め込む（IDEのCOEP下で
  // クロスオリジンiframeを表示する正規の方法）
  const credentialless = session.mode === 'host' ? ' credentialless' : ''
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; height: 100%; display: flex; flex-direction: column;
    background: #1e1e1e; color: #ccc; font: 12px system-ui, sans-serif; }
  header { display: flex; gap: .5rem; align-items: center; padding: .35rem .6rem; }
  code { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #status { color: #89d185; white-space: nowrap; }
  button { cursor: pointer; }
  iframe { flex: 1; border: 0; background: #fff; width: 100%; }
</style>
</head>
<body>
<header>
  <code id="browser-ide-preview-label" title="${escapeHtml(session.root)} → ${escapeHtml(session.url)}（${modeLabel}）">${escapeHtml(session.root)} → ${escapeHtml(session.url)}</code>
  <span id="status">配信中</span>
  <button type="button" id="browser-ide-preview-reload">再読み込み</button>
  <button type="button" id="browser-ide-preview-external">新規タブで開く</button>
</header>
<iframe id="browser-ide-preview-iframe"${credentialless} src="${escapeHtml(session.url)}"></iframe>
<script>
  const vscode = acquireVsCodeApi()
  const iframe = document.getElementById('browser-ide-preview-iframe')
  const status = document.getElementById('status')
  document.getElementById('browser-ide-preview-reload').addEventListener('click', () => {
    const url = new URL(iframe.src)
    url.searchParams.set('__lr', String(Date.now()))
    iframe.src = url.href
  })
  document.getElementById('browser-ide-preview-external').addEventListener('click', () => {
    vscode.postMessage({ type: 'openExternal' })
  })
  window.addEventListener('message', (event) => {
    // VSCode Webviewホスト（親）からの指示だけ受ける。プレビュー
    // iframe内のコンテンツからの偽装status/reloadを無視する
    if (event.source !== window.parent) return
    const data = event.data
    if (data && data.type === 'status') status.textContent = data.text
    if (data && data.type === 'reload') {
      const url = new URL(iframe.src)
      url.searchParams.set('__lr', String(Date.now()))
      iframe.src = url.href
    }
  })
</script>
</body>
</html>`
}

function reloadPanel(): void {
  for (const tab of previewTabs.values()) {
    void tab.panel.webview.postMessage({ type: 'reload' })
  }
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
  const existing = previewTabs.get(session.root)
  if (existing) {
    existing.session = session
    existing.panel.webview.html = previewTabHtml(session)
    existing.panel.reveal(api.ViewColumn.Beside)
    return
  }
  const panel = api.window.createWebviewPanel(
    'browser-ide.preview',
    `プレビュー: ${session.root.split('/').pop() || session.root}`,
    api.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  )
  panel.webview.html = previewTabHtml(session)
  const tab: PreviewTab = { panel, session }
  previewTabs.set(session.root, tab)
  panel.webview.onDidReceiveMessage((message: { type?: string }) => {
    if (message?.type === 'openExternal') {
      const server = getPreviewServerApi()
      if (server) void openExternal(api, server, tab.session)
    }
  })
  panel.onDidDispose(() => {
    // タブを閉じても配信は継続する（停止は通知/ステータスバーから）
    if (previewTabs.get(session.root) === tab) previewTabs.delete(session.root)
  })
}

function closeAllPanels(): void {
  for (const tab of [...previewTabs.values()]) tab.panel.dispose()
  previewTabs.clear()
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
    // 配信が止まったセッションのタブは閉じる
    for (const [root, tab] of [...previewTabs]) {
      if (!roots.has(root)) tab.panel.dispose()
    }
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
        const tab = previewTabs.get(session.root)
        if (tab) {
          const now = new Date()
          const hh = String(now.getHours()).padStart(2, '0')
          const mm = String(now.getMinutes()).padStart(2, '0')
          const ss = String(now.getSeconds()).padStart(2, '0')
          void tab.panel.webview.postMessage({
            type: 'status',
            text: `配信中（${hh}:${mm}:${ss} 更新）`
          })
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
      closeAllPanels()
    }
  }
}
