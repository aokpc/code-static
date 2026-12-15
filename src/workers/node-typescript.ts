// TypeScript / JSX実行（独自Node第3段階）。
//
// esbuild-wasm（MIT、14MB）を遅延ロードし、.ts / .mts / .cts /
// .tsx / .jsxを変換してから既存のCJS/ESMローダへ渡す。
// esbuild-wasmのtransformは非同期のみのため、CJSの同期requireで
// 読まれるTSファイルは実行開始前にスナップショットを走査して
// 事前変換しておく（上限あり）。ESM import経由は都度変換できる。
// 実行中に生成されたTSファイルの同期requireは未対応（理由付きエラー）。
import wasmUrl from 'esbuild-wasm/esbuild.wasm?url'

export const TS_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.jsx']

export function isTypeScriptFile(filename: string): boolean {
  if (filename.endsWith('.d.ts')) return false
  return TS_EXTENSIONS.some((ext) => filename.endsWith(ext))
}

function loaderOf(filename: string): 'ts' | 'tsx' | 'jsx' {
  if (filename.endsWith('.tsx')) return 'tsx'
  if (filename.endsWith('.jsx')) return 'jsx'
  return 'ts'
}

interface EsbuildModule {
  initialize(options: {
    wasmURL: string
    worker: boolean
  }): Promise<void>
  transform(
    source: string,
    options: Record<string, unknown>
  ): Promise<{ code: string }>
}

let esbuildPromise: Promise<EsbuildModule> | null = null

function loadEsbuild(): Promise<EsbuildModule> {
  if (esbuildPromise == null) {
    esbuildPromise = (async () => {
      const esbuild = (await import(
        'esbuild-wasm'
      )) as unknown as EsbuildModule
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

export async function transformTypeScript(
  source: string,
  filename: string,
  format: 'cjs' | 'esm'
): Promise<string> {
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

/** 事前変換キャッシュ（パス -> 変換結果）。実行ごとに更新する */
const transformCache = new Map<
  string,
  { source: string; cjs: string; esm: string }
>()

const MAX_PRELOAD_FILES = 200
const MAX_PRELOAD_BYTES = 8 * 1024 * 1024

/**
 * スナップショット内のTSファイルを事前変換する。
 * CJS形式とESM形式の両方を用意する（どちらで読まれるか事前に
 * 分からないため）。上限を超えた分は変換せず、require時に
 * 理由付きエラーになる。
 */
export async function preloadTypeScript(
  files: Array<{ path: string; source: string }>
): Promise<void> {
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

export function cachedTransform(
  path: string,
  source: string,
  format: 'cjs' | 'esm'
): string | null {
  const cached = transformCache.get(path)
  if (cached == null || cached.source !== source) return null
  return format === 'cjs' ? cached.cjs : cached.esm
}
