// SAB遅延FSのホスト側ハンドラ（ZenFSアクセス）。
//
// 許可範囲は /home/user 配下と /mnt 配下（実フォルダ）。
// /workspace は実体 /home/user/workspace へ寄せる。
// 書き込みは .git 配下と /home/user/.local 配下（システムデータ）を
// 拒否する（読み取りは可）。競合は既存の書き込み時同期と同じく
// 最終書き込み優先で、ゲストが一度読んだ内容はWorker側キャッシュに
// 残り、実行中のエディタ編集は反映されない。
import { deletePath, writeBytes, zenfsPromises } from '../core/vfs'
import {
  LAZY_FS_CHUNK,
  LazyFsHost,
  type LazyFsRequest,
  type LazyFsResponse
} from './lazy-fs-channel'

const HOME_DIR = '/home/user'
const WORKSPACE_REAL_DIR = '/home/user/workspace'

function normalizePath(path: string): string | null {
  let p = path
  if (p === '/workspace') p = WORKSPACE_REAL_DIR
  else if (p.startsWith('/workspace/')) {
    p = `${WORKSPACE_REAL_DIR}${p.slice('/workspace'.length)}`
  }
  if (!p.startsWith('/') || p.includes('\0')) return null
  const parts: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.pop() == null) return null
      continue
    }
    parts.push(part)
  }
  const normalized = `/${parts.join('/')}`
  if (
    normalized === HOME_DIR ||
    normalized.startsWith(`${HOME_DIR}/`) ||
    normalized === '/mnt' ||
    normalized.startsWith('/mnt/')
  ) {
    return normalized
  }
  return null
}

function isWritablePath(path: string): boolean {
  if (path.split('/').includes('.git')) return false
  if (
    path === `${HOME_DIR}/.local` ||
    path.startsWith(`${HOME_DIR}/.local/`)
  ) {
    return false
  }
  return true
}

function errorCode(e: unknown): string {
  if (e != null && typeof e === 'object' && 'code' in e) {
    return String((e as { code: unknown }).code)
  }
  return 'EIO'
}

/** 並行度を制限してmapする（ZenFSの1件ずつ読み取りは遅いため）。 */
async function mapParallel<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let index = 0
  const workers = Array.from({ length: Math.min(16, items.length) }, async () => {
    while (index < items.length) {
      const i = index++
      out[i] = await fn(items[i])
    }
  })
  await Promise.all(workers)
  return out
}

async function handle(
  request: LazyFsRequest,
  binary: Uint8Array
): Promise<{ response: LazyFsResponse; binary?: Uint8Array }> {
  if (request.op === 'readMany') {
    const paths = (request.paths ?? []).map((p) => normalizePath(p))
    const datas = await mapParallel(paths, async (p) => {
      if (p == null) return null
      try {
        return new Uint8Array(await zenfsPromises.readFile(p))
      } catch {
        return null
      }
    })
    const sizes: Array<number | null> = []
    const chunks: Uint8Array[] = []
    let total = 0
    let packed = 0
    for (const data of datas) {
      const size = data?.length ?? 0
      if (packed > 0 && total + size > LAZY_FS_CHUNK) break
      if (size > LAZY_FS_CHUNK) {
        // 大きいファイルは一括対象外（単体readでチャンク取得させる）
        sizes.push(null)
        packed++
        continue
      }
      sizes.push(data == null ? null : size)
      if (data != null) chunks.push(data)
      total += size
      packed++
    }
    const binary = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      binary.set(chunk, at)
      at += chunk.length
    }
    return { response: { ok: true, sizes, packed }, binary }
  }
  const path = normalizePath(request.path)
  if (path == null) return { response: { ok: false, code: 'EACCES' } }
  try {
    switch (request.op) {
      case 'stat': {
        const st = await zenfsPromises.stat(path)
        return {
          response: {
            ok: true,
            stat: {
              kind: st.isDirectory() ? 'directory' : 'file',
              size: st.size,
              mtimeMs: st.mtimeMs,
              mode: st.mode
            }
          }
        }
      }
      case 'readdir': {
        const names = (await zenfsPromises.readdir(path)) as string[]
        const kinds = await mapParallel(names, async (name) => {
          const st = await zenfsPromises
            .lstat(`${path}/${name}`)
            .catch(() => null)
          return st?.isDirectory() ? 'directory' : 'file'
        })
        return {
          response: {
            ok: true,
            entries: names.map((name, i) => ({
              name,
              kind: kinds[i] as 'file' | 'directory'
            }))
          }
        }
      }
      case 'read': {
        const data = new Uint8Array(await zenfsPromises.readFile(path))
        const offset = request.offset ?? 0
        const length = request.length ?? data.length
        const chunk = data.slice(offset, offset + length)
        return {
          response: { ok: true, bytes: chunk.length, size: data.length },
          binary: chunk
        }
      }
      case 'write': {
        if (!isWritablePath(path)) {
          return { response: { ok: false, code: 'EACCES' } }
        }
        const offset = request.offset ?? 0
        if (offset === 0 || request.truncate === true) {
          await writeBytes(path, binary)
        } else {
          const existing = new Uint8Array(
            await zenfsPromises
              .readFile(path)
              .catch(() => new Uint8Array(0))
          )
          const next = new Uint8Array(
            Math.max(existing.length, offset + binary.length)
          )
          next.set(existing)
          next.set(binary, offset)
          await writeBytes(path, next)
        }
        return { response: { ok: true } }
      }
      case 'mkdir': {
        if (!isWritablePath(path)) {
          return { response: { ok: false, code: 'EACCES' } }
        }
        await zenfsPromises.mkdir(path, { recursive: true })
        return { response: { ok: true } }
      }
      case 'unlink':
      case 'rmdir': {
        if (!isWritablePath(path)) {
          return { response: { ok: false, code: 'EACCES' } }
        }
        await deletePath(path)
        return { response: { ok: true } }
      }
      case 'rename': {
        const to = request.to != null ? normalizePath(request.to) : null
        if (to == null || !isWritablePath(path) || !isWritablePath(to)) {
          return { response: { ok: false, code: 'EACCES' } }
        }
        const parent = to.slice(0, to.lastIndexOf('/'))
        if (parent !== '') {
          await zenfsPromises
            .mkdir(parent, { recursive: true })
            .catch(() => {})
        }
        await zenfsPromises.rename(path, to)
        return { response: { ok: true } }
      }
    }
  } catch (e) {
    return { response: { ok: false, code: errorCode(e) } }
  }
}

export function createLazyFsHost(): LazyFsHost {
  return new LazyFsHost(handle)
}
