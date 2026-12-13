// フォルダをService Worker経由でHTTP配信するプレビュー機能。
//
// ファイル供給層は2方式あり、設定 browser-ide.preview.hostUrl で切り替える:
// - 同一オリジン版（既定）: IDEのSW（coi-serviceworker.js）が
//   ./preview/<id>/... へのリクエストを横取りし、IDEページへpostMessageで
//   ファイル内容を問い合わせてZenFSから読む。/workspace も /mnt 実フォルダも
//   そのまま配信でき、保存が即反映される。ただし配信コンテンツのJSは
//   IDEと同一オリジンで動く（信頼できる自分のコード用）。
// - 別オリジン版: preview-host/ を別ドメイン（例 sw-preview.f5.si）に置き、
//   IDEからpostMessageでファイル群を送ってプレビューホスト側の
//   Cache Storageへ格納し、そちらのSWが配信する。配信コンテンツは
//   IDEオリジンへアクセスできない。転送はスナップショット方式で、
//   変更ファイルだけを都度送る。
import * as vscode from 'vscode'
import { mountedFolders, onVfsChange, zenfsPromises } from './vfs'

const pfs = zenfsPromises
const MAX_FILES = 2000
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const EXCLUDE_DIRS = new Set(['.git', 'node_modules'])

interface PreviewSession {
  id: string
  root: string
  mode: 'same' | 'host'
  hostUrl: string
  url: string
}

const sessions = new Map<string, PreviewSession>() // root -> session

function hostUrlSetting(): string {
  const value = vscode.workspace
    .getConfiguration('browser-ide.preview')
    .get<string>('hostUrl', '')
    .trim()
  if (!value) return ''
  return value.endsWith('/') ? value : `${value}/`
}

function sessionIdFor(root: string): string {
  // 同じフォルダは同じURLになるようlocalStorageに保持する
  try {
    const stored = JSON.parse(
      localStorage.getItem('browser-ide-preview-sessions') ?? '{}'
    ) as Record<string, string>
    if (stored[root]) return stored[root]
    const id =
      Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10)
    stored[root] = id
    localStorage.setItem('browser-ide-preview-sessions', JSON.stringify(stored))
    return id
  } catch {
    return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10)
  }
}

// --- ZenFS読み取り（同一オリジン版でSWから問い合わせを受ける） ---

type ReadResult =
  | { status: 200; data: ArrayBuffer }
  | { status: 301; location: string }
  | { status: 404 }
  | { status: 503; reason: string }

function normalizeRel(relPath: string): string | null {
  const parts: string[] = []
  for (const part of relPath.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null // トラバーサル防止
    parts.push(part)
  }
  return parts.join('/')
}

async function readPreviewFile(root: string, relPath: string): Promise<ReadResult> {
  const rel = normalizeRel(relPath)
  if (rel == null) return { status: 404 }
  const rootStat = await pfs.stat(root).catch(() => null)
  if (!rootStat?.isDirectory()) return { status: 503, reason: 'root-unavailable' }
  const path = rel ? `${root}/${rel}` : root
  const stat = await pfs.stat(path).catch(() => null)
  if (!stat) return { status: 404 }
  if (stat.isDirectory()) {
    if (relPath !== '' && !relPath.endsWith('/')) {
      // 相対パス解決のため末尾スラッシュへリダイレクト（SW側で絶対化）
      return { status: 301, location: `${rel}/` }
    }
    const index = `${path}/index.html`
    const indexStat = await pfs.stat(index).catch(() => null)
    if (!indexStat || indexStat.isDirectory()) return { status: 404 }
    const data = await pfs.readFile(index)
    return { status: 200, data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer }
  }
  const data = await pfs.readFile(path)
  return {
    status: 200,
    data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
  }
}

interface PreviewFile {
  path: string
  data: ArrayBuffer
}

async function collectFiles(root: string): Promise<PreviewFile[]> {
  const files: PreviewFile[] = []
  let total = 0
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await pfs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.isDirectory() && EXCLUDE_DIRS.has(entry.name)) continue
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const childPath = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(childPath, childRel)
      } else {
        if (files.length >= MAX_FILES) throw new Error(`ファイル数が上限（${MAX_FILES}）を超えています`)
        const data = await pfs.readFile(childPath)
        total += data.byteLength
        if (total > MAX_TOTAL_BYTES) throw new Error('合計サイズが上限（64MB）を超えています')
        files.push({
          path: childRel,
          data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
        })
      }
    }
  }
  await walk(root, '')
  return files
}

// --- 同一オリジン版: SWとの連携 ---

async function swController(): Promise<ServiceWorker | null> {
  if (!('serviceWorker' in navigator)) return null
  const registration = await navigator.serviceWorker.ready.catch(() => null)
  return navigator.serviceWorker.controller ?? registration?.active ?? null
}

async function registerSameOrigin(session: PreviewSession): Promise<void> {
  const controller = await swController()
  if (!controller) throw new Error('Service Workerが有効になっていません')
  controller.postMessage({ type: 'preview-register', id: session.id, root: session.root })
}

function notifySameOriginChanged(session: PreviewSession): void {
  void swController().then((controller) =>
    controller?.postMessage({ type: 'preview-changed', id: session.id })
  )
}

// SWからのファイル問い合わせに応答する
function swReadHandler(event: MessageEvent): void {
    const data = event.data as
      | { type?: string; root?: string; path?: string }
      | undefined
    if (data?.type !== 'preview-read' || !data.root) return
    const port = event.ports[0]
    if (!port) return
    void readPreviewFile(data.root, data.path ?? '')
      .then((result) => {
        if (result.status === 200) port.postMessage(result, [result.data])
        else port.postMessage(result)
      })
      .catch((e: unknown) =>
        port.postMessage({ status: 503, reason: e instanceof Error ? e.message : String(e) })
      )
}
function installSwReadHandler(): void {
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.addEventListener('message', swReadHandler)
}
function uninstallSwReadHandler(): void {
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.removeEventListener('message', swReadHandler)
}

// --- 別オリジン版: プレビューホストのコントローラiframeとの連携 ---

interface HostChannel {
  target: Window
  origin: string
  ready: Promise<void>
  iframe?: HTMLIFrameElement
}

const hostChannels = new Map<string, HostChannel>()

function waitControllerReady(origin: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage)
      resolve(false)
    }, timeoutMs)
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== origin) return
      if ((event.data as { type?: string })?.type === 'preview-controller-ready') {
        clearTimeout(timer)
        window.removeEventListener('message', onMessage)
        resolve(true)
      }
    }
    window.addEventListener('message', onMessage)
  })
}

async function connectHost(hostUrl: string): Promise<HostChannel> {
  const origin = new URL(hostUrl).origin
  // 隠しiframeで接続する。ホストのSWが登録済みならコントローラページに
  // COEPヘッダが付くため、IDEのCOEP下でも読み込める。
  // 初回はSW未登録でCOEPヘッダが無くiframeがブロックされるため、
  // ユーザーに一度ホストを直接開いてもらう（startSession側で案内）。
  // IDEはCOOP: same-originのため、ポップアップ経由のpostMessageは使えない。
  const iframe = document.createElement('iframe')
  iframe.style.display = 'none'
  // SWが後付けしたCOEPヘッダはクロスオリジンiframe埋め込み判定に使われないため、
  // credentialless属性で埋め込む（IDEのCOEP下で別オリジンを表示する正規の方法）
  iframe.setAttribute('credentialless', '')
  iframe.src = `${hostUrl}index.html`
  document.body.appendChild(iframe)
  if (await waitControllerReady(origin, 5000)) {
    return { target: iframe.contentWindow as Window, origin, ready: Promise.resolve(), iframe }
  }
  iframe.remove()
  throw new Error(`プレビューホストに接続できません: ${hostUrl}`)
}

function hostChannel(hostUrl: string): HostChannel {
  const existing = hostChannels.get(hostUrl)
  if (existing && !existing.target.closed) return existing
  // ready解決後にtargetが確定する。接続中はプレースホルダを入れて共有する
  const channel: HostChannel = {
    target: window,
    origin: new URL(hostUrl).origin,
    ready: Promise.resolve()
  }
  channel.ready = connectHost(hostUrl).then((connected) => {
    channel.target = connected.target
    channel.iframe = connected.iframe
  })
  hostChannels.set(hostUrl, channel)
  return channel
}

async function hostSend(
  session: PreviewSession,
  message: Record<string, unknown>,
  transfer: Transferable[] = []
): Promise<void> {
  const channel = hostChannel(session.hostUrl)
  await channel.ready
  const ackType = `${String(message.type)}-ack`
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('プレビューホストの応答がありません')), 30000)
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== channel.origin) return
      const data = event.data as { type?: string; id?: string; error?: string }
      if (data?.type !== ackType || data.id !== session.id) return
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      if (data.error) reject(new Error(data.error))
      else resolve()
    }
    window.addEventListener('message', onMessage)
    channel.target.postMessage(message, channel.origin, transfer)
  })
}

async function syncToHost(session: PreviewSession): Promise<void> {
  const files = await collectFiles(session.root)
  await hostSend(
    session,
    { type: 'preview-sync', id: session.id, files },
    files.map((f) => f.data)
  )
}

async function updateHostFile(session: PreviewSession, path: string): Promise<void> {
  const rel = path.slice(session.root.length + 1)
  if (!rel || rel.split('/').some((part) => EXCLUDE_DIRS.has(part))) return
  const stat = await pfs.stat(path).catch(() => null)
  if (!stat || stat.isDirectory()) {
    await hostSend(session, { type: 'preview-update', id: session.id, path: rel, data: null })
    return
  }
  const data = await pfs.readFile(path)
  const buffer = data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength
  ) as ArrayBuffer
  await hostSend(
    session,
    { type: 'preview-update', id: session.id, path: rel, data: buffer },
    [buffer]
  )
}

// --- セッション開始 ---

async function startSession(root: string): Promise<PreviewSession> {
  const hostUrl = hostUrlSetting()
  const id = sessionIdFor(root)
  const session: PreviewSession = hostUrl
    ? { id, root, mode: 'host', hostUrl, url: `${hostUrl}preview/${id}/` }
    : {
        id,
        root,
        mode: 'same',
        hostUrl: '',
        url: new URL(`preview/${id}/`, new URL('.', window.location.href)).href
      }
  if (session.mode === 'host') {
    try {
      await syncToHost(session)
    } catch (e) {
      const choice = await vscode.window.showErrorMessage(
        `別オリジンプレビューホストへの同期に失敗しました: ${e instanceof Error ? e.message : String(e)}` +
          '（初回はホストを一度直接開いてService Workerを登録する必要があります）',
        'ホストを開いて再試行',
        '同一オリジン版で開く'
      )
      if (choice === 'ホストを開いて再試行') {
        window.open(session.hostUrl, '_blank')
        // ホスト側SW登録を待って再接続を繰り返す
        hostChannels.delete(session.hostUrl)
        const deadline = Date.now() + 90000
        let lastError: unknown = e
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 3000))
          try {
            await syncToHost(session)
            sessions.set(root, session)
            return session
          } catch (retryError) {
            lastError = retryError
            hostChannels.delete(session.hostUrl)
          }
        }
        throw lastError
      }
      if (choice !== '同一オリジン版で開く') throw e
      session.mode = 'same'
      session.hostUrl = ''
      session.url = new URL(`preview/${id}/`, new URL('.', window.location.href)).href
      await registerSameOrigin(session)
    }
  } else {
    await registerSameOrigin(session)
  }
  sessions.set(root, session)
  return session
}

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

async function pickFolder(): Promise<string | undefined> {
  const folders = await enumerateFolders()
  const picked = await vscode.window.showQuickPick(
    [
      ...folders.map((folder) => ({ label: folder })),
      { label: '$(edit) パスを直接入力…' }
    ],
    { placeHolder: 'プレビュー配信するフォルダを選択' }
  )
  if (!picked) return undefined
  if (picked.label.startsWith('$(edit)')) {
    const input = await vscode.window.showInputBox({
      prompt: '配信するフォルダのパス（/workspace/... または /mnt/...）',
      value: '/workspace'
    })
    return input?.replace(/\/+$/, '') || undefined
  }
  return picked.label
}

// --- プレビューパネル ---
// VSCode Webviewは内側iframeがCOOPでブロックされ使えないため、
// エディタ領域の右半分に重ねるiframeオーバーレイで表示する。

let panelEl: HTMLDivElement | undefined
let panelIframe: HTMLIFrameElement | undefined
let panelSession: PreviewSession | undefined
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
}

async function openExternal(session: PreviewSession): Promise<void> {
  if (session.mode !== 'host') {
    window.open(session.url, '_blank')
    return
  }
  // credentialless iframe経由の同期は分離パーティションに入りトップレベル
  // 表示から見えないため、ファイル群をURLフラグメントでホストへ渡して
  // 取り込ませる。大きすぎる場合は同一オリジン版を新規タブで開く。
  const files = await collectFiles(session.root)
  const total = files.reduce((sum, f) => sum + f.data.byteLength, 0)
  if (total > 700 * 1024) {
    await registerSameOrigin(session).catch(() => {})
    const sameUrl = new URL(
      `preview/${session.id}/`,
      new URL('.', window.location.href)
    ).href
    window.open(sameUrl, '_blank')
    void vscode.window.showWarningMessage(
      'フォルダが大きいため、別オリジンホストへの新規タブ転送はできません。同一オリジン版を新規タブで開きました（パネル表示は別オリジンのままです）'
    )
    return
  }
  const payload = {
    id: session.id,
    files: files.map((f) => {
      let binary = ''
      const bytes = new Uint8Array(f.data)
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      return { path: f.path, b64: btoa(binary) }
    })
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload))
  let payloadBinary = ''
  for (let i = 0; i < payloadBytes.length; i += 0x8000) {
    payloadBinary += String.fromCharCode(...payloadBytes.subarray(i, i + 0x8000))
  }
  const encoded = btoa(payloadBinary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  window.open(`${session.hostUrl}index.html#import=${encoded}`, '_blank')
}

function showPanel(session: PreviewSession): void {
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
  label.textContent = session.url
  label.title = `${session.root} → ${session.url}`
  label.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
  const makeButton = (text: string, onClick: () => void) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = text
    button.style.cursor = 'pointer'
    button.addEventListener('click', onClick)
    return button
  }
  header.append(
    label,
    makeButton('再読み込み', reloadPanel),
    makeButton('新規タブで開く', () => void openExternal(session)),
    makeButton('閉じる', closePanel)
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

// --- ライブリロード ---

const pendingChanges = new Map<string, Set<string>>()
const changeTimers = new Map<string, ReturnType<typeof setTimeout>>()

function onFileChanged(path: string): void {
  for (const session of sessions.values()) {
    if (path !== session.root && !path.startsWith(`${session.root}/`)) continue
    let set = pendingChanges.get(session.root)
    if (!set) pendingChanges.set(session.root, (set = new Set()))
    set.add(path)
    const existing = changeTimers.get(session.root)
    if (existing) clearTimeout(existing)
    changeTimers.set(
      session.root,
      setTimeout(() => {
        const changed = [...(pendingChanges.get(session.root) ?? [])]
        pendingChanges.delete(session.root)
        void (async () => {
          if (session.mode === 'host') {
            for (const changedPath of changed) {
              await updateHostFile(session, changedPath).catch(() => {})
            }
          } else {
            notifySameOriginChanged(session)
          }
          // ライブリロードはHTML注入スクリプトが行う
          // （CSPでブロックされる場合はパネルの再読み込みボタンを使う）
        })()
      }, 300)
    )
  }
}

// --- コマンド ---

async function serveCommand(arg?: unknown, external = false): Promise<void> {
  let root: string | undefined
  const argPath = (arg as { fsPath?: string; path?: string } | undefined)?.fsPath ??
    (arg as { path?: string } | undefined)?.path
  if (argPath) {
    const stat = await pfs.stat(argPath).catch(() => null)
    root = stat?.isDirectory() ? argPath : argPath.replace(/\/[^/]*$/, '') || '/workspace'
  } else {
    root = await pickFolder()
  }
  if (!root) return
  const stat = await pfs.stat(root).catch(() => null)
  if (!stat?.isDirectory()) {
    void vscode.window.showErrorMessage(`フォルダが見つかりません: ${root}`)
    return
  }
  try {
    const session = await startSession(root)
    if (external) await openExternal(session)
    else showPanel(session)
    void vscode.window.showInformationMessage(
      `プレビュー配信中: ${root} → ${session.url}` +
        (session.mode === 'same' ? '（同一オリジン）' : '（別オリジン）')
    )
  } catch (e) {
    void vscode.window.showErrorMessage(
      `プレビュー配信に失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

async function stopCommand(): Promise<void> {
  if (sessions.size === 0) {
    void vscode.window.showInformationMessage('配信中のプレビューはありません')
    return
  }
  const picked = await vscode.window.showQuickPick(
    [...sessions.values()].map((s) => ({ label: s.root, description: s.url })),
    { placeHolder: '停止するプレビューを選択' }
  )
  if (!picked) return
  const session = sessions.get(picked.label)
  if (!session) return
  sessions.delete(session.root)
  if (session.mode === 'same') {
    const controller = await swController()
    controller?.postMessage({ type: 'preview-unregister', id: session.id })
  } else {
    await hostSend(session, { type: 'preview-stop', id: session.id }).catch(() => {})
  }
  if (panelSession?.root === session.root) closePanel()
}

export function registerPreview(api: typeof vscode = vscode): vscode.Disposable {
  installSwReadHandler()
  const disposables: vscode.Disposable[] = [
    onVfsChange((path) => onFileChanged(path)),
    api.commands.registerCommand('browser-ide.preview.serve', (arg?: unknown) =>
      serveCommand(arg)
    ),
    api.commands.registerCommand('browser-ide.preview.serveExternal', (arg?: unknown) =>
      serveCommand(arg, true)
    ),
    api.commands.registerCommand('browser-ide.preview.stop', () => stopCommand()),
    api.commands.registerCommand('browser-ide.preview.refresh', () => reloadPanel())
  ]
  return {
    dispose: () => {
      for (const disposable of disposables.reverse()) disposable.dispose()
      uninstallSwReadHandler()
      closePanel()
      for (const timer of changeTimers.values()) clearTimeout(timer)
      changeTimers.clear()
      pendingChanges.clear()
      // 全セッションを停止する（同一オリジン: SW登録解除、別オリジン: ホストへ通知）
      for (const session of sessions.values()) {
        if (session.mode === 'same') {
          void swController().then((controller) =>
            controller?.postMessage({ type: 'preview-unregister', id: session.id })
          )
        } else {
          void hostSend(session, { type: 'preview-stop', id: session.id }).catch(
            () => {}
          )
        }
      }
      sessions.clear()
      for (const channel of hostChannels.values()) channel.iframe?.remove()
      hostChannels.clear()
    }
  }
}
