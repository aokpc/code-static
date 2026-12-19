// clang（YoWASP）アダプタ（移行第4段階、async-vfs-runtime から移管）。
// 2経路を持つ。
//
// (a) runClangTree: YoWASP commands API（ツリー入出力）への移行期
//     アダプタ。fsSync から cwd 配下を manifest 付きで収集して入力
//     ツリーを作り、出力差分だけを fsSync へ書き戻す。
//     （staticode の avfs 経路では使わない。legacy 経路は
//     src/workers/clang.worker.ts が従来どおり bundle 経由で実行する）
// (b) runClangWasi / compile: YoWASP 資産 gen/llvm.core.wasm（素の
//     preview1 multicall ドライバ）を直接 WASI 実行する。
//     wasm32 出力のみ（x86-64 出力は不採用確定、2026-12-16）。
//     資産は wasmBytes（バイト列）か wasmModule（コンパイル済み
//     WebAssembly.Module、メインスレッドで1回だけコンパイルして
//     Worker へ渡す用）のどちらかで呼び出し側が注入する。
//     sysroot は共有 FS の /usr へ overlay 下層としてマウント済み
//     であること（デーモン Worker の mount-sysroot）。
//
// fsSync は引数で受け取る（import しない）。前提メソッドは elf.js と
// 同じ。エラーは Error で .code が errno 文字列であること。

import { createWasiImports, WasiExit } from './wasi.js'

function fsError(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

function normalizeError(e) {
  if (e instanceof Error && typeof e.code === 'string') return e
  const code =
    e != null && typeof e === 'object' && typeof e.code === 'string'
      ? e.code
      : 'EIO'
  return fsError(code, e instanceof Error ? e.message : String(e))
}

function toWriter(target) {
  if (target == null) return () => {}
  if (typeof target === 'function') return (bytes) => target(bytes)
  if (typeof target.write === 'function') return (bytes) => target.write(bytes)
  return () => {}
}

/** 絶対パス正規化（`..` でルートより上へは出ない）。 */
function normalizeAbs(path) {
  const parts = []
  for (const part of String(path).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

const READ_CHUNK = 256 * 1024

function readWholeFile(fsSync, path, size) {
  const handle = fsSync.open(path, { read: true, write: false })
  try {
    const chunks = []
    let offset = 0
    for (;;) {
      const chunk = fsSync.pread(handle, offset, READ_CHUNK)
      if (chunk.length === 0) break
      chunks.push(chunk)
      offset += chunk.length
      if (size != null && offset >= size) break
    }
    if (chunks.length === 1) return chunks[0]
    const out = new Uint8Array(offset)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  } finally {
    fsSync.close(handle)
  }
}

function writeWholeFile(fsSync, path, data) {
  // 親ディレクトリを作る（既にあれば EEXIST を無視）
  const parent = path.slice(0, path.lastIndexOf('/'))
  if (parent !== '' && parent !== '/') {
    let current = ''
    for (const part of parent.split('/').filter(Boolean)) {
      current += `/${part}`
      try {
        fsSync.mkdir(current)
      } catch (e) {
        if (normalizeError(e).code !== 'EEXIST') throw normalizeError(e)
      }
    }
  }
  const handle = fsSync.open(path, {
    read: false,
    write: true,
    create: true,
    truncate: true,
  })
  try {
    let offset = 0
    while (offset < data.length) {
      const written = fsSync.pwrite(
        handle,
        offset,
        data.subarray(offset, offset + READ_CHUNK)
      )
      if (written <= 0) throw fsError('EIO', `short write: ${path}`)
      offset += written
    }
    fsSync.fsync?.(handle)
  } finally {
    fsSync.close(handle)
  }
}

/** 内容ハッシュ（FNV-1a 32bit x2、変更検出用）。 */
function digestBytes(data) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < data.length; i++) {
    h1 = Math.imul(h1 ^ data[i], 0x01000193)
    h2 = Math.imul(h2 ^ data[i], 0x811c9dc5)
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`
}

const DEFAULT_EXCLUDE_DIRS = ['.git', 'node_modules', '__pycache__']

/**
 * cwd 配下を再帰収集し、入力ツリーと manifest を作る。
 * manifest: rel -> { size, version, mtimeMs, digest }
 * symlink はリンク先ファイルの内容として入れる（ツリーに symlink は
 * 無い）。ディレクトリへの symlink は循環回避のため辿らない。
 */
function collectManifest(fsSync, cwd, { maxFiles, maxBytes, excludeDirs }) {
  const files = new Map() // rel -> Uint8Array
  const manifest = new Map()
  let totalBytes = 0

  const walk = (dirAbs, prefix) => {
    let entries
    try {
      entries = fsSync.readdir(dirAbs)
    } catch (e) {
      const err = normalizeError(e)
      if (err.code === 'ENOENT' && prefix === '') throw err
      return // 読めないサブディレクトリは飛ばす
    }
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      const abs = dirAbs === '/' ? `/${entry.name}` : `${dirAbs}/${entry.name}`
      let stat
      try {
        stat = fsSync.lstat(abs)
      } catch {
        continue // 競合で消えた等は飛ばす
      }
      if (stat.kind === 'directory') {
        if (!excludeDirs.has(entry.name)) walk(abs, rel)
        continue
      }
      if (stat.kind === 'symlink') {
        try {
          stat = fsSync.stat(abs, { follow: true })
        } catch {
          continue // リンク切れ
        }
        if (stat.kind !== 'file') continue
      }
      if (stat.kind !== 'file') continue
      if (files.size + 1 > maxFiles) {
        throw fsError('EFBIG', `too many files (max ${maxFiles}) under ${cwd}`)
      }
      totalBytes += stat.size
      if (totalBytes > maxBytes) {
        throw fsError(
          'EFBIG',
          `input tree too large (max ${Math.round(maxBytes / 1024 / 1024)}MB) under ${cwd}`
        )
      }
      let data
      try {
        data = readWholeFile(fsSync, abs, stat.size)
      } catch {
        continue
      }
      files.set(rel, data)
      manifest.set(rel, {
        size: stat.size,
        version: stat.version,
        mtimeMs: stat.mtimeMs,
        digest: digestBytes(data),
      })
    }
  }
  walk(cwd, '')
  return { files, manifest }
}

/** フラットな rel -> bytes を YoWASP のネストツリーへ変換する。 */
function toTree(files) {
  const root = {}
  for (const [rel, data] of files) {
    const parts = rel.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      if (node[parts[i]] == null || node[parts[i]] instanceof Uint8Array) {
        node[parts[i]] = {}
      }
      node = node[parts[i]]
    }
    node[parts[parts.length - 1]] = data
  }
  return root
}

/** YoWASP の出力ツリーをフラット化する。 */
function flattenTree(tree, prefix, out) {
  if (tree == null || typeof tree !== 'object') return
  for (const [name, value] of Object.entries(tree)) {
    const rel = prefix === '' ? name : `${prefix}/${name}`
    if (value instanceof Uint8Array) out.set(rel, value)
    else if (typeof value === 'string') out.set(rel, new TextEncoder().encode(value))
    else flattenTree(value, rel, out)
  }
}

/**
 * 引数中の cwd 配下絶対パスをツリー相対へ寄せる。
 * ツリーの根が cwd そのものなので、相対パスはそのまま使える。
 * cwd 外の絶対パス（sysroot 等）は触らない。
 */
function transformArgs(args, cwd) {
  const toRel = (path) => {
    if (!path.startsWith('/')) return null
    const normalized = normalizeAbs(path)
    if (normalized === cwd) return '.'
    if (cwd === '/') return normalized.slice(1)
    if (normalized.startsWith(`${cwd}/`)) return normalized.slice(cwd.length + 1)
    return null
  }
  const pathOptions = new Set([
    '-o', '-I', '-L', '-isystem', '-iquote', '-idirafter',
    '-include', '-imacros', '-MF', '-MJ',
  ])
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (pathOptions.has(arg) && i + 1 < args.length) {
      out.push(arg, toRel(args[i + 1]) ?? args[i + 1])
      i++
      continue
    }
    const joined = /^(-o|-I|-L)(.+)$/.exec(arg)
    if (joined != null) {
      const rel = toRel(joined[2])
      out.push(rel == null ? arg : `${joined[1]}${rel}`)
      continue
    }
    if (!arg.startsWith('-')) {
      const rel = toRel(arg)
      if (rel != null) {
        out.push(rel)
        continue
      }
    }
    out.push(arg)
  }
  return out
}

/** 出力 rel が cwd 配下として安全か。 */
function isSafeRel(rel) {
  return (
    rel !== '' &&
    !rel.startsWith('/') &&
    !rel.includes('\0') &&
    rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

/**
 * (a) YoWASP commands API への移行期アダプタ。
 *
 * commands: { clang: (args, filesTree, options) => Promise<tree>, ... }
 * args: 先頭がコマンド名（例 ['clang', '-c', 'main.c']）。
 *       command オプションで明示もできる。
 *
 * 出力ツリーは全体を表すとは限らない（参考実装でも削除は反映
 * しない）ため、manifest にあって出力に無いファイルは消さない。
 * 新規・変更分だけを fsSync へ書く。
 *
 * 戻り値: { code, written: string[], inputFiles: number }
 */
export async function runClangTree({
  commands,
  command = null,
  args = [],
  fsSync,
  cwd = '/',
  stdout = null,
  stderr = null,
  fetchProgress = null,
  maxFiles = 2000,
  maxBytes = 64 * 1024 * 1024,
  excludeDirs = DEFAULT_EXCLUDE_DIRS,
} = {}) {
  if (commands == null) throw new Error('runClangTree: commands is required')
  if (fsSync == null) throw new Error('runClangTree: fsSync is required')
  const name = command ?? args[0]
  const rest = command != null ? args : args.slice(1)
  const fn = commands[name]
  if (typeof fn !== 'function') throw new Error(`unknown command: ${name}`)
  const writeOut = toWriter(stdout)
  const writeErr = toWriter(stderr)
  const absCwd = normalizeAbs(cwd)

  const { files, manifest } = collectManifest(fsSync, absCwd, {
    maxFiles,
    maxBytes,
    excludeDirs: new Set(excludeDirs),
  })

  let output
  let code = 0
  try {
    output = await fn(transformArgs(rest, absCwd), toTree(files), {
      stdout: (bytes) => {
        if (bytes != null && bytes.length > 0) writeOut(new Uint8Array(bytes))
      },
      stderr: (bytes) => {
        if (bytes != null && bytes.length > 0) writeErr(new Uint8Array(bytes))
      },
      decodeASCII: false,
      fetchProgress: fetchProgress ?? undefined,
    })
  } catch (e) {
    // コンパイルエラー時は Exit 例外（code と files 付き）が投げられる
    if (e == null || typeof e.code !== 'number') throw e
    code = e.code
    output = e.files ?? {}
  }

  const flat = new Map()
  flattenTree(output, '', flat)
  const written = []
  for (const [rel, data] of flat) {
    if (!isSafeRel(rel)) continue
    const before = manifest.get(rel)
    if (before != null && before.digest === digestBytes(data)) continue
    const dest = absCwd === '/' ? `/${rel}` : `${absCwd}/${rel}`
    writeWholeFile(fsSync, dest, data)
    written.push(rel)
  }
  return { code, written, inputFiles: files.size }
}

/**
 * (b) clang/lld wasm の直接 WASI 実行。
 *
 * wasmBytes は YoWASP 資産 gen/llvm.core.wasm（素の preview1
 * モジュール、multicall llvm ドライバ。argv[0] で clang/clang++/
 * wasm-ld 等に振り分けられる。2026-12-15 実測、docs/clang-fork.md）。
 *
 * preopen 構成: 既定 preopenPath='/' とし、共有FS全体を見せる。
 * sysroot は DEFAULT_SYSROOT=/usr でビルドされているため、
 * llvm-resources.tar の中身を FS の /usr へ置けば --sysroot 指定は
 * 不要。wasi-libc の初期 cwd は preopen パスになるため、相対パス
 * 引数は '/' 基準になる。ソース・出力は絶対パスで渡すこと。
 * 一時ファイル用に /tmp が必要（TMPDIR 既定 '/tmp'）。
 *
 * 戻り値: { code }
 */
export async function runClangWasi({
  wasmBytes,
  wasmModule = null,
  args = ['clang'],
  env = {},
  fsSync,
  cwd = '/',
  preopenPath = '/',
  stdin = null,
  stdout = null,
  stderr = null,
} = {}) {
  if (wasmBytes == null && wasmModule == null) {
    throw new Error('runClangWasi: wasmBytes or wasmModule is required')
  }
  if (fsSync == null) throw new Error('runClangWasi: fsSync is required')

  let exitCode = null
  const { imports, setMemory } = createWasiImports({
    fsSync,
    args,
    env: { TMPDIR: '/tmp', ...env },
    cwd: normalizeAbs(cwd),
    preopenPath: normalizeAbs(preopenPath),
    stdin,
    stdout,
    stderr,
    onExit: (code) => {
      exitCode = code
    },
  })

  // imports が import object 全体か、wasi_snapshot_preview1 の中身か
  // どちらでも受けられるようにする
  const importObject =
    imports != null && typeof imports === 'object' &&
    !('wasi_snapshot_preview1' in imports) &&
    typeof imports.fd_write === 'function'
      ? { wasi_snapshot_preview1: imports }
      : imports

  const instance = wasmModule != null
    ? await WebAssembly.instantiate(wasmModule, importObject)
    : (await WebAssembly.instantiate(wasmBytes, importObject)).instance
  if (instance.exports.memory != null) setMemory?.(instance.exports.memory)

  const start = instance.exports._start
  if (typeof start !== 'function') {
    throw new Error('runClangWasi: wasm has no _start export')
  }
  try {
    start()
  } catch (e) {
    if (e instanceof WasiExit) {
      return { code: e.code ?? e.exitCode ?? exitCode ?? 0 }
    }
    if (exitCode != null) return { code: exitCode }
    throw e
  }
  return { code: exitCode ?? 0 }
}

// wasi-libc の初期 cwd は '/' 固定で、preopen が cwd でも相対パスは
// '/' 基準に解決され prefix 不一致で ENOENT になる（2026-12-17 実測:
// fopen("products.csv","w") が失敗、getcwd()="/"）。実行ファイルの
// リンク時に constructor で環境変数 PWD へ chdir する初期化コードを
// 混ぜ、シェルの cwd から相対パスが使えるようにする。
// PWD は実行側（runAvfsWasi / spawn）が cwd へ寄せて渡す。
const CWD_INIT_SOURCE = `
#ifdef __cplusplus
extern "C" {
#endif
char *getenv(const char *);
int chdir(const char *);
#ifdef __cplusplus
}
#endif
__attribute__((constructor(101)))
static void avfs_cwd_init(void) {
  const char *pwd = getenv("PWD");
  if (pwd != 0 && pwd[0] == '/') chdir(pwd);
}
`

function writeCwdInitSource(fsSync, stamp) {
  const path = `/tmp/avfs-cwd-init-${stamp}.c`
  fsSync.writeFile(path, new TextEncoder().encode(CWD_INIT_SOURCE))
  return path
}

/**
 * clang ドライバ代替: -cc1 → wasm-ld の2段階を直接実行する。
 *
 * ドライバ本体（`clang main.c -o main.wasm`）は cc1 を子プロセス
 * 起動しようとして "WASI does not support spawning subprocesses"
 * で失敗する（2026-12-15 実測）。YoWASP commands API が動くのは
 * ランタイム側がこの2段階を肩代わりしているため。
 * 本関数はその肩代わりを共有FS上で行う最小実装。
 *
 * 前提: sysroot が FS の /usr にあること（llvm-resources.tar の
 * 中身）、/tmp が書けること。sources / output は絶対パス。
 *
 * options: { wasmBytes, fsSync, sources: string[], output,
 *   cwd, cxx, extraCc1Args, extraLdArgs, stdout, stderr }
 * 戻り値: { code, stage: 'cc1'|'ld'|'done' }
 */
export async function compileWasi({
  wasmBytes,
  wasmModule = null,
  fsSync,
  sources,
  output,
  cwd = '/',
  cxx = false,
  extraCc1Args = [],
  extraLdArgs = [],
  stdout = null,
  stderr = null,
} = {}) {
  const objects = []
  const allSources = [...sources, writeCwdInitSource(fsSync, 'wasi')]
  for (const [i, source] of allSources.entries()) {
    const object = `/tmp/avfs-${i}.o`
    const { code } = await runClangWasi({
      wasmBytes, wasmModule, fsSync, cwd, stdout, stderr,
      args: [
        cxx ? 'clang++' : 'clang', '-cc1',
        '-triple', 'wasm32-unknown-wasip1', '-emit-obj',
        '-main-file-name', source.split('/').pop(),
        '-resource-dir', '/usr', '-isysroot', '/usr',
        // libc++ は c++/v1 を先に置かないと wrapper ヘッダが壊れる（実測）
        ...(cxx ? ['-internal-isystem', '/usr/include/c++/v1'] : []),
        '-internal-isystem', '/usr/include/wasm32-wasip1',
        '-internal-isystem', '/usr/include',
        ...extraCc1Args,
        '-o', object, '-x', cxx ? 'c++' : 'c', source
      ]
    })
    if (code !== 0) return { code, stage: 'cc1' }
    objects.push(object)
  }
  const { code } = await runClangWasi({
    wasmBytes, wasmModule, fsSync, cwd, stdout, stderr,
    args: [
      'wasm-ld',
      '-L/usr/lib/wasm32-wasip1', '-L/usr/lib/wasm32-unknown-wasip1',
      '/usr/lib/wasm32-wasip1/crt1-command.o',
      ...objects,
      ...(cxx ? ['-lc++', '-lc++abi'] : []),
      '-lc',
      // __multi3 等。無いと libc++/libc の参照でリンク失敗する（実測）
      '/usr/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a',
      ...extraLdArgs, '-o', output
    ]
  })
  return { code, stage: code === 0 ? 'done' : 'ld' }
}

// ---------------------------------------------------------------------------
// ドライバ引数互換層 compile()
//
// clang ドライバ引数をホスト側で解釈し、-cc1 → wasm-ld の2段階へ
// 変換する。cc1 の引数形式はドライバと異なるものがあり、実測で
// 確認した変換だけを行う（docs/clang-fork.md）:
//   -g              -> -debug-info-kind=constructor -dwarf-version=5
//   -fPIC / -fpic   -> -pic-level 2 / 1
//   -fexceptions    -> -fexceptions -fcxx-exceptions -mllvm -wasm-enable-eh
//   -fno-exceptions  -> （cc1 既定が例外オフ。-fno-exceptions 自体は未知引数）
//   -frtti          -> （RTTI は既定オン。-frtti 自体は未知引数）
//   -fno-strict-aliasing -> -relaxed-aliasing
//   -msimd128 等    -> -target-feature +simd128
// 未対応引数は黙って無視せず、明示エラー（code 1, stage 'args'）にする。
// ---------------------------------------------------------------------------

const SOURCE_LANG = new Map([
  ['.c', 'c'], ['.cc', 'c++'], ['.cpp', 'c++'], ['.cxx', 'c++'],
  ['.C', 'c++'], ['.cp', 'c++'],
  ['.S', 'assembler-with-cpp'], ['.s', 'assembler']
])
const LINK_EXT = new Set(['.o', '.a', '.so', '.wasm'])
const TARGET_FEATURES = new Map([
  ['simd128', 'simd128'], ['bulk-memory', 'bulk-memory'],
  ['mutable-globals', 'mutable-globals'], ['sign-ext', 'sign-ext'],
  ['nontrapping-fptoint', 'nontrapping-fptoint'],
  ['relaxed-simd', 'relaxed-simd'], ['atomics', 'atomics'],
  ['tail-call', 'tail-call'], ['multivalue', 'multivalue'],
  ['reference-types', 'reference-types'], ['gc', 'gc'],
  ['exception-handling', 'exception-handling'],
  ['extended-const', 'extended-const'], ['threads', 'atomics']
])
const ACCEPTED_TARGETS = new Set([
  'wasm32-wasi', 'wasm32-wasip1', 'wasm32-unknown-wasi',
  'wasm32-unknown-wasip1', 'wasm32',
  // -shared（Pyodide ctypes 用 side module）の triple。legacy 経路の
  // runShared が差し替えていた指定をそのまま受け付ける
  'wasm32-unknown-emscripten', 'wasm32-emscripten'
])

let compileCounter = 0

/**
 * clang ドライバ互換コンパイル。
 *
 * args: ドライバ引数。先頭が 'clang'/'clang++' ならコマンド名として
 * 解釈する（clang++ は既定言語 C++）。相対パスは cwd 基準で絶対化する。
 * 前提: sysroot が FS の /usr（--sysroot で変更可）、/tmp が書けること。
 *
 * 対応: 入力複数（.c/.cc/.cpp/.cxx/.C/.S/.s/.o/.a/.so）、-o、-c、-E、-S、
 * -shared（Emscripten side module）、-x c/c++、
 * -I/-isystem/-iquote/-idirafter、
 * -D/-U、-O0..-O3/-Os/-Oz/-Og、-g 系、-std=、-W 系、-include/-imacros、
 * -L/-l、-Wl,、-Xlinker、-nostdlib/-nostdinc/-nostdinc++、-pthread、
 * -fPIC/-fpic、-f(no-)exceptions、-f(no-)rtti、-fvisibility=、
 * -ffunction-sections/-fdata-sections、-f(no-)strict-aliasing、-fwrapv、
 * -m<feature>/-mno-<feature>、--target=wasm32-wasi 系のみ。
 * それ以外は明示エラー。
 *
 * 注意: C++ 例外は sysroot の libc++abi が例外なしビルドのため
 * リンクできない（__cxa_throw 無し、実測）。-fexceptions は cc1 へ
 * 渡すが、通常リンクでは未定義シンボルになる。-shared では
 * --allow-undefined のため生成でき、Pyodide 側で解決される。
 *
 * 戻り値: { code, stage: 'args'|'cc1'|'ld'|'done', outputs: string[] }
 */
export async function compile({
  wasmBytes,
  wasmModule = null,
  fsSync,
  args = [],
  cwd = '/',
  env = {},
  stdout = null,
  stderr = null,
} = {}) {
  if (wasmBytes == null && wasmModule == null) {
    throw new Error('compile: wasmBytes or wasmModule is required')
  }
  if (fsSync == null) throw new Error('compile: fsSync is required')
  const writeErr = toWriter(stderr)
  const fail = (message) => {
    writeErr(new TextEncoder().encode(`clang: error: ${message}\n`))
    return { code: 1, stage: 'args', outputs: [] }
  }
  const absCwd = normalizeAbs(cwd)
  const abs = (path) => normalizeAbs(
    path.startsWith('/') ? path : `${absCwd === '/' ? '' : absCwd}/${path}`)

  let argv = [...args]
  let driverCxx = false
  if (argv[0] === 'clang' || argv[0] === 'clang++') {
    driverCxx = argv[0] === 'clang++'
    argv = argv.slice(1)
  }

  const inputs = [] // {path, lang|null} lang=null はリンク入力
  const cc1Args = []
  const includeArgs = [] // -I/-isystem 等（順序保持）
  const ldArgs = []
  let output = null
  let compileOnly = false
  let preprocessOnly = false
  let emitAsm = false
  let syntaxOnly = false
  let shared = false
  let emscriptenTarget = false
  let noStdlib = false
  let noStdinc = false
  let noStdincCxx = false
  let pthread = false
  let sysroot = '/usr'
  let resourceDir = null
  let xLang = null
  let exceptions = null // null=既定, true/false=明示

  const takeValue = (i, arg, joinedPrefix) => {
    // 戻り値: [value, nextIndex]。値が無ければ null
    if (joinedPrefix != null && arg.length > joinedPrefix.length) {
      return [arg.slice(joinedPrefix.length), i]
    }
    if (i + 1 < argv.length) return [argv[i + 1], i + 1]
    return null
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      for (const rest of argv.slice(i + 1)) inputs.push({ path: rest, lang: xLang })
      break
    }
    if (!arg.startsWith('-') || arg === '-') {
      if (arg === '-') return fail('stdin input is not supported')
      inputs.push({ path: arg, lang: xLang })
      continue
    }
    // 値付きオプション（連結/分離両対応）
    const valueOpt = (prefix) => {
      if (arg === prefix) return takeValue(i, arg, null)
      if (arg.startsWith(prefix) && prefix.length >= 2) {
        // -Ifoo 形式。ただし -isystem 等の長い名前と衝突しないよう
        // 呼び出し側で長い順に判定する
        return [arg.slice(prefix.length), i]
      }
      return undefined
    }
    let m
    if ((m = valueOpt('-o')) !== undefined && (arg === '-o' || /^-[^I]/.test(arg) === false || arg.startsWith('-o'))) {
      if (m == null) return fail(`missing argument to '${arg}'`)
      output = m[0]; i = m[1]; continue
    }
    if (arg === '-c') { compileOnly = true; continue }
    if (arg === '-E') { preprocessOnly = true; continue }
    if (arg === '-S') { emitAsm = true; continue }
    if (arg === '-fsyntax-only') { syntaxOnly = true; continue }
    if (arg === '-shared') { shared = true; continue }
    // legacy -shared 経路が読み捨てていた指定（emscripten 設定・
    // リンク専用フラグ）。意味は side module 生成側で固定される
    if (/^-s[A-Z_]+=/.test(arg)) continue
    if (arg === '-pie' || arg === '-rdynamic') continue
    if (arg === '-nostdlib') { noStdlib = true; continue }
    if (arg === '-nostdinc') { noStdinc = true; continue }
    if (arg === '-nostdinc++') { noStdincCxx = true; continue }
    if (arg === '-pthread' || arg === '-pthreads') { pthread = true; continue }
    if (arg === '-static') continue // wasi は静的リンクが既定
    if (arg === '-s') { ldArgs.push('--strip-all'); continue }
    if (arg === '-w') { cc1Args.push('-w'); continue }
    if (arg === '--version' || arg === '-v' || arg === '--help') {
      const { code } = await runClangWasi({
        wasmBytes, wasmModule, fsSync, cwd: absCwd, env, stdout, stderr,
        args: [driverCxx ? 'clang++' : 'clang', arg]
      })
      return { code, stage: 'done', outputs: [] }
    }
    if (arg.startsWith('--target=') || arg.startsWith('-target=')) {
      const target = arg.slice(arg.indexOf('=') + 1)
      if (!ACCEPTED_TARGETS.has(target)) {
        return fail(`unsupported target '${target}' (only wasm32-wasi)`)
      }
      if (target.includes('emscripten')) emscriptenTarget = true
      continue
    }
    if (arg === '--target' || arg === '-target') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      if (!ACCEPTED_TARGETS.has(v[0])) {
        return fail(`unsupported target '${v[0]}' (only wasm32-wasi)`)
      }
      if (v[0].includes('emscripten')) emscriptenTarget = true
      i = v[1]; continue
    }
    if (arg.startsWith('--sysroot=')) { sysroot = abs(arg.slice(10)); continue }
    if (arg === '--sysroot' || arg === '-isysroot') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      sysroot = abs(v[0]); i = v[1]; continue
    }
    if (arg.startsWith('-resource-dir=')) {
      resourceDir = abs(arg.slice(14)); continue
    }
    if (arg === '-resource-dir') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      resourceDir = abs(v[0]); i = v[1]; continue
    }
    // include 系（長い名前から判定）
    let handled = false
    for (const [prefix, cc1Name] of [
      ['-isystem', '-isystem'], ['-iquote', '-iquote'],
      ['-idirafter', '-idirafter'], ['-imacros', '-imacros'],
      ['-include', '-include'], ['-I', '-I']
    ]) {
      if (arg === prefix || (arg.startsWith(prefix) && arg.length > prefix.length &&
          (prefix === '-I' ? !arg.startsWith('-isystem') && !arg.startsWith('-iquote') &&
            !arg.startsWith('-idirafter') && !arg.startsWith('-include') &&
            !arg.startsWith('-imacros') : true))) {
        const v = arg === prefix ? takeValue(i, arg, null)
          : [arg.slice(prefix.length), i]
        if (v == null) return fail(`missing argument to '${arg}'`)
        const value = (cc1Name === '-include' || cc1Name === '-imacros')
          ? (v[0].startsWith('/') || v[0].includes('/') ? abs(v[0]) : v[0])
          : abs(v[0])
        includeArgs.push(cc1Name, value)
        i = v[1]; handled = true; break
      }
    }
    if (handled) continue
    if (arg.startsWith('-D') || arg.startsWith('-U')) {
      if (arg.length > 2) { cc1Args.push(arg); continue }
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      cc1Args.push(`${arg}${v[0]}`); i = v[1]; continue
    }
    if (/^-O[0-3szg]?$/.test(arg)) { cc1Args.push(arg === '-O' ? '-O2' : arg); continue }
    if (arg === '-g' || /^-g[1-3]$/.test(arg) || arg === '-ggdb' ||
        /^-ggdb[1-3]$/.test(arg)) {
      cc1Args.push('-debug-info-kind=constructor', '-dwarf-version=5')
      continue
    }
    if (arg === '-g0') continue
    if (arg === '-gline-tables-only') {
      cc1Args.push('-debug-info-kind=line-tables-only', '-dwarf-version=5')
      continue
    }
    if (arg.startsWith('-std=')) { cc1Args.push(arg); continue }
    if (arg === '-std') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      cc1Args.push(`-std=${v[0]}`); i = v[1]; continue
    }
    if (arg.startsWith('-W')) { cc1Args.push(arg); continue }
    if (arg === '-x') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      if (v[0] === 'none') xLang = null
      else if (['c', 'c++', 'assembler', 'assembler-with-cpp'].includes(v[0])) {
        xLang = v[0]
      }
      else return fail(`unsupported language '${v[0]}' for -x`)
      i = v[1]; continue
    }
    if (arg.startsWith('-L')) {
      if (arg.length > 2) { ldArgs.push(`-L${abs(arg.slice(2))}`); continue }
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      ldArgs.push(`-L${abs(v[0])}`); i = v[1]; continue
    }
    if (arg.startsWith('-l')) {
      if (arg.length > 2) { ldArgs.push(arg); continue }
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      ldArgs.push(`-l${v[0]}`); i = v[1]; continue
    }
    if (arg.startsWith('-Wl,')) {
      ldArgs.push(...arg.slice(4).split(',').filter((s) => s !== ''))
      continue
    }
    if (arg === '-Xlinker') {
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      ldArgs.push(v[0]); i = v[1]; continue
    }
    // -f 系
    if (arg === '-fPIC' || arg === '-fpic') {
      cc1Args.push('-pic-level', arg === '-fPIC' ? '2' : '1'); continue
    }
    if (arg === '-fno-pic' || arg === '-fno-PIC') {
      cc1Args.push('-pic-level', '0'); continue
    }
    if (arg === '-fexceptions' || arg === '-fwasm-exceptions') {
      exceptions = true; continue
    }
    if (arg === '-fno-wasm-exceptions') { exceptions = false; continue }
    if (arg === '-mllvm') {
      // legacy -shared 経路が自動付与していた -wasm-enable-eh /
      // -wasm-enable-sjlj は例外有効化として解釈する。それ以外の
      // -mllvm は cc1 へそのまま渡す
      const v = takeValue(i, arg, null)
      if (v == null) return fail(`missing argument to '${arg}'`)
      if (v[0] === '-wasm-enable-eh' || v[0] === '-wasm-enable-sjlj') {
        exceptions = true
      } else {
        cc1Args.push('-mllvm', v[0])
      }
      i = v[1]; continue
    }
    if (arg === '-fno-exceptions') { exceptions = false; continue }
    if (arg === '-frtti') continue // RTTI 既定オン
    if (arg === '-fno-rtti') { cc1Args.push('-fno-rtti'); continue }
    if (arg === '-fno-strict-aliasing') {
      cc1Args.push('-relaxed-aliasing'); continue
    }
    if (arg === '-fstrict-aliasing') continue // 既定
    if (/^-fvisibility=/.test(arg) ||
        ['-ffunction-sections', '-fdata-sections', '-fwrapv',
         '-fno-function-sections', '-fno-data-sections'].includes(arg)) {
      cc1Args.push(arg); continue
    }
    // -m 系（wasm target feature）
    if ((m = /^-m(no-)?([a-z0-9-]+)$/.exec(arg)) != null &&
        TARGET_FEATURES.has(m[2])) {
      cc1Args.push('-target-feature',
        `${m[1] ? '-' : '+'}${TARGET_FEATURES.get(m[2])}`)
      continue
    }
    return fail(`unsupported argument: '${arg}'`)
  }

  if (inputs.length === 0) return fail('no input files')
  if (compileOnly && shared) return fail('-c and -shared cannot be combined')
  if ((preprocessOnly || emitAsm || syntaxOnly) && shared) {
    return fail('-E/-S/-fsyntax-only and -shared cannot be combined')
  }
  if (output === '-') {
    // -o - は標準出力。-E のみ対応（リンク出力の stdout 化はしない）
    if (!preprocessOnly) return fail("'-o -' is only supported with -E")
    output = null
  }
  const singleOutput = compileOnly || preprocessOnly || emitAsm || syntaxOnly
  if (singleOutput && output != null && inputs.length > 1) {
    return fail('cannot specify -o with -c/-E/-S/-fsyntax-only and multiple input files')
  }
  // emscripten target 指定でリンクまで行う場合は side module 生成と
  // 同じ扱いにする（sysroot に emscripten 用 crt は無いため通常
  // リンクは成立しない。legacy runShared の差し替えと等価）
  if (emscriptenTarget && !singleOutput) shared = true

  // 入力分類
  const sources = []
  const linkInputs = []
  let anyCxx = driverCxx
  for (const input of inputs) {
    const path = abs(input.path)
    const dot = path.lastIndexOf('.')
    const ext = dot > path.lastIndexOf('/') ? path.slice(dot) : ''
    if (input.lang != null) {
      sources.push({ path, lang: input.lang })
      if (input.lang === 'c++') anyCxx = true
    } else if (SOURCE_LANG.has(ext)) {
      const lang = driverCxx && ext === '.c' ? 'c' : SOURCE_LANG.get(ext)
      sources.push({ path, lang })
      if (lang === 'c++') anyCxx = true
    } else if (LINK_EXT.has(ext)) {
      if (singleOutput) {
        return fail(`cannot use -c/-E/-S/-fsyntax-only with link input '${input.path}'`)
      }
      linkInputs.push(path)
    } else {
      return fail(`unsupported input file '${input.path}'`)
    }
  }

  const triple = (shared || emscriptenTarget)
    ? 'wasm32-unknown-emscripten' : 'wasm32-unknown-wasip1'
  const exceptionArgs = (exceptions === true || (shared && exceptions !== false))
    ? ['-fexceptions', '-fcxx-exceptions',
       '-mllvm', '-wasm-enable-eh', '-mllvm', '-wasm-enable-sjlj']
    : []
  const systemIncludes = noStdinc ? [] : [
    ...(anyCxx && !noStdincCxx
      ? ['-internal-isystem', `${sysroot}/include/c++/v1`] : []),
    '-internal-isystem', `${sysroot}/include/wasm32-wasip1`,
    '-internal-isystem', `${sysroot}/include`
  ]
  const picArgs = (shared || emscriptenTarget) &&
      !cc1Args.includes('-pic-level')
    ? ['-pic-level', '2'] : []

  const objects = [...linkInputs]
  const outputs = []
  const stamp = `${Date.now().toString(36)}-${compileCounter++}`
  // 実行ファイルのリンク時は cwd 初期化コードを混ぜる（上記参照）。
  // -shared（side module）・-nostdlib・単一出力では混ぜない
  if (!singleOutput && !shared && !noStdlib) {
    sources.push({
      path: writeCwdInitSource(fsSync, stamp), lang: 'c', cwdInit: true
    })
  }
  for (const [index, source] of sources.entries()) {
    const baseName = source.path.split('/').pop().replace(/\.[^.]+$/, '')
    // -E は -o 無指定なら標準出力へ（cc1 の -o -）。-S は .s、
    // -c は .o が既定出力。-fsyntax-only は出力なし（cc1へ -o は
    // 渡すが生成物は作らない。outputsへも入れない）
    const object = preprocessOnly && output == null
      ? '-'
      : syntaxOnly
        ? `/tmp/avfs-clang-${stamp}-${index}.o`
        : singleOutput
          ? abs(output ?? `${absCwd}/${baseName}.${emitAsm ? 's' : 'o'}`)
          : `/tmp/avfs-clang-${stamp}-${index}.o`
    const { code } = await runClangWasi({
      wasmBytes, wasmModule, fsSync, cwd: absCwd, env, stdout, stderr,
      args: [
        source.lang === 'c++' ? 'clang++' : 'clang', '-cc1',
        '-triple', triple,
        ...(preprocessOnly
          ? ['-E']
          : emitAsm
            ? ['-S']
            : syntaxOnly
              ? ['-fsyntax-only']
              : ['-emit-obj']),
        '-main-file-name', source.path.split('/').pop(),
        '-resource-dir', resourceDir ?? sysroot, '-isysroot', sysroot,
        // cwd 初期化コードへはユーザーの -std=c++17 等を渡さない
        // （C としてコンパイルするためエラーになる）
        ...(source.cwdInit ? [] : [...includeArgs, ...systemIncludes]),
        ...picArgs, ...exceptionArgs,
        ...(pthread ? ['-pthread'] : []),
        ...(source.cwdInit
          ? cc1Args.filter((a, i) =>
              a === '-target-feature' || cc1Args[i - 1] === '-target-feature')
          : cc1Args),
        '-o', object, '-x', source.lang, source.path
      ]
    })
    if (code !== 0) return { code, stage: 'cc1', outputs }
    if (singleOutput) {
      if (object !== '-' && !syntaxOnly) outputs.push(object)
    } else objects.push(object)
  }
  if (singleOutput) return { code: 0, stage: 'done', outputs }

  const outPath = abs(output ?? `${absCwd}/a.out`)
  const ldCommand = shared
    ? [
        'wasm-ld', '--shared', '--experimental-pic', '--no-entry',
        '--allow-undefined', '--whole-archive', '--export-all',
        '--no-gc-sections', ...ldArgs, ...objects, '-o', outPath
      ]
    : [
        'wasm-ld',
        `-L${sysroot}/lib/wasm32-wasip1`,
        `-L${sysroot}/lib/wasm32-unknown-wasip1`,
        ...(noStdlib ? [] : [`${sysroot}/lib/wasm32-wasip1/crt1-command.o`]),
        ...objects, ...ldArgs,
        ...(noStdlib ? [] : [
          ...(anyCxx ? ['-lc++', '-lc++abi'] : []),
          ...(pthread ? ['-lpthread'] : []),
          '-lc',
          `${sysroot}/lib/wasm32-unknown-wasip1/libclang_rt.builtins.a`
        ]),
        '-o', outPath
      ]
  const { code } = await runClangWasi({
    wasmBytes, wasmModule, fsSync, cwd: absCwd, env, stdout, stderr, args: ldCommand
  })
  if (code === 0) outputs.push(outPath)
  return { code, stage: code === 0 ? 'done' : 'ld', outputs }
}
