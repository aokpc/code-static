// FS 実体の所有者である VFS デーモン Worker への接続層
// （移行第1.5段階: OPFS実体、第7段階: 所有権移行・多タブ共有）。
//
// デーモン Worker が OPFS（不可時は IndexedDB）上の /home・/tmp・
// rootfs overlay・/mnt（WebAccess 実フォルダ）全体を所有し、
// メインスレッドは ZenFS の各マウントとして AsyncFsClient 経由で
// 同じ実体へ接続する。エディタ・シェル・git・LSP・プレビュー等の既存
// ZenFS 利用者はそのままデーモン実体を見て、Node/WASI 等の新エンジン
// プロセスも SAB チャネルで同じデーモンへ接続する（FSの正は1つ。
// ZenFS はパス解決と既存API互換のための接続層であり、実体や
// キャッシュを持たない）。
//
// 多タブ共有（第7段階）: リーダータブだけがデーモン Worker を
// 起動し、フォロワータブは SharedWorker 経由で同じデーモンへ
// 接続する（src/avfs/vfs/multi-tab.js）。リーダーが閉じると
// フォロワーが昇格してデーモンを起動し直す。SharedWorker /
// Web Locks が無い環境では単一タブ方式（他タブは EBUSY）へ落ちる。
//
// 旧 IndexedDB ストア browser-ide-home は開かない（移行しない決定）。
// VSCode ユーザーデータ・拡張記録・git トークン等は従来どおり
// IndexedDB 側に残る（setup.ts / git.ts 等、本モジュールの対象外）。
import {
  FileSystem,
  Inode,
  type CreationOptions,
  type InodeLike,
  type UsageInfo
} from '@zenfs/core'
import { createModuleWorker } from './worker-blob'
// 素JSモジュール。型宣言は各モジュール横の .d.ts / src/avfs/index.d.ts
import { AsyncFsClient } from '../avfs/vfs/clients.js'
import { MultiTabFsHost } from '../avfs/vfs/multi-tab.js'
import type { FsStat, WatchEvent } from '../avfs/index.js'
import daemonWorkerUrl from '../avfs/workers/vfs-daemon.worker.js?worker&url'
import sharedWorkerUrl from '../avfs/vfs/multi-tab-shared.js?worker&url'

export type HomeBackendPreference = 'opfs' | 'indexeddb'
export type HomeBackendActual = 'opfs' | 'indexeddb' | 'memory'

export interface HomeBackendInfo {
  /** 設定 code-static.runtime.fs.backend の値（既定 opfs） */
  requested: HomeBackendPreference
  /** 実際に使われている実体。opfs 要求で indexeddb ならフォールバック */
  actual: HomeBackendActual
  /** フォールバック理由（通常時は null） */
  fallbackReason: string | null
  /** navigator.storage.persist() の結果（不明なら null） */
  persisted: boolean | null
  /** navigator.storage.estimate() の使用量（オリジン全体） */
  usage: number | null
  /** navigator.storage.estimate() のクォータ上限（オリジン全体） */
  quota: number | null
  /** 多タブ共有での役割（第7段階） */
  role: 'leader' | 'follower' | null
  /** SharedWorker 共有が有効か（false は単一タブ方式） */
  multiTabShared: boolean
}

/**
 * デーモンへのメッセージ送り先（Worker 互換の最小形）。
 * リーダータブでは自デーモンへ、フォロワータブでは SharedWorker
 * 経由でリーダーのデーモンへ届く。応答（mounted 等）は
 * addEventListener('message') へ {data} 形で届く。
 */
export interface DaemonPortLike {
  postMessage(message: unknown, transfer?: unknown[]): void
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent) => void
  ): void
  removeEventListener(
    type: 'message',
    listener: (event: MessageEvent) => void
  ): void
}

export interface AvfsHome {
  info: HomeBackendInfo
  /** ZenFS の /home マウントに使うファイルシステム実体 */
  fileSystem: FileSystem
  /** ZenFS の /tmp マウント（デーモン所有。ゲストと同一実体） */
  tmpFileSystem: FileSystem
  /** ZenFS の /mnt マウント（デーモン所有。WebAccess 実フォルダ） */
  mntFileSystem: FileSystem
  /** ProcessManager の daemonPort に渡す（attach/detach を送る先） */
  daemonPort: DaemonPortLike
  client: AsyncFsClient
}

type WatchHandler = (path: string, type: 'create' | 'change' | 'delete') => void

let preference: HomeBackendPreference = 'opfs'
let homePromise: Promise<AvfsHome> | null = null
let currentInfo: HomeBackendInfo | null = null
let watchHandler: WatchHandler | null = null
let currentHost: MultiTabFsHost | null = null
const leaderChangeListeners = new Set<
  (event: { role: 'leader' | 'follower' }) => void
>()

/**
 * リーダー交代（昇格・新リーダー接続）の通知先を登録する。
 * デーモン側状態のうち再生できないもの（clang sysroot overlay 等）
 * のキャッシュ無効化に使う。
 */
export function onHomeLeaderChange(
  listener: (event: { role: 'leader' | 'follower' }) => void
): void {
  leaderChangeListeners.add(listener)
}

/**
 * 設定 code-static.runtime.fs.backend の反映先。
 * 実体の切替はデーモン起動時に決まるため、変更はリロード後に効く。
 * 起動済みの場合は次回起動分として保持するだけ（呼び出し側が案内する）。
 */
export function setHomeBackendPreference(
  value: HomeBackendPreference
): void {
  preference = value
}

export function homeBackendPreference(): HomeBackendPreference {
  return preference
}

/** 起動済みなら現在の実体情報、未起動なら null。 */
export function homeBackendInfo(): HomeBackendInfo | null {
  return currentInfo
}

/** デーモン側の変更（実行プロセスの書き込み等）の通知先を登録する。 */
export function setHomeWatchHandler(handler: WatchHandler): void {
  watchHandler = handler
}

function fsError(code: string, path?: string): Error & { code: string } {
  const e = new Error(path != null ? `${code}: ${path}` : code) as Error & {
    code: string
  }
  e.code = code
  return e
}

const S_IFMT = 0o170000
const S_IFREG = 0o100000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

interface KnownStat {
  size: number
  mode: number
  mtimeMs: number
}

/**
 * ZenFS FileSystem としてデーモンのサブツリー（/home・/tmp・/mnt）を
 * 公開する。パスはマウント相対（'/' = rootPath）。
 * 同期APIは持たない（ENOTSUP）。既存利用者は全て非同期経路であり、
 * 同期キャッシュを持つと実行プロセスの書き込みで古くなるため、
 * あえてキャッシュしない。実体・所有権はデーモン側にあり、これは
 * 既存 ZenFS 利用者（エディタ・git・LSP・プレビュー等）向けの
 * 接続層に過ぎない（第7段階の所有権移行後の最終形）。
 */
class AvfsDaemonFileSystem extends FileSystem {
  #client: AsyncFsClient
  #info: HomeBackendInfo
  #rootPath: string
  // touch() の差分判定用に最後に見た stat を覚える。ZenFS の vnode は
  // 変更のたびに inode 全体を touch へ渡すため、そのまま適用すると
  // chmod で mtime が巻き戻る・外部プロセスの追記を古い size で
  // 切り捨てる等の事故になる。記録と違う項目だけを実変更として適用する。
  #known = new Map<string, KnownStat>()

  constructor(
    client: AsyncFsClient,
    info: HomeBackendInfo,
    rootPath: string
  ) {
    super(0x61766673, 'avfs-daemon')
    this.#client = client
    this.#info = info
    this.#rootPath = rootPath
    this.label = `avfs-daemon ${rootPath} (${info.actual})`
  }

  #daemonPath(path: string): string {
    return path === '/' ? this.#rootPath : `${this.#rootPath}${path}`
  }

  #remember(path: string, st: FsStat): void {
    this.#known.set(path, {
      size: st.size,
      mode: st.mode,
      mtimeMs: st.mtimeMs
    })
    if (this.#known.size > 8192) {
      // 古い記録から捨てる（touch 差分判定の精度が落ちるだけ）
      const oldest = this.#known.keys().next().value
      if (oldest != null) this.#known.delete(oldest)
    }
  }

  #toInode(st: FsStat): Inode {
    return new Inode({
      ino: BigInt(st.ino),
      size: st.size,
      mode: st.mode,
      nlink: st.nlink,
      uid: 0,
      gid: 0,
      atimeMs: st.mtimeMs,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      birthtimeMs: st.ctimeMs,
      version: st.version
    })
  }

  override usage(): UsageInfo {
    const quota = this.#info.quota ?? 0
    const usage = this.#info.usage ?? 0
    return {
      totalSpace: quota,
      freeSpace: Math.max(0, quota - usage),
      blockSize: 4096
    }
  }

  async stat(path: string): Promise<Inode> {
    // ZenFS の stat は「リンク自体」の inode を返す契約
    // （辿るかどうかは VFS 層が決める）ため lstat を使う
    const st = await this.#client.lstat(this.#daemonPath(path))
    this.#remember(path, st)
    return this.#toInode(st)
  }

  async touch(
    path: string,
    metadata: Partial<InodeLike>
  ): Promise<void> {
    const daemonPath = this.#daemonPath(path)
    const current = await this.#client.lstat(daemonPath)
    const known = this.#known.get(path)
    const metaMode = metadata.mode
    const metaType = metaMode != null ? metaMode & S_IFMT : null
    const currentType = current.mode & S_IFMT

    // シンボリックリンク化: ZenFS は通常ファイルとして対象パスを書き、
    // 最後に mode の種別を S_IFLNK へ変えて touch する。デーモン側では
    // 内容を対象パスとして symlink に作り直す。
    if (metaType === S_IFLNK && currentType === S_IFREG) {
      const target = new TextDecoder().decode(
        await this.#client.readFile(daemonPath)
      )
      await this.#client.unlink(daemonPath)
      try {
        await this.#client.symlink(target, daemonPath)
      } catch (e) {
        // 作り直しに失敗したら元の内容を戻す（リンク対象文字列の喪失防止）
        await this.#client
          .writeFile(daemonPath, new TextEncoder().encode(target))
          .catch(() => {})
        throw e
      }
      const st = await this.#client.lstat(daemonPath)
      this.#remember(path, st)
      return
    }
    if (metaType != null && metaType !== 0 && metaType !== currentType) {
      throw fsError('EPERM', path)
    }

    // size: 記録と違う場合だけ実変更（truncate / 書き込み確定）。
    // 記録が無い場合は部分メタデータ {size} の事前 truncate だけ適用し、
    // inode 全体の touch では古い size で切り捨てない。
    if (
      metadata.size != null &&
      metadata.size !== current.size &&
      currentType === S_IFREG &&
      (known != null
        ? metadata.size !== known.size
        : metadata.mode == null)
    ) {
      await this.#client.truncate(daemonPath, metadata.size)
    }
    // mode（権限ビット）: 記録と違う場合だけ chmod。
    // symlink の権限は固定 0o777 のため対象外。
    if (
      metaMode != null &&
      currentType !== S_IFLNK &&
      (metaMode & 0o7777) !== (current.mode & 0o7777) &&
      (known == null || (metaMode & 0o7777) !== (known.mode & 0o7777))
    ) {
      // /mnt WebAccess は chmod 不可（EPERM）。touch は ZenFS の
      // メタデータ同期であり、ここで失敗させると通常の書き込みまで
      // 壊れるため握りつぶす（ゲストプロセスの chmod はデーモン
      // 経由で EPERM のまま。シェルの chmod /mnt/... は無効な
      // 成功として扱われる）
      await this.#client
        .chmod(daemonPath, metaMode & 0o7777)
        .catch((e) => {
          if ((e as { code?: string })?.code !== 'EPERM') throw e
        })
    }
    // mtime: 記録と違う場合だけ utimes（明示的な時刻変更）。
    // 書き込み確定の touch は mtime が進んでいるため適用され、
    // chmod だけの touch では記録と同じなので巻き戻らない。
    if (
      metadata.mtimeMs != null &&
      metadata.mtimeMs !== current.mtimeMs &&
      (known == null
        ? metadata.mode == null
        : metadata.mtimeMs !== known.mtimeMs)
    ) {
      await this.#client
        .utimes(
          daemonPath,
          metadata.atimeMs ?? metadata.mtimeMs,
          metadata.mtimeMs
        )
        .catch((e) => {
          if ((e as { code?: string })?.code !== 'EPERM') throw e
        })
    }
    const st = await this.#client.lstat(daemonPath).catch(() => current)
    this.#remember(path, st)
  }

  async createFile(
    path: string,
    options: CreationOptions
  ): Promise<Inode> {
    const type = options.mode & S_IFMT
    if (type !== 0 && type !== S_IFREG) throw fsError('EPERM', path)
    const handle = await this.#client.open(this.#daemonPath(path), {
      write: true,
      create: true,
      exclusive: true,
      mode: options.mode & 0o7777
    })
    await this.#client.close(handle)
    return this.stat(path)
  }

  async mkdir(path: string, options: CreationOptions): Promise<Inode> {
    await this.#client.mkdir(
      this.#daemonPath(path),
      options.mode & 0o7777
    )
    return this.stat(path)
  }

  async unlink(path: string): Promise<void> {
    await this.#client.unlink(this.#daemonPath(path))
    this.#known.delete(path)
  }

  async rmdir(path: string): Promise<void> {
    await this.#client.rmdir(this.#daemonPath(path))
    this.#known.delete(path)
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.#client.rename(
      this.#daemonPath(oldPath),
      this.#daemonPath(newPath)
    )
    const known = this.#known.get(oldPath)
    this.#known.delete(oldPath)
    if (known != null) this.#known.set(newPath, known)
  }

  async readdir(path: string): Promise<string[]> {
    const entries = await this.#client.readdir(this.#daemonPath(path))
    return entries.map((entry) => entry.name)
  }

  async link(target: string, link: string): Promise<void> {
    await this.#client.link(
      this.#daemonPath(target),
      this.#daemonPath(link)
    )
  }

  async sync(): Promise<void> {
    // デーモンは操作ごとに write-through するため追加の同期は不要。
    // クォータ表示だけ最新化する。
    void refreshStorageInfo(this.#info)
  }

  async read(
    path: string,
    buffer: Uint8Array,
    start: number,
    end: number
  ): Promise<number> {
    if (end <= start) return 0
    const daemonPath = this.#daemonPath(path)
    const st = await this.#client.lstat(daemonPath)
    this.#remember(path, st)
    if (st.kind === 'symlink') {
      // readlink は fs.read でリンク対象文字列を読む契約
      const target = new TextEncoder().encode(
        await this.#client.readlink(daemonPath)
      )
      const slice = target.subarray(start, end)
      buffer.set(slice)
      return slice.length
    }
    if (st.kind === 'directory') throw fsError('EISDIR', path)
    const handle = await this.#client.open(daemonPath, { read: true })
    try {
      const data = await this.#client.pread(handle, start, end - start)
      buffer.set(data)
      return data.length
    } finally {
      await this.#client.close(handle)
    }
  }

  async write(
    path: string,
    buffer: Uint8Array,
    offset: number
  ): Promise<number> {
    const daemonPath = this.#daemonPath(path)
    const handle = await this.#client.open(daemonPath, { write: true })
    try {
      const written = await this.#client.pwrite(
        handle,
        offset,
        buffer.slice()
      )
      const st = await this.#client.fstat(handle).catch(() => null)
      if (st != null) this.#remember(path, st)
      return written
    } finally {
      await this.#client.close(handle)
    }
  }

  // --- 同期API（未対応。キャッシュを持たないため） ---
  #syncUnsupported(): never {
    throw fsError(
      'ENOTSUP',
      'synchronous access to /home is not supported (async-vfs daemon)'
    )
  }
  renameSync(): never {
    return this.#syncUnsupported()
  }
  statSync(): never {
    return this.#syncUnsupported()
  }
  touchSync(): never {
    return this.#syncUnsupported()
  }
  createFileSync(): never {
    return this.#syncUnsupported()
  }
  unlinkSync(): never {
    return this.#syncUnsupported()
  }
  rmdirSync(): never {
    return this.#syncUnsupported()
  }
  mkdirSync(): never {
    return this.#syncUnsupported()
  }
  readdirSync(): never {
    return this.#syncUnsupported()
  }
  linkSync(): never {
    return this.#syncUnsupported()
  }
  syncSync(): never {
    return this.#syncUnsupported()
  }
  readSync(): never {
    return this.#syncUnsupported()
  }
  writeSync(): never {
    return this.#syncUnsupported()
  }
}

/** persist 要求と estimate 取得で info を最新化する（失敗は無視）。 */
async function refreshStorageInfo(info: HomeBackendInfo): Promise<void> {
  try {
    const storage = navigator.storage
    if (storage == null) return
    if (info.persisted == null && storage.persist != null) {
      info.persisted =
        (await storage.persisted().catch(() => false)) ||
        (await storage.persist().catch(() => false))
    }
    const estimate = await storage.estimate?.().catch(() => null)
    if (estimate != null) {
      info.usage = estimate.usage ?? null
      info.quota = estimate.quota ?? null
    }
  } catch {
    // 表示用の情報取得失敗で起動を止めない
  }
}

async function startAvfsHome(): Promise<AvfsHome> {
  const requested = preference
  const host = new MultiTabFsHost({
    sharedWorkerUrl,
    createDaemonWorker: () => createModuleWorker(daemonWorkerUrl),
    backend: requested,
    onLeaderChange: ({ role, info }) => {
      if (currentInfo != null) {
        currentInfo.role = role
        if (info != null) {
          currentInfo.actual = info.backend
          currentInfo.fallbackReason = info.fallbackReason
        }
      }
      for (const listener of [...leaderChangeListeners]) {
        try {
          listener({ role })
        } catch {
          // リスナーの失敗で交代処理を止めない
        }
      }
    }
  })
  const { role, info: ready } = await host.start().catch((e) => {
    host.stop()
    throw e
  })
  if (ready == null) {
    host.stop()
    throw fsError('EIO', 'home filesystem daemon did not report backend')
  }
  currentHost = host

  const info: HomeBackendInfo = {
    requested: ready.requested,
    actual: ready.backend,
    fallbackReason: ready.fallbackReason,
    persisted: null,
    usage: null,
    quota: null,
    role,
    multiTabShared: host.shared
  }
  currentInfo = info
  // persist/estimate は起動を止めずに取得する（表示・デバッグ情報用）
  void refreshStorageInfo(info)

  const channel = new MessageChannel()
  // メインスレッドは信頼境界の内側のため全ツリーを許可する
  // （ゲストプロセスの grants は ProcessManager 側で制限される）
  host.attachPort(channel.port2, [
    { prefix: '/', read: true, write: true }
  ])
  const client = new AsyncFsClient(channel.port1, '/')
  // 実行プロセス・他タブ・/mnt 外部変更の書き込みを
  // エディタ・LSPへ通知する（watch は交代時に中継が再購読する）
  void client
    .watch('/', { recursive: true }, (event: WatchEvent) => {
      if (watchHandler == null) return
      const type =
        event.type === 'create'
          ? 'create'
          : event.type === 'delete'
            ? 'delete'
            : 'change'
      watchHandler(event.path, type)
    })
    .catch((e) => console.warn('home watch の購読に失敗:', e))

  const daemonListeners = new Map<
    (event: MessageEvent) => void,
    (msg: Record<string, unknown>) => void
  >()
  const daemonPort: DaemonPortLike = {
    postMessage: (message, transfer) => {
      host.postDaemonMessage(
        message as Record<string, unknown>,
        transfer as unknown[] | undefined
      )
    },
    addEventListener: (_type, listener) => {
      const wrapped = (msg: Record<string, unknown>) => {
        listener({ data: msg } as MessageEvent)
      }
      daemonListeners.set(listener, wrapped)
      host.addDaemonListener(wrapped)
    },
    removeEventListener: (_type, listener) => {
      const wrapped = daemonListeners.get(listener)
      if (wrapped != null) {
        daemonListeners.delete(listener)
        host.removeDaemonListener(wrapped)
      }
    }
  }

  return {
    info,
    fileSystem: new AvfsDaemonFileSystem(client, info, '/home'),
    tmpFileSystem: new AvfsDaemonFileSystem(client, info, '/tmp'),
    mntFileSystem: new AvfsDaemonFileSystem(client, info, '/mnt'),
    daemonPort,
    client
  }
}

/** daemon 応答を待って1件送る（mount-webaccess 等）。 */
async function requestDaemon(
  message: Record<string, unknown>,
  replyType: string
): Promise<Record<string, unknown>> {
  const home = await ensureAvfsHome()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(fsError('ETIMEDOUT', `daemon ${String(message.type)} timed out`))
    }, 60000)
    const cleanup = () => {
      clearTimeout(timer)
      home.daemonPort.removeEventListener('message', onMessage)
    }
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as Record<string, unknown>
      if (msg.type === replyType && msg.path === message.path) {
        cleanup()
        resolve(msg)
      } else if (
        msg.type === 'daemon-error' &&
        msg.for === message.type
      ) {
        cleanup()
        reject(
          fsError(
            typeof msg.code === 'string' ? msg.code : 'EIO',
            typeof msg.message === 'string' ? msg.message : undefined
          )
        )
      }
    }
    home.daemonPort.addEventListener('message', onMessage)
    home.daemonPort.postMessage(message)
  })
}

/**
 * 実フォルダ（File System Access ハンドル）をデーモンの
 * /mnt/<name> へマウントする（第7段階）。以降エディタ・シェル・
 * 実行プロセス・他タブが同じ実体を見る。リーダー交代時は
 * ホストが記録から自動で再マウントする。
 */
export async function mountDaemonWebAccess(
  mountPoint: string,
  handle: FileSystemDirectoryHandle
): Promise<void> {
  await requestDaemon(
    { type: 'mount-webaccess', path: mountPoint, handle },
    'mounted'
  )
}

/**
 * C guest スタブを /usr 配下の実ファイルとして配置するよう
 * デーモンへ依頼する（avfs-files zip 展開完了後に呼ぶ。
 * デーモン init 時点では管理側が未展開のことがあるため）。
 */
export async function ensureGuestStubFiles(): Promise<void> {
  await requestDaemon(
    { type: 'ensure-guest-stubs', path: '/usr' },
    'guest-stubs-placed'
  )
}

/** /mnt/<name> のデーモンマウントを解除する。実フォルダには触らない。 */
export async function unmountDaemonWebAccess(
  mountPoint: string
): Promise<void> {
  await requestDaemon(
    { type: 'unmount-webaccess', path: mountPoint },
    'unmounted'
  )
}

/**
 * デーモンを起動する（遅延初期化シングルトン）。
 * 失敗時は次回呼び出しで再試行できる。
 */
export function ensureAvfsHome(): Promise<AvfsHome> {
  homePromise ??= startAvfsHome().catch((e) => {
    homePromise = null
    currentInfo = null
    throw e
  })
  return homePromise
}

/** estimate/persist を取り直して現在の info を返す（表示用）。 */
export async function refreshHomeBackendInfo(): Promise<HomeBackendInfo | null> {
  if (currentInfo == null) return null
  await refreshStorageInfo(currentInfo)
  return currentInfo
}
