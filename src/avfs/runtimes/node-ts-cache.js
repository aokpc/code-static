// TypeScript / JSX 変換キャッシュ（legacy node-typescript.ts から移行）。
// esbuild-wasm 本体の読み込みは node-typescript.js（動的 import 専用）に
// 分け、ここは軽量な判定・キャッシュだけを持つ（CJS の同期 require が
// 事前変換結果を引くため）。
export const TS_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.jsx']

export function isTypeScriptFile(filename) {
  if (filename.endsWith('.d.ts')) return false
  return TS_EXTENSIONS.some((ext) => filename.endsWith(ext))
}

/** 事前変換キャッシュ（パス -> 変換結果）。実行ごとに更新する */
export const transformCache = new Map()

export function cachedTransform(path, source, format) {
  const cached = transformCache.get(path)
  if (cached == null || cached.source !== source) return null
  return format === 'cjs' ? cached.cjs : cached.esm
}
