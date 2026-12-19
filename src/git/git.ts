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
import { t, type PlainMessageKey } from '../i18n'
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
import {
  conflictKindFromStages,
  conflictShortCode,
  mergedResultFor,
  parseGitIndexEntries,
  parseGitIndexStages,
  type ConflictKind
} from './merge-core.js'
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
            new Error(t('git.fetchTimeout'))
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
  /** 未マージ（競合）状態。ある場合は staged/unstaged より優先して表示する */
  conflict?: ConflictKind
}

export type { ConflictKind }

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
  const statuses = statusesFromMatrix(matrix)
  // 未マージindex（stage 1/2/3）は statusMatrix のコードだけでは
  // 通常のステージ済み+未ステージ変更と区別できないため、indexを直接読む
  const stages = await readIndexStages(root)
  if (stages.size > 0) {
    const byPath = new Map(statuses.map((s) => [s.filepath, s]))
    for (const [filepath, pathStages] of stages) {
      const conflict = conflictKindFromStages(pathStages)
      if (conflict == null) continue
      const status = byPath.get(filepath) ?? { filepath }
      status.conflict = conflict
      delete status.staged
      delete status.unstaged
      if (!byPath.has(filepath)) {
        statuses.push(status)
        byPath.set(filepath, status)
      }
    }
    statuses.sort((a, b) => a.filepath.localeCompare(b.filepath))
  }
  return statuses
}

// --- マージ途中状態（MERGE_HEAD / MERGE_MSG） ---

/** .git がファイル（gitdir: ...）の場合も含め実gitdirを返す。 */
async function resolveGitDir(root: string): Promise<string> {
  const dotGit = joinPath(root, '.git')
  try {
    const stat = await pfs.stat(dotGit)
    if (stat.isDirectory()) return dotGit
    const text = String(await pfs.readFile(dotGit, 'utf8'))
    const match = text.match(/^gitdir:\s*(.+)$/m)
    if (match) return resolvePath(root, match[1].trim())
  } catch {
    // .gitが読めない場合は通常形を返す
  }
  return dotGit
}

/** indexファイルからパス -> stage番号配列を読む（無ければ空）。 */
async function readIndexStages(root: string): Promise<Map<string, number[]>> {
  try {
    const gitDir = await resolveGitDir(root)
    const bytes = await pfs.readFile(`${gitDir}/index`)
    return parseGitIndexStages(new Uint8Array(bytes))
  } catch {
    return new Map()
  }
}

/** 未マージ（競合）パスの一覧。 */
async function unmergedPathsInner(root: string): Promise<string[]> {
  const stages = await readIndexStages(root)
  return [...stages.entries()]
    .filter(([, pathStages]) => conflictKindFromStages(pathStages) != null)
    .map(([filepath]) => filepath)
    .sort()
}

interface MergeState {
  /** 相手コミットoid（MERGE_HEAD） */
  head: string
  /** 既定マージコミットメッセージ（MERGE_MSG） */
  message: string
}

async function readMergeState(root: string): Promise<MergeState | null> {
  const gitDir = await resolveGitDir(root)
  const head = await pfs
    .readFile(`${gitDir}/MERGE_HEAD`, 'utf8')
    .then((text) => String(text).trim())
    .catch(() => '')
  if (!/^[0-9a-f]{40}$/.test(head)) return null
  const message = await pfs
    .readFile(`${gitDir}/MERGE_MSG`, 'utf8')
    .then((text) => String(text).trim())
    .catch(() => '')
  return { head, message }
}

async function writeMergeState(root: string, state: MergeState): Promise<void> {
  const gitDir = await resolveGitDir(root)
  await pfs.writeFile(`${gitDir}/MERGE_HEAD`, `${state.head}\n`)
  await pfs.writeFile(`${gitDir}/MERGE_MSG`, `${state.message}\n`)
}

async function clearMergeState(root: string): Promise<void> {
  const gitDir = await resolveGitDir(root)
  await pfs.rm(`${gitDir}/MERGE_HEAD`, { force: true }).catch(() => {})
  await pfs.rm(`${gitDir}/MERGE_MSG`, { force: true }).catch(() => {})
}

export interface MergeProgress {
  inProgress: boolean
  unmerged: string[]
}

/** SCMビュー用: マージ途中かどうかと未解消競合の一覧。 */
export function getMergeProgress(root: string): Promise<MergeProgress> {
  return withRepoLock(root, false, async () => ({
    inProgress: (await readMergeState(root)) != null,
    unmerged: await unmergedPathsInner(root)
  }))
}

/** ref（ブランチ・タグ・oid）をコミットoidへ解決する。 */
async function resolveCommitOid(root: string, ref: string): Promise<string> {
  const { git } = await loadGit()
  let oid = await git.resolveRef({ fs: zenfsFs, dir: root, ref })
  // 注釈付きタグはコミットまで辿る
  for (let i = 0; i < 5; i++) {
    try {
      await git.readCommit({ fs: zenfsFs, dir: root, oid })
      return oid
    } catch {
      const { tag } = await git.readTag({ fs: zenfsFs, dir: root, oid })
      oid = tag.object
    }
  }
  return oid
}

/** コミットのツリーを パス -> blob oid のMapで返す。 */
async function treeFileMap(
  root: string,
  commitOid: string
): Promise<Map<string, string>> {
  const { git } = await loadGit()
  const out = new Map<string, string>()
  await git.walk({
    fs: zenfsFs,
    dir: root,
    trees: [git.TREE({ ref: commitOid })],
    map: async (filepath, [entry]) => {
      if (entry != null && (await entry.type()) === 'blob') {
        out.set(filepath, await entry.oid())
      }
      return undefined
    }
  })
  return out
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

const authorHint = (): string => t('git.authorHint')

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

/**
 * ステージ済みをコミットする。oidを返す。
 * 未マージindexが残っていればエラー。マージ途中（MERGE_HEADあり）なら
 * 第2親に相手コミットを持つマージコミットを作り、マージ状態を消す。
 */
async function commitRepoInner(
  root: string,
  message: string,
  author: Author,
  amend = false
): Promise<string> {
  const { git } = await loadGit()
  const unmerged = await unmergedPathsInner(root)
  if (unmerged.length > 0) {
    throw new Error(
      t('git.commitUnmerged', { files: unmerged.join('\n') })
    )
  }
  const mergeState = amend ? null : await readMergeState(root)
  let parent: string[] | undefined
  if (mergeState != null) {
    const headOid = await git.resolveRef({ fs: zenfsFs, dir: root, ref: 'HEAD' })
    parent = [headOid, mergeState.head]
  }
  const oid = await git.commit({
    fs: zenfsFs,
    dir: root,
    message,
    author,
    amend,
    parent,
    // マージコミットは解消結果がHEADと同一でも作る（本家同様）
    disallowEmpty: !amend && mergeState == null
  })
  if (mergeState != null) await clearMergeState(root)
  notifyGitChange(root)
  return oid
}

// --- マージ実行（merge / pull / SCM同期で共用） ---

export interface MergeOutcome {
  /** 競合ファイル（空なら成功） */
  conflicts: string[]
  alreadyMerged?: boolean
  fastForward?: boolean
  oid?: string
}

/**
 * 競合で止まったマージの後始末。
 * isomorphic-git は競合マーカーと未マージindexを書くが、片側だけの
 * 変更（theirs側の追加・変更・削除）をindexへ反映しないため、
 * 3者比較で自動マージ結果をステージ／削除まで揃える（本家gitの
 * 「自動マージ分はステージ済み」状態に合わせる）。
 */
async function applyAutoMergedToIndex(
  root: string,
  headOid: string,
  theirOid: string,
  conflictPaths: Set<string>
): Promise<void> {
  const { git } = await loadGit()
  const baseOids = await git
    .findMergeBase({ fs: zenfsFs, dir: root, oids: [headOid, theirOid] })
    .catch(() => [] as string[])
  if (baseOids.length !== 1) return
  const [base, ours, theirs] = await Promise.all([
    treeFileMap(root, baseOids[0]),
    treeFileMap(root, headOid),
    treeFileMap(root, theirOid)
  ])
  const paths = new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])
  for (const filepath of paths) {
    if (conflictPaths.has(filepath)) continue
    const result = mergedResultFor(
      base.get(filepath) ?? null,
      ours.get(filepath) ?? null,
      theirs.get(filepath) ?? null
    )
    if (result.action !== 'take') continue
    const abs = joinPath(root, filepath)
    if (result.oid == null) {
      // theirs側で削除され、oursは無変更: 作業ツリーとindexから消す
      await pfs.rm(abs, { force: true }).catch(() => {})
      await git.remove({ fs: zenfsFs, dir: root, filepath }).catch(() => {})
    } else {
      // 作業ツリーにはマージ結果が書かれているはず。無ければblobから復元
      if (!(await pathExists(abs))) {
        const { blob } = await git.readBlob({ fs: zenfsFs, dir: root, oid: result.oid })
        const dir = abs.slice(0, abs.lastIndexOf('/'))
        await pfs.mkdir(dir, { recursive: true }).catch(() => {})
        await pfs.writeFile(abs, blob)
      }
      await git.add({ fs: zenfsFs, dir: root, filepath })
    }
  }
}

/**
 * theirs（ブランチ名・リモート追跡・oid）を現在ブランチへマージする。
 * 競合時はマーカー入りファイル＋未マージindex＋MERGE_HEAD/MERGE_MSGを
 * 残して conflicts を返す（例外にしない）。呼び出し側はリポジトリ
 * ロック保持中であること。
 */
async function mergeIntoCurrentInner(
  root: string,
  theirs: string,
  author: Author,
  message?: string
): Promise<MergeOutcome> {
  const { git } = await loadGit()
  const existing = await readMergeState(root)
  if (existing != null) {
    const unmerged = await unmergedPathsInner(root)
    throw new Error(
      unmerged.length > 0
        ? t('git.mergeUnmergedExists')
        : t('git.mergeNotConcluded')
    )
  }
  const branch = await currentBranchInner(root)
  const theirOid = await resolveCommitOid(root, theirs)
  const headOid = await git
    .resolveRef({ fs: zenfsFs, dir: root, ref: 'HEAD' })
    .catch(() => null)
  const mergeMessage =
    message ??
    (theirs.includes('/')
      ? `Merge remote-tracking branch '${theirs}'`
      : `Merge branch '${theirs}'${branch != null && branch !== 'main' && branch !== 'master' ? ` into ${branch}` : ''}`)
  try {
    const result = await git.merge({
      fs: zenfsFs,
      dir: root,
      theirs,
      author,
      message: mergeMessage,
      abortOnConflict: false
    })
    if (!result.alreadyMerged) {
      // isomorphic-gitのmergeは作業ツリーを更新しないため、明示的にcheckoutする
      await git.checkout({ fs: zenfsFs, dir: root, ref: branch ?? 'HEAD' })
    }
    notifyGitChange(root)
    return {
      conflicts: [],
      alreadyMerged: result.alreadyMerged,
      fastForward: result.fastForward,
      oid: result.oid
    }
  } catch (e) {
    const err = e as {
      code?: string
      data?: { filepaths?: string[] }
    }
    if (err.code !== 'MergeConflictError') throw e
    const conflicts = err.data?.filepaths ?? []
    await writeMergeState(root, { head: theirOid, message: mergeMessage })
    if (headOid != null) {
      await applyAutoMergedToIndex(root, headOid, theirOid, new Set(conflicts))
    }
    notifyGitChange(root)
    return { conflicts }
  }
}

/**
 * マージを中止し、マージで触れたパスをHEADへ戻す。
 * isomorphic-git の abortMerge は自動マージで追加されたファイル
 * （HEADに無いステージ済み）を消せないため、3者比較で影響パスを
 * 特定して自前で戻す。マージと無関係な変更は触らない。
 */
async function abortMergeInner(root: string): Promise<void> {
  const { git } = await loadGit()
  const mergeState = await readMergeState(root)
  if (mergeState == null) {
    if ((await unmergedPathsInner(root)).length > 0) {
      // MERGE_HEADの無い未マージindex（外部git等）はライブラリに任せる
      await git.abortMerge({ fs: zenfsFs, dir: root })
      notifyGitChange(root)
      return
    }
    throw new Error(t('git.mergeNoAbort'))
  }
  const headOid = await git.resolveRef({ fs: zenfsFs, dir: root, ref: 'HEAD' })
  const baseOids = await git
    .findMergeBase({ fs: zenfsFs, dir: root, oids: [headOid, mergeState.head] })
    .catch(() => [] as string[])
  const [base, ours, theirs] = await Promise.all([
    baseOids.length === 1
      ? treeFileMap(root, baseOids[0])
      : Promise.resolve(new Map<string, string>()),
    treeFileMap(root, headOid),
    treeFileMap(root, mergeState.head)
  ])
  const affected = new Set<string>(await unmergedPathsInner(root))
  for (const filepath of new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])) {
    if (
      base.get(filepath) !== ours.get(filepath) ||
      base.get(filepath) !== theirs.get(filepath)
    ) {
      affected.add(filepath)
    }
  }
  for (const filepath of affected) {
    const abs = joinPath(root, filepath)
    const headBlobOid = ours.get(filepath)
    if (headBlobOid == null) {
      await pfs.rm(abs, { force: true }).catch(() => {})
      await git.remove({ fs: zenfsFs, dir: root, filepath }).catch(() => {})
    } else {
      const { blob } = await git.readBlob({ fs: zenfsFs, dir: root, oid: headBlobOid })
      const dir = abs.slice(0, abs.lastIndexOf('/'))
      await pfs.mkdir(dir, { recursive: true }).catch(() => {})
      await pfs.writeFile(abs, blob)
      await git.add({ fs: zenfsFs, dir: root, filepath })
    }
  }
  await clearMergeState(root)
  notifyGitChange(root)
}

/**
 * pull（fetch + merge）。isomorphic-git の pull は abortOnConflict を
 * 渡せないため分解し、競合時は手動解消フロー（MERGE_HEAD）へ入る。
 * 呼び出し側はリポジトリロック保持中であること。
 */
async function pullInner(
  root: string,
  options: {
    remote: string
    /** マージ先のローカルブランチ（fetch対象も同名） */
    ref?: string
    author: Author
    env: Record<string, string>
    onProgress?: (event: { phase: string; loaded: number; total?: number }) => void
    onMessage?: (message: string) => void
    promptForToken?: boolean
  }
): Promise<MergeOutcome> {
  const { git, http } = await loadGit()
  const branch = options.ref ?? (await currentBranchInner(root))
  if (branch == null) throw new Error(t('git.pushDetached'))
  const fetched = await git.fetch({
    fs: zenfsFs,
    http,
    dir: root,
    remote: options.remote,
    ref: branch,
    corsProxy: CORS_PROXY,
    onProgress: options.onProgress,
    onMessage: options.onMessage,
    ...makeAuth(options.env, { prompt: options.promptForToken })
  })
  if (fetched.fetchHead == null) {
    return { conflicts: [], alreadyMerged: true }
  }
  const message =
    fetched.fetchHeadDescription != null
      ? `Merge ${fetched.fetchHeadDescription}`
      : undefined
  return mergeIntoCurrentInner(root, fetched.fetchHead, options.author, message)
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

/**
 * 未マージindexのstage（1=base / 2=ours / 3=theirs）の内容。
 * 3-wayマージエディタ用。該当stageが無ければnull。
 */
export function readConflictStageContent(
  root: string,
  filepath: string,
  stage: number
): Promise<Uint8Array | null> {
  return withRepoLock(root, false, async () => {
    const gitDir = await resolveGitDir(root)
    const bytes = await pfs.readFile(`${gitDir}/index`).catch(() => null)
    if (bytes == null) return null
    const entries = parseGitIndexEntries(new Uint8Array(bytes)).get(filepath)
    const entry = entries?.find((e) => e.stage === stage)
    if (entry == null) return null
    const { git } = await loadGit()
    try {
      const { blob } = await git.readBlob({ fs: zenfsFs, dir: root, oid: entry.oid })
      return blob
    } catch {
      return null
    }
  })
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

// --- 同期（SCMアクションボタン用。シェルのpull/pushと同じ経路） ---

export interface RepoSyncState {
  branch: string | null
  /** 追跡リモート名（branch.<name>.remote、無ければ最初のリモート） */
  remote: string | null
  /** リモート追跡ブランチより先行しているコミット数（上限1000で打ち切り） */
  ahead: number
  /** リモート追跡ブランチより遅れているコミット数（同上） */
  behind: number
}

async function repoRemote(
  git: GitModule,
  root: string,
  branch: string | null
): Promise<string | null> {
  if (branch != null) {
    const configured = await git
      .getConfig({ fs: zenfsFs, dir: root, path: `branch.${branch}.remote` })
      .catch(() => undefined)
    if (configured) return configured
  }
  const remotes = await git.listRemotes({ fs: zenfsFs, dir: root }).catch(() => [])
  return remotes.find((r) => r.remote === 'origin')?.remote ?? remotes[0]?.remote ?? null
}

async function getRepoSyncStateInner(root: string): Promise<RepoSyncState> {
  const { git } = await loadGit()
  const branch = await currentBranchInner(root)
  const remote = await repoRemote(git, root, branch)
  let ahead = 0
  let behind = 0
  if (branch != null && remote != null) {
    const localOids = new Set(
      (await git.log({ fs: zenfsFs, dir: root, ref: branch, depth: 1000 }).catch(() => []))
        .map((entry) => entry.oid)
    )
    const remoteOids = new Set(
      (await git
        .log({ fs: zenfsFs, dir: root, ref: `refs/remotes/${remote}/${branch}`, depth: 1000 })
        .catch(() => []))
        .map((entry) => entry.oid)
    )
    ahead = [...localOids].filter((oid) => !remoteOids.has(oid)).length
    behind = [...remoteOids].filter((oid) => !localOids.has(oid)).length
  }
  return { branch, remote, ahead, behind }
}

export function getRepoSyncState(root: string): Promise<RepoSyncState> {
  return withRepoLock(root, false, () => getRepoSyncStateInner(root))
}

/**
 * SCMボタン用のpull / push / 同期（pull→push）。
 * 認証・CORSプロキシ・ツリー変更通知はシェルコマンドと同じ経路。
 * リモート未設定・detached HEAD・push拒否は例外で返す。
 */
export function syncRepository(
  root: string,
  author: Author,
  mode: 'sync' | 'pull' | 'push',
  onProgress?: (message: string) => void
): Promise<{ remote: string; branch: string }> {
  return withRepoLock(root, true, async () => {
    const { git, http } = await loadGit()
    const branch = await currentBranchInner(root)
    if (branch == null) throw new Error(t('git.pushDetached'))
    const remote = await repoRemote(git, root, branch)
    if (remote == null) throw new Error(t('scm.noRemote'))
    const reportPhase = ({
      phase,
      loaded,
      total
    }: {
      phase: string
      loaded: number
      total?: number
    }) => {
      const percent =
        total != null && total > 0
          ? ` ${Math.floor((loaded / total) * 100)}%`
          : ''
      onProgress?.(`${phase}...${percent}`)
    }
    if (mode !== 'push') {
      onProgress?.(t('scm.progressPulling'))
      const before = await listTree(root)
      const outcome = await pullInner(root, {
        remote,
        ref: branch,
        author,
        env: {},
        onProgress: reportPhase,
        onMessage: (message) => onProgress?.(message.trim())
      })
      await notifyTreeDiff(root, before)
      if (outcome.conflicts.length > 0) {
        // 競合状態（MERGE_HEAD）で止め、pushへ進まない
        throw new Error(
          t('git.pullConflict', { files: outcome.conflicts.join(', ') })
        )
      }
    }
    if (mode !== 'pull') {
      onProgress?.(t('scm.progressPushing'))
      const result = await git.push({
        fs: zenfsFs,
        http,
        dir: root,
        remote,
        ref: branch,
        remoteRef: branch,
        corsProxy: CORS_PROXY,
        onProgress: reportPhase,
        onMessage: (message) => onProgress?.(message.trim()),
        ...makeAuth({})
      })
      if (!result.ok) {
        throw new Error(t('git.pushResult', { result: JSON.stringify(result) }))
      }
    }
    notifyGitChange(root)
    return { remote, branch }
  })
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
// 「code-static: Git HTTPSトークンを設定」で明示設定した場合だけ、
// ブラウザ内IndexedDB（code-static-secrets）に永続保存する。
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
const TOKEN_DB = 'code-static-secrets'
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

const tokenWarning = (): string => t('git.tokenWarning')

/** 「code-static: Git HTTPSトークンを設定」コマンド本体。 */
export async function setGitTokenCommand(): Promise<void> {
  const hostInput = await vscode.window.showInputBox({
    title: t('git.tokenSetTitle'),
    prompt: t('git.tokenHostPrompt'),
    value: DEFAULT_GIT_TOKEN_HOST,
    ignoreFocusOut: true,
    validateInput: (value) =>
      parseGitTokenHostInput(value) == null
        ? t('git.tokenHostInvalid')
        : null
  })
  if (hostInput == null) return
  const host = parseGitTokenHostInput(hostInput)
  if (host == null) return
  const token = await vscode.window.showInputBox({
    title: t('git.tokenSetTitleHost', { host }),
    prompt: t('git.tokenPrompt', { host, warning: tokenWarning() }),
    password: true,
    ignoreFocusOut: true
  })
  if (token == null || token.trim() === '') return
  await tokenDbSetForHost(host, token.trim())
  sessionTokens.clear()
  void vscode.window.showInformationMessage(
    t('git.tokenSaved', { host, warning: tokenWarning() })
  )
}

/** 「code-static: Git HTTPSトークンを削除」コマンド本体。 */
export async function deleteGitTokenCommand(): Promise<void> {
  const configured = await gitTokenConfigured()
  if (!configured) {
    void vscode.window.showInformationMessage(
      t('git.tokenNone')
    )
    return
  }
  const action = await vscode.window.showWarningMessage(
    t('git.tokenDeleteConfirm'),
    { modal: true },
    t('git.tokenDelete')
  )
  if (action !== t('git.tokenDelete')) return
  await tokenDbUpdate(() => null)
  sessionTokens.clear()
  void vscode.window.showInformationMessage(
    t('git.tokenDeleted')
  )
}

/**
 * clone/fetch/pull/push 用の認証コールバック。
 * isomorphic-git の onAuth/onAuthFailure は remote URL を受け取るため、
 * そのホストに紐付けられたトークンだけを返す。保存済み・環境変数の
 * トークンは https 接続にだけ自動送信し、http では入力を求める。
 */
function makeAuth(env: Record<string, string>, options: { prompt?: boolean } = {}) {
  let prompts = 0
  let promptedToken: string | null = null
  let promptedHost = ''
  let promptedIsHttps = false

  const promptForToken = async (
    origin: GitAuthOrigin,
    note: 'other-host' | 'rejected' | null
  ) => {
    // workbench初期化前（?initgitrepo= 初回clone）は入力ボックスを
    // 出せないため、保存トークンが無ければ認証なしで失敗させる
    if (options.prompt === false) return undefined
    if (prompts >= 3) return undefined
    prompts++
    const token = await vscode.window.showInputBox({
      title: t('git.authTitle', { host: origin.host }),
      prompt: t('git.authPrompt', {
        host: origin.host,
        note:
          note === 'other-host'
            ? t('git.authNoteOtherHost')
            : note === 'rejected'
              ? t('git.authNoteRejected')
              : '',
        storage: origin.isHttps
          ? t('git.authStorageHttps')
          : t('git.authStorageHttp')
      }),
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
        t('git.authSuccessSave', { host, warning: tokenWarning() }),
        t('git.save'),
        t('git.dontSave')
      )
      if (action === t('git.save')) await tokenDbSetForHost(host, token)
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

/** clone先ディレクトリ名の既定値（URL末尾、.git除去）。 */
export function repoNameFromUrl(url: string): string {
  const name = url.replace(/\/+$/, '').split('/').pop() ?? ''
  return name.replace(/\.git$/, '')
}

/**
 * リポジトリをcloneする（?initgitrepo= 用。シェルのgit cloneと同じ
 * CORSプロキシ・保存トークン認証経路を使う）。dirは空か未作成であること。
 */
export async function cloneRepository(
  url: string,
  dir: string,
  onProgress?: (message: string) => void,
  options: { promptForToken?: boolean } = {}
): Promise<void> {
  const { git, http } = await loadGit()
  const before = await listTree(dir).catch(() => new Set<string>())
  await git.clone({
    fs: zenfsFs,
    http,
    dir,
    url,
    corsProxy: CORS_PROXY,
    onProgress: ({ phase, loaded, total }) => {
      const percent = total ? ` ${Math.floor((loaded / total) * 100)}%` : ''
      onProgress?.(`${phase}...${percent}`)
    },
    ...makeAuth({}, { prompt: options.promptForToken })
  })
  knownRepoRoots.add(canonicalRepoRoot(dir))
  await notifyTreeDiff(dir, before)
  notifyGitChange(dir)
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
function gitHelp(): string {
  return t('git.help')
}

/** サブコマンド別ヘルプ（git <command> -h / git help <command>）。 */
const GIT_SUBCOMMAND_HELP_KEYS: Record<string, PlainMessageKey> = {
    init: 'git.help.init',
    status: 'git.help.status',
    add: 'git.help.add',
    commit: 'git.help.commit',
    log: 'git.help.log',
    diff: 'git.help.diff',
    branch: 'git.help.branch',
    checkout: 'git.help.checkout',
    switch: 'git.help.switch',
    merge: 'git.help.merge',
    restore: 'git.help.restore',
    reset: 'git.help.reset',
    rm: 'git.help.rm',
    mv: 'git.help.mv',
    config: 'git.help.config',
    remote: 'git.help.remote',
    clone: 'git.help.clone',
    fetch: 'git.help.fetch',
    pull: 'git.help.pull',
    push: 'git.help.push',
    stash: 'git.help.stash',
    tag: 'git.help.tag',
    'rev-parse': 'git.help.rev-parse',
    show: 'git.help.show',
    help: 'git.help.help',
    version: 'git.help.version'
}

function gitSubcommandHelp(name: string): string | undefined {
  const key = GIT_SUBCOMMAND_HELP_KEYS[name]
  return key == null ? undefined : t(key)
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
      line(gitHelp())
      return sub == null ? 1 : 0
    }
    if (sub === 'help') {
      const target = rest[0]
      if (target == null || target === '-h' || target === '--help') {
        line(target == null ? gitHelp() : gitSubcommandHelp('help') ?? '')
        return 0
      }
      const help = gitSubcommandHelp(target)
      if (help == null) {
        throw new GitError(
          t('git.notACommand', { name: target }),
          1
        )
      }
      line(help)
      return 0
    }
    if (hasHelpFlag(rest)) {
      const help = gitSubcommandHelp(sub === '--version' ? 'version' : sub)
      if (help == null) {
        throw new GitError(
          t('git.notACommand', { name: sub }),
          1
        )
      }
      line(help)
      return 0
    }
    if (sub === '--version' || sub === 'version') {
      line('git version 2.x (isomorphic-git 1.45.10, code-static)')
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
      if (!url) throw new GitError(t('git.cloneUsage'), 129)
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
        t('git.notRepo')
      )
    }
    knownRepoRoots.add(canonicalRepoRoot(root))
    const rel = (path: string): string => {
      const r = repoRelative(root, resolvePath(ctx.cwd, path))
      if (r == null) throw new GitError(t('git.outsideRepo', { path }))
      return r
    }
    const authorOrThrow = async (): Promise<Author> => {
      const author = await getAuthor(root, ctx.env)
      if (author == null) throw new GitError(authorHint().trimEnd())
      return author
    }

    switch (sub) {
      case 'status': {
        const { flags } = parseArgs(rest)
        const statuses = await getStatusesInner(root)
        const branch = await currentBranchInner(root)
        const mergeState = await readMergeState(root)
        if (flags.has('s') || flags.has('short')) {
          for (const s of statuses) {
            if (s.conflict != null) {
              line(`${conflictShortCode(s.conflict)} ${s.filepath}`)
              continue
            }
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
        const conflicts = statuses.filter((s) => s.conflict != null)
        if (mergeState != null) {
          if (conflicts.length > 0) {
            line('You have unmerged paths.')
            line('  (fix conflicts and run "git commit")')
            line('  (use "git merge --abort" to abort the merge)')
          } else {
            line('All conflicts fixed but you are still merging.')
            line('  (use "git commit" to conclude merge)')
          }
        }
        const staged = statuses.filter((s) => s.staged != null)
        const unstaged = statuses.filter(
          (s) => s.unstaged === 'modified' || s.unstaged === 'deleted'
        )
        const untracked = statuses.filter((s) => s.unstaged === 'untracked')
        if (staged.length > 0) {
          line('\nChanges to be committed:')
          for (const s of staged) line(`\t${kindLabel(s.staged!)}:   ${s.filepath}`)
        }
        if (conflicts.length > 0) {
          line('\nUnmerged paths:')
          line('  (use "git add <file>..." to mark resolution)')
          for (const s of conflicts) {
            line(`\t${conflictLabel(s.conflict!)}:   ${s.filepath}`)
          }
        }
        if (unstaged.length > 0) {
          line('\nChanges not staged for commit:')
          for (const s of unstaged) line(`\t${kindLabel(s.unstaged!)}:   ${s.filepath}`)
        }
        if (untracked.length > 0) {
          line('\nUntracked files:')
          for (const s of untracked) line(`\t${s.filepath}`)
        }
        if (statuses.length === 0 && mergeState == null) {
          line('nothing to commit, working tree clean')
        } else if (
          staged.length === 0 &&
          conflicts.length === 0 &&
          mergeState == null
        ) {
          line('\nno changes added to commit (use "git add")')
        }
        return 0
      }
      case 'add': {
        const { flags, operands } = parseArgs(rest)
        if (operands.length === 0 && !flags.has('A') && !flags.has('all')) {
          throw new GitError(t('git.addUsage'), 129)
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
        const mergeState = await readMergeState(root)
        if (messages.length === 0 && mergeState == null) {
          throw new GitError(t('git.commitUsage'), 129)
        }
        if (flags.has('a') || flags.has('all')) {
          for (const s of await getStatusesInner(root)) {
            if (s.unstaged != null && s.unstaged !== 'untracked') {
              await stageFileInner(root, s.filepath)
            }
          }
        }
        const statuses = await getStatusesInner(root)
        if (
          !flags.has('amend') &&
          mergeState == null &&
          !statuses.some((s) => s.staged != null)
        ) {
          line('nothing to commit (use "git add" to stage changes)')
          return 1
        }
        const author = await authorOrThrow()
        // マージ途中は -m 無しで MERGE_MSG を既定メッセージにする
        const message =
          messages.length > 0
            ? messages.join('\n\n')
            : mergeState!.message || 'Merge'
        const oid = await commitRepoInner(root, message, author, flags.has('amend'))
        const branch = await currentBranchInner(root)
        line(`[${branch ?? 'detached HEAD'} ${oid.slice(0, 7)}] ${message.split('\n')[0]}`)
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
          if (!operands[0]) throw new GitError(t('git.branchDeleteUsage'), 129)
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
        if (!target) throw new GitError(
          t('git.checkoutUsage', { sub, flag: sub === 'switch' ? 'c' : 'b' }),
          129
        )
        if ((await unmergedPathsInner(root)).length > 0) {
          throw new GitError(t('git.checkoutUnmerged'))
        }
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
        const { flags, options, operands } = parseArgs(rest, { m: 'message' })
        if (flags.has('abort')) {
          const before = await listTree(root)
          await abortMergeInner(root)
          line('Merge aborted.')
          await notifyTreeDiff(root, before)
          return 0
        }
        if (flags.has('continue')) {
          const mergeState = await readMergeState(root)
          if (mergeState == null) {
            throw new GitError(t('git.mergeNoContinue'))
          }
          const unmerged = await unmergedPathsInner(root)
          if (unmerged.length > 0) {
            for (const f of unmerged) line(`U\t${f}`)
            throw new GitError(t('git.mergeContinueUnresolved'))
          }
          const author = await authorOrThrow()
          const messages = options.get('message') ?? options.get('m') ?? []
          const message =
            messages.length > 0
              ? messages.join('\n\n')
              : mergeState.message || 'Merge'
          const oid = await commitRepoInner(root, message, author)
          line(`Merge made by the 'ort' strategy. (${oid.slice(0, 7)})`)
          notifyGitChange(root)
          return 0
        }
        const theirs = operands[0]
        if (!theirs) throw new GitError(t('git.mergeUsage'), 129)
        const author = await authorOrThrow()
        const before = await listTree(root)
        const messages = options.get('message') ?? options.get('m') ?? []
        const result = await mergeIntoCurrentInner(
          root,
          theirs,
          author,
          messages.length > 0 ? messages.join('\n\n') : undefined
        )
        await notifyTreeDiff(root, before)
        if (result.conflicts.length > 0) {
          for (const f of result.conflicts) {
            line(`CONFLICT (content): Merge conflict in ${f}`)
          }
          line('Automatic merge failed; fix conflicts and then commit the result.')
          line(t('git.mergeConflictNote'))
          return 1
        }
        if (result.alreadyMerged) line('Already up to date.')
        else if (result.fastForward) {
          line(`Fast-forward to ${result.oid?.slice(0, 7) ?? theirs}`)
        } else {
          line(`Merge made by the 'ort' strategy. (${result.oid?.slice(0, 7) ?? ''})`)
        }
        return 0
      }
      case 'restore': {
        const { flags, operands } = parseArgs(rest)
        if (operands.length === 0) throw new GitError(t('git.restoreUsage'), 129)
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
          throw new GitError(t('git.resetUnsupported'))
        }
        const before = await listTree(root)
        if (flags.has('hard')) {
          const branch = await currentBranchInner(root)
          // reset --hard はマージ途中状態も破棄する（本家同様）。
          // 未マージindexがあるとcheckoutが失敗するため先に中止する
          if ((await readMergeState(root)) != null) {
            await abortMergeInner(root).catch(() => {})
          }
          await git.checkout({ fs, dir: root, ref: branch ?? 'HEAD', force: true })
          await clearMergeState(root)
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
        if (operands.length === 0) throw new GitError(t('git.rmUsage'), 129)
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
        if (operands.length < 2) throw new GitError(t('git.mvUsage'), 129)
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
        if (!key) throw new GitError(t('git.configUsage'), 129)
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
            throw new GitError(t('git.remoteAddUsage'), 129)
          }
          await git.addRemote({ fs, dir: root, remote: operands[1], url: operands[2] })
          notifyGitChange(root)
          return 0
        }
        if (operands[0] === 'remove' || operands[0] === 'rm') {
          if (!operands[1]) throw new GitError(t('git.remoteRemoveUsage'), 129)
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
        const result = await pullInner(root, {
          remote: operands[0] ?? 'origin',
          ref: operands[1],
          author,
          env: ctx.env,
          onProgress: progressReporter(ctx),
          onMessage: (message) => write(message)
        })
        write('\n')
        await notifyTreeDiff(root, before)
        if (result.conflicts.length > 0) {
          for (const f of result.conflicts) {
            line(`CONFLICT (content): Merge conflict in ${f}`)
          }
          line('Automatic merge failed; fix conflicts and then commit the result.')
          line(t('git.mergeConflictNote'))
          return 1
        }
        if (result.alreadyMerged) line('Already up to date.')
        return 0
      }
      case 'push': {
        const { flags, operands } = parseArgs(rest)
        const remote = operands[0] ?? 'origin'
        const branch = operands[1] ?? (await currentBranchInner(root))
        if (branch == null) throw new GitError(t('git.pushDetached'))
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
        else line(t('git.pushResult', { result: JSON.stringify(result) }))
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
        if (op !== 'list' && (await unmergedPathsInner(root)).length > 0) {
          throw new GitError(t('git.stashUnmerged'))
        }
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
          line(t('git.stashDone', { op }))
        } else {
          throw new GitError(t('git.stashUnsupported', { op }))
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
          t('git.notACommand', { name: sub }),
          1
        )
    }
  } catch (e) {
    if (e instanceof GitError) {
      ctx.writeErr(e.message + '\n')
      return e.code
    }
    const err = e as { code?: string; message?: string; data?: unknown }
    const message = err.message ?? String(e)
    ctx.writeErr(
      message.startsWith('error:') || message.startsWith('fatal:')
        ? `${message}\n`
        : `fatal: ${message}\n`
    )
    return 1
  }
}

function conflictLabel(kind: ConflictKind): string {
  switch (kind) {
    case 'both-modified':
      return 'both modified'
    case 'deleted-by-us':
      return 'deleted by us'
    case 'deleted-by-them':
      return 'deleted by them'
    case 'both-added':
      return 'both added'
    case 'added-by-us':
      return 'added by us'
    case 'added-by-them':
      return 'added by them'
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
