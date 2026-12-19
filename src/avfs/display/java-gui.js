// Java GUI (AWT/Swing) をページ main thread で起動する（移行第6段階）。
// async-vfs-runtime src/demo/java-gui.js の移管・適応版。
//
// 実行形態の振り分け（docs/async-vfs-migration.md 第6段階）:
// - コマンド実行（headless）は Worker（kill 可能・共有 FS 直接）。
// - GUI はページ main thread（強制終了不可・協調 close のみ）。
//   main thread では Atomics.wait が使えず共有 FS へ同期接続できない
//   ため、cwd ツリーを MEMFS へスナップショット配置し、終了時に
//   変更分を書き戻す（呼び出し側 tools.ts が担当）。
//
// 表示方式（設定 code-static.runtime.java.guiMode）:
// - xwayland（既定）: x11-wasm バックエンドを差し替え、X プロトコルで
//   XWayland シム経由コンポジタへ接続する（java-xwayland-backend.js）。
//   ウィンドウ生成はシムの MapWindow 検知で表示タブが開く。
// - copy（フォールバック）: window canvas を適応ポーリング＋差分検出で
//   コンポジタ内部 surface へコピーし、入力を合成イベントで逆配送する。
// - overlay（フォールバック）: x11 root をページ上に重ねて表示する。
//   表示タブとは別系統で、Java は常に最前面・フォーカスも別になる。
import { loadJavaRuntime } from '../runtimes/java.js'

let running = false

export function javaGuiRunning() { return running }

/**
 * Java GUI を起動する。1ページ同時1JVM（終了後は再起動可）。
 * @param {object} options
 * @param {HTMLElement} options.root x11-wasm root 要素
 * @param {string} options.scriptUrl openjdk21.js の URL
 * @param {string} [options.scriptSha256]
 * @param {string[]} options.args java ランチャ引数
 * @param {Map<string,Uint8Array>} [options.files] MEMFS 配置ファイル
 * @param {string} [options.cwd]
 * @param {object} [options.env]
 * @param {'xwayland'|'copy'|'overlay'} [options.mode]
 * @param {object} [options.compositor] xwayland/copy で必須
 * @param {(line:string)=>void} [options.onStdout]
 * @param {(line:string)=>void} [options.onStderr]
 * @param {(msg:string)=>void} [options.log]
 * @returns {Promise<null|{exit:Promise<{code:number,files:Map<string,Uint8Array>}>,
 *   writeStdin:(data:string|Uint8Array)=>void, closeStdin:()=>void,
 *   requestClose:()=>string[], state:object}>}
 *   既に実行中なら null
 */
export async function startJavaGui(options) {
  const {
    root, scriptUrl, scriptSha256, args = [], files, cwd = '/home/user/workspace',
    env = {}, mode = 'xwayland', compositor, onStdout, onStderr,
    collectRoot,
    log = () => {}
  } = options
  if (running) return null
  if ((mode === 'xwayland' || mode === 'copy') && compositor == null) {
    throw new Error(`java gui: mode=${mode} には compositor が必要です`)
  }
  running = true
  const state = {
    mode, root, ready: false, exited: false, exitCode: null,
    lines: [], copyMode: false, module: null, xwaylandBackend: null,
    canvases: () => [...root.querySelectorAll('canvas')].map((c) => ({
      w: c.width, h: c.height
    }))
  }
  // 検証・デバッグ用（第7段階のフック削除判断対象）
  globalThis.__javaGui = state

  const stdinQueue = []
  let stdinClosed = false
  let stdinReady = false
  const pumpStdin = () => {
    if (!stdinReady || state.module == null) return
    const M = state.module
    while (stdinQueue.length) {
      const bytes = stdinQueue[0]
      const ptr = M._malloc(bytes.length || 1)
      M.HEAPU8.set(bytes, ptr)
      const n = M._jvm_stdin_write(ptr, bytes.length)
      M._free(ptr)
      if (n < bytes.length) {
        stdinQueue[0] = bytes.subarray(n)
        setTimeout(pumpStdin, 10)
        return
      }
      stdinQueue.shift()
    }
    if (stdinClosed) M._jvm_stdin_close?.()
  }
  const writeStdin = (data) => {
    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data) : new Uint8Array(data)
    if (bytes.length) stdinQueue.push(bytes)
    pumpStdin()
  }
  const closeStdin = () => { stdinClosed = true; pumpStdin() }

  let resolveExit
  const exit = new Promise((r) => (resolveExit = r))
  const finish = (code) => {
    if (state.exited) return
    state.exited = true
    state.exitCode = code
    running = false
    if (state.copyMode) disableCopyMode(state, compositor, log)
    // cwd 配下の MEMFS 内容を回収して書き戻し用に返す
    const out = new Map()
    try {
      collectMemfs(state.module?.FS, collectRoot ?? cwd, '', out)
    } catch (e) {
      log(`java gui: MEMFS 回収に失敗 ${e}`)
    }
    resolveExit({ code, files: out })
  }

  const requestClose = () => {
    const tried = []
    if (state.exited) return tried
    const xw = state.xwaylandBackend
    if (xw?.requestWindowClose && xw.resources) {
      for (const [id, r] of xw.resources) {
        if (r.kind === 'window' && r.mapped) xw.requestWindowClose(id)
      }
      tried.push('xwaylandRequestWindowClose')
    }
    const backend = state.module?.x11WasmBackend
    if (backend?.requestWindowClose) {
      for (const win of root.querySelectorAll('[data-x11-wasm-xid]')) {
        const xid = Number(win.getAttribute('data-x11-wasm-xid'))
        if (xid) backend.requestWindowClose(xid)
      }
      tried.push('requestWindowClose')
    }
    return tried
  }
  state.requestClose = requestClose

  try {
    let xwaylandBackend = null
    if (mode === 'xwayland') {
      const { createXWaylandBackend } = await import(
        './java-xwayland-backend.js')
      xwaylandBackend = createXWaylandBackend({ compositor, log })
      state.xwaylandBackend = xwaylandBackend
    }
    root.replaceChildren()
    const runtime = await loadJavaRuntime({
      scriptUrl,
      scriptSha256,
      mounts: [],
      files: files ?? new Map(),
      cwd,
      env: { DISPLAY: ':0', HOME: '/home/user', ...env },
      print: (line) => {
        state.lines.push(String(line))
        onStdout?.(String(line))
      },
      printErr: (line) => {
        state.lines.push('[stderr] ' + line)
        onStderr?.(String(line))
      },
      moduleArg: {
        x11WasmRoot: root,
        x11WasmDocumentTitle: false,
        ...(xwaylandBackend ? {
          x11WasmCreateBackend: (m) => {
            xwaylandBackend.attachModule(m)
            return xwaylandBackend
          }
        } : {})
      }
    })
    state.module = runtime.module
    state.ready = true
    runtime.module._jvm_enable_ring_buffer_stdin?.()
    stdinReady = true
    pumpStdin()
    if (mode === 'copy') enableCopyMode(state, compositor, log)
    const argv = [...args]
    if (!argv.some((a) => a.startsWith('-Dswing.bufferPerWindow='))) {
      argv.unshift('-Dswing.bufferPerWindow=false')
    }
    // callMain は EXIT_RUNTIME の onExit 経由で解決する。
    // loadJavaRuntime.run は onExit を内部で受けるため、終了コードを
    // ここで受けて finish する（onExit 差し替えはしない）。
    runtime.run(argv).then(
      (code) => finish(code),
      (e) => {
        onStderr?.(String(e?.stack ?? e))
        finish(1)
      })
    return { exit, writeStdin, closeStdin, requestClose, state }
  } catch (e) {
    running = false
    state.exited = true
    throw e
  }
}

function collectMemfs(FS, dir, prefix, out) {
  if (FS == null) return
  let names
  try {
    names = FS.readdir(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (name === '.' || name === '..') continue
    const path = dir === '/' ? `/${name}` : `${dir}/${name}`
    const rel = prefix === '' ? name : `${prefix}/${name}`
    let stat
    try {
      stat = FS.stat(path)
    } catch {
      continue
    }
    if (FS.isDir(stat.mode)) {
      collectMemfs(FS, path, rel, out)
    } else if (FS.isFile(stat.mode)) {
      try {
        out.set(rel, new Uint8Array(FS.readFile(path)))
      } catch { /* 読めないファイルは書き戻し対象外 */ }
    }
  }
}

// --- copy 方式（フォールバック） ---
// evdev キーコード -> KeyboardEvent の key/code/keyCode。
// x11.wasm は textarea の keydown/keypress/keyup を event.key で解釈する
// （keyCode のみでは keysym が決まらない）。
const EVDEV_TO_KEY = (() => {
  const table = {
    1: ['Escape', 'Escape', 27], 14: ['Backspace', 'Backspace', 8],
    15: ['Tab', 'Tab', 9], 28: ['Enter', 'Enter', 13],
    57: [' ', 'Space', 32], 12: ['-', 'Minus', 189],
    13: ['=', 'Equal', 187], 26: ['[', 'BracketLeft', 219],
    27: [']', 'BracketRight', 221], 39: [';', 'Semicolon', 186],
    40: ["'", 'Quote', 222], 41: ['`', 'Backquote', 192],
    43: ['\\', 'Backslash', 220], 51: [',', 'Comma', 188],
    52: ['.', 'Period', 190], 53: ['/', 'Slash', 191],
    42: ['Shift', 'ShiftLeft', 16], 54: ['Shift', 'ShiftRight', 16],
    29: ['Control', 'ControlLeft', 17],
    97: ['Control', 'ControlRight', 17],
    56: ['Alt', 'AltLeft', 18], 100: ['Alt', 'AltRight', 18],
    58: ['CapsLock', 'CapsLock', 20],
    103: ['ArrowUp', 'ArrowUp', 38], 108: ['ArrowDown', 'ArrowDown', 40],
    105: ['ArrowLeft', 'ArrowLeft', 37],
    106: ['ArrowRight', 'ArrowRight', 39],
    102: ['Home', 'Home', 36], 107: ['End', 'End', 35],
    104: ['PageUp', 'PageUp', 33], 109: ['PageDown', 'PageDown', 34],
    110: ['Insert', 'Insert', 45], 111: ['Delete', 'Delete', 46]
  }
  const digits = '1234567890'
  for (let i = 0; i < digits.length; i++) {
    table[2 + i] = [digits[i], `Digit${digits[i]}`,
      digits[i] === '0' ? 48 : 48 + i + 1]
  }
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  const starts = [16, 30, 44]
  rows.forEach((row, r) => [...row].forEach((ch, i) => {
    table[starts[r] + i] = [ch, `Key${ch.toUpperCase()}`,
      ch.toUpperCase().charCodeAt(0)]
  }))
  for (let i = 1; i <= 12; i++) {
    table[i <= 10 ? 58 + i : 76 + i] = [`F${i}`, `F${i}`, 111 + i]
  }
  return table
})()

function resizeJavaWindow(state, win, width, height) {
  const backend = state.module?.x11WasmBackend
  const xid = Number(win?.getAttribute?.('data-x11-wasm-xid'))
  if (backend?.configureWindowManager == null || !xid) return 0
  return backend.configureWindowManager(xid, 0, 0,
    Math.round(width), Math.round(height), 4 | 8)
}

function enableCopyMode(state, compositor, log) {
  const root = state.root
  if (state.copyMode) return
  state.copyMode = true
  root.style.opacity = '0'
  root.style.pointerEvents = 'none'
  const surfaces = new Map()
  state.copySurfaces = surfaces
  const tmp = document.createElement('canvas')
  const dispatchMouse = (canvas, type, localX, localY, button = 0) => {
    const rect = canvas.getBoundingClientRect()
    const init = {
      bubbles: true, cancelable: true, button,
      buttons: type.endsWith('down') ? 1 : 0,
      clientX: rect.left + localX, clientY: rect.top + localY
    }
    canvas.dispatchEvent(new PointerEvent(
      type.replace('mouse', 'pointer'), { ...init, pointerId: 1 }))
    canvas.dispatchEvent(new MouseEvent(type, init))
  }
  const sync = () => {
    for (const el of root.querySelectorAll('canvas, textarea')) {
      el.style.pointerEvents = 'none'
    }
    const byParent = new Map()
    for (const canvas of root.querySelectorAll('canvas')) {
      let win = canvas.parentElement
      if (win == null || win === root) continue
      while (win.parentElement !== root) win = win.parentElement
      if (getComputedStyle(win).display === 'none') continue
      byParent.set(win, canvas)
    }
    for (const [win, entry] of surfaces) {
      if (!byParent.has(win)) {
        compositor.removeSurface(entry.surface)
        surfaces.delete(win)
      }
    }
    let index = 0
    let changed = false
    for (const [win, canvas] of byParent) {
      index++
      if (canvas.width === 0 || canvas.height === 0) continue
      let entry = surfaces.get(win)
      const rootRect = root.getBoundingClientRect()
      const rect = canvas.getBoundingClientRect()
      const javaX = Math.round(rect.left - rootRect.left)
      const javaY = Math.round(rect.top - rootRect.top)
      if (entry == null) {
        const surface = compositor.createInternalSurface()
        entry = { surface, canvas, win, prevPixels: null,
          javaX, javaY, placed: false }
        surface.inputHandler = {
          motion: (x, y) =>
            dispatchMouse(entry.canvas, 'mousemove', x, y, 0),
          button: (button, pressed, x, y) => dispatchMouse(
            entry.canvas, pressed ? 'mousedown' : 'mouseup', x, y,
            button === 0x111 ? 1 : button === 0x112 ? 2 : 0),
          key: (evdev, pressed, modifiers) => {
            const target = root.querySelector('textarea')
            if (target == null) return
            // 実クリックでは display canvas へ DOM フォーカスが移り、
            // Java 側 textarea が blur して input context が外れる
            // （単一 Swing ウィンドウでキーが届かない原因、2026-12-16
            // 実測）。キー配送前に Java 入力要素へ戻す。
            if (document.activeElement !== target) {
              target.focus({ preventScroll: true })
            }
            const [key, code, keyCode] = EVDEV_TO_KEY[evdev] ??
              ['Unidentified', '', 0]
            const init = {
              bubbles: true, cancelable: true, key, code, keyCode,
              which: keyCode, charCode: pressed && key.length === 1
                ? key.charCodeAt(0) : 0,
              shiftKey: (modifiers & 1) !== 0,
              ctrlKey: (modifiers & 4) !== 0,
              altKey: (modifiers & 8) !== 0
            }
            target.dispatchEvent(new KeyboardEvent(
              pressed ? 'keydown' : 'keyup', init))
            if (pressed && key.length === 1 &&
                !init.ctrlKey && !init.altKey) {
              const backend = state.module?.x11WasmBackend
              // entry.win の xid は FocusProxy のもので、flushInputText
              // 宛先にすると単一 Swing ウィンドウではキーが届かない
              // （2026-12-16 実測）。実フレームへ配送する。
              const xid = backend?.focusedWindow?.xid ??
                backend?.focusedWindow ??
                backend?.inputContextWindow?.xid ??
                backend?.inputContextWindow ??
                Number(win.getAttribute('data-x11-wasm-xid'))
              if (backend?.flushInputText) {
                backend.flushInputText(key, xid)
              } else {
                target.value += key
                target.dispatchEvent(new InputEvent('input', {
                  bubbles: true, inputType: 'insertText', data: key
                }))
              }
            }
          }
        }
        surface.onCloseRequest = () => {
          const xid = Number(win.getAttribute('data-x11-wasm-xid'))
          const backend = state.module?.x11WasmBackend
          const result = backend?.requestWindowClose?.(xid)
          log(`java copy: close request xid=${xid} result=${result}`)
        }
        surface.onResizeRequest = (width, height, dragging) => {
          entry.pendingResize = { width, height, dragging }
          state.copySync?.()
        }
        surfaces.set(win, entry)
        changed = true
        // 新規ウィンドウ生成として表示タブを立ち上げる（第5段階の
        // ライフサイクル: 既存ウィンドウの commit では開き直さない）
        compositor.notifyWindowMapped(surface, { force: true })
        log(`java copy: surface for canvas ${canvas.width}x${canvas.height}`)
      }
      entry.canvas = canvas
      const surface = entry.surface
      const title = win.getAttribute('data-x11-wasm-icon-name') ||
        win.getAttribute('data-x11-wasm-title')
      if (title) surface.title = title
      else if (!surface.title) surface.title = `Java window ${index}`
      if (!entry.placed) {
        surface.x = javaX
        surface.y = javaY + (compositor.decorations ? 24 : 0)
        entry.placed = true
      } else if (javaX !== entry.javaX || javaY !== entry.javaY) {
        surface.x += javaX - entry.javaX
        surface.y += javaY - entry.javaY
        changed = true
      }
      entry.javaX = javaX
      entry.javaY = javaY
      const titleH = compositor.decorations ? 24 : 0
      let wantW = null
      let wantH = null
      if (surface.fullscreen) {
        wantW = compositor.width
        wantH = compositor.height
      } else if (surface.maximized) {
        wantW = compositor.width
        wantH = compositor.height - titleH
      } else if (entry.wasMaximized && entry.restoreW != null) {
        wantW = entry.restoreW
        wantH = entry.restoreH
      } else if (entry.pendingResize != null) {
        wantW = entry.pendingResize.width
        wantH = entry.pendingResize.height
        if (!entry.pendingResize.dragging &&
            canvas.width === wantW && canvas.height === wantH) {
          entry.pendingResize = null
        }
      }
      if (wantW != null &&
          canvas.width === wantW && canvas.height === wantH) {
        entry.lastResizeSent = null
      }
      if (wantW != null &&
          (canvas.width !== wantW || canvas.height !== wantH)) {
        if (!surface.maximized && !surface.fullscreen) {
          entry.restoreW = null
          entry.restoreH = null
        } else if (entry.restoreW == null) {
          entry.restoreW = canvas.width
          entry.restoreH = canvas.height
        }
        const sentKey = `${wantW}x${wantH}`
        if (entry.lastResizeSent !== sentKey) {
          entry.lastResizeSent = sentKey
          const r = resizeJavaWindow(state, win, wantW, wantH)
          log(`java copy: resize -> ${wantW}x${wantH} result=${r}`)
        }
        changed = true
      }
      entry.wasMaximized = surface.maximized || surface.fullscreen
      if (surface.width !== canvas.width ||
          surface.height !== canvas.height) changed = true
      surface.width = canvas.width
      surface.height = canvas.height
      surface.mapped = true
      tmp.width = canvas.width
      tmp.height = canvas.height
      const tctx = tmp.getContext('2d', { willReadFrequently: true })
      tctx.drawImage(canvas, 0, 0)
      const pixels =
        tctx.getImageData(0, 0, canvas.width, canvas.height).data
      let same = entry.prevPixels != null &&
        entry.prevPixels.length === pixels.length
      if (same) {
        const prev = entry.prevPixels
        for (let i = 0; i < pixels.length; i++) {
          if (pixels[i] !== prev[i]) { same = false; break }
        }
      }
      if (!same) {
        surface.pixels = pixels
        surface.damageRects = null
        entry.prevPixels = pixels
        changed = true
      }
    }
    if (changed) compositor.requestPresent()
    return changed
  }
  state.copyStats = { syncs: 0, presents: 0, diffSkips: 0 }
  const countedSync = () => {
    state.copyStats.syncs++
    const changed = sync()
    if (changed) state.copyStats.presents++
    else state.copyStats.diffSkips++
    return changed
  }
  let delay = 33
  const tick = () => {
    if (!state.copyMode) return
    const changed = countedSync()
    delay = changed ? 33 : Math.min(delay * 2, 500)
    state.copyTimer = setTimeout(tick, delay)
    state.copyDelay = delay
  }
  state.copySync = sync
  sync()
  state.copyTimer = setTimeout(tick, delay)
  log('java copy mode: on (adaptive poll 33-500ms, diff detect)')
}

function disableCopyMode(state, compositor, log) {
  if (!state.copyMode) return
  state.copyMode = false
  clearTimeout(state.copyTimer)
  if (compositor != null && state.copySurfaces != null) {
    for (const entry of state.copySurfaces.values()) {
      compositor.removeSurface(entry.surface)
    }
    state.copySurfaces.clear()
  }
  log('java copy mode: off')
}
