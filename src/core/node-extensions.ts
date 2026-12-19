// Node拡張（mainのみのVSCode拡張）ホスト。mainのみの機能（旧版対象外）。
//
// 方式:
// - manifestは registerExtension（LocalProcess）で登録し、contributes
//   （commands / menus / views / customEditors / languages /
//   configuration等）の静的宣言はVSCode標準経路で処理する
// - 拡張コードは自前Node実行環境（avfs Node Worker）で実行し、
//   require('vscode') は builtin シム（avfs/runtimes/node-vscode.js）
//   がRPCでこのホストへ中継する。ホストは当該拡張の実 vscode API
//   （registerExtension の getApi）で処理する
// - 拡張ファイルは ~/.local/extensions/<id>/ へ展開し、require('fs')
//   等は同一非同期FS上の実ファイルへ届く。child_processは既存の
//   委譲実行（NodeHostBridge）へ繋ぐ
// - 有効化は activationEvents に応じて遅延する。コマンド／カスタム
//   エディタ／ツリービュー／FSプロバイダ等はプレースホルダを先に
//   登録し、初回利用時に拡張を有効化して委譲する
// - ギャラリー（Open VSX）経由で入ったNode拡張は、インストール
//   イベントで検出して信頼確認のうえVSIXを取得し、同じ経路へ移す
import {
  registerExtension,
  type RegisterLocalProcessExtensionResult
} from '@codingame/monaco-vscode-api/extensions'
import { ExtensionHostKind } from '@codingame/monaco-vscode-extensions-service-override'
import * as vscode from 'vscode'
import { t } from '../i18n'
import {
  extensionKindOf,
  installVsixFromGallery,
  listStoredExtensions,
  setNodeExtensionHook,
  setNodeExtensionUninstallHook,
  uninstallVsixById,
  type StoredExtension
} from './vsix'
import { deleteExtensionBackup } from './extension-backup'
import {
  isNodeExtensionStorageKey,
  shouldCleanupOnStandardUninstall
} from './extension-uninstall-core.js'
import { deletePath, writeBytes, zenfsPromises } from './vfs'
import { getAvfsManager } from '../shell/avfs-engine'
import { NodeHostBridge } from '../node/host-bridge'
import { runNestedNodeForExtension } from '../shell/tools'
import { fetchBytesCapped } from './integrity'
import {
  ShellPseudoterminal,
  type ShellCommandExecution
} from '../shell/terminal'
import {
  GALLERY_TARGET_PLATFORMS,
  galleryDownloadUrl,
  galleryMetadataUrl,
  galleryVsixTooLarge
} from './gallery-vsix-core.js'

const EXTENSIONS_DIR = '/home/user/.local/extensions'
const STORAGE_DIR = '/home/user/.local/extensions/.storage'
const MAX_VSIX_BYTES = 64 * 1024 * 1024

type Manifest = Record<string, unknown> & {
  name: string
  publisher: string
  version: string
  main?: string
  activationEvents?: string[]
  contributes?: Record<string, unknown>
}

interface NodeExtensionState {
  id: string
  manifest: Manifest
  stored: StoredExtension
  result: RegisterLocalProcessExtensionResult | null
  api: typeof vscode | null
  enabled: boolean
  activating: Promise<void> | null
  active: boolean
  handle: { kill: () => void; postMessage: (msg: unknown) => void } | null
  disposables: vscode.Disposable[]
  // ゲストコールバック呼び出し（main -> guest）
  invokeSeq: number
  invokePending: Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >
  handles: Map<number, unknown>
  handleIds: Map<object, number>
  clientHandles: Map<string, unknown>
  nextHandleId: number
  handleSubscriptions: Map<string, vscode.Disposable>
  commands: Map<string, { callback: GuestCallback; disposable: vscode.Disposable }>
  outputChannels: Map<string, vscode.OutputChannel>
  diagnosticCollections: Map<string, vscode.DiagnosticCollection>
  treeProviders: Map<string, Record<string, GuestCallback>>
  treeElements: Map<string, unknown>
  nextElementId: number
  customEditorProviders: Map<string, Record<string, GuestCallback>>
  webviewViewProviders: Map<string, Record<string, GuestCallback>>
  fsProviders: Map<string, Record<string, GuestCallback>>
  providers: Map<string, vscode.Disposable>
  progress: Map<string, { resolve: () => void }>
  subscribedEvents: Set<string>
  terminalLinkDisposable: vscode.Disposable | null
  terminalProfileDisposables: Map<string, vscode.Disposable>
  log: vscode.OutputChannel | null
  activationError: string | null
}

type GuestCallback = (...args: unknown[]) => Promise<unknown>

const states = new Map<string, NodeExtensionState>()
let galleryHookInstalled = false
/**
 * 内部都合で標準登録を外したID（小文字）。ギャラリー変換時は実体が
 * Nodeホストへ移るため標準登録だけ外すが、それを利用者の
 * アンインストールと誤判定して自前管理分まで消してはいけない。
 */
const internalStandardUninstallIds = new Set<string>()

function extensionPath(id: string): string {
  return `${EXTENSIONS_DIR}/${id.toLowerCase()}`
}

function mainEntryPath(state: NodeExtensionState): string {
  const main = String(state.manifest.main ?? './extension.js').replace(
    /^\.\//,
    ''
  )
  return `${extensionPath(state.id)}/${main}`
}

// --- シリアライズ（main <-> guest） ---

function isUriLike(value: unknown): value is vscode.Uri {
  if (value instanceof vscode.Uri) return true
  if (value == null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.scheme === 'string' &&
    typeof record.path === 'string' &&
    'authority' in record &&
    typeof record.toString === 'function'
  )
}

function serializeValue(
  state: NodeExtensionState,
  value: unknown,
  seen = new Set<object>()
): unknown {
  if (value === undefined) return { __t: 'undefined' }
  if (value === null) return null
  if (typeof value !== 'object') return value
  if (isUriLike(value)) {
    return { __t: 'uri', value: value.toString() }
  }
  if (value instanceof Uint8Array) return value
  if (value instanceof Date) return { __t: 'date', value: value.getTime() }
  if (value instanceof RegExp) {
    return { __t: 'regexp', source: value.source, flags: value.flags }
  }
  const record = value as Record<string, unknown>
  // 既にシリアライズ済みのマーカーはそのまま通す（イベント組み立て用）
  if (
    record.__t === 'handle' ||
    record.__t === 'terminalShellIntegration' ||
    record.__t === 'uri' ||
    record.__t === 'undefined'
  ) {
    return value
  }
  // Terminal / TerminalShellExecution はハンドルで渡す
  if (terminalEntries.has(value) || executionEntries.has(value)) {
    return makeHandle(state, value)
  }
  if (isTerminalLike(value)) {
    ensureTerminalEntry(value as vscode.Terminal)
    return makeHandle(state, value)
  }
  // TextDocument / TextEditor はスナップショットで渡す
  if (
    isUriLike(record.uri) &&
    typeof record.getText === 'function' &&
    typeof record.lineCount === 'number'
  ) {
    const doc = value as vscode.TextDocument
    return {
      __t: 'document',
      uri: doc.uri.toString(),
      fileName: doc.fileName,
      isUntitled: doc.isUntitled,
      languageId: doc.languageId,
      version: doc.version,
      isDirty: doc.isDirty,
      isClosed: doc.isClosed,
      eol: doc.eol,
      lineCount: doc.lineCount,
      text: doc.getText()
    }
  }
  if (
    record.document != null &&
    typeof record.document === 'object' &&
    isUriLike((record.document as Record<string, unknown>).uri) &&
    'selection' in record
  ) {
    const editor = value as vscode.TextEditor
    return {
      __t: 'editor',
      uri: editor.document.uri.toString(),
      document: serializeValue(state, editor.document, seen),
      selection: serializeValue(state, editor.selection, seen),
      selections: serializeValue(state, editor.selections, seen),
      visibleRanges: serializeValue(state, editor.visibleRanges, seen),
      viewColumn: editor.viewColumn,
      options: serializeValue(state, editor.options, seen)
    }
  }
  if (
    isUriLike(record.uri) &&
    typeof record.name === 'string' &&
    typeof record.index === 'number' &&
    Object.keys(record).length <= 3
  ) {
    const folder = value as vscode.WorkspaceFolder
    return {
      __t: 'workspaceFolder',
      uri: folder.uri.toString(),
      name: folder.name,
      index: folder.index
    }
  }
  if (
    typeof record.line === 'number' &&
    typeof record.character === 'number' &&
    Object.keys(record).length === 2
  ) {
    return { __t: 'position', line: record.line, character: record.character }
  }
  if (record.start != null && record.end != null && 'anchor' in record) {
    const sel = value as vscode.Selection
    return {
      __t: 'selection',
      anchor: serializeValue(state, sel.anchor, seen),
      active: serializeValue(state, sel.active, seen),
      start: serializeValue(state, sel.start, seen),
      end: serializeValue(state, sel.end, seen)
    }
  }
  if (record.start != null && record.end != null) {
    const range = value as vscode.Range
    if (range.start != null && typeof range.start.line === 'number') {
      return {
        __t: 'range',
        start: serializeValue(state, range.start, seen),
        end: serializeValue(state, range.end, seen)
      }
    }
  }
  if (isUriLike(record.uri) && record.range != null) {
    return {
      __t: 'location',
      uri: (record.uri as vscode.Uri).toString(),
      range: serializeValue(state, record.range, seen)
    }
  }
  if (seen.has(value)) return { __t: 'undefined' }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((v) => serializeValue(state, v, seen))
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) {
      if (typeof v === 'function') continue
      out[k] = serializeValue(state, v, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function deserializeValue(
  state: NodeExtensionState,
  value: unknown
): unknown {
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Uint8Array) return value
  if (Array.isArray(value)) {
    return value.map((v) => deserializeValue(state, v))
  }
  const record = value as Record<string, unknown>
  switch (record.__t) {
    case 'undefined':
      return undefined
    case 'uri':
      return vscode.Uri.parse(String(record.value))
    case 'date':
      return new Date(Number(record.value))
    case 'regexp':
      return new RegExp(String(record.source), String(record.flags ?? ''))
    case 'error': {
      const err = new Error(String(record.message ?? ''))
      if (record.code != null) {
        ;(err as { code?: unknown }).code = record.code
      }
      return err
    }
    case 'callback': {
      const callbackId = Number(record.id)
      const callback: GuestCallback = (...args) =>
        invokeGuestCallback(state, callbackId, args)
      return callback
    }
    case 'handle':
      return state.handles.get(Number(record.id))
    case 'clientHandle':
      return state.clientHandles.get(String(record.id))
    case 'position':
      return new vscode.Position(
        Number(record.line),
        Number(record.character)
      )
    case 'range':
      return new vscode.Range(
        deserializeValue(state, record.start) as vscode.Position,
        deserializeValue(state, record.end) as vscode.Position
      )
    case 'selection':
      return new vscode.Selection(
        deserializeValue(state, record.anchor) as vscode.Position,
        deserializeValue(state, record.active) as vscode.Position
      )
    case 'location':
      return new vscode.Location(
        vscode.Uri.parse(String(record.uri)),
        deserializeValue(state, record.range) as vscode.Range
      )
    case 'workspaceEdit': {
      const edit = new vscode.WorkspaceEdit()
      for (const raw of (record.edits as Record<string, unknown>[]) ?? []) {
        const kind = raw.kind
        if (kind === 'replace') {
          edit.replace(
            deserializeValue(state, raw.uri) as vscode.Uri,
            deserializeValue(state, raw.range) as vscode.Range,
            String(raw.newText ?? '')
          )
        } else if (kind === 'createFile') {
          edit.createFile(
            deserializeValue(state, raw.uri) as vscode.Uri,
            deserializeValue(state, raw.options) as
              | { overwrite?: boolean; ignoreIfExists?: boolean }
              | undefined
          )
        } else if (kind === 'deleteFile') {
          edit.deleteFile(
            deserializeValue(state, raw.uri) as vscode.Uri,
            deserializeValue(state, raw.options) as
              | { recursive?: boolean; ignoreIfNotExists?: boolean }
              | undefined
          )
        } else if (kind === 'renameFile') {
          edit.renameFile(
            deserializeValue(state, raw.oldUri) as vscode.Uri,
            deserializeValue(state, raw.newUri) as vscode.Uri,
            deserializeValue(state, raw.options) as
              | { overwrite?: boolean; ignoreIfExists?: boolean }
              | undefined
          )
        }
      }
      return edit
    }
    default:
      break
  }
  // クラス付きオブジェクト（MarkdownString / TreeItem / Diagnostic等）は
  // 実クラスへ寄せる
  const cls = record.__class
  const plain: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record)) {
    if (k === '__class') continue
    plain[k] = deserializeValue(state, v)
  }
  return reviveClass(cls, plain)
}

function reviveClass(
  cls: unknown,
  plain: Record<string, unknown>
): unknown {
  switch (cls) {
    case 'MarkdownString': {
      const md = new vscode.MarkdownString(
        String(plain.value ?? ''),
        plain.supportThemeIcons === true
      )
      md.isTrusted = plain.isTrusted as boolean | undefined
      md.supportHtml = plain.supportHtml === true
      if (plain.baseUri instanceof vscode.Uri) md.baseUri = plain.baseUri
      return md
    }
    case 'SnippetString':
      return new vscode.SnippetString(String(plain.value ?? ''))
    case 'ThemeIcon':
      return new vscode.ThemeIcon(
        String(plain.id ?? ''),
        plain.color as vscode.ThemeColor | undefined
      )
    case 'ThemeColor':
      return new vscode.ThemeColor(String(plain.id ?? ''))
    case 'TreeItem': {
      const item = new vscode.TreeItem(
        (plain.label as string) ?? '',
        plain.collapsibleState as vscode.TreeItemCollapsibleState
      )
      Object.assign(item, plain)
      return item
    }
    case 'Diagnostic': {
      const diag = new vscode.Diagnostic(
        plain.range as vscode.Range,
        String(plain.message ?? ''),
        plain.severity as vscode.DiagnosticSeverity
      )
      Object.assign(diag, plain)
      return diag
    }
    case 'Hover':
      return new vscode.Hover(
        plain.contents as vscode.MarkdownString[],
        plain.range as vscode.Range | undefined
      )
    case 'CompletionItem': {
      const item = new vscode.CompletionItem(
        plain.label as string,
        plain.kind as vscode.CompletionItemKind
      )
      Object.assign(item, plain)
      return item
    }
    case 'CompletionList':
      return new vscode.CompletionList(
        plain.items as vscode.CompletionItem[],
        plain.isIncomplete === true
      )
    case 'TextEdit':
      return new vscode.TextEdit(
        plain.range as vscode.Range,
        String(plain.newText ?? '')
      )
    case 'CodeLens':
      return new vscode.CodeLens(
        plain.range as vscode.Range,
        plain.command as vscode.Command | undefined
      )
    case 'DocumentSymbol': {
      const sym = new vscode.DocumentSymbol(
        String(plain.name ?? ''),
        String(plain.detail ?? ''),
        plain.kind as vscode.SymbolKind,
        plain.range as vscode.Range,
        plain.selectionRange as vscode.Range
      )
      sym.children = (plain.children as vscode.DocumentSymbol[]) ?? []
      return sym
    }
    case 'SymbolInformation': {
      const sym = new vscode.SymbolInformation(
        String(plain.name ?? ''),
        plain.kind as vscode.SymbolKind,
        String(plain.containerName ?? ''),
        plain.location as vscode.Location
      )
      return sym
    }
    case 'DocumentHighlight':
      return new vscode.DocumentHighlight(
        plain.range as vscode.Range,
        plain.kind as vscode.DocumentHighlightKind
      )
    case 'SignatureHelp': {
      const help = new vscode.SignatureHelp()
      Object.assign(help, plain)
      return help
    }
    case 'SignatureInformation': {
      const sig = new vscode.SignatureInformation(
        String(plain.label ?? ''),
        plain.documentation as string | vscode.MarkdownString | undefined
      )
      sig.parameters =
        (plain.parameters as vscode.ParameterInformation[]) ?? []
      return sig
    }
    case 'ParameterInformation':
      return new vscode.ParameterInformation(
        plain.label as string,
        plain.documentation as string | vscode.MarkdownString | undefined
      )
    case 'CodeAction': {
      const action = new vscode.CodeAction(
        String(plain.title ?? ''),
        plain.kind as vscode.CodeActionKind | undefined
      )
      Object.assign(action, plain)
      return action
    }
    case 'CodeActionKind':
      return { value: String(plain.value ?? '') } as vscode.CodeActionKind
    case 'RelativePattern':
      return new vscode.RelativePattern(
        plain.baseUri as vscode.Uri,
        String(plain.pattern ?? '')
      )
    case 'Location':
      return new vscode.Location(
        plain.uri as vscode.Uri,
        plain.range as vscode.Range
      )
    default:
      return plain
  }
}

function invokeGuestCallback(
  state: NodeExtensionState,
  callbackId: number,
  args: unknown[]
): Promise<unknown> {
  if (state.handle == null) {
    return Promise.reject(new Error(`extension ${state.id} is not active`))
  }
  const seq = ++state.invokeSeq
  return new Promise((resolve, reject) => {
    state.invokePending.set(seq, { resolve, reject })
    state.handle?.postMessage({
      type: 'node-vscode-invoke',
      seq,
      callbackId,
      args: serializeValue(state, args)
    })
  })
}

function makeHandle(state: NodeExtensionState, object: unknown): unknown {
  // 同一オブジェクトには同じハンドルIDを再利用する（同一性保持）
  let id =
    object != null && typeof object === 'object'
      ? state.handleIds.get(object as object)
      : undefined
  if (id == null) {
    id = state.nextHandleId++
    if (object != null && typeof object === 'object') {
      state.handleIds.set(object as object, id)
    }
  }
  state.handles.set(id, object)
  const terminalEntry =
    object != null && typeof object === 'object'
      ? terminalEntries.get(object as object)
      : undefined
  if (terminalEntry != null) {
    return {
      __t: 'handle',
      id,
      kind: 'terminal',
      props: terminalProps(state, terminalEntry)
    }
  }
  const executionEntry =
    object != null && typeof object === 'object'
      ? executionEntries.get(object as object)
      : undefined
  if (executionEntry != null) {
    return {
      __t: 'handle',
      id,
      kind: 'terminalShellExecution',
      props: executionProps(state, executionEntry)
    }
  }
  // 同期読み取り用スナップショット（webview.cspSource等、ゲスト側で
  // RPCを待たずに読むプロパティ）。webviewを持つオブジェクト
  // （WebviewView / WebviewPanel / カスタムエディタのパネル）では
  // cspSource・options・htmlと表示系プロパティを添える
  const record = object as Record<string, unknown> | null
  const webview = record?.webview as Record<string, unknown> | undefined
  if (record != null && webview != null && typeof webview === 'object') {
    const props: Record<string, unknown> = {}
    for (const key of [
      'viewType',
      'title',
      'visible',
      'active',
      'viewColumn',
      'badge',
      'description'
    ]) {
      if (key in record) props[key] = serializeValue(state, record[key])
    }
    return {
      __t: 'handle',
      id,
      kind: 'webviewHost',
      props,
      webview: {
        cspSource: webview.cspSource,
        options: serializeValue(state, webview.options ?? {}),
        html: typeof webview.html === 'string' ? webview.html : ''
      }
    }
  }
  return { __t: 'handle', id }
}

/** vsix-files配信ベースURL（Node拡張のwebview資源・アイコン用）。 */
function vsixFilesBaseUrl(state: NodeExtensionState): string {
  return new URL(
    `vsix-files/${encodeURIComponent(state.id)}`,
    window.location.href
  ).href
}

/**
 * webview optionsのlocalResourceRootsへ、asWebviewUriが返す
 * vsix-files配信URLと拡張展開先の両方を足す。ゲストは拡張配下
 * ファイルをvsix-files URLへ変換するため、元のfile URIルートだけ
 * では資源が許可範囲外になる。
 */
function augmentWebviewOptions(
  state: NodeExtensionState,
  options: unknown
): unknown {
  if (options == null || typeof options !== 'object') return options
  const record = { ...(options as Record<string, unknown>) }
  const roots = Array.isArray(record.localResourceRoots)
    ? [...(record.localResourceRoots as unknown[])]
    : []
  const extra = [
    vscode.Uri.parse(vsixFilesBaseUrl(state)),
    vscode.Uri.file(extensionPath(state.id))
  ]
  for (const uri of extra) {
    if (!roots.some((r) => String(r) === uri.toString())) roots.push(uri)
  }
  record.localResourceRoots = roots
  return record
}

// --- ターミナルシェル統合 ---
//
// 自前シェル（ShellPseudoterminal）はコマンド開始・終了・出力・
// 終了コードを直接知っているため、VSCodeのshell integration API
// （Terminal.shellIntegration / onDidStartTerminalShellExecution等）を
// その上に実装する。Node拡張がcreateTerminalで作ったターミナルと、
// creationOptions.ptyが自前シェルのターミナル（内蔵シェル等）が対象。
// それ以外（既定バックエンド等）はshellIntegrationがundefinedのまま。

interface TerminalEntry {
  terminal: vscode.Terminal
  pty: ShellPseudoterminal | null
  clientId?: string
  creationOptions: Record<string, unknown>
  closed: boolean
  exitStatus: vscode.TerminalExitStatus | undefined
  lastCwd: string | undefined
  listenersAttached: boolean
}

interface ExecutionEntry {
  record: ShellCommandExecution
  terminalEntry: TerminalEntry
  object: Record<string, unknown>
}

const terminalEntries = new WeakMap<object, TerminalEntry>()
const executionEntries = new WeakMap<object, ExecutionEntry>()
const executionEntryByRecord = new WeakMap<
  ShellCommandExecution,
  ExecutionEntry
>()

function isTerminalLike(value: unknown): boolean {
  if (value == null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.name === 'string' &&
    typeof record.sendText === 'function' &&
    typeof record.show === 'function' &&
    typeof record.hide === 'function' &&
    typeof record.dispose === 'function' &&
    'shellIntegration' in record &&
    'exitStatus' in record &&
    'creationOptions' in record
  )
}

function terminalProps(
  state: NodeExtensionState,
  entry: TerminalEntry
): Record<string, unknown> {
  const cwd = entry.pty?.cwd
  return {
    name: entry.terminal.name,
    cwd:
      cwd != null
        ? { __t: 'uri', value: vscode.Uri.file(cwd).toString() }
        : { __t: 'undefined' },
    creationOptions: serializeValue(state, entry.creationOptions),
    exitStatus: serializeValue(state, entry.exitStatus ?? null),
    state: serializeValue(state, entry.terminal.state ?? null),
    shellIntegrationAvailable: entry.pty != null && !entry.closed,
    __clientId: entry.clientId
  }
}

function executionProps(
  state: NodeExtensionState,
  entry: ExecutionEntry
): Record<string, unknown> {
  return {
    commandLine: {
      value: entry.record.commandLine,
      isTrusted: true,
      confidence: 2
    },
    cwd: {
      __t: 'uri',
      value: vscode.Uri.file(entry.record.cwd).toString()
    },
    __clientId: entry.record.clientId
  }
}

function ensureExecutionEntry(
  terminalEntry: TerminalEntry,
  record: ShellCommandExecution
): ExecutionEntry {
  const existing = executionEntryByRecord.get(record)
  if (existing != null) return existing
  const object: Record<string, unknown> = {
    commandLine: {
      value: record.commandLine,
      isTrusted: true,
      confidence: 2
    },
    cwd: vscode.Uri.file(record.cwd),
    read: async function* () {
      const queue: string[] = [...record.output]
      let waiter: (() => void) | null = null
      const sub = record.onOutput((data) => {
        queue.push(data)
        waiter?.()
        waiter = null
      })
      try {
        for (;;) {
          while (queue.length > 0) yield queue.shift() as string
          if (record.ended) return
          await new Promise<void>((resolve) => {
            waiter = resolve
            record.onEnd(() => resolve())
          })
        }
      } finally {
        sub.dispose()
      }
    },
    exitCode: new Promise<number | undefined>((resolve) => {
      record.onEnd((code) => resolve(code))
    })
  }
  const entry: ExecutionEntry = { record, terminalEntry, object }
  executionEntries.set(object, entry)
  executionEntryByRecord.set(record, entry)
  return entry
}

function shellEventData(
  state: NodeExtensionState,
  entry: TerminalEntry,
  executionEntry?: ExecutionEntry,
  exitCode?: number
): Record<string, unknown> {
  const terminal = makeHandle(state, entry.terminal)
  const data: Record<string, unknown> = {
    terminal,
    shellIntegration: { __t: 'terminalShellIntegration', terminal }
  }
  if (executionEntry != null) {
    data.execution = makeHandle(state, executionEntry.object)
  }
  if (exitCode !== undefined || executionEntry != null) {
    data.exitCode = exitCode
  }
  return data
}

function broadcastShellEvent(
  eventName: string,
  build: (state: NodeExtensionState) => Record<string, unknown>
): void {
  for (const state of states.values()) {
    if (!state.subscribedEvents.has(eventName)) continue
    pushEvent(state, eventName, build(state))
  }
}

function ensureTerminalEntry(
  terminal: vscode.Terminal,
  pty?: ShellPseudoterminal | null,
  clientId?: string,
  creationOptions?: Record<string, unknown>
): TerminalEntry {
  const existing = terminalEntries.get(terminal)
  if (existing != null) {
    if (pty != null && existing.pty == null) existing.pty = pty
    if (clientId != null) existing.clientId = clientId
    if (creationOptions != null) existing.creationOptions = creationOptions
    attachTerminalListeners(existing)
    return existing
  }
  const options = (terminal.creationOptions ?? {}) as Record<string, unknown>
  const optionPty =
    options.pty instanceof ShellPseudoterminal ? options.pty : null
  const entry: TerminalEntry = {
    terminal,
    pty: pty ?? optionPty,
    clientId,
    creationOptions: creationOptions ?? sanitizeCreationOptions(options),
    closed: false,
    exitStatus: terminal.exitStatus,
    lastCwd: (pty ?? optionPty)?.cwd,
    listenersAttached: false
  }
  terminalEntries.set(terminal, entry)
  attachTerminalListeners(entry)
  return entry
}

function sanitizeCreationOptions(
  options: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of [
    'name',
    'shellPath',
    'shellArgs',
    'cwd',
    'env',
    'iconPath',
    'color',
    'location',
    'isTransient',
    'hideFromUser',
    'message'
  ]) {
    if (key in options && typeof options[key] !== 'function') {
      out[key] = options[key]
    }
  }
  return out
}

function attachTerminalListeners(entry: TerminalEntry): void {
  if (entry.listenersAttached || entry.pty == null) return
  entry.listenersAttached = true
  const pty = entry.pty
  pty.onCommandStart((record) => {
    const executionEntry = ensureExecutionEntry(entry, record)
    broadcastShellEvent('window.onDidStartTerminalShellExecution', (state) =>
      shellEventData(state, entry, executionEntry)
    )
  })
  pty.onCommandEnd((record, exitCode) => {
    const executionEntry = ensureExecutionEntry(entry, record)
    broadcastShellEvent('window.onDidEndTerminalShellExecution', (state) =>
      shellEventData(state, entry, executionEntry, exitCode)
    )
    if (entry.lastCwd !== pty.cwd) {
      entry.lastCwd = pty.cwd
      broadcastShellEvent(
        'window.onDidChangeTerminalShellIntegration',
        (state) => shellEventData(state, entry)
      )
    }
  })
  const closeSub = vscode.window.onDidCloseTerminal((closed) => {
    if (closed !== entry.terminal) return
    entry.closed = true
    entry.exitStatus = closed.exitStatus
    closeSub.dispose()
  })
}

// --- 状態スナップショット（同期API用キャッシュ） ---

function configSectionsOf(manifest: Manifest): string[] {
  const sections = new Set<string>()
  const contributes = manifest.contributes ?? {}
  const configuration = contributes.configuration as
    | { properties?: Record<string, unknown> }
    | { properties?: Record<string, unknown> }[]
    | undefined
  const list = Array.isArray(configuration)
    ? configuration
    : configuration != null
      ? [configuration]
      : []
  for (const entry of list) {
    for (const key of Object.keys(entry.properties ?? {})) {
      const dot = key.lastIndexOf('.')
      if (dot > 0) sections.add(key.slice(0, dot))
    }
  }
  return [...sections]
}

function configSnapshot(
  api: typeof vscode,
  manifest: Manifest
): Record<string, Record<string, unknown>> {
  const snapshot: Record<string, Record<string, unknown>> = {}
  const contributes = manifest.contributes ?? {}
  const configuration = contributes.configuration as
    | { properties?: Record<string, { default?: unknown }> }
    | { properties?: Record<string, { default?: unknown }> }[]
    | undefined
  const list = Array.isArray(configuration)
    ? configuration
    : configuration != null
      ? [configuration]
      : []
  for (const entry of list) {
    for (const key of Object.keys(entry.properties ?? {})) {
      const dot = key.lastIndexOf('.')
      const section = dot > 0 ? key.slice(0, dot) : ''
      const name = dot > 0 ? key.slice(dot + 1) : key
      snapshot[section] ??= {}
      const value = api.workspace.getConfiguration(section).get(name)
      snapshot[section][name] =
        value === undefined
          ? (entry.properties?.[key] as { default?: unknown })?.default
          : value
    }
  }
  return snapshot
}

function mementoData(id: string, kind: 'global' | 'workspace'): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(`code-static.nodeExt.${kind}.${id}`)
    return raw != null ? (JSON.parse(raw) as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function stateSnapshot(state: NodeExtensionState): Record<string, unknown> {
  const api = state.api as typeof vscode
  return {
    workspaceFolders: serializeValue(
      state,
      api.workspace.workspaceFolders ?? null
    ),
    workspaceName: api.workspace.name,
    workspaceFile: api.workspace.workspaceFile?.toString() ?? null,
    activeTextEditor: serializeValue(
      state,
      api.window.activeTextEditor ?? null
    ),
    visibleTextEditors: serializeValue(state, api.window.visibleTextEditors),
    textDocuments: serializeValue(state, api.workspace.textDocuments),
    terminals: serializeValue(state, api.window.terminals),
    activeTerminal: serializeValue(state, api.window.activeTerminal ?? null),
    config: configSnapshot(api, state.manifest),
    extensions: api.extensions.all.map((ext) => ({
      id: ext.id,
      extensionUri: ext.extensionUri?.toString(),
      extensionPath: ext.extensionPath,
      isActive: ext.isActive,
      packageJSON: ext.packageJSON,
      extensionKind: ext.extensionKind
    })),
    globalState: mementoData(state.id, 'global'),
    workspaceState: mementoData(state.id, 'workspace'),
    env: {
      appName: api.env.appName,
      appHost: api.env.appHost,
      uriScheme: api.env.uriScheme,
      machineId: api.env.machineId,
      sessionId: api.env.sessionId,
      colorThemeKind: api.window.activeColorTheme.kind,
      vsixFilesBase: vsixFilesBaseUrl(state)
    },
    version: api.version,
    language: api.env.language
  }
}

function pushState(state: NodeExtensionState): void {
  if (state.handle == null || state.api == null) return
  state.handle.postMessage({
    type: 'node-vscode-event',
    event: '__state',
    data: stateSnapshot(state)
  })
}

function pushEvent(
  state: NodeExtensionState,
  event: string,
  data: unknown
): void {
  state.handle?.postMessage({
    type: 'node-vscode-event',
    event,
    data: serializeValue(state, data)
  })
}

// --- RPCディスパッチ（guest -> main） ---

async function dispatch(
  state: NodeExtensionState,
  method: string,
  rawArgs: unknown[]
): Promise<unknown> {
  const api = state.api as typeof vscode
  const args = deserializeValue(state, rawArgs) as unknown[]
  const arg = <T,>(index: number): T => args[index] as T
  switch (method) {
    case 'bootstrap':
      return stateSnapshot(state)
    case 'activated':
      state.active = true
      return null
    case 'deactivated':
      state.active = false
      return null
    case 'activationFailed':
      state.activationError = String(args[0] ?? '')
      state.log?.appendLine(
        t('nodeExt.activationFailedLog', {
          id: state.id,
          detail: state.activationError
        })
      )
      return null
    case 'subscribeEvent':
      subscribeHostEvent(state, String(args[0]))
      return null
    case 'registerCommand':
    case 'registerTextEditorCommand': {
      const command = String(args[0])
      const callback = args[1] as GuestCallback
      const existing = state.commands.get(command)
      existing?.disposable.dispose()
      const hasPlaceholder = placeholderKeys.has(
        `${state.id}:command:${command}`
      )
      const disposable = hasPlaceholder
        ? new vscode.Disposable(() => {})
        : method === 'registerCommand'
          ? vscode.commands.registerCommand(
              command,
              (...cmdArgs: unknown[]) => callback(...cmdArgs)
            )
          : vscode.commands.registerTextEditorCommand(
              command,
              (editor, edit, ...cmdArgs: unknown[]) =>
                callback(editor, edit, ...cmdArgs)
            )
      state.commands.set(command, { callback, disposable })
      return null
    }
    case 'unregisterCommand': {
      const command = String(args[0])
      state.commands.get(command)?.disposable.dispose()
      state.commands.delete(command)
      return null
    }
    case 'executeCommand': {
      const command = String(args[0])
      const cmdArgs = (args[1] as unknown[]) ?? []
      // 自拡張のコマンドは直接ゲストへ（プレースホルダ経由の二重有効化回避）
      const own = state.commands.get(command)
      if (own != null) return own.callback(...cmdArgs)
      return api.commands.executeCommand(command, ...cmdArgs)
    }
    case 'getCommands':
      return api.commands.getCommands(args[0] as boolean | undefined)
    case 'showMessage': {
      const kind = String(args[0])
      const message = String(args[1])
      const options = args[2] as vscode.MessageOptions | undefined
      const labels = (args[3] as string[]) ?? []
      const show =
        kind === 'warning'
          ? api.window.showWarningMessage
          : kind === 'error'
            ? api.window.showErrorMessage
            : api.window.showInformationMessage
      return options != null
        ? show(message, options, ...labels)
        : show(message, ...labels)
    }
    case 'showQuickPick': {
      const items = arg<vscode.QuickPickItem[]>(0)
      const options = arg<vscode.QuickPickOptions>(1)
      const picked = await api.window.showQuickPick(items, options)
      if (picked == null) return null
      if (Array.isArray(picked)) {
        return picked.map((item) => items.indexOf(item))
      }
      return items.indexOf(picked as vscode.QuickPickItem)
    }
    case 'showWorkspaceFolderPick':
      return api.window.showWorkspaceFolderPick(
        arg<vscode.WorkspaceFolderPickOptions>(0)
      )
    case 'showInputBox': {
      const options = { ...(arg<vscode.InputBoxOptions>(0) ?? {}) }
      const validate = args[1] as GuestCallback | undefined
      if (validate != null) {
        options.validateInput = async (value: string) => {
          const result = await validate(value)
          return result as string | vscode.InputBoxValidationMessage | null
        }
      }
      return api.window.showInputBox(options)
    }
    case 'showOpenDialog':
      return api.window.showOpenDialog(arg<vscode.OpenDialogOptions>(0))
    case 'showSaveDialog':
      return api.window.showSaveDialog(arg<vscode.SaveDialogOptions>(0))
    case 'createOutputChannel': {
      const name = String(args[0])
      if (!state.outputChannels.has(name)) {
        state.outputChannels.set(
          name,
          api.window.createOutputChannel(name, args[1] as never)
        )
      }
      return null
    }
    case 'outputAppend':
      console.info(`[node-ext ${state.id}] ${String(args[1])}`)
      state.outputChannels
        .get(String(args[0]))
        ?.[args[2] === true ? 'appendLine' : 'append'](String(args[1]))
      return null
    case 'outputReplace':
      state.outputChannels.get(String(args[0]))?.replace(String(args[1]))
      return null
    case 'outputClear':
      state.outputChannels.get(String(args[0]))?.clear()
      return null
    case 'outputShow':
      state.outputChannels
        .get(String(args[0]))
        ?.show(args[1] as boolean | undefined)
      return null
    case 'outputDispose': {
      const name = String(args[0])
      state.outputChannels.get(name)?.dispose()
      state.outputChannels.delete(name)
      return null
    }
    case 'createStatusBarItem': {
      const [id, alignment, priority] = args as [
        string | undefined,
        vscode.StatusBarAlignment | undefined,
        number | undefined
      ]
      const item =
        id != null
          ? api.window.createStatusBarItem(id, alignment, priority)
          : api.window.createStatusBarItem(alignment, priority)
      return makeHandle(state, item)
    }
    case 'setStatusBarMessage': {
      const text = String(args[0])
      const timeout = args[1] as number | undefined
      if (text) {
        if (timeout != null) api.window.setStatusBarMessage(text, timeout)
        else api.window.setStatusBarMessage(text)
      }
      return null
    }
    case 'createTreeView':
    case 'registerTreeDataProvider': {
      const viewId = String(args[0])
      const provider =
        method === 'createTreeView'
          ? ((args[1] as { treeDataProvider?: unknown })?.treeDataProvider as Record<string, GuestCallback>)
          : (args[1] as Record<string, GuestCallback>)
      state.treeProviders.set(viewId, provider ?? {})
      ensureTreePlaceholder(state, viewId)
      return null
    }
    case 'disposeTreeView':
      return null
    case 'treeViewReveal':
      return null
    case 'createWebviewPanel': {
      const panel = api.window.createWebviewPanel(
        String(args[0]),
        String(args[1]),
        args[2] as vscode.ViewColumn | { viewColumn: vscode.ViewColumn },
        augmentWebviewOptions(state, args[3]) as vscode.WebviewPanelOptions &
          vscode.WebviewOptions
      )
      return makeHandle(state, panel)
    }
    case 'registerWebviewPanelSerializer':
      return null
    case 'registerCustomEditorProvider': {
      const viewType = String(args[0])
      state.customEditorProviders.set(
        viewType,
        args[1] as Record<string, GuestCallback>
      )
      ensureCustomEditorPlaceholder(state, viewType)
      return null
    }
    case 'unregisterCustomEditorProvider':
      return null
    case 'registerWebviewViewProvider': {
      const viewId = String(args[0])
      state.webviewViewProviders.set(
        viewId,
        args[1] as Record<string, GuestCallback>
      )
      ensureWebviewViewPlaceholder(state, viewId)
      return null
    }
    case 'registerFileDecorationProvider': {
      const provider = args[0] as Record<string, GuestCallback>
      const disposable = api.window.registerFileDecorationProvider({
        onDidChangeFileDecorations: undefined,
        provideFileDecoration: async (uri, token) => {
          const result = await provider.provideFileDecoration?.(uri, token)
          return result as vscode.FileDecoration | undefined
        }
      })
      state.disposables.push(disposable)
      return null
    }
    case 'registerUriHandler': {
      const handler = args[0] as Record<string, GuestCallback>
      const disposable = api.window.registerUriHandler({
        handleUri: async (uri) => {
          await handler.handleUri?.(uri)
        }
      })
      state.disposables.push(disposable)
      return null
    }
    case 'createTerminal': {
      const options = (args[0] ?? {}) as Record<string, unknown>
      const clientId =
        typeof args[1] === 'string' ? (args[1] as string) : undefined
      const cwd =
        options.cwd instanceof vscode.Uri
          ? options.cwd.fsPath
          : typeof options.cwd === 'string'
            ? options.cwd
            : undefined
      const env =
        options.env != null && typeof options.env === 'object'
          ? (options.env as Record<string, string | null>)
          : undefined
      // shellPath/shellArgsは自前シェルのため使わない。
      // shell integrationが使えるよう自前ptyで作る
      const pty = new ShellPseudoterminal({ cwd, env })
      const terminalOptions: vscode.ExtensionTerminalOptions = {
        name: typeof options.name === 'string' ? options.name : 'Terminal',
        pty,
        iconPath: options.iconPath as
          | vscode.ThemeIcon
          | { light: vscode.Uri; dark: vscode.Uri }
          | undefined,
        color: options.color as vscode.ThemeColor | undefined,
        location: options.location as
          | vscode.TerminalLocation
          | vscode.TerminalEditorLocationOptions
          | vscode.TerminalSplitLocationOptions
          | undefined,
        isTransient: options.isTransient as boolean | undefined
      }
      const terminal = api.window.createTerminal(terminalOptions)
      const entry = ensureTerminalEntry(
        terminal,
        pty,
        clientId,
        sanitizeCreationOptions(options)
      )
      if (clientId != null) state.clientHandles.set(clientId, terminal)
      // shell integration活性化の通知（作成直後に購読者へ）。
      // window.terminalsスナップショットも最新化する
      queueMicrotask(() => {
        for (const s of states.values()) {
          if (s.handle != null) pushState(s)
        }
        broadcastShellEvent(
          'window.onDidChangeTerminalShellIntegration',
          (s) => shellEventData(s, entry)
        )
      })
      return makeHandle(state, terminal)
    }
    case 'terminalExecuteCommand': {
      const terminal = state.handles.get(Number(args[0])) as
        | vscode.Terminal
        | undefined
      if (terminal == null) throw new Error('terminal handle not found')
      const entry = ensureTerminalEntry(terminal)
      if (entry.pty == null) {
        throw new Error('shell integration is not available for this terminal')
      }
      const clientId =
        typeof args[2] === 'string' ? (args[2] as string) : undefined
      const record = entry.pty.executeCommandLine(String(args[1]), clientId)
      const executionEntry = ensureExecutionEntry(entry, record)
      if (clientId != null) {
        state.clientHandles.set(clientId, executionEntry.object)
      }
      return makeHandle(state, executionEntry.object)
    }
    case 'terminalExecutionRead': {
      const object = state.handles.get(Number(args[0]))
      const entry =
        object != null && typeof object === 'object'
          ? executionEntries.get(object as object)
          : undefined
      if (entry == null) throw new Error('execution handle not found')
      const callback = args[1] as GuestCallback
      const record = entry.record
      // 保持済み出力を先に流し、以後はライブで届ける
      for (const data of [...record.output]) {
        void callback({ data }).catch(() => {})
      }
      if (record.ended) {
        void callback({ done: true, exitCode: record.exitCode }).catch(
          () => {}
        )
      } else {
        const sub = record.onOutput((data) => {
          void callback({ data }).catch(() => {})
        })
        record.onEnd((exitCode) => {
          sub.dispose()
          void callback({ done: true, exitCode }).catch(() => {})
        })
      }
      return null
    }
    case 'terminalExecutionWait': {
      const object = state.handles.get(Number(args[0]))
      const entry =
        object != null && typeof object === 'object'
          ? executionEntries.get(object as object)
          : undefined
      if (entry == null) throw new Error('execution handle not found')
      return new Promise<number | undefined>((resolve) => {
        entry.record.onEnd((code) => resolve(code))
      })
    }
    case 'registerTerminalLinkProvider': {
      const provider = args[0] as Record<string, GuestCallback>
      state.terminalLinkDisposable?.dispose()
      state.terminalLinkDisposable = api.window.registerTerminalLinkProvider({
        provideTerminalLinks: async (context, token) => {
          const result = await provider.provideTerminalLinks?.(
            { line: context.line, terminal: context.terminal },
            token
          )
          return result as vscode.TerminalLink[] | undefined
        },
        handleTerminalLink: async (link) => {
          await provider.handleTerminalLink?.(link)
        }
      })
      return null
    }
    case 'unregisterTerminalLinkProvider':
      state.terminalLinkDisposable?.dispose()
      state.terminalLinkDisposable = null
      return null
    case 'registerTerminalProfileProvider': {
      const id = String(args[0])
      const provider = args[1] as Record<string, GuestCallback>
      state.terminalProfileDisposables.get(id)?.dispose()
      const disposable = api.window.registerTerminalProfileProvider(id, {
        provideTerminalProfile: async (token) => {
          const result = (await provider.provideTerminalProfile?.(token)) as
            | { options?: Record<string, unknown> }
            | Record<string, unknown>
            | undefined
          const options = ((result as { options?: unknown })?.options ??
            result ??
            {}) as Record<string, unknown>
          const cwd =
            options.cwd instanceof vscode.Uri
              ? options.cwd.fsPath
              : typeof options.cwd === 'string'
                ? options.cwd
                : undefined
          const env =
            options.env != null && typeof options.env === 'object'
              ? (options.env as Record<string, string | null>)
              : undefined
          return {
            options: {
              name:
                typeof options.name === 'string' ? options.name : id,
              pty: new ShellPseudoterminal({ cwd, env }),
              iconPath: options.iconPath as vscode.ThemeIcon | undefined,
              color: options.color as vscode.ThemeColor | undefined
            }
          }
        }
      })
      state.terminalProfileDisposables.set(id, disposable)
      return null
    }
    case 'unregisterTerminalProfileProvider': {
      const id = String(args[0])
      state.terminalProfileDisposables.get(id)?.dispose()
      state.terminalProfileDisposables.delete(id)
      return null
    }
    case 'createInputBox':
      return makeHandle(state, api.window.createInputBox())
    case 'createQuickPick':
      return makeHandle(state, api.window.createQuickPick())
    case 'showTextDocument': {
      const editor = await api.window.showTextDocument(
        arg<vscode.Uri>(0),
        arg<vscode.TextDocumentShowOptions>(1)
      )
      pushState(state)
      return editor
    }
    case 'progressStart': {
      const options = args[0] as vscode.ProgressOptions
      const key = JSON.stringify(options)
      void api.window.withProgress(options, async () => {
        await new Promise<void>((resolve) => {
          state.progress.set(key, { resolve })
          // ゲストがprogressEndを送らない場合の保険
          setTimeout(resolve, 10 * 60 * 1000)
        })
      })
      return null
    }
    case 'progressReport':
      return null
    case 'progressEnd': {
      const key = JSON.stringify(args[0])
      state.progress.get(key)?.resolve()
      state.progress.delete(key)
      return null
    }
    case 'workspaceFs': {
      const op = String(args[0])
      const fs = api.workspace.fs
      switch (op) {
        case 'readFile':
          return fs.readFile(arg<vscode.Uri>(1))
        case 'writeFile':
          await fs.writeFile(arg<vscode.Uri>(1), arg<Uint8Array>(2))
          return null
        case 'stat':
          return fs.stat(arg<vscode.Uri>(1))
        case 'readDirectory':
          return fs.readDirectory(arg<vscode.Uri>(1))
        case 'createDirectory':
          await fs.createDirectory(arg<vscode.Uri>(1))
          return null
        case 'delete':
          await fs.delete(
            arg<vscode.Uri>(1),
            arg<{ recursive?: boolean; useTrash?: boolean }>(2)
          )
          return null
        case 'rename':
          await fs.rename(
            arg<vscode.Uri>(1),
            arg<vscode.Uri>(2),
            arg<{ overwrite?: boolean }>(3)
          )
          return null
        case 'copy':
          await fs.copy(
            arg<vscode.Uri>(1),
            arg<vscode.Uri>(2),
            arg<{ overwrite?: boolean }>(3)
          )
          return null
        default:
          throw new Error(`unknown workspace.fs operation: ${op}`)
      }
    }
    case 'openTextDocument': {
      const target = args[0]
      const doc =
        target instanceof vscode.Uri
          ? await api.workspace.openTextDocument(target)
          : await api.workspace.openTextDocument(
              target as { language?: string; content?: string }
            )
      pushState(state)
      return doc
    }
    case 'findFiles':
      return api.workspace.findFiles(
        arg<vscode.GlobPattern>(0),
        arg<vscode.GlobPattern>(1),
        arg<number>(2)
      )
    case 'saveAll':
      return api.workspace.saveAll(args[0] as boolean | undefined)
    case 'applyEdit':
      return api.workspace.applyEdit(arg<vscode.WorkspaceEdit>(0))
    case 'registerFileSystemProvider': {
      const scheme = String(args[0])
      state.fsProviders.set(scheme, args[1] as Record<string, GuestCallback>)
      ensureFsPlaceholder(
        state,
        scheme,
        args[2] as { isCaseSensitive?: boolean; isReadonly?: boolean }
      )
      return null
    }
    case 'unregisterFileSystemProvider':
      return null
    case 'registerTextDocumentContentProvider': {
      const scheme = String(args[0])
      const provider = args[1] as Record<string, GuestCallback>
      const disposable = api.workspace.registerTextDocumentContentProvider(
        scheme,
        {
          provideTextDocumentContent: async (uri, token) =>
            (await provider.provideTextDocumentContent?.(
              uri,
              token
            )) as string
        }
      )
      state.disposables.push(disposable)
      return null
    }
    case 'createFileSystemWatcher': {
      const pattern = args[0] as vscode.GlobPattern
      const callbacks = args[1] as Record<string, GuestCallback>
      const watcher = api.workspace.createFileSystemWatcher(
        pattern,
        args[2] as boolean,
        args[3] as boolean,
        args[4] as boolean
      )
      watcher.onDidCreate((uri) => void callbacks.onCreate?.(uri))
      watcher.onDidChange((uri) => void callbacks.onChange?.(uri))
      watcher.onDidDelete((uri) => void callbacks.onDelete?.(uri))
      state.disposables.push(watcher)
      return null
    }
    case 'registerProvider':
      registerLanguageProvider(
        state,
        String(args[0]),
        args[1] as vscode.DocumentSelector,
        args[2] as Record<string, GuestCallback>,
        (args[3] as unknown[]) ?? []
      )
      return null
    case 'unregisterProvider':
      return null
    case 'createDiagnosticCollection': {
      const name = String(args[0] ?? state.id)
      if (!state.diagnosticCollections.has(name)) {
        state.diagnosticCollections.set(
          name,
          api.languages.createDiagnosticCollection(name)
        )
      }
      return null
    }
    case 'diagnosticsSet': {
      const collection = state.diagnosticCollections.get(String(args[0]))
      if (collection != null) {
        if (Array.isArray(args[1])) {
          collection.set(
            args[1] as [vscode.Uri, vscode.Diagnostic[]][]
          )
        } else {
          collection.set(
            args[1] as vscode.Uri,
            args[2] as vscode.Diagnostic[] | undefined
          )
        }
      }
      return null
    }
    case 'diagnosticsDelete':
      state.diagnosticCollections.get(String(args[0]))?.delete(arg<vscode.Uri>(1))
      return null
    case 'diagnosticsClear':
      state.diagnosticCollections.get(String(args[0]))?.clear()
      return null
    case 'diagnosticsDispose': {
      const name = String(args[0])
      state.diagnosticCollections.get(name)?.dispose()
      state.diagnosticCollections.delete(name)
      return null
    }
    case 'getDiagnostics':
      return args[0] instanceof vscode.Uri
        ? api.languages.getDiagnostics(args[0])
        : api.languages.getDiagnostics()
    case 'setTextDocumentLanguage': {
      const uri = arg<vscode.Uri>(0)
      const doc = api.workspace.textDocuments.find(
        (d) => d.uri.toString() === uri.toString()
      )
      if (doc == null) throw new Error('document not open')
      return api.languages.setTextDocumentLanguage(doc, String(args[1]))
    }
    case 'languagesMatch': {
      const uri = arg<vscode.Uri>(1)
      const doc = api.workspace.textDocuments.find(
        (d) => d.uri.toString() === uri?.toString()
      )
      return doc == null
        ? 0
        : api.languages.match(arg<vscode.DocumentSelector>(0), doc)
    }
    case 'getLanguages':
      return api.languages.getLanguages()
    case 'updateConfiguration': {
      const section = String(args[0])
      await api.workspace
        .getConfiguration(section)
        .update(
          String(args[1]),
          args[2],
          args[3] as vscode.ConfigurationTarget | undefined
        )
      pushState(state)
      return null
    }
    case 'envOpenExternal':
      return api.env.openExternal(arg<vscode.Uri>(0))
    case 'envAsExternalUri':
      return api.env.asExternalUri(arg<vscode.Uri>(0))
    case 'clipboardReadText':
      return api.env.clipboard.readText()
    case 'clipboardWriteText':
      await api.env.clipboard.writeText(String(args[0]))
      return null
    case 'activateExtension': {
      const id = String(args[0])
      const target = states.get(id.toLowerCase())
      if (target != null) {
        await activateNodeExtension(target)
        return null
      }
      const ext = api.extensions.getExtension(id)
      if (ext == null) throw new Error(`extension not found: ${id}`)
      return ext.activate()
    }
    case 'mementoUpdate': {
      const kind = String(args[0]) as 'global' | 'workspace'
      const data = mementoData(state.id, kind)
      if (args[2] === undefined) delete data[String(args[1])]
      else data[String(args[1])] = args[2]
      localStorage.setItem(
        `code-static.nodeExt.${kind}.${state.id}`,
        JSON.stringify(data)
      )
      return null
    }
    case 'secretsGet':
      return localStorage.getItem(
        `code-static.nodeExt.secret.${state.id}.${String(args[0])}`
      ) ?? undefined
    case 'secretsStore':
      localStorage.setItem(
        `code-static.nodeExt.secret.${state.id}.${String(args[0])}`,
        String(args[1])
      )
      return null
    case 'secretsDelete':
      localStorage.removeItem(
        `code-static.nodeExt.secret.${state.id}.${String(args[0])}`
      )
      return null
    case 'documentSave': {
      const uri = vscode.Uri.parse(String(args[0]))
      const doc = api.workspace.textDocuments.find(
        (d) => d.uri.toString() === uri.toString()
      )
      return doc != null ? doc.save() : false
    }
    case 'editorEdit': {
      const uri = vscode.Uri.parse(String(args[0]))
      const editor = api.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === uri.toString()
      )
      if (editor == null) return false
      const edits = args[1] as {
        range: vscode.Range
        value: string
      }[]
      return editor.edit((builder) => {
        for (const edit of edits) builder.replace(edit.range, edit.value)
      })
    }
    case 'editorInsertSnippet': {
      const uri = vscode.Uri.parse(String(args[0]))
      const editor = api.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === uri.toString()
      )
      if (editor == null) return false
      return editor.insertSnippet(
        new vscode.SnippetString(String(args[1])),
        args[2] as vscode.Position | vscode.Range | undefined
      )
    }
    case 'editorRevealRange': {
      const uri = vscode.Uri.parse(String(args[0]))
      const editor = api.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === uri.toString()
      )
      editor?.revealRange(
        args[1] as vscode.Range,
        args[2] as vscode.TextEditorRevealType | undefined
      )
      return null
    }
    case 'handleCall': {
      const object = state.handles.get(Number(args[0])) as Record<
        string,
        unknown
      >
      if (object == null) throw new Error('handle not found')
      const prop = String(args[1])
      const callArgs = (args[2] as unknown[]) ?? []
      if (prop.startsWith('webview.')) {
        const webview = object.webview as Record<string, unknown>
        const fn = webview[prop.slice('webview.'.length)] as (
          ...a: unknown[]
        ) => unknown
        return fn.apply(webview, callArgs)
      }
      const fn = object[prop] as (...a: unknown[]) => unknown
      if (typeof fn !== 'function') {
        throw new Error(`handle method not found: ${prop}`)
      }
      return fn.apply(object, callArgs)
    }
    case 'handleSet': {
      const object = state.handles.get(Number(args[0])) as Record<
        string,
        unknown
      >
      if (object == null) return null
      const prop = String(args[1])
      if (prop.startsWith('__call:')) {
        const fn = object[prop.slice('__call:'.length)] as () => void
        fn?.call(object)
        return null
      }
      if (prop.startsWith('webview.')) {
        const webview = object.webview as Record<string, unknown>
        const key = prop.slice('webview.'.length)
        webview[key] =
          key === 'options' ? augmentWebviewOptions(state, args[2]) : args[2]
        return null
      }
      object[prop] = args[2]
      return null
    }
    case 'handleSubscribe': {
      const handleId = Number(args[0])
      const object = state.handles.get(handleId) as Record<string, unknown>
      if (object == null) throw new Error('handle not found')
      const prop = String(args[1])
      const callback = args[2] as GuestCallback
      const key = `${handleId}:${prop}`
      state.handleSubscriptions.get(key)?.dispose()
      const subscribe = (
        prop.startsWith('webview.')
          ? (object.webview as Record<string, unknown>)[
              prop.slice('webview.'.length)
            ]
          : object[prop]
      ) as
        | ((listener: (data: unknown) => void) => vscode.Disposable)
        | undefined
      if (typeof subscribe !== 'function') {
        throw new Error(`handle event not found: ${prop}`)
      }
      const disposable = subscribe((data) => {
        void callback(data).catch(() => {})
      })
      state.handleSubscriptions.set(key, disposable)
      return null
    }
    case 'handleUnsubscribe': {
      const key = `${Number(args[0])}:${String(args[1])}`
      state.handleSubscriptions.get(key)?.dispose()
      state.handleSubscriptions.delete(key)
      return null
    }
    case 'disposeHandle': {
      const handleId = Number(args[0])
      const object = state.handles.get(handleId) as
        | { dispose?: () => void }
        | undefined
      object?.dispose?.()
      state.handles.delete(handleId)
      if (object != null && typeof object === 'object') {
        state.handleIds.delete(object as object)
      }
      return null
    }
    default:
      throw new Error(
        `vscode API method not implemented in code-static Node extension host: ${method}`
      )
  }
}

function subscribeHostEvent(state: NodeExtensionState, eventName: string): void {
  if (state.subscribedEvents.has(eventName) || state.api == null) return
  state.subscribedEvents.add(eventName)
  const api = state.api
  const push = (data: unknown) => {
    pushState(state)
    pushEvent(state, eventName, data)
  }
  const disposables: vscode.Disposable[] = []
  switch (eventName) {
    case 'window.onDidChangeActiveTextEditor':
      disposables.push(api.window.onDidChangeActiveTextEditor(push))
      break
    case 'window.onDidChangeVisibleTextEditors':
      disposables.push(api.window.onDidChangeVisibleTextEditors(push))
      break
    case 'window.onDidChangeTextEditorSelection':
      disposables.push(api.window.onDidChangeTextEditorSelection(push))
      break
    case 'window.onDidChangeTextEditorVisibleRanges':
      disposables.push(api.window.onDidChangeTextEditorVisibleRanges(push))
      break
    case 'window.onDidChangeTextEditorOptions':
      disposables.push(api.window.onDidChangeTextEditorOptions(push))
      break
    case 'window.onDidChangeTextEditorViewColumn':
      disposables.push(api.window.onDidChangeTextEditorViewColumn(push))
      break
    case 'window.onDidChangeWindowState':
      disposables.push(api.window.onDidChangeWindowState(push))
      break
    case 'window.onDidOpenTerminal':
      disposables.push(api.window.onDidOpenTerminal(push))
      break
    case 'window.onDidCloseTerminal':
      disposables.push(api.window.onDidCloseTerminal(push))
      break
    case 'window.onDidChangeActiveTerminal':
      disposables.push(api.window.onDidChangeActiveTerminal(push))
      break
    case 'window.onDidChangeTerminalState':
      disposables.push(api.window.onDidChangeTerminalState(push))
      break
    case 'window.onDidChangeTerminalShellIntegration':
    case 'window.onDidStartTerminalShellExecution':
    case 'window.onDidEndTerminalShellExecution':
      // 自前シェル統合のbroadcastで届ける（broadcastShellEvent）。
      // 購読開始時点でterminalsスナップショットを最新化する
      pushState(state)
      break
    case 'window.onDidChangeActiveColorTheme':
      disposables.push(api.window.onDidChangeActiveColorTheme(push))
      break
    case 'workspace.onDidChangeConfiguration':
      disposables.push(
        api.workspace.onDidChangeConfiguration((event) => {
          const sections = configSectionsOf(state.manifest).filter(
            (section) => event.affectsConfiguration(section)
          )
          pushState(state)
          pushEvent(state, eventName, { __affectedSections: sections })
        })
      )
      break
    case 'workspace.onDidOpenTextDocument':
      disposables.push(api.workspace.onDidOpenTextDocument(push))
      break
    case 'workspace.onDidCloseTextDocument':
      disposables.push(api.workspace.onDidCloseTextDocument(push))
      break
    case 'workspace.onDidChangeTextDocument':
      disposables.push(
        api.workspace.onDidChangeTextDocument((event) =>
          push({
            document: event.document,
            contentChanges: event.contentChanges,
            reason: event.reason
          })
        )
      )
      break
    case 'workspace.onWillSaveTextDocument':
      disposables.push(
        api.workspace.onWillSaveTextDocument((event) =>
          push({ document: event.document, reason: event.reason })
        )
      )
      break
    case 'workspace.onDidSaveTextDocument':
      disposables.push(api.workspace.onDidSaveTextDocument(push))
      break
    case 'workspace.onDidCreateFiles':
      disposables.push(api.workspace.onDidCreateFiles(push))
      break
    case 'workspace.onDidDeleteFiles':
      disposables.push(api.workspace.onDidDeleteFiles(push))
      break
    case 'workspace.onDidRenameFiles':
      disposables.push(api.workspace.onDidRenameFiles(push))
      break
    case 'workspace.onDidChangeWorkspaceFolders':
      disposables.push(api.workspace.onDidChangeWorkspaceFolders(push))
      break
    case 'extensions.onDidChange':
      disposables.push(api.extensions.onDidChange(() => push(undefined)))
      break
    case 'languages.onDidChangeDiagnostics':
      disposables.push(api.languages.onDidChangeDiagnostics(push))
      break
    default:
      break
  }
  state.disposables.push(...disposables)
}

// --- プレースホルダ（有効化前からcontributesを機能させる） ---

const placeholderKeys = new Set<string>()

function ensureCommandPlaceholder(
  state: NodeExtensionState,
  command: string
): void {
  const key = `${state.id}:command:${command}`
  if (placeholderKeys.has(key)) return
  placeholderKeys.add(key)
  try {
    const disposable = vscode.commands.registerCommand(
      command,
      async (...args: unknown[]) => {
        await activateNodeExtension(state)
        const own = state.commands.get(command)
        if (own == null) {
          throw new Error(
            t('nodeExt.commandNotRegistered', { id: state.id, command })
          )
        }
        return own.callback(...args)
      }
    )
    state.disposables.push(disposable)
  } catch {
    // 既に登録済み（他拡張・内蔵）ならそのまま
    placeholderKeys.delete(key)
  }
}

function ensureTreePlaceholder(
  state: NodeExtensionState,
  viewId: string
): void {
  const key = `${state.id}:tree:${viewId}`
  if (placeholderKeys.has(key)) return
  placeholderKeys.add(key)
  const emitter = new vscode.EventEmitter<unknown>()
  const provider: vscode.TreeDataProvider<unknown> = {
    onDidChangeTreeData: emitter.event as vscode.Event<unknown>,
    getTreeItem: async (element: unknown) => {
      await activateNodeExtension(state)
      const guest = state.treeProviders.get(viewId)
      const rawElement =
        element != null && typeof element === 'object'
          ? state.treeElements.get(
              String((element as Record<string, unknown>).__elementId)
            ) ?? element
          : element
      const item = (await guest?.getTreeItem?.(
        rawElement
      )) as vscode.TreeItem
      return item
    },
    getChildren: async (element?: unknown) => {
      await activateNodeExtension(state)
      const guest = state.treeProviders.get(viewId)
      if (guest?.getChildren == null) return []
      const rawElement =
        element != null && typeof element === 'object'
          ? state.treeElements.get(
              String((element as Record<string, unknown>).__elementId)
            ) ?? element
          : element
      const children = (await guest.getChildren(rawElement)) as unknown[]
      return (children ?? []).map((child) => {
        if (child != null && typeof child === 'object') {
          const elementId = `${state.id}:${state.nextElementId++}`
          state.treeElements.set(elementId, child)
          return { __elementId: elementId }
        }
        return child
      })
    },
    getParent: async (element: unknown) => {
      const guest = state.treeProviders.get(viewId)
      if (guest?.getParent == null) return null
      const rawElement =
        element != null && typeof element === 'object'
          ? state.treeElements.get(
              String((element as Record<string, unknown>).__elementId)
            ) ?? element
          : element
      return guest.getParent(rawElement)
    }
  }
  try {
    const disposable = (state.api as typeof vscode).window.registerTreeDataProvider(
      viewId,
      provider
    )
    state.disposables.push(disposable, emitter)
    // ゲスト側 onDidChangeTreeData を中継する（有効化後に購読）
    void activateNodeExtension(state)
      .then(async () => {
        const guest = state.treeProviders.get(viewId)
        const onDidChange = guest?.onDidChangeTreeData as
          | GuestCallback
          | undefined
        if (typeof onDidChange === 'function') {
          await onDidChange((element: unknown) => {
            emitter.fire(element)
          })
        }
      })
      .catch(() => {})
  } catch {
    placeholderKeys.delete(key)
  }
}

// ゲスト側のprovider登録は非同期RPCのため、有効化完了直後は
// まだホストへ届いていない場合がある（Clineで実測: 有効化完了と
// ビュー復元が競合しprovider未登録扱いになった）。短時間待つ
async function waitForGuestProvider<T>(
  get: () => T | undefined,
  timeoutMs = 10_000
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = get()
    if (value != null) return value
    if (Date.now() >= deadline) return undefined
    await new Promise((r) => setTimeout(r, 50))
  }
}

function ensureCustomEditorPlaceholder(
  state: NodeExtensionState,
  viewType: string
): void {
  const key = `${state.id}:customEditor:${viewType}`
  if (placeholderKeys.has(key)) return
  placeholderKeys.add(key)
  const provider: vscode.CustomReadonlyEditorProvider = {
    openCustomDocument: async (uri) => {
      await activateNodeExtension(state)
      const guest = state.customEditorProviders.get(viewType)
      if (guest?.openCustomDocument != null) {
        const doc = (await guest.openCustomDocument(uri, {}, {})) as Record<
          string,
          unknown
        >
        return {
          uri,
          dispose: () => {
            const dispose = doc?.dispose as GuestCallback | undefined
            void dispose?.()
          },
          __guestDocument: doc
        } as vscode.CustomDocument
      }
      return { uri, dispose: () => {} }
    },
    resolveCustomEditor: async (document, webviewPanel, token) => {
      await activateNodeExtension(state)
      const guest = await waitForGuestProvider(() =>
        state.customEditorProviders.get(viewType)
      )
      if (guest?.resolveCustomEditor == null) {
        throw new Error(
          t('nodeExt.customEditorNotRegistered', { id: state.id, viewType })
        )
      }
      const panelHandle = makeHandle(state, webviewPanel)
      const guestDocument =
        (document as unknown as Record<string, unknown>).__guestDocument ??
        { uri: document.uri }
      // panelHandleは {__t:'handle'} マーカーのまま渡す。
      // deserializeValueで実オブジェクトへ戻すと、シリアライズ時に
      // ハンドル情報が落ちてゲスト側でwebview.html設定等が
      // ホストへ届かなくなる（webview空白の原因だった）
      await guest.resolveCustomEditor(guestDocument, panelHandle, token)
    }
  }
  try {
    const disposable = (state.api as typeof vscode).window.registerCustomEditorProvider(
      viewType,
      provider,
      { supportsMultipleEditorsPerDocument: true }
    )
    state.disposables.push(disposable)
  } catch {
    placeholderKeys.delete(key)
  }
}

function ensureWebviewViewPlaceholder(
  state: NodeExtensionState,
  viewId: string
): void {
  const key = `${state.id}:webviewView:${viewId}`
  if (placeholderKeys.has(key)) return
  placeholderKeys.add(key)
  try {
    const disposable = (state.api as typeof vscode).window.registerWebviewViewProvider(viewId, {
      resolveWebviewView: async (webviewView, context, token) => {
        await activateNodeExtension(state)
        const guest = await waitForGuestProvider(() =>
          state.webviewViewProviders.get(viewId)
        )
        if (guest?.resolveWebviewView == null) {
          console.warn(
            `Node拡張 ${state.id} がwebviewビュー ${viewId} のproviderを登録していません`
          )
          return
        }
        const viewHandle = makeHandle(state, webviewView)
        try {
          // viewHandleは {__t:'handle'} マーカーのまま渡す（同上）
          await guest.resolveWebviewView(viewHandle, context, token)
        } catch (e) {
          console.warn(
            `Node拡張 ${state.id} のwebviewビュー ${viewId} 解決に失敗:`,
            e
          )
          throw e
        }
      }
    })
    state.disposables.push(disposable)
  } catch {
    placeholderKeys.delete(key)
  }
}

function ensureFsPlaceholder(
  state: NodeExtensionState,
  scheme: string,
  options?: { isCaseSensitive?: boolean; isReadonly?: boolean }
): void {
  const key = `${state.id}:fs:${scheme}`
  if (placeholderKeys.has(key)) return
  placeholderKeys.add(key)
  const guest = () => state.fsProviders.get(scheme)
  const provider: vscode.FileSystemProvider = {
    onDidChangeFile: new vscode.EventEmitter<vscode.FileChangeEvent[]>()
      .event,
    watch: () => new vscode.Disposable(() => {}),
    stat: async (uri) => {
      await activateNodeExtension(state)
      return guest()?.stat?.(uri) as Promise<vscode.FileStat>
    },
    readDirectory: async (uri) => {
      await activateNodeExtension(state)
      return guest()?.readDirectory?.(uri) as Promise<
        [string, vscode.FileType][]
      >
    },
    createDirectory: async (uri) => {
      await activateNodeExtension(state)
      await guest()?.createDirectory?.(uri)
    },
    readFile: async (uri) => {
      await activateNodeExtension(state)
      return guest()?.readFile?.(uri) as Promise<Uint8Array>
    },
    writeFile: async (uri, content, writeOptions) => {
      await activateNodeExtension(state)
      await guest()?.writeFile?.(uri, content, writeOptions)
    },
    delete: async (uri, deleteOptions) => {
      await activateNodeExtension(state)
      await guest()?.delete?.(uri, deleteOptions)
    },
    rename: async (oldUri, newUri, renameOptions) => {
      await activateNodeExtension(state)
      await guest()?.rename?.(oldUri, newUri, renameOptions)
    }
  }
  try {
    const disposable = vscode.workspace.registerFileSystemProvider(
      scheme,
      provider,
      options
    )
    state.disposables.push(disposable)
  } catch {
    placeholderKeys.delete(key)
  }
}

function registerLanguageProvider(
  state: NodeExtensionState,
  kind: string,
  selector: vscode.DocumentSelector,
  provider: Record<string, GuestCallback>,
  rest: unknown[]
): void {
  const api = state.api as typeof vscode
  const call =
    (method: string) =>
    async (...args: unknown[]) => {
      const fn = provider[method]
      if (fn == null) return undefined
      return fn(...args)
    }
  let disposable: vscode.Disposable | null = null
  switch (kind) {
    case 'hover':
      disposable = api.languages.registerHoverProvider(selector, {
        provideHover: call('provideHover') as never
      })
      break
    case 'completion':
      disposable = api.languages.registerCompletionItemProvider(
        selector,
        {
          provideCompletionItems: call('provideCompletionItems') as never,
          resolveCompletionItem: call('resolveCompletionItem') as never
        },
        ...((rest[0] as string[] | undefined) ?? [])
      )
      break
    case 'definition':
      disposable = api.languages.registerDefinitionProvider(selector, {
        provideDefinition: call('provideDefinition') as never
      })
      break
    case 'declaration':
      disposable = api.languages.registerDeclarationProvider(selector, {
        provideDeclaration: call('provideDeclaration') as never
      })
      break
    case 'typeDefinition':
      disposable = api.languages.registerTypeDefinitionProvider(selector, {
        provideTypeDefinition: call('provideTypeDefinition') as never
      })
      break
    case 'implementation':
      disposable = api.languages.registerImplementationProvider(selector, {
        provideImplementation: call('provideImplementation') as never
      })
      break
    case 'references':
      disposable = api.languages.registerReferenceProvider(selector, {
        provideReferences: call('provideReferences') as never
      })
      break
    case 'documentSymbol':
      disposable = api.languages.registerDocumentSymbolProvider(selector, {
        provideDocumentSymbols: call('provideDocumentSymbols') as never
      })
      break
    case 'workspaceSymbol':
      disposable = api.languages.registerWorkspaceSymbolProvider({
        provideWorkspaceSymbols: call('provideWorkspaceSymbols') as never,
        resolveWorkspaceSymbol: call('resolveWorkspaceSymbol') as never
      })
      break
    case 'documentHighlight':
      disposable = api.languages.registerDocumentHighlightProvider(selector, {
        provideDocumentHighlights: call('provideDocumentHighlights') as never
      })
      break
    case 'rename':
      disposable = api.languages.registerRenameProvider(selector, {
        prepareRename: call('prepareRename') as never,
        provideRenameEdits: call('provideRenameEdits') as never
      })
      break
    case 'documentFormatting':
      disposable = api.languages.registerDocumentFormattingEditProvider(
        selector,
        { provideDocumentFormattingEdits: call('provideDocumentFormattingEdits') as never }
      )
      break
    case 'documentRangeFormatting':
      disposable = api.languages.registerDocumentRangeFormattingEditProvider(
        selector,
        {
          provideDocumentRangeFormattingEdits: call(
            'provideDocumentRangeFormattingEdits'
          ) as never
        }
      )
      break
    case 'onTypeFormatting':
      disposable = api.languages.registerOnTypeFormattingEditProvider(
        selector,
        {
          provideOnTypeFormattingEdits: call(
            'provideOnTypeFormattingEdits'
          ) as never
        },
        String(rest[0] ?? ''),
        ...((rest[1] as string[] | undefined) ?? [])
      )
      break
    case 'codeActions':
      disposable = api.languages.registerCodeActionsProvider(
        selector,
        {
          provideCodeActions: call('provideCodeActions') as never,
          resolveCodeAction: call('resolveCodeAction') as never
        },
        rest[0] as vscode.CodeActionProviderMetadata | undefined
      )
      break
    case 'codeLens':
      disposable = api.languages.registerCodeLensProvider(selector, {
        provideCodeLenses: call('provideCodeLenses') as never,
        resolveCodeLens: call('resolveCodeLens') as never
      })
      break
    case 'signatureHelp':
      disposable = api.languages.registerSignatureHelpProvider(
        selector,
        { provideSignatureHelp: call('provideSignatureHelp') as never },
        (rest[0] as vscode.SignatureHelpProviderMetadata | undefined) ?? {
          triggerCharacters: [],
          retriggerCharacters: []
        }
      )
      break
    case 'documentLink':
      disposable = api.languages.registerDocumentLinkProvider(selector, {
        provideDocumentLinks: call('provideDocumentLinks') as never,
        resolveDocumentLink: call('resolveDocumentLink') as never
      })
      break
    case 'color':
      disposable = api.languages.registerColorProvider(selector, {
        provideDocumentColors: call('provideDocumentColors') as never,
        provideColorPresentations: call('provideColorPresentations') as never
      })
      break
    case 'foldingRange':
      disposable = api.languages.registerFoldingRangeProvider(selector, {
        provideFoldingRanges: call('provideFoldingRanges') as never
      })
      break
    case 'selectionRange':
      disposable = api.languages.registerSelectionRangeProvider(selector, {
        provideSelectionRanges: call('provideSelectionRanges') as never
      })
      break
    case 'inlayHints':
      disposable = api.languages.registerInlayHintsProvider(selector, {
        provideInlayHints: call('provideInlayHints') as never,
        resolveInlayHint: call('resolveInlayHint') as never
      })
      break
    case 'inlineCompletion':
      disposable = api.languages.registerInlineCompletionItemProvider(
        selector,
        {
          provideInlineCompletionItems: call(
            'provideInlineCompletionItems'
          ) as never
        }
      )
      break
    case 'linkedEditingRange':
      disposable = api.languages.registerLinkedEditingRangeProvider(selector, {
        provideLinkedEditingRanges: call(
          'provideLinkedEditingRanges'
        ) as never
      })
      break
    default:
      throw new Error(
        `vscode.languages provider not implemented in code-static Node extension host: ${kind}`
      )
  }
  if (disposable != null) state.disposables.push(disposable)
}

// --- ファイル配置と有効化 ---

async function ensureExtensionFiles(state: NodeExtensionState): Promise<void> {
  const base = extensionPath(state.id)
  const marker = `${base}/.code-static-version`
  const version = `${state.manifest.version}:${state.stored.installedAt}`
  const existing = await zenfsPromises
    .readFile(marker, 'utf8')
    .catch(() => null)
  if (existing === version) return
  await deletePath(base).catch(() => {})
  for (const file of state.stored.files) {
    await writeBytes(`${base}/${file.path}`, new Uint8Array(file.data))
  }
  await writeBytes(marker, new TextEncoder().encode(version))
  await zenfsPromises
    .mkdir(`${STORAGE_DIR}/${state.id}`, { recursive: true })
    .catch(() => {})
}

export async function activateNodeExtension(
  state: NodeExtensionState
): Promise<void> {
  if (state.active) return
  if (state.activating != null) return state.activating
  if (!state.enabled) {
    throw new Error(t('nodeExt.disabled', { id: state.id }))
  }
  state.activating = (async () => {
    await resolveExtensionApi(state)
    await ensureExtensionFiles(state)
    const manager = await getAvfsManager()
    const bridge = new NodeHostBridge(0, {
      post: () => {},
      write: (text) => state.log?.append(text),
      writeErr: (text) => state.log?.append(text),
      runNestedNode: (options) => runNestedNodeForExtension(options)
    })
    const mainPath = mainEntryPath(state)
    const bootstrapCode = `
const vscode = require('vscode');
(async () => {
  await vscode.__init();
  const context = vscode.__createContext();
  const ext = require(${JSON.stringify(mainPath)});
  vscode.__setDeactivate(ext.deactivate);
  const exportsValue = await ext.activate(context);
  vscode.__activated(exportsValue);
})().catch((e) => {
  console.error(e);
  try { vscode.__activationFailed(e); } catch {}
});
`
    let resolveActivated: () => void = () => {}
    let rejectActivated: (e: Error) => void = () => {}
    const activated = new Promise<void>((resolve, reject) => {
      resolveActivated = resolve
      rejectActivated = reject
    })
    const timeout = setTimeout(() => {
      rejectActivated(
        new Error(t('nodeExt.activationTimeout', { id: state.id }))
      )
    }, 180_000)
    const handle = await manager.spawn({
      runtime: 'node',
      code: bootstrapCode,
      filename: `${extensionPath(state.id)}/[node-extension-host]`,
      cwd: '/home/user/workspace',
      env: {
        HOME: '/home/user',
        PATH: '/usr/local/bin:/usr/bin:/bin',
        VSCODE_PID: '1',
        VSCODE_CWD: '/home/user/workspace'
      },
      stdinPipe: false,
      options: {
        vscodeExtension: {
          id: state.id,
          extensionPath: extensionPath(state.id),
          mainPath,
          manifest: state.manifest
        }
      },
      onStdout: (data: string | Uint8Array) => {
        state.log?.append(
          typeof data === 'string' ? data : new TextDecoder().decode(data)
        )
      },
      onStderr: (data: string | Uint8Array) => {
        state.log?.append(
          typeof data === 'string' ? data : new TextDecoder().decode(data)
        )
      },
      onWorkerMessage: (message: unknown, reply: (msg: unknown) => void) => {
        const msg = message as {
          type?: string
          seq?: number
          method?: string
          args?: unknown[]
          ok?: boolean
          result?: unknown
          error?: string
          code?: string
        }
        if (msg.type === 'node-vscode-request') {
          void dispatch(state, String(msg.method), msg.args ?? [])
            .then((result) => {
              if (msg.method === 'activated') resolveActivated()
              if (msg.method === 'activationFailed') {
                rejectActivated(
                  new Error(state.activationError ?? 'activation failed')
                )
              }
              if (msg.seq != null && msg.seq !== 0) {
                reply({
                  type: 'node-vscode-response',
                  seq: msg.seq,
                  ok: true,
                  result: serializeValue(state, result)
                })
              }
            })
            .catch((e: unknown) => {
              if (msg.method === 'activationFailed') {
                rejectActivated(
                  e instanceof Error ? e : new Error(String(e))
                )
              }
              if (msg.seq != null && msg.seq !== 0) {
                reply({
                  type: 'node-vscode-response',
                  seq: msg.seq,
                  ok: false,
                  error: e instanceof Error ? e.message : String(e),
                  code: (e as { code?: string })?.code
                })
              }
            })
          return
        }
        if (msg.type === 'node-vscode-invoke-result') {
          const entry = state.invokePending.get(Number(msg.seq))
          if (entry != null) {
            state.invokePending.delete(Number(msg.seq))
            if (msg.ok) {
              entry.resolve(deserializeValue(state, msg.result))
            } else {
              const err = new Error(msg.error ?? 'guest callback failed')
              if (msg.code != null) {
                ;(err as { code?: string }).code = msg.code
              }
              entry.reject(err)
            }
          }
          return
        }
        if (
          typeof msg.type === 'string' &&
          (msg.type.startsWith('node-host-') ||
            msg.type.startsWith('node-http-'))
        ) {
          bridge.handle(
            msg as never,
            reply as never
          )
        }
      },
      onExit: (code: number) => {
        bridge.disposeFor?.(handle.pid)
        const wasActive = state.active
        state.active = false
        state.handle = null
        state.activating = null
        if (!wasActive) {
          rejectActivated(
            new Error(
              t('nodeExt.hostExited', { id: state.id, code: String(code) })
            )
          )
        }
      }
    } as never)
    state.handle = handle as unknown as NodeExtensionState['handle']
    try {
      await activated
    } catch (e) {
      clearTimeout(timeout)
      handle.kill()
      state.handle = null
      state.activating = null
      throw e
    }
    clearTimeout(timeout)
    state.active = true
  })()
  try {
    await state.activating
  } finally {
    if (!state.active) state.activating = null
  }
}

export async function deactivateNodeExtension(
  state: NodeExtensionState
): Promise<void> {
  if (state.handle != null) {
    state.handle.postMessage({
      type: 'node-vscode-event',
      event: '__deactivate',
      data: null
    })
    await new Promise((resolve) => setTimeout(resolve, 500))
    state.handle.kill()
    state.handle = null
  }
  state.active = false
  state.activating = null
  for (const { disposable } of state.commands.values()) disposable.dispose()
  state.commands.clear()
}

// --- 登録（workbench初期化前） ---

function createState(stored: StoredExtension): NodeExtensionState {
  const manifest = stored.manifest as Manifest
  const id = `${manifest.publisher}.${manifest.name}`
  return {
    id,
    manifest,
    stored,
    result: null,
    api: null,
    enabled: true,
    activating: null,
    active: false,
    handle: null,
    disposables: [],
    invokeSeq: 0,
    invokePending: new Map(),
    handles: new Map(),
    handleIds: new Map(),
    clientHandles: new Map(),
    nextHandleId: 1,
    handleSubscriptions: new Map(),
    commands: new Map(),
    outputChannels: new Map(),
    diagnosticCollections: new Map(),
    treeProviders: new Map(),
    treeElements: new Map(),
    nextElementId: 1,
    customEditorProviders: new Map(),
    webviewViewProviders: new Map(),
    fsProviders: new Map(),
    providers: new Map(),
    progress: new Map(),
    subscribedEvents: new Set(),
    terminalLinkDisposable: null,
    terminalProfileDisposables: new Map(),
    log: null,
    activationError: null
  }
}

async function resolveExtensionApi(
  state: NodeExtensionState
): Promise<typeof vscode> {
  if (state.api != null) return state.api
  if (state.result == null) registerNodeExtension(state)
  // インストール直後（workbench初期化後の登録）はgetApiが
  // 「存在しない」と言うため、その場合は既定APIで代替する。
  // リロード後は初期化前登録になるため当該拡張のAPIが取れる
  state.api = await (
    state.result as RegisterLocalProcessExtensionResult
  )
    .getApi()
    .catch((e) => { console.warn(`Node拡張API取得失敗 (${state.id}):`, e); return vscode })
  return state.api
}

function registerNodeExtension(state: NodeExtensionState): void {
  if (state.result != null) return
  // extensionKindをuiに寄せないと、mainのみの拡張はworkspace種別と
  // 判定されWeb環境では無効化される。activationEventsは外し、
  // 有効化はこのホストが担う（contributesの静的宣言は標準経路）
  const manifest = { ...state.manifest } as Record<string, unknown>
  delete manifest.activationEvents
  state.result = registerExtension(
    manifest as never,
    ExtensionHostKind.LocalProcess,
    { system: true, path: extensionPath(state.id) }
  )
  // manifest内のアイコン画像は extension-file:// スキームで参照され、
  // そのままだとCORSで弾かれて表示されない。vsix-files配信URLを
  // ファイルURLとして登録し、同一オリジンから読めるようにする。
  // 対象はmanifestに現れる画像パス文字列のみ（保存済みファイルに
  // 実在するものだけ）
  const storedPaths = new Set(state.stored.files.map((f) => f.path))
  const iconPaths = new Set<string>()
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      const rel = value.replace(/^\.\//, '')
      if (
        /\.(png|svg|jpe?g|gif|webp|ico)$/i.test(rel) &&
        storedPaths.has(rel)
      ) {
        iconPaths.add(rel)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry)
      return
    }
    if (value != null && typeof value === 'object') {
      for (const entry of Object.values(value)) collect(entry)
    }
  }
  collect(manifest)
  for (const rel of iconPaths) {
    try {
      const disposable = state.result.registerFileUrl(
        rel,
        `${vsixFilesBaseUrl(state)}/${rel
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`
      )
      state.disposables.push(disposable)
    } catch {
      // アイコン登録失敗は表示上の問題に留める
    }
  }
}

/**
 * 起動時（workbench初期化前）: 保存済みNode拡張のmanifestを登録する。
 * 有効化は activateNodeExtensions（初期化後）が担う。
 */
export async function loadNodeExtensions(): Promise<void> {
  setNodeExtensionUninstallHook(async (id) => {
    const state = states.get(id.toLowerCase())
    if (state != null) {
      await deactivateNodeExtension(state).catch(() => {})
      for (const disposable of state.disposables.splice(0)) {
        try { disposable.dispose() } catch { /* ignore */ }
      }
      for (const key of [...placeholderKeys]) {
        if (key.startsWith(`${state.id}:`)) placeholderKeys.delete(key)
      }
      states.delete(id.toLowerCase())
    }
    // 状態が無くても展開ファイル等の残骸は消す（再アンインストールで
    // 残骸が消えるようにする）
    await deletePath(extensionPath(id)).catch(() => {})
    await deletePath(`${STORAGE_DIR}/${id.toLowerCase()}`).catch(() => {})
    await deletePath(`${STORAGE_DIR}/${id}`).catch(() => {})
    // Memento／secrets（localStorage裏付け）も消す
    try {
      for (const key of Object.keys(localStorage)) {
        if (isNodeExtensionStorageKey(key, id)) {
          localStorage.removeItem(key)
        }
      }
    } catch { /* ignore */ }
  })
  setNodeExtensionHook(async (stored) => {
    const state = createState(stored)
    states.set(state.id.toLowerCase(), state)
    registerNodeExtension(state)
    await ensureExtensionFiles(state)
    // インストール直後も使えるよう、初期化後ならプレースホルダを張る
    if (state.result != null) {
      await resolveExtensionApi(state)
      state.log ??= (state.api as unknown as typeof vscode).window.createOutputChannel(
        t('nodeExt.logChannel', { id: state.id })
      )
      installPlaceholders(state)
    }
  })
  const all = await listStoredExtensions().catch(() => [])
  for (const stored of all) {
    if (stored.kind !== 'node' && extensionKindOf(stored.manifest) !== 'node') {
      continue
    }
    const state = createState(stored)
    states.set(state.id.toLowerCase(), state)
    try {
      registerNodeExtension(state)
    } catch (e) {
      console.warn(`Node拡張の登録に失敗 (${state.id}):`, e)
    }
  }
}

function installPlaceholders(state: NodeExtensionState): void {
  const contributes = state.manifest.contributes ?? {}
  const commands = (contributes.commands as { command: string }[]) ?? []
  for (const entry of commands) {
    if (entry?.command) ensureCommandPlaceholder(state, entry.command)
  }
  const customEditors =
    (contributes.customEditors as { viewType: string }[]) ?? []
  for (const entry of customEditors) {
    if (entry?.viewType) ensureCustomEditorPlaceholder(state, entry.viewType)
  }
  const views = (contributes.views ?? {}) as Record<
    string,
    { id: string; type?: string }[]
  >
  for (const list of Object.values(views)) {
    for (const view of list ?? []) {
      if (!view?.id) continue
      if (view.type === 'webview') ensureWebviewViewPlaceholder(state, view.id)
      else ensureTreePlaceholder(state, view.id)
    }
  }
  for (const event of state.manifest.activationEvents ?? []) {
    if (event.startsWith('onFileSystem:')) {
      ensureFsPlaceholder(state, event.slice('onFileSystem:'.length))
    }
  }
}

function shouldActivateOnStartup(state: NodeExtensionState): boolean {
  const events = state.manifest.activationEvents ?? []
  return events.some(
    (event) =>
      event === '*' ||
      event === 'onStartupFinished' ||
      event === 'onUri' ||
      event.startsWith('onView:') ||
      event.startsWith('onCustomEditor:')
  )
}

/** workbench初期化後: プレースホルダ設置と起動時有効化。 */
export async function activateNodeExtensions(): Promise<void> {
  for (const state of states.values()) {
    if (state.result == null) continue
    // workbenchの有効化判定はmainのみの拡張をextensionKind理由で
    // 無効とするため使わない。有効/無効は自前管理（アンインストールで除去）
    state.enabled = true
    await resolveExtensionApi(state)
    state.log = (state.api as typeof vscode).window.createOutputChannel(
      t('nodeExt.logChannel', { id: state.id })
    )
    installPlaceholders(state)
    // onLanguage / workspaceContains の遅延有効化
    const events = state.manifest.activationEvents ?? []
    const languages = events
      .filter((e) => e.startsWith('onLanguage:'))
      .map((e) => e.slice('onLanguage:'.length))
    if (languages.length > 0) {
      const check = (doc: vscode.TextDocument) => {
        if (languages.includes(doc.languageId)) {
          void activateNodeExtension(state).catch((e) =>
            console.warn(`Node拡張の有効化に失敗 (${state.id}):`, e)
          )
        }
      }
      (state.api as typeof vscode).workspace.textDocuments.forEach(check)
      state.disposables.push(
        (state.api as typeof vscode).workspace.onDidOpenTextDocument(check)
      )
    }
    const contains = events
      .filter((e) => e.startsWith('workspaceContains:'))
      .map((e) => e.slice('workspaceContains:'.length))
    if (contains.length > 0) {
      void (async () => {
        for (const pattern of contains) {
          const found = await state.api?.workspace.findFiles(pattern, null, 1)
          if (found != null && found.length > 0) {
            await activateNodeExtension(state)
            break
          }
        }
      })().catch(() => {})
    }
    if (shouldActivateOnStartup(state)) {
      void activateNodeExtension(state).catch((e) => {
        console.warn(`Node拡張の有効化に失敗 (${state.id}):`, e)
        void state.api?.window.showErrorMessage(
          t('nodeExt.activationFailed', {
            id: state.id,
            detail: e instanceof Error ? e.message : String(e)
          })
        )
      })
    }
  }
  installGalleryHook()
}

/** 検証用: Node拡張の状態一覧。 */
export function nodeExtensionStates(): {
  id: string
  active: boolean
  enabled: boolean
  error: string | null
}[] {
  return [...states.values()].map((state) => ({
    id: state.id,
    active: state.active,
    enabled: state.enabled,
    error: state.activationError
  }))
}

/** 検証用: ID指定で有効化する。 */
export async function activateNodeExtensionById(id: string): Promise<void> {
  const state = states.get(id.toLowerCase())
  if (state == null) throw new Error(`Node extension not found: ${id}`)
  if (state.api == null) {
    await resolveExtensionApi(state)
    state.log ??= (state.api as unknown as typeof vscode).window.createOutputChannel(
      t('nodeExt.logChannel', { id: state.id })
    )
    installPlaceholders(state)
  }
  await activateNodeExtension(state)
}

// --- ギャラリー（Open VSX）経由のNode拡張 ---

/**
 * ギャラリーインストールを監視し、Node拡張（mainのみ）なら
 * 信頼確認のうえVSIXを取得して自前Nodeホストへ移す。
 * 標準登録（extensions.json）の方は二重登録を避けるため外す。
 */
function installGalleryHook(): void {
  if (galleryHookInstalled) return
  galleryHookInstalled = true
  void (async () => {
    try {
      const { getService, IWorkbenchExtensionManagementService } =
        await import('@codingame/monaco-vscode-api/services')
      const management = (await getService(
        IWorkbenchExtensionManagementService
      )) as unknown as {
        onDidInstallExtensions?: (
          listener: (
            results: {
              identifier: { id: string }
              operation: number
              local?: {
                manifest: Manifest
                location: vscode.Uri
              }
              error?: Error
            }[]
          ) => void
        ) => vscode.Disposable
        uninstall?: (extension: unknown) => Promise<void>
        onDidUninstallExtension?: (
          listener: (e: {
            identifier: { id: string }
            error?: unknown
          }) => void
        ) => vscode.Disposable
      }
      // 標準UIのアンインストールを自前管理分へも反映する。これが無いと
      // 保存済みVSIX・展開ファイルが残り、リロード時に復活する
      management.onDidUninstallExtension?.((e) => {
        void (async () => {
          const knownIds = new Set(states.keys())
          for (const stored of await listStoredExtensions().catch(() => [])) {
            if (
              stored.kind === 'node' ||
              extensionKindOf(stored.manifest) === 'node'
            ) {
              knownIds.add(stored.id)
            }
          }
          if (
            shouldCleanupOnStandardUninstall({
              id: e.identifier.id,
              error: e.error,
              suppressedIds: internalStandardUninstallIds,
              knownIds
            })
          ) {
            await uninstallVsixById(e.identifier.id).catch((error) =>
              console.warn(
                `Node拡張のアンインストール後始末に失敗 (${e.identifier.id}):`,
                error
              )
            )
          }
        })()
      })
      // extensionPack同梱分も含め1件ずつ直列に変換する。信頼確認
      // ダイアログの同時表示を避け、1件の失敗・拒否で他の同梱拡張
      // まで巻き添えにしない（各拡張は独立に判定する）
      let queue: Promise<void> = Promise.resolve()
      management.onDidInstallExtensions?.((results) => {
        for (const result of results) {
          if (result.error != null || result.local == null) continue
          const manifest = result.local.manifest
          if (extensionKindOf(manifest as never) !== 'node') continue
          const local = result.local
          queue = queue.then(() =>
            convertGalleryNodeExtension(management, local).catch((e) =>
              console.warn('ギャラリーNode拡張の変換に失敗:', e)
            )
          )
        }
      })
    } catch (e) {
      console.warn('ギャラリー監視の設置に失敗:', e)
    }
  })()
}

/**
 * Open VSXメタデータからVSIX取得先を解決する。universal版を優先し、
 * プラットフォーム別しか無い場合はlinux-x64版を選ぶ（理由は
 * gallery-vsix-core.js）。取得先が無ければnull。
 */
async function resolveGalleryVsix(
  manifest: Manifest
): Promise<{ platform: string; url: string } | null> {
  for (const platform of GALLERY_TARGET_PLATFORMS) {
    const metadataUrl = galleryMetadataUrl(
      manifest.publisher,
      manifest.name,
      manifest.version,
      platform
    )
    const response = await fetch(metadataUrl).catch(() => null)
    if (response == null || !response.ok) continue
    const metadata = await response.json().catch(() => null)
    const url = galleryDownloadUrl(metadata, platform)
    if (url != null) return { platform, url }
  }
  return null
}

/** HEADでVSIXサイズを調べる。不明ならnull（取得時上限に委ねる）。 */
async function galleryVsixSize(url: string): Promise<number | null> {
  const response = await fetch(url, { method: 'HEAD' }).catch(() => null)
  if (response == null || !response.ok) return null
  const length = Number(response.headers.get('content-length'))
  return Number.isFinite(length) && length > 0 ? length : null
}

/**
 * 内部都合で標準登録だけ外す。利用者のアンインストールと誤判定して
 * 自前管理分まで消さないよう、イベント処理が終わるまで抑制する。
 * gallery記録バックアップも消す（残ると起動時復旧で標準登録が復活する）。
 */
async function uninstallStandardRegistration(
  management: { uninstall?: (extension: unknown) => Promise<void> },
  local: { manifest: Manifest; location: vscode.Uri },
  id: string
): Promise<void> {
  internalStandardUninstallIds.add(id.toLowerCase())
  try {
    await management.uninstall?.(local).catch((e) =>
      console.warn(`標準登録の解除に失敗 (${id}):`, e)
    )
    await deleteExtensionBackup(id).catch(() => {})
  } finally {
    setTimeout(
      () => internalStandardUninstallIds.delete(id.toLowerCase()),
      30000
    )
  }
}

async function convertGalleryNodeExtension(
  management: { uninstall?: (extension: unknown) => Promise<void> },
  local: { manifest: Manifest; location: vscode.Uri }
): Promise<void> {
  const manifest = local.manifest
  const id = `${manifest.publisher}.${manifest.name}`
  if (states.has(id.toLowerCase())) {
    // 既にNodeホスト側にある。標準登録が残っていると二重に生き続ける
    // ため外す（バックアップ復旧等で標準登録が復活した場合の後始末）
    await uninstallStandardRegistration(management, local, id)
    return
  }
  const displayName =
    typeof manifest.displayName === 'string' ? manifest.displayName : id
  try {
    const resolved = await resolveGalleryVsix(manifest)
    if (resolved == null) {
      throw new Error(
        t('nodeExt.galleryVsixNotFound', { id, version: manifest.version })
      )
    }
    // 巨大VSIXはダウンロード前に止める（432MB級を黙って落とさない）
    const size = await galleryVsixSize(resolved.url)
    if (galleryVsixTooLarge(size, MAX_VSIX_BYTES)) {
      throw new Error(
        t('nodeExt.galleryVsixTooLarge', {
          displayName,
          id,
          sizeMb: Math.round((size as number) / 1024 / 1024),
          maxMb: MAX_VSIX_BYTES / 1024 / 1024
        })
      )
    }
    const confirmKey =
      resolved.platform === 'universal'
        ? 'nodeExt.galleryConfirm'
        : 'nodeExt.galleryConfirmPlatform'
    const choice = await vscode.window.showWarningMessage(
      t(confirmKey, {
        displayName,
        id,
        version: manifest.version,
        platform: resolved.platform
      }),
      { modal: true },
      t('vsix.install')
    )
    if (choice !== t('vsix.install')) {
      // 実行しない: 標準登録も外す（有効化できないまま残さない）
      await uninstallStandardRegistration(management, local, id)
      return
    }
    const bytes = await fetchBytesCapped(resolved.url, MAX_VSIX_BYTES, 'VSIX')
    await installVsixFromGallery(vscode, bytes, 'Open VSX')
  } catch (e) {
    // 変換できない拡張は標準登録のまま残さない（有効化できないため）。
    // 外すのは当該拡張のみで、同梱拡張（extensionPack）は独立に判定する
    console.warn('ギャラリーNode拡張の変換に失敗:', e)
    await uninstallStandardRegistration(management, local, id)
    void vscode.window.showErrorMessage(
      t('nodeExt.galleryConvertFailed', {
        displayName,
        id,
        detail: e instanceof Error ? e.message : String(e)
      })
    )
    return
  }
  // 標準登録を外して二重登録を避ける（実体はNodeホスト側に移った）
  await uninstallStandardRegistration(management, local, id)
  // 通知の応答待ちで変換キューを止めない（同梱拡張の変換が続くため）
  void vscode.window
    .showInformationMessage(
      t('nodeExt.galleryInstalled', { displayName, id }),
      t('common.reloadNow')
    )
    .then((action) => {
      if (action === t('common.reloadNow')) window.location.reload()
    })
}

/** 登録済みNode拡張ID（remote.extensionKind既定値の投入用）。 */
export function nodeExtensionIds(): string[] {
  return [...states.values()].map((state) => state.id)
}
