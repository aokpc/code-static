// Jupyterノートブック（.ipynb）対応。
//
// 方式: VSCode公式Jupyter拡張（ms-toolsai.jupyter）の改造ではなく、
// VSCode Notebook API（serializer + controller）を内蔵拡張として
// 自前実装する。公式拡張はMITでbrowserエントリもあるが、カーネルを
// 同梱しておらず、Web版はリモートJupyterサーバ接続かPython拡張経由の
// ローカルカーネル前提のため、このIDE単体ではセルを実行できない。
// 改造する場合はJupyterカーネルプロトコルの実装が別途必要で、
// 12.6MBのvsix＋拡張パック4件を取り込む割に得るものが小さい。
// 詳細な比較はDESIGN.md「Jupyterノートブック」を参照。
//
// カーネルは既存Python Worker（Pyodide）を共有する（tools.tsの
// runNotebookCell）。ファイル収集・書き戻し・site-packages同期も
// ターミナルのpython実行と同じ経路を通る。
import type * as vscode from 'vscode'
import { t } from '../i18n'
import { runNotebookCell } from '../shell/tools'
import type { NotebookMimeBundle } from '../shell/tool-protocol'

export const NOTEBOOK_TYPE = 'jupyter-notebook'

type Api = typeof vscode

/** 未知フィールド保持用のメタデータキー（保存時に取り除いて復元する）。 */
const RAW_KEY = '__codeStaticRaw'

interface RawNotebook {
  cells?: unknown[]
  metadata?: Record<string, unknown>
  nbformat?: number
  nbformat_minor?: number
  [key: string]: unknown
}

interface RawCell {
  cell_type?: string
  source?: string | string[]
  metadata?: Record<string, unknown>
  outputs?: unknown[]
  execution_count?: number | null
  id?: string
  [key: string]: unknown
}

function joinSource(source: string | string[] | undefined): string {
  if (Array.isArray(source)) return source.join('')
  return source ?? ''
}

/** nbformatのsource形式（行末改行を残した行配列）へ戻す。 */
function splitSource(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  return lines.map((line, i) => (i < lines.length - 1 ? line + '\n' : line))
    .filter((line, i, all) => !(i === all.length - 1 && line === ''))
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s/g, ''))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

const BINARY_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif'])

function outputFromRaw(
  api: Api,
  raw: Record<string, unknown>
): vscode.NotebookCellOutput {
  const kind = typeof raw.output_type === 'string' ? raw.output_type : ''
  const metadata: Record<string, unknown> = {
    [RAW_KEY]: {
      kind,
      executionCount:
        typeof raw.execution_count === 'number' ? raw.execution_count : null,
      metadata:
        raw.metadata != null && typeof raw.metadata === 'object'
          ? raw.metadata
          : undefined,
      // 既知形式で復元できない出力は生データを丸ごと保持する
      raw:
        kind === 'stream' ||
        kind === 'execute_result' ||
        kind === 'display_data' ||
        kind === 'error'
          ? undefined
          : raw
    }
  }
  if (kind === 'stream') {
    const text = joinSource(raw.text as string | string[] | undefined)
    const item =
      raw.name === 'stderr'
        ? api.NotebookCellOutputItem.stderr(text)
        : api.NotebookCellOutputItem.stdout(text)
    return new api.NotebookCellOutput([item], metadata)
  }
  if (kind === 'error') {
    const error = new Error(
      typeof raw.evalue === 'string' ? raw.evalue : ''
    ) as Error & { name: string; stack?: string }
    error.name = typeof raw.ename === 'string' ? raw.ename : 'Error'
    error.stack = Array.isArray(raw.traceback)
      ? raw.traceback.join('\n')
      : undefined
    return new api.NotebookCellOutput(
      [api.NotebookCellOutputItem.error(error)],
      metadata
    )
  }
  const data =
    raw.data != null && typeof raw.data === 'object'
      ? (raw.data as Record<string, unknown>)
      : {}
  const items: vscode.NotebookCellOutputItem[] = []
  for (const [mime, value] of Object.entries(data)) {
    if (BINARY_MIMES.has(mime) && typeof value === 'string') {
      items.push(
        new api.NotebookCellOutputItem(base64ToBytes(value), mime)
      )
    } else if (typeof value === 'string' || Array.isArray(value)) {
      items.push(
        api.NotebookCellOutputItem.text(
          joinSource(value as string | string[]),
          mime
        )
      )
    } else {
      items.push(
        api.NotebookCellOutputItem.text(JSON.stringify(value), mime)
      )
    }
  }
  if (items.length === 0) {
    items.push(api.NotebookCellOutputItem.text('', 'text/plain'))
  }
  return new api.NotebookCellOutput(items, metadata)
}

function outputToRaw(
  output: vscode.NotebookCellOutput,
  executionOrder: number | undefined
): Record<string, unknown> {
  const stash = (output.metadata?.[RAW_KEY] ?? {}) as {
    kind?: string
    executionCount?: number | null
    metadata?: Record<string, unknown>
    raw?: Record<string, unknown>
  }
  if (stash.raw != null) return stash.raw
  const first = output.items[0]
  if (first == null) return { output_type: 'stream', name: 'stdout', text: [] }
  if (
    first.mime === 'application/vnd.code.notebook.stdout' ||
    first.mime === 'application/vnd.code.notebook.stderr'
  ) {
    return {
      output_type: 'stream',
      name: first.mime.endsWith('stderr') ? 'stderr' : 'stdout',
      text: splitSource(new TextDecoder().decode(first.data))
    }
  }
  if (first.mime === 'application/vnd.code.notebook.error') {
    let parsed: { name?: string; message?: string; stack?: string } = {}
    try {
      parsed = JSON.parse(new TextDecoder().decode(first.data)) as typeof parsed
    } catch {
      // そのまま空で出す
    }
    return {
      output_type: 'error',
      ename: parsed.name ?? 'Error',
      evalue: parsed.message ?? '',
      traceback: (parsed.stack ?? '').split('\n')
    }
  }
  const data: Record<string, unknown> = {}
  for (const item of output.items) {
    if (BINARY_MIMES.has(item.mime)) {
      data[item.mime] = bytesToBase64(item.data)
    } else if (item.mime === 'application/json') {
      try {
        data[item.mime] = JSON.parse(new TextDecoder().decode(item.data))
      } catch {
        data[item.mime] = new TextDecoder().decode(item.data)
      }
    } else {
      data[item.mime] = splitSource(new TextDecoder().decode(item.data))
    }
  }
  const kind =
    stash.kind === 'execute_result' || stash.kind === 'display_data'
      ? stash.kind
      : output.metadata?.[RAW_KEY] != null &&
          (output.metadata[RAW_KEY] as { result?: boolean }).result === true
        ? 'execute_result'
        : 'display_data'
  const raw: Record<string, unknown> = {
    output_type: kind,
    data,
    metadata: stash.metadata ?? {}
  }
  if (kind === 'execute_result') {
    raw.execution_count = stash.executionCount ?? executionOrder ?? null
  }
  return raw
}

class IpynbSerializer implements vscode.NotebookSerializer {
  constructor(private api: Api) {}

  deserializeNotebook(content: Uint8Array): vscode.NotebookData {
    const api = this.api
    let raw: RawNotebook = {}
    const text = new TextDecoder().decode(content).trim()
    if (text !== '') {
      raw = JSON.parse(text) as RawNotebook
    }
    const language =
      (
        raw.metadata?.language_info as
          | { name?: string }
          | undefined
      )?.name ?? 'python'
    const cells: vscode.NotebookCellData[] = []
    for (const entry of raw.cells ?? []) {
      const cell = (entry ?? {}) as RawCell
      const isCode = cell.cell_type === 'code'
      const data = new api.NotebookCellData(
        isCode
          ? api.NotebookCellKind.Code
          : api.NotebookCellKind.Markup,
        joinSource(cell.source),
        isCode ? language : 'markdown'
      )
      const { source: _source, outputs, execution_count, metadata, ...rest } =
        cell
      data.metadata = {
        ...(metadata ?? {}),
        [RAW_KEY]: { rest, metadata: metadata ?? {} }
      }
      if (isCode) {
        data.outputs = (outputs ?? []).map((output) =>
          outputFromRaw(api, (output ?? {}) as Record<string, unknown>)
        )
        if (typeof execution_count === 'number') {
          data.executionSummary = { executionOrder: execution_count }
        }
      }
      cells.push(data)
    }
    const notebook = new api.NotebookData(cells)
    const { cells: _cells, metadata, ...rest } = raw
    notebook.metadata = {
      ...(metadata ?? {}),
      [RAW_KEY]: { rest, metadata: metadata ?? {} }
    }
    return notebook
  }

  serializeNotebook(data: vscode.NotebookData): Uint8Array {
    const stash = (data.metadata?.[RAW_KEY] ?? {}) as {
      rest?: Record<string, unknown>
      metadata?: Record<string, unknown>
    }
    const rest = stash.rest ?? {}
    const minor =
      typeof rest.nbformat_minor === 'number' ? rest.nbformat_minor : 5
    const cells = data.cells.map((cell) => {
      const cellStash = (cell.metadata?.[RAW_KEY] ?? {}) as {
        rest?: Record<string, unknown>
        metadata?: Record<string, unknown>
      }
      const cellRest = { ...(cellStash.rest ?? {}) }
      const isCode = cell.kind === this.api.NotebookCellKind.Code
      // rawセル等、元のcell_typeがcode/markdown以外なら保持する
      const originalType =
        typeof cellRest.cell_type === 'string' ? cellRest.cell_type : null
      const cellType =
        originalType != null &&
        originalType !== 'code' &&
        originalType !== 'markdown'
          ? originalType
          : isCode
            ? 'code'
            : 'markdown'
      delete cellRest.cell_type
      const raw: Record<string, unknown> = {
        ...cellRest,
        cell_type: cellType,
        metadata: cellStash.metadata ?? {},
        source: splitSource(cell.value)
      }
      if (minor >= 5 && typeof raw.id !== 'string') {
        raw.id = Math.random().toString(36).slice(2, 10)
      }
      if (cellType === 'code') {
        raw.execution_count =
          cell.executionSummary?.executionOrder ?? null
        raw.outputs = (cell.outputs ?? []).map((output) =>
          outputToRaw(output, cell.executionSummary?.executionOrder)
        )
      }
      return raw
    })
    const metadata = { ...(stash.metadata ?? {}) }
    if (metadata.kernelspec == null) {
      metadata.kernelspec = {
        display_name: 'Python 3 (Pyodide)',
        language: 'python',
        name: 'python3'
      }
    }
    if (metadata.language_info == null) {
      metadata.language_info = { name: 'python' }
    }
    const notebook: Record<string, unknown> = {
      ...rest,
      cells,
      metadata,
      nbformat: 4,
      nbformat_minor: minor
    }
    return new TextEncoder().encode(JSON.stringify(notebook, null, 1) + '\n')
  }
}

function bundleToOutput(
  api: Api,
  bundle: NotebookMimeBundle,
  result: boolean
): vscode.NotebookCellOutput {
  const items: vscode.NotebookCellOutputItem[] = []
  for (const [mime, value] of Object.entries(bundle)) {
    if (BINARY_MIMES.has(mime)) {
      items.push(new api.NotebookCellOutputItem(base64ToBytes(value), mime))
    } else {
      items.push(api.NotebookCellOutputItem.text(value, mime))
    }
  }
  return new api.NotebookCellOutput(items, {
    [RAW_KEY]: { kind: result ? 'execute_result' : 'display_data', result }
  })
}

/** ノートブックURIごとの実行順序カウンタ（再起動でリセット）。 */
const executionCounters = new Map<string, number>()
/** 実行中セルの中断関数（interruptHandler用）。 */
let cancelCurrent: (() => void) | null = null

async function executeCell(
  api: Api,
  controller: vscode.NotebookController,
  cell: vscode.NotebookCell
): Promise<void> {
  const notebook = cell.notebook
  const uri = notebook.uri
  const cwd =
    uri.scheme === 'file'
      ? uri.path.slice(0, uri.path.lastIndexOf('/')) || '/'
      : '/home/user/workspace'
  const execution = controller.createNotebookCellExecution(cell)
  const order = (executionCounters.get(uri.toString()) ?? 0) + 1
  executionCounters.set(uri.toString(), order)
  execution.executionOrder = order
  execution.start(Date.now())
  await execution.clearOutput()
  // stdout/stderrは順序を保ったセグメント列として差し替え更新する
  const segments: Array<{ stderr: boolean; text: string }> = []
  let flushTimer: ReturnType<typeof setTimeout> | null = null
  // 出力更新は直列化する（並行replaceOutput/appendOutputは
  // Canceledエラーになるため）
  let outputChain: Promise<void> = Promise.resolve()
  const queueOutput = (fn: () => PromiseLike<void>) => {
    outputChain = outputChain.then(fn).catch(() => {})
    return outputChain
  }
  const flush = () => {
    flushTimer = null
    const outputs = segments
      .filter((segment) => segment.text !== '')
      .map(
        (segment) =>
          new api.NotebookCellOutput([
            segment.stderr
              ? api.NotebookCellOutputItem.stderr(segment.text)
              : api.NotebookCellOutputItem.stdout(segment.text)
          ])
      )
    void queueOutput(() => execution.replaceOutput(outputs))
  }
  const appendStream = (stderr: boolean, text: string) => {
    const last = segments[segments.length - 1]
    if (last != null && last.stderr === stderr) last.text += text
    else segments.push({ stderr, text })
    if (flushTimer == null) flushTimer = setTimeout(flush, 100)
  }
  let cancel: (() => void) | null = null
  const tokenSub = execution.token.onCancellationRequested(() => cancel?.())
  cancelCurrent = () => cancel?.()
  try {
    const result = await runNotebookCell({
      cwd,
      code: cell.document.getText(),
      onStdout: (text) => appendStream(false, text),
      onStderr: (text) => appendStream(true, text),
      onInputRequest: async (prompt) => {
        const value = await api.window.showInputBox({
          prompt: prompt === '' ? t('jupyter.inputPrompt') : prompt,
          ignoreFocusOut: true
        })
        return value ?? null
      },
      registerCancel: (fn) => {
        cancel = fn
      }
    })
    if (flushTimer != null) clearTimeout(flushTimer)
    flush()
    await outputChain
    for (const display of result.displays) {
      await execution.appendOutput(bundleToOutput(api, display, false))
    }
    if (result.result != null) {
      await execution.appendOutput(bundleToOutput(api, result.result, true))
    }
    if (result.error != null) {
      const error = new Error(result.error.message) as Error & {
        stack?: string
      }
      error.name = result.error.name
      error.stack = result.error.traceback.join('\n')
      await execution.appendOutput(
        new api.NotebookCellOutput([
          api.NotebookCellOutputItem.error(error)
        ])
      )
    }
    execution.end(result.error == null, Date.now())
  } catch (e) {
    if (flushTimer != null) clearTimeout(flushTimer)
    const message = e instanceof Error ? e.message : String(e)
    await execution.appendOutput(
      new api.NotebookCellOutput([
        api.NotebookCellOutputItem.stderr(message + '\n')
      ])
    )
    execution.end(false, Date.now())
  } finally {
    tokenSub.dispose()
    if (cancelCurrent != null) cancelCurrent = null
  }
}

export function registerJupyter(api: Api): vscode.Disposable[] {
  const controller = api.notebooks.createNotebookController(
    'code-static.pyodide-kernel',
    NOTEBOOK_TYPE,
    'Python 3 (Pyodide)'
  )
  controller.supportedLanguages = ['python']
  controller.supportsExecutionOrder = true
  controller.description = t('jupyter.kernelDescription')
  controller.executeHandler = async (cells) => {
    for (const cell of cells) {
      await executeCell(api, controller, cell)
    }
  }
  controller.interruptHandler = () => {
    cancelCurrent?.()
  }
  return [
    controller,
    api.workspace.registerNotebookSerializer(
      NOTEBOOK_TYPE,
      new IpynbSerializer(api),
      { transientOutputs: false }
    ),
    api.commands.registerCommand('code-static.jupyter.newNotebook', async () => {
      const data = new api.NotebookData([
        new api.NotebookCellData(
          api.NotebookCellKind.Markup,
          '# Notebook\n',
          'markdown'
        ),
        new api.NotebookCellData(
          api.NotebookCellKind.Code,
          'print("hello")\n',
          'python'
        )
      ])
      const document = await api.workspace.openNotebookDocument(
        NOTEBOOK_TYPE,
        data
      )
      await api.window.showNotebookDocument(document)
    }),
    api.commands.registerCommand(
      'code-static.jupyter.restartKernel',
      async () => {
        const editor = api.window.activeNotebookEditor
        const uri = editor?.notebook.uri
        const cwd =
          uri != null && uri.scheme === 'file'
            ? uri.path.slice(0, uri.path.lastIndexOf('/')) || '/'
            : '/home/user/workspace'
        await runNotebookCell({
          cwd,
          code: '',
          restart: true,
          onStdout: () => {},
          onStderr: () => {},
          onInputRequest: async () => null
        })
        if (uri != null) executionCounters.delete(uri.toString())
        void api.window.showInformationMessage(t('jupyter.restarted'))
      }
    ),
    api.commands.registerCommand(
      'code-static.jupyter.clearOutputs',
      async () => {
        const editor = api.window.activeNotebookEditor
        if (editor == null) return
        const notebook = editor.notebook
        const cells: vscode.NotebookCellData[] = []
        for (let i = 0; i < notebook.cellCount; i++) {
          const cell = notebook.cellAt(i)
          const data = new api.NotebookCellData(
            cell.kind,
            cell.document.getText(),
            cell.document.languageId
          )
          data.metadata = { ...cell.metadata }
          data.outputs = []
          cells.push(data)
        }
        const edit = new api.WorkspaceEdit()
        edit.set(notebook.uri, [
          api.NotebookEdit.replaceCells(
            new api.NotebookRange(0, notebook.cellCount),
            cells
          )
        ])
        await api.workspace.applyEdit(edit)
      }
    )
  ]
}
