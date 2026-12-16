// VFS デーモン Worker。マウントを所有し、全プロセスへ FS を提供する。
//
// 移管時差分（docs/async-vfs-migration.md §1.3）: 第1段階形。
// 移管元は OPFS（第1.5段階）＋チャンク化保存＋WebAccess（第7段階）を
// 含むが、それらは対象外のため依存を除去した。永続化バックエンドの選択:
// 1. IndexedDB があれば IndexedDbBackend（inode レコード単位 write-through）
// 2. 無ければメモリ（揮発）
// OPFS 移行（第1.5段階）では backend-opfs / backend-chunked を移管して
// 選択ロジックを移管元の形へ戻す。ただし初回 IndexedDB→OPFS 移行機構は
// 使わない（移行せず OPFS で新規開始する決定のため）。
// mount-webaccess メッセージは第7段階まで受け付けない。
import { AsyncVFS } from '../vfs/core.js'
import { VfsDaemon } from '../vfs/daemon.js'
import { IndexedDbBackend } from '../vfs/backend-indexeddb.js'
import { MemoryBackend } from '../vfs/backend-memory.js'
import { OverlayProvider, parseTar, staticTree } from '../vfs/backend-overlay.js'

function selectBackend(dbName = 'async-vfs-runtime') {
  if (typeof indexedDB !== 'undefined') {
    return { backend: new IndexedDbBackend(dbName), name: 'indexeddb' }
  }
  return { backend: new MemoryBackend(), name: 'memory' }
}

const { backend, name: backendName } = selectBackend()
const vfs = new AsyncVFS({ backend })
await vfs.init()

// 初期ディレクトリ
const root = vfs.createSession()
for (const dir of ['/home', '/home/user', '/home/user/workspace', '/tmp', '/mnt']) {
  try { await vfs.mkdir(root, dir) } catch (e) {
    if (e.code !== 'EEXIST') throw e
  }
}

const daemon = new VfsDaemon(vfs)
const detachBySab = new Map()

async function ensureMountPoint(path) {
  const parts = path.split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    try { await vfs.mkdir(root, cur) } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
  }
}

self.addEventListener('message', async (event) => {
  const msg = event.data
  try {
    if (msg.type === 'attach') {
      const detachers = []
      if (msg.sab != null) detachers.push(daemon.attachSyncChannel(msg.sab, msg.grants))
      if (msg.port != null) detachers.push(daemon.attachPort(msg.port, msg.grants))
      if (msg.sab != null) detachBySab.set(msg.sab, detachers)
    } else if (msg.type === 'detach') {
      const detachers = detachBySab.get(msg.sab) ?? []
      detachBySab.delete(msg.sab)
      for (const detach of detachers) await detach()
    } else if (msg.type === 'mount-overlay') {
      await ensureMountPoint(msg.path)
      const lower = msg.tarBytes != null
        ? parseTar(new Uint8Array(msg.tarBytes))
        : staticTree(msg.tree ?? {})
      const upper = new AsyncVFS({
        backend: selectBackend(msg.upperDbName ?? 'async-vfs-overlay-upper').backend
      })
      const provider = new OverlayProvider({ lower, upper })
      await provider.init()
      vfs.mount(msg.path, provider)
      self.postMessage({ type: 'mounted', path: msg.path, kind: 'overlay' })
    } else if (msg.type === 'unmount') {
      vfs.unmount(msg.path)
      self.postMessage({ type: 'unmounted', path: msg.path })
    } else if (msg.type === 'gc') {
      const removed = await backend.gc?.() ?? 0
      self.postMessage({ type: 'gc-done', removed })
    }
  } catch (e) {
    self.postMessage({
      type: 'daemon-error', for: msg.type,
      code: e?.code ?? 'EIO', message: String(e?.message ?? e)
    })
  }
})

self.postMessage({ type: 'ready', backend: backendName })
