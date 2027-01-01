// プレビュー配信の実体（内蔵拡張 code-static.preview-server）。
//
// 配信セッション管理とファイル供給だけを担当し、UI（iframeパネル・
// 通知・フォルダ選択）は preview-ui.ts（code-static.preview-ui）が担当する。
// 両者は PreviewServerApi（拡張間API）で連携する。UI拡張を無効化しても
// 配信は止まらず、この拡張を無効化すると全セッションが停止する。
//
// ファイル供給層は2方式あり、設定 code-static.preview.hostUrl で切り替える:
// - 同一オリジン版（hostUrlが空）: IDEのSW（coi-serviceworker.js）が
//   ./preview/<id>/... へのリクエストを横取りし、IDEページへpostMessageで
//   ファイル内容を問い合わせてZenFSから読む。/workspace も /mnt 実フォルダも
//   そのまま配信でき、保存が即反映される。配信コンテンツのJSは
//   既定で拒否する（SWがCSPを付け、ライブリロードスクリプトだけ
//   nonceで通す）。設定
//   code-static.preview.sameOrigin.allowScripts を明示的に有効化した
//   場合のみJS実行を許可する（IDEと同一オリジンで動くため、
//   信頼できる自分のコード用）。
// - 別オリジン版（既定 https://code-static-prev-host.pages.dev/）: preview-host/ を
//   別ドメインに置き、IDEからpostMessageでファイル群を送って
//   プレビューホスト側のCache Storageへ格納し、そちらのSWが配信する。
//   配信コンテンツはIDEオリジンへアクセスできない。
//
// ファイル変更検知: onVfsChange（エディタ保存・シェル書き込み・git操作・
// /mnt外部変更ポーリングをすべて含む）を購読し、配信対象フォルダ配下の
// 変更だけをデバウンスして反映する。別オリジン版はスナップショット
// （path -> size/mtime）との差分だけを再同期し、新規作成・削除も反映する。
// 同一オリジン版は読み取りが都度ZenFS直結なので、ライブリロード通知のみ。
import { t } from '../i18n'
import { EXCLUDE_DIRS_KEEP_PYCACHE, SYNC_MAX_FILES } from '../core/limits'
import { walkZenfs } from '../core/walk'
import { parseJsonRecord } from '../core/validate'
import { bytesToBase64 } from '../core/bytes'
import * as vscode from 'vscode'
import { onVfsChange, zenfsPromises } from '../core/vfs'

const pfs = zenfsPromises
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const CHANGE_DEBOUNCE_MS = 300
/** #import= URL転送の上限（URL長制限のため。これを超えたら同一オリジン版で開く） */
const MAX_IMPORT_URL_BYTES = 700 * 1024

export interface PreviewSessionInfo {
  id: string
  root: string
  mode: 'same' | 'host'
  hostUrl: string
  url: string
  /** このセッションの表示でJS実行が許可されるか（別オリジン版は常にtrue）。 */
  scriptsAllowed: boolean
}

export interface PreviewStartOptions {
  /** 別オリジンホストを使わず同一オリジン版で開始する（フォールバック用）。 */
  forceSameOrigin?: boolean
  /** ホスト接続失敗時にこの時間だけ再接続を繰り返す（初回SW登録待ち）。 */
  waitForHostMs?: number
}

export interface PreviewExternalTarget {
  url: string
  /** 同一オリジン版に切り替えた等の注意書き（UIが表示する）。 */
  warning?: string
  /**
   * JS拒否中の同一オリジンURLで、iframe表示のみ許可されるため
   * 新規タブでは開けない（SWが403を返す）。UIは開かずに案内する。
   */
  iframeOnly?: boolean
}

/** 拡張間API。preview-ui拡張はこれ経由でのみ配信実体に触る。 */
export interface PreviewServerApi {
  start(root: string, options?: PreviewStartOptions): Promise<PreviewSessionInfo>
  stop(root: string): Promise<boolean>
  stopAll(): Promise<void>
  list(): PreviewSessionInfo[]
  get(root: string): PreviewSessionInfo | undefined
  /** 新規タブで開くためのURLを用意する（別オリジン版はフラグメント転送）。 */
  prepareExternal(session: PreviewSessionInfo): Promise<PreviewExternalTarget>
  onDidChangeSessions(
    listener: (sessions: PreviewSessionInfo[]) => void
  ): vscode.Disposable
  /** 変更検知で配信内容を更新したときに発火（UIの状態表示用）。 */
  onDidUpdateSession(
    listener: (session: PreviewSessionInfo) => void
  ): vscode.Disposable
}

/** 別オリジンホストへ接続・同期できなかった（UIがフォールバックを案内する）。 */
export class PreviewHostConnectionError extends Error {
  constructor(
    readonly hostUrl: string,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'PreviewHostConnectionError'
  }
}

let activeApi: PreviewServerApi | undefined

/** 有効化中の配信実体API。preview-server拡張が無効ならundefined。 */
export function getPreviewServerApi(): PreviewServerApi | undefined {
  return activeApi
}

interface FileStat {
  size: number
  mtimeMs: number
}

interface PreviewSession extends Omit<PreviewSessionInfo, 'scriptsAllowed'> {
  /** 同一オリジン配信（フォールバック含む）でJS実行を許可するか（設定値）。 */
  allowSameOriginScripts: boolean
  /** 別オリジン版の差分同期用スナップショット（相対パス -> size/mtime）。 */
  snapshot: Map<string, FileStat>
  /** 同一オリジン版としてSWへ登録済みか（フォールバック登録の解除用） */
  sameOriginRegistered: boolean
  pendingPaths: Set<string>
  changeTimer: ReturnType<typeof setTimeout> | undefined
  flushing: boolean
  flushAgain: boolean
  /** 停止済み（flush継続でホストへ再同期しないため） */
  stopped: boolean
}

const sessions = new Map<string, PreviewSession>() // root -> session
const sessionListeners = new Set<(sessions: PreviewSessionInfo[]) => void>()
const updateListeners = new Set<(session: PreviewSessionInfo) => void>()

function toInfo(session: PreviewSession): PreviewSessionInfo {
  const { id, root, mode, hostUrl, url } = session
  return {
    id,
    root,
    mode,
    hostUrl,
    url,
    scriptsAllowed: mode === 'host' || session.allowSameOriginScripts
  }
}

function allowSameOriginScriptsSetting(api: typeof vscode): boolean {
  return api.workspace
    .getConfiguration('code-static.preview')
    .get<boolean>('sameOrigin.allowScripts', false)
}

function fireSessionsChanged(): void {
  const list = [...sessions.values()].map(toInfo)
  for (const listener of sessionListeners) listener(list)
}

function fireSessionUpdated(session: PreviewSession): void {
  const info = toInfo(session)
  for (const listener of updateListeners) listener(info)
}

function hostUrlSetting(api: typeof vscode): string {
  const value = api.workspace
    .getConfiguration('code-static.preview')
    .get<string>('hostUrl', 'https://code-static-prev-host.pages.dev/')
    .trim()
  if (!value) return ''
  // スキーム検証: javascript:/data: 等をiframe srcやwindow.openへ
  // 渡さない。https（localhostのみhttp可）以外は設定エラーにする
  // （黙って同一オリジン版へ落とすとセキュリティ境界が下がるため）
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new Error(
      t('preview.hostUrlInvalid', { value })
    )
  }
  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(
    parsed.hostname
  )
  if (
    parsed.protocol !== 'https:' &&
    !(parsed.protocol === 'http:' && isLocalhost)
  ) {
    throw new Error(
      t('preview.hostUrlHttps', { value })
    )
  }
  if (parsed.username || parsed.password) {
    throw new Error(t('preview.hostUrlCredentials'))
  }
  const normalized = parsed.href
  return normalized.endsWith('/') ? normalized : `${normalized}/`
}

function randomSessionId(): string {
  // セッションIDを知る人はプレビューを閲覧でき、ホスト側の取り込みでは
  // 上書き対象の特定にも使われるため、推測できない乱数で生成する
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function sessionIdFor(root: string): string {
  // 同じフォルダは同じURLになるようlocalStorageに保持する
  try {
    const stored =
      parseJsonRecord(
        localStorage.getItem('code-static-preview-sessions') ?? '{}'
      ) ?? {}
    const existing = stored[root]
    // 保存値が細工されている場合に任意のIDを使わない
    if (typeof existing === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(existing)) {
      return existing
    }
    const id = randomSessionId()
    stored[root] = id
    localStorage.setItem('code-static-preview-sessions', JSON.stringify(stored))
    return id
  } catch {
    return randomSessionId()
  }
}

function sameOriginUrl(id: string): string {
  return new URL(`preview/${id}/`, new URL('.', window.location.href)).href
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

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(
    data.byteOffset,
    data.byteOffset + data.byteLength
  ) as ArrayBuffer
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
    return { status: 200, data: toArrayBuffer(await pfs.readFile(index)) }
  }
  return { status: 200, data: toArrayBuffer(await pfs.readFile(path)) }
}

interface PreviewFile {
  path: string
  data: ArrayBuffer
}

/** 配信対象ファイルの一覧（相対パス -> size/mtime）。除外ディレクトリは辿らない。 */
async function walkStats(root: string): Promise<Map<string, FileStat>> {
  const stats = new Map<string, FileStat>()
  let total = 0
  for await (const entry of walkZenfs(root, EXCLUDE_DIRS_KEEP_PYCACHE)) {
    if (entry.directory) continue
    if (stats.size >= SYNC_MAX_FILES) {
      throw new Error(t('preview.tooManyFiles', { max: SYNC_MAX_FILES }))
    }
    const stat = await pfs.stat(entry.path).catch(() => null)
    // ディレクトリへのシンボリックリンクは配信対象に含めない（循環防止）
    if (!stat || stat.isDirectory()) continue
    total += stat.size
    if (total > MAX_TOTAL_BYTES) {
      throw new Error(t('preview.tooLarge'))
    }
    stats.set(entry.rel, { size: stat.size, mtimeMs: stat.mtimeMs })
  }
  return stats
}

async function collectFiles(
  root: string
): Promise<{ files: PreviewFile[]; snapshot: Map<string, FileStat> }> {
  const snapshot = await walkStats(root)
  const files: PreviewFile[] = []
  for (const rel of snapshot.keys()) {
    const data = await pfs.readFile(`${root}/${rel}`).catch(() => null)
    if (data) files.push({ path: rel, data: toArrayBuffer(data) })
  }
  return { files, snapshot }
}

// --- 同一オリジン版: SWとの連携 ---

async function swController(): Promise<ServiceWorker | null> {
  if (!('serviceWorker' in navigator)) return null
  const registration = await navigator.serviceWorker.ready.catch(() => null)
  return navigator.serviceWorker.controller ?? registration?.active ?? null
}

async function registerSameOrigin(session: PreviewSession): Promise<void> {
  const controller = await swController()
  if (!controller) throw new Error(t('preview.swInactive'))
  controller.postMessage({
    type: 'preview-register',
    id: session.id,
    root: session.root,
    allowScripts: session.allowSameOriginScripts
  })
  session.sameOriginRegistered = true
}

async function unregisterSameOrigin(session: PreviewSession): Promise<void> {
  if (!session.sameOriginRegistered) return
  session.sameOriginRegistered = false
  const controller = await swController()
  controller?.postMessage({ type: 'preview-unregister', id: session.id })
}

function notifySameOriginChanged(session: PreviewSession): void {
  void swController().then((controller) =>
    controller?.postMessage({ type: 'preview-changed', id: session.id })
  )
}

// SWからのファイル問い合わせに応答する
function swReadHandler(event: MessageEvent): void {
  // 送信元がこのオリジンのSWであることを確認する（同一オリジンで
  // 動くプレビューコンテンツ等からの偽装問い合わせに応答しない）
  const source = event.source as ServiceWorker | null
  if (
    source == null ||
    typeof source.scriptURL !== 'string' ||
    !source.scriptURL.startsWith(`${window.location.origin}/`)
  ) {
    return
  }
  const data = event.data as
    | { type?: string; root?: string; path?: string }
    | undefined
  if (data?.type !== 'preview-read' || !data.root) return
  const port = event.ports[0]
  if (!port) return
  // 配信中セッションのrootだけに応答する（停止済み・未登録は503）
  if (!sessions.has(data.root)) {
    port.postMessage({ status: 503, reason: 'session-not-active' })
    return
  }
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

/** ホスト接続を閉じる（隠しiframeもDOMから外してレンダラを解放する）。 */
function closeHostChannel(hostUrl: string): void {
  hostChannels.get(hostUrl)?.iframe?.remove()
  hostChannels.delete(hostUrl)
}

function waitControllerReady(
  origin: string,
  timeoutMs: number,
  expectedSource: () => Window | null
): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage)
      resolve(false)
    }, timeoutMs)
    const onMessage = (event: MessageEvent) => {
      // オリジンだけでなく送信元ウィンドウも一致させる（プレビュー
      // コンテンツはホストと同一オリジンで動くため、オリジンだけでは
      // コントローラへのなりすましを防げない）
      if (event.origin !== origin || event.source !== expectedSource()) return
      if ((event.data as { type?: string })?.type === 'preview-controller-ready') {
        clearTimeout(timer)
        window.removeEventListener('message', onMessage)
        resolve(true)
      }
    }
    window.addEventListener('message', onMessage)
  })
}

async function connectHost(
  hostUrl: string,
  timeoutMs = 5000
): Promise<HostChannel> {
  const origin = new URL(hostUrl).origin
  // 隠しiframeで接続する。ホストのSWが登録済みならコントローラページに
  // COEPヘッダが付くため、IDEのCOEP下でも読み込める。
  // 初回はSW未登録でCOEPヘッダが無くiframeがブロックされるため、
  // ユーザーに一度ホストを直接開いてもらう（UI側で案内）。
  // IDEはCOOP: same-originのため、ポップアップ経由のpostMessageは使えない。
  const iframe = document.createElement('iframe')
  iframe.style.display = 'none'
  // credentialless属性は付けない。付けるとストレージパーティションが
  // トップレベル文書の寿命で切れ、IDE再読み込み後にホストSW登録と
  // precacheが見えなくなりオフラインで接続できない（2027-01-01実測）。
  // ホストはCOEP: require-corp + CORP: cross-originを実ヘッダ（初回）と
  // SW合成ヘッダ（登録後）の両方で返すため、属性なしでも埋め込める
  iframe.src = `${hostUrl}index.html`
  document.body.appendChild(iframe)
  if (await waitControllerReady(origin, timeoutMs, () => iframe.contentWindow)) {
    return { target: iframe.contentWindow as Window, origin, ready: Promise.resolve(), iframe }
  }
  iframe.remove()
  throw new Error(t('preview.hostUnreachable', { hostUrl }))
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
  channel.ready = connectHost(hostUrl).then(
    (connected) => {
      channel.target = connected.target
      channel.iframe = connected.iframe
    },
    (error) => {
      // 失敗チャネルを残すと以後ずっと同じ失敗を返すため外す
      if (hostChannels.get(hostUrl) === channel) {
        hostChannels.delete(hostUrl)
      }
      throw error
    }
  )
  hostChannels.set(hostUrl, channel)
  return channel
}

/** {@link warmPreviewHost} の結果。例外は投げず必ずこれで返す。 */
export interface PreviewHostWarmResult {
  /**
   * warmed: コントローラがreadyを返した（ホストSW登録＋コントローラ
   * 資産precache試行完了。オフラインで隠しiframeを開ける状態）。
   * skipped: hostUrlが空（同一オリジン版）で何もしなかった。
   * failed: 接続できなかった（reasonに理由）。
   */
  status: 'warmed' | 'skipped' | 'failed'
  /** 対象ホストURL（skipped時と設定不正時は空文字）。 */
  hostUrl: string
  /** failed時の理由（表示用メッセージ）。 */
  reason?: string
}

const warmingHosts = new Map<string, Promise<PreviewHostWarmResult>>()

/**
 * プレビューホストをオフライン用に温める（「オフライン起動用に
 * 一括ダウンロード」から呼ぶ想定）。
 *
 * オンライン時に、通常のプレビュー同期と同じ隠しiframeで
 * ホストのコントローラを開き、
 * preview-controller-readyを待って閉じる。これによりホストSWが
 * 登録され、コントローラ資産がIDE埋め込み文脈のパーティションへ
 * precacheされる（別オリジンのキャッシュはIDE側から直接シード
 * できないため、ホスト自身にキャッシュさせるのが唯一の経路。
 * トップレベルでホストを開いても分離パーティションは温まらない）。
 * コントローラはSWのactivate完了後にreadyを送るため、ready受信は
 * precache試行完了を意味する（個別資産の失敗はホスト側で
 * runtimeキャッシュにより自己修復する）。
 *
 * hostUrlが空（同一オリジン版）の場合は何もせずskippedを返す。
 * 失敗しても例外は投げず、failedと理由を返す（呼び出し側の一括
 * ダウンロード全体を落とさないため）。同一ホストへの並行呼び出しは
 * 1回の接続にまとめる。
 */
export function warmPreviewHost(
  api: typeof vscode = vscode,
  timeoutMs = 15000
): Promise<PreviewHostWarmResult> {
  let hostUrl: string
  try {
    hostUrl = hostUrlSetting(api)
  } catch (e) {
    return Promise.resolve({
      status: 'failed',
      hostUrl: '',
      reason: e instanceof Error ? e.message : String(e)
    })
  }
  if (!hostUrl) {
    return Promise.resolve({ status: 'skipped', hostUrl: '' })
  }
  const existing = warmingHosts.get(hostUrl)
  if (existing) return existing
  const promise = (async (): Promise<PreviewHostWarmResult> => {
    let channel: HostChannel | undefined
    try {
      // 既存セッション用チャネル（hostChannels）とは独立に接続する。
      // 温め専用iframeを閉じても配信中セッションに影響せず、既に
      // 接続済みでも再読み込みでSW更新・資産再検証が走る
      channel = await connectHost(hostUrl, timeoutMs)
      return { status: 'warmed', hostUrl }
    } catch (e) {
      return {
        status: 'failed',
        hostUrl,
        reason: e instanceof Error ? e.message : String(e)
      }
    } finally {
      channel?.iframe?.remove()
    }
  })().finally(() => {
    if (warmingHosts.get(hostUrl) === promise) {
      warmingHosts.delete(hostUrl)
    }
  })
  warmingHosts.set(hostUrl, promise)
  return promise
}

let hostSendSeq = 0

async function hostSend(
  session: PreviewSession,
  message: Record<string, unknown>,
  transfer: Transferable[] = []
): Promise<void> {
  const channel = hostChannel(session.hostUrl)
  await channel.ready
  const ackType = `${String(message.type)}-ack`
  // 同種メッセージを並行送信してもackを取り違えないよう連番を付ける
  // （旧ホストはseqを返さないため、その場合は従来どおり受理する）
  const seq = ++hostSendSeq
  await new Promise<void>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== channel.origin || event.source !== channel.target) return
      const data = event.data as {
        type?: string
        id?: string
        seq?: number
        error?: string
      }
      if (data?.type !== ackType || data.id !== session.id) return
      if (data.seq != null && data.seq !== seq) return
      clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      if (data.error) reject(new Error(data.error))
      else resolve()
    }
    const timer = setTimeout(() => {
      window.removeEventListener('message', onMessage)
      reject(new Error(t('preview.hostNoResponse')))
    }, 30000)
    window.addEventListener('message', onMessage)
    channel.target.postMessage({ ...message, seq }, channel.origin, transfer)
  })
}

async function syncToHost(session: PreviewSession): Promise<void> {
  const { files, snapshot } = await collectFiles(session.root)
  await hostSend(
    session,
    { type: 'preview-sync', id: session.id, files },
    files.map((f) => f.data)
  )
  session.snapshot = snapshot
}

/**
 * スナップショットとの差分だけをホストへ再同期する。
 * 新規作成・削除・リネーム・git checkout等の複数ファイル変更も
 * 一覧の比較で拾える。forcePaths（変更通知があったファイル）は
 * size/mtimeが同じでも再送する。
 */
async function diffSyncToHost(
  session: PreviewSession,
  forcePaths: Set<string>
): Promise<void> {
  const current = await walkStats(session.root)
  for (const [rel, stat] of current) {
    const before = session.snapshot.get(rel)
    const changed =
      !before ||
      before.size !== stat.size ||
      before.mtimeMs !== stat.mtimeMs ||
      forcePaths.has(rel)
    if (!changed) continue
    const data = await pfs.readFile(`${session.root}/${rel}`).catch(() => null)
    if (!data) continue
    const buffer = toArrayBuffer(data)
    await hostSend(
      session,
      { type: 'preview-update', id: session.id, path: rel, data: buffer },
      [buffer]
    )
    session.snapshot.set(rel, stat)
  }
  for (const rel of [...session.snapshot.keys()]) {
    if (current.has(rel)) continue
    await hostSend(session, {
      type: 'preview-update',
      id: session.id,
      path: rel,
      data: null
    })
    session.snapshot.delete(rel)
  }
}

// --- ファイル変更検知 ---

function isExcludedRel(rel: string): boolean {
  return rel.split('/').some((part) => EXCLUDE_DIRS_KEEP_PYCACHE.has(part))
}

async function flushChanges(session: PreviewSession): Promise<void> {
  if (session.flushing) {
    session.flushAgain = true
    return
  }
  session.flushing = true
  try {
    do {
      if (session.stopped) break
      session.flushAgain = false
      const changedPaths = [...session.pendingPaths]
      session.pendingPaths.clear()
      if (changedPaths.length === 0) break
      // 配信対象フォルダ自体が消えたらセッションを止める
      const rootStat = await pfs.stat(session.root).catch(() => null)
      if (!rootStat?.isDirectory()) {
        await stopSession(session.root)
        return
      }
      if (session.mode === 'host') {
        const force = new Set<string>()
        for (const path of changedPaths) {
          if (path.startsWith(`${session.root}/`)) {
            force.add(path.slice(session.root.length + 1))
          }
        }
        await diffSyncToHost(session, force)
        if (session.stopped) return
      } else {
        // 同一オリジン版は都度ZenFSから読むのでライブリロード通知のみ
        notifySameOriginChanged(session)
      }
      fireSessionUpdated(session)
    } while (session.flushAgain || session.pendingPaths.size > 0)
  } catch (e) {
    console.warn(`プレビュー更新に失敗 (${session.root}):`, e)
  } finally {
    session.flushing = false
  }
}

function onFileChanged(path: string): void {
  for (const session of sessions.values()) {
    if (path !== session.root && !path.startsWith(`${session.root}/`)) continue
    // .git / node_modules 配下の変更ではリロードしない
    if (path !== session.root && isExcludedRel(path.slice(session.root.length + 1))) {
      continue
    }
    session.pendingPaths.add(path)
    if (session.changeTimer) clearTimeout(session.changeTimer)
    session.changeTimer = setTimeout(() => {
      session.changeTimer = undefined
      void flushChanges(session)
    }, CHANGE_DEBOUNCE_MS)
  }
}

// --- セッション開始・停止 ---

const startingSessions = new Map<string, Promise<PreviewSessionInfo>>()

function startSession(
  api: typeof vscode,
  root: string,
  options: PreviewStartOptions = {}
): Promise<PreviewSessionInfo> {
  const existing = sessions.get(root)
  if (existing) return Promise.resolve(toInfo(existing))
  const starting = startingSessions.get(root)
  if (starting) return starting
  const promise = startSessionInner(api, root, options).finally(() => {
    if (startingSessions.get(root) === promise) {
      startingSessions.delete(root)
    }
  })
  startingSessions.set(root, promise)
  return promise
}

async function startSessionInner(
  api: typeof vscode,
  root: string,
  options: PreviewStartOptions = {}
): Promise<PreviewSessionInfo> {
  const hostUrl = options.forceSameOrigin ? '' : hostUrlSetting(api)
  const id = sessionIdFor(root)
  const session: PreviewSession = {
    id,
    root,
    mode: hostUrl ? 'host' : 'same',
    hostUrl,
    url: hostUrl ? `${hostUrl}preview/${id}/` : sameOriginUrl(id),
    allowSameOriginScripts: allowSameOriginScriptsSetting(api),
    snapshot: new Map(),
    sameOriginRegistered: false,
    pendingPaths: new Set(),
    changeTimer: undefined,
    flushing: false,
    flushAgain: false,
    stopped: false
  }
  if (session.mode === 'host') {
    try {
      await syncToHost(session)
    } catch (e) {
      if (!options.waitForHostMs) {
        closeHostChannel(session.hostUrl)
        throw new PreviewHostConnectionError(session.hostUrl, e)
      }
      // ホスト側SW登録を待って再接続を繰り返す
      const deadline = Date.now() + options.waitForHostMs
      let lastError: unknown = e
      let synced = false
      while (Date.now() < deadline) {
        closeHostChannel(session.hostUrl)
        await new Promise((resolve) => setTimeout(resolve, 3000))
        try {
          await syncToHost(session)
          synced = true
          break
        } catch (retryError) {
          lastError = retryError
        }
      }
      if (!synced) {
        closeHostChannel(session.hostUrl)
        throw new PreviewHostConnectionError(session.hostUrl, lastError)
      }
    }
  } else {
    await registerSameOrigin(session)
  }
  sessions.set(root, session)
  fireSessionsChanged()
  return toInfo(session)
}

async function stopSession(root: string): Promise<boolean> {
  // 開始処理中なら完了を待ってから止める（開始完了後に残らないように）
  const starting = startingSessions.get(root)
  if (starting) await starting.catch(() => {})
  const session = sessions.get(root)
  if (!session) return false
  session.stopped = true
  sessions.delete(root)
  if (session.changeTimer) clearTimeout(session.changeTimer)
  session.pendingPaths.clear()
  // 同一オリジンフォールバック登録（prepareExternal）も含め、
  // モードによらずSW登録を解除する（残ると停止後も配信され続ける）
  await unregisterSameOrigin(session).catch(() => {})
  if (session.mode === 'host') {
    await hostSend(session, { type: 'preview-stop', id: session.id }).catch(() => {})
    // そのホストを使うセッションが無くなったら隠しiframeも片付ける
    // （残すと別オリジンのレンダラが常駐し続ける）
    const stillUsed = [...sessions.values()].some(
      (s) => s.mode === 'host' && s.hostUrl === session.hostUrl
    )
    if (!stillUsed) closeHostChannel(session.hostUrl)
  }
  session.snapshot.clear()
  fireSessionsChanged()
  return true
}

async function prepareExternal(
  info: PreviewSessionInfo
): Promise<PreviewExternalTarget> {
  const session = sessions.get(info.root)
  if (!session || session.mode !== 'host') {
    return {
      url: info.url,
      iframeOnly: info.mode === 'same' && !info.scriptsAllowed
    }
  }
  // iframe経由の同期はIDE埋め込み文脈のパーティションに入りトップレベル
  // 表示から見えないため、ファイル群をURLフラグメントでホストへ渡して
  // 取り込ませる。大きすぎる場合は同一オリジン版のURLを返す。
  // ホスト側は第三者リンクによる無認証配置を防ぐため、referrerの
  // オリジンがIDE（allowedParents）と一致する場合のみこのIDへ自動
  // 取り込みし、それ以外は確認のうえ新規セッションIDへ取り込む。
  // そのためこのURLはwindow.openでIDEから直接開くこと（リンクを
  // コピーして開くと確認画面を挟み、URLも別セッションになる）。
  const { files } = await collectFiles(session.root)
  const total = files.reduce((sum, f) => sum + f.data.byteLength, 0)
  if (total > MAX_IMPORT_URL_BYTES) {
    await registerSameOrigin(session).catch(() => {})
    return {
      url: sameOriginUrl(session.id),
      iframeOnly: !session.allowSameOriginScripts,
      warning:
        t('preview.externalTooLarge') +
        (session.allowSameOriginScripts
          ? ''
          : ` ${t('preview.scriptsBlockedWarning')}`)
    }
  }
  const payload = {
    id: session.id,
    files: files.map((f) => ({
      path: f.path,
      b64: bytesToBase64(new Uint8Array(f.data))
    }))
  }
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload))
  const encoded = bytesToBase64(payloadBytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return { url: `${session.hostUrl}index.html#import=${encoded}` }
}

/**
 * 配信実体を有効化する（code-static.preview-server拡張のactivate）。
 * 停止コマンドは実体側が持つため、UI拡張が無効でも配信を止められる。
 */
export function registerPreviewServer(api: typeof vscode = vscode): vscode.Disposable {
  installSwReadHandler()
  const serverApi: PreviewServerApi = {
    start: (root, options) => startSession(api, root, options),
    stop: (root) => stopSession(root),
    stopAll: async () => {
      for (const root of [...sessions.keys()]) await stopSession(root)
    },
    list: () => [...sessions.values()].map(toInfo),
    get: (root) => {
      const session = sessions.get(root)
      return session ? toInfo(session) : undefined
    },
    prepareExternal,
    onDidChangeSessions: (listener) => {
      sessionListeners.add(listener)
      return { dispose: () => sessionListeners.delete(listener) }
    },
    onDidUpdateSession: (listener) => {
      updateListeners.add(listener)
      return { dispose: () => updateListeners.delete(listener) }
    }
  }
  activeApi = serverApi
  const disposables: vscode.Disposable[] = [
    onVfsChange((path) => onFileChanged(path)),
    api.workspace.onDidChangeConfiguration((event) => {
      if (
        !event.affectsConfiguration(
          'code-static.preview.sameOrigin.allowScripts'
        )
      ) {
        return
      }
      const allow = allowSameOriginScriptsSetting(api)
      for (const session of sessions.values()) {
        if (session.allowSameOriginScripts === allow) continue
        session.allowSameOriginScripts = allow
        // SW側のCSP判定を更新し、UIへ再描画・再読み込みを促す
        if (session.sameOriginRegistered) {
          void registerSameOrigin(session).catch(() => {})
        }
        fireSessionUpdated(session)
      }
    }),
    api.commands.registerCommand('code-static.preview.stop', async () => {
      const list = serverApi.list()
      if (list.length === 0) {
        void api.window.showInformationMessage(t('preview.noneServing'))
        return
      }
      const picked = await api.window.showQuickPick(
        list.map((s) => ({ label: s.root, description: s.url })),
        { placeHolder: t('preview.pickStop') }
      )
      if (picked) await serverApi.stop(picked.label)
    })
  ]
  return {
    dispose: () => {
      for (const disposable of disposables.reverse()) disposable.dispose()
      uninstallSwReadHandler()
      // 全セッションを停止する（同一オリジン: SW登録解除、別オリジン: ホストへ通知）。
      // チャネルを先に閉じると停止通知の送信で新しいiframeを作ってしまうため、
      // 停止完了後に閉じる
      void serverApi.stopAll().finally(() => {
        for (const channel of hostChannels.values()) channel.iframe?.remove()
        hostChannels.clear()
      })
      if (activeApi === serverApi) activeApi = undefined
    }
  }
}
