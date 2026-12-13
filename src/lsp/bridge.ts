// LSPサーバ1つ分のセッション管理と、LSP⇄VSCode APIの変換。
// 診断・補完・hover・定義ジャンプ・シグネチャヘルプを橋渡しする。
import * as vscode from 'vscode'
import { LspClient, type LspTransport } from './client'

export type LspServerState = 'stopped' | 'starting' | 'running' | 'error'

export interface StartedServer {
  transport: LspTransport
  initializationOptions?: unknown
  /** workspace/configuration リクエストへの応答（section名→設定オブジェクト） */
  configuration?: (section: string | undefined) => unknown
  /** 開いていないファイルの変更をサーバFSへ反映する（clangd用。Pyrightは未対応） */
  onFileChanged?: (path: string, type: 'created' | 'changed' | 'deleted') => Promise<void>
  /** didOpen前にサーバFSへ実体を置く（後からマウントされた/mnt配下等。clangd用） */
  onDocumentOpen?: (path: string, text: string) => void
  dispose(): void
}

export interface LspServerDefinition {
  id: string
  displayName: string
  languageIds: string[]
  /** ファイル変更通知の対象拡張子 */
  fileExtensions: string[]
  start(onProgress: (message: string) => void): Promise<StartedServer>
}

interface LspPosition {
  line: number
  character: number
}
interface LspRange {
  start: LspPosition
  end: LspPosition
}
interface LspDiagnostic {
  range: LspRange
  severity?: number
  code?: string | number | { value: string | number }
  source?: string
  message: string
  tags?: number[]
}

function toVscodeRange(range: LspRange): vscode.Range {
  return new vscode.Range(
    range.start.line,
    range.start.character,
    range.end.line,
    range.end.character
  )
}

function toVscodeDiagnostic(d: LspDiagnostic): vscode.Diagnostic {
  const severity =
    d.severity === 1
      ? vscode.DiagnosticSeverity.Error
      : d.severity === 2
        ? vscode.DiagnosticSeverity.Warning
        : d.severity === 3
          ? vscode.DiagnosticSeverity.Information
          : vscode.DiagnosticSeverity.Hint
  const diagnostic = new vscode.Diagnostic(toVscodeRange(d.range), d.message, severity)
  if (d.source != null) diagnostic.source = d.source
  if (d.code != null) {
    diagnostic.code = typeof d.code === 'object' ? d.code.value : d.code
  }
  if (d.tags != null) {
    diagnostic.tags = d.tags
      .map((tag) =>
        tag === 1
          ? vscode.DiagnosticTag.Unnecessary
          : tag === 2
            ? vscode.DiagnosticTag.Deprecated
            : null
      )
      .filter((tag): tag is vscode.DiagnosticTag => tag != null)
  }
  return diagnostic
}

const COMPLETION_KINDS: Record<number, vscode.CompletionItemKind> = {
  1: vscode.CompletionItemKind.Text,
  2: vscode.CompletionItemKind.Method,
  3: vscode.CompletionItemKind.Function,
  4: vscode.CompletionItemKind.Constructor,
  5: vscode.CompletionItemKind.Field,
  6: vscode.CompletionItemKind.Variable,
  7: vscode.CompletionItemKind.Class,
  8: vscode.CompletionItemKind.Interface,
  9: vscode.CompletionItemKind.Module,
  10: vscode.CompletionItemKind.Property,
  11: vscode.CompletionItemKind.Unit,
  12: vscode.CompletionItemKind.Value,
  13: vscode.CompletionItemKind.Enum,
  14: vscode.CompletionItemKind.Keyword,
  15: vscode.CompletionItemKind.Snippet,
  16: vscode.CompletionItemKind.Color,
  17: vscode.CompletionItemKind.File,
  18: vscode.CompletionItemKind.Reference,
  19: vscode.CompletionItemKind.Folder,
  20: vscode.CompletionItemKind.EnumMember,
  21: vscode.CompletionItemKind.Constant,
  22: vscode.CompletionItemKind.Struct,
  23: vscode.CompletionItemKind.Event,
  24: vscode.CompletionItemKind.Operator,
  25: vscode.CompletionItemKind.TypeParameter
}

type MarkupContent = { kind: string; value: string }

function toMarkdown(content: unknown): vscode.MarkdownString | undefined {
  if (content == null) return undefined
  if (typeof content === 'string') return new vscode.MarkdownString(content)
  if (Array.isArray(content)) {
    const parts = content
      .map((part) => toMarkdown(part)?.value)
      .filter((part): part is string => part != null && part !== '')
    return parts.length > 0 ? new vscode.MarkdownString(parts.join('\n\n')) : undefined
  }
  const markup = content as Partial<MarkupContent> & { language?: string }
  if (typeof markup.value === 'string') {
    if (markup.language != null) {
      return new vscode.MarkdownString(
        '```' + markup.language + '\n' + markup.value + '\n```'
      )
    }
    return new vscode.MarkdownString(markup.value)
  }
  return undefined
}

interface LspCompletionItem {
  label: string | { label: string }
  kind?: number
  detail?: string
  documentation?: unknown
  sortText?: string
  filterText?: string
  insertText?: string
  insertTextFormat?: number
  textEdit?: { range: LspRange; newText: string } | { insert: LspRange; replace: LspRange; newText: string }
  additionalTextEdits?: { range: LspRange; newText: string }[]
  commitCharacters?: string[]
  preselect?: boolean
  tags?: number[]
}

function toVscodeCompletionItem(item: LspCompletionItem): vscode.CompletionItem {
  const label = typeof item.label === 'string' ? item.label : item.label.label
  const completion = new vscode.CompletionItem(
    label,
    item.kind != null ? COMPLETION_KINDS[item.kind] : undefined
  )
  completion.detail = item.detail
  completion.documentation = toMarkdown(item.documentation)
  completion.sortText = item.sortText
  completion.filterText = item.filterText
  completion.preselect = item.preselect
  if (item.commitCharacters != null) completion.commitCharacters = item.commitCharacters
  if (item.tags?.includes(1)) completion.tags = [vscode.CompletionItemTag.Deprecated]

  const insertText = item.textEdit?.newText ?? item.insertText
  if (insertText != null) {
    completion.insertText =
      item.insertTextFormat === 2 ? new vscode.SnippetString(insertText) : insertText
  }
  if (item.textEdit != null) {
    if ('range' in item.textEdit) {
      completion.range = toVscodeRange(item.textEdit.range)
    } else {
      completion.range = {
        inserting: toVscodeRange(item.textEdit.insert),
        replacing: toVscodeRange(item.textEdit.replace)
      }
    }
  }
  if (item.additionalTextEdits != null) {
    completion.additionalTextEdits = item.additionalTextEdits.map(
      (edit) => new vscode.TextEdit(toVscodeRange(edit.range), edit.newText)
    )
  }
  return completion
}

/** VSCode側へ登録するセマンティックトークンlegend（サーバ側legendから変換する）。 */
export const SEMANTIC_TOKEN_TYPES = [
  'namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter',
  'parameter', 'variable', 'property', 'enumMember', 'event', 'function',
  'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number',
  'regexp', 'operator', 'decorator', 'module', 'label'
]
export const SEMANTIC_TOKEN_MODIFIERS = [
  'declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract',
  'async', 'modification', 'documentation', 'defaultLibrary'
]

interface SemanticTokensLegend {
  tokenTypes: string[]
  tokenModifiers: string[]
}

export function isSupportedDocument(
  definition: LspServerDefinition,
  document: vscode.TextDocument
): boolean {
  return (
    document.uri.scheme === 'file' &&
    definition.languageIds.includes(document.languageId) &&
    /^\/(workspace|home|mnt)(\/|$)/.test(document.uri.path)
  )
}

export class LspSession {
  state: LspServerState = 'stopped'
  lastError: string | null = null
  onStateChange: ((state: LspServerState, detail?: string) => void) | null = null

  private client: LspClient | null = null
  private started: StartedServer | null = null
  private startPromise: Promise<void> | null = null
  /** stop/disposeで進める世代。起動await中に止められたら結果を捨てる */
  private generation = 0
  private disposed = false
  private diagnostics: vscode.DiagnosticCollection
  /** サーバがinitializeで申告したsemantic tokens legend（未対応ならnull） */
  private semanticLegend: SemanticTokensLegend | null = null
  private semanticRefreshEmitter = new vscode.EventEmitter<void>()
  /** サーバ起動完了・refresh要求時に発火（プロバイダ再取得用） */
  readonly onDidChangeSemanticTokens = this.semanticRefreshEmitter.event
  private openDocs = new Map<string, number>() // uri -> version
  private changeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private output: vscode.OutputChannel

  constructor(private definition: LspServerDefinition) {
    this.diagnostics = vscode.languages.createDiagnosticCollection(definition.id)
    this.output = vscode.window.createOutputChannel(`Browser IDE ${definition.displayName}`)
  }

  private setState(state: LspServerState, detail?: string): void {
    this.state = state
    this.onStateChange?.(state, detail)
  }

  get running(): boolean {
    return this.state === 'running' && this.client != null
  }

  async ensureStarted(): Promise<void> {
    if (this.running) return
    if (this.startPromise != null) return this.startPromise
    this.startPromise = this.start().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async start(): Promise<void> {
    this.setState('starting')
    this.lastError = null
    const generation = this.generation
    const startedAt = Date.now()
    try {
      const started = await this.definition.start((message) =>
        this.setState('starting', message)
      )
      if (generation !== this.generation || this.disposed) {
        // 起動中にstop/disposeされた: Workerを落として復活させない
        started.dispose()
        return
      }
      this.started = started
      const client = new LspClient(started.transport)
      this.client = client

      client.onNotification<{ uri: string; diagnostics: LspDiagnostic[] }>(
        'textDocument/publishDiagnostics',
        (params) => {
          this.diagnostics.set(
            vscode.Uri.parse(params.uri),
            params.diagnostics.map(toVscodeDiagnostic)
          )
        }
      )
      client.onNotification<{ type: number; message: string }>(
        'window/logMessage',
        (params) => this.output.appendLine(params.message)
      )
      client.onNotification<{ type: number; message: string }>(
        'window/showMessage',
        (params) => this.output.appendLine(params.message)
      )
      client.onRequest<{ items: { section?: string }[] }>(
        'workspace/configuration',
        (params) =>
          (params.items ?? []).map((item) =>
            started.configuration != null ? started.configuration(item.section) : {}
          )
      )
      client.onRequest('client/registerCapability', () => null)
      client.onRequest('client/unregisterCapability', () => null)
      client.onRequest('window/workDoneProgress/create', () => null)
      client.onRequest('workspace/applyEdit', () => ({ applied: false }))
      client.onRequest('window/showMessageRequest', () => null)
      client.onRequest('workspace/semanticTokens/refresh', () => {
        this.semanticRefreshEmitter.fire()
        return null
      })

      const folders = vscode.workspace.workspaceFolders ?? []
      const initializeResult = await client.request<{
        capabilities?: {
          semanticTokensProvider?: { legend?: SemanticTokensLegend }
        }
      }>(
        'initialize',
        {
          processId: null,
          rootUri: folders[0]?.uri.toString() ?? 'file:///workspace',
          workspaceFolders: folders.map((folder) => ({
            uri: folder.uri.toString(),
            name: folder.name
          })),
          capabilities: {
            textDocument: {
              synchronization: { willSave: false, didSave: true },
              publishDiagnostics: { tagSupport: { valueSet: [1, 2] } },
              completion: {
                completionItem: {
                  snippetSupport: true,
                  commitCharactersSupport: true,
                  documentationFormat: ['markdown', 'plaintext'],
                  deprecatedSupport: true,
                  preselectSupport: true,
                  tagSupport: { valueSet: [1] }
                },
                contextSupport: true
              },
              hover: { contentFormat: ['markdown', 'plaintext'] },
              definition: { linkSupport: true },
              semanticTokens: {
                dynamicRegistration: false,
                requests: { full: true, range: false },
                tokenTypes: SEMANTIC_TOKEN_TYPES,
                tokenModifiers: SEMANTIC_TOKEN_MODIFIERS,
                formats: ['relative'],
                overlappingTokenSupport: false,
                multilineTokenSupport: false,
                serverCancelSupport: false,
                augmentsSyntaxTokens: true
              },
              signatureHelp: {
                signatureInformation: {
                  documentationFormat: ['markdown', 'plaintext'],
                  parameterInformation: { labelOffsetSupport: true },
                  activeParameterSupport: true
                },
                contextSupport: true
              }
            },
            workspace: {
              configuration: true,
              semanticTokens: { refreshSupport: true },
              workspaceFolders: true,
              didChangeWatchedFiles: { dynamicRegistration: false }
            }
          },
          initializationOptions: started.initializationOptions
        },
        180000
      )
      if (generation !== this.generation || this.disposed) {
        this.disposeClient()
        return
      }
      this.semanticLegend =
        initializeResult?.capabilities?.semanticTokensProvider?.legend ?? null
      client.notify('initialized', {})
      // 起動時点で開いている対象ドキュメントを同期する
      for (const document of vscode.workspace.textDocuments) {
        if (isSupportedDocument(this.definition, document)) this.didOpen(document)
      }
      this.output.appendLine(
        `${this.definition.displayName} 起動完了 (${Date.now() - startedAt}ms)`
      )
      this.setState('running')
      this.semanticRefreshEmitter.fire()
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.output.appendLine(`起動失敗: ${this.lastError}`)
      this.disposeClient()
      this.setState('error', this.lastError)
      throw error
    }
  }

  private disposeClient(): void {
    this.client?.dispose()
    this.client = null
    this.started?.dispose()
    this.started = null
    this.openDocs.clear()
    for (const timer of this.changeTimers.values()) clearTimeout(timer)
    this.changeTimers.clear()
    this.diagnostics.clear()
    this.semanticLegend = null
  }

  async restart(): Promise<void> {
    if (this.client != null) {
      try {
        await this.client.request('shutdown', null, 3000)
        this.client.notify('exit', null)
      } catch {
        // 応答が無くてもWorkerごと落とす
      }
    }
    this.disposeClient()
    this.setState('stopped')
    await this.ensureStarted()
  }

  stop(): void {
    this.generation++
    this.disposeClient()
    this.setState('stopped')
  }

  /** 拡張無効化時の完全な後始末（診断・出力チャネルも消す）。 */
  dispose(): void {
    this.disposed = true
    this.stop()
    this.diagnostics.dispose()
    this.output.dispose()
    this.semanticRefreshEmitter.dispose()
    this.onStateChange = null
  }

  // --- ドキュメント同期 ---

  didOpen(document: vscode.TextDocument): void {
    if (this.client == null) return
    const uri = document.uri.toString()
    if (this.openDocs.has(uri)) return
    this.openDocs.set(uri, document.version)
    this.started?.onDocumentOpen?.(document.uri.path, document.getText())
    this.client.notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: document.languageId,
        version: document.version,
        text: document.getText()
      }
    })
  }

  didChange(document: vscode.TextDocument): void {
    if (this.client == null) return
    const uri = document.uri.toString()
    if (!this.openDocs.has(uri)) {
      this.didOpen(document)
      return
    }
    const existing = this.changeTimers.get(uri)
    if (existing != null) clearTimeout(existing)
    this.changeTimers.set(
      uri,
      setTimeout(() => this.flushChange(document), 250)
    )
  }

  /** 補完等のリクエスト前に未送信の変更を送る。 */
  flushChange(document: vscode.TextDocument): void {
    const uri = document.uri.toString()
    const timer = this.changeTimers.get(uri)
    if (timer != null) {
      clearTimeout(timer)
      this.changeTimers.delete(uri)
    }
    if (this.client == null || !this.openDocs.has(uri)) return
    if (this.openDocs.get(uri) === document.version) return
    this.openDocs.set(uri, document.version)
    this.client.notify('textDocument/didChange', {
      textDocument: { uri, version: document.version },
      contentChanges: [{ text: document.getText() }]
    })
  }

  didClose(document: vscode.TextDocument): void {
    const uri = document.uri.toString()
    const timer = this.changeTimers.get(uri)
    if (timer != null) {
      clearTimeout(timer)
      this.changeTimers.delete(uri)
    }
    if (this.client == null || !this.openDocs.delete(uri)) return
    this.client.notify('textDocument/didClose', { textDocument: { uri } })
    this.diagnostics.delete(document.uri)
  }

  didSave(document: vscode.TextDocument): void {
    if (this.client == null) return
    this.flushChange(document)
    this.client.notify('textDocument/didSave', {
      textDocument: { uri: document.uri.toString() },
      text: document.getText()
    })
  }

  /** 開いていないファイルの作成/変更/削除をサーバへ伝える。 */
  async fileChanged(
    path: string,
    type: 'created' | 'changed' | 'deleted'
  ): Promise<void> {
    if (this.client == null) return
    const uri = vscode.Uri.file(path).toString()
    if (this.openDocs.has(uri)) return
    await this.started?.onFileChanged?.(path, type).catch(() => {})
    this.client.notify('workspace/didChangeWatchedFiles', {
      changes: [
        {
          uri,
          type: type === 'created' ? 1 : type === 'changed' ? 2 : 3
        }
      ]
    })
  }

  // --- 言語機能リクエスト ---

  private async request<T>(
    document: vscode.TextDocument,
    method: string,
    params: Record<string, unknown>
  ): Promise<T | null> {
    try {
      await this.ensureStarted()
    } catch {
      return null
    }
    if (this.client == null) return null
    if (!this.openDocs.has(document.uri.toString())) this.didOpen(document)
    this.flushChange(document)
    try {
      return await this.client.request<T>(
        method,
        {
          textDocument: { uri: document.uri.toString() },
          ...params
        },
        120000
      )
    } catch (error) {
      this.output.appendLine(
        `${method} 失敗: ${error instanceof Error ? error.message : String(error)}`
      )
      return null
    }
  }

  async completion(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.CompletionContext
  ): Promise<vscode.CompletionList | null> {
    const result = await this.request<
      { items: LspCompletionItem[]; isIncomplete?: boolean } | LspCompletionItem[] | null
    >(document, 'textDocument/completion', {
      position: { line: position.line, character: position.character },
      context: {
        triggerKind:
          context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter
            ? 2
            : context.triggerKind ===
                vscode.CompletionTriggerKind.TriggerForIncompleteCompletions
              ? 3
              : 1,
        triggerCharacter: context.triggerCharacter
      }
    })
    if (result == null) return null
    const items = Array.isArray(result) ? result : result.items
    return new vscode.CompletionList(
      items.map(toVscodeCompletionItem),
      Array.isArray(result) ? false : (result.isIncomplete ?? false)
    )
  }

  async hover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Hover | null> {
    const result = await this.request<{
      contents: unknown
      range?: LspRange
    } | null>(document, 'textDocument/hover', {
      position: { line: position.line, character: position.character }
    })
    if (result == null) return null
    const markdown = toMarkdown(result.contents)
    if (markdown == null) return null
    return new vscode.Hover(
      markdown,
      result.range != null ? toVscodeRange(result.range) : undefined
    )
  }

  async definitionAt(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<vscode.Definition | vscode.LocationLink[] | null> {
    const result = await this.request<
      | { uri: string; range: LspRange }
      | { targetUri: string; targetRange: LspRange; targetSelectionRange: LspRange; originSelectionRange?: LspRange }[]
      | { uri: string; range: LspRange }[]
      | null
    >(document, 'textDocument/definition', {
      position: { line: position.line, character: position.character }
    })
    if (result == null) return null
    const list = Array.isArray(result) ? result : [result]
    return list.map((entry) => {
      if ('targetUri' in entry) {
        return {
          targetUri: vscode.Uri.parse(entry.targetUri),
          targetRange: toVscodeRange(entry.targetRange),
          targetSelectionRange: toVscodeRange(entry.targetSelectionRange),
          originSelectionRange:
            entry.originSelectionRange != null
              ? toVscodeRange(entry.originSelectionRange)
              : undefined
        } satisfies vscode.LocationLink
      }
      return new vscode.Location(vscode.Uri.parse(entry.uri), toVscodeRange(entry.range))
    }) as vscode.Definition | vscode.LocationLink[]
  }

  async signatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.SignatureHelpContext
  ): Promise<vscode.SignatureHelp | null> {
    const result = await this.request<{
      signatures: {
        label: string
        documentation?: unknown
        parameters?: { label: string | [number, number]; documentation?: unknown }[]
        activeParameter?: number
      }[]
      activeSignature?: number
      activeParameter?: number
    } | null>(document, 'textDocument/signatureHelp', {
      position: { line: position.line, character: position.character },
      context: {
        triggerKind:
          context.triggerKind === vscode.SignatureHelpTriggerKind.TriggerCharacter
            ? 2
            : context.triggerKind === vscode.SignatureHelpTriggerKind.ContentChange
              ? 3
              : 1,
        triggerCharacter: context.triggerCharacter,
        isRetrigger: context.isRetrigger,
        activeSignatureHelp: undefined
      }
    })
    if (result == null || result.signatures.length === 0) return null
    const help = new vscode.SignatureHelp()
    help.signatures = result.signatures.map((signature) => {
      const info = new vscode.SignatureInformation(
        signature.label,
        toMarkdown(signature.documentation)
      )
      info.parameters = (signature.parameters ?? []).map(
        (parameter) =>
          new vscode.ParameterInformation(
            parameter.label,
            toMarkdown(parameter.documentation)
          )
      )
      if (signature.activeParameter != null) info.activeParameter = signature.activeParameter
      return info
    })
    help.activeSignature = result.activeSignature ?? 0
    help.activeParameter = result.activeParameter ?? 0
    return help
  }

  /**
   * セマンティックトークン（変数・引数・関数等の色分け）。
   * TextMate文法は通常の変数参照にスコープを付けないため、
   * これが無いとPythonの変数が既定色（白）になる。
   */
  async semanticTokens(
    document: vscode.TextDocument
  ): Promise<vscode.SemanticTokens | null> {
    const result = await this.request<{ data: number[] } | null>(
      document,
      'textDocument/semanticTokens/full',
      {}
    )
    if (result == null || this.semanticLegend == null) return null
    const serverTypes = this.semanticLegend.tokenTypes
    const serverModifiers = this.semanticLegend.tokenModifiers
    // サーバlegend → 登録legendへ変換しつつ、未知タイプを落として再符号化する
    const out: number[] = []
    let line = 0
    let char = 0
    let prevLine = 0
    let prevChar = 0
    const data = result.data
    for (let i = 0; i + 4 < data.length; i += 5) {
      const deltaLine = data[i]
      const deltaChar = data[i + 1]
      const length = data[i + 2]
      const typeIndex = data[i + 3]
      const modifierBits = data[i + 4]
      line += deltaLine
      char = deltaLine === 0 ? char + deltaChar : deltaChar
      const typeName = serverTypes[typeIndex]
      const mappedType = SEMANTIC_TOKEN_TYPES.indexOf(typeName)
      if (mappedType === -1 || length === 0) continue
      let mappedModifiers = 0
      for (let bit = 0; bit < serverModifiers.length; bit++) {
        if ((modifierBits & (1 << bit)) === 0) continue
        const mapped = SEMANTIC_TOKEN_MODIFIERS.indexOf(serverModifiers[bit])
        if (mapped !== -1) mappedModifiers |= 1 << mapped
      }
      out.push(
        line - prevLine,
        line === prevLine ? char - prevChar : char,
        length,
        mappedType,
        mappedModifiers
      )
      prevLine = line
      prevChar = char
    }
    return new vscode.SemanticTokens(new Uint32Array(out))
  }
}
