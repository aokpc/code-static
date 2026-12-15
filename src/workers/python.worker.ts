// Python（Pyodide）をCDNから遅延ロードして実行するWorker。
// スクリプト / -c / -m / REPL に対応。stdinはSABチャネルで対話入力（input()）。
// cwd配下は実行前にPyodide FSへ投入し、実行後に変更分を返す。
import { setLocaleOverride, t } from '../i18n'
import { postToMain, serialMessageHandler } from './post'
import {
  BufferedStdin,
  StdinInterrupted,
  StdinReader,
  waitNotebookInput,
  type StdinSource
} from '../shell/stdin-channel'
import {
  SITE_PACKAGES_DIR,
  type FileTree,
  type NotebookCellResult,
  type NotebookMimeBundle,
  type ToolRequest,
  type ToolResponse
} from '../shell/tool-protocol'
import { importVerifiedModule } from '../core/integrity'
import { WriteSyncReporter } from './fs-sync'
import { SUBPROCESS_PY, makeSubprocessHost } from './python-subprocess'
import type { NodeHostMessage } from '../node/host-protocol'
import { PYODIDE_CDN_BASE as PYODIDE_CDN } from '../core/toolchain'

/* eslint-disable @typescript-eslint/no-explicit-any */
type Pyodide = any

let pyodide: Pyodide = null
let loading: Promise<Pyodide> | null = null
/**
 * Python側 `import js` が見るオブジェクト。既定はWorkerのglobalThisで、
 * ユーザーコードからfetch / IndexedDB（gitトークン等）/ postMessageへ
 * 直接届いてしまうため、空オブジェクト（プロトタイプ無し）に差し替える。
 * pip（micropip）実行中だけ必要なJSグローバルを一時的に戻す。
 * 注意: pyodide.ffi.to_js等で作ったJSオブジェクトのconstructor経由の
 * 脱出までは塞げない（PyodideのFFI自体が相互運用前提）。Python実行は
 * 信頼できるコード前提である旨をREADMEにも明記する。
 */
const jsGlobals: Record<string, unknown> = Object.create(null)
let currentId = 0
let stdinReader: StdinSource | null = null
let stdoutIsTty = false
/** 実行中の書き込み時同期（stdinブロック前のflush用）。 */
let activeSync: WriteSyncReporter | null = null

const post = postToMain<ToolResponse>

function emit(kind: 'stdout' | 'stderr', data: Uint8Array): void {
  if (data.length === 0) return
  const copy = new Uint8Array(data)
  post({ type: kind, id: currentId, data: copy }, [copy.buffer])
}

async function loadPyodideOnce(id: number): Promise<Pyodide> {
  if (pyodide != null) return pyodide
  if (loading == null) {
    post({ type: 'progress', id, message: t('worker.python.loading') })
    const started = performance.now()
    loading = (async () => {
      const mod = await importVerifiedModule<{
        loadPyodide: (options: Record<string, unknown>) => Promise<Pyodide>
      }>(
        `${PYODIDE_CDN}pyodide.mjs`,
        '1bb8cc14f9405aaa7cd4e00c12edd0a8539de9cc026618d6ee5a9663f367dc70',
        { label: 'pyodide.mjs' }
      )
      const py = await mod.loadPyodide({
        indexURL: PYODIDE_CDN,
        jsglobals: jsGlobals
      })
      disableJsBridge(py)
      console.info(`[browser-ide] pyodide load=${Math.round(performance.now() - started)}ms`)
      pyodide = py
      return py
    })().catch((e) => {
      // ロード失敗をキャッシュに残すと以後ずっと同じ失敗を返すため捨てる
      loading = null
      throw e
    })
  }
  return loading
}

/** JSブリッジを無効化する（jsモジュール空化＋pyodide_js登録解除）。 */
function disableJsBridge(py: Pyodide): void {
  for (const key of Object.keys(jsGlobals)) delete jsGlobals[key]
  try {
    py.unregisterJsModule('pyodide_js')
  } catch {
    // 既に解除済み
  }
  try {
    py.runPython(
      'import sys\n' +
        'for _n in [m for m in list(sys.modules) if m == "pyodide_js" or m == "micropip" or m.startswith("micropip.") or m == "pyodide.http"]:\n' +
        '    del sys.modules[_n]\n'
    )
  } catch {
    // 無視
  }
}

/**
 * pip（micropip）実行中だけJSブリッジを一時復元する。
 * micropip/pyodide.httpは js.fetch 等とpyodide_jsを必要とするため。
 * ユーザーコードはこの間実行されない（単一スレッド）ので、終了後に
 * 必ず無効化へ戻す。
 */
async function withJsBridge<T>(py: Pyodide, fn: () => Promise<T>): Promise<T> {
  Object.assign(jsGlobals, {
    fetch: globalThis.fetch.bind(globalThis),
    Object,
    AbortController,
    AbortSignal,
    Request,
    XMLHttpRequest: (globalThis as Record<string, unknown>).XMLHttpRequest
  })
  try {
    py.registerJsModule('pyodide_js', py)
  } catch {
    // 既に登録済み
  }
  try {
    return await fn()
  } finally {
    disableJsBridge(py)
  }
}

/** 前回syncInで投入した絶対パス（cwdごと）。削除済みファイルの掃除用。 */
const syncedPaths = new Map<string, Set<string>>()

/**
 * 収集ルート配下のファイルをPyodide FSの同じ絶対パスへ投入する。
 * 前回投入分で今回無いものは削除する（放置すると削除・リネームした
 * ファイルがWorker FSに残り続け、syncOutで書き戻されて復活する）。
 */
function syncIn(py: Pyodide, root: string, files: FileTree): void {
  py.FS.mkdirTree(root)
  const current = new Set<string>()
  for (const [rel, data] of Object.entries(files)) {
    const path = `${root}/${rel}`
    current.add(path)
    const dir = path.slice(0, path.lastIndexOf('/'))
    if (dir !== '') py.FS.mkdirTree(dir)
    try {
      if (py.FS.isLink(py.FS.lstat(path).mode)) py.FS.unlink(path)
    } catch {
      // 無ければそのまま書く
    }
    py.FS.writeFile(path, data)
  }
  for (const [prevRoot, prevPaths] of syncedPaths) {
    for (const path of prevPaths) {
      if (prevRoot === root && current.has(path)) continue
      // site-packages配下はsyncSitePackagesInの管理下なので触らない
      if (path === SITE_PACKAGES_DIR || path.startsWith(`${SITE_PACKAGES_DIR}/`)) {
        continue
      }
      try {
        py.FS.unlink(path)
      } catch {
        // 既に無い・ディレクトリ化した等は無視
      }
    }
  }
  syncedPaths.clear()
  syncedPaths.set(root, current)
}

/** ディレクトリを再帰削除する（無ければ何もしない）。 */
function rmTree(py: Pyodide, dir: string): void {
  let names: string[]
  try {
    names = py.FS.readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (name === '.' || name === '..') continue
    const path = `${dir}/${name}`
    try {
      const st = py.FS.lstat(path)
      if (py.FS.isDir(st.mode)) rmTree(py, path)
      else py.FS.unlink(path)
    } catch {
      // リンク切れ等は飛ばす
    }
  }
  py.FS.rmdir(dir)
}

/**
 * 永続化されたsite-packagesをPyodide FSへ反映する（全体置き換え）。
 * treeがundefinedのときはWorker内の現状を維持する。
 */
function syncSitePackagesIn(py: Pyodide, tree: FileTree | undefined): void {
  if (tree != null) {
    rmTree(py, SITE_PACKAGES_DIR)
    py.FS.mkdirTree(SITE_PACKAGES_DIR)
    for (const [rel, data] of Object.entries(tree)) {
      const path = `${SITE_PACKAGES_DIR}/${rel}`
      py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
      py.FS.writeFile(path, data)
    }
  } else {
    py.FS.mkdirTree(SITE_PACKAGES_DIR)
  }
  py.runPython(
    `import sys\nif ${JSON.stringify(SITE_PACKAGES_DIR)} not in sys.path:\n    sys.path.insert(1, ${JSON.stringify(SITE_PACKAGES_DIR)})`
  )
}

/** site-packages全体を読み戻す（pip install/uninstall後の永続化用）。 */
function readSitePackages(py: Pyodide): FileTree {
  return syncOut(py, SITE_PACKAGES_DIR)
}

/** Pyodide FSの収集ルート配下を読み戻す（__pycache__は除く）。 */
function syncOut(py: Pyodide, root: string): FileTree {
  const out: FileTree = {}
  const walk = (dir: string, prefix: string): void => {
    let names: string[]
    try {
      names = py.FS.readdir(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..' || name === '__pycache__') continue
      // ホーム全体が収集ルートの場合、.local配下（site-packages等）は
      // 別経路の同期対象なので読み戻さない
      if (root === '/home/user' && prefix === '' && name === '.local') continue
      const path = `${dir}/${name}`
      const rel = prefix === '' ? name : `${prefix}/${name}`
      try {
        // lstatで見る: リンク切れシンボリックリンクで全体を失敗させない
        const st = py.FS.lstat(path)
        if (py.FS.isDir(st.mode)) walk(path, rel)
        else if (py.FS.isFile(st.mode)) {
          out[rel] = new Uint8Array(py.FS.readFile(path))
        }
      } catch {
        // 読めないエントリは飛ばす
      }
    }
  }
  walk(root, '')
  return out
}

const SYNC_EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])

/**
 * 書き込み時同期: Emscripten FSのtrackingDelegateで収集ルート配下の
 * 書き込み・削除・移動を検出し、ホストへ送る。コールバックは
 * Python実行中（JSスレッドを塞いでいる間）でもsyscall層から
 * 同期的に呼ばれるため、入力待ちで止まっている間も反映できる。
 * site-packages配下はpip永続化の既存同期に任せて除外する。
 * 戻り値は解除関数。
 */
function installWriteSync(
  py: Pyodide,
  root: string,
  sync: WriteSyncReporter
): () => void {
  const relOf = (path: unknown): string | null => {
    if (typeof path !== 'string') return null
    if (path === SITE_PACKAGES_DIR || path.startsWith(`${SITE_PACKAGES_DIR}/`)) {
      return null
    }
    if (!path.startsWith(`${root}/`)) return null
    const rel = path.slice(root.length + 1)
    if (rel === '' || rel.split('/').some((part) => SYNC_EXCLUDE_DIRS.has(part))) {
      return null
    }
    // ホーム全体が収集ルートの場合、.local配下は別経路の同期対象
    if (root === '/home/user' && (rel === '.local' || rel.startsWith('.local/'))) {
      return null
    }
    return rel
  }
  const read = (rel: string) => () => {
    try {
      const st = py.FS.stat(`${root}/${rel}`)
      if (!py.FS.isFile(st.mode)) return null
      return new Uint8Array(py.FS.readFile(`${root}/${rel}`))
    } catch {
      return null
    }
  }
  const previous = py.FS.trackingDelegate
  py.FS.trackingDelegate = {
    ...previous,
    onWriteToFile: (path: string) => {
      const rel = relOf(path)
      if (rel != null) sync.write(rel, read(rel))
    },
    onDeletePath: (path: string) => {
      const rel = relOf(path)
      if (rel != null) sync.delete(rel)
    },
    onMovePath: (oldPath: string, newPath: string) => {
      const from = relOf(oldPath)
      const to = relOf(newPath)
      if (from != null && to != null) sync.rename(from, to, read(to))
      else if (from != null) sync.delete(from)
      else if (to != null) sync.write(to, read(to))
    }
  }
  return () => {
    py.FS.trackingDelegate = previous
  }
}

const BOOTSTRAP = `
import os, sys, traceback

def __browser_ide_main():
    mode = __browser_ide_mode
    argv = list(__browser_ide_argv)
    cwd = __browser_ide_cwd
    env = dict(__browser_ide_env)
    os.chdir(cwd)
    os.environ.update(env)
    sys.argv = argv
    if cwd not in sys.path:
        sys.path.insert(0, cwd)
    __site = '/home/user/.local/lib/python3.14/site-packages'
    if __site not in sys.path:
        sys.path.insert(1, __site)
    try:
        if mode == 'script':
            import runpy
            runpy.run_path(argv[0], run_name='__main__')
        elif mode == 'code':
            code = compile(__browser_ide_code, '<string>', 'exec')
            exec(code, {'__name__': '__main__', '__file__': '<string>'})
        elif mode == 'module':
            import runpy
            runpy.run_module(argv[0], run_name='__main__', alter_sys=True)
        elif mode == 'version':
            print('Python ' + sys.version.split()[0])
        return 0
    except SystemExit as e:
        if e.code is None:
            return 0
        if isinstance(e.code, int):
            return e.code
        print(e.code, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        traceback.print_exc()
        return 130
    except BaseException:
        traceback.print_exc()
        return 1

__browser_ide_main()
`

interface PythonJob {
  mode: 'script' | 'code' | 'module' | 'repl' | 'version' | 'pip' | 'notebook'
  argv: string[]
  code?: string
}

function parseArgs(args: string[]): PythonJob | { error: string } {
  if (args.length === 0) return { mode: 'repl', argv: [''] }
  const [first, ...rest] = args
  if (first === '--version' || first === '-V') return { mode: 'version', argv: [''] }
  if (first === '-c') {
    if (rest.length === 0) return { error: t('worker.python.needCode') }
    return { mode: 'code', argv: ['-c', ...rest.slice(1)], code: rest[0] }
  }
  if (first === '-m') {
    if (rest.length === 0) return { error: t('worker.python.needModule') }
    if (rest[0] === 'pip') return { mode: 'pip', argv: rest.slice(1) }
    return { mode: 'module', argv: [rest[0], ...rest.slice(1)] }
  }
  if (first.startsWith('-')) return { error: t('worker.python.unsupportedOption', { option: first }) }
  return { mode: 'script', argv: [first, ...rest] }
}

async function runRepl(py: Pyodide, sync: WriteSyncReporter): Promise<number> {
  // InteractiveConsoleをJS側ループで駆動する（Ctrl+C/Dの制御のため）
  py.runPython(`
import code as __code
__browser_ide_console = __code.InteractiveConsole({'__name__': '__main__'})
`)
  const console_ = py.globals.get('__browser_ide_console')
  const version = py.runPython('import sys; sys.version.split()[0]')
  emit('stdout', new TextEncoder().encode(`Python ${version} (Pyodide)\n`))
  let more = false
  for (;;) {
    emit('stdout', new TextEncoder().encode(more ? '... ' : '>>> '))
    let line: string | null
    try {
      line = stdinReader != null ? stdinReader.readLine() : null
    } catch (e) {
      if (e instanceof StdinInterrupted) {
        emit('stderr', new TextEncoder().encode('KeyboardInterrupt\n'))
        console_.resetbuffer()
        more = false
        continue
      }
      throw e
    }
    if (line == null) {
      emit('stdout', new TextEncoder().encode('\n'))
      return 0
    }
    try {
      more = Boolean(console_.push(line))
      // REPLの1行完了は確定点。書き込みを即時同期する
      sync.flushNow()
    } catch (e) {
      // InteractiveConsoleは通常例外を内部で表示する。exit()/割り込み等はここに来る
      const type = (e as { type?: string })?.type
      const message = e instanceof Error ? e.message : String(e)
      if (type === 'SystemExit' || message.includes('SystemExit')) return 0
      if (type === 'KeyboardInterrupt' || message.includes('KeyboardInterrupt')) {
        emit('stderr', new TextEncoder().encode('KeyboardInterrupt\n'))
      } else {
        emit('stderr', new TextEncoder().encode(message + '\n'))
      }
      console_.resetbuffer()
      more = false
    }
  }
}

// --- pip（micropip + 永続site-packages） ---

const PIP_PY = `
import csv, io, os, re, shutil, sys

SITE = '/home/user/.local/lib/python3.14/site-packages'

def __pip_norm(name):
    return re.sub(r'[-_.]+', '-', name).lower()

def __pip_dists():
    out = []
    if os.path.isdir(SITE):
        for name in sorted(os.listdir(SITE)):
            if not name.endswith('.dist-info'):
                continue
            meta = {}
            try:
                with open(os.path.join(SITE, name, 'METADATA'), encoding='utf-8', errors='replace') as f:
                    text = f.read()
            except OSError:
                continue
            for line in text.splitlines():
                if not line.strip():
                    break
                if ':' in line:
                    k, v = line.split(':', 1)
                    meta.setdefault(k.strip().lower(), []).append(v.strip())
            out.append((name, meta))
    return out

def __pip_purge(top_levels):
    for mod_name in list(sys.modules):
        top = mod_name.split('.')[0]
        mod = sys.modules.get(mod_name)
        path = getattr(mod, '__file__', None) or ''
        if top in top_levels or path.startswith(SITE + '/'):
            del sys.modules[mod_name]

def __pip_list():
    dists = __pip_dists()
    if not dists:
        return 0
    rows = [(m.get('name', ['?'])[0], m.get('version', ['?'])[0]) for _, m in dists]
    width = max(len('Package'), max(len(r[0]) for r in rows))
    print('Package'.ljust(width), 'Version')
    print('-' * width, '-------')
    for name, version in rows:
        print(name.ljust(width), version)
    return 0

def __pip_freeze():
    for _, meta in __pip_dists():
        print(f"{meta.get('name', ['?'])[0]}=={meta.get('version', ['?'])[0]}")
    return 0

def __pip_show(names):
    dists = __pip_dists()
    code = 0
    for name in names:
        found = [m for _, m in dists if __pip_norm(m.get('name', [''])[0]) == __pip_norm(name)]
        if not found:
            print(f'WARNING: Package(s) not found: {name}', file=sys.stderr)
            code = 1
            continue
        meta = found[0]
        requires = []
        for req in meta.get('requires-dist', []):
            m = re.match(r'[A-Za-z0-9_.-]+', req)
            if m:
                requires.append(m.group(0))
        print('Name:', meta.get('name', ['?'])[0])
        print('Version:', meta.get('version', ['?'])[0])
        print('Summary:', meta.get('summary', [''])[0])
        print('Location:', SITE)
        print('Requires:', ', '.join(requires))
        print('---')
    return code

def __pip_uninstall(names, default_site):
    code = 0
    for name in names:
        dists = __pip_dists()
        match = [(d, m) for d, m in dists if __pip_norm(m.get('name', [''])[0]) == __pip_norm(name)]
        if not match:
            print(f'WARNING: Skipping {name} as it is not installed.', file=sys.stderr)
            continue
        dist_dir, meta = match[0]
        version = meta.get('version', ['?'])[0]
        top_levels = set()
        try:
            with open(os.path.join(SITE, dist_dir, 'top_level.txt'), encoding='utf-8') as f:
                top_levels = {l.strip() for l in f if l.strip()}
        except OSError:
            pass
        record_path = os.path.join(SITE, dist_dir, 'RECORD')
        files = []
        try:
            with open(record_path, encoding='utf-8', newline='') as f:
                for row in csv.reader(f):
                    if row:
                        files.append(row[0])
        except OSError:
            files = [dist_dir + '/METADATA']
        for base in (SITE, default_site):
            if not base:
                continue
            for rel in files:
                path = os.path.normpath(os.path.join(base, rel))
                if not path.startswith(base + '/'):
                    continue
                try:
                    os.unlink(path)
                except OSError:
                    pass
            shutil.rmtree(os.path.join(base, dist_dir), ignore_errors=True)
            # 空になったディレクトリを掃除する
            for root, dirs, _files in os.walk(base, topdown=False):
                for d in dirs:
                    try:
                        os.rmdir(os.path.join(root, d))
                    except OSError:
                        pass
        __pip_purge(top_levels)
        print(f'Successfully uninstalled {meta.get("name", [name])[0]}-{version}')
    return code

def __pip_main():
    mode = __pip_mode
    args = list(__pip_args)
    if mode == 'list':
        return __pip_list()
    if mode == 'freeze':
        return __pip_freeze()
    if mode == 'show':
        return __pip_show(args)
    if mode == 'uninstall':
        return __pip_uninstall(args, __pip_default_site)
    return 2

__pip_main()
`

/** ディレクトリ配下の相対パス -> サイズ のスナップショット。 */
function snapshotSizes(py: Pyodide, dir: string): Map<string, number> {
  const out = new Map<string, number>()
  const walk = (d: string, prefix: string): void => {
    let names: string[]
    try {
      names = py.FS.readdir(d)
    } catch {
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..' || name === '__pycache__') continue
      const path = `${d}/${name}`
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const st = py.FS.stat(path)
      if (py.FS.isDir(st.mode)) walk(path, rel)
      else if (py.FS.isFile(st.mode)) out.set(rel, st.size)
    }
  }
  walk(dir, '')
  return out
}

function defaultSitePackages(py: Pyodide): string {
  return String(
    py.runPython("import sysconfig; sysconfig.get_path('purelib')")
  )
}

/** requirements.txt を読んでspec一覧にする（-r の入れ子対応）。 */
function readRequirements(
  py: Pyodide,
  cwd: string,
  file: string,
  seen: Set<string>
): string[] {
  const path = file.startsWith('/') ? file : `${cwd}/${file}`
  if (seen.has(path)) return []
  seen.add(path)
  let text: string
  try {
    text = new TextDecoder().decode(py.FS.readFile(path))
  } catch {
    throw new Error(t('worker.pip.requirementsOpenFailed', { file }))
  }
  const specs: string[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+#.*$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('-r ') || line.startsWith('--requirement ')) {
      const nested = line.replace(/^(-r|--requirement)\s+/, '')
      specs.push(...readRequirements(py, cwd, nested, seen))
    } else if (line.startsWith('-')) {
      throw new Error(t('worker.pip.requirementsUnsupported', { line }))
    } else {
      specs.push(line.replace(/\s+\\$/, ''))
    }
  }
  return specs
}

const pipHelp = (): string => t('worker.pip.help')

async function runPip(
  py: Pyodide,
  argv: string[],
  cwd: string
): Promise<{ code: number; sitePackages?: FileTree }> {
  const err = (text: string) =>
    emit('stderr', new TextEncoder().encode(text + '\n'))
  const out = (text: string) =>
    emit('stdout', new TextEncoder().encode(text + '\n'))
  const [sub, ...rest] = argv
  if (sub == null || sub === '--help' || sub === '-h' || sub === 'help') {
    out(pipHelp())
    return { code: 0 }
  }
  if (sub === '--version' || sub === '-V') {
    const version = py.runPython('import sys; sys.version.split()[0]')
    out(`pip (micropip) from ${SITE_PACKAGES_DIR} (python ${version})`)
    return { code: 0 }
  }

  if (sub === 'install') {
    const specs: string[] = []
    let deps = true
    let reinstall = false
    try {
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === '-r' || arg === '--requirement') {
          if (rest[i + 1] == null) throw new Error(t('worker.pip.needRequirementsFile'))
          specs.push(...readRequirements(py, cwd, rest[++i], new Set()))
        } else if (arg.startsWith('-r') && arg.length > 2) {
          specs.push(...readRequirements(py, cwd, arg.slice(2), new Set()))
        } else if (arg === '--no-deps') deps = false
        else if (arg === '-U' || arg === '--upgrade') reinstall = true
        else if (arg === '-q' || arg === '--quiet') continue
        else if (arg.startsWith('-')) throw new Error(t('worker.pip.unsupportedOption', { arg }))
        else specs.push(arg)
      }
    } catch (e) {
      err(`ERROR: ${e instanceof Error ? e.message : String(e)}`)
      return { code: 1 }
    }
    if (specs.length === 0) {
      err(t('worker.pip.needPackage'))
      return { code: 1 }
    }
    for (const spec of specs) out(`Collecting ${spec}`)
    await py.loadPackage('micropip', {
      messageCallback: (msg: string) => err(msg)
    })
    const defaultSite = defaultSitePackages(py)
    const before = snapshotSizes(py, defaultSite)
    try {
      py.globals.set('__pip_specs', py.toPy(specs))
      py.globals.set('__pip_deps', deps)
      py.globals.set('__pip_reinstall', reinstall)
      await withJsBridge(py, () =>
        py.runPythonAsync(
          'import micropip\nawait micropip.install(__pip_specs, deps=__pip_deps, reinstall=__pip_reinstall)'
        )
      )
    } catch (e) {
      // 失敗時は既定site-packagesへ増えた分を掃除する（永続側は未変更）
      const after = snapshotSizes(py, defaultSite)
      for (const rel of after.keys()) {
        if (!before.has(rel)) {
          try {
            py.FS.unlink(`${defaultSite}/${rel}`)
          } catch {
            // 無視
          }
        }
      }
      const message = e instanceof Error ? e.message : String(e)
      err(`ERROR: ${message}`)
      if (/pure Python|compatible wheel|No matching distribution/i.test(message)) {
        err(
          t('worker.pip.noWheel')
        )
      }
      return { code: 1 }
    }
    // 既定site-packagesへ増えた分を永続site-packagesへコピーする
    const after = snapshotSizes(py, defaultSite)
    const installed: string[] = []
    const replacedNames = new Set<string>()
    for (const [rel, size] of after) {
      if (before.get(rel) === size) continue
      const distInfo = rel.match(/^([^/]+)\.dist-info\/METADATA$/)
      if (distInfo != null) {
        const meta = new TextDecoder().decode(
          py.FS.readFile(`${defaultSite}/${rel}`)
        )
        const name = meta.match(/^Name:\s*(.+)$/m)?.[1]?.trim()
        const version = meta.match(/^Version:\s*(.+)$/m)?.[1]?.trim()
        if (name != null) {
          installed.push(version != null ? `${name}-${version}` : name)
          replacedNames.add(name.toLowerCase().replace(/[-_.]+/g, '-'))
        }
      }
    }
    // 同名の旧バージョンが永続側にあれば先に消す（アップグレード時の残骸防止）
    if (replacedNames.size > 0) {
      py.globals.set('__pip_mode', 'uninstall')
      py.globals.set('__pip_args', py.toPy([...replacedNames]))
      py.globals.set('__pip_default_site', '')
      // 旧版削除の表示は出さない
      py.setStdout({ write: () => 0 })
      try {
        py.runPython(PIP_PY)
      } finally {
        py.setStdout({
          isatty: stdoutIsTty,
          write: (buffer: Uint8Array) => {
            emit('stdout', buffer)
            return buffer.length
          }
        })
      }
    }
    for (const [rel, size] of after) {
      if (before.get(rel) === size) continue
      const dest = `${SITE_PACKAGES_DIR}/${rel}`
      py.FS.mkdirTree(dest.slice(0, dest.lastIndexOf('/')))
      py.FS.writeFile(dest, py.FS.readFile(`${defaultSite}/${rel}`))
    }
    // 旧バージョンをimport済みの場合に備えてキャッシュを捨てる
    py.runPython(
      `import sys\nfor _n in list(sys.modules):\n    _p = getattr(sys.modules[_n], '__file__', None) or ''\n    if _p.startswith(${JSON.stringify(SITE_PACKAGES_DIR + '/')}):\n        del sys.modules[_n]`
    )
    if (installed.length > 0) {
      out(`Successfully installed ${installed.join(' ')}`)
    } else {
      out('Requirement already satisfied')
    }
    return { code: 0, sitePackages: readSitePackages(py) }
  }

  if (sub === 'uninstall' || sub === 'list' || sub === 'freeze' || sub === 'show') {
    const names = rest.filter((arg) => arg !== '-y' && arg !== '--yes')
    if ((sub === 'uninstall' || sub === 'show') && names.length === 0) {
      err(t('worker.pip.needPackageName', { sub }))
      return { code: 1 }
    }
    py.globals.set('__pip_mode', sub)
    py.globals.set('__pip_args', py.toPy(names))
    py.globals.set('__pip_default_site', defaultSitePackages(py))
    const code = Number(py.runPython(PIP_PY))
    return sub === 'uninstall'
      ? { code, sitePackages: readSitePackages(py) }
      : { code }
  }

  err(t('worker.pip.unsupportedCommand', { sub }))
  return { code: 2 }
}


// --- Jupyterノートブックのセル実行 ---
// ターミナルのpython実行と同じWorker・同じPyodideを使う。
// 変数はノートブック専用グローバルに保持され、セル間で引き継がれる
// （スクリプト/REPLの変数とは独立）。カーネル再起動でリセットする。

/** ノートブック用グローバル（PyProxyのdict）。nullなら未起動/再起動直後。 */
let nbGlobals: Pyodide = null
/** ノートブック実行中にimportされたモジュール名（再起動で捨てる）。 */
const nbModules = new Set<string>()
let nbHelperReady = false

const NB_PY = `
import ast, base64, inspect, io, os, sys, traceback, warnings

# Aggバックエンドのplt.show()警告はノイズなので消す（図はセル後に回収する）
warnings.filterwarnings('ignore', message='.*non-interactive.*')
os.environ.setdefault('MPLBACKEND', 'Agg')

def __nb_bundle(obj):
    bundle = {}
    for mime, attr in (
        ('image/png', '_repr_png_'),
        ('image/jpeg', '_repr_jpeg_'),
        ('image/svg+xml', '_repr_svg_'),
        ('text/html', '_repr_html_'),
        ('text/markdown', '_repr_markdown_'),
    ):
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                value = fn()
            except Exception:
                value = None
            if value is not None:
                if isinstance(value, tuple):
                    value = value[0]
                if isinstance(value, bytes):
                    value = base64.b64encode(value).decode('ascii')
                bundle[mime] = value if isinstance(value, str) else str(value)
    try:
        bundle['text/plain'] = repr(obj)
    except Exception:
        bundle['text/plain'] = object.__repr__(obj)
    return bundle

def __nb_make_input(fn):
    def __nb_input(prompt=''):
        result = fn(str(prompt))
        if result is None:
            raise EOFError('EOF when reading a line')
        return result
    return __nb_input

def __nb_collect_figures(displays):
    plt = sys.modules.get('matplotlib.pyplot')
    if plt is None:
        return
    try:
        for num in list(plt.get_fignums()):
            fig = plt.figure(num)
            buf = io.BytesIO()
            fig.savefig(buf, format='png', bbox_inches='tight')
            displays.append({
                'image/png': base64.b64encode(buf.getvalue()).decode('ascii'),
                'text/plain': '<Figure>',
            })
        plt.close('all')
    except Exception:
        pass

async def __nb_exec(code, g, displays):
    try:
        # マジックは %matplotlib inline のみ受け付ける（図は自動回収するため不要）
        kept = []
        for line in code.splitlines():
            stripped = line.strip()
            if stripped.startswith('%matplotlib'):
                continue
            if stripped.startswith('%') or stripped.startswith('!'):
                raise NotImplementedError(
                    'unsupported magic/shell escape: ' + stripped.split()[0]
                )
            kept.append(line)
        code = '\\n'.join(kept)
        tree = ast.parse(code, '<cell>', 'exec')
        flags = ast.PyCF_ALLOW_TOP_LEVEL_AWAIT
        result = None
        last_expr = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            if not code.rstrip().endswith(';'):
                last_expr = tree.body.pop().value
            else:
                tree.body.pop()
        if tree.body:
            module = ast.Module(body=tree.body, type_ignores=[])
            compiled = compile(module, '<cell>', 'exec', flags=flags, dont_inherit=True)
            outcome = eval(compiled, g)
            if inspect.iscoroutine(outcome):
                await outcome
        if last_expr is not None:
            expression = ast.Expression(last_expr)
            compiled = compile(expression, '<cell>', 'eval', flags=flags, dont_inherit=True)
            value = eval(compiled, g)
            if inspect.iscoroutine(value):
                value = await value
            if value is not None:
                result = __nb_bundle(value)
        return [result, None]
    except BaseException as e:
        tb = traceback.format_exception(type(e), e, e.__traceback__)
        # ヘルパー自身のフレーム（__nb_exec内）は落としてセル起点にする
        lines = []
        for chunk in tb:
            for line in chunk.splitlines():
                if '__nb_exec' in line or 'NB_PY' in line:
                    continue
                lines.append(line)
        return [None, {
            'name': type(e).__name__,
            'message': str(e),
            'traceback': lines,
        }]
    finally:
        __nb_collect_figures(displays)
`

function ensureNbHelper(py: Pyodide): void {
  if (nbHelperReady) return
  py.runPython(NB_PY)
  nbHelperReady = true
}

function resetNotebookKernel(py: Pyodide): void {
  nbGlobals = null
  if (nbModules.size > 0) {
    py.globals.set('__nb_drop_modules', py.toPy([...nbModules]))
    py.runPython(
      'import sys\nfor _n in list(__nb_drop_modules):\n    sys.modules.pop(_n, None)'
    )
    nbModules.clear()
  }
}

async function runNotebook(
  py: Pyodide,
  req: ToolRequest,
  sync: WriteSyncReporter
): Promise<NotebookCellResult> {
  const notebook = req.notebook as NonNullable<ToolRequest['notebook']>
  ensureNbHelper(py)
  if (notebook.restart === true) resetNotebookKernel(py)
  if (nbGlobals == null) {
    nbGlobals = py.runPython("dict(__name__='__main__')")
  }
  // 作業ディレクトリとimportパスをノートブックの場所に合わせる
  py.globals.set('__nb_cwd', req.cwd)
  py.runPython(
    'import os, sys\n' +
      'os.chdir(__nb_cwd)\n' +
      'if __nb_cwd not in sys.path:\n    sys.path.insert(0, __nb_cwd)\n' +
      "os.environ.setdefault('HOME', '/home/user')"
  )
  const displays = py.toPy([] as unknown[])
  const bundleOf = py.globals.get('__nb_bundle')
  nbGlobals.set('display', (obj: unknown) => {
    displays.append(bundleOf(obj))
  })
  const inputSab = notebook.inputSab
  const makeInput = py.globals.get('__nb_make_input')
  nbGlobals.set(
    'input',
    makeInput((prompt: string) => {
      if (inputSab == null) return null
      sync.flushNow()
      post({ type: 'notebook-input', id: req.id, prompt })
      const text = waitNotebookInput(inputSab)
      if (text != null) {
        emit('stdout', new TextEncoder().encode(`${prompt}${text}\\n`))
      }
      return text
    })
  )
  if (notebook.code.trim() === '') {
    return { displays: [] }
  }
  // import文からPyodide公式パッケージ（numpy / matplotlib等）を
  // 自動で取得する（JupyterLiteと同じ方式。pip永続化とは別で、
  // Worker再生成後は再取得になるがSWキャッシュから読む）
  try {
    await py.loadPackagesFromImports(notebook.code, {
      messageCallback: (message: string) =>
        emit('stderr', new TextEncoder().encode(message + '\\n'))
    })
  } catch (e) {
    console.warn('[browser-ide] loadPackagesFromImports failed', e)
  }
  const modulesBefore = new Set<string>(
    py.runPython('import sys; list(sys.modules)').toJs() as string[]
  )
  py.globals.set('__nb_code', notebook.code)
  py.globals.set('__nb_globals', nbGlobals)
  py.globals.set('__nb_displays', displays)
  const outcome = await py.runPythonAsync(
    'await __nb_exec(__nb_code, __nb_globals, __nb_displays)'
  )
  const modulesAfter = py
    .runPython('import sys; list(sys.modules)')
    .toJs() as string[]
  for (const name of modulesAfter) {
    if (!modulesBefore.has(name)) nbModules.add(name)
  }
  const [result, error] = outcome.toJs({
    dict_converter: Object.fromEntries
  }) as [
    NotebookMimeBundle | null,
    NotebookCellResult['error'] | null
  ]
  const displayList = displays.toJs({
    dict_converter: Object.fromEntries
  }) as NotebookMimeBundle[]
  return {
    result: result ?? undefined,
    displays: displayList,
    error: error ?? undefined
  }
}

self.onmessage = serialMessageHandler<ToolRequest>(async (event) => {
  const req = event.data
  if (req.type !== 'run') return
  setLocaleOverride(req.locale ?? null)
  const { id } = req
  currentId = id
  try {
    const job =
      req.notebook != null
        ? ({ mode: 'notebook', argv: [] } as PythonJob)
        : parseArgs(req.args)
    if ('error' in job) {
      emit('stderr', new TextEncoder().encode(job.error + '\n'))
      post({ type: 'done', id, code: 2, files: {} })
      return
    }
    const py = await loadPyodideOnce(id)
    stdinReader =
      req.stdinSab != null
        ? new StdinReader(req.stdinSab)
        : req.stdinBytes != null
          ? new BufferedStdin(req.stdinBytes)
          : null

    stdoutIsTty = req.stdinIsTty
    py.setStdout({
      isatty: req.stdinIsTty,
      write: (buffer: Uint8Array) => {
        emit('stdout', buffer)
        return buffer.length
      }
    })
    py.setStderr({
      isatty: req.stdinIsTty,
      write: (buffer: Uint8Array) => {
        emit('stderr', buffer)
        return buffer.length
      }
    })
    py.setStdin({
      isatty: req.stdinIsTty,
      read: (buffer: Uint8Array) => {
        if (stdinReader == null) return 0
        // 入力待ちでブロックする前に未送信の変更を同期する
        activeSync?.flushNow()
        const data = stdinReader.read(buffer.length)
        buffer.set(data)
        return data.length
      }
    })
    if (req.interruptSab != null) {
      py.setInterruptBuffer(new Int32Array(req.interruptSab))
    }

    // subprocess差し替え（ホスト委譲）。currentIdは実行ごとに変わるため
    // ホストオブジェクトは都度作り、shimも毎回入れ直す
    py.globals.set(
      '__browser_ide_subprocess_host',
      makeSubprocessHost({
        post: (message: NodeHostMessage) =>
          post(message as unknown as ToolResponse),
        runId: () => currentId,
        flushSync: () => activeSync?.flushNow()
      })
    )
    py.runPython(SUBPROCESS_PY)

    const filesRoot = req.filesRoot ?? req.cwd
    syncIn(py, filesRoot, req.files)
    syncSitePackagesIn(py, req.sitePackages)
    // 投入が終わってから書き込み時同期を開始する（投入分を送り返さない）
    const sync = new WriteSyncReporter((changes, transfer) =>
      post({ type: 'fsync', id, changes }, transfer)
    )
    const uninstallWriteSync = installWriteSync(py, filesRoot, sync)
    activeSync = sync
    let code = 0
    let sitePackages: FileTree | undefined
    let notebookResult: NotebookCellResult | undefined
    try {
      if (job.mode === 'notebook') {
        notebookResult = await runNotebook(py, req, sync)
        code = notebookResult.error != null ? 1 : 0
      } else if (job.mode === 'repl') {
        code = await runRepl(py, sync)
      } else if (job.mode === 'pip') {
        const result = await runPip(py, job.argv, req.cwd)
        code = result.code
        sitePackages = result.sitePackages
      } else {
        py.globals.set('__browser_ide_mode', job.mode)
        py.globals.set('__browser_ide_argv', py.toPy(job.argv))
        py.globals.set('__browser_ide_cwd', req.cwd)
        py.globals.set('__browser_ide_env', py.toPy(req.env))
        py.globals.set('__browser_ide_code', job.code ?? '')
        code = Number(await py.runPythonAsync(BOOTSTRAP))
      }
    } finally {
      // 標準出力の残りを流す
      try {
        py.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()')
      } catch {
        // 無視
      }
      sync.flushNow()
      uninstallWriteSync()
      activeSync = null
    }
    const files = syncOut(py, filesRoot)
    post(
      { type: 'done', id, code, files, sitePackages, notebook: notebookResult },
      [
        ...Object.values(files),
        ...Object.values(sitePackages ?? {})
      ].map((data) => data.buffer as ArrayBuffer)
    )
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  } finally {
    stdinReader = null
  }
})
