// VSCode SCMビュー統合。
//
// リポジトリ（/workspace、/mnt/<名前>、その直下のサブディレクトリ、
// シェルで触ったルート）ごとに SourceControl を作り、
// ステージ済み / 変更 / 未追跡 グループを表示する。
// 更新は vfs の変更イベント + git操作通知をデバウンスして行う。
// isomorphic-git はリポジトリが見つかったときだけ遅延ロードされる。
import * as vscode from 'vscode'
import {
  commitRepo,
  currentBranch,
  getAuthor,
  getStatuses,
  isRepoRoot,
  knownRepoRoots,
  listRemoteBranches,
  loadGit,
  onGitChange,
  readHeadContent,
  readStageContent,
  stageFile,
  unstageFile,
  type ChangeKind,
  type FileStatus
} from './git'
import { onVfsChange, zenfsFs, zenfsPromises } from './vfs'

const CONTENT_SCHEME = 'browser-ide-git'

interface RepoState {
  root: string
  sc: vscode.SourceControl
  staged: vscode.SourceControlResourceGroup
  changes: vscode.SourceControlResourceGroup
  untracked: vscode.SourceControlResourceGroup
}

const repos = new Map<string, RepoState>()

/** エクスプローラのバッジ（A/M/D/U）用。パス -> 装飾。 */
const fileDecorations = new Map<string, vscode.FileDecoration>()
const decorationEmitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>()
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let scmActive = false
let scmApi: typeof vscode = vscode
let refreshing = false
let refreshQueued = false

function contentUri(root: string, filepath: string, ref: 'head' | 'index'): vscode.Uri {
  return vscode.Uri.from({
    scheme: CONTENT_SCHEME,
    path: `/${filepath}`,
    query: new URLSearchParams({ root, ref }).toString()
  })
}

interface ResourceState extends vscode.SourceControlResourceState {
  root: string
  filepath: string
  kind: ChangeKind
  group: 'staged' | 'changes' | 'untracked'
}

function makeResource(
  root: string,
  status: FileStatus,
  kind: ChangeKind,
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
      command: 'browser-ide.git.openDiff',
      title: '差分を開く',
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
  for (const base of candidates) {
    if (await isRepoRoot(base)) roots.add(base)
    // 直下のサブディレクトリ（clone先など）も探す
    try {
      const entries = await zenfsPromises.readdir(base, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const sub = `${base}/${entry.name}`
        if (await isRepoRoot(sub)) roots.add(sub)
      }
    } catch {
      // 読めない場合は無視
    }
  }
  // 消えたリポジトリは除く
  const alive: string[] = []
  for (const root of roots) {
    if (await isRepoRoot(root)) alive.push(root)
    else knownRepoRoots.delete(root)
  }
  return alive.sort()
}

function createRepoState(root: string): RepoState {
  const sc = scmApi.scm.createSourceControl('git', 'Git', vscode.Uri.file(root))
  sc.inputBox.placeholder = 'メッセージ（Ctrl+Enterでコミット）'
  sc.acceptInputCommand = {
    command: 'browser-ide.git.commit',
    title: 'コミット',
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
  const staged = sc.createResourceGroup('index', 'ステージ済みの変更')
  const changes = sc.createResourceGroup('changes', '変更')
  const untracked = sc.createResourceGroup('untracked', '未追跡')
  staged.hideWhenEmpty = true
  untracked.hideWhenEmpty = true
  return { root, sc, staged, changes, untracked }
}

async function refreshRepo(state: RepoState): Promise<void> {
  const statuses = await getStatuses(state.root)
  const staged: ResourceState[] = []
  const changes: ResourceState[] = []
  const untracked: ResourceState[] = []
  for (const status of statuses) {
    if (status.staged != null) {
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
  decorationEmitter.fire(undefined)
  state.staged.resourceStates = staged
  state.changes.resourceStates = changes
  state.untracked.resourceStates = untracked
  state.sc.count = staged.length + changes.length + untracked.length
  const branch = await currentBranch(state.root)
  state.sc.statusBarCommands = [
    {
      command: 'browser-ide.git.checkoutBranch',
      title: `$(git-branch) ${branch ?? 'HEAD detached'}`,
      tooltip: 'ブランチを切り替える',
      arguments: [state.root]
    }
  ]
}

async function refreshAll(): Promise<void> {
  if (refreshing) {
    refreshQueued = true
    return
  }
  refreshing = true
  try {
    const roots = await discoverRoots()
    for (const [root, state] of [...repos]) {
      if (!roots.includes(root)) {
        state.sc.dispose()
        repos.delete(root)
      }
    }
    for (const root of roots) {
      if (!repos.has(root)) repos.set(root, createRepoState(root))
    }
    for (const state of repos.values()) {
      await refreshRepo(state).catch((e) => {
        console.warn(`SCM更新失敗 (${state.root}):`, e)
      })
    }
  } finally {
    refreshing = false
    if (refreshQueued) {
      refreshQueued = false
      scheduleRefresh()
    }
  }
}

function scheduleRefresh(): void {
  if (!scmActive) return
  if (refreshTimer != null) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    void refreshAll()
  }, 400)
}

async function ensureAuthor(root: string) {
  let author = await getAuthor(root)
  if (author != null) return author
  const name = await vscode.window.showInputBox({
    title: 'git user.name',
    prompt: 'コミット作者名（.git/configに保存されます）',
    ignoreFocusOut: true
  })
  if (!name) return null
  const email = await vscode.window.showInputBox({
    title: 'git user.email',
    prompt: 'コミット作者メールアドレス（.git/configに保存されます）',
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
      const bytes =
        params.get('ref') === 'index'
          ? await readStageContent(root, filepath)
          : await readHeadContent(root, filepath)
      return bytes == null ? '' : new TextDecoder().decode(bytes)
    }
  }))

  disposables.push(api.commands.registerCommand(
    'browser-ide.git.openDiff',
    async (root: string, filepath: string, group: string, kind: string) => {
      const fileUri = vscode.Uri.file(`${root}/${filepath}`)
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
      const title = `${filepath.split('/').pop()} (${group === 'staged' ? 'HEAD ↔ ステージ済み' : 'ステージ済み ↔ 作業ツリー'})`
      await vscode.commands.executeCommand('vscode.diff', original, modified, title)
    }
  ))

  disposables.push(api.commands.registerCommand(
    'browser-ide.git.stage',
    async (state: ResourceState) => {
      if (state?.root && state.filepath) {
        await stageFile(state.root, state.filepath)
        scheduleRefresh()
      }
    }
  ))
  disposables.push(api.commands.registerCommand(
    'browser-ide.git.unstage',
    async (state: ResourceState) => {
      if (state?.root && state.filepath) {
        await unstageFile(state.root, state.filepath)
        scheduleRefresh()
      }
    }
  ))
  disposables.push(api.commands.registerCommand('browser-ide.git.stageAll', async () => {
    for (const state of repos.values()) {
      for (const status of await getStatuses(state.root)) {
        if (status.unstaged != null) await stageFile(state.root, status.filepath)
      }
    }
    scheduleRefresh()
  }))

  disposables.push(api.commands.registerCommand('browser-ide.git.commit', async (rootArg?: string) => {
    const root = rootArg ?? [...repos.keys()][0]
    const state = root != null ? repos.get(root) : undefined
    if (root == null || state == null) return
    const message = state.sc.inputBox.value.trim()
    if (message === '') {
      void vscode.window.showWarningMessage('コミットメッセージを入力してください')
      return
    }
    const statuses = await getStatuses(root)
    if (!statuses.some((s) => s.staged != null)) {
      void vscode.window.showWarningMessage(
        'ステージ済みの変更がありません（ファイルの「+」でステージしてください）'
      )
      return
    }
    const author = await ensureAuthor(root)
    if (author == null) return
    try {
      const oid = await commitRepo(root, message, author)
      state.sc.inputBox.value = ''
      void vscode.window.showInformationMessage(`コミットしました: ${oid.slice(0, 7)}`)
    } catch (e) {
      void vscode.window.showErrorMessage(
        `コミット失敗: ${e instanceof Error ? e.message : String(e)}`
      )
    }
    scheduleRefresh()
  }))

  disposables.push(api.commands.registerCommand(
    'browser-ide.git.checkoutBranch',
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
        title: 'ブランチを切り替える'
      })
      if (picked == null || picked.ref === current) return
      try {
        if (picked.remote) {
          const local = picked.ref.split('/').slice(1).join('/')
          await git.branch({ fs: zenfsFs, dir: root, ref: local, object: picked.ref, checkout: true })
        } else {
          await git.checkout({ fs: zenfsFs, dir: root, ref: picked.ref })
        }
        // エクスプローラ・エディタへ反映
        const { notifyChange } = await import('./vfs')
        const { FileChangeType } = await import(
          '@codingame/monaco-vscode-files-service-override'
        )
        notifyChange(root, FileChangeType.UPDATED)
      } catch (e) {
        void vscode.window.showErrorMessage(
          `チェックアウト失敗: ${e instanceof Error ? e.message : String(e)}`
        )
      }
      scheduleRefresh()
    }
  ))

  disposables.push(api.commands.registerCommand('browser-ide.git.refresh', () => scheduleRefresh()))

  disposables.push(
    onVfsChange((path) => {
      if (path.includes('/.git/')) return
      scheduleRefresh()
    }),
    onGitChange(() => scheduleRefresh())
  )
  scheduleRefresh()

  return {
    dispose: () => {
      scmActive = false
      if (refreshTimer != null) clearTimeout(refreshTimer)
      refreshTimer = null
      refreshQueued = false
      for (const state of repos.values()) state.sc.dispose()
      repos.clear()
      fileDecorations.clear()
      decorationEmitter.fire(undefined)
      for (const disposable of disposables.reverse()) disposable.dispose()
    }
  }
}
