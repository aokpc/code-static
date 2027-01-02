// スマホ版（別ページ展開、2026-12-19 ユーザー選択 C案）。
// IDE本体（workbench）とは別に、ファイル一覧→単一エディタ→
// ターミナル→表示の縦積みUIだけを持つ。FS・シェル・実行系は
// 本体と同じ部品を共有する（同一オリジンのため OPFS / IndexedDB /
// Drive・Dropbox トークン / settings.json がそのまま共有される）。
// 拡張機能・SCM・デバッグは持たない（制限として明記）。
// 段階1〜3（2026-12-20）: Drive/Dropbox同期ボタン+競合一覧、
// 簡易ハイライト、Pyright診断のみを追加。同期ロジックはIDE本体と
// 共通で、UIはsync-hostアダプタ経由で差し替える。
//
// 切り出し方法: initWorkspace()（FS初期化＋seed＋avfs-files展開）、
// Shell＋dispatchExternalCommand、tools.ts の実行ハンドラ登録、
// display-tab.ts のスマホ用アタッチ口を再利用する。workbench の
// initialize は呼ばない。
// 診断のみLSP（段階3）: .py/.pyiを開いた時だけPyrightを遅延起動し、
// エディタ下部に診断リストと行番号色付けを出す（pyright-diagnostics.ts）。
// 補完・ホバー・定義ジャンプ・clangdは入れない。
import { currentLocale, t } from '../i18n'
import { cleanLegacyBrowserIdeData } from '../core/legacy-cleanup'
import { initWorkspace } from '../core/workspace'
import {
  REAL_WORKSPACE_DIR,
  shellFileSystem,
  zenfsPromises
} from '../core/vfs'
import {
  Shell,
  dispatchExternalCommand,
  registerExternalCommand,
  registerPipelineHandler,
  setRootfsCommandFinder,
  setRootfsCommandLister,
  setRootfsCommandPathFinder,
  type RunningProcess,
  type ShellIO
} from '../shell/shell'
import {
  aptCommandHandler,
  avfsPipelineHandler,
  clangCommandHandler,
  dpkgCommandHandler,
  elfCommandHandler,
  elfPathHandler,
  findWasmCommand,
  javaCommandHandler,
  listWasmCommandNames,
  manifestCommandHandler,
  nodeBinHandler,
  nodeCommandHandler,
  nodePathHandler,
  npmCommandHandler,
  pipCommandHandler,
  pythonCommandHandler,
  rootfsPathHandler,
  setMemoryBudgetMB,
  setPythonWarmPool,
  setRuntimePool,
  wasmCommandHandler
} from '../shell/tools'
import {
  findRootfsCommand,
  listRootfsCommands,
  setWasmInstallConfirmer
} from '../deb/deb'
import { manCommand } from '../deb/man'
import { runGitCommand } from '../git/git'
import { sabSupported } from '../shell/stdin-channel'
import {
  attachMobileDisplayCanvas,
  detachMobileDisplayCanvas,
  displayResolution,
  displayState,
  mobileDisplayPointer,
  setDisplayWindowMappedHandler,
  setMobileDisplayVisible
} from '../display/display-tab'
import { setSyncHost } from '../core/sync-host'
import {
  mobileVariantUrl,
  rememberMobileVariant
} from '../core/mobile-choice'
import type { MobileSyncState } from '../drive/drive'
import {
  highlightToHtml,
  languageForPath,
  type HighlightLanguage
} from './highlight-core.js'
import {
  computeBackspaceDeleteCount,
  computeEnterEdit
} from './indent-core.js'
import {
  defaultCompileCommand,
  isCPath
} from './c-diagnostics-core.js'
import {
  CDryCompiler,
  type CDiagnosticsState
} from './c-diagnostics'
import { UndoHistory } from './undo-core.js'
import {
  PyrightDiagnostics,
  isPythonPath,
  type DiagnosticsState,
  type MobileDiagnostic
} from './pyright-diagnostics'
import './mobile.css'

cleanLegacyBrowserIdeData()
rememberMobileVariant('light')
document.documentElement.lang = currentLocale()
document.title = t('mobile.title')

type View = 'files' | 'editor' | 'terminal' | 'display'

const app = document.getElementById('app') as HTMLElement
app.innerHTML = `
<header id="bar">
  <span id="bar-title"></span>
  <span id="bar-status" role="status"></span>
  <a id="bar-workbench" href="./mobile-workbench.html"></a>
  <a id="bar-ide" href="./"></a>
</header>
<main>
  <section id="view-files" class="view">
    <div id="files-head">
      <button id="files-up" type="button"></button>
      <span id="files-path"></span>
      <button id="files-new" type="button">＋</button>
    </div>
    <div id="files-sync"></div>
    <div id="sync-panel"></div>
    <ul id="files-list"></ul>
  </section>
  <section id="view-editor" class="view" hidden>
    <div id="editor-head">
      <span id="editor-name"></span>
      <button id="editor-undo" type="button">↩</button>
      <button id="editor-redo" type="button">↪</button>
      <button id="editor-font-dec" type="button" aria-label="A-">A−</button>
      <button id="editor-font-inc" type="button" aria-label="A+">A＋</button>
      <button id="editor-save" type="button"></button>
      <button id="editor-run" type="button"></button>
    </div>
    <iframe id="pdf-frame" title="PDF" hidden></iframe>
    <div id="pdf-fallback" hidden>
      <p id="pdf-fallback-text"></p>
      <a id="pdf-open-tab" target="_blank" rel="noopener"></a>
      <a id="pdf-download" download></a>
    </div>
    <div id="editor-body">
      <pre id="editor-lines" aria-hidden="true"><code id="editor-lines-code"></code></pre>
      <div id="editor-code">
        <pre id="editor-highlight" aria-hidden="true"><code id="editor-highlight-code"></code></pre>
        <textarea id="editor-text" spellcheck="false"
          autocapitalize="off" autocomplete="off" autocorrect="off"></textarea>
      </div>
    </div>
    <div id="editor-diagnostics" hidden>
      <div id="diag-head">
        <span id="diag-status" role="status"></span>
        <button id="diag-retry" type="button" hidden></button>
      </div>
      <ul id="diag-list"></ul>
    </div>
  </section>
  <section id="view-terminal" class="view" hidden>
    <pre id="term-out"></pre>
    <div id="term-mods">
      <button type="button" data-mod="ctrl">Ctrl</button>
      <button type="button" data-mod="esc">Esc</button>
      <button type="button" data-mod="tab">Tab</button>
      <button type="button" data-mod="up">↑</button>
      <button type="button" data-mod="down">↓</button>
      <button type="button" data-mod="left">←</button>
      <button type="button" data-mod="right">→</button>
      <button type="button" data-mod="ctrl-c">^C</button>
      <button type="button" data-mod="ctrl-d">^D</button>
    </div>
    <form id="term-form">
      <input id="term-input" type="text" enterkeyhint="send"
        autocapitalize="off" autocomplete="off" autocorrect="off"
        spellcheck="false" />
      <button id="term-send" type="submit">⏎</button>
    </form>
  </section>
  <section id="view-display" class="view" hidden>
    <p id="display-hint"></p>
    <canvas id="display-canvas" width="640" height="400"></canvas>
  </section>
</main>
<nav id="tabs"></nav>
<div id="boot" role="status"></div>
`

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T

$('bar-title').textContent = t('mobile.title')
$('bar-ide').textContent = t('mobile.openIde')
$('bar-workbench').textContent = t('mobile.openWorkbench')
$('files-up').textContent = `↑ ${t('mobile.parent')}`
$('editor-save').textContent = t('mobile.save')
$('editor-undo').setAttribute('aria-label', t('mobile.undo'))
$('editor-undo').title = t('mobile.undo')
$('editor-redo').setAttribute('aria-label', t('mobile.redo'))
$('editor-redo').title = t('mobile.redo')
$('diag-retry').textContent = t('mobile.diagRetry')
$('editor-run').textContent = `▶ ${t('mobile.run')}`
$('display-hint').textContent = t('mobile.displayHint')
$('boot').textContent = t('mobile.loading')

const tabsEl = $('tabs')
const viewNames: Array<[View, string]> = [
  ['files', t('mobile.files')],
  ['editor', t('mobile.editor')],
  ['terminal', t('mobile.terminal')],
  ['display', t('mobile.display')]
]
let currentView: View = 'files'
const tabButtons = new Map<View, HTMLButtonElement>()
for (const [view, label] of viewNames) {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label
  button.addEventListener('click', () => showView(view))
  tabsEl.appendChild(button)
  tabButtons.set(view, button)
}

function showView(view: View): void {
  currentView = view
  for (const [name] of viewNames) {
    $(`view-${name}`).hidden = name !== view
    tabButtons.get(name)?.classList.toggle('active', name === view)
  }
  // 表示ビューを離れている間は描画を止める
  setMobileDisplayVisible(view === 'display')
  if (view === 'display') void attachDisplay()
  if (view === 'terminal') $('term-input').focus()
}
showView('files')

// ソフトウェアキーボード表示時の高さ追随
function fitViewport(): void {
  const vv = window.visualViewport
  const height = vv != null ? vv.height : window.innerHeight
  app.style.height = `${height}px`
}
window.visualViewport?.addEventListener('resize', fitViewport)
window.addEventListener('resize', fitViewport)
fitViewport()

function setStatus(text: string): void {
  $('bar-status').textContent = text
}

// --- 外部コマンド登録（builtin-extensions.ts の各拡張 activate と同内容。
// スマホ版は拡張の有効/無効を持たないため全て常時登録する） ---
function registerCommands(): void {
  registerPipelineHandler(avfsPipelineHandler)
  // wasm入り.deb（Architecture wasm-em / マニフェスト同梱）の
  // 信頼確認。dpkg -i / apt経路はいずれもinstallDebBytesを通る
  setWasmInstallConfirmer(async (request) => window.confirm(request.message))
  setRootfsCommandFinder(async (name) => {
    const wasmCommand = await findWasmCommand(name)
    if (wasmCommand != null) return wasmCommand.argv0
    const path = await findRootfsCommand(name)
    return path?.replace(/^\/home\/user\/.local\/rootfs/, '') ?? null
  })
  setRootfsCommandLister(async () => [
    ...new Set([
      ...(await listRootfsCommands()),
      ...(await listWasmCommandNames())
    ])
  ])
  setRootfsCommandPathFinder(findRootfsCommand)
  registerExternalCommand({
    names: ['clang', 'clang++', 'wasm-ld', 'cc', 'c++', 'gcc', 'g++'],
    helpLines: [t('help.clang'), t('help.wasmLd')],
    handler: clangCommandHandler
  })
  registerExternalCommand({
    names: ['elf'],
    helpLines: [t('help.elf')],
    handler: elfCommandHandler
  })
  registerExternalCommand({
    match: (command) => command.includes('/'),
    priority: 0,
    helpLines: [t('help.elfPath')],
    handler: elfPathHandler
  })
  registerExternalCommand({
    names: ['dpkg'],
    helpLines: [t('help.dpkg')],
    handler: dpkgCommandHandler
  })
  registerExternalCommand({
    names: ['man'],
    helpLines: [t('help.man')],
    handler: manCommand
  })
  registerExternalCommand({
    names: ['apt', 'apt-get'],
    helpLines: [t('help.apt')],
    handler: aptCommandHandler
  })
  registerExternalCommand({
    names: ['python', 'python3'],
    helpLines: [t('help.python')],
    handler: pythonCommandHandler
  })
  registerExternalCommand({
    names: ['pip', 'pip3'],
    helpLines: [t('help.pip')],
    handler: pipCommandHandler
  })
  registerExternalCommand({
    names: ['node'],
    helpLines: [t('help.node')],
    handler: nodeCommandHandler
  })
  registerExternalCommand({
    names: ['npm'],
    helpLines: [t('help.npm')],
    handler: npmCommandHandler
  })
  registerExternalCommand({
    match: (command) =>
      command.includes('/') &&
      (/\.(js|mjs|cjs)$/.test(command) ||
        command.includes('node_modules/.bin/')),
    priority: 1,
    handler: nodePathHandler
  })
  registerExternalCommand({
    names: ['java', 'javac'],
    helpLines: [t('help.java')],
    handler: javaCommandHandler
  })
  registerExternalCommand({
    names: ['git'],
    helpLines: [t('help.git')],
    handler: (ctx) => runGitCommand(ctx)
  })
  registerExternalCommand({
    match: (command) => command.includes('/'),
    priority: -1,
    helpLines: [t('help.wasm')],
    handler: wasmCommandHandler
  })
  registerExternalCommand({
    match: (command) => !command.includes('/'),
    priority: -1,
    handler: nodeBinHandler
  })
  registerExternalCommand({
    match: (command) => !command.includes('/'),
    priority: -2,
    helpLines: [t('help.wasmCommand')],
    handler: manifestCommandHandler
  })
  registerExternalCommand({
    match: (command) => !command.includes('/'),
    priority: -3,
    handler: rootfsPathHandler
  })
}

// --- ファイル一覧 ---
let currentDir = REAL_WORKSPACE_DIR
const parentOf = (path: string): string =>
  path.slice(0, path.lastIndexOf('/')) || '/'
const joinPath = (dir: string, name: string): string =>
  dir === '/' ? `/${name}` : `${dir}/${name}`

async function refreshFiles(): Promise<void> {
  $('files-path').textContent = currentDir.replace('/home/user', '~')
  const list = $('files-list')
  list.innerHTML = ''
  const entries = await shellFileSystem.list(currentDir).catch(() => [])
  entries.sort((a, b) =>
    a.directory === b.directory
      ? a.name.localeCompare(b.name)
      : a.directory
        ? -1
        : 1
  )
  for (const entry of entries) {
    const li = document.createElement('li')
    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'file-main'
    main.textContent = `${entry.directory ? '📁' : '📄'} ${entry.name}`
    main.addEventListener('click', () => {
      const path = joinPath(currentDir, entry.name)
      if (entry.directory) {
        currentDir = path
        void refreshFiles()
      } else {
        void openFile(path)
      }
    })
    const menu = document.createElement('button')
    menu.type = 'button'
    menu.className = 'file-menu'
    menu.textContent = '⋯'
    menu.setAttribute('aria-label', entry.name)
    menu.addEventListener('click', () => void fileMenu(entry.name))
    li.append(main, menu)
    list.appendChild(li)
  }
}

async function fileMenu(name: string): Promise<void> {
  const path = joinPath(currentDir, name)
  const action = window.prompt(
    `${name}\n1: ${t('mobile.rename')}\n2: ${t('mobile.delete')}`,
    '1'
  )
  if (action === '1') {
    const next = window.prompt(t('mobile.namePrompt'), name)
    if (next == null || next === '' || next.includes('/')) return
    await shellFileSystem.move(path, joinPath(currentDir, next))
    if (editorPath === path) {
      editorPath = joinPath(currentDir, next)
      editorLanguage = languageForPath(editorPath)
      updateHighlight()
      syncDiagnosticsForOpenFile()
    }
    updateEditorHead()
    await refreshFiles()
  } else if (action === '2') {
    if (!window.confirm(t('mobile.deleteConfirm', { name }))) return
    await shellFileSystem.remove(path, true)
    if (editorPath === path) {
      currentDiagnostics = []
      diagnosticsVersion++
      pyright.setInactive()
      cCompiler.cancel()
      renderDiagnostics()
      updateLines()
    }
    await refreshFiles()
  }
}

$('files-up').addEventListener('click', () => {
  if (currentDir !== '/home/user') currentDir = parentOf(currentDir)
  void refreshFiles()
})
$('files-new').addEventListener('click', () => {
  const action = window.prompt(
    `1: ${t('mobile.newFile')}\n2: ${t('mobile.newFolder')}`,
    '1'
  )
  if (action !== '1' && action !== '2') return
  const name = window.prompt(t('mobile.namePrompt'), '')
  if (name == null || name === '' || name.includes('/')) return
  const path = joinPath(currentDir, name)
  void (async () => {
    if (action === '2') await shellFileSystem.mkdir(path, false)
    else await shellFileSystem.write(path, '', false)
    await refreshFiles()
    if (action === '1') await openFile(path)
  })()
})

// --- Drive / Dropbox 同期（段階1） ---
// 同期ロジックはIDE本体と共通（src/drive/drive.ts、
// src/dropbox/dropbox.ts）。UIはsync-hostアダプタで差し替え、
// 通知・進捗はステータス表示へ、設定はsettings.json
// （IndexedDB vscode-web-db の vscode-userdata-store、
// /User/settings.json）から必要キーだけ読む。トークン・
// baselineはIDE本体と共有し、同時同期はlocalStorageロックで
// 止める。競合解決はローカル/リモート採用の2択までで、
// 3-wayマージエディタ・変更履歴・復元はIDE本体に任せる。
type SyncService = 'drive' | 'dropbox'
const syncStates: Record<SyncService, MobileSyncState> = {
  drive: { connected: false, syncing: false, conflicts: [], account: null },
  dropbox: { connected: false, syncing: false, conflicts: [], account: null }
}
let syncModules: {
  drive: typeof import('../drive/drive')
  dropbox: typeof import('../dropbox/dropbox')
} | null = null
let syncSettings: Record<string, unknown> = {}

async function loadSyncSettings(): Promise<void> {
  // settings.jsonはJSONCのため、同期に要るキーだけ正規表現で拾う
  // （setup.tsのhomeBackendPreferenceと同じ方式）
  const text = await new Promise<string>((resolve) => {
    const req = indexedDB.open('vscode-web-db')
    req.onerror = () => resolve('')
    req.onsuccess = () => {
      const db = req.result
      try {
        const get = db
          .transaction('vscode-userdata-store', 'readonly')
          .objectStore('vscode-userdata-store')
          .get('/User/settings.json')
        get.onsuccess = () => {
          const value: unknown = get.result
          if (value instanceof Uint8Array) {
            resolve(new TextDecoder().decode(value))
          } else if (typeof value === 'string') resolve(value)
          else resolve('')
          db.close()
        }
        get.onerror = () => resolve('')
      } catch {
        resolve('')
      }
    }
  })
  const pick = (key: string): unknown => {
    const escaped = key.replace(/\./g, '\\.')
    const match = new RegExp(
      `"${escaped}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|true|false|-?[0-9.]+)`
    ).exec(text)
    if (!match) return undefined
    try {
      return JSON.parse(match[1]) as unknown
    } catch {
      return undefined
    }
  }
  syncSettings = {}
  for (const key of [
    'code-static.drive.folderName',
    'code-static.drive.autoSave',
    'code-static.drive.autoSaveDebounceSeconds',
    'code-static.drive.syncIntervalMinutes',
    'code-static.dropbox.autoSave',
    'code-static.dropbox.autoSaveDebounceSeconds',
    'code-static.dropbox.syncIntervalMinutes',
    'code-static.mobile.c.compileCommand'
  ]) {
    const value = pick(key)
    if (value !== undefined) syncSettings[key] = value
  }
}

function renderSyncPanel(): void {
  const panel = $('sync-panel')
  panel.innerHTML = ''
  const services: Array<[SyncService, string]> = [
    ['drive', 'Drive'],
    ['dropbox', 'Dropbox']
  ]
  for (const [service, label] of services) {
    const state = syncStates[service]
    const row = document.createElement('div')
    row.className = 'sync-row'
    const text = document.createElement('span')
    text.className = 'sync-state'
    text.textContent = state.syncing
      ? `${label}: ${t('mobile.syncing')}`
      : state.connected
        ? `${label}: ${state.account ?? t(service === 'drive' ? 'mobile.driveConnected' : 'mobile.dropboxConnected')}${
            state.conflicts.length > 0
              ? ` / ${t('mobile.conflicts', { count: state.conflicts.length })}`
              : ''
          }`
        : `${label}: ${t('mobile.notConnected')}`
    row.appendChild(text)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'sync-button'
    button.dataset.service = service
    button.disabled = state.syncing
    button.textContent = state.connected
      ? t('mobile.sync')
      : service === 'drive'
        ? t('mobile.reconnect')
        : t('mobile.connect')
    button.addEventListener('click', () => void syncAction(service))
    row.appendChild(button)
    panel.appendChild(row)
    if (state.conflicts.length > 0) {
      const hint = document.createElement('p')
      hint.className = 'sync-hint'
      hint.textContent = t('mobile.conflictHint')
      panel.appendChild(hint)
      for (const rel of state.conflicts) {
        const item = document.createElement('div')
        item.className = 'sync-conflict'
        const name = document.createElement('span')
        name.className = 'sync-conflict-name'
        name.textContent = rel
        item.appendChild(name)
        for (const choice of ['local', 'remote'] as const) {
          const resolve = document.createElement('button')
          resolve.type = 'button'
          resolve.className = 'sync-resolve'
          resolve.dataset.service = service
          resolve.dataset.rel = rel
          resolve.dataset.choice = choice
          resolve.textContent =
            choice === 'local' ? t('mobile.keepLocal') : t('mobile.keepRemote')
          resolve.addEventListener('click', () =>
            void resolveSyncConflict(service, rel, choice)
          )
          item.appendChild(resolve)
        }
        panel.appendChild(item)
      }
    }
  }
}

async function syncAction(service: SyncService): Promise<void> {
  if (syncModules == null) return
  // 未保存の編集が同期対象フォルダ内なら先に保存する
  if (editorDirty && editorPath != null) await saveFile()
  const mod = syncModules[service]
  const state = syncStates[service].connected
    ? service === 'drive'
      ? await (mod as typeof import('../drive/drive')).mobileDriveSync()
      : await (mod as typeof import('../dropbox/dropbox')).mobileDropboxSync()
    : service === 'drive'
      ? await (mod as typeof import('../drive/drive')).mobileDriveConnect()
      : await (mod as typeof import('../dropbox/dropbox')).mobileDropboxConnect()
  syncStates[service] = state
  renderSyncPanel()
  await refreshFiles()
  if (
    editorPath != null &&
    !editorDirty &&
    (editorPath.includes('/workspace/gdrive/') ||
      editorPath.includes('/workspace/dropbox/'))
  ) {
    // ダウンロードで変わった可能性があるため開き直す
    await openFile(editorPath).catch(() => {})
    showView('files')
  }
}

async function resolveSyncConflict(
  service: SyncService,
  rel: string,
  choice: 'local' | 'remote'
): Promise<void> {
  if (syncModules == null) return
  const mod = syncModules[service]
  syncStates[service] =
    service === 'drive'
      ? await (mod as typeof import('../drive/drive')).mobileDriveResolveConflict(rel, choice)
      : await (mod as typeof import('../dropbox/dropbox')).mobileDropboxResolveConflict(rel, choice)
  renderSyncPanel()
  await refreshFiles()
}

async function initSync(): Promise<void> {
  await loadSyncSettings()
  setSyncHost({
    notify: (_kind, message) => setStatus(message),
    progress: async (title, task) => {
      setStatus(title)
      try {
        return await task((message) => {
          if (message) setStatus(message)
        })
      } finally {
        renderSyncPanel()
      }
    },
    configValue: (section, key) => syncSettings[`${section}.${key}`],
    stateChanged: () => {
      if (syncModules != null) {
        syncStates.drive = syncModules.drive.mobileDriveState()
        syncStates.dropbox = syncModules.dropbox.mobileDropboxState()
      }
      renderSyncPanel()
    }
  })
  const [drive, dropbox] = await Promise.all([
    import('../drive/drive'),
    import('../dropbox/dropbox')
  ])
  syncModules = { drive, dropbox }
  syncStates.drive = await drive.mobileDriveInit()
  syncStates.dropbox = await dropbox.mobileDropboxInit()
  renderSyncPanel()
}

// --- エディタ ---
let editorPath: string | null = null
let editorDirty = false
let editorSavedValue = ''
let editorLanguage: HighlightLanguage | null = null
// Undo/Redoは自前履歴（textarea標準はプログラム的変更で壊れる）。
// ファイル切替でリセットし、保存しても履歴は保持する
const editorHistory = new UndoHistory()
let applyingHistory = false
let pendingEditHint: string | null = null

function updateUndoButtons(): void {
  $<HTMLButtonElement>('editor-undo').disabled = !editorHistory.canUndo
  $<HTMLButtonElement>('editor-redo').disabled = !editorHistory.canRedo
}

function applyHistoryState(
  state: { value: string; selectionStart: number; selectionEnd: number } | null
): void {
  if (state == null) return
  applyingHistory = true
  editorText.value = state.value
  editorText.focus()
  editorText.setSelectionRange(state.selectionStart, state.selectionEnd)
  // 未保存表示・ハイライト・行番号・診断はinput経路で追随させる
  editorText.dispatchEvent(new Event('input'))
  applyingHistory = false
  editorText.setSelectionRange(state.selectionStart, state.selectionEnd)
  updateUndoButtons()
}
const editorText = $<HTMLTextAreaElement>('editor-text')
const editorLines = $('editor-lines')
const editorLinesCode = $('editor-lines-code')
const editorHighlight = $('editor-highlight')
const editorHighlightCode = $('editor-highlight-code')

function updateEditorHead(): void {
  $('editor-name').textContent =
    editorPath == null
      ? t('mobile.noFile')
      : `${editorPath.split('/').pop()}${editorDirty ? ' ●' : ''}`
}

// --- 診断（Pyrightは.py/.pyiのみ遅延起動、C/C++はドライコンパイル） ---
let currentDiagnostics: MobileDiagnostic[] = []
let diagnosticsVersion = 0
let diagState: DiagnosticsState = 'stopped'
let diagDetail: string | undefined
const pyright = new PyrightDiagnostics({
  onState: (state, detail) => {
    diagState = state
    diagDetail = detail
    renderDiagnostics()
  },
  onDiagnostics: (path, diagnostics) => {
    if (path !== editorPath) return
    currentDiagnostics = diagnostics
    diagnosticsVersion++
    renderDiagnostics()
    updateLines()
  }
})

// C/C++ドライコンパイル。ターミナルのシェルとは別インスタンスで
// 走らせ、cwdや履歴を乱さない。設定
// code-static.mobile.c.compileCommand（空文字で無効、未指定は
// 単純clangの -fsyntax-only）がテンプレートで、{file}へ未保存内容の
// 一時ファイル、{dir}へ実ファイルのディレクトリが入る
let cDiagState: CDiagnosticsState | 'unavailable' = 'idle'
let cDiagDetail: string | undefined
const dryShell = new Shell(shellFileSystem, dispatchExternalCommand)
const cCompiler = new CDryCompiler({
  run: async (commandLine) => {
    let output = ''
    const io: ShellIO = {
      write: (text) => { output += text },
      writeErr: (text) => { output += text },
      writeRaw: (text) => { output += text },
      clear: () => {},
      attachProcess: () => {},
      readLine: () => Promise.resolve(null),
      terminalSize: () => ({ cols: 80, rows: 24 })
    }
    await dryShell.exec(commandLine, io)
    return { exitCode: dryShell.lastExit, output }
  },
  writeFile: async (path, text) => {
    await zenfsPromises.writeFile(path, text)
  },
  removeFile: async (path) => {
    await shellFileSystem.remove(path, false)
  },
  onState: (state, detail) => {
    cDiagState = state
    cDiagDetail = detail
    renderDiagnostics()
  },
  onDiagnostics: (path, diagnostics) => {
    if (path !== editorPath) return
    currentDiagnostics = diagnostics
    diagnosticsVersion++
    renderDiagnostics()
    updateLines()
  }
})

const sabAvailable = (): boolean =>
  !new URLSearchParams(location.search).has('nosab') && sabSupported()

/** compile_command テンプレート。空文字設定は無効（null）。 */
function compileTemplate(path: string): string | null {
  const configured = syncSettings['code-static.mobile.c.compileCommand']
  if (typeof configured === 'string') {
    if (configured.trim() === '') return null
    // 設定UIの既定値そのままなら、C++ではclang++へ読み替える
    if (configured.trim() === 'clang -fsyntax-only {file}') {
      return defaultCompileCommand(path)
    }
    return configured
  }
  return defaultCompileCommand(path)
}

function scheduleCDiagnostics(): void {
  if (editorPath == null || !isCPath(editorPath)) return
  const template = compileTemplate(editorPath)
  if (template == null) return
  if (!sabAvailable()) {
    cDiagState = 'unavailable'
    cDiagDetail = undefined
    renderDiagnostics()
    return
  }
  cCompiler.schedule(editorPath, editorText.value, template)
}

function severityLabel(severity: number): string {
  if (severity === 1) return t('mobile.diagSeverityError')
  if (severity === 2) return t('mobile.diagSeverityWarning')
  if (severity === 3) return t('mobile.diagSeverityInfo')
  return t('mobile.diagSeverityHint')
}

function jumpToDiagnostic(diagnostic: MobileDiagnostic): void {
  const lines = editorText.value.split('\n')
  const line = Math.min(diagnostic.line, lines.length - 1)
  let offset = 0
  for (let i = 0; i < line; i++) offset += lines[i].length + 1
  offset += Math.min(diagnostic.character, lines[line].length)
  editorText.focus()
  editorText.setSelectionRange(offset, offset)
  editorText.scrollTop = Math.max(
    0,
    line * fontSize * 1.5 - editorText.clientHeight / 3
  )
  editorLines.scrollTop = editorText.scrollTop
}

function renderDiagnostics(): void {
  const panel = $('editor-diagnostics')
  const isPython = editorPath != null && isPythonPath(editorPath)
  const isC = editorPath != null && isCPath(editorPath) &&
    compileTemplate(editorPath) != null
  panel.hidden = !isPython && !isC
  if (!isPython && !isC) return
  const status = $('diag-status')
  const diagSummary = (): string =>
    currentDiagnostics.length === 0
      ? `${t('mobile.diagnostics')}: ${t('mobile.diagNone')}`
      : `${t('mobile.diagnostics')}: ${t('mobile.diagCount', {
          count: currentDiagnostics.length
        })}`
  if (isC) {
    $<HTMLButtonElement>('diag-retry').hidden = cDiagState !== 'error'
    if (cDiagState === 'running') {
      status.textContent = t('mobile.diagCompiling')
    } else if (cDiagState === 'error') {
      status.textContent = t('mobile.diagCompileError', {
        detail: cDiagDetail ?? ''
      })
    } else if (cDiagState === 'unavailable') {
      status.textContent = t('mobile.diagCompileUnavailable')
    } else {
      status.textContent = diagSummary()
    }
  } else {
    $<HTMLButtonElement>('diag-retry').hidden = diagState !== 'error'
    if (diagState === 'starting') {
      status.textContent = diagDetail ?? t('mobile.diagStarting')
    } else if (diagState === 'error') {
      status.textContent = t('mobile.diagError', { detail: diagDetail ?? '' })
    } else if (diagState === 'running') {
      status.textContent = diagSummary()
    } else {
      status.textContent = t('mobile.diagnostics')
    }
  }
  const list = $('diag-list')
  list.innerHTML = ''
  const sorted = [...currentDiagnostics].sort(
    (a, b) => a.line - b.line || a.character - b.character
  )
  for (const diagnostic of sorted) {
    const li = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `diag-item diag-sev-${diagnostic.severity}`
    button.textContent =
      t('mobile.diagItem', {
        line: diagnostic.line + 1,
        severity: severityLabel(diagnostic.severity),
        message: diagnostic.message
      }) + (diagnostic.code != null ? ` (${diagnostic.code})` : '')
    button.addEventListener('click', () => jumpToDiagnostic(diagnostic))
    li.appendChild(button)
    list.appendChild(li)
  }
}

$('diag-retry').addEventListener('click', () => {
  if (editorPath == null) return
  if (isCPath(editorPath)) {
    const template = compileTemplate(editorPath)
    if (template != null && sabAvailable()) {
      cCompiler.retry(editorPath, editorText.value, template)
    }
  } else {
    pyright.retry(editorPath, editorText.value)
  }
})

/** 開いた/切り替えたファイルに合わせて診断セッションを同期する。 */
function syncDiagnosticsForOpenFile(): void {
  if (editorPath != null && isPythonPath(editorPath)) {
    cCompiler.cancel()
    currentDiagnostics = pyright.diagnosticsFor(editorPath)
    diagnosticsVersion++
    pyright.openDocument(editorPath, editorText.value)
  } else if (editorPath != null && isCPath(editorPath)) {
    pyright.setInactive()
    currentDiagnostics = []
    diagnosticsVersion++
    cDiagState = 'idle'
    cDiagDetail = undefined
    scheduleCDiagnostics()
  } else {
    cCompiler.cancel()
    currentDiagnostics = []
    diagnosticsVersion++
    pyright.setInactive()
  }
  renderDiagnostics()
  updateLines()
}

let lastLineCount = -1
let lastDiagnosticsVersion = -1
function updateLines(): void {
  const count = editorText.value.split('\n').length
  if (count !== lastLineCount || diagnosticsVersion !== lastDiagnosticsVersion) {
    lastLineCount = count
    lastDiagnosticsVersion = diagnosticsVersion
    const severityByLine = new Map<number, number>()
    for (const diagnostic of currentDiagnostics) {
      const current = severityByLine.get(diagnostic.line)
      if (current == null || diagnostic.severity < current) {
        severityByLine.set(diagnostic.line, diagnostic.severity)
      }
    }
    editorLinesCode.textContent = ''
    for (let i = 0; i < count; i++) {
      const span = document.createElement('span')
      span.textContent = String(i + 1)
      const severity = severityByLine.get(i)
      if (severity != null) {
        span.className =
          severity === 1
            ? 'diag-line-error'
            : severity === 2
              ? 'diag-line-warning'
              : 'diag-line-info'
      }
      editorLinesCode.appendChild(span)
      if (i < count - 1) {
        editorLinesCode.appendChild(document.createTextNode('\n'))
      }
    }
  }
  syncEditorScroll()
}
// ハイライト層と行番号はスクロールバー分のずれが出ないよう、
// scrollTop 代入ではなく transform で textarea に追随させる
function syncEditorScroll(): void {
  editorHighlightCode.style.transform =
    `translate(${-editorText.scrollLeft}px, ${-editorText.scrollTop}px)`
  editorLinesCode.style.transform =
    `translateY(${-editorText.scrollTop}px)`
}
function updateHighlight(): void {
  editorHighlightCode.innerHTML =
    highlightToHtml(editorText.value, editorLanguage)
}
let highlightQueued = false
function scheduleHighlight(): void {
  if (highlightQueued) return
  highlightQueued = true
  requestAnimationFrame(() => {
    highlightQueued = false
    updateHighlight()
  })
}
editorText.addEventListener('input', () => {
  if (!applyingHistory) {
    editorHistory.record(
      {
        value: editorText.value,
        selectionStart: editorText.selectionStart,
        selectionEnd: editorText.selectionEnd
      },
      pendingEditHint
    )
    pendingEditHint = null
    updateUndoButtons()
  }
  editorDirty = editorText.value !== editorSavedValue
  if (editorDirty) setStatus(t('mobile.unsaved'))
  updateEditorHead()
  updateLines()
  scheduleHighlight()
  if (editorPath != null) pyright.changeDocument(editorPath, editorText.value)
  scheduleCDiagnostics()
})
document.addEventListener('selectionchange', () => {
  if (document.activeElement === editorText && !applyingHistory) {
    editorHistory.trackSelection(
      editorText.selectionStart,
      editorText.selectionEnd,
      editorText.value
    )
  }
})
$('editor-undo').addEventListener('click', () => {
  applyHistoryState(editorHistory.undo())
})
$('editor-redo').addEventListener('click', () => {
  applyHistoryState(editorHistory.redo())
})
editorText.addEventListener('scroll', syncEditorScroll)
// IME変換中は背面ハイライトと二重表示にならないよう素の文字を見せる
editorText.addEventListener('compositionstart', () => {
  $('editor-body').classList.add('composing')
})
editorText.addEventListener('compositionend', () => {
  $('editor-body').classList.remove('composing')
  updateHighlight()
})
// 選択範囲を文字列で置き換える。undo履歴を残すため execCommand を
// 優先し、使えない環境では setRangeText + input 通知へ落とす
function replaceEditorSelection(
  start: number,
  end: number,
  text: string,
  cursor: number
): void {
  editorText.focus()
  editorText.setSelectionRange(start, end)
  if (!document.execCommand('insertText', false, text)) {
    editorText.setRangeText(text, start, end, 'end')
    editorText.dispatchEvent(new Event('input'))
  }
  editorText.setSelectionRange(cursor, cursor)
}
editorText.addEventListener('keydown', (event) => {
  // IME変換中のEnter（確定）は素通しする。isComposing が取れない
  // 環境向けに keyCode 229 も変換中として扱う
  const composing = event.isComposing || event.keyCode === 229
  // Undo/Redo（Cmd/Ctrl+Z、Cmd/Ctrl+Shift+Z、Ctrl+Y）。IME変換中は介入しない
  if (!composing && (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === 'z') {
    event.preventDefault()
    applyHistoryState(
      event.shiftKey ? editorHistory.redo() : editorHistory.undo()
    )
    return
  }
  if (!composing && event.ctrlKey && !event.metaKey &&
      event.key.toLowerCase() === 'y') {
    event.preventDefault()
    applyHistoryState(editorHistory.redo())
    return
  }
  if (event.key === 'Enter' && !composing && !event.ctrlKey && !event.metaKey) {
    event.preventDefault()
    pendingEditHint = 'other'
    const { selectionStart, selectionEnd, value } = editorText
    const edit = computeEnterEdit(
      value,
      selectionStart,
      selectionEnd,
      editorLanguage
    )
    replaceEditorSelection(
      selectionStart,
      selectionEnd + edit.absorbAfter,
      edit.text,
      selectionStart + edit.cursorOffset
    )
    return
  }
  if (event.key === 'Backspace' && !composing) {
    const { selectionStart, selectionEnd, value } = editorText
    const count = computeBackspaceDeleteCount(
      value,
      selectionStart,
      selectionEnd
    )
    if (count > 1) {
      event.preventDefault()
      pendingEditHint = 'other'
      replaceEditorSelection(
        selectionStart - count,
        selectionStart,
        '',
        selectionStart - count
      )
      return
    }
  }
  if (event.key === 'Tab' && !composing) {
    event.preventDefault()
    pendingEditHint = 'other'
    const { selectionStart, selectionEnd } = editorText
    replaceEditorSelection(
      selectionStart,
      selectionEnd,
      '  ',
      selectionStart + 2
    )
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 's') {
    event.preventDefault()
    void saveFile()
  }
})

let pdfObjectUrl: string | null = null

function hidePdf(): void {
  $('pdf-frame').hidden = true
  $('pdf-fallback').hidden = true
  $('editor-body').hidden = false
  if (pdfObjectUrl != null) {
    URL.revokeObjectURL(pdfObjectUrl)
    pdfObjectUrl = null
  }
}

async function openFile(path: string): Promise<void> {
  const bytes = new Uint8Array(await zenfsPromises.readFile(path))
  if (/\.pdf$/i.test(path)) {
    // ブラウザ内蔵PDFビューアに任せる
    hidePdf()
    editorPath = path
    editorDirty = false
    pdfObjectUrl = URL.createObjectURL(
      new Blob([bytes as BlobPart], { type: 'application/pdf' })
    )
    $('editor-body').hidden = true
    if (navigator.pdfViewerEnabled === false) {
      $('pdf-fallback-text').textContent = t('pdf.unsupported')
      const openTab = $<HTMLAnchorElement>('pdf-open-tab')
      openTab.href = pdfObjectUrl
      openTab.textContent = t('pdf.openInNewTab')
      const download = $<HTMLAnchorElement>('pdf-download')
      download.href = pdfObjectUrl
      download.download = path.split('/').pop() ?? 'document.pdf'
      download.textContent = t('pdf.download')
      $('pdf-fallback').hidden = false
    } else {
      const frame = $<HTMLIFrameElement>('pdf-frame')
      frame.src = pdfObjectUrl
      frame.hidden = false
    }
    updateEditorHead()
    showView('editor')
    return
  }
  if (bytes.includes(0)) {
    setStatus(t('mobile.binary'))
    return
  }
  hidePdf()
  editorPath = path
  editorLanguage = languageForPath(path)
  editorText.value = new TextDecoder().decode(bytes)
  editorDirty = false
  editorSavedValue = editorText.value
  editorHistory.reset({
    value: editorText.value,
    selectionStart: 0,
    selectionEnd: 0
  })
  updateUndoButtons()
  updateEditorHead()
  updateLines()
  updateHighlight()
  syncEditorScroll()
  syncDiagnosticsForOpenFile()
  showView('editor')
}

async function saveFile(): Promise<void> {
  if (editorPath == null) return
  await zenfsPromises.writeFile(editorPath, editorText.value)
  editorDirty = false
  editorSavedValue = editorText.value
  updateEditorHead()
  setStatus(t('mobile.saved'))
  pyright.saveDocument(editorPath, editorText.value)
}
$('editor-save').addEventListener('click', () => void saveFile())

let fontSize = 15
function applyFontSize(): void {
  for (const el of [editorText, editorLines, editorHighlight]) {
    el.style.fontSize = `${fontSize}px`
    el.style.lineHeight = `${fontSize * 1.5}px`
  }
  syncEditorScroll()
}
$('editor-font-inc').addEventListener('click', () => {
  fontSize = Math.min(24, fontSize + 1)
  applyFontSize()
})
$('editor-font-dec').addEventListener('click', () => {
  fontSize = Math.max(11, fontSize - 1)
  applyFontSize()
})
applyFontSize()
updateEditorHead()
updateLines()
updateHighlight()
updateUndoButtons()

window.addEventListener('beforeunload', (event) => {
  if (editorDirty) event.preventDefault()
})

// workbench版・IDE本体への移動。未保存があれば保存してから移動する
// か確認する（キャンセルで留まる）。移動先は同一オリジンで
// ワークスペースを共有するため、保存すればそのまま続きを編集できる
async function navigateFromMobile(url: URL): Promise<void> {
  if (editorDirty && editorPath != null) {
    if (!window.confirm(t('mobile.unsavedMoveConfirm'))) return
    await saveFile()
  }
  window.location.href = url.href
}
$('bar-workbench').addEventListener('click', (event) => {
  event.preventDefault()
  rememberMobileVariant('workbench')
  void navigateFromMobile(mobileVariantUrl('workbench'))
})
$('bar-ide').addEventListener('click', (event) => {
  event.preventDefault()
  void navigateFromMobile(new URL('./', window.location.href))
})

// --- ターミナル ---
const shell = new Shell(shellFileSystem, dispatchExternalCommand)
const termOut = $('term-out')
const termInput = $<HTMLInputElement>('term-input')
let runningProcess: RunningProcess | null = null
let shellRunning = false
let readLineWaiter: ((line: string | null) => void) | null = null
const history: string[] = []
let historyIndex = -1

const stripAnsi = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')

function termWrite(text: string): void {
  termOut.textContent += stripAnsi(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  // 出力が無限に伸びないよう末尾だけ保持する
  if (termOut.textContent.length > 200_000) {
    termOut.textContent = termOut.textContent.slice(-100_000)
  }
  termOut.scrollTop = termOut.scrollHeight
}

const shellIo: ShellIO = {
  write: termWrite,
  writeErr: termWrite,
  writeRaw: termWrite,
  clear: () => {
    termOut.textContent = ''
  },
  attachProcess: (proc) => {
    runningProcess = proc
  },
  readLine: () =>
    new Promise((resolve) => {
      readLineWaiter = resolve
    }),
  terminalSize: () => ({ cols: 80, rows: 24 })
}

async function runCommand(line: string): Promise<void> {
  termWrite(`${shell.promptPlain()}${line}\n`)
  shellRunning = true
  try {
    await shell.exec(line, shellIo)
  } catch (e) {
    termWrite(`${e instanceof Error ? e.message : String(e)}\n`)
  } finally {
    shellRunning = false
    runningProcess = null
    readLineWaiter = null
    void refreshFiles()
  }
}

function submitLine(line: string): void {
  if (readLineWaiter != null) {
    const waiter = readLineWaiter
    readLineWaiter = null
    termWrite(`${line}\n`)
    waiter(line)
    return
  }
  if (shellRunning && runningProcess != null) {
    termWrite(`${line}\n`)
    runningProcess.writeStdin(`${line}\n`)
    return
  }
  if (shellRunning) return
  if (line.trim() !== '') {
    history.push(line)
    historyIndex = history.length
  }
  void runCommand(line)
}

$('term-form').addEventListener('submit', (event) => {
  event.preventDefault()
  const line = termInput.value
  termInput.value = ''
  submitLine(line)
})

let ctrlArmed = false
$('term-mods').addEventListener('click', (event) => {
  const button = (event.target as HTMLElement).closest('button')
  const mod = button?.dataset.mod
  if (mod == null) return
  if (mod === 'ctrl') {
    ctrlArmed = !ctrlArmed
    button?.classList.toggle('active', ctrlArmed)
    termInput.focus()
    return
  }
  if (mod === 'ctrl-c') {
    runningProcess?.interrupt()
    if (readLineWaiter != null) {
      readLineWaiter(null)
      readLineWaiter = null
    }
    termWrite('^C\n')
    return
  }
  if (mod === 'ctrl-d') {
    runningProcess?.closeStdin()
    if (readLineWaiter != null) {
      readLineWaiter(null)
      readLineWaiter = null
    }
    return
  }
  if (mod === 'esc') {
    runningProcess?.writeStdin('\x1b')
    return
  }
  if (mod === 'tab') {
    termInput.setRangeText('\t', termInput.selectionStart ?? 0,
      termInput.selectionEnd ?? 0, 'end')
    termInput.focus()
    return
  }
  if (mod === 'up' || mod === 'down') {
    if (shellRunning) {
      runningProcess?.writeStdin(mod === 'up' ? '\x1b[A' : '\x1b[B')
      return
    }
    historyIndex =
      mod === 'up'
        ? Math.max(0, historyIndex - 1)
        : Math.min(history.length, historyIndex + 1)
    termInput.value = history[historyIndex] ?? ''
    termInput.focus()
    return
  }
  if (mod === 'left' || mod === 'right') {
    const pos = termInput.selectionStart ?? 0
    const next = mod === 'left' ? Math.max(0, pos - 1) : pos + 1
    termInput.setSelectionRange(next, next)
    termInput.focus()
  }
})
termInput.addEventListener('keydown', (event) => {
  if (ctrlArmed && event.key.length === 1) {
    event.preventDefault()
    ctrlArmed = false
    document
      .querySelector('[data-mod="ctrl"]')
      ?.classList.remove('active')
    const code = event.key.toUpperCase().charCodeAt(0) - 64
    if (code > 0 && code < 32) {
      runningProcess?.writeStdin(String.fromCharCode(code))
    }
  }
})

// 実行ボタン: 保存して拡張子に応じたコマンドをターミナルで実行
$('editor-run').addEventListener('click', () => {
  void (async () => {
    if (editorPath == null) return
    await saveFile()
    const path = editorPath
    const dir = parentOf(path)
    const name = path.split('/').pop() ?? ''
    const ext = name.split('.').pop()?.toLowerCase() ?? ''
    const quoted = `'${path.replace(/'/g, `'\\''`)}'`
    let command: string | null = null
    if (ext === 'py') command = `cd '${dir}' && python3 ${quoted}`
    else if (['js', 'mjs', 'cjs'].includes(ext)) {
      command = `cd '${dir}' && node ${quoted}`
    } else if (ext === 'c') {
      command = `cd '${dir}' && clang ${quoted} -o /tmp/a.out && /tmp/a.out`
    } else if (['cpp', 'cc', 'cxx'].includes(ext)) {
      command =
        `cd '${dir}' && clang++ ${quoted} -o /tmp/a.out && /tmp/a.out`
    } else if (ext === 'sh') command = `cd '${dir}' && sh ${quoted}`
    if (command == null) {
      setStatus(t('mobile.runUnsupported'))
      return
    }
    showView('terminal')
    submitLine(command)
  })()
})

// --- 表示ビュー（タッチ=ポインタ） ---
const canvas = $<HTMLCanvasElement>('display-canvas')
let displayAttached = false
async function attachDisplay(): Promise<void> {
  if (displayAttached) return
  displayAttached = await attachMobileDisplayCanvas(canvas)
}
setDisplayWindowMappedHandler(() => {
  if (currentView !== 'display') showView('display')
  else void attachDisplay()
})

function canvasPoint(event: PointerEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect()
  const { width, height } = displayResolution()
  return {
    x: ((event.clientX - rect.left) / rect.width) * width,
    y: ((event.clientY - rect.top) / rect.height) * height
  }
}
let longPressTimer: ReturnType<typeof setTimeout> | null = null
let pointerDown = false
canvas.addEventListener('pointerdown', (event) => {
  event.preventDefault()
  canvas.setPointerCapture(event.pointerId)
  pointerDown = true
  const { x, y } = canvasPoint(event)
  mobileDisplayPointer('motion', x, y)
  // 長押し（500ms静止）= 右クリック。それ以外は左ボタン
  let longPressed = false
  longPressTimer = setTimeout(() => {
    longPressed = true
    mobileDisplayPointer('button', x, y, 2, true)
    mobileDisplayPointer('button', x, y, 2, false)
  }, 500)
  canvas.dataset.longPressed = ''
  canvas.onpointerup = (up) => {
    if (longPressTimer != null) clearTimeout(longPressTimer)
    pointerDown = false
    if (!longPressed) {
      const p = canvasPoint(up)
      mobileDisplayPointer('button', p.x, p.y, 0, true)
      mobileDisplayPointer('button', p.x, p.y, 0, false)
    }
    canvas.onpointerup = null
  }
})
canvas.addEventListener('pointermove', (event) => {
  if (!pointerDown) return
  if (longPressTimer != null) {
    clearTimeout(longPressTimer)
    longPressTimer = null
  }
  const { x, y } = canvasPoint(event)
  mobileDisplayPointer('motion', x, y)
})
canvas.addEventListener('pointercancel', () => {
  if (longPressTimer != null) clearTimeout(longPressTimer)
  pointerDown = false
  mobileDisplayPointer('leave')
})

// --- 起動 ---
async function boot(): Promise<void> {
  // SABはcross-origin isolation成立時のみ使える（iOS Safari 15.2+。
  // COOP/COEPはIDE本体と同じSWが後付けし、WebKitではCOEP
  // require-corpになる）。初回訪問ではSW登録→リロードで隔離が
  // 成立するため、リロード試行が残っている間は待つ
  const forceNoSab = new URLSearchParams(location.search).has('nosab')
  if (!forceNoSab && !sabSupported() && !window.crossOriginIsolated &&
      window.isSecureContext && 'serviceWorker' in navigator) {
    let pending = true
    try {
      const parsed = JSON.parse(
        sessionStorage.getItem('code-static-coi-reloaded') ?? 'null'
      ) as { count?: unknown } | null
      if (parsed != null && typeof parsed.count === 'number' &&
          parsed.count >= 3) pending = false
    } catch { /* 待つ */ }
    if (pending) {
      await new Promise((resolve) => setTimeout(resolve, 15000))
    }
  }
  const sabOk = !forceNoSab && sabSupported()
  // スマホ版は軽量構成: 拡張は無く、Python事前起動もしない。
  // Pyright診断も.pyを開くまで起動しない（メモリ対策）
  // （iOSのタブメモリ上限対策。実行系Workerは使う時だけ起動する）
  setPythonWarmPool(0)
  setRuntimePool('python', 1)
  setRuntimePool('node', 2)
  setRuntimePool('elf', 1)
  setRuntimePool('wasi', 2)
  setRuntimePool('emscripten', 2)
  setRuntimePool('clang', 1)
  setRuntimePool('java', 1)
  setMemoryBudgetMB(256)
  registerCommands()
  await initWorkspace()
  await refreshFiles()
  await initSync().catch((e) => setStatus(e instanceof Error ? e.message : String(e)))
  $('boot').hidden = true
  if (!sabOk) {
    // SAB不可でもFSデーモン接続（MessagePort）とファイル操作は
    // 成立するため、閲覧・編集保存だけの縮退で起動する。
    // 実行系・表示はSAB必須で使えない旨を明示する
    setStatus(t('mobile.degraded'))
    $('files-sync').textContent += ` / ${t('mobile.degraded')}`
  }
  // ~/.bashrc を実行してからプロンプト相当を表示する
  const rc = await shellFileSystem
    .read('/home/user/.bashrc')
    .catch(() => '')
  if (rc !== '') {
    shellRunning = true
    await shell.exec(rc, shellIo).catch(() => {})
    shellRunning = false
  }
  termWrite(`${shell.promptPlain()}\n`)
  // 検証用フック（本体の window.__codeStatic と同趣旨）
  ;(window as unknown as Record<string, unknown>).__codeStaticMobile = {
    showView,
    openFile,
    saveFile,
    submitLine,
    refreshFiles,
    displayState,
    syncStates: () => syncStates,
    // 競合一覧UIの検証用（実アカウント無しで表示確認する）
    setSyncStatesForTest: (
      drive: MobileSyncState,
      dropbox: MobileSyncState
    ) => {
      syncStates.drive = drive
      syncStates.dropbox = dropbox
      renderSyncPanel()
    },
    get editorPath() {
      return editorPath
    },
    get editorLanguage() {
      return editorLanguage
    },
    get diagnosticsState() {
      return diagState
    },
    get diagnostics() {
      return currentDiagnostics
    },
    get pyrightStartMs() {
      return pyright.lastStartMs
    },
    get currentDir() {
      return currentDir
    }
  }
}

boot().catch((e) => {
  $('boot').textContent = t('mobile.bootFailed', {
    detail: e instanceof Error ? e.message : String(e)
  })
})
