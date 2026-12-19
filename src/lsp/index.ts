// LSP有効化: 対象ファイルを開いたときの遅延起動、プロバイダ登録、
// ステータスバー表示、再起動コマンド、設定による無効化。
// clangd / Pyright はそれぞれ独立した内蔵拡張から registerLspServer で登録する。
import { t } from '../i18n'
import * as vscode from 'vscode'
import { onVfsChange } from '../core/vfs'
import {
  LspSession,
  SEMANTIC_TOKEN_MODIFIERS,
  SEMANTIC_TOKEN_TYPES,
  isSupportedDocument,
  type LspServerDefinition
} from './bridge'
import { setLspConfigReader } from './config-reader'

export { clangdDefinition, getClangdDiagnostics } from './clangd'
export { pyrightDefinition } from './pyright'
export type { LspServerDefinition } from './bridge'

/** デバッグ情報用: 登録済みLSPセッションの状態。 */
const sessions = new Map<string, LspSession>()

export function getLspStates(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, session] of sessions) {
    session.checkUnavailable()
    out[id] =
      (session.state === 'error' || session.state === 'unavailable') &&
      session.lastError
        ? `${session.state}: ${session.lastError}`
        : session.state
  }
  return out
}

function isEnabled(definition: LspServerDefinition): boolean {
  return vscode.workspace
    .getConfiguration('code-static.lsp')
    .get<boolean>(`${definition.id}.enabled`, true)
}

/**
 * LSPサーバ1つ分を登録する。戻り値のdisposeで
 * プロバイダ・ステータスバー・リスナーを外し、Workerを止める
 * （内蔵拡張の無効化時の後始末）。
 */
export function registerLspServer(
  definition: LspServerDefinition,
  api: typeof vscode = vscode
): vscode.Disposable {
  // pyright.ts / pyside6-stubs.ts の設定読み取りをVSCode設定へ接続する
  // （スマホ版はこの登録をしないため既定値で起動する）
  setLspConfigReader((section, key, fallback) =>
    api.workspace.getConfiguration(section).get<string>(key, fallback)
  )
  const session = new LspSession(definition)
  sessions.set(definition.id, session)
  const statusBar = api.window.createStatusBarItem(
    api.StatusBarAlignment.Right,
    definition.id === 'clangd' ? 101 : 100
  )
  statusBar.command = `code-static.lsp.restart.${definition.id}`
  const disposables: vscode.Disposable[] = [statusBar]
  let disposed = false

  const updateStatusBar = (detail?: string): void => {
    if (disposed) return
    session.checkUnavailable()
    if (!isEnabled(definition)) {
      statusBar.text = `$(circle-slash) ${definition.displayName}`
      statusBar.tooltip = t('lsp.disabledTooltip', { name: definition.displayName })
    } else if (session.state === 'starting') {
      statusBar.text = `$(loading~spin) ${detail ?? t('lsp.starting', { name: definition.displayName })}`
      statusBar.tooltip =
        detail ?? t('lsp.startingTooltip', { name: definition.displayName })
    } else if (session.state === 'running') {
      statusBar.text = `$(check) ${definition.displayName}`
      statusBar.tooltip = t('lsp.runningTooltip', { name: definition.displayName })
    } else if (session.state === 'error') {
      statusBar.text = `$(error) ${definition.displayName}`
      statusBar.tooltip = t('lsp.failedTooltip', {
        name: definition.displayName,
        error: session.lastError ?? ''
      })
    } else if (session.state === 'unavailable') {
      statusBar.text = `$(circle-slash) ${definition.displayName}`
      statusBar.tooltip =
        session.lastError ??
        t('lsp.unavailableTooltip', { name: definition.displayName })
    } else {
      statusBar.text = `$(circle-outline) ${definition.displayName}`
      statusBar.tooltip = t('lsp.notStartedTooltip', {
        name: definition.displayName
      })
    }
    statusBar.show()
  }
  // アイドル停止: 対象ファイルが1つも開いていない状態が続いたら
  // Workerを落として常駐メモリを解放する（次に開いたとき再起動。
  // 開いている間は診断が消えないよう止めない）
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  // 「開いている」はタブで判定する（textDocumentsはタブを閉じても
  // モデルが残ることがあり、アイドル停止が永遠に発火しないため）
  const hasOpenTab = (): boolean =>
    api.window.tabGroups.all.some((group) =>
      group.tabs.some((tab) => {
        const uri = (tab.input as { uri?: vscode.Uri } | undefined)?.uri
        if (uri == null || uri.scheme !== 'file') return false
        const lower = uri.path.toLowerCase()
        if (
          definition.supportNotebookCells === true &&
          lower.endsWith('.ipynb')
        ) {
          return true
        }
        return definition.fileExtensions.some((ext) => lower.endsWith(ext))
      })
    )
  const armIdleStop = (): void => {
    if (disposed) return
    if (idleTimer != null) clearTimeout(idleTimer)
    idleTimer = null
    const minutes = api.workspace
      .getConfiguration('code-static.memory')
      .get<number>('idleShutdownMinutes', 10)
    if (minutes <= 0 || !session.running || hasOpenTab()) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (!hasOpenTab() && session.running) {
        session.stop()
        updateStatusBar()
      }
    }, minutes * 60_000)
  }
  session.onStateChange = (_state, detail) => {
    updateStatusBar(detail)
    armIdleStop()
  }
  updateStatusBar()

  // 起動不可の理由通知はセッション中一度だけ（ファイルを開くたびに出さない）
  let unavailableNotified = false
  const maybeStart = (): void => {
    if (disposed || !isEnabled(definition)) return
    if (session.state === 'running' || session.state === 'starting') return
    // 起動失敗時は自動で繰り返さない（再起動コマンド/ステータスバークリックで再試行）
    if (session.state === 'error') return
    const unavailable = session.checkUnavailable()
    if (unavailable != null) {
      updateStatusBar()
      if (!unavailableNotified) {
        unavailableNotified = true
        void api.window.showInformationMessage(unavailable)
      }
      return
    }
    session.ensureStarted().catch(() => {})
  }

  const selector: vscode.DocumentSelector = definition.languageIds.flatMap(
    (language) =>
      definition.supportNotebookCells === true
        ? [
            { scheme: 'file', language },
            { scheme: 'vscode-notebook-cell', language }
          ]
        : [{ scheme: 'file', language }]
  )
  disposables.push(
    api.languages.registerCompletionItemProvider(
      selector,
      {
        provideCompletionItems: (document, position, _token, context) => {
          if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
            return null
          }
          return session.completion(document, position, context)
        }
      },
      '.',
      ':',
      '>',
      '#',
      '"',
      '/',
      '<'
    ),
    api.languages.registerHoverProvider(selector, {
      provideHover: (document, position) => {
        if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
          return null
        }
        return session.hover(document, position)
      }
    }),
    api.languages.registerDocumentSemanticTokensProvider(
      selector,
      {
        onDidChangeSemanticTokens: session.onDidChangeSemanticTokens,
        provideDocumentSemanticTokens: (document) => {
          if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
            return null
          }
          return session.semanticTokens(document)
        }
      },
      new api.SemanticTokensLegend(SEMANTIC_TOKEN_TYPES, SEMANTIC_TOKEN_MODIFIERS)
    ),
    api.languages.registerDefinitionProvider(selector, {
      provideDefinition: (document, position) => {
        if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
          return null
        }
        return session.definitionAt(document, position)
      }
    })
  )
  if (definition.id === 'clangd') {
    disposables.push(
      api.languages.registerSignatureHelpProvider(
        selector,
        {
          provideSignatureHelp: (document, position, _token, context) => {
            if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
              return null
            }
            return session.signatureHelp(document, position, context)
          }
        },
        '(',
        ','
      )
    )
  }

  disposables.push(
    api.commands.registerCommand(
      `code-static.lsp.restart.${definition.id}`,
      async () => {
        if (!isEnabled(definition)) {
          await api.window.showInformationMessage(
            t('lsp.disabledBySetting', {
              name: definition.displayName,
              id: definition.id
            })
          )
          return
        }
        const unavailable = session.checkUnavailable()
        if (unavailable != null) {
          updateStatusBar()
          await api.window.showInformationMessage(unavailable)
          return
        }
        try {
          await session.restart()
        } catch (error) {
          await api.window.showErrorMessage(
            t('lsp.startFailed', {
              name: definition.displayName,
              detail: error instanceof Error ? error.message : String(error)
            })
          )
        }
      }
    )
  )

  // ドキュメント同期と遅延起動
  disposables.push(
    api.workspace.onDidOpenTextDocument((document) => {
      if (!isSupportedDocument(definition, document)) return
      if (idleTimer != null) clearTimeout(idleTimer)
      idleTimer = null
      if (session.running) session.didOpen(document)
      else maybeStart()
    }),
    api.workspace.onDidChangeTextDocument((event) => {
      if (session.running && isSupportedDocument(definition, event.document)) {
        session.didChange(event.document)
      }
    }),
    api.workspace.onDidChangeNotebookDocument((event) => {
      if (session.running) session.refreshNotebook(event.notebook)
    }),
    api.workspace.onDidCloseTextDocument((document) => {
      if (isSupportedDocument(definition, document)) {
        session.didClose(document)
        armIdleStop()
      }
    }),
    api.window.tabGroups.onDidChangeTabs(() => armIdleStop()),
    api.workspace.onDidSaveTextDocument((document) => {
      if (session.running && isSupportedDocument(definition, document)) {
        session.didSave(document)
      }
    })
  )

  // 開いていないファイルの作成/変更/削除（シェル操作・外部変更ポーリング含む）
  const pendingFileChanges = new Map<string, ReturnType<typeof setTimeout>>()
  disposables.push(
    onVfsChange((path, type) => {
      // 起動中の作成/削除も拾う（Pyrightの再起動要否判定のため）
      if (!session.running && session.state !== 'starting') return
      const lower = path.toLowerCase()
      if (!definition.fileExtensions.some((ext) => lower.endsWith(ext))) return
      const existing = pendingFileChanges.get(path)
      if (existing != null) clearTimeout(existing)
      pendingFileChanges.set(
        path,
        setTimeout(() => {
          pendingFileChanges.delete(path)
          void session.fileChanged(path, type)
        }, 400)
      )
    })
  )

  // 設定変更: 無効化されたら止める。有効化されたら開いている対象ファイルで起動
  disposables.push(
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.memory')) armIdleStop()
      // PySide6有効化切替はPyright初期投入（型スタブ有無）に効くため、
      // 起動中なら再起動して反映する。未起動なら次回起動時に反映される
      if (
        definition.id === 'pyright' &&
        event.affectsConfiguration('code-static.runtime.python.pyside6') &&
        session.running &&
        isEnabled(definition)
      ) {
        void session.restart()
        return
      }
      if (!event.affectsConfiguration('code-static.lsp')) return
      if (!isEnabled(definition)) {
        session.stop()
      } else if (
        api.workspace.textDocuments.some((document) =>
          isSupportedDocument(definition, document)
        )
      ) {
        maybeStart()
      }
      updateStatusBar()
    })
  )

  // 起動時点で開いている対象ファイル（既定レイアウトのmain.c等）で遅延起動
  if (
    api.workspace.textDocuments.some((document) =>
      isSupportedDocument(definition, document)
    )
  ) {
    maybeStart()
  }

  return {
    dispose: () => {
      if (disposed) return
      disposed = true
      session.onStateChange = null
      if (sessions.get(definition.id) === session) {
        sessions.delete(definition.id)
      }
      if (idleTimer != null) clearTimeout(idleTimer)
      idleTimer = null
      for (const timer of pendingFileChanges.values()) clearTimeout(timer)
      pendingFileChanges.clear()
      for (const disposable of disposables.reverse()) disposable.dispose()
      session.dispose()
    }
  }
}
