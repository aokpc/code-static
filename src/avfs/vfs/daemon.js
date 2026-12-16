// VFS デーモン: AsyncVFS を所有し、同期 SAB チャネルと非同期ポートの
// 両方へ同じ操作列を公開する。セッションごとに ACL grants を持つ。
import { serializeError } from './errors.js'
import { serveSyncChannel } from './protocol.js'

const BINARY_RESULT_OPS = new Set(['pread', 'read', 'readFile'])
const BINARY_ARG_OPS = new Set(['pwrite', 'write'])

/** 1要求を処理する。戻り値 {json, binary}。 */
export async function dispatch(vfs, session, request, binary, watchSink) {
  const { op, args } = request
  try {
    if (op === 'watch') {
      const [path, options, watchId] = args
      const unwatch = vfs.watch(session, path, options, (event) => {
        watchSink?.(watchId, event)
      })
      session.__watchers ??= new Map()
      session.__watchers.set(watchId, unwatch)
      return { json: { ok: true, result: null }, binary: null }
    }
    if (op === 'unwatch') {
      session.__watchers?.get(args[0])?.()
      session.__watchers?.delete(args[0])
      return { json: { ok: true, result: null }, binary: null }
    }
    const fn = vfs[op]
    if (typeof fn !== 'function' || op.startsWith('#')) {
      const e = new Error(`ENOSYS: ${op}`)
      e.code = 'ENOSYS'
      throw e
    }
    const callArgs = BINARY_ARG_OPS.has(op) ? [...args, binary] : args
    const result = await fn.call(vfs, session, ...callArgs)
    if (BINARY_RESULT_OPS.has(op)) {
      return { json: { ok: true, result: null }, binary: result }
    }
    return { json: { ok: true, result: result ?? null }, binary: null }
  } catch (e) {
    return { json: { ok: false, error: serializeError(e) }, binary: null }
  }
}

export class VfsDaemon {
  #vfs
  constructor(vfs) {
    this.#vfs = vfs
  }

  get vfs() { return this.#vfs }

  /** 同期ゲスト用 SAB チャネルを接続する。切断関数を返す。 */
  attachSyncChannel(sab, grants) {
    const session = this.#vfs.createSession(grants)
    const stop = serveSyncChannel(sab, (req, bin) =>
      dispatch(this.#vfs, session, req, bin, null))
    return async () => {
      stop()
      await this.#vfs.closeSession(session)
    }
  }

  /** 非同期ポート（MessagePort 互換）を接続する。切断関数を返す。 */
  attachPort(port, grants) {
    const session = this.#vfs.createSession(grants)
    const onMessage = async (event) => {
      const msg = event.data ?? event
      const { json, binary } = await dispatch(
        this.#vfs, session, msg, msg.binary,
        (watchId, watchEvent) => {
          port.postMessage({ type: 'watch-event', watchId, event: watchEvent })
        })
      const reply = { id: msg.id, ok: json.ok, result: json.result, error: json.error, binary }
      const transfer = binary instanceof Uint8Array && binary.byteOffset === 0 &&
        binary.buffer.byteLength === binary.byteLength ? [binary.buffer] : []
      port.postMessage(reply, transfer)
    }
    if (typeof port.addEventListener === 'function') {
      port.addEventListener('message', onMessage)
      port.start?.()
    } else {
      port.onmessage = onMessage
    }
    return async () => {
      if (typeof port.removeEventListener === 'function') {
        port.removeEventListener('message', onMessage)
      }
      await this.#vfs.closeSession(session)
    }
  }
}
