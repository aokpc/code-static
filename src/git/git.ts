// git（isomorphic-git + ZenFS）。
//
// シェルの git コマンドと SCM ビュー（src/git/scm.ts）の共通基盤。
// isomorphic-git 本体は初回利用時に動的importする（遅延ロード）ため、
// このモジュールを静的importしてもdistの初期ロードには含まれない。
//
// ローカル操作は静的ページ内で完結する。clone/fetch/pull/push は
// 公共CORSプロキシ（cors.isomorphic-git.org）経由。
// PATは既定でセッション内メモリのみ。コマンドで明示設定した場合だけ
// ブラウザ内IndexedDB（ワークスペース外）に永続保存する。
// 保存済み・環境変数・セッション内の各トークンは送信先ホストに紐付け、
// 一致するhttps URLに対してだけ返す（src/git/git-auth-host.ts）。
import * as vscode from 'vscode'
import type { ExternalContext } from '../shell/shell'
import {
  DEFAULT_GIT_TOKEN_HOST,
  envGitTokenForHost,
  gitAuthOrigin,
  gitTokenForHost,
  parseGitTokenHostInput,
  parseStoredGitTokens,
  storedGitTokensValue,
  type GitAuthOrigin,
  type GitTokensByHost
} from './git-auth-host'
import { REAL_WORKSPACE_DIR, WORKSPACE_DIR, notifyChange, zenfsFs, zenfsPromises } from '../core/vfs'
import { FileChangeType } from '@codingame/monaco-vscode-files-service-override'

type GitModule = typeof import('isomorphic-git')
type HttpModule = typeof import('isomorphic-git/http/web')

const CORS_PROXY = 'https://cors.isomorphic-git.org'

let gitPromise: Promise<{ git: GitModule; http: HttpModule['default'] }> | null = null

export function loadGit(): Promise<{ git: GitModule; http: HttpModule['default'] }> {
  gitPromise ??= (async () => {
    // isomorphic-gitはBufferを参照する。ブラウザには無いので先に用意する
    if ((globalThis as { Buffer?: unknown }).Buffer == null) {
      const { Buffer } = await import('buffer')
      ;(globalThis as { Buffer?: unknown }).Buffer = Buffer
    }
    const [git, http] = await Promise.all([
      import('isomorphic-git'),
      import('isomorphic-git/http/web')
    ])
    return { git, http: httpWithStallTimeout(http.default) }
  })().catch((e) => {
    gitPromise = null
    throw e
  })
  return gitPromise
}

/**
 * isomorphic-gitのHTTPにストールタイムアウトを付ける。
 * ヘッダ到着・ボディチャンクの間隔が60秒を超えたら中断する
 * （全体時間では切らないため大きなcloneも低速回線で続行できる）。
 */
function httpWithStallTimeout(
  http: HttpModule['default']
): HttpModule['default'] {
  const STALL_MS = 60_000
  return {
    request: async (request) => {
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | null = null
      const arm = () => {
        if (timer != null) clearTimeout(timer)
        timer = setTimeout(() => {
          controller.abort(
            new Error('git: 取得がタイムアウトしました（60秒間応答なし）')
          )
        }, STALL_MS)
      }
      const disarm = () => {
        if (timer != null) clearTimeout(timer)
        timer = null
      }
      const callerSignal = (request as { signal?: AbortSignal }).signal
      callerSignal?.addEventListener(
        'abort',
        () => controller.abort(callerSignal.reason),
        { once: true }
      )
      arm()
      try {
        const response = await http.request({
          ...request,
          signal: controller.signal
        } as Parameters<typeof http.request>[0])
        const body = response.body
        if (body == null) {
          disarm()
          return response
        }
        arm()
        const watched = (async function* () {
          try {
            for await (const chunk of body as AsyncIterable<Uint8Array>) {
              arm()
              yield chunk
            }
          } finally {
            disarm()
          }
        })()
        return { ...response, body: watched }
      } catch (e) {
        disarm()
        throw e
      }
    }
  } as HttpModule['default']
}

// --- リポジトリ単位のRWロック ---
// isomorphic-gitはindex.lock相当を持たないため、複数ターミナルや
// SCMビューから同時にadd/commit/checkout等を走らせると.git/indexや
// refsの更新が交錯して失われる。書き込みは排他、読み取りは共有で
// 直列化する（別リポジトリ同士は並行可）。
interface RepoLockState {
  readers: number
  writerActive: boolean
  queue: Array<{ write: boolean; grant: () => void }>
}
const repoLocks = new Map<string, RepoLockState>()

async function withRepoLock<T>(
  root: string,
  write: boolean,
  fn: () => Promise<T>
): Promise<T> {
  const key = canonicalRepoRoot(root)
  let state = repoLocks.get(key)
  if (state == null) {
    state = { readers: 0, writerActive: false, queue: [] }
    repoLocks.set(key, state)
  }
  const canRun = () =>
    write
      ? !state.writerActive && state.readers === 0
      : !state.writerActive &&
        !state.queue.some((entry) => entry.write)
  if (!canRun()) {
    await new Promise<void>((resolve) => {
      state.queue.push({ write, grant: resolve })
    })
  } else if (write) {
    state.writerActive = true
  } else {
    state.readers++
  }
  try {
    return await fn()
  } finally {
    if (write) state.writerActive = false
    else state.readers--
    // 先頭から実行可能な分だけ起こす（書き込み待ちを読み取りが追い越さない）
    while (state.queue.length > 0) {
      const next = state.queue[0]
      if (next.write) {
        if (state.writerActive || state.readers > 0) break
        state.queue.shift()
        state.writerActive = true
        next.grant()
        break
      }
      if (state.writerActive) break
      state.queue.shift()
      state.readers++
      next.grant()
    }
    if (
      state.readers === 0 &&
      !state.writerActive &&
      state.queue.length === 0
    ) {
      repoLocks.delete(key)
    }
  }
}

// --- git操作の通知（SCMビュー更新用） ---
const gitChangeListeners = new Set<(root: string) => void>()
export function onGitChange(listener: (root: string) => void): {
  dispose(): void
} {
  gitChangeListeners.add(listener)
  return { dispose: () => gitChangeListeners.delete(listener) }
}

/** git拡張の無効化時: セッション内PATを消す。 */
export function clearSessionTokens(): void {
  sessionTokens.clear()
}
export function notifyGitChange(root: string): void {
  for (const listener of gitChangeListeners) listener(canonicalRepoRoot(root))
}

/**
 * リポジトリルートの正規化。~/workspace 実体と /workspace リンク経由で
 * 同じリポジトリがSCMビューに二重登録されないよう /workspace 側へ寄せる。
 */
export function canonicalRepoRoot(root: string): string {
  if (root === REAL_WORKSPACE_DIR) return WORKSPACE_DIR
  if (root.startsWith(`${REAL_WORKSPACE_DIR}/`)) {
    return WORKSPACE_DIR + root.slice(REAL_WORKSPACE_DIR.length)
  }
  return root
}

/** シェル操作で見つけたリポジトリルート（SCMの発見対象に加える）。 */
export const knownRepoRoots = new Set<string>()

const pfs = zenfsPromises

async function pathExists(path: string): Promise<boolean> {
  try {
    await pfs.stat(path)
    return true
  } catch {
    return false
  }
}

/** cwdから上方向に .git を探してリポジトリルートを返す。 */
export async function findRepoRoot(cwd: string): Promise<string | null> {
  let dir = cwd
  for (;;) {
    if (await pathExists(`${dir}/.git`)) return dir
    if (dir === '/') return null
    dir = dir.slice(0, dir.lastIndexOf('/')) || '/'
  }
}

export async function isRepoRoot(dir: string): Promise<boolean> {
  return pathExists(`${dir}/.git`)
}

function joinPath(base: string, rel: string): string {
  return base === '/' ? `/${rel}` : `${base}/${rel}`
}

/** 絶対パスをリポジトリ相対パスにする。ルート外ならnull。 */
function repoRelative(root: string, abs: string): string | null {
  if (abs === root) return ''
  if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1)
  return null
}

function resolvePath(cwd: string, path: string): string {
  const abs = path.startsWith('/') ? path : `${cwd}/${path}`
  const parts: string[] = []
  for (const part of abs.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

// --- ステータス ---
export type ChangeKind = 'added' | 'modified' | 'deleted' | 'untracked'

export interface FileStatus {
  filepath: string
  staged?: ChangeKind
  unstaged?: ChangeKind
}

/**
 * HEAD / index / worktree の3面比較でステータスを得る。
 * statusMatrix のコード（[path, HEAD, WORKDIR, STAGE]）だけで判定する。
 * 以前は加えて git.walk で全ファイルのoid（作業ツリーは内容ハッシュ）を
 * 再計算していたが、判定はコード表で完結しoidの利用先も無かったため
 * 二重計算をやめた。
 *
 * コード表（isomorphic-git statusMatrix、実測で確認）:
 *   HEAD:    0=無し 1=有り
 *   WORKDIR: 0=無し 1=HEADと同一 2=HEADと異なる/新規
 *   STAGE:   0=無し 1=HEADと同一 2=WORKDIRと同一 3=どちらとも異なる
 */
export function statusesFromMatrix(
  matrix: [string, number, number, number][]
): FileStatus[] {
  const statuses: FileStatus[] = []
  for (const [filepath, head, work, stage] of matrix) {
    const status: FileStatus = { filepath }
    if (head === 0 && stage > 0) status.staged = 'added'
    else if (head === 1 && stage === 0) status.staged = 'deleted'
    else if (head === 1 && stage >= 2) status.staged = 'modified'
    if (stage === 0 && work > 0) status.unstaged = 'untracked'
    else if (stage > 0 && work === 0) status.unstaged = 'deleted'
    else if (stage === 1 && work === 2) status.unstaged = 'modified'
    else if (stage === 3 && work > 0) status.unstaged = 'modified'
    if (status.staged != null || status.unstaged != null) statuses.push(status)
  }
  statuses.sort((a, b) => a.filepath.localeCompare(b.filepath))
  return statuses
}

async function getStatusesInner(root: string): Promise<FileStatus[]> {
  const { git } = await loadGit()
  const matrix = await git.statusMatrix({ fs: zenfsFs, dir: root })
  return statusesFromMatrix(matrix)
}

/** HEAD版の内容（無ければnull）。 */
async function readHeadContentInner(
  root: string,
  filepath: string
): Promise<Uint8Array | null> {
  const { git } = await loadGit()
  try {
    const oid = await git.resolveRef({ fs: zenfsFs, dir: root, ref: 'HEAD' })
    const { blob } = await git.readBlob({ fs: zenfsFs, dir: root, oid, filepath })
    return blob
  } catch {
    return null
  }
}

/** index（ステージ済み）版の内容（無ければnull）。 */
async function readStageContentInner(
  root: string,
  filepath: string
): Promise<Uint8Array | null> {
  const { git } = await loadGit()
  // STAGE walkerのcontent()はundefinedを返すため、oidからreadBlobする
  let oid: string | null = null
  await git.walk({
    fs: zenfsFs,
    dir: root,
    trees: [git.STAGE()],
    map: async (path, [stage]) => {
      if (path === filepath && stage != null && (await stage.type()) === 'blob') {
        oid = await stage.oid()
      }
      return undefined
    }
  })
  if (oid == null) return null
  try {
    const { blob } = await git.readBlob({ fs: zenfsFs, dir: root, oid })
    return blob
  } catch {
    return null
  }
}

async function listRemoteBranchesInner(root: string): Promise<string[]> {
  const { git } = await loadGit()
  const out: string[] = []
  for (const remote of await git.listRemotes({ fs: zenfsFs, dir: root })) {
    const names = await git
      .listBranches({ fs: zenfsFs, dir: root, remote: remote.remote })
      .catch(() => [] as string[])
    for (const name of names) {
      out.push(name.startsWith(`${remote.remote}/`) ? name : `${remote.remote}/${name}`)
    }
  }
  return out
}

async function currentBranchInner(root: string): Promise<string | null> {
  const { git } = await loadGit()
  try {
    return (await git.currentBranch({ fs: zenfsFs, dir: root })) ?? null
  } catch {
    return null
  }
}

// --- 作者情報 ---
export interface Author {
  name: string
  email: string
}

export async function getAuthor(
  root: string,
  env: Record<string, string> = {}
): Promise<Author | null> {
  const { git } = await loadGit()
  const name =
    env.GIT_AUTHOR_NAME ??
    (await git.getConfig({ fs: zenfsFs, dir: root, path: 'user.name' }).catch(() => undefined))
  const email =
    env.GIT_AUTHOR_EMAIL ??
    (await git.getConfig({ fs: zenfsFs, dir: root, path: 'user.email' }).catch(() => undefined))
  if (!name || !email) return null
  return { name, email }
}

const AUTHOR_HINT =
  '作者情報が未設定です。次を実行してください:\n' +
  '  git config user.name "Your Name"\n' +
  '  git config user.email "you@example.com"\n'

// --- ステージ / コミット（シェルとSCMで共用） ---
async function stageFileInner(root: string, filepath: string): Promise<void> {
  const { git } = await loadGit()
  const exists = await pathExists(joinPath(root, filepath))
  if (exists) await git.add({ fs: zenfsFs, dir: root, filepath })
  else await git.remove({ fs: zenfsFs, dir: root, filepath })
  notifyGitChange(root)
}

async function unstageFileInner(root: string, filepath: string): Promise<void> {
  const { git } = await loadGit()
  await git.resetIndex({ fs: zenfsFs, dir: root, filepath })
  notifyGitChange(root)
}

/** ステージ済みをコミットする。oidを返す。 */
async function commitRepoInner(
  root: string,
  message: string,
  author: Author,
  amend = false
): Promise<string> {
  const { git } = await loadGit()
  const oid = await git.commit({
    fs: zenfsFs,
    dir: root,
    message,
    author,
    amend,
    disallowEmpty: !amend
  })
  notifyGitChange(root)
  return oid
}


export function getStatuses(root: string): Promise<FileStatus[]> {
  return withRepoLock(root, false, () => getStatusesInner(root))
}
export function readHeadContent(
  root: string,
  filepath: string
): Promise<Uint8Array | null> {
  return withRepoLock(root, false, () => readHeadContentInner(root, filepath))
}
export function readStageContent(
  root: string,
  filepath: string
): Promise<Uint8Array | null> {
  return withRepoLock(root, false, () => readStageContentInner(root, filepath))
}
export function listRemoteBranches(root: string): Promise<string[]> {
  return withRepoLock(root, false, () => listRemoteBranchesInner(root))
}
export function currentBranch(root: string): Promise<string | null> {
  return withRepoLock(root, false, () => currentBranchInner(root))
}
export function stageFile(root: string, filepath: string): Promise<void> {
  return withRepoLock(root, true, () => stageFileInner(root, filepath))
}
export function unstageFile(root: string, filepath: string): Promise<void> {
  return withRepoLock(root, true, () => unstageFileInner(root, filepath))
}
export function commitRepo(
  root: string,
  message: string,
  author: Author,
  amend = false
): Promise<string> {
  return withRepoLock(root, true, () => commitRepoInner(root, message, author, amend))
}

// --- 作業ツリー全体が変わる操作の後の通知 ---
async function listTree(root: string): Promise<Set<string>> {
  const out = new Set<string>()
  const walk = async (dir: string): Promise<void> => {
    if (out.size > 5000) return
    let entries
    try {
      entries = await pfs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const path = `${dir}/${entry.name}`
      out.add(path)
      if (entry.isDirectory()) await walk(path)
    }
  }
  await walk(root)
  return out
}

/** before/after の差分をエクスプローラ・エディタへ通知する。 */
async function notifyTreeDiff(root: string, before: Set<string>): Promise<void> {
  const after = await listTree(root)
  for (const path of after) {
    notifyChange(path, before.has(path) ? FileChangeType.UPDATED : FileChangeType.ADDED)
  }
  for (const path of before) {
    if (!after.has(path)) notifyChange(path, FileChangeType.DELETED)
  }
  notifyChange(root, FileChangeType.UPDATED)
  notifyGitChange(root)
}

// --- 認証 ---
// PATは既定でセッション内メモリのみ。コマンド
// 「Browser IDE: Git HTTPSトークンを設定」で明示設定した場合だけ、
// ブラウザ内IndexedDB（browser-ide-secrets）に永続保存する。
// ワークスペースのファイル・.git/config・settings.jsonには書かない
// （共同編集・プレビュー・git pushで漏れないため）。
// トークン値はログ・デバッグ情報へ一切出さない。
//
// 送信先制限: 保存済みトークンはホスト別に記録し、認証要求URLのホストと
// 完全一致するhttps接続にだけ返す。旧形式（文字列のみ）は github.com 用
// として扱う。環境変数・セッション内トークンも同様にホストへ紐付ける。
// 一致しない場合は保存済みトークンを送らず、そのホスト用トークンの
// 入力をユーザーに求める（キャンセルで認証なし＝失敗）。
/** セッション内トークン（キー: https://host 等のオリジン）。 */
const sessionTokens = new Map<string, string>()
const TOKEN_DB = 'browser-ide-secrets'
const TOKEN_STORE = 'kv'
const TOKEN_KEY = 'git-https-token'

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

/** 保存済みトークンのホスト別表を読む（旧形式は github.com 用）。 */
async function tokenDbGetAll(): Promise<GitTokensByHost> {
  try {
    const db = await openTokenDb()
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction(TOKEN_STORE, 'readonly')
        .objectStore(TOKEN_STORE)
        .get(TOKEN_KEY)
      request.onsuccess = () => resolve(parseStoredGitTokens(request.result))
      request.onerror = () => reject(request.error)
    })
  } catch {
    return {}
  }
}

/**
 * ホスト別表を1トランザクションで読み書きする。
 * update が null（または空表）を返したらキーごと削除する。
 * 保存場所・キーは従来どおり（値の形式だけホスト別表へ移行）。
 */
async function tokenDbUpdate(
  update: (tokens: GitTokensByHost) => GitTokensByHost | null
): Promise<void> {
  const db = await openTokenDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(TOKEN_STORE, 'readwrite')
    const store = tx.objectStore(TOKEN_STORE)
    const request = store.get(TOKEN_KEY)
    request.onsuccess = () => {
      const next = update(parseStoredGitTokens(request.result))
      if (next == null || Object.keys(next).length === 0) {
        store.delete(TOKEN_KEY)
      } else {
        store.put(storedGitTokensValue(next), TOKEN_KEY)
      }
    }
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** 指定ホスト用のトークンを保存する（他ホスト分は保持）。 */
async function tokenDbSetForHost(host: string, token: string): Promise<void> {
  await tokenDbUpdate((tokens) => ({ ...tokens, [host]: token }))
}

/** 保存済みトークンの有無だけを返す（値は返さない）。デバッグ情報用。 */
export async function gitTokenConfigured(): Promise<boolean> {
  return Object.keys(await tokenDbGetAll()).length > 0
}

const TOKEN_WARNING =
  'トークンはブラウザ内（IndexedDB）に平文相当で保存されます。' +
  '共有端末では使わないでください。権限は最小限（Contents read/write等）にしてください。'

/** 「Browser IDE: Git HTTPSトークンを設定」コマンド本体。 */
export async function setGitTokenCommand(): Promise<void> {
  const hostInput = await vscode.window.showInputBox({
    title: 'Git HTTPSトークンを設定',
    prompt:
      'このトークンの送信先ホストを入力してください。' +
      '保存したトークンはこのホストへのhttps接続にだけ送信され、' +
      '他のホストへは送信されません',
    value: DEFAULT_GIT_TOKEN_HOST,
    ignoreFocusOut: true,
    validateInput: (value) =>
      parseGitTokenHostInput(value) == null
        ? 'ホスト名（例: github.com、git.example.com:8443）を入力してください'
        : null
  })
  if (hostInput == null) return
  const host = parseGitTokenHostInput(hostInput)
  if (host == null) return
  const token = await vscode.window.showInputBox({
    title: `Git HTTPSトークンを設定（${host}）`,
    prompt:
      `${host} 用のPersonal Access Tokenを入力してください。` +
      TOKEN_WARNING +
      ` clone/fetch/pull/pushで ${host} への認証にだけ自動使用されます`,
    password: true,
    ignoreFocusOut: true
  })
  if (token == null || token.trim() === '') return
  await tokenDbSetForHost(host, token.trim())
  sessionTokens.clear()
  void vscode.window.showInformationMessage(
    `Git HTTPSトークンを ${host} 用として保存しました（ブラウザ内IndexedDB）。` +
      TOKEN_WARNING
  )
}

/** 「Browser IDE: Git HTTPSトークンを削除」コマンド本体。 */
export async function deleteGitTokenCommand(): Promise<void> {
  const configured = await gitTokenConfigured()
  if (!configured) {
    void vscode.window.showInformationMessage(
      '保存済みのGit HTTPSトークンはありません'
    )
    return
  }
  const action = await vscode.window.showWarningMessage(
    '保存済みのGit HTTPSトークンをすべて（全ホスト分）削除しますか？',
    { modal: true },
    '削除する'
  )
  if (action !== '削除する') return
  await tokenDbUpdate(() => null)
  sessionTokens.clear()
  void vscode.window.showInformationMessage(
    'Git HTTPSトークンを削除しました'
  )
}

/**
 * clone/fetch/pull/push 用の認証コールバック。
 * isomorphic-git の onAuth/onAuthFailure は remote URL を受け取るため、
 * そのホストに紐付けられたトークンだけを返す。保存済み・環境変数の
 * トークンは https 接続にだけ自動送信し、http では入力を求める。
 */
function makeAuth(env: Record<string, string>) {
  let prompts = 0
  let promptedToken: string | null = null
  let promptedHost = ''
  let promptedIsHttps = false

  const promptForToken = async (
    origin: GitAuthOrigin,
    note: 'other-host' | 'rejected' | null
  ) => {
    if (prompts >= 3) return undefined
    prompts++
    const token = await vscode.window.showInputBox({
      title: `git認証（${origin.host}）`,
      prompt:
        'Personal Access Tokenを入力してください。' +
        (note === 'other-host'
          ? '保存済みトークンは送信先ホストが異なるため送信しません。'
          : note === 'rejected'
            ? '直前の認証が拒否されました。'
            : '') +
        `このホスト（${origin.host}）用のトークンだけを入力してください。` +
        '他ホスト用のトークンは入力しないでください。' +
        (origin.isHttps
          ? '認証成功後にこのホスト専用として保存するか確認します（保存先はブラウザ内IndexedDB）。'
          : 'httpのため平文相当で送信され、保存はされません（セッション内のみ）。') +
        '公共CORSプロキシ（cors.isomorphic-git.org）経由で送信されます',
      password: true,
      ignoreFocusOut: true
    })
    if (!token) return undefined
    sessionTokens.set(origin.origin, token)
    promptedToken = token
    promptedHost = origin.host
    promptedIsHttps = origin.isHttps
    return { username: 'x-access-token', password: token }
  }

  return {
    onAuth: async (url: string) => {
      const origin = gitAuthOrigin(url)
      if (origin == null) return undefined
      if (origin.isHttps) {
        const fromEnv = envGitTokenForHost(env, origin.host)
        if (fromEnv) return { username: 'x-access-token', password: fromEnv }
        const cached = sessionTokens.get(origin.origin)
        if (cached) return { username: 'x-access-token', password: cached }
        const savedTokens = await tokenDbGetAll()
        const saved = gitTokenForHost(savedTokens, origin.host)
        if (saved != null) {
          return { username: 'x-access-token', password: saved }
        }
        return promptForToken(
          origin,
          Object.keys(savedTokens).length > 0 ? 'other-host' : null
        )
      }
      const cached = sessionTokens.get(origin.origin)
      if (cached) return { username: 'x-access-token', password: cached }
      return promptForToken(origin, null)
    },
    onAuthSuccess: async () => {
      if (promptedToken == null) return
      const token = promptedToken
      const host = promptedHost
      const isHttps = promptedIsHttps
      promptedToken = null
      if (!isHttps) return
      if (gitTokenForHost(await tokenDbGetAll(), host) === token) return
      const action = await vscode.window.showInformationMessage(
        `git認証（${host}）に成功しました。トークンを ${host} 専用として保存して次回から自動使用しますか？` +
          '他のホストへは送信されません。' +
          TOKEN_WARNING,
        '保存する',
        '保存しない'
      )
      if (action === '保存する') await tokenDbSetForHost(host, token)
    },
    onAuthFailure: async (url: string) => {
      const origin = gitAuthOrigin(url)
      if (origin == null) return undefined
      sessionTokens.delete(origin.origin)
      promptedToken = null
      // 拒否された自動トークンは再送せず、このホスト用トークンを尋ねる
      return promptForToken(origin, 'rejected')
    }
  }
}

function progressReporter(ctx: ExternalContext) {
  let lastPhase = ''
  let lastPercent = -1
  return ({ phase, loaded, total }: { phase: string; loaded: number; total?: number }) => {
    const percent = total ? Math.floor((loaded / total) * 100) : -1
    if (phase !== lastPhase) {
      if (lastPhase !== '') ctx.write('\n')
      ctx.write(`${phase}...`)
      lastPhase = phase
      lastPercent = -1
    }
    if (percent >= 0 && percent !== lastPercent && percent % 10 === 0) {
      ctx.write(` ${percent}%`)
      lastPercent = percent
    }
  }
}

// --- シェルの git コマンド ---
const GIT_HELP = [
  '使い方: git <command> [args]',
  '  init [-b <branch>]        リポジトリを作成',
  '  status [-s]               状態表示',
  '  add [-f] <path>...        ステージ（. で全部）',
  '  commit -m <msg> [-a]      コミット（--amend可）',
  '  log [--oneline] [-n N]    履歴',
  '  diff [--staged] [path]    差分',
  '  branch [-a] [name] [-d <name>]  ブランチ一覧・作成・削除',
  '  checkout [-b] <branch> / checkout -- <path>',
  '  switch [-c] <branch>      ブランチ切替',
  '  merge <branch> / merge --abort',
  '  restore [--staged] <path> 変更を破棄 / ステージ解除',
  '  reset [--hard|--mixed]    HEADへ戻す',
  '  rm [--cached] <path> / mv <from> <to>',
  '  config [key] [value]      設定（user.name / user.email 等）',
  '  remote [-v] / remote add <name> <url> / remote remove <name>',
  '  clone [--depth N] <url> [dir]',
  '  fetch [remote] / pull [remote] [branch] / push [-u] [-f] [remote] [branch]',
  '  stash [push|pop|apply|list|drop] / tag [name]',
  '  rev-parse [--abbrev-ref] [ref] / show [ref]',
  '各コマンドの詳細は git <command> -h（または git help <command>）。',
  'clone/fetch/pull/pushは公共CORSプロキシ経由。PATはセッション内のみ保持。'
].join('\n')

/** サブコマンド別ヘルプ（git <command> -h / git help <command>）。 */
const GIT_SUBCOMMAND_HELP: Record<string, string> = {
  init: [
    '使い方: git init [-b <branch>] [dir]',
    '空のリポジトリを作成します。dir省略時はカレントディレクトリ。',
    '  -b, --initial-branch <branch>  初期ブランチ名（既定: main）'
  ].join('\n'),
  status: [
    '使い方: git status [-s]',
    '作業ツリーとステージの状態を表示します。',
    '  -s, --short  短い形式で表示'
  ].join('\n'),
  add: [
    '使い方: git add [-f] <path>...',
    '       git add -A',
    '変更をステージします。. で配下全部。',
    '  -A, --all    すべての変更をステージ',
    '  -f, --force  .gitignore対象も強制的に追加'
  ].join('\n'),
  commit: [
    '使い方: git commit -m <message> [-a] [--amend]',
    'ステージ済みの変更をコミットします。エディタ起動は未対応のため -m が必須です。',
    '  -m, --message <message>  コミットメッセージ（複数指定で段落区切り）',
    '  -a, --all                追跡中ファイルの変更をすべてステージしてからコミット',
    '      --amend              直前のコミットを書き換える'
  ].join('\n'),
  log: [
    '使い方: git log [--oneline] [-n <N>] [path]',
    'コミット履歴を表示します。path指定でそのファイルの履歴に絞ります。',
    '      --oneline       1行形式で表示',
    '  -n, --max-count <N> 表示件数の上限'
  ].join('\n'),
  diff: [
    '使い方: git diff [--staged] [path]',
    '差分を表示します。既定は作業ツリーとステージの差分。',
    '      --staged, --cached  ステージとHEADの差分を表示'
  ].join('\n'),
  branch: [
    '使い方: git branch [-a] [name]',
    '       git branch -d <name>',
    '引数なしでブランチ一覧、name指定でブランチ作成、-dで削除します。',
    '  -a, --all  リモート追跡ブランチも表示',
    '  -r         リモート追跡ブランチを表示',
    '  -d, -D     ブランチを削除'
  ].join('\n'),
  checkout: [
    '使い方: git checkout [-b] <branch>',
    '       git checkout -- <path>...',
    'ブランチを切り替えます。origin/main形式のリモートブランチは追跡設定付きで作成します。',
    '-- の後はパス指定となり、ステージ版の内容で作業ツリーを上書きします。',
    '  -b  ブランチを新規作成して切り替える'
  ].join('\n'),
  switch: [
    '使い方: git switch [-c] <branch>',
    'ブランチを切り替えます。',
    '  -c  ブランチを新規作成して切り替える'
  ].join('\n'),
  merge: [
    '使い方: git merge <branch>',
    '       git merge --abort',
    '指定ブランチを現在のブランチへマージします。競合時はマーカー入りファイルは生成されません。',
    '      --abort  マージを中止して戻す'
  ].join('\n'),
  restore: [
    '使い方: git restore [--staged] <path>...',
    '作業ツリーの変更を破棄します。',
    '      --staged  ステージを解除する（作業ツリーはそのまま）'
  ].join('\n'),
  reset: [
    '使い方: git reset [--hard|--mixed] [HEAD]',
    'HEADへ戻します。HEAD以外へのresetは未対応です。',
    '      --hard   作業ツリーとステージをHEADの状態に戻す',
    '      --mixed  ステージだけ解除する（既定）'
  ].join('\n'),
  rm: [
    '使い方: git rm [--cached] <path>...',
    'ファイルを削除してステージします。',
    '      --cached  作業ツリーのファイルは残し、追跡だけ外す'
  ].join('\n'),
  mv: [
    '使い方: git mv <from> <to>',
    'ファイルを移動・リネームしてステージします。toがディレクトリならその中へ移動します。'
  ].join('\n'),
  config: [
    '使い方: git config [--list] [key] [value]',
    'リポジトリ設定を表示・変更します。keyのみで表示、keyとvalueで設定。',
    '  -l, --list  設定をすべて表示',
    '例: git config user.name "Your Name" / git config user.email "you@example.com"'
  ].join('\n'),
  remote: [
    '使い方: git remote [-v]',
    '       git remote add <name> <url>',
    '       git remote remove <name>',
    'リモートの一覧・追加・削除をします。',
    '  -v, --verbose  URLも表示'
  ].join('\n'),
  clone: [
    '使い方: git clone [--depth <N>] [-b <branch>] [--single-branch] <url> [dir]',
    'リポジトリを複製します。公共CORSプロキシ経由で取得します。',
    '      --depth <N>      履歴の深さを制限',
    '  -b <branch>          チェックアウトするブランチ',
    '      --single-branch  指定ブランチだけ取得'
  ].join('\n'),
  fetch: [
    '使い方: git fetch [remote] [branch]',
    'リモートから取得します（作業ツリーは変更しません）。remote既定はorigin。',
    '公共CORSプロキシ経由。認証はPAT（保存済みトークンまたは入力）を使います。'
  ].join('\n'),
  pull: [
    '使い方: git pull [remote] [branch]',
    'リモートから取得して現在のブランチへマージします。remote既定はorigin。',
    '作者情報（user.name / user.email）の設定が必要です。公共CORSプロキシ経由。'
  ].join('\n'),
  push: [
    '使い方: git push [-u] [-f] [remote] [branch]',
    '現在のブランチをリモートへ送ります。remote既定はorigin。公共CORSプロキシ経由。',
    '  -u, --set-upstream  追跡ブランチを設定',
    '  -f, --force         強制push'
  ].join('\n'),
  stash: [
    '使い方: git stash [push [message]|pop|apply|list|drop]',
    '作業中の変更を退避・復元します。引数なしはpushと同じです。',
    '  push [message]  変更を退避',
    '  pop             退避を復元して削除',
    '  apply           退避を復元（残す）',
    '  list            退避の一覧',
    '  drop            退避を削除'
  ].join('\n'),
  tag: [
    '使い方: git tag [name]',
    '引数なしでタグ一覧、name指定で現在のHEADにタグを作成します。'
  ].join('\n'),
  'rev-parse': [
    '使い方: git rev-parse [--abbrev-ref] [ref]',
    'ref（既定: HEAD）をコミットIDに解決して表示します。',
    '      --abbrev-ref  現在のブランチ名を表示'
  ].join('\n'),
  show: [
    '使い方: git show [ref]',
    'コミット（既定: HEAD）の作者とメッセージを表示します。'
  ].join('\n'),
  help: [
    '使い方: git help [command]',
    '全体ヘルプ、または指定コマンドのヘルプを表示します。git <command> -h でも同じです。'
  ].join('\n'),
  version: ['使い方: git version', 'バージョンを表示します（git --version でも同じ）。'].join(
    '\n'
  )
}

/**
 * 引数列に -h / --help があるか（-- 以降はパス指定として数えない。
 * 値を取るオプションの直後の値は数えない）。
 */
function hasHelpFlag(args: string[]): boolean {
  const valueOptions = new Set([
    '-m',
    '--message',
    '-b',
    '--initial-branch',
    '-n',
    '--max-count',
    '--depth'
  ])
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') return false
    if (valueOptions.has(arg)) {
      i++
      continue
    }
    if (arg === '-h' || arg === '--help') return true
  }
  return false
}

interface ParsedArgs {
  flags: Set<string>
  /** 値を取るオプション（-m msg、--depth=1 等） */
  options: Map<string, string[]>
  operands: string[]
}

function parseArgs(
  args: string[],
  valueOptions: Record<string, string> = {}
): ParsedArgs {
  const flags = new Set<string>()
  const options = new Map<string, string[]>()
  const operands: string[] = []
  const pushOption = (name: string, value: string) => {
    const list = options.get(name) ?? []
    list.push(value)
    options.set(name, list)
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      operands.push('--', ...args.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2)
      if (valueOptions[name] != null) {
        const value = eq >= 0 ? arg.slice(eq + 1) : (args[++i] ?? '')
        pushOption(name, value)
        if (valueOptions[name] !== name) pushOption(valueOptions[name], value)
      } else {
        flags.add(name)
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      const chars = arg.slice(1)
      let consumedNext = false
      for (let j = 0; j < chars.length; j++) {
        const c = chars[j]
        if (valueOptions[c] != null) {
          const rest = chars.slice(j + 1)
          const value = rest !== '' ? rest : (args[i + 1] ?? '')
          pushOption(c, value)
          if (valueOptions[c] !== c) pushOption(valueOptions[c], value)
          consumedNext = rest === ''
          break
        }
        flags.add(c)
      }
      if (consumedNext) i++
    } else {
      operands.push(arg)
    }
  }
  return { flags, options, operands }
}

class GitError extends Error {
  constructor(
    message: string,
    readonly code = 1
  ) {
    super(message)
  }
}

export async function runGitCommand(ctx: ExternalContext): Promise<number> {
  const sub = ctx.args[0]
  if (
    sub == null ||
    sub === '--help' ||
    sub === '-h' ||
    sub === 'help' ||
    sub === '--version' ||
    sub === 'version'
  ) {
    return runGitCommandInner(ctx)
  }
  const root =
    sub === 'clone' || sub === 'init'
      ? ctx.cwd
      : ((await findRepoRoot(ctx.cwd)) ?? ctx.cwd)
  return withRepoLock(root, true, () => runGitCommandInner(ctx))
}

async function runGitCommandInner(ctx: ExternalContext): Promise<number> {
  const [sub, ...rest] = ctx.args
  const write = (text: string) => ctx.write(text)
  const line = (text = '') => write(text + '\n')
  try {
    if (sub == null || sub === '--help' || sub === '-h') {
      line(GIT_HELP)
      return sub == null ? 1 : 0
    }
    if (sub === 'help') {
      const target = rest[0]
      if (target == null || target === '-h' || target === '--help') {
        line(target == null ? GIT_HELP : GIT_SUBCOMMAND_HELP.help)
        return 0
      }
      const help = GIT_SUBCOMMAND_HELP[target]
      if (help == null) {
        throw new GitError(
          `git: '${target}' is not a git command（未対応。git --help を参照）`,
          1
        )
      }
      line(help)
      return 0
    }
    if (hasHelpFlag(rest)) {
      const help = GIT_SUBCOMMAND_HELP[sub === '--version' ? 'version' : sub]
      if (help == null) {
        throw new GitError(
          `git: '${sub}' is not a git command（未対応。git --help を参照）`,
          1
        )
      }
      line(help)
      return 0
    }
    if (sub === '--version' || sub === 'version') {
      line('git version 2.x (isomorphic-git 1.45.10, browser-ide)')
      return 0
    }
    const { git, http } = await loadGit()
    const fs = zenfsFs

    // リポジトリ不要なコマンド
    if (sub === 'init') {
      const { options, operands } = parseArgs(rest, { b: 'branch', 'initial-branch': 'branch' })
      const dir = resolvePath(ctx.cwd, operands[0] ?? '.')
      const existed = await isRepoRoot(dir)
      await pfs.mkdir(dir, { recursive: true })
      await git.init({
        fs,
        dir,
        defaultBranch: options.get('b')?.[0] ?? options.get('initial-branch')?.[0] ?? 'main'
      })
      knownRepoRoots.add(canonicalRepoRoot(dir))
      notifyChange(dir, FileChangeType.UPDATED)
      notifyGitChange(dir)
      line(
        existed
          ? `Reinitialized existing Git repository in ${dir}/.git/`
          : `Initialized empty Git repository in ${dir}/.git/`
      )
      return 0
    }
    if (sub === 'clone') {
      const { flags, options, operands } = parseArgs(rest, { depth: 'depth', b: 'branch' })
      const url = operands[0]
      if (!url) throw new GitError('使い方: git clone [--depth N] <url> [dir]', 129)
      const name =
        operands[1] ?? url.replace(/\/+$/, '').split('/').pop()!.replace(/\.git$/, '')
      const dir = resolvePath(ctx.cwd, name)
      if ((await pathExists(dir)) && (await pfs.readdir(dir)).length > 0) {
        throw new GitError(`fatal: destination path '${name}' already exists and is not an empty directory.`)
      }
      line(`Cloning into '${name}'...`)
      const before = await listTree(ctx.cwd)
      await git.clone({
        fs,
        http,
        dir,
        url,
        corsProxy: CORS_PROXY,
        ref: options.get('b')?.[0],
        depth: options.has('depth') ? Number(options.get('depth')![0]) : undefined,
        singleBranch: flags.has('single-branch'),
        onProgress: progressReporter(ctx),
        onMessage: (message) => write(message),
        ...makeAuth(ctx.env)
      })
      write('\n')
      knownRepoRoots.add(canonicalRepoRoot(dir))
      await notifyTreeDiff(ctx.cwd, before)
      notifyGitChange(dir)
      return 0
    }

    const root = await findRepoRoot(ctx.cwd)
    if (root == null) {
      throw new GitError(
        'fatal: not a git repository (or any of the parent directories): .git\n' +
          'git init でリポジトリを作成できます'
      )
    }
    knownRepoRoots.add(canonicalRepoRoot(root))
    const rel = (path: string): string => {
      const r = repoRelative(root, resolvePath(ctx.cwd, path))
      if (r == null) throw new GitError(`fatal: ${path}: リポジトリの外です`)
      return r
    }
    const authorOrThrow = async (): Promise<Author> => {
      const author = await getAuthor(root, ctx.env)
      if (author == null) throw new GitError(AUTHOR_HINT.trimEnd())
      return author
    }

    switch (sub) {
      case 'status': {
        const { flags } = parseArgs(rest)
        const statuses = await getStatusesInner(root)
        const branch = await currentBranchInner(root)
        if (flags.has('s') || flags.has('short')) {
          for (const s of statuses) {
            const x =
              s.staged === 'added'
                ? 'A'
                : s.staged === 'modified'
                  ? 'M'
                  : s.staged === 'deleted'
                    ? 'D'
                    : s.unstaged === 'untracked'
                      ? '?'
                      : ' '
            const y =
              s.unstaged === 'modified'
                ? 'M'
                : s.unstaged === 'deleted'
                  ? 'D'
                  : s.unstaged === 'untracked'
                    ? '?'
                    : ' '
            line(`${x}${y} ${s.filepath}`)
          }
          return 0
        }
        line(branch != null ? `On branch ${branch}` : 'HEAD detached')
        const staged = statuses.filter((s) => s.staged != null)
        const unstaged = statuses.filter(
          (s) => s.unstaged === 'modified' || s.unstaged === 'deleted'
        )
        const untracked = statuses.filter((s) => s.unstaged === 'untracked')
        if (staged.length > 0) {
          line('\nChanges to be committed:')
          for (const s of staged) line(`\t${kindLabel(s.staged!)}:   ${s.filepath}`)
        }
        if (unstaged.length > 0) {
          line('\nChanges not staged for commit:')
          for (const s of unstaged) line(`\t${kindLabel(s.unstaged!)}:   ${s.filepath}`)
        }
        if (untracked.length > 0) {
          line('\nUntracked files:')
          for (const s of untracked) line(`\t${s.filepath}`)
        }
        if (statuses.length === 0) line('nothing to commit, working tree clean')
        else if (staged.length === 0) line('\nno changes added to commit (use "git add")')
        return 0
      }
      case 'add': {
        const { flags, operands } = parseArgs(rest)
        if (operands.length === 0 && !flags.has('A') && !flags.has('all')) {
          throw new GitError('使い方: git add [-f] <path>...（. で全部）', 129)
        }
        const targets = flags.has('A') || flags.has('all') ? ['.'] : operands
        const statuses = await getStatusesInner(root)
        for (const target of targets) {
          const prefix = rel(target)
          const matched = statuses.filter(
            (s) =>
              prefix === '' ||
              s.filepath === prefix ||
              s.filepath.startsWith(`${prefix}/`)
          )
          if (matched.length === 0) {
            // 変更なし or 無視対象。存在確認とignore判定だけする
            const abs = resolvePath(ctx.cwd, target)
            if (!(await pathExists(abs))) {
              throw new GitError(`fatal: pathspec '${target}' did not match any files`)
            }
            if (
              prefix !== '' &&
              (await git.isIgnored({ fs, dir: root, filepath: prefix })) &&
              !flags.has('f') &&
              !flags.has('force')
            ) {
              throw new GitError(
                `The following paths are ignored by one of your .gitignore files:\n${prefix}\nhint: Use -f if you really want to add them.`
              )
            }
            if (prefix !== '' && (await pfs.stat(abs)).isFile()) {
              await git.add({ fs, dir: root, filepath: prefix, force: flags.has('f') })
            }
            continue
          }
          for (const s of matched) await stageFileInner(root, s.filepath)
        }
        notifyGitChange(root)
        return 0
      }
      case 'commit': {
        const { flags, options } = parseArgs(rest, { m: 'message' })
        const messages = options.get('message') ?? options.get('m') ?? []
        if (messages.length === 0) {
          throw new GitError('使い方: git commit -m <message>（エディタ起動は未対応）', 129)
        }
        if (flags.has('a') || flags.has('all')) {
          for (const s of await getStatusesInner(root)) {
            if (s.unstaged != null && s.unstaged !== 'untracked') {
              await stageFileInner(root, s.filepath)
            }
          }
        }
        const statuses = await getStatusesInner(root)
        if (!flags.has('amend') && !statuses.some((s) => s.staged != null)) {
          line('nothing to commit (use "git add" to stage changes)')
          return 1
        }
        const author = await authorOrThrow()
        const oid = await commitRepoInner(root, messages.join('\n\n'), author, flags.has('amend'))
        const branch = await currentBranchInner(root)
        line(`[${branch ?? 'detached HEAD'} ${oid.slice(0, 7)}] ${messages[0]}`)
        return 0
      }
      case 'log': {
        const { flags, options, operands } = parseArgs(rest, { n: 'n', 'max-count': 'n' })
        const depth = Number(options.get('n')?.[0] ?? options.get('max-count')?.[0] ?? 0) || undefined
        let commits
        try {
          commits = await git.log({
            fs,
            dir: root,
            depth,
            filepath: operands[0] != null ? rel(operands[0]) : undefined
          })
        } catch {
          throw new GitError(
            `fatal: your current branch '${(await currentBranchInner(root)) ?? ''}' does not have any commits yet`
          )
        }
        for (const entry of commits) {
          const message = entry.commit.message.trim()
          if (flags.has('oneline')) {
            line(`${entry.oid.slice(0, 7)} ${message.split('\n')[0]}`)
          } else {
            line(`commit ${entry.oid}`)
            line(
              `Author: ${entry.commit.author.name} <${entry.commit.author.email}>`
            )
            line(
              `Date:   ${new Date(entry.commit.author.timestamp * 1000).toString()}`
            )
            line('')
            for (const l of message.split('\n')) line(`    ${l}`)
            line('')
          }
        }
        return 0
      }
      case 'diff': {
        const { flags, operands } = parseArgs(rest)
        const staged = flags.has('staged') || flags.has('cached')
        const filter = operands[0] != null ? rel(operands[0]) : null
        const statuses = (await getStatusesInner(root)).filter(
          (s) =>
            (staged ? s.staged != null : s.unstaged === 'modified' || s.unstaged === 'deleted') &&
            (filter == null || s.filepath === filter || s.filepath.startsWith(`${filter}/`))
        )
        for (const s of statuses) {
          const oldBytes = staged
            ? await readHeadContentInner(root, s.filepath)
            : await readStageContentInner(root, s.filepath)
          const newBytes = staged
            ? await readStageContentInner(root, s.filepath)
            : await pfs.readFile(joinPath(root, s.filepath)).catch(() => null)
          write(
            unifiedDiff(
              s.filepath,
              oldBytes,
              newBytes == null ? null : new Uint8Array(newBytes)
            )
          )
        }
        return 0
      }
      case 'branch': {
        const { flags, operands } = parseArgs(rest)
        if (flags.has('d') || flags.has('D')) {
          if (!operands[0]) throw new GitError('使い方: git branch -d <name>', 129)
          await git.deleteBranch({ fs, dir: root, ref: operands[0] })
          line(`Deleted branch ${operands[0]}.`)
          notifyGitChange(root)
          return 0
        }
        if (operands[0] != null) {
          await git.branch({ fs, dir: root, ref: operands[0] })
          notifyGitChange(root)
          return 0
        }
        const current = await currentBranchInner(root)
        for (const name of await git.listBranches({ fs, dir: root })) {
          line(`${name === current ? '* ' : '  '}${name}`)
        }
        if (flags.has('a') || flags.has('all') || flags.has('r')) {
          for (const name of await listRemoteBranchesInner(root)) {
            line(`  remotes/${name}`)
          }
        }
        return 0
      }
      case 'checkout':
      case 'switch': {
        const { flags, operands } = parseArgs(rest)
        const create = flags.has('b') || flags.has('c')
        const dashDash = operands.indexOf('--')
        if (dashDash >= 0) {
          // git checkout -- <path>: index版で上書き
          for (const target of operands.slice(dashDash + 1)) {
            const filepath = rel(target)
            const content = await readStageContentInner(root, filepath)
            if (content == null) {
              await pfs.rm(joinPath(root, filepath), { force: true })
              notifyChange(joinPath(root, filepath), FileChangeType.DELETED)
            } else {
              await pfs.writeFile(joinPath(root, filepath), content)
              notifyChange(joinPath(root, filepath), FileChangeType.UPDATED)
            }
          }
          notifyGitChange(root)
          return 0
        }
        const target = operands[0]
        if (!target) throw new GitError(`使い方: git ${sub} [-${sub === 'switch' ? 'c' : 'b'}] <branch>`, 129)
        const before = await listTree(root)
        if (create) {
          await git.branch({ fs, dir: root, ref: target, checkout: true })
          line(`Switched to a new branch '${target}'`)
        } else {
          const locals = await git.listBranches({ fs, dir: root })
          const remotes = await listRemoteBranchesInner(root)
          if (!locals.includes(target) && remotes.includes(target)) {
            // origin/main 形式: ローカルブランチを作って追跡設定
            const local = target.split('/').slice(1).join('/')
            await git.branch({ fs, dir: root, ref: local, object: target, checkout: true })
            await git.setConfig({
              fs,
              dir: root,
              path: `branch.${local}.remote`,
              value: target.split('/')[0]
            })
            await git.setConfig({
              fs,
              dir: root,
              path: `branch.${local}.merge`,
              value: `refs/heads/${local}`
            })
            line(`branch '${local}' set up to track '${target}'.`)
            line(`Switched to a new branch '${local}'`)
          } else {
            await git.checkout({ fs, dir: root, ref: target })
            line(`Switched to branch '${target}'`)
          }
        }
        await notifyTreeDiff(root, before)
        return 0
      }
      case 'merge': {
        const { flags, operands } = parseArgs(rest)
        if (flags.has('abort')) {
          await git.abortMerge({ fs, dir: root })
          line('Merge aborted.')
          notifyGitChange(root)
          return 0
        }
        const theirs = operands[0]
        if (!theirs) throw new GitError('使い方: git merge <branch>', 129)
        const author = await authorOrThrow()
        const before = await listTree(root)
        try {
          const result = await git.merge({ fs, dir: root, theirs, author })
          if (!result.alreadyMerged) {
            // isomorphic-gitのmergeは作業ツリーを更新しないため、明示的にcheckoutする
            const branch = await currentBranchInner(root)
            await git.checkout({ fs, dir: root, ref: branch ?? 'HEAD' })
          }
          if (result.alreadyMerged) line('Already up to date.')
          else if (result.fastForward) line(`Fast-forward to ${result.oid?.slice(0, 7) ?? theirs}`)
          else line(`Merge made by the 'ort' strategy. (${result.oid?.slice(0, 7) ?? ''})`)
        } catch (e) {
          const err = e as { code?: string; data?: { filepaths?: string[] } }
          if (err.code === 'MergeConflictError') {
            const files = err.data?.filepaths ?? []
            for (const f of files) line(`CONFLICT (content): Merge conflict in ${f}`)
            line('Automatic merge failed; fix conflicts and then commit the result.')
            line('（競合マーカー入りファイルは未生成。git merge --abort で戻せます）')
            await notifyTreeDiff(root, before)
            return 1
          }
          throw e
        }
        await notifyTreeDiff(root, before)
        return 0
      }
      case 'restore': {
        const { flags, operands } = parseArgs(rest)
        if (operands.length === 0) throw new GitError('使い方: git restore [--staged] <path>...', 129)
        for (const target of operands) {
          const filepath = rel(target)
          if (flags.has('staged')) {
            await unstageFileInner(root, filepath)
          } else {
            const content = await readStageContentInner(root, filepath)
            if (content == null) {
              throw new GitError(`error: pathspec '${target}' did not match any file(s) known to git`)
            }
            await pfs.writeFile(joinPath(root, filepath), content)
            notifyChange(joinPath(root, filepath), FileChangeType.UPDATED)
          }
        }
        notifyGitChange(root)
        return 0
      }
      case 'reset': {
        const { flags, operands } = parseArgs(rest)
        if (operands[0] != null && operands[0] !== 'HEAD') {
          throw new GitError('git reset はHEADへの --hard / --mixed のみ対応しています')
        }
        const before = await listTree(root)
        if (flags.has('hard')) {
          const branch = await currentBranchInner(root)
          await git.checkout({ fs, dir: root, ref: branch ?? 'HEAD' })
          const oid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' }).catch(() => '')
          line(`HEAD is now at ${oid.slice(0, 7)}`)
        } else {
          for (const s of await getStatusesInner(root)) {
            if (s.staged != null) await unstageFileInner(root, s.filepath)
          }
          line('Unstaged changes after reset:')
          for (const s of await getStatusesInner(root)) {
            if (s.unstaged === 'modified' || s.unstaged === 'deleted') {
              line(`${s.unstaged === 'modified' ? 'M' : 'D'}\t${s.filepath}`)
            }
          }
        }
        await notifyTreeDiff(root, before)
        return 0
      }
      case 'rm': {
        const { flags, operands } = parseArgs(rest)
        if (operands.length === 0) throw new GitError('使い方: git rm [--cached] <path>...', 129)
        for (const target of operands) {
          const filepath = rel(target)
          await git.remove({ fs, dir: root, filepath })
          if (!flags.has('cached')) {
            await pfs.rm(joinPath(root, filepath), { force: true })
            notifyChange(joinPath(root, filepath), FileChangeType.DELETED)
          }
          line(`rm '${filepath}'`)
        }
        notifyGitChange(root)
        return 0
      }
      case 'mv': {
        const { operands } = parseArgs(rest)
        if (operands.length < 2) throw new GitError('使い方: git mv <from> <to>', 129)
        const from = rel(operands[0])
        let to = rel(operands[1])
        const toAbs = joinPath(root, to)
        const toStat = await pfs.stat(toAbs).catch(() => null)
        if (toStat?.isDirectory()) to = `${to}/${from.split('/').pop()}`
        await pfs.mkdir(joinPath(root, to).slice(0, joinPath(root, to).lastIndexOf('/')), {
          recursive: true
        })
        await pfs.rename(joinPath(root, from), joinPath(root, to))
        await git.remove({ fs, dir: root, filepath: from }).catch(() => {})
        await git.add({ fs, dir: root, filepath: to })
        notifyChange(joinPath(root, from), FileChangeType.DELETED)
        notifyChange(joinPath(root, to), FileChangeType.ADDED)
        notifyGitChange(root)
        return 0
      }
      case 'config': {
        const { flags, operands } = parseArgs(rest)
        if (flags.has('list') || flags.has('l')) {
          const text = await pfs
            .readFile(`${root}/.git/config`, 'utf8')
            .catch(() => '')
          let section = ''
          for (const raw of String(text).split('\n')) {
            const l = raw.trim()
            const sec = l.match(/^\[(.+?)(?:\s+"(.+)")?\]$/)
            if (sec) {
              section = sec[2] ? `${sec[1]}.${sec[2]}` : sec[1]
              continue
            }
            const kv = l.match(/^([^=]+?)\s*=\s*(.*)$/)
            if (kv && section) line(`${section}.${kv[1].trim()}=${kv[2].trim()}`)
          }
          return 0
        }
        const [key, value] = operands
        if (!key) throw new GitError('使い方: git config [--list] [key] [value]', 129)
        if (value == null) {
          const current = await git
            .getConfig({ fs, dir: root, path: key })
            .catch(() => undefined)
          if (current == null) return 1
          line(String(current))
          return 0
        }
        await git.setConfig({ fs, dir: root, path: key, value })
        notifyGitChange(root)
        return 0
      }
      case 'remote': {
        const { flags, operands } = parseArgs(rest)
        if (operands[0] === 'add') {
          if (!operands[1] || !operands[2]) {
            throw new GitError('使い方: git remote add <name> <url>', 129)
          }
          await git.addRemote({ fs, dir: root, remote: operands[1], url: operands[2] })
          notifyGitChange(root)
          return 0
        }
        if (operands[0] === 'remove' || operands[0] === 'rm') {
          if (!operands[1]) throw new GitError('使い方: git remote remove <name>', 129)
          await git.deleteRemote({ fs, dir: root, remote: operands[1] })
          notifyGitChange(root)
          return 0
        }
        for (const remote of await git.listRemotes({ fs, dir: root })) {
          if (flags.has('v') || flags.has('verbose')) {
            line(`${remote.remote}\t${remote.url} (fetch)`)
            line(`${remote.remote}\t${remote.url} (push)`)
          } else {
            line(remote.remote)
          }
        }
        return 0
      }
      case 'fetch': {
        const { operands } = parseArgs(rest)
        const result = await git.fetch({
          fs,
          http,
          dir: root,
          remote: operands[0] ?? 'origin',
          ref: operands[1],
          corsProxy: CORS_PROXY,
          onProgress: progressReporter(ctx),
          onMessage: (message) => write(message),
          ...makeAuth(ctx.env)
        })
        write('\n')
        line(
          result.fetchHead != null
            ? `From ${operands[0] ?? 'origin'}: FETCH_HEAD ${result.fetchHead.slice(0, 7)}`
            : 'Already up to date.'
        )
        notifyGitChange(root)
        return 0
      }
      case 'pull': {
        const { operands } = parseArgs(rest)
        const author = await authorOrThrow()
        const before = await listTree(root)
        await git.pull({
          fs,
          http,
          dir: root,
          remote: operands[0] ?? 'origin',
          ref: operands[1],
          corsProxy: CORS_PROXY,
          author,
          onProgress: progressReporter(ctx),
          onMessage: (message) => write(message),
          ...makeAuth(ctx.env)
        })
        write('\n')
        await notifyTreeDiff(root, before)
        return 0
      }
      case 'push': {
        const { flags, operands } = parseArgs(rest)
        const remote = operands[0] ?? 'origin'
        const branch = operands[1] ?? (await currentBranchInner(root))
        if (branch == null) throw new GitError('fatal: HEAD detached ではpushできません')
        const result = await git.push({
          fs,
          http,
          dir: root,
          remote,
          ref: branch,
          remoteRef: branch,
          force: flags.has('f') || flags.has('force'),
          corsProxy: CORS_PROXY,
          onProgress: progressReporter(ctx),
          onMessage: (message) => write(message),
          ...makeAuth(ctx.env)
        })
        write('\n')
        if (result.ok) line(`To ${remote}: ${branch} -> ${branch}`)
        else line(`push結果: ${JSON.stringify(result)}`)
        if (flags.has('u') || flags.has('set-upstream')) {
          await git.setConfig({ fs, dir: root, path: `branch.${branch}.remote`, value: remote })
          await git.setConfig({
            fs,
            dir: root,
            path: `branch.${branch}.merge`,
            value: `refs/heads/${branch}`
          })
          line(`branch '${branch}' set up to track '${remote}/${branch}'.`)
        }
        notifyGitChange(root)
        return result.ok ? 0 : 1
      }
      case 'stash': {
        const { operands } = parseArgs(rest)
        const op = operands[0] ?? 'push'
        const before = await listTree(root)
        if (op === 'list') {
          const result = (await git.stash({ fs, dir: root, op: 'list' })) as unknown
          if (Array.isArray(result)) for (const entry of result) line(String(entry))
          else if (typeof result === 'string' && result !== '') line(result.trimEnd())
          return 0
        }
        if (op === 'push' || op === 'save') {
          await git.stash({ fs, dir: root, op: 'push', message: operands[1] })
          line('Saved working directory and index state')
        } else if (op === 'pop' || op === 'apply' || op === 'drop') {
          await git.stash({ fs, dir: root, op })
          line(`stash ${op} 完了`)
        } else {
          throw new GitError(`git stash ${op} は未対応です（push/pop/apply/list/drop）`)
        }
        await notifyTreeDiff(root, before)
        return 0
      }
      case 'tag': {
        const { operands } = parseArgs(rest)
        if (operands[0] == null) {
          for (const name of await git.listTags({ fs, dir: root })) line(name)
          return 0
        }
        await git.tag({ fs, dir: root, ref: operands[0] })
        notifyGitChange(root)
        return 0
      }
      case 'rev-parse': {
        const { flags, operands } = parseArgs(rest)
        if (flags.has('abbrev-ref')) {
          line((await currentBranchInner(root)) ?? 'HEAD')
          return 0
        }
        const ref = operands[0] ?? 'HEAD'
        line(await git.resolveRef({ fs, dir: root, ref }))
        return 0
      }
      case 'show': {
        const { operands } = parseArgs(rest)
        const ref = operands[0] ?? 'HEAD'
        const oid = await git.resolveRef({ fs, dir: root, ref })
        const { commit } = await git.readCommit({ fs, dir: root, oid })
        line(`commit ${oid}`)
        line(`Author: ${commit.author.name} <${commit.author.email}>`)
        line('')
        for (const l of commit.message.trim().split('\n')) line(`    ${l}`)
        return 0
      }
      default:
        throw new GitError(
          `git: '${sub}' is not a git command（未対応。git --help を参照）`,
          1
        )
    }
  } catch (e) {
    if (e instanceof GitError) {
      ctx.writeErr(e.message + '\n')
      return e.code
    }
    const err = e as { code?: string; message?: string; data?: unknown }
    ctx.writeErr(`fatal: ${err.message ?? String(e)}\n`)
    return 1
  }
}

function kindLabel(kind: ChangeKind): string {
  switch (kind) {
    case 'added':
      return 'new file'
    case 'modified':
      return 'modified'
    case 'deleted':
      return 'deleted'
    case 'untracked':
      return 'untracked'
  }
}

// --- unified diff（行単位LCS、コンテキスト3行） ---
function unifiedDiff(
  filepath: string,
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null
): string {
  const isBinary = (bytes: Uint8Array | null) =>
    bytes != null && bytes.subarray(0, 8000).includes(0)
  const header =
    `diff --git a/${filepath} b/${filepath}\n` +
    `--- ${oldBytes == null ? '/dev/null' : `a/${filepath}`}\n` +
    `+++ ${newBytes == null ? '/dev/null' : `b/${filepath}`}\n`
  if (isBinary(oldBytes) || isBinary(newBytes)) {
    return header + `Binary files differ\n`
  }
  const oldLines = oldBytes == null ? [] : splitLines(new TextDecoder().decode(oldBytes))
  const newLines = newBytes == null ? [] : splitLines(new TextDecoder().decode(newBytes))
  const ops = diffLines(oldLines, newLines)
  // ハンク化（コンテキスト3行、近い変更は結合）
  const CONTEXT = 3
  const hunks: { start: number; end: number }[] = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === 'same') continue
    const start = Math.max(0, i - CONTEXT)
    const end = Math.min(ops.length, i + CONTEXT + 1)
    const last = hunks[hunks.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else hunks.push({ start, end })
  }
  let out = header
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end)
    const oldStart = ops.slice(0, hunk.start).filter((o) => o.type !== 'add').length
    const newStart = ops.slice(0, hunk.start).filter((o) => o.type !== 'del').length
    const oldCount = slice.filter((o) => o.type !== 'add').length
    const newCount = slice.filter((o) => o.type !== 'del').length
    out += `@@ -${oldCount === 0 ? oldStart : oldStart + 1},${oldCount} +${newCount === 0 ? newStart : newStart + 1},${newCount} @@\n`
    for (const op of slice) {
      out += `${op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '}${op.line}\n`
    }
  }
  return out
}

function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

interface DiffOp {
  type: 'same' | 'add' | 'del'
  line: string
}

function diffLines(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length
  const m = newLines.length
  if (n * m > 4_000_000) {
    // 大きすぎる場合は全置換として出す
    return [
      ...oldLines.map((line): DiffOp => ({ type: 'del', line })),
      ...newLines.map((line): DiffOp => ({ type: 'add', line }))
    ]
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        oldLines[i] === newLines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'same', line: oldLines[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', line: oldLines[i] })
      i++
    } else {
      ops.push({ type: 'add', line: newLines[j] })
      j++
    }
  }
  while (i < n) ops.push({ type: 'del', line: oldLines[i++] })
  while (j < m) ops.push({ type: 'add', line: newLines[j++] })
  return ops
}
