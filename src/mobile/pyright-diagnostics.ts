// スマホ版の診断のみLSPセッション（段階3: Pyright先行）。
//
// bridge.ts（VSCode APIへの変換・補完/hover/定義ジャンプ等）は使わず、
// LspClient + pyrightDefinition の上に診断コールバックとドキュメント
// 同期だけの薄い層を置く。Pyright本体（Worker取得・仮想FS初期投入・
// configuration応答）はIDE本体と共通の pyright.ts をそのまま使う。
// 設定読み取りは config-reader.ts 経由で、スマホ版はreader未登録のため
// typeCheckingMode=standard / PySide6スタブなしの既定で起動する。
//
// - .py/.pyiを開いた時だけ遅延起動する（同時1サーバ）
// - 解析範囲は pyright.ts の configuration が diagnosticMode:
//   openFilesOnly のため、開いたファイルだけに診断が出る
// - 編集はデバウンスして全文didChange、保存時はflush+didSave
// - 別言語ファイルへ切り替えたら3分のアイドルで停止する
//   （開いた.pyは疑似オープンのまま残し、import解決の対象にする。
//   IDE本体の syncUnopenedFiles と同じ扱い）
// - Pyright WorkerはSharedArrayBuffer不要のため、SAB不可の縮退動作
//   （?nosab=1）でも診断は動く
import { LspClient } from '../lsp/client'
import type { StartedServer } from '../lsp/bridge'
import { REAL_WORKSPACE_DIR, WORKSPACE_DIR } from '../core/vfs'

export interface MobileDiagnostic {
  /** 0始まり */
  line: number
  character: number
  endLine: number
  endCharacter: number
  /** LSP DiagnosticSeverity: 1=Error 2=Warning 3=Information 4=Hint */
  severity: number
  message: string
  code?: string
  source?: string
}

export type DiagnosticsState = 'stopped' | 'starting' | 'running' | 'error'

export interface DiagnosticsCallbacks {
  onState(state: DiagnosticsState, detail?: string): void
  /** pathはエディタ側の実パス（/home/user/workspace/...等） */
  onDiagnostics(path: string, diagnostics: MobileDiagnostic[]): void
}

const IDLE_SHUTDOWN_MS = 3 * 60_000
const CHANGE_DEBOUNCE_MS = 300

export function isPythonPath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.endsWith('.py') || lower.endsWith('.pyi')
}

/** bridge.ts の toServerPath と同じ写像（実体→/workspace）。 */
function toServerPath(path: string): string {
  if (path === REAL_WORKSPACE_DIR || path.startsWith(`${REAL_WORKSPACE_DIR}/`)) {
    return WORKSPACE_DIR + path.slice(REAL_WORKSPACE_DIR.length)
  }
  return path
}

function toEditorPath(serverPath: string): string {
  if (serverPath === WORKSPACE_DIR || serverPath.startsWith(`${WORKSPACE_DIR}/`)) {
    return REAL_WORKSPACE_DIR + serverPath.slice(WORKSPACE_DIR.length)
  }
  return serverPath
}

function pathToUri(path: string): string {
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`
}

function uriToPath(uri: string): string | null {
  try {
    return decodeURIComponent(new URL(uri).pathname)
  } catch {
    return null
  }
}

interface LspDiagnosticParams {
  uri: string
  diagnostics: Array<{
    range: {
      start: { line: number; character: number }
      end: { line: number; character: number }
    }
    severity?: number
    code?: string | number | { value: string | number }
    source?: string
    message: string
  }>
}

interface OpenDoc {
  /** エディタ側の実パス */
  path: string
  version: number
  /** サーバへ送信済みの最新テキスト */
  sentText: string
  /** デバウンス中の未送信テキスト */
  pendingText: string | null
  timer: ReturnType<typeof setTimeout> | null
}

export class PyrightDiagnostics {
  state: DiagnosticsState = 'stopped'
  lastError: string | null = null
  /** 起動開始からinitialize完了までの所要（検証用。未起動はnull） */
  lastStartMs: number | null = null

  private client: LspClient | null = null
  private started: StartedServer | null = null
  private startPromise: Promise<void> | null = null
  /** stopで進める世代。起動await中に止められたら結果を捨てる */
  private generation = 0
  /** server uri -> 開いている（疑似オープン含む）ドキュメント */
  private openDocs = new Map<string, OpenDoc>()
  /** 現在エディタで開いている.pyのserver uri（別言語表示中はnull） */
  private activeUri: string | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private diagnosticsByUri = new Map<string, MobileDiagnostic[]>()

  constructor(private callbacks: DiagnosticsCallbacks) {}

  diagnosticsFor(path: string): MobileDiagnostic[] {
    return this.diagnosticsByUri.get(pathToUri(toServerPath(path))) ?? []
  }

  /**
   * .py/.pyiを開いた（切り替えた）ときに呼ぶ。未起動なら遅延起動し、
   * 起動失敗後の再オープンでは再試行する。
   */
  openDocument(path: string, text: string): void {
    if (!isPythonPath(path)) {
      this.setInactive()
      return
    }
    this.clearIdleTimer()
    const uri = pathToUri(toServerPath(path))
    this.activeUri = uri
    const existing = this.openDocs.get(uri)
    if (existing != null) {
      // 疑似オープンのまま残っていたファイル: 内容を同期し直す
      existing.path = path
      this.queueChange(uri, text, true)
    } else {
      this.openDocs.set(uri, {
        path,
        version: 1,
        sentText: text,
        pendingText: null,
        timer: null
      })
      if (this.state === 'running') this.sendDidOpen(uri, text)
    }
    if (this.state === 'stopped' || this.state === 'error') {
      void this.start().catch(() => {})
    }
  }

  /** 編集のたびに呼ぶ（デバウンスして全文didChange）。 */
  changeDocument(path: string, text: string): void {
    if (!isPythonPath(path)) return
    // 起動失敗後は打鍵のたびに再試行しない（再オープン/再試行ボタンで）
    if (this.state === 'error') return
    const uri = pathToUri(toServerPath(path))
    if (!this.openDocs.has(uri)) {
      this.openDocument(path, text)
      return
    }
    this.queueChange(uri, text, false)
  }

  /** 保存時に呼ぶ（未送信の変更をflushしてdidSave）。 */
  saveDocument(path: string, text: string): void {
    if (!isPythonPath(path)) return
    const uri = pathToUri(toServerPath(path))
    const doc = this.openDocs.get(uri)
    if (doc == null) {
      this.openDocument(path, text)
      return
    }
    this.flushChange(uri, text)
    if (this.state === 'running' && this.client != null) {
      this.client.notify('textDocument/didSave', {
        textDocument: { uri },
        text
      })
    }
  }

  /** 別言語ファイル表示・ファイル削除などで.pyが前面でなくなった。 */
  setInactive(): void {
    this.activeUri = null
    this.armIdleTimer()
  }

  /** 起動失敗時の明示再試行（診断パネルの再試行ボタン）。 */
  retry(path: string, text: string): void {
    if (this.state === 'starting' || this.state === 'running') return
    this.state = 'stopped'
    this.lastError = null
    this.openDocument(path, text)
  }

  stop(): void {
    this.generation++
    this.clearIdleTimer()
    this.disposeClient()
    this.setState('stopped')
  }

  private setState(state: DiagnosticsState, detail?: string): void {
    this.state = state
    this.callbacks.onState(state, detail)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer != null) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    if (this.state !== 'running' && this.state !== 'starting') return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      // .pyが前面に戻っていたら止めない
      if (this.activeUri == null) this.stop()
    }, IDLE_SHUTDOWN_MS)
  }

  private queueChange(uri: string, text: string, immediate: boolean): void {
    const doc = this.openDocs.get(uri)
    if (doc == null) return
    doc.pendingText = text
    if (doc.timer != null) clearTimeout(doc.timer)
    doc.timer = null
    if (immediate) {
      this.flushChange(uri)
    } else {
      doc.timer = setTimeout(() => {
        doc.timer = null
        this.flushChange(uri)
      }, CHANGE_DEBOUNCE_MS)
    }
  }

  private flushChange(uri: string, text?: string): void {
    const doc = this.openDocs.get(uri)
    if (doc == null) return
    if (doc.timer != null) clearTimeout(doc.timer)
    doc.timer = null
    const next = text ?? doc.pendingText
    doc.pendingText = null
    if (next == null || next === doc.sentText) return
    doc.sentText = next
    doc.version++
    if (this.state !== 'running' || this.client == null) return
    // 全文didChange（rangeなし）。basedpyrightは増分申告でも全文置換を
    // 受ける。スマホの単一ファイル編集では差分計算より単純さを取る
    this.client.notify('textDocument/didChange', {
      textDocument: { uri, version: doc.version },
      contentChanges: [{ text: next }]
    })
  }

  private sendDidOpen(uri: string, text: string): void {
    if (this.client == null) return
    const doc = this.openDocs.get(uri)
    if (doc != null) doc.sentText = text
    this.client.notify('textDocument/didOpen', {
      textDocument: {
        uri,
        languageId: 'python',
        version: doc?.version ?? 1,
        text
      }
    })
  }

  private disposeClient(): void {
    this.client?.dispose()
    this.client = null
    this.started?.dispose()
    this.started = null
    for (const doc of this.openDocs.values()) {
      if (doc.timer != null) clearTimeout(doc.timer)
    }
    this.openDocs.clear()
    this.diagnosticsByUri.clear()
    this.activeUri = null
  }

  private start(): Promise<void> {
    if (this.startPromise != null) return this.startPromise
    const promise = this.startInner().finally(() => {
      if (this.startPromise === promise) this.startPromise = null
    })
    this.startPromise = promise
    return promise
  }

  private async startInner(): Promise<void> {
    const generation = this.generation
    const startedAt = Date.now()
    this.lastError = null
    this.setState('starting')
    try {
      // Pyright資産まわり（vsix展開等）を初期ロードに含めないため
      // .pyを開いた時だけ動的importする
      const { pyrightDefinition } = await import('../lsp/pyright')
      const started = await pyrightDefinition.start((message) => {
        if (generation === this.generation) this.setState('starting', message)
      })
      if (generation !== this.generation) {
        started.dispose()
        return
      }
      this.started = started
      const client = new LspClient(started.transport)
      this.client = client
      started.transport.onError?.((message) => {
        if (this.client !== client) return
        if (this.state === 'running') {
          this.lastError = message
          this.disposeClient()
          this.setState('error', message)
        } else {
          client.dispose(message)
        }
      })

      client.onNotification<LspDiagnosticParams>(
        'textDocument/publishDiagnostics',
        (params) => {
          const serverPath = uriToPath(params.uri)
          if (serverPath == null) return
          const diagnostics: MobileDiagnostic[] = params.diagnostics.map(
            (d) => ({
              line: d.range.start.line,
              character: d.range.start.character,
              endLine: d.range.end.line,
              endCharacter: d.range.end.character,
              severity: d.severity ?? 1,
              message: d.message,
              code:
                d.code == null
                  ? undefined
                  : String(
                      typeof d.code === 'object' ? d.code.value : d.code
                    ),
              source: d.source
            })
          )
          this.diagnosticsByUri.set(params.uri, diagnostics)
          this.callbacks.onDiagnostics(toEditorPath(serverPath), diagnostics)
        }
      )
      client.onNotification<{ type: number; message: string }>(
        'window/logMessage',
        (params) => console.info('[pyright]', params.message)
      )
      client.onNotification<{ type: number; message: string }>(
        'window/showMessage',
        (params) => console.info('[pyright]', params.message)
      )
      client.onRequest<{ items: { section?: string }[] }>(
        'workspace/configuration',
        (params) =>
          (params.items ?? []).map((item) =>
            started.configuration != null
              ? started.configuration(item.section)
              : {}
          )
      )
      client.onRequest('client/registerCapability', () => null)
      client.onRequest('client/unregisterCapability', () => null)
      client.onRequest('window/workDoneProgress/create', () => null)
      client.onRequest('workspace/applyEdit', () => ({ applied: false }))
      client.onRequest('window/showMessageRequest', () => null)

      await client.request(
        'initialize',
        {
          processId: null,
          rootUri: pathToUri(WORKSPACE_DIR),
          workspaceFolders: [
            { uri: pathToUri(WORKSPACE_DIR), name: 'workspace' }
          ],
          capabilities: {
            textDocument: {
              synchronization: { willSave: false, didSave: true },
              publishDiagnostics: { tagSupport: { valueSet: [1, 2] } }
            },
            workspace: {
              configuration: true,
              workspaceFolders: true,
              didChangeWatchedFiles: { dynamicRegistration: false }
            }
          },
          initializationOptions: started.initializationOptions
        },
        180_000
      )
      // 初期投入ファイル群は送信済みなので保持しない（bridge.tsと同じ）
      started.initializationOptions = undefined
      if (generation !== this.generation) {
        if (this.client === client) this.disposeClient()
        else {
          client.dispose()
          started.dispose()
        }
        return
      }
      client.notify('initialized', {})
      this.lastStartMs = Date.now() - startedAt
      this.setState('running')
      // 起動待ちの間に開かれたドキュメントを同期する（最新テキストで）
      for (const [uri, doc] of this.openDocs) {
        this.sendDidOpen(uri, doc.pendingText ?? doc.sentText)
        doc.pendingText = null
      }
      if (this.activeUri == null) this.armIdleTimer()
    } catch (error) {
      if (generation !== this.generation) throw error
      this.lastError = error instanceof Error ? error.message : String(error)
      this.disposeClient()
      this.setState('error', this.lastError)
      throw error
    }
  }
}
