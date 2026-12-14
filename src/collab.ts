// Yjs + y-webrtcによる共同編集（フォルダ共有＋チャット）。
//
// ルーム名（＋任意パスワード）を知る相手と、ワークスペース（/workspace）の
// ファイル群をリアルタイム同期する。テキストファイルはY.Textで文字単位、
// バイナリは256KBまでbase64スナップショット、大容量は除外する。
// 接続はWebRTC DataChannel（P2P）。シグナリングはy-webrtc既定の公開
// サーバ（設定browser-ide.collab.signalingUrlsで差し替え可能）。
// 同一ブラウザのタブ間はBroadcastChannelでも同期する（y-webrtc標準）。
//
// 注意: ルーム名を知る者は誰でも読み書きできる。秘密情報を含む
// フォルダを共有しないこと。
import * as vscode from 'vscode'
import type {
  Array as YArray,
  Doc as YDoc,
  Map as YMap,
  Text as YText
} from 'yjs'
import { deletePath, onVfsChange, writeBytes, zenfsPromises } from './vfs'

const SHARE_ROOT = '/workspace'
const MAX_TEXT_BYTES = 512 * 1024
const MAX_BINARY_BYTES = 256 * 1024
const MAX_FILES = 2000
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__'])
const COLORS = [
  '#e06c75', '#61afef', '#98c379', '#d19a66',
  '#c678dd', '#56b6c2', '#e5c07b', '#ff7eb6'
]

interface ChatMessage {
  name: string
  text: string
  at: number
}

export interface CollabOptions {
  room?: string
  password?: string
  name?: string
  /** シグナリングURL上書き（設定より優先。検証・自前サーバ用） */
  signaling?: string[]
}

type YModule = typeof import('yjs')

interface Provider {
  awareness: {
    clientID: number
    setLocalStateField: (field: string, value: unknown) => void
    getStates: () => Map<number, Record<string, unknown>>
    on: (event: 'change', cb: () => void) => void
  }
  on: (event: 'peers', cb: (e: { webrtcPeers: string[]; bcPeers: string[] }) => void) => void
  destroy: () => void
}

interface Session {
  room: string
  password?: string
  name: string
  color: string
  Y: YModule
  doc: YDoc
  provider: Provider
  files: YMap<YText>
  binary: YMap<string>
  chat: YArray<ChatMessage>
  disposables: vscode.Disposable[]
  applyingRemote: boolean
  knownPaths: Set<string>
  textObservers: Map<string, () => void>
  decorations: Map<number, vscode.TextEditorDecorationType>
  statusBar: vscode.StatusBarItem
  panel: vscode.WebviewPanel | null
  peers: number
  /** チャットパネルを閉じている間の未読件数 */
  unread: number
}

let session: Session | null = null

export function collabActive(): boolean {
  return session != null
}

/** アクティビティバーの共同編集ビューへ状態変化を知らせるコールバック。 */
let viewRefresh: (() => void) | null = null

function notifyView(): void {
  viewRefresh?.()
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function isTextData(data: Uint8Array): boolean {
  const head = data.slice(0, 8192)
  if (head.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
    return true
  } catch {
    return false
  }
}

function toBase64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const data = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i)
  return data
}

/** 前方・後方一致を除いた差分だけY.Textへ適用する */
function applyTextDiff(ytext: YText, next: string): void {
  const prev = ytext.toString()
  if (prev === next) return
  let start = 0
  const maxStart = Math.min(prev.length, next.length)
  while (start < maxStart && prev[start] === next[start]) start++
  let prevEnd = prev.length
  let nextEnd = next.length
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev[prevEnd - 1] === next[nextEnd - 1]
  ) {
    prevEnd--
    nextEnd--
  }
  if (prevEnd > start) ytext.delete(start, prevEnd - start)
  if (nextEnd > start) ytext.insert(start, next.slice(start, nextEnd))
}

async function scanWorkspace(): Promise<
  { rel: string; data: Uint8Array }[]
> {
  const out: { rel: string; data: Uint8Array }[] = []
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) return
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await walk(`${dir}/${entry.name}`, rel)
      } else if (entry.isFile()) {
        const data = new Uint8Array(
          await zenfsPromises.readFile(`${dir}/${entry.name}`)
        )
        out.push({ rel, data })
      }
    }
  }
  await walk(SHARE_ROOT, '')
  return out
}

function relOf(path: string): string | null {
  if (path === SHARE_ROOT) return null
  if (path.startsWith(`${SHARE_ROOT}/`)) return path.slice(SHARE_ROOT.length + 1)
  // /home/user/workspace は /workspace の実体
  const real = '/home/user/workspace'
  if (path.startsWith(`${real}/`)) return path.slice(real.length + 1)
  return null
}

function isSkipped(rel: string): boolean {
  return rel.split('/').some((part) => SKIP_DIRS.has(part))
}

async function applyRemoteText(s: Session, rel: string): Promise<void> {
  const ytext = s.files.get(rel)
  if (ytext == null) return
  const content = ytext.toString()
  const uri = vscode.Uri.file(`${SHARE_ROOT}/${rel}`)
  const open = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.toString() === uri.toString()
  )
  s.applyingRemote = true
  try {
    if (open != null) {
      if (open.getText() !== content) {
        const edit = new vscode.WorkspaceEdit()
        edit.replace(
          uri,
          new vscode.Range(
            open.positionAt(0),
            open.positionAt(open.getText().length)
          ),
          content
        )
        await vscode.workspace.applyEdit(edit)
        if (!open.isDirty) await open.save()
        else void open.save()
      }
    } else {
      const current = await zenfsPromises
        .readFile(`${SHARE_ROOT}/${rel}`)
        .catch(() => null)
      if (
        current == null ||
        new TextDecoder().decode(current as Uint8Array) !== content
      ) {
        await writeBytes(
          `${SHARE_ROOT}/${rel}`,
          new TextEncoder().encode(content)
        )
      }
    }
  } catch (e) {
    console.warn(`共同編集: ${rel} の反映に失敗:`, e)
  } finally {
    s.applyingRemote = false
  }
}

async function applyRemoteBinary(s: Session, rel: string): Promise<void> {
  const encoded = s.binary.get(rel)
  if (encoded == null) return
  s.applyingRemote = true
  try {
    await writeBytes(`${SHARE_ROOT}/${rel}`, fromBase64(encoded))
  } catch (e) {
    console.warn(`共同編集: ${rel} の反映に失敗:`, e)
  } finally {
    s.applyingRemote = false
  }
}

function observeText(s: Session, rel: string): void {
  if (s.textObservers.has(rel)) return
  const ytext = s.files.get(rel)
  if (ytext == null) return
  const observer = () => {
    if (!s.applyingRemote) void applyRemoteText(s, rel)
  }
  ytext.observe(observer)
  s.textObservers.set(rel, () => ytext.unobserve(observer))
}

function syncKnownPaths(s: Session): void {
  const current = new Set<string>([
    ...s.files.keys(),
    ...s.binary.keys()
  ])
  for (const rel of current) {
    if (!s.knownPaths.has(rel)) {
      s.knownPaths.add(rel)
      observeText(s, rel)
      if (s.files.has(rel)) void applyRemoteText(s, rel)
      else void applyRemoteBinary(s, rel)
    }
  }
  for (const rel of [...s.knownPaths]) {
    if (!current.has(rel)) {
      s.knownPaths.delete(rel)
      s.textObservers.get(rel)?.()
      s.textObservers.delete(rel)
      s.applyingRemote = true
      void deletePath(`${SHARE_ROOT}/${rel}`).finally(() => {
        s.applyingRemote = false
      })
    }
  }
}

async function pushLocalFile(s: Session, rel: string): Promise<void> {
  if (isSkipped(rel)) return
  let data: Uint8Array
  try {
    data = new Uint8Array(await zenfsPromises.readFile(`${SHARE_ROOT}/${rel}`))
  } catch {
    return
  }
  if (isTextData(data) && data.length <= MAX_TEXT_BYTES) {
    const content = new TextDecoder().decode(data)
    const ytext = s.files.get(rel)
    if (s.binary.has(rel)) s.binary.delete(rel)
    if (ytext == null) {
      // 空のY.Textを先に公開すると相手側が空ファイルで上書きしてしまうため、
      // 内容入りで一度に登録する
      s.files.set(rel, new s.Y.Text(content))
      s.knownPaths.add(rel)
      observeText(s, rel)
    } else {
      s.doc.transact(() => applyTextDiff(ytext, content), 'local')
    }
  } else if (data.length <= MAX_BINARY_BYTES) {
    if (s.files.has(rel)) s.files.delete(rel)
    s.binary.set(rel, toBase64(data))
    s.knownPaths.add(rel)
  }
}

function updateStatusBar(s: Session): void {
  s.statusBar.text = `$(broadcast) 共同編集: ${s.room}（${s.peers + 1}人）`
  s.statusBar.tooltip =
    'クリックで共同編集メニュー。ルーム名を知る者は誰でも読み書きできます'
}

function participants(s: Session): { name: string; color: string; self: boolean }[] {
  const out: { name: string; color: string; self: boolean }[] = []
  for (const [clientId, state] of s.provider.awareness.getStates()) {
    const user = state.user as { name?: string; color?: string } | undefined
    if (user?.name == null) continue
    out.push({
      name: user.name,
      color: user.color ?? '#888',
      self: clientId === s.provider.awareness.clientID
    })
  }
  return out
}

function renderPanel(s: Session): void {
  if (s.panel == null) return
  const people = participants(s)
    .map(
      (p) =>
        `<li><span style="color:${escapeHtml(p.color)}">●</span> ${escapeHtml(p.name)}${p.self ? '（自分）' : ''}</li>`
    )
    .join('')
  const messages = s.chat
    .toArray()
    .map(
      (m) =>
        `<div><b>${escapeHtml(m.name)}</b> <small>${new Date(m.at).toLocaleTimeString()}</small><br>${escapeHtml(m.text)}</div>`
    )
    .join('<hr>')
  s.panel.webview.html = `<!DOCTYPE html><html lang="ja"><body>
<h3>共同編集: ${escapeHtml(s.room)}</h3>
<p>参加者（${people === '' ? 0 : participants(s).length}人）</p><ul>${people}</ul>
<h4>チャット</h4><div>${messages || '<p>まだメッセージはありません</p>'}</div>
<div style="display:flex;gap:4px;margin-top:8px">
<input id="msg" style="flex:1" placeholder="メッセージ">
<button id="send">送信</button></div>
<script>
const vscode = acquireVsCodeApi()
const input = document.getElementById('msg')
const send = () => { if (input.value.trim()) { vscode.postMessage({ type: 'chat', text: input.value }); input.value = '' } }
document.getElementById('send').addEventListener('click', send)
input.addEventListener('keydown', e => { if (e.key === 'Enter') send() })
</script></body></html>`
}

export function openChatPanel(): void {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(
      '共同編集を開始していません（コマンド「共同編集: 共有を開始 / 参加」）'
    )
    return
  }
  s.unread = 0
  notifyView()
  if (s.panel != null) {
    s.panel.reveal()
    return
  }
  const panel = vscode.window.createWebviewPanel(
    'browser-ide.collab',
    `共同編集: ${s.room}`,
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  )
  s.panel = panel
  panel.onDidDispose(() => {
    s.panel = null
  })
  panel.webview.onDidReceiveMessage((message: { type?: string; text?: string }) => {
    if (message.type === 'chat' && typeof message.text === 'string') {
      s.chat.push([{ name: s.name, text: message.text, at: Date.now() }])
    }
  })
  renderPanel(s)
}

function updateDecorations(s: Session): void {
  const states = s.provider.awareness.getStates()
  for (const editor of vscode.window.visibleTextEditors) {
    const rel = relOf(editor.document.uri.path)
    const byClient = new Map<number, vscode.Range[]>()
    if (rel != null) {
      for (const [clientId, state] of states) {
        if (clientId === s.provider.awareness.clientID) continue
        const cursor = state.cursor as
          | { path?: string; line?: number; character?: number }
          | undefined
        if (cursor?.path !== rel || cursor.line == null) continue
        const pos = new vscode.Position(
          Math.min(cursor.line, editor.document.lineCount - 1),
          cursor.character ?? 0
        )
        const range = new vscode.Range(pos, pos.translate(0, 1))
        byClient.set(clientId, [...(byClient.get(clientId) ?? []), range])
      }
    }
    for (const [clientId, decoration] of s.decorations) {
      editor.setDecorations(decoration, byClient.get(clientId) ?? [])
    }
    for (const [clientId, ranges] of byClient) {
      if (!s.decorations.has(clientId)) {
        const user = states.get(clientId)?.user as
          | { color?: string; name?: string }
          | undefined
        const color = user?.color ?? '#888'
        s.decorations.set(
          clientId,
          vscode.window.createTextEditorDecorationType({
            backgroundColor: `${color}55`,
            border: `1px solid ${color}`,
            after: {
              contentText: ` ${user?.name ?? ''} `,
              color: '#fff',
              backgroundColor: color
            }
          })
        )
      }
      editor.setDecorations(s.decorations.get(clientId)!, ranges)
    }
  }
}

export async function startCollab(options: CollabOptions = {}): Promise<void> {
  if (session != null) {
    void vscode.window.showInformationMessage(
      `既に共同編集中です（ルーム: ${session.room}）`
    )
    return
  }
  const config = vscode.workspace.getConfiguration('browser-ide.collab')
  let room = options.room
  if (room == null || room === '') {
    room = await vscode.window.showInputBox({
      prompt: 'ルーム名（相手と同じ名前を指定。知る者は誰でも読み書きできます）',
      placeHolder: '例: my-project-2026'
    })
    if (room == null || room.trim() === '') return
    room = room.trim()
  }
  let password = options.password === '' ? undefined : options.password
  if (password === undefined && options.password === undefined) {
    password = await vscode.window.showInputBox({
      prompt: 'パスワード（任意。空欄可）',
      password: true
    })
    if (password === undefined) return
    if (password === '') password = undefined
  }
  const name =
    options.name ??
    config.get<string>('name', '') ??
    ''
  const displayName =
    name.trim() !== ''
      ? name.trim()
      : `guest-${Math.random().toString(36).slice(2, 6)}`
  const signaling = options.signaling ?? config.get<string[]>('signalingUrls', [])

  const Y = (await import('yjs')) as YModule
  const { WebrtcProvider } = (await import('y-webrtc')) as {
    WebrtcProvider: new (
      room: string,
      doc: YDoc,
      opts: Record<string, unknown>
    ) => Provider
  }
  const doc = new Y.Doc()
  const provider = new WebrtcProvider(room, doc, {
    ...(signaling.length > 0 ? { signaling } : {}),
    ...(password != null ? { password } : {})
  })
  const color = COLORS[doc.clientID % COLORS.length]
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    90
  )
  statusBar.command = 'browser-ide.collab.menu'
  statusBar.show()

  const s: Session = {
    room,
    password,
    name: displayName,
    color,
    Y,
    doc,
    provider,
    files: doc.getMap('files'),
    binary: doc.getMap('binary'),
    chat: doc.getArray('chat'),
    disposables: [],
    applyingRemote: false,
    knownPaths: new Set(),
    textObservers: new Map(),
    decorations: new Map(),
    statusBar,
    panel: null,
    peers: 0,
    unread: 0
  }
  session = s
  provider.awareness.setLocalStateField('user', { name: displayName, color })
  updateStatusBar(s)
  notifyView()

  provider.on('peers', ({ webrtcPeers, bcPeers }) => {
    s.peers = webrtcPeers.length + bcPeers.length
    updateStatusBar(s)
    renderPanel(s)
    notifyView()
  })
  provider.awareness.on('change', () => {
    updateDecorations(s)
    renderPanel(s)
    notifyView()
  })
  s.files.observe(() => syncKnownPaths(s))
  s.binary.observe(() => syncKnownPaths(s))
  s.chat.observe((event) => {
    renderPanel(s)
    // パネルを閉じている間は新着を通知し、未読として数える（自分の送信は除く）
    if (s.panel == null && event.changes.added.size > 0) {
      const last = s.chat.get(s.chat.length - 1)
      if (last != null && last.name !== s.name) {
        s.unread += event.changes.added.size
        void vscode.window.showInformationMessage(
          `共同編集チャット ${last.name}: ${last.text}`
        )
      }
    }
    notifyView()
  })

  // ローカルのファイル変更を共有へ反映（デバウンス）
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  s.disposables.push(
    onVfsChange((path, type) => {
      if (s.applyingRemote) return
      const rel = relOf(path)
      if (rel == null || isSkipped(rel)) return
      const existing = pending.get(rel)
      if (existing != null) clearTimeout(existing)
      pending.set(
        rel,
        setTimeout(() => {
          pending.delete(rel)
          if (session !== s || s.applyingRemote) return
          if (type === 'deleted') {
            if (s.files.has(rel)) s.files.delete(rel)
            if (s.binary.has(rel)) s.binary.delete(rel)
            s.knownPaths.delete(rel)
          } else {
            void pushLocalFile(s, rel)
          }
        }, 300)
      )
    })
  )
  // エディタの未保存編集も文字単位で同期
  s.disposables.push(
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (s.applyingRemote) return
      const rel = relOf(event.document.uri.path)
      if (rel == null || isSkipped(rel)) return
      const ytext = s.files.get(rel)
      if (ytext == null) return
      const content = event.document.getText()
      if (content.length > MAX_TEXT_BYTES) return
      s.doc.transact(() => applyTextDiff(ytext, content), 'local')
    }),
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const rel = relOf(event.textEditor.document.uri.path)
      if (rel == null) return
      const pos = event.selections[0]?.active
      if (pos == null) return
      provider.awareness.setLocalStateField('cursor', {
        path: rel,
        line: pos.line,
        character: pos.character
      })
    }),
    vscode.window.onDidChangeVisibleTextEditors(() => updateDecorations(s))
  )

  // 初期同期: リモートにあるものは取り込み、ローカルのみのものは共有へ出す。
  // 接続直後はリモート未着の場合があるため、少し待ってからローカルを出す
  // （Yjsのマージで最終的に収束する）。
  syncKnownPaths(s)
  const localFiles = await scanWorkspace()
  let excluded = 0
  for (const { rel, data } of localFiles) {
    if (s.files.has(rel) || s.binary.has(rel)) continue
    if (
      (isTextData(data) && data.length > MAX_TEXT_BYTES) ||
      (!isTextData(data) && data.length > MAX_BINARY_BYTES)
    ) {
      excluded++
      continue
    }
    await pushLocalFile(s, rel)
  }
  updateStatusBar(s)
  const invite = inviteLink(s)
  const action = await vscode.window.showInformationMessage(
    `共同編集を開始しました（ルーム: ${room}）。招待リンク: ${invite}` +
      (excluded > 0 ? `（大容量のため除外: ${excluded}件）` : ''),
    'リンクをコピー',
    'チャットを開く'
  )
  if (action === 'リンクをコピー') {
    await vscode.env.clipboard.writeText(invite)
  } else if (action === 'チャットを開く') {
    openChatPanel()
  }
}

function inviteLink(s: Session): string {
  const params = new URLSearchParams({ collab: s.room })
  if (s.password != null) params.set('pwd', s.password)
  return `${location.origin}${location.pathname}#${params.toString()}`
}

export function sendChatMessage(text: string): boolean {
  if (session == null || text.trim() === '') return false
  session.chat.push([{ name: session.name, text, at: Date.now() }])
  return true
}

export async function copyInviteLink(): Promise<void> {
  if (session == null) {
    void vscode.window.showWarningMessage('共同編集を開始していません')
    return
  }
  await vscode.env.clipboard.writeText(inviteLink(session))
  void vscode.window.showInformationMessage('招待リンクをコピーしました')
}

export function stopCollab(): void {
  const s = session
  if (s == null) return
  session = null
  notifyView()
  for (const disposable of s.disposables) disposable.dispose()
  for (const unobserve of s.textObservers.values()) unobserve()
  for (const decoration of s.decorations.values()) decoration.dispose()
  s.panel?.dispose()
  s.statusBar.dispose()
  s.provider.destroy()
  s.doc.destroy()
  void vscode.window.showInformationMessage(
    `共同編集を停止しました（ルーム: ${s.room}）`
  )
}

export async function collabMenu(): Promise<void> {
  if (session == null) {
    await startCollab()
    return
  }
  const action = await vscode.window.showQuickPick(
    ['チャットを開く', '招待リンクをコピー', '共同編集を停止'],
    { placeHolder: `共同編集中: ${session.room}（${session.peers + 1}人）` }
  )
  if (action === 'チャットを開く') openChatPanel()
  else if (action === '招待リンクをコピー') await copyInviteLink()
  else if (action === '共同編集を停止') stopCollab()
}

/** 招待リンク（#collab=room&pwd=...）で開かれたら参加を提案する */
export function checkInviteHash(): void {
  const hash = location.hash.replace(/^#/, '')
  if (hash === '') return
  const params = new URLSearchParams(hash)
  const room = params.get('collab')
  if (room == null || room === '') return
  const password = params.get('pwd') ?? undefined
  void vscode.window
    .showInformationMessage(
      `共同編集ルーム「${room}」への招待リンクです。参加するとワークスペースのファイルが同期されます（同名ファイルは相手側の内容で上書きされます）。`,
      '参加する',
      '参加しない'
    )
    .then((action) => {
      if (action === '参加する') {
        void startCollab({ room, password })
      }
    })
}

// ---- アクティビティバーの共同編集ビュー ----

interface CollabTreeItem {
  label: string
  description?: string
  tooltip?: string
  icon: string
  command?: string
}

class CollabViewProvider implements vscode.TreeDataProvider<CollabTreeItem> {
  private readonly emitter = new vscode.EventEmitter<
    CollabTreeItem | undefined
  >()
  readonly onDidChangeTreeData = this.emitter.event

  refresh(): void {
    this.emitter.fire(undefined)
  }

  getTreeItem(item: CollabTreeItem): vscode.TreeItem {
    const treeItem = new vscode.TreeItem(item.label)
    treeItem.description = item.description
    treeItem.tooltip = item.tooltip ?? item.label
    treeItem.iconPath = new vscode.ThemeIcon(item.icon)
    if (item.command) {
      treeItem.command = { command: item.command, title: item.label }
    }
    return treeItem
  }

  getChildren(): CollabTreeItem[] {
    const s = session
    const configuredName = vscode.workspace
      .getConfiguration('browser-ide.collab')
      .get<string>('name', '')
    const items: CollabTreeItem[] = []
    if (s == null) {
      items.push(
        {
          label: '状態',
          description: '未接続',
          tooltip: '共同編集は開始していません',
          icon: 'circle-slash',
          command: 'browser-ide.collab.start'
        },
        {
          label: '共有を開始 / 参加',
          description: 'ルーム名・パスワード入力',
          icon: 'broadcast',
          command: 'browser-ide.collab.start'
        }
      )
    } else {
      const people = participants(s)
      items.push(
        {
          label: '状態',
          description: `接続中: ${s.room}（${people.length}人）`,
          tooltip:
            'ルーム名を知る者は誰でも読み書きできます。秘密情報を含むフォルダを共有しないでください',
          icon: 'broadcast',
          command: 'browser-ide.collab.menu'
        },
        {
          label: '招待リンクをコピー',
          icon: 'link',
          command: 'browser-ide.collab.copyInvite'
        },
        {
          label: 'チャットを開く',
          description: s.unread > 0 ? `未読 ${s.unread}件` : undefined,
          icon: 'comment-discussion',
          command: 'browser-ide.collab.chat'
        },
        {
          label: '共同編集を停止',
          icon: 'debug-stop',
          command: 'browser-ide.collab.stop'
        },
        {
          label: `参加者（${people.length}人）`,
          icon: 'organization',
          command: 'browser-ide.collab.refreshView'
        }
      )
      for (const person of people) {
        items.push({
          label: person.name + (person.self ? '（自分）' : ''),
          icon: 'account',
          command: 'browser-ide.collab.refreshView'
        })
      }
    }
    items.push({
      label: '表示名',
      description:
        s != null
          ? s.name
          : configuredName.trim() !== ''
            ? configuredName
            : '未設定（guest-xxxx）',
      tooltip:
        'クリックして表示名を変更（設定 browser-ide.collab.name。接続中の変更は次回開始時に反映）',
      icon: 'edit',
      command: 'browser-ide.collab.setName'
    })
    return items
  }
}

/** 表示名を設定する（設定 browser-ide.collab.name へ保存）。 */
export async function collabSetNameCommand(): Promise<void> {
  const config = vscode.workspace.getConfiguration('browser-ide.collab')
  const current = config.get<string>('name', '')
  const name = await vscode.window.showInputBox({
    prompt: '共同編集での表示名（空欄ならguest-xxxx）',
    value: current
  })
  if (name == null) return
  await config.update('name', name.trim(), vscode.ConfigurationTarget.Global)
  notifyView()
  void vscode.window.showInformationMessage(
    session != null
      ? '表示名を保存しました（次回の共同編集開始時に反映されます）'
      : '表示名を保存しました'
  )
}

/** 共同編集ビューを登録する。拡張無効化時はdisposeでビューごと消える。 */
export function registerCollabView(api: typeof vscode): vscode.Disposable[] {
  const provider = new CollabViewProvider()
  viewRefresh = () => provider.refresh()
  return [
    api.window.registerTreeDataProvider('browser-ide.collabView', provider),
    api.commands.registerCommand('browser-ide.collab.refreshView', () =>
      provider.refresh()
    ),
    api.commands.registerCommand('browser-ide.collab.setName', () =>
      collabSetNameCommand()
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('browser-ide.collab')) {
        provider.refresh()
      }
    }),
    {
      dispose: () => {
        if (viewRefresh != null) viewRefresh = null
      }
    }
  ]
}
