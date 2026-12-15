// clang / clang++（YoWASP）をCDNから遅延ロードして実行するWorker。
// distに約100MBを同梱しないため、jsDelivrから動的importする（初回約23MB、以後キャッシュ）。
import { setLocaleOverride, t } from '../i18n'
import { postToMain, serialMessageHandler } from './post'
import { importVerifiedModule } from '../core/integrity'
import type { FileTree, ToolRequest, ToolResponse } from '../shell/tool-protocol'
import { WriteSyncReporter } from './fs-sync'
import { CLANG_BUNDLE_URL as CLANG_CDN } from '../core/toolchain'

type Tree = { [name: string]: Tree | Uint8Array }
type Command = (
  args: string[],
  files: Tree,
  options: {
    stdout?: (bytes: Uint8Array | null) => void
    stderr?: (bytes: Uint8Array | null) => void
    decodeASCII?: boolean
    fetchProgress?: (event: { totalLength: number; doneLength: number }) => void
  }
) => Promise<Tree>

let commands: Record<string, Command> | null = null
let loading: Promise<Record<string, Command>> | null = null
let prefetched = false

const post = postToMain<ToolResponse>

async function loadClang(id: number): Promise<Record<string, Command>> {
  if (commands != null) return commands
  if (loading == null) {
    const started = performance.now()
    let lastPercent = -1
    loading = (async () => {
      // bundle.jsはimport.meta.url相対でwasm資産を取得するためblob化
      // できず、SHA-256照合後に元URLをimportする（integrity.ts参照）
      const mod = await importVerifiedModule<{
        commands: Record<string, Command>
      }>(
        CLANG_CDN,
        'd0af4569bff0c5b50fa51916ebec3d8ec1f7e8721adadbcbb43207434e4305eb',
        { label: 'clang bundle.js' }
      )
      // 初回コンパイル時にアセット取得が走るため、ここではimportのみ。
      // 進捗はコンパイル時のfetchProgressで報告する。
      void started
      void lastPercent
      commands = mod.commands
      return commands
    })().catch((e) => {
      // ロード失敗をキャッシュに残すと以後ずっと同じ失敗を返すため捨てる
      loading = null
      throw e
    })
  }
  void id
  return loading
}

/** フラットな相対パス群をYoWASPのネストしたツリーへ変換する。 */
function toTree(files: FileTree): Tree {
  const root: Tree = {}
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split('/')
    let node = root
    for (let i = 0; i < parts.length - 1; i++) {
      const next = node[parts[i]]
      if (next == null || next instanceof Uint8Array) node[parts[i]] = {}
      node = node[parts[i]] as Tree
    }
    node[parts[parts.length - 1]] = data
  }
  return root
}

/** YoWASPの出力ツリーをフラット化する。 */
function flattenTree(tree: Tree, prefix: string, out: FileTree): void {
  for (const [name, value] of Object.entries(tree)) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (value instanceof Uint8Array) out[path] = value
    else if (typeof value === 'string') out[path] = new TextEncoder().encode(value)
    else flattenTree(value, path, out)
  }
}

/**
 * clangの引数中のパスを、cwd相対から収集ルート相対へ変換する。
 * YoWASPのツリーは収集ルートが根で、clangの作業ディレクトリも
 * その根になるため、入力・出力・-I等の相対パスへcwdのoffsetを
 * 前置する。収集ルート配下の絶対パスもルート相対へ寄せる。
 * それ以外（-std=等のオプション、sysroot等の絶対パス）は触らない。
 */
function transformArgs(
  args: string[],
  root: string,
  cwd: string,
  files: FileTree
): string[] {
  const offset =
    cwd === root
      ? ''
      : cwd.startsWith(`${root}/`)
        ? cwd.slice(root.length + 1)
        : ''
  if (offset === '') return args
  const toRootRel = (path: string): string | null => {
    if (path === '' || path === '-') return null
    if (path.startsWith('/')) {
      if (path === root) return '.'
      if (path.startsWith(`${root}/`)) return path.slice(root.length + 1)
      return null
    }
    const parts = offset.split('/')
    for (const part of path.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        if (parts.pop() == null) return null
        continue
      }
      parts.push(part)
    }
    return parts.join('/')
  }
  const pathOptions = new Set([
    '-o',
    '-I',
    '-L',
    '-isystem',
    '-iquote',
    '-idirafter',
    '-include',
    '-imacros',
    '-MF',
    '-MJ'
  ])
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (pathOptions.has(arg) && i + 1 < args.length) {
      out.push(arg)
      const converted = toRootRel(args[i + 1])
      out.push(converted ?? args[i + 1])
      i++
      continue
    }
    const joined = /^(-o|-I|-L)(.+)$/.exec(arg)
    if (joined != null) {
      const converted = toRootRel(joined[2])
      out.push(converted == null ? arg : `${joined[1]}${converted}`)
      continue
    }
    if (arg.startsWith('-')) {
      out.push(arg)
      continue
    }
    // 入力ファイル等。収集ツリーに実在するか、パスらしい形の場合だけ変換
    const converted = toRootRel(arg)
    if (
      converted != null &&
      (converted in files || arg.includes('/') || /\.[a-zA-Z]+$/.test(arg))
    ) {
      out.push(converted)
    } else {
      out.push(arg)
    }
  }
  return out
}

self.onmessage = serialMessageHandler<ToolRequest>(async (event) => {
  const req = event.data
  if (req.type !== 'run') return
  setLocaleOverride(req.locale ?? null)
  const { id } = req
  const commandName = req.args[0]
  const args = transformArgs(
    req.args.slice(1),
    req.filesRoot ?? req.cwd,
    req.cwd,
    req.files
  )
  try {
    const loadStarted = performance.now()
    const cmds = await loadClang(id)
    const command = cmds[commandName]
    if (command == null) throw new Error(`unknown command: ${commandName}`)
    let lastPercent = -1
    let fetched = false
    const onFetchProgress = (e: { totalLength: number; doneLength: number }) => {
      fetched = true
      const percent =
        e.totalLength > 0 ? Math.floor((e.doneLength / e.totalLength) * 100) : 0
      if (percent !== lastPercent) {
        lastPercent = percent
        post({
          type: 'progress',
          id,
          message: t('worker.clang.downloading', { percent })
        })
      }
    }
    if (!prefetched) {
      // runClangのサブ実行にはfetchProgressが伝播しないため、
      // --version実行でアセットを先に取得して進捗を出す
      prefetched = true
      await command(['--version'], {}, {
        stdout: () => {},
        stderr: () => {},
        decodeASCII: false,
        fetchProgress: onFetchProgress
      }).catch(() => {})
    }
    const compileStarted = performance.now()
    let output: Tree
    let code = 0
    try {
      output = await command(args, toTree(req.files), {
        stdout: (bytes) => {
          if (bytes != null && bytes.length > 0) {
            const copy = new Uint8Array(bytes)
            post({ type: 'stdout', id, data: copy }, [copy.buffer])
          }
        },
        stderr: (bytes) => {
          if (bytes != null && bytes.length > 0) {
            const copy = new Uint8Array(bytes)
            post({ type: 'stderr', id, data: copy }, [copy.buffer])
          }
        },
        decodeASCII: false,
        fetchProgress: onFetchProgress
      })
    } catch (e) {
      // コンパイルエラー時はExit例外（codeとfiles付き）が投げられる
      const exit = e as { code?: number; files?: Tree }
      if (typeof exit.code !== 'number') throw e
      code = exit.code
      output = exit.files ?? {}
    }
    const files: FileTree = {}
    flattenTree(output, '', files)
    // YoWASPは出力ツリーを完了時にしか返さないため、コンパイル中の
    // 逐次同期はできない。生成・変更された出力（a.out等）だけを
    // doneより先に書き込み時同期で送り、エディタへ即時反映する
    const sync = new WriteSyncReporter((changes, transfer) =>
      post({ type: 'fsync', id, changes }, transfer)
    )
    for (const [path, data] of Object.entries(files)) {
      const before = req.files[path]
      if (before === data) continue
      if (
        before != null &&
        before.length === data.length &&
        before.every((byte, i) => byte === data[i])
      ) {
        continue
      }
      sync.write(path, () => data)
    }
    sync.flushNow()
    console.info(
      `[browser-ide] ${commandName} load=${Math.round(compileStarted - loadStarted)}ms ` +
        `compile=${Math.round(performance.now() - compileStarted)}ms fetched=${fetched}`
    )
    post(
      { type: 'done', id, code, files },
      Object.values(files).map((data) => data.buffer as ArrayBuffer)
    )
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  }
})
