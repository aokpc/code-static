// 外部コマンド（clang / clang++ / ./a.out / python / node / java）の
// メインスレッド側実装。実行は全て async-vfs 新基盤
// （ProcessManager + 共有FS）を通る。legacy スナップショット方式と
// engine 切替・collect 設定は撤去済み（docs/async-vfs-migration.md §8）。
// 例外は Java GUI の copy/overlay モード（ページ main thread 実行）
// のみで、共有FSへ同期接続できないため cwd ツリーの
// スナップショット入出力を使う（内部上限は固定値。設定ではない）。
// xwayland モードは Worker 実行（Xプロトコル MessagePort 中継）。
import { t } from '../i18n'
import { attachSerial } from '../serial/web-serial-host'
import { aptCommand, dpkgCommand, findRootfsCommand } from '../deb/deb'
import { npmCommand } from '../node/npm'
import { NodeHostBridge, type NestedNodeOptions } from '../node/host-bridge'
import type {
  NodeHostMessage,
  NodeHostReply
} from '../node/host-protocol'
import type {
  ExternalContext,
  PipelineContext,
  PipelineHandler,
  PipelineStageContext
} from './shell'
import type { SpawnSpec } from '../avfs/index.js'
import { NotebookInputWriter } from './stdin-channel'
import { AvfsTerminalWriter } from './stdio-tty.js'
import {
  ROOTFS_DIR,
  type FileTree,
  type NotebookCellResult
} from './tool-protocol'
import { deletePath, writeBytes, zenfsPromises } from '../core/vfs'
import {
  clangWorkerOptions,
  createAvfsPythonWorker,
  elfModuleUrl,
  ensureClangAssets,
  ensureJavaAssets,
  getAvfsManager,
  getJavaGuiMode,
  isJavaEnabled,
  javaScriptUrl,
  javaWorkerOptions,
  peekAvfsManager,
  pythonWorkerOptions
} from './avfs-engine'
import { JAVA_SCRIPT_SHA256 } from '../core/toolchain'
import { ensureAvfsHome } from '../core/avfs-home'
import {
  attachDisplay,
  attachJavaDisplay,
  displayEnabled,
  displayResolution,
  ensureDisplayCompositor
} from '../display/display-tab'
// 素JSモジュール。型宣言は src/avfs/vfs/protocol.d.ts
import {
  createStdinChannel,
  createSyncChannel,
  StdinWriter as AvfsStdinWriter
} from '../avfs/vfs/protocol.js'
// 素JSモジュール。型宣言は src/avfs/wasm-commands.d.ts
import {
  WASM_COMMAND_MANIFEST_DIR,
  guestPathToRealPath,
  listWasmCommandNames as listManifestCommandNames,
  parseWasmCommandManifest,
  resolveWasmCommand,
  type WasmCommand,
  type WasmCommandManifest
} from '../avfs/wasm-commands.js'

export {
  setJavaEnabled,
  setJavaGuiMode,
  setMemoryBudgetMB,
  setPythonWarmPool,
  setRuntimePool
} from './avfs-engine'

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

/**
 * Java GUI スナップショット収集の内部上限（固定値）。
 * 旧 collect 設定（code-static.fs.collect*）は legacy 実行系の
 * 実行前収集用であり、共有FS直接実行では不要なため撤去した。
 * Java GUI だけは main thread 実行のため cwd 配下の
 * スナップショットが残り、その暴走防止として旧既定値
 * （2000ファイル / 64MB）を内部定数で使う。
 */
const JAVA_GUI_SNAPSHOT_MAX_FILES = 2000
const JAVA_GUI_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024

const HOME_DIR = '/home/user'
const WORKSPACE_REAL_DIR = '/home/user/workspace'

/** /workspace（シンボリックリンク）表記を実体パスへ寄せる。 */
function normalizeWorkspaceAlias(path: string): string {
  if (path === '/workspace') return WORKSPACE_REAL_DIR
  if (path.startsWith('/workspace/')) {
    return `${WORKSPACE_REAL_DIR}${path.slice('/workspace'.length)}`
  }
  return path
}

/**
 * Java GUI スナップショットの収集ルート。cwd 配下のみ
 * （旧 collectRoot 設定の home/workspace 拡張は撤去）。
 */
function resolveCollect(cwd: string): { root: string; cwd: string } {
  return { root: cwd, cwd }
}

/** デバッグ情報用: 各実行系の pool 状態（未生成なら stopped）。 */
export function getToolWorkerStates(): Record<string, string> {
  const manager = peekAvfsManager()
  if (manager == null) return { avfs: 'stopped' }
  const states: Record<string, string> = {}
  for (const runtime of ['node', 'wasi', 'elf', 'python', 'clang', 'java', 'emscripten'] as const) {
    const stats = manager.stats(runtime)
    const parts: string[] = []
    if (stats.running > 0) parts.push(`running(${stats.running})`)
    if (stats.queued > 0) parts.push(`queued(${stats.queued})`)
    if (stats.idleWarm > 0) parts.push(`warm(${stats.idleWarm})`)
    states[runtime] = parts.length > 0 ? parts.join('+') : 'idle'
  }
  return states
}

// --- ファイルツリーの収集と書き戻し ---

/** 並行度制限付きで非同期処理を実行する簡易セマフォ。 */
function makeLimiter(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiters: Array<() => void> = []
  return async (fn) => {
    if (running >= limit) await new Promise<void>((r) => waiters.push(r))
    running++
    try {
      return await fn()
    } finally {
      running--
      waiters.shift()?.()
    }
  }
}

interface CollectSpec {
  maxFiles: number
  maxBytes: number
  /** エントリを除外するか（名前・相対prefix・ディレクトリか） */
  exclude: (name: string, prefix: string, isDirectory: boolean) => boolean
  /** シンボリックリンクを links へ記録するか（rootfs用）。falseなら実体を辿る */
  recordLinks?: boolean
}

/**
 * ツリー収集の共通実装。readdir/stat/readFileを並行度制限付きで並行化し、
 * サイズ上限はreadFile前にstatで判定する（巨大ファイルを読み込んでから
 * 弾かない）。リンク切れ・読めないエントリ1つで全体を失敗させず飛ばす。
 */
async function collectFiles(
  root: string,
  spec: CollectSpec
): Promise<{ files: FileTree; links: Record<string, string> }> {
  const files: FileTree = {}
  const links: Record<string, string> = {}
  let total = 0
  let count = 0
  const limit = makeLimiter(8)
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    await Promise.all(
      entries.map(async (entry) => {
        const path = `${dir}/${entry.name}`
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) {
          if (!spec.exclude(entry.name, prefix, true)) await walk(path, rel)
          return
        }
        if (spec.exclude(entry.name, prefix, false)) return
        if (entry.isSymbolicLink() && spec.recordLinks === true) {
          const target = await zenfsPromises.readlink(path).catch(() => null)
          if (target != null) links[rel] = target as unknown as string
          return
        }
        if (!entry.isFile() && !entry.isSymbolicLink()) return
        // statで実体とサイズを先に確認（リンク切れは飛ばす）
        const stat = await limit(() =>
          zenfsPromises.stat(path).catch(() => null)
        )
        if (stat == null || !stat.isFile()) return
        if (++count > spec.maxFiles) {
          throw new Error(
            t('tools.tooManyFiles', { max: spec.maxFiles, hint: '' })
          )
        }
        total += stat.size
        if (total > spec.maxBytes) {
          throw new Error(
            t('tools.tooLarge', {
              maxMb: Math.round(spec.maxBytes / 1024 / 1024),
              hint: ''
            })
          )
        }
        const data = await limit(async () => {
          try {
            return new Uint8Array(await zenfsPromises.readFile(path))
          } catch {
            return null
          }
        })
        if (data != null) files[rel] = data
      })
    )
  }
  await walk(root, '')
  return { files, links }
}

async function collectTree(root: string): Promise<FileTree> {
  const { files } = await collectFiles(root, {
    maxFiles: JAVA_GUI_SNAPSHOT_MAX_FILES,
    maxBytes: JAVA_GUI_SNAPSHOT_MAX_BYTES,
    exclude: (name, prefix) =>
      EXCLUDE_DIRS.has(name) ||
      // ホーム全体がルートの場合、.local配下（rootfs / site-packages /
      // Arduinoライブラリ等のシステムデータ）は二重に集めない
      (root === HOME_DIR && prefix === '' && name === '.local')
  })
  return files
}

/**
 * 実行前ツリーのダイジェスト（相対パス -> "長さ:ハッシュ"）。
 * ファイル群はWorkerへtransferしてしまうため、書き戻し比較用に
 * 本体ではなくハッシュだけをメイン側に残す。
 */
type TreeDigest = Map<string, string>

function digestBytes(data: Uint8Array): string {
  // FNV-1a 32bit x2（種違い）。変更検出用途で衝突は実質無視できる
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < data.length; i++) {
    h1 = Math.imul(h1 ^ data[i], 0x01000193)
    h2 = Math.imul(h2 ^ data[i], 0x811c9dc5)
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`
}

/**
 * ツリー全体のダイジェスト。大きいツリーでもメインスレッドを塞ぎ続けない
 * よう、一定バイトごとにイベントループへ譲る。
 */
async function digestTree(tree: FileTree): Promise<TreeDigest> {
  const out: TreeDigest = new Map()
  let sinceYield = 0
  for (const [rel, data] of Object.entries(tree)) {
    out.set(rel, digestBytes(data))
    sinceYield += data.length
    if (sinceYield >= 8 * 1024 * 1024) {
      sinceYield = 0
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
  return out
}


/**
 * 書き戻し相対パスとして安全か（収集ルート外・絶対・除外ディレクトリを
 * 弾く）。ゲスト（ELF/Python/wasm）が作ったパスは信頼しない。
 * ホーム全体が収集ルートの場合は .local配下（システムデータ）も弾く。
 */
function isSafeWriteBackRel(
  rel: string,
  allowNodeModules = false,
  base?: string
): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\0')) return false
  if (base === HOME_DIR && (rel === '.local' || rel.startsWith('.local/'))) {
    return false
  }
  return rel
    .split('/')
    .every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        (!EXCLUDE_DIRS.has(part) ||
          (allowNodeModules && part === 'node_modules'))
    )
}

/**
 * 祖先にシンボリックリンクがあるか（リンク配下へ書くとcwd外へ抜ける）。
 * 末尾自体がリンクの場合は書き込み前にリンクを外して通常ファイル化する。
 */
async function hasSymlinkAncestor(base: string, rel: string): Promise<boolean> {
  const parts = rel.split('/')
  let prefix = base
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = `${prefix}/${parts[i]}`
    const lst = await zenfsPromises.lstat(prefix).catch(() => null)
    if (lst?.isSymbolicLink()) return true
  }
  return false
}

async function writeBackFile(
  base: string,
  rel: string,
  data: Uint8Array,
  allowNodeModules = false
): Promise<boolean> {
  if (!isSafeWriteBackRel(rel, allowNodeModules, base)) return false
  if (await hasSymlinkAncestor(base, rel)) return false
  const dest = `${base}/${rel}`
  const lst = await zenfsPromises.lstat(dest).catch(() => null)
  if (lst?.isSymbolicLink()) await deletePath(dest)
  await writeBytes(dest, data)
  return true
}

async function deleteBackFile(
  base: string,
  rel: string,
  allowNodeModules = false
): Promise<boolean> {
  if (!isSafeWriteBackRel(rel, allowNodeModules, base)) return false
  if (await hasSymlinkAncestor(base, rel)) return false
  await deletePath(`${base}/${rel}`)
  return true
}

/**
 * 実行前ダイジェストと比較して、新規・変更ファイルだけZenFSへ書き戻す。
 * deleteMissing時は、実行前にあって実行後に無いファイルも削除する
 * （書き込み時同期で伝播し損ねた削除の保険。clangのように出力ツリーが
 * 全体を表さない実行系ではfalseにすること）。
 */
async function writeBackTree(
  base: string,
  before: TreeDigest,
  after: FileTree | undefined,
  deleteMissing = false,
  allowNodeModules = false
): Promise<void> {
  if (after == null) return
  let sinceYield = 0
  for (const [rel, data] of Object.entries(after)) {
    if (!isSafeWriteBackRel(rel, allowNodeModules, base)) continue
    sinceYield += data.length
    if (sinceYield >= 8 * 1024 * 1024) {
      sinceYield = 0
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    if (before.get(rel) === digestBytes(data)) continue
    await writeBackFile(base, rel, data, allowNodeModules)
  }
  if (deleteMissing) {
    for (const rel of before.keys()) {
      if (rel in after) continue
      await deleteBackFile(base, rel, allowNodeModules)
    }
  }
}

async function runWasm(ctx: ExternalContext): Promise<number | null> {
  const path = ctx.command.startsWith('/')
    ? ctx.command
    : `${ctx.cwd}/${ctx.command.replace(/^\.\//, '')}`
  let wasm: Uint8Array
  try {
    wasm = new Uint8Array(await zenfsPromises.readFile(path))
  } catch {
    ctx.writeErr(t('tools.fileNotExist', { command: ctx.command }))
    return 127
  }
  if (
    wasm.length < 4 ||
    wasm[0] !== 0x00 ||
    wasm[1] !== 0x61 ||
    wasm[2] !== 0x73 ||
    wasm[3] !== 0x6d
  ) {
    ctx.writeErr(t('tools.notWasm', { command: ctx.command }))
    return 126
  }
  return runAvfsWasi(ctx, path, wasm)
}

/** avfs spec の共通部分（stdin / cwd / 端末寸法）。 */
function avfsBaseSpec(input: {
  cwd: string
  env: Record<string, string>
  stdin: ExternalContext['stdin']
  terminalSize?: ExternalContext['terminalSize']
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
  stderrIsTerminal?: boolean
}): Pick<
  SpawnSpec,
  'cwd' | 'env' | 'stdinPipe' | 'stdinData' | 'stdinIsTty' |
  'stdoutIsTty' | 'stderrIsTty' | 'terminalSize'
> {
  return {
    cwd: normalizeWorkspaceAlias(input.cwd),
    env: input.env,
    stdinPipe: input.stdin.kind === 'terminal',
    stdinData: input.stdin.kind === 'bytes' ? input.stdin.data : undefined,
    // kind='terminal' は生きた入力パイプの意味で、委譲実行の
    // pipe stdin は tty ではない。tty 性は stdinIsTerminal が正
    stdinIsTty: input.stdinIsTerminal ??
      (input.stdin.kind === 'terminal'),
    // 未指定の生成元では stdin と同じとみなす従来挙動へ寄せる
    stdoutIsTty: input.stdoutIsTerminal ??
      (input.stdinIsTerminal ?? (input.stdin.kind === 'terminal')),
    stderrIsTty: input.stderrIsTerminal ??
      (input.stdinIsTerminal ?? (input.stdin.kind === 'terminal')),
    terminalSize: input.terminalSize?.() ?? undefined
  }
}

/**
 * avfs Python のマウントは /home・/tmp・/mnt（Pyodide FS の他領域は
 * MEMFS）。cwd がその外（/usr 等）の場合は明示エラーにする。
 */
function isAvfsPythonPath(path: string): boolean {
  const normalized = normalizeWorkspaceAlias(path)
  return (
    normalized === '/home' ||
    normalized.startsWith('/home/') ||
    normalized === '/tmp' ||
    normalized.startsWith('/tmp/') ||
    normalized === '/mnt' ||
    normalized.startsWith('/mnt/')
  )
}

/**
 * ELF 実行 spec を作る。guestPath はゲストから見える実パス
 * （/usr/bin/sl / /home/user/workspace/prog 等）、realPath は
 * ZenFS 上の実体パス（rootfs 配下の場合に別名保護へ使う）。
 */
function buildAvfsElfSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
    stdinIsTerminal?: boolean
    stdoutIsTerminal?: boolean
    stderrIsTerminal?: boolean
  },
  elf: Uint8Array,
  guestPath: string,
  realPath: string
): SpawnSpec {
  const env = { ...input.env }
  // rootfs の bin と multiarch ライブラリを検索対象にする
  env.PATH =
    `/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:` +
    `/usr/games:/usr/local/games${env.PATH ? `:${env.PATH}` : ''}`
  // /lib は同梱 glibc 専用（elf.worker が MEMFS へ shadow する）。
  // apt の libc6 が /usr/lib に入っていても同梱 ld-linux と
  // 組み合わせが壊れないよう、/lib を先に検索させる
  // （旧経路で rootfs 側の競合 soname を除外していたのと等価）。
  env.LD_LIBRARY_PATH =
    `/lib/x86_64-linux-gnu:/usr/lib/x86_64-linux-gnu:/usr/local/lib` +
    `${env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : ''}`
  env.TERM ??= 'xterm-256color'
  const size = input.terminalSize?.() ?? null
  if (size != null) {
    env.COLUMNS ??= String(size.cols)
    env.LINES ??= String(size.rows)
  }
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  // HOME は実在する /home/user のまま
  return {
    runtime: 'elf',
    elfBytes: elf,
    argv: [input.command, ...input.args],
    ...avfsBaseSpec(input),
    env,
    protectedPaths: [guestPath, realPath],
    options: { elfModuleUrl: elfModuleUrl(), protectedPath: guestPath }
  }
}

/**
 * Node 実行 spec。実 Node と同じ引数解釈をする:
 * - 引数なし + ターミナル: REPL / 引数なし + パイプ: stdin スクリプト
 * - -e/--eval, -p/--print, -v/--version, -h/--help, -- 以降スクリプト
 * - スクリプトファイル（拡張子補完・ディレクトリ・不存在エラー）
 * http 疑似サーバのプレビュー登録と、spawn 委譲で解決できない
 * コマンドのホスト委譲は NodeHostBridge を spec へ接続する
 * （委譲子・nested 子からも同じ bridge へ届く）。
 * ESM エントリ（.mjs / .mts / "type":"module" 配下 / 
 * --input-type=module）と TS（.ts 等）も avfs Node が処理する。
 */
async function buildAvfsNodeSpec(input: {
  args: string[]
  cwd: string
  env: Record<string, string>
  stdin: ExternalContext['stdin']
  terminalSize?: ExternalContext['terminalSize']
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
  stderrIsTerminal?: boolean
  write?: (text: string) => void
  writeErr?: (text: string) => void
}): Promise<SpawnSpec> {
  const cwd = normalizeWorkspaceAlias(input.cwd)
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = cwd
  const options: Record<string, unknown> = {}
  let code = ''
  let filename = `${cwd}/[eval]`
  let scriptArgs: string[] = []
  let stdinOverride: Partial<SpawnSpec> | null = null

  const rest = [...input.args]
  let evalCode: string | null = null
  let printEval = false
  let decided = false
  while (rest.length > 0) {
    const arg = rest[0]
    if (arg === '-v' || arg === '--version') {
      code = `process.stdout.write('v22.0.0\\n')`
      decided = true
      rest.length = 0
      break
    }
    if (arg === '-h' || arg === '--help') {
      const help = t('worker.node.help')
      code = `process.stdout.write(${JSON.stringify(
        help.endsWith('\n') ? help : `${help}\n`
      )})`
      decided = true
      rest.length = 0
      break
    }
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      printEval = arg === '-p' || arg === '--print'
      evalCode = rest[1] ?? ''
      scriptArgs = rest.slice(2)
      rest.length = 0
      break
    }
    if (arg === '--input-type=module' || arg === '--input-type') {
      // ESM 評価（-e / stdin）。実 Node と同じくスクリプトファイル
      // 指定とは併用できないが、ここでは評価コード側を優先する
      options.esm = true
      rest.shift()
      if (arg === '--input-type') {
        if (rest[0] !== 'module') {
          code =
            `process.stderr.write(${JSON.stringify(
              t('worker.node.unknownOption', { arg: `--input-type=${rest[0] ?? ''}` })
            )}); process.exitCode = 9`
          decided = true
          rest.length = 0
          break
        }
        rest.shift()
      }
      continue
    }
    if (arg === '--') {
      rest.shift()
      break
    }
    if (arg.startsWith('-') && arg !== '-') {
      code =
        `process.stderr.write(${JSON.stringify(
          t('worker.node.unknownOption', { arg })
        )}); process.exitCode = 9`
      decided = true
      rest.length = 0
      break
    }
    break
  }

  if (evalCode != null) {
    code = evalCode
    filename = options.esm === true ? `${cwd}/[eval].mjs` : `${cwd}/[eval]`
    if (printEval) options.printEval = true
  } else if (!decided && rest.length === 0) {
    if (input.stdin.kind === 'terminal') {
      // REPL（対話実行）
      options.repl = true
      options.replWelcome = t('worker.node.replWelcome')
      options.replHelp = t('worker.node.replHelp')
      filename = `${cwd}/[repl]`
    } else {
      // パイプ入力はスクリプトとして実行する（実 Node と同じ）
      code = new TextDecoder().decode(input.stdin.data)
      filename =
        options.esm === true ? `${cwd}/[stdin].mjs` : `${cwd}/[stdin]`
      stdinOverride = {
        stdinPipe: false,
        stdinData: undefined,
        stdinIsTty: false
      }
    }
  } else if (!decided) {
    const scriptArg = rest[0]
    scriptArgs = rest.slice(1)
    const rawPath = scriptArg.startsWith('/')
      ? scriptArg
      : `${input.cwd}/${scriptArg.replace(/^\.\//, '')}`
    const path = normalizeWorkspaceAlias(rawPath)
    // ファイル / 拡張子補完 / ディレクトリの順で解決する
    let resolved: string | null = null
    let isDirectory = false
    for (const candidate of [path, `${path}.js`, `${path}.mjs`, `${path}.cjs`,
      `${path}.json`, `${path}.ts`, `${path}.tsx`, `${path}.mts`,
      `${path}.cts`, `${path}.jsx`]) {
      const stat = await zenfsPromises.stat(candidate).catch(() => null)
      if (stat?.isFile()) {
        resolved = candidate
        break
      }
      if (candidate === path && stat?.isDirectory()) isDirectory = true
    }
    if (resolved != null) {
      try {
        code = await zenfsPromises.readFile(resolved, 'utf8')
      } catch {
        resolved = null
      }
      if (resolved != null) filename = resolved
    }
    if (resolved == null && isDirectory) {
      // package.json main / index.js はモジュール解決に任せる
      code = `require(${JSON.stringify(path)})`
      filename = path
      resolved = path
    }
    if (resolved == null) {
      code =
        `process.stderr.write(${JSON.stringify(
          t('worker.node.cannotFindModule', { path })
        )}); process.exitCode = 1`
      filename = path
    }
  }

  const bridge = new NodeHostBridge(0, {
    post: () => {},
    write: (text) => input.write?.(text),
    writeErr: (text) => input.writeErr?.(text),
    runNestedNode: (nestedOptions: NestedNodeOptions) =>
      runNestedNode(nestedOptions)
  })
  const spec: SpawnSpec = {
    runtime: 'node',
    code,
    filename,
    argv: scriptArgs,
    ...avfsBaseSpec(input),
    env,
    options,
    onWorkerMessage: (message, reply) => {
      if (
        message.type.startsWith('node-host-') ||
        message.type.startsWith('node-http-')
      ) {
        bridge.handle(
          message as unknown as NodeHostMessage,
          reply as (message: NodeHostReply, transfer?: Transferable[]) => void
        )
      }
    },
    onWorkerExit: (pid) => bridge.disposeFor(pid),
    onExit: () => bridge.dispose()
  }
  if (stdinOverride != null) Object.assign(spec, stdinOverride)
  return spec
}

/**
 * 表示チャネル（第5段階）を spec へ付ける。設定有効時のみ
 * python/wasi/elf へ発行され、解放は manager の終了処理
 * （_displayDispose）が行う。発行失敗時は表示なしで続行する。
 */
async function attachDisplayToSpec(spec: SpawnSpec): Promise<void> {
  if (spec.display != null) return
  try {
    const attached = await attachDisplay(spec.runtime)
    if (attached == null) return
    spec.display = attached.display
    spec.env = { ...(spec.env ?? {}), ...attached.env }
    spec._displayDispose = attached.dispose
  } catch (e) {
    console.warn('[code-static] display attach failed:', e)
  }
}

/** WebSerial チャネルを Python spec へ付ける（serial シム用）。 */
function attachSerialToSpec(spec: SpawnSpec): void {
  if (spec.runtime !== 'python' || spec.serial != null) return
  try {
    const attached = attachSerial()
    spec.serial = attached.serial
    spec._serialDispose = attached.dispose
  } catch (e) {
    console.warn('[code-static] serial attach failed:', e)
  }
}

/** spec を1プロセス実行し、ターミナルへ接続する共通部。 */
async function runAvfsSpec(
  ctx: ExternalContext,
  spec: SpawnSpec,
  runOptions?: { repl?: boolean }
): Promise<number> {
  const manager = await getAvfsManager()
  const writer = new AvfsTerminalWriter(ctx)
  spec.onStdout = (data) => writer.writeStdout(data)
  spec.onStderr = (data) => writer.writeStderr(data)
  spec.onTermiosChange = (state) => writer.onTermios(state)
  spec.onProgress ??= (message) => ctx.writeErr(`\r\x1b[K${message}`)
  await attachDisplayToSpec(spec)
  attachSerialToSpec(spec)
  const handle = await manager.spawn(spec)
  let interrupted = false
  let lastReplInterrupt = 0
  ctx.attachProcess({
    pid: handle.pid,
    writeStdin: (data) => handle.writeStdin(data),
    closeStdin: () => handle.closeStdin(),
    interrupt: () => {
      // REPL は初回 Ctrl+C で入力中行の破棄、2秒以内の2回目で終了。
      // それ以外は即 kill
      const now = Date.now()
      if (runOptions?.repl === true && now - lastReplInterrupt > 2000) {
        lastReplInterrupt = now
        handle.postMessage({ type: 'repl-interrupt' })
        return
      }
      interrupted = true
      handle.kill()
    }
  })
  try {
    const result = await handle.exit
    return interrupted ? 130 : result.code
  } finally {
    writer.dispose()
    ctx.attachProcess(null)
  }
}

/** 新基盤（async-vfs）でWASIを実行する。FSはデーモン所有でZenFSと同一実体。 */
async function runAvfsWasi(
  ctx: ExternalContext,
  path: string,
  wasm: Uint8Array
): Promise<number> {
  const base = avfsBaseSpec(ctx)
  return runAvfsSpec(ctx, {
    runtime: 'wasi',
    wasmBytes: wasm,
    argv: [ctx.command, ...ctx.args],
    ...base,
    // wasi-libc の初期 cwd は '/' のため、リンク時に混ぜた
    // cwd 初期化コードが PWD へ chdir する（clang.js 参照）
    env: { ...base.env, PWD: base.cwd ?? '/' }
  })
}

// --- ユーザー wasm コマンド（マニフェスト付きパッケージ） ---
//
// Architecture: wasm-em（emscripten グルー JS ＋ wasm）/
// wasm32（純 WASI 単体 wasm）のパッケージが
// /usr/share/code-static/packages/<package>.json へ置くマニフェスト
// （形式は src/avfs/wasm-commands.js）で名前実行できるようにする。
// wasi kind は既存 wasi runtime（./prog.wasm 直接実行と同じ）へ
// 回し、共有 FS・stdin/stdout/stderr・引数・env・cwd・終了コード・
// パイプライン段組みは通常プロセスと同じ経路を使う。名前実行は
// マニフェスト経由のみで、rootfs bin に置かれただけの単体 wasm は
// 名前では実行しない（直接パス実行 ./prog.wasm は従来どおり）。
// 名前解決の優先順位は 組込み > ユーザー wasm（マニフェスト） >
// rootfs ELF。組込み名はマニフェストで上書きさせない
// （BUILTIN_COMMAND_NAMES で常に除外。拡張無効時も同じ）。
//
// マニフェスト一覧の取得は setRootfsCommandLister と同じ注入方式:
// setWasmCommandManifestLister で差し替え可能にし、未注入時は
// rootfs 実体パス配下の JSON を直接読む既定実装を使う。
// deb 側にも一覧 API（listWasmPackageManifests）があるが、解析は
// どちらも parseWasmCommandManifest 共通で、対象ファイル・
// パッケージ名の扱いも揃えてある。実行系は既定の FS 直読みを使い、
// 注入点は将来用に残す。
// 注入関数の形: () => Promise<WasmCommandManifest[]>
// （parseWasmCommandManifest 済みの正規化済みマニフェスト群）。

const BUILTIN_COMMAND_NAMES = new Set([
  // シェル組み込み（shell.ts BUILTIN_COMMANDS と同じ）
  'help', 'echo', 'printf', 'pwd', 'whoami', 'date', 'true', 'false',
  'clear', 'env', 'export', 'ls', 'cat', 'grep', 'wc', 'head', 'tail',
  'cd', 'mkdir', 'touch', 'rm', 'cp', 'mv', 'ln', 'tree', 'alias',
  'unalias', 'source', '.', 'bash', 'sh', 'exit', 'which', 'chmod',
  'test', '[', 'exec', 'dirname', 'basename', 'shift', 'break',
  'continue', 'jobs', 'fg', 'bg', 'wait', 'kill',
  // 内蔵実行系・内蔵外部コマンド
  'clang', 'clang++', 'wasm-ld', 'cc', 'c++', 'gcc', 'g++',
  'elf', 'dpkg', 'apt', 'apt-get', 'man',
  'python', 'python3', 'pip', 'pip3', 'node', 'npm',
  'java', 'javac', 'git', 'arduino'
])

export type WasmCommandManifestLister =
  () => Promise<WasmCommandManifest[]>

let wasmCommandManifestLister: WasmCommandManifestLister | null = null

/** マニフェスト一覧の取得元を注入する（null で既定の FS 直読みへ戻す）。 */
export function setWasmCommandManifestLister(
  lister: WasmCommandManifestLister | null
): void {
  wasmCommandManifestLister = lister
  manifestCache = null
}

/** 既定取得: rootfs 実体のマニフェスト置き場の JSON を全部読む。 */
async function readWasmCommandManifestsFromFs():
Promise<WasmCommandManifest[]> {
  const dir = guestPathToRealPath(WASM_COMMAND_MANIFEST_DIR, ROOTFS_DIR)
  if (dir == null) return []
  let names: string[]
  try {
    names = (await zenfsPromises.readdir(dir)) as string[]
  } catch {
    return []
  }
  const manifests: WasmCommandManifest[] = []
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name === '.json') continue
    try {
      const text = await zenfsPromises.readFile(`${dir}/${name}`, 'utf8')
      const stem = name.slice(0, -'.json'.length)
      const manifest = parseWasmCommandManifest(String(text), stem)
      if (manifest != null) {
        // パッケージ名はファイル名のstemに固定する（マニフェスト内の
        // "package" 宣言で他パッケージを名乗らせない。deb側の
        // listWasmPackageManifests と同じ扱い）
        manifest.package = stem
        for (const command of manifest.commands) command.package = stem
        manifests.push(manifest)
      }
    } catch {
      // 読めない・壊れたマニフェストは飛ばす（他パッケージを止めない）
    }
  }
  return manifests
}

// 実行・ハイライト・which から短時間に何度も引かれるため、
// ごく短い TTL で束ねる（dpkg 導入直後の反映をほぼ遅らせない）。
let manifestCache: {
  at: number
  promise: Promise<WasmCommandManifest[]>
} | null = null

async function listWasmCommandManifests():
Promise<WasmCommandManifest[]> {
  const now = Date.now()
  if (manifestCache != null && now - manifestCache.at < 250) {
    return manifestCache.promise
  }
  const promise = (wasmCommandManifestLister ??
    readWasmCommandManifestsFromFs)().catch(() => [])
  manifestCache = { at: now, promise }
  return promise
}

/** マニフェスト由来のコマンド名一覧（ハイライト用。組込み名は除く）。 */
export async function listWasmCommandNames(): Promise<string[]> {
  return listManifestCommandNames(
    await listWasmCommandManifests(), BUILTIN_COMMAND_NAMES)
}

/** 名前からマニフェストコマンドを解決する（which / 実行用）。 */
export async function findWasmCommand(
  name: string
): Promise<WasmCommand | null> {
  return resolveWasmCommand(
    await listWasmCommandManifests(), name, BUILTIN_COMMAND_NAMES)
}

interface ManifestStageInput {
  args: string[]
  cwd: string
  env: Record<string, string>
  stdin: ExternalContext['stdin']
  terminalSize?: ExternalContext['terminalSize']
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
  stderrIsTerminal?: boolean
}

/**
 * マニフェストコマンド 1 件分の avfs spec を作る。
 * env はシェル env + マニフェスト env（マニフェスト優先）。
 * entry 実体が無い・wasm でない場合は null（単独実行側で
 * エラー表示させるため、パイプライン段組みでは対象外にする）。
 */
async function buildManifestCommandSpec(
  input: ManifestStageInput,
  command: WasmCommand
): Promise<SpawnSpec | null> {
  const base = avfsBaseSpec(input)
  const env = {
    ...base.env,
    HOME: base.env?.HOME ?? HOME_DIR,
    ...command.env,
    PWD: base.cwd ?? '/'
  }
  if (command.kind === 'emscripten') {
    const realEntry = guestPathToRealPath(command.entry, ROOTFS_DIR)
    const stat = realEntry == null
      ? null
      : await zenfsPromises.stat(realEntry).catch(() => null)
    if (stat == null || !stat.isFile()) return null
    return {
      runtime: 'emscripten',
      // argv は argv0 を除いた引数列（callMain(args) 用）。
      // argv0 は options 経由で thisProgram になる
      argv: input.args,
      ...base,
      env,
      // 権限モデルは無い（aptと同じフル権限）。net / spawn チャネルも
      // 他ランタイムと同じく発行する
      net: true,
      spawn: true,
      protectedPaths: [command.entry, ...(realEntry != null ? [realEntry] : [])],
      options: {
        entry: command.entry,
        argv0: command.argv0,
        wasm: command.wasm,
        readonly: command.readonly,
        package: command.package,
        name: command.name
      }
    }
  }
  // kind: wasi は既存 wasi runtime で実行する
  const realEntry = guestPathToRealPath(command.entry, ROOTFS_DIR)
  if (realEntry == null) return null
  const wasm = await zenfsPromises
    .readFile(realEntry)
    .then((data) => new Uint8Array(data))
    .catch(() => null)
  if (wasm == null || wasm.length < 4 ||
      wasm[0] !== 0x00 || wasm[1] !== 0x61 ||
      wasm[2] !== 0x73 || wasm[3] !== 0x6d) {
    return null
  }
  return {
    runtime: 'wasi',
    wasmBytes: wasm,
    argv: [command.argv0, ...input.args],
    ...base,
    env,
    net: true,
    spawn: true,
    protectedPaths: [command.entry, realEntry]
  }
}

/** マニフェストコマンドの単独実行。担当外なら null。 */
async function runManifestCommand(
  ctx: ExternalContext
): Promise<number | null> {
  if (ctx.command.includes('/')) return null
  const command = await findWasmCommand(ctx.command)
  if (command == null) return null
  const spec = await buildManifestCommandSpec(ctx, command)
  if (spec == null) {
    ctx.writeErr(t('tools.wasmCommandEntryMissing', {
      command: ctx.command,
      entry: command.entry
    }))
    return 127
  }
  return runAvfsSpec(ctx, spec)
}

/**
 * 新基盤（async-vfs）でNodeを実行する。
 * REPL（引数なし）/ -e / -p / -v / -h / スクリプト（CJS/ESM/TS）/
 * http 疑似サーバ / child_process 委譲まで対応。
 */
async function runAvfsNode(
  ctx: ExternalContext,
  args: string[]
): Promise<number> {
  const spec = await buildAvfsNodeSpec({ ...ctx, args })
  const repl = (spec.options as { repl?: boolean } | undefined)?.repl === true
  return runAvfsSpec(ctx, spec, { repl })
}

/**
 * Python 実行 spec。argv はコマンド名を除いた引数列で、Worker 側が
 * スクリプト / -c / -m / REPL / pip を解釈する。
 * /workspace 表記のスクリプトパスは実体パスへ寄せる。
 */
function buildAvfsPythonSpec(
  input: {
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
    stdinIsTerminal?: boolean
    stdoutIsTerminal?: boolean
    stderrIsTerminal?: boolean
  },
  interruptSab?: SharedArrayBuffer
): SpawnSpec {
  const args = [...input.args]
  if (args[0] != null && !args[0].startsWith('-')) {
    args[0] = normalizeWorkspaceAlias(args[0])
  }
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  return {
    runtime: 'python',
    argv: args,
    ...avfsBaseSpec(input),
    env,
    options: pythonWorkerOptions(interruptSab)
  }
}

/**
 * 新基盤（async-vfs）で Python を実行する。共有 FS 直接のため
 * 収集・書き戻し・site-packages 同期は無く、同時実行は
 * ProcessManager の pool（動的上限＋メモリ予算）で制御される。
 * Ctrl+C は割り込みバッファで KeyboardInterrupt を起こし、
 * 効かない場合（C 拡張内の無限ループ等）は猶予後に kill する。
 * REPL は 2 回目の Ctrl+C（2 秒以内）で kill する。
 */
async function runAvfsPython(ctx: ExternalContext): Promise<number> {
  const manager = await getAvfsManager()
  const interruptSab = new SharedArrayBuffer(4)
  const interruptView = new Int32Array(interruptSab)
  const spec = buildAvfsPythonSpec(ctx, interruptSab)
  const writer = new AvfsTerminalWriter(ctx)
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  spec.onStdout = (data) => {
    clearProgress()
    writer.writeStdout(data)
  }
  spec.onStderr = (data) => {
    clearProgress()
    writer.writeStderr(data)
  }
  spec.onTermiosChange = (state) => writer.onTermios(state)
  spec.onProgress = (message) => {
    ctx.writeErr(`\r\x1b[K${message}`)
    progressShown = true
  }
  await attachDisplayToSpec(spec)
  attachSerialToSpec(spec)
  const handle = await manager.spawn(spec)
  const isRepl = ctx.args.length === 0
  let interrupted = false
  let interruptCount = 0
  let lastInterruptAt = 0
  let finished = false
  let graceTimer: ReturnType<typeof setTimeout> | null = null
  ctx.attachProcess({
    pid: handle.pid,
    writeStdin: (data) => handle.writeStdin(data),
    closeStdin: () => handle.closeStdin(),
    interrupt: () => {
      interrupted = true
      interruptCount++
      const now = Date.now()
      Atomics.store(interruptView, 0, 2)
      if (isRepl) {
        if (interruptCount >= 2 && now - lastInterruptAt < 2000) handle.kill()
      } else {
        if (graceTimer != null) clearTimeout(graceTimer)
        graceTimer = setTimeout(() => {
          graceTimer = null
          if (!finished) handle.kill()
        }, 1000)
      }
      lastInterruptAt = now
    }
  })
  try {
    const result = await handle.exit
    finished = true
    return interrupted && result.code === 137 ? 130 : result.code
  } finally {
    finished = true
    if (graceTimer != null) clearTimeout(graceTimer)
    clearProgress()
    writer.dispose()
    ctx.attachProcess(null)
    // warm pool を目標数まで補充する（初回実行で park された分に
    // 加えて prewarm 分を用意し、次回以降の起動を速くする）
    void manager
      .prewarm('python', pythonWorkerOptions())
      .catch(() => {})
  }
}

/**
 * 新基盤（async-vfs / blink fork）で ELF を実行する。
 * 共有 FS を mountPath '/' で直接見るため収集・書き戻しは無く、
 * rootfs はデーモンの overlay マウント（/usr 等）経由で見える。
 */
async function runAvfsElf(
  ctx: ExternalContext,
  command: string,
  args: string[],
  path: string,
  elf: Uint8Array
): Promise<number> {
  const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
    ? path.slice(ROOTFS_DIR.length)
    : normalizeWorkspaceAlias(path)
  const spec = buildAvfsElfSpec(
    { ...ctx, command, args },
    elf,
    guestPath,
    normalizeWorkspaceAlias(path)
  )
  return runAvfsSpec(ctx, spec)
}

/**
 * clang 実行 spec。argv はコマンド名込みで、Worker 側が
 * ドライバ引数互換層 compile()（wasm-ld / -cc1 は素の WASI 実行）
 * で解釈する。/workspace 表記のパス引数は実体パスへ寄せる。
 * 資産（llvm.core.wasm + sysroot overlay）は初回に用意する。
 */
async function buildAvfsClangSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
    stdinIsTerminal?: boolean
    stdoutIsTerminal?: boolean
    stderrIsTerminal?: boolean
  },
  onProgress?: (message: string) => void
): Promise<SpawnSpec> {
  const assets = await ensureClangAssets(onProgress)
  const normalizeArg = (arg: string): string => {
    if (arg === '/workspace' || arg.startsWith('/workspace/')) {
      return normalizeWorkspaceAlias(arg)
    }
    const joined = /^(-o|-I|-L|--sysroot=|-isysroot)(\/workspace(?:\/.*)?)$/.exec(arg)
    return joined != null
      ? `${joined[1]}${normalizeWorkspaceAlias(joined[2])}`
      : arg
  }
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  // cc / gcc 等は clang へ写像（argv[0] はドライバ判定用に寄せる）
  const driver =
    input.command === 'c++' || input.command === 'g++'
      ? 'clang++'
      : input.command === 'cc' || input.command === 'gcc'
        ? 'clang'
        : input.command
  return {
    runtime: 'clang',
    argv: [driver, ...input.args.map(normalizeArg)],
    ...avfsBaseSpec(input),
    env,
    options: clangWorkerOptions(assets)
  }
}

/**
 * 新基盤（async-vfs）で clang / clang++ / wasm-ld を実行する。
 * 共有 FS 直接のため収集・書き戻しは無く、コンパイル中の
 * ソース編集もそのまま見える。同時実行は ProcessManager の
 * pool（既定2）で制御される。生成 wasm はそのまま
 * ./a.out（wasi engine）や Python ctypes（-shared の .so）で使える。
 */
async function runAvfsClang(ctx: ExternalContext): Promise<number> {
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    const spec = await buildAvfsClangSpec(ctx, (message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    return await runAvfsSpec(ctx, spec)
  } finally {
    clearProgress()
  }
}

// --- Java（移行第6段階） ---
//
// 振り分け規則（docs/async-vfs-migration.md 第6段階）:
// - javac / -version / -help / -Djava.awt.headless=true /
//   DISPLAY='' 指定は常に Worker（headless、kill 可能、共有 FS 直接）。
// - 表示タブ有効（code-static.runtime.display.enabled）時の
//   それ以外の java は GUI 経路。xwayland（既定）は Worker 実行
//   （共有 FS 直接、Ctrl+C で kill 可能）。copy/overlay はページ
//   main thread、協調 close のみで強制終了不可、cwd ツリーの
//   スナップショット入出力。
//   GUI プログラムかどうかは事前に判定できないため、表示有効時は
//   コンソールプログラムも GUI 経路になる（stdin/stdout は接続する）。
// - guiMode=overlay は表示タブ不要のフォールバックのため、
//   表示無効でも GUI 経路になる。
// - 表示無効（xwayland/copy）では Worker headless 実行になり、
//   AWT/Swing ウィンドウは表示されない（headless 例外になる場合がある）。

function javaGuiRoute(ctx: ExternalContext): boolean {
  if (ctx.command === 'javac') return false
  if (
    ctx.args.some(
      (a) =>
        a === '-version' ||
        a === '--version' ||
        a === '-help' ||
        a === '--help' ||
        a === '-Djava.awt.headless=true'
    )
  ) {
    return false
  }
  if (ctx.env.DISPLAY === '') return false
  if (getJavaGuiMode() === 'overlay') return true
  return displayEnabled()
}

function normalizeJavaArgs(args: string[]): string[] {
  return args.map((a) =>
    a === '/workspace' || a.startsWith('/workspace/')
      ? normalizeWorkspaceAlias(a)
      : a
  )
}

async function buildAvfsJavaSpec(
  input: {
    command: string
    args: string[]
    cwd: string
    env: Record<string, string>
    stdin: ExternalContext['stdin']
    terminalSize?: ExternalContext['terminalSize']
    stdinIsTerminal?: boolean
    stdoutIsTerminal?: boolean
    stderrIsTerminal?: boolean
  },
  onProgress?: (message: string) => void,
  gui = false
): Promise<SpawnSpec> {
  await ensureJavaAssets(onProgress)
  const args =
    input.command === 'javac'
      ? ['-m', 'jdk.compiler/com.sun.tools.javac.Main', ...input.args]
      : input.args
  const env = { ...input.env }
  env.HOME ??= HOME_DIR
  env.PWD = normalizeWorkspaceAlias(input.cwd)
  env.DISPLAY = gui ? ':0' : ''
  return {
    runtime: 'java',
    argv: normalizeJavaArgs(args),
    ...avfsBaseSpec(input),
    env,
    estimatedMemoryBytes: 464 * 1024 * 1024,
    options: gui
      ? {
          ...javaWorkerOptions(),
          displayWidth: displayResolution().width,
          displayHeight: displayResolution().height
        }
      : javaWorkerOptions()
  }
}

async function runJavaGui(ctx: ExternalContext): Promise<number> {
  const mode = getJavaGuiMode()
  if (mode === 'xwayland') {
    // Worker化（async-vfs-runtime 5ce3c16）: Worker内バックエンドから
    // XプロトコルをMessagePortでシムへ中継する。共有FS直接・kill可能。
    let progressShown = false
    try {
      const spec = await buildAvfsJavaSpec(
        ctx,
        (message) => {
          ctx.writeErr(`\r\x1b[K${message}`)
          progressShown = true
        },
        true
      )
      if (progressShown) ctx.writeErr('\r\x1b[K')
      const attached = await attachJavaDisplay()
      if (attached == null) {
        ctx.writeErr(t('tools.javaGuiNoDisplay') + '\n')
        return 1
      }
      spec.display = attached.display
      spec._displayDispose = attached.dispose
      return await runAvfsSpec(ctx, spec)
    } finally {
      if (progressShown) ctx.writeErr('\r\x1b[K')
    }
  }
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    await ensureJavaAssets((message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    const compositor =
      mode === 'overlay' ? undefined : await ensureDisplayCompositor()
    if (mode !== 'overlay' && compositor == null) {
      ctx.writeErr(t('tools.javaGuiNoDisplay') + '\n')
      return 1
    }
    // main thread では共有 FS へ同期接続できないため、収集ルート
    // 配下を MEMFS へスナップショット配置し、終了時に書き戻す
    const { root, cwd } = resolveCollect(ctx.cwd)
    const guestRoot = normalizeWorkspaceAlias(root)
    const guestCwd = normalizeWorkspaceAlias(cwd)
    const tree = await collectTree(root)
    const before = await digestTree(tree)
    const files = new Map<string, Uint8Array>(
      Object.entries(tree).map(([rel, data]) => [
        `${guestRoot}/${rel}`,
        data
      ])
    )
    const rootEl = document.createElement('div')
    rootEl.dataset.codeStaticJavaRoot = mode
    if (mode === 'overlay') {
      rootEl.style.cssText =
        'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);' +
        `width:min(${displayResolution().width}px,95vw);` +
        `height:min(${displayResolution().height}px,90vh);background:#fff;` +
        'z-index:10000;box-shadow:0 8px 40px rgba(0,0,0,.5);overflow:hidden'
    } else {
      rootEl.style.cssText =
        'position:fixed;left:0;top:0;' +
        `width:${displayResolution().width}px;` +
        `height:${displayResolution().height}px;` +
        'opacity:0;pointer-events:none;z-index:-1;overflow:hidden'
    }
    document.body.appendChild(rootEl)
    try {
      const { startJavaGui } = await import(
        '../avfs/display/java-gui.js'
      )
      const env = { ...ctx.env }
      env.HOME ??= HOME_DIR
      env.PWD = guestCwd
      const handle = await startJavaGui({
        root: rootEl,
        scriptUrl: javaScriptUrl(),
        scriptSha256: JAVA_SCRIPT_SHA256,
        args: normalizeJavaArgs(ctx.args),
        files,
        cwd: guestCwd,
        collectRoot: guestRoot,
        env,
        mode,
        compositor: compositor ?? undefined,
        onStdout: (line) => ctx.write(line + '\n'),
        onStderr: (line) => ctx.writeErr(line + '\n'),
        log: (message) => console.info(`[code-static] ${message}`)
      })
      if (handle == null) {
        ctx.writeErr(t('tools.javaGuiAlreadyRunning') + '\n')
        return 1
      }
      if (ctx.stdin.kind === 'bytes') {
        handle.writeStdin(ctx.stdin.data)
        handle.closeStdin()
      }
      ctx.attachProcess({
        writeStdin: (data) => handle.writeStdin(data),
        closeStdin: () => handle.closeStdin(),
        interrupt: () => {
          // ページ内 JVM は強制終了できない。close 要求のみ送る
          handle.requestClose()
          ctx.writeErr(t('tools.javaGuiCloseRequested') + '\n')
        }
      })
      try {
        const result = await handle.exit
        await writeBackTree(
          root,
          before,
          Object.fromEntries(result.files),
          true
        )
        return result.code
      } finally {
        ctx.attachProcess(null)
      }
    } finally {
      rootEl.remove()
    }
  } finally {
    clearProgress()
  }
}

async function runJava(ctx: ExternalContext): Promise<number> {
  if (!isJavaEnabled()) {
    ctx.writeErr(t('tools.javaDisabled') + '\n')
    return 1
  }
  if (javaGuiRoute(ctx)) return runJavaGui(ctx)
  let progressShown = false
  const clearProgress = () => {
    if (progressShown) {
      ctx.writeErr('\r\x1b[K')
      progressShown = false
    }
  }
  try {
    const spec = await buildAvfsJavaSpec(ctx, (message) => {
      ctx.writeErr(`\r\x1b[K${message}`)
      progressShown = true
    })
    clearProgress()
    return await runAvfsSpec(ctx, spec)
  } finally {
    clearProgress()
  }
}

export const javaCommandHandler = (ctx: ExternalContext) => runJava(ctx)

/**
 * パイプライン1段分の avfs spec を解決する。
 * 全段が解決できた場合だけ ProcessManager.pipeline で同時実行し、
 * 1段でも対象外（ビルトイン等）なら
 * null を返してシェルの逐次実行へ戻す。
 */
async function buildAvfsStageSpec(
  stage: PipelineStageContext
): Promise<SpawnSpec | null> {
  const { command, args } = stage
  const input = { ...stage }
  if (command === 'node') {
    // REPL（引数なし + ターミナル）はパイプライン段にしない
    if (args.length === 0 && stage.stdin.kind === 'terminal') return null
    return buildAvfsNodeSpec(input)
  }
  if (command === 'python' || command === 'python3' ||
      command === 'pip' || command === 'pip3') {
    if (!isAvfsPythonPath(stage.cwd)) return null
    // REPL（引数なし python）はパイプライン段にしない
    const args =
      command === 'pip' || command === 'pip3'
        ? ['-m', 'pip', ...stage.args]
        : stage.args
    if (args.length === 0) return null
    return buildAvfsPythonSpec({ ...input, args })
  }
  if (command === 'clang' || command === 'clang++' ||
      command === 'wasm-ld' || command === 'cc' || command === 'c++' ||
      command === 'gcc' || command === 'g++') {
    return buildAvfsClangSpec(input)
  }
  if (command === 'java' || command === 'javac') {
    if (!isJavaEnabled()) return null
    return buildAvfsJavaSpec(input)
  }
  if (command === 'elf') {
    if (args.length === 0) return null
    const path = args[0].startsWith('/')
      ? args[0]
      : `${stage.cwd}/${args[0].replace(/^\.\//, '')}`
    const elf = await zenfsPromises
      .readFile(path)
      .then((data) => new Uint8Array(data))
      .catch(() => null)
    if (elf == null || !isElf(elf)) return null
    const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
      ? path.slice(ROOTFS_DIR.length)
      : normalizeWorkspaceAlias(path)
    return buildAvfsElfSpec(
      { ...input, command: args[0], args: args.slice(1) },
      elf,
      guestPath,
      normalizeWorkspaceAlias(path)
    )
  }
  // node_modules/.bin の名前実行はマニフェスト・rootfs解決より優先
  // （単独実行の priority -1 と同じ順序）。段組みでは扱わず
  // 逐次実行へ戻す
  if (!command.includes('/')) {
    const binStat = await zenfsPromises
      .stat(`${stage.cwd}/node_modules/.bin/${command}`)
      .catch(() => null)
    if (binStat?.isFile()) return null
  }
  // ユーザー wasm コマンド（マニフェスト）。組込みより後、
  // rootfs ELF より先。entry 不備時は null で逐次実行側の
  // エラー表示へ回す
  if (!command.includes('/')) {
    const manifestCommand = await findWasmCommand(command)
    if (manifestCommand != null) {
      return buildManifestCommandSpec(input, manifestCommand)
    }
  }
  // パス指定（./prog / /usr/bin/sl）: ELF / wasm を判定する
  let path: string | null = null
  if (command.includes('/')) {
    path = command.startsWith('/')
      ? command
      : `${stage.cwd}/${command.replace(/^\.\//, '')}`
  } else {
    // rootfs の bin（/usr/bin 等）にあるコマンド
    path = await findRootfsCommand(command).catch(() => null)
  }
  if (path == null) return null
  const data = await zenfsPromises
    .readFile(path)
    .then((bytes) => new Uint8Array(bytes))
    .catch(() => null)
  if (data == null) return null
  if (isElf(data)) {
    if (data[4] !== 2 || data[18] !== 62 || data[19] !== 0) return null
    const guestPath = path.startsWith(`${ROOTFS_DIR}/`)
      ? path.slice(ROOTFS_DIR.length)
      : normalizeWorkspaceAlias(path)
    return buildAvfsElfSpec(input, data, guestPath, normalizeWorkspaceAlias(path))
  }
  // wasm実体の直接実行はパス指定のみ。名前実行はマニフェスト経由
  // のみに限る（rootfs binへ置かれただけのwasmを名前で実行させない）
  if (
    command.includes('/') &&
    data.length >= 4 &&
    data[0] === 0x00 &&
    data[1] === 0x61 &&
    data[2] === 0x73 &&
    data[3] === 0x6d
  ) {
    const base = avfsBaseSpec(input)
    return {
      runtime: 'wasi',
      wasmBytes: data,
      argv: [command, ...args],
      ...base,
      env: { ...base.env, PWD: base.cwd ?? '/' }
    }
  }
  return null
}

/**
 * シェルのパイプラインを ProcessManager.pipeline へ接続する
 * ハンドラ（shell 拡張が登録する）。全段同時起動・バイナリ
 * パイプ・下流早期終了時の上流 kill（SIGPIPE 相当）は
 * ProcessManager 側の意味論を使う。
 */
export const avfsPipelineHandler: PipelineHandler = {
  canHandle(commands: string[]): boolean {
    return commands.every((command) => command !== '')
  },
  async run(ctx: PipelineContext): Promise<number | null> {
    const specs: SpawnSpec[] = []
    for (const stage of ctx.stages) {
      const spec = await buildAvfsStageSpec(stage)
      if (spec == null) return null
      specs.push(spec)
    }
    const manager = await getAvfsManager()
    // termios raw 切替は先頭段の stdin に対して成立させる。
    // 後段 writer は raw 状態の追跡だけ共有し（入力切替口は
    // 先頭段にしか無い）、stderr の raw 出力判定に使う
    const writers = ctx.stages.map((stage) =>
      new AvfsTerminalWriter({
        ...stage,
        attachProcess: () => {}
      } as ExternalContext))
    specs.forEach((spec, i) => {
      const isLast = i === specs.length - 1
      // 中間段の stdout はパイプへ流れるためターミナルへ出さない。
      // manager は onStdout への配送とリンク転送を両方行う
      spec.onStdout = isLast
        ? (data) => writers[i].writeStdout(data)
        : () => {}
      spec.onStderr = (data) => writers[i].writeStderr(data)
      spec.onTermiosChange = (state) => {
        for (const writer of writers) writer.onTermios(state)
      }
    })
    for (const spec of specs) {
      await attachDisplayToSpec(spec)
      attachSerialToSpec(spec)
    }
    const pipeline = await manager.pipeline(specs)
    let interrupted = false
    ctx.attachProcess({
      pid: pipeline.pids[0],
      writeStdin: (data) => pipeline.stages[0].writeStdin(data),
      closeStdin: () => pipeline.stages[0].closeStdin(),
      interrupt: () => {
        interrupted = true
        pipeline.kill()
      }
    })
    try {
      const result = await pipeline.exit
      return interrupted ? 130 : result.code
    } finally {
      for (const writer of writers) writer.dispose()
      ctx.attachProcess(null)
    }
  }
}

/** ELFかどうか（マジックのみ）。wasm実行との判別に使う。 */
function isElf(data: Uint8Array): boolean {
  return (
    data.length >= 20 &&
    data[0] === 0x7f &&
    data[1] === 0x45 && // E
    data[2] === 0x4c && // L
    data[3] === 0x46 // F
  )
}

/**
 * Linux x86-64 ELFをblink（ユーザーモードエミュレーション）で実行する。
 * ELFでなければnullを返し、wasm実行ハンドラへフォールスルーする
 * （explicit=trueのelfコマンドではエラーにする）。
 */
async function runElf(
  ctx: ExternalContext,
  command: string,
  args: string[],
  explicit: boolean,
  resolvedPath?: string
): Promise<number | null> {
  const path =
    resolvedPath ??
    (command.startsWith('/')
      ? command
      : `${ctx.cwd}/${command.replace(/^\.\//, '')}`)
  let elf: Uint8Array
  try {
    elf = new Uint8Array(await zenfsPromises.readFile(path))
  } catch {
    if (!explicit) return null
    ctx.writeErr(t('tools.fileNotExist', { command }))
    return 127
  }
  if (!isElf(elf)) {
    if (!explicit) return null
    ctx.writeErr(t('tools.notElf', { command }))
    return 126
  }
  // EI_CLASS(4)=2: 64bit、e_machine(18)=62: x86-64 のみ対応
  if (elf[4] !== 2 || elf[18] !== 62 || elf[19] !== 0) {
    ctx.writeErr(
      t('tools.elfOnlyX64', { command })
    )
    return 126
  }
  // blink fork + 共有FS。/mnt 実フォルダもデーモン内
  // WebAccess として見える
  return runAvfsElf(ctx, command, args, path, elf)
}

/** elf コマンド: `elf <path> [args...]` */
async function runElfCommand(ctx: ExternalContext): Promise<number> {
  if (ctx.args.length === 0) {
    ctx.writeErr(t('tools.elfUsage'))
    return 2
  }
  return (await runElf(ctx, ctx.args[0], ctx.args.slice(1), true)) ?? 126
}

/** pip / pip3 コマンド（python -m pip へ委譲）。 */
async function runPip(ctx: ExternalContext): Promise<number> {
  return runPython({ ...ctx, command: 'python', args: ['-m', 'pip', ...ctx.args] })
}

function runClang(ctx: ExternalContext): Promise<number> {
  return runAvfsClang(ctx)
}

function runPython(ctx: ExternalContext): Promise<number> {
  // cwd が Python マウント範囲外（/usr 等）は明示エラー
  if (!isAvfsPythonPath(ctx.cwd)) {
    ctx.writeErr(t('tools.pythonCwdUnsupported', { cwd: ctx.cwd }) + '\n')
    return Promise.resolve(1)
  }
  return runAvfsPython(ctx)
}

export interface NotebookCellOptions {
  /** ノートブックファイルのあるディレクトリ（作業ディレクトリ） */
  cwd: string
  code: string
  /** カーネル再起動（変数リセット）を先に行う */
  restart?: boolean
  onStdout: (text: string) => void
  onStderr: (text: string) => void
  /** input()要求。nullを返すとEOFErrorになる */
  onInputRequest: (prompt: string) => Promise<string | null>
  /** 実行中断関数の登録先（NotebookCellExecutionのtoken連携用） */
  registerCancel?: (cancel: () => void) => void
}

/**
 * avfs Jupyter カーネルセッション。ProcessManager の spawn は
 * 1 init = 1 プロセス（warm pool 再利用で状態リセット）のため、
 * セル間で変数を保持するカーネルは pool 外の専用 Worker として
 * ここで管理し、デーモンへ直接 attach して共有 FS を見る。
 * ターミナル Python（warm pool）とは別 Worker のため Pyodide が
 * 1 個余分に常駐するが、site-packages・ワークスペースは同一実体。
 * セル実行は直列化し、再起動は変数・モジュールリセットのみ
 * （Worker 自体は再利用する）。kill 時は次回セルで再生成する。
 */
interface AvfsNotebookKernel {
  worker: Worker
  sab: SharedArrayBuffer
  stdinWriter: AvfsStdinWriter
  ready: Promise<void>
  chain: Promise<unknown>
  nextId: number
  displayDispose: (() => void) | null
  serialDispose: (() => void) | null
  // subprocess 委譲（ProcessManager.serveDelegatedSpawn）。
  // parentSpec の出力先はセルごとに差し替える（inherit 出力用）
  spawnDispose: (() => void) | null
  // SAB localhost TCP/UDP（ProcessManager.serveNetChannel）
  netDispose: (() => void) | null
  spawnParentSpec: {
    cwd: string
    env: Record<string, string>
    options: Record<string, unknown>
    display: unknown
    onStdoutBytes: ((data: Uint8Array) => void) | null
    onStderrBytes: ((data: Uint8Array) => void) | null
  }
}

let avfsKernel: AvfsNotebookKernel | null = null

function shutdownAvfsKernel(): void {
  if (avfsKernel == null) return
  const kernel = avfsKernel
  avfsKernel = null
  kernel.stdinWriter.close()
  kernel.displayDispose?.()
  kernel.serialDispose?.()
  kernel.spawnDispose?.()
  kernel.netDispose?.()
  kernel.worker.terminate()
  void ensureAvfsHome()
    .then((home) =>
      home.daemonPort.postMessage({ type: 'detach', sab: kernel.sab }))
    .catch(() => {})
}

async function ensureAvfsKernel(cwd: string): Promise<AvfsNotebookKernel> {
  if (avfsKernel != null) return avfsKernel
  const home = await ensureAvfsHome()
  const worker = createAvfsPythonWorker()
  const sab = createSyncChannel()
  const stdinSab = createStdinChannel()
  const channel = new MessageChannel()
  home.daemonPort.postMessage(
    { type: 'attach', sab, port: channel.port2 },
    [channel.port2]
  )
  // 表示チャネル（第5段階）はカーネル存続期間で保持し、
  // セル間でウィンドウを共有する。再起動時はウィンドウだけ畳む
  const displayAttached = await attachDisplay('python').catch(() => null)
  const serialAttached = attachSerial()
  // subprocess 委譲チャネル。カーネルは pool 外のため manager の
  // spawn を通らず、ここで委譲だけ発行する。子の inherit 出力は
  // spawnParentSpec 経由で実行中セルの出力へ流す
  const manager = await getAvfsManager()
  const spawnParentSpec: AvfsNotebookKernel['spawnParentSpec'] = {
    cwd: normalizeWorkspaceAlias(cwd),
    env: { HOME: HOME_DIR },
    options: pythonWorkerOptions(),
    display: displayAttached?.display ?? null,
    onStdoutBytes: null,
    onStderrBytes: null
  }
  const delegated = manager.serveDelegatedSpawn(
    spawnParentSpec as Parameters<typeof manager.serveDelegatedSpawn>[0]
  )
  const netChannel = manager.serveNetChannel()
  const kernel: AvfsNotebookKernel = {
    worker,
    sab,
    stdinWriter: new AvfsStdinWriter(stdinSab),
    ready: Promise.resolve(),
    chain: Promise.resolve(),
    nextId: 1,
    displayDispose: displayAttached?.dispose ?? null,
    serialDispose: serialAttached.dispose,
    spawnDispose: delegated.dispose,
    netDispose: netChannel.dispose,
    spawnParentSpec
  }
  kernel.ready = new Promise<void>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string; message?: string }
      if (msg.type === 'session-ready') {
        worker.removeEventListener('message', onMessage)
        resolve()
      } else if (msg.type === 'session-error') {
        worker.removeEventListener('message', onMessage)
        reject(new Error(msg.message ?? 'notebook kernel failed to start'))
      }
    }
    worker.addEventListener('message', onMessage)
    worker.postMessage(
      {
        type: 'session-init',
        sab,
        fsPort: channel.port1,
        stdinSab,
        spawnSab: delegated.spawnSab,
        spawnPipes: delegated.spawnPipes,
        netSab: netChannel.netSab,
        netSlots: netChannel.netSlots,
        serialSab: serialAttached.serial.sab,
        serialRxSab: serialAttached.serial.rxSab,
        cwd: normalizeWorkspaceAlias(cwd),
        display: displayAttached != null
          ? {
              c2s: displayAttached.display.channel.c2s,
              s2c: displayAttached.display.channel.s2c,
              poolSab: displayAttached.display.buffers[0]?.sab,
              poolHandle: displayAttached.display.buffers[0]?.handle ?? 1,
              x11Channels: displayAttached.display.x11Channels,
              pyside6: displayAttached.display.pyside6,
              qtDisplay: displayAttached.display.qtDisplay
            }
          : null,
        options: pythonWorkerOptions()
      },
      [channel.port1]
    )
  })
  avfsKernel = kernel
  try {
    await kernel.ready
  } catch (e) {
    shutdownAvfsKernel()
    throw e
  }
  return kernel
}

async function runAvfsNotebookCell(
  options: NotebookCellOptions
): Promise<NotebookCellResult> {
  const kernel = await ensureAvfsKernel(options.cwd)
  const run = async (): Promise<NotebookCellResult> => {
    const id = kernel.nextId++
    const interruptSab = new SharedArrayBuffer(4)
    const interruptView = new Int32Array(interruptSab)
    const inputWriter = new NotebookInputWriter()
    const stdoutDecoder = new TextDecoder()
    const stderrDecoder = new TextDecoder()
    // subprocess 子の inherit 出力をこのセルへ流す
    const childStdoutDecoder = new TextDecoder()
    const childStderrDecoder = new TextDecoder()
    kernel.spawnParentSpec.cwd = normalizeWorkspaceAlias(options.cwd)
    kernel.spawnParentSpec.onStdoutBytes = (data) =>
      options.onStdout(childStdoutDecoder.decode(data, { stream: true }))
    kernel.spawnParentSpec.onStderrBytes = (data) =>
      options.onStderr(childStderrDecoder.decode(data, { stream: true }))
    let finished = false
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let forceResolve: ((result: NotebookCellResult) => void) | null = null
    options.registerCancel?.(() => {
      Atomics.store(interruptView, 0, 2)
      inputWriter.respond(null)
      if (graceTimer != null) clearTimeout(graceTimer)
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!finished) {
          // Worker ごと落とす（変数は失われ、次回セルで再生成）
          shutdownAvfsKernel()
          forceResolve?.({
            displays: [],
            error: {
              name: 'KeyboardInterrupt',
              message: '',
              traceback: ['KeyboardInterrupt']
            }
          })
        }
      }, 1000)
    })
    try {
      return await new Promise<NotebookCellResult>((resolve, reject) => {
        forceResolve = resolve
        const onMessage = (event: MessageEvent) => {
          const msg = event.data as {
            type?: string
            id?: number
            data?: Uint8Array
            prompt?: string
            message?: string
            result?: NotebookCellResult
          }
          if (msg.id !== id) return
          if (msg.type === 'stdout' && msg.data != null) {
            options.onStdout(
              stdoutDecoder.decode(msg.data, { stream: true }))
          } else if (msg.type === 'stderr' && msg.data != null) {
            options.onStderr(
              stderrDecoder.decode(msg.data, { stream: true }))
          } else if (msg.type === 'progress') {
            // セル出力には混ぜない
          } else if (msg.type === 'notebook-input') {
            void options
              .onInputRequest(msg.prompt ?? '')
              .then((text) => inputWriter.respond(text))
              .catch(() => inputWriter.respond(null))
          } else if (msg.type === 'session-result') {
            kernel.worker.removeEventListener('message', onMessage)
            const restOut = stdoutDecoder.decode()
            if (restOut !== '') options.onStdout(restOut)
            const restErr = stderrDecoder.decode()
            if (restErr !== '') options.onStderr(restErr)
            resolve(msg.result ?? { displays: [] })
          }
        }
        const onError = (event: ErrorEvent) => {
          kernel.worker.removeEventListener('message', onMessage)
          kernel.worker.removeEventListener('error', onError)
          shutdownAvfsKernel()
          reject(new Error(event.message || 'notebook kernel error'))
        }
        kernel.worker.addEventListener('message', onMessage)
        kernel.worker.addEventListener('error', onError)
        kernel.worker.postMessage({
          type: 'session-exec',
          id,
          code: options.code,
          cwd: normalizeWorkspaceAlias(options.cwd),
          restart: options.restart === true,
          inputSab: inputWriter.sab,
          options: pythonWorkerOptions(interruptSab)
        })
      })
    } finally {
      finished = true
      if (graceTimer != null) clearTimeout(graceTimer)
      kernel.spawnParentSpec.onStdoutBytes = null
      kernel.spawnParentSpec.onStderrBytes = null
    }
  }
  // セルは直列実行（カーネルは 1 セッション）
  const result = kernel.chain.then(run, run)
  kernel.chain = result.catch(() => {})
  return result
}

/**
 * Jupyterノートブックのセルを実行する。専用カーネルセッション
 * Worker が共有 FS を直接見て実行し、変数はセル間で保持される。
 * cwd が Python マウント範囲外の場合は明示エラーにする。
 */
export async function runNotebookCell(
  options: NotebookCellOptions
): Promise<NotebookCellResult> {
  if (!isAvfsPythonPath(options.cwd)) {
    return {
      displays: [],
      error: {
        name: 'Error',
        message: t('tools.pythonCwdUnsupported', { cwd: options.cwd }),
        traceback: []
      }
    }
  }
  return runAvfsNotebookCell(options)
}

/**
 * 内蔵拡張がシェルの外部コマンドレジストリへ登録するハンドラ群。
 * 無効化時は対応するWorkerをterminateする（次回有効化・実行で再生成）。
 */
export const clangCommandHandler = (ctx: ExternalContext) => runClang(ctx)
export const wasmCommandHandler = (ctx: ExternalContext) => runWasm(ctx)
export const elfCommandHandler = (ctx: ExternalContext) => runElfCommand(ctx)
/** ./prog のようなパス実行。ELFでなければnullでwasm実行へ回す。 */
export const elfPathHandler = (ctx: ExternalContext) =>
  runElf(ctx, ctx.command, ctx.args, false)
export const dpkgCommandHandler = (ctx: ExternalContext) => dpkgCommand(ctx)
export const aptCommandHandler = (ctx: ExternalContext) => aptCommand(ctx)
/** rootfsのbin（/usr/bin等）にあるコマンドをPATH解決して実行する。 */
export const rootfsPathHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  const path = await findRootfsCommand(ctx.command)
  if (path == null) return null
  // ELFでないもの（ps2pdf等のshebangスクリプト、wasm単独ファイル）は
  // nullを返し、シェルの名前解決スクリプト実行へ回す（126で止めない）。
  // wasmの名前実行はマニフェスト経由のみ（manifestCommandHandler）
  return runElf(ctx, ctx.command, ctx.args, false, path)
}
/**
 * ユーザー wasm コマンド（マニフェスト付きパッケージ）の名前実行。
 * 組込み（priority 0）・node_modules/.bin（-1）より後、
 * rootfs PATH 解決（-3）より先に登録する（-2）。
 */
export const manifestCommandHandler = (ctx: ExternalContext) =>
  runManifestCommand(ctx)
export const pythonCommandHandler = (ctx: ExternalContext) => runPython(ctx)

async function runNode(
  ctx: ExternalContext,
  args: string[] = ctx.args
): Promise<number> {
  return runAvfsNode(ctx, args)
}

/**
 * child_processホスト委譲の子node実行。avfs Node で実行する。
 * fork の IPC は avfs Node 内の nested Worker 経路が担当するため、
 * ホスト委譲へ fork が来た場合は明示エラーにする。
 */
async function runNestedNode(options: NestedNodeOptions): Promise<number> {
  if (options.fork === true) {
    options.writeErr(t('tools.forkHostUnsupported') + '\n')
    return 1
  }
  const ctx: ExternalContext = {
    command: 'node',
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    stdin: { kind: 'bytes', data: new Uint8Array(0) },
    color: false,
    write: options.write,
    writeErr: options.writeErr,
    attachProcess: options.attachProcess
  }
  return runAvfsNode(ctx, options.args)
}

export const nodeCommandHandler = (ctx: ExternalContext) => runNode(ctx)
/** Node拡張ホストのchild_process委譲用（子node実行）。 */
export const runNestedNodeForExtension = runNestedNode
export const npmCommandHandler = (ctx: ExternalContext) => npmCommand(ctx)

/**
 * ./script.js / ./script.mjs / ./node_modules/.bin/<名前> の直接実行。
 * ELF/wasm判定より先に拾う。ファイルが無ければnullで次へ回す。
 */
export const nodePathHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  const path = ctx.command.startsWith('/')
    ? ctx.command
    : `${ctx.cwd}/${ctx.command.replace(/^\.\//, '')}`
  const stat = await zenfsPromises.stat(path).catch(() => null)
  if (stat == null || !stat.isFile()) return null
  return runNode(ctx, [ctx.command, ...ctx.args])
}

/**
 * node_modules/.bin/<名前> を名前だけで実行する（npm binシム）。
 * rootfs PATH解決より優先するが、無ければnullで次へ回す。
 */
export const nodeBinHandler = async (
  ctx: ExternalContext
): Promise<number | null> => {
  if (ctx.command.includes('/')) return null
  const path = `${ctx.cwd}/node_modules/.bin/${ctx.command}`
  const stat = await zenfsPromises.stat(path).catch(() => null)
  if (stat == null || !stat.isFile()) return null
  return runNode(ctx, [`node_modules/.bin/${ctx.command}`, ...ctx.args])
}
export const pipCommandHandler = (ctx: ExternalContext) => runPip(ctx)

/** Python 拡張無効化時: Jupyter カーネルセッションを落とす。 */
export function terminatePythonWorker(): void {
  shutdownAvfsKernel()
}
