// emscripten グルー形式ユーザー wasm コマンド実行 Worker。
// グルー JS と wasm 実体を共有 FS（SAB 同期 RPC）から読み、
// Blob URL で import して MODULARIZE ファクトリを実行する。
// options: { entry, argv0, wasm?, readonly?, package?, name? }
// （entry / wasm はゲストパス。readonly は性能用キャッシュ指定で
// 権限ではない）
import { loadGlueFactory, runEmscriptenModule } from '../runtimes/emscripten.js'
import { onInit } from './guest.js'

onInit(async (guest) => {
  const options = guest.options ?? {}
  const entry = options.entry
  if (typeof entry !== 'string' || entry === '') {
    guest.stderr.write('emscripten: entry is not specified\n')
    return 126
  }
  let glueSource
  try {
    glueSource = new TextDecoder().decode(guest.fsSync.readFile(entry))
  } catch (e) {
    guest.stderr.write(
      `${options.name ?? entry}: cannot read glue ${entry}: ` +
      `${e?.code ?? e?.message ?? e}\n`)
    return 127
  }
  const entryDir = entry.slice(0, entry.lastIndexOf('/')) || '/'
  // wasm 実体は FS から読んで wasmBinary で渡す（locateFile の
  // fetch に頼らない）。読めなければ glue 側の取得へ任せる。
  let wasmBinary = null
  const wasmPath = typeof options.wasm === 'string' && options.wasm !== ''
    ? options.wasm
    : /\.(?:mjs|cjs|js)$/.test(entry)
      ? entry.replace(/\.(?:mjs|cjs|js)$/, '.wasm')
      : `${entry}.wasm`
  try {
    wasmBinary = guest.fsSync.readFile(wasmPath)
  } catch {
    wasmBinary = null
  }
  // .data 等の付随資産は entry と同じディレクトリから Blob URL 化。
  // Blob URL は生成元オリジンを継ぐため COEP 下でも fetch / import
  // できる（wasm は instantiateWasm で渡すので fetch しない）。
  const assetUrls = new Map()
  const locateAsset = (name) => {
    const base = String(name).split('/').pop()
    if (assetUrls.has(base)) return assetUrls.get(base)
    try {
      const bytes = guest.fsSync.readFile(`${entryDir}/${base}`)
      const type = base.endsWith('.wasm')
        ? 'application/wasm'
        : 'application/octet-stream'
      const url = URL.createObjectURL(new Blob([bytes], { type }))
      assetUrls.set(base, url)
      return url
    } catch {
      assetUrls.set(base, null)
      return null
    }
  }
  let factory
  try {
    factory = await loadGlueFactory(glueSource, async (source) => {
      const url = URL.createObjectURL(
        new Blob([source], { type: 'text/javascript' }))
      try {
        return await import(/* @vite-ignore */ url)
      } finally {
        URL.revokeObjectURL(url)
      }
    })
  } catch (e) {
    guest.stderr.write(
      `${options.name ?? entry}: cannot load glue ${entry}: ` +
      `${e?.message ?? e}\n`)
    return 126
  }
  const terminalSize = guest.terminalSize != null
    ? { ...guest.terminalSize }
    : { cols: 80, rows: 24 }
  guest.onTerminalResize((cols, rows) => {
    terminalSize.cols = cols
    terminalSize.rows = rows
  })
  let code
  try {
    ;({ code } = await runEmscriptenModule({
      factory,
      fsSync: guest.fsSync,
      stdin: guest.stdin,
      stdout: {
        write: (data) => typeof data === 'string'
          ? guest.stdout.write(data)
          : guest.stdout.writeBytes(data)
      },
      stderr: {
        write: (data) => typeof data === 'string'
          ? guest.stderr.write(data)
          : guest.stderr.writeBytes(data)
      },
      argv: guest.argv,
      argv0: options.argv0 ?? entry,
      env: guest.env,
      cwd: guest.cwd,
      readonly: Array.isArray(options.readonly) ? options.readonly : [],
      wasmBinary,
      locateAsset,
      stdinIsTty: guest.stdinIsTty,
      stdoutIsTty: guest.stdoutIsTty,
      stderrIsTty: guest.stderrIsTty,
      terminalSize,
      onTermiosChange: (state) => guest.postTermios(state)
    }))
  } catch (e) {
    guest.stderr.write(
      `${options.name ?? entry}: ${e?.message ?? e}\n`)
    return 1
  } finally {
    for (const url of assetUrls.values()) {
      if (url != null) URL.revokeObjectURL(url)
    }
  }
  return code
})
