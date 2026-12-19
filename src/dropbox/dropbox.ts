// Dropbox連携（アカウントフルアクセス、mainのみ）。
//
// 形は「Dropboxルート配下をワークスペース内のdropboxフォルダ
// （/home/user/workspace/dropbox、固定）へ展開・同期する」方式
// （2026-12-19ユーザー指示。以前凍結されていた連携の再開）。
// ローカル対象は設定で変更できない。対象を可変にすると、対象切替時に
// 旧対象のファイルが「ローカルで削除」と判定されDropbox側へ
// 削除伝播する危険があるため固定とする（Google Drive連携と同じ）。
//
// 初回連携時の.dbignore既定は、Dropboxルート直下のフォルダ全てと
// ファイル全てを除外パターンとして書き込む（2026-12-19ユーザー
// 指示・訂正）。初期状態では.dbignore以外何も同期されず、利用者が
// .dbignoreから行を消して初めて同期対象になる。後からDropbox側に
// 増えたルート直下項目も黙って同期し始めず、検出時に.dbignoreへ
// 追記して除外し、通知する（既知項目はlocalStorageで管理し、
// 利用者が行を消した項目を再追記しない）。
// .dbignore対象はアップロードもダウンロードも削除伝播もせず、
// 基準状態は残す（除外を外したときに競合扱いにならない）。
// .dbignore自体は常に同期対象。.git / node_modules / __pycache__
// は常時除外で否定でも外せない。
//
// 認証はOAuth 2.0 authorization code + PKCE（S256、公開クライアント、
// app secret不使用）。App keyは埋め込み済み（クライアントIDで
// 秘密情報ではない。Google連携のクライアントID埋め込みと同様。
// 設定での上書きは無い）。認証はSWを素通しする専用ページ
// （public/dropbox-auth.html、COOP/COEPなし）で行い、結果を
// BroadcastChannel（nonce付き）で受け取る（Driveと同じ理由）。
// token_access_type=offlineのリフレッシュトークンとアクセストークンは
// IndexedDB（code-static-secrets、キーdropbox-tokens）へ保存し、
// ワークスペースのファイル・settings.json・ログへ出さない。
// アクセストークン失効時はリフレッシュトークンで自動更新する。
//
// 同期・SCM・ガター・変更履歴・3-way自動マージ・競合処理は
// Google Drive連携と同じ機能を持つ。判定ロジックは
// src/dropbox/sync-core.js、自動マージはsrc/drive/merge.tsを再利用。
// 空フォルダは同期しない。チーム／共有フォルダの名前空間は
// ルート名前空間のみ対象（制限としてREADME/DESIGNに明記）。
import * as vscode from 'vscode'
import { currentLocale, t } from '../i18n'
import {
  REAL_WORKSPACE_DIR,
  WORKSPACE_DIR,
  deletePath,
  onVfsChange,
  writeBytes,
  zenfsPromises
} from '../core/vfs'
import { walkZenfs } from '../core/walk'
import { merge3 } from '../drive/merge'
import {
  withNotificationProgress,
  type ProgressReporter
} from '../core/progress'
import {
  acquireSyncLock,
  getSyncHost,
  syncNotify,
  syncStateChanged,
  type SyncNotifyKind
} from '../core/sync-host'
import {
  DBIGNORE_NAME,
  DROPBOX_EXCLUDE_DIRS,
  isDbignored,
  parseDbignore,
  planDropboxSync,
  type DbignoreRule
} from './sync-core'

export const DROPBOX_AUTH_PROVIDER_ID = 'code-static-dropbox'
// account_info.readはアカウント名表示に使う（2026-12-19。
// コンソール側で必須スコープのため外せないことも実測済み）。
// files.metadata.writeは付けない（delete_v2の必須スコープは
// files.content.writeで、現在の実装では不要。2026-12-19実測）
const DROPBOX_SCOPES = [
  'account_info.read',
  'files.metadata.read',
  'files.content.read',
  'files.content.write'
]
const API = 'https://api.dropboxapi.com/2'
const CONTENT_API = 'https://content.dropboxapi.com/2'
const BASELINE_KEY = 'code-static.dropbox.baseline.v1'
const LOCAL_DIR = `${REAL_WORKSPACE_DIR}/dropbox`
const LOCAL_DIR_DISPLAY = `${WORKSPACE_DIR}/dropbox`
/** 単発アップロード上限は150MB。8MiB超はupload sessionで送る */
const SESSION_THRESHOLD = 8 * 1024 * 1024
const SESSION_CHUNK = 8 * 1024 * 1024
const DBIGNORE_HEADER = `# Dropbox同期の除外設定（.gitignore互換書式）
# Dropbox sync exclusions (.gitignore-compatible syntax)
# 初回連携時にDropboxルート直下のフォルダとファイルを全て
# 除外として書きました。同期したい項目は行を消してください。
# 後からDropbox側に増えたルート直下項目も、検出時にここへ
# 追記して除外します（通知あり）。
# .git / node_modules / __pycache__ は常時除外で外せません。
.git/
node_modules/
__pycache__/
`

interface TokenState {
  accessToken: string
  refreshToken: string
  expiresAt: number
  accountId: string
  /** users/get_current_accountの表示名。取得前・失敗時は未設定 */
  accountName?: string
}

interface RemoteFile {
  /** Dropbox上の絶対パス（/a/b.txt） */
  path: string
  rev: string
  contentHash: string
  size: number
  serverModified?: string
}

interface BaselineEntry {
  rev: string
  contentHash: string
  localHash: string
}

interface Baseline {
  accountId: string
  localRoot: string
  entries: Record<string, BaselineEntry>
}

class DropboxError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

let output: vscode.OutputChannel | null = null
let statusBar: vscode.StatusBarItem | null = null
let tokenState: TokenState | null = null
let sessionAccount: { id: string; label: string } | null = null
let vscodeApi: typeof vscode | null = null
let syncing = false
let conflictCount = 0
/** 直近の同期で競合した相対パス（スマホ版の競合一覧用） */
let lastConflicts: string[] = []
let autoTimer: ReturnType<typeof setInterval> | null = null
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null
let expiryNotified = false
let dbignoreRules: DbignoreRule[] = []
const sessionsEmitter =
  new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>()

function log(line: string): void {
  output?.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`)
  getSyncHost()?.log?.(line)
}

/** 通知。スマホ版ではsync-hostアダプタへ、IDE本体ではVSCode通知へ */
function notify(kind: SyncNotifyKind, message: string): void {
  syncNotify(kind, message, () => {
    if (kind === 'error') void vscode.window.showErrorMessage(message)
    else if (kind === 'warning') {
      void vscode.window.showWarningMessage(message)
    } else void vscode.window.showInformationMessage(message)
  })
}

function config(): vscode.WorkspaceConfiguration {
  const host = getSyncHost()
  if (host) {
    return {
      get: (key: string, defaultValue?: unknown) =>
        host.configValue('code-static.dropbox', key) ?? defaultValue
    } as vscode.WorkspaceConfiguration
  }
  return vscode.workspace.getConfiguration('code-static.dropbox')
}

// Dropboxアプリ「code-static」（Scoped access／Full Dropbox）の
// App key。クライアントIDであり秘密情報ではないため埋め込む
const DROPBOX_APP_KEY = '7lx9y7jgd9k7k73'

function appKey(): string {
  return DROPBOX_APP_KEY
}

function tokenValid(): boolean {
  return tokenState != null && Date.now() < tokenState.expiresAt
}

function hasSession(): boolean {
  return tokenState != null && tokenState.refreshToken !== ''
}

function updateStatus(): void {
  syncStateChanged()
  if (!statusBar) return
  if (syncing) {
    statusBar.text = t('dropbox.statusSyncing')
    statusBar.command = undefined
  } else if (conflictCount > 0) {
    statusBar.text = t('dropbox.statusConflict', { count: conflictCount })
    statusBar.command = 'code-static.dropbox.sync'
  } else if (hasSession()) {
    statusBar.text = t('dropbox.statusConnected')
    statusBar.command = 'code-static.dropbox.sync'
  } else {
    statusBar.text = t('dropbox.statusDisconnected')
    statusBar.command = 'code-static.dropbox.connect'
  }
  statusBar.tooltip =
    hasSession() && sessionAccount
      ? t('dropbox.statusTooltipConnected', { account: sessionAccount.label })
      : 'Dropbox'
  statusBar.show()
}

function currentAuthSession(): vscode.AuthenticationSession | null {
  if (!hasSession() || !tokenState) return null
  const account = sessionAccount ?? {
    id: tokenState.accountId || 'dropbox',
    label: tokenState.accountName || tokenState.accountId || 'Dropbox'
  }
  return {
    id: account.id,
    accessToken: tokenState.accessToken,
    account,
    scopes: DROPBOX_SCOPES
  }
}

function fireSessionsChanged(
  added: vscode.AuthenticationSession[],
  removed: vscode.AuthenticationSession[]
): void {
  if (added.length === 0 && removed.length === 0) return
  sessionsEmitter.fire({ added, removed, changed: [] })
}

function requestQuietSignIn(): void {
  if (!vscodeApi || hasSession()) return
  void Promise.resolve(
    vscodeApi.authentication.getSession(
      DROPBOX_AUTH_PROVIDER_ID,
      DROPBOX_SCOPES,
      { createIfNone: false }
    )
  ).catch(() => {})
}

// --- トークン保存（IndexedDB code-static-secrets） ---

const TOKEN_DB = 'code-static-secrets'
const TOKEN_STORE = 'kv'
const TOKEN_KEY = 'dropbox-tokens'

function openTokenDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TOKEN_DB, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(TOKEN_STORE)) {
        request.result.createObjectStore(TOKEN_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function persistToken(): Promise<void> {
  try {
    const db = await openTokenDb()
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TOKEN_STORE, 'readwrite')
      if (tokenState) tx.objectStore(TOKEN_STORE).put(tokenState, TOKEN_KEY)
      else tx.objectStore(TOKEN_STORE).delete(TOKEN_KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()
  } catch {
    log('トークンを保存できませんでした（再読み込みで再接続が必要になります）')
  }
}

async function restoreToken(): Promise<void> {
  try {
    const db = await openTokenDb()
    const stored = await new Promise<TokenState | undefined>(
      (resolve, reject) => {
        const tx = db.transaction(TOKEN_STORE, 'readonly')
        const request = tx.objectStore(TOKEN_STORE).get(TOKEN_KEY)
        request.onsuccess = () =>
          resolve(request.result as TokenState | undefined)
        request.onerror = () => reject(request.error)
      }
    )
    db.close()
    if (stored?.refreshToken) {
      tokenState = stored
      sessionAccount = {
        id: stored.accountId || 'dropbox',
        label: stored.accountName || stored.accountId || 'Dropbox'
      }
      updateStatus()
      // 表示名を裏で取り直す（失敗しても接続は維持し、
      // 保存済み表示名／account_idのまま表示する）
      void refreshAccountName()
      scheduleScmRefresh(true)
      refreshTimeline()
    }
  } catch {
    // 保存分が読めなければ未接続として扱う
  }
}

function clearToken(): void {
  const session = currentAuthSession()
  tokenState = null
  sessionAccount = null
  conflictCount = 0
  cachedRemote = null
  void persistToken()
  if (session) fireSessionsChanged([], [session])
  updateStatus()
}

// --- 認証専用ページとのやり取り ---

interface AuthPageResult {
  accessToken?: string
  refreshToken?: string
  expiresIn?: number
  scope?: string
  accountId?: string
  cancelled?: boolean
  error?: string
  // 認証ページからの通知種別。'closed'は結果未送信のまま閉じられた
  // 場合（キャンセル扱い）、'ready'は開いた直後の生存通知
  type?: string
}

function openAuthPage(): Promise<AuthPageResult> {
  const key = appKey()
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
  const channel = new BroadcastChannel(`code-static-dropbox-${nonce}`)
  const url = new URL('dropbox-auth.html', window.location.href)
  url.searchParams.set('appKey', key)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('lang', currentLocale())
  const popup = window.open(
    url.toString(),
    'code-static-dropbox-auth',
    'popup,width=560,height=680'
  )
  if (!popup) {
    channel.close()
    return Promise.reject(new Error(t('dropbox.popupBlocked')))
  }
  // popup.closedのポーリングでキャンセル判定してはいけない。
  // IDE本体はCOOP same-origin、認証ページはCOOPなしのため、開いた
  // 時点でbrowsing context groupが切り替わり、opener側の参照では
  // popup.closedが即座にtrueになる（2026-12-19実測。成功通知が
  // 届く前にキャンセル確定し、認証が常に失敗していた）。
  // Drive認証と同じく、認証ページのbeforeunload通知（type:'closed'）
  // とタイムアウトで判定する
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(t('dropbox.authFailed', { detail: 'timeout' })))
    }, 5 * 60 * 1000)
    const cleanup = () => {
      clearTimeout(timer)
      channel.close()
    }
    channel.onmessage = (event) => {
      const result = event.data as AuthPageResult
      if (result.type === 'ready') return
      cleanup()
      if (result.type === 'closed' || result.cancelled) {
        reject(new Error(t('dropbox.authCancelled')))
      } else if (result.error || !result.accessToken) {
        reject(
          new Error(
            t('dropbox.authFailed', { detail: result.error ?? 'unknown' })
          )
        )
      } else resolve(result)
    }
  })
}

// アカウント表示は表示名（users/get_current_accountの
// name.display_name、account_info.read）を優先し、取れない場合は
// account_idへフォールバックする。account_info.read無しで発行
// された既存トークンでは取得が失敗するが、接続自体は維持し
// account_id表示のままになる（表示名が要る場合は再接続する）
function syncSessionAccount(): void {
  const accountId = tokenState?.accountId ?? ''
  sessionAccount = {
    id: accountId || 'dropbox',
    label: tokenState?.accountName || accountId || 'Dropbox'
  }
  updateStatus()
}

async function refreshAccountName(): Promise<void> {
  if (!hasSession() || !tokenState) return
  try {
    const account = await rpc<{
      account_id?: string
      name?: { display_name?: string }
    }>('users/get_current_account', null)
    if (account.account_id) tokenState.accountId = account.account_id
    const displayName = account.name?.display_name?.trim()
    if (displayName) tokenState.accountName = displayName
    await persistToken()
  } catch {
    log('アカウント名を取得できませんでした（account_idで表示します）')
  }
  syncSessionAccount()
}

// --- Dropbox API ---

async function refreshAccessToken(): Promise<boolean> {
  if (!tokenState?.refreshToken) return false
  try {
    const response = await fetch('https://api.dropboxapi.com/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tokenState.refreshToken,
        client_id: appKey()
      })
    })
    const data = (await response.json().catch(() => ({}))) as {
      access_token?: string
      expires_in?: number
    }
    if (!response.ok || !data.access_token) return false
    tokenState.accessToken = data.access_token
    tokenState.expiresAt = Date.now() + (data.expires_in ?? 14400) * 1000
    await persistToken()
    return true
  } catch {
    return false
  }
}

async function ensureAccessToken(): Promise<string> {
  if (!tokenState) throw new DropboxError(t('dropbox.notConnected'), 401)
  if (!tokenValid()) {
    const refreshed = await refreshAccessToken()
    if (!refreshed) throw new DropboxError(t('dropbox.tokenExpired'), 401)
  }
  return tokenState.accessToken
}

async function apiFetch(
  url: string,
  init: RequestInit,
  retried = false
): Promise<Response> {
  const accessToken = await ensureAccessToken()
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${accessToken}`)
  const response = await fetch(url, { ...init, headers })
  if (response.status === 401 && !retried) {
    if (tokenState) tokenState.expiresAt = 0
    if (await refreshAccessToken()) return apiFetch(url, init, true)
  }
  if (response.status === 429) {
    // レート制限はRetry-Afterを尊重して一度だけ待って再試行する
    const wait = Math.min(
      30,
      Number(response.headers.get('Retry-After') ?? '1') || 1
    )
    log(`レート制限のため${wait}秒待機します`)
    await new Promise((resolve) => setTimeout(resolve, wait * 1000))
    if (!retried) return apiFetch(url, init, true)
  }
  return response
}

async function errorFromResponse(response: Response): Promise<DropboxError> {
  const text = await response.text().catch(() => '')
  let detail = text.slice(0, 300)
  try {
    const parsed = JSON.parse(text) as {
      error_summary?: string
      error?: { '.tag'?: string }
    }
    detail = parsed.error_summary ?? parsed.error?.['.tag'] ?? detail
  } catch {
    // 本文そのまま
  }
  return new DropboxError(
    `Dropbox API ${response.status}: ${detail}`,
    response.status
  )
}

async function rpc<T>(route: string, arg: unknown): Promise<T> {
  const response = await apiFetch(`${API}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: arg == null ? 'null' : JSON.stringify(arg)
  })
  if (!response.ok) throw await errorFromResponse(response)
  return (await response.json()) as T
}

interface ListEntry {
  '.tag': string
  name: string
  path_display?: string
  path_lower?: string
  rev?: string
  content_hash?: string
  size?: number
  server_modified?: string
}

interface RemoteTree {
  files: Map<string, RemoteFile>
  /** ルート直下フォルダ名（初回.dbignore生成用） */
  rootFolders: string[]
}

async function listRemoteTree(): Promise<RemoteTree> {
  const files = new Map<string, RemoteFile>()
  const rootFolders: string[] = []
  let page = await rpc<{
    entries: ListEntry[]
    cursor: string
    has_more: boolean
  }>('files/list_folder', {
    path: '',
    recursive: true,
    include_deleted: false,
    include_has_explicit_shared_members: false,
    limit: 2000
  })
  for (;;) {
    for (const entry of page.entries) {
      const path = entry.path_display ?? entry.path_lower ?? ''
      if (!path.startsWith('/')) continue
      const rel = path.slice(1)
      if (entry['.tag'] === 'folder') {
        if (!rel.includes('/')) rootFolders.push(entry.name)
        continue
      }
      if (entry['.tag'] !== 'file') continue
      files.set(rel, {
        path,
        rev: entry.rev ?? '',
        contentHash: entry.content_hash ?? '',
        size: entry.size ?? 0,
        serverModified: entry.server_modified
      })
    }
    if (!page.has_more) break
    page = await rpc('files/list_folder/continue', { cursor: page.cursor })
  }
  return { files, rootFolders: rootFolders.sort() }
}

function dropboxArgHeader(arg: unknown): string {
  // Dropbox-API-ArgはASCIIのみ。非ASCIIは\\uXXXXへ逃がす
  return JSON.stringify(arg).replace(/[\u007f-\uffff]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

async function downloadBytes(pathOrRev: string): Promise<Uint8Array> {
  const response = await apiFetch(`${CONTENT_API}/files/download`, {
    method: 'POST',
    headers: {
      'Dropbox-API-Arg': dropboxArgHeader({ path: pathOrRev })
    }
  })
  if (!response.ok) throw await errorFromResponse(response)
  return new Uint8Array(await response.arrayBuffer())
}

async function uploadBytes(
  rel: string,
  bytes: Uint8Array
): Promise<RemoteFile> {
  const commit = {
    path: `/${rel}`,
    mode: 'overwrite',
    autorename: false,
    mute: true,
    strict_conflict: false
  }
  let metadata: ListEntry
  if (bytes.byteLength <= SESSION_THRESHOLD) {
    const response = await apiFetch(`${CONTENT_API}/files/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': dropboxArgHeader(commit)
      },
      body: bytes as BodyInit
    })
    if (!response.ok) throw await errorFromResponse(response)
    metadata = (await response.json()) as ListEntry
  } else {
    // 大きいファイルはupload sessionで8MiBずつ送る
    const start = await apiFetch(
      `${CONTENT_API}/files/upload_session/start`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Dropbox-API-Arg': dropboxArgHeader({ close: false })
        },
        body: bytes.subarray(0, SESSION_CHUNK) as BodyInit
      }
    )
    if (!start.ok) throw await errorFromResponse(start)
    const { session_id: sessionId } = (await start.json()) as {
      session_id: string
    }
    let offset = SESSION_CHUNK
    while (offset < bytes.byteLength) {
      const chunk = bytes.subarray(offset, offset + SESSION_CHUNK)
      const isLast = offset + chunk.byteLength >= bytes.byteLength
      if (isLast) {
        const finish = await apiFetch(
          `${CONTENT_API}/files/upload_session/finish`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Dropbox-API-Arg': dropboxArgHeader({
                cursor: { session_id: sessionId, offset },
                commit
              })
            },
            body: chunk as BodyInit
          }
        )
        if (!finish.ok) throw await errorFromResponse(finish)
        metadata = (await finish.json()) as ListEntry
        offset += chunk.byteLength
        break
      }
      const append = await apiFetch(
        `${CONTENT_API}/files/upload_session/append_v2`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Dropbox-API-Arg': dropboxArgHeader({
              cursor: { session_id: sessionId, offset },
              close: false
            })
          },
          body: chunk as BodyInit
        }
      )
      if (!append.ok) throw await errorFromResponse(append)
      offset += chunk.byteLength
    }
    metadata ??= {} as ListEntry
  }
  return {
    path: metadata.path_display ?? `/${rel}`,
    rev: metadata.rev ?? '',
    contentHash: metadata.content_hash ?? '',
    size: metadata.size ?? bytes.byteLength,
    serverModified: metadata.server_modified
  }
}

async function deleteRemote(rel: string): Promise<void> {
  await rpc('files/delete_v2', { path: `/${rel}` })
}

interface Revision {
  rev: string
  serverModified?: string
  size?: number
}

async function listRevisions(rel: string): Promise<Revision[]> {
  const result = await rpc<{ entries: ListEntry[] }>('files/list_revisions', {
    path: `/${rel}`,
    mode: 'path',
    limit: 100
  })
  return result.entries.map((entry) => ({
    rev: entry.rev ?? '',
    serverModified: entry.server_modified,
    size: entry.size
  }))
}

// --- ローカル側 ---

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
}

interface LocalFile {
  hash: string
  size: number
}

async function ensureLocalDir(): Promise<void> {
  await zenfsPromises.mkdir(LOCAL_DIR, { recursive: true })
}

async function loadDbignore(): Promise<void> {
  try {
    const bytes = await zenfsPromises.readFile(`${LOCAL_DIR}/${DBIGNORE_NAME}`)
    dbignoreRules = parseDbignore(new TextDecoder().decode(bytes))
  } catch {
    dbignoreRules = []
  }
}

/** .dbignoreパターン用にglob特殊文字を逃がす（リテラル名として書く）。 */
function escapeIgnoreName(name: string): string {
  return name.replace(/([*?[\]\\])/g, '\\$1')
}

function rootItemPattern(name: string, isFolder: boolean): string {
  return `/${escapeIgnoreName(name)}${isFolder ? '/' : ''}`
}

// 既知のルート直下項目（初回生成分＋検出済み分）。利用者が
// .dbignoreから行を消して同期対象にした項目を、次回検出で
// 再追記しないための管理。アカウント単位で保持する。
const KNOWN_ROOT_KEY = 'code-static.dropbox.knownRootItems.v1'

function loadKnownRootItems(accountId: string): Set<string> | null {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(KNOWN_ROOT_KEY) ?? 'null'
    ) as { accountId?: string; items?: string[] } | null
    if (parsed && parsed.accountId === accountId && Array.isArray(parsed.items)) {
      return new Set(parsed.items)
    }
  } catch {
    // 壊れていれば初回扱い
  }
  return null
}

function saveKnownRootItems(accountId: string, items: Set<string>): void {
  try {
    localStorage.setItem(
      KNOWN_ROOT_KEY,
      JSON.stringify({ accountId, items: [...items].sort() })
    )
  } catch {
    log('既知ルート項目を保存できませんでした')
  }
}

function rootItemsOf(remote: RemoteTree): Map<string, boolean> {
  // 名前 -> フォルダか
  const items = new Map<string, boolean>()
  for (const folder of remote.rootFolders) items.set(folder, true)
  for (const rel of remote.files.keys()) {
    if (!rel.includes('/')) items.set(rel, false)
  }
  return items
}

/**
 * .dbignoreを用意する。
 * - ローカルに既にあればそれを使う
 * - Dropbox側に.dbignoreがあればダウンロードして使う（上書き生成しない）
 * - どちらも無ければ初回として、ルート直下のフォルダ全て＋
 *   ファイル全てを除外として書き込む（.dbignore自体は除く。
 *   常に同期対象のため）
 */
async function ensureDbignore(remote: RemoteTree): Promise<void> {
  await ensureLocalDir()
  const path = `${LOCAL_DIR}/${DBIGNORE_NAME}`
  const exists = await zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
  if (exists) {
    await loadDbignore()
    return
  }
  const remoteDbignore = remote.files.get(DBIGNORE_NAME)
  if (remoteDbignore) {
    const bytes = await downloadBytes(remoteDbignore.path)
    await writeBytes(path, bytes)
    await loadDbignore()
    log('Dropbox側の.dbignoreをダウンロードしました')
    return
  }
  const items = rootItemsOf(remote)
  items.delete(DBIGNORE_NAME)
  const lines = [...items.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, isFolder]) => rootItemPattern(name, isFolder))
  await writeBytes(
    path,
    new TextEncoder().encode(DBIGNORE_HEADER + lines.join('\n') + '\n')
  )
  await loadDbignore()
  if (tokenState) {
    saveKnownRootItems(tokenState.accountId, new Set(items.keys()))
  }
  log(
    `.dbignoreを作成しました（ルート直下${items.size}件を除外。行を消すと同期対象になります）`
  )
  notify('info', t('dropbox.dbignoreCreated'))
}

/**
 * 後から増えたルート直下項目を検出し、.dbignoreへ追記して除外する。
 * 「明示的に同期する」方針のため、黙って同期し始めない。
 * 既知項目（初回生成分・検出済み・利用者が行を消した分）は対象外。
 * ローカルで作った新規ファイルはDropbox側に無いため検出されず、
 * 通常どおりアップロードされる。
 */
async function excludeNewRootItems(remote: RemoteTree): Promise<void> {
  if (!tokenState) return
  const accountId = tokenState.accountId
  const known = loadKnownRootItems(accountId)
  const items = rootItemsOf(remote)
  items.delete(DBIGNORE_NAME)
  if (known == null) {
    // 既知管理が無い（.dbignoreをDropbox側から取得した場合等）は
    // 現在の項目を既知として記録するだけにし、追記しない
    saveKnownRootItems(accountId, new Set(items.keys()))
    return
  }
  const baseline = loadBaseline()
  const fresh = [...items.entries()].filter(([name]) => {
    if (known.has(name)) return false
    // 基準状態にある項目は同期済み（ローカル作成分等）なので対象外
    const prefix = `${name}/`
    if (
      Object.keys(baseline.entries).some(
        (rel) => rel === name || rel.startsWith(prefix)
      )
    ) {
      return false
    }
    return true
  })
  for (const name of items.keys()) known.add(name)
  saveKnownRootItems(accountId, known)
  if (fresh.length === 0) return
  await loadDbignore()
  const toAppend = fresh.filter(
    ([name, isFolder]) =>
      !isDbignored(isFolder ? `${name}/.probe` : name, dbignoreRules)
  )
  if (toAppend.length === 0) return
  const path = `${LOCAL_DIR}/${DBIGNORE_NAME}`
  const current = await zenfsPromises
    .readFile(path)
    .then((bytes) => new TextDecoder().decode(bytes))
    .catch(() => DBIGNORE_HEADER)
  const addition =
    toAppend
      .map(([name, isFolder]) => rootItemPattern(name, isFolder))
      .join('\n') + '\n'
  await writeBytes(
    path,
    new TextEncoder().encode(
      current.endsWith('\n') ? current + addition : `${current}\n${addition}`
    )
  )
  await loadDbignore()
  const names = toAppend.map(([name]) => name)
  log(`新規ルート項目を.dbignoreへ追記して除外: ${names.join(', ')}`)
  notify('info', 
    t('dropbox.newRootItemsExcluded', {
      paths: names.slice(0, 5).join(', ')
    })
  )
}

async function listLocalTree(): Promise<Map<string, LocalFile>> {
  await loadDbignore()
  const files = new Map<string, LocalFile>()
  await ensureLocalDir()
  // strict: 一覧失敗を「空」と誤認すると削除伝播事故になる
  for await (const entry of walkZenfs(LOCAL_DIR, DROPBOX_EXCLUDE_DIRS, {
    strict: true
  })) {
    if (!entry.file) continue
    if (isDbignored(entry.rel, dbignoreRules)) continue
    const bytes = new Uint8Array(await zenfsPromises.readFile(entry.path))
    files.set(entry.rel, {
      hash: await sha256Hex(bytes),
      size: bytes.byteLength
    })
  }
  return files
}

async function readLocal(rel: string): Promise<Uint8Array> {
  return new Uint8Array(await zenfsPromises.readFile(`${LOCAL_DIR}/${rel}`))
}

function loadBaseline(): Baseline {
  const accountId = tokenState?.accountId ?? ''
  try {
    const parsed = JSON.parse(
      localStorage.getItem(BASELINE_KEY) ?? 'null'
    ) as Baseline | null
    if (
      parsed &&
      parsed.accountId === accountId &&
      parsed.localRoot === LOCAL_DIR_DISPLAY &&
      parsed.entries
    ) {
      return parsed
    }
  } catch {
    // 壊れた基準状態は捨てて初回同期として扱う
  }
  return { accountId, localRoot: LOCAL_DIR_DISPLAY, entries: {} }
}

function saveBaseline(baseline: Baseline): void {
  try {
    localStorage.setItem(BASELINE_KEY, JSON.stringify(baseline))
  } catch {
    log('基準状態を保存できませんでした（次回同期で競合判定が厳しくなります）')
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
  return true
}

// --- 両側変更の自動マージ ---
// 基準内容は保持していないため、基準状態のrevと一致する
// Dropbox revisionを共通祖先として取得する（Driveと同じ方法）。

const autoMergeVerdicts = new Map<string, boolean>()

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

async function tryAutoMerge(
  rel: string,
  remoteFile: RemoteFile,
  baselineEntry: BaselineEntry | undefined,
  localHash: string,
  localBytes: Uint8Array,
  remoteBytes: Uint8Array
): Promise<Uint8Array | null> {
  const localText = decodeText(localBytes)
  const remoteText = decodeText(remoteBytes)
  if (localText == null || remoteText == null) return null
  let baseText = ''
  if (baselineEntry?.rev) {
    const baseBytes = await downloadBytes(`rev:${baselineEntry.rev}`).catch(
      () => null
    )
    if (!baseBytes) return null
    const decoded = decodeText(baseBytes)
    if (decoded == null) return null
    baseText = decoded
  }
  const merged = merge3(baseText, localText, remoteText)
  if (localHash) {
    autoMergeVerdicts.set(
      `${rel}|${localHash}|${remoteFile.rev}|${baselineEntry?.rev ?? ''}`,
      merged != null
    )
  }
  return merged == null ? null : new TextEncoder().encode(merged)
}

// --- 同期本体 ---

interface SyncResult {
  uploaded: number
  downloaded: number
  deleted: number
  merged: number
  conflicts: string[]
  remoteTree: RemoteTree
}

async function syncNow(
  mode: 'sync' | 'save' = 'sync',
  progress?: ProgressReporter
): Promise<SyncResult> {
  progress?.report({ message: t('dropbox.progressListing') })
  const remote = await listRemoteTree()
  await ensureDbignore(remote)
  await excludeNewRootItems(remote)
  const baseline = loadBaseline()
  const local = await listLocalTree()
  const result: SyncResult = {
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    merged: 0,
    conflicts: [],
    remoteTree: remote
  }
  const { actions, preserved } = planDropboxSync({
    local,
    remote: remote.files,
    baseline: baseline.entries,
    rules: dbignoreRules,
    mode
  })
  const nextEntries: Record<string, BaselineEntry> = {}
  for (const rel of preserved) {
    const entry = baseline.entries[rel]
    if (entry) nextEntries[rel] = entry
  }
  const adopt = async (
    rel: string,
    remoteFile: RemoteFile,
    localBytes: Uint8Array
  ) => {
    nextEntries[rel] = {
      rev: remoteFile.rev,
      contentHash: remoteFile.contentHash,
      localHash: await sha256Hex(localBytes)
    }
  }

  for (const [index, action] of actions.entries()) {
    const { rel, type } = action
    progress?.report({
      message: t('dropbox.progressFile', {
        done: index + 1,
        total: actions.length,
        name: rel
      }),
      increment: actions.length > 0 ? 100 / actions.length : undefined
    })
    const remoteFile = remote.files.get(rel)
    const base = baseline.entries[rel]
    switch (type) {
      case 'none': {
        if (base && local.has(rel) && remoteFile) nextEntries[rel] = base
        else if (base && mode === 'save') nextEntries[rel] = base
        break
      }
      case 'upload': {
        const bytes = await readLocal(rel)
        const uploaded = await uploadBytes(rel, bytes)
        remote.files.set(rel, uploaded)
        result.uploaded++
        log(`アップロード: ${rel}`)
        await adopt(rel, uploaded, bytes)
        break
      }
      case 'download': {
        if (!remoteFile) break
        const bytes = await downloadBytes(remoteFile.path)
        await writeBytes(`${LOCAL_DIR}/${rel}`, bytes)
        result.downloaded++
        log(`ダウンロード: ${rel}`)
        await adopt(rel, remoteFile, bytes)
        break
      }
      case 'deleteLocal': {
        await deletePath(`${LOCAL_DIR}/${rel}`)
        result.deleted++
        log(`ローカル削除（Dropbox側で削除済み）: ${rel}`)
        break
      }
      case 'deleteRemote': {
        await deleteRemote(rel)
        remote.files.delete(rel)
        result.deleted++
        log(`Dropbox側を削除（ローカルで削除済み）: ${rel}`)
        break
      }
      case 'bothChanged': {
        if (!remoteFile) break
        const [localBytes, remoteBytes] = await Promise.all([
          readLocal(rel),
          downloadBytes(remoteFile.path)
        ])
        if (bytesEqual(localBytes, remoteBytes)) {
          await adopt(rel, remoteFile, localBytes)
          break
        }
        const merged = await tryAutoMerge(
          rel,
          remoteFile,
          base,
          local.get(rel)?.hash ?? '',
          localBytes,
          remoteBytes
        ).catch(() => null)
        if (merged) {
          await writeBytes(`${LOCAL_DIR}/${rel}`, merged)
          const uploaded = await uploadBytes(rel, merged)
          remote.files.set(rel, uploaded)
          result.uploaded++
          result.merged++
          log(`自動マージ（両側変更、変更箇所が重ならない）: ${rel}`)
          await adopt(rel, uploaded, merged)
        } else {
          result.conflicts.push(rel)
          if (base) nextEntries[rel] = base
          log(`競合（両側で変更、上書きしません）: ${rel}`)
        }
        break
      }
      case 'conflict': {
        result.conflicts.push(rel)
        if (base) nextEntries[rel] = base
        log(`競合（削除と変更の衝突、上書きしません）: ${rel}`)
        break
      }
    }
  }
  saveBaseline({
    accountId: tokenState?.accountId ?? '',
    localRoot: LOCAL_DIR_DISPLAY,
    entries: nextEntries
  })
  return result
}

async function runSync(
  showDone: boolean,
  mode: 'sync' | 'save' = 'sync'
): Promise<void> {
  if (syncing) return
  if (!hasSession()) {
    if (showDone) {
      notify('warning', t('dropbox.notConnected'))
    }
    updateStatus()
    return
  }
  const releaseLock = acquireSyncLock('dropbox')
  if (!releaseLock) {
    if (showDone) notify('warning', t('mobile.syncBusyOtherPage'))
    return
  }
  syncing = true
  updateStatus()
  updateActionButton()
  let syncedTree: RemoteTree | null = null
  try {
    const result = showDone
      ? await withNotificationProgress(
          t(mode === 'save' ? 'dropbox.progressSave' : 'dropbox.progressSync'),
          (progress) => syncNow(mode, progress)
        )
      : await syncNow(mode)
    syncedTree = result.remoteTree
    conflictCount = result.conflicts.length
    lastConflicts = [...result.conflicts]
    expiryNotified = false
    if (result.merged > 0) {
      notify('info', 
        t('dropbox.autoMerged', { count: result.merged })
      )
    }
    if (result.conflicts.length > 0) {
      notify('warning', 
        t('dropbox.syncConflicts', {
          count: result.conflicts.length,
          paths: result.conflicts.slice(0, 5).join(', ')
        })
      )
    } else if (showDone) {
      notify('info', 
        t(mode === 'save' ? 'dropbox.saveDone' : 'dropbox.syncDone', {
          uploaded: result.uploaded,
          downloaded: result.downloaded,
          deleted: result.deleted
        })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`同期失敗: ${detail}`)
    if (e instanceof DropboxError && e.status === 401) {
      if (!expiryNotified) {
        expiryNotified = true
        notify('warning', t('dropbox.tokenExpired'))
      }
    } else {
      notify('error', 
        t('dropbox.syncFailed', { detail })
      )
    }
  } finally {
    releaseLock()
    syncing = false
    updateStatus()
    updateActionButton()
    cachedRemote = syncedTree
    scheduleScmRefresh(syncedTree == null)
    timelineEmitter.fire(undefined)
    refreshTimeline()
  }
}

function scheduleAutoSave(): void {
  if (!config().get<boolean>('autoSave', false)) return
  if (!hasSession()) return
  const seconds = Math.max(
    5,
    config().get<number>('autoSaveDebounceSeconds', 30)
  )
  if (autoSaveTimer) clearTimeout(autoSaveTimer)
  autoSaveTimer = setTimeout(() => {
    autoSaveTimer = null
    if (syncing) {
      scheduleAutoSave()
      return
    }
    void runSync(false, 'save')
  }, seconds * 1000)
}

function restartAutoTimer(): void {
  if (autoTimer) {
    clearInterval(autoTimer)
    autoTimer = null
  }
  const minutes = config().get<number>('syncIntervalMinutes', 0)
  if (minutes > 0) {
    autoTimer = setInterval(
      () => {
        if (hasSession()) void runSync(false)
      },
      minutes * 60 * 1000
    )
  }
}

// --- コマンド・認証プロバイダ ---

async function signIn(): Promise<vscode.AuthenticationSession> {
  return withNotificationProgress(t('dropbox.progressConnect'), async () => {
    const result = await openAuthPage()
    tokenState = {
      accessToken: result.accessToken ?? '',
      refreshToken: result.refreshToken ?? '',
      expiresAt: Date.now() + (result.expiresIn ?? 14400) * 1000,
      accountId: result.accountId ?? ''
    }
    await persistToken()
    syncSessionAccount()
    await refreshAccountName()
    // 初回連携: ルート直下全項目を除外した.dbignoreを用意する。
    // 既定は明示保存のため、接続直後に自動では同期しない
    const remote = await listRemoteTree()
    await ensureDbignore(remote)
    await excludeNewRootItems(remote)
    cachedRemote = remote
    log(`接続しました（${sessionAccount?.label ?? 'Dropbox'}）`)
    restartAutoTimer()
    updateStatus()
    await refreshScm(false)
    refreshTimeline()
    const session = currentAuthSession()
    if (!session) throw new Error(t('dropbox.tokenExpired'))
    fireSessionsChanged([session], [])
    return session
  })
}

async function connectCommand(): Promise<void> {
  try {
    if (hasSession()) {
      await withNotificationProgress(t('dropbox.progressConnect'), async () => {
        await ensureAccessToken()
        await refreshAccountName()
        const remote = await listRemoteTree()
        await ensureDbignore(remote)
        await excludeNewRootItems(remote)
        cachedRemote = remote
        await refreshScm(false)
        refreshTimeline()
      })
    } else if (vscodeApi) {
      await vscodeApi.authentication.getSession(
        DROPBOX_AUTH_PROVIDER_ID,
        DROPBOX_SCOPES,
        { createIfNone: true }
      )
    } else {
      await signIn()
    }
    notify('info', 
      t('dropbox.connected', {
        account: sessionAccount?.label ?? 'Dropbox'
      })
    )
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`接続失敗: ${detail}`)
    notify('error', detail)
    updateStatus()
  }
}

async function signOut(): Promise<void> {
  await withNotificationProgress(t('dropbox.progressDisconnect'), async () => {
    const accessToken = tokenState?.accessToken
    clearToken()
    if (accessToken) {
      // トークン失効はベストエフォート
      await fetch(`${API}/auth/token/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000)
      }).catch(() => {})
    }
    void refreshScm(false)
    refreshTimeline()
    restartAutoTimer()
    updateStatus()
    requestQuietSignIn()
    log('接続を解除しました')
  })
}

async function disconnectCommand(): Promise<void> {
  await signOut()
  notify('info', t('dropbox.disconnected'))
}

const dropboxAuthProvider: vscode.AuthenticationProvider = {
  onDidChangeSessions: sessionsEmitter.event,
  getSessions: async (scopes) => {
    const session = currentAuthSession()
    if (!session) return []
    if (
      scopes &&
      scopes.length > 0 &&
      !scopes.every((scope) => DROPBOX_SCOPES.includes(scope))
    ) {
      return []
    }
    return [session]
  },
  createSession: async () => signIn(),
  removeSession: async (sessionId) => {
    const session = currentAuthSession()
    if (session && session.id !== sessionId) return
    await signOut()
  }
}

async function openFolderCommand(): Promise<void> {
  await vscode.env.openExternal(vscode.Uri.parse('https://www.dropbox.com/home'))
}

// --- 変更履歴 ---

interface HistoryTarget {
  rel: string
  revision: Revision
}

const revisionTargets = new Map<string, HistoryTarget>()

async function historyCommand(presetRel?: string): Promise<void> {
  if (!hasSession()) {
    notify('warning', t('dropbox.notConnected'))
    return
  }
  try {
    let rel = presetRel
    if (!rel) {
      const remote = cachedRemote ?? (await listRemoteTree())
      cachedRemote = remote
      const picked = await vscode.window.showQuickPick(
        [...remote.files.keys()].sort(),
        { placeHolder: t('dropbox.historyPickFile') }
      )
      if (!picked) return
      rel = picked
    }
    const revisions = await withNotificationProgress(
      t('dropbox.progressHistory'),
      () => listRevisions(rel as string)
    )
    if (revisions.length === 0) {
      notify('info', t('dropbox.historyNone'))
      return
    }
    const items = revisions.map((revision, index) => ({
      label: revision.serverModified
        ? new Date(revision.serverModified).toLocaleString()
        : revision.rev,
      description: [
        index === 0 ? t('dropbox.historyLatest') : '',
        revision.size != null ? `${revision.size} B` : ''
      ]
        .filter(Boolean)
        .join(' / '),
      revision
    }))
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: t('dropbox.historyPickRevision', { name: rel })
    })
    if (!picked) return
    const action = await vscode.window.showQuickPick(
      [
        t('dropbox.historyActionRestore'),
        t('dropbox.historyActionCopy')
      ],
      { placeHolder: picked.label }
    )
    if (!action) return
    await restoreRevisionTarget(
      { rel, revision: picked.revision },
      action === t('dropbox.historyActionCopy')
    )
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    notify('error', 
      t('dropbox.historyFailed', { detail })
    )
  }
}

async function restoreRevisionTarget(
  target: HistoryTarget,
  asCopy: boolean
): Promise<void> {
  const { rel, revision } = target
  const time = revision.serverModified
    ? new Date(revision.serverModified).toLocaleString()
    : revision.rev
  const baseName = rel.split('/').pop() ?? rel
  if (!asCopy) {
    const choice = await vscode.window.showWarningMessage(
      t('dropbox.historyConfirmRestore', { name: baseName, time }),
      t('dropbox.overwrite'),
      t('dropbox.skip')
    )
    if (choice !== t('dropbox.overwrite')) return
  }
  const bytes = await withNotificationProgress(
    t('dropbox.progressHistoryDownload', { name: baseName }),
    () => downloadBytes(`rev:${revision.rev}`)
  )
  if (!asCopy) {
    await writeBytes(`${LOCAL_DIR}/${rel}`, bytes)
    notify('info', 
      t('dropbox.historyRestored', { name: baseName, time })
    )
  } else {
    const stamp = (revision.serverModified ?? '')
      .replace(/[^0-9]/g, '')
      .slice(0, 14)
    const dir = rel.includes('/') ? `${rel.slice(0, rel.lastIndexOf('/'))}/` : ''
    const dot = baseName.lastIndexOf('.')
    const copyName =
      dot > 0
        ? `${baseName.slice(0, dot)}.rev-${stamp}${baseName.slice(dot)}`
        : `${baseName}.rev-${stamp}`
    await writeBytes(`${LOCAL_DIR}/${dir}${copyName}`, bytes)
    notify('info', 
      t('dropbox.historyCopied', { name: copyName })
    )
  }
  scheduleScmRefresh(false)
  refreshTimeline()
}

// --- SCM・ガター・競合 ---

const CONTENT_SCHEME = 'code-static-dropbox'

type ScmKind =
  | 'conflict'
  | 'autoMergeable'
  | 'localModified'
  | 'localDeleted'
  | 'remoteModified'
  | 'remoteDeleted'
  | 'newLocal'
  | 'newRemote'

interface DropboxResourceState extends vscode.SourceControlResourceState {
  rel: string
  kind: ScmKind
}

let dropboxScm: vscode.SourceControl | null = null
let scmGroups: Record<
  'conflicts' | 'local' | 'remote' | 'unsynced',
  vscode.SourceControlResourceGroup
> | null = null
let cachedRemote: RemoteTree | null = null
let scmRefreshTimer: ReturnType<typeof setTimeout> | null = null
let scmRefreshRunning = false
let scmRefreshPending: boolean | null = null
let scmRefreshWaiters: Array<() => void> = []
let scmCounts = { conflicts: 0, local: 0, remote: 0, unsynced: 0 }
const timelineEmitter = new vscode.EventEmitter<
  vscode.Uri | vscode.Uri[] | undefined
>()
const localSnapshots = new Map<string, string>()

function contentUri(rel: string, rev?: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${rel}`,
    query: rev ? new URLSearchParams({ rev }).toString() : ''
  })
}

function kindLabel(kind: ScmKind): string {
  switch (kind) {
    case 'conflict':
      return t('dropbox.scmConflict')
    case 'autoMergeable':
      return t('dropbox.scmAutoMergeable')
    case 'localModified':
      return t('dropbox.scmLocalModified')
    case 'localDeleted':
      return t('dropbox.scmLocalDeleted')
    case 'remoteModified':
      return t('dropbox.scmRemoteModified')
    case 'remoteDeleted':
      return t('dropbox.scmRemoteDeleted')
    case 'newLocal':
      return t('dropbox.scmNewLocal')
    case 'newRemote':
      return t('dropbox.scmNewRemote')
  }
}

function makeResource(rel: string, kind: ScmKind): DropboxResourceState {
  return {
    rel,
    kind,
    resourceUri: vscode.Uri.file(`${LOCAL_DIR}/${rel}`),
    decorations: {
      tooltip: kindLabel(kind),
      strikeThrough: kind === 'localDeleted' || kind === 'remoteDeleted'
    },
    command:
      kind === 'conflict'
        ? {
            command: 'code-static.dropbox.openMerge',
            title: t('cmd.dropboxOpenMerge'),
            arguments: [rel]
          }
        : {
            command: 'code-static.dropbox.openDiff',
            title: t('dropbox.scmDiffTitle', { file: rel }),
            arguments: [rel]
          }
  }
}

function updateActionButton(): void {
  if (!dropboxScm) return
  const saveCommand: vscode.Command = {
    command: 'code-static.dropbox.save',
    title: t('dropbox.actionUpload')
  }
  const syncCommand: vscode.Command = {
    command: 'code-static.dropbox.sync',
    title: t('dropbox.actionSync')
  }
  const refreshCommand: vscode.Command = {
    command: 'code-static.dropbox.refreshScm',
    title: t('cmd.dropboxRefreshScm')
  }
  if (syncing) {
    dropboxScm.actionButton = {
      command: {
        ...syncCommand,
        title: `$(sync~spin) ${t('dropbox.actionSyncing')}`
      },
      enabled: false
    }
    return
  }
  if (!hasSession()) {
    dropboxScm.actionButton = {
      command: {
        command: 'code-static.dropbox.connect',
        title: `$(cloud) ${t('dropbox.actionConnect')}`
      },
      enabled: true
    }
    return
  }
  const pendingCount = scmCounts.local + scmCounts.unsynced + scmCounts.remote
  dropboxScm.actionButton = {
    command: {
      ...syncCommand,
      title:
        scmCounts.conflicts > 0
          ? `$(sync) ${t('dropbox.actionSyncConflict', { count: scmCounts.conflicts })}`
          : pendingCount > 0
            ? `$(sync) ${t('dropbox.actionSyncCount', { count: pendingCount })}`
            : `$(sync) ${t('dropbox.actionSync')}`
    },
    secondaryCommands: [[saveCommand], [refreshCommand]],
    enabled: true
  }
}

async function refreshScm(fetchRemote: boolean): Promise<void> {
  if (syncing || scmRefreshRunning) {
    scmRefreshPending = (scmRefreshPending ?? false) || fetchRemote
    return new Promise<void>((resolve) => {
      scmRefreshWaiters.push(resolve)
    })
  }
  const pending = scmRefreshPending
  scmRefreshPending = null
  scmRefreshRunning = true
  try {
    await refreshScmInner(fetchRemote || pending === true)
  } finally {
    scmRefreshRunning = false
    if (scmRefreshPending != null && !syncing) {
      const next = scmRefreshPending
      scmRefreshPending = null
      void refreshScm(next)
    } else if (!syncing) {
      const waiters = scmRefreshWaiters
      scmRefreshWaiters = []
      for (const resolve of waiters) resolve()
    }
  }
}

async function refreshScmInner(fetchRemote: boolean): Promise<void> {
  if (!dropboxScm || !scmGroups) return
  if (!hasSession()) {
    for (const group of Object.values(scmGroups)) group.resourceStates = []
    dropboxScm.count = 0
    dropboxScm.statusBarCommands = [
      {
        command: 'code-static.dropbox.connect',
        title: t('dropbox.statusDisconnected')
      }
    ]
    scmCounts = { conflicts: 0, local: 0, remote: 0, unsynced: 0 }
    updateActionButton()
    return
  }
  try {
    if (fetchRemote || !cachedRemote) {
      cachedRemote = await listRemoteTree()
      await ensureDbignore(cachedRemote)
      await excludeNewRootItems(cachedRemote)
    }
    const remote = cachedRemote
    const baseline = loadBaseline()
    const local = await listLocalTree()
    const { actions } = planDropboxSync({
      local,
      remote: remote.files,
      baseline: baseline.entries,
      rules: dbignoreRules,
      mode: 'sync'
    })
    // 両側変更は自動マージ可能なら競合ではなくローカル側に出す
    const mergeable = new Map<string, boolean>()
    await Promise.all(
      actions
        .filter((action) => action.type === 'bothChanged')
        .map(async ({ rel }) => {
          const remoteFile = remote.files.get(rel)
          if (!remoteFile) return
          const localHash = local.get(rel)?.hash ?? ''
          const key = `${rel}|${localHash}|${remoteFile.rev}|${baseline.entries[rel]?.rev ?? ''}`
          const cached = autoMergeVerdicts.get(key)
          if (cached != null) {
            mergeable.set(rel, cached)
            return
          }
          const [localBytes, remoteBytes] = await Promise.all([
            readLocal(rel),
            downloadBytes(remoteFile.path)
          ]).catch(() => [null, null] as const)
          if (!localBytes || !remoteBytes) return
          if (bytesEqual(localBytes, remoteBytes)) {
            mergeable.set(rel, true)
            autoMergeVerdicts.set(key, true)
            return
          }
          const merged = await tryAutoMerge(
            rel,
            remoteFile,
            baseline.entries[rel],
            localHash,
            localBytes,
            remoteBytes
          ).catch(() => null)
          mergeable.set(rel, merged != null)
        })
    )
    const groups: Record<string, DropboxResourceState[]> = {
      conflicts: [],
      local: [],
      remote: [],
      unsynced: []
    }
    for (const { rel, type } of actions) {
      const base = baseline.entries[rel]
      let kind: ScmKind | null = null
      let group = ''
      switch (type) {
        case 'bothChanged':
          if (mergeable.get(rel)) {
            kind = 'autoMergeable'
            group = 'local'
          } else {
            kind = 'conflict'
            group = 'conflicts'
          }
          break
        case 'upload':
          kind = base ? 'localModified' : 'newLocal'
          group = base ? 'local' : 'unsynced'
          break
        case 'download':
          kind = base ? 'remoteModified' : 'newRemote'
          group = base ? 'remote' : 'unsynced'
          break
        case 'deleteLocal':
          kind = 'remoteDeleted'
          group = 'remote'
          break
        case 'deleteRemote':
          kind = 'localDeleted'
          group = 'local'
          break
        case 'conflict':
          kind = 'conflict'
          group = 'conflicts'
          break
        case 'none':
          break
      }
      if (kind) groups[group].push(makeResource(rel, kind))
    }
    scmGroups.conflicts.resourceStates = groups.conflicts
    scmGroups.local.resourceStates = groups.local
    scmGroups.remote.resourceStates = groups.remote
    scmGroups.unsynced.resourceStates = groups.unsynced
    dropboxScm.count =
      groups.conflicts.length +
      groups.local.length +
      groups.remote.length +
      groups.unsynced.length
    scmCounts = {
      conflicts: groups.conflicts.length,
      local: groups.local.length,
      remote: groups.remote.length,
      unsynced: groups.unsynced.length
    }
    conflictCount = groups.conflicts.length
    updateStatus()
    updateActionButton()
    dropboxScm.statusBarCommands = [
      {
        command: 'code-static.dropbox.sync',
        title: t('dropbox.statusConnected'),
        tooltip: sessionAccount?.label ?? 'Dropbox'
      }
    ]
  } catch (e) {
    log(`SCM状態更新失敗: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function scheduleScmRefresh(fetchRemote: boolean): void {
  if (scmRefreshTimer) clearTimeout(scmRefreshTimer)
  scmRefreshTimer = setTimeout(() => {
    scmRefreshTimer = null
    void refreshScm(fetchRemote)
  }, 400)
}

function relFromUri(uri: vscode.Uri): string | null {
  if (uri.scheme !== 'file') return null
  for (const root of [LOCAL_DIR, LOCAL_DIR_DISPLAY]) {
    if (uri.path.startsWith(`${root}/`)) return uri.path.slice(root.length + 1)
  }
  return null
}

async function resolveConflict(
  rel: string,
  choice: 'local' | 'remote'
): Promise<void> {
  if (!hasSession()) return
  await withNotificationProgress(
    t('dropbox.progressResolve', { name: rel }),
    async () => {
      if (!cachedRemote) cachedRemote = await listRemoteTree()
      const remoteFile = cachedRemote.files.get(rel)
      const baseline = loadBaseline()
      if (!remoteFile) {
        notify('warning', 
          t('dropbox.mergeNotConflict', { name: rel })
        )
        return
      }
      if (choice === 'remote') {
        const bytes = await downloadBytes(remoteFile.path)
        await writeBytes(`${LOCAL_DIR}/${rel}`, bytes)
        baseline.entries[rel] = {
          rev: remoteFile.rev,
          contentHash: remoteFile.contentHash,
          localHash: await sha256Hex(bytes)
        }
        saveBaseline(baseline)
        notify('info', 
          t('dropbox.mergeResolvedRemote', { name: rel })
        )
      } else {
        baseline.entries[rel] = {
          rev: remoteFile.rev,
          contentHash: remoteFile.contentHash,
          localHash: ''
        }
        saveBaseline(baseline)
        notify('info', 
          t('dropbox.mergeResolvedLocal', { name: rel })
        )
      }
      log(`競合解消（${choice}採用）: ${rel}`)
  lastConflicts = lastConflicts.filter((c) => c !== rel)
  conflictCount = lastConflicts.length
  updateStatus()
      scheduleScmRefresh(false)
    }
  )
}

async function openDiffCommand(rel: string): Promise<void> {
  const localUri = vscode.Uri.file(`${LOCAL_DIR}/${rel}`)
  const remoteFile = cachedRemote?.files.get(rel)
  if (!remoteFile || !hasSession()) {
    await vscode.window.showTextDocument(localUri)
    return
  }
  const exists = await zenfsPromises
    .stat(`${LOCAL_DIR}/${rel}`)
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    await vscode.window.showTextDocument(contentUri(rel))
    return
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    contentUri(rel),
    localUri,
    t('dropbox.scmDiffTitle', { file: rel.split('/').pop() ?? rel })
  )
}

async function openMergeCommand(rel: string): Promise<void> {
  if (!rel || !hasSession()) return
  const prepared = await withNotificationProgress(
    t('dropbox.progressMerge'),
    async () => {
      if (!cachedRemote) cachedRemote = await listRemoteTree()
      const remoteFile = cachedRemote.files.get(rel)
      const baseline = loadBaseline()
      const baseRev = baseline.entries[rel]?.rev
      if (!remoteFile || !baseRev) return null
      let localText: string
      try {
        localText = new TextDecoder('utf-8', { fatal: true }).decode(
          await readLocal(rel)
        )
      } catch {
        return null
      }
      return { remoteFile, baseRev, localText }
    }
  )
  if (!prepared) {
    await openDiffCommand(rel)
    const choice = await vscode.window.showInformationMessage(
      t('dropbox.mergePrompt', { name: rel }),
      t('dropbox.mergeKeepLocal'),
      t('dropbox.mergeKeepRemote')
    )
    if (choice === t('dropbox.mergeKeepLocal')) {
      await resolveConflict(rel, 'local')
    } else if (choice === t('dropbox.mergeKeepRemote')) {
      await resolveConflict(rel, 'remote')
    }
    return
  }
  const { baseRev, localText } = prepared
  const snapshotId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  localSnapshots.set(snapshotId, localText)
  const localSnapshotUri = vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${rel}`,
    query: new URLSearchParams({ snapshotId }).toString()
  })
  const name = rel.split('/').pop() ?? rel
  await vscode.commands.executeCommand('_open.mergeEditor', {
    base: contentUri(rel, baseRev).toString(),
    input1: {
      uri: localSnapshotUri.toString(),
      title: t('dropbox.mergeInputLocal', { name })
    },
    input2: {
      uri: contentUri(rel).toString(),
      title: t('dropbox.mergeInputRemote', { name })
    },
    output: vscode.Uri.file(`${LOCAL_DIR}/${rel}`).toString()
  })
  log(`マージエディタを開きました: ${rel}`)
  const choice = await vscode.window.showInformationMessage(
    t('dropbox.mergeEditorPrompt', { name: rel }),
    t('dropbox.mergeEditorDone'),
    t('dropbox.mergeKeepRemote')
  )
  if (choice === t('dropbox.mergeEditorDone')) {
    await resolveConflict(rel, 'local')
  } else if (choice === t('dropbox.mergeKeepRemote')) {
    await resolveConflict(rel, 'remote')
  }
}

// --- Timelineビュー（自前ツリー、Driveと同じ理由） ---

class DropboxTimelineItem extends vscode.TreeItem {
  constructor(label: string) {
    super(label, vscode.TreeItemCollapsibleState.None)
  }
}

const timelineTreeEmitter = new vscode.EventEmitter<
  DropboxTimelineItem | undefined
>()

function refreshTimeline(): void {
  timelineTreeEmitter.fire(undefined)
}

const timelineTreeProvider: vscode.TreeDataProvider<DropboxTimelineItem> = {
  onDidChangeTreeData: timelineTreeEmitter.event,
  getTreeItem: (item) => item,
  getChildren: async () => {
    const messageItem = (label: string) => {
      const item = new DropboxTimelineItem(label)
      item.iconPath = new vscode.ThemeIcon('cloud')
      return [item]
    }
    if (!hasSession()) return messageItem(t('dropbox.timelineNotConnected'))
    const uri = vscode.window.activeTextEditor?.document.uri
    const rel = uri ? relFromUri(uri) : null
    if (!rel) return messageItem(t('dropbox.timelineNoFile'))
    try {
      if (!cachedRemote) cachedRemote = await listRemoteTree()
      if (!cachedRemote.files.has(rel)) {
        return messageItem(t('dropbox.timelineNotSynced'))
      }
      const revisions = await listRevisions(rel)
      if (revisions.length === 0) return messageItem(t('dropbox.historyNone'))
      return revisions.map((revision, index) => {
        const time = revision.serverModified
          ? new Date(revision.serverModified)
          : new Date(0)
        const item = new DropboxTimelineItem(time.toLocaleString())
        item.id = `${rel}|${revision.rev}`
        item.description = [
          index === 0 ? t('dropbox.historyLatest') : '',
          revision.size != null ? `${revision.size} B` : ''
        ]
          .filter(Boolean)
          .join(' / ')
        item.iconPath = new vscode.ThemeIcon('cloud')
        item.contextValue = 'dropboxRevision'
        item.command = {
          command: 'code-static.dropbox.openRevisionDiff',
          title: t('dropbox.scmRevisionDiffTitle', {
            file: rel,
            time: time.toLocaleString()
          }),
          arguments: [item.id]
        }
        revisionTargets.set(item.id, { rel, revision })
        return item
      })
    } catch (e) {
      log(`Timeline取得失敗: ${e instanceof Error ? e.message : String(e)}`)
      return messageItem(t('dropbox.timelineFailed'))
    }
  }
}

export function registerDropbox(api: typeof vscode): vscode.Disposable[] {
  vscodeApi = api
  output = api.window.createOutputChannel('code-static Dropbox')
  statusBar = api.window.createStatusBarItem(api.StatusBarAlignment.Left, 89)
  statusBar.tooltip = 'Dropbox'
  updateStatus()
  restartAutoTimer()

  dropboxScm = api.scm.createSourceControl(
    'dropbox',
    'Dropbox',
    api.Uri.file(LOCAL_DIR)
  )
  dropboxScm.inputBox.visible = false
  updateActionButton()
  // エディタ左ガターの変更行マーカー（gitと同じquickDiff）
  dropboxScm.quickDiffProvider = {
    provideOriginalResource: (uri) => {
      const rel = relFromUri(uri)
      if (!rel || !hasSession() || !cachedRemote) return undefined
      if (isDbignored(rel, dbignoreRules)) return undefined
      if (cachedRemote.files.has(rel)) return contentUri(rel)
      return contentUri(rel, '')
    }
  }
  scmGroups = {
    conflicts: dropboxScm.createResourceGroup(
      'dropbox-conflicts',
      t('dropbox.scmConflicts')
    ),
    local: dropboxScm.createResourceGroup(
      'dropbox-local',
      t('dropbox.scmLocal')
    ),
    remote: dropboxScm.createResourceGroup(
      'dropbox-remote',
      t('dropbox.scmRemote')
    ),
    unsynced: dropboxScm.createResourceGroup(
      'dropbox-unsynced',
      t('dropbox.scmUnsynced')
    )
  }
  for (const group of Object.values(scmGroups)) group.hideWhenEmpty = true
  void refreshScm(false)

  const disposables: vscode.Disposable[] = [
    output,
    statusBar,
    dropboxScm,
    api.authentication.registerAuthenticationProvider(
      DROPBOX_AUTH_PROVIDER_ID,
      t('dropbox.accountProviderLabel'),
      dropboxAuthProvider,
      { supportsMultipleAccounts: false }
    ),
    api.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, {
      provideTextDocumentContent: async (uri) => {
        const params = new URLSearchParams(uri.query)
        const snapshotId = params.get('snapshotId')
        if (snapshotId) return localSnapshots.get(snapshotId) ?? ''
        const rel = uri.path.slice(1)
        const rev = params.get('rev')
        // rev空は「Dropboxに無いファイル」の空基準（quickDiff用）
        if (rev === '') return ''
        const bytes = rev
          ? await downloadBytes(`rev:${rev}`)
          : await downloadBytes(`/${rel}`)
        return new TextDecoder().decode(bytes)
      }
    }),
    api.workspace.registerTimelineProvider(
      'code-static.dropbox',
      'Dropbox',
      'file',
      {
        onDidChangeTimeline: timelineEmitter.event,
        provideTimeline: async (uri) => {
          const rel = relFromUri(uri)
          if (!rel || !hasSession()) return { items: [] }
          if (!cachedRemote) cachedRemote = await listRemoteTree()
          if (!cachedRemote.files.has(rel)) return { items: [] }
          const revisions = await listRevisions(rel)
          const items = revisions.map((revision, index) => {
            const time = revision.serverModified
              ? new Date(revision.serverModified)
              : new Date(0)
            const item = new api.TimelineItem(
              time.toLocaleString(),
              time.getTime()
            )
            item.id = `${rel}|${revision.rev}`
            item.description = [
              index === 0 ? t('dropbox.historyLatest') : '',
              revision.size != null ? `${revision.size} B` : ''
            ]
              .filter(Boolean)
              .join(' / ')
            item.iconPath = new api.ThemeIcon('cloud')
            item.contextValue = 'dropboxRevision'
            item.command = {
              command: 'code-static.dropbox.openRevisionDiff',
              title: t('dropbox.scmRevisionDiffTitle', {
                file: rel,
                time: time.toLocaleString()
              }),
              arguments: [item.id]
            }
            revisionTargets.set(item.id, { rel, revision })
            return item
          })
          return { items }
        }
      }
    ),
    onVfsChange((path) => {
      if (
        path.startsWith(`${LOCAL_DIR}/`) ||
        path.startsWith(`${LOCAL_DIR_DISPLAY}/`)
      ) {
        scheduleScmRefresh(false)
        scheduleAutoSave()
      }
    }),
    api.commands.registerCommand('code-static.dropbox.connect', () =>
      connectCommand()
    ),
    api.commands.registerCommand('code-static.dropbox.disconnect', () =>
      disconnectCommand()
    ),
    api.commands.registerCommand('code-static.dropbox.signIn', () =>
      connectCommand()
    ),
    api.commands.registerCommand('code-static.dropbox.sync', () =>
      runSync(true)
    ),
    api.commands.registerCommand('code-static.dropbox.save', () =>
      runSync(true, 'save')
    ),
    api.commands.registerCommand('code-static.dropbox.openFolder', () =>
      openFolderCommand()
    ),
    api.commands.registerCommand('code-static.dropbox.history', () =>
      historyCommand()
    ),
    api.commands.registerCommand('code-static.dropbox.refreshScm', () =>
      withNotificationProgress(t('dropbox.progressRefresh'), () =>
        refreshScm(true)
      )
    ),
    api.window.registerTreeDataProvider(
      'code-static.dropboxTimeline',
      timelineTreeProvider
    ),
    api.window.onDidChangeActiveTextEditor(() => refreshTimeline()),
    api.commands.registerCommand('code-static.dropbox.refreshTimeline', () => {
      cachedRemote = null
      refreshTimeline()
    }),
    api.commands.registerCommand(
      'code-static.dropbox.openDiff',
      (rel: string) => openDiffCommand(rel)
    ),
    api.commands.registerCommand(
      'code-static.dropbox.openMerge',
      (arg?: DropboxResourceState | string) =>
        openMergeCommand(typeof arg === 'string' ? arg : (arg?.rel ?? ''))
    ),
    api.commands.registerCommand(
      'code-static.dropbox.resolveConflictLocal',
      (arg?: DropboxResourceState | string) =>
        resolveConflict(
          typeof arg === 'string' ? arg : (arg?.rel ?? ''),
          'local'
        )
    ),
    api.commands.registerCommand(
      'code-static.dropbox.resolveConflictRemote',
      (arg?: DropboxResourceState | string) =>
        resolveConflict(
          typeof arg === 'string' ? arg : (arg?.rel ?? ''),
          'remote'
        )
    ),
    api.commands.registerCommand(
      'code-static.dropbox.historyForFile',
      (arg?: DropboxResourceState | vscode.Uri) => {
        const rel =
          arg instanceof api.Uri
            ? relFromUri(arg)
            : (arg?.rel ??
              relFromUri(
                api.window.activeTextEditor?.document.uri as vscode.Uri
              ))
        return historyCommand(rel ?? undefined)
      }
    ),
    api.commands.registerCommand(
      'code-static.dropbox.openRevisionDiff',
      async (itemId: string) => {
        const target = revisionTargets.get(itemId)
        if (!target) return
        const time = target.revision.serverModified
          ? new Date(target.revision.serverModified).toLocaleString()
          : target.revision.rev
        await api.commands.executeCommand(
          'vscode.diff',
          contentUri(target.rel, target.revision.rev),
          api.Uri.file(`${LOCAL_DIR}/${target.rel}`),
          t('dropbox.scmRevisionDiffTitle', {
            file: target.rel.split('/').pop() ?? target.rel,
            time
          })
        )
      }
    ),
    api.commands.registerCommand(
      'code-static.dropbox.restoreRevision',
      async (item: unknown) => {
        const id = (item as { id?: string } | undefined)?.id
        const target = id ? revisionTargets.get(id) : undefined
        if (target) await restoreRevisionTarget(target, false)
      }
    ),
    api.commands.registerCommand(
      'code-static.dropbox.copyRevision',
      async (item: unknown) => {
        const id = (item as { id?: string } | undefined)?.id
        const target = id ? revisionTargets.get(id) : undefined
        if (target) await restoreRevisionTarget(target, true)
      }
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.dropbox')) {
        restartAutoTimer()
        scheduleScmRefresh(true)
      }
    }),
    {
      dispose: () => {
        if (autoTimer) clearInterval(autoTimer)
        autoTimer = null
        if (autoSaveTimer) clearTimeout(autoSaveTimer)
        autoSaveTimer = null
        if (scmRefreshTimer) clearTimeout(scmRefreshTimer)
        scmRefreshTimer = null
        dropboxScm = null
        scmGroups = null
        cachedRemote = null
        tokenState = null
        sessionAccount = null
        vscodeApi = null
      }
    }
  ]
  void restoreToken().then(() => requestQuietSignIn())
  return disposables
}

// --- スマホ版（/mobile）向け公開API（段階1、2026-12-20） ---
// 同期ロジックはIDE本体と共通。UIはsync-hostアダプタ経由。
// 3-wayマージエディタ・変更履歴・復元はスマホ版に入れない。

export interface MobileSyncState {
  connected: boolean
  syncing: boolean
  conflicts: string[]
  account: string | null
}

export function mobileDropboxState(): MobileSyncState {
  return {
    connected: hasSession(),
    syncing,
    conflicts: [...lastConflicts],
    account: sessionAccount?.label ?? null
  }
}

/** 保存済みトークンを復元して接続状態を返す（refresh自動更新） */
export async function mobileDropboxInit(): Promise<MobileSyncState> {
  await restoreToken()
  updateStatus()
  return mobileDropboxState()
}

/** 接続／再接続（認証専用ページポップアップ+BroadcastChannel） */
export async function mobileDropboxConnect(): Promise<MobileSyncState> {
  await connectCommand()
  updateStatus()
  return mobileDropboxState()
}

export async function mobileDropboxSync(): Promise<MobileSyncState> {
  await runSync(true)
  return mobileDropboxState()
}

export async function mobileDropboxResolveConflict(
  rel: string,
  choice: 'local' | 'remote'
): Promise<MobileSyncState> {
  await resolveConflict(rel, choice)
  return mobileDropboxState()
}
