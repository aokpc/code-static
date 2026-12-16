// C/WASI 実行 Worker。wasm バイナリを共有 VFS 上で実行する。
// 移管時差分（docs/async-vfs-migration.md §1.3）: 表示基盤は第5段階のため
// display/transport.js への依存を除去し display: null で起動する。
// 表示チャネル付き実行は第5段階で有効化する。
import { createWasiImports, WasiExit } from '../runtimes/wasi.js'
import { onInit } from './guest.js'

onInit(async (guest) => {
  let exitCode = 0
  const { imports, ttyImports, displayImports, spawnImports, setMemory,
    setTerminalSize } = createWasiImports({
      fsSync: guest.fsSync,
      args: guest.argv,
      env: guest.env,
      cwd: guest.cwd,
      stdin: guest.stdin,
      stdout: guest.stdout,
      stderr: guest.stderr,
      onExit: (code) => { exitCode = code },
      spawn: guest.spawnClient,
      pid: guest.pid,
      tty: {
        isTty: guest.stdinIsTty,
        cols: guest.terminalSize?.cols,
        rows: guest.terminalSize?.rows,
        onTermiosChange: (state) => guest.postTermios(state)
      },
      // 表示は第5段階まで無効（移管時差分、上記参照）
      display: null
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
