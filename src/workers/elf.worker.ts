// Linux x86-64 ELFをユーザーモードエミュレーションで実行するWorker。
//
// エミュレータは blink（jart/blink、ISCライセンス）をEmscriptenでwasm化した
// @specy/x86（ISCライセンス）をCDNから遅延ロードする。OSは起動せず、
// blinkのsyscall層がEmscripten FSへ、そこからmountProjectFileSystemの
// capability経由でcwd配下のファイル群（ZenFSから同期投入）へつながる。
// 標準ライブラリは実装せず、musl/glibcをゲスト側でそのまま実行させる
// （動的リンクELF用のglibc一式もパッケージ同梱資産から遅延取得される）。
// stdinはSABチャネルでターミナルとつながる（scanf対話・TUIキー入力対応）。
// blinkのfakettyはisatty/TCGETS/TIOCGWINSZ(80x24固定)に応答するが、
// TCSETSは無視されるためraw切替はゲストから検知できない。TUI対応は
// 代替画面シーケンス検出によるホスト側raw入力切替（tools.ts/terminal.ts）と、
// ここでのバイト単位入力送出で成立させる。
import { setLocaleOverride, t } from '../i18n'
import { postToMain, serialMessageHandler } from './post'
import { base64ToBytes } from '../core/bytes'
import { BufferedStdin, StdinReader, type StdinSource } from '../shell/stdin-channel'
import {
  fetchBytesCapped,
  importVerifiedModule,
  verifyRemoteSha256
} from '../core/integrity'
import type { FileTree, ToolRequest, ToolResponse } from '../shell/tool-protocol'
import { WriteSyncReporter } from './fs-sync'
import { LazyFsClient } from '../shell/lazy-fs-channel'
import { ELF_BUNDLE_URL as ELF_CDN, ELF_DIST_BASE } from '../core/toolchain'

const post = postToMain<ToolResponse>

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
  run(limit?: number): Promise<number>
  getWaitRequest(): { remainingMilliseconds: number | null } | null
  resumeWait(): boolean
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
      inputRequest?: (event: { maxBytes: number | bigint }) => void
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

/**
 * ゲストパスを収集ルート相対へ正規化する。capabilityへ渡るパスは
 * マウント（/project）相対で、ゲストの初期cwdは /project のため、
 * cwdの収集ルートからの相対パス（offset）を前置して解決する。
 * ../ で収集範囲外へ出るパスは拒否する（書き戻しで範囲外へ
 * 書かせない）。先頭の / はマウント相対として剥がす（従来動作）。
 * 収集ルート配下の絶対パスが渡った場合はそのままルート相対にする。
 * なおゲストが /project の外（../等）へ出るパスはblink側で
 * マウント外として処理され、ここへは届かない。
 */
function normalize(path: string, root: string, offset: string): string {
  let rel = path
  let parts: string[]
  if (path === root || path.startsWith(`${root}/`)) {
    rel = path.slice(root.length).replace(/^\/+/, '')
    parts = []
  } else {
    rel = path.replace(/^\/+/, '')
    parts = offset === '' ? [] : offset.split('/')
  }
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) throw fsError('EACCES')
      parts.pop()
      continue
    }
    if (part.includes('\0')) throw fsError('EINVAL')
    parts.push(part)
  }
  return parts.join('/')
}

/**
 * FileTree（収集ルート相対パス→内容）をゲストの /project に見せる。
 * ゲストの初期cwd /project は実際のcwd（offset分下）に対応付ける。
 * ディレクトリはパスから暗黙に導出し、mkdir相当で作られた空
 * ディレクトリだけ明示的に保持する（書き戻しには現れない）。
 */
class TreeFileSystem implements ProjectFileSystemCapability {
  private nextFd = 10
  private fds = new Map<number, { path: string; append: boolean }>()
  private dirs = new Set<string>([''])
  /** cwdの収集ルートからの相対パス（''ならcwd=ルート） */
  private offset: string

  /** 遅延取得した除外ディレクトリ配下（書き戻し対象から外す） */
  readonly lazyFetched = new Set<string>()
  private lazyNegative = new Set<string>()

  constructor(
    readonly files: FileTree,
    private sync: WriteSyncReporter,
    private root: string,
    cwd: string,
    private lazy: LazyFsClient | null = null
  ) {
    this.offset =
      cwd === root
        ? ''
        : cwd.startsWith(`${root}/`)
          ? cwd.slice(root.length + 1)
          : ''
    for (const path of Object.keys(files)) {
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/'))
      }
    }
    if (this.offset !== '') {
      const parts = this.offset.split('/')
      for (let i = 1; i <= parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/'))
      }
    }
  }

  private normalizePath(path: string): string {
    return normalize(path, this.root, this.offset)
  }

  /**
   * 除外ディレクトリ（.git / node_modules / __pycache__）配下は
   * スナップショットに含まれないため、アクセス時にSAB遅延取得する。
   * ゲストが /project の外へ出るパスはblink側で処理されここへ届かない
   * ため、ELFの遅延対象は収集ルート内の除外範囲に限られる。
   */
  private isLazyName(name: string): boolean {
    return (
      this.lazy != null &&
      name
        .split('/')
        .some(
          (part) =>
            part === '.git' || part === 'node_modules' || part === '__pycache__'
        )
    )
  }

  private ensureLazy(name: string): void {
    if (!this.isLazyName(name)) return
    if (name in this.files || this.dirs.has(name)) return
    if (this.lazyNegative.has(name)) return
    const abs = `${this.root}/${name}`
    const stat = this.lazy!.stat(abs)
    if (stat == null) {
      this.lazyNegative.add(name)
      return
    }
    if (stat.kind === 'directory') {
      this.dirs.add(name)
      return
    }
    const data = this.lazy!.readFile(abs)
    if (data == null) {
      this.lazyNegative.add(name)
      return
    }
    this.files[name] = data
    this.lazyFetched.add(name)
    const parts = name.split('/')
    for (let i = 1; i < parts.length; i++) {
      this.dirs.add(parts.slice(0, i).join('/'))
    }
  }

  performInstruction<T>(_serial: string, operation: () => T): T {
    return operation()
  }

  /** 書き込み時同期へ変更を通知する（内容は送信時点で読む）。 */
  private markWrite(name: string): void {
    this.sync.write(name, () => this.files[name] ?? null)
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
    const name = this.normalizePath(path)
    this.ensureLazy(name)
    if (this.isDir(name) && !(name in this.files)) throw fsError('EISDIR')
    if (!(name in this.files)) {
      if (!flags.create) throw fsError('ENOENT')
      this.files[name] = new Uint8Array(0)
      const parts = name.split('/')
      for (let i = 1; i < parts.length; i++) {
        this.dirs.add(parts.slice(0, i).join('/'))
      }
      this.markWrite(name)
    } else if (flags.exclusive && flags.create) {
      throw fsError('EEXIST')
    }
    if (flags.truncate) {
      this.files[name] = new Uint8Array(0)
      this.markWrite(name)
    }
    const fd = this.nextFd++
    this.fds.set(fd, { path: name, append: flags.append === true })
    return fd
  }

  close(fd: number): void {
    const entry = this.fds.get(fd)
    this.fds.delete(fd)
    // closeは保存の確定点（nanoの保存等）なので即時同期する
    if (entry != null) this.sync.flushPath(entry.path)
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
    this.markWrite(entry.path)
    return bytes.length
  }

  truncate(path: string, length: number): void {
    const name = this.normalizePath(path)
    const current = this.files[name]
    if (current == null) throw fsError('ENOENT')
    const next = new Uint8Array(length)
    next.set(current.slice(0, length))
    this.files[name] = next
    this.markWrite(name)
  }

  ftruncate(fd: number, length: number): void {
    const entry = this.fds.get(fd)
    if (entry == null) throw fsError('EBADF')
    // entry.pathは正規化済み（収集ルート相対）のため再変換しない
    const current = this.files[entry.path]
    if (current == null) throw fsError('ENOENT')
    const next = new Uint8Array(length)
    next.set(current.slice(0, length))
    this.files[entry.path] = next
    this.markWrite(entry.path)
  }

  stat(path: string): { kind: 'file' | 'directory'; size: number } | undefined {
    let name: string
    try {
      name = this.normalizePath(path)
    } catch {
      return undefined
    }
    this.ensureLazy(name)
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
    let name: string
    try {
      name = this.normalizePath(path)
    } catch {
      return []
    }
    const prefix = name === '' ? '' : `${name}/`
    const seen = new Map<string, 'file' | 'directory'>()
    if (this.isLazyName(name) || name === '') {
      const entries = this.lazy?.readdir(
        name === '' ? this.root : `${this.root}/${name}`
      )
      for (const entry of entries ?? []) {
        if (
          name === '' &&
          entry.name !== '.git' &&
          entry.name !== 'node_modules' &&
          entry.name !== '__pycache__'
        ) {
          continue
        }
        seen.set(entry.name, entry.kind)
        if (entry.kind === 'directory') {
          this.dirs.add(name === '' ? entry.name : `${name}/${entry.name}`)
        }
      }
    }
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
    const src = this.normalizePath(from)
    const dst = this.normalizePath(to)
    if (src in this.files) {
      this.files[dst] = this.files[src]
      delete this.files[src]
      this.sync.rename(src, dst, () => this.files[dst] ?? null)
      return
    }
    if (this.isDir(src)) {
      if (dst === src || dst.startsWith(`${src}/`)) throw fsError('EINVAL')
      const prefix = `${src}/`
      for (const filePath of Object.keys(this.files)) {
        if (filePath.startsWith(prefix)) {
          const moved = `${dst}/${filePath.slice(prefix.length)}`
          this.files[moved] = this.files[filePath]
          delete this.files[filePath]
          this.sync.rename(filePath, moved, () => this.files[moved] ?? null)
        }
      }
      this.dirs.delete(src)
      this.dirs.add(dst)
      return
    }
    throw fsError('ENOENT')
  }

  remove(path: string): void {
    const name = this.normalizePath(path)
    this.ensureLazy(name)
    if (name in this.files) {
      delete this.files[name]
      this.sync.delete(name)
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
      message: t('worker.elf.downloading')
    })
    // 入口と相対チャンク（JS）のSHA-256を照合してからimportする。
    // wasm資産はライブラリがimport.meta.url相対で取得するため対象外
    modulePromise ??= (async () => {
      const base = ELF_DIST_BASE
      await Promise.all([
        verifyRemoteSha256(
          `${base}disassembler-B1Vovz4V.mjs`,
          '47b0396036155efc114ec92d11526b6aab6f3410ee38aec00f0284aac06515f8'
        ),
        verifyRemoteSha256(
          `${base}elf.mjs`,
          '4348d7cc1a5dde52f71afcd2e7816b32b74209a0868f60d09743c9befc37a17f'
        ),
        verifyRemoteSha256(
          `${base}wasm/blinkenlib.js`,
          '5fb2a12188c6673c5af4f86248184f6cd808ca40e7baea3c82d17fa9b882390f'
        ),
        verifyRemoteSha256(
          `${base}wasm/nasm.mjs`,
          'ba678cedd18ca98f6a949adbe82b0c115295499cb98bd4d4ebbf54013b061dd3'
        )
      ])
      return importVerifiedModule<X86Module>(
        ELF_CDN,
        '1fd31f83b9a6bba53093430598f95058d7ddd7d931947a1690c157ddb2f38fd4',
        { label: '@specy/x86 index.mjs' }
      )
    })()
    let mod: X86Module
    try {
      mod = await modulePromise
    } catch (e) {
      // ロード失敗をキャッシュに残すと以後ずっと同じ失敗を返すため捨てる
      modulePromise = null
      throw e
    }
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
        // 入力待ちはrun()のstopReason(kind='input')で受け、
        // 実行ループ側でSABから読んでprovideInputする（READMEの推奨形。
        // コールバック内でprovideInputすると次の読み取りで止まってしまう）
        inputRequest: () => {},
        unimplementedSyscall: (event) => {
          if (current == null || current.warnedSyscalls.has(event.name)) return
          current.warnedSyscalls.add(event.name)
          const data = new TextEncoder().encode(
            t('worker.elf.unimplementedSyscall', {
              name: event.name,
              number: event.number
            })
          )
          post({ type: 'stderr', id: current.id, data }, [
            data.buffer as ArrayBuffer
          ])
        }
      }
    })
  }
  try {
    return await emulatorPromise
  } catch (e) {
    emulatorPromise = null
    throw e
  }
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
/** 前回stageRootfs/stageGuestBasicsでsystemFilesへ入れたキー。 */
const stagedSystemFiles = new Set<string>()
/** 補完ライブラリの取得済みバイト列（再取得回避用キャッシュ）。 */
const extraLibCache = new Map<string, Uint8Array>()

/**
 * 前回配置したrootfs/基本ファイルをsystemFilesから外す。
 * 外さないと、rootfsを更新・削除しても古いファイルが残り続け、
 * put()の「既存優先」で新しい内容も反映されない。
 * loadExecutableが入れた同梱ライブラリは対象外（記録していない）。
 */
function clearStagedSystemFiles(emulator: X86Emulator): void {
  const systemFiles = emulator.runtime.systemFiles
  for (const key of stagedSystemFiles) systemFiles.delete(key)
  stagedSystemFiles.clear()
}

async function stageRootfs(
  emulator: X86Emulator,
  rootfs: FileTree,
  links: Record<string, string>
): Promise<void> {
  const systemFiles = emulator.runtime.systemFiles
  const put = (guestPath: string, data: Uint8Array) => {
    const base = guestPath.slice(guestPath.lastIndexOf('/') + 1)
    if (BUNDLED_SONAMES.has(base) && guestPath.includes('/lib')) return
    if (!systemFiles.has(guestPath)) {
      systemFiles.set(guestPath, data)
      stagedSystemFiles.add(guestPath)
    }
  }
  for (const [rel, data] of Object.entries(rootfs)) {
    put(`/${rel}`, data)
    if (rel.startsWith('usr/lib/x86_64-linux-gnu/')) {
      put(`/lib/x86_64-linux-gnu/${rel.slice('usr/lib/x86_64-linux-gnu/'.length)}`, data)
    }
  }
  const rootfsEntries = Object.entries(rootfs)
  for (const [rel, target] of Object.entries(links)) {
    const dir = rel.slice(0, rel.lastIndexOf('/'))
    const resolved = target.startsWith('/')
      ? target.slice(1)
      : normalizePath(dir === '' ? target : `${dir}/${target}`)
    if (resolved == null) continue
    const data = rootfs[resolved]
    if (data != null) {
      put(`/${rel}`, data)
      if (rel.startsWith('usr/lib/x86_64-linux-gnu/')) {
        put(`/lib/x86_64-linux-gnu/${rel.slice('usr/lib/x86_64-linux-gnu/'.length)}`, data)
      }
      continue
    }
    // ディレクトリへのsymlink（例: ghostscriptのiccprofiles ->
    // ../../color/icc/ghostscript）は、リンク先配下のファイルを
    // リンクパス配下へ展開して配置する。systemFilesは実ファイル
    // のみのため、展開しないとリンク経由のパスが存在しない
    const prefix = `${resolved}/`
    for (const [fileRel, fileData] of rootfsEntries) {
      if (!fileRel.startsWith(prefix)) continue
      const expanded = `${rel}/${fileRel.slice(prefix.length)}`
      put(`/${expanded}`, fileData)
      if (expanded.startsWith('usr/lib/x86_64-linux-gnu/')) {
        put(
          `/lib/x86_64-linux-gnu/${expanded.slice('usr/lib/x86_64-linux-gnu/'.length)}`,
          fileData
        )
      }
    }
  }
  // rootfs側ライブラリが依存する同梱ライブラリ（libm等）は、
  // 主プログラムのneededに無いと取得されないため明示的に補う
  for (const soname of ['libm.so.6', 'libstdc++.so.6', 'libgcc_s.so.1']) {
    const guestPath = `/lib/x86_64-linux-gnu/${soname}`
    if (systemFiles.has(guestPath)) continue
    try {
      let bytes = extraLibCache.get(soname)
      if (bytes == null) {
        bytes = await fetchBytesCapped(
          `${ELF_DIST_BASE}assets/linux/${soname}`,
          64 * 1024 * 1024,
          soname
        )
        extraLibCache.set(soname, bytes)
      }
      systemFiles.set(guestPath, bytes)
      stagedSystemFiles.add(guestPath)
    } catch {
      // 取得できなければ実行時のライブラリ不足エラーとして現れる
    }
  }
}

/**
 * ゲストの基本ファイル（/etc/passwd等）を配置する。rootfsに実物が
 * あればそちらを優先する。ゲストuidは0のため、nanoのロックファイル
 * identity判定や履歴保存（~/.local/share/nano）が警告なく動くよう
 * rootのホーム配下も用意する（systemFilesはファイル実体のみのため
 * ディレクトリは.keepで作る）。
 */
function stageGuestBasics(emulator: X86Emulator): void {
  const systemFiles = emulator.runtime.systemFiles
  const put = (guestPath: string, text: string) => {
    if (!systemFiles.has(guestPath)) {
      systemFiles.set(guestPath, new TextEncoder().encode(text))
      stagedSystemFiles.add(guestPath)
    }
  }
  put(
    '/etc/passwd',
    'root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000:user:/root:/bin/sh\n'
  )
  put('/etc/group', 'root:x:0:\nuser:x:1000:\n')
  put('/root/.local/share/nano/.keep', '')
  // 一時ファイル置き場と用紙サイズ。/etc/papersizeは通常libpaperの
  // maintainer scriptが作るが、dpkg展開では実行されないため補う
  // （ghostscript等が参照する）
  put('/tmp/.keep', '')
  put('/var/tmp/.keep', '')
  put('/etc/papersize', 'a4\n')
  for (const [name, encoded] of [
    ['xterm', TERMINFO_XTERM],
    ['xterm-256color', TERMINFO_XTERM_256COLOR]
  ] as const) {
    const guestPath = `/usr/share/terminfo/x/${name}`
    if (!systemFiles.has(guestPath)) {
      systemFiles.set(guestPath, base64ToBytes(encoded))
      stagedSystemFiles.add(guestPath)
    }
  }
}

/**
 * 同梱terminfo（ncurses-base由来、ncursesライセンス）。
 * nano/less等の依存にはncurses-baseが含まれない（Debianでは必須
 * パッケージとして常在が前提）ため、rootfsにterminfoが無いと
 * "Error opening terminal" になる。xterm系2件だけを補い、
 * rootfs側に実物があればそちらを優先する。末尾が欠けたファイルだと
 * infocmpは読めてもsetupterm（nano/tput）が失敗するため、必ず完全な
 * ファイルを置くこと（xterm 3991B / xterm-256color 4071B）。
 */
const TERMINFO_XTERM =
  'GgE9ACYADwCdARAGeHRlcm18eHRlcm0tZGViaWFufHh0ZXJtIHRlcm1pbmFsIGVtdWxhdG9yIChYIFdpbmRvdyBTeXN0ZW0pAAAB' +
  'AAABAAAAAQAAAAABAQAAAAAAAAABAAABAAABAAAAAAAAAAABAFAACAAYAP//////////////////////////CABAAAAABAAGAAgA' +
  'GQAeACYAKgAuAP//OQBKAEwAUABXAP//WQBmAP//agBuAHgAfAD/////gACEAIkAjgD//6AApQCqAP//rwC0ALkAvgDHAMsA0gD/' +
  '/+QA6QDvAPUA////////BwH///////8ZAf//HQH///////8fAf//JAH//////////ygBLAEyATYBOgE+AUQBSgFQAVYBXAFgAf//' +
  'ZQH//2kBbgFzAXcBfgH//4UBiQGRAf////////////////////////////+ZAaIBqwH//64BtwHAAckB0gHbAeQB7QH2Af8B////' +
  '////CAIMAhECFgIqAi0C/////z8CQgJNAlACUgJVArIC//+1Av//////////twK7Ar8CwwLHAv/////LAv//AAP/////BAMKA///' +
  '//////////8QA/////////////8UAxgD//////////////////////////////////////////////////////////////////8c' +
  'A/////8jA///////////KgMxAzgD/////z8D//9GA////////00D/////////////1QDWgNgA2cDbgN1A3wDhAOMA5QDnAOkA6wD' +
  'tAO8A8MDygPRA9gD4APoA/AD+AMABAgEEAQYBB8EJgQtBDQEPAREBEwEVARcBGQEbAR0BHsEggSJBJAEmASgBKgEsAS4BMAEyATQ' +
  'BNcE3gTlBOoE///////////////////////////////////////////////////////////xBPwEAQUUBRgF//////////8hBWcF' +
  '//////////////////+tBf///////////////////////7IF////////////////////////////////////////////////////' +
  '/7gFyQX/////////////////////////////2wX////////fBekF///////////////////zBf//////////////////////////' +
  '/////////////////////////////////////////////////////////////////////////////////////woGDQYbW1oABwAN' +
  'ABtbJWklcDElZDslcDIlZHIAG1szZwAbW0gbWzJKABtbSwAbW0oAG1slaSVwMSVkRwAbWyVpJXAxJWQ7JXAyJWRIAAoAG1tIABtb' +
  'PzI1bAAIABtbPzEybBtbPzI1aAAbW0MAG1tBABtbPzEyOzI1aAAbW1AAG1tNABsoMAAbWzVtABtbMW0AG1s/MTA0OWgbWzIyOzA7' +
  'MHQAG1sybQAbWzRoABtbOG0AG1s3bQAbWzdtABtbNG0AG1slcDElZFgAGyhCABsoQhtbbQAbWz8xMDQ5bBtbMjM7MDswdAAbWzRs' +
  'ABtbMjdtABtbMjRtABtbPzVoJDwxMDAvPhtbPzVsABtbIXAbWz8zOzRsG1s0bBs+ABtbTAB/ABtbM34AG09CABtPUAAbWzIxfgAb' +
  'T1EAG09SABtPUwAbWzE1fgAbWzE3fgAbWzE4fgAbWzE5fgAbWzIwfgAbT0gAG1syfgAbT0QAG1s2fgAbWzV+ABtPQwAbWzE7MkIA' +
  'G1sxOzJBABtPQQAbWz8xbBs+ABtbPzFoGz0AG1s/MTAzNGwAG1s/MTAzNGgAG0UAG1slcDElZFAAG1slcDElZE0AG1slcDElZEIA' +
  'G1slcDElZEAAG1slcDElZFMAG1slcDElZEwAG1slcDElZEQAG1slcDElZEMAG1slcDElZFQAG1slcDElZEEAG1tpABtbNGkAG1s1' +
  'aQAlcDElYxtbJXAyJXsxfSUtJWRiABtjABtbIXAbWz8zOzRsG1s0bBs+ABs4ABtbJWklcDElZGQAGzcACgAbTQAlPyVwOSV0Gygw' +
  'JWUbKEIlOxtbMCU/JXA2JXQ7MSU7JT8lcDUldDsyJTslPyVwMiV0OzQlOyU/JXAxJXAzJXwldDs3JTslPyVwNCV0OzUlOyU/JXA3' +
  'JXQ7OCU7bQAbSAAJABtPdwAbT3kAG091ABtPcQAbT3MAYGBhYWZmZ2dpaWpqa2tsbG1tbm5vb3BwcXFycnNzdHR1dXZ2d3d4eHl5' +
  'enp7e3x8fX1+fgAbW1oAG1s/N2gAG1s/N2wAG09FABtPRgAbT00AG1szOzJ+ABtbMTsyRgAbWzE7MkgAG1syOzJ+ABtbMTsyRAAb' +
  'WzY7Mn4AG1s1OzJ+ABtbMTsyQwAbWzIzfgAbWzI0fgAbWzE7MlAAG1sxOzJRABtbMTsyUgAbWzE7MlMAG1sxNTsyfgAbWzE3OzJ+' +
  'ABtbMTg7Mn4AG1sxOTsyfgAbWzIwOzJ+ABtbMjE7Mn4AG1syMzsyfgAbWzI0OzJ+ABtbMTs1UAAbWzE7NVEAG1sxOzVSABtbMTs1' +
  'UwAbWzE1OzV+ABtbMTc7NX4AG1sxODs1fgAbWzE5OzV+ABtbMjA7NX4AG1syMTs1fgAbWzIzOzV+ABtbMjQ7NX4AG1sxOzZQABtb' +
  'MTs2UQAbWzE7NlIAG1sxOzZTABtbMTU7Nn4AG1sxNzs2fgAbWzE4OzZ+ABtbMTk7Nn4AG1syMDs2fgAbWzIxOzZ+ABtbMjM7Nn4A' +
  'G1syNDs2fgAbWzE7M1AAG1sxOzNRABtbMTszUgAbWzE7M1MAG1sxNTszfgAbWzE3OzN+ABtbMTg7M34AG1sxOTszfgAbWzIwOzN+' +
  'ABtbMjE7M34AG1syMzszfgAbWzI0OzN+ABtbMTs0UAAbWzE7NFEAG1sxOzRSABtbMUsAG1s/NjlsABtbJWklZDslZFIAG1s2bgAb' +
  'Wz8lWzswMTIzNDU2Nzg5XWMAG1tjABtbMzk7NDltABtbMyU/JXAxJXsxfSU9JXQ0JWUlcDElezN9JT0ldDYlZSVwMSV7NH0lPSV0' +
  'MSVlJXAxJXs2fSU9JXQzJWUlcDElZCU7bQAbWzQlPyVwMSV7MX0lPSV0NCVlJXAxJXszfSU9JXQ2JWUlcDElezR9JT0ldDElZSVw' +
  'MSV7Nn0lPSV0MyVlJXAxJWQlO20AG1szbQAbWzIzbQAbWz82OWgbWyVpJXAxJWRzABtbPzY5aBtbJWk7JXAxJWRzABtbPAAbWzMl' +
  'cDElZG0AG1s0JXAxJWRtABtbPzY5aBtbJWklcDElZDslcDIlZHMAG2wAG20AAwAAAFYArwBTBAEBAQAAAAkAEgAZACUAKgA8AEMA' +
  'SgBPAFUAXwB/AIUAjgCXAJ4ApQCsALMAugDBAMgAzwDWAN0A5ADrAPIA+QAAAQcBDgEVARwBIwEqATEBOAE/AUYBTQFUAVsBYgFp' +
  'AXABdwF+AYUBjAGTAZoBoQGoAa8BtgG9AcQBywHSAdkB4AHnAe4B9QH8AQMCBwILAg8CEwIXAhsCHwIjAicCKwIvAjMCNwI7AkEC' +
  'WgJfAoQCAAADAAYACQAMAA8AEgAVABgAGwAeACEAJAAnACoALQAwADMANgA7AEAARQBKAE8AUwBYAF0AYgBnAGwAcgB4AH4AhACK' +
  'AJAAlgCcAKIAqACtALIAtwC8AMEAxwDNANMA2QDfAOUA6wDxAPcA/QADAQkBDwEVARsBIQEnAS0BMwE5AT0BQgFHAUwBUQFWAVoB' +
  'XgFiAWYBagFwAXYBfAGCAYgBjgGUAZkBnwGkAacBrAGvARtbPzIwMDRsABtbPzIwMDRoABtdMTEyBwAbXTEyOyVwMSVzBwAbWzNK' +
  'ABtdNTI7JXAxJXM7JXAyJXMHABtbMjAxfgAbWzIwMH4AG1s+YwAbWzIgcQAbWyVwMSVkIHEAG1s/MTAwNjsxMDAwJT8lcDElezF9' +
  'JT0ldGglZWwlOwAbWz4wcQAbWz8xMDA0bAAbWz8xMDA0aAAbWzM7M34AG1szOzR+ABtbMzs1fgAbWzM7Nn4AG1szOzd+ABtbMTsy' +
  'QgAbWzE7M0IAG1sxOzRCABtbMTs1QgAbWzE7NkIAG1sxOzdCABtbMTszRgAbWzE7NEYAG1sxOzVGABtbMTs2RgAbWzE7N0YAG1sx' +
  'OzNIABtbMTs0SAAbWzE7NUgAG1sxOzZIABtbMTs3SAAbWzI7M34AG1syOzR+ABtbMjs1fgAbWzI7Nn4AG1syOzd+ABtbMTszRAAb' +
  'WzE7NEQAG1sxOzVEABtbMTs2RAAbWzE7N0QAG1s2OzN+ABtbNjs0fgAbWzY7NX4AG1s2OzZ+ABtbNjs3fgAbWzU7M34AG1s1OzR+' +
  'ABtbNTs1fgAbWzU7Nn4AG1s1Ozd+ABtbMTszQwAbWzE7NEMAG1sxOzVDABtbMTs2QwAbWzE7N0MAG1sxOzJBABtbMTszQQAbWzE7' +
  'NEEAG1sxOzVBABtbMTs2QQAbWzE7N0EAG094ABtPdAAbT3YAG09yABtPRQAbT2sAG09sABtPbwAbT24AG09qABtPbQAbT3AAG1tJ' +
  'ABtbTwAbWzI5bQAbXFs0MTtbMS02XVswLTldWzAtOV07MGMAG1s5bQAbWzwlaSVwMyVkOyVwMSVkOyVwMiVkOyU/JXA0JXRNJWVt' +
  'JTsAG1A+XHxYVGVybVwoWzEtOV1bMC05XStcKRtcXABBWABYRgBYVABCRABCRQBDcgBDcwBFMwBNcwBQRQBQUwBSVgBTZQBTcwBY' +
  'TQBYUgBmZABmZQBrREMzAGtEQzQAa0RDNQBrREM2AGtEQzcAa0ROAGtETjMAa0RONABrRE41AGtETjYAa0RONwBrRU5EMwBrRU5E' +
  'NABrRU5ENQBrRU5ENgBrRU5ENwBrSE9NMwBrSE9NNABrSE9NNQBrSE9NNgBrSE9NNwBrSUMzAGtJQzQAa0lDNQBrSUM2AGtJQzcA' +
  'a0xGVDMAa0xGVDQAa0xGVDUAa0xGVDYAa0xGVDcAa05YVDMAa05YVDQAa05YVDUAa05YVDYAa05YVDcAa1BSVjMAa1BSVjQAa1BS' +
  'VjUAa1BSVjYAa1BSVjcAa1JJVDMAa1JJVDQAa1JJVDUAa1JJVDYAa1JJVDcAa1VQAGtVUDMAa1VQNABrVVA1AGtVUDYAa1VQNwBr' +
  'YTIAa2IxAGtiMwBrYzIAa3A1AGtwQUREAGtwQ01BAGtwRElWAGtwRE9UAGtwTVVMAGtwU1VCAGtwWlJPAGt4SU4Aa3hPVVQAcm14' +
  'eABydgBzbXh4AHhtAHhyAA=='
const TERMINFO_XTERM_256COLOR =
  'HgIlACYADwCdAVoGeHRlcm0tMjU2Y29sb3J8eHRlcm0gd2l0aCAyNTYgY29sb3JzAAABAAABAAAAAQAAAAABAQAAAAAAAAABAAAB' +
  'AAEBAAAAAAAAAAABAFAAAAAIAAAAGAAAAP////////////////////////////////////////////////////8AAQAAAAABAAAA' +
  'BAAGAAgAGQAeACYAKgAuAP//OQBKAEwAUABXAP//WQBmAP//agBuAHgAfAD/////gACEAIkAjgD//6AApQCqAP//rwC0ALkAvgDH' +
  'AMsA0gD//+QA6QDvAPUA////////BwH///////8ZAf//HQH///////8fAf//JAH//////////ygBLAEyATYBOgE+AUQBSgFQAVYB' +
  'XAFgAf//ZQH//2kBbgFzAXcBfgH//4UBiQGRAf////////////////////////////+ZAaIBqwH//64BtwHAAckB0gHbAeQB7QH2' +
  'Af8B////////CAIMAhECFgIqAjMC/////0UCSAJTAlYCWAJbArgC//+7Av//////////vQLBAsUCyQLNAv/////RAv//BgP/////' +
  'CgMQA/////////////8WA/////////////8aAx4D////////////////////////////////////////////////////////////' +
  '//////8iA/////8pA///////////MAM3Az4D/////0UD//9MA////////1MD/////////////1oDYANmA20DdAN7A4IDigOSA5oD' +
  'ogOqA7IDugPCA8kD0APXA94D5gPuA/YD/gMGBA4EFgQeBCUELAQzBDoEQgRKBFIEWgRiBGoEcgR6BIEEiASPBJYEngSmBK4EtgS+' +
  'BMYEzgTWBN0E5ATrBPAE///////////////////////////////////////////////////////////3BAIFBwUaBR4FJwUuBf//' +
  '//////////////////////////+MBf///////////////////////5EF////////////////////////////////////////////' +
  '/////////5cFqAX/////////////////////////////ugX///////++Bf0F//////////////////89Bv//////////////////' +
  '/////////////////////////////////////////////////////////////////////////////////////////////1QGVwYb' +
  'W1oABwANABtbJWklcDElZDslcDIlZHIAG1szZwAbW0gbWzJKABtbSwAbW0oAG1slaSVwMSVkRwAbWyVpJXAxJWQ7JXAyJWRIAAoA' +
  'G1tIABtbPzI1bAAIABtbPzEybBtbPzI1aAAbW0MAG1tBABtbPzEyOzI1aAAbW1AAG1tNABsoMAAbWzVtABtbMW0AG1s/MTA0OWgb' +
  'WzIyOzA7MHQAG1sybQAbWzRoABtbOG0AG1s3bQAbWzdtABtbNG0AG1slcDElZFgAGyhCABsoQhtbbQAbWz8xMDQ5bBtbMjM7MDsw' +
  'dAAbWzRsABtbMjdtABtbMjRtABtbPzVoJDwxMDAvPhtbPzVsABtbIXAbWz8zOzRsG1s0bBs+ABtbTAB/ABtbM34AG09CABtPUAAb' +
  'WzIxfgAbT1EAG09SABtPUwAbWzE1fgAbWzE3fgAbWzE4fgAbWzE5fgAbWzIwfgAbT0gAG1syfgAbT0QAG1s2fgAbWzV+ABtPQwAb' +
  'WzE7MkIAG1sxOzJBABtPQQAbWz8xbBs+ABtbPzFoGz0AG1s/MTAzNGwAG1s/MTAzNGgAG0UAG1slcDElZFAAG1slcDElZE0AG1sl' +
  'cDElZEIAG1slcDElZEAAG1slcDElZFMAG1slcDElZEwAG1slcDElZEQAG1slcDElZEMAG1slcDElZFQAG1slcDElZEEAG1tpABtb' +
  'NGkAG1s1aQAlcDElYxtbJXAyJXsxfSUtJWRiABtjG10xMDQHABtbIXAbWz8zOzRsG1s0bBs+ABs4ABtbJWklcDElZGQAGzcACgAb' +
  'TQAlPyVwOSV0GygwJWUbKEIlOxtbMCU/JXA2JXQ7MSU7JT8lcDUldDsyJTslPyVwMiV0OzQlOyU/JXAxJXAzJXwldDs3JTslPyVw' +
  'NCV0OzUlOyU/JXA3JXQ7OCU7bQAbSAAJABtPdwAbT3kAG091ABtPcQAbT3MAYGBhYWZmZ2dpaWpqa2tsbG1tbm5vb3BwcXFycnNz' +
  'dHR1dXZ2d3d4eHl5enp7e3x8fX1+fgAbW1oAG1s/N2gAG1s/N2wAG09FABtPRgAbT00AG1szOzJ+ABtbMTsyRgAbWzE7MkgAG1sy' +
  'OzJ+ABtbMTsyRAAbWzY7Mn4AG1s1OzJ+ABtbMTsyQwAbWzIzfgAbWzI0fgAbWzE7MlAAG1sxOzJRABtbMTsyUgAbWzE7MlMAG1sx' +
  'NTsyfgAbWzE3OzJ+ABtbMTg7Mn4AG1sxOTsyfgAbWzIwOzJ+ABtbMjE7Mn4AG1syMzsyfgAbWzI0OzJ+ABtbMTs1UAAbWzE7NVEA' +
  'G1sxOzVSABtbMTs1UwAbWzE1OzV+ABtbMTc7NX4AG1sxODs1fgAbWzE5OzV+ABtbMjA7NX4AG1syMTs1fgAbWzIzOzV+ABtbMjQ7' +
  'NX4AG1sxOzZQABtbMTs2UQAbWzE7NlIAG1sxOzZTABtbMTU7Nn4AG1sxNzs2fgAbWzE4OzZ+ABtbMTk7Nn4AG1syMDs2fgAbWzIx' +
  'OzZ+ABtbMjM7Nn4AG1syNDs2fgAbWzE7M1AAG1sxOzNRABtbMTszUgAbWzE7M1MAG1sxNTszfgAbWzE3OzN+ABtbMTg7M34AG1sx' +
  'OTszfgAbWzIwOzN+ABtbMjE7M34AG1syMzszfgAbWzI0OzN+ABtbMTs0UAAbWzE7NFEAG1sxOzRSABtbMUsAG1s/NjlsABtbJWkl' +
  'ZDslZFIAG1s2bgAbWz8lWzswMTIzNDU2Nzg5XWMAG1tjABtbMzk7NDltABtdMTA0BwAbXTQ7JXAxJWQ7cmdiOiVwMiV7MjU1fSUq' +
  'JXsxMDAwfSUvJTIuMlgvJXAzJXsyNTV9JSolezEwMDB9JS8lMi4yWC8lcDQlezI1NX0lKiV7MTAwMH0lLyUyLjJYG1wAG1szbQAb' +
  'WzIzbQAbWz82OWgbWyVpJXAxJWRzABtbPzY5aBtbJWk7JXAxJWRzABtbPAAbWyU/JXAxJXs4fSU8JXQzJXAxJWQlZSVwMSV7MTZ9' +
  'JTwldDklcDElezh9JS0lZCVlMzg7NTslcDElZCU7bQAbWyU/JXAxJXs4fSU8JXQ0JXAxJWQlZSVwMSV7MTZ9JTwldDEwJXAxJXs4' +
  'fSUtJWQlZTQ4OzU7JXAxJWQlO20AG1s/NjloG1slaSVwMSVkOyVwMiVkcwAbbAAbbQADAAAAVgCvAFMEAQEBAAAACQASABkAJQAq' +
  'ADwAQwBKAE8AVQBfAH8AhQCOAJcAngClAKwAswC6AMEAyADPANYA3QDkAOsA8gD5AAABBwEOARUBHAEjASoBMQE4AT8BRgFNAVQB' +
  'WwFiAWkBcAF3AX4BhQGMAZMBmgGhAagBrwG2Ab0BxAHLAdIB2QHgAecB7gH1AfwBAwIHAgsCDwITAhcCGwIfAiMCJwIrAi8CMwI3' +
  'AjsCQQJaAl8ChAIAAAMABgAJAAwADwASABUAGAAbAB4AIQAkACcAKgAtADAAMwA2ADsAQABFAEoATwBTAFgAXQBiAGcAbAByAHgA' +
  'fgCEAIoAkACWAJwAogCoAK0AsgC3ALwAwQDHAM0A0wDZAN8A5QDrAPEA9wD9AAMBCQEPARUBGwEhAScBLQEzATkBPQFCAUcBTAFR' +
  'AVYBWgFeAWIBZgFqAXABdgF8AYIBiAGOAZQBmQGfAaQBpwGsAa8BG1s/MjAwNGwAG1s/MjAwNGgAG10xMTIHABtdMTI7JXAxJXMH' +
  'ABtbM0oAG101MjslcDElczslcDIlcwcAG1syMDF+ABtbMjAwfgAbWz5jABtbMiBxABtbJXAxJWQgcQAbWz8xMDA2OzEwMDAlPyVw' +
  'MSV7MX0lPSV0aCVlbCU7ABtbPjBxABtbPzEwMDRsABtbPzEwMDRoABtbMzszfgAbWzM7NH4AG1szOzV+ABtbMzs2fgAbWzM7N34A' +
  'G1sxOzJCABtbMTszQgAbWzE7NEIAG1sxOzVCABtbMTs2QgAbWzE7N0IAG1sxOzNGABtbMTs0RgAbWzE7NUYAG1sxOzZGABtbMTs3' +
  'RgAbWzE7M0gAG1sxOzRIABtbMTs1SAAbWzE7NkgAG1sxOzdIABtbMjszfgAbWzI7NH4AG1syOzV+ABtbMjs2fgAbWzI7N34AG1sx' +
  'OzNEABtbMTs0RAAbWzE7NUQAG1sxOzZEABtbMTs3RAAbWzY7M34AG1s2OzR+ABtbNjs1fgAbWzY7Nn4AG1s2Ozd+ABtbNTszfgAb' +
  'WzU7NH4AG1s1OzV+ABtbNTs2fgAbWzU7N34AG1sxOzNDABtbMTs0QwAbWzE7NUMAG1sxOzZDABtbMTs3QwAbWzE7MkEAG1sxOzNB' +
  'ABtbMTs0QQAbWzE7NUEAG1sxOzZBABtbMTs3QQAbT3gAG090ABtPdgAbT3IAG09FABtPawAbT2wAG09vABtPbgAbT2oAG09tABtP' +
  'cAAbW0kAG1tPABtbMjltABtcWzQxO1sxLTZdWzAtOV1bMC05XTswYwAbWzltABtbPCVpJXAzJWQ7JXAxJWQ7JXAyJWQ7JT8lcDQl' +
  'dE0lZW0lOwAbUD5cfFhUZXJtXChbMS05XVswLTldK1wpG1xcAEFYAFhGAFhUAEJEAEJFAENyAENzAEUzAE1zAFBFAFBTAFJWAFNl' +
  'AFNzAFhNAFhSAGZkAGZlAGtEQzMAa0RDNABrREM1AGtEQzYAa0RDNwBrRE4Aa0ROMwBrRE40AGtETjUAa0RONgBrRE43AGtFTkQz' +
  'AGtFTkQ0AGtFTkQ1AGtFTkQ2AGtFTkQ3AGtIT00zAGtIT000AGtIT001AGtIT002AGtIT003AGtJQzMAa0lDNABrSUM1AGtJQzYA' +
  'a0lDNwBrTEZUMwBrTEZUNABrTEZUNQBrTEZUNgBrTEZUNwBrTlhUMwBrTlhUNABrTlhUNQBrTlhUNgBrTlhUNwBrUFJWMwBrUFJW' +
  'NABrUFJWNQBrUFJWNgBrUFJWNwBrUklUMwBrUklUNABrUklUNQBrUklUNgBrUklUNwBrVVAAa1VQMwBrVVA0AGtVUDUAa1VQNgBr' +
  'VVA3AGthMgBrYjEAa2IzAGtjMgBrcDUAa3BBREQAa3BDTUEAa3BESVYAa3BET1QAa3BNVUwAa3BTVUIAa3BaUk8Aa3hJTgBreE9V' +
  'VABybXh4AHJ2AHNteHgAeG0AeHIA'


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

self.onmessage = serialMessageHandler<ToolRequest>(async (event) => {
  const req = event.data
  if (req.type !== 'run') return
  setLocaleOverride(req.locale ?? null)
  const { id } = req
  try {
    if (req.wasm == null) throw new Error(t('worker.elf.noBinary'))
    const emulator = await loadEmulator(id)
    const mod = await modulePromise!
    const sync = new WriteSyncReporter((changes, transfer) =>
      post({ type: 'fsync', id, changes }, transfer)
    )
    const treeFs = new TreeFileSystem(
      req.files,
      sync,
      req.filesRoot ?? req.cwd,
      req.cwd,
      req.lazyFsSab != null ? new LazyFsClient(req.lazyFsSab) : null
    )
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
      clearStagedSystemFiles(emulator)
      if (req.rootfs != null) {
        await stageRootfs(emulator, req.rootfs, req.rootfsLinks ?? {})
      }
      stageGuestBasics(emulator)
      // rootfsで満たされるライブラリは不足として警告しない
      const rootfsSonames = new Set(
        Object.keys(req.rootfs ?? {})
          .concat(Object.keys(req.rootfsLinks ?? {}))
          .map((path) => path.slice(path.lastIndexOf('/') + 1))
      )
      const missing = info.missing.filter((soname) => !rootfsSonames.has(soname))
      if (missing.length > 0) {
        const data = new TextEncoder().encode(
          t('worker.elf.missingLibs', { missing: missing.join(', ') })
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
        // 実行は命令数スライスで区切る。無制限に回す（runUntilBlocked）と
        // blink側の監視で長時間CPUを使うプログラム（ghostscript等）が
        // SIGXCPUで殺されるため、limitで止まるたびに再開する。
        // 入力待ちで止まるたびにSABチャネルでブロッキング読み取りして
        // provideInputし、再開する。cooked時はターミナルがEnterで1行分を
        // まとめて書くためそのまま行入力になり、TUI raw時はキー入力が
        // 逐次届く。blink側のキューがcanonical読み取り（LFで区切る）を担う。
        // パイプ入力はメイン側が書いてEOFにしているため即座に返る。
        // EOF（空読み）はEND_OF_INPUTで、その読み取りだけ0バイトになる
        const RUN_SLICE_INSTRUCTIONS = 20_000_000
        for (;;) {
          await emulator.run(RUN_SLICE_INSTRUCTIONS)
          stop = emulator.stopReason
          if (stop?.kind === 'limit') {
            sync.flushNow()
            continue
          }
          if (stop?.kind === 'wait') {
            // sleep等の待ち。blink側タイマーが自動で再開するが、
            // run()は待ちに入った時点で戻るため、残り時間だけ待って
            // から再開を試みる（既に再開済みならresumeWaitはfalse）
            sync.flushNow()
            const remaining =
              emulator.getWaitRequest()?.remainingMilliseconds ?? 100
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(Math.max(remaining, 0), 60_000) + 10)
            )
            emulator.resumeWait()
            continue
          }
          if (stop?.kind !== 'input') break
          // 入力待ちでブロックする前に未送信の変更を同期する
          // （ブロック中はデバウンスタイマーが動かないため）
          sync.flushNow()
          const reader = current?.reader
          if (reader == null) {
            emulator.provideInput(mod.END_OF_INPUT)
          } else {
            const bytes = reader.read(64 * 1024)
            emulator.provideInput(
              bytes.length === 0 ? mod.END_OF_INPUT : bytes
            )
          }
        }
      } finally {
        nativeModule.blinkenlibSetProgramArguments = original
        // 停止直後はprogramSourcesが立っていてunmountできないため先にclearする
        emulator.clearExecution()
        emulator.mountProjectFileSystem(null)
      }
      let code = stop?.exitCode ?? 1
      if (stop?.kind === 'load-fail') {
        const data = new TextEncoder().encode(
          t('worker.elf.loadFailed', { command: req.args[0], detail: stop.details })
        )
        post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])
        code = 126
      } else if (stop?.kind === 'signal' && stop.signal != null) {
        const data = new TextEncoder().encode(
          `${stop.signal.description} (${stop.signal.name})\n`
        )
        post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])
      }
      sync.flushNow()
      const files = { ...treeFs.files }
      for (const name of treeFs.lazyFetched) delete files[name]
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
})
