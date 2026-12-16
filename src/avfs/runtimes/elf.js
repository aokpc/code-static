// Linux ELF（blink ベース @specy/x86）アダプタ。
//
// ProjectFileSystemCapability を、同一非同期FS基盤の同期クライアント
// （fsSync）背後で実装する。スナップショットは持たず、open / pread /
// pwrite 等をそのまま fsSync へ写すため、書き込みは即座に他プロセス
// から見える。
//
// fsSync は引数で受け取る（import しない）。前提メソッド:
//   stat(path,{follow}) / lstat(path) / readdir(path)
//   open(path,flags) -> handle / close / pread / pwrite / write
//   truncateHandle / fstat / unlink / rmdir / rename
//   mkdir / symlink / readlink / link / chmod / utimes / lock / unlock
// fork 版 blink（forks/blink）では capability が拡張され、mkdir /
// symlink / readlink / chmod / utimes / stat詳細 / 任意マウント先 /
// env が使える。未改造版では拡張操作は呼ばれない。
// エラーは Error で .code が errno 文字列であること。

function fsError(code, message) {
  const error = new Error(message ?? code)
  error.code = code
  return error
}

/** fsSync のエラーを .code 付き Error に正規化する。 */
function normalizeError(e) {
  if (e instanceof Error && typeof e.code === 'string') return e
  const code =
    e != null && typeof e === 'object' && typeof e.code === 'string'
      ? e.code
      : 'EIO'
  return fsError(code, e instanceof Error ? e.message : String(e))
}

/**
 * 絶対パスを正規化する。root より上へ出る `..` は EACCES。
 * 戻り値は先頭 `/` 付きの絶対パス（root 自体は `/`）。
 */
function normalizeGuestPath(path, cwd) {
  if (typeof path !== 'string' || path.includes('\0')) {
    throw fsError('EINVAL', `invalid path: ${String(path)}`)
  }
  const base = path.startsWith('/') ? [] : cwd.split('/').filter(Boolean)
  const parts = [...base]
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw fsError('EACCES', `path escapes root: ${path}`)
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** root（fsSync 側の絶対パス）を正規化する。 */
function normalizeRoot(root) {
  const parts = []
  for (const part of String(root).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw fsError('EINVAL', `invalid root: ${root}`)
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * @specy/x86 の ProjectFileSystemCapability 形を fsSync 背後で作る。
 *
 * ゲストパス解決:
 * - 絶対パスはゲスト `/` 基準で、fsSync 側では root 配下へ写す。
 *   例: root='/home/user', guest='/workspace/a.txt'
 *       -> fsSync '/home/user/workspace/a.txt'
 * - 相対パスは cwd（ゲスト絶対パス、既定 '/'）基準。
 * - `..` でゲスト `/` より上へ出ようとしたら EACCES。
 *
 * 注意: blink 側が capability へ渡すパスがマウント相対なのか
 * ゲスト絶対パスなのかは、@specy/x86 の版とマウント方法に依存する
 * （docs/elf-clang-adapters.md 参照）。ここでは上記の解決を前提とし、
 * 先頭 `/` の有無どちらでも同じ場所へ写るようにしてある
 * （相対パスは cwd 基準になる点だけが違う）。
 */
export function createBlinkCapability(
  fsSync,
  { root = '/', cwd = '/', mountPath = null } = {}
) {
  const hostRoot = normalizeRoot(root)
  const guestCwd = normalizeGuestPath(cwd, '/')
  let nextFd = 10
  // capability fd -> { handle, append, path }
  const fds = new Map()

  const resolve = (path) => {
    // fork 版 blink の capability パスはマウント相対。mountPath が
    // 与えられたら相対パスはそこを基準に解決する。
    const guest = normalizeGuestPath(path, mountPath ?? guestCwd)
    if (hostRoot === '/') return guest
    return guest === '/' ? hostRoot : `${hostRoot}${guest}`
  }

  const entryOf = (fd) => {
    const entry = fds.get(fd)
    if (entry == null) throw fsError('EBADF', `bad fd: ${fd}`)
    return entry
  }

  const kindOf = (stat) =>
    stat.kind === 'directory' ? 'directory' : stat.kind === 'symlink' ? 'symlink' : 'file'
  const detailed = (stat) => ({
    kind: kindOf(stat),
    size: stat.size,
    mode: stat.mode,
    ino: stat.ino,
    nlink: stat.nlink,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  })

  return {
    performInstruction(_serial, operation) {
      return operation()
    },

    open(path, flags = {}) {
      const hostPath = resolve(path)
      // ディレクトリ open は参考実装と同じく EISDIR。
      // 一覧取得は list() 経由を想定する。
      try {
        const stat = fsSync.stat(hostPath, { follow: true })
        if (stat.kind === 'directory') throw fsError('EISDIR', path)
      } catch (e) {
        const err = normalizeError(e)
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err
        // 無い場合は下の open に判定させる（create の有無で結果が変わる）
      }
      let handle
      try {
        handle = fsSync.open(hostPath, {
          read: flags.access !== 'write',
          write: flags.access === 'write' || flags.access === 'read-write',
          create: flags.create === true,
          exclusive: flags.exclusive === true,
          truncate: flags.truncate === true,
          append: flags.append === true,
        })
      } catch (e) {
        throw normalizeError(e)
      }
      const fd = nextFd++
      fds.set(fd, { handle, append: flags.append === true, path: hostPath })
      return fd
    },

    close(fd) {
      const entry = fds.get(fd)
      if (entry == null) return // 自分の fd でなければ何もしない
      fds.delete(fd)
      try {
        fsSync.close(entry.handle)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    pread(fd, position, length) {
      const entry = entryOf(fd)
      if (!Number.isInteger(position) || position < 0 ||
          !Number.isInteger(length) || length < 0) {
        throw fsError('EINVAL', `pread offset/length: ${position}/${length}`)
      }
      try {
        return fsSync.pread(entry.handle, position, length)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    pwrite(fd, position, bytes) {
      const entry = entryOf(fd)
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
      try {
        // append fd では position を無視して末尾へ書く（POSIX の O_APPEND）
        if (entry.append) return fsSync.write(entry.handle, data)
        if (!Number.isInteger(position) || position < 0) {
          throw fsError('EINVAL', `pwrite offset: ${position}`)
        }
        return fsSync.pwrite(entry.handle, position, data)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    truncate(path, length) {
      const hostPath = resolve(path)
      let handle
      try {
        handle = fsSync.open(hostPath, { read: false, write: true })
        try {
          fsSync.truncateHandle(handle, length)
        } finally {
          fsSync.close(handle)
        }
      } catch (e) {
        throw normalizeError(e)
      }
    },

    ftruncate(fd, length) {
      const entry = entryOf(fd)
      try {
        fsSync.truncateHandle(entry.handle, length)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    stat(path) {
      let hostPath
      try {
        hostPath = resolve(path)
      } catch {
        return undefined
      }
      try {
        // lstat: symlink を symlink として見せる（fork 版マウントが
        // readlink で解決する）。未改造版は kind を file/directory しか
        // 期待しないため、その場合はリンク先の種別に倒す。
        const stat = fsSync.lstat(hostPath)
        return detailed(stat)
      } catch (e) {
        const err = normalizeError(e)
        // capability の stat は「無ければ undefined」が契約
        if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(err.code)) {
          return undefined
        }
        throw err
      }
    },

    fstat(fd) {
      const entry = entryOf(fd)
      try {
        return detailed(fsSync.fstat(entry.handle))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    list(path) {
      let hostPath
      try {
        hostPath = resolve(path)
      } catch {
        return []
      }
      let entries
      try {
        entries = fsSync.readdir(hostPath)
      } catch (e) {
        const err = normalizeError(e)
        if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(err.code)) return []
        throw err
      }
      return entries.map((entry) => ({ name: entry.name, kind: kindOf(entry) }))
    },

    rename(from, to) {
      try {
        fsSync.rename(resolve(from), resolve(to))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    remove(path) {
      const hostPath = resolve(path)
      try {
        const stat = fsSync.lstat(hostPath)
        if (stat.kind === 'directory') fsSync.rmdir(hostPath)
        else fsSync.unlink(hostPath)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    mkdir(path, mode) {
      try {
        fsSync.mkdir(resolve(path), mode)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    rmdir(path) {
      try {
        fsSync.rmdir(resolve(path))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    symlink(target, path) {
      try {
        fsSync.symlink(target, resolve(path))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    readlink(path) {
      try {
        return fsSync.readlink(resolve(path))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    link(target, path) {
      try {
        fsSync.link(resolve(target), resolve(path))
      } catch (e) {
        throw normalizeError(e)
      }
    },

    chmod(path, mode) {
      try {
        fsSync.chmod(resolve(path), mode)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    utimes(path, atimeMs, mtimeMs) {
      try {
        fsSync.utimes(resolve(path), atimeMs, mtimeMs)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    flock(fd, operation, nonblock = false) {
      const entry = entryOf(fd)
      try {
        if (operation === 'unlock') fsSync.unlock(entry.handle)
        else fsSync.lock(entry.handle, operation, !nonblock)
      } catch (e) {
        throw normalizeError(e)
      }
    },

    /** 開いたままの handle を全て閉じる（実行終了時の後始末用、契約外）。 */
    dispose() {
      for (const entry of fds.values()) {
        try {
          fsSync.close(entry.handle)
        } catch {
          // 後始末なので失敗は無視する
        }
      }
      fds.clear()
    },
  }
}

function toWriter(target) {
  if (target == null) return () => {}
  if (typeof target === 'function') return (bytes) => target(bytes)
  if (typeof target.write === 'function') return (bytes) => target.write(bytes)
  return () => {}
}

/**
 * stdin の読み取り関数へ正規化する。
 * 受け付ける形: null / Uint8Array / string /
 *   (maxBytes) => Uint8Array|Promise<Uint8Array> /
 *   { read(maxBytes) }。空 Uint8Array は EOF。
 */
function toStdinReader(stdin) {
  if (stdin == null) return async () => new Uint8Array(0)
  if (typeof stdin === 'function') {
    return async (max) => (await stdin(max)) ?? new Uint8Array(0)
  }
  if (typeof stdin.read === 'function') {
    return async (max) => (await stdin.read(max)) ?? new Uint8Array(0)
  }
  const bytes =
    typeof stdin === 'string' ? new TextEncoder().encode(stdin) : stdin
  let offset = 0
  return async (max) => {
    const chunk = bytes.subarray(offset, offset + max)
    offset += chunk.length
    return chunk
  }
}

const RUN_SLICE_INSTRUCTIONS = 20_000_000

/** rootfs / systemFiles のキーをゲスト絶対パスへ正規化してマージする。 */
function normalizeSystemFiles(rootfs, systemFiles) {
  if (rootfs == null && systemFiles == null) return null
  const merged = {}
  for (const files of [rootfs, systemFiles]) {
    if (files == null) continue
    const entries = files instanceof Map ? files.entries() : Object.entries(files)
    for (const [path, data] of entries) {
      const key = String(path).startsWith('/') ? String(path) : `/${path}`
      merged[key] = data
    }
  }
  return merged
}

/**
 * ELF を1回実行する骨格。
 *
 * loadModule は呼び出し側注入: () => Promise<{ createX86Emulator,
 * END_OF_INPUT }>（モジュールオブジェクトを直接渡してもよい）。
 * 実 CDN 取得・整合性検証はここでは行わない。
 *
 * 待ちはイベント駆動: ソケットデータ・close・SIGWINCH
 * （setTerminalSize）・stdin 到着・タイマ満了でのみゲストを再開する。
 * 期限なしの wait（ソケット read / accept / poll 等）ではポーリング
 * 再開をしない。期限付き wait はランタイム側タイマが満了時に再開し、
 * ここではその状態変化（または満了直後の1回だけの確認）で駆動を再開する。
 *
 * 戻り値: { code, missing, stopReason, stats }
 *   code: 終了コード（load 失敗は 126）
 *   missing: loadExecutable が報告した不足ライブラリ
 *   stats: { runCalls, waitCount, waitWakes, manualWaitResumes,
 *            inputCount, stdinProvides } 駆動・再開回数の実測用
 */
export async function runElf({
  loadModule,
  elfBytes,
  args = [],
  env = {},
  fsSync,
  root = '/',
  cwd = '/',
  mountPath = null,
  stdin = null,
  stdout = null,
  stderr = null,
  onUnimplementedSyscall = null,
  // fork 版 blink のみ: ホスト端末サイズ {cols, rows} と、ゲストの
  // TCSETS 通知（raw 切替等）。未改造版では無視される。
  terminalSize = null,
  onTermiosChange = null,
  onTerminalResize = null,
  // fork 版 blink のみ: ホスト AF_UNIX endpoint の一覧
  // [{path, onConnect({path, endpoint})}]。ゲストの connect() が
  // ここへ届く。未改造版では無視される。
  unixSocketHosts = null,
  // fork 版 blink のみ: rootfs overlay / systemFiles。
  // { '/etc/passwd': bytes|string|{data, mode}, ... } 形（Map 可）。
  // rootfs のキーは相対パスでもよい（'etc/passwd' -> '/etc/passwd'）。
  // systemFiles が同名を上書きする。未改造版では無視される。
  rootfs = null,
  systemFiles = null,
  // fork 版 blink のみ: 実行ファイル保護の対象ゲスト絶対パス
  // （capability 内のファイル。書込み・truncate・unlink・rename を拒否）。
  protectedPath = undefined,
  // emulator 生成直後に呼ばれる。実行中の setTerminalSize（SIGWINCH）
  // 等、ホストが emulator を直接操作するための口。
  onEmulator = null,
  // fork 版 blink のみ: exec / posix_spawn 委譲クライアント
  // （src/process/spawn.js の SpawnClient）。emulator が
  // setSpawnHandler を持つ場合に配線する。未改造版では無視される。
  spawnClient = null,
  onStateChange = null,
} = {}) {
  if (loadModule == null) throw new Error('runElf: loadModule is required')
  if (elfBytes == null) throw new Error('runElf: elfBytes is required')
  if (fsSync == null) throw new Error('runElf: fsSync is required')
  const writeOut = toWriter(stdout)
  const writeErr = toWriter(stderr)
  const readStdin = toStdinReader(stdin)
  const argv = args.length > 0 ? args : ['a.out']

  const mod = typeof loadModule === 'function' ? await loadModule() : loadModule

  // イベント駆動の待ち: ゲストが「止まった」状態へ遷移したら待ちを解く。
  // ソケット到着・close・SIGWINCH・VTIME 満了ではランタイム内部が
  // 再開して次の停止まで駆動するので、その停止遷移でここが起きる。
  // ProgramRunning への遷移では起きない（タイマ満了の再開は駆動を
  // 伴わないため、期限付き wait では満了タイマで別途起きる）。
  const BLOCKED_STATES = new Set([
    'PROGRAM_WAIT_PAUSE',
    'PROGRAM_READLINE_PAUSE',
    'PROGRAM_PAUSED',
    'PROGRAM_STOPPED',
  ])
  let currentWake = null
  const createWake = (timeoutMs = null) => {
    let timer = null
    let resolveFn
    const promise = new Promise((resolve) => { resolveFn = resolve })
    const wake = {
      promise,
      fire(value) {
        if (currentWake !== wake) return
        currentWake = null
        if (timer !== null) clearTimeout(timer)
        resolveFn(value)
      },
      cancel() {
        if (currentWake === wake) currentWake = null
        if (timer !== null) clearTimeout(timer)
      },
    }
    currentWake = wake
    if (timeoutMs !== null) {
      timer = setTimeout(
        () => wake.fire('timeout'),
        Math.min(Math.max(timeoutMs, 0), 2_147_483_647)
      )
    }
    return wake
  }
  const notifyState = (state) => {
    onStateChange?.(state)
    if (currentWake !== null && BLOCKED_STATES.has(state)) currentWake.fire(state)
  }

  const emulator = await mod.createX86Emulator({
    callbacks: {
      stdout: (bytes) => writeOut(new Uint8Array(bytes)),
      stderr: (bytes) => writeErr(new Uint8Array(bytes)),
      stateChange: (state) => notifyState(state),
      // 入力待ちは run() の stopReason(kind='input') で受ける。
      // コールバック内で provideInput すると次の読み取りで止まる
      // （参考実装の知見）。
      inputRequest: () => {},
      termiosChange: (event) => onTermiosChange?.(event),
      terminalResize: (event) => onTerminalResize?.(event),
      unimplementedSyscall: (event) => {
        if (onUnimplementedSyscall != null) onUnimplementedSyscall(event)
        else {
          writeErr(
            new TextEncoder().encode(
              `unimplemented syscall: ${event.name} (${event.number})\n`
            )
          )
        }
      },
    },
  })

  onEmulator?.(emulator)
  if (spawnClient != null && typeof emulator.setSpawnHandler === 'function') {
    emulator.setSpawnHandler(createBlinkSpawnHandler(spawnClient))
  }
  const capability = createBlinkCapability(fsSync, { root, cwd, mountPath })
  let restoreEnv = null
  let unixHosts = []
  const stats = {
    runCalls: 0,
    waitCount: 0,
    waitWakes: 0,
    manualWaitResumes: 0,
    inputCount: 0,
    stdinProvides: 0,
  }
  try {
    const mergedSystemFiles = normalizeSystemFiles(rootfs, systemFiles)
    const info = await emulator.loadExecutable(elfBytes, {
      argv0: argv[0],
      arguments: argv.slice(1),
      // fork 版は env を公開 API で受ける。未改造版は未知オプションを
      // 無視する前提で、下の非公開 API 差し替えが引き続き効く。
      env,
      ...(mergedSystemFiles !== null ? { systemFiles: mergedSystemFiles } : {}),
      ...(protectedPath !== undefined ? { protectedPath } : {}),
    })
    const missing = info?.missing ?? []
    if (missing.length > 0) {
      writeErr(
        new TextEncoder().encode(`missing libraries: ${missing.join(', ')}\n`)
      )
    }

    // 環境変数: fork 版は loadExecutable の env 公開 API で既定値
    // （PATH/HOME/PWD 等）へマージされる。公開 API が無い未改造版
    // 向けに、開始時に呼ばれるネイティブ関数を包んで差し替える
    // （参考実装と同じ、非公開 API 前提。無ければ黙って諦める）。
    // fork 版で差し替えると既定 env が消えるため行わない。
    const nativeModule = emulator.runtime?.module
    if (typeof emulator.setProgramEnvironment !== 'function' &&
        typeof nativeModule?.blinkenlibSetProgramArguments === 'function') {
      const original = nativeModule.blinkenlibSetProgramArguments.bind(nativeModule)
      const envp = Array.isArray(env)
        ? env
        : Object.entries(env).map(([k, v]) => `${k}=${v}`)
      nativeModule.blinkenlibSetProgramArguments = (guestArgv) =>
        original(guestArgv, envp)
      restoreEnv = () => {
        nativeModule.blinkenlibSetProgramArguments = original
      }
    }

    // マウントは loadExecutable の後・実行前（前に付けると外れる）
    emulator.mountProjectFileSystem(
      capability,
      mountPath != null ? { mountPath, cwd } : undefined
    )
    if (terminalSize != null) {
      emulator.setTerminalSize?.(terminalSize.cols, terminalSize.rows)
    }
    unixHosts = (unixSocketHosts ?? []).map(({ path, onConnect }) =>
      emulator.registerUnixSocketHost?.(path, onConnect) ?? null)

    // --- イベント駆動の駆動ループ ---
    // 状態を見て分岐する。再開（resumeWait / provideInput / ソケット
    // 到着の内部再開）がゲストを次の待ちまで進めることがあるため、
    // 待ち状態のまま run() を呼ばない（呼ぶと例外になる）。
    // 終了済みで run() を呼ぶとプログラムが再起動してしまうため、
    // それも状態で防ぐ。
    const stateOf = () => {
      if (typeof emulator.state === 'string') return emulator.state
      const status = emulator.getStatus?.()
      return {
        0: 'PROGRAM_STOPPED',
        1: 'PROGRAM_RUNNING',
        2: 'PROGRAM_READLINE_PAUSE',
        4: 'PROGRAM_WAIT_PAUSE',
      }[status] ?? null
    }
    const isTerminated = () =>
      emulator.hasTerminated?.() ?? stateOf() === 'PROGRAM_STOPPED'

    // stdin は先読み1件だけ保持する。待ちが先に解けても読みかけは
    // 捨てず、次の入力要求で使う。
    let stdinPending = null
    let stdinBuffered = null
    let stdinEof = false
    const startStdinRead = () => {
      if (stdinPending !== null || stdinBuffered !== null || stdinEof) return
      stdinPending = readStdin(64 * 1024).then(
        (bytes) => {
          stdinPending = null
          if (bytes.length === 0) stdinEof = true
          stdinBuffered = bytes
          return bytes
        },
        (error) => {
          stdinPending = null
          throw error
        }
      )
      // race で負けた場合の未処理 rejection を防ぐ（勝った側は
      // stdinPending 自体を await するのでエラーは伝わる）。
      stdinPending.catch(() => {})
    }
    const provideStdin = () => {
      const bytes = stdinBuffered ?? new Uint8Array(0)
      stdinBuffered = null
      stats.stdinProvides++
      emulator.provideInput(bytes.length === 0 ? mod.END_OF_INPUT : bytes)
    }
    // stdin 到着と状態変化（+任意の期限タイマ）のどちらか早い方で起きる。
    // 戻り値: 'stdin' | 状態名 | 'timeout'
    const raceStdinOrWake = async (timeoutMs) => {
      startStdinRead()
      if (stdinBuffered !== null || stdinEof) return 'stdin'
      const wake = createWake(timeoutMs)
      try {
        return await Promise.race([
          wake.promise,
          stdinPending.then(() => 'stdin'),
        ])
      } finally {
        wake.cancel()
      }
    }

    let stop = null
    let started = false
    for (;;) {
      if (started && isTerminated()) {
        stop = emulator.stopReason
        break
      }
      const state = stateOf()
      if (started && state === 'PROGRAM_WAIT_PAUSE') {
        // wait syscall（sleep / poll / ソケット read・accept 等）。
        stats.waitCount++
        const request = emulator.getWaitRequest?.()
        const remaining = request?.remainingMilliseconds ?? null
        if (request?.acceptsInput) {
          // stdin 到着でも起きる。期限があれば満了タイマでも起きる。
          const result = await raceStdinOrWake(
            remaining === null ? null : remaining + 10
          )
          if (result === 'stdin') {
            if (stateOf() === 'PROGRAM_WAIT_PAUSE' ||
                stateOf() === 'PROGRAM_READLINE_PAUSE') provideStdin()
            continue
          }
          stats.waitWakes++
          if (result === 'timeout' && stateOf() === 'PROGRAM_WAIT_PAUSE') {
            if (emulator.resumeWait?.()) stats.manualWaitResumes++
          }
          continue
        }
        if (remaining === null) {
          // 期限なし: ソケットデータ・close・SIGWINCH 等の外部イベント
          // でランタイム内部が再開し、次の停止遷移でここが起きる。
          // ポーリング再開はしない。
          await createWake(null).promise
          stats.waitWakes++
          continue
        }
        // 期限付き: ランタイム側タイマが満了時に再開する（駆動は
        // 伴わない）。満了直後に1回だけ起きて駆動を再開する。
        // 期限前に外部イベントで停止遷移すればそちらで起きる。
        const result = await createWake(remaining + 10).promise
        stats.waitWakes++
        if (result === 'timeout' && stateOf() === 'PROGRAM_WAIT_PAUSE') {
          // ランタイムタイマと競合した場合の保険（通常は再開済み）。
          if (emulator.resumeWait?.()) stats.manualWaitResumes++
        }
        continue
      }
      if (started && state === 'PROGRAM_READLINE_PAUSE') {
        // 端末 read 待ち。stdin 到着で provideInput する。VTIME /
        // ITIMER 満了・SIGWINCH でゲストが先に進んだ場合は状態変化で
        // 起き、読みかけ stdin は保持したまま再評価する。
        stats.inputCount++
        const result = await raceStdinOrWake(null)
        if (result === 'stdin') {
          if (stateOf() === 'PROGRAM_READLINE_PAUSE' ||
              stateOf() === 'PROGRAM_WAIT_PAUSE') provideStdin()
        }
        continue
      }
      if (started && state === 'PROGRAM_PAUSED' &&
          emulator.stopReason?.kind === 'breakpoint') {
        stop = emulator.stopReason
        break
      }
      // 命令数スライスで区切る。無制限に回すと blink 側の監視で
      // 長時間 CPU を使うプログラムが SIGXCPU で殺される（参考実装）。
      stats.runCalls++
      await emulator.run(RUN_SLICE_INSTRUCTIONS)
      started = true
      stop = emulator.stopReason
      if (stop?.kind === 'limit' || stop?.kind === 'wait' ||
          stop?.kind === 'input') continue
      if (isTerminated() || stop?.kind === 'breakpoint' ||
          stop?.kind === 'load-fail' || stop?.kind === 'exit' ||
          stop?.kind === 'signal' || stop?.kind === 'host-error') break
      // stop が無い・未知の場合は状態で再評価する（Running なら駆動継続）。
      if (stateOf() === 'PROGRAM_RUNNING' || stateOf() === 'PROGRAM_PAUSED') {
        continue
      }
      break
    }

    let code = stop?.exitCode ?? 1
    if (stop?.kind === 'load-fail') {
      writeErr(
        new TextEncoder().encode(
          `failed to load executable: ${stop.details ?? ''}\n`
        )
      )
      code = 126
    } else if (stop?.kind === 'signal' && stop.signal != null) {
      writeErr(
        new TextEncoder().encode(
          `${stop.signal.description} (${stop.signal.name})\n`
        )
      )
    }
    return { code, missing, stopReason: stop, stats }
  } finally {
    for (const host of unixHosts ?? []) host?.close()
    restoreEnv?.()
    // 停止直後は programSources が立っていて unmount できないため
    // 先に clearExecution する（参考実装）
    try {
      emulator.clearExecution?.()
      emulator.mountProjectFileSystem(null)
    } catch {
      // 後始末の失敗で実行結果を潰さない
    }
    capability.dispose()
  }
}


/**
 * blink fork の setSpawnHandler へ渡す同期ハンドラを SpawnClient で作る。
 * 子 stdin/stdout/stderr の pipe は index で管理し、ゲスト側 fd の
 * read/write/close/poll が pipeRead/pipeWrite/pipeClose/pipePoll へ
 * 届く。blocking 操作は SpawnClient 側で Atomics.wait する
 * （Worker スレッド前提）。
 */
export function createBlinkSpawnHandler(spawnClient) {
  const pipes = new Map() // index -> PipeReader | PipeWriter
  const errorOf = (e) => ({ error: e?.code ?? 'EIO' })
  return {
    spawn(request) {
      try {
        const child = spawnClient.spawn({
          path: request.path,
          argv: request.argv,
          env: request.env ?? undefined,
          cwd: request.cwd ?? undefined,
          exec: !!request.exec,
          searchPath: request.searchPath ?? false,
          stdin: request.stdin ?? 'inherit',
          stdout: request.stdout ?? 'inherit',
          stderr: request.stderr ?? 'inherit'
        })
        for (const pipe of [child.stdin, child.stdout, child.stderr]) {
          if (pipe != null) pipes.set(pipe.index, pipe)
        }
        return {
          pid: child.pid,
          stdinPipe: child.stdin?.index ?? null,
          stdoutPipe: child.stdout?.index ?? null,
          stderrPipe: child.stderr?.index ?? null
        }
      } catch (e) {
        return errorOf(e)
      }
    },
    wait(pid, nohang) {
      try {
        return spawnClient.wait(pid, { nohang: !!nohang })
      } catch (e) {
        return errorOf(e)
      }
    },
    kill(pid, signal) {
      try {
        spawnClient.kill(pid, signal)
        return { ok: true }
      } catch (e) {
        return errorOf(e)
      }
    },
    pipeRead(index, maxBytes, nonblock) {
      const pipe = pipes.get(index)
      if (pipe == null) return { error: 'EBADF' }
      try {
        if (nonblock) {
          const data = pipe.readAvailable(maxBytes)
          if (data.length === 0 && !pipe.eof) return null
          return data
        }
        return pipe.read(maxBytes)
      } catch (e) {
        return errorOf(e)
      }
    },
    pipeWrite(index, bytes, nonblock) {
      const pipe = pipes.get(index)
      if (pipe == null) return { error: 'EBADF' }
      try {
        if (nonblock) {
          const written = pipe.writeAvailable(bytes)
          return written === 0 && bytes.length > 0 ? null : written
        }
        return pipe.write(bytes)
      } catch (e) {
        return errorOf(e)
      }
    },
    pipeClose(index) {
      const pipe = pipes.get(index)
      if (pipe != null) {
        pipes.delete(index)
        pipe.close()
      }
    },
    pipePoll(index, write) {
      const pipe = pipes.get(index)
      if (pipe == null) return { readable: false, writable: false, hangup: true }
      if (write) {
        return {
          readable: false,
          writable: !pipe.readerClosed,
          hangup: pipe.readerClosed
        }
      }
      return {
        readable: pipe.available > 0 || pipe.eof,
        writable: false,
        hangup: pipe.eof
      }
    }
  }
}

/**
 * Wayland コンポジタへ AF_UNIX 経由で橋渡しする unixSocketHosts 項目を
 * 作る。ゲストが path へ connect するとコンポジタ接続が張られ、
 * SCM_RIGHTS で渡された memfd は wl_shm pool の共有バッファとして
 * fd 番号をハンドルに登録される（docs/wayland.md の fd 置換方式）。
 * memfd の view は wasm heap 成長で無効になるため、データ受信のたびに
 * 登録し直す。
 *
 * emulator は registerUnixSocketHost / memfdView を持つ fork 版 blink
 * のエミュレータ。戻り値は runElf の unixSocketHosts にそのまま渡せる。
 * ただし onConnect は emulator 生成後に呼ばれる前提で、ここでは
 * emulator を遅延参照する getter を受ける。
 */
export function waylandUnixSocketHost(getEmulator, path, compositor) {
  return {
    path,
    onConnect: ({ endpoint }) => {
      const emulator = getEmulator()
      const memfds = new Set()
      const connection = compositor.connect((bytes) => endpoint.send(bytes))
      const refreshBuffers = () => {
        for (const fd of memfds) {
          const view = emulator?.memfdView?.(fd)
          if (view != null) connection.registerBuffer(fd, view)
        }
      }
      endpoint.onAncillary((fds) => {
        for (const fd of fds) memfds.add(fd)
        refreshBuffers()
      })
      endpoint.onData((bytes) => {
        refreshBuffers()
        connection.receive(bytes)
      })
      endpoint.onClose(() => connection.close())
    },
  }
}
