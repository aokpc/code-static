// Python (Pyodide) Worker（移行第3段階）。
//
// async-vfs-runtime の python.worker.js を土台に、staticode 既存
// Python 経路の機能（スクリプト / -c / -m / --version / REPL /
// pip(micropip) / Jupyter セル、JS ブリッジ無効化、Pyodide 資産の
// SHA-256 照合）を共有 FS 上で動く形へ移したもの。
//
// - FS: カスタム Emscripten FS（runtimes/python.js）で /home・/tmp・/mnt を
//   デーモン所有の共有 FS（OPFS 実体）へ直接マウントする。収集・
//   書き戻し・site-packages 全体同期は無い。pip の配置先
//   /home/user/.local/lib/python3.14/site-packages も共有 FS 上の
//   同じパスで、legacy 経路と同一実体を共有する（移行方針は
//   docs/async-vfs-migration.md 第3段階節）。
// - warm pool: prewarm で Pyodide を事前ロードし、init を複数回
//   受け付ける。実行ごとに FS セッション（SAB/ポート）は差し替え、
//   グローバル・追加 import モジュール・environ・sys.path は
//   リセットする（session 分離）。ヒープ量を exit で報告し、
//   ProcessManager がリサイクル要否を判断する。C 拡張（.so）を
//   import した実行は再利用不可として報告する（単相初期化の拡張は
//   リセット後の再 import ができないため。display/python-reuse.js）。
// - Jupyter: session-init / session-exec でカーネル相当の常駐
//   セッションを保持する（変数はセル間で保持、restart でリセット）。
//   ProcessManager の pool には入れず、tools.ts が専用 Worker として
//   管理する（manager の spawn は 1 init = 1 プロセスのため）。
// - threading シム（display/python-shim/ の threading 系）は
//   表示チャネルの有無によらず常時設置する。JSPI 前提で、JSPI 無し
//   環境ではブロッキング操作・Thread.start が RuntimeError になる。
// - 表示シム（cv2_imshow。実 cv2 と競合しない別モジュール、
//   opencv_imshow は互換エイリアス）は表示チャネル付き実行でのみ
//   有効化する。設置先は /avfs-shims（threading と同居）。ブリッジ
//   （builtins.__avfs_display_bridge__）は表示実行の間だけ差し込み
//   終了時に外すため、表示なし実行でシムを import しても
//   DisplayUnavailable になる（warm 再利用でも漏れない）。
//   tkinter は本家 Tcl/Tk 固定、PySide6 は本家のみ（既定 disabled、
//   設定で native 有効化）。自前シムは撤去済み。
// - subprocess は ProcessManager の exec / posix_spawn 委譲
//   （SpawnClient）で実プロセスを起動するシムを常時設置する
//   （workers/python-subprocess.js。legacy ホスト委譲の再実装で、
//   run / Popen / capture_output / shell=True 等が使える。
//   Jupyter セッションも session-init の spawnSab で同じ経路）。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import { syncCall } from '../vfs/protocol.js'
import { StdinReader } from '../vfs/protocol.js'
import { mountPyodideFs, probePyodideFs } from '../runtimes/python.js'
import {
  fetchBytesCapped, importVerifiedModule, verifySha256
} from '../../core/integrity.ts'
import {
  installX11Bridge, uninstallX11Bridge
} from '../display/x11-bridge.js'
import {
  addedDynamicLibraries,
  extensionModuleNames,
  pythonWorkerReusable
} from '../display/python-reuse.js'
import { resolvePySide6Mode } from '../display/pyside6-mode.js'
import { pySide6ImportGatePy } from '../display/pyside6-import-gate.js'
import {
  installQtDisplay,
  uninstallQtDisplay
} from '../display/qt-display-bridge.js'
import { setLocaleOverride, t } from '../../i18n/index.ts'
import { waitNotebookInput } from '../../shell/stdin-channel.ts'
import { DisplayBridge } from '../display/python-shim/bridge.js'
import { SpawnClient } from '../process/spawn.js'
import { NetClient, netError } from '../net/sockets.js'
import { SUBPROCESS_PY, makeSubprocessHost } from './python-subprocess.js'


// Python シム実体は同梱 zip から実 FS の管理ディレクトリへ展開され
// （core/avfs-files.ts）、ここでは共有 FS から読んで MEMFS の
// /avfs-shims へ設置する。展開前・欠落時は例外になり、各設置
// 関数の警告フォールバックに落ちる。
const SHIM_DIR = '/home/user/.local/avfs-files/python-shim'
function readShimFile(name) {
  const fsSync = currentGuest?.fsSync
  if (fsSync == null) throw new Error('no active FS session')
  return new TextDecoder().decode(fsSync.readFile(`${SHIM_DIR}/${name}`))
}
function installShimFiles(names) {
  for (const name of names) {
    const dir = name.includes('/')
      ? `/avfs-shims/${name.slice(0, name.lastIndexOf('/'))}`
      : '/avfs-shims'
    pyodide.FS.mkdirTree(dir)
    pyodide.FS.writeFile(`/avfs-shims/${name}`, readShimFile(name))
  }
}

const SITE_PACKAGES_DIR = '/home/user/.local/lib/python3.14/site-packages'

let pyodide = null
let loading = null
let baselineModules = null
let baselineDynamicLibraries = null
let baselinePath = null
let baselineEnviron = null
let mounted = false
let currentGuest = null
let threadingShimsInstalled = false
let threadGeneration = 0

// Python 側 `import js` が見るオブジェクト。legacy 経路と同じく
// 空オブジェクトへ差し替え、pip（micropip）実行中だけ一時復元する。
const jsGlobals = Object.create(null)

// マウントは1回だけ。背後の fsSync は実行ごとに差し替える委譲プロキシ。
const delegatingFsSync = new Proxy({}, {
  get(_target, prop) {
    const client = currentGuest?.fsSync
    if (client == null) throw new Error('EIO: no active FS session')
    const value = client[prop]
    return typeof value === 'function' ? value.bind(client) : value
  },
  set(_target, prop, value) {
    if (currentGuest != null) currentGuest.fsSync[prop] = value
    return true
  }
})

function heapBytes() {
  return pyodide?._module?.wasmMemory?.buffer?.byteLength ??
    pyodide?._module?.memory?.buffer?.byteLength ?? 0
}

// dlopen 済み動的ライブラリ名（Emscripten LDSO）。C 拡張 import
// 済み Worker を warm pool へ戻さない判定に使う（python-reuse.js）。
// 内部 API のため、取れない環境では空を返し sys.modules 側の
// 拡張モジュール検出に委ねる。
function dynamicLibraryNames() {
  try {
    return Object.keys(pyodide?._module?.LDSO?.loadedLibsByName ?? {})
  } catch {
    return []
  }
}

function disableJsBridge(py) {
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

async function withJsBridge(py, fn) {
  Object.assign(jsGlobals, {
    fetch: globalThis.fetch.bind(globalThis),
    Object,
    AbortController,
    AbortSignal,
    Request,
    XMLHttpRequest: globalThis.XMLHttpRequest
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

async function ensurePyodide(options = {}) {
  if (pyodide != null) return pyodide
  if (loading == null) {
    currentGuest?.emitProgress?.(t('worker.python.loading'))
    const started = performance.now()
    loading = (async () => {
      const url = options.pyodideUrl ??
        'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs'
      const mod = options.pyodideSha256 != null
        ? await importVerifiedModule(url, options.pyodideSha256, {
            label: 'pyodide.mjs'
          })
        : await import(/* @vite-ignore */ url)
      const py = await mod.loadPyodide({
        ...(options.pyodideIndexURL != null
          ? { indexURL: options.pyodideIndexURL } : {}),
        jsglobals: jsGlobals
      })
      disableJsBridge(py)
      console.info(
        `[code-static] pyodide(avfs) load=${Math.round(performance.now() - started)}ms`)
      pyodide = py
      baselineModules = new Set(
        py.runPython('import sys; list(sys.modules)').toJs())
      baselineDynamicLibraries = new Set(dynamicLibraryNames())
      baselinePath = py.runPython('import sys; list(sys.path)').toJs()
      baselineEnviron = py.runPython(
        'import os; dict(os.environ)').toJs({ dict_converter: Object.fromEntries })
      return py
    })().catch((e) => {
      loading = null
      throw e
    })
  }
  return loading
}

// マウントは FS セッションがある初回実行で行う（prewarm 時は無い）。
function ensureMounted() {
  if (mounted || pyodide == null) return
  const probe = probePyodideFs(pyodide)
  if (!probe.canRegister) {
    throw new Error(
      `custom FS registration unavailable (${probe.reason ?? 'unknown'})`)
  }
  mountPyodideFs(pyodide, delegatingFsSync, [
    { path: '/home' }, { path: '/tmp' }, { path: '/mnt' }
  ])
  mounted = true
}

/** warm 再利用時の状態分離: 追加モジュール・environ・sys.path を戻す。 */
function resetInterpreter() {
  if (pyodide == null || baselineModules == null) return
  const added = pyodide.runPython('import sys; list(sys.modules)').toJs()
    .filter((name) => !baselineModules.has(name))
  pyodide.globals.set('__avfs_reset', pyodide.toPy({
    added,
    path: baselinePath,
    environ: baselineEnviron
  }))
  pyodide.runPython(
    'import os, sys\n' +
    'for _name in __avfs_reset["added"]:\n' +
    '    sys.modules.pop(_name, None)\n' +
    'sys.path[:] = list(__avfs_reset["path"])\n' +
    'os.environ.clear()\n' +
    'os.environ.update(__avfs_reset["environ"])\n' +
    'del __avfs_reset')
}

// tty/raw モード: stream.tty.ops に実状態を返す ops を差し込む
// （移管元 python.worker.js と同じ。termios / TIOCGWINSZ が実値になる）。
function defaultTermiosState() {
  const cc = new Array(32).fill(0)
  cc[0] = 3   // VINTR ^C
  cc[1] = 28  // VQUIT
  cc[2] = 127 // VERASE
  cc[3] = 21  // VKILL
  cc[4] = 4   // VEOF ^D
  cc[5] = 0   // VTIME
  cc[6] = 1   // VMIN
  cc[8] = 17  // VSTART ^Q
  cc[9] = 19  // VSTOP ^S
  cc[10] = 26 // VSUSP ^Z
  cc[12] = 18 // VREPRINT
  cc[13] = 15 // VDISCARD
  cc[14] = 23 // VWERASE
  cc[15] = 22 // VLNEXT
  return {
    c_iflag: 0x100 | 0x400, c_oflag: 0x1 | 0x2,
    c_cflag: 0x30 | 0x80 | 0x400,
    c_lflag: 0x1 | 0x2 | 0x8 | 0x10 | 0x20 | 0x8000,
    c_cc: cc
  }
}

function installTtyOps(guest) {
  guest.termiosState = defaultTermiosState()
  const FS = pyodide._module.FS
  const fdTty = [guest.stdinIsTty, guest.stdoutIsTty, guest.stderrIsTty]
  for (const fd of [0, 1, 2]) {
    if (!fdTty[fd]) continue
    const stream = FS.getStream?.(fd)
    if (stream?.tty?.ops == null) continue
    stream.tty.ops.ioctl_tcgets = () => ({
      ...guest.termiosState, c_cc: [...guest.termiosState.c_cc]
    })
    stream.tty.ops.ioctl_tcsets = (tty, optional, data) => {
      guest.termiosState = { ...data, c_cc: [...data.c_cc] }
      self.postMessage({
        type: 'termios',
        canonical: (data.c_lflag & 0x2) !== 0,
        echo: (data.c_lflag & 0x8) !== 0,
        isig: (data.c_lflag & 0x1) !== 0,
        lflag: data.c_lflag, iflag: data.c_iflag, oflag: data.c_oflag
      })
      return 0
    }
    stream.tty.ops.ioctl_tiocgwinsz = () => [
      guest.terminalSize?.rows ?? 24, guest.terminalSize?.cols ?? 80
    ]
  }
}

// threading シム設置（表示チャネル不要・常時）。シム本体は MEMFS の
// /avfs-shims に置き sys.path 先頭へ足す（/tmp は共有 FS のため使わない）。
function installThreadingShims() {
  if (threadingShimsInstalled || pyodide == null) return true
  try {
    installShimFiles([
      '_avfs_threading.py', '_avfs_unimplemented.py', 'threading.py',
      '_thread.py', 'queue.py'
    ])
  } catch (e) {
    currentGuest?.emitStderr(new TextEncoder().encode(
      `warning: threading shim unavailable (${e}); ` +
      'falling back to stock threading\n'))
    return false
  }
  threadingShimsInstalled = true
  return true
}

function makeThreadBridge() {
  return {
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    deferred: () => {
      let resolve
      const promise = new Promise((r) => { resolve = r })
      return { promise, resolve }
    },
    start: (fn) => {
      const promise = fn.callWithOptions({ promising: true })
      promise.catch(() => {})
      return promise
    }
  }
}

/**
 * 自前実装シム（cv2_imshow / threading）の import 警告と、
 * 実 OpenCV（cv2）への案内。
 * ユーザーコードからの直接 import 時に print（標準エラー）で警告し、
 * モジュールごとに実行内初回のみ出す。シム内部・標準ライブラリ・
 * site-packages 経由の import では出さない（threading を Worker が
 * 常時先行 import することによる毎回警告を避けるため、シム本体では
 * なく builtins.__import__ のラッパで検出する）。
 * 表示系シムは実 cv2 と競合しないよう cv2_imshow として分離した:
 * - import cv2_imshow: 表示専用シムである旨と、実 cv2 導入済みなら
 *   cv2 の highgui 系関数を自動で書き換えた旨を案内。未導入なら
 *   画像処理は `pip install opencv-python` して import cv2 を使う旨
 * - import cv2 成功: 実 OpenCV である旨と、表示には cv2_imshow を
 *   import して cv2.imshow / waitKey 等を書き換える旨を案内
 *   （既に書き換え済みならその旨）
 * - import cv2 失敗（未導入）: pip install と、表示だけなら
 *   cv2_imshow が使える旨を案内してから例外を再送出
 * 警告文は未実装API警告（_avfs_unimplemented.py）と同形式の英語固定
 * （シム側 print と同じく i18n カタログ対象外）。
 */
function installShimImportWarning(threadingShim) {
  const targets = threadingShim
    ? "('cv2', 'cv2_imshow', 'opencv_imshow', 'threading', 'serial')"
    : "('cv2', 'cv2_imshow', 'opencv_imshow', 'serial')"
  pyodide.runPython(`
import builtins as _b
import sys as _sys
_orig_import = getattr(_b, '__avfs_orig_import__', None)
if _orig_import is None:
    _orig_import = _b.__import__
    _b.__avfs_orig_import__ = _orig_import
def _make_warn_import(_orig_import, _sys, _targets):
    _warned = set()
    def _is_user_caller():
        _filename = _sys._getframe(2).f_code.co_filename
        if _filename.startswith('<'):
            # <exec> 等は Worker 内部の runPython。ユーザー入口は
            # -c=<string> / Jupyter=<cell> / REPL=<console> のみ
            return _filename in (
                '<string>', '<cell>', '<stdin>', '<console>')
        if not _filename.startswith('/'):
            return True
        if 'site-packages' in _filename or '/.local/lib/' in _filename:
            return False
        return _filename.startswith(
            ('/home/', '/mnt/', '/tmp/', '/workspace/'))
    def _warn_import(name, globals=None, locals=None, fromlist=(), level=0):
        _top = name.split('.')[0] if level == 0 else None
        _target = (
            _top in _targets and _top not in _warned and _is_user_caller())
        try:
            _result = _orig_import(name, globals, locals, fromlist, level)
        except ModuleNotFoundError:
            if _target and _top == 'cv2':
                _warned.add(_top)
                print(
                    "warning: 'cv2' (real OpenCV) is not installed; "
                    "run 'pip install opencv-python' for image "
                    'processing, or use cv2_imshow for display only; '
                    'after installing, import cv2_imshow to patch '
                    'cv2.imshow/waitKey for display',
                    file=_sys.stderr)
            raise
        if _target:
            _warned.add(_top)
            if _top == 'cv2':
                _cv2 = _sys.modules.get('cv2')
                if getattr(_cv2, '__avfs_highgui_patched__', False):
                    print(
                        "warning: 'cv2' is real OpenCV; its "
                        'imshow/waitKey and other highgui functions '
                        'have been patched by cv2_imshow for display',
                        file=_sys.stderr)
                else:
                    print(
                        "warning: 'cv2' is real OpenCV; its "
                        'imshow/waitKey are not usable as-is, '
                        'import cv2_imshow to patch them for display',
                        file=_sys.stderr)
            elif _top in ('cv2_imshow', 'opencv_imshow'):
                _cv2 = _sys.modules.get('cv2')
                if getattr(_cv2, '__avfs_highgui_patched__', False):
                    print(
                        f"warning: '{_top}' is a code-static shim "
                        'implementation for display only '
                        '(imshow/waitKey); cv2 highgui functions '
                        'have been patched automatically',
                        file=_sys.stderr)
                else:
                    print(
                        f"warning: '{_top}' is a code-static shim "
                        'implementation for display only '
                        '(imshow/waitKey); real OpenCV was not '
                        'patched, for image processing run '
                        "'pip install opencv-python' and use import cv2",
                        file=_sys.stderr)
            else:
                print(
                    f"warning: '{_top}' is a code-static shim "
                    'implementation, not the real module',
                    file=_sys.stderr)
        return _result
    return _warn_import
_b.__import__ = _make_warn_import(_orig_import, _sys, frozenset(${targets}))
del _b, _sys, _orig_import, _make_warn_import
`)
}

/**
 * 実行ごとに threading シムを新鮮な状態で差し込む（移管元と同じ手順）。
 * baseline モジュールが掴んだ本物 threading 参照もシムへ差し替える。
 */
function activateThreadingShim(guest) {
  guest.threadingShim = installThreadingShims()
  // pygame ラッパは表示チャネルの有無によらず設置する。無い実行で
  // 実 pygame-ce の init() を呼ぶと SDL 初期化が fatal error になり
  // Worker ごと落ちるため（ラッパ側で失敗として数える）
  installPygameShim()
  installShimImportWarning(guest.threadingShim)
  if (!guest.threadingShim) return
  threadGeneration++
  pyodide.globals.set('__avfs_thread_bridge__', makeThreadBridge())
  pyodide.globals.set('__avfs_thread_generation__', threadGeneration)
  pyodide.runPython(
    'import builtins, sys\n' +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')\n" +
    'builtins.__avfs_thread_bridge__ = __avfs_thread_bridge__\n' +
    'builtins.__avfs_thread_generation__ = __avfs_thread_generation__\n' +
    'del __avfs_thread_bridge__, __avfs_thread_generation__\n' +
    '_real_threading = sys.modules.get("threading")\n' +
    "for _name in ('threading', '_thread', '_avfs_threading', 'queue'):\n" +
    '    sys.modules.pop(_name, None)\n' +
    'import threading as _avfs_threading_module\n' +
    '_unimpl = sys.modules.get("_avfs_unimplemented")\n' +
    'if _unimpl is not None:\n' +
    '    _unimpl._warned.clear()\n' +
    'del _unimpl\n' +
    'for _mod in list(sys.modules.values()):\n' +
    '    if _mod is not None and getattr(_mod, "threading", None) ' +
    'is _real_threading:\n' +
    '        _mod.threading = _avfs_threading_module\n' +
    'del _real_threading, _mod\n' +
    'import importlib.util as _ilu\n' +
    "_spec = _ilu.spec_from_file_location(\n" +
    "    '_thread', '/avfs-shims/_thread.py')\n" +
    '_low = _ilu.module_from_spec(_spec)\n' +
    "sys.modules['_thread'] = _low\n" +
    '_spec.loader.exec_module(_low)\n' +
    'del _ilu, _spec, _low\n' +
    'builtins.__avfs_threading_module__ = _avfs_threading_module\n' +
    'del _avfs_threading_module, _name')
}

// Pyodide 標準 socket は Emscripten ソケット依存で実通信できないため、
// 表示チャネルの有無によらず常時設置し、実行ごとに
// sys.modules['socket'] を差し替える（threading シムと同方式。
// 本物は Pyodide 起動時点で baseline に入っている）。
// ブリッジは guest.netClient（init の netSab/netSlots から組み立て。
// guest.js 経由でないこの Worker ではここで作る）を handle 表で
// Python へ公開する。ブロッキング・timeout・協調スレッドとの併用は
// シム側のポーリングが担うため、ブリッジは nohang 系だけを出す。
// null は Pyodide で jsnull になるため、無い場合は undefined を返す
// （Python 側では None になる）。
function makeNetBridge(netClient) {
  const handles = new Map()
  let nextId = 1
  const waitHeader = new Int32Array(new SharedArrayBuffer(4))
  const get = (id) => {
    const sock = handles.get(id)
    if (sock == null) throw netError('EBADF', `bad socket handle: ${id}`)
    return sock
  }
  const register = (sock) => {
    const id = nextId++
    handles.set(id, sock)
    return id
  }
  return {
    create(kind) {
      if (netClient == null) {
        throw netError('ENOSYS',
          'net channel not provided (ProcessManager spec.net)')
      }
      return register(
        kind === 'udp' ? netClient.udpSocket() : netClient.tcpSocket())
    },
    close(id) {
      const sock = handles.get(id)
      if (sock != null) {
        handles.delete(id)
        sock.close()
      }
    },
    // 実行終了時に開いたままのソケットを全て閉じる（warm pool 再利用で
    // スロット・listen ポートを次 run へ漏らさない）
    closeAll() {
      for (const sock of handles.values()) {
        try { sock.close() } catch { /* 無視 */ }
      }
      handles.clear()
    },
    tcpListen(id, port, address, backlog) {
      const sock = get(id)
      sock.listen(port, { address, backlog })
      return sock.localPort
    },
    tcpConnect(id, port, address) {
      const sock = get(id)
      sock.connect(port, address)
      return sock.localPort
    },
    // nohang accept。接続が無ければ undefined（Python 側でポーリング）
    accept(id) {
      const conn = get(id).accept({ nohang: true })
      return conn == null ? undefined : register(conn)
    },
    readAvailable(id, length) {
      return get(id).readAvailable(length)
    },
    eof(id) {
      return get(id).eof
    },
    available(id) {
      return get(id).available
    },
    writeAvailable(id, data) {
      return get(id).writeAvailable(data)
    },
    shutdownWrite(id) {
      get(id).shutdownWrite()
    },
    shutdownRead(id) {
      get(id).shutdownRead()
    },
    udpBind(id, port, address) {
      const sock = get(id)
      sock.bind(port, address)
      return sock.localPort
    },
    // 送信リング満杯は EAGAIN（Python 側ポーリングでブロック/timeout 化）
    udpSend(id, data, port, address) {
      return get(id).send(data, port, address, { overflow: 'error' })
    },
    udpRecvAvailable(id, length) {
      const datagram = get(id).recvAvailable(length)
      return datagram == null ? undefined : datagram
    },
    localPort(id) {
      return get(id).localPort ?? undefined
    },
    remotePort(id) {
      return get(id).remotePort ?? undefined
    },
    // 単独スレッド時のポーリング待機（ホストポンプ・相手プロセスは進む）
    waitMs(ms) {
      Atomics.wait(waitHeader, 0, 0, Math.max(0, ms | 0))
    }
  }
}


let socketShimInstalled = false
function installSocketShim() {
  if (socketShimInstalled || pyodide == null) return true
  try {
    installShimFiles(['socket.py', 'select.py'])
  } catch (e) {
    currentGuest?.emitStderr(new TextEncoder().encode(
      `warning: socket shim unavailable (${e}); ` +
      'falling back to stock socket\n'))
    return false
  }
  socketShimInstalled = true
  return true
}

/**
 * socket シムを新鮮な状態で差し込む（表示チャネル無しでも使える）。
 * baseline モジュールが掴んだ本物 socket 参照もシムへ差し替える。
 * Jupyter セッションはセル間でソケットを保持できるよう、既に
 * ブリッジがある場合は張り替えない（再起動時のみ作り直す）。
 */
function activateSocketShim(guest, { fresh = false } = {}) {
  guest.socketShim = installSocketShim()
  if (!guest.socketShim) return
  if (guest.netBridge != null && !fresh) return
  try { guest.netBridge?.closeAll() } catch { /* 無視 */ }
  guest.netBridge = makeNetBridge(guest.netClient ?? null)
  pyodide.globals.set('__avfs_net_bridge__', guest.netBridge)
  pyodide.runPython(
    'import builtins, sys\n' +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')\n" +
    'builtins.__avfs_net_bridge__ = __avfs_net_bridge__\n' +
    'del __avfs_net_bridge__\n' +
    '_real_socket = sys.modules.get("socket")\n' +
    'sys.modules.pop("socket", None)\n' +
    'sys.modules.pop("select", None)\n' +
    'import socket as _avfs_socket_module\n' +
    'for _mod in list(sys.modules.values()):\n' +
    '    if _mod is not None and getattr(_mod, "socket", None) ' +
    'is _real_socket:\n' +
    '        _mod.socket = _avfs_socket_module\n' +
    'del _real_socket, _mod, _avfs_socket_module')
}

function deactivateSocketShim(guest) {
  try {
    pyodide?.runPython(
      'import builtins\nbuiltins.__avfs_net_bridge__ = None')
  } catch { /* 無視 */ }
  try { guest.netBridge?.closeAll() } catch { /* 無視 */ }
  guest.netBridge = null
}

// serial シム（pyserial 互換。実体はホスト側 WebSerial 中継。
// src/avfs/serial/web-serial.js）。socket シムと同方式で
// /avfs-shims/serial へ設置し、site-packages の実 pyserial より
// 優先する（実 pyserial はブラウザ内でポートを開けない）。
// チャネル無し実行でも import と loop:// は使える。
let serialShimInstalled = false
function installSerialShim() {
  if (serialShimInstalled || pyodide == null) return true
  try {
    installShimFiles([
      'serial/__init__.py', 'serial/serialutil.py',
      'serial/tools/__init__.py', 'serial/tools/list_ports.py'
    ])
  } catch (e) {
    currentGuest?.emitStderr(new TextEncoder().encode(
      `warning: serial shim unavailable (${e})\n`))
    return false
  }
  serialShimInstalled = true
  return true
}

function makeSerialBridge(guest) {
  if (guest.serialSab == null || guest.serialRxSab == null) return null
  const reader = new StdinReader(guest.serialRxSab)
  const waitHeader = new Int32Array(new SharedArrayBuffer(4))
  return {
    // [json文字列, Uint8Array] を返す（Python 側 _call 参照）
    call(op, json, data) {
      const request = { op, ...JSON.parse(json || '{}') }
      const binary = data == null
        ? null
        : data instanceof Uint8Array ? data : new Uint8Array(data)
      const res = syncCall(guest.serialSab, request, binary)
      return [JSON.stringify(res.json), res.binary]
    },
    readAvailable(length) {
      return reader.readAvailable(length)
    },
    available() {
      return reader.available
    },
    discardRx() {
      reader.readAvailable(reader.available)
    },
    waitMs(ms) {
      Atomics.wait(waitHeader, 0, 0, Math.max(0, ms | 0))
    }
  }
}

function activateSerialShim(guest, { fresh = false } = {}) {
  if (!installSerialShim()) return
  if (guest.serialBridge != null && !fresh) return
  guest.serialBridge = makeSerialBridge(guest)
  pyodide.globals.set('__avfs_serial_bridge__', guest.serialBridge)
  pyodide.runPython(
    'import builtins, sys\n' +
    "if '/avfs-shims' not in sys.path:\n" +
    "    sys.path.insert(0, '/avfs-shims')\n" +
    'builtins.__avfs_serial_bridge__ = __avfs_serial_bridge__\n' +
    'del __avfs_serial_bridge__\n' +
    'for _name in [n for n in list(sys.modules) if ' +
    'n == "serial" or n.startswith("serial.")]:\n' +
    '    _mod = sys.modules[_name]\n' +
    '    if not str(getattr(_mod, "__file__", "")).startswith(' +
    '"/avfs-shims/"):\n' +
    '        del sys.modules[_name]')
}

function deactivateSerialShim(guest) {
  try {
    pyodide?.runPython(
      'import builtins\nbuiltins.__avfs_serial_bridge__ = None')
  } catch { /* 無視 */ }
  guest.serialBridge = null
}

// pygame ラッパ設置（表示チャネルの有無によらず常時。理由は
// activateThreadingShim のコメント参照）
let pygameShimInstalled = false
function installPygameShim() {
  if (pygameShimInstalled || pyodide == null) return true
  try {
    installShimFiles(['_avfs_display.py', 'pygame.py'])
  } catch (e) {
    currentGuest?.emitStderr(new TextEncoder().encode(
      `warning: pygame shim unavailable (${e})\n`))
    return false
  }
  pygameShimInstalled = true
  return true
}

// 表示シム設置（初回のみファイル配置。有効化は実行ごとに sys.path 操作）
let displayShimsInstalled = false
function installDisplayShims() {
  if (displayShimsInstalled || pyodide == null) return true
  try {
    installPygameShim()
    installShimFiles([
      '_avfs_unimplemented.py', 'cv2_imshow.py', 'opencv_imshow.py'
    ])
  } catch (e) {
    currentGuest?.emitStderr(new TextEncoder().encode(
      `warning: display shim unavailable (${e})\n`))
    return false
  }
  displayShimsInstalled = true
  return true
}

/**
 * pygame-ce は import 時に同期ロードできない（pygame.py ラッパが
 * 実物を読み込む）ため、コードが pygame に触れる場合は先に取得する。
 * 取得失敗時は警告のみで実行を続ける（import pygame が失敗する）。
 */
async function preloadPygame(guest, text) {
  if (text == null || !/\bpygame\b/.test(text)) return
  try {
    await pyodide.loadPackage('pygame-ce')
  } catch (e) {
    guest.emitStderr(new TextEncoder().encode(
      `warning: pygame-ce load failed (${e}); ` +
      'import pygame will fail\n'))
  }
}

// 本家 tkinter（Tcl/Tk 9.0.5 + Xft/fontconfig + Noto Sans CJK JP
// サブセット）。資産は native 指定の実行でのみ遅延取得し SHA-256
// 照合する（public/tkinter/、.so 約4.5MB + tk-assets.zip 約5.0MB。
// HTTP/SW キャッシュで2回目以降は速い）。X11 接続は
// display.x11Channels の SAB プールを x11-bridge 経由でホスト側
// XWayland シムへ中継する。日本語は JIS 第一水準核＋補遺まで
// （サブセット外は豆腐、IME 未対応、serif は sans へ寄せ）。
let nativeTkinterInstalled = false
async function installNativeTkinter(options = {}) {
  if (nativeTkinterInstalled || pyodide == null) return
  const assets = options.tkinterAssets ?? {}
  if (assets.soUrl == null || assets.zipUrl == null) {
    throw new Error('tkinter native assets are not configured')
  }
  const [so, zip] = await Promise.all([
    fetchBytesCapped(assets.soUrl, 16 * 1024 * 1024, 'tkinter _tkinter.so')
      .then(async (bytes) => {
        await verifySha256(bytes, assets.soSha256, 'tkinter _tkinter.so')
        return bytes
      }),
    fetchBytesCapped(assets.zipUrl, 16 * 1024 * 1024, 'tkinter tk-assets.zip')
      .then(async (bytes) => {
        await verifySha256(bytes, assets.zipSha256, 'tkinter tk-assets.zip')
        return bytes
      })
  ])
  pyodide.FS.writeFile(
    '/lib/python3.14/site-packages/' +
    '_tkinter.cpython-314-wasm32-emscripten.so', so)
  pyodide.FS.writeFile('/tmp/tk-assets.zip', zip)
  pyodide.runPython(
    'import zipfile\n' +
    'zipfile.ZipFile("/tmp/tk-assets.zip").extractall("/tkassets")')
  nativeTkinterInstalled = true
}

// 本家 tkinter の env と sys.path を確定する。/tkassets（本家
// tkinter パッケージ）を先頭に置く。warm pool 再利用で前 run の
// 順序が残っていても毎 run ここで並べ替える。
function applyNativeTkinterEnv() {
  pyodide.runPython(
    'import os, sys\n' +
    'for _p in ("/tkassets", "/avfs-shims"):\n' +
    '    while _p in sys.path:\n' +
    '        sys.path.remove(_p)\n' +
    'os.environ["DISPLAY"] = ":0"\n' +
    'os.environ["TCL_LIBRARY"] = "/tkassets/tcl9.0"\n' +
    'os.environ["TK_LIBRARY"] = "/tkassets/tk9.0"\n' +
    'os.environ["FONTCONFIG_FILE"] = ' +
    '"/tkassets/fonts/fonts.conf"\n' +
    'os.environ.setdefault("LANG", "ja_JP.UTF-8")\n' +
    'sys.path[0:0] = ["/tkassets", "/avfs-shims"]\n' +
    'del _p')
  // C 側 getenv（Tk の DISPLAY / TCL_LIBRARY / FONTCONFIG_FILE 参照）
  // へも反映する。os.environ は Emscripten environ と同期するはずだが、
  // warm pool 再利用時の取りこぼしを避けて ENV へ直接書く。
  const ENV = pyodide._module?.ENV
  if (ENV != null) {
    ENV.DISPLAY = ':0'
    ENV.TCL_LIBRARY = '/tkassets/tcl9.0'
    ENV.TK_LIBRARY = '/tkassets/tk9.0'
    ENV.FONTCONFIG_FILE = '/tkassets/fonts/fonts.conf'
    ENV.LANG ??= 'ja_JP.UTF-8'
  }
}

// 本家 PySide6（Qt 6.12.1 QtCore/QtGui/QtWidgets）。分離配布
// パッケージ（GPL-3.0-only、public/pyside6/）は、設定 native でも
// Python 起動時には取得・読み込みしない。`import PySide6` 等の
// 最初の import を meta_path finder（pyside6-import-gate.js）が
// 捕捉し、その時点で初めてローダー経由で manifest（SHA-256 pin
// 照合）→ wheel 取得・照合 → site-packages 展開を行い、有効化
// 表示もその時に出す。表示は display.qtDisplay の SAB チャネルを
// Qt プラグイン（avfs）が直接話すため、ブリッジ設置も import 時
// （.so 読み込み前）に行う。日本語フォント（Noto Sans CJK JP /
// Mono JP サブセット）は r2 から wheel 同梱で、import 時に既定
// 設定されるためホスト側配置・env 設定は不要（JIS 第一水準核＋
// 補遺、サブセット外は豆腐、IME 未対応）。
//
// 同期 import の中で非同期取得を待つ経路は finder 側で切り替える:
// JSPI（run_sync）が使える実行では非同期ローダー、使えない実行
// （REPL・Safari 等）では同期 XHR + ローダー同期版を使う。
let nativePySide6Installed = false
let nativePySide6Announce = null

function pyside6LoaderUrl(assets) {
  // ローダーへ同期版 API を追加したため、旧ローダーの HTTP/SW
  // キャッシュを掴まないようクエリで版を切る
  const url = assets.loaderUrl
  return url + (url.includes('?') ? '&' : '?') + 'lazy-import=1'
}

function pyside6AssetsOrThrow(guest) {
  const assets = guest.pyside6Assets ?? {}
  if (assets.manifestUrl == null || assets.loaderUrl == null) {
    throw new Error('PySide6 native assets are not configured')
  }
  return assets
}

function recordNativePySide6Installed(assets, result) {
  nativePySide6Installed = true
  nativePySide6Announce = {
    qtVersion: result.qtVersion ?? '?',
    // 対応ソース tarball はホスティング上限のため分割配置。
    // manifest の URL（単一ファイル名）ではなく結合手順 README を案内する
    sourceReadme: new URL(
      'corresponding-source/README.md', assets.manifestUrl).href
  }
}

async function ensureNativePySide6Installed(guest) {
  if (nativePySide6Installed) return
  const assets = pyside6AssetsOrThrow(guest)
  const loader = await import(
    /* @vite-ignore */ pyside6LoaderUrl(assets))
  // verifyImport は行わない: find_spec の中で PySide6 を import
  // すると import ロックと競合する。実 import は finder が spec を
  // 返した後に import システムが行い、失敗すればその import が
  // エラーになる。Qt 版表示は manifest 宣言値を使う。
  const result = await loader.enablePySide6(pyodide, {
    manifestUrl: assets.manifestUrl,
    manifestSha256: assets.manifestSha256,
    verifyImport: false
  })
  recordNativePySide6Installed(assets, result)
}

// JSPI が使えない実行向け: ローダー自体も同期 XHR で取得し、
// `export ` を剥がして評価する（ローダーは import 文を持たない
// 前提。pyside6-loader.mjs 冒頭の注記参照）。
function loadPySide6LoaderSync(assets) {
  const url = pyside6LoaderUrl(assets)
  if (typeof XMLHttpRequest === 'undefined') {
    throw new Error(
      'synchronous XMLHttpRequest is not available in this worker')
  }
  const xhr = new XMLHttpRequest()
  xhr.open('GET', url, false)
  xhr.responseType = 'text'
  xhr.send()
  if (xhr.status < 200 || xhr.status >= 300) {
    throw new Error(`PySide6 loader: HTTP ${xhr.status} (${url})`)
  }
  const source = String(xhr.responseText).replace(/^export\s+/gm, '')
  const loader = new Function(
    `${source}\nreturn { enablePySide6Sync, PySide6LoadError }`)()
  if (typeof loader.enablePySide6Sync !== 'function') {
    throw new Error('PySide6 loader has no enablePySide6Sync API')
  }
  return loader
}

function ensureNativePySide6InstalledSync(guest) {
  if (nativePySide6Installed) return
  const assets = pyside6AssetsOrThrow(guest)
  const loader = loadPySide6LoaderSync(assets)
  const result = loader.enablePySide6Sync(pyodide, {
    manifestUrl: assets.manifestUrl,
    manifestSha256: assets.manifestSha256,
    verifyImport: false
  })
  recordNativePySide6Installed(assets, result)
}

// finder から呼ばれる有効化コールバック。useAsync=true では
// Promise を返し finder が run_sync で待つ。false では同期取得を
// ブロッキング実行してから戻る。失敗は例外として finder 側で
// ImportError へ変換される（従来の「警告して disabled へ落とす」
// ではなく、import した時点で失敗が見える）。
function pyside6EnableOnImport(useAsync) {
  const guest = currentGuest
  if (guest == null || guest.pyside6Mode !== 'native') {
    throw new Error(
      'PySide6 native is not enabled in this Python session')
  }
  if (guest.pyside6Unavailable != null) {
    throw new Error(guest.pyside6Unavailable)
  }
  const finish = () => {
    // ブリッジは .so 読み込み（finder が spec を返した後の実
    // import）より前に設置する。QApplication 生成時に接続する
    if (!guest.pyside6BridgeInstalled) {
      installQtDisplay(guest.qtDisplay)
      guest.pyside6BridgeInstalled = true
    }
    guest.pyside6Imported = true
    if (!guest.pyside6Announced && nativePySide6Announce != null) {
      guest.pyside6Announced = true
      guest.emitStderr(new TextEncoder().encode(
        'PySide6 native (GPL-3.0-only) enabled: Qt ' +
        `${nativePySide6Announce.qtVersion}, corresponding source: ` +
        `${nativePySide6Announce.sourceReadme}\n`))
    }
    return true
  }
  if (useAsync) {
    return ensureNativePySide6Installed(guest).then(finish)
  }
  ensureNativePySide6InstalledSync(guest)
  return finish()
}

const PYSIDE6_DISABLED_MESSAGE =
  'PySide6 is disabled by default. To use the real PySide6 ' +
  '(Qt 6.12.1), set code-static.runtime.python.pyside6 to ' +
  '"native" in settings and run again. / PySide6は既定で無効です。' +
  '本家を使うには設定 code-static.runtime.python.pyside6 を ' +
  '"native" にして再実行してください。'

const PYSIDE6_NO_QT_CHANNEL_MESSAGE =
  'PySide6 native is enabled but no Qt display channel is ' +
  'available in this Python session; rerun the script (or ' +
  'restart the Jupyter kernel) after enabling it in settings'

// disabled 時は import PySide6 で有効化を促すメッセージを出して
// ImportError で止める。native 時は finder が import をトリガーに
// 取得・展開してから PathFinder へ委譲する。meta_path finder
// なので importlib 経由・from import でも同じ経路になる。
// warm 再利用で前 run の状態を持ち越さないよう毎 run 張り替える。
function applyPySide6ImportGate(mode) {
  pyodide.globals.set('__avfs_pyside6_enable__', pyside6EnableOnImport)
  pyodide.runPython(
    'import builtins\n' +
    'builtins.__avfs_pyside6_enable__ = __avfs_pyside6_enable__\n' +
    'del __avfs_pyside6_enable__')
  pyodide.runPython(
    pySide6ImportGatePy(mode, PYSIDE6_DISABLED_MESSAGE))
}

function applyPySide6Mode(mode) {
  pyodide.runPython(
    'import os\n' +
    `os.environ["AVFS_PYSIDE6"] = ${JSON.stringify(mode)}\n` +
    (mode === 'native'
      ? 'os.environ["QT_QPA_PLATFORM"] = "avfs"\n'
      : ''))
  const ENV = pyodide._module?.ENV
  if (ENV != null && mode === 'native') {
    ENV.QT_QPA_PLATFORM = 'avfs'
  }
  applyPySide6ImportGate(mode)
}

/**
 * 表示チャネル付き実行でブリッジと表示シムを有効化する。
 * display は {channel, buffers, x11Channels?}（manager 経由）か
 * {c2s, s2c, poolSab, poolHandle, x11Channels?}
 * （Jupyter セッション経由）。options は資産情報。
 */
async function activateDisplay(guest, display, options = {}, env = {}) {
  if (display == null || guest.displayBridge != null) return
  if (!installDisplayShims()) return
  // tkinter は本家固定。X11 チャネルプール（display-tab が発行）が
  // 必須。資産取得に失敗したら警告し、import tkinter は失敗する
  // （自前シムへのフォールバックは無い。実行自体は続行する）
  guest.tkinterNative = false
  if (display.x11Channels == null) {
    guest.emitStderr(new TextEncoder().encode(
      'warning: no X11 channels in display spec; ' +
      'tkinter is unavailable\n'))
  } else {
    try {
      // ブリッジは _tkinter import 前に設置し、run ごとに差し替える
      installX11Bridge(display.x11Channels)
      await installNativeTkinter(options)
      guest.tkinterNative = true
    } catch (e) {
      guest.emitStderr(new TextEncoder().encode(
        `warning: native tkinter unavailable (${e}); ` +
        'import tkinter will fail\n'))
    }
  }
  applyNativeTkinterEnv()
  // PySide6 切替: 既定 disabled（import で有効化を促して止める）。
  // native は設定 code-static.runtime.python.pyside6
  // （options.pyside6）/ env.AVFS_PYSIDE6 / display.pyside6 で
  // 明示し、Qt 表示チャネル（display-tab が発行）が必須。
  // ここでは finder と資産情報を置くだけで、Qt ライブラリの取得・
  // 読み込み・有効化表示・ブリッジ設置は import 時まで行わない。
  // Qt チャネルが無い native は、起動時警告ではなく import 時の
  // ImportError として理由を出す。
  const pyside6Mode = resolvePySide6Mode({ env, options, display })
  guest.pyside6Mode = pyside6Mode
  guest.qtDisplay = display.qtDisplay ?? null
  if (options.pyside6Assets != null) {
    guest.pyside6Assets = options.pyside6Assets
  }
  guest.pyside6Unavailable =
    pyside6Mode === 'native' && guest.qtDisplay == null
      ? PYSIDE6_NO_QT_CHANNEL_MESSAGE
      : null
  applyPySide6Mode(pyside6Mode)
  const channel = display.channel ?? display
  const pool = display.buffers?.[0] ??
    { handle: display.poolHandle ?? 1, sab: display.poolSab }
  guest.displayBridge = new DisplayBridge({
    c2s: channel.c2s,
    s2c: channel.s2c,
    poolSab: pool.sab,
    poolHandle: pool.handle
  })
  pyodide.globals.set('__avfs_display_bridge__', guest.displayBridge)
  pyodide.runPython(
    'import builtins\n' +
    'builtins.__avfs_display_bridge__ = __avfs_display_bridge__\n' +
    'del __avfs_display_bridge__')
}

function deactivateDisplay(guest, { closeBridge = true } = {}) {
  if (guest.displayBridge == null) return
  try {
    pyodide?.runPython(
      'import builtins\nbuiltins.__avfs_display_bridge__ = None')
  } catch { /* 無視 */ }
  try {
    if (closeBridge) guest.displayBridge.close()
    else guest.displayBridge.destroyAllWindows()
  } catch { /* 無視 */ }
  if (closeBridge) guest.displayBridge = null
  // warm 再利用する Worker が前 run の X11 SAB チャネルを
  // 次 run まで保持しないよう外す（次 run で張り替える）
  if (closeBridge) uninstallX11Bridge()
  // Qt ブリッジは import 時に設置した場合だけ外す（native 設定でも
  // 未 import の実行では設置自体していない）
  if (guest.pyside6BridgeInstalled) {
    uninstallQtDisplay()
    guest.pyside6BridgeInstalled = false
  }
}

/**
 * subprocess シムを設置する。ホストは実行ごとに作り直す
 * （warm 再利用で前実行の子状態を持ち越さない。未終了の子は
 * manager が親終了時に kill する）。Jupyter セッションだけは
 * セル間で Popen オブジェクトを持ち回れるようホストを保持する。
 * spawn チャネルが無い Worker（manager 外起動）でもシムは入れ、
 * Popen 時に OSError(ENOSYS) になる。
 */
function activateSubprocess(guest) {
  if (!guest.session || guest.subprocessHost == null) {
    guest.subprocessHost = makeSubprocessHost({
      spawnClient: guest.spawnClient ?? null
    })
  }
  pyodide.globals.set('__avfs_subprocess_host', guest.subprocessHost)
  pyodide.runPython(SUBPROCESS_PY)
  pyodide.globals.delete('__avfs_subprocess_host')
}

function abortThreads(guest) {
  if (!guest.threadingShim || pyodide == null) return
  try {
    pyodide.runPython(
      'import builtins\n' +
      'builtins.__avfs_threading_module__._avfs_abort_all()')
  } catch { /* 無視 */ }
}

// --- 実行モード（legacy python.worker.ts と同じ引数解釈） ---

function parseArgs(args) {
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
  if (first.startsWith('-')) {
    return { error: t('worker.python.unsupportedOption', { option: first }) }
  }
  return { mode: 'script', argv: [first, ...rest] }
}

const BOOTSTRAP = `
import os, sys, traceback

def __code_static_main():
    mode = __code_static_mode
    argv = list(__code_static_argv)
    cwd = __code_static_cwd
    env = dict(__code_static_env)
    os.chdir(cwd)
    os.environ.update(env)
    sys.argv = argv
    # /avfs-shims（threading シム）を最優先に保つため cwd はその次へ
    if cwd in sys.path:
        sys.path.remove(cwd)
    sys.path.insert(1 if sys.path and sys.path[0] == '/avfs-shims' else 0, cwd)
    __site = '${SITE_PACKAGES_DIR}'
    os.makedirs(__site, exist_ok=True)
    if __site not in sys.path:
        sys.path.insert(2 if sys.path and sys.path[0] == '/avfs-shims' else 1, __site)
    # warm再利用・他プロセスのpip install直後でも新しいモジュールが
    # 見えるようimportキャッシュ（ディレクトリ一覧）を捨てる
    import importlib
    importlib.invalidate_caches()
    try:
        if mode == 'script':
            import runpy
            runpy.run_path(argv[0], run_name='__main__')
        elif mode == 'code':
            code = compile(__code_static_code, '<string>', 'exec')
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

__code_static_main()
`

/** stdin SAB から1行読む（REPL用）。EOF は null。 */
function makeLineReader(guest) {
  let buffer = new Uint8Array(0)
  const decoder = new TextDecoder()
  return () => {
    for (;;) {
      const nl = buffer.indexOf(0x0a)
      if (nl !== -1) {
        const line = decoder.decode(buffer.subarray(0, nl)).replace(/\r$/, '')
        buffer = buffer.subarray(nl + 1)
        return line
      }
      const reader = guest.stdinReader
      if (reader == null) {
        if (buffer.length === 0) return null
        const line = decoder.decode(buffer)
        buffer = new Uint8Array(0)
        return line
      }
      const chunk = reader.read(4096)
      if (chunk.length === 0) {
        if (buffer.length === 0) return null
        const line = decoder.decode(buffer)
        buffer = new Uint8Array(0)
        return line
      }
      const next = new Uint8Array(buffer.length + chunk.length)
      next.set(buffer)
      next.set(chunk, buffer.length)
      buffer = next
    }
  }
}

async function runRepl(guest, cwd, env) {
  pyodide.globals.set('__code_static_cwd', cwd)
  pyodide.globals.set('__code_static_env', pyodide.toPy(env))
  pyodide.runPython(
    'import code as __code, os, sys\n' +
    'os.chdir(__code_static_cwd)\n' +
    'os.environ.update(__code_static_env)\n' +
    'sys.argv = [""]\n' +
    `os.makedirs('${SITE_PACKAGES_DIR}', exist_ok=True)\n` +
    `if '${SITE_PACKAGES_DIR}' not in sys.path:\n` +
    `    sys.path.insert(1, '${SITE_PACKAGES_DIR}')\n` +
    "if __code_static_cwd not in sys.path:\n" +
    '    sys.path.insert(1, __code_static_cwd)\n' +
    'import importlib; importlib.invalidate_caches()\n' +
    "__code_static_console = __code.InteractiveConsole({'__name__': '__main__'})")
  const console_ = pyodide.globals.get('__code_static_console')
  const version = pyodide.runPython('import sys; sys.version.split()[0]')
  const enc = new TextEncoder()
  guest.emitStdout(enc.encode(`Python ${version} (Pyodide)\n`))
  const readLine = makeLineReader(guest)
  let more = false
  for (;;) {
    guest.emitStdout(enc.encode(more ? '... ' : '>>> '))
    const line = readLine()
    if (line == null) {
      guest.emitStdout(enc.encode('\n'))
      return 0
    }
    try {
      more = Boolean(console_.push(line))
    } catch (e) {
      const type = e?.type
      const message = e instanceof Error ? e.message : String(e)
      if (type === 'SystemExit' || message.includes('SystemExit')) return 0
      if (type === 'KeyboardInterrupt' || message.includes('KeyboardInterrupt')) {
        guest.emitStderr(enc.encode('KeyboardInterrupt\n'))
      } else {
        guest.emitStderr(enc.encode(message + '\n'))
      }
      console_.resetbuffer()
      more = false
    }
  }
}

// --- pip（micropip + 共有 FS 上の site-packages） ---
// legacy と同じコマンド面。配置先は共有 FS の同一パスへ直接書くため
// 終了時の全体同期・書き戻しは無い。micropip 自体は既定
// site-packages（MEMFS）へ入れるため、install は差分を共有側へ
// コピーする（コピー先が write-through で即座に他プロセスへ見える）。

const PIP_PY = `
import csv, io, os, re, shutil, sys

SITE = '${SITE_PACKAGES_DIR}'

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

function snapshotSizes(dir) {
  const out = new Map()
  const walk = (d, prefix) => {
    let names
    try {
      names = pyodide.FS.readdir(d)
    } catch {
      return
    }
    for (const name of names) {
      if (name === '.' || name === '..' || name === '__pycache__') continue
      const path = `${d}/${name}`
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const st = pyodide.FS.stat(path)
      if (pyodide.FS.isDir(st.mode)) walk(path, rel)
      else if (pyodide.FS.isFile(st.mode)) out.set(rel, st.size)
    }
  }
  walk(dir, '')
  return out
}

function defaultSitePackages() {
  return String(pyodide.runPython(
    "import sysconfig; sysconfig.get_path('purelib')"))
}

function readRequirements(cwd, file, seen) {
  const path = file.startsWith('/') ? file : `${cwd}/${file}`
  if (seen.has(path)) return []
  seen.add(path)
  let text
  try {
    text = new TextDecoder().decode(pyodide.FS.readFile(path))
  } catch {
    throw new Error(t('worker.pip.requirementsOpenFailed', { file }))
  }
  const specs = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+#.*$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('-r ') || line.startsWith('--requirement ')) {
      const nested = line.replace(/^(-r|--requirement)\s+/, '')
      specs.push(...readRequirements(cwd, nested, seen))
    } else if (line.startsWith('-')) {
      throw new Error(t('worker.pip.requirementsUnsupported', { line }))
    } else {
      specs.push(line.replace(/\s+\\$/, ''))
    }
  }
  return specs
}

async function runPip(guest, argv, cwd) {
  const enc = new TextEncoder()
  const err = (text) => guest.emitStderr(enc.encode(text + '\n'))
  const out = (text) => guest.emitStdout(enc.encode(text + '\n'))
  const [sub, ...rest] = argv
  pyodide.FS.mkdirTree(SITE_PACKAGES_DIR)
  if (sub == null || sub === '--help' || sub === '-h' || sub === 'help') {
    out(t('worker.pip.help'))
    return 0
  }
  if (sub === '--version' || sub === '-V') {
    const version = pyodide.runPython('import sys; sys.version.split()[0]')
    out(`pip (micropip) from ${SITE_PACKAGES_DIR} (python ${version})`)
    return 0
  }
  if (sub === 'install') {
    const specs = []
    let deps = true
    let reinstall = false
    try {
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]
        if (arg === '-r' || arg === '--requirement') {
          if (rest[i + 1] == null) throw new Error(t('worker.pip.needRequirementsFile'))
          specs.push(...readRequirements(cwd, rest[++i], new Set()))
        } else if (arg.startsWith('-r') && arg.length > 2) {
          specs.push(...readRequirements(cwd, arg.slice(2), new Set()))
        } else if (arg === '--no-deps') deps = false
        else if (arg === '-U' || arg === '--upgrade') reinstall = true
        else if (arg === '-q' || arg === '--quiet') continue
        else if (arg.startsWith('-')) throw new Error(t('worker.pip.unsupportedOption', { arg }))
        else specs.push(arg)
      }
    } catch (e) {
      err(`ERROR: ${e instanceof Error ? e.message : String(e)}`)
      return 1
    }
    if (specs.length === 0) {
      err(t('worker.pip.needPackage'))
      return 1
    }
    for (const spec of specs) out(`Collecting ${spec}`)
    await pyodide.loadPackage('micropip', {
      messageCallback: (msg) => err(msg)
    })
    const defaultSite = defaultSitePackages()
    const before = snapshotSizes(defaultSite)
    try {
      pyodide.globals.set('__pip_specs', pyodide.toPy(specs))
      pyodide.globals.set('__pip_deps', deps)
      pyodide.globals.set('__pip_reinstall', reinstall)
      await withJsBridge(pyodide, () =>
        pyodide.runPythonAsync(
          'import micropip\nawait micropip.install(__pip_specs, deps=__pip_deps, reinstall=__pip_reinstall)'))
    } catch (e) {
      const after = snapshotSizes(defaultSite)
      for (const rel of after.keys()) {
        if (!before.has(rel)) {
          try {
            pyodide.FS.unlink(`${defaultSite}/${rel}`)
          } catch {
            // 無視
          }
        }
      }
      const message = e instanceof Error ? e.message : String(e)
      err(`ERROR: ${message}`)
      if (/pure Python|compatible wheel|No matching distribution/i.test(message)) {
        err(t('worker.pip.noWheel'))
      }
      return 1
    }
    // 既定 site-packages（MEMFS）へ増えた分を共有 FS 側へコピーする。
    // コピー先は write-through のため、完了時点で他プロセス・
    // エディタ・legacy 経路からそのまま見える（全体同期は不要）。
    const after = snapshotSizes(defaultSite)
    const installed = []
    const replacedNames = new Set()
    for (const [rel, size] of after) {
      if (before.get(rel) === size) continue
      const distInfo = rel.match(/^([^/]+)\.dist-info\/METADATA$/)
      if (distInfo != null) {
        const meta = new TextDecoder().decode(
          pyodide.FS.readFile(`${defaultSite}/${rel}`))
        const name = meta.match(/^Name:\s*(.+)$/m)?.[1]?.trim()
        const version = meta.match(/^Version:\s*(.+)$/m)?.[1]?.trim()
        if (name != null) {
          installed.push(version != null ? `${name}-${version}` : name)
          replacedNames.add(name.toLowerCase().replace(/[-_.]+/g, '-'))
        }
      }
    }
    // 共有側に旧版がある場合だけ先に消す（初回installで警告を出さない）
    const existingNames = [...replacedNames].filter((name) => {
      try {
        return pyodide.FS.readdir(SITE_PACKAGES_DIR).some((entry) =>
          entry.endsWith('.dist-info') &&
          entry.slice(0, -'.dist-info'.length)
            .replace(/-[^-]*$/, '')
            .toLowerCase().replace(/[-_.]+/g, '-') === name)
      } catch {
        return false
      }
    })
    if (existingNames.length > 0) {
      pyodide.globals.set('__pip_mode', 'uninstall')
      pyodide.globals.set('__pip_args', pyodide.toPy(existingNames))
      pyodide.globals.set('__pip_default_site', '')
      const prevStdout = guest.suppressStdout
      guest.suppressStdout = true
      try {
        pyodide.runPython(PIP_PY)
      } finally {
        guest.suppressStdout = prevStdout
      }
    }
    for (const [rel, size] of after) {
      if (before.get(rel) === size) continue
      const dest = `${SITE_PACKAGES_DIR}/${rel}`
      pyodide.FS.mkdirTree(dest.slice(0, dest.lastIndexOf('/')))
      pyodide.FS.writeFile(dest, pyodide.FS.readFile(`${defaultSite}/${rel}`))
    }
    pyodide.runPython(
      'import sys\nfor _n in list(sys.modules):\n' +
      "    _p = getattr(sys.modules[_n], '__file__', None) or ''\n" +
      `    if _p.startswith(${JSON.stringify(SITE_PACKAGES_DIR + '/')}):\n` +
      '        del sys.modules[_n]')
    if (installed.length > 0) {
      out(`Successfully installed ${installed.join(' ')}`)
    } else {
      out('Requirement already satisfied')
    }
    return 0
  }
  if (sub === 'uninstall' || sub === 'list' || sub === 'freeze' || sub === 'show') {
    const names = rest.filter((arg) => arg !== '-y' && arg !== '--yes')
    if ((sub === 'uninstall' || sub === 'show') && names.length === 0) {
      err(t('worker.pip.needPackageName', { sub }))
      return 1
    }
    pyodide.globals.set('__pip_mode', sub)
    pyodide.globals.set('__pip_args', pyodide.toPy(names))
    pyodide.globals.set('__pip_default_site', defaultSitePackages())
    return Number(pyodide.runPython(PIP_PY))
  }
  err(t('worker.pip.unsupportedCommand', { sub }))
  return 2
}

// --- Jupyter セル実行（legacy NB_PY と同じヘルパー） ---

let nbGlobals = null
const nbModules = new Set()
let nbHelperReady = false

const NB_PY = `
import ast, base64, inspect, io, os, sys, traceback, warnings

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

function resetNotebookKernel() {
  nbGlobals = null
  if (nbModules.size > 0 && pyodide != null) {
    pyodide.globals.set('__nb_drop_modules', pyodide.toPy([...nbModules]))
    pyodide.runPython(
      'import sys\nfor _n in list(__nb_drop_modules):\n    sys.modules.pop(_n, None)')
    nbModules.clear()
  }
}

async function runNotebookCell(guest, msg) {
  if (!nbHelperReady) {
    pyodide.runPython(NB_PY)
    nbHelperReady = true
  }
  if (msg.restart === true) resetNotebookKernel()
  if (nbGlobals == null) {
    nbGlobals = pyodide.runPython("dict(__name__='__main__')")
  }
  pyodide.globals.set('__nb_cwd', msg.cwd)
  pyodide.runPython(
    'import os, sys\n' +
    'os.chdir(__nb_cwd)\n' +
    "if '/avfs-shims' not in sys.path:\n    sys.path.insert(0, '/avfs-shims')\n" +
    'if __nb_cwd not in sys.path:\n    sys.path.insert(1, __nb_cwd)\n' +
    `os.makedirs('${SITE_PACKAGES_DIR}', exist_ok=True)\n` +
    `if '${SITE_PACKAGES_DIR}' not in sys.path:\n` +
    `    sys.path.insert(2, '${SITE_PACKAGES_DIR}')\n` +
    "os.environ.setdefault('HOME', '/home/user')\n" +
    'import importlib; importlib.invalidate_caches()')
  const displays = pyodide.toPy([])
  const bundleOf = pyodide.globals.get('__nb_bundle')
  nbGlobals.set('display', (obj) => {
    displays.append(bundleOf(obj))
  })
  const inputSab = msg.inputSab ?? null
  const makeInput = pyodide.globals.get('__nb_make_input')
  nbGlobals.set('input', makeInput((prompt) => {
    if (inputSab == null) return null
    self.postMessage({ type: 'notebook-input', id: msg.id, prompt })
    const text = waitNotebookInput(inputSab)
    if (text != null) {
      guest.emitStdout(new TextEncoder().encode(`${prompt}${text}\n`))
    }
    return text
  }))
  if (msg.code.trim() === '') return { displays: [] }
  await preloadPygame(guest, msg.code)
  try {
    await pyodide.loadPackagesFromImports(msg.code, {
      messageCallback: (message) =>
        guest.emitStderr(new TextEncoder().encode(message + '\n'))
    })
  } catch (e) {
    console.warn('[code-static] loadPackagesFromImports failed', e)
  }
  const modulesBefore = new Set(
    pyodide.runPython('import sys; list(sys.modules)').toJs())
  pyodide.globals.set('__nb_code', msg.code)
  pyodide.globals.set('__nb_globals', nbGlobals)
  pyodide.globals.set('__nb_displays', displays)
  const outcome = await pyodide.runPythonAsync(
    'await __nb_exec(__nb_code, __nb_globals, __nb_displays)')
  const modulesAfter = pyodide
    .runPython('import sys; list(sys.modules)').toJs()
  for (const name of modulesAfter) {
    if (!modulesBefore.has(name)) nbModules.add(name)
  }
  const [result, error] = outcome.toJs({ dict_converter: Object.fromEntries })
  const displayList = displays.toJs({ dict_converter: Object.fromEntries })
  return {
    result: result ?? undefined,
    displays: displayList,
    error: error ?? undefined
  }
}

// --- guest 準備（init / session 共通） ---

function makeGuest(msg, session) {
  const guest = {
    session,
    stdinReader: msg.stdinSab != null ? new StdinReader(msg.stdinSab) : null,
    stdinIsTty: msg.stdinIsTty ?? false,
    stdoutIsTty: msg.stdoutIsTty ?? msg.stdinIsTty ?? false,
    stderrIsTty: msg.stderrIsTty ?? msg.stdinIsTty ?? false,
    terminalSize: msg.terminalSize ?? null,
    termiosState: null,
    threadingShim: false,
    displayBridge: null,
    // PySide6 import トリガー読み込みの状態。qtDisplay /
    // pyside6Assets は activateDisplay（Jupyter は session-init）で
    // 確定し、imported / announced / bridgeInstalled は最初の
    // import で立つ。Jupyter セッションではセル間で保持する
    pyside6Mode: 'disabled',
    pyside6Assets: null,
    qtDisplay: null,
    pyside6Unavailable: null,
    pyside6Imported: false,
    pyside6Announced: false,
    pyside6BridgeInstalled: false,
    // exec / posix_spawn 委譲（subprocess 用。manager / カーネルが発行）
    spawnClient: msg.spawnSab != null
      ? new SpawnClient({
          sab: msg.spawnSab,
          pipes: msg.spawnPipes ?? [],
          cwd: msg.cwd ?? '/home/user/workspace',
          env: msg.env ?? {}
        })
      : null,
    subprocessHost: null,
    // SAB localhost TCP/UDP（manager / カーネルが発行）
    netClient: msg.netSab != null
      ? new NetClient({ sab: msg.netSab, slots: msg.netSlots ?? [] })
      : null,
    netBridge: null,
    // WebSerial 中継（manager / カーネルが発行。pyserial シム用）
    serialSab: msg.serialSab ?? null,
    serialRxSab: msg.serialRxSab ?? null,
    serialBridge: null,
    suppressStdout: false,
    fsSync: new SyncFsClient(msg.sab, msg.cwd ?? '/home/user/workspace'),
    fsAsync: msg.fsPort != null
      ? new AsyncFsClient(msg.fsPort, msg.cwd ?? '/home/user/workspace')
      : null,
    emitStdout(data) {
      if (guest.suppressStdout) return
      const copy = new Uint8Array(data)
      self.postMessage(
        session
          ? { type: 'stdout', id: guest.execId, data: copy }
          : { type: 'stdout', data: copy },
        [copy.buffer])
    },
    emitStderr(data) {
      const copy = new Uint8Array(data)
      self.postMessage(
        session
          ? { type: 'stderr', id: guest.execId, data: copy }
          : { type: 'stderr', data: copy },
        [copy.buffer])
    },
    emitProgress(message) {
      self.postMessage(session
        ? { type: 'progress', id: guest.execId, message }
        : { type: 'progress', message })
    }
  }
  return guest
}

async function prepareGuest(guest, msg) {
  setLocaleOverride(msg.options?.locale ?? null)
  currentGuest = guest
  await ensurePyodide(msg.options ?? {})
  ensureMounted()
  // PySide6 切替は表示なし実行でも効かせる（disabled の import
  // gate と AVFS_PYSIDE6）。表示付き実行では activateDisplay が
  // Qt チャネル・資産情報と最終モードで上書きする。Jupyter は
  // セルごとの options（現在の設定）で finder を張り替える。
  // Qt チャネルは session-init のものを保持するため、設定を
  // native へ変えただけではチャネルが無く、import 時に
  // カーネル再起動を促す ImportError になる。いずれも Qt
  // ライブラリの取得・読み込みは import 時まで行わない
  guest.pyside6Mode = resolvePySide6Mode({
    env: msg.env ?? {},
    options: msg.options ?? {},
    display: { pyside6: msg.displayPySide6 ?? undefined }
  })
  if (msg.options?.pyside6Assets != null) {
    guest.pyside6Assets = msg.options.pyside6Assets
  }
  guest.pyside6Unavailable =
    guest.pyside6Mode === 'native' && guest.qtDisplay == null
      ? PYSIDE6_NO_QT_CHANNEL_MESSAGE
      : null
  applyPySide6Mode(guest.pyside6Mode)
  pyodide.setStdout({
    isatty: guest.stdoutIsTty,
    write: (buffer) => {
      guest.emitStdout(buffer)
      return buffer.length
    }
  })
  pyodide.setStderr({
    isatty: guest.stderrIsTty,
    write: (buffer) => {
      guest.emitStderr(buffer)
      return buffer.length
    }
  })
  pyodide.setStdin({
    isatty: guest.stdinIsTty,
    read: (buffer) => {
      const reader = currentGuest?.stdinReader
      if (reader == null) return 0
      const termios = currentGuest?.termiosState
      const data = termios != null && (termios.c_lflag & 0x2) === 0
        ? reader.readTimed(buffer.length, {
            vmin: termios.c_cc[6], vtimeMs: termios.c_cc[5] * 100 })
        : reader.read(buffer.length)
      buffer.set(data)
      return data.length
    }
  })
  if (msg.options?.interruptSab != null) {
    pyodide.setInterruptBuffer(new Int32Array(msg.options.interruptSab))
  }
  if (guest.stdinIsTty || guest.stdoutIsTty || guest.stderrIsTty) {
    installTtyOps(guest)
  }
}

async function finishGuest(guest) {
  try {
    pyodide?.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()')
  } catch { /* 無視 */ }
  // 表示ブリッジは通常実行では終了時に閉じる。Jupyter セッションは
  // セル間で保持し、カーネル再起動時にウィンドウだけ畳む
  if (!guest.session) deactivateDisplay(guest)
  if (!guest.session) deactivateSocketShim(guest)
  if (!guest.session) deactivateSerialShim(guest)
  abortThreads(guest)
  // abort 例外で各スタックが巻き戻る猶予
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

// Jupyter セッション guest（常駐。exec ごとに execId を差し替える）
let sessionGuest = null
let sessionBusy = false

self.addEventListener('message', async (event) => {
  const msg = event.data
  if (msg.type === 'prewarm') {
    try {
      setLocaleOverride(msg.options?.locale ?? null)
      await ensurePyodide(msg.options ?? {})
      self.postMessage({ type: 'warm-ready', heapBytes: heapBytes() })
    } catch (e) {
      self.postMessage({ type: 'warm-ready', heapBytes: 0, error: String(e) })
    }
    return
  }
  if (msg.type === 'terminal-resize') {
    if (currentGuest != null) {
      currentGuest.terminalSize = { cols: msg.cols, rows: msg.rows }
    }
    return
  }
  if (msg.type === 'session-init') {
    try {
      sessionGuest = makeGuest(msg, true)
      await prepareGuest(sessionGuest, msg)
      activateThreadingShim(sessionGuest)
      activateSubprocess(sessionGuest)
      activateSocketShim(sessionGuest)
      activateSerialShim(sessionGuest)
      await activateDisplay(
        sessionGuest, msg.display ?? null, msg.options ?? {}, msg.env ?? {})
      self.postMessage({ type: 'session-ready', heapBytes: heapBytes() })
    } catch (e) {
      self.postMessage({
        type: 'session-error', message: String(e?.stack ?? e)
      })
    } finally {
      currentGuest = null
    }
    return
  }
  if (msg.type === 'session-exec') {
    if (sessionGuest == null || sessionBusy) {
      self.postMessage({
        type: 'session-result', id: msg.id,
        result: {
          displays: [],
          error: {
            name: 'RuntimeError',
            message: 'notebook kernel is not ready',
            traceback: ['RuntimeError: notebook kernel is not ready']
          }
        }
      })
      return
    }
    sessionBusy = true
    const guest = sessionGuest
    guest.execId = msg.id
    guest.stdinIsTty = false
    guest.stdoutIsTty = false
    guest.stderrIsTty = false
    let result
    try {
      await prepareGuest(guest, { ...msg, options: msg.options ?? {} })
      // セル間では変数・モジュール・threading 世代を保持する
      // （resetInterpreter しない）。カーネル再起動時だけ世代を進めて
      // 前世代の daemon スレッドを畳む
      if (msg.restart === true) {
        activateThreadingShim(guest)
        activateSubprocess(guest)
        activateSocketShim(guest, { fresh: true })
        activateSerialShim(guest, { fresh: true })
        deactivateDisplay(guest, { closeBridge: false })
        // 再起動でモジュールが落ちるため、次に import した時点で
        // Qt ブリッジ設置と有効化表示をやり直す（wheel 自体は
        // 展開済みなので再取得はしない）
        guest.pyside6Imported = false
        guest.pyside6Announced = false
        // 再起動後も表示シムを使えるようブリッジを張り直す
        if (guest.displayBridge != null) {
          pyodide.globals.set(
            '__avfs_display_bridge__', guest.displayBridge)
          pyodide.runPython(
            'import builtins\n' +
            'builtins.__avfs_display_bridge__ = ' +
            '__avfs_display_bridge__\n' +
            'del __avfs_display_bridge__')
        }
      }
      result = await runNotebookCell(guest, msg)
      if (guest.threadingShim) {
        await pyodide.runPythonAsync(
          'import builtins\n' +
          'builtins.__avfs_threading_module__._avfs_join_non_daemon()')
      }
    } catch (e) {
      result = {
        displays: [],
        error: {
          name: 'RuntimeError',
          message: String(e?.message ?? e),
          traceback: [String(e?.stack ?? e)]
        }
      }
    } finally {
      // finishGuest の例外で session-result を送り損ねない
      try { await finishGuest(guest) } catch { /* 無視 */ }
      currentGuest = null
      sessionBusy = false
    }
    self.postMessage({ type: 'session-result', id: msg.id, result })
    return
  }
  if (msg.type !== 'init') return
  const guest = makeGuest(msg, false)
  let code = 0
  try {
    await prepareGuest(guest, msg)
    resetInterpreter()
    activateThreadingShim(guest)
    activateSubprocess(guest)
    activateSocketShim(guest)
    activateSerialShim(guest)
    if (msg.displayChannel != null) {
      await activateDisplay(guest, {
        channel: msg.displayChannel,
        buffers: msg.displayBuffers ?? [],
        x11Channels: msg.displayX11Channels ?? undefined,
        pyside6: msg.displayPySide6 ?? undefined,
        qtDisplay: msg.displayQtDisplay ?? undefined
      }, msg.options ?? {}, msg.env ?? {})
    }
    const cwd = msg.cwd ?? '/home/user/workspace'
    const env = { HOME: '/home/user', ...(msg.env ?? {}) }
    const job = parseArgs(msg.argv ?? [])
    if ('error' in job) {
      guest.emitStderr(new TextEncoder().encode(job.error + '\n'))
      code = 2
    } else if (job.mode === 'repl') {
      code = await runRepl(guest, cwd, env)
    } else if (job.mode === 'pip') {
      pyodide.FS.chdir(cwd)
      code = await runPip(guest, job.argv, cwd)
    } else {
      // pygame 検知時の先行取得（-c のコード、スクリプト本文、
      // モジュール名）。スクリプトは共有 FS から読む
      let pygameProbe = job.code ?? ''
      if (job.mode === 'script' && job.argv?.[0] != null) {
        try {
          const scriptPath = job.argv[0].startsWith('/')
            ? job.argv[0]
            : `${cwd.replace(/\/$/, '')}/${job.argv[0]}`
          pygameProbe = pyodide.FS.readFile(scriptPath, {
            encoding: 'utf8'
          }).slice(0, 1024 * 1024)
        } catch { /* 読めなければ検知なしで続行 */ }
      } else if (job.mode === 'module') {
        pygameProbe = job.argv?.[0] ?? ''
      }
      await preloadPygame(guest, pygameProbe)
      pyodide.globals.set('__code_static_mode', job.mode)
      pyodide.globals.set('__code_static_argv', pyodide.toPy(job.argv))
      pyodide.globals.set('__code_static_cwd', cwd)
      pyodide.globals.set('__code_static_env', pyodide.toPy(env))
      pyodide.globals.set('__code_static_code', job.code ?? '')
      code = Number(await pyodide.runPythonAsync(BOOTSTRAP))
      if (guest.threadingShim) {
        await pyodide.runPythonAsync(
          'import builtins\n' +
          'builtins.__avfs_threading_module__._avfs_join_non_daemon()')
      }
    }
  } catch (e) {
    guest.emitStderr(new TextEncoder().encode(
      String(e?.stack ?? e?.message ?? e) + '\n'))
    code = 1
  } finally {
    // finishGuest の例外で exit 通知を送り損ねると、マネージャ側は
    // プロセス終了を検知できずシェルが戻らない。必ず exit を送る。
    try { await finishGuest(guest) } catch { /* 無視 */ }
    currentGuest = null
    // 本家 tkinter は実際に import した場合だけ interp・X 接続が
    // プロセス寿命で残り、次 run の新チャネルへ張り替えられない。
    // 表示有効時は資産配置だけでも tkinterNative が立つため、
    // 未 import の GUI 不使用実行まで一律破棄すると warm pool の
    // 補充が追いつかず冷起動（「Pythonをロード中…」）が頻発する。
    // PySide6 も import トリガー読み込みのため、実際に import
    // した場合だけ破棄する（native 設定だけの未 import 実行は
    // 再利用できる）。
    // C 拡張（numpy/cv2 等の .so）を import した Worker も破棄する:
    // 次 run の resetInterpreter が sys.modules から外すと単相初期化の
    // 拡張は再ロードできず ImportError になる（python-reuse.js）。
    // sys.modules に残らない .so（cv2.so・import 失敗・ctypes）は
    // dlopen 済みライブラリの baseline 差分で拾う。破棄分は
    // ProcessManager が warm pool を補充する。
    let moduleNames = ['tkinter'] // 取得失敗時は安全側で破棄
    let extensionModules = ['(unknown)']
    try {
      const [names, entries] = pyodide.runPython(
        'import sys\n' +
        '[list(sys.modules), ' +
        '[[_n, str(getattr(getattr(_m, "__spec__", None), "origin", None) ' +
        'or getattr(_m, "__file__", None) or ""), ' +
        'type(getattr(getattr(_m, "__spec__", None), "loader", None))' +
        '.__name__] ' +
        'for _n, _m in list(sys.modules.items()) if _m is not None]]'
      ).toJs()
      moduleNames = names
      extensionModules = extensionModuleNames(
        entries, baselineModules ?? [])
    } catch { /* 安全側の既定を維持 */ }
    self.postMessage({
      type: 'exit', code, heapBytes: heapBytes(),
      reusable: pythonWorkerReusable({
        tkinterNative: guest.tkinterNative === true,
        moduleNames,
        pyside6Imported: guest.pyside6Imported === true,
        extensionModules,
        dynamicLibraries: addedDynamicLibraries(
          dynamicLibraryNames(), baselineDynamicLibraries ?? [])
      })
    })
  }
})
