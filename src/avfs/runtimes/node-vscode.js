// Node拡張（mainのみのVSCode拡張）向け vscode API シム（ゲスト側）。
//
// 自前Node実行環境の builtin 'vscode' として登録され、API呼び出しを
// RPC（node-vscode-request / response / event / invoke）でメイン
// スレッドのホスト（src/core/node-extensions.ts）へ中継する。
// ホスト側は registerExtension で登録した当該拡張の実 vscode API を
// 使って処理するため、contributes（commands / menus / views /
// customEditors / configuration 等）の静的宣言はVSCode標準経路で
// 処理され、ここでは実行時APIだけを中継する。
//
// 同期API（workspaceFolders / getConfiguration().get /
// activeTextEditor / extensions.getExtension / Memento.get 等）は
// 有効化前の bootstrap 取得と変更イベントでゲスト側キャッシュを
// 維持して賄う。未実装APIは黙って壊れず、未実装であることが
// 分かるエラーを投げる。

function notImplemented(name) {
  const err = new Error(
    `vscode.${name} is not implemented in the code-static Node extension host`
  )
  err.code = 'ERR_NOT_IMPLEMENTED'
  return err
}

/** 未実装名前空間。アクセスした時点で分かるエラーにする。 */
function unimplementedNamespace(name) {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined
        return () => {
          throw notImplemented(`${name}.${String(prop)}`)
        }
      }
    }
  )
}

export class Disposable {
  #call
  constructor(call) {
    this.#call = call
  }
  dispose() {
    const call = this.#call
    this.#call = undefined
    try {
      call?.()
    } catch {
      // 後始末の失敗は握り潰す（VSCode本体も同様）
    }
  }
  static from(...disposables) {
    return new Disposable(() => {
      for (const d of disposables) d?.dispose?.()
    })
  }
}

export class EventEmitter {
  #listeners = new Set()
  event = (listener, thisArgs, disposables) => {
    const entry = { listener, thisArgs }
    this.#listeners.add(entry)
    const disposable = new Disposable(() => this.#listeners.delete(entry))
    disposables?.push(disposable)
    return disposable
  }
  fire(data) {
    for (const { listener, thisArgs } of [...this.#listeners]) {
      try {
        listener.call(thisArgs, data)
      } catch (e) {
        console.error(e)
      }
    }
  }
  dispose() {
    this.#listeners.clear()
  }
}

export class Uri {
  constructor(scheme, authority, path, query, fragment) {
    this.scheme = scheme
    this.authority = authority ?? ''
    this.path = path ?? ''
    this.query = query ?? ''
    this.fragment = fragment ?? ''
  }
  get fsPath() {
    if (this.scheme !== 'file') return this.path
    let p = decodeURIComponent(this.path)
    if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1)
    return p
  }
  with(change) {
    return new Uri(
      change.scheme ?? this.scheme,
      change.authority ?? this.authority,
      change.path ?? this.path,
      change.query ?? this.query,
      change.fragment ?? this.fragment
    )
  }
  toString(skipEncoding = false) {
    const enc = skipEncoding ? (s) => s : encodeURI
    let result = `${this.scheme}:`
    if (this.authority || this.scheme === 'file') {
      result += `//${this.authority}`
    }
    result += enc(this.path)
    if (this.query) result += `?${enc(this.query)}`
    if (this.fragment) result += `#${enc(this.fragment)}`
    return result
  }
  toJSON() {
    return {
      $mid: 1,
      scheme: this.scheme,
      authority: this.authority,
      path: this.path,
      query: this.query,
      fragment: this.fragment
    }
  }
  static file(path) {
    let p = String(path).replace(/\\/g, '/')
    if (!p.startsWith('/')) p = `/${p}`
    return new Uri('file', '', p, '', '')
  }
  static parse(value, _strict) {
    const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?$/.exec(
      String(value)
    )
    if (m == null) throw new Error(`[UriError]: Scheme is missing: ${value}`)
    return new Uri(
      m[1].toLowerCase(),
      m[3] ? decodeURIComponent(m[3]) : '',
      m[4] ? decodeURIComponent(m[4]) : '',
      m[6] ? decodeURIComponent(m[6]) : '',
      m[8] ? decodeURIComponent(m[8]) : ''
    )
  }
  static from(components) {
    return new Uri(
      components.scheme,
      components.authority ?? '',
      components.path ?? '',
      components.query ?? '',
      components.fragment ?? ''
    )
  }
  static joinPath(base, ...pathSegments) {
    const segments = [base.path, ...pathSegments.map(String)]
    const joined = segments
      .join('/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/\.\//g, '/')
    // .. の解決
    const parts = []
    for (const part of joined.split('/')) {
      if (part === '..') parts.pop()
      else if (part !== '.') parts.push(part)
    }
    let path = parts.join('/')
    if (!path.startsWith('/')) path = `/${path}`
    return base.with({ path })
  }
}

export class Position {
  constructor(line, character) {
    this.line = line
    this.character = character
  }
  isEqual(other) {
    return this.line === other.line && this.character === other.character
  }
  isBefore(other) {
    return (
      this.line < other.line ||
      (this.line === other.line && this.character < other.character)
    )
  }
  isBeforeOrEqual(other) {
    return this.isBefore(other) || this.isEqual(other)
  }
  isAfter(other) {
    return !this.isBeforeOrEqual(other)
  }
  isAfterOrEqual(other) {
    return !this.isBefore(other)
  }
  compareTo(other) {
    if (this.isBefore(other)) return -1
    if (this.isAfter(other)) return 1
    return 0
  }
  translate(lineDelta = 0, characterDelta = 0) {
    if (typeof lineDelta === 'object') {
      characterDelta = lineDelta.characterDelta ?? 0
      lineDelta = lineDelta.lineDelta ?? 0
    }
    return new Position(this.line + lineDelta, this.character + characterDelta)
  }
  with(line = this.line, character = this.character) {
    if (typeof line === 'object') {
      character = line.character ?? this.character
      line = line.line ?? this.line
    }
    return new Position(line, character)
  }
}

export class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    if (typeof startLine === 'object') {
      this.start = startLine
      this.end = startCharacter
    } else {
      this.start = new Position(startLine, startCharacter)
      this.end = new Position(endLine, endCharacter)
    }
    if (this.end.isBefore(this.start)) {
      const tmp = this.start
      this.start = this.end
      this.end = tmp
    }
  }
  get isEmpty() {
    return this.start.isEqual(this.end)
  }
  get isSingleLine() {
    return this.start.line === this.end.line
  }
  contains(positionOrRange) {
    if (positionOrRange instanceof Range) {
      return (
        this.contains(positionOrRange.start) &&
        this.contains(positionOrRange.end)
      )
    }
    return (
      !positionOrRange.isBefore(this.start) &&
      !this.end.isBefore(positionOrRange)
    )
  }
  isEqual(other) {
    return this.start.isEqual(other.start) && this.end.isEqual(other.end)
  }
  intersection(other) {
    const start = this.start.isAfter(other.start) ? this.start : other.start
    const end = this.end.isBefore(other.end) ? this.end : other.end
    if (end.isBefore(start)) return undefined
    return new Range(start, end)
  }
  union(other) {
    const start = this.start.isBefore(other.start) ? this.start : other.start
    const end = this.end.isAfter(other.end) ? this.end : other.end
    return new Range(start, end)
  }
  with(start = this.start, end = this.end) {
    if (typeof start === 'object' && !(start instanceof Position)) {
      end = start.end ?? this.end
      start = start.start ?? this.start
    }
    return new Range(start, end)
  }
}

export class Selection extends Range {
  constructor(anchorLine, anchorCharacter, activeLine, activeCharacter) {
    let anchor
    let active
    if (typeof anchorLine === 'object') {
      anchor = anchorLine
      active = anchorCharacter
    } else {
      anchor = new Position(anchorLine, anchorCharacter)
      active = new Position(activeLine, activeCharacter)
    }
    super(anchor, active)
    this.anchor = anchor
    this.active = active
  }
  get isReversed() {
    return this.active.isBefore(this.anchor)
  }
}

export class Location {
  constructor(uri, rangeOrPosition) {
    this.uri = uri
    this.range =
      rangeOrPosition instanceof Position
        ? new Range(rangeOrPosition, rangeOrPosition)
        : rangeOrPosition
  }
}

export class CancellationTokenSource {
  #emitter = new EventEmitter()
  #cancelled = false
  token = {
    get isCancellationRequested() {
      return false
    },
    onCancellationRequested: (listener, thisArgs, disposables) =>
      this.#emitter.event(listener, thisArgs, disposables)
  }
  constructor() {
    const self = this
    Object.defineProperty(this.token, 'isCancellationRequested', {
      get: () => self.#cancelled
    })
  }
  cancel() {
    if (this.#cancelled) return
    this.#cancelled = true
    this.#emitter.fire(undefined)
  }
  dispose() {
    this.#emitter.dispose()
  }
}

export class MarkdownString {
  constructor(value = '', supportThemeIcons = false) {
    this.value = value
    this.isTrusted = undefined
    this.supportThemeIcons = supportThemeIcons
    this.supportHtml = false
    this.baseUri = undefined
  }
  appendText(value) {
    this.value += value.replace(/[\\`*_{}[\]()#+\-.!]/g, '\\$&')
    return this
  }
  appendMarkdown(value) {
    this.value += value
    return this
  }
  appendCodeblock(value, language = '') {
    this.value += `\n\`\`\`${language}\n${value}\n\`\`\`\n`
    return this
  }
}

export class SnippetString {
  constructor(value = '') {
    this.value = value
  }
  appendText(value) {
    this.value += value.replace(/[$}]/g, '\\$&')
    return this
  }
  appendTabstop(number = 0) {
    this.value += `$${number}`
    return this
  }
  appendPlaceholder(value, number = 0) {
    const inner =
      typeof value === 'function'
        ? (() => {
            const nested = new SnippetString()
            value(nested)
            return nested.value
          })()
        : String(value)
    this.value += `\${${number}:${inner}}`
    return this
  }
  appendChoice(values, number = 0) {
    this.value += `\${${number}|${values.join(',')}|}`
    return this
  }
  appendVariable(name, defaultValue) {
    this.value +=
      defaultValue == null ? `$${name}` : `\${${name}:${defaultValue}}`
    return this
  }
}

export class ThemeIcon {
  constructor(id, color) {
    this.id = id
    this.color = color
  }
  static File = new ThemeIcon('file')
  static Folder = new ThemeIcon('folder')
}

export class ThemeColor {
  constructor(id) {
    this.id = id
  }
}

export class TreeItem {
  constructor(label, collapsibleState = 0) {
    if (typeof label === 'object' && label instanceof Uri) {
      this.resourceUri = label
      this.label = undefined
    } else {
      this.label = label
    }
    this.collapsibleState = collapsibleState
  }
}

export class RelativePattern {
  constructor(base, pattern) {
    this.baseUri =
      base instanceof Uri
        ? base
        : typeof base === 'object' && base?.uri instanceof Uri
          ? base.uri
          : Uri.file(String(base))
    this.base = this.baseUri.fsPath
    this.pattern = pattern
  }
}

export class Diagnostic {
  constructor(range, message, severity = 0) {
    this.range = range
    this.message = message
    this.severity = severity
    this.source = undefined
    this.code = undefined
    this.relatedInformation = undefined
    this.tags = undefined
  }
}

export class DiagnosticRelatedInformation {
  constructor(location, message) {
    this.location = location
    this.message = message
  }
}

export class Hover {
  constructor(contents, range) {
    this.contents = Array.isArray(contents) ? contents : [contents]
    this.range = range
  }
}

export class CompletionItem {
  constructor(label, kind) {
    this.label = label
    this.kind = kind
  }
}

export class CompletionList {
  constructor(items = [], isIncomplete = false) {
    this.items = items
    this.isIncomplete = isIncomplete
  }
}

export class TextEdit {
  constructor(range, newText) {
    this.range = range
    this.newText = newText
  }
  static replace(range, newText) {
    return new TextEdit(range, newText)
  }
  static insert(position, newText) {
    return new TextEdit(new Range(position, position), newText)
  }
  static delete(range) {
    return new TextEdit(range, '')
  }
  static setEndOfLine(eol) {
    const edit = new TextEdit(new Range(0, 0, 0, 0), '')
    edit.newEol = eol
    return edit
  }
}

export class WorkspaceEdit {
  #edits = []
  get size() {
    return this.#edits.length
  }
  replace(uri, range, newText, metadata) {
    this.#edits.push({ kind: 'replace', uri, range, newText, metadata })
  }
  insert(uri, position, newText, metadata) {
    this.replace(uri, new Range(position, position), newText, metadata)
  }
  delete(uri, range, metadata) {
    this.replace(uri, range, '', metadata)
  }
  has(uri) {
    return this.#edits.some((e) => e.uri?.toString() === uri.toString())
  }
  set(uri, edits) {
    this.#edits = this.#edits.filter(
      (e) => e.uri?.toString() !== uri.toString()
    )
    for (const edit of edits ?? []) {
      this.#edits.push({
        kind: 'replace',
        uri,
        range: edit.range,
        newText: edit.newText
      })
    }
  }
  get(uri) {
    return this.#edits
      .filter((e) => e.uri?.toString() === uri.toString())
      .map((e) => new TextEdit(e.range, e.newText))
  }
  createFile(uri, options, metadata) {
    this.#edits.push({ kind: 'createFile', uri, options, metadata })
  }
  deleteFile(uri, options, metadata) {
    this.#edits.push({ kind: 'deleteFile', uri, options, metadata })
  }
  renameFile(oldUri, newUri, options, metadata) {
    this.#edits.push({ kind: 'renameFile', oldUri, newUri, options, metadata })
  }
  entries() {
    const map = new Map()
    for (const e of this.#edits) {
      if (e.kind !== 'replace') continue
      const key = e.uri.toString()
      if (!map.has(key)) map.set(key, [e.uri, []])
      map.get(key)[1].push(new TextEdit(e.range, e.newText))
    }
    return [...map.values()]
  }
  __serialize() {
    return this.#edits
  }
}

export class CodeLens {
  constructor(range, command) {
    this.range = range
    this.command = command
    this.isResolved = command != null
  }
}

export class DocumentSymbol {
  constructor(name, detail, kind, range, selectionRange) {
    this.name = name
    this.detail = detail
    this.kind = kind
    this.range = range
    this.selectionRange = selectionRange
    this.children = []
    this.tags = []
  }
}

export class SymbolInformation {
  constructor(name, kind, containerName, location) {
    if (typeof containerName === 'object') {
      location = containerName
      containerName = ''
    }
    this.name = name
    this.kind = kind
    this.containerName = containerName ?? ''
    this.location = location
    this.tags = []
  }
}

export class DocumentHighlight {
  constructor(range, kind) {
    this.range = range
    this.kind = kind
  }
}

export class SignatureHelp {
  constructor() {
    this.signatures = []
    this.activeSignature = 0
    this.activeParameter = 0
  }
}

export class SignatureInformation {
  constructor(label, documentation) {
    this.label = label
    this.documentation = documentation
    this.parameters = []
  }
}

export class ParameterInformation {
  constructor(label, documentation) {
    this.label = label
    this.documentation = documentation
  }
}

export class CodeAction {
  constructor(title, kind) {
    this.title = title
    this.kind = kind
  }
}

export class CodeActionKind {
  constructor(value) {
    this.value = value
  }
  append(parts) {
    return new CodeActionKind(
      this.value ? `${this.value}.${parts}` : parts
    )
  }
  intersects(other) {
    return (
      this.value === other.value ||
      this.value.startsWith(`${other.value}.`) ||
      other.value.startsWith(`${this.value}.`)
    )
  }
  contains(other) {
    return this.value === '' || other.value.startsWith(`${this.value}.`) ||
      this.value === other.value
  }
  static Empty = new CodeActionKind('')
  static QuickFix = new CodeActionKind('quickfix')
  static Refactor = new CodeActionKind('refactor')
  static RefactorExtract = new CodeActionKind('refactor.extract')
  static RefactorInline = new CodeActionKind('refactor.inline')
  static RefactorMove = new CodeActionKind('refactor.move')
  static RefactorRewrite = new CodeActionKind('refactor.rewrite')
  static Source = new CodeActionKind('source')
  static SourceOrganizeImports = new CodeActionKind('source.organizeImports')
  static SourceFixAll = new CodeActionKind('source.fixAll')
  static Notebook = new CodeActionKind('notebook')
}

export class FileSystemError extends Error {
  constructor(messageOrUri) {
    super(
      messageOrUri instanceof Uri
        ? messageOrUri.toString()
        : String(messageOrUri ?? '')
    )
    this.name = 'FileSystemError'
    this.code = 'Unknown'
  }
  static FileNotFound(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'FileNotFound'
    return e
  }
  static FileExists(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'FileExists'
    return e
  }
  static FileNotADirectory(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'FileNotADirectory'
    return e
  }
  static FileIsADirectory(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'FileIsADirectory'
    return e
  }
  static NoPermissions(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'NoPermissions'
    return e
  }
  static Unavailable(messageOrUri) {
    const e = new FileSystemError(messageOrUri)
    e.code = 'Unavailable'
    return e
  }
}

const enumOf = (names) =>
  Object.fromEntries(names.map((name, i) => [name, i]))

export const FileType = { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 }
export const FileChangeType = enumOf(['Changed', 'Created', 'Deleted'])
export const DiagnosticSeverity = enumOf([
  'Error',
  'Warning',
  'Information',
  'Hint'
])
export const DiagnosticTag = { Unnecessary: 1, Deprecated: 2 }
export const ViewColumn = {
  Active: -1,
  Beside: -2,
  One: 1,
  Two: 2,
  Three: 3,
  Four: 4,
  Five: 5,
  Six: 6,
  Seven: 7,
  Eight: 8,
  Nine: 9
}
export const StatusBarAlignment = enumOf(['Left', 'Right'])
export const TreeItemCollapsibleState = enumOf([
  'None',
  'Collapsed',
  'Expanded'
])
export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 }
export const ConfigurationTarget = enumOf([
  'Global',
  'Workspace',
  'WorkspaceFolder'
])
export const ExtensionMode = enumOf(['Production', 'Development', 'Test'])
export const UIKind = enumOf(['Desktop', 'Web'])
export const ColorThemeKind = enumOf([
  'Light',
  'Dark',
  'HighContrast',
  'HighContrastLight'
])
export const EndOfLine = enumOf(['LF', 'CRLF'])
export const TextEditorRevealType = enumOf([
  'Default',
  'InCenter',
  'InCenterIfOutsideViewport',
  'AtTop'
])
export const TextEditorSelectionChangeKind = enumOf([
  'Keyboard',
  'Mouse',
  'Command'
])
export const SymbolKind = enumOf([
  'File', 'Module', 'Namespace', 'Package', 'Class', 'Method', 'Property',
  'Field', 'Constructor', 'Enum', 'Interface', 'Function', 'Variable',
  'Constant', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Key',
  'Null', 'EnumMember', 'Struct', 'Event', 'Operator', 'TypeParameter'
])
export const CompletionItemKind = enumOf([
  'Text', 'Method', 'Function', 'Constructor', 'Field', 'Variable',
  'Class', 'Interface', 'Module', 'Property', 'Unit', 'Value', 'Enum',
  'Keyword', 'Snippet', 'Color', 'File', 'Reference', 'Folder',
  'EnumMember', 'Constant', 'Struct', 'Event', 'Operator', 'TypeParameter',
  'User', 'Issue'
])
export const CompletionTriggerKind = enumOf([
  'Invoke', 'TriggerCharacter', 'TriggerForIncompleteCompletions'
])
export const DocumentHighlightKind = enumOf(['Text', 'Read', 'Write'])
export const SignatureHelpTriggerKind = enumOf([
  'Invoke', 'TriggerCharacter', 'ContentChange'
])
export const CodeActionTriggerKind = enumOf(['Invoke', 'Automatic'])
export const TaskScope = { Global: 1, Workspace: 2 }
export const ShellQuoting = enumOf(['Escape', 'Strong', 'Weak'])
export const InputBoxValidationSeverity = enumOf([
  'Info', 'Warning', 'Error'
])
export const QuickPickItemKind = enumOf(['Separator', 'Default'])
export const ColorThemeKindValues = ColorThemeKind
export const NotebookCellKind = enumOf(['Markup', 'Code'])
export const ExtensionKind = enumOf(['UI', 'Workspace', 'Web'])
export const TextDocumentSaveReason = enumOf([
  'Manual', 'AfterDelay', 'FocusOut'
])
export const LanguageStatusSeverity = enumOf(['Information', 'Warning', 'Error'])
export const InlayHintKind = enumOf(['Type', 'Parameter'])
export const InlineCompletionTriggerKind = enumOf(['Invoke', 'Automatic'])
export const PortAutoForwardAction = enumOf([
  'Notify', 'OpenBrowser', 'OpenPreview', 'Silent', 'Ignore'
])
export const TerminalExitReason = enumOf([
  'Unknown', 'Shutdown', 'Process', 'User', 'Extension'
])
export const TerminalLocation = { Panel: 1, Editor: 2 }
export const TerminalShellExecutionCommandLineConfidence = {
  Low: 0,
  Medium: 1,
  High: 2
}
export const FilePermission = { Readonly: 1 }
export const SyntaxTokenType = enumOf([
  'Other', 'Comment', 'String', 'RegEx'
])
export const StandardTokenType = enumOf(['Other', 'Comment', 'String', 'RegEx'])
export const ColorFormat = enumOf(['RGB', 'HEX', 'HSL'])
export const CommentMode = enumOf(['Editing', 'Preview'])
export const CommentThreadState = enumOf(['Unresolved', 'Resolved'])
export const CommentThreadCollapsibleState = enumOf(['Collapsed', 'Expanded'])
export const TestRunProfileKind = enumOf(['Run', 'Debug', 'Coverage'])
export const DebugConsoleMode = enumOf(['Separate', 'MergeWithParent'])
export const DebugConfigurationProviderTriggerKind = enumOf([
  'Initial', 'Dynamic'
])
export const SourceControlInputBoxValidationType = enumOf([
  'Error', 'Warning', 'Information'
])
export const ChatLocation = enumOf(['Panel', 'Terminal', 'Notebook', 'Editor'])
export const ChatResponseStreamPartKind = enumOf([])
export const LanguageModelChatMessageRole = enumOf(['User', 'Assistant'])
export const McpServerTransportType = enumOf(['Stdio', 'Http'])

/**
 * vscode APIモジュール本体を作る。
 * host: { request(method, args), post(message), onEvent(handler) }
 * info: { id, extensionPath, mainPath, manifest }
 */
export function createVscodeModule({ host, info, trackActive }) {
  // 拡張ホストプロセスは有効化中ずっと生かす
  trackActive?.()

  let seq = 0
  const pending = new Map()
  const callbacks = new Map()
  let nextCallbackId = 1
  const eventListeners = new Map() // name -> Set<listener>

  const state = {
    workspaceFolders: undefined,
    workspaceName: undefined,
    workspaceFile: undefined,
    activeTextEditor: undefined,
    visibleTextEditors: [],
    textDocuments: [],
    terminals: [],
    activeTerminal: undefined,
    config: {}, // section -> {key: value}
    configSections: [],
    extensions: [],
    globalState: {},
    workspaceState: {},
    env: {},
    version: '1.90.0',
    language: 'en'
  }

  function serialize(value, seen = new Set()) {
    if (value === undefined) return { __t: 'undefined' }
    if (value === null) return null
    if (typeof value === 'function') {
      const id = nextCallbackId++
      callbacks.set(id, value)
      return { __t: 'callback', id }
    }
    if (typeof value !== 'object') return value
    if (value instanceof Uri) return { __t: 'uri', value: value.toString() }
    if (value instanceof Uint8Array) return value
    if (value instanceof Date) return { __t: 'date', value: value.getTime() }
    if (value instanceof RegExp) {
      return { __t: 'regexp', source: value.source, flags: value.flags }
    }
    if (value instanceof WorkspaceEdit) {
      return { __t: 'workspaceEdit', edits: serialize(value.__serialize()) }
    }
    if (
      value.__kind === 'terminal' ||
      value.__kind === 'terminalShellExecution'
    ) {
      return value.__handle != null
        ? { __t: 'handle', id: value.__handle }
        : { __t: 'clientHandle', id: value.__clientId }
    }
    if (value.__handle != null) return { __t: 'handle', id: value.__handle }
    if (seen.has(value)) return { __t: 'undefined' }
    seen.add(value)
    try {
      if (Array.isArray(value)) return value.map((v) => serialize(v, seen))
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (typeof v === 'function') {
          // provider等のメソッドはコールバックとして渡す
          out[k] = serialize(v.bind(value), seen)
        } else {
          out[k] = serialize(v, seen)
        }
      }
      // クラスインスタンスのproviderはメソッドがprototype側にあり
      // Object.entriesへ現れない（ClineのWebviewViewProviderで実測:
      // resolveWebviewViewが落ちてprovider未登録扱いになった）。
      // prototype連鎖の関数プロパティもコールバックとして渡す
      let proto = Object.getPrototypeOf(value)
      while (proto != null && proto !== Object.prototype) {
        for (const [k, desc] of Object.entries(
          Object.getOwnPropertyDescriptors(proto)
        )) {
          if (k === 'constructor' || k in out) continue
          if (typeof desc.value === 'function') {
            out[k] = serialize(desc.value.bind(value), seen)
          }
        }
        proto = Object.getPrototypeOf(proto)
      }
      // クラス名を残す（Position/Range/MarkdownString等の復元用）
      const ctor = value.constructor?.name
      if (ctor && ctor !== 'Object') out.__class = ctor
      return out
    } finally {
      seen.delete(value)
    }
  }


  // provider登録ではproviderオブジェクト全体をシリアライズしない。
  // 実拡張のproviderはcontroller等の巨大なオブジェクトグラフを保持し、
  // 全体を送ると循環・巨大化で登録が届かなくなる（Clineで実測）。
  // 関数プロパティ（own＋prototype）だけを束ねて渡す
  function extractProvider(provider) {
    if (provider == null || typeof provider !== 'object') return provider
    const out = {}
    let obj = provider
    while (obj != null && obj !== Object.prototype) {
      for (const [k, desc] of Object.entries(
        Object.getOwnPropertyDescriptors(obj)
      )) {
        if (k === 'constructor' || k in out) continue
        if (typeof desc.value === 'function') out[k] = desc.value.bind(provider)
      }
      obj = Object.getPrototypeOf(obj)
    }
    return out
  }

  function deserialize(value) {
    if (value === null || typeof value !== 'object') return value
    if (value instanceof Uint8Array) return value
    // 二重デシリアライズ（bootstrap応答→applyState）で壊さない
    if (
      value instanceof Uri ||
      value instanceof Position ||
      value instanceof Range ||
      value instanceof Location ||
      value instanceof Date ||
      value instanceof RegExp
    ) {
      return value
    }
    if (Array.isArray(value)) return value.map(deserialize)
    switch (value.__t) {
      case 'undefined':
        return undefined
      case 'uri':
        return Uri.parse(value.value)
      case 'date':
        return new Date(value.value)
      case 'regexp':
        return new RegExp(value.source, value.flags)
      case 'error': {
        const err = new Error(value.message)
        if (value.code != null) err.code = value.code
        if (value.name) err.name = value.name
        return err
      }
      case 'handle':
        return makeHandleProxy(value.id, value.kind, value)
      case 'terminalShellIntegration': {
        // イベント添付のshellIntegration。対応terminalのものへ寄せる
        const terminal = deserialize(value.terminal)
        return terminal?.shellIntegration
      }
      case 'document':
        return makeTextDocument(value)
      case 'editor':
        return makeTextEditor(value)
      case 'workspaceFolder':
        return {
          uri: Uri.parse(value.uri),
          name: value.name,
          index: value.index
        }
      case 'position':
        return new Position(value.line, value.character)
      case 'range':
        return new Range(
          deserialize(value.start),
          deserialize(value.end)
        )
      case 'selection':
        return new Selection(
          deserialize(value.anchor),
          deserialize(value.active)
        )
      case 'location':
        return new Location(Uri.parse(value.uri), deserialize(value.range))
      case 'callback':
        // ホスト側コールバックは通常来ない
        return undefined
      default:
        break
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === '__class') continue
      out[k] = deserialize(v)
    }
    return out
  }

  function request(method, args = []) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      host.post({
        type: 'node-vscode-request',
        seq: id,
        method,
        args: serialize(args)
      })
    })
  }
  // 応答を待たない要求（プロパティ設定等）
  function notify(method, args = []) {
    host.post({
      type: 'node-vscode-request',
      seq: 0,
      method,
      args: serialize(args)
    })
  }

  host.onEvent((msg) => {
    if (msg.type === 'node-vscode-response') {
      const entry = pending.get(msg.seq)
      if (entry == null) return
      pending.delete(msg.seq)
      if (msg.ok) entry.resolve(deserialize(msg.result))
      else {
        const err = new Error(msg.error ?? 'vscode API request failed')
        if (msg.code != null) err.code = msg.code
        entry.reject(err)
      }
      return
    }
    if (msg.type === 'node-vscode-invoke') {
      const cb = callbacks.get(msg.callbackId)
      void (async () => {
        try {
          if (cb == null) throw new Error('callback not found')
          const result = await cb(...deserialize(msg.args ?? []))
          host.post({
            type: 'node-vscode-invoke-result',
            seq: msg.seq,
            ok: true,
            result: serialize(result)
          })
        } catch (e) {
          host.post({
            type: 'node-vscode-invoke-result',
            seq: msg.seq,
            ok: false,
            error: e instanceof Error ? e.message : String(e),
            code: e?.code
          })
        }
      })()
      return
    }
    if (msg.type === 'node-vscode-event') {
      const data = deserialize(msg.data)
      if (msg.event === '__state') {
        applyState(msg.data)
        return
      }
      if (msg.event === '__deactivate') {
        void deactivateHandler?.()
        return
      }
      const listeners = eventListeners.get(msg.event)
      if (listeners) {
        for (const listener of [...listeners]) {
          try {
            listener(data)
          } catch (e) {
            console.error(e)
          }
        }
      }
    }
  })

  function applyState(raw) {
    if (raw == null) return
    if ('workspaceFolders' in raw) {
      state.workspaceFolders =
        raw.workspaceFolders == null
          ? undefined
          : deserialize(raw.workspaceFolders)
    }
    if ('workspaceName' in raw) state.workspaceName = raw.workspaceName
    if ('workspaceFile' in raw) {
      state.workspaceFile =
        raw.workspaceFile == null ? undefined : Uri.parse(raw.workspaceFile)
    }
    if ('activeTextEditor' in raw) {
      state.activeTextEditor =
        raw.activeTextEditor == null
          ? undefined
          : deserialize(raw.activeTextEditor)
    }
    if ('visibleTextEditors' in raw) {
      state.visibleTextEditors = deserialize(raw.visibleTextEditors ?? [])
    }
    if ('textDocuments' in raw) {
      state.textDocuments = deserialize(raw.textDocuments ?? [])
    }
    if ('terminals' in raw) {
      state.terminals = deserialize(raw.terminals ?? [])
    }
    if ('activeTerminal' in raw) {
      state.activeTerminal =
        raw.activeTerminal == null
          ? undefined
          : deserialize(raw.activeTerminal)
    }
    if ('config' in raw) state.config = raw.config ?? {}
    if ('extensions' in raw) state.extensions = raw.extensions ?? []
    if ('globalState' in raw) state.globalState = raw.globalState ?? {}
    if ('workspaceState' in raw) state.workspaceState = raw.workspaceState ?? {}
    if ('env' in raw) state.env = raw.env ?? {}
    if ('version' in raw) state.version = raw.version
    if ('language' in raw) state.language = raw.language
  }

  let deactivateHandler = null
  let context = null
  let extensionExports = undefined

  function subscribe(eventName, listener, thisArgs, disposables) {
    let listeners = eventListeners.get(eventName)
    if (listeners == null) {
      listeners = new Set()
      eventListeners.set(eventName, listeners)
      // ホスト側購読は初回だけ（以後イベントが流れる）
      notify('subscribeEvent', [eventName])
    }
    const wrapped = (data) => listener.call(thisArgs, data)
    listeners.add(wrapped)
    const disposable = new Disposable(() => listeners.delete(wrapped))
    disposables?.push(disposable)
    return disposable
  }
  const eventOf = (name) => (listener, thisArgs, disposables) =>
    subscribe(name, listener, thisArgs, disposables)

  // ハンドルの同一性保持。イベントで渡るterminal/executionが、
  // createTerminal/executeCommandの戻り値と同一オブジェクトになるよう
  // ハンドルIDとクライアント発行IDの両方で引けるようにする
  const handleCache = new Map() // handleId -> object
  const pendingClientObjects = new Map() // clientId -> {object, bind}
  let nextClientObjectId = 1

  function registerClientObject(object, bind) {
    const clientId = `c${nextClientObjectId++}`
    pendingClientObjects.set(clientId, { object, bind })
    return clientId
  }

  function bindHandleId(object, handleId, bind) {
    if (handleId == null) return
    bind?.(handleId)
    handleCache.set(handleId, object)
  }

  // TerminalShellExecution相当。read()はホストの実行記録を購読する
  // AsyncIterableで、出力はホスト側に全て保持されるため購読が
  // 遅れても取りこぼさない。exitCodeは終了まで待つThenable
  function makeExecutionObject(local, handlePromise) {
    let handleId = local.__handleId ?? null
    let exitCodePromise = null
    const resolvedHandle = Promise.resolve(handlePromise).then((id) => {
      handleId = typeof id === 'number' ? id : local.__handleId ?? null
      return handleId
    })
    const execution = {
      __kind: 'terminalShellExecution',
      __clientId: local.__clientId,
      get __handle() {
        return handleId ?? local.__handleId ?? null
      },
      get commandLine() {
        return local.commandLine
      },
      get cwd() {
        return local.cwd
      },
      get exitCode() {
        if (exitCodePromise == null) {
          exitCodePromise = resolvedHandle.then((id) =>
            request('terminalExecutionWait', [id])
          )
        }
        return exitCodePromise
      },
      read() {
        const queue = []
        let waiter = null
        let done = false
        let subscribed = false
        const push = (item) => {
          if (waiter != null) {
            const resolve = waiter
            waiter = null
            resolve(item)
          } else {
            queue.push(item)
          }
        }
        const subscribe = () => {
          if (subscribed) return
          subscribed = true
          void resolvedHandle
            .then((id) =>
              request('terminalExecutionRead', [
                id,
                (item) => {
                  if (item?.done) {
                    done = true
                    push({ done: true, value: undefined })
                  } else if (typeof item?.data === 'string') {
                    push({ done: false, value: item.data })
                  }
                }
              ])
            )
            .catch(() => {
              done = true
              push({ done: true, value: undefined })
            })
        }
        return {
          [Symbol.asyncIterator]() {
            subscribe()
            return {
              next() {
                if (queue.length > 0) return Promise.resolve(queue.shift())
                if (done) {
                  return Promise.resolve({ done: true, value: undefined })
                }
                return new Promise((resolve) => {
                  waiter = resolve
                })
              },
              return() {
                done = true
                return Promise.resolve({ done: true, value: undefined })
              }
            }
          }
        }
      },
      __updateProps(props) {
        if (props?.commandLine) local.commandLine = props.commandLine
        if (props?.cwd) local.cwd = props.cwd
      }
    }
    return execution
  }

  function quoteShellArg(arg) {
    const text = String(arg)
    if (text === '') return "''"
    if (!/[\s'"`$\\!#&|;()<>*?[\]{}~]/.test(text)) return text
    return `'${text.replace(/'/g, `'\\''`)}'`
  }

  // executeCommandの引数形（文字列／executable+args／オブジェクト形）を
  // コマンド行へ寄せる
  function commandLineOf(args) {
    const [first, second] = args
    if (typeof first === 'string') {
      if (Array.isArray(second)) {
        return [first, ...second.map(quoteShellArg)].join(' ')
      }
      return first
    }
    if (first != null && typeof first === 'object') {
      if (typeof first.commandLine === 'string') return first.commandLine
      if (typeof first.command === 'string') {
        const list = Array.isArray(first.args) ? first.args : []
        return [first.command, ...list.map(quoteShellArg)].join(' ')
      }
    }
    throw new TypeError('executeCommand: invalid arguments')
  }

  // Terminal相当。shellIntegrationは自前シェルが常に対応するため
  // 作成直後から使える（VSCode本家は活性化までundefined）。
  // Node拡張が作っていないターミナルではshellIntegrationはundefined
  function makeTerminalObject(local, handlePromise) {
    let handleId = local.__handleId ?? null
    const resolvedHandle = Promise.resolve(handlePromise).then((id) => {
      handleId = typeof id === 'number' ? id : local.__handleId ?? null
      return handleId
    })
    const call = (prop, args) =>
      resolvedHandle.then((id) => request('handleCall', [id, prop, args]))
    const shellIntegration = {
      get cwd() {
        return local.cwd
      },
      executeCommand(...args) {
        const commandLine = commandLineOf(args)
        const execLocal = {
          commandLine: { value: commandLine, isTrusted: true, confidence: 2 },
          cwd: local.cwd,
          __clientId: undefined
        }
        let execution
        const clientId = registerClientObject(null, (id) => {
          execLocal.__handleId = id
          bindHandleId(execution, id)
        })
        execLocal.__clientId = clientId
        const execHandlePromise = resolvedHandle
          .then((id) =>
            request('terminalExecuteCommand', [id, commandLine, clientId])
          )
          .then((result) => {
            const id = result?.__handle ?? result
            bindHandleId(execution, id)
            pendingClientObjects.delete(clientId)
            if (result?.props) {
              execution.__updateProps(deserialize(result.props))
            }
            return id
          })
        execution = makeExecutionObject(execLocal, execHandlePromise)
        pendingClientObjects.get(clientId).object = execution
        return execution
      }
    }
    const terminal = {
      __kind: 'terminal',
      __clientId: local.__clientId,
      get __handle() {
        return handleId ?? local.__handleId ?? null
      },
      get name() {
        return local.name ?? 'Terminal'
      },
      get processId() {
        return Promise.resolve(undefined)
      },
      get creationOptions() {
        return local.creationOptions ?? {}
      },
      get exitStatus() {
        return local.exitStatus
      },
      get state() {
        return local.state ?? { isInteractedWith: false, shell: 'bash' }
      },
      get shellIntegration() {
        return local.shellIntegrationAvailable ? shellIntegration : undefined
      },
      sendText(text, shouldExecute = true) {
        void call('sendText', [text, shouldExecute]).catch(() => {})
      },
      show(preserveFocus) {
        void call('show', [preserveFocus]).catch(() => {})
      },
      hide() {
        void call('hide', []).catch(() => {})
      },
      dispose() {
        void call('dispose', []).catch(() => {})
      },
      __updateProps(props) {
        if (props == null) return
        for (const key of [
          'name',
          'cwd',
          'creationOptions',
          'exitStatus',
          'state',
          'shellIntegrationAvailable'
        ]) {
          if (key in props) local[key] = props[key]
        }
      }
    }
    return terminal
  }

  // ホスト側実オブジェクトへのハンドルプロキシ。
  // プロパティ設定は非同期通知、メソッド呼び出しはRPC。
  // 同期読み取りはローカルキャッシュ（設定した値を返す）。
  function makeHandleProxy(handleId, kind, meta) {
    const props = meta?.props ? deserialize(meta.props) : {}
    // createTerminal/executeCommandの戻り値と同一オブジェクトへ寄せる
    const clientId = props?.__clientId
    if (clientId != null && pendingClientObjects.has(clientId)) {
      const pending = pendingClientObjects.get(clientId)
      pendingClientObjects.delete(clientId)
      bindHandleId(pending.object, handleId, pending.bind)
      pending.object.__updateProps?.(props)
      return pending.object
    }
    if (handleCache.has(handleId)) {
      const cached = handleCache.get(handleId)
      cached.__updateProps?.(props)
      return cached
    }
    if (kind === 'terminal') {
      const terminal = makeTerminalObject(
        { ...props, __handleId: handleId },
        handleId
      )
      handleCache.set(handleId, terminal)
      return terminal
    }
    if (kind === 'terminalShellExecution') {
      const execution = makeExecutionObject(
        { ...props, __handleId: handleId },
        handleId
      )
      handleCache.set(handleId, execution)
      return execution
    }
    // ホストが添えた同期読み取り用スナップショット
    // （viewType/title/visible等とwebview.cspSource/options/html）
    const local = { ...props }
    const webviewMeta = meta?.webview
    const target = { __handle: handleId, __kind: kind }
    const proxy = new Proxy(target, {
      get(t, prop) {
        if (prop === '__handle') return handleId
        if (prop === '__kind') return kind
        if (prop === '__updateProps') {
          return (next) => Object.assign(local, next ?? {})
        }
        if (typeof prop === 'symbol') return undefined
        if (prop === 'then') return undefined
        if (prop in local) return local[prop]
        // onDid* イベント購読
        if (/^onDid/.test(prop) || /^onWill/.test(prop)) {
          return (listener, thisArgs, disposables) => {
            const wrapped = (data) => listener.call(thisArgs, data)
            void request('handleSubscribe', [
              handleId,
              prop,
              wrapped
            ]).catch(() => {})
            const disposable = new Disposable(() => {
              notify('handleUnsubscribe', [handleId, prop])
            })
            disposables?.push(disposable)
            return disposable
          }
        }
        if (prop === 'dispose') {
          return () => notify('disposeHandle', [handleId])
        }
        if (prop === 'webview') {
          local.webview = makeWebviewProxy(handleId, webviewMeta)
          return local.webview
        }
        // メソッドとして扱う（呼び出しでRPC）
        return (...args) => request('handleCall', [handleId, prop, args])
      },
      set(t, prop, value) {
        local[prop] = value
        notify('handleSet', [handleId, prop, value])
        return true
      }
    })
    handleCache.set(handleId, proxy)
    return proxy
  }

  function makeWebviewProxy(panelHandleId, meta) {
    const local = {
      options: meta?.options ? deserialize(meta.options) : {},
      html: meta?.html ?? '',
      // 実webviewのcspSource（CSPメタへ埋め込む）。取れない場合のみ
      // 同一オリジン資源を許可する 'self' へ寄せる
      cspSource: meta?.cspSource ?? "'self'"
    }
    return new Proxy(
      { __handle: panelHandleId },
      {
        get(t, prop) {
          if (prop === '__handle') return panelHandleId
          if (typeof prop === 'symbol' || prop === 'then') return undefined
          if (prop === 'onDidReceiveMessage') {
            return (listener, thisArgs, disposables) => {
              const wrapped = (data) => listener.call(thisArgs, data)
              void request('handleSubscribe', [
                panelHandleId,
                'webview.onDidReceiveMessage',
                wrapped
              ]).catch(() => {})
              const disposable = new Disposable(() => {
                notify('handleUnsubscribe', [
                  panelHandleId,
                  'webview.onDidReceiveMessage'
                ])
              })
              disposables?.push(disposable)
              return disposable
            }
          }
          if (prop === 'postMessage') {
            return (message) =>
              request('handleCall', [panelHandleId, 'webview.postMessage', [message]])
          }
          if (prop === 'asWebviewUri') {
            return (uri) => {
              // 拡張配下ファイルは vsix-files 配信URLへ寄せる（同期APIのため
              // ホストへ問い合わせず、bootstrapで渡されたベースURLで組み立てる）
              const base = state.env.vsixFilesBase
              const extPath = info.extensionPath
              const fsPath = uri instanceof Uri ? uri.fsPath : String(uri)
              if (base && fsPath.startsWith(`${extPath}/`)) {
                return Uri.parse(
                  `${base}/${fsPath
                    .slice(extPath.length + 1)
                    .split('/')
                    .map(encodeURIComponent)
                    .join('/')}`
                )
              }
              return uri
            }
          }
          return local[prop]
        },
        set(t, prop, value) {
          local[prop] = value
          notify('handleSet', [panelHandleId, `webview.${String(prop)}`, value])
          return true
        }
      }
    )
  }

  function makeTextDocument(raw) {
    const uri = Uri.parse(raw.uri)
    const text = raw.text ?? ''
    const lines = text.split('\n')
    const doc = {
      uri,
      fileName: raw.fileName ?? uri.fsPath,
      isUntitled: raw.isUntitled ?? false,
      languageId: raw.languageId ?? 'plaintext',
      version: raw.version ?? 1,
      isDirty: raw.isDirty ?? false,
      isClosed: raw.isClosed ?? false,
      eol: raw.eol ?? 1,
      encoding: 'utf8',
      lineCount: raw.lineCount ?? lines.length,
      getText(range) {
        if (range == null) return text
        const start = doc.offsetAt(range.start)
        const end = doc.offsetAt(range.end)
        return text.slice(start, end)
      },
      lineAt(lineOrPosition) {
        const line =
          typeof lineOrPosition === 'number'
            ? lineOrPosition
            : lineOrPosition.line
        const lineText = lines[line] ?? ''
        const range = new Range(line, 0, line, lineText.length)
        return {
          lineNumber: line,
          text: lineText,
          range,
          rangeIncludingLineBreak: new Range(line, 0, line, lineText.length + 1),
          firstNonWhitespaceCharacterIndex:
            lineText.length - lineText.trimStart().length,
          isEmptyOrWhitespace: lineText.trim() === ''
        }
      },
      offsetAt(position) {
        let offset = 0
        for (let i = 0; i < position.line && i < lines.length; i++) {
          offset += lines[i].length + 1
        }
        return offset + position.character
      },
      positionAt(offset) {
        let rest = offset
        for (let i = 0; i < lines.length; i++) {
          if (rest <= lines[i].length) return new Position(i, rest)
          rest -= lines[i].length + 1
        }
        return new Position(lines.length - 1, lines[lines.length - 1]?.length ?? 0)
      },
      getWordRangeAtPosition() {
        return undefined
      },
      validateRange(range) {
        return range
      },
      validatePosition(position) {
        return position
      },
      save: () => request('documentSave', [raw.uri])
    }
    return doc
  }

  function makeTextEditor(raw) {
    const document = deserialize(raw.document)
    const editor = {
      document,
      selection: deserialize(raw.selection) ?? new Selection(0, 0, 0, 0),
      selections: deserialize(raw.selections ?? []),
      visibleRanges: deserialize(raw.visibleRanges ?? []),
      viewColumn: raw.viewColumn,
      options: raw.options ?? {},
      edit: (callback, options) => {
        const edits = []
        const builder = {
          replace: (range, value) => edits.push({ kind: 'replace', range, value }),
          insert: (position, value) =>
            edits.push({
              kind: 'replace',
              range: new Range(position, position),
              value
            }),
          delete: (range) => edits.push({ kind: 'replace', range, value: '' }),
          setEndOfLine: () => {}
        }
        callback(builder)
        return request('editorEdit', [raw.uri ?? document.uri.toString(), edits, options])
      },
      insertSnippet: (snippet, location, options) =>
        request('editorInsertSnippet', [
          document.uri.toString(),
          typeof snippet === 'string' ? snippet : snippet.value,
          location,
          options
        ]),
      setDecorations: () => {
        throw notImplemented('TextEditor.setDecorations')
      },
      revealRange: (range, revealType) =>
        notify('editorRevealRange', [document.uri.toString(), range, revealType]),
      show: (column) => notify('showTextDocument', [document.uri, { viewColumn: column }]),
      hide: () => {}
    }
    return editor
  }

  function makeConfiguration(section, scope) {
    const values = () => {
      // section指定時はその配下、無指定時は全セクションを平坦化
      if (section) return state.config[section] ?? {}
      const merged = {}
      for (const [sec, vals] of Object.entries(state.config)) {
        for (const [k, v] of Object.entries(vals)) {
          merged[sec ? `${sec}.${k}` : k] = v
        }
      }
      return merged
    }
    const lookup = (key) => {
      const vals = values()
      if (key in vals) return vals[key]
      // section未指定で 'a.b.c' 形式のときは最長一致セクションを探す
      if (!section) {
        const parts = key.split('.')
        for (let i = parts.length - 1; i > 0; i--) {
          const sec = parts.slice(0, i).join('.')
          const rest = parts.slice(i).join('.')
          if (state.config[sec] && rest in state.config[sec]) {
            return state.config[sec][rest]
          }
        }
      }
      return undefined
    }
    return {
      get(key, defaultValue) {
        const v = lookup(key)
        return v === undefined ? defaultValue : v
      },
      has(key) {
        return lookup(key) !== undefined
      },
      inspect(key) {
        const v = lookup(key)
        return {
          key: section ? `${section}.${key}` : key,
          defaultValue: v,
          globalValue: undefined,
          workspaceValue: undefined,
          workspaceFolderValue: undefined
        }
      },
      update(key, value, target, overrideInLanguage) {
        return request('updateConfiguration', [
          section ?? '',
          key,
          value,
          target,
          overrideInLanguage
        ])
      }
    }
  }

  function makeMemento(store, kind) {
    return {
      keys: () => Object.keys(store),
      get(key, defaultValue) {
        return key in store ? store[key] : defaultValue
      },
      update(key, value) {
        if (value === undefined) delete store[key]
        else store[key] = value
        return request('mementoUpdate', [kind, key, value])
      },
      setKeysForSync() {}
    }
  }

  const commands = {
    registerCommand(command, callback, thisArg) {
      const wrapped = (...args) => callback.apply(thisArg, args)
      void request('registerCommand', [command, wrapped]).catch((e) =>
        console.error(`registerCommand ${command} failed:`, e)
      )
      return new Disposable(() => notify('unregisterCommand', [command]))
    },
    registerTextEditorCommand(command, callback, thisArg) {
      const wrapped = (editor, edit, ...args) =>
        callback.apply(thisArg, [editor, edit, ...args])
      void request('registerTextEditorCommand', [command, wrapped]).catch(
        (e) => console.error(`registerTextEditorCommand ${command} failed:`, e)
      )
      return new Disposable(() => notify('unregisterCommand', [command]))
    },
    executeCommand(command, ...args) {
      return request('executeCommand', [command, args])
    },
    getCommands(filterInternal) {
      return request('getCommands', [filterInternal])
    }
  }

  const showMessage = (kind) => (message, ...items) => {
    let options
    if (items.length > 0 && typeof items[0] === 'object') {
      options = items.shift()
    }
    const labels = items.map((item) =>
      typeof item === 'string' ? item : item.title
    )
    return request('showMessage', [kind, message, options, labels]).then(
      (picked) =>
        picked == null
          ? undefined
          : items.find(
              (item) =>
                (typeof item === 'string' ? item : item.title) === picked
            )
    )
  }

  const windowNs = {
    get activeTextEditor() {
      return state.activeTextEditor
    },
    get visibleTextEditors() {
      return state.visibleTextEditors
    },
    get activeNotebookEditor() {
      return undefined
    },
    get visibleNotebookEditors() {
      return []
    },
    get activeTerminal() {
      return state.activeTerminal
    },
    get terminals() {
      return state.terminals
    },
    get state() {
      return { focused: true, active: true }
    },
    get tabGroups() {
      throw notImplemented('window.tabGroups')
    },
    showInformationMessage: showMessage('information'),
    showWarningMessage: showMessage('warning'),
    showErrorMessage: showMessage('error'),
    showQuickPick(items, options, token) {
      return Promise.resolve(items).then((resolved) => {
        const labels = (resolved ?? []).map((item) =>
          typeof item === 'string'
            ? { label: item }
            : {
                label: item.label,
                description: item.description,
                detail: item.detail,
                kind: item.kind,
                picked: item.picked
              }
        )
        return request('showQuickPick', [labels, options]).then((picked) => {
          if (picked == null) return undefined
          if (Array.isArray(picked)) {
            return picked.map((i) => resolved[i])
          }
          return resolved[picked]
        })
      })
    },
    showWorkspaceFolderPick(options) {
      return request('showWorkspaceFolderPick', [options])
    },
    showInputBox(options, token) {
      const { validateInput, ...rest } = options ?? {}
      return request('showInputBox', [rest, validateInput])
    },
    showOpenDialog(options) {
      return request('showOpenDialog', [options])
    },
    showSaveDialog(options) {
      return request('showSaveDialog', [options])
    },
    createOutputChannel(name, options) {
      // ハンドル取得は非同期だがAPIは同期。ローカルプロキシで即返し、
      // 実チャンネルはホスト側で名前ごとに用意する
      const channelName = typeof name === 'string' ? name : name?.name ?? 'Output'
      notify('createOutputChannel', [channelName, options])
      const channel = {
        name: channelName,
        append: (value) => notify('outputAppend', [channelName, value, false]),
        appendLine: (value) => notify('outputAppend', [channelName, value, true]),
        replace: (value) => notify('outputReplace', [channelName, value]),
        clear: () => notify('outputClear', [channelName]),
        show: (preserveFocus) =>
          notify('outputShow', [channelName, preserveFocus]),
        hide: () => {},
        dispose: () => notify('outputDispose', [channelName])
      }
      return channel
    },
    createStatusBarItem(idOrAlignment, alignmentOrPriority, priority) {
      let id
      let alignment
      let prio
      if (typeof idOrAlignment === 'string') {
        id = idOrAlignment
        alignment = alignmentOrPriority
        prio = priority
      } else {
        alignment = idOrAlignment
        prio = alignmentOrPriority
      }
      const handleIdPromise = request('createStatusBarItem', [
        id,
        alignment,
        prio
      ]).then((r) => r?.__handle ?? r)
      // 同期APIのため、プロパティ設定をキューしてハンドル確定後に流す
      const local = {}
      const queue = []
      let handleId = null
      handleIdPromise.then((hid) => {
        handleId = hid
        for (const [prop, value] of queue) {
          notify('handleSet', [handleId, prop, value])
        }
        queue.length = 0
      }).catch(() => {})
      const item = new Proxy(
        {},
        {
          get(t, prop) {
            if (typeof prop === 'symbol' || prop === 'then') return undefined
            if (prop === 'show' || prop === 'hide' || prop === 'dispose') {
              return () => {
                if (handleId != null) {
                  notify('handleCall', [handleId, prop, []])
                } else {
                  queue.push([`__call:${prop}`, null])
                }
              }
            }
            return local[prop]
          },
          set(t, prop, value) {
            local[prop] = value
            if (handleId != null) notify('handleSet', [handleId, prop, value])
            else queue.push([prop, value])
            return true
          }
        }
      )
      return item
    },
    setStatusBarMessage(text, hideAfterTimeout) {
      notify('setStatusBarMessage', [text, hideAfterTimeout])
      return new Disposable(() => notify('setStatusBarMessage', ['', 0]))
    },
    createTreeView(viewId, options) {
      void request('createTreeView', [viewId, options]).catch((e) =>
        console.error(`createTreeView ${viewId} failed:`, e)
      )
      return {
        onDidChangeVisibility: eventOf(`treeView:${viewId}:visibility`),
        onDidChangeSelection: eventOf(`treeView:${viewId}:selection`),
        onDidExpandElement: eventOf(`treeView:${viewId}:expand`),
        onDidCollapseElement: eventOf(`treeView:${viewId}:collapse`),
        get visible() {
          return true
        },
        selection: [],
        reveal: (element, options) =>
          request('treeViewReveal', [viewId, element, options]),
        dispose: () => notify('disposeTreeView', [viewId])
      }
    },
    registerTreeDataProvider(viewId, provider) {
      void request('registerTreeDataProvider', [viewId, extractProvider(provider)]).catch(
        (e) => console.error(`registerTreeDataProvider ${viewId} failed:`, e)
      )
      return new Disposable(() => notify('disposeTreeView', [viewId]))
    },
    createWebviewPanel(viewType, title, showOptions, options) {
      const handlePromise = request('createWebviewPanel', [
        viewType,
        title,
        showOptions,
        options
      ])
      // 同期API: ハンドル確定前に触れるよう遅延プロキシを返す
      return makeDelayedPanel(handlePromise, viewType, title)
    },
    registerWebviewPanelSerializer(viewType, serializer) {
      void request('registerWebviewPanelSerializer', [
        viewType,
        extractProvider(serializer)
      ]).catch(() => {})
      return new Disposable(() => {})
    },
    registerCustomEditorProvider(viewType, provider, options) {
      void request('registerCustomEditorProvider', [
        viewType,
        extractProvider(provider),
        options
      ]).catch((e) =>
        console.error(`registerCustomEditorProvider ${viewType} failed:`, e)
      )
      return new Disposable(() =>
        notify('unregisterCustomEditorProvider', [viewType])
      )
    },
    registerWebviewViewProvider(viewId, provider, options) {
      void request('registerWebviewViewProvider', [
        viewId,
        extractProvider(provider),
        options
      ]).catch((e) =>
        console.error(`registerWebviewViewProvider ${viewId} failed:`, e)
      )
      return new Disposable(() => {})
    },
    registerTerminalLinkProvider(provider) {
      void request('registerTerminalLinkProvider', [
        extractProvider(provider)
      ]).catch((e) =>
        console.error(`registerTerminalLinkProvider failed:`, e)
      )
      return new Disposable(() =>
        notify('unregisterTerminalLinkProvider', [])
      )
    },
    registerTerminalProfileProvider(id, provider) {
      void request('registerTerminalProfileProvider', [
        id,
        extractProvider(provider)
      ]).catch((e) =>
        console.error(`registerTerminalProfileProvider ${id} failed:`, e)
      )
      return new Disposable(() =>
        notify('unregisterTerminalProfileProvider', [id])
      )
    },
    registerFileDecorationProvider(provider) {
      void request('registerFileDecorationProvider', [extractProvider(provider)]).catch(
        () => {}
      )
      return new Disposable(() => {})
    },
    registerUriHandler(handler) {
      void request('registerUriHandler', [extractProvider(handler)]).catch(() => {})
      return new Disposable(() => {})
    },
    createTerminal(optionsOrName, shellPath, shellArgs) {
      const options =
        typeof optionsOrName === 'string'
          ? { name: optionsOrName, shellPath, shellArgs }
          : optionsOrName ?? {}
      const local = {
        name: options.name ?? 'Terminal',
        cwd:
          options.cwd instanceof Uri
            ? options.cwd
            : typeof options.cwd === 'string'
              ? Uri.file(options.cwd)
              : Uri.file('/home/user/workspace'),
        creationOptions: options,
        exitStatus: undefined,
        state: { isInteractedWith: false, shell: 'bash' },
        shellIntegrationAvailable: true,
        __clientId: undefined
      }
      let terminal
      const clientId = registerClientObject(null, (id) => {
        local.__handleId = id
        bindHandleId(terminal, id)
      })
      local.__clientId = clientId
      const handlePromise = request('createTerminal', [options, clientId])
        .then((result) => {
          const id = result?.__handle ?? result
          bindHandleId(terminal, id)
          pendingClientObjects.delete(clientId)
          if (result?.props) {
            terminal.__updateProps(deserialize(result.props))
          }
          return id
        })
      terminal = makeTerminalObject(local, handlePromise)
      pendingClientObjects.get(clientId).object = terminal
      // window.terminalsへ即時反映（ホストのスナップショットで上書きされる）
      state.terminals = [...(state.terminals ?? []), terminal]
      return terminal
    },
    showTextDocument(documentOrUri, columnOrOptions, preserveFocus) {
      const uri =
        documentOrUri instanceof Uri
          ? documentOrUri
          : documentOrUri?.uri
      const options =
        typeof columnOrOptions === 'number'
          ? { viewColumn: columnOrOptions, preserveFocus }
          : columnOrOptions
      return request('showTextDocument', [uri, options])
    },
    withProgress(options, task) {
      const progress = {
        report: (value) => notify('progressReport', [options, value])
      }
      const tokenSource = new CancellationTokenSource()
      notify('progressStart', [options])
      return Promise.resolve()
        .then(() => task(progress, tokenSource.token))
        .finally(() => notify('progressEnd', [options]))
    },
    createInputBox() {
      return makeDelayedHandle(request('createInputBox', []), {})
    },
    createQuickPick() {
      return makeDelayedHandle(request('createQuickPick', []), {})
    },
    createTextEditorDecorationType(options) {
      return { key: `decoration-${Math.random()}`, dispose() {} }
    },
    registerCustomEditorProvider2: undefined,
    onDidChangeActiveTextEditor: eventOf('window.onDidChangeActiveTextEditor'),
    onDidChangeVisibleTextEditors: eventOf(
      'window.onDidChangeVisibleTextEditors'
    ),
    onDidChangeTextEditorSelection: eventOf(
      'window.onDidChangeTextEditorSelection'
    ),
    onDidChangeTextEditorVisibleRanges: eventOf(
      'window.onDidChangeTextEditorVisibleRanges'
    ),
    onDidChangeTextEditorOptions: eventOf(
      'window.onDidChangeTextEditorOptions'
    ),
    onDidChangeTextEditorViewColumn: eventOf(
      'window.onDidChangeTextEditorViewColumn'
    ),
    onDidChangeWindowState: eventOf('window.onDidChangeWindowState'),
    onDidOpenTerminal: eventOf('window.onDidOpenTerminal'),
    onDidCloseTerminal: eventOf('window.onDidCloseTerminal'),
    onDidChangeActiveTerminal: eventOf('window.onDidChangeActiveTerminal'),
    onDidChangeTerminalState: eventOf('window.onDidChangeTerminalState'),
    onDidChangeTerminalShellIntegration: eventOf(
      'window.onDidChangeTerminalShellIntegration'
    ),
    onDidStartTerminalShellExecution: eventOf(
      'window.onDidStartTerminalShellExecution'
    ),
    onDidEndTerminalShellExecution: eventOf(
      'window.onDidEndTerminalShellExecution'
    ),
    onDidChangeActiveColorTheme: eventOf('window.onDidChangeActiveColorTheme'),
    get activeColorTheme() {
      return { kind: state.env.colorThemeKind ?? 2 }
    }
  }

  // ハンドル確定前に使える遅延プロキシ（createWebviewPanel等）
  function makeDelayedHandle(handlePromise, localInit = {}) {
    let handleId = null
    const queue = []
    const local = { ...localInit }
    handlePromise
      .then((result) => {
        handleId = result?.__handle ?? result
        for (const op of queue.splice(0)) op(handleId)
      })
      .catch((e) => console.error(e))
    const proxy = new Proxy(
      {},
      {
        get(t, prop) {
          if (prop === '__handle') return handleId
          if (typeof prop === 'symbol' || prop === 'then') return undefined
          if (/^onDid/.test(prop) || /^onWill/.test(prop)) {
            return (listener, thisArgs, disposables) => {
              const wrapped = (data) => listener.call(thisArgs, data)
              const subscribeNow = (hid) =>
                request('handleSubscribe', [hid, prop, wrapped]).catch(
                  () => {}
                )
              if (handleId != null) void subscribeNow(handleId)
              else queue.push(subscribeNow)
              const disposable = new Disposable(() => {
                if (handleId != null) {
                  notify('handleUnsubscribe', [handleId, prop])
                }
              })
              disposables?.push(disposable)
              return disposable
            }
          }
          if (prop in local) return local[prop]
          return (...args) => {
            if (handleId != null) {
              return request('handleCall', [handleId, prop, args])
            }
            return handlePromise.then((result) =>
              request('handleCall', [result?.__handle ?? result, prop, args])
            )
          }
        },
        set(t, prop, value) {
          local[prop] = value
          if (handleId != null) notify('handleSet', [handleId, prop, value])
          else queue.push((hid) => notify('handleSet', [hid, prop, value]))
          return true
        }
      }
    )
    return proxy
  }

  function makeDelayedPanel(handlePromise, viewType, title) {
    const panel = makeDelayedHandle(handlePromise, {
      viewType,
      title,
      visible: true,
      active: true,
      viewColumn: 1
    })
    // webviewは遅延ハンドル経由で触れるよう専用プロキシを付ける
    const webviewLocal = { options: {}, html: '', cspSource: "'self'" }
    const webview = new Proxy(
      {},
      {
        get(t, prop) {
          if (typeof prop === 'symbol' || prop === 'then') return undefined
          if (prop === 'onDidReceiveMessage') {
            return (listener, thisArgs, disposables) => {
              const wrapped = (data) => listener.call(thisArgs, data)
              void handlePromise.then((result) =>
                request('handleSubscribe', [
                  result?.__handle ?? result,
                  'webview.onDidReceiveMessage',
                  wrapped
                ])
              ).catch(() => {})
              const disposable = new Disposable(() => {})
              disposables?.push(disposable)
              return disposable
            }
          }
          if (prop === 'postMessage') {
            return (message) =>
              handlePromise.then((result) =>
                request('handleCall', [
                  result?.__handle ?? result,
                  'webview.postMessage',
                  [message]
                ])
              )
          }
          if (prop === 'asWebviewUri') {
            return (uri) => makeWebviewProxy(0).asWebviewUri(uri)
          }
          return webviewLocal[prop]
        },
        set(t, prop, value) {
          webviewLocal[prop] = value
          void handlePromise.then((result) =>
            notify('handleSet', [
              result?.__handle ?? result,
              `webview.${String(prop)}`,
              value
            ])
          )
          return true
        }
      }
    )
    return new Proxy(panel, {
      get(t, prop) {
        if (prop === 'webview') return webview
        return t[prop]
      },
      set(t, prop, value) {
        t[prop] = value
        return true
      }
    })
  }

  const workspace = {
    get workspaceFolders() {
      return state.workspaceFolders
    },
    get name() {
      return state.workspaceName
    },
    get workspaceFile() {
      return state.workspaceFile
    },
    get textDocuments() {
      return state.textDocuments
    },
    get notebookDocuments() {
      return []
    },
    get isTrusted() {
      return true
    },
    get fs() {
      return workspaceFs
    },
    getConfiguration(section, scope) {
      return makeConfiguration(section, scope)
    },
    getWorkspaceFolder(uri) {
      const folders = state.workspaceFolders ?? []
      const target = uri.toString()
      return folders.find((f) => target.startsWith(f.uri.toString()))
    },
    asRelativePath(pathOrUri, includeWorkspaceFolder) {
      const fsPath =
        pathOrUri instanceof Uri ? pathOrUri.fsPath : String(pathOrUri)
      const folders = state.workspaceFolders ?? []
      for (const folder of folders) {
        const base = folder.uri.fsPath
        if (fsPath === base) return includeWorkspaceFolder ? folder.name : ''
        if (fsPath.startsWith(`${base}/`)) {
          const rel = fsPath.slice(base.length + 1)
          return includeWorkspaceFolder && folders.length > 1
            ? `${folder.name}/${rel}`
            : rel
        }
      }
      return fsPath
    },
    openTextDocument(uriOrOptions) {
      return request('openTextDocument', [uriOrOptions])
    },
    findFiles(include, exclude, maxResults, token) {
      return request('findFiles', [include, exclude, maxResults])
    },
    saveAll(includeUntitled) {
      return request('saveAll', [includeUntitled])
    },
    applyEdit(edit, metadata) {
      return request('applyEdit', [edit, metadata])
    },
    registerFileSystemProvider(scheme, provider, options) {
      void request('registerFileSystemProvider', [
        scheme,
        extractProvider(provider),
        options
      ]).catch((e) =>
        console.error(`registerFileSystemProvider ${scheme} failed:`, e)
      )
      return new Disposable(() =>
        notify('unregisterFileSystemProvider', [scheme])
      )
    },
    registerTextDocumentContentProvider(scheme, provider) {
      void request('registerTextDocumentContentProvider', [
        scheme,
        extractProvider(provider)
      ]).catch(() => {})
      return new Disposable(() => {})
    },
    registerNotebookSerializer() {
      throw notImplemented('workspace.registerNotebookSerializer')
    },
    createFileSystemWatcher(globPattern, ignoreCreate, ignoreChange, ignoreDelete) {
      const emitterCreate = new EventEmitter()
      const emitterChange = new EventEmitter()
      const emitterDelete = new EventEmitter()
      void request('createFileSystemWatcher', [
        globPattern,
        {
          onCreate: (uri) => emitterCreate.fire(uri),
          onChange: (uri) => emitterChange.fire(uri),
          onDelete: (uri) => emitterDelete.fire(uri)
        },
        ignoreCreate,
        ignoreChange,
        ignoreDelete
      ]).catch(() => {})
      return {
        ignoreCreateEvents: !!ignoreCreate,
        ignoreChangeEvents: !!ignoreChange,
        ignoreDeleteEvents: !!ignoreDelete,
        onDidCreate: emitterCreate.event,
        onDidChange: emitterChange.event,
        onDidDelete: emitterDelete.event,
        dispose() {}
      }
    },
    onDidChangeConfiguration: (listener, thisArgs, disposables) =>
      subscribe(
        'workspace.onDidChangeConfiguration',
        (event) => {
          // affectsConfigurationはホスト側で判定済みセクション一覧から作る
          const sections = event?.__affectedSections ?? []
          listener.call(thisArgs, {
            affectsConfiguration: (section) =>
              sections.some(
                (s) =>
                  s === section ||
                  s.startsWith(`${section}.`) ||
                  section.startsWith(`${s}.`)
              )
          })
        },
        undefined,
        disposables
      ),
    onDidOpenTextDocument: eventOf('workspace.onDidOpenTextDocument'),
    onDidCloseTextDocument: eventOf('workspace.onDidCloseTextDocument'),
    onDidChangeTextDocument: eventOf('workspace.onDidChangeTextDocument'),
    onWillSaveTextDocument: eventOf('workspace.onWillSaveTextDocument'),
    onDidSaveTextDocument: eventOf('workspace.onDidSaveTextDocument'),
    onDidCreateFiles: eventOf('workspace.onDidCreateFiles'),
    onDidDeleteFiles: eventOf('workspace.onDidDeleteFiles'),
    onDidRenameFiles: eventOf('workspace.onDidRenameFiles'),
    onDidChangeWorkspaceFolders: eventOf(
      'workspace.onDidChangeWorkspaceFolders'
    ),
    onDidGrantWorkspaceTrust: eventOf('workspace.onDidGrantWorkspaceTrust')
  }

  const workspaceFs = {
    readFile: (uri) => request('workspaceFs', ['readFile', uri]),
    writeFile: (uri, content) =>
      request('workspaceFs', ['writeFile', uri, content]),
    stat: (uri) => request('workspaceFs', ['stat', uri]),
    readDirectory: (uri) => request('workspaceFs', ['readDirectory', uri]),
    createDirectory: (uri) => request('workspaceFs', ['createDirectory', uri]),
    delete: (uri, options) => request('workspaceFs', ['delete', uri, options]),
    rename: (source, target, options) =>
      request('workspaceFs', ['rename', source, target, options]),
    copy: (source, target, options) =>
      request('workspaceFs', ['copy', source, target, options]),
    isWritableFileSystem: (scheme) =>
      scheme === 'file' ? true : undefined
  }

  const providerRegistration = (kind) => (selector, provider, ...rest) => {
    void request('registerProvider', [kind, selector, extractProvider(provider), rest]).catch(
      (e) => console.error(`registerProvider ${kind} failed:`, e)
    )
    return new Disposable(() => notify('unregisterProvider', [kind]))
  }

  const languages = {
    registerHoverProvider: providerRegistration('hover'),
    registerCompletionItemProvider: providerRegistration('completion'),
    registerDefinitionProvider: providerRegistration('definition'),
    registerDeclarationProvider: providerRegistration('declaration'),
    registerTypeDefinitionProvider: providerRegistration('typeDefinition'),
    registerImplementationProvider: providerRegistration('implementation'),
    registerReferenceProvider: providerRegistration('references'),
    registerDocumentSymbolProvider: providerRegistration('documentSymbol'),
    registerWorkspaceSymbolProvider: providerRegistration('workspaceSymbol'),
    registerDocumentHighlightProvider:
      providerRegistration('documentHighlight'),
    registerRenameProvider: providerRegistration('rename'),
    registerDocumentFormattingEditProvider:
      providerRegistration('documentFormatting'),
    registerDocumentRangeFormattingEditProvider:
      providerRegistration('documentRangeFormatting'),
    registerOnTypeFormattingEditProvider:
      providerRegistration('onTypeFormatting'),
    registerCodeActionsProvider: providerRegistration('codeActions'),
    registerCodeLensProvider: providerRegistration('codeLens'),
    registerSignatureHelpProvider: providerRegistration('signatureHelp'),
    registerDocumentLinkProvider: providerRegistration('documentLink'),
    registerColorProvider: providerRegistration('color'),
    registerFoldingRangeProvider: providerRegistration('foldingRange'),
    registerSelectionRangeProvider: providerRegistration('selectionRange'),
    registerCallHierarchyProvider: providerRegistration('callHierarchy'),
    registerTypeHierarchyProvider: providerRegistration('typeHierarchy'),
    registerInlayHintsProvider: providerRegistration('inlayHints'),
    registerInlineCompletionItemProvider:
      providerRegistration('inlineCompletion'),
    registerLinkedEditingRangeProvider:
      providerRegistration('linkedEditingRange'),
    registerDocumentSemanticTokensProvider:
      providerRegistration('semanticTokens'),
    registerDocumentRangeSemanticTokensProvider:
      providerRegistration('rangeSemanticTokens'),
    createDiagnosticCollection(name) {
      notify('createDiagnosticCollection', [name])
      const collectionName = name ?? info.id
      return {
        name: collectionName,
        set(uriOrEntries, diagnostics) {
          notify('diagnosticsSet', [collectionName, uriOrEntries, diagnostics])
        },
        delete(uri) {
          notify('diagnosticsDelete', [collectionName, uri])
        },
        clear() {
          notify('diagnosticsClear', [collectionName])
        },
        forEach(callback, thisArg) {
          // ローカル保持していないため何もしない
        },
        get(uri) {
          return undefined
        },
        has(uri) {
          return false
        },
        dispose() {
          notify('diagnosticsDispose', [collectionName])
        }
      }
    },
    getDiagnostics(resource) {
      return request('getDiagnostics', [resource])
    },
    setTextDocumentLanguage(document, languageId) {
      return request('setTextDocumentLanguage', [
        document?.uri ?? document,
        languageId
      ])
    },
    match(selector, document) {
      return request('languagesMatch', [selector, document?.uri])
    },
    getLanguages() {
      return request('getLanguages', [])
    },
    onDidChangeDiagnostics: eventOf('languages.onDidChangeDiagnostics')
  }

  const extensions = {
    get all() {
      return state.extensions.map((ext) => makeExtensionObject(ext))
    },
    getExtension(id) {
      const ext = state.extensions.find(
        (e) => e.id.toLowerCase() === String(id).toLowerCase()
      )
      return ext == null ? undefined : makeExtensionObject(ext)
    },
    onDidChange: eventOf('extensions.onDidChange')
  }

  function makeExtensionObject(ext) {
    return {
      id: ext.id,
      extensionUri: ext.extensionUri ? Uri.parse(ext.extensionUri) : undefined,
      extensionPath: ext.extensionPath,
      isActive: ext.isActive ?? false,
      packageJSON: ext.packageJSON ?? {},
      extensionKind: ext.extensionKind ?? 2,
      exports: ext.id === info.id ? extensionExports : undefined,
      activate: () => request('activateExtension', [ext.id])
    }
  }

  const env = {
    get appName() {
      return state.env.appName ?? 'code-static'
    },
    get appHost() {
      return state.env.appHost ?? 'web'
    },
    get appRoot() {
      return state.env.appRoot
    },
    get uriScheme() {
      return state.env.uriScheme ?? 'code-static'
    },
    get language() {
      return state.language
    },
    get machineId() {
      return state.env.machineId ?? 'code-static'
    },
    get sessionId() {
      return state.env.sessionId ?? 'code-static'
    },
    get remoteName() {
      return undefined
    },
    get shell() {
      return '/bin/sh'
    },
    get uiKind() {
      return UIKind.Web
    },
    get isTelemetryEnabled() {
      return false
    },
    onDidChangeTelemetryEnabled: new EventEmitter().event,
    get isNewAppInstall() {
      return false
    },
    openExternal(target) {
      return request('envOpenExternal', [target])
    },
    asExternalUri(target) {
      return request('envAsExternalUri', [target])
    },
    clipboard: {
      readText: () => request('clipboardReadText', []),
      writeText: (value) => request('clipboardWriteText', [value])
    },
    createTelemetryLogger() {
      return {
        logUsage() {},
        logError() {},
        dispose() {},
        onDidChangeEnableStates: new EventEmitter().event,
        isUsageEnabled: false,
        isErrorsEnabled: false
      }
    }
  }

  const api = {
    version: state.version,
    commands,
    window: windowNs,
    workspace,
    languages,
    extensions,
    env,
    debug: unimplementedNamespace('debug'),
    tasks: unimplementedNamespace('tasks'),
    scm: unimplementedNamespace('scm'),
    comments: unimplementedNamespace('comments'),
    notebooks: unimplementedNamespace('notebooks'),
    authentication: unimplementedNamespace('authentication'),
    chat: unimplementedNamespace('chat'),
    lm: unimplementedNamespace('lm'),
    tests: unimplementedNamespace('tests'),
    l10n: {
      t: (message, ...args) => {
        let text = typeof message === 'string' ? message : message?.message ?? ''
        args.forEach((arg, i) => {
          text = text.replace(`{${i}}`, String(arg))
        })
        return text
      },
      bundle: undefined,
      uri: undefined
    },
    Disposable,
    EventEmitter,
    Uri,
    Position,
    Range,
    Selection,
    Location,
    CancellationTokenSource,
    MarkdownString,
    SnippetString,
    ThemeIcon,
    ThemeColor,
    TreeItem,
    RelativePattern,
    Diagnostic,
    DiagnosticRelatedInformation,
    Hover,
    CompletionItem,
    CompletionList,
    TextEdit,
    WorkspaceEdit,
    CodeLens,
    DocumentSymbol,
    SymbolInformation,
    DocumentHighlight,
    SignatureHelp,
    SignatureInformation,
    ParameterInformation,
    CodeAction,
    CodeActionKind,
    FileSystemError,
    FileType,
    FileChangeType,
    DiagnosticSeverity,
    DiagnosticTag,
    ViewColumn,
    StatusBarAlignment,
    TreeItemCollapsibleState,
    ProgressLocation,
    ConfigurationTarget,
    ExtensionMode,
    UIKind,
    ColorThemeKind,
    EndOfLine,
    TextEditorRevealType,
    TextEditorSelectionChangeKind,
    SymbolKind,
    CompletionItemKind,
    CompletionTriggerKind,
    DocumentHighlightKind,
    SignatureHelpTriggerKind,
    CodeActionTriggerKind,
    TaskScope,
    ShellQuoting,
    InputBoxValidationSeverity,
    QuickPickItemKind,
    NotebookCellKind,
    ExtensionKind,
    TextDocumentSaveReason,
    LanguageStatusSeverity,
    InlayHintKind,
    InlineCompletionTriggerKind,
    PortAutoForwardAction,
    TerminalExitReason,
    TerminalLocation,
    TerminalShellExecutionCommandLineConfidence,
    FilePermission,
    SyntaxTokenType,
    StandardTokenType,
    ColorFormat,
    CommentMode,
    CommentThreadState,
    CommentThreadCollapsibleState,
    TestRunProfileKind,
    DebugConsoleMode,
    DebugConfigurationProviderTriggerKind,
    SourceControlInputBoxValidationType,
    ChatLocation,
    LanguageModelChatMessageRole,
    McpServerTransportType
  }

  // --- 有効化ブートストラップ（ホスト生成コードから呼ばれる） ---
  api.__init = async () => {
    const bootstrap = await request('bootstrap', [])
    applyState(bootstrap)
    api.version = state.version
    return bootstrap
  }
  api.__createContext = () => {
    const extensionUri = Uri.file(info.extensionPath)
    const globalStoragePath = `${info.extensionPath}/../.storage/${info.id}`
    context = {
      subscriptions: [],
      extensionUri,
      extensionPath: info.extensionPath,
      asAbsolutePath: (relativePath) =>
        `${info.extensionPath}/${String(relativePath).replace(/^\.\//, '')}`,
      storageUri: Uri.file(globalStoragePath),
      storagePath: globalStoragePath,
      globalStorageUri: Uri.file(globalStoragePath),
      globalStoragePath,
      logUri: Uri.file(`${globalStoragePath}/logs`),
      logPath: `${globalStoragePath}/logs`,
      extensionMode: ExtensionMode.Production,
      globalState: makeMemento(state.globalState, 'global'),
      workspaceState: makeMemento(state.workspaceState, 'workspace'),
      secrets: {
        get: (key) => request('secretsGet', [key]),
        store: (key, value) => request('secretsStore', [key, value]),
        delete: (key) => request('secretsDelete', [key]),
        onDidChange: eventOf('secrets.onDidChange')
      },
      environmentVariableCollection: {
        persistent: true,
        description: undefined,
        replace() {},
        append() {},
        prepend() {},
        get() {
          return undefined
        },
        forEach() {},
        delete() {},
        clear() {},
        getScoped() {
          return this
        },
        [Symbol.iterator]: function* () {}
      },
      extension: makeExtensionObject({
        id: info.id,
        extensionUri: extensionUri.toString(),
        extensionPath: info.extensionPath,
        isActive: true,
        packageJSON: info.manifest
      }),
      languageModelAccessInformation: {
        onDidChange: new EventEmitter().event,
        canSendRequest: () => undefined
      }
    }
    return context
  }
  api.__activated = (exportsValue) => {
    extensionExports = exportsValue
    notify('activated', [])
  }
  api.__setDeactivate = (fn) => {
    deactivateHandler = async () => {
      try {
        await fn?.()
      } catch (e) {
        console.error(e)
      }
      for (const d of context?.subscriptions ?? []) {
        try {
          d?.dispose?.()
        } catch {}
      }
      notify('deactivated', [])
    }
  }
  api.__activationFailed = (error) => {
    notify('activationFailed', [
      error instanceof Error ? error.stack ?? error.message : String(error)
    ])
  }

  return api
}
