// Linux x86-64 ELFをユーザーモードエミュレーションで実行するWorker。
//
// エミュレータは blink（jart/blink、ISCライセンス）をEmscriptenでwasm化した
// @specy/x86（ISCライセンス）をCDNから遅延ロードする。OSは起動せず、
// blinkのsyscall層がEmscripten FSへ、そこからmountProjectFileSystemの
// capability経由でcwd配下のファイル群（ZenFSから同期投入）へつながる。
// 標準ライブラリは実装せず、musl/glibcをゲスト側でそのまま実行させる
// （動的リンクELF用のglibc一式もパッケージ同梱資産から遅延取得される）。
// stdinはSABチャネルでターミナルとつながる（scanf対話対応）。
import { BufferedStdin, StdinReader, type StdinSource } from '../stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from '../tool-protocol'

const ELF_CDN =
  'https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/dist/index.mjs'

function post(message: ToolResponse, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

// --- @specy/x86 の最小型定義（CDN動的importのため自前で持つ） ---

interface ProjectFileSystemCapability {
  performInstruction<T>(serial: string, operation: () => T): T
  open(
    path: string,
    flags: {
      access: 'read' | 'write' | 'read-write'
      create?: boolean
      exclusive?: boolean
      truncate?: boolean
      append?: boolean
    }
  ): number
  close(fd: number): void
  pread(fd: number, position: number, length: number): Uint8Array
  pwrite(fd: number, position: number, bytes: Uint8Array): number
  truncate(path: string, length: number): void
  ftruncate(fd: number, length: number): void
  stat(path: string): { kind: 'file' | 'directory'; size: number } | undefined
  fstat(fd: number): { kind: 'file' | 'directory'; size: number }
  list(path: string): { name: string; kind: 'file' | 'directory' }[]
  rename(from: string, to: string): void
  remove(path: string): void
}

interface X86Emulator {
  loadExecutable(
    data: Uint8Array,
    options?: { argv0?: string; arguments?: string[] }
  ): Promise<{ pie: boolean; needed: string[]; missing: string[] }>
  mountProjectFileSystem(capability: ProjectFileSystemCapability | null): void
  runUntilBlocked(): Promise<number>
  provideInput(input: string | Uint8Array | symbol): void
  clearExecution(): void
  readonly stopReason: {
    exitCode: number
    kind?: string
    details: string
    signal?: { name: string; description: string }
  } | null
  readonly runtime: {
    module: {
      blinkenlibSetProgramArguments: (
        argv: string[],
        envp: string[]
      ) => boolean
    }
    /**
     * 開始時にゲストFSへ配置されるシステムファイル（同梱glibc等）。
     * 公開APIではないが、rootfs配置のためにここへ追加する
     * （バージョン固定前提。FSへ直接書いても開始時のリセットで消える）。
     */
    systemFiles: Map<string, Uint8Array>
  }
}

interface X86Module {
  createX86Emulator(options: {
    callbacks: {
      stdout?: (bytes: Uint8Array) => void
      stderr?: (bytes: Uint8Array) => void
      inputRequest?: () => void
      unimplementedSyscall?: (event: { number: number; name: string }) => void
    }
  }): Promise<X86Emulator>
  END_OF_INPUT: symbol
}

// --- cwdファイル群へのcapability ---

function fsError(code: string): Error & { code: string } {
  const error = new Error(code) as Error & { code: string }
  error.code = code
  return error
}

function normalize(path: string): string {
  return path.replace(/^\.?\//, '').replace(/\/$/, '')
}

/**
 * FileTree（相対パス→内容）をゲストの /project（cwd）に見せる。
 * ディレクトリはパスから暗黙に導出し、mkdir相当で作られた空
 * ディレクトリだけ明示的に保持する（書き戻しには現れない）。
 */
class TreeFileSystem implements ProjectFileSystemCapability {
  private nextFd = 10
  private fds = new Map<number, { path: string; append: boolean }>()
  private dirs = new Set<string>([''])

  constructor(readonly files: FileTree) {
    for (const path of Object.keys(files)) {
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/'))
      }
    }
  }

  performInstruction<T>(_serial: string, operation: () => T): T {
    return operation()
  }

  private isDir(path: string): boolean {
    if (this.dirs.has(path)) return true
    const prefix = `${path}/`
    return Object.keys(this.files).some((p) => p.startsWith(prefix))
  }

  open(
    path: string,
    flags: {
      access: 'read' | 'write' | 'read-write'
      create?: boolean
      exclusive?: boolean
      truncate?: boolean
      append?: boolean
    }
  ): number {
    const name = normalize(path)
    if (this.isDir(name) && !(name in this.files)) throw fsError('EISDIR')
    if (!(name in this.files)) {
      if (!flags.create) throw fsError('ENOENT')
      this.files[name] = new Uint8Array(0)
      const parts = name.split('/')
      for (let i = 1; i < parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/'))
      }
    } else if (flags.exclusive && flags.create) {
      throw fsError('EEXIST')
    }
    if (flags.truncate) this.files[name] = new Uint8Array(0)
    const fd = this.nextFd++
    this.fds.set(fd, { path: name, append: flags.append === true })
    return fd
  }

  close(fd: number): void {
    this.fds.delete(fd)
  }

  pread(fd: number, position: number, length: number): Uint8Array {
    const entry = this.fds.get(fd)
    if (entry == null) throw fsError('EBADF')
    return (this.files[entry.path] ?? new Uint8Array(0)).slice(
      position,
      position + length
    )
  }

  pwrite(fd: number, position: number, bytes: Uint8Array): number {
    const entry = this.fds.get(fd)
    if (entry == null) throw fsError('EBADF')
    const current = this.files[entry.path] ?? new Uint8Array(0)
    const at = entry.append ? current.length : position
    const need = at + bytes.length
    let next = current
    if (need > current.length) {
      next = new Uint8Array(need)
      next.set(current)
    }
    next.set(bytes, at)
    this.files[entry.path] = next
    return bytes.length
  }

  truncate(path: string, length: number): void {
    const name = normalize(path)
    const current = this.files[name]
    if (current == null) throw fsError('ENOENT')
    const next = new Uint8Array(length)
    next.set(current.slice(0, length))
    this.files[name] = next
  }

  ftruncate(fd: number, length: number): void {
    const entry = this.fds.get(fd)
    if (entry == null) throw fsError('EBADF')
    this.truncate(entry.path, length)
  }

  stat(path: string): { kind: 'file' | 'directory'; size: number } | undefined {
    const name = normalize(path)
    if (name in this.files) {
      return { kind: 'file', size: this.files[name].length }
    }
    if (this.isDir(name)) return { kind: 'directory', size: 0 }
    return undefined
  }

  fstat(fd: number): { kind: 'file' | 'directory'; size: number } {
    const entry = this.fds.get(fd)
    if (entry == null) throw fsError('EBADF')
    return { kind: 'file', size: (this.files[entry.path] ?? []).length }
  }

  list(path: string): { name: string; kind: 'file' | 'directory' }[] {
    const name = normalize(path)
    const prefix = name === '' ? '' : `${name}/`
    const seen = new Map<string, 'file' | 'directory'>()
    for (const filePath of Object.keys(this.files)) {
      if (!filePath.startsWith(prefix)) continue
      const rest = filePath.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash < 0) seen.set(rest, 'file')
      else seen.set(rest.slice(0, slash), 'directory')
    }
    for (const dir of this.dirs) {
      if (dir === name || !dir.startsWith(prefix)) continue
      const rest = dir.slice(prefix.length)
      if (rest !== '' && !rest.includes('/')) seen.set(rest, 'directory')
    }
    return [...seen.entries()].map(([entryName, kind]) => ({
      name: entryName,
      kind
    }))
  }

  rename(from: string, to: string): void {
    const src = normalize(from)
    const dst = normalize(to)
    if (src in this.files) {
      this.files[dst] = this.files[src]
      delete this.files[src]
      return
    }
    if (this.isDir(src)) {
      const prefix = `${src}/`
      for (const filePath of Object.keys(this.files)) {
        if (filePath.startsWith(prefix)) {
          this.files[`${dst}/${filePath.slice(prefix.length)}`] =
            this.files[filePath]
          delete this.files[filePath]
        }
      }
      this.dirs.delete(src)
      this.dirs.add(dst)
      return
    }
    throw fsError('ENOENT')
  }

  remove(path: string): void {
    const name = normalize(path)
    if (name in this.files) {
      delete this.files[name]
      return
    }
    if (this.isDir(name)) {
      // 空でないディレクトリの削除はEmscripten側で弾かれる想定。
      // ここでは明示ディレクトリだけ消す
      this.dirs.delete(name)
      return
    }
    throw fsError('ENOENT')
  }
}

// --- エミュレータの遅延ロードと実行 ---

let modulePromise: Promise<X86Module> | null = null
let emulatorPromise: Promise<X86Emulator> | null = null
/** 現在実行中リクエストの入出力先（エミュレータは1つを直列利用） */
let current: {
  id: number
  reader: StdinSource | null
  endOfInput: symbol
  emulator: X86Emulator | null
  warnedSyscalls: Set<string>
} | null = null

async function loadEmulator(id: number): Promise<X86Emulator> {
  if (emulatorPromise == null) {
    post({
      type: 'progress',
      id,
      message: 'ELFエミュレータ（blink）をダウンロード中…（初回のみ）'
    })
    modulePromise ??= import(/* @vite-ignore */ ELF_CDN) as Promise<X86Module>
    const mod = await modulePromise
    emulatorPromise = mod.createX86Emulator({
      callbacks: {
        stdout: (bytes) => {
          if (current == null) return
          const copy = new Uint8Array(bytes)
          post({ type: 'stdout', id: current.id, data: copy }, [
            copy.buffer as ArrayBuffer
          ])
        },
        stderr: (bytes) => {
          if (current == null) return
          const copy = new Uint8Array(bytes)
          post({ type: 'stderr', id: current.id, data: copy }, [
            copy.buffer as ArrayBuffer
          ])
        },
        inputRequest: () => {
          if (current == null || current.emulator == null) return
          const { reader, emulator, endOfInput } = current
          if (reader == null) {
            emulator.provideInput(endOfInput)
            return
          }
          // SABチャネルで1行ブロッキング読み取りする（Worker内なので可）。
          // パイプ入力はメイン側が書いてEOFにしているため即座に返る
          const line = reader.readLine()
          emulator.provideInput(line == null ? endOfInput : `${line}\n`)
        },
        unimplementedSyscall: (event) => {
          if (current == null || current.warnedSyscalls.has(event.name)) return
          current.warnedSyscalls.add(event.name)
          const data = new TextEncoder().encode(
            `警告: 未実装syscall ${event.name} (${event.number}) はENOSYSを返します\n`
          )
          post({ type: 'stderr', id: current.id, data }, [
            data.buffer as ArrayBuffer
          ])
        }
      }
    })
  }
  return emulatorPromise
}

/**
 * 同梱glibc資産と競合するsoname。rootfs側（libc6パッケージ等）で
 * 上書きするとld-linuxと組み合わせが壊れるため、同梱版を優先する。
 */
const BUNDLED_SONAMES = new Set([
  'ld-linux-x86-64.so.2',
  'libc.so.6',
  'libm.so.6',
  'libstdc++.so.6',
  'libgcc_s.so.1'
])

/**
 * rootfsをゲストFSへ配置する。loadExecutableがsystemFilesへ同梱
 * ライブラリを入れた後に呼ぶこと（開始時にsystemFilesがFSへ展開される）。
 * シンボリックリンクはリンク先実体のコピーとして配置する
 * （systemFilesはファイル実体のみ持てるため）。
 * multiarchライブラリは /usr/lib/... と /lib/... の両方に置く
 * （ld.soの既定検索とLD_LIBRARY_PATHの両方で解決できるように）。
 */
async function stageRootfs(
  emulator: X86Emulator,
  rootfs: FileTree,
  links: Record<string, string>
): Promise<void> {
  const systemFiles = emulator.runtime.systemFiles
  const put = (guestPath: string, data: Uint8Array) => {
    const base = guestPath.slice(guestPath.lastIndexOf('/') + 1)
    if (BUNDLED_SONAMES.has(base) && guestPath.includes('/lib')) return
    if (!systemFiles.has(guestPath)) systemFiles.set(guestPath, data)
  }
  for (const [rel, data] of Object.entries(rootfs)) {
    put(`/${rel}`, data)
    if (rel.startsWith('usr/lib/x86_64-linux-gnu/')) {
      put(`/lib/x86_64-linux-gnu/${rel.slice('usr/lib/x86_64-linux-gnu/'.length)}`, data)
    }
  }
  for (const [rel, target] of Object.entries(links)) {
    const dir = rel.slice(0, rel.lastIndexOf('/'))
    const resolved = target.startsWith('/')
      ? target.slice(1)
      : normalizePath(dir === '' ? target : `${dir}/${target}`)
    const data = resolved != null ? rootfs[resolved] : undefined
    if (data == null) continue
    put(`/${rel}`, data)
    if (rel.startsWith('usr/lib/x86_64-linux-gnu/')) {
      put(`/lib/x86_64-linux-gnu/${rel.slice('usr/lib/x86_64-linux-gnu/'.length)}`, data)
    }
  }
  // rootfs側ライブラリが依存する同梱ライブラリ（libm等）は、
  // 主プログラムのneededに無いと取得されないため明示的に補う
  for (const soname of ['libm.so.6', 'libstdc++.so.6', 'libgcc_s.so.1']) {
    const guestPath = `/lib/x86_64-linux-gnu/${soname}`
    if (systemFiles.has(guestPath)) continue
    try {
      const response = await fetch(
        `https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/dist/assets/linux/${soname}`
      )
      if (response.ok) {
        systemFiles.set(
          guestPath,
          new Uint8Array(await response.arrayBuffer())
        )
      }
    } catch {
      // 取得できなければ実行時のライブラリ不足エラーとして現れる
    }
  }
}

function normalizePath(path: string): string | null {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}

self.onmessage = async (event: MessageEvent<ToolRequest>) => {
  const req = event.data
  if (req.type !== 'run') return
  const { id } = req
  try {
    if (req.wasm == null) throw new Error('ELFバイナリがありません')
    const emulator = await loadEmulator(id)
    const mod = await modulePromise!
    const treeFs = new TreeFileSystem(req.files)
    current = {
      id,
      reader:
        req.stdinSab != null
          ? new StdinReader(req.stdinSab)
          : req.stdinBytes != null
            ? new BufferedStdin(req.stdinBytes)
            : null,
      endOfInput: mod.END_OF_INPUT,
      emulator,
      warnedSyscalls: new Set()
    }
    try {
      const info = await emulator.loadExecutable(req.wasm, {
        argv0: req.args[0],
        arguments: req.args.slice(1)
      })
      if (req.rootfs != null) {
        await stageRootfs(emulator, req.rootfs, req.rootfsLinks ?? {})
      }
      // rootfsで満たされるライブラリは不足として警告しない
      const rootfsSonames = new Set(
        Object.keys(req.rootfs ?? {})
          .concat(Object.keys(req.rootfsLinks ?? {}))
          .map((path) => path.slice(path.lastIndexOf('/') + 1))
      )
      const missing = info.missing.filter((soname) => !rootfsSonames.has(soname))
      if (missing.length > 0) {
        const data = new TextEncoder().encode(
          `警告: 共有ライブラリが見つかりません: ${missing.join(', ')}\n`
        )
        post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])
      }
      // 環境変数: ラッパーにenvp設定APIが無いため、開始時に呼ばれる
      // ネイティブ関数を包んでシェルの環境変数へ差し替える（バージョン固定前提）
      const nativeModule = emulator.runtime.module
      const original =
        nativeModule.blinkenlibSetProgramArguments.bind(nativeModule)
      const envp = Object.entries(req.env).map(([k, v]) => `${k}=${v}`)
      nativeModule.blinkenlibSetProgramArguments = (argv) =>
        original(argv, envp)
      let stop: X86Emulator['stopReason'] = null
      try {
        // マウントはloadExecutableの後・実行前（前に付けると外れる）
        emulator.mountProjectFileSystem(treeFs)
        await emulator.runUntilBlocked()
        stop = emulator.stopReason
      } finally {
        nativeModule.blinkenlibSetProgramArguments = original
        // 停止直後はprogramSourcesが立っていてunmountできないため先にclearする
        emulator.clearExecution()
        emulator.mountProjectFileSystem(null)
      }
      let code = stop?.exitCode ?? 1
      if (stop?.kind === 'load-fail') {
        const data = new TextEncoder().encode(
          `${req.args[0]}: ELFを読み込めません: ${stop.details}\n`
        )
        post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])
        code = 126
      } else if (stop?.kind === 'signal' && stop.signal != null) {
        const data = new TextEncoder().encode(
          `${stop.signal.description} (${stop.signal.name})\n`
        )
        post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])
      }
      const files = treeFs.files
      post(
        { type: 'done', id, code, files },
        Object.values(files).map((data) => data.buffer as ArrayBuffer)
      )
    } finally {
      current = null
      emulator.clearExecution()
    }
  } catch (e) {
    current = null
    post({
      type: 'error',
      id,
      message: e instanceof Error ? e.message : String(e)
    })
  }
}
