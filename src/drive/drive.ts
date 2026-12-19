// Google Drive連携（drive.fileスコープ＋Google Picker）。
//
// 形は「IDEがDrive内に専用フォルダを作成し、ワークスペース内の
// gdriveフォルダ（/home/user/workspace/gdrive、固定）配下だけを
// そのフォルダと同期する」方式（2026-12-17ユーザー指示）。
// ローカル対象は設定で変更できない。対象を可変にすると、対象切替時に
// 旧対象のファイルが「ローカルで削除」と判定されDrive側へ削除伝播する
// 危険があるため固定とする。
// drive.fileでは既存フォルダのマウントはできず、Pickerで選んだ
// ファイルだけが個別に読めるため、既存ファイルの取り込みはPicker経由。
// 権限はOAuthクライアント単位なので、同一クライアントを使う
// code-static.pages.devとaokpc.github.ioでは専用フォルダを共有できる
// （トークンはオリジンごとに取得、約1時間で失効）。失効前なら
// 再読み込みで再接続を求めないよう、トークンはgit PATと同じ
// ブラウザ内IndexedDB（code-static-secrets、キーdrive-access-token）
// へ期限付きで保存し、起動時に復元する。ワークスペースのファイル・
// settings.jsonには書かず、ログ・デバッグ出力へも出さない。
// 切断コマンドと401応答で保存分も消す。
//
// アカウント管理はVSCode標準のアカウント機能へ寄せる。内蔵拡張が
// 認証プロバイダ（id: code-static-google-drive）を登録し、
// アカウントメニューからサインイン／サインアウトできる。セッション
// （アクセストークン＋アカウント表示名＋失効時刻）の保持・復元・
// 失効通知はプロバイダ経由で一元化し、同期・SCM・変更履歴は
// そのセッションのトークンを使う。既存の接続／切断コマンドは
// 互換のため残し、内部では同じサインイン／サインアウトを通る。
//
// 認証とPickerはIDE内では行わない。IDEはcross-origin isolationのため
// COOP same-origin + COEP（credentialless / Safariはrequire-corp）で、
// GISポップアップのopener連携が切れ、Picker iframe（docs.google.com、
// CORP: same-site）がSafariでブロックされる。代わりにSWを素通しする
// 認証専用ページ（public/drive-auth.html、COOP/COEPなし）をポップアップで
// 開き、結果を同一オリジンのBroadcastChannel（nonce付き）で受け取る。
// COOP緩和はisolation（SAB/clangd）を壊すため採らない。
//
// 同期は手動コマンド＋任意の定期実行。基準状態（前回同期時の
// ローカルSHA-256とDrive側md5Checksum）をlocalStorageへ保持する。
// 両側で変更されたテキストファイルは、基準revisionを共通祖先とする
// 3-way自動マージを試み、変更箇所が重ならない場合（別位置への
// 行追加等）は自動でマージしてアップロードする。同じ行の両側変更
// 等でマージできない場合のみ、上書きせず競合として提示する。
// 削除は、反対側が基準から変わっていない場合のみ伝播する。
// 空フォルダは同期しない。.git / node_modules / __pycache__は除外。
// Googleネイティブ形式（ドキュメント／スプレッドシート／スライド／
// 図形等のapplication/vnd.google-apps.*）は全経路で読み書きを
// ブロックする（ユーザー決定2026-12-16）。エクスポート変換もしない。
// 対象に当たった場合は理由を明示してスキップ／エラー提示する。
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
import { merge3 } from './merge'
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

// ブラウザ用公開識別子（リファラー制限前提）。public/drive-auth.htmlと
// 同値に保つこと。ログ・デバッグ出力へ全文を出さない。
const CLIENT_ID =
  '146441366658-2bf30je43qoa96fgao70qk0u2bcbc044.apps.googleusercontent.com'
const PROJECT_NUMBER = '146441366658'
void CLIENT_ID
void PROJECT_NUMBER

export const DRIVE_AUTH_PROVIDER_ID = 'code-static-google-drive'
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const BASELINE_KEY = 'code-static.drive.baseline.v1'
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])
const GDIGNORE_NAME = '.gdignore'
/** ローカル同期対象（固定）。表示上は workspace/gdrive */
const DRIVE_LOCAL_DIR = `${REAL_WORKSPACE_DIR}/gdrive`
const DRIVE_LOCAL_DIR_DISPLAY = `${WORKSPACE_DIR}/gdrive`
const GDIGNORE_DEFAULT = `# Google Drive同期の除外設定（.gitignore互換書式）
# Drive sync exclusions (.gitignore-compatible syntax)
# .git / node_modules / __pycache__ は安全性のため常時除外され、
# このファイルで外すことはできません。
# .git / node_modules / __pycache__ are always excluded for safety
# and cannot be re-included from this file.
.git/
node_modules/
__pycache__/
`
/** multipartアップロードの上限（Drive API仕様は5MB）。超えたらresumable */
const MULTIPART_LIMIT = 4 * 1024 * 1024

/**
 * Googleネイティブ形式か（フォルダ除く）。ドキュメント／シート／
 * スライド／図形／フォーム／ショートカット等、application/vnd.
 * google-apps.* は全て読み書きブロック対象。
 */
function isNativeMime(mimeType: string): boolean {
  return (
    mimeType.startsWith('application/vnd.google-apps.') &&
    mimeType !== FOLDER_MIME
  )
}

function nativeBlockedError(name: string): DriveError {
  return new DriveError(t('drive.nativeBlocked', { name }), 0)
}

interface TokenInfo {
  accessToken: string
  expiresIn: number
  scope: string
}

interface PickedDoc {
  id: string
  name: string
  mimeType: string
}

interface RemoteFile {
  id: string
  name: string
  mimeType: string
  md5Checksum?: string
  modifiedTime?: string
  size?: string
  appProperties?: Record<string, string>
}

interface BaselineEntry {
  id: string
  localHash: string
  remoteMd5: string
}

interface Baseline {
  folderId: string
  /** ローカル対象の識別子。旧対象（workspace全体）の基準状態は使わない */
  localRoot?: string
  entries: Record<string, BaselineEntry>
}

class DriveError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
  }
}

let output: vscode.OutputChannel | null = null
let statusBar: vscode.StatusBarItem | null = null
let token: { accessToken: string; expiresAt: number } | null = null
/** 認証プロバイダのセッションとして公開するアカウント情報 */
let sessionAccount: { id: string; label: string } | null = null
let vscodeApi: typeof vscode | null = null

/**
 * アカウントメニューへサインイン項目を出すための静かなセッション
 * 要求。monaco-vscode-api 41のmenus拡張ポイントにaccounts系メニュー
 * IDは無く（実測）、未サインイン時の項目は
 * authentication.getSession(createIfNone: false) のサインイン要求
 * （バッジ＋「Sign in with ...」項目）で出すのが標準経路。
 * 要求はサービス側で重複排除される。
 */
function requestQuietSignIn(): void {
  if (!vscodeApi || tokenValid()) return
  void Promise.resolve(
    vscodeApi.authentication.getSession(DRIVE_AUTH_PROVIDER_ID, [DRIVE_SCOPE], {
      createIfNone: false
    })
  ).catch(() => {})
}
let expiryTimer: ReturnType<typeof setTimeout> | null = null
const sessionsEmitter =
  new vscode.EventEmitter<vscode.AuthenticationProviderAuthenticationSessionsChangeEvent>()

function currentAuthSession(): vscode.AuthenticationSession | null {
  if (!tokenValid() || !token) return null
  const account = sessionAccount ?? { id: 'google-drive', label: 'Google Drive' }
  return {
    id: account.id,
    accessToken: token.accessToken,
    account,
    scopes: [DRIVE_SCOPE]
  }
}

function fireSessionsChanged(
  added: vscode.AuthenticationSession[],
  removed: vscode.AuthenticationSession[],
  changed: vscode.AuthenticationSession[]
): void {
  if (added.length === 0 && removed.length === 0 && changed.length === 0) return
  sessionsEmitter.fire({ added, removed, changed })
}

function scheduleExpiryTimer(): void {
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null
  if (!token) return
  const delay = token.expiresAt - Date.now()
  if (delay <= 0) return
  expiryTimer = setTimeout(() => {
    expiryTimer = null
    if (tokenValid()) return
    // 失効したらアカウントメニューからもサインアウト状態にする
    clearToken()
    void refreshScm(false)
    refreshTimeline()
    requestQuietSignIn()
    log('トークンが失効しました（再接続が必要です）')
  }, delay)
}
let folderId: string | null = null
let folderNameCache = ''
let syncing = false
let conflictCount = 0
/** 直近の同期で競合した相対パス（スマホ版の競合一覧用） */
let lastConflicts: string[] = []
let autoTimer: ReturnType<typeof setInterval> | null = null
let expiryNotified = false

function log(line: string): void {
  output?.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`)
  getSyncHost()?.log?.(line)
}

/** 通知。スマホ版ではsync-hostアダプタへ、IDE本体ではVSCode通知へ */
function notify(kind: SyncNotifyKind, message: string): void {
  syncNotify(kind, message, () => {
    if (kind === 'error') notify('error', message)
    else if (kind === 'warning') {
      notify('warning', message)
    } else notify('info', message)
  })
}

function config(): vscode.WorkspaceConfiguration {
  const host = getSyncHost()
  if (host) {
    return {
      get: (key: string, defaultValue?: unknown) =>
        host.configValue('code-static.drive', key) ?? defaultValue
    } as vscode.WorkspaceConfiguration
  }
  return vscode.workspace.getConfiguration('code-static.drive')
}

function configuredFolderName(): string {
  const name = config().get<string>('folderName', 'code-static').trim()
  return name === '' ? 'code-static' : name
}

function tokenValid(): boolean {
  return token != null && Date.now() < token.expiresAt
}

function updateStatus(): void {
  syncStateChanged()
  if (!statusBar) return
  if (syncing) {
    statusBar.text = t('drive.statusSyncing')
    statusBar.command = undefined
  } else if (conflictCount > 0) {
    statusBar.text = t('drive.statusConflict', { count: conflictCount })
    statusBar.command = 'code-static.drive.sync'
  } else if (tokenValid()) {
    statusBar.text = t('drive.statusConnected')
    statusBar.command = 'code-static.drive.sync'
  } else {
    statusBar.text = t('drive.statusDisconnected')
    statusBar.command = 'code-static.drive.connect'
  }
  statusBar.tooltip =
    tokenValid() && sessionAccount
      ? t('drive.statusTooltipConnected', { account: sessionAccount.label })
      : 'Google Drive'
  statusBar.show()
}

// --- 認証専用ページとのやり取り ---

interface AuthPageResult {
  token: TokenInfo
  docs?: PickedDoc[]
  cancelled?: boolean
}

function openAuthPage(mode: 'auth' | 'picker'): Promise<AuthPageResult> {
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('')
  const channel = new BroadcastChannel(`code-static-drive-${nonce}`)
  const url = new URL('drive-auth.html', window.location.href)
  url.searchParams.set('mode', mode)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('lang', currentLocale())
  // ユーザー操作の直後でないとポップアップがブロックされるため、
  // 呼び出し側はawaitを挟まずにここへ来ること
  const popup = window.open(
    url.toString(),
    'code-static-drive-auth',
    'popup,width=560,height=680'
  )
  if (!popup) {
    channel.close()
    return Promise.reject(new Error(t('drive.popupBlocked')))
  }
  return new Promise<AuthPageResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(t('drive.authFailed', { detail: 'timeout' })))
    }, 5 * 60 * 1000)
    const cleanup = () => {
      clearTimeout(timer)
      channel.close()
    }
    channel.onmessage = (event: MessageEvent) => {
      const data = event.data as {
        type?: string
        token?: TokenInfo
        docs?: PickedDoc[]
        detail?: string
      }
      if (data.type === 'token' && data.token) {
        cleanup()
        resolve({ token: data.token })
      } else if (data.type === 'picked' && data.token) {
        cleanup()
        resolve({ token: data.token, docs: data.docs ?? [] })
      } else if (data.type === 'cancelled') {
        cleanup()
        resolve({
          token: data.token as TokenInfo,
          cancelled: true
        })
      } else if (data.type === 'error') {
        cleanup()
        reject(
          new Error(t('drive.authFailed', { detail: data.detail ?? 'error' }))
        )
      } else if (data.type === 'closed') {
        cleanup()
        reject(new Error(t('drive.authCancelled')))
      }
    }
  })
}

async function fetchAccountInfo(
  accessToken: string
): Promise<{ id: string; label: string }> {
  // アカウントメニュー表示用。drive.fileスコープでabout.getが
  // 拒否される環境でもサインイン自体は成立させるため、失敗時は
  // 汎用表示へ落とす（メールアドレス等の取得は必須にしない）
  try {
    const response = await fetch(
      `${DRIVE_API}/about?fields=user(displayName,emailAddress,permissionId)`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    )
    if (response.ok) {
      const body = (await response.json()) as {
        user?: {
          displayName?: string
          emailAddress?: string
          permissionId?: string
        }
      }
      const label =
        body.user?.emailAddress ?? body.user?.displayName ?? 'Google Drive'
      return { id: body.user?.permissionId ?? label, label }
    }
  } catch {
    // 汎用表示へ落とす
  }
  return { id: 'google-drive', label: 'Google Drive' }
}

async function setToken(info: TokenInfo): Promise<void> {
  const previous = currentAuthSession()
  token = {
    accessToken: info.accessToken,
    // 失効直前の競合を避けるため60秒早めに切れた扱いにする
    expiresAt: Date.now() + Math.max(0, info.expiresIn - 60) * 1000
  }
  sessionAccount = await fetchAccountInfo(info.accessToken)
  expiryNotified = false
  scheduleExpiryTimer()
  updateStatus()
  await persistToken()
  const current = currentAuthSession()
  if (current) {
    if (!previous) fireSessionsChanged([current], [], [])
    else if (previous.id === current.id)
      fireSessionsChanged([], [], [current])
    else fireSessionsChanged([current], [previous], [])
  }
}

// --- トークン永続化（再読み込みで再接続を求めないため） ---
// git PATと同じIndexedDB（code-static-secrets）の別キーへ、
// アクセストークンと失効時刻だけを保存する。refresh tokenは
// ブラウザ向けGISでは発行されないため、失効後は再接続が必要
// （同意済みならポップアップで最小限の操作で済む）。

const TOKEN_DB = 'code-static-secrets'
const TOKEN_STORE = 'kv'
const TOKEN_KEY = 'drive-access-token'

function openTokenDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TOKEN_DB, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(TOKEN_STORE)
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
      const store = tx.objectStore(TOKEN_STORE)
      if (token && tokenValid()) {
        store.put(
          {
            accessToken: token.accessToken,
            expiresAt: token.expiresAt,
            accountId: sessionAccount?.id ?? 'google-drive',
            accountLabel: sessionAccount?.label ?? 'Google Drive'
          },
          TOKEN_KEY
        )
      } else {
        store.delete(TOKEN_KEY)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
    db.close()
  } catch {
    // 保存できなくてもセッション内では使える
  }
}

async function restoreToken(): Promise<void> {
  try {
    const db = await openTokenDb()
    const stored = await new Promise<unknown>((resolve, reject) => {
      const request = db
        .transaction(TOKEN_STORE, 'readonly')
        .objectStore(TOKEN_STORE)
        .get(TOKEN_KEY)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    const value = stored as
      | {
          accessToken?: unknown
          expiresAt?: unknown
          accountId?: unknown
          accountLabel?: unknown
        }
      | undefined
    if (
      value &&
      typeof value.accessToken === 'string' &&
      typeof value.expiresAt === 'number' &&
      Date.now() < value.expiresAt
    ) {
      token = { accessToken: value.accessToken, expiresAt: value.expiresAt }
      sessionAccount = {
        id:
          typeof value.accountId === 'string' ? value.accountId : 'google-drive',
        label:
          typeof value.accountLabel === 'string'
            ? value.accountLabel
            : 'Google Drive'
      }
      expiryNotified = false
      scheduleExpiryTimer()
      updateStatus()
      const restored = currentAuthSession()
      if (restored) fireSessionsChanged([restored], [], [])
      log('保存済みトークンで接続を復元しました')
      await refreshScm(true)
      refreshTimeline()
    } else if (value) {
      // 失効済みの保存分は消しておく
      void persistToken()
    }
  } catch {
    // 復元できなければ未接続のまま
  }
}

function clearToken(): void {
  const previous = currentAuthSession()
  token = null
  sessionAccount = null
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = null
  updateStatus()
  void persistToken()
  if (previous) fireSessionsChanged([], [previous], [])
}

// --- Drive REST ---

async function driveFetch(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  if (!tokenValid()) throw new DriveError(t('drive.tokenExpired'), 401)
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token?.accessToken}`)
  const response = await fetch(url, { ...init, headers })
  if (!response.ok) {
    let detail = `${response.status}`
    try {
      const body = (await response.json()) as {
        error?: { message?: string }
      }
      if (body.error?.message) detail += ` ${body.error.message}`
    } catch {
      // 本文がJSONでない場合はステータスのみ
    }
    if (response.status === 401) {
      clearToken()
    }
    throw new DriveError(detail, response.status)
  }
  return response
}

async function driveJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await driveFetch(url, init)
  return (await response.json()) as T
}

function escapeQueryValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

async function ensureFolder(): Promise<string> {
  const name = configuredFolderName()
  if (folderId && folderNameCache === name) return folderId
  const q =
    `name = '${escapeQueryValue(name)}' and mimeType = '${FOLDER_MIME}' ` +
    'and trashed = false'
  const found = await driveJson<{ files: RemoteFile[] }>(
    `${DRIVE_API}/files?q=${encodeURIComponent(q)}` +
      '&fields=files(id,name,appProperties,modifiedTime)&spaces=drive'
  )
  const existing =
    found.files.find((f) => f.appProperties?.codeStaticFolder === '1') ??
    found.files[0]
  if (existing) {
    folderId = existing.id
  } else {
    const created = await driveJson<RemoteFile>(`${DRIVE_API}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: FOLDER_MIME,
        appProperties: { codeStaticFolder: '1' }
      })
    })
    folderId = created.id
    log(`専用フォルダを作成: ${name}`)
  }
  folderNameCache = name
  return folderId
}

async function listChildren(parentId: string): Promise<RemoteFile[]> {
  const files: RemoteFile[] = []
  let pageToken: string | undefined
  do {
    const q = `'${parentId}' in parents and trashed = false`
    const url =
      `${DRIVE_API}/files?q=${encodeURIComponent(q)}` +
      '&fields=nextPageToken,files(id,name,mimeType,md5Checksum,modifiedTime,size)' +
      '&pageSize=1000&spaces=drive' +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '')
    const page = await driveJson<{
      files: RemoteFile[]
      nextPageToken?: string
    }>(url)
    files.push(...page.files)
    pageToken = page.nextPageToken
  } while (pageToken)
  return files
}

interface RemoteTree {
  files: Map<string, RemoteFile>
  folders: Map<string, string>
  /** Googleネイティブ形式（読み書きブロック対象）の相対パス集合 */
  native: Set<string>
}

async function listRemoteTree(rootId: string): Promise<RemoteTree> {
  const files = new Map<string, RemoteFile>()
  const native = new Set<string>()
  const folders = new Map<string, string>([['', rootId]])
  const queue: Array<{ id: string; prefix: string }> = [
    { id: rootId, prefix: '' }
  ]
  while (queue.length > 0) {
    const { id, prefix } = queue.shift() as { id: string; prefix: string }
    for (const child of await listChildren(id)) {
      const rel = prefix === '' ? child.name : `${prefix}/${child.name}`
      if (child.mimeType === FOLDER_MIME) {
        if (!folders.has(rel)) {
          folders.set(rel, child.id)
          queue.push({ id: child.id, prefix: rel })
        }
      } else if (isNativeMime(child.mimeType)) {
        // Googleネイティブ形式は同期・読み書き対象にしない
        native.add(rel)
      } else if (!files.has(rel)) {
        files.set(rel, child)
      } else {
        log(`同名ファイルが複数あるため1件だけ同期対象にします: ${rel}`)
      }
    }
  }
  return { files, folders, native }
}

async function ensureRemoteFolder(
  tree: RemoteTree,
  relDir: string
): Promise<string> {
  const existing = tree.folders.get(relDir)
  if (existing) return existing
  const parts = relDir.split('/')
  let parentId = tree.folders.get('') as string
  let prefix = ''
  for (const part of parts) {
    prefix = prefix === '' ? part : `${prefix}/${part}`
    const known = tree.folders.get(prefix)
    if (known) {
      parentId = known
      continue
    }
    const created = await driveJson<RemoteFile>(`${DRIVE_API}/files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: part,
        mimeType: FOLDER_MIME,
        parents: [parentId]
      })
    })
    tree.folders.set(prefix, created.id)
    parentId = created.id
  }
  return parentId
}

async function uploadFile(
  rel: string,
  bytes: Uint8Array,
  tree: RemoteTree,
  existingId: string | null
): Promise<RemoteFile> {
  if (tree.native.has(rel)) throw nativeBlockedError(rel)
  const slash = rel.lastIndexOf('/')
  const name = slash === -1 ? rel : rel.slice(slash + 1)
  const parentId = await ensureRemoteFolder(
    tree,
    slash === -1 ? '' : rel.slice(0, slash)
  )
  const metadata: Record<string, unknown> = existingId
    ? { name }
    : { name, parents: [parentId] }
  const fields = 'id,name,mimeType,md5Checksum,modifiedTime,size'
  if (bytes.byteLength <= MULTIPART_LIMIT) {
    const boundary = `code-static-${crypto.randomUUID()}`
    const head = new TextEncoder().encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${JSON.stringify(metadata)}\r\n--${boundary}\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n'
    )
    const tail = new TextEncoder().encode(`\r\n--${boundary}--`)
    const body = new Uint8Array(head.byteLength + bytes.byteLength + tail.byteLength)
    body.set(head, 0)
    body.set(bytes, head.byteLength)
    body.set(tail, head.byteLength + bytes.byteLength)
    const url = existingId
      ? `${DRIVE_UPLOAD_API}/files/${existingId}?uploadType=multipart&fields=${fields}`
      : `${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=${fields}`
    return driveJson<RemoteFile>(url, {
      method: existingId ? 'PATCH' : 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: body as BodyInit
    })
  }
  // resumable: セッション開始→本体PUT
  const startUrl = existingId
    ? `${DRIVE_UPLOAD_API}/files/${existingId}?uploadType=resumable&fields=${fields}`
    : `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=${fields}`
  const started = await driveFetch(startUrl, {
    method: existingId ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Upload-Content-Type': 'application/octet-stream',
      'X-Upload-Content-Length': String(bytes.byteLength)
    },
    body: JSON.stringify(metadata)
  })
  const sessionUrl = started.headers.get('Location')
  if (!sessionUrl) throw new DriveError('resumable session URL missing', 0)
  const response = await fetch(sessionUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes as BodyInit
  })
  if (!response.ok) throw new DriveError(`upload ${response.status}`, response.status)
  return (await response.json()) as RemoteFile
}

async function downloadFile(file: {
  id: string
  mimeType: string
  name?: string
}): Promise<Uint8Array> {
  if (isNativeMime(file.mimeType)) {
    throw nativeBlockedError(file.name ?? file.id)
  }
  const response = await driveFetch(`${DRIVE_API}/files/${file.id}?alt=media`)
  return new Uint8Array(await response.arrayBuffer())
}

async function trashRemote(id: string): Promise<void> {
  await driveJson(`${DRIVE_API}/files/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true })
  })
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

// --- .gdignore（Drive同期の除外設定） ---
//
// 書式は.gitignore互換の基本形: 空行・#コメント、!否定、末尾/で
// ディレクトリのみ、先頭/または途中の/でルート基準、* ? ** の
// ワイルドカード。最後にマッチしたパターンが勝つ。
// .git / node_modules / __pycache__ は、トークンや依存物の
// 誤アップロード防止のため常時除外とし、.gdignoreの否定でも
// 外せない（安全性優先）。それ以外は.gdignoreで自由に増減できる。
// .gdignore自体は常に同期対象に含める。

interface GdignoreRule {
  negated: boolean
  dirOnly: boolean
  regex: RegExp
}

let gdignoreRules: GdignoreRule[] = []

function gdignorePatternToRegex(pattern: string): RegExp {
  let body = pattern
  const anchored = body.startsWith('/') || body.slice(0, -1).includes('/')
  if (body.startsWith('/')) body = body.slice(1)
  let regex = anchored ? '^' : '(^|/)'
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (c === '*') {
      if (body[i + 1] === '*') {
        // ** は / を跨ぐ。**/ は0階層以上
        if (body[i + 2] === '/') {
          regex += '(.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (c === '?') {
      regex += '[^/]'
    } else {
      regex += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${regex}(/.*)?$`)
}

function parseGdignore(text: string): GdignoreRule[] {
  const rules: GdignoreRule[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    let negated = false
    if (line.startsWith('!')) {
      negated = true
      line = line.slice(1)
    }
    const dirOnly = line.endsWith('/')
    if (dirOnly) line = line.slice(0, -1)
    if (line === '') continue
    rules.push({ negated, dirOnly, regex: gdignorePatternToRegex(line) })
  }
  return rules
}

/** 同期除外か。.gdignore自体と常時除外ディレクトリの扱いを含む。 */
function isGdignored(rel: string): boolean {
  if (rel === GDIGNORE_NAME) return false
  if (rel.split('/').some((part) => EXCLUDE_DIRS.has(part))) return true
  let ignored = false
  for (const rule of gdignoreRules) {
    // dirOnlyパターンは配下ファイルにも効く（regexが(/.*)?$付き）
    if (rule.regex.test(rel)) ignored = !rule.negated
  }
  return ignored
}

async function ensureLocalDir(): Promise<void> {
  await zenfsPromises.mkdir(DRIVE_LOCAL_DIR, { recursive: true })
}

async function loadGdignore(): Promise<void> {
  try {
    const bytes = await zenfsPromises.readFile(
      `${DRIVE_LOCAL_DIR}/${GDIGNORE_NAME}`
    )
    gdignoreRules = parseGdignore(new TextDecoder().decode(bytes))
  } catch {
    gdignoreRules = []
  }
}

/** 初回連携時: gdriveを作成し、.gdignoreが無ければ既定で作成する。
 * 旧対象（workspace直下）に.gdignoreがあれば内容を引き継ぐ
 * （旧ファイル自体は消さない）。 */
async function ensureGdignore(): Promise<void> {
  await ensureLocalDir()
  const path = `${DRIVE_LOCAL_DIR}/${GDIGNORE_NAME}`
  const exists = await zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
  if (exists) {
    await loadGdignore()
    return
  }
  const legacy = await zenfsPromises
    .readFile(`${REAL_WORKSPACE_DIR}/${GDIGNORE_NAME}`)
    .catch(() => null)
  await writeBytes(
    path,
    legacy
      ? new Uint8Array(legacy)
      : new TextEncoder().encode(GDIGNORE_DEFAULT)
  )
  await loadGdignore()
  log(`.gdignoreを作成しました（Drive同期の除外設定）`)
  notify('info', t('drive.gdignoreCreated'))
}

async function listLocalTree(): Promise<Map<string, LocalFile>> {
  await loadGdignore()
  const files = new Map<string, LocalFile>()
  // strict: 一覧取得の失敗を「空」と誤認すると、同期がDrive側を
  // ゴミ箱へ送り、SCMが全件「ローカルで削除」表示になる。
  // 失敗時は例外で同期・SCM更新自体を中止する
  await ensureLocalDir()
  for await (const entry of walkZenfs(DRIVE_LOCAL_DIR, EXCLUDE_DIRS, {
    strict: true
  })) {
    if (!entry.file) continue
    if (isGdignored(entry.rel)) continue
    const bytes = new Uint8Array(
      await zenfsPromises.readFile(entry.path)
    )
    files.set(entry.rel, { hash: await sha256Hex(bytes), size: bytes.byteLength })
  }
  return files
}

async function readLocal(rel: string): Promise<Uint8Array> {
  return new Uint8Array(
    await zenfsPromises.readFile(`${DRIVE_LOCAL_DIR}/${rel}`)
  )
}

function loadBaseline(rootId: string): Baseline {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(BASELINE_KEY) ?? 'null'
    ) as Baseline | null
    if (
      parsed &&
      parsed.folderId === rootId &&
      parsed.entries &&
      parsed.localRoot === DRIVE_LOCAL_DIR_DISPLAY
    )
      return parsed
    // 旧対象（workspace全体）の基準状態を引き継ぐと、gdrive外へ
    // 移ったファイルが「ローカルで削除」と判定されDrive側へ
    // 削除伝播するため、基準状態を捨てて初回同期として扱う
    // （Drive側ファイルはgdriveへダウンロードされる）
  } catch {
    // 壊れた基準状態は捨てて初回同期として扱う
  }
  return { folderId: rootId, localRoot: DRIVE_LOCAL_DIR_DISPLAY, entries: {} }
}

function saveBaseline(baseline: Baseline): void {
  try {
    localStorage.setItem(
      BASELINE_KEY,
      JSON.stringify({ ...baseline, localRoot: DRIVE_LOCAL_DIR_DISPLAY })
    )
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
//
// 基準内容は保持していないため、基準状態のremoteMd5と一致する
// Drive revisionを共通祖先として取得する（マージエディタと同じ
// 方法）。blob旧版の取得にはkeepForeverが必要だが、取得後に
// 自分で立てた分は戻し、固定版が溜まらないようにする。
// 判定結果は（相対パス＋ローカルhash＋Drive側md5＋基準md5）で
// キャッシュし、SCM表示のたびに再取得しない。

const autoMergeVerdicts = new Map<string, boolean>()

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

async function fetchBaseBytes(
  remoteFile: RemoteFile,
  baseMd5: string
): Promise<Uint8Array | null> {
  const revisions = await listRevisions(remoteFile.id)
  const baseRevision = [...revisions]
    .reverse()
    .find((r) => r.md5Checksum && r.md5Checksum === baseMd5)
  if (!baseRevision) return null
  const pinnedByUs = !baseRevision.keepForever
  if (pinnedByUs) await setKeepForever(remoteFile.id, baseRevision.id, true)
  try {
    const response = await driveFetch(
      `${DRIVE_API}/files/${remoteFile.id}/revisions/${baseRevision.id}?alt=media`
    )
    return new Uint8Array(await response.arrayBuffer())
  } finally {
    if (pinnedByUs) {
      await setKeepForever(remoteFile.id, baseRevision.id, false).catch(
        () => undefined
      )
    }
  }
}

/**
 * 両側変更ファイルの自動マージを試みる。成功時はマージ結果の
 * バイト列、競合・バイナリ・基準取得不可はnull。
 * localHashは判定キャッシュ用（不明なら空文字でキャッシュしない）。
 */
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
  if (baselineEntry?.remoteMd5) {
    const baseBytes = await fetchBaseBytes(
      remoteFile,
      baselineEntry.remoteMd5
    ).catch(() => null)
    if (!baseBytes) return null
    const decoded = decodeText(baseBytes)
    if (decoded == null) return null
    baseText = decoded
  }
  const merged = merge3(baseText, localText, remoteText)
  if (localHash) {
    autoMergeVerdicts.set(
      `${rel}|${localHash}|${remoteFile.md5Checksum ?? ''}|${baselineEntry?.remoteMd5 ?? ''}`,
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
  /** 両側変更を自動マージした件数 */
  merged: number
  conflicts: string[]
  /** Googleネイティブ形式のためスキップした相対パス */
  skippedNative: string[]
  /**
   * 同期後のDrive側一覧（アップロード・削除を反映済み）。
   * SCM表示はこれを正とし、再取得の遅延・古い一覧で
   * 「ローカル変更」等が残るのを防ぐ
   */
  remoteTree: RemoteTree
}

async function syncNow(
  mode: 'sync' | 'save' = 'sync',
  progress?: ProgressReporter
): Promise<SyncResult> {
  progress?.report({ message: t('drive.progressListing') })
  // 接続を経ずに同期した場合（トークン復元等）も対象フォルダと
  // .gdignoreを用意する
  await ensureGdignore()
  const rootId = await ensureFolder()
  const baseline = loadBaseline(rootId)
  const [local, remote] = await Promise.all([
    listLocalTree(),
    listRemoteTree(rootId)
  ])
  const result: SyncResult = {
    uploaded: 0,
    downloaded: 0,
    deleted: 0,
    merged: 0,
    conflicts: [],
    skippedNative: [...remote.native].sort(),
    remoteTree: remote
  }
  for (const rel of result.skippedNative) {
    log(`Googleネイティブ形式のため同期対象外: ${rel}`)
    // 基準状態に残っていたら落とす（次回以降も対象外）
  }
  const nextEntries: Record<string, BaselineEntry> = {}
  const rels = new Set<string>([
    ...local.keys(),
    ...remote.files.keys(),
    ...Object.keys(baseline.entries)
  ])
  for (const rel of remote.native) rels.delete(rel)
  // .gdignore対象は同期しない。基準状態は残し、除外を外したときに
  // 競合扱いにならないようにする
  await loadGdignore()
  for (const rel of [...rels]) {
    if (isGdignored(rel)) {
      rels.delete(rel)
      const b = baseline.entries[rel]
      if (b) nextEntries[rel] = b
    }
  }

  const adopt = async (
    rel: string,
    remoteFile: RemoteFile,
    localBytes?: Uint8Array
  ) => {
    const bytes = localBytes ?? (await readLocal(rel))
    nextEntries[rel] = {
      id: remoteFile.id,
      localHash: await sha256Hex(bytes),
      remoteMd5: remoteFile.md5Checksum ?? ''
    }
  }
  const downloadToLocal = async (rel: string, remoteFile: RemoteFile) => {
    const bytes = await downloadFile(remoteFile)
    await writeBytes(`${DRIVE_LOCAL_DIR}/${rel}`, bytes)
    remote.files.set(rel, remoteFile)
    result.downloaded++
    log(`ダウンロード: ${rel}`)
    await adopt(rel, remoteFile, bytes)
  }
  const uploadFromLocal = async (
    rel: string,
    existingId: string | null
  ) => {
    const bytes = await readLocal(rel)
    const uploaded = await uploadFile(rel, bytes, remote, existingId)
    remote.files.set(rel, uploaded)
    result.uploaded++
    log(`アップロード: ${rel}`)
    await adopt(rel, uploaded, bytes)
  }

  const sortedRels = [...rels].sort()
  for (const [index, rel] of sortedRels.entries()) {
    progress?.report({
      message: t('drive.progressFile', {
        done: index + 1,
        total: sortedRels.length,
        name: rel
      }),
      increment: sortedRels.length > 0 ? 100 / sortedRels.length : undefined
    })
    const l = local.get(rel)
    const r = remote.files.get(rel)
    const b = baseline.entries[rel]
    if (l && r) {
      const localChanged = !b || l.hash !== b.localHash
      const remoteChanged = !b || (r.md5Checksum ?? '') !== b.remoteMd5
      if (!localChanged && !remoteChanged) {
        nextEntries[rel] = b
      } else if (localChanged && !remoteChanged) {
        await uploadFromLocal(rel, r.id)
      } else if (!localChanged && remoteChanged) {
        // 明示保存（push）ではDrive側更新を取り込まない
        if (mode === 'sync') await downloadToLocal(rel, r)
        else if (b) nextEntries[rel] = b
      } else {
        // 両側変更（または基準なしで両側に存在）: 内容が同じなら採用、
        // 変更箇所が重ならなければ自動マージしてアップロード、
        // それ以外は上書きせず競合として残す
        const [localBytes, remoteBytes] = await Promise.all([
          readLocal(rel),
          downloadFile(r)
        ])
        if (bytesEqual(localBytes, remoteBytes)) {
          await adopt(rel, r, localBytes)
        } else {
          const merged = await tryAutoMerge(
            rel,
            r,
            b,
            l.hash,
            localBytes,
            remoteBytes
          ).catch(() => null)
          if (merged) {
            await writeBytes(`${DRIVE_LOCAL_DIR}/${rel}`, merged)
            await uploadFromLocal(rel, r.id)
            result.merged++
            log(`自動マージ（両側変更、変更箇所が重ならない）: ${rel}`)
          } else {
            result.conflicts.push(rel)
            if (b) nextEntries[rel] = b
            log(`競合（両側で変更、上書きしません）: ${rel}`)
          }
        }
      }
    } else if (l && !r) {
      if (!b) {
        await uploadFromLocal(rel, null)
      } else if (l.hash === b.localHash) {
        if (mode === 'sync') {
          // Drive側で削除され、ローカルは未変更: 削除を伝播
          await deletePath(`${DRIVE_LOCAL_DIR}/${rel}`)
          result.deleted++
          log(`ローカル削除（Drive側で削除済み）: ${rel}`)
        } else {
          nextEntries[rel] = b
        }
      } else {
        result.conflicts.push(rel)
        nextEntries[rel] = b
        log(`競合（Drive側で削除・ローカル変更あり）: ${rel}`)
      }
    } else if (!l && r) {
      if (!b) {
        if (mode === 'sync') await downloadToLocal(rel, r)
      } else if ((r.md5Checksum ?? '') === b.remoteMd5) {
        await trashRemote(r.id)
        remote.files.delete(rel)
        result.deleted++
        log(`Drive側をゴミ箱へ（ローカルで削除済み）: ${rel}`)
      } else {
        result.conflicts.push(rel)
        nextEntries[rel] = b
        log(`競合（ローカルで削除・Drive側変更あり）: ${rel}`)
      }
    }
    // 両側に無い場合は基準から落とすだけ
  }

  saveBaseline({ folderId: rootId, localRoot: DRIVE_LOCAL_DIR_DISPLAY, entries: nextEntries })
  return result
}

async function runSync(
  showDone: boolean,
  mode: 'sync' | 'save' = 'sync'
): Promise<void> {
  if (syncing) return
  if (!tokenValid()) {
    if (showDone) {
      notify('warning', 
        token ? t('drive.tokenExpired') : t('drive.notConnected')
      )
    } else if (!expiryNotified) {
      expiryNotified = true
      notify('warning', t('drive.tokenExpired'))
    }
    updateStatus()
    return
  }
  // IDE本体とスマホ版でbaselineを共有するため、別ページが
  // 同期中なら中止する（同時同期の競合対策）
  const releaseLock = acquireSyncLock('drive')
  if (!releaseLock) {
    if (showDone) notify('warning', t('mobile.syncBusyOtherPage'))
    return
  }
  syncing = true
  updateStatus()
  updateDriveActionButton()
  let syncedTree: RemoteTree | null = null
  try {
    // 手動操作（ボタン／コマンド）だけ進捗通知を出す。自動保存・
    // 定期同期はバックグラウンドのため通知を出さない
    const result = showDone
      ? await withNotificationProgress(
          t(mode === 'save' ? 'drive.progressSave' : 'drive.progressSync'),
          (progress) => syncNow(mode, progress)
        )
      : await syncNow(mode)
    syncedTree = result.remoteTree
    conflictCount = result.conflicts.length
    lastConflicts = [...result.conflicts]
    if (result.skippedNative.length > 0) {
      notify('warning', 
        t('drive.nativeSkipped', {
          count: result.skippedNative.length,
          paths: result.skippedNative.slice(0, 5).join(', ')
        })
      )
    }
    if (result.merged > 0) {
      notify('info', 
        t('drive.autoMerged', { count: result.merged })
      )
    }
    if (result.conflicts.length > 0) {
      notify('warning', 
        t('drive.syncConflicts', {
          count: result.conflicts.length,
          paths: result.conflicts.slice(0, 5).join(', ')
        })
      )
    } else if (showDone) {
      notify('info', 
        t(mode === 'save' ? 'drive.saveDone' : 'drive.syncDone', {
          uploaded: result.uploaded,
          downloaded: result.downloaded,
          deleted: result.deleted
        })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`同期失敗: ${detail}`)
    notify('error', t('drive.syncFailed', { detail }))
  } finally {
    releaseLock()
    syncing = false
    updateStatus()
    updateDriveActionButton()
    // SCM表示は同期後一覧（アップロード結果を反映済み）を正とする。
    // 直後にDrive側一覧を取り直すと、反映遅延で古いmd5が返り
    // 「ローカル変更／Drive側更新」が残る場合があるため、再取得は
    // 数秒置いて外部変更の取り込み用に行う。同期失敗時は従来どおり
    // キャッシュを捨てて取り直す
    cachedRemote = syncedTree
    scheduleScmRefresh(syncedTree == null)
    if (syncedTree != null) {
      if (scmReconcileTimer) clearTimeout(scmReconcileTimer)
      scmReconcileTimer = setTimeout(() => {
        scmReconcileTimer = null
        scheduleScmRefresh(true)
      }, 3000)
    }
    timelineEmitter.fire(undefined)
    refreshTimeline()
  }
}

async function runSave(showDone: boolean): Promise<void> {
  await runSync(showDone, 'save')
}

// 自動保存（設定で有効化した場合のみ。既定は明示保存）。
// 変更のたびにデバウンスを延ばし、入力が止まってからまとめて
// アップロードすることで、Drive側の版が細切れになるのを防ぐ。
// 競合ファイルは自動保存でも上書きせず、通知して残す（runSync共通）。
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null

function scheduleAutoSave(): void {
  if (!config().get<boolean>('autoSave', false)) return
  if (!tokenValid()) return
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
    void runSave(false)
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
        if (tokenValid()) void runSync(false)
        else if (token && !expiryNotified) void runSync(false)
      },
      minutes * 60 * 1000
    )
  }
}

// --- コマンド ---

/**
 * サインイン本体。アカウントメニュー（認証プロバイダの
 * createSession）と接続コマンドの共通経路。認証は従来どおり
 * 認証専用ページのポップアップで行う（COOP/COEP回避）。
 */
async function signIn(): Promise<vscode.AuthenticationSession> {
  return withNotificationProgress(t('drive.progressConnect'), () =>
    signInInner()
  )
}

async function signInInner(): Promise<vscode.AuthenticationSession> {
  const result = await openAuthPage('auth')
  await setToken(result.token)
  await ensureFolder()
  await ensureGdignore()
  log(`接続しました（専用フォルダ: ${configuredFolderName()}）`)
  restartAutoTimer()
  // 既定は明示保存のため、接続直後に自動では同期・保存しない
  await refreshScm(true)
  refreshTimeline()
  const session = currentAuthSession()
  if (!session) throw new Error(t('drive.tokenExpired'))
  return session
}

async function connectCommand(): Promise<void> {
  try {
    if (tokenValid()) {
      await withNotificationProgress(t('drive.progressConnect'), async () => {
        await ensureFolder()
        await ensureGdignore()
        await refreshScm(true)
        refreshTimeline()
      })
    } else if (vscodeApi) {
      // 認証プロバイダ経由でセッションを作成する（アカウント
      // メニューのサインイン要求もこれで解消される）
      await vscodeApi.authentication.getSession(
        DRIVE_AUTH_PROVIDER_ID,
        [DRIVE_SCOPE],
        { createIfNone: true }
      )
    } else {
      await signIn()
    }
    notify('info', 
      t('drive.connected', { folder: configuredFolderName() })
    )
  } catch (e) {
    const raw = e instanceof Error ? e.message : String(e)
    const detail =
      raw === 'User did not consent to login.' ? t('drive.authCancelled') : raw
    log(`接続失敗: ${detail}`)
    notify('error', detail)
    updateStatus()
  }
}

/**
 * サインアウト本体。アカウントメニュー（removeSession）と
 * 切断コマンドの共通経路。トークン失効はベストエフォートで、
 * 失敗してもローカル側のセッションは消す。
 */
async function signOut(): Promise<void> {
  return withNotificationProgress(t('drive.progressDisconnect'), () =>
    signOutInner()
  )
}

async function signOutInner(): Promise<void> {
  const accessToken = token?.accessToken
  // ローカルセッションの消去を先に行う（失効fetchの遅延・失敗で
  // サインアウト自体が止まらないようにする）
  clearToken()
  if (accessToken) {
    await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(accessToken)}`,
      signal: AbortSignal.timeout(5000)
    }).catch(() => {})
  }
  folderId = null
  folderNameCache = ''
  cachedRemote = null
  conflictCount = 0
  void refreshScm(false)
  refreshTimeline()
  restartAutoTimer()
  updateStatus()
  requestQuietSignIn()
  log('接続を解除しました')
}

async function disconnectCommand(): Promise<void> {
  await signOut()
  notify('info', t('drive.disconnected'))
}

/**
 * VSCodeアカウント機能への認証プロバイダ登録用オブジェクト。
 * セッションは単一アカウントのみ（supportsMultipleAccounts: false）。
 * getSessionsは失効済みセッションを返さない。
 */
const driveAuthProvider: vscode.AuthenticationProvider = {
  onDidChangeSessions: sessionsEmitter.event,
  getSessions: async (scopes) => {
    const session = currentAuthSession()
    if (!session) return []
    if (
      scopes &&
      scopes.length > 0 &&
      !scopes.every((scope) => scope === DRIVE_SCOPE)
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

async function importCommand(): Promise<void> {
  let result: AuthPageResult
  try {
    result = await openAuthPage('picker')
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    notify('error', detail)
    return
  }
  await setToken(result.token)
  if (result.cancelled || !result.docs || result.docs.length === 0) return
  let imported = 0
  const skippedNative: string[] = []
  await ensureLocalDir()
  try {
    // 上書き確認を先に済ませ、ダウンロードだけを進捗通知で包む
    const targets: Array<{ doc: (typeof result.docs)[number]; name: string; dest: string }> = []
    for (const doc of result.docs) {
      if (isNativeMime(doc.mimeType)) {
        skippedNative.push(doc.name)
        log(`Googleネイティブ形式のため取り込み対象外: ${doc.name}`)
        continue
      }
      const name = doc.name.split('/').pop() ?? doc.name
      const dest = `${DRIVE_LOCAL_DIR}/${name}`
      const exists = await zenfsPromises
        .stat(dest)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        const choice = await vscode.window.showWarningMessage(
          t('drive.importOverwrite', { name }),
          t('drive.overwrite'),
          t('drive.skip')
        )
        if (choice !== t('drive.overwrite')) continue
      }
      targets.push({ doc, name, dest })
    }
    if (targets.length > 0) {
      await withNotificationProgress(
        t('drive.progressImport'),
        async (progress) => {
          for (const [index, target] of targets.entries()) {
            progress.report({
              message: t('drive.progressFile', {
                done: index + 1,
                total: targets.length,
                name: target.name
              }),
              increment: 100 / targets.length
            })
            const bytes = await downloadFile(target.doc)
            await writeBytes(target.dest, bytes)
            imported++
            log(`取り込み: ${target.name}`)
          }
        }
      )
    }
    if (skippedNative.length > 0) {
      notify('warning', 
        t('drive.nativeSkipped', {
          count: skippedNative.length,
          paths: skippedNative.slice(0, 5).join(', ')
        })
      )
    }
    if (imported > 0) {
      notify('info', 
        t('drive.importDone', { count: imported })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`取り込み失敗: ${detail}`)
    notify('error', t('drive.importFailed', { detail }))
  }
  updateStatus()
}

async function openFolderCommand(): Promise<void> {
  if (!tokenValid()) {
    notify('warning', t('drive.notConnected'))
    return
  }
  try {
    const id = await withNotificationProgress(
      t('drive.progressOpenFolder'),
      () => ensureFolder()
    )
    window.open(
      `https://drive.google.com/drive/folders/${id}`,
      '_blank',
      'noopener'
    )
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    notify('error', t('drive.syncFailed', { detail }))
  }
}

// --- 変更履歴（revisions） ---
//
// revisions.list / get / update はいずれもdrive.fileスコープで使える
// （公式リファレンスの認可スコープ一覧に含まれる）。ただし履歴への
// アクセスにはファイルへのowner / organizer / fileOrganizer / writer
// ロールが必要で、閲覧のみで共有されたPicker選択ファイルでは失敗し得る。
// 通常ファイル（blob）の旧版ダウンロードはkeepForever=trueの版のみ
// 可能で、未固定の版は取得前にkeepForeverを立てる（＝保持固定される）。
// 未固定の旧版は通常30日で自動削除され、未固定が100件あると
// それより早く消えることもある。keepForeverは1ファイル最大200件で
// ストレージ容量を消費する。Googleネイティブ形式は履歴も含め
// 読み書きブロック対象（エクスポート取得もしない）。

interface Revision {
  id: string
  modifiedTime?: string
  size?: string
  mimeType?: string
  keepForever?: boolean
  md5Checksum?: string
  lastModifyingUser?: { displayName?: string }
}

async function listRevisions(fileId: string): Promise<Revision[]> {
  const revisions: Revision[] = []
  let pageToken: string | undefined
  do {
    const url =
      `${DRIVE_API}/files/${fileId}/revisions?pageSize=100` +
      '&fields=nextPageToken,revisions(id,modifiedTime,size,mimeType,keepForever,md5Checksum,lastModifyingUser)' +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '')
    const page = await driveJson<{
      revisions: Revision[]
      nextPageToken?: string
    }>(url)
    revisions.push(...page.revisions)
    pageToken = page.nextPageToken
  } while (pageToken)
  return revisions
}

async function setKeepForever(
  fileId: string,
  revisionId: string,
  keep: boolean
): Promise<void> {
  await driveJson(`${DRIVE_API}/files/${fileId}/revisions/${revisionId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepForever: keep })
  })
}

async function downloadRevision(
  file: { id: string; mimeType: string; name?: string },
  revision: Revision
): Promise<Uint8Array> {
  if (isNativeMime(file.mimeType)) {
    throw nativeBlockedError(file.name ?? file.id)
  }
  if (!revision.keepForever) {
    // blob旧版はkeepForeverでないとダウンロードできない仕様のため、
    // 取得前に保持固定する
    await setKeepForever(file.id, revision.id, true)
    log('旧版取得のためkeepForeverを設定しました')
  }
  const response = await driveFetch(
    `${DRIVE_API}/files/${file.id}/revisions/${revision.id}?alt=media`
  )
  return new Uint8Array(await response.arrayBuffer())
}

interface HistoryTarget {
  id: string
  name: string
  mimeType: string
  /** 専用フォルダ内の相対パス。Picker選択ファイルはnull */
  rel: string | null
}

async function historyCommand(presetRel?: string): Promise<void> {
  try {
    let target: HistoryTarget | null = null
    if (presetRel && tokenValid()) {
      target = await withNotificationProgress(
        t('drive.progressHistory'),
        async () => {
          const rootId = await ensureFolder()
          const remote = cachedRemote ?? (await listRemoteTree(rootId))
          cachedRemote = remote
          const file = remote.files.get(presetRel)
          return file
            ? {
                id: file.id,
                name: file.name,
                mimeType: file.mimeType,
                rel: presetRel
              }
            : null
        }
      )
    }
    if (!target && tokenValid()) {
      const remote = await withNotificationProgress(
        t('drive.progressHistory'),
        async () => listRemoteTree(await ensureFolder())
      )
      const items: Array<vscode.QuickPickItem & { target?: HistoryTarget }> =
        [...remote.files.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([rel, file]) => ({
            label: rel,
            target: { id: file.id, name: file.name, mimeType: file.mimeType, rel }
          }))
      items.push({ label: t('drive.historyViaPicker') })
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: t('drive.historyPickFile')
      })
      if (!picked) return
      target = picked.target ?? null
    }
    if (!target) {
      const result = await openAuthPage('picker')
      await setToken(result.token)
      if (result.cancelled || !result.docs || result.docs.length === 0) return
      const doc = result.docs[0]
      target = { id: doc.id, name: doc.name, mimeType: doc.mimeType, rel: null }
    }

    if (isNativeMime(target.mimeType)) {
      notify('warning', 
        t('drive.nativeBlocked', { name: target.name })
      )
      return
    }
    const revisions = await withNotificationProgress(
      t('drive.progressHistory'),
      () => listRevisions(target.id)
    )
    if (revisions.length === 0) {
      notify('info', t('drive.historyNone'))
      return
    }
    const newestFirst = [...revisions].reverse()
    const revisionItems = newestFirst.map((revision, index) => {
      const time = revision.modifiedTime
        ? new Date(revision.modifiedTime).toLocaleString()
        : revision.id
      const notes = [
        index === 0 ? t('drive.historyLatest') : '',
        revision.keepForever ? t('drive.historyKeepForever') : '',
        revision.size ? `${revision.size} B` : '',
        revision.lastModifyingUser?.displayName ?? ''
      ]
        .filter(Boolean)
        .join(' / ')
      return { label: time, description: notes, revision, time }
    })
    const pickedRevision = await vscode.window.showQuickPick(revisionItems, {
      placeHolder: t('drive.historyPickRevision', { name: target.name })
    })
    if (!pickedRevision) return
    const { revision, time } = pickedRevision

    const actions: Array<vscode.QuickPickItem & { action: string }> = [
      { label: t('drive.historyActionRestore'), action: 'restore' },
      { label: t('drive.historyActionCopy'), action: 'copy' },
      revision.keepForever
        ? { label: t('drive.historyActionUnpin'), action: 'unpin' }
        : { label: t('drive.historyActionPin'), action: 'pin' }
    ]
    const pickedAction = await vscode.window.showQuickPick(actions, {
      placeHolder: `${target.name} @ ${time}`
    })
    if (!pickedAction) return

    if (pickedAction.action === 'pin' || pickedAction.action === 'unpin') {
      const keep = pickedAction.action === 'pin'
      await withNotificationProgress(t('drive.progressHistoryUpdate'), () =>
        setKeepForever(target.id, revision.id, keep)
      )
      notify('info', 
        keep ? t('drive.historyPinned') : t('drive.historyUnpinned')
      )
      return
    }

    const bytes = await withNotificationProgress(
      t('drive.progressHistoryDownload', { name: target.name }),
      () => downloadRevision(target, revision)
    )
    await ensureLocalDir()
    const baseName = target.rel ?? target.name.split('/').pop() ?? target.name
    if (pickedAction.action === 'restore') {
      const choice = await vscode.window.showWarningMessage(
        t('drive.historyConfirmRestore', { name: baseName, time }),
        t('drive.overwrite'),
        t('drive.skip')
      )
      if (choice !== t('drive.overwrite')) return
      await writeBytes(`${DRIVE_LOCAL_DIR}/${baseName}`, bytes)
      log(`履歴から復元: ${baseName} @ ${time}`)
      notify('info', 
        t('drive.historyRestored', { name: baseName, time })
      )
    } else {
      const stamp = (revision.modifiedTime ?? '')
        .replace(/[^0-9]/g, '')
        .slice(0, 14)
      const dot = baseName.lastIndexOf('.')
      const copyName =
        dot > 0
          ? `${baseName.slice(0, dot)}.rev-${stamp}${baseName.slice(dot)}`
          : `${baseName}.rev-${stamp}`
      await writeBytes(`${DRIVE_LOCAL_DIR}/${copyName}`, bytes)
      log(`履歴をコピー保存: ${copyName} @ ${time}`)
      notify('info', 
        t('drive.historyCopied', { name: copyName })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`変更履歴失敗: ${detail}`)
    notify('error', t('drive.historyFailed', { detail }))
  }
  updateStatus()
}

// --- ソース管理（SCM）view・Timeline ---
//
// git SCMと並ぶプロバイダ（id: google-drive）として、同期対象の
// 変更状態を 競合 / ローカル変更 / Drive側更新 / 未同期 のグループで
// 表示する。状態判定は同期本体と同じ基準状態（localStorage）との
// 比較で、Drive側一覧は接続・同期・手動更新時に取得してキャッシュし、
// ローカル変更時はキャッシュに対して再判定する。
// ファイルのTimelineにはrevisionsを新しい順に出し、クリックで
// 旧版⇔ローカルの差分、コンテキストメニューで復元／コピー保存／
// keepForever切替ができる。monaco-vscode-api 41のvscode.d.tsに
// scm.createSourceControlとworkspace.registerTimelineProviderの
// 両方があり、実機（ヘッドレスChrome）でも登録できることを確認済み。

const CONTENT_SCHEME = 'code-static-drive'

type ScmKind =
  | 'conflict'
  | 'autoMergeable'
  | 'localModified'
  | 'localDeleted'
  | 'remoteModified'
  | 'remoteDeleted'
  | 'newLocal'
  | 'newRemote'
  | 'nativeBlocked'

interface DriveResourceState extends vscode.SourceControlResourceState {
  rel: string
  kind: ScmKind
}

let driveScm: vscode.SourceControl | null = null
let scmGroups: Record<
  'conflicts' | 'local' | 'remote' | 'unsynced',
  vscode.SourceControlResourceGroup
> | null = null
let cachedRemote: RemoteTree | null = null
let scmRefreshTimer: ReturnType<typeof setTimeout> | null = null
let scmReconcileTimer: ReturnType<typeof setTimeout> | null = null
const timelineEmitter = new vscode.EventEmitter<
  vscode.Uri | vscode.Uri[] | undefined
>()
/** Timeline項目ID -> 対象（コンテキストメニュー用） */
const revisionTargets = new Map<
  string,
  { target: HistoryTarget; revision: Revision }
>()

/** マージエディタのinput1用ローカル内容スナップショット（id -> 本文） */
const localSnapshots = new Map<string, string>()

function contentUri(
  file: { id: string; mimeType: string },
  rel: string,
  revisionId?: string
): vscode.Uri {
  return vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${rel}`,
    query: new URLSearchParams({
      fileId: file.id,
      mimeType: file.mimeType,
      ...(revisionId ? { revisionId } : {})
    }).toString()
  })
}

function kindLabel(kind: ScmKind): string {
  switch (kind) {
    case 'conflict':
      return t('drive.scmConflict')
    case 'autoMergeable':
      return t('drive.scmAutoMergeable')
    case 'localModified':
      return t('drive.scmLocalModified')
    case 'localDeleted':
      return t('drive.scmLocalDeleted')
    case 'remoteModified':
      return t('drive.scmRemoteModified')
    case 'remoteDeleted':
      return t('drive.scmRemoteDeleted')
    case 'newLocal':
      return t('drive.scmNewLocal')
    case 'newRemote':
      return t('drive.scmNewRemote')
    case 'nativeBlocked':
      return t('drive.scmNativeBlocked')
  }
}

function makeResource(rel: string, kind: ScmKind): DriveResourceState {
  return {
    rel,
    kind,
    resourceUri: vscode.Uri.file(`${DRIVE_LOCAL_DIR}/${rel}`),
    decorations: {
      tooltip: kindLabel(kind),
      strikeThrough: kind === 'localDeleted' || kind === 'remoteDeleted'
    },
    command:
      kind === 'nativeBlocked'
        ? {
            command: 'code-static.drive.nativeBlockedNotice',
            title: t('drive.scmNativeBlocked'),
            arguments: [rel]
          }
        : kind === 'conflict'
          ? {
              command: 'code-static.drive.openMerge',
              title: t('cmd.driveOpenMerge'),
              arguments: [rel]
            }
          : {
              command: 'code-static.drive.openDiff',
              title: t('drive.scmDiffTitle', { file: rel }),
              arguments: [rel]
            }
  }
}

// SCM更新の競合防止（2026-12-16実機で複数回発生）。
// - 更新は直列化し、実行中に来た要求は完了後にもう1回走らせる。
//   並行に走らせると、古い基準状態・古い一覧で始まった更新が
//   後から完了して「ローカル変更」等を上書き表示する
// - 同期中は更新しない。同期途中のローカル／基準状態／Drive側
//   一覧は互いに不整合で、全件「ローカルで削除」等の誤表示になる。
//   要求は保留し、同期完了時の更新でまとめて反映する
// - 世代番号でも最新でない更新の結果を捨てる（直列化の保険）
let scmRefreshGeneration = 0
/** 直近のSCM件数（アクションボタンのラベル／有効判定用） */
let scmCounts = { conflicts: 0, local: 0, remote: 0, unsynced: 0, native: 0 }

/**
 * 本家VSCode gitと同じ大きなアクションボタン（提案API
 * scmActionButton。manifestのenabledApiProposalsで有効化）。
 * 接続中は状態によらず「同期」を主ボタンにし（2026-12-17
 * ユーザー指示。アップロード待ち件数で主操作を切り替えない）、
 * アップロード単独操作はドロップダウン側へ置く。件数は
 * 同期対象（ローカル変更＋未同期＋Drive側更新）として
 * ラベルに出し、競合がある場合は競合件数を優先表示する
 * （同期とも競合は上書きせず残す既存仕様）。
 * 未接続時は同期できないため「接続」を主ボタンに維持する。
 */
function updateDriveActionButton(): void {
  if (!driveScm) return
  const saveCommand: vscode.Command = {
    command: 'code-static.drive.save',
    title: t('drive.actionUpload')
  }
  const syncCommand: vscode.Command = {
    command: 'code-static.drive.sync',
    title: t('drive.actionSync')
  }
  const refreshCommand: vscode.Command = {
    command: 'code-static.drive.refreshScm',
    title: t('cmd.driveRefreshScm')
  }
  if (syncing) {
    driveScm.actionButton = {
      command: { ...syncCommand, title: `$(sync~spin) ${t('drive.actionSyncing')}` },
      enabled: false
    }
    return
  }
  if (!tokenValid()) {
    driveScm.actionButton = {
      command: {
        command: 'code-static.drive.connect',
        title: `$(cloud) ${t('drive.actionConnect')}`
      },
      enabled: true
    }
    return
  }
  const pendingCount = scmCounts.local + scmCounts.unsynced + scmCounts.remote
  driveScm.actionButton = {
    command: {
      ...syncCommand,
      title:
        scmCounts.conflicts > 0
          ? `$(sync) ${t('drive.actionSyncConflict', { count: scmCounts.conflicts })}`
          : pendingCount > 0
            ? `$(sync) ${t('drive.actionSyncCount', { count: pendingCount })}`
            : `$(sync) ${t('drive.actionSync')}`
    },
    secondaryCommands: [[saveCommand], [refreshCommand]],
    enabled: true
  }
}
let scmRefreshRunning = false
let scmRefreshPending: boolean | null = null
/** 手動更新の進捗通知を、キューされた更新の完了まで保つための待ち手 */
let scmRefreshWaiters: Array<() => void> = []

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
    // syncing中は同期完了後のscheduleScmRefreshで待ち手を解消する
  }
}

async function refreshScmInner(fetchRemote: boolean): Promise<void> {
  if (!driveScm || !scmGroups) return
  const generation = ++scmRefreshGeneration
  if (!tokenValid()) {
    for (const group of Object.values(scmGroups)) group.resourceStates = []
    driveScm.count = 0
    driveScm.statusBarCommands = [
      {
        command: 'code-static.drive.connect',
        title: t('drive.statusDisconnected')
      }
    ]
    scmCounts = { conflicts: 0, local: 0, remote: 0, unsynced: 0, native: 0 }
    updateDriveActionButton()
    return
  }
  try {
    const rootId = await ensureFolder()
    if (fetchRemote || !cachedRemote) {
      const fetched = await listRemoteTree(rootId)
      if (generation !== scmRefreshGeneration) return
      cachedRemote = fetched
    }
    const remote = cachedRemote
    const baseline = loadBaseline(rootId)
    const local = await listLocalTree()
    if (generation !== scmRefreshGeneration) return
    const groups: Record<string, DriveResourceState[]> = {
      conflicts: [],
      local: [],
      remote: [],
      unsynced: []
    }
    const rels = new Set<string>([
      ...local.keys(),
      ...remote.files.keys(),
      ...Object.keys(baseline.entries)
    ])
    for (const rel of remote.native) {
      rels.delete(rel)
      groups.unsynced.push(makeResource(rel, 'nativeBlocked'))
    }
    await loadGdignore()
    for (const rel of [...rels]) {
      if (isGdignored(rel)) rels.delete(rel)
    }
    // 両側変更は、自動マージ可能なら競合ではなくローカル変更側に
    // 出す（同期／アップロードで自動マージされる）。判定は内容取得が
    // 必要なためキャッシュし、未判定分だけ並行に調べる
    const mergeable = new Map<string, boolean>()
    await Promise.all(
      [...rels].map(async (rel) => {
        const l = local.get(rel)
        const r = remote.files.get(rel)
        const b = baseline.entries[rel]
        if (!l || !r) return
        const localChanged = !b || l.hash !== b.localHash
        const remoteChanged = !b || (r.md5Checksum ?? '') !== b.remoteMd5
        if (!localChanged || !remoteChanged) return
        const key = `${rel}|${l.hash}|${r.md5Checksum ?? ''}|${b?.remoteMd5 ?? ''}`
        const cached = autoMergeVerdicts.get(key)
        if (cached != null) {
          mergeable.set(rel, cached)
          return
        }
        const [localBytes, remoteBytes] = await Promise.all([
          readLocal(rel),
          downloadFile(r)
        ]).catch(() => [null, null] as const)
        if (!localBytes || !remoteBytes) return
        if (bytesEqual(localBytes, remoteBytes)) {
          mergeable.set(rel, true)
          autoMergeVerdicts.set(key, true)
          return
        }
        const merged = await tryAutoMerge(
          rel,
          r,
          b,
          l.hash,
          localBytes,
          remoteBytes
        ).catch(() => null)
        mergeable.set(rel, merged != null)
      })
    )
    if (generation !== scmRefreshGeneration) return
    for (const rel of [...rels].sort()) {
      const l = local.get(rel)
      const r = remote.files.get(rel)
      const b = baseline.entries[rel]
      let kind: ScmKind | null = null
      let group = ''
      if (l && r) {
        const localChanged = !b || l.hash !== b.localHash
        const remoteChanged = !b || (r.md5Checksum ?? '') !== b.remoteMd5
        if (localChanged && remoteChanged) {
          if (mergeable.get(rel)) {
            kind = 'autoMergeable'
            group = 'local'
          } else {
            kind = 'conflict'
            group = 'conflicts'
          }
        } else if (localChanged) {
          kind = 'localModified'
          group = 'local'
        } else if (remoteChanged) {
          kind = 'remoteModified'
          group = 'remote'
        }
      } else if (l && !r) {
        if (!b) {
          kind = 'newLocal'
          group = 'unsynced'
        } else if (l.hash === b.localHash) {
          kind = 'remoteDeleted'
          group = 'remote'
        } else {
          kind = 'conflict'
          group = 'conflicts'
        }
      } else if (!l && r) {
        if (!b) {
          kind = 'newRemote'
          group = 'unsynced'
        } else if ((r.md5Checksum ?? '') === b.remoteMd5) {
          kind = 'localDeleted'
          group = 'local'
        } else {
          kind = 'conflict'
          group = 'conflicts'
        }
      }
      if (kind) groups[group].push(makeResource(rel, kind))
    }
    scmGroups.conflicts.resourceStates = groups.conflicts
    scmGroups.local.resourceStates = groups.local
    scmGroups.remote.resourceStates = groups.remote
    scmGroups.unsynced.resourceStates = groups.unsynced
    driveScm.count =
      groups.conflicts.length +
      groups.local.length +
      groups.remote.length +
      groups.unsynced.length
    scmCounts = {
      conflicts: groups.conflicts.length,
      local: groups.local.length,
      remote: groups.remote.length,
      // Googleネイティブ形式は読み書き対象外のため
      // アップロード件数には数えない
      unsynced: groups.unsynced.filter((r) => r.kind !== 'nativeBlocked').length,
      native: groups.unsynced.filter((r) => r.kind === 'nativeBlocked').length
    }
    updateDriveActionButton()
    driveScm.statusBarCommands = [
      {
        command: 'code-static.drive.sync',
        title: t('drive.statusConnected'),
        tooltip: configuredFolderName()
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

// --- 競合マージ ---
//
// VSCode標準の3-wayマージエディタは使える。monaco-vscode-api 41の
// apiパッケージ単体にはinput/modelしか無いが、workbench overrideが
// 依存するview-commonパッケージにmergeEditor.contribution（ビュー・
// コマンド・resolver）が含まれ、既に読み込まれている（実測）。
// 開くコマンドは `_open.mergeEditor` で、引数は
// { base, input1: {uri,title}, input2: {uri,title}, output }。
// 基準（共通祖先）は保持していないが、基準状態のremoteMd5と一致する
// Drive revisionを特定して取得できるため、保存追加なしで3者表示
// できる。基準revisionが見つからない場合（保持期間切れ・基準なし）
// は従来の差分エディタ＋採用ボタンへフォールバックする。
// input1は結果ファイルと同一URIにするとモデルを共有してしまうため、
// ローカル内容のスナップショットを仮想ドキュメントで渡す。
// vscode.merge-conflict拡張（競合マーカー用CodeLens）も検討したが、
// マーカー入り一時ファイルの生成・書き戻しが必要で、標準マージ
// エディタが使える以上そちらが劣るため採用しない。

async function resolveConflict(
  rel: string,
  choice: 'local' | 'remote'
): Promise<void> {
  if (!tokenValid()) return
  return withNotificationProgress(
    t('drive.progressResolve', { name: rel }),
    () => resolveConflictInner(rel, choice)
  )
}

async function resolveConflictInner(
  rel: string,
  choice: 'local' | 'remote'
): Promise<void> {
  const rootId = await ensureFolder()
  if (!cachedRemote) cachedRemote = await listRemoteTree(rootId)
  const remoteFile = cachedRemote.files.get(rel)
  const baseline = loadBaseline(rootId)
  if (!remoteFile) {
    notify('warning', 
      t('drive.mergeNotConflict', { name: rel })
    )
    return
  }
  if (choice === 'remote') {
    const bytes = await downloadFile(remoteFile)
    await writeBytes(`${DRIVE_LOCAL_DIR}/${rel}`, bytes)
    baseline.entries[rel] = {
      id: remoteFile.id,
      localHash: await sha256Hex(bytes),
      remoteMd5: remoteFile.md5Checksum ?? ''
    }
    saveBaseline(baseline)
    notify('info', 
      t('drive.mergeResolvedRemote', { name: rel })
    )
  } else {
    // 基準のDrive側md5を現在値へ進め、ローカル側だけ変更ありの
    // 状態にする。次回アップロード／同期でローカルが上書きする
    baseline.entries[rel] = {
      id: remoteFile.id,
      localHash: '',
      remoteMd5: remoteFile.md5Checksum ?? ''
    }
    saveBaseline(baseline)
    notify('info', 
      t('drive.mergeResolvedLocal', { name: rel })
    )
  }
  log(`競合解消（${choice}採用）: ${rel}`)
  lastConflicts = lastConflicts.filter((c) => c !== rel)
  conflictCount = lastConflicts.length
  updateStatus()
  scheduleScmRefresh(false)
}

async function openMergeFallback(rel: string): Promise<void> {
  await openDiffCommand(rel)
  const choice = await vscode.window.showInformationMessage(
    t('drive.mergePrompt', { name: rel }),
    t('drive.mergeKeepLocal'),
    t('drive.mergeKeepRemote')
  )
  if (choice === t('drive.mergeKeepLocal')) {
    await resolveConflict(rel, 'local')
  } else if (choice === t('drive.mergeKeepRemote')) {
    await resolveConflict(rel, 'remote')
  }
}

async function openMergeCommand(rel: string): Promise<void> {
  if (!rel || !tokenValid()) return
  // 基準revision特定までのHTTP取得は進捗通知で包む
  // （マージエディタ表示後の採用確認プロンプトは含めない）
  const prepared = await withNotificationProgress(
    t('drive.progressMerge'),
    async () => {
      const rootId = await ensureFolder()
      if (!cachedRemote) cachedRemote = await listRemoteTree(rootId)
      const remoteFile = cachedRemote.files.get(rel)
      const baseline = loadBaseline(rootId)
      const baseMd5 = baseline.entries[rel]?.remoteMd5
      if (!remoteFile || !baseMd5) return null
      const revisions = await listRevisions(remoteFile.id)
      const baseRevision = [...revisions]
        .reverse()
        .find((r) => r.md5Checksum && r.md5Checksum === baseMd5)
      if (!baseRevision) {
        log(`基準revisionが見つからないため差分表示へ: ${rel}`)
        return null
      }
      // バイナリはマージエディタ対象外
      let localText: string
      try {
        localText = new TextDecoder('utf-8', { fatal: true }).decode(
          await readLocal(rel)
        )
      } catch {
        return null
      }
      return { remoteFile, baseRevision, localText }
    }
  )
  if (!prepared) {
    await openMergeFallback(rel)
    return
  }
  const { remoteFile, baseRevision, localText } = prepared
  const snapshotId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  localSnapshots.set(snapshotId, localText)
  const localSnapshotUri = vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${rel}`,
    query: new URLSearchParams({ snapshotId }).toString()
  })
  const name = rel.split('/').pop() ?? rel
  await vscode.commands.executeCommand('_open.mergeEditor', {
    base: contentUri(remoteFile, rel, baseRevision.id).toString(),
    input1: {
      uri: localSnapshotUri.toString(),
      title: t('drive.mergeInputLocal', { name })
    },
    input2: {
      uri: contentUri(remoteFile, rel).toString(),
      title: t('drive.mergeInputRemote', { name })
    },
    output: vscode.Uri.file(`${DRIVE_LOCAL_DIR}/${rel}`).toString()
  })
  log(`マージエディタを開きました: ${rel}`)
  const choice = await vscode.window.showInformationMessage(
    t('drive.mergeEditorPrompt', { name: rel }),
    t('drive.mergeEditorDone'),
    t('drive.mergeKeepRemote')
  )
  if (choice === t('drive.mergeEditorDone')) {
    await resolveConflict(rel, 'local')
  } else if (choice === t('drive.mergeKeepRemote')) {
    await resolveConflict(rel, 'remote')
  }
}

async function openDiffCommand(rel: string): Promise<void> {
  const localUri = vscode.Uri.file(`${DRIVE_LOCAL_DIR}/${rel}`)
  const remoteFile = cachedRemote?.files.get(rel)
  if (!remoteFile || !tokenValid()) {
    await vscode.window.showTextDocument(localUri)
    return
  }
  const exists = await zenfsPromises
    .stat(`${DRIVE_LOCAL_DIR}/${rel}`)
    .then(() => true)
    .catch(() => false)
  if (!exists) {
    await vscode.window.showTextDocument(contentUri(remoteFile, rel))
    return
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    contentUri(remoteFile, rel),
    localUri,
    t('drive.scmDiffTitle', { file: rel.split('/').pop() ?? rel })
  )
}

function relFromUri(uri: vscode.Uri): string | null {
  if (uri.scheme !== 'file') return null
  for (const root of [DRIVE_LOCAL_DIR, DRIVE_LOCAL_DIR_DISPLAY]) {
    if (uri.path.startsWith(`${root}/`)) return uri.path.slice(root.length + 1)
  }
  return null
}

async function restoreRevisionTarget(
  entry: { target: HistoryTarget; revision: Revision },
  asCopy: boolean
): Promise<void> {
  const { target, revision } = entry
  const time = revision.modifiedTime
    ? new Date(revision.modifiedTime).toLocaleString()
    : revision.id
  if (isNativeMime(target.mimeType)) {
    notify('warning', 
      t('drive.nativeBlocked', { name: target.name })
    )
    return
  }
  const bytes = await withNotificationProgress(
    t('drive.progressHistoryDownload', { name: target.name }),
    () => downloadRevision(target, revision)
  )
  const baseName = target.rel ?? target.name.split('/').pop() ?? target.name
  if (!asCopy) {
    const choice = await vscode.window.showWarningMessage(
      t('drive.historyConfirmRestore', { name: baseName, time }),
      t('drive.overwrite'),
      t('drive.skip')
    )
    if (choice !== t('drive.overwrite')) return
    await writeBytes(`${DRIVE_LOCAL_DIR}/${baseName}`, bytes)
    notify('info', 
      t('drive.historyRestored', { name: baseName, time })
    )
  } else {
    const stamp = (revision.modifiedTime ?? '').replace(/[^0-9]/g, '').slice(0, 14)
    const dot = baseName.lastIndexOf('.')
    const copyName =
      dot > 0
        ? `${baseName.slice(0, dot)}.rev-${stamp}${baseName.slice(dot)}`
        : `${baseName}.rev-${stamp}`
    await writeBytes(`${DRIVE_LOCAL_DIR}/${copyName}`, bytes)
    notify('info', 
      t('drive.historyCopied', { name: copyName })
    )
  }
  scheduleScmRefresh(false)
  refreshTimeline()
}

function revisionEntryFromItem(
  item: unknown
): { target: HistoryTarget; revision: Revision } | null {
  const id = (item as { id?: string } | undefined)?.id
  return id ? (revisionTargets.get(id) ?? null) : null
}

// --- Timelineビュー（自前ツリー） ---
// monaco-vscode-api 41にはTimelineのブラウザ側ビュー実装が含まれず
// （contrib/timelineはcommonのみ）、registerTimelineProviderだけでは
// エクスプローラーに何も表示されない（2026-12-16実機で確認）。
// そのためエクスプローラーへ自前のツリービューを出し、アクティブ
// ファイルのrevisionsを新しい順に表示する。項目のクリック・
// コンテキストメニューはTimeline項目と同じコマンドを使う。

class DriveTimelineItem extends vscode.TreeItem {
  constructor(label: string) {
    super(label, vscode.TreeItemCollapsibleState.None)
  }
}

const timelineTreeEmitter = new vscode.EventEmitter<
  DriveTimelineItem | undefined
>()

function refreshTimeline(): void {
  timelineTreeEmitter.fire(undefined)
}

const timelineTreeProvider: vscode.TreeDataProvider<DriveTimelineItem> = {
  onDidChangeTreeData: timelineTreeEmitter.event,
  getTreeItem: (item) => item,
  getChildren: async () => {
    const messageItem = (label: string) => {
      const item = new DriveTimelineItem(label)
      item.iconPath = new vscode.ThemeIcon('cloud')
      return [item]
    }
    if (!tokenValid()) return messageItem(t('drive.timelineNotConnected'))
    const uri = vscode.window.activeTextEditor?.document.uri
    const rel = uri ? relFromUri(uri) : null
    if (!rel) return messageItem(t('drive.timelineNoFile'))
    try {
      const rootId = await ensureFolder()
      if (!cachedRemote) cachedRemote = await listRemoteTree(rootId)
      if (cachedRemote.native.has(rel)) {
        return messageItem(t('drive.scmNativeBlocked'))
      }
      const file = cachedRemote.files.get(rel)
      if (!file) return messageItem(t('drive.timelineNotSynced'))
      const revisions = await listRevisions(file.id)
      if (revisions.length === 0) return messageItem(t('drive.historyNone'))
      return [...revisions].reverse().map((revision, index) => {
        const time = revision.modifiedTime
          ? new Date(revision.modifiedTime)
          : new Date(0)
        const item = new DriveTimelineItem(time.toLocaleString())
        item.id = `${file.id}|${revision.id}`
        item.description = [
          index === 0 ? t('drive.historyLatest') : '',
          revision.keepForever ? t('drive.historyKeepForever') : '',
          revision.size ? `${revision.size} B` : '',
          revision.lastModifyingUser?.displayName ?? ''
        ]
          .filter(Boolean)
          .join(' / ')
        item.iconPath = new vscode.ThemeIcon('cloud')
        item.contextValue = 'driveRevision'
        item.command = {
          command: 'code-static.drive.openRevisionDiff',
          title: t('drive.scmRevisionDiffTitle', {
            file: rel,
            time: time.toLocaleString()
          }),
          arguments: [item.id]
        }
        revisionTargets.set(item.id, {
          target: {
            id: file.id,
            name: file.name,
            mimeType: file.mimeType,
            rel
          },
          revision
        })
        return item
      })
    } catch (e) {
      log(
        `Timeline取得失敗: ${e instanceof Error ? e.message : String(e)}`
      )
      return messageItem(t('drive.timelineFailed'))
    }
  }
}

export function registerDrive(api: typeof vscode): vscode.Disposable[] {
  vscodeApi = api
  output = api.window.createOutputChannel('code-static Drive')
  statusBar = api.window.createStatusBarItem(
    api.StatusBarAlignment.Left,
    90
  )
  statusBar.tooltip = 'Google Drive'
  updateStatus()
  restartAutoTimer()

  driveScm = api.scm.createSourceControl(
    'google-drive',
    'Google Drive',
    api.Uri.file(DRIVE_LOCAL_DIR)
  )
  driveScm.inputBox.visible = false
  updateDriveActionButton()
  // エディタ左ガターの変更行マーカー（gitと同じquickDiff）。
  // 基準はDrive側の現在内容（通常は最後に同期した内容と一致）。
  // Driveに無い同期対象ファイルは空を基準にして全行「追加」表示に
  // する。gitプロバイダとは別プロバイダとして共存し、ガターの
  // 表示切替メニュー（SCMQuickDiffDecorations）で個別に切れる。
  driveScm.quickDiffProvider = {
    provideOriginalResource: (uri) => {
      const rel = relFromUri(uri)
      if (!rel || !tokenValid() || !cachedRemote) return undefined
      if (isGdignored(rel)) return undefined
      if (cachedRemote.native.has(rel)) return undefined
      const remoteFile = cachedRemote.files.get(rel)
      if (remoteFile) return contentUri(remoteFile, rel)
      return contentUri({ id: '', mimeType: 'text/plain' }, rel)
    }
  }
  scmGroups = {
    conflicts: driveScm.createResourceGroup(
      'drive-conflicts',
      t('drive.scmConflicts')
    ),
    local: driveScm.createResourceGroup('drive-local', t('drive.scmLocal')),
    remote: driveScm.createResourceGroup(
      'drive-remote',
      t('drive.scmRemote')
    ),
    unsynced: driveScm.createResourceGroup(
      'drive-unsynced',
      t('drive.scmUnsynced')
    )
  }
  for (const group of Object.values(scmGroups)) group.hideWhenEmpty = true
  void refreshScm(false)

  const disposables: vscode.Disposable[] = [
    output,
    statusBar,
    driveScm,
    // アカウントメニューからサインイン／サインアウトできるよう
    // 認証プロバイダとして登録する（manifestの
    // contributes.authenticationと対）
    api.authentication.registerAuthenticationProvider(
      DRIVE_AUTH_PROVIDER_ID,
      t('drive.accountProviderLabel'),
      driveAuthProvider,
      { supportsMultipleAccounts: false }
    ),
    api.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, {
      provideTextDocumentContent: async (uri) => {
        const params = new URLSearchParams(uri.query)
        const file = {
          id: params.get('fileId') ?? '',
          mimeType: params.get('mimeType') ?? ''
        }
        const snapshotId = params.get('snapshotId')
        if (snapshotId) return localSnapshots.get(snapshotId) ?? ''
        const revisionId = params.get('revisionId')
        // fileId空は「Driveに無いファイル」の空基準（quickDiff用）
        if (!file.id) return ''
        const bytes = revisionId
          ? await downloadRevision(file, { id: revisionId })
          : await downloadFile(file)
        return new TextDecoder().decode(bytes)
      }
    }),
    api.workspace.registerTimelineProvider(
      'code-static.drive',
      'Google Drive',
      'file',
      {
        onDidChangeTimeline: timelineEmitter.event,
        provideTimeline: async (uri) => {
          const rel = relFromUri(uri)
          if (!rel || !tokenValid()) return { items: [] }
          const rootId = await ensureFolder()
          if (!cachedRemote) cachedRemote = await listRemoteTree(rootId)
          const file = cachedRemote.files.get(rel)
          if (!file) return { items: [] }
          const revisions = await listRevisions(file.id)
          const items = [...revisions].reverse().map((revision, index) => {
            const time = revision.modifiedTime
              ? new Date(revision.modifiedTime)
              : new Date(0)
            const item = new api.TimelineItem(
              time.toLocaleString(),
              time.getTime()
            )
            item.id = `${file.id}|${revision.id}`
            item.description = [
              index === 0 ? t('drive.historyLatest') : '',
              revision.keepForever ? t('drive.historyKeepForever') : '',
              revision.size ? `${revision.size} B` : '',
              revision.lastModifyingUser?.displayName ?? ''
            ]
              .filter(Boolean)
              .join(' / ')
            item.iconPath = new api.ThemeIcon('cloud')
            item.contextValue = 'driveRevision'
            item.command = {
              command: 'code-static.drive.openRevisionDiff',
              title: t('drive.scmRevisionDiffTitle', {
                file: rel,
                time: time.toLocaleString()
              }),
              arguments: [item.id]
            }
            revisionTargets.set(item.id, {
              target: {
                id: file.id,
                name: file.name,
                mimeType: file.mimeType,
                rel
              },
              revision
            })
            return item
          })
          return { items }
        }
      }
    ),
    onVfsChange((path) => {
      if (
        path.startsWith(`${DRIVE_LOCAL_DIR}/`) ||
        path.startsWith(`${DRIVE_LOCAL_DIR_DISPLAY}/`)
      ) {
        scheduleScmRefresh(false)
        scheduleAutoSave()
      }
    }),
    api.commands.registerCommand('code-static.drive.connect', () =>
      connectCommand()
    ),
    api.commands.registerCommand('code-static.drive.disconnect', () =>
      disconnectCommand()
    ),
    // アカウントメニュー用（接続コマンドと同じ経路）
    api.commands.registerCommand('code-static.drive.signIn', () =>
      connectCommand()
    ),
    api.commands.registerCommand('code-static.drive.sync', () =>
      runSync(true)
    ),
    api.commands.registerCommand('code-static.drive.import', () =>
      importCommand()
    ),
    api.commands.registerCommand('code-static.drive.openFolder', () =>
      openFolderCommand()
    ),
    api.commands.registerCommand('code-static.drive.history', () =>
      historyCommand()
    ),
    api.commands.registerCommand('code-static.drive.save', () =>
      runSave(true)
    ),
    api.commands.registerCommand('code-static.drive.refreshScm', () =>
      withNotificationProgress(t('drive.progressRefresh'), () =>
        refreshScm(true)
      )
    ),
    api.window.registerTreeDataProvider(
      'code-static.driveTimeline',
      timelineTreeProvider
    ),
    api.window.onDidChangeActiveTextEditor(() => refreshTimeline()),
    api.commands.registerCommand('code-static.drive.refreshTimeline', () => {
      cachedRemote = null
      refreshTimeline()
    }),
    api.commands.registerCommand(
      'code-static.drive.nativeBlockedNotice',
      (rel: string) => {
        void api.window.showWarningMessage(
          t('drive.nativeBlocked', { name: rel })
        )
      }
    ),
    api.commands.registerCommand(
      'code-static.drive.openDiff',
      (rel: string) => openDiffCommand(rel)
    ),
    api.commands.registerCommand(
      'code-static.drive.openMerge',
      (arg?: DriveResourceState | string) =>
        openMergeCommand(typeof arg === 'string' ? arg : (arg?.rel ?? ''))
    ),
    api.commands.registerCommand(
      'code-static.drive.resolveConflictLocal',
      (arg?: DriveResourceState | string) =>
        resolveConflict(typeof arg === 'string' ? arg : (arg?.rel ?? ''), 'local')
    ),
    api.commands.registerCommand(
      'code-static.drive.resolveConflictRemote',
      (arg?: DriveResourceState | string) =>
        resolveConflict(
          typeof arg === 'string' ? arg : (arg?.rel ?? ''),
          'remote'
        )
    ),
    api.commands.registerCommand(
      'code-static.drive.historyForFile',
      (arg?: DriveResourceState | vscode.Uri) => {
        const rel =
          arg instanceof api.Uri
            ? relFromUri(arg)
            : (arg?.rel ?? relFromUri(api.window.activeTextEditor?.document.uri as vscode.Uri))
        return historyCommand(rel ?? undefined)
      }
    ),
    api.commands.registerCommand(
      'code-static.drive.openRevisionDiff',
      async (itemId: string) => {
        const entry = revisionTargets.get(itemId)
        if (!entry?.target.rel) return
        const rel = entry.target.rel
        const time = entry.revision.modifiedTime
          ? new Date(entry.revision.modifiedTime).toLocaleString()
          : entry.revision.id
        await api.commands.executeCommand(
          'vscode.diff',
          contentUri(entry.target, rel, entry.revision.id),
          api.Uri.file(`${DRIVE_LOCAL_DIR}/${rel}`),
          t('drive.scmRevisionDiffTitle', {
            file: rel.split('/').pop() ?? rel,
            time
          })
        )
      }
    ),
    api.commands.registerCommand(
      'code-static.drive.restoreRevision',
      async (item: unknown) => {
        const entry = revisionEntryFromItem(item)
        if (entry) await restoreRevisionTarget(entry, false)
      }
    ),
    api.commands.registerCommand(
      'code-static.drive.copyRevision',
      async (item: unknown) => {
        const entry = revisionEntryFromItem(item)
        if (entry) await restoreRevisionTarget(entry, true)
      }
    ),
    api.commands.registerCommand(
      'code-static.drive.pinRevision',
      async (item: unknown) => {
        const entry = revisionEntryFromItem(item)
        if (!entry) return
        const keep = !entry.revision.keepForever
        try {
          await withNotificationProgress(
            t('drive.progressHistoryUpdate'),
            () => setKeepForever(entry.target.id, entry.revision.id, keep)
          )
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e)
          void api.window.showErrorMessage(
            t('drive.historyFailed', { detail })
          )
          return
        }
        entry.revision.keepForever = keep
        timelineEmitter.fire(undefined)
        refreshTimeline()
        void api.window.showInformationMessage(
          keep ? t('drive.historyPinned') : t('drive.historyUnpinned')
        )
      }
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.drive')) {
        folderId = null
        folderNameCache = ''
        cachedRemote = null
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
        if (scmReconcileTimer) clearTimeout(scmReconcileTimer)
        scmReconcileTimer = null
        if (expiryTimer) clearTimeout(expiryTimer)
        expiryTimer = null
        driveScm = null
        scmGroups = null
        cachedRemote = null
        token = null
        sessionAccount = null
        vscodeApi = null
      }
    }
  ]
  // 保存済みトークンが失効前なら接続状態を復元する。
  // プロバイダ登録後に行い、復元セッションをアカウントメニューへ
  // onDidChangeSessionsで通知できるようにする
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

export function mobileDriveState(): MobileSyncState {
  return {
    connected: tokenValid(),
    syncing,
    conflicts: [...lastConflicts],
    account: sessionAccount?.label ?? null
  }
}

/** 保存済みトークンを復元して接続状態を返す（再認証なし） */
export async function mobileDriveInit(): Promise<MobileSyncState> {
  await restoreToken()
  updateStatus()
  return mobileDriveState()
}

/** 接続／再接続（認証専用ページポップアップ+BroadcastChannel） */
export async function mobileDriveConnect(): Promise<MobileSyncState> {
  await connectCommand()
  updateStatus()
  return mobileDriveState()
}

export async function mobileDriveSync(): Promise<MobileSyncState> {
  await runSync(true)
  return mobileDriveState()
}

export async function mobileDriveResolveConflict(
  rel: string,
  choice: 'local' | 'remote'
): Promise<MobileSyncState> {
  await resolveConflict(rel, choice)
  return mobileDriveState()
}
