// clangd.wasm の起動。
//
// 採用: @decompme/clangd-wasm-core-small 23.1.5（LLVM 23.1.5、size最適化版）。
// - ラッパー @decompme/clangd-wasm はMIT、コアはLLVMライセンス同梱
// - clangd.wasm は61.6MB（gzip約17MB）。jsDelivrは20MB超ファイルを403にするため
//   unpkgから取得する（gzip配信、CORS許可あり）
// - sysrootヘッダは同梱されていないため、Phase 3で使うYoWASP clangの
//   llvm-resources.tar（jsDelivr、gzip約4.3MB）から include/ を展開して供給する
// - 実行は public/lsp/clangd.worker.js（classic Worker）。distには同梱しない
import type { LspServerDefinition, StartedServer } from './bridge'
import { collectWorkspaceFiles, readWorkspaceFile } from './files'

const CLANGD_BASE_URL =
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/dist'
const SYSROOT_URL =
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/gen/llvm-resources.tar'

export const CLANGD_EXTENSIONS = [
  '.c',
  '.h',
  '.cpp',
  '.cc',
  '.cxx',
  '.hpp',
  '.hh',
  '.hxx'
]

const SOURCE_EXTENSIONS = ['.c', '.cpp', '.cc', '.cxx']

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
    isCpp ? '-std=gnu++17' : '-std=c17'
  ]
}

async function startClangd(
  onProgress: (message: string) => void
): Promise<StartedServer> {
  onProgress('clangd: ワークスペースを収集中…')
  const { files, roots } = await collectWorkspaceFiles(CLANGD_EXTENSIONS, [
    '.clangd',
    'compile_commands.json'
  ])

  // compile_commands.json が無いルートには既定フラグで生成してclangd FSへだけ置く
  // （ZenFSには書かない。.clangd / 既存compile_commands.jsonは尊重する）
  for (const root of roots) {
    if (files[`${root}/compile_commands.json`] != null) continue
    const entries = Object.keys(files)
      .filter(
        (path) =>
          path.startsWith(`${root}/`) &&
          SOURCE_EXTENSIONS.some((ext) => path.toLowerCase().endsWith(ext))
      )
      .map((file) => ({
        directory: root,
        file,
        arguments: ['clang', ...defaultFlags(file), '-c', file]
      }))
    if (entries.length > 0) {
      files[`${root}/compile_commands.json`] = JSON.stringify(entries)
    }
  }

  const workerUrl = new URL('lsp/clangd.worker.js', document.baseURI)
  const worker = new Worker(workerUrl)
  let messageHandler: ((message: Record<string, unknown>) => void) | null = null
  let workerError: Error | null = null

  const ready = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('clangdの起動がタイムアウトしました')),
      300000
    )
    worker.onmessage = (event: MessageEvent) => {
      const msg = event.data as { type: string; message?: unknown }
      if (msg.type === 'progress') {
        onProgress(`clangd: ${String(msg.message)}`)
      } else if (msg.type === 'ready') {
        clearTimeout(timer)
        resolve()
      } else if (msg.type === 'error') {
        clearTimeout(timer)
        workerError = new Error(String(msg.message))
        reject(workerError)
      } else if (msg.type === 'lsp') {
        messageHandler?.(msg.message as Record<string, unknown>)
      } else if (msg.type === 'stderr') {
        console.warn('[clangd]', msg.message)
      }
    }
    worker.onerror = (event) => {
      clearTimeout(timer)
      reject(new Error(event.message || 'clangd Workerエラー'))
    }
  })

  onProgress('clangd: ダウンロード中…（初回のみ約21MB）')
  worker.postMessage({
    type: 'init',
    baseURL: CLANGD_BASE_URL,
    sysrootURL: SYSROOT_URL,
    args: [
      '--background-index=false',
      '--header-insertion=never',
      '--pch-storage=memory',
      '--log=error'
    ],
    files
  })
  await ready
  if (workerError != null) throw workerError

  return {
    transport: {
      send: (message) => worker.postMessage({ type: 'lsp', message }),
      onMessage: (handler) => {
        messageHandler = handler
      },
      dispose: () => worker.terminate()
    },
    initializationOptions: {
      // compile_commands.jsonに無いファイル用。-stdは言語で変わるため含めない
      fallbackFlags: defaultFlags('main.c').filter((flag) => !flag.startsWith('-std='))
    },
    onDocumentOpen: (path, text) => {
      worker.postMessage({ type: 'writeFile', path, content: text })
    },
    onFileChanged: async (path, type) => {
      if (type === 'deleted') {
        worker.postMessage({ type: 'deleteFile', path })
        return
      }
      const content = await readWorkspaceFile(path)
      if (content != null) worker.postMessage({ type: 'writeFile', path, content })
    },
    dispose: () => worker.terminate()
  }
}

export const clangdDefinition: LspServerDefinition = {
  id: 'clangd',
  displayName: 'clangd',
  languageIds: ['c', 'cpp'],
  fileExtensions: CLANGD_EXTENSIONS,
  start: startClangd
}
