// プレビュー配信のUI（内蔵拡張 code-static.preview-ui）。
//
// プレビュータブ（WebviewPanel）の表示、reload / 新規タブボタン、
// 配信中通知（停止ボタン付き）とステータスバー、フォルダ選択を担当する。
// 停止はタブ内には置かず、配信中通知とステータスバーから行う。
// 配信実体は preview-server.ts（code-static.preview-server）で、
// PreviewServerApi 経由でのみ連携する。この拡張を無効化しても
// 配信セッションは止まらない（パネルと通知が消えるだけ）。
import { currentLocale, t } from '../i18n'
import * as vscode from 'vscode'
import {
  PreviewHostConnectionError,
  getPreviewServerApi,
  type PreviewServerApi,
  type PreviewSessionInfo
} from './preview-server'
import { mountedFolders, zenfsPromises } from '../core/vfs'
import { parsePreviewLink } from './preview-link-core.js'
import { getService, IOpenerService } from '@codingame/monaco-vscode-api/services'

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
      { label: t('preview.enterPath') }
    ],
    { placeHolder: t('preview.pickFolder') }
  )
  if (!picked) return undefined
  if (picked.label.startsWith('$(edit)')) {
    const input = await api.window.showInputBox({
      prompt: t('preview.pathPrompt'),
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
  /** iframeに表示中のURL（リンクのサブパス含む）。 */
  displayUrl: string
  /** 配信セッションに紐付かないリンク表示タブ（停止で閉じない）。 */
  standalone?: boolean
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

const ALLOW_SCRIPTS_SETTING =
  'code-static.preview.sameOrigin.allowScripts'

function openAllowScriptsSettings(api: typeof vscode): void {
  void api.commands.executeCommand(
    'workbench.action.openSettings',
    ALLOW_SCRIPTS_SETTING
  )
}

function previewTabHtml(
  session: PreviewSessionInfo,
  displayUrl: string = session.url
): string {
  const modeLabel =
    session.mode === 'same' ? t('preview.sameOrigin') : t('preview.crossOrigin')
  const scriptsBlocked = session.mode === 'same' && !session.scriptsAllowed
  const banner = scriptsBlocked
    ? `<div id="code-static-preview-scripts-blocked" role="alert">
  <span>${escapeHtml(t('preview.scriptsBlockedBanner'))}</span>
  <button type="button" id="code-static-preview-open-settings">${escapeHtml(t('preview.openSettings'))}</button>
</div>`
    : ''
  // 別オリジンホストはcredentialless属性で埋め込む（IDEのCOEP下で
  // クロスオリジンiframeを表示する正規の方法）
  const credentialless = session.mode === 'host' ? ' credentialless' : ''
  return `<!DOCTYPE html>
<html lang="${currentLocale()}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; height: 100%; display: flex; flex-direction: column;
    background: #1e1e1e; color: #ccc; font: 12px system-ui, sans-serif; }
  header { display: flex; gap: .5rem; align-items: center; padding: .35rem .6rem; }
  code { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #status { color: #89d185; white-space: nowrap; }
  #code-static-preview-scripts-blocked { display: flex; gap: .5rem;
    align-items: center; padding: .35rem .6rem; background: #5a3d00;
    color: #ffd479; }
  #code-static-preview-scripts-blocked span { flex: 1; }
  button { cursor: pointer; }
  iframe { flex: 1; border: 0; background: #fff; width: 100%; }
</style>
</head>
<body>
<header>
  <code id="code-static-preview-label" title="${escapeHtml(session.root)} → ${escapeHtml(displayUrl)}（${modeLabel}）">${escapeHtml(session.root)} → ${escapeHtml(displayUrl)}</code>
  <span id="status">${escapeHtml(t('preview.serving'))}</span>
  <button type="button" id="code-static-preview-reload">${escapeHtml(t('boot.reload'))}</button>
  <button type="button" id="code-static-preview-external">${escapeHtml(t('common.openInNewTab'))}</button>
</header>
${banner}
<iframe id="code-static-preview-iframe"${credentialless} src="${escapeHtml(displayUrl)}"></iframe>
<script>
  const vscode = acquireVsCodeApi()
  const iframe = document.getElementById('code-static-preview-iframe')
  const status = document.getElementById('status')
  document.getElementById('code-static-preview-reload').addEventListener('click', () => {
    const url = new URL(iframe.src)
    url.searchParams.set('__lr', String(Date.now()))
    iframe.src = url.href
  })
  document.getElementById('code-static-preview-external').addEventListener('click', () => {
    vscode.postMessage({ type: 'openExternal' })
  })
  document.getElementById('code-static-preview-open-settings')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'openSettings' })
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
  session: PreviewSessionInfo,
  displayUrl: string = session.url
): Promise<void> {
  const target = await server.prepareExternal(session)
  if (target.iframeOnly) {
    // JS拒否中の同一オリジンプレビューはiframe表示のみ許可され、
    // 新規タブではSWが403を返す。開かずに案内し、タブ表示へ寄せる
    showPanel(api, session, displayUrl)
    void api.window
      .showWarningMessage(
        t('preview.externalIframeOnly'),
        t('preview.openSettings')
      )
      .then((choice) => {
        if (choice === t('preview.openSettings')) {
          openAllowScriptsSettings(api)
        }
      })
    return
  }
  // 同一オリジン版はサブパス込みのURLをそのまま新規タブで開ける
  const url =
    session.mode === 'same' && displayUrl !== session.url
      ? displayUrl
      : target.url
  window.open(url, '_blank')
  if (target.warning) {
    void api.window
      .showWarningMessage(target.warning, t('preview.openSettings'))
      .then((choice) => {
        if (choice === t('preview.openSettings')) {
          openAllowScriptsSettings(api)
        }
      })
  }
}

function showPanel(
  api: typeof vscode,
  session: PreviewSessionInfo,
  displayUrl: string = session.url,
  standalone = false
): void {
  const key = standalone ? `link:${session.mode}:${session.id}` : session.root
  const existing = previewTabs.get(key)
  if (existing) {
    existing.session = session
    existing.displayUrl = displayUrl
    existing.panel.webview.html = previewTabHtml(session, displayUrl)
    existing.panel.reveal(api.ViewColumn.Beside)
    return
  }
  const panel = api.window.createWebviewPanel(
    'code-static.preview',
    t('preview.tabTitle', {
      name: session.root.split('/').pop() || session.root
    }),
    api.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true
    }
  )
  panel.webview.html = previewTabHtml(session, displayUrl)
  const tab: PreviewTab = { panel, session, displayUrl, standalone }
  previewTabs.set(key, tab)
  panel.webview.onDidReceiveMessage((message: { type?: string }) => {
    if (message?.type === 'openExternal') {
      const server = getPreviewServerApi()
      if (server) void openExternal(api, server, tab.session, tab.displayUrl)
    } else if (message?.type === 'openSettings') {
      openAllowScriptsSettings(api)
    }
  })
  panel.onDidDispose(() => {
    // タブを閉じても配信は継続する（停止は通知/ステータスバーから）
    if (previewTabs.get(key) === tab) previewTabs.delete(key)
  })
}

// --- preview系リンクをiframeで開く ---
// エディタ・ターミナル・Markdownプレビュー等のリンクや拡張機能の
// env.openExternal でpreview系URLが開かれたら、新規タブではなく
// プレビュータブのiframeで表示する（設定
// code-static.preview.openLinksInIframe、既定true）。
// タブ内「新規タブで開く」ボタンと serveExternal コマンドは
// window.open直行のため対象外で、従来どおり新規タブで開く。

const DEFAULT_PREVIEW_HOST_URL = 'https://code-static-prev-host.pages.dev/'

function openPreviewLinkInIframe(api: typeof vscode, href: string): boolean {
  const config = api.workspace.getConfiguration('code-static.preview')
  if (!config.get<boolean>('openLinksInIframe', true)) return false
  const link = parsePreviewLink(href, {
    hostUrls: [
      config.get<string>('hostUrl', DEFAULT_PREVIEW_HOST_URL),
      DEFAULT_PREVIEW_HOST_URL
    ],
    ideBaseUrl: new URL('.', window.location.href).href
  })
  if (!link) return false
  const server = getPreviewServerApi()
  const session = server
    ?.list()
    .find((s) => s.id === link.id && s.mode === link.mode)
  if (session) {
    showPanel(api, session, link.url)
  } else {
    // 配信セッションに紐付かないpreview URL（Node http疑似サーバー、
    // 停止済みセッション等）もそのままiframeで表示する。未配信なら
    // SW/ホストのエラー表示がそのまま出る
    showPanel(
      api,
      {
        id: link.id,
        root: link.url,
        mode: link.mode,
        hostUrl: link.mode === 'host' ? new URL(link.url).origin + '/' : '',
        url: link.url,
        scriptsAllowed:
          link.mode === 'host' ||
          config.get<boolean>('sameOrigin.allowScripts', false)
      },
      link.url,
      true
    )
  }
  return true
}

/**
 * IOpenerServiceへpreview系リンク用openerを登録する。
 * registerOpenerは先頭に入るため通常リンク判定より先に呼ばれ、
 * preview系でなければfalseを返して従来経路（新規タブ）に任せる。
 * env.openExternal の allowContributedOpeners 経路にも効くよう
 * registerExternalOpener も併せて登録する。
 */
function registerPreviewLinkOpener(api: typeof vscode): vscode.Disposable {
  let disposed = false
  let registrations: vscode.Disposable[] = []
  void (async () => {
    try {
      const openerService = await getService(IOpenerService)
      if (disposed) return
      registrations = [
        openerService.registerOpener({
          open: async (resource) =>
            openPreviewLinkInIframe(api, resource.toString())
        }),
        openerService.registerExternalOpener({
          openExternal: async (href) => openPreviewLinkInIframe(api, href)
        })
      ]
    } catch (e) {
      console.warn('previewリンクopenerの登録に失敗:', e)
    }
  })()
  return {
    dispose: () => {
      disposed = true
      for (const registration of registrations) registration.dispose()
      registrations = []
    }
  }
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
      t('preview.serverDisabled')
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
    void api.window.showErrorMessage(t('preview.folderNotFound', { root }))
    return
  }
  try {
    let session: PreviewSessionInfo
    try {
      session = await server.start(root)
    } catch (e) {
      if (!(e instanceof PreviewHostConnectionError)) throw e
      const choice = await api.window.showErrorMessage(
        t('preview.hostSyncFailed', { detail: e.message }),
        t('preview.openHostRetry'),
        t('preview.openSameOrigin')
      )
      if (choice === t('preview.openHostRetry')) {
        window.open(e.hostUrl, '_blank')
        session = await server.start(root, { waitForHostMs: 90000 })
      } else if (choice === t('preview.openSameOrigin')) {
        session = await server.start(root, { forceSameOrigin: true })
      } else {
        throw e
      }
    }
    if (session.mode === 'same' && !session.scriptsAllowed) {
      void api.window
        .showWarningMessage(
          t('preview.scriptsBlockedWarning'),
          t('preview.openSettings')
        )
        .then((choice) => {
          if (choice === t('preview.openSettings')) {
            openAllowScriptsSettings(api)
          }
        })
    }
    if (external) await openExternal(api, server, session)
    else showPanel(api, session)
  } catch (e) {
    void api.window.showErrorMessage(
      t('preview.serveFailed', {
        detail: e instanceof Error ? e.message : String(e)
      })
    )
  }
}

/**
 * プレビューUIを有効化する（code-static.preview-ui拡張のactivate）。
 * 配信中はセッションごとに停止ボタン付き通知（進捗通知のキャンセル）と
 * ステータスバー表示を出し、停止・パネル後始末まで面倒を見る。
 */
export function registerPreviewUi(api: typeof vscode = vscode): vscode.Disposable {
  const statusBar = api.window.createStatusBarItem(
    'code-static.preview.status',
    api.StatusBarAlignment.Right,
    90
  )
  statusBar.command = 'code-static.preview.stop'
  statusBar.name = t('preview.statusName')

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
        title: t('preview.servingTitle', { root: session.root }),
        cancellable: true
      },
      async (progress, token) => {
        progress.report({
          message: t('preview.servingDetail', {
            url: session.url,
            mode:
              session.mode === 'same'
                ? t('preview.sameOrigin')
                : t('preview.crossOrigin')
          })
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
    // 配信が止まったセッションのタブは閉じる（リンク表示タブは残す）
    for (const [root, tab] of [...previewTabs]) {
      if (!tab.standalone && !roots.has(root)) tab.panel.dispose()
    }
    if (sessions.length === 0) {
      statusBar.hide()
    } else {
      statusBar.text = t('preview.statusText', { count: sessions.length })
      statusBar.tooltip =
        sessions.map((s) => `${s.root} → ${s.url}`).join('\n') +
        t('preview.statusTooltipSuffix')
      statusBar.show()
    }
  }

  const server = getPreviewServerApi()
  const disposables: vscode.Disposable[] = [
    statusBar,
    api.commands.registerCommand('code-static.preview.serve', (arg?: unknown) =>
      serveCommand(api, arg)
    ),
    api.commands.registerCommand('code-static.preview.serveExternal', (arg?: unknown) =>
      serveCommand(api, arg, true)
    ),
    api.commands.registerCommand('code-static.preview.refresh', () => reloadPanel()),
    registerPreviewLinkOpener(api)
  ]
  if (server) {
    disposables.push(
      server.onDidChangeSessions(syncUiState),
      server.onDidUpdateSession((session) => {
        const tab = previewTabs.get(session.root)
        if (tab && tab.session.scriptsAllowed !== session.scriptsAllowed) {
          // JS許可設定の変更: バナー表示とiframeを新しいCSPで読み直す
          tab.session = session
          tab.panel.webview.html = previewTabHtml(session, tab.displayUrl)
          return
        }
        if (tab) {
          tab.session = session
          const now = new Date()
          const hh = String(now.getHours()).padStart(2, '0')
          const mm = String(now.getMinutes()).padStart(2, '0')
          const ss = String(now.getSeconds()).padStart(2, '0')
          void tab.panel.webview.postMessage({
            type: 'status',
            text: t('preview.updatedAt', { time: `${hh}:${mm}:${ss}` })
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
