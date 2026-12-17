// C/WASI 実行 Worker。wasm バイナリを共有 VFS 上で実行する。
import { createWasiImports, WasiExit } from '../runtimes/wasi.js'
import { sabClientEndpoint } from '../display/transport.js'
import { onInit } from './guest.js'

onInit(async (guest) => {
  let exitCode = 0
  const { imports, ttyImports, displayImports, spawnImports, netImports,
    setMemory, setTerminalSize } = createWasiImports({
      fsSync: guest.fsSync,
      args: guest.argv,
      env: guest.env,
      cwd: guest.cwd,
      stdin: guest.stdin,
      stdout: guest.stdout,
      stderr: guest.stderr,
      onExit: (code) => { exitCode = code },
      spawn: guest.spawnClient,
      net: guest.netClient,
      pid: guest.pid,
      tty: {
        isTty: guest.stdinIsTty,
        stdoutIsTty: guest.stdoutIsTty,
        stderrIsTty: guest.stderrIsTty,
        cols: guest.terminalSize?.cols,
        rows: guest.terminalSize?.rows,
        onTermiosChange: (state) => guest.postTermios(state)
      },
      display: guest.display != null
        ? {
            endpoint: sabClientEndpoint(guest.display.channel),
            buffers: guest.display.buffers,
            arena: guest.display.channel.arena ?? null,
            arenas: guest.display.channel.arenas ?? null
          }
        : null
    })
  guest.onTerminalResize(setTerminalSize)
  // shared imported memory でリンクされたゲスト（ゼロコピー pool 用）
  // には、arena が持つ WebAssembly.Memory を env.memory として渡す。
  const channel = guest.display?.channel
  const sharedMemory = channel?.arena?.memory ??
    channel?.arenas?.find((a) => a.memory != null)?.memory ?? null
  const { instance } = await WebAssembly.instantiate(
    guest.wasmBytes, {
      wasi_snapshot_preview1: imports,
      avfs_tty: ttyImports,
      avfs_display: displayImports,
      avfs_spawn: spawnImports,
      avfs_net: netImports,
      ...(sharedMemory != null ? { env: { memory: sharedMemory } } : {})
    })
  setMemory(instance.exports.memory ?? sharedMemory)
  try {
    instance.exports._start()
  } catch (e) {
    if (e instanceof WasiExit) return e.code
    throw e
  }
  return exitCode
})
