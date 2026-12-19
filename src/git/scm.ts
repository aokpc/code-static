// VSCode SCMビュー統合。
//
// リポジトリ（/workspace、/mnt/<名前>、その直下のサブディレクトリ、
// シェルで触ったルート）ごとに SourceControl を作り、
// マージ競合 / ステージ済み / 変更 / 未追跡 グループを表示する。
// 更新は vfs の変更イベント + git操作通知をデバウンスして行う。
// isomorphic-git はリポジトリが見つかったときだけ遅延ロードされる。
import { t } from '../i18n'
import * as vscode from 'vscode'
import {
  commitRepo,
  currentBranch,
  getMergeProgress,
  getRepoSyncState,
  syncRepository,
  type RepoSyncState,
  getAuthor,
  getStatuses,
  isRepoRoot,
  knownRepoRoots,
  listRemoteBranches,
  loadGit,
  onGitChange,
  readConflictStageContent,
  readHeadContent,
  readStageContent,
  stageFile,
  unstageFile,
  type ChangeKind,
  type ConflictKind,
  type FileStatus
} from './git'
import { onVfsChange, zenfsFs, zenfsPromises } from '../core/vfs'
import { withNotificationProgress } from '../core/progress'

const CONTENT_SCHEME = 'code-static-git'

interface RepoState {
  root: string
  sc: vscode.SourceControl
  merge: vscode.SourceControlResourceGroup
  staged: vscode.SourceControlResourceGroup
  changes: vscode.SourceControlResourceGroup
  untracked: vscode.SourceControlResourceGroup
}

const repos = new Map<string, RepoState>()
/** 同期実行中のリポジトリ（アクションボタンを無効化する） */
const syncingRoots = new Set<string>()

/** エクスプローラのバッジ（A/M/D/U）用。パス -> 装飾。 */
const fileDecorations = new Map<string, vscode.FileDecoration>()
const decorationEmitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>()
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let scmActive = false
let scmGeneration = 0
let scmApi: typeof vscode = vscode
let refreshing = false
// 更新スコープ。以前はファイル変更のたびに全リポジトリ発見＋全status
// 再計算をしていた。変更が属するリポジトリだけを更新し、発見は
// 新規リポジトリがあり得る変更（候補直下・git操作・手動更新）のときだけ行う
let pendingAll = false
let pendingDiscovery = false
const pendingRoots = new Set<string>()

function contentUri(
  root: string,
  filepath: string,
  ref: 'head' | 'index' | 'stage1' | 'stage2' | 'stage3'
): vscode.Uri {
  return vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${filepath}`,
    query: new URLSearchParams({ root, ref }).toString()
  })
}

interface ResourceState extends vscode.SourceControlResourceState {
  root: string
  filepath: string
  kind: ChangeKind | ConflictKind
  group: 'merge' | 'staged' | 'changes' | 'untracked'
}

function makeResource(
  root: string,
  status: FileStatus,
  kind: ChangeKind | ConflictKind,
  group: ResourceState['group']
): ResourceState {
  const resourceUri = vscode.Uri.file(`${root}/${status.filepath}`)
  return {
    root,
    filepath: status.filepath,
    kind,
    group,
    resourceUri,
    decorations: {
      tooltip: kind,
      strikeThrough: kind === 'deleted'
    },
    command: {
      command: 'code-static.git.openDiff',
      title: t('scm.openDiff'),
      arguments: [root, status.filepath, group, kind]
    }
  }
}

async function discoverRoots(): Promise<string[]> {
  const roots = new Set<string>(knownRepoRoots)
  const candidates = ['/workspace']
  try {
    for (const name of await zenfsPromises.readdir('/mnt')) {
      candidates.push(`/mnt/${name}`)
    }
  } catch {
    // /mnt が無い場合は無視
  }
  await Promise.all(
    candidates.map(async (base) => {
      if (await isRepoRoot(base)) roots.add(base)
      // 直下のサブディレクトリ（clone先など）も探す
      try {
        const entries = await zenfsPromises.readdir(base, { withFileTypes: true })
        await Promise.all(
          entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
            .map(async (entry) => {
              const sub = `${base}/${entry.name}`
              if (await isRepoRoot(sub)) roots.add(sub)
            })
        )
      } catch {
        // 読めない場合は無視
      }
    })
  )
  // 消えたリポジトリは除く
  const alive: string[] = []
  await Promise.all(
    [...roots].map(async (root) => {
      if (await isRepoRoot(root)) alive.push(root)
      else knownRepoRoots.delete(root)
    })
  )
  return alive.sort()
}

function createRepoState(root: string): RepoState {
  const sc = scmApi.scm.createSourceControl('git', 'Git', vscode.Uri.file(root))
  sc.inputBox.placeholder = t('scm.commitPlaceholder')
  sc.acceptInputCommand = {
    command: 'code-static.git.commit',
    title: t('scm.commit'),
    arguments: [root]
  }
  sc.quickDiffProvider = {
    provideOriginalResource: (uri) => {
      if (uri.scheme !== 'file') return undefined
      const path = uri.path
      if (!path.startsWith(`${root}/`)) return undefined
      const filepath = path.slice(root.length + 1)
      if (filepath.startsWith('.git/')) return undefined
      return contentUri(root, filepath, 'head')
    }
  }
  const merge = sc.createResourceGroup('merge', t('scm.mergeGroup'))
  const staged = sc.createResourceGroup('index', t('scm.stagedGroup'))
  const changes = sc.createResourceGroup('changes', t('scm.changesGroup'))
  const untracked = sc.createResourceGroup('untracked', t('scm.untrackedGroup'))
  merge.hideWhenEmpty = true
  staged.hideWhenEmpty = true
  untracked.hideWhenEmpty = true
  return { root, sc, merge, staged, changes, untracked }
}

/**
 * 本家VSCode gitと同じ大きなアクションボタン（提案API
 * scmActionButton。manifestのenabledApiProposalsで有効化）。
 * 変更があれば「コミット」、クリーンなら「同期」を主ボタンにし、
 * ドロップダウン（secondaryCommands）に同期／pull／push等を出す。
 */
function updateActionButton(
  state: RepoState,
  counts: {
    merge: number
    staged: number
    changes: number
    untracked: number
    mergeInProgress: boolean
  },
  sync: RepoSyncState | null
): void {
  const root = state.root
  const busy = syncingRoots.has(root)
  const hasChanges =
    counts.merge + counts.staged + counts.changes + counts.untracked > 0 ||
    counts.mergeInProgress
  const syncCommand: vscode.Command = {
    command: 'code-static.git.sync',
    title: t('scm.sync'),
    arguments: [root]
  }
  const pullCommand: vscode.Command = {
    command: 'code-static.git.pull',
    title: t('scm.pull'),
    arguments: [root]
  }
  const pushCommand: vscode.Command = {
    command: 'code-static.git.push',
    title: t('scm.push'),
    arguments: [root]
  }
  const stageAllCommand: vscode.Command = {
    command: 'code-static.git.stageAll',
    title: t('cmd.gitStageAll')
  }
  const refreshCommand: vscode.Command = {
    command: 'code-static.git.refresh',
    title: t('cmd.gitRefresh')
  }
  if (busy) {
    state.sc.actionButton = {
      command: { ...syncCommand, title: `$(sync~spin) ${t('scm.syncing')}` },
      enabled: false
    }
    return
  }
  if (hasChanges) {
    state.sc.actionButton = {
      command: {
        command: 'code-static.git.commit',
        title: `$(check) ${t('scm.commit')}`,
        arguments: [root]
      },
      secondaryCommands: [
        [syncCommand, pullCommand, pushCommand],
        [stageAllCommand, refreshCommand]
      ],
      // ステージ済みが無い間は押せない（本家はスマートコミットだが、
      // ここでは明示ステージの既存仕様を維持する）。未解消競合がある間も
      // 押せない。マージ解消済みならステージ無しでもマージコミット可
      enabled:
        counts.merge === 0 && (counts.staged > 0 || counts.mergeInProgress)
    }
    return
  }
  const hasRemote = sync?.remote != null
  const countsLabel =
    sync != null && (sync.ahead > 0 || sync.behind > 0)
      ? t('scm.syncCounts', { ahead: sync.ahead, behind: sync.behind })
      : t('scm.sync')
  state.sc.actionButton = {
    command: {
      ...syncCommand,
      title: hasRemote ? `$(sync) ${countsLabel}` : t('scm.noRemote')
    },
    secondaryCommands: [[pullCommand, pushCommand], [refreshCommand]],
    enabled: hasRemote
  }
}

async function refreshRepo(state: RepoState): Promise<void> {
  const generation = scmGeneration
  const statuses = await getStatuses(state.root)
  const mergeProgress = await getMergeProgress(state.root).catch(() => ({
    inProgress: false,
    unmerged: [] as string[]
  }))
  if (!scmActive || generation !== scmGeneration) return
  const merge: ResourceState[] = []
  const staged: ResourceState[] = []
  const changes: ResourceState[] = []
  const untracked: ResourceState[] = []
  for (const status of statuses) {
    if (status.conflict != null) {
      merge.push(makeResource(state.root, status, status.conflict, 'merge'))
    } else if (status.staged != null) {
      staged.push(makeResource(state.root, status, status.staged, 'staged'))
    }
    if (status.unstaged === 'untracked') {
      untracked.push(makeResource(state.root, status, 'untracked', 'untracked'))
    } else if (status.unstaged != null) {
      changes.push(makeResource(state.root, status, status.unstaged, 'changes'))
    }
  }
  for (const path of [...fileDecorations.keys()]) {
    if (path.startsWith(`${state.root}/`)) fileDecorations.delete(path)
  }
  for (const status of statuses) {
    if (status.conflict != null) {
      fileDecorations.set(`${state.root}/${status.filepath}`, {
        badge: '!',
        color: new vscode.ThemeColor(
          'gitDecoration.conflictingResourceForeground'
        ),
        tooltip: status.conflict,
        propagate: false
      })
      continue
    }
    const kind = status.unstaged ?? status.staged
    if (kind == null) continue
    const badge =
      kind === 'added' ? 'A' : kind === 'modified' ? 'M' : kind === 'deleted' ? 'D' : 'U'
    const colorId =
      kind === 'added' || kind === 'untracked'
        ? 'gitDecoration.untrackedResourceForeground'
        : kind === 'deleted'
          ? 'gitDecoration.deletedResourceForeground'
          : 'gitDecoration.modifiedResourceForeground'
    fileDecorations.set(`${state.root}/${status.filepath}`, {
      badge,
      color: new vscode.ThemeColor(colorId),
      tooltip: kind,
      propagate: false
    })
  }
  state.merge.resourceStates = merge
  state.staged.resourceStates = staged
  state.changes.resourceStates = changes
  state.untracked.resourceStates = untracked
  state.sc.count =
    merge.length + staged.length + changes.length + untracked.length
  const syncState = await getRepoSyncState(state.root).catch(() => null)
  if (!scmActive || generation !== scmGeneration) return
  updateActionButton(
    state,
    {
      merge: merge.length,
      staged: staged.length,
      changes: changes.length,
      untracked: untracked.length,
      mergeInProgress: mergeProgress.inProgress
    },
    syncState
  )
  const branch = syncState?.branch ?? (await currentBranch(state.root))
  if (!scmActive || generation !== scmGeneration) return
  state.sc.statusBarCommands = [
    {
      command: 'code-static.git.checkoutBranch',
      title: `$(git-branch) ${branch ?? 'HEAD detached'}`,
      tooltip: t('scm.switchBranch'),
      arguments: [state.root]
    }
  ]
}

async function refreshAll(): Promise<void> {
  if (refreshing || !scmActive) return // pendingに溜まっている分は完了後に処理される
  refreshing = true
  const generation = scmGeneration
  try {
    for (;;) {
      if (!scmActive || generation !== scmGeneration) break
      const all = pendingAll
      const discovery = pendingDiscovery || all
      const dirty = new Set(pendingRoots)
      pendingAll = false
      pendingDiscovery = false
      pendingRoots.clear()
      if (discovery) {
        const roots = await discoverRoots()
        if (!scmActive || generation !== scmGeneration) break
        for (const [root, state] of [...repos]) {
          if (!roots.includes(root)) {
            state.sc.dispose()
            repos.delete(root)
            // 装飾も消す
            for (const path of [...fileDecorations.keys()]) {
              if (path.startsWith(`${root}/`)) fileDecorations.delete(path)
            }
          }
        }
        for (const root of roots) {
          if (!repos.has(root)) {
            repos.set(root, createRepoState(root))
            dirty.add(root)
          }
        }
      }
      const targets = [...repos.values()].filter(
        (state) => all || dirty.has(state.root)
      )
      for (const state of targets) {
        await refreshRepo(state).catch((e) => {
          console.warn(`SCM更新失敗 (${state.root}):`, e)
        })
      }
      if (targets.length > 0) decorationEmitter.fire(undefined)
      if (!pendingAll && !pendingDiscovery && pendingRoots.size === 0) break
    }
  } finally {
    refreshing = false
  }
}

function scheduleRefresh(scope: {
  all?: boolean
  discovery?: boolean
  roots?: string[]
} = {}): void {
  if (!scmActive) return
  if (scope.all) pendingAll = true
  if (scope.discovery) pendingDiscovery = true
  for (const root of scope.roots ?? []) pendingRoots.add(root)
  if (refreshTimer != null) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshAll()
  }, 400)
}

/** 変更パスが属する既知リポジトリ（最長一致）。 */
function repoRootForPath(path: string): string | null {
  let best: string | null = null
  for (const root of repos.keys()) {
    if (path === root || path.startsWith(`${root}/`)) {
      if (best == null || root.length > best.length) best = root
    }
  }
  return best
}

/** 新規リポジトリが現れ得る場所（発見候補の直下まで）の変更か。 */
function mayAffectDiscovery(path: string): boolean {
  // /workspace・/mnt/<名前> 本体とその直下（clone先・.git作成）
  return /^\/(workspace|mnt\/[^/]+)(\/[^/]+)?$/.test(path)
}

async function ensureAuthor(root: string) {
  let author = await getAuthor(root)
  if (author != null) return author
  const name = await vscode.window.showInputBox({
    title: 'git user.name',
    prompt: t('scm.authorNamePrompt'),
    ignoreFocusOut: true
  })
  if (!name) return null
  const email = await vscode.window.showInputBox({
    title: 'git user.email',
    prompt: t('scm.authorEmailPrompt'),
    ignoreFocusOut: true
  })
  if (!email) return null
  const { git } = await loadGit()
  await git.setConfig({ fs: zenfsFs, dir: root, path: 'user.name', value: name })
  await git.setConfig({ fs: zenfsFs, dir: root, path: 'user.email', value: email })
  author = { name, email }
  return author
}

export function registerGitScm(api: typeof vscode = vscode): vscode.Disposable {
  scmGeneration++
  scmActive = true
  scmApi = api
  const disposables: vscode.Disposable[] = []
  disposables.push(api.window.registerFileDecorationProvider({
    onDidChangeFileDecorations: decorationEmitter.event,
    provideFileDecoration: (uri) =>
      uri.scheme === 'file' ? fileDecorations.get(uri.path) : undefined
  }))
  // HEAD版 / index版の内容プロバイダ（diff表示用）
  disposables.push(api.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, {
    provideTextDocumentContent: async (uri) => {
      const params = new URLSearchParams(uri.query)
      const root = params.get('root') ?? '/workspace'
      const filepath = uri.path.replace(/^\//, '')
      const ref = params.get('ref')
      const bytes =
        ref === 'index'
          ? await readStageContent(root, filepath)
          : ref === 'stage1' || ref === 'stage2' || ref === 'stage3'
            ? await readConflictStageContent(root, filepath, Number(ref.slice(5)))
            : await readHeadContent(root, filepath)
      return bytes == null ? '' : new TextDecoder().decode(bytes)
    }
  }))

  disposables.push(api.commands.registerCommand(
    'code-static.git.openDiff',
    async (root: string, filepath: string, group: string, kind: string) => {
      const fileUri = vscode.Uri.file(`${root}/${filepath}`)
      // 競合ファイルはマーカー入り作業ツリーをそのまま開く。
      // vscode.merge-conflict拡張がハイライトと取り込みCodeLensを出す。
      // 3-way表示はコンテキストメニューのマージエディタから開く
      if (group === 'merge') {
        await vscode.window.showTextDocument(fileUri)
        return
      }
      if (kind === 'untracked') {
        await vscode.window.showTextDocument(fileUri)
        return
      }
      if (kind === 'deleted') {
        const original = contentUri(root, filepath, group === 'staged' ? 'head' : 'index')
        await vscode.window.showTextDocument(original)
        return
      }
      const original =
        group === 'staged'
          ? contentUri(root, filepath, 'head')
          : contentUri(root, filepath, 'index')
      const modified =
        group === 'staged' ? contentUri(root, filepath, 'index') : fileUri
      const title =
        group === 'staged'
          ? t('scm.diffTitleStaged', { file: filepath.split('/').pop() ?? filepath })
          : t('scm.diffTitleWorking', {
              file: filepath.split('/').pop() ?? filepath
            })
      await vscode.commands.executeCommand('vscode.diff', original, modified, title)
    }
  ))

  // 競合ファイルを標準3-wayマージエディタで開く。基準・現在・入力は
  // 未マージindexのstage 1/2/3、結果は作業ツリーのファイル。
  // 引数はSCMリソース、エディタURI、省略時はアクティブエディタ
  disposables.push(api.commands.registerCommand(
    'code-static.git.openMergeEditor',
    async (arg?: ResourceState | vscode.Uri) => {
      let root: string | undefined
      let filepath: string | undefined
      if (arg != null && 'root' in arg && 'filepath' in arg) {
        root = arg.root
        filepath = arg.filepath
      } else {
        const uri =
          arg instanceof vscode.Uri
            ? arg
            : vscode.window.activeTextEditor?.document.uri
        if (uri?.scheme === 'file') {
          // 所属リポジトリは既知ルートのうち最長一致
          const match = [...repos.keys()]
            .filter((r) => uri.path.startsWith(`${r}/`))
            .sort((a, b) => b.length - a.length)[0]
          if (match != null) {
            root = match
            filepath = uri.path.slice(match.length + 1)
          }
        }
      }
      if (root == null || filepath == null) return
      const [ours, theirs] = await Promise.all([
        readConflictStageContent(root, filepath, 2),
        readConflictStageContent(root, filepath, 3)
      ])
      // 片側削除・両側追加等で3者揃わない場合はマージエディタに
      // ならないため、作業ツリーを開いてCodeLensで解消してもらう
      if (ours == null || theirs == null) {
        await vscode.window.showTextDocument(
          vscode.Uri.file(`${root}/${filepath}`)
        )
        return
      }
      const name = filepath.split('/').pop() ?? filepath
      await vscode.commands.executeCommand('_open.mergeEditor', {
        base: contentUri(root, filepath, 'stage1').toString(),
        input1: {
          uri: contentUri(root, filepath, 'stage2').toString(),
          title: t('scm.mergeInputCurrent', { file: name })
        },
        input2: {
          uri: contentUri(root, filepath, 'stage3').toString(),
          title: t('scm.mergeInputIncoming', { file: name })
        },
        output: vscode.Uri.file(`${root}/${filepath}`).toString()
      })
    }
  ))

  disposables.push(api.commands.registerCommand(
    'code-static.git.stage',
    async (state: ResourceState) => {
      if (state?.root && state.filepath) {
        await stageFile(state.root, state.filepath)
        scheduleRefresh({ roots: [state.root] })
      }
    }
  ))
  disposables.push(api.commands.registerCommand(
    'code-static.git.unstage',
    async (state: ResourceState) => {
      if (state?.root && state.filepath) {
        await unstageFile(state.root, state.filepath)
        scheduleRefresh({ roots: [state.root] })
      }
    }
  ))
  disposables.push(api.commands.registerCommand('code-static.git.stageAll', async () => {
    for (const state of repos.values()) {
      for (const status of await getStatuses(state.root)) {
        // 競合ファイルもステージで解消扱いになる（編集済み前提）
        if (status.unstaged != null || status.conflict != null) {
          await stageFile(state.root, status.filepath)
        }
      }
    }
    scheduleRefresh({ all: true })
  }))

  disposables.push(api.commands.registerCommand('code-static.git.commit', async (rootArg?: string) => {
    const root = rootArg ?? [...repos.keys()][0]
    const state = root != null ? repos.get(root) : undefined
    if (root == null || state == null) return
    const message = state.sc.inputBox.value.trim()
    if (message === '') {
      void vscode.window.showWarningMessage(t('scm.needCommitMessage'))
      return
    }
    const statuses = await getStatuses(root)
    const mergeProgress = await getMergeProgress(root).catch(() => ({
      inProgress: false,
      unmerged: [] as string[]
    }))
    if (mergeProgress.unmerged.length > 0) {
      void vscode.window.showWarningMessage(t('scm.mergeUnresolved'))
      return
    }
    if (!statuses.some((s) => s.staged != null) && !mergeProgress.inProgress) {
      void vscode.window.showWarningMessage(
        t('scm.noStaged')
      )
      return
    }
    const author = await ensureAuthor(root)
    if (author == null) return
    try {
      const oid = await commitRepo(root, message, author)
      state.sc.inputBox.value = ''
      void vscode.window.showInformationMessage(t('scm.committed', { oid: oid.slice(0, 7) }))
    } catch (e) {
      void vscode.window.showErrorMessage(
        t('scm.commitFailed', {
          detail: e instanceof Error ? e.message : String(e)
        })
      )
    }
    scheduleRefresh({ roots: [root] })
  }))

  for (const mode of ['sync', 'pull', 'push'] as const) {
    disposables.push(api.commands.registerCommand(
      `code-static.git.${mode}`,
      async (rootArg?: string) => {
        const root = rootArg ?? [...repos.keys()][0]
        const state = root != null ? repos.get(root) : undefined
        if (root == null || state == null || syncingRoots.has(root)) return
        const author = await ensureAuthor(root)
        if (author == null) return
        syncingRoots.add(root)
        scheduleRefresh({ roots: [root] })
        try {
          const { remote, branch } = await withNotificationProgress(
            t(
              mode === 'sync'
                ? 'scm.progressSync'
                : mode === 'pull'
                  ? 'scm.progressPull'
                  : 'scm.progressPush'
            ),
            (progress) =>
              syncRepository(root, author, mode, (message) => {
                if (message) progress.report({ message })
              })
          )
          void vscode.window.showInformationMessage(
            t(
              mode === 'sync'
                ? 'scm.syncDone'
                : mode === 'pull'
                  ? 'scm.pullDone'
                  : 'scm.pushDone',
              { remote, branch }
            )
          )
        } catch (e) {
          void vscode.window.showErrorMessage(
            t('scm.syncFailed', {
              detail: e instanceof Error ? e.message : String(e)
            })
          )
        } finally {
          syncingRoots.delete(root)
          scheduleRefresh({ roots: [root] })
        }
      }
    ))
  }

  disposables.push(api.commands.registerCommand(
    'code-static.git.checkoutBranch',
    async (rootArg?: string) => {
      const root = rootArg ?? [...repos.keys()][0]
      if (root == null) return
      const { git } = await loadGit()
      const [locals, remotes, current] = await Promise.all([
        git.listBranches({ fs: zenfsFs, dir: root }),
        listRemoteBranches(root),
        currentBranch(root)
      ])
      const items: (vscode.QuickPickItem & { ref: string; remote?: boolean })[] = [
        ...locals.map((name) => ({
          label: `${name === current ? '$(check) ' : ''}${name}`,
          ref: name
        })),
        ...remotes
          .filter((name) => !locals.includes(name.split('/').slice(1).join('/')))
          .map((name) => ({ label: `$(cloud) ${name}`, ref: name, remote: true }))
      ]
      const picked = await vscode.window.showQuickPick(items, {
        title: t('scm.switchBranch')
      })
      if (picked == null || picked.ref === current) return
      const mergeProgress = await getMergeProgress(root).catch(() => ({
        inProgress: false,
        unmerged: [] as string[]
      }))
      if (mergeProgress.unmerged.length > 0) {
        void vscode.window.showErrorMessage(t('git.checkoutUnmerged'))
        return
      }
      try {
        if (picked.remote) {
          const local = picked.ref.split('/').slice(1).join('/')
          await git.branch({ fs: zenfsFs, dir: root, ref: local, object: picked.ref, checkout: true })
        } else {
          await git.checkout({ fs: zenfsFs, dir: root, ref: picked.ref })
        }
        // エクスプローラ・エディタへ反映
        const { notifyChange } = await import('../core/vfs')
        const { FileChangeType } = await import(
          '@codingame/monaco-vscode-files-service-override'
        )
        notifyChange(root, FileChangeType.UPDATED)
      } catch (e) {
        void vscode.window.showErrorMessage(
          t('scm.checkoutFailed', {
            detail: e instanceof Error ? e.message : String(e)
          })
        )
      }
      scheduleRefresh({ roots: [root] })
    }
  ))

  disposables.push(
    api.commands.registerCommand('code-static.git.refresh', () =>
      scheduleRefresh({ all: true })
    )
  )

  disposables.push(
    onVfsChange((rawPath) => {
      // /workspace の実体経由の変更も同じリポジトリとして扱う
      const path =
        rawPath === '/home/user/workspace'
          ? '/workspace'
          : rawPath.startsWith('/home/user/workspace/')
            ? `/workspace${rawPath.slice('/home/user/workspace'.length)}`
            : rawPath
      const gitMarker = path.indexOf('/.git/')
      if (gitMarker >= 0) {
        // .git内部の変更は、外部git（/mntの実フォルダ等）による
        // commit/checkout/stageを拾うため index/HEAD/refs だけ対象にする
        const inner = path.slice(gitMarker + '/.git/'.length)
        if (
          inner === 'index' ||
          inner === 'HEAD' ||
          inner === 'MERGE_HEAD' ||
          inner === 'packed-refs' ||
          inner.startsWith('refs/')
        ) {
          const root = path.slice(0, gitMarker)
          if (repos.has(root)) scheduleRefresh({ roots: [root] })
          else scheduleRefresh({ discovery: true })
        }
        return
      }
      const root = repoRootForPath(path)
      if (root != null) {
        scheduleRefresh({
          roots: [root],
          discovery: mayAffectDiscovery(path)
        })
      } else if (mayAffectDiscovery(path)) {
        scheduleRefresh({ discovery: true })
      }
      // どのリポジトリにも属さない深い変更では何もしない
    }),
    onGitChange((root) => scheduleRefresh({ roots: [root], discovery: true }))
  )
  scheduleRefresh({ all: true })

  return {
    dispose: () => {
      scmGeneration++
      scmActive = false
      if (refreshTimer != null) clearTimeout(refreshTimer)
      refreshTimer = null
      pendingAll = false
      pendingDiscovery = false
      pendingRoots.clear()
      for (const state of repos.values()) state.sc.dispose()
      repos.clear()
      fileDecorations.clear()
      decorationEmitter.fire(undefined)
      for (const disposable of disposables.reverse()) disposable.dispose()
    }
  }
}
