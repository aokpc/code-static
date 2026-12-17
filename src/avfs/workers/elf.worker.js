// Linux ELF（blink fork）Worker（移行第2段階）。
//
// モジュール取得先は options.elfModuleUrl（tools.ts が同一オリジンへ
// 移管した blink fork 資産 public/blink-fork/index.mjs を渡す）。
// ゲスト FS は mountPath '/' で共有 VFS 全体を指すため、
// /home/user/workspace も /usr（rootfs overlay）も実パスのまま見える。
// 実行ファイルは protectedPath で自プロセスからの上書きを止め、
// 他プロセスからの上書きはデーモン側保護（ETXTBSY/EBUSY）が止める。
import { runElf } from '../runtimes/elf.js'
import { SabRingReader, SabRingWriter } from '../display/transport.js'
import { onInit } from './guest.js'

// 表示チャネル（移行第5段階）: ゲストの AF_UNIX connect
// （Wayland: /run/user/1000/wayland-0、X11: /tmp/.X11-unix/X0）を
// SAB リングでメインスレッドのコンポジタ / XWayland シムへ橋渡しする。
// SCM_RIGHTS で渡された memfd は、内容を SAB へコピーして制御ポート
// 経由でメイン側へ登録し、ack を待ってからワイヤバイト列を流す
// （create_pool より登録が先に届くことを保証するため）。
// memfd への描画は pwrite 経路前提（MAP_SHARED mmap の copy-back は
// 未対応。docs/async-vfs-migration.md 第5段階節）。
function createDisplayHosts(guest, getEmulator) {
  const display = guest.display
  if (display == null) return null
  const ackSab = new SharedArrayBuffer(4)
  const ackView = new Int32Array(ackSab)
  let ackSeq = 0
  const buffers = new Map() // `${kind}:${fd}` -> {sab, view}
  const memfds = { wayland: new Set(), x: new Set() }
  const syncBuffers = (kind) => {
    const emulator = getEmulator()
    if (emulator?.memfdView == null || display.port == null) return
    for (const fd of memfds[kind]) {
      const view = emulator.memfdView(fd)
      if (view == null || view.length === 0) continue
      const key = `${kind}:${fd}`
      let entry = buffers.get(key)
      if (entry == null || entry.sab.byteLength < view.length) {
        entry = {
          sab: new SharedArrayBuffer(view.length),
          view: null
        }
        entry.view = new Uint8Array(entry.sab)
        buffers.set(key, entry)
      }
      entry.view.set(view)
      const seq = ++ackSeq
      display.port.postMessage({
        type: 'register-buffer', kind, handle: fd,
        sab: entry.sab, ackSab, seq
      })
      // メイン側の登録完了を待つ（タイムアウト時はそのまま流す）
      const deadline = Date.now() + 2000
      while (Atomics.load(ackView, 0) < seq && Date.now() < deadline) {
        Atomics.wait(ackView, 0, Atomics.load(ackView, 0),
          Math.max(1, deadline - Date.now()))
      }
    }
  }
  const host = (kind, channel) => ({
    path: kind === 'wayland'
      ? '/run/user/1000/wayland-0'
      : '/tmp/.X11-unix/X0',
    onConnect: ({ endpoint }) => {
      const writer = new SabRingWriter(channel.c2s)
      const reader = new SabRingReader(channel.s2c)
      let closed = false
      ;(async () => {
        while (!closed) {
          await reader.waitReadable()
          const chunk = reader.readAvailable()
          if (chunk.length > 0) endpoint.send(chunk)
          if (reader.closed && reader.available === 0) break
        }
      })()
      endpoint.onAncillary((fds) => {
        for (const fd of fds) memfds[kind].add(fd)
        syncBuffers(kind)
      })
      endpoint.onData((bytes) => {
        syncBuffers(kind)
        writer.write(bytes)
      })
      endpoint.onClose(() => {
        closed = true
        writer.close()
      })
    }
  })
  const hosts = [host('wayland', display.channel)]
  if (display.xChannel != null) hosts.push(host('x', display.xChannel))
  return hosts
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

onInit(async (guest) => {
  const url = guest.options.elfModuleUrl
  if (url == null) {
    throw new Error('elfModuleUrl is required (blink fork asset URL)')
  }
  let emulator = null
  let stderrChecked = false
  let stderrHead = new Uint8Array(0)
  guest.onTerminalResize((cols, rows) => {
    emulator?.setTerminalSize?.(cols, rows)
  })
  const { code } = await runElf({
    // blink fork は既定モード（NASM）で生成時にリンカ資産
    // （gnu-ld.elf 約2.8MB）を読み込む。ELF 実行ではアセンブル
    // 機能を使わないため、資産を持たないモードを注入して
    // public/blink-fork/ の同梱を最小 subset に保つ
    // （アセンブル機能はこの経路では使えない）。
    loadModule: async () => {
      const mod = await import(url)
      return {
        ...mod,
        createX86Emulator: async (options = {}) => {
          const emulator = await mod.createX86Emulator({
            ...options,
            mode: options.mode ?? { id: 'elf-only', binaries: {} }
          })
          // blink fork のローダは PT_INTERP（/lib64/ld-linux）を
          // 最初のゲスト命令の前に開いて mmap する。mountPath '/'
          // では /lib・/lib64 が capability（rootfs overlay）側に
          // 解決され、命令シリアルが無く、mmap もできないため
          // 動的リンク ELF が load-fail になる（実測）。同梱 glibc
          // の配置先である lib / lib64 を MEMFS 側へ shadow し、
          // systemFiles（同梱 glibc）が MEMFS に入るようにする。
          // ゲストから見える /lib・/lib64 は同梱 glibc 専用になり、
          // apt 導入物は /usr/lib 経由（LD_LIBRARY_PATH 先頭）で
          // 解決される。startProgram（ローダ起動のみ。ゲスト命令
          // は run スライス側）はホスト操作として包む。
          const runtime = emulator.runtime
          if (runtime?.startProgram != null) {
            const startProgram = runtime.startProgram.bind(runtime)
            runtime.startProgram = (method) => {
              if (runtime.projectMount == null) return startProgram(method)
              runtime.projectMount.shadowRootEntry('lib')
              runtime.projectMount.shadowRootEntry('lib64')
              return runtime.projectMount.withHostOperation(() =>
                startProgram(method))
            }
          }
          return emulator
        }
      }
    },
    elfBytes: guest.elfBytes,
    args: guest.argv,
    env: guest.env,
    fsSync: guest.fsSync,
    root: '/',
    cwd: guest.cwd,
    mountPath: '/',
    stdin: guest.stdin,
    // バイナリ stdout/stderr を文字列化せずそのまま送る
    // （パイプラインの下流へバイト列のまま流れる）
    stdout: {
      write: (bytes) => {
        const data = bytes instanceof Uint8Array ? bytes.slice() : bytes
        self.postMessage({ type: 'stdout', data }, [data.buffer])
      }
    },
    stderr: {
      write: (bytes) => {
        // runElf の missing libraries 警告は同梱 glibc 基準で、
        // apt 導入ライブラリ（/usr/lib）が実際には解決できる場合も
        // 出るため、最初の1行だけ落とす
        let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        if (!stderrChecked) {
          stderrHead = concatBytes(stderrHead, data)
          const newline = stderrHead.indexOf(0x0a)
          if (newline === -1 && stderrHead.length < 4096) return
          stderrChecked = true
          const line = new TextDecoder().decode(
            stderrHead.subarray(0, newline === -1 ? stderrHead.length : newline))
          data = line.startsWith('missing libraries:')
            ? stderrHead.subarray(newline + 1)
            : stderrHead
          stderrHead = new Uint8Array(0)
          if (data.length === 0) return
        }
        const copy = data.slice()
        self.postMessage({ type: 'stderr', data: copy }, [copy.buffer])
      }
    },
    terminalSize: guest.terminalSize,
    onTermiosChange: (event) => guest.postTermios({ type: 'termios', ...event }),
    // 基本ファイル（/etc/passwd・terminfo 等）はデーモンの rootfs
    // overlay 下層が持つため、ここでは systemFiles を追加しない。
    // 同梱 glibc は fork 側が bundledSystemFiles として配置する。
    protectedPath: guest.options.protectedPath ?? null,
    unixSocketHosts: createDisplayHosts(guest, () => emulator),
    onEmulator: (emu) => {
      emulator = emu
    },
    spawnClient: guest.spawnClient,
    netClient: guest.netClient
  })
  if (!stderrChecked && stderrHead.length > 0) {
    const copy = stderrHead.slice()
    self.postMessage({ type: 'stderr', data: copy }, [copy.buffer])
  }
  return code
})
