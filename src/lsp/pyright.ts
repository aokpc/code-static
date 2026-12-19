// Pyright（basedpyrightブラウザ版）の起動。
//
// 採用: browser-basedpyright 1.40.2（MIT）。
// - pyright.worker.js は18.0MB（gzip約3.2MB）。typeshedスタブ同梱のため
//   別途スタブ入手が不要（@typefox/pyright-browser は1.9MBと小さいが
//   typeshedをクライアント側で供給する必要があり見送り）
// - jsDelivrから遅延ロードし、blob URL化してWorkerを起動する。distには同梱しない
// - ワークスペースの.pyは initializationOptions.files で仮想FSへ供給する
import { t } from '../i18n'
import { verifySha256 } from '../core/integrity'
import { readLspConfig } from './config-reader'
import type { LspServerDefinition, StartedServer } from './bridge'
import { collectWorkspaceFiles, workspaceRoots } from './files'
import { SITE_PACKAGES_DIR } from '../shell/tool-protocol'
import { zenfsPromises } from '../core/vfs'
import { PYRIGHT_WORKER_URL } from '../core/toolchain'
import { walkZenfs } from '../core/walk'
import { fetchWithTimeout } from '../core/net'
import {
  attachWorkerConsoleForwarding,
  attachWorkerErrorForwarding,
  isWorkerConsoleMessage,
  workerConsolePrelude
} from '../core/console-channel'
// 組み込みシム（cv2_imshow / serial）の型スタブ（.pyi）はシム本体と
// 同所（src/avfs/display/python-shim/）に置き、avfs-files zip で
// 実 FS（/home/user/.local/avfs-files/python-shim/）へ展開される。
// Pyright へはその実 path のまま初期投入し、extraPaths にも実 path を
// 入れる（定義ジャンプで実ファイルが開く）。実 cv2 は pip install
// opencv-python 済みなら site-packages 側の実スタブが解決する
// （表示系シムは cv2 と競合しない cv2_imshow として分離）。
// tkinterは本家のみでスタブ供給なし。PySide6はnative有効時のみ
// 公式.pyiを実FSへ展開して供給する（pyside6-stubs.ts）。
// pygameはPyodide公式wheelに.pyiが含まれないため、同版2.5.7の
// 公式wheel収録.pyiをpython-shim/pygame-stubs/pygame/へ同梱し、
// その親（pygame-stubs）をextraPathsへ入れて供給する
import { AVFS_PYTHON_SHIM_DIR } from '../core/avfs-files-core.js'
import {
  PYSIDE6_STUBS_DIR,
  collectPySide6StubFiles,
  isPySide6NativeEnabled
} from './pyside6-stubs'

/** シム型スタブの実 FS 上のルート（extraPaths の末尾に入れる） */
const SHIM_STUBS_DIR = AVFS_PYTHON_SHIM_DIR

/** pygame公式型スタブの実 FS 上のルート（pygame/ の親） */
const PYGAME_STUBS_DIR = `${AVFS_PYTHON_SHIM_DIR}/pygame-stubs`

// スタブ対象モジュールだけを投入する。python-shim 配下には
// threading / socket 等のシム実装も同居するが、それらを入れると
// typeshed の標準ライブラリスタブを上書きしてしまうため対象外。
// .py 本体も併置する（stub-only 扱いの
// reportMissingModuleSource 警告を import 行に出さないため）
const SHIM_STUB_REL_PATHS = [
  'cv2_imshow.pyi',
  'cv2_imshow.py',
  'serial/__init__.pyi',
  'serial/__init__.py',
  'serial/serialutil.pyi',
  'serial/serialutil.py',
  'serial/tools/__init__.pyi',
  'serial/tools/__init__.py',
  'serial/tools/list_ports.pyi',
  'serial/tools/list_ports.py'
]

/**
 * 実 FS へ展開済みのシム型スタブを実 path のまま集める。
 * zip 未展開（取得失敗等）なら空表で Pyright 自体は起動させる。
 */
async function collectShimStubFiles(): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  await Promise.all(SHIM_STUB_REL_PATHS.map(async (rel) => {
    const path = `${SHIM_STUBS_DIR}/${rel}`
    try {
      files[path] = await zenfsPromises.readFile(path, 'utf8')
    } catch {
      // 未展開・削除済みは飛ばす
    }
  }))
  // pygame公式.pyiは数が多いため固定リストではなく走査で集める。
  // 空の.pyを併置しないとstub-only扱いで
  // reportMissingModuleSource警告がimport行に出る
  try {
    for await (const entry of walkZenfs(PYGAME_STUBS_DIR, new Set())) {
      if (entry.directory || !entry.name.endsWith('.pyi')) continue
      try {
        files[entry.path] = await zenfsPromises.readFile(entry.path, 'utf8')
        files[entry.path.replace(/\.pyi$/, '.py')] = ''
      } catch {
        // 読めないファイルは飛ばす
      }
    }
  } catch {
    // 未展開は飛ばす
  }
  if (Object.keys(files).length === 0) {
    console.warn(
      'シム型スタブが実FSにありません（avfs-files未展開？）: ' +
        SHIM_STUBS_DIR)
  }
  return files
}

export const PYRIGHT_EXTENSIONS = ['.py', '.pyi']

const MAX_SITE_PACKAGES_FILES = 3000
const MAX_SITE_PACKAGES_BYTES = 24 * 1024 * 1024

/**
 * pipで入れたパッケージ（永続site-packages）の.py/.pyiを集める。
 * basedpyrightの仮想FSへ初期投入し、import解決・補完に使う。
 * ファイル数が多い場合は.pyiを優先して上限で打ち切る。
 */
async function collectSitePackagesFiles(): Promise<Record<string, string>> {
  const decoder = new TextDecoder()
  const candidates: string[] = []
  for await (const entry of walkZenfs(
    SITE_PACKAGES_DIR,
    new Set(['__pycache__'])
  )) {
    if (!entry.directory && /\.(py|pyi)$/i.test(entry.name)) {
      candidates.push(entry.path)
    }
  }
  candidates.sort((a, b) => {
    const rank = (path: string) => (path.endsWith('.pyi') ? 0 : 1)
    return rank(a) - rank(b) || a.localeCompare(b)
  })
  const files: Record<string, string> = {}
  let total = 0
  for (const path of candidates.slice(0, MAX_SITE_PACKAGES_FILES)) {
    try {
      const data = await zenfsPromises.readFile(path)
      total += data.length
      if (total > MAX_SITE_PACKAGES_BYTES) break
      files[path] = decoder.decode(data)
    } catch {
      // 読めないファイルは飛ばす
    }
  }
  return files
}

async function fetchWorkerText(
  onProgress: (message: string) => void
): Promise<string> {
  // CDN取得の自動再試行方針に合わせ、5xx・ネットワークエラーは
  // 最大5回まで再試行する（fetchBytesCapped経由でないため個別対応）
  let response: Response | null = null
  let lastError: unknown = null
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, 1000 * 2 ** (attempt - 1))
      )
    }
    try {
      response = await fetchWithTimeout(
        PYRIGHT_WORKER_URL,
        attempt > 0 ? { cache: 'reload' } : {},
        60_000
      )
    } catch (error) {
      lastError = error
      response = null
      continue
    }
    if (response.ok) break
    lastError = new Error(
      t('pyright.fetchFailed', {
        status: response.status,
        url: PYRIGHT_WORKER_URL
      })
    )
    if (response.status < 500) throw lastError
    response = null
  }
  if (response == null) throw lastError
  const total = Number(response.headers.get('content-length')) || 0
  if (response.body == null || total === 0) return response.text()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let lastPercent = -1
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    const percent = Math.floor((loaded / total) * 100)
    if (percent !== lastPercent) {
      lastPercent = percent
      onProgress(t('pyright.downloadingPct', { percent }))
    }
  }
  const out = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return new TextDecoder().decode(out)
}

async function startPyright(
  onProgress: (message: string) => void
): Promise<StartedServer> {
  onProgress(t('pyright.collecting'))
  const { files } = await collectWorkspaceFiles(PYRIGHT_EXTENSIONS, [
    'pyrightconfig.json',
    'pyproject.toml'
  ])
  Object.assign(files, await collectSitePackagesFiles())
  Object.assign(files, await collectShimStubFiles())
  // PySide6本家はnative有効時のみ公式.pyiを供給（disabledでは空）
  Object.assign(files, await collectPySide6StubFiles())

  onProgress(t('pyright.downloading'))
  const workerText = await fetchWorkerText(onProgress)
  await verifySha256(
    new TextEncoder().encode(workerText),
    '59e01c8e13db9ea4ce2107b6341915ed57987385fc5d116d85ec06dea7ea892b',
    'pyright.worker.js'
  )
  // console捕捉を先頭へ注入し、Worker内のconsole・エラーも
  // 出力チャンネル「console」へ転送する（SHA検証は元のworkerTextで済み）
  const blobUrl = URL.createObjectURL(
    new Blob([workerConsolePrelude() + workerText], {
      type: 'text/javascript'
    })
  )

  const workers: Worker[] = []
  let disposed = false
  let errorHandler: ((message: string) => void) | null = null
  let workerError: string | null = null
  const reportError = (message: string): void => {
    if (disposed) return
    workerError = message
    console.error('[pyright]', message)
    errorHandler?.(message)
  }
  const createWorker = (): Worker => {
    const worker = new Worker(blobUrl, { name: 'pyright' })
    attachWorkerConsoleForwarding(worker, 'pyright')
    attachWorkerErrorForwarding(worker, 'pyright')
    worker.onerror = (event) => {
      reportError(event.message || t('pyright.workerError'))
    }
    if (disposed) {
      worker.terminate()
      return worker
    }
    workers.push(worker)
    return worker
  }
  const disposeAll = (): void => {
    if (disposed) return
    disposed = true
    for (const worker of workers.splice(0)) worker.terminate()
    URL.revokeObjectURL(blobUrl)
  }
  const foreground = createWorker()
  let messageHandler: ((message: Record<string, unknown>) => void) | null = null
  const queued: Record<string, unknown>[] = []

  foreground.onmessage = (event: MessageEvent) => {
    // console転送メッセージはLSPへ流さない
    if (isWorkerConsoleMessage(event.data)) return
    const msg = event.data as {
      type?: string
      initialData?: unknown
      port?: MessagePort
    }
    if (msg != null && msg.type === 'browser/newWorker' && msg.port != null) {
      // basedpyrightが解析用バックグラウンドWorkerを要求してくる
      const background = createWorker()
      background.postMessage(
        {
          type: 'browser/boot',
          mode: 'background',
          initialData: msg.initialData,
          port: msg.port
        },
        [msg.port]
      )
      return
    }
    const message = event.data as Record<string, unknown>
    if (messageHandler != null) messageHandler(message)
    else queued.push(message)
  }
  foreground.postMessage({ type: 'browser/boot', mode: 'foreground' })

  // IDE本体ではregisterLspServerが登録したreader経由でsettings.jsonを
  // 読む。スマホ版はreader未登録のため既定のstandardになる
  const typeCheckingMode = readLspConfig(
    'code-static.lsp.pyright',
    'typeCheckingMode',
    'standard'
  )

  return {
    transport: {
      send: (message) => foreground.postMessage(message),
      onMessage: (handler) => {
        messageHandler = handler
        for (const message of queued.splice(0)) handler(message)
      },
      onError: (handler) => {
        errorHandler = handler
        if (workerError != null) handler(workerError)
      },
      dispose: disposeAll
    },
    initializationOptions: { files },
    configuration: () => {
      const analysis = {
        typeCheckingMode,
        pythonVersion: '3.14',
        autoImportCompletions: true,
        diagnosticMode: 'openFilesOnly',
        // ワークスペースルート直下のモジュールもimportできるようにする。
        // シムスタブは末尾（ワークスペースやpip実パッケージを優先）
        extraPaths: [
          ...workspaceRoots(),
          SITE_PACKAGES_DIR,
          // pygame.pyシム本体より公式.pyiパッケージを優先する
          PYGAME_STUBS_DIR,
          SHIM_STUBS_DIR,
          ...(isPySide6NativeEnabled() ? [PYSIDE6_STUBS_DIR] : [])
        ]
      }
      // sectionが 'python' でも 'python.analysis' でも読める形で返す
      return { analysis, ...analysis }
    },
    dispose: disposeAll
  }
}

export const pyrightDefinition: LspServerDefinition = {
  id: 'pyright',
  displayName: 'Pyright',
  languageIds: ['python'],
  fileExtensions: PYRIGHT_EXTENSIONS,
  // 仮想FSは初期投入のみで後から追加できないため、
  // 開いていないファイルの作成/変更を疑似didOpenで同期する
  syncUnopenedFiles: true,
  // 疑似didOpenだけではimport解決の存在判定に載らないため、
  // .pyの作成/削除では再起動して初期投入し直す（デバウンスで1回にまとめる）
  restartOnFileCreateDelete: true,
  // NotebookのPythonセルにもセマンティックハイライト等を効かせる
  supportNotebookCells: true,
  start: startPyright
}
