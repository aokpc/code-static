// clangd.wasm の起動。
//
// 採用: @decompme/clangd-wasm-core-small 23.1.5（LLVM 23.1.5、size最適化版）。
// - ラッパー @decompme/clangd-wasm はMIT、コアはLLVMライセンス同梱
// - clangd.wasm は61.6MB（gzip約17MB）。jsDelivrは20MB超ファイルを403にするため
//   unpkgから取得する（gzip配信、CORS許可あり）
// - sysrootヘッダは同梱されていないため、Phase 3で使うYoWASP clangの
//   llvm-resources.tar（jsDelivr、gzip約4.3MB）から include/ を展開して供給する
// - 実行は public/lsp/clangd.worker.js（classic Worker）。distには同梱しない
//
// Arduino対応: .inoとArduino向け.cpp/.hには、コンパイル用資産
// （Arduino core / avr-libc / 同梱ライブラリのヘッダ）をclangd FSへ投入し、
// AVR向けフラグ（-mmcu=atmega328p等、コンパイル時と同一の定義・includeパス）
// で解析する。資産取得はArduinoファイルがあるときだけ遅延ロードする。
// 通常のC/C++は従来どおりwasm32-wasip1前提のフラグ。
import { t } from '../i18n'
import {
  arduinoClangFlags,
  fetchArduinoHeaderTexts,
  isArduinoSource,
  sketchIncludes,
  transformSketchForClangd
} from '../arduino/arduino-assets'
import { collectAllUserLibraryHeaders } from '../arduino/arduino-libs'
import { SYSROOT_TAR_URL } from '../core/builtin-files'
import type { LspServerDefinition, StartedServer } from './bridge'
import { collectWorkspaceFiles, readWorkspaceFile } from './files'
import { sharedMemoryProbe } from '../shell/stdin-channel'
import { createClassicWorker } from '../core/worker-blob'
import { CLANGD_BASE_URL } from '../core/toolchain'
import { GUEST_STUB_FILES } from '../core/avfs-files-core.js'
import { zenfsPromises } from '../core/vfs'

/**
 * clangd.wasm（core-small）はpthreadビルドで、共有メモリ
 * （SharedArrayBuffer）が必須。単スレッド版は配布されていない。
 * 起動可否はcrossOriginIsolatedフラグではなく実測プローブ
 * （SAB生成＋共有wasmメモリ生成）で判定する。Safariでは
 * COEP credentialless未対応で隔離フラグが立たない一方、共有メモリ
 * 自体は生成できる場合があり、フラグ判定だと誤って止めてしまうため。
 * Worker側で実際に失敗した場合は、その段階と実エラーを表示する。
 */
export function clangdUnavailableReason(): string | null {
  const probe = sharedMemoryProbe()
  // 最終判定は「共有メモリをスレッドWorkerへpostMessageで渡せるか」。
  // SABコンストラクタはCOOP/COEPが無いと隠されるが共有wasmメモリ経由では
  // インスタンスを取得でき（Safari実測）、ポリフィルでコンストラクタも
  // 補える。ただしpostMessageでの共有自体はcross-origin isolationが
  // 無いと例外になるため、そこがpthread起動の実条件になる
  if (probe.sharedMemory && probe.sabCloneable) return null
  return (
    t('clangd.unavailable', {
      sharedMemory: String(probe.sharedMemory),
      sabCloneable: String(probe.sabCloneable),
      sabGlobal: String(probe.sabGlobal)
    })
  )
}

/** デバッグ情報用: clangd Worker側の環境報告と直近の失敗段階。 */
export interface ClangdDiagnostics {
  mainProbe: ReturnType<typeof sharedMemoryProbe>
  workerEnv: Record<string, unknown> | null
  lastError: string | null
}

let workerEnv: Record<string, unknown> | null = null
let lastClangdError: string | null = null

export function getClangdDiagnostics(): ClangdDiagnostics {
  return { mainProbe: sharedMemoryProbe(), workerEnv, lastError: lastClangdError }
}


export const CLANGD_EXTENSIONS = [
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.cxx',
  '.hpp',
  '.hh',
  '.hxx',
  '.ino'
]

const SOURCE_EXTENSIONS = ['.c', '.cpp', '.cc', '.cxx', '.ino']

/** wasm32-wasi前提の既定コンパイルフラグ（Phase 3のclang実行と揃える）。 */
function defaultFlags(file: string): string[] {
  const isCpp = /\.(cpp|cc|cxx|hpp|hh|hxx)$/i.test(file)
  return [
    '--target=wasm32-wasip1',
    '-nostdinc',
    // libc++のヘッダはC++のときだけCライブラリより前に置く
    // （<cctype>等の#include_next前提。Cに入れると<stdio.h>等が
    // libc++ラッパーに解決されてしまう）
    ...(isCpp ? ['-I/sysroot/include/c++/v1'] : []),
    '-I/sysroot/include/wasm32-wasip1',
    '-I/sysroot/include',
    // guest スタブヘッダ（socket.h / termios.h 等）の実 path。
    // コンパイル時の -internal-isystem /usr/include と揃える
    '-I/usr/include',
    isCpp ? '-std=gnu++17' : '-std=c17'
  ]
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

/** ファイルごとのコンパイル引数（Arduino向けか通常かで切り替え）。 */
let userLibraryIncludeDirs: string[] = []

function argumentsFor(file: string, arduino: boolean): string[] {
  if (arduino) {
    return [
      'clang',
      // .inoは拡張子から言語判定できないため明示する
      ...(file.toLowerCase().endsWith('.ino') ? ['-x', 'c++'] : []),
      ...arduinoClangFlags(dirOf(file), userLibraryIncludeDirs),
      // Arduino前処理の自動include相当（プロトタイプはbridgeのテキスト変換）
      ...(file.toLowerCase().endsWith('.ino')
        ? ['-include', 'Arduino.h']
        : []),
      '-c',
      file
    ]
  }
  return ['clang', ...defaultFlags(file), '-c', file]
}


// clangd.wasm（61.6MB）のコンパイル済み Module をメインスレッドで
// 保持し、clangd 再起動（アイドル停止後の再開・DB 再読込等）では
// Worker へ渡して再コンパイルを避ける。Module は structured clone
// 可能で、pthread Worker 群も同じ Module から instantiate する
// （Emscripten グルーが wasmModule を各 pthread へ渡す）。
// 初回は compileStreaming でダウンロードと並行にコンパイルする。
// 失敗時は null を返し、Worker 側の従来経路（locateFile から
// instantiateStreaming）に任せる
let clangdModulePromise: Promise<WebAssembly.Module | null> | null = null
function ensureClangdModule(): Promise<WebAssembly.Module | null> {
  clangdModulePromise ??= (async () => {
    const url = `${CLANGD_BASE_URL}/clangd.wasm`
    try {
      return await WebAssembly.compileStreaming(fetch(url))
    } catch {
      // compileStreaming 不可（MIME 等）ならバイト列経由で一度だけ試す
      try {
        const response = await fetch(url)
        if (!response.ok) return null
        return await WebAssembly.compile(await response.arrayBuffer())
      } catch {
        return null
      }
    }
  })()
  return clangdModulePromise
}

async function startClangd(
  onProgress: (message: string) => void
): Promise<StartedServer> {
  const unavailable = clangdUnavailableReason()
  if (unavailable != null) throw new Error(unavailable)
  // ファイル収集と並行に wasm コンパイルを始める（初回のみ実働）
  const clangdModule = ensureClangdModule()
  onProgress(t('clangd.collecting'))
  const { files, roots } = await collectWorkspaceFiles(CLANGD_EXTENSIONS, [
    '.clangd',
    'compile_commands.json'
  ])

  // Arduino向けファイルの判定（同じフォルダに.inoがある.cpp/.hも含む）
  const inoDirs = new Set(
    Object.keys(files)
      .filter((path) => path.toLowerCase().endsWith('.ino'))
      .map(dirOf)
  )
  const arduinoFiles = new Set<string>()
  const classify = (path: string, text: string | null): boolean => {
    const arduino = isArduinoSource(path, text, inoDirs.has(dirOf(path)))
    if (arduino) arduinoFiles.add(path)
    else arduinoFiles.delete(path)
    return arduino
  }
  for (const [path, text] of Object.entries(files)) {
    if (SOURCE_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext)) ||
        /\.(h|hpp|hh|hxx)$/i.test(path)) {
      classify(path, text)
    }
  }

  // Arduinoヘッダ資産の遅延取得（Arduinoファイルがあるときだけ）
  let arduinoAssetsLoaded = false
  let arduinoAssetsLoading: Promise<void> | null = null
  const loadedIncludes = new Set<string>()
  const collectIncludes = (): string[] => {
    const includes = new Set<string>()
    for (const path of arduinoFiles) {
      const text = files[path]
      if (text) for (const inc of sketchIncludes(text)) includes.add(inc)
    }
    return [...includes]
  }
  const loadArduinoAssets = async (
    write: (path: string, content: string) => void
  ): Promise<void> => {
    // 並行呼び出しで別のincludeが増えた場合、進行中の取得完了後に
    // 不足分を改めて取得する（1回のawaitで済ませると取りこぼす）
    for (;;) {
      const includes = collectIncludes()
      const missing = includes.filter((inc) => !loadedIncludes.has(inc))
      if (arduinoAssetsLoaded && missing.length === 0) return
      if (arduinoAssetsLoading != null) {
        await arduinoAssetsLoading.catch(() => {})
        continue
      }
      break
    }
    const includes = collectIncludes()
    arduinoAssetsLoading ??= (async () => {
      onProgress(t('clangd.fetchingArduinoHeaders'))
      const headers = await fetchArduinoHeaderTexts(includes)
      for (const [path, content] of Object.entries(headers)) {
        write(path, content)
      }
      for (const inc of includes) loadedIncludes.add(inc)
      arduinoAssetsLoaded = true
    })().finally(() => {
      arduinoAssetsLoading = null
    })
    await arduinoAssetsLoading
  }

  if (arduinoFiles.size > 0) {
    await loadArduinoAssets((path, content) => {
      files[path] = content
    }).catch((error) => {
      console.warn('[clangd] Arduinoヘッダ取得に失敗:', error)
    })
    // インストール済みユーザーライブラリのヘッダ（実パス座標で供給し、
    // 定義ジャンプでZenFS上の実ファイルを開けるようにする）
    const userLibs = await collectAllUserLibraryHeaders().catch(() => null)
    if (userLibs) {
      userLibraryIncludeDirs = userLibs.includeDirs
      for (const [path, content] of Object.entries(userLibs.files)) {
        files[path] = content
      }
    }
  }

  // guest スタブヘッダを実 FS（/usr/include/...）から読んで
  // 実 path のまま供給する（定義ジャンプで実ファイルが開く。
  // 未配置なら飛ばす）
  await Promise.all(
    Object.values(GUEST_STUB_FILES).flat()
      .filter((rel) => rel.startsWith('/include/'))
      .map(async (rel) => {
        const path = `/usr${rel}`
        try {
          files[path] = await zenfsPromises.readFile(path, 'utf8')
        } catch {
          // 未配置・削除済みは飛ばす
        }
      })
  )

  // compile_commands.json が無いルートには既定フラグで生成してclangd FSへだけ置く
  // （ZenFSには書かない。.clangd / 既存compile_commands.jsonは尊重する）
  const userDbRoots = new Set(
    roots.filter((root) => files[`${root}/compile_commands.json`] != null)
  )
  const buildDb = (root: string): string => {
    const entries = Object.keys(files)
      .filter(
        (path) =>
          path.startsWith(`${root}/`) &&
          SOURCE_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext))
      )
      .map((file) => ({
        directory: root,
        file,
        arguments: argumentsFor(file, arduinoFiles.has(file))
      }))
    return JSON.stringify(entries)
  }
  for (const root of roots) {
    if (userDbRoots.has(root)) continue
    const db = buildDb(root)
    if (db !== '[]') files[`${root}/compile_commands.json`] = db
  }

  const workerUrl = new URL('lsp/clangd.worker.js', document.baseURI)
  const worker = createClassicWorker(workerUrl, 'clangd')
  let messageHandler: ((message: Record<string, unknown>) => void) | null = null
  let errorHandler: ((message: string) => void) | null = null
  let workerError: Error | null = null
  let readyDone = false

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(t('clangd.startTimeout'))),
      300000
    )
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as {
        type: string
        message?: unknown
        env?: Record<string, unknown>
      }
      if (msg.type === 'env') {
        workerEnv = msg.env ?? null
      } else if (msg.type === 'progress') {
        onProgress(`clangd: ${String(msg.message)}`)
      } else if (msg.type === 'ready') {
        clearTimeout(timer)
        readyDone = true
        resolve()
      } else if (msg.type === 'error') {
        clearTimeout(timer)
        lastClangdError = String(msg.message)
        workerError = new Error(lastClangdError)
        // ready後の失敗（wasm初期化失敗等）はtransport経由でbridgeへ伝える
        if (readyDone) errorHandler?.(workerError.message)
        else reject(workerError)
      } else if (msg.type === 'lsp') {
        messageHandler?.(msg.message as Record<string, unknown>)
      } else if (msg.type === 'stderr') {
        console.warn('[clangd]', msg.message)
      }
    }
    worker.onerror = (event) => {
      clearTimeout(timer)
      const message = event.message || t('clangd.workerError')
      lastClangdError = message
      if (readyDone) errorHandler?.(message)
      else reject(new Error(message))
    }
  })

  onProgress(t('clangd.downloading'))
  worker.postMessage({
    type: 'init',
    baseURL: CLANGD_BASE_URL,
    // コンパイル済み Module（取得失敗時は null で従来経路）
    wasmModule: await clangdModule,
    sysrootURL: SYSROOT_TAR_URL,
    args: [
      '--background-index=false',
      '--header-insertion=never',
      '--pch-storage=memory',
      // 既定はhardwareConcurrency分だけ非同期スレッドを作る。ブラウザ内では
      // 解析の並列度よりCPUピーク抑制を優先し2本に制限する
      // （Safariで大きめCファイルを開くとCPU 400%台になる報告への緩和。
      // 主因はwasmバックグラウンドコンパイルで、これは解析側の上限）
      '-j=2',
      '--log=error'
    ],
    files
  })
  try {
    await ready
  } catch (e) {
    // 起動失敗時にWorkerを残さない
    worker.terminate()
    throw e
  }
  if (workerError != null) {
    worker.terminate()
    throw workerError
  }

  // 起動時点のDBに載っていたArduinoファイル。これ以外が後から現れたら
  // clangdはcompile_commands.jsonの変更を拾えない（wasm FS）ため再起動する
  const initialArduinoFiles = new Set(arduinoFiles)
  let restartRequested = false
  const writeToWorker = (path: string, content: string): void => {
    worker.postMessage({ type: 'writeFile', path, content })
  }
  /** compile_commands.jsonを再生成して書き戻し、通知すべきパスを返す。 */
  const refreshDb = (): string[] => {
    const changed: string[] = []
    for (const root of roots) {
      if (userDbRoots.has(root)) continue
      const dbPath = `${root}/compile_commands.json`
      files[dbPath] = buildDb(root)
      writeToWorker(dbPath, files[dbPath])
      changed.push(dbPath)
    }
    return changed
  }
  /** Arduinoファイルなら資産を揃え、DBへ反映する。 */
  const ensureArduino = async (
    path: string,
    text: string | null
  ): Promise<string[]> => {
    if (path.toLowerCase().endsWith('.ino')) inoDirs.add(dirOf(path))
    const wasArduino = arduinoFiles.has(path)
    const arduino = classify(path, text)
    if (!arduino && !wasArduino) return []
    if (text != null) files[path] = text
    if (arduino) {
      await loadArduinoAssets(writeToWorker).catch((error) => {
        console.warn('[clangd] Arduinoヘッダ取得に失敗:', error)
      })
      if (!initialArduinoFiles.has(path) && !restartRequested) {
        restartRequested = true
        startedServer.requestRestart?.()
      }
    }
    return refreshDb()
  }

  const startedServer: StartedServer = {
    transport: {
      send: (message) => worker.postMessage({ type: 'lsp', message }),
      onMessage: (handler) => {
        messageHandler = handler
      },
      onError: (handler) => {
        errorHandler = handler
        // ハンドラ登録前に届いていた失敗も伝える
        if (workerError != null) handler(workerError.message)
      },
      dispose: () => worker.terminate()
    },
    initializationOptions: {
      // compile_commands.jsonに無いファイル用。-stdは言語で変わるため含めない。
      // ArduinoファイルはDB経由でAVRフラグが付く（新規作成時はDBを再生成する）
      fallbackFlags: defaultFlags('main.c').filter((flag) => !flag.startsWith('-std='))
    },
    onDocumentOpen: async (path, text) => {
      writeToWorker(path, text)
      files[path] = text
      return ensureArduino(path, text)
    },
    onFileChanged: async (path, type) => {
      if (type === 'deleted') {
        worker.postMessage({ type: 'deleteFile', path })
        delete files[path]
        if (arduinoFiles.delete(path)) return refreshDb()
        return []
      }
      const content = await readWorkspaceFile(path)
      if (content != null) {
        writeToWorker(path, content)
        files[path] = content
        return ensureArduino(path, content)
      }
      return []
    },
    dispose: () => worker.terminate()
  }
  return startedServer
}

export const clangdDefinition: LspServerDefinition = {
  id: 'clangd',
  displayName: 'clangd',
  languageIds: ['c', 'cpp'],
  fileExtensions: CLANGD_EXTENSIONS,
  // .inoはArduino前処理（プロトタイプ生成）を行ってからclangdへ渡す
  transformText: (path, text) =>
    path.toLowerCase().endsWith('.ino') ? transformSketchForClangd(text) : text,
  unavailableReason: clangdUnavailableReason,
  start: startClangd
}
