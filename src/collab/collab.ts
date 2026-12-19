// Yjs + y-webrtcによる共同編集（フォルダ共有＋チャット）。
//
// ルーム名（＋任意パスワード）を知る相手と、ワークスペース（/workspace）の
// ファイル群をリアルタイム同期する。テキストファイルはY.Textで文字単位、
// バイナリは256KBまでbase64スナップショット、大容量は除外する。
// 接続はWebRTC DataChannel（P2P）。シグナリングはy-webrtc既定の公開
// サーバ（設定code-static.collab.signalingUrlsで差し替え可能）。
// 同一ブラウザのタブ間はBroadcastChannelでも同期する（y-webrtc標準）。
//
// 注意: ルーム名を知る者は誰でも読み書きできる。秘密情報を含む
// フォルダを共有しないこと。
import { currentLocale, t } from '../i18n'
import { base64ToBytes as fromBase64, bytesToBase64 as toBase64 } from '../core/bytes'
import { EXCLUDE_DIRS, SYNC_MAX_FILES } from '../core/limits'
import { walkZenfs } from '../core/walk'
import * as vscode from 'vscode'
import type {
  Array as YArray,
  Doc as YDoc,
  Map as YMap,
  Text as YText
} from 'yjs'
import { deletePath, onVfsChange, writeBytes, zenfsPromises } from '../core/vfs'
import {
  hasLiveShellSession,
  injectTerminalInput,
  setTerminalOutputTap
} from '../shell/terminal'

const SHARE_ROOT = '/workspace'
const MAX_TEXT_BYTES = 512 * 1024
const MAX_BINARY_BYTES = 256 * 1024
const SKIP_DIRS = EXCLUDE_DIRS
const COLORS = [
  '#e06c75', '#61afef', '#98c379', '#d19a66',
  '#c678dd', '#56b6c2', '#e5c07b', '#ff7eb6'
]

interface ChatMessage {
  name: string
  text: string
  at: number
  /** text=通常 / file=ファイル添付 / range=ファイル範囲 */
  kind?: 'text' | 'file' | 'range'
  file?: { name: string; size: number; data: string }
  range?: { path: string; startLine: number; endLine: number; text: string }
}

/** チャット添付ファイルの上限（Yjs経由のため大きすぎるものは送らない） */
export const MAX_CHAT_FILE_BYTES = 512 * 1024
/** ファイル範囲送信のコード片上限 */
const MAX_CHAT_RANGE_CHARS = 16 * 1024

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
  /** 共有ターミナル出力（ANSI含む）。上限で先頭から切り捨てる */
  terminalText: YText
  /** 共有ターミナル状態 {host, allowInput, active}。表示用のみで権限判定には使わない
   * （共有ドキュメントは全参加者が書き換え可能なため） */
  terminalMeta: YMap<unknown>
  /** 参加者からの入力（入力許可時のみホストが注入する） */
  terminalInput: YArray<{ from: string; data: string }>
  /** 自分が共有ターミナルのホストか */
  terminalHost: boolean
  /** ホストが参加者入力を許可したか（ホスト側ローカル状態。共有ドキュメント外） */
  terminalAllowInput: boolean
  terminalBuffer: string
  terminalTimer: ReturnType<typeof setTimeout> | null
  terminalView: vscode.Terminal | null
  terminalViewWrite: vscode.EventEmitter<string> | null
  terminalViewShown: number
  disposables: vscode.Disposable[]
  /** リモート反映中のパス→件数（真偽値1個だと並行反映で先に終わった
   * 方が解除してしまい、残りの反映がローカル編集として再送される） */
  applyingRemote: Map<string, number>
  /** ローカル変更のデバウンスタイマー（停止時に掃除する） */
  pendingTimers: Map<string, ReturnType<typeof setTimeout>>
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
/** startCollabの世代。開始中の停止・二重開始で古い開始処理を無効化する。 */
let collabGeneration = 0
let collabStarting = false

function beginApplyingRemote(s: Session, rel: string): void {
  s.applyingRemote.set(rel, (s.applyingRemote.get(rel) ?? 0) + 1)
}
function endApplyingRemote(s: Session, rel: string): void {
  const count = (s.applyingRemote.get(rel) ?? 1) - 1
  if (count <= 0) s.applyingRemote.delete(rel)
  else s.applyingRemote.set(rel, count)
}
function isApplyingRemote(s: Session, rel: string): boolean {
  return (s.applyingRemote.get(rel) ?? 0) > 0
}

/** チャットへ追加し、上限を超えた古い分を切り捨てる（無制限蓄積防止）。 */
function pushChat(s: Session, message: ChatMessage): void {
  s.doc.transact(() => {
    s.chat.push([message])
    const overflow = s.chat.length - MAX_RENDERED_MESSAGES
    if (overflow > 0) s.chat.delete(0, overflow)
  })
}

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
    .replace(/'/g, '&#39;')
}

// --- リモート由来データの型検証 ---
// 共有ドキュメント・awarenessは参加者が任意の型の値を入れられるため、
// 文字列前提のescapeHtmlや数値前提の演算へそのまま渡すと、型混同で
// 例外や未エスケープのHTML/CSS注入（例: range.startLineに文字列を入れ
// `startLine + 1` の連結結果をそのまま埋め込む）になる。表示・操作の
// 前に必ずここを通す。

/** 文字列でなければ空文字。長さも上限で切る（巨大文字列の描画防止）。 */
function asText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.slice(0, maxLength) : ''
}

/** 有限数でなければnull。行番号等は非負整数へ丸める。 */
function asLineNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null
  }
  return Math.min(Math.floor(value), 10_000_000)
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** #rrggbb形式のみ許可（style属性へのCSS注入防止）。 */
function asColor(value: unknown): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value)
    ? value
    : '#888888'
}

const MAX_CHAT_TEXT_CHARS = 16 * 1024
const MAX_CHAT_NAME_CHARS = 100
/** 受信側で描画する直近メッセージ数（巨大履歴での描画固まり防止） */
const MAX_RENDERED_MESSAGES = 500

interface ValidatedChatMessage {
  name: string
  text: string
  at: number
  kind: 'text' | 'file' | 'range'
  file?: { name: string; size: number; data: string; tooLarge: boolean }
  range?: { path: string; startLine: number; endLine: number; text: string }
}

/** チャット1件を検証する。形が壊れていればnull（描画・操作対象外）。 */
function validateChatMessage(raw: unknown): ValidatedChatMessage | null {
  if (raw == null || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const name = asText(m.name, MAX_CHAT_NAME_CHARS) || t('collab.unknownName')
  const text = asText(m.text, MAX_CHAT_TEXT_CHARS)
  const at = asFiniteNumber(m.at) ?? 0
  if (m.kind === 'file' && m.file != null && typeof m.file === 'object') {
    const file = m.file as Record<string, unknown>
    const data = typeof file.data === 'string' ? file.data : ''
    // base64長から実サイズを概算し、送信側上限を超える添付は受け付けない
    const approxBytes = Math.floor((data.length * 3) / 4)
    const declared = asFiniteNumber(file.size)
    return {
      name,
      text,
      at,
      kind: 'file',
      file: {
        name: asText(file.name, 255) || 'file',
        size: declared != null && declared >= 0 ? declared : approxBytes,
        data,
        tooLarge: approxBytes > MAX_CHAT_FILE_BYTES
      }
    }
  }
  if (m.kind === 'range' && m.range != null && typeof m.range === 'object') {
    const range = m.range as Record<string, unknown>
    const startLine = asLineNumber(range.startLine)
    const endLine = asLineNumber(range.endLine)
    if (startLine == null || endLine == null) return null
    return {
      name,
      text,
      at,
      kind: 'range',
      range: {
        path: asText(range.path, 1024),
        startLine,
        endLine,
        text: asText(range.text, MAX_CHAT_RANGE_CHARS)
      }
    }
  }
  return { name, text, at, kind: 'text' }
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
  for await (const entry of walkZenfs(SHARE_ROOT, SKIP_DIRS)) {
    if (out.length >= SYNC_MAX_FILES) break
    if (!entry.file) continue
    try {
      // 上限超えは読まずに除外対象として数える（dataは空で印を付ける）
      const stat = await zenfsPromises.stat(entry.path).catch(() => null)
      if (stat == null) continue
      if (stat.size > MAX_TEXT_BYTES) {
        out.push({ rel: entry.rel, data: new Uint8Array(MAX_TEXT_BYTES + 1) })
        continue
      }
      const data = new Uint8Array(await zenfsPromises.readFile(entry.path))
      out.push({ rel: entry.rel, data })
    } catch {
      // 走査中に消えた・読めないファイル1つで全体を失敗させない
    }
  }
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

/**
 * リモート由来の相対パスを正規化・検証する。共有ドキュメントのキーは
 * 参加者が自由に作れるため、そのまま連結すると ../ でワークスペース外や
 * .git/config・.vscode/settings.json へ書き込み・削除できてしまう。
 * 正規化後のパスがワークスペース内かつ保護対象外の場合のみ返し、
 * それ以外は null（呼び出し側は操作を拒否する）。
 * 保護対象: SKIP_DIRS（.git / node_modules / __pycache__、任意の深さ。
 * ローカル側が共有しない範囲と一致させる）とルートの .vscode/settings.json。
 * forWrite=false は読み取り専用操作（チャットの範囲を開く等）用で、
 * ワークスペース内であることだけを検証する。
 */
function normalizeRemoteRel(
  rel: string,
  options?: { forWrite?: boolean }
): string | null {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0')) return null
  if (rel.startsWith('/')) return null
  const parts: string[] = []
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null // ワークスペース外へ出る
      parts.pop()
      continue
    }
    parts.push(part)
  }
  if (parts.length === 0) return null
  if (options?.forWrite !== false) {
    const lower = parts.map((part) => part.toLowerCase())
    if (lower.some((part) => SKIP_DIRS.has(part))) return null
    if (
      lower.length === 2 &&
      lower[0] === '.vscode' &&
      lower[1] === 'settings.json'
    ) {
      return null
    }
  }
  return parts.join('/')
}

/** ローカルの rel が共有対象か（保護対象は共有へ出さない）。 */
function isShareableRel(rel: string): boolean {
  return normalizeRemoteRel(rel) != null
}

async function applyRemoteText(s: Session, rel: string): Promise<void> {
  const safeRel = normalizeRemoteRel(rel)
  if (safeRel == null) {
    console.warn(`共同編集: 不正なリモートパスを拒否: ${rel}`)
    return
  }
  const ytext = s.files.get(rel)
  if (!(ytext instanceof s.Y.Text)) return
  const content = ytext.toString()
  if (content.length > MAX_TEXT_BYTES) return
  const uri = vscode.Uri.file(`${SHARE_ROOT}/${safeRel}`)
  const open = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.toString() === uri.toString()
  )
  beginApplyingRemote(s, safeRel)
  try {
    if (session !== s) return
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
        .readFile(`${SHARE_ROOT}/${safeRel}`)
        .catch(() => null)
      if (
        current == null ||
        new TextDecoder().decode(current as Uint8Array) !== content
      ) {
        await writeBytes(
          `${SHARE_ROOT}/${safeRel}`,
          new TextEncoder().encode(content)
        )
      }
    }
  } catch (e) {
    console.warn(`共同編集: ${rel} の反映に失敗:`, e)
  } finally {
    endApplyingRemote(s, safeRel)
  }
}

async function applyRemoteBinary(s: Session, rel: string): Promise<void> {
  const safeRel = normalizeRemoteRel(rel)
  if (safeRel == null) {
    console.warn(`共同編集: 不正なリモートパスを拒否: ${rel}`)
    return
  }
  const encoded = s.binary.get(rel)
  if (typeof encoded !== 'string') return
  if (encoded.length > Math.ceil((MAX_BINARY_BYTES * 4) / 3) + 4) return
  beginApplyingRemote(s, safeRel)
  try {
    if (session !== s) return
    await writeBytes(`${SHARE_ROOT}/${safeRel}`, fromBase64(encoded))
  } catch (e) {
    console.warn(`共同編集: ${rel} の反映に失敗:`, e)
  } finally {
    endApplyingRemote(s, safeRel)
  }
}

function observeText(s: Session, rel: string): void {
  if (s.textObservers.has(rel)) return
  const ytext = s.files.get(rel)
  if (!(ytext instanceof s.Y.Text)) return
  const observer = () => {
    if (session === s) void applyRemoteText(s, rel)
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
      if (normalizeRemoteRel(rel) == null) {
        // 保護対象・ワークスペース外へのリモート操作は反映しない
        // （knownPathsに入れて再試行・警告の繰り返しを防ぐ）
        console.warn(`共同編集: 不正なリモートパスを拒否: ${rel}`)
        continue
      }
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
      const safeRel = normalizeRemoteRel(rel)
      if (safeRel == null) continue
      beginApplyingRemote(s, safeRel)
      void deletePath(`${SHARE_ROOT}/${safeRel}`).finally(() => {
        endApplyingRemote(s, safeRel)
      })
    }
  }
}

async function pushLocalFile(s: Session, rel: string): Promise<void> {
  if (!isShareableRel(rel)) return
  let data: Uint8Array
  try {
    data = new Uint8Array(await zenfsPromises.readFile(`${SHARE_ROOT}/${rel}`))
  } catch {
    return
  }
  if (isTextData(data) && data.length <= MAX_TEXT_BYTES) {
    const content = new TextDecoder().decode(data)
    const existing = s.files.get(rel)
    const ytext = existing instanceof s.Y.Text ? existing : null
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
  s.statusBar.text = t('collab.statusText', { room: s.room, count: s.peers + 1 })
  s.statusBar.tooltip =
    t('collab.statusTooltip')
}

function participants(s: Session): { name: string; color: string; self: boolean }[] {
  const out: { name: string; color: string; self: boolean }[] = []
  for (const [clientId, state] of s.provider.awareness.getStates()) {
    const user = state?.user as { name?: unknown; color?: unknown } | undefined
    const name = asText(user?.name, MAX_CHAT_NAME_CHARS)
    if (name === '') continue
    out.push({
      name,
      color: asColor(user?.color),
      self: clientId === s.provider.awareness.clientID
    })
  }
  return out
}

function linkify(escaped: string): string {
  return escaped.replace(
    /(https?:\/\/[^\s<]+)/g,
    '<a href="$1" target="_blank" rel="noreferrer">$1</a>'
  )
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / 1024 / 1024).toFixed(1)} MB`
}

// パネル描画状態。awarenessのchangeはカーソル移動でも発火するため、
// 参加者・チャットが実際に変わったときだけ差分更新を送る
interface PanelState {
  initialized: boolean
  peopleSignature: string
  chatLength: number
  chatTail: unknown
  timer: ReturnType<typeof setTimeout> | null
}
const panelStates = new WeakMap<Session, PanelState>()

function renderPanel(s: Session): void {
  if (s.panel == null) return
  let state = panelStates.get(s)
  if (state == null) {
    state = {
      initialized: false,
      peopleSignature: '',
      chatLength: -1,
      chatTail: null,
      timer: null
    }
    panelStates.set(s, state)
  }
  // 連続発火（カーソル移動・複数メッセージ）をまとめる
  if (state.timer != null) return
  state.timer = setTimeout(() => {
    state.timer = null
    renderPanelNow(s, state)
  }, 50)
}

function renderPanelNow(s: Session, state: PanelState): void {
  if (s.panel == null) return
  const peopleList = participants(s)
  const people = peopleList
    .map(
      (p) =>
        `<li><span style="color:${escapeHtml(p.color)}">●</span> ${escapeHtml(p.name)}${p.self ? escapeHtml(t('collab.selfSuffix')) : ''}</li>`
    )
    .join('')
  const allMessages = s.chat.toArray()
  const firstIndex = Math.max(0, allMessages.length - MAX_RENDERED_MESSAGES)
  const messages = allMessages
    .slice(firstIndex)
    .map((raw, offset) => {
      const index = firstIndex + offset
      const m = validateChatMessage(raw)
      if (m == null) return ''
      const own = m.name === s.name
      const time = new Date(m.at).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit'
      })
      let body = ''
      if (m.kind === 'file' && m.file != null) {
        body = m.file.tooLarge
          ? `<div class="card">📎 <b>${escapeHtml(m.file.name)}</b> ` +
            `<small>${escapeHtml(t('collab.attachmentTooLargeCard', { max: formatBytes(MAX_CHAT_FILE_BYTES) }))}</small></div>`
          : `<div class="card">📎 <b>${escapeHtml(m.file.name)}</b> ` +
            `<small>${formatBytes(m.file.size)}</small><br>` +
            `<button data-save="${index}">${escapeHtml(t('collab.saveToWorkspace'))}</button> ` +
            `<button data-download="${index}">${escapeHtml(t('collab.download'))}</button></div>`
      } else if (m.kind === 'range' && m.range != null) {
        body =
          `<div class="card range" data-range="${index}" title="${escapeHtml(t('collab.openRangeTitle'))}">` +
          `<div class="range-head">📄 ${escapeHtml(m.range.path)}:${m.range.startLine + 1}-${m.range.endLine + 1}</div>` +
          `<pre>${escapeHtml(m.range.text)}</pre></div>`
      } else {
        body = `<div class="text">${linkify(escapeHtml(m.text)).replace(/\n/g, '<br>')}</div>`
      }
      return (
        `<div class="msg${own ? ' own' : ''}">` +
        `<div class="meta"><b>${escapeHtml(m.name)}</b> <small>${time}</small></div>` +
        `<div class="bubble">${body}</div></div>`
      )
    })
    .join('')
  const peopleSignature = people
  const chatTail = allMessages[allMessages.length - 1] ?? null
  if (
    state.initialized &&
    state.peopleSignature === peopleSignature &&
    state.chatLength === allMessages.length &&
    state.chatTail === chatTail
  ) {
    return
  }
  state.peopleSignature = peopleSignature
  state.chatLength = allMessages.length
  state.chatTail = chatTail
  if (!state.initialized) {
    state.initialized = true
    s.panel.webview.html = `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { font-family: var(--vscode-font-family, sans-serif); color: var(--vscode-foreground, #ccc);
    background: var(--vscode-editor-background, #1e1e1e); margin: 0; padding: 12px;
    box-sizing: border-box; max-width: 100%; overflow-x: hidden; }
  h3 { margin: 0 0 4px; font-size: 15px; }
  .people { margin: 0 0 12px; padding: 0; list-style: none; font-size: 12px; opacity: .85; }
  .people li { display: inline-block; margin-right: 10px; }
  #messages { display: flex; flex-direction: column; gap: 10px; }
  .msg { max-width: 85%; align-self: flex-start; }
  .msg.own { align-self: flex-end; text-align: right; }
  .meta { font-size: 11px; opacity: .75; margin-bottom: 2px; }
  .bubble { display: inline-block; text-align: left; padding: 7px 10px; border-radius: 12px;
    background: var(--vscode-editorWidget-background, #252526);
    border: 1px solid var(--vscode-editorWidget-border, #454545);
    word-break: break-word; overflow-wrap: anywhere; font-size: 13px; line-height: 1.45; }
  .msg.own .bubble { background: var(--vscode-button-background, #0e639c);
    color: var(--vscode-button-foreground, #fff); border-color: transparent; }
  .bubble a { color: inherit; text-decoration: underline; }
  .card button { margin-top: 6px; cursor: pointer; }
  .card.range { cursor: pointer; }
  .range-head { font-size: 11px; opacity: .85; margin-bottom: 4px; }
  .card pre { margin: 0; padding: 6px; overflow-x: auto; max-width: 70vw;
    background: rgba(0,0,0,.25); border-radius: 6px; font-size: 12px; }
  #composer { display: flex; gap: 6px; margin-top: 14px; align-items: flex-end; }
  #msg { flex: 1; min-width: 0; resize: vertical; min-height: 34px; max-height: 120px;
    background: var(--vscode-input-background, #3c3c3c); color: var(--vscode-input-foreground, #ccc);
    border: 1px solid var(--vscode-input-border, #555); border-radius: 6px; padding: 7px; }
  button { background: var(--vscode-button-background, #0e639c);
    color: var(--vscode-button-foreground, #fff); border: none; border-radius: 6px;
    padding: 7px 12px; cursor: pointer; white-space: nowrap; }
  button.secondary { background: var(--vscode-button-secondaryBackground, #3a3d41);
    color: var(--vscode-button-secondaryForeground, #fff); }
  .hint { font-size: 11px; opacity: .65; margin-top: 6px; }
  body.dragover { outline: 2px dashed var(--vscode-focusBorder, #007fd4); outline-offset: -6px; }
</style></head><body>
<h3>${escapeHtml(t('collab.chatTitle', { room: s.room }))}</h3>
<ul class="people" id="people"></ul>
<div id="messages"></div>
<div id="composer">
  <button id="attach" class="secondary" title="${escapeHtml(t('collab.attachTitle'))}">📎</button>
  <textarea id="msg" placeholder="${escapeHtml(t('collab.messagePlaceholder'))}" rows="1"></textarea>
  <button id="send">${escapeHtml(t('collab.send'))}</button>
</div>
<div class="hint">${escapeHtml(t('collab.chatHint'))}</div>
<input id="file" type="file" hidden>
<script>
const vscode = acquireVsCodeApi()
const input = document.getElementById('msg')
const fileInput = document.getElementById('file')
const send = () => { if (input.value.trim()) { vscode.postMessage({ type: 'chat', text: input.value }); input.value = '' } }
document.getElementById('send').addEventListener('click', send)
input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } })
const sendFile = (file) => {
  if (!file) return
  if (file.size > ${MAX_CHAT_FILE_BYTES}) {
    vscode.postMessage({ type: 'fileTooLarge', name: file.name, size: file.size })
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    const bytes = new Uint8Array(reader.result)
    let binary = ''
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    vscode.postMessage({ type: 'file', name: file.name, size: file.size, data: btoa(binary) })
  }
  reader.readAsArrayBuffer(file)
}
document.getElementById('attach').addEventListener('click', () => fileInput.click())
fileInput.addEventListener('change', () => { sendFile(fileInput.files[0]); fileInput.value = '' })
document.body.addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('dragover') })
document.body.addEventListener('dragleave', () => document.body.classList.remove('dragover'))
document.body.addEventListener('drop', e => {
  e.preventDefault(); document.body.classList.remove('dragover')
  sendFile(e.dataTransfer.files[0])
})
document.getElementById('messages').addEventListener('click', (e) => {
  const save = e.target.closest('[data-save]')
  if (save) { vscode.postMessage({ type: 'saveFile', index: Number(save.dataset.save) }); return }
  const download = e.target.closest('[data-download]')
  if (download) { vscode.postMessage({ type: 'downloadFile', index: Number(download.dataset.download) }); return }
  const range = e.target.closest('[data-range]')
  if (range) vscode.postMessage({ type: 'openRange', index: Number(range.dataset.range) })
})
// 差分更新: HTML全体を差し替えると入力中の下書き・フォーカス・
// スクロール位置が失われるため、参加者とメッセージだけを更新する
let firstRender = true
window.addEventListener('message', (event) => {
  const msg = event.data
  if (msg.type !== 'render') return
  const nearBottom =
    window.innerHeight + window.scrollY >= document.body.scrollHeight - 80
  document.getElementById('people').innerHTML = msg.people
  document.getElementById('messages').innerHTML =
    msg.messages || '<p>${escapeHtml(t('collab.noMessages'))}</p>'
  if (firstRender || nearBottom) window.scrollTo(0, document.body.scrollHeight)
  firstRender = false
})
vscode.postMessage({ type: 'ready' })
</script></body></html>`

    return
  }
  void s.panel.webview.postMessage({ type: 'render', people, messages })
}

export function openChatPanel(): void {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(
      t('collab.notStartedChat')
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
    'code-static.collab',
    t('collab.chatTitle', { room: s.room }),
    vscode.ViewColumn.Beside,
    { enableScripts: true }
  )
  s.panel = panel
  panel.onDidDispose(() => {
    s.panel = null
    const state = panelStates.get(s)
    if (state?.timer != null) clearTimeout(state.timer)
    panelStates.delete(s)
  })
  panel.webview.onDidReceiveMessage(
    (message: {
      type?: string
      text?: string
      name?: string
      size?: number
      data?: string
      index?: number
    }) => {
      if (message.type === 'ready') {
        const state = panelStates.get(s)
        if (state != null) {
          // 初期HTML設定直後に送った分が届いていない場合に備え再送する
          state.chatLength = -1
          renderPanel(s)
        }
      } else if (message.type === 'chat' && typeof message.text === 'string') {
        pushChat(s, { name: s.name, text: message.text, at: Date.now() })
      } else if (
        message.type === 'file' &&
        typeof message.name === 'string' &&
        typeof message.data === 'string'
      ) {
        sendChatFile(s, message.name, message.size ?? 0, message.data)
      } else if (message.type === 'fileTooLarge') {
        void vscode.window.showWarningMessage(
          t('collab.fileTooLarge', {
            name: message.name ?? '',
            max: formatBytes(MAX_CHAT_FILE_BYTES),
            size: formatBytes(message.size ?? 0)
          })
        )
      } else if (message.type === 'saveFile' && message.index != null) {
        void saveChatFile(s, message.index)
      } else if (message.type === 'downloadFile' && message.index != null) {
        downloadChatFile(s, message.index)
      } else if (message.type === 'openRange' && message.index != null) {
        void openChatRange(s, message.index)
      }
    }
  )
  renderPanel(s)
}

/** チャットへファイルを添付して送る（上限超過は理由を表示）。 */
function sendChatFile(
  s: Session,
  name: string,
  size: number,
  data: string
): boolean {
  if (size > MAX_CHAT_FILE_BYTES) {
    void vscode.window.showWarningMessage(
      t('collab.fileTooLarge', {
        name,
        max: formatBytes(MAX_CHAT_FILE_BYTES),
        size: formatBytes(size)
      })
    )
    return false
  }
  pushChat(s, {
      name: s.name,
      text: `📎 ${name}`,
      at: Date.now(),
      kind: 'file',
    file: { name, size, data }
  })
  return true
}

/** ワークスペースのファイルを選んでチャットへ添付するコマンド。 */
export async function sendFileToChatCommand(): Promise<void> {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(t('collab.notStarted'))
    return
  }
  // showOpenDialogはWeb構成で開かない場合があるため、ワークスペース内の
  // ファイル一覧からQuickPickで選ぶ（ローカルファイルはチャットパネルの
  // 📎ボタン / ドラッグ＆ドロップで添付できる）
  const files = await scanWorkspace()
  const candidates = files.filter((f) => f.data.length <= MAX_CHAT_FILE_BYTES)
  if (candidates.length === 0) {
    void vscode.window.showWarningMessage(
      t('collab.noAttachable', { max: formatBytes(MAX_CHAT_FILE_BYTES) })
    )
    return
  }
  const picked = await vscode.window.showQuickPick(
    candidates.map((f) => ({
      label: f.rel,
      description: formatBytes(f.data.length),
      file: f
    })),
    {
      title: t('collab.pickAttachment', { max: formatBytes(MAX_CHAT_FILE_BYTES) }),
      placeHolder: t('collab.workspaceFiles')
    }
  )
  if (picked == null) return
  const name = picked.file.rel.split('/').pop() ?? 'file'
  sendChatFile(
    s,
    name,
    picked.file.data.length,
    toBase64(picked.file.data)
  )
  openChatPanel()
}

/** エディタの選択範囲（ファイル名・行範囲・コード片）をチャットへ送る。 */
export function sendRangeToChatCommand(): void {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(t('collab.notStarted'))
    return
  }
  const editor = vscode.window.activeTextEditor
  if (editor == null) {
    void vscode.window.showWarningMessage(t('collab.noEditor'))
    return
  }
  const selection = editor.selection
  const rel = relOf(editor.document.uri.path)
  const path =
    rel ?? editor.document.uri.path.split('/').pop() ?? editor.document.uri.path
  let text = editor.document.getText(
    selection.isEmpty
      ? editor.document.lineAt(selection.active.line).range
      : selection
  )
  if (text.length > MAX_CHAT_RANGE_CHARS) {
    text = text.slice(0, MAX_CHAT_RANGE_CHARS) + t('collab.truncated')
  }
  pushChat(s, {
      name: s.name,
      text: `📄 ${path}:${selection.start.line + 1}-${selection.end.line + 1}`,
      at: Date.now(),
      kind: 'range',
      range: {
        path,
        startLine: selection.start.line,
        endLine: selection.end.line,
      text
    }
  })
  openChatPanel()
}

/** 添付ファイルをワークスペースへ保存する（同名は連番）。 */
async function saveChatFile(s: Session, index: number): Promise<void> {
  const message = validateChatMessage(s.chat.get(index))
  if (message?.kind !== 'file' || message.file == null || message.file.tooLarge) return
  // 添付名はリモート由来。basename化したうえで保護対象名（.git等）は避ける
  const rawBase = message.file.name.split('/').pop() ?? 'file'
  const base = normalizeRemoteRel(rawBase) ?? 'file'
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let n = 0; n < 100; n++) {
    const target =
      n === 0
        ? `${SHARE_ROOT}/${base}`
        : `${SHARE_ROOT}/${stem}-${n}${ext}`
    const exists = await zenfsPromises
      .stat(target)
      .then(() => true)
      .catch(() => false)
    if (exists) continue
    try {
      const bytes = fromBase64(message.file.data)
      if (bytes.length > MAX_CHAT_FILE_BYTES) return
      await writeBytes(target, bytes)
    } catch (e) {
      // 同名が同時に作られた場合は次の候補へ
      if (String(e).includes('EEXIST')) continue
      void vscode.window.showErrorMessage(
        t('collab.saveFailed', {
          detail: e instanceof Error ? e.message : String(e)
        })
      )
      return
    }
    void vscode.window.showInformationMessage(
      t('collab.savedTo', { target })
    )
    return
  }
  void vscode.window.showErrorMessage(t('collab.noSaveName'))
}

/** 添付ファイルをブラウザのダウンロードとして保存する。 */
function downloadChatFile(s: Session, index: number): void {
  const message = validateChatMessage(s.chat.get(index))
  if (message?.kind !== 'file' || message.file == null || message.file.tooLarge) return
  let bytes: Uint8Array
  try {
    bytes = fromBase64(message.file.data)
  } catch {
    return
  }
  if (bytes.length > MAX_CHAT_FILE_BYTES) return
  const blob = new Blob([bytes as BlobPart], {
    type: 'application/octet-stream'
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = message.file.name.split('/').pop() ?? 'file'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

/** 範囲メッセージの該当ファイル・該当行を開く。 */
async function openChatRange(s: Session, index: number): Promise<void> {
  const message = validateChatMessage(s.chat.get(index))
  if (message?.kind !== 'range' || message.range == null) return
  // 範囲パスもリモート由来。ワークスペース外は開かない（読み取りのみ）
  const safeRel = normalizeRemoteRel(message.range.path, { forWrite: false })
  if (safeRel == null) {
    void vscode.window.showWarningMessage(
      t('collab.rangeFileNotFound', { path: message.range.path })
    )
    return
  }
  const uri = vscode.Uri.file(`${SHARE_ROOT}/${safeRel}`)
  try {
    const doc = await vscode.workspace.openTextDocument(uri)
    const start = Math.min(message.range.startLine, doc.lineCount - 1)
    const end = Math.min(message.range.endLine, doc.lineCount - 1)
    const editor = await vscode.window.showTextDocument(doc, {
      selection: new vscode.Range(start, 0, end, doc.lineAt(end).text.length)
    })
    editor.revealRange(
      new vscode.Range(start, 0, end, 0),
      vscode.TextEditorRevealType.InCenter
    )
  } catch {
    void vscode.window.showWarningMessage(
      t('collab.rangeFileNotFound', { path: message.range.path })
    )
  }
}

function updateDecorations(s: Session): void {
  const states = s.provider.awareness.getStates()
  for (const [clientId, decoration] of [...s.decorations]) {
    if (!states.has(clientId)) {
      decoration.dispose()
      s.decorations.delete(clientId)
    }
  }
  for (const editor of vscode.window.visibleTextEditors) {
    const rel = relOf(editor.document.uri.path)
    const byClient = new Map<number, vscode.Range[]>()
    if (rel != null) {
      for (const [clientId, state] of states) {
        if (clientId === s.provider.awareness.clientID) continue
        const cursor = state?.cursor as
          | { path?: unknown; line?: unknown; character?: unknown }
          | undefined
        const line = asLineNumber(cursor?.line)
        const character = asLineNumber(cursor?.character) ?? 0
        if (cursor?.path !== rel || line == null) continue
        const pos = new vscode.Position(
          Math.min(line, editor.document.lineCount - 1),
          Math.min(character, 100_000)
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
          | { color?: unknown; name?: unknown }
          | undefined
        const color = asColor(user?.color)
        s.decorations.set(
          clientId,
          vscode.window.createTextEditorDecorationType({
            backgroundColor: `${color}55`,
            border: `1px solid ${color}`,
            after: {
              contentText: ` ${asText(user?.name, MAX_CHAT_NAME_CHARS)} `,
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
  if (collabStarting) return
  collabStarting = true
  const generation = ++collabGeneration
  try {
    await startCollabInner(options, generation)
  } finally {
    if (generation === collabGeneration) collabStarting = false
  }
}

async function startCollabInner(
  options: CollabOptions,
  generation: number
): Promise<void> {
  if (session != null) {
    void vscode.window.showInformationMessage(
      t('collab.alreadyActive', { room: session.room })
    )
    return
  }
  const config = vscode.workspace.getConfiguration('code-static.collab')
  let room = options.room
  if (room == null || room === '') {
    room = await vscode.window.showInputBox({
      prompt: t('collab.roomPrompt'),
      placeHolder: t('collab.roomPlaceholder')
    })
    if (room == null || room.trim() === '') return
    room = room.trim()
  }
  let password = options.password === '' ? undefined : options.password
  if (password === undefined && options.password === undefined) {
    password = await vscode.window.showInputBox({
      prompt: t('collab.passwordPrompt'),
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
  if (generation !== collabGeneration) return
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
  statusBar.command = 'code-static.collab.menu'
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
    terminalText: doc.getText('terminal'),
    terminalMeta: doc.getMap('terminalMeta'),
    terminalInput: doc.getArray('terminalInput'),
    terminalHost: false,
    terminalAllowInput: false,
    terminalBuffer: '',
    terminalTimer: null,
    terminalView: null,
    terminalViewWrite: null,
    terminalViewShown: 0,
    disposables: [],
    applyingRemote: new Map(),
    pendingTimers: new Map(),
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
  observeSharedTerminal(s)
  s.chat.observe((event) => {
    renderPanel(s)
    // パネルを閉じている間は新着を通知し、未読として数える（自分の送信は除く）
    if (s.panel == null && event.changes.added.size > 0) {
      const last = validateChatMessage(s.chat.get(s.chat.length - 1))
      if (last != null && last.name !== s.name) {
        s.unread += event.changes.added.size
        void vscode.window.showInformationMessage(
          t('collab.chatNotification', { name: last.name, text: last.text })
        )
      }
    }
    notifyView()
  })

  // ローカルのファイル変更を共有へ反映（デバウンス）
  const pending = s.pendingTimers
  s.disposables.push(
    onVfsChange((path, type) => {
      const rel = relOf(path)
      if (rel == null || isSkipped(rel)) return
      if (isApplyingRemote(s, rel)) return
      const existing = pending.get(rel)
      if (existing != null) clearTimeout(existing)
      pending.set(
        rel,
        setTimeout(() => {
          pending.delete(rel)
          if (session !== s || isApplyingRemote(s, rel)) return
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
      const rel = relOf(event.document.uri.path)
      if (rel != null && isApplyingRemote(s, rel)) return
      // 保護対象は共有へ出さない（リモートが同名キーを作っていても
      // ローカル内容をそこへ流し込まない）
      if (rel == null || !isShareableRel(rel)) return
      const ytext = s.files.get(rel)
      if (!(ytext instanceof s.Y.Text)) return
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
  if (session !== s) return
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
    if (session !== s) return
  }
  updateStatusBar(s)
  const invite = inviteLink(s)
  const action = await vscode.window.showInformationMessage(
    t('collab.started', { room, invite }) +
      (excluded > 0 ? t('collab.excludedLarge', { count: excluded }) : ''),
    t('collab.copyLink'),
    t('collab.openChat')
  )
  if (action === t('collab.copyLink')) {
    await vscode.env.clipboard.writeText(invite)
  } else if (action === t('collab.openChat')) {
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
  pushChat(session, { name: session.name, text, at: Date.now() })
  return true
}

export async function copyInviteLink(): Promise<void> {
  if (session == null) {
    void vscode.window.showWarningMessage(t('collab.notStarted'))
    return
  }
  await vscode.env.clipboard.writeText(inviteLink(session))
  void vscode.window.showInformationMessage(t('collab.inviteCopied'))
}

/** 共有ターミナルのスクロールバック上限（文字数）。超えたら先頭を切り捨てる。 */
const MAX_TERMINAL_CHARS = 200_000

function flushTerminalBuffer(s: Session): void {
  s.terminalTimer = null
  if (s.terminalBuffer === '' || session !== s) return
  const data = s.terminalBuffer
  s.terminalBuffer = ''
  s.doc.transact(() => {
    s.terminalText.insert(s.terminalText.length, data)
    const overflow = s.terminalText.length - MAX_TERMINAL_CHARS
    if (overflow > 0) s.terminalText.delete(0, overflow)
  })
}

/**
 * 共有ターミナルを開始する（ホスト側）。
 * 自分のシェル出力をYjs経由で全参加者へ配信する。入力は既定で
 * ホストのみ。開始時に参加者入力を許可するか選べる。
 */
export async function shareTerminalCommand(options?: {
  allowInput?: boolean
}): Promise<void> {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(
      t('collab.notStartedFirst')
    )
    return
  }
  if (s.terminalHost) {
    void vscode.window.showInformationMessage(t('collab.terminalAlreadyShared'))
    return
  }
  if (!hasLiveShellSession()) {
    void vscode.window.showWarningMessage(
      t('collab.noShellTerminal')
    )
    return
  }
  const choice =
    options?.allowInput != null
      ? { allowInput: options.allowInput }
      : await vscode.window.showQuickPick(
          [
            {
              label: t('collab.viewOnly'),
              description: t('collab.viewOnlyDesc'),
              allowInput: false
            },
            {
              label: t('collab.allowInput'),
              description:
                t('collab.allowInputDesc'),
              allowInput: true
            }
          ],
          { title: t('collab.shareTerminalTitle') }
        )
  if (choice == null) return
  if (session !== s || s.terminalHost) return
  s.terminalHost = true
  // 入力許可の判定はホスト側ローカル状態のみで行う。共有ドキュメント側の
  // allowInputは参加者への表示用（参加者が書き換えても許可にはならない）
  s.terminalAllowInput = choice.allowInput
  s.doc.transact(() => {
    if (s.terminalText.length > 0) {
      s.terminalText.delete(0, s.terminalText.length)
    }
    if (s.terminalInput.length > 0) {
      s.terminalInput.delete(0, s.terminalInput.length)
    }
    s.terminalMeta.set('host', s.name)
    s.terminalMeta.set('allowInput', choice.allowInput)
    s.terminalMeta.set('active', true)
  })
  setTerminalOutputTap((data) => {
    if (session !== s || !s.terminalHost) return
    s.terminalBuffer += data
    // 巨大出力で同期が詰まらないよう100ms単位でまとめて送る
    if (s.terminalTimer == null) {
      s.terminalTimer = setTimeout(() => flushTerminalBuffer(s), 100)
    }
    if (s.terminalBuffer.length > 64 * 1024) flushTerminalBuffer(s)
  })
  notifyView()
  void vscode.window.showInformationMessage(
    t('collab.terminalShared', {
      mode: choice.allowInput
        ? t('collab.participantInputOk')
        : t('collab.viewOnlyShort')
    })
  )
}

export function stopShareTerminalCommand(): void {
  const s = session
  if (s == null || !s.terminalHost) {
    void vscode.window.showWarningMessage(t('collab.terminalNotShared'))
    return
  }
  stopTerminalSharing(s)
  void vscode.window.showInformationMessage(t('collab.terminalShareStopped'))
}

function stopTerminalSharing(s: Session): void {
  if (!s.terminalHost) return
  s.terminalHost = false
  s.terminalAllowInput = false
  setTerminalOutputTap(null)
  if (s.terminalTimer != null) {
    clearTimeout(s.terminalTimer)
    s.terminalTimer = null
  }
  flushTerminalBuffer(s)
  s.terminalMeta.set('active', false)
  s.terminalMeta.set('allowInput', false)
  notifyView()
}

/** 参加者側: 共有ターミナルを疑似ターミナルとして開く（ANSI保持）。 */
export function openSharedTerminalCommand(): void {
  const s = session
  if (s == null) {
    void vscode.window.showWarningMessage(
      t('collab.notStartedFirst')
    )
    return
  }
  if (s.terminalMeta.get('active') !== true) {
    void vscode.window.showWarningMessage(
      t('collab.noSharedTerminal')
    )
    return
  }
  if (s.terminalView != null) {
    s.terminalView.show()
    return
  }
  const writeEmitter = new vscode.EventEmitter<string>()
  const host = asText(s.terminalMeta.get('host'), MAX_CHAT_NAME_CHARS)
  const allowInput = s.terminalMeta.get('allowInput') === true
  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    open: () => {
      const text = s.terminalText.toString()
      s.terminalViewShown = text.length
      writeEmitter.fire(
        `\x1b[36m${t('collab.sharedTerminalBanner', {
          host,
          mode: allowInput ? t('collab.inputOk') : t('collab.viewOnlyShort')
        })}\x1b[0m\r\n`
      )
      if (text !== '') writeEmitter.fire(text)
    },
    close: () => {
      s.terminalView = null
      s.terminalViewWrite = null
      writeEmitter.dispose()
    },
    handleInput: (data: string) => {
      if (!allowInput || s.terminalHost) return
      // ホストが処理していない入力が溜まり過ぎたら送らない
      if (s.terminalInput.length > 1000) return
      s.terminalInput.push([{ from: s.name, data }])
    }
  }
  s.terminalViewWrite = writeEmitter
  s.terminalView = vscode.window.createTerminal({
    name: t('collab.sharedTerminalName', { host }),
    pty
  })
  s.terminalView.show()
}

function observeSharedTerminal(s: Session): void {
  s.terminalText.observe(() => {
    if (s.terminalViewWrite == null) return
    const text = s.terminalText.toString()
    if (text.length >= s.terminalViewShown) {
      const suffix = text.slice(s.terminalViewShown)
      if (suffix !== '') s.terminalViewWrite.fire(suffix)
    } else {
      // 先頭切り捨て等で縮んだ場合は画面を描き直す
      s.terminalViewWrite.fire('\x1b[2J\x1b[H' + text)
    }
    s.terminalViewShown = text.length
  })
  s.terminalMeta.observe(() => {
    notifyView()
    if (
      s.terminalMeta.get('active') === true &&
      !s.terminalHost &&
      s.terminalView == null
    ) {
      void vscode.window
        .showInformationMessage(
          t('collab.hostStartedSharing', {
            host: asText(s.terminalMeta.get('host'), MAX_CHAT_NAME_CHARS)
          }),
          t('collab.openSharedTerminal')
        )
        .then((action) => {
          if (action === t('collab.openSharedTerminal')) openSharedTerminalCommand()
        })
    }
  })
  // ホスト側: 参加者入力を自分のシェルへ注入する。
  // 許可判定はホスト側ローカル状態（terminalAllowInput）のみ。共有
  // ドキュメントのallowInputは全参加者が書き換え可能なので使わない
  s.terminalInput.observe((event) => {
    if (!s.terminalHost) return
    if (s.terminalAllowInput) {
      for (const change of event.changes.added) {
        for (const item of change.content.getContent() as {
          from: string
          data: string
        }[]) {
          if (item?.from !== s.name && typeof item?.data === 'string') {
            injectTerminalInput(item.data)
          }
        }
      }
    }
    // 処理済み入力は溜めない
    if (s.terminalInput.length > 0) {
      setTimeout(() => {
        if (s.terminalInput.length > 0) {
          s.terminalInput.delete(0, s.terminalInput.length)
        }
      }, 1000)
    }
  })
}

export function stopCollab(): void {
  // 開始処理中（session未割当）でも世代を進めて開始を無効化する
  collabGeneration++
  collabStarting = false
  const s = session
  if (s == null) return
  for (const timer of s.pendingTimers.values()) clearTimeout(timer)
  s.pendingTimers.clear()
  stopTerminalSharing(s)
  s.terminalView?.dispose()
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
    t('collab.stopped', { room: s.room })
  )
}

export async function collabMenu(): Promise<void> {
  if (session == null) {
    await startCollab()
    return
  }
  const action = await vscode.window.showQuickPick(
    [t('collab.openChat'), t('collab.copyInvite'), t('collab.stop')],
    {
      placeHolder: t('collab.menuPlaceholder', {
        room: session.room,
        count: session.peers + 1
      })
    }
  )
  if (action === t('collab.openChat')) openChatPanel()
  else if (action === t('collab.copyInvite')) await copyInviteLink()
  else if (action === t('collab.stop')) stopCollab()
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
      t('collab.invitePrompt', { room }),
      t('collab.join'),
      t('collab.dontJoin')
    )
    .then((action) => {
      if (action === t('collab.join')) {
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
      .getConfiguration('code-static.collab')
      .get<string>('name', '')
    const items: CollabTreeItem[] = []
    if (s == null) {
      items.push(
        {
          label: t('collab.view.state'),
          description: t('collab.view.disconnected'),
          tooltip: t('collab.view.notStartedTooltip'),
          icon: 'circle-slash',
          command: 'code-static.collab.start'
        },
        {
          label: t('collab.view.start'),
          description: t('collab.view.startDesc'),
          icon: 'broadcast',
          command: 'code-static.collab.start'
        }
      )
    } else {
      const people = participants(s)
      items.push(
        {
          label: t('collab.view.state'),
          description: t('collab.view.connected', {
            room: s.room,
            count: people.length
          }),
          tooltip:
            t('collab.view.connectedTooltip'),
          icon: 'broadcast',
          command: 'code-static.collab.menu'
        },
        {
          label: t('collab.copyInvite'),
          icon: 'link',
          command: 'code-static.collab.copyInvite'
        },
        {
          label: t('collab.openChat'),
          description:
            s.unread > 0 ? t('collab.view.unread', { count: s.unread }) : undefined,
          icon: 'comment-discussion',
          command: 'code-static.collab.chat'
        },
        {
          label: t('collab.stop'),
          icon: 'debug-stop',
          command: 'code-static.collab.stop'
        },
        ...(s.terminalHost
          ? [
              {
                label: t('collab.view.stopTerminal'),
                description: s.terminalAllowInput
                  ? t('collab.view.sharingInput')
                  : t('collab.view.sharingViewOnly'),
                icon: 'terminal',
                command: 'code-static.collab.stopShareTerminal'
              }
            ]
          : s.terminalMeta.get('active') === true
            ? [
                {
                  label: t('collab.openSharedTerminal'),
                  description: t('collab.view.hostDesc', {
                    host: asText(
                      s.terminalMeta.get('host'),
                      MAX_CHAT_NAME_CHARS
                    )
                  }),
                  icon: 'terminal',
                  command: 'code-static.collab.openSharedTerminal'
                }
              ]
            : [
                {
                  label: t('collab.view.shareTerminal'),
                  description: t('collab.view.shareTerminalDesc'),
                  tooltip:
                    t('collab.view.shareTerminalTooltip'),
                  icon: 'terminal',
                  command: 'code-static.collab.shareTerminal'
                }
              ]),
        {
          label: t('collab.view.participants', { count: people.length }),
          icon: 'organization',
          command: 'code-static.collab.refreshView'
        }
      )
      for (const person of people) {
        items.push({
          label: person.name + (person.self ? t('collab.selfSuffix') : ''),
          icon: 'account',
          command: 'code-static.collab.refreshView'
        })
      }
    }
    items.push({
      label: t('collab.view.displayName'),
      description:
        s != null
          ? s.name
          : configuredName.trim() !== ''
            ? configuredName
            : t('collab.view.nameUnset'),
      tooltip:
        t('collab.view.nameTooltip'),
      icon: 'edit',
      command: 'code-static.collab.setName'
    })
    return items
  }
}

/** 表示名を設定する（設定 code-static.collab.name へ保存）。 */
export async function collabSetNameCommand(): Promise<void> {
  const config = vscode.workspace.getConfiguration('code-static.collab')
  const current = config.get<string>('name', '')
  const name = await vscode.window.showInputBox({
    prompt: t('collab.namePrompt'),
    value: current
  })
  if (name == null) return
  await config.update('name', name.trim(), vscode.ConfigurationTarget.Global)
  notifyView()
  void vscode.window.showInformationMessage(
    session != null
      ? t('collab.nameSavedNext')
      : t('collab.nameSaved')
  )
}

/** 共同編集ビューを登録する。拡張無効化時はdisposeでビューごと消える。 */
export function registerCollabView(api: typeof vscode): vscode.Disposable[] {
  const provider = new CollabViewProvider()
  viewRefresh = () => provider.refresh()
  return [
    api.window.registerTreeDataProvider('code-static.collabView', provider),
    api.commands.registerCommand('code-static.collab.refreshView', () =>
      provider.refresh()
    ),
    api.commands.registerCommand('code-static.collab.setName', () =>
      collabSetNameCommand()
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.collab')) {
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
