// LSP有効化: 対象ファイルを開いたときの遅延起動、プロバイダ登録、
// ステータスバー表示、再起動コマンド、設定による無効化。
import * as vscode from 'vscode'
import { onVfsChange } from '../vfs'
import { LspSession, isSupportedDocument, type LspServerDefinition } from './bridge'
import { clangdDefinition } from './clangd'
import { pyrightDefinition } from './pyright'

interface ServerEntry {
  definition: LspServerDefinition
  session: LspSession
  statusBar: vscode.StatusBarItem
}

const entries: ServerEntry[] = []

function isEnabled(definition: LspServerDefinition): boolean {
  return vscode.workspace
    .getConfiguration('browser-ide.lsp')
    .get<boolean>(`${definition.id}.enabled`, true)
}

function updateStatusBar(entry: ServerEntry, detail?: string): void {
  const { definition, session, statusBar } = entry
  if (!isEnabled(definition)) {
    statusBar.text = `$(circle-slash) ${definition.displayName}`
    statusBar.tooltip = `${definition.displayName} は設定で無効化されています`
  } else if (session.state === 'starting') {
    statusBar.text = `$(loading~spin) ${detail ?? `${definition.displayName} 起動中…`}`
    statusBar.tooltip = detail ?? `${definition.displayName} を起動しています`
  } else if (session.state === 'running') {
    statusBar.text = `$(check) ${definition.displayName}`
    statusBar.tooltip = `${definition.displayName} 実行中（クリックで再起動）`
  } else if (session.state === 'error') {
    statusBar.text = `$(error) ${definition.displayName}`
    statusBar.tooltip = `${definition.displayName} 起動失敗: ${session.lastError ?? ''}（クリックで再試行）`
  } else {
    statusBar.text = `$(circle-outline) ${definition.displayName}`
    statusBar.tooltip = `${definition.displayName} 未起動（対象ファイルを開くと起動、クリックで今すぐ起動）`
  }
  statusBar.show()
}

function entryForDocument(document: vscode.TextDocument): ServerEntry | null {
  return (
    entries.find((entry) => isSupportedDocument(entry.definition, document)) ?? null
  )
}

function maybeStart(entry: ServerEntry): void {
  if (!isEnabled(entry.definition)) return
  if (entry.session.state === 'running' || entry.session.state === 'starting') return
  // 起動失敗時は自動で繰り返さない（再起動コマンド/ステータスバークリックで再試行）
  if (entry.session.state === 'error') return
  entry.session.ensureStarted().catch(() => {})
}

export function initLsp(): void {
  for (const definition of [clangdDefinition, pyrightDefinition]) {
    const session = new LspSession(definition)
    const statusBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      definition.id === 'clangd' ? 101 : 100
    )
    statusBar.command = `browser-ide.lsp.restart.${definition.id}`
    const entry: ServerEntry = { definition, session, statusBar }
    session.onStateChange = (_state, detail) => updateStatusBar(entry, detail)
    entries.push(entry)
    updateStatusBar(entry)

    const selector: vscode.DocumentSelector = definition.languageIds.map(
      (language) => ({ scheme: 'file', language })
    )
    vscode.languages.registerCompletionItemProvider(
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
    )
    vscode.languages.registerHoverProvider(selector, {
      provideHover: (document, position) => {
        if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
          return null
        }
        return session.hover(document, position)
      }
    })
    vscode.languages.registerDefinitionProvider(selector, {
      provideDefinition: (document, position) => {
        if (!isEnabled(definition) || !isSupportedDocument(definition, document)) {
          return null
        }
        return session.definitionAt(document, position)
      }
    })
    if (definition.id === 'clangd') {
      vscode.languages.registerSignatureHelpProvider(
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
    }
  }

  // ドキュメント同期と遅延起動
  vscode.workspace.onDidOpenTextDocument((document) => {
    const entry = entryForDocument(document)
    if (entry == null) return
    if (entry.session.running) entry.session.didOpen(document)
    else maybeStart(entry)
  })
  vscode.workspace.onDidChangeTextDocument((event) => {
    const entry = entryForDocument(event.document)
    if (entry != null && entry.session.running) entry.session.didChange(event.document)
  })
  vscode.workspace.onDidCloseTextDocument((document) => {
    const entry = entryForDocument(document)
    if (entry != null) entry.session.didClose(document)
  })
  vscode.workspace.onDidSaveTextDocument((document) => {
    const entry = entryForDocument(document)
    if (entry != null && entry.session.running) entry.session.didSave(document)
  })

  // 開いていないファイルの作成/変更/削除（シェル操作・外部変更ポーリング含む）
  const pendingFileChanges = new Map<string, ReturnType<typeof setTimeout>>()
  onVfsChange((path, type) => {
    for (const entry of entries) {
      if (!entry.session.running) continue
      const lower = path.toLowerCase()
      if (!entry.definition.fileExtensions.some((ext) => lower.endsWith(ext))) continue
      const key = `${entry.definition.id}:${path}`
      const existing = pendingFileChanges.get(key)
      if (existing != null) clearTimeout(existing)
      pendingFileChanges.set(
        key,
        setTimeout(() => {
          pendingFileChanges.delete(key)
          void entry.session.fileChanged(path, type)
        }, 400)
      )
    }
  })

  // 設定変更: 無効化されたら止める。有効化されたら開いている対象ファイルで起動
  vscode.workspace.onDidChangeConfiguration((event) => {
    if (!event.affectsConfiguration('browser-ide.lsp')) return
    for (const entry of entries) {
      if (!isEnabled(entry.definition)) {
        entry.session.stop()
      } else if (
        vscode.workspace.textDocuments.some((document) =>
          isSupportedDocument(entry.definition, document)
        )
      ) {
        maybeStart(entry)
      }
      updateStatusBar(entry)
    }
  })

  // 起動時点で開いている対象ファイル（既定レイアウトのmain.c等）で遅延起動
  for (const document of vscode.workspace.textDocuments) {
    const entry = entryForDocument(document)
    if (entry != null) maybeStart(entry)
  }
}

export async function restartLspServer(id: string): Promise<void> {
  const entry = entries.find((candidate) => candidate.definition.id === id)
  if (entry == null) return
  if (!isEnabled(entry.definition)) {
    await vscode.window.showInformationMessage(
      `${entry.definition.displayName} は設定 browser-ide.lsp.${id}.enabled で無効化されています`
    )
    return
  }
  try {
    await entry.session.restart()
  } catch (error) {
    await vscode.window.showErrorMessage(
      `${entry.definition.displayName} の起動に失敗: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}
