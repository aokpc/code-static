// TypeScript / JSX実行（legacy node-typescript.ts から移行）。
//
// esbuild-wasm（MIT、14MB）を遅延ロードし、.ts / .mts / .cts /
// .tsx / .jsxを変換してからCJS/ESMローダへ渡す。
// esbuild-wasmのtransformは非同期のみのため、CJSの同期requireで
// 読まれるTSファイルは実行開始前に走査して事前変換しておく
// （上限あり）。ESM import経由は都度変換できる。
// 実行中に生成されたTSファイルの同期requireは未対応（理由付きエラー）。
//
// このモジュールは動的 import 専用（?url 資産を含むため、
// Node 上の単体テストが node.js 経由で静的に読まないようにする）。
import wasmUrl from 'esbuild-wasm/esbuild.wasm?url'
import { transformCache } from './node-ts-cache.js'

function loaderOf(filename) {
  if (filename.endsWith('.tsx')) return 'tsx'
  if (filename.endsWith('.jsx')) return 'jsx'
  return 'ts'
}

let esbuildPromise = null

function loadEsbuild() {
  if (esbuildPromise == null) {
    esbuildPromise = (async () => {
      const esbuild = await import('esbuild-wasm')
      await esbuild.initialize({
        wasmURL: new URL(wasmUrl, import.meta.url).href,
        worker: false
      })
      return esbuild
    })()
    esbuildPromise.catch(() => {
      esbuildPromise = null
    })
  }
  return esbuildPromise
}

export async function transformTypeScript(source, filename, format) {
  const esbuild = await loadEsbuild()
  const result = await esbuild.transform(source, {
    loader: loaderOf(filename),
    format,
    target: 'es2022',
    sourcefile: filename,
    jsx: 'transform'
  })
  return result.code
}

const MAX_PRELOAD_FILES = 200
const MAX_PRELOAD_BYTES = 8 * 1024 * 1024

/**
 * TSファイルを事前変換する。CJS形式とESM形式の両方を用意する
 * （どちらで読まれるか事前に分からないため）。上限を超えた分は
 * 変換せず、require時に理由付きエラーになる。
 */
export async function preloadTypeScript(files) {
  let count = 0
  let bytes = 0
  for (const file of files) {
    if (count >= MAX_PRELOAD_FILES || bytes > MAX_PRELOAD_BYTES) break
    const cached = transformCache.get(file.path)
    if (cached != null && cached.source === file.source) continue
    count++
    bytes += file.source.length
    try {
      const [cjs, esm] = await Promise.all([
        transformTypeScript(file.source, file.path, 'cjs'),
        transformTypeScript(file.source, file.path, 'esm')
      ])
      transformCache.set(file.path, { source: file.source, cjs, esm })
    } catch {
      // 変換エラーは実行時に再現させるためキャッシュしない
      transformCache.delete(file.path)
    }
  }
}
