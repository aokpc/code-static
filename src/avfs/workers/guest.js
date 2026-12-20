// ゲスト Worker 共通ブートストラップ。
// init メッセージで SAB 同期チャネルと非同期ポートを受け取り、
// SyncFsClient / AsyncFsClient を組み立てる。
// stdin は SAB リングバッファ（msg.stdinSab）経由の対話入力が基本で、
// stdinData のみが渡された場合は従来どおり固定バイト列として読める。
import { AsyncFsClient, SyncFsClient } from '../vfs/clients.js'
import { StdinReader } from '../vfs/protocol.js'
import { SpawnClient } from '../process/spawn.js'
import { NetClient } from '../net/sockets.js'

export function onInit(handler) {
  let resizeHandler = null
  self.addEventListener('message', async (event) => {
    const msg = event.data
    if (msg.type === 'terminal-resize') {
      resizeHandler?.(msg.cols, msg.rows)
      return
    }
    if (msg.type !== 'init') return
    const fsSync = new SyncFsClient(msg.sab, msg.cwd)
    const fsAsync = new AsyncFsClient(msg.fsPort, msg.cwd)
    let stdin
    if (msg.stdinSab != null) {
      const reader = new StdinReader(msg.stdinSab)
      stdin = {
        read: (length) => reader.read(length),
        readAvailable: (length) => reader.readAvailable(length),
        readTimed: (length, opts) => reader.readTimed(length, opts),
        get available() { return reader.available },
        get eof() { return reader.eof },
        close: () => reader.close()
      }
    } else {
      const stdinBytes = msg.stdinData == null ? new Uint8Array(0)
        : typeof msg.stdinData === 'string' ? new TextEncoder().encode(msg.stdinData)
        : new Uint8Array(msg.stdinData)
      let stdinOffset = 0
      stdin = {
        read(length) {
          const chunk = stdinBytes.slice(stdinOffset, stdinOffset + length)
          stdinOffset += chunk.length
          return chunk
        },
        readAvailable(length) { return this.read(length) },
        // 固定バイト列は即時返却できるため VMIN/VTIME 待ちは不要
        readTimed(length) { return this.read(length) },
        get available() { return stdinBytes.length - stdinOffset },
        get eof() { return stdinOffset >= stdinBytes.length },
        close() {}
      }
    }
    const guest = {
      pid: msg.pid,
      argv: msg.argv ?? [],
      cwd: msg.cwd ?? '/',
      env: msg.env ?? {},
      code: msg.code,
      wasmBytes: msg.wasmBytes,
      elfBytes: msg.elfBytes,
      options: msg.options ?? {},
      stdinIsTty: msg.stdinIsTty ?? false,
      stdoutIsTty: msg.stdoutIsTty ?? msg.stdinIsTty ?? false,
      stderrIsTty: msg.stderrIsTty ?? msg.stdinIsTty ?? false,
      terminalSize: msg.terminalSize ?? null,
      display: msg.displayChannel != null
        ? {
            channel: msg.displayChannel,
            buffers: msg.displayBuffers ?? [],
            xChannel: msg.displayXChannel ?? null,
            port: msg.displayPort ?? null
          }
        : null,
      onTerminalResize(fn) { resizeHandler = fn },
      postTermios(state) { self.postMessage(state) },
      fsSync,
      fsAsync,
      netClient: msg.netSab != null
        ? new NetClient({ sab: msg.netSab, slots: msg.netSlots ?? [] })
        : null,
      // exec / posix_spawn 委譲（ProcessManager が発行した場合のみ）
      spawnClient: msg.spawnSab != null
        ? new SpawnClient({
            sab: msg.spawnSab, pipes: msg.spawnPipes ?? [],
            cwd: msg.cwd ?? '/', env: msg.env ?? {}
          })
        : null,
      stdin,
      stdout: {
        write(data) {
          const text = typeof data === 'string'
            ? data : new TextDecoder().decode(data)
          self.postMessage({ type: 'stdout', data: text })
        },
        // バイナリ出力（パイプライン段等）は文字列化せずそのまま送る。
        // ProcessManager 側が Uint8Array として配送する。
        writeBytes(data) {
          self.postMessage({
            type: 'stdout',
            data: data instanceof Uint8Array ? data : new Uint8Array(data)
          })
        }
      },
      stderr: {
        write(data) {
          const text = typeof data === 'string'
            ? data : new TextDecoder().decode(data)
          self.postMessage({ type: 'stderr', data: text })
        },
        writeBytes(data) {
          self.postMessage({
            type: 'stderr',
            data: data instanceof Uint8Array ? data : new Uint8Array(data)
          })
        }
      },
      exit(code = 0) {
        self.postMessage({ type: 'exit', code })
      }
    }
    try {
      const code = await handler(guest)
      guest.exit(typeof code === 'number' ? code : 0)
    } catch (e) {
      guest.stderr.write(`${e?.stack ?? e}\n`)
      guest.exit(1)
    }
  })
}
