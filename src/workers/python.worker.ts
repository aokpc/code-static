// Python（Pyodide）をCDNから遅延ロードして実行するWorker。
// スクリプト / -c / -m / REPL に対応。stdinはSABチャネルで対話入力（input()）。
// cwd配下は実行前にPyodide FSへ投入し、実行後に変更分を返す。
import { StdinInterrupted, StdinReader } from '../stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from '../tool-protocol'

const PYODIDE_VERSION = '314.0.8'
const PYODIDE_CDN = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`

/* eslint-disable @typescript-eslint/no-explicit-any */
type Pyodide = any

let pyodide: Pyodide = null
let loading: Promise<Pyodide> | null = null
let currentId = 0
let stdinReader: StdinReader | null = null

function post(message: ToolResponse, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

function emit(kind: 'stdout' | 'stderr', data: Uint8Array): void {
  if (data.length === 0) return
  const copy = new Uint8Array(data)
  post({ type: kind, id: currentId, data: copy }, [copy.buffer])
}

async function loadPyodideOnce(id: number): Promise<Pyodide> {
  if (pyodide != null) return pyodide
  if (loading == null) {
    post({ type: 'progress', id, message: 'Python（Pyodide）をロード中…（初回のみ）' })
    const started = performance.now()
    loading = (async () => {
      const mod = (await import(/* @vite-ignore */ `${PYODIDE_CDN}pyodide.mjs`)) as {
        loadPyodide: (options: Record<string, unknown>) => Promise<Pyodide>
      }
      const py = await mod.loadPyodide({ indexURL: PYODIDE_CDN })
      console.info(`[browser-ide] pyodide load=${Math.round(performance.now() - started)}ms`)
      pyodide = py
      return py
    })()
  }
  return loading
}

/** cwd配下のファイルをPyodide FSの同じ絶対パスへ投入する。 */
function syncIn(py: Pyodide, cwd: string, files: FileTree): void {
  py.FS.mkdirTree(cwd)
  for (const [rel, data] of Object.entries(files)) {
    const path = `${cwd}/${rel}`
    const dir = path.slice(0, path.lastIndexOf('/'))
    if (dir !== '') py.FS.mkdirTree(dir)
    py.FS.writeFile(path, data)
  }
}

/** Pyodide FSのcwd配下を読み戻す（__pycache__は除く）。 */
function syncOut(py: Pyodide, cwd: string): FileTree {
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
      const path = `${dir}/${name}`
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const st = py.FS.stat(path)
      if (py.FS.isDir(st.mode)) walk(path, rel)
      else if (py.FS.isFile(st.mode)) out[rel] = new Uint8Array(py.FS.readFile(path))
    }
  }
  walk(cwd, '')
  return out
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
  mode: 'script' | 'code' | 'module' | 'repl' | 'version' | 'pip'
  argv: string[]
  code?: string
}

function parseArgs(args: string[]): PythonJob | { error: string } {
  if (args.length === 0) return { mode: 'repl', argv: [''] }
  const [first, ...rest] = args
  if (first === '--version' || first === '-V') return { mode: 'version', argv: [''] }
  if (first === '-c') {
    if (rest.length === 0) return { error: 'python: -c にはコードが必要です' }
    return { mode: 'code', argv: ['-c', ...rest.slice(1)], code: rest[0] }
  }
  if (first === '-m') {
    if (rest.length === 0) return { error: 'python: -m にはモジュール名が必要です' }
    if (rest[0] === 'pip') return { mode: 'pip', argv: rest.slice(1) }
    return { mode: 'module', argv: [rest[0], ...rest.slice(1)] }
  }
  if (first.startsWith('-')) return { error: `python: 未対応のオプション ${first}` }
  return { mode: 'script', argv: [first, ...rest] }
}

async function runRepl(py: Pyodide): Promise<number> {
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

self.onmessage = async (event: MessageEvent<ToolRequest>) => {
  const req = event.data
  if (req.type !== 'run') return
  const { id } = req
  currentId = id
  try {
    const job = parseArgs(req.args)
    if ('error' in job) {
      emit('stderr', new TextEncoder().encode(job.error + '\n'))
      post({ type: 'done', id, code: 2, files: {} })
      return
    }
    const py = await loadPyodideOnce(id)
    stdinReader = req.stdinSab != null ? new StdinReader(req.stdinSab) : null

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
        const data = stdinReader.read(buffer.length)
        buffer.set(data)
        return data.length
      }
    })
    if (req.interruptSab != null) {
      py.setInterruptBuffer(new Int32Array(req.interruptSab))
    }

    syncIn(py, req.cwd, req.files)
    let code = 0
    try {
      if (job.mode === 'repl') {
        code = await runRepl(py)
      } else if (job.mode === 'pip') {
        if (job.argv[0] !== 'install' || job.argv.length < 2) {
          emit(
            'stderr',
            new TextEncoder().encode('python -m pip: install <package>... のみ対応\n')
          )
          code = 2
        } else {
          await py.loadPackage('micropip', {
            messageCallback: (msg: string) =>
              emit('stderr', new TextEncoder().encode(msg + '\n'))
          })
          const micropip = py.pyimport('micropip')
          await micropip.install(job.argv.slice(1))
          emit(
            'stdout',
            new TextEncoder().encode(`インストール完了: ${job.argv.slice(1).join(', ')}\n`)
          )
        }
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
    }
    const files = syncOut(py, req.cwd)
    post(
      { type: 'done', id, code, files },
      Object.values(files).map((data) => data.buffer as ArrayBuffer)
    )
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  } finally {
    stdinReader = null
  }
}
