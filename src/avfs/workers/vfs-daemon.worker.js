// VFS デーモン Worker（移行第1.5段階: OPFS実体）。
//
// /home 全体（ワークスペース・rootfs・site-packages・node_modules等）の
// 正をこの Worker が所有する。メインスレッド（エディタ・シェル・git等）は
// ZenFS の /home マウント経由で AsyncFsClient として接続し、Node/WASI等の
// 実行プロセスは SAB 同期チャネルで接続する。どちらも同じ実体を見る。
//
// 永続化バックエンドの選択:
// 1. 設定が opfs（既定）: OPFS（sync access handle をこの Worker が所有）
//    ＋チャンク化保存。実作成テスト（probe）に失敗したら IndexedDB へ
//    フォールバックして新版のまま継続する（旧版案内はしない）。
// 2. 設定が indexeddb（ロールバック用フラグ）: IndexedDB＋チャンク化保存。
// 3. IndexedDB も使えなければメモリ（揮発。ready の fallbackReason で通知）。
//
// IndexedDB からの移行はしない（2026-12-16決定）。旧ストア
// browser-ide-home は削除も変換もせず旧版側に残し、ここでは一切開かない。
// async-vfs-runtime 側の初回 IndexedDB→OPFS 移行機構は統合では無効化済み
// （このファイルに移行コードは無い）。
// OPFS 配置は <OPFS>/code-static-home/{records,chunks}/、IndexedDB
// フォールバック／ロールバック先は code-static-home-avfs（＋-chunks）。
// どちらも旧 browser-ide-home とは別実体であり、フラグを戻しても
// OPFS 側で作ったワークスペースは自動では戻らない。
//
// 他タブとの競合: マルチタブ共有（第7段階、vfs/multi-tab.js）では
// リーダータブだけがこの Worker を起動し、フォロワーは
// SharedWorker 経由で同じデーモンへ接続する。Web Locks の
// デーモン所有ロックは安全弁として残し、リーダー交代時の
// 解放待ちに備えて短時間再試行してから EBUSY にする。OPFS の
// sync handle 排他だけでは未オープンのレコードへ書けてしまい、
// タブごとに実体が分裂するため、黙って IndexedDB へ落とすことはしない。
// /mnt 実フォルダは mount-webaccess でこのデーモンへマウントし、
// エディタ・シェル・実行プロセスが同じ実体を見る（第7段階）。
import { AsyncVFS } from '../vfs/core.js'
import { VfsDaemon } from '../vfs/daemon.js'
import { IndexedDbBackend } from '../vfs/backend-indexeddb.js'
import { MemoryBackend } from '../vfs/backend-memory.js'
import {
  ChunkedBackend, IndexedDbChunkStore, MemoryChunkStore
} from '../vfs/backend-chunked.js'
import { OpfsBackend } from '../vfs/backend-opfs.js'
import {
  OverlayProvider, SubtreeVfs, parseTar, staticTree
} from '../vfs/backend-overlay.js'
import { ROOTFS_BASICS } from '../vfs/rootfs-basics.js'
import { WebAccessProvider } from '../vfs/backend-webaccess.js'
import { GUEST_STUB_FILES } from '../../core/avfs-files-core.js'
// guest スタブ群（第4段階で移管）。実体は同梱 zip から実 FS の
// 管理ディレクトリ（/home/user/.local/avfs-files/guest/）へ展開
// され（core/avfs-files.ts）、そこから rootfs 上層の実ファイル
// （/usr/include/ のヘッダ、/usr/share/avfs-guest/ のソース。
// 実体は /home/user/.local/rootfs/usr/ 配下）へコピーして提供する。
// overlay 下層だけの仮想供給はしない。termios/spawn は
// avfs_tty / avfs_spawn 拡張へ接続し、wayland/egl は表示チャネル
// （第5段階）前提のスタブ。

const OPFS_NAME = 'code-static-home'
const IDB_NAME = 'code-static-home-avfs'
const LOCK_NAME = 'code-static-home-daemon'

let vfs = null
let daemon = null
let backend = null
let backendName = null
let rootSession = null
let sysrootMounted = false
const detachBySab = new Map()
const webaccessProviders = new Map() // path -> WebAccessProvider

function indexedDbBackend(dbName = IDB_NAME) {
  return new ChunkedBackend({
    meta: new IndexedDbBackend(dbName),
    chunks: new IndexedDbChunkStore(`${dbName}-chunks`)
  })
}

function memoryBackend() {
  return new ChunkedBackend({
    meta: new MemoryBackend(),
    chunks: new MemoryChunkStore()
  })
}

/** デーモン所有ロックを取る。取得できたら true（Worker存続中保持）。
 * リーダー交代時は旧デーモンのロック解放と競合し得るため、
 * 最大約10秒まで再試行してから諦める。 */
async function acquireDaemonLock() {
  const locks = globalThis.navigator?.locks
  if (locks?.request == null) return true
  for (let attempt = 0; attempt < 40; attempt++) {
    const acquired = await new Promise((resolve) => {
      let settled = false
      locks.request(LOCK_NAME, { mode: 'exclusive', ifAvailable: true },
        async (lock) => {
          if (lock == null) {
            if (!settled) { settled = true; resolve(false) }
            return
          }
          if (!settled) { settled = true; resolve(true) }
          // Worker が生きている間ロックを保持し続ける
          await new Promise(() => {})
        }).catch(() => {
          if (!settled) { settled = true; resolve(true) }
        })
    })
    if (acquired) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

async function createVfs(candidate) {
  const instance = new AsyncVFS({ backend: candidate })
  await instance.init()
  return instance
}

/**
 * バックエンドを選択して VFS を作る。
 * 戻り値 {vfs, backend, name, fallbackReason}
 */
async function selectBackend(requested) {
  if (requested === 'opfs') {
    const { backend: opfs, reason } = await OpfsBackend.openWithReason({
      name: OPFS_NAME
    })
    if (opfs == null) {
      return selectIndexedDbOrMemory(
        `OPFS unavailable: ${reason ?? 'unknown'}`)
    }
    const chunked = new ChunkedBackend({
      meta: opfs, chunks: opfs.chunkStore
    })
    try {
      // API有無ではなく実作成で判定する（Safariプライベート等対策）
      await opfs.probe()
      const instance = await createVfs(chunked)
      if (opfs.lockedByOtherTab) {
        const e = new Error(
          'OPFS home is locked by another tab (daemon already running)')
        e.name = 'NoModificationAllowedError'
        e.code = 'EBUSY'
        throw e
      }
      return { vfs: instance, backend: chunked, name: 'opfs', fallbackReason: null }
    } catch (e) {
      opfs.close()
      if (e?.code === 'EBUSY' || e?.name === 'NoModificationAllowedError') {
        throw e
      }
      console.warn(`OPFS probe/init failed (${e?.message ?? e}); ` +
        'falling back to IndexedDB')
      return selectIndexedDbOrMemory(
        `OPFS probe/init failed: ${e?.message ?? e}`)
    }
  }
  return selectIndexedDbOrMemory(null)
}

async function selectIndexedDbOrMemory(fallbackReason) {
  if (typeof indexedDB !== 'undefined') {
    const candidate = indexedDbBackend()
    try {
      const instance = await createVfs(candidate)
      return {
        vfs: instance, backend: candidate,
        name: 'indexeddb', fallbackReason
      }
    } catch (e) {
      console.warn(`IndexedDB backend failed (${e?.message ?? e}); ` +
        'falling back to memory (volatile)')
      fallbackReason = [fallbackReason,
        `IndexedDB failed: ${e?.message ?? e}`].filter(Boolean).join('; ')
    }
  } else {
    fallbackReason = [fallbackReason, 'IndexedDB unavailable']
      .filter(Boolean).join('; ')
  }
  const candidate = memoryBackend()
  const instance = await createVfs(candidate)
  return { vfs: instance, backend: candidate, name: 'memory', fallbackReason }
}

async function ensureDir(path) {
  try {
    await vfs.mkdir(rootSession, path)
  } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
}

async function ensureMountPoint(path) {
  const parts = path.split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    await ensureDir(cur)
  }
}

/** /tmp は揮発領域として扱う（再訪時に前回の内容を残さない）。 */
async function clearTmp() {
  const removeTree = async (path) => {
    const st = await vfs.lstat(rootSession, path).catch(() => null)
    if (st == null) return
    if (st.kind === 'directory') {
      const { entries } = await vfs.readdir(rootSession, path, 0, 100000)
      for (const entry of entries) await removeTree(`${path}/${entry.name}`)
      if (path !== '/tmp') await vfs.rmdir(rootSession, path)
    } else {
      await vfs.unlink(rootSession, path)
    }
  }
  await removeTree('/tmp')
}

async function init(requested) {
  if (daemon != null) return
  const locked = !(await acquireDaemonLock())
  if (locked) {
    const e = new Error(
      'another tab already owns the home filesystem daemon')
    e.code = 'EBUSY'
    throw e
  }
  const selected = await selectBackend(
    requested === 'indexeddb' ? 'indexeddb' : 'opfs')
  vfs = selected.vfs
  backend = selected.backend
  backendName = selected.name
  rootSession = vfs.createSession()
  for (const dir of [
    '/home', '/home/user', '/home/user/workspace', '/tmp', '/mnt'
  ]) {
    await ensureDir(dir)
  }
  await clearTmp()
  await mountRootfsOverlays()
  // guest スタブを /usr 配下の実ファイルとして配置する
  // （管理側未展開なら sysroot マウント時に再試行）
  await ensureGuestStubFiles().catch((e) => console.warn(
    `avfs-files: guest stub placement failed: ${e?.message ?? e}`))
  daemon = new VfsDaemon(vfs)
  self.postMessage({
    type: 'ready',
    backend: backendName,
    requested: requested === 'indexeddb' ? 'indexeddb' : 'opfs',
    fallbackReason: selected.fallbackReason
  })
}

// rootfs overlay（第2段階）: /usr /etc 等へ、下層=基本ファイル
// （rootfs-basics.js）、上層=apt/dpkg の導入先ツリー
// （/home/user/.local/rootfs/<top>）を overlay マウントする。
// apt の書き込み先は従来どおりで、ELF ゲストの /usr/... と
// 同一実体を指す。dev/proc/sys/run は blink 側 MEMFS が持つため
// マウントしない。home/tmp/mnt は実体側が正。
const ROOTFS_TOPS = [
  'usr', 'etc', 'lib', 'lib64', 'bin', 'sbin', 'var', 'opt', 'root', 'srv'
]
const ROOTFS_DIR = '/home/user/.local/rootfs'

async function mountRootfsOverlays() {
  for (const top of ROOTFS_TOPS) {
    await ensureMountPoint(`/${top}`)
    const provider = new OverlayProvider({
      lower: staticTree(ROOTFS_BASICS[top] ?? {}),
      upper: new SubtreeVfs(vfs, `${ROOTFS_DIR}/${top}`, rootSession),
      mountPrefix: `/${top}`,
      external: { vfs, session: rootSession }
    })
    await provider.init()
    vfs.mount(`/${top}`, provider)
  }
}

/**
 * clang sysroot overlay（第4段階）: YoWASP llvm-resources.tar を
 * /usr overlay の下層へマージする（従来の基本ファイル下層＋
 * sysroot＋guest スタブ）。上層は apt/dpkg 導入先ツリーのまま
 * なので、apt で入れたファイルが同名の sysroot ファイルより優先
 * される。tar は展開して永続化せず、下層ツリーとして参照する
 * だけなので初回マウントは数秒で済む（ファイルごとの投入は
 * OPFS 経由で 284 秒かかった実測がある）。
 * 既にマウント済みなら何もしない（冪等）。再マウント時は
 * /usr の mount を差し替える。開いているハンドルは旧 provider
 * への参照を保持するため、実行中プロセスの読み書きは壊れない。
 */
// 管理ディレクトリ内の guest ファイル -> /usr 配下の提供 path 群は
// core/avfs-files-core.js の GUEST_STUB_FILES が正
const GUEST_DIR = '/home/user/.local/avfs-files/guest'
// コピー済みハッシュの記録（提供 path -> sha256）。利用者や apt が
// 書き換えたコピーを上書きしないための判定に使う
const GUEST_COPIES_STATE =
  '/home/user/.local/avfs-files/guest-copies.json'

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function writeRealFile(path, data) {
  const parent = path.slice(0, path.lastIndexOf('/'))
  await ensureMountPoint(parent)
  const handle = await vfs.open(rootSession, path, {
    write: true, create: true, truncate: true
  })
  try {
    await vfs.write(rootSession, handle, data)
  } finally {
    await vfs.close(rootSession, handle)
  }
}

/**
 * guest スタブを rootfs 上層の実ファイルとして配置する。
 * 提供 path（/usr/include/socket.h 等）の実体は
 * /home/user/.local/rootfs/usr/... で、エディタ・シェル・clang・
 * ELF のどれからも同じ実ファイルとして読める。
 * - 無ければコピーする
 * - 前回コピーしたまま未変更で、管理側が更新されていれば更新する
 * - 利用者・apt が書き換えたものは上書きしない
 * 管理側が未展開（初回起動直後）なら何もせず、sysroot マウント時に
 * 再試行する。
 */
async function ensureGuestStubFiles() {
  const state = await vfs
    .readFile(rootSession, GUEST_COPIES_STATE)
    .then((data) => JSON.parse(new TextDecoder().decode(data)))
    .catch(() => null)
  const copied = { ...(state?.files ?? {}) }
  let stateChanged = false
  const missing = []
  for (const [name, paths] of Object.entries(GUEST_STUB_FILES)) {
    const data = await vfs
      .readFile(rootSession, `${GUEST_DIR}/${name}`)
      .catch(() => null)
    if (data == null) {
      missing.push(name)
      continue
    }
    const sourceHash = await sha256Hex(data)
    for (const rel of paths) {
      const guestPath = `/usr${rel}`
      const realPath = `${ROOTFS_DIR}/usr${rel}`
      const existing = await vfs
        .readFile(rootSession, realPath)
        .catch(() => null)
      if (existing != null) {
        const existingHash = await sha256Hex(existing)
        if (existingHash === sourceHash) {
          if (copied[guestPath] !== sourceHash) {
            copied[guestPath] = sourceHash
            stateChanged = true
          }
          continue
        }
        if (copied[guestPath] !== existingHash) {
          // 利用者・apt の変更を守る
          continue
        }
      }
      await writeRealFile(realPath, data)
      copied[guestPath] = sourceHash
      stateChanged = true
    }
  }
  if (missing.length > 0) {
    console.warn(
      'avfs-files: guest stubs missing (zip not expanded?): ' +
        missing.join(', '))
  }
  if (stateChanged) {
    await writeRealFile(
      GUEST_COPIES_STATE,
      new TextEncoder().encode(
        JSON.stringify({ version: 1, files: copied }, null, 2) + '\n'))
      .catch((e) => console.warn(
        `avfs-files: guest-copies state write failed: ${e?.message ?? e}`))
  }
}

async function mountSysroot(tarBytes) {
  if (sysrootMounted) return { already: true, entries: 0, mountMs: 0 }
  const started = performance.now()
  const lower = parseTar(new Uint8Array(tarBytes))
  // 基本ファイル（terminfo 等）を下層へ混ぜる。guest スタブは
  // 下層へ入れず、rootfs 上層の実ファイルとして配置する
  // （初回起動で zip 展開が間に合わなかった場合の再試行も兼ねる）
  for (const [path, node] of staticTree(ROOTFS_BASICS.usr ?? {})) {
    if (!lower.has(path)) lower.set(path, node)
  }
  await ensureGuestStubFiles().catch((e) => console.warn(
    `avfs-files: guest stub placement failed: ${e?.message ?? e}`))
  const provider = new OverlayProvider({
    lower,
    upper: new SubtreeVfs(vfs, `${ROOTFS_DIR}/usr`, rootSession),
    mountPrefix: '/usr',
    external: { vfs, session: rootSession }
  })
  await provider.init()
  vfs.unmount('/usr')
  vfs.mount('/usr', provider)
  sysrootMounted = true
  return {
    already: false,
    entries: lower.size,
    mountMs: Math.round(performance.now() - started)
  }
}

async function overlayUpperBackend(upperDbName) {
  if (backendName === 'opfs') {
    const { backend: opfs } = await OpfsBackend.openWithReason({
      name: `${OPFS_NAME}-overlay-upper`
    })
    if (opfs != null) {
      return new ChunkedBackend({ meta: opfs, chunks: opfs.chunkStore })
    }
  }
  if (typeof indexedDB !== 'undefined') {
    return indexedDbBackend(upperDbName ?? 'async-vfs-overlay-upper')
  }
  return new MemoryBackend()
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  try {
    if (msg.type === 'init') {
      await init(msg.backend)
    } else if (daemon == null) {
      throw Object.assign(new Error('daemon not initialized'), {
        code: 'EAGAIN'
      })
    } else if (msg.type === 'attach') {
      const detachers = []
      if (msg.sab != null) {
        detachers.push(daemon.attachSyncChannel(msg.sab, msg.grants))
      }
      if (msg.port != null) {
        detachers.push(daemon.attachPort(msg.port, msg.grants))
      }
      // SAB は clone で同一性が失われるため attachId で対応付ける
      if (msg.sab != null) detachBySab.set(msg.attachId ?? msg.sab, detachers)
    } else if (msg.type === 'detach') {
      const key = msg.attachId ?? msg.sab
      const detachers = detachBySab.get(key) ?? []
      detachBySab.delete(key)
      for (const detach of detachers) await detach()
    } else if (msg.type === 'mount-overlay') {
      await ensureMountPoint(msg.path)
      const lower = msg.tarBytes != null
        ? parseTar(new Uint8Array(msg.tarBytes))
        : staticTree(msg.tree ?? {})
      const upper = new AsyncVFS({
        backend: await overlayUpperBackend(msg.upperDbName)
      })
      const provider = new OverlayProvider({ lower, upper })
      await provider.init()
      vfs.mount(msg.path, provider)
      self.postMessage({
        type: 'mounted', path: msg.path, kind: 'overlay', id: msg.id
      })
    } else if (msg.type === 'ensure-guest-stubs') {
      // avfs-files zip 展開完了後にメインスレッドから依頼される
      // （デーモン init 時点では管理側が未展開のことがある）
      await ensureGuestStubFiles()
      self.postMessage({ type: 'guest-stubs-placed', path: '/usr' })
    } else if (msg.type === 'mount-sysroot') {
      const result = await mountSysroot(msg.tarBytes)
      self.postMessage({
        type: 'mounted', path: '/usr', kind: 'sysroot-overlay',
        id: msg.id, ...result
      })
    } else if (msg.type === 'mount-webaccess') {
      // /mnt 実フォルダ（第7段階）。同名マウントがあれば差し替える
      // （リーダー交代時の再生は新デーモンへの初回マウントになる）。
      // 外部変更は provider のポーリングから watch へ流れる
      await ensureMountPoint(msg.path)
      const existing = webaccessProviders.get(msg.path)
      if (existing != null) {
        existing.dispose()
        vfs.unmount(msg.path)
        webaccessProviders.delete(msg.path)
      }
      const provider = new WebAccessProvider(msg.handle)
      await provider.ensurePermission(false)
      vfs.mount(msg.path, provider)
      webaccessProviders.set(msg.path, provider)
      provider.startPolling()
      self.postMessage({
        type: 'mounted', path: msg.path, kind: 'webaccess', id: msg.id
      })
    } else if (msg.type === 'unmount-webaccess' || msg.type === 'unmount') {
      const provider = webaccessProviders.get(msg.path)
      if (provider != null) {
        provider.dispose()
        webaccessProviders.delete(msg.path)
      }
      vfs.unmount(msg.path)
      if (msg.type === 'unmount-webaccess') {
        // マウント用に作った空ディレクトリも消す（/mnt 一覧に残さない）
        await vfs.rmdir(rootSession, msg.path).catch(() => {})
      }
      self.postMessage({ type: 'unmounted', path: msg.path, id: msg.id })
    } else if (msg.type === 'protect') {
      // 実行中ファイル保護（ETXTBSY/EBUSY）。ProcessManager が
      // ELF 実行の開始/終了で送る。paths は別名（/usr/bin/sl と
      // rootfs 実体パス等）を含み得る
      for (const path of msg.paths ?? []) vfs.protectPath(path)
    } else if (msg.type === 'unprotect') {
      for (const path of msg.paths ?? []) vfs.unprotectPath(path)
    } else if (msg.type === 'gc') {
      const removed = await backend.gc?.() ?? 0
      self.postMessage({ type: 'gc-done', removed, id: msg.id })
    }
  } catch (e) {
    self.postMessage({
      type: msg.type === 'init' ? 'init-error' : 'daemon-error',
      for: msg.type,
      id: msg.id,
      code: e?.code ?? 'EIO',
      message: String(e?.message ?? e)
    })
  }
})
