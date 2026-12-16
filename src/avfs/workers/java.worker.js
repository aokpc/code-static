// Java (OpenJDK 21 Zero/Emscripten) Worker。
// EXIT_RUNTIME のため 1 Worker = 1 実行。再利用不可（reusable:false）で、
// warm pool は資産の事前取得（prewarm）だけを行う。
// options.javaScriptUrl: openjdk21.js の URL（必須、同一オリジン
// public/openjdk21/。取得・SHA-256照合はメイン側 ensureJavaAssets）
// headless（DISPLAY=''）と GUI（xwayland）の両対応。GUI は
// msg.displayPort で X プロトコルバイト列を main thread の
// XWayland シムへ中継する（kill 可能）。copy/overlay はページ
// main thread 経路（src/avfs/display/java-gui.js）のまま。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import { loadJavaRuntime, prefetchJavaAssets } from '../runtimes/java.js'

let runtime = null
// stdin は runtime 起動前に届くことがあるためキューして後で流す。
// _jvm_stdin_write のシグネチャは (ptr, len) で、リングバッファが
// 満杯の場合は書けたバイト数を返す（openjdk21-web.js の pumpStdin 参照）。
const stdinQueue = []
let stdinClosed = false
let stdinReady = false
function pumpStdin() {
  if (!stdinReady || runtime?.module == null) return
  const M = runtime.module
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
function queueStdin(data) {
  const bytes = typeof data === 'string'
    ? new TextEncoder().encode(data) : new Uint8Array(data)
  if (bytes.length) stdinQueue.push(bytes)
  pumpStdin()
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  if (msg.type === 'prewarm') {
    try {
      const bytes = await prefetchJavaAssets(msg.options?.javaScriptUrl)
      self.postMessage({ type: 'warm-ready', heapBytes: 0, prefetchedBytes: bytes })
    } catch (e) {
      self.postMessage({ type: 'warm-ready', heapBytes: 0, error: String(e) })
    }
    return
  }
  if (msg.type === 'stdin') {
    queueStdin(msg.data)
    return
  }
  if (msg.type === 'stdin-close') {
    stdinClosed = true
    pumpStdin()
    return
  }
  if (msg.type !== 'init') return

  const stdout = (line) => self.postMessage({ type: 'stdout', data: line + '\n' })
  const stderr = (line) => self.postMessage({ type: 'stderr', data: line + '\n' })
  const cwd = msg.cwd ?? '/home/user/workspace'
  const fsSync = new SyncFsClient(msg.sab, cwd)
  // 非同期ポートは現状未使用だが、セッション寿命のため保持する
  const fsAsync = new AsyncFsClient(msg.fsPort, cwd)
  void fsAsync
  let code = 0
  try {
    if (msg.options?.progressMessage != null) {
      self.postMessage(
        { type: 'progress', message: msg.options.progressMessage })
    }
    runtime = await loadJavaRuntime({
      scriptUrl: msg.options?.javaScriptUrl,
      fsSync,
      cwd,
      env: msg.env ?? {},
      print: stdout,
      printErr: stderr,
      pthreadPoolSize: msg.options?.pthreadPoolSize,
      initialMemory: msg.options?.initialMemory,
      maxHeap: msg.options?.maxHeap,
      // javaFS:false + mounts に /java を含めると JRE 展開を省ける
      // （共有 VFS へ JRE イメージ事前配置が前提）
      javaFS: msg.options?.javaFS,
      mounts: msg.options?.mounts ?? [{ path: '/home' }, { path: '/tmp' }],
      mmap: msg.options?.mmap,
      scriptSha256: msg.options?.javaScriptSha256,
      display: msg.displayPort != null
        ? {
            port: msg.displayPort,
            width: msg.options?.displayWidth,
            height: msg.options?.displayHeight
          }
        : null
    })
    runtime.module._jvm_enable_ring_buffer_stdin?.()
    stdinReady = true
    if (msg.stdinData != null) {
      // stdinData は manager の legacy メッセージでも二重に届くため、
      // キューが空の場合のみここで流す
      if (stdinQueue.length === 0 && !stdinClosed) queueStdin(msg.stdinData)
      stdinClosed = true
    }
    pumpStdin()
    let argv = msg.argv ?? []
    if (msg.code != null && argv.length === 0) {
      const className = msg.options?.className ?? 'Main'
      const path = `${cwd}/${className}.java`
      fsSync.writeFile(path, new TextEncoder().encode(msg.code))
      argv = [path]
    }
    code = await runtime.run(argv)
  } catch (e) {
    stderr(String(e?.stack ?? e?.message ?? e))
    code = 1
  } finally {
    self.postMessage({
      type: 'exit', code,
      heapBytes: runtime?.heapBytes() ?? 0,
      timings: runtime?.timings ?? null,
      reusable: false
    })
  }
})
