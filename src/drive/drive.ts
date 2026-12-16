// Google Drive連携（drive.fileスコープ＋Google Picker）。
//
// 形は「IDEがDrive内に専用フォルダを作成し、ワークスペース
// （/home/user/workspace）配下をそのフォルダと同期する」方式。
// drive.fileでは既存フォルダのマウントはできず、Pickerで選んだ
// ファイルだけが個別に読めるため、既存ファイルの取り込みはPicker経由。
// 権限はOAuthクライアント単位なので、同一クライアントを使う
// code-static.pages.devとaokpc.github.ioでは専用フォルダを共有できる
// （トークンはオリジンごとに取得、メモリ保持のみ、約1時間で失効）。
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
// ローカルSHA-256とDrive側md5Checksum）をlocalStorageへ保持し、
// 両側で変更されたファイルは上書きせず競合として提示する。
// 削除は、反対側が基準から変わっていない場合のみ伝播する。
// 空フォルダは同期しない。.git / node_modules / __pycache__は除外。
// Googleネイティブ形式（ドキュメント等）はエクスポート変換して
// 取り込む（下記EXPORT_MAP）。逆方向の変換はしない。
import * as vscode from 'vscode'
import { currentLocale, t } from '../i18n'
import { REAL_WORKSPACE_DIR, deletePath, writeBytes, zenfsPromises } from '../core/vfs'
import { walkZenfs } from '../core/walk'

// ブラウザ用公開識別子（リファラー制限前提）。public/drive-auth.htmlと
// 同値に保つこと。ログ・デバッグ出力へ全文を出さない。
const CLIENT_ID =
  '146441366658-2bf30je43qoa96fgao70qk0u2bcbc044.apps.googleusercontent.com'
const PROJECT_NUMBER = '146441366658'
void CLIENT_ID
void PROJECT_NUMBER

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const BASELINE_KEY = 'browser-ide.drive.baseline.v1'
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])
/** multipartアップロードの上限（Drive API仕様は5MB）。超えたらresumable */
const MULTIPART_LIMIT = 4 * 1024 * 1024

/** Googleネイティブ形式のエクスポート先（mimeTypeと付与する拡張子） */
const EXPORT_MAP: Record<string, { mimeType: string; extension: string }> = {
  'application/vnd.google-apps.document': {
    mimeType: 'text/plain',
    extension: '.txt'
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'text/csv',
    extension: '.csv'
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/pdf',
    extension: '.pdf'
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'image/png',
    extension: '.png'
  }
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
let folderId: string | null = null
let folderNameCache = ''
let syncing = false
let conflictCount = 0
let autoTimer: ReturnType<typeof setInterval> | null = null
let expiryNotified = false

function log(line: string): void {
  output?.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`)
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('browser-ide.drive')
}

function configuredFolderName(): string {
  const name = config().get<string>('folderName', 'browser-ide').trim()
  return name === '' ? 'browser-ide' : name
}

function tokenValid(): boolean {
  return token != null && Date.now() < token.expiresAt
}

function updateStatus(): void {
  if (!statusBar) return
  if (syncing) {
    statusBar.text = t('drive.statusSyncing')
    statusBar.command = undefined
  } else if (conflictCount > 0) {
    statusBar.text = t('drive.statusConflict', { count: conflictCount })
    statusBar.command = 'browser-ide.drive.sync'
  } else if (tokenValid()) {
    statusBar.text = t('drive.statusConnected')
    statusBar.command = 'browser-ide.drive.sync'
  } else {
    statusBar.text = t('drive.statusDisconnected')
    statusBar.command = 'browser-ide.drive.connect'
  }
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
  const channel = new BroadcastChannel(`browser-ide-drive-${nonce}`)
  const url = new URL('drive-auth.html', window.location.href)
  url.searchParams.set('mode', mode)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('lang', currentLocale())
  // ユーザー操作の直後でないとポップアップがブロックされるため、
  // 呼び出し側はawaitを挟まずにここへ来ること
  const popup = window.open(
    url.toString(),
    'browser-ide-drive-auth',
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

function setToken(info: TokenInfo): void {
  token = {
    accessToken: info.accessToken,
    // 失効直前の競合を避けるため60秒早めに切れた扱いにする
    expiresAt: Date.now() + Math.max(0, info.expiresIn - 60) * 1000
  }
  expiryNotified = false
  updateStatus()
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
      token = null
      updateStatus()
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
    found.files.find((f) => f.appProperties?.browserIdeFolder === '1') ??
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
        appProperties: { browserIdeFolder: '1' }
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
}

async function listRemoteTree(rootId: string): Promise<RemoteTree> {
  const files = new Map<string, RemoteFile>()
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
      } else if (!files.has(rel)) {
        files.set(rel, child)
      } else {
        log(`同名ファイルが複数あるため1件だけ同期対象にします: ${rel}`)
      }
    }
  }
  return { files, folders }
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
    const boundary = `browser-ide-${crypto.randomUUID()}`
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
}): Promise<Uint8Array> {
  const exportAs = EXPORT_MAP[file.mimeType]
  const url = exportAs
    ? `${DRIVE_API}/files/${file.id}/export?mimeType=${encodeURIComponent(exportAs.mimeType)}`
    : `${DRIVE_API}/files/${file.id}?alt=media`
  const response = await driveFetch(url)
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

async function listLocalTree(): Promise<Map<string, LocalFile>> {
  const files = new Map<string, LocalFile>()
  for await (const entry of walkZenfs(REAL_WORKSPACE_DIR, EXCLUDE_DIRS)) {
    if (!entry.file) continue
    const bytes = new Uint8Array(
      await zenfsPromises.readFile(entry.path)
    )
    files.set(entry.rel, { hash: await sha256Hex(bytes), size: bytes.byteLength })
  }
  return files
}

async function readLocal(rel: string): Promise<Uint8Array> {
  return new Uint8Array(
    await zenfsPromises.readFile(`${REAL_WORKSPACE_DIR}/${rel}`)
  )
}

function loadBaseline(rootId: string): Baseline {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(BASELINE_KEY) ?? 'null'
    ) as Baseline | null
    if (parsed && parsed.folderId === rootId && parsed.entries) return parsed
  } catch {
    // 壊れた基準状態は捨てて初回同期として扱う
  }
  return { folderId: rootId, entries: {} }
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

// --- 同期本体 ---

interface SyncResult {
  uploaded: number
  downloaded: number
  deleted: number
  conflicts: string[]
}

async function syncNow(): Promise<SyncResult> {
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
    conflicts: []
  }
  const nextEntries: Record<string, BaselineEntry> = {}
  const rels = new Set<string>([
    ...local.keys(),
    ...remote.files.keys(),
    ...Object.keys(baseline.entries)
  ])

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
    await writeBytes(`${REAL_WORKSPACE_DIR}/${rel}`, bytes)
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
    result.uploaded++
    log(`アップロード: ${rel}`)
    await adopt(rel, uploaded, bytes)
  }

  for (const rel of [...rels].sort()) {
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
        await downloadToLocal(rel, r)
      } else {
        // 両側変更（または基準なしで両側に存在）: 内容が同じなら採用、
        // 違えば上書きせず競合として残す
        const [localBytes, remoteBytes] = await Promise.all([
          readLocal(rel),
          downloadFile(r)
        ])
        if (bytesEqual(localBytes, remoteBytes)) {
          await adopt(rel, r, localBytes)
        } else {
          result.conflicts.push(rel)
          if (b) nextEntries[rel] = b
          log(`競合（両側で変更、上書きしません）: ${rel}`)
        }
      }
    } else if (l && !r) {
      if (!b) {
        await uploadFromLocal(rel, null)
      } else if (l.hash === b.localHash) {
        // Drive側で削除され、ローカルは未変更: 削除を伝播
        await deletePath(`${REAL_WORKSPACE_DIR}/${rel}`)
        result.deleted++
        log(`ローカル削除（Drive側で削除済み）: ${rel}`)
      } else {
        result.conflicts.push(rel)
        nextEntries[rel] = b
        log(`競合（Drive側で削除・ローカル変更あり）: ${rel}`)
      }
    } else if (!l && r) {
      if (!b) {
        await downloadToLocal(rel, r)
      } else if ((r.md5Checksum ?? '') === b.remoteMd5) {
        await trashRemote(r.id)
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

  saveBaseline({ folderId: rootId, entries: nextEntries })
  return result
}

async function runSync(showDone: boolean): Promise<void> {
  if (syncing) return
  if (!tokenValid()) {
    if (showDone) {
      void vscode.window.showWarningMessage(
        token ? t('drive.tokenExpired') : t('drive.notConnected')
      )
    } else if (!expiryNotified) {
      expiryNotified = true
      void vscode.window.showWarningMessage(t('drive.tokenExpired'))
    }
    updateStatus()
    return
  }
  syncing = true
  updateStatus()
  try {
    const result = await syncNow()
    conflictCount = result.conflicts.length
    if (result.conflicts.length > 0) {
      void vscode.window.showWarningMessage(
        t('drive.syncConflicts', {
          count: result.conflicts.length,
          paths: result.conflicts.slice(0, 5).join(', ')
        })
      )
    } else if (showDone) {
      void vscode.window.showInformationMessage(
        t('drive.syncDone', {
          uploaded: result.uploaded,
          downloaded: result.downloaded,
          deleted: result.deleted
        })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`同期失敗: ${detail}`)
    void vscode.window.showErrorMessage(t('drive.syncFailed', { detail }))
  } finally {
    syncing = false
    updateStatus()
  }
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

async function connectCommand(): Promise<void> {
  try {
    const result = await openAuthPage('auth')
    setToken(result.token)
    await ensureFolder()
    log(`接続しました（専用フォルダ: ${configuredFolderName()}）`)
    void vscode.window.showInformationMessage(
      t('drive.connected', { folder: configuredFolderName() })
    )
    restartAutoTimer()
    await runSync(true)
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`接続失敗: ${detail}`)
    void vscode.window.showErrorMessage(detail)
    updateStatus()
  }
}

async function disconnectCommand(): Promise<void> {
  if (token) {
    // 失効はベストエフォート（失敗してもローカル側は切断する）
    await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `token=${encodeURIComponent(token.accessToken)}`
    }).catch(() => {})
  }
  token = null
  folderId = null
  folderNameCache = ''
  conflictCount = 0
  restartAutoTimer()
  updateStatus()
  log('接続を解除しました')
  void vscode.window.showInformationMessage(t('drive.disconnected'))
}

async function importCommand(): Promise<void> {
  let result: AuthPageResult
  try {
    result = await openAuthPage('picker')
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    void vscode.window.showErrorMessage(detail)
    return
  }
  setToken(result.token)
  if (result.cancelled || !result.docs || result.docs.length === 0) return
  let imported = 0
  try {
    for (const doc of result.docs) {
      const exportAs = EXPORT_MAP[doc.mimeType]
      let name = doc.name.split('/').pop() ?? doc.name
      if (exportAs && !name.toLowerCase().endsWith(exportAs.extension)) {
        name += exportAs.extension
      }
      const dest = `${REAL_WORKSPACE_DIR}/${name}`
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
      const bytes = await downloadFile(doc)
      await writeBytes(dest, bytes)
      imported++
      log(`取り込み: ${name}`)
    }
    if (imported > 0) {
      void vscode.window.showInformationMessage(
        t('drive.importDone', { count: imported })
      )
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log(`取り込み失敗: ${detail}`)
    void vscode.window.showErrorMessage(t('drive.importFailed', { detail }))
  }
  updateStatus()
}

async function openFolderCommand(): Promise<void> {
  if (!tokenValid()) {
    void vscode.window.showWarningMessage(t('drive.notConnected'))
    return
  }
  try {
    const id = await ensureFolder()
    window.open(
      `https://drive.google.com/drive/folders/${id}`,
      '_blank',
      'noopener'
    )
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    void vscode.window.showErrorMessage(t('drive.syncFailed', { detail }))
  }
}

export function registerDrive(api: typeof vscode): vscode.Disposable[] {
  output = api.window.createOutputChannel('Browser IDE Drive')
  statusBar = api.window.createStatusBarItem(
    api.StatusBarAlignment.Left,
    90
  )
  statusBar.tooltip = 'Google Drive'
  updateStatus()
  restartAutoTimer()
  return [
    output,
    statusBar,
    api.commands.registerCommand('browser-ide.drive.connect', () =>
      connectCommand()
    ),
    api.commands.registerCommand('browser-ide.drive.disconnect', () =>
      disconnectCommand()
    ),
    api.commands.registerCommand('browser-ide.drive.sync', () =>
      runSync(true)
    ),
    api.commands.registerCommand('browser-ide.drive.import', () =>
      importCommand()
    ),
    api.commands.registerCommand('browser-ide.drive.openFolder', () =>
      openFolderCommand()
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('browser-ide.drive')) {
        folderId = null
        folderNameCache = ''
        restartAutoTimer()
      }
    }),
    {
      dispose: () => {
        if (autoTimer) clearInterval(autoTimer)
        autoTimer = null
        token = null
      }
    }
  ]
}
