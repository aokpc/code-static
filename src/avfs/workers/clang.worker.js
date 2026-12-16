// clang Worker（移行第4段階）。
//
// YoWASP 資産 llvm.core.wasm（素の preview1 multicall ドライバ）を
// 直接 WASI 実行し、共有 FS 上でコンパイルする。収集・書き戻しは
// 無く、ソース・出力・sysroot（/usr overlay 下層）・/tmp を
// デーモン所有の共有 FS 経由で直接読み書きする。
//
// - clang / clang++: ドライバ引数互換層 compile() で -cc1 →
//   wasm-ld の2段階へ変換する（ドライバ本体は子プロセス起動が
//   できないため）。-shared は Emscripten side module
//   （triple wasm32-unknown-emscripten、Pyodide ctypes 用）。
//   -cc1 を直接渡された場合は素の WASI 実行へ回す。
// - wasm-ld: 素の WASI 実行（argv[0] で振り分け）。
// - wasm32 出力のみ。x86-64 出力は無い（不採用確定）。
//
// 資産の受け渡し: 通常はメインスレッド（avfs-engine.ts）が
// CDN から遅延取得＋SHA-256 照合＋WebAssembly.compile した
// Module を options.wasmModule で渡す（Worker ごとの再取得・
// 再コンパイルを避ける）。Module が無い場合（委譲子等）は
// options.wasmUrl から取得して照合する。
import { compile, runClangWasi } from '../runtimes/clang.js'
import { onInit } from './guest.js'
import { fetchBytesCapped, verifySha256 } from '../../core/integrity.ts'
import { setLocaleOverride, t } from '../../i18n/index.ts'

let cachedModule = null
let loading = null

async function ensureModule(options) {
  if (options.wasmModule != null) return options.wasmModule
  if (cachedModule != null) return cachedModule
  if (loading == null) {
    loading = (async () => {
      const url = options.wasmUrl
      if (url == null) throw new Error('clang: wasmModule/wasmUrl is required')
      self.postMessage({ type: 'progress', message: t('worker.clang.loading') })
      // llvm.core.wasm は 74,467,624 B。上限は余裕を持たせる
      const bytes = await fetchBytesCapped(
        url, 128 * 1024 * 1024, 'clang llvm.core.wasm')
      if (options.wasmSha256 != null) {
        await verifySha256(bytes, options.wasmSha256, 'clang llvm.core.wasm')
      }
      cachedModule = await WebAssembly.compile(bytes)
      return cachedModule
    })().catch((e) => {
      loading = null
      throw e
    })
  }
  return loading
}

/** リンク出力に実行ビットを付ける（./a.out 直接実行の判定用）。 */
function chmodOutputs(guest, argv, outputs) {
  const isCompileOnly = argv.some(
    (a) => a === '-c' || a === '-shared' || a === '-E' || a === '-S')
  if (isCompileOnly) return
  for (const output of outputs) {
    try {
      guest.fsSync.chmod(output, 0o755)
    } catch {
      // 出力が無い・権限が無い場合は無視（legacy と同じ）
    }
  }
}

onInit(async (guest) => {
  setLocaleOverride(guest.options.locale ?? null)
  const argv = guest.argv
  const command = argv[0] ?? 'clang'
  const wasmModule = await ensureModule(guest.options)
  const common = {
    wasmModule,
    fsSync: guest.fsSync,
    cwd: guest.cwd,
    env: guest.env,
    stdin: guest.stdin,
    stdout: guest.stdout,
    stderr: guest.stderr
  }
  // wasm-ld と -cc1 直接指定は素の WASI 実行（multicall 振り分け）
  if (command === 'wasm-ld' || argv.includes('-cc1')) {
    const { code } = await runClangWasi({ ...common, args: argv })
    return code
  }
  const { code, outputs } = await compile({ ...common, args: argv })
  if (code === 0) chmodOutputs(guest, argv, outputs)
  return code
})
