
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis)
const nativeSetInterval = globalThis.setInterval.bind(globalThis)
const nativeClearInterval = globalThis.clearInterval.bind(globalThis)
// avfs Node ゲスト側のホスト委譲クライアント。
//
// legacy node.worker と同じプロトコル（src/node/host-protocol.ts）で
// メインスレッドの NodeHostBridge へ委譲する:
// - http-listen / http-close: プレビュー SW への疑似サーバ登録
// - exec: シェルエンジンでのコマンド実行（組み込み・clang・npm 等。
//   spawn 委譲で解決できないコマンドのフォールバック）
// - 同期 exec: SAB + Atomics.wait（legacy child_process 同期版と同じ）
// メッセージの id はゲスト pid。nested Worker（fork 子）の
// メッセージは親 Worker が中継し、id で振り分ける（node.worker.js）。
//
// post(message, transfer?) は Worker の postMessage 相当。
// handleMessage(msg) はホストからの返信を処理し、対象なら true。

export const SYNC_HEADER_BYTES = 64

export function createHostClient({ post, runId }) {
  let seqCounter = 0
  const pending = new Map() // seq -> {resolve, reject, timer}
  const execs = new Map() // seq -> callbacks
  let httpRequestHandler = null
  let vscodeEventHandler = null

  function request(req, timeoutMs) {
    const seq = ++seqCounter
    return new Promise((resolve, reject) => {
      let timer = null
      if (timeoutMs != null && timeoutMs > 0) {
        timer = nativeSetTimeout(() => {
          pending.delete(seq)
          const err = new Error(`host request timeout: ${req.kind}`)
          err.code = 'ETIMEDOUT'
          reject(err)
        }, timeoutMs)
        timer.unref?.()
      }
      pending.set(seq, { resolve, reject, timer })
      post({ type: 'node-host-request', id: runId, request: { ...req, seq } })
    })
  }

  function handleMessage(msg) {
    if (msg == null || typeof msg.type !== 'string') return false
    if (msg.type === 'node-host-response') {
      const entry = pending.get(msg.seq)
      if (entry == null) return true
      pending.delete(msg.seq)
      if (entry.timer != null) nativeClearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.result)
      else {
        const err = new Error(msg.error ?? 'host request failed')
        if (msg.code != null) err.code = msg.code
        entry.reject(err)
      }
      return true
    }
    if (msg.type === 'node-host-event') {
      const callbacks = execs.get(msg.seq)
      if (callbacks == null) return true
      switch (msg.event) {
        case 'stdout': callbacks.onStdout?.(msg.data); break
        case 'stderr': callbacks.onStderr?.(msg.data); break
        case 'ipc': callbacks.onIpc?.(msg.message); break
        case 'disconnect': callbacks.onDisconnect?.(); break
        case 'error': {
          const err = new Error(
            typeof msg.message === 'string' ? msg.message : 'spawn failed')
          err.code = 'ENOENT'
          callbacks.onError?.(err)
          break
        }
        case 'exit':
          execs.delete(msg.seq)
          callbacks.onExit?.(msg.code ?? null, msg.signal ?? null)
          break
      }
      return true
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('node-vscode-')) {
      vscodeEventHandler?.(msg)
      return true
    }
    if (msg.type === 'node-http-request') {
      const reply = (response) => {
        post({
          type: 'node-http-response',
          id: runId,
          reqId: response.reqId,
          status: response.status,
          statusMessage: response.statusMessage,
          headers: response.headers,
          body: response.body
        })
      }
      if (httpRequestHandler != null) {
        httpRequestHandler(
          {
            serverId: msg.serverId,
            reqId: msg.reqId,
            method: msg.method,
            url: msg.url,
            headers: msg.headers ?? {},
            body: msg.body instanceof Uint8Array
              ? msg.body : new Uint8Array(msg.body ?? [])
          },
          reply)
      } else {
        reply({
          reqId: msg.reqId,
          status: 503,
          statusMessage: 'Service Unavailable',
          headers: [['Content-Type', 'text/plain; charset=utf-8']],
          body: new TextEncoder().encode('server not running')
        })
      }
      return true
    }
    return false
  }

  return {
    handleMessage,
    // Node拡張ホスト用: vscode API RPCの送受信口
    vscodePost(message) {
      post(message)
    },
    onVscodeEvent(handler) {
      vscodeEventHandler = handler
    },
    setHttpRequestHandler(handler) { httpRequestHandler = handler },
    /**
     * プレビュー SW へ疑似サーバを登録する。ホストが応答しない
     * （bridge 未接続）場合はタイムアウトでローカル限定に落とす。
     */
    async listen(serverId, port, host) {
      try {
        return await request(
          { kind: 'http-listen', serverId, port, host }, 5000)
      } catch (e) {
        if (e?.code === 'ETIMEDOUT') return { port, url: undefined }
        throw e
      }
    },
    async closeServer(serverId) {
      try {
        await request({ kind: 'http-close', serverId }, 5000)
      } catch {
        // 解除失敗は無視（プロセス終了時に bridge が掃除する）
      }
    },
    /**
     * シェル委譲でコマンドを実行する。
     * req: {command, args, shellCommand, cwd, env, input, fork}
     * callbacks: {onStdout, onStderr, onExit, onError, onIpc, onDisconnect}
     * 戻り値 handle: {writeStdin, closeStdin, kill, sendIpc, disconnect}
     */
    exec(req, callbacks) {
      const seq = ++seqCounter
      execs.set(seq, callbacks)
      post({
        type: 'node-host-request',
        id: runId,
        request: { kind: 'exec', seq, ...req }
      })
      return {
        writeStdin(data) {
          const bytes = typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data instanceof Uint8Array ? data : new Uint8Array(data)
          post({ type: 'node-host-stdin', id: runId, seq, data: bytes })
        },
        closeStdin() {
          post({ type: 'node-host-stdin', id: runId, seq, eof: true })
        },
        kill(signal = 'SIGTERM') {
          post({ type: 'node-host-kill', id: runId, seq, signal })
        },
        sendIpc(message) {
          post({ type: 'node-host-ipc', id: runId, seq, message })
        },
        disconnect() {
          post({
            type: 'node-host-ipc',
            id: runId,
            seq,
            message: { __browserIdeDisconnect: true }
          })
        }
      }
    },
    /**
     * 同期シェル委譲（SAB + Atomics.wait）。Worker 内でのみ可。
     * 戻り値 {status, signal, stdout, stderr, error, stdoutTruncated,
     * stderrTruncated}
     */
    runSync(req, { timeout, killSignal = 'SIGTERM', maxBuffer } = {}) {
      if (typeof SharedArrayBuffer === 'undefined') {
        const err = new Error(
          'ERR_NOT_SUPPORTED: 同期 child_process には ' +
          'SharedArrayBuffer が必要')
        err.code = 'ERR_NOT_SUPPORTED'
        throw err
      }
      const limit = maxBuffer ?? 1024 * 1024
      const sab = new SharedArrayBuffer(SYNC_HEADER_BYTES + 65536 + limit * 2)
      const seq = ++seqCounter
      post({
        type: 'node-host-request',
        id: runId,
        request: {
          kind: 'exec', seq, ...req, syncSab: sab, maxBuffer: limit
        }
      })
      const header = new Int32Array(sab, 0, 8)
      const waitResult = Atomics.wait(header, 0, 0, timeout)
      if (waitResult === 'timed-out') {
        post({ type: 'node-host-kill', id: runId, seq, signal: killSignal })
        Atomics.wait(header, 0, 0, 5000)
        if (Atomics.load(header, 0) === 0) {
          const err = new Error(`spawnSync ${req.command} ETIMEDOUT`)
          err.code = 'ETIMEDOUT'
          return {
            status: null, signal: killSignal,
            stdout: new Uint8Array(0), stderr: new Uint8Array(0),
            error: err
          }
        }
      }
      const metaLength = Atomics.load(header, 1)
      const stdoutLength = Atomics.load(header, 2)
      const stderrLength = Atomics.load(header, 3)
      const bytes = new Uint8Array(sab)
      const meta = JSON.parse(new TextDecoder().decode(
        bytes.slice(SYNC_HEADER_BYTES, SYNC_HEADER_BYTES + metaLength)))
      const stdout = bytes.slice(
        SYNC_HEADER_BYTES + metaLength,
        SYNC_HEADER_BYTES + metaLength + stdoutLength)
      const stderr = bytes.slice(
        SYNC_HEADER_BYTES + metaLength + stdoutLength,
        SYNC_HEADER_BYTES + metaLength + stdoutLength + stderrLength)
      let error
      if (meta.error != null) {
        error = new Error(meta.error)
        error.code = meta.errorCode
      } else if (meta.stdoutTruncated || meta.stderrTruncated) {
        error = new Error('spawnSync maxBuffer length exceeded')
        error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      }
      return {
        status: meta.code, signal: meta.signal, stdout, stderr, error,
        stdoutTruncated: meta.stdoutTruncated === true,
        stderrTruncated: meta.stderrTruncated === true
      }
    },
    killAll() {
      for (const seq of [...execs.keys()]) {
        post({ type: 'node-host-kill', id: runId, seq, signal: 'SIGTERM' })
      }
    }
  }
}
