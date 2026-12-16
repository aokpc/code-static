// async-vfs 新実行基盤の接続層（移行第1段階: 中継型）。
//
// VfsDaemon + AsyncVFS はメインスレッドで動かし、/home を ZenFS への
// 中継 provider としてマウントする。これにより新エンジン（Node/WASI）
// から見えるファイルは現行ワークスペースそのもので、FSの正は二重に
// ならない。デーモンの Worker 化とバックエンド実体の移行は
// 第1.5段階（OPFS）以降。詳細は docs/async-vfs-migration.md。
//
// 切替フラグ（browser-ide.runtime.<runtime>.engine）が 'avfs' の
// 実行系だけがここを通る。既定は 'legacy'。
import { zenfsPromises, notifyChange } from '../core/vfs'
import { FileChangeType } from '@codingame/monaco-vscode-files-service-override'
import { createModuleWorker } from '../core/worker-blob'
// 素JSモジュール。型宣言は各モジュール横の .d.ts / src/avfs/index.d.ts
// @ts-expect-error core.js には型宣言が無い（移管第1段階）
import { AsyncVFS } from '../avfs/vfs/core.js'
// @ts-expect-error backend-memory.js には型宣言が無い（移管第1段階）
import { MemoryBackend } from '../avfs/vfs/backend-memory.js'
import { VfsDaemon } from '../avfs/vfs/daemon.js'
import { ProcessManager } from '../avfs/process/manager.js'
import type { ProcessManager as ProcessManagerType } from '../avfs/index.js'
import nodeWorkerUrl from '../avfs/workers/node.worker.js?worker&url'
import wasiWorkerUrl from '../avfs/workers/wasi.worker.js?worker&url'

export type RuntimeEngine = 'legacy' | 'avfs'

const engines: Record<string, RuntimeEngine> = {}

/** 設定 browser-ide.runtime.*.engine の反映先（builtin-extensions から）。 */
export function setRuntimeEngine(runtime: string, engine: RuntimeEngine): void {
  engines[runtime] = engine
}

export function runtimeEngine(runtime: string): RuntimeEngine {
  return engines[runtime] ?? 'legacy'
}

/** SAB 同期RPCが使えるか。新エンジンは SAB 必須（未対応は旧版案内）。 */
export function avfsSupported(): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && crossOriginIsolated
}

// --- ZenFS 中継 provider ---
// provider 形状は src/avfs/vfs/core.js の mount() 契約に合わせる。
// rel はマウント点（/home）からの相対パス。

type Kind = 'file' | 'directory' | 'symlink'
const KIND_MODE: Record<Kind, number> = {
  file: 0o100000,
  directory: 0o040000,
  symlink: 0o120000
}

function fsError(code: string, path?: string): Error & { code: string } {
  const e = new Error(path != null ? `${code}: ${path}` : code) as Error & {
    code: string
  }
  e.code = code
  return e
}

function normalizeCode(e: unknown, path: string): never {
  const code = (e as { code?: string })?.code
  if (typeof code === 'string' && /^[A-Z]+$/.test(code)) throw e
  throw fsError('EIO', path)
}

interface HandleState {
  path: string
  /** 書き込み用に保持する全内容。close 時に ZenFS へ書き戻す */
  data: Uint8Array | null
  dirty: boolean
  append: boolean
}

class ZenfsRelayProvider {
  onExternalChange: ((rel: string, type: string) => void) | null = null
  readonly watchExternal = true
  #handles = new Map<number, HandleState>()
  #nextHandle = 1
  #inoByPath = new Map<string, number>()
  #nextIno = 0x40000000
  // append の read-modify-write を直列化し、同時appendの取りこぼしを防ぐ
  #appendChain: Promise<unknown> = Promise.resolve()

  constructor(private prefix: string) {}

  #full(rel: string): string {
    return rel === '/' ? this.prefix : this.prefix + rel
  }

  #ino(path: string): number {
    let ino = this.#inoByPath.get(path)
    if (ino == null) {
      ino = this.#nextIno++
      this.#inoByPath.set(path, ino)
    }
    return ino
  }

  async #stat(rel: string, follow: boolean) {
    const path = this.#full(rel)
    try {
      const st = follow
        ? await zenfsPromises.stat(path)
        : await zenfsPromises.lstat(path)
      const kind: Kind = st.isDirectory()
        ? 'directory'
        : st.isSymbolicLink()
          ? 'symlink'
          : 'file'
      return {
        ino: this.#ino(path),
        kind,
        size: kind === 'file' ? st.size : 0,
        mode: KIND_MODE[kind] | (st.mode & 0o7777),
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        nlink: kind === 'directory' ? 2 : 1,
        version: 1
      }
    } catch (e) {
      return normalizeCode(e, rel)
    }
  }

  stat(rel: string) {
    return this.#stat(rel, true)
  }

  lstat(rel: string) {
    return this.#stat(rel, false)
  }

  async readlink(rel: string): Promise<string> {
    try {
      return await zenfsPromises.readlink(this.#full(rel))
    } catch (e) {
      return normalizeCode(e, rel)
    }
  }

  async readdir(rel: string, cursor = 0, limit = 1000) {
    const path = this.#full(rel)
    let names: string[]
    try {
      names = await zenfsPromises.readdir(path)
    } catch (e) {
      return normalizeCode(e, rel)
    }
    names.sort()
    const slice = names.slice(cursor, cursor + limit)
    const entries = []
    for (const name of slice) {
      const childRel = rel === '/' ? `/${name}` : `${rel}/${name}`
      let kind: Kind = 'file'
      try {
        const st = await zenfsPromises.lstat(this.#full(childRel))
        kind = st.isDirectory()
          ? 'directory'
          : st.isSymbolicLink()
            ? 'symlink'
            : 'file'
      } catch {
        // 走査中の削除等は file として返す（後続 stat で ENOENT になる）
      }
      entries.push({ name, kind, ino: this.#ino(this.#full(childRel)) })
    }
    const next = cursor + slice.length
    return { entries, nextCursor: next < names.length ? next : null }
  }

  async open(
    rel: string,
    flags: {
      write?: boolean
      append?: boolean
      create?: boolean
      exclusive?: boolean
      truncate?: boolean
      mode?: number
    } = {}
  ) {
    const path = this.#full(rel)
    const wantWrite = flags.write === true || flags.append === true
    let existing: Awaited<ReturnType<typeof zenfsPromises.lstat>> | null = null
    try {
      existing = await zenfsPromises.lstat(path)
    } catch (e) {
      if ((e as { code?: string })?.code !== 'ENOENT') normalizeCode(e, rel)
    }
    if (existing == null) {
      if (!flags.create) throw fsError('ENOENT', rel)
      try {
        await zenfsPromises.writeFile(path, new Uint8Array(0))
      } catch (e) {
        normalizeCode(e, rel)
      }
      this.#changed(rel)
    } else {
      if (flags.create && flags.exclusive) throw fsError('EEXIST', rel)
      if (existing.isDirectory()) {
        if (wantWrite) throw fsError('EISDIR', rel)
        const id = this.#nextHandle++
        this.#handles.set(id, { path, data: null, dirty: false, append: false })
        return { handle: id, ino: this.#ino(path), size: 0 }
      }
    }
    let data: Uint8Array | null = null
    if (wantWrite || flags.truncate) {
      data = flags.truncate
        ? new Uint8Array(0)
        : new Uint8Array(await zenfsPromises.readFile(path))
    }
    const id = this.#nextHandle++
    this.#handles.set(id, {
      path,
      data,
      dirty: flags.truncate === true,
      append: flags.append === true
    })
    const size = data?.length ?? existing?.size ?? 0
    return { handle: id, ino: this.#ino(path), size }
  }

  #desc(handle: number): HandleState {
    const desc = this.#handles.get(handle)
    if (desc == null) throw fsError('EBADF')
    return desc
  }

  async pread(handle: number, offset: number, length: number) {
    const desc = this.#desc(handle)
    const data =
      desc.data ?? new Uint8Array(await zenfsPromises.readFile(desc.path))
    return data.slice(offset, offset + length)
  }

  async pwrite(handle: number, offset: number, bytes: Uint8Array) {
    const desc = this.#desc(handle)
    if (desc.data == null) throw fsError('EBADF')
    if (desc.append) {
      // append は保持データへ足さず、ZenFS実体へ直列に追記して即時反映する
      const run = async (): Promise<number> => {
        const current = new Uint8Array(
          await zenfsPromises.readFile(desc.path).catch(() => new Uint8Array(0))
        )
        const next = new Uint8Array(current.length + bytes.length)
        next.set(current)
        next.set(bytes, current.length)
        await zenfsPromises.writeFile(desc.path, next)
        desc.data = next
        desc.dirty = false
        this.#changed(desc.path.slice(this.prefix.length) || '/')
        return bytes.length
      }
      const result = this.#appendChain.then(run, run)
      this.#appendChain = result.catch(() => {})
      return result
    }
    const at = desc.append ? desc.data.length : offset
    const end = at + bytes.length
    if (end > desc.data.length) {
      const grown = new Uint8Array(end)
      grown.set(desc.data)
      desc.data = grown
    }
    desc.data.set(bytes, at)
    desc.dirty = true
    return bytes.length
  }

  async truncateHandle(handle: number, length: number) {
    const desc = this.#desc(handle)
    if (desc.data == null) throw fsError('EBADF')
    const next = new Uint8Array(length)
    next.set(desc.data.subarray(0, Math.min(length, desc.data.length)))
    desc.data = next
    desc.dirty = true
  }

  async fsync(handle: number): Promise<void> {
    const desc = this.#desc(handle)
    if (desc.dirty && desc.data != null) {
      await zenfsPromises.writeFile(desc.path, desc.data)
      desc.dirty = false
      this.#changed(desc.path.slice(this.prefix.length) || '/')
    }
  }

  async fstat(handle: number) {
    const desc = this.#desc(handle)
    const rel = desc.path.slice(this.prefix.length) || '/'
    const st = await this.#stat(rel, false)
    if (desc.data != null) st.size = desc.data.length
    return st
  }

  async close(handle: number): Promise<void> {
    const desc = this.#desc(handle)
    this.#handles.delete(handle)
    if (desc.dirty && desc.data != null) {
      await zenfsPromises.writeFile(desc.path, desc.data)
      this.#changed(desc.path.slice(this.prefix.length) || '/')
    }
  }

  async mkdir(rel: string): Promise<void> {
    try {
      await zenfsPromises.mkdir(this.#full(rel))
    } catch (e) {
      normalizeCode(e, rel)
    }
    this.#changed(rel)
  }

  async rmdir(rel: string): Promise<void> {
    try {
      await zenfsPromises.rmdir(this.#full(rel))
    } catch (e) {
      normalizeCode(e, rel)
    }
    this.#changed(rel)
  }

  async unlink(rel: string): Promise<void> {
    try {
      await zenfsPromises.unlink(this.#full(rel))
    } catch (e) {
      normalizeCode(e, rel)
    }
    this.#changed(rel)
  }

  async rename(fromRel: string, toRel: string): Promise<void> {
    try {
      await zenfsPromises.rename(this.#full(fromRel), this.#full(toRel))
    } catch (e) {
      normalizeCode(e, fromRel)
    }
    this.#changed(fromRel)
    this.#changed(toRel)
  }

  async symlink(target: string, rel: string): Promise<void> {
    try {
      await zenfsPromises.symlink(target, this.#full(rel))
    } catch (e) {
      normalizeCode(e, rel)
    }
    this.#changed(rel)
  }

  #changed(rel: string): void {
    const path = this.#full(rel)
    notifyChange(path, FileChangeType.UPDATED)
    this.onExternalChange?.(rel, 'change')
  }
}

// --- デーモン＋ProcessManager（遅延初期化シングルトン） ---

let managerPromise: Promise<ProcessManagerType> | null = null

export function getAvfsManager(): Promise<ProcessManagerType> {
  managerPromise ??= (async () => {
    const vfs = new AsyncVFS({ backend: new MemoryBackend() })
    await vfs.init()
    const root = vfs.createSession()
    for (const dir of ['/home', '/tmp', '/mnt']) {
      try {
        await vfs.mkdir(root, dir)
      } catch (e) {
        if ((e as { code?: string })?.code !== 'EEXIST') throw e
      }
    }
    vfs.mount('/home', new ZenfsRelayProvider('/home'))
    const daemon = new VfsDaemon(vfs)
    // ProcessManager は daemonPort.postMessage({type:'attach',...}) で
    // 接続要求を送る。メインスレッド内デーモンへ直接中継する。
    const daemonPort = {
      postMessage(msg: {
        type: string
        sab?: SharedArrayBuffer
        port?: MessagePort
        grants?: never[]
      }) {
        if (msg.type === 'attach') {
          if (msg.sab != null) daemon.attachSyncChannel(msg.sab, msg.grants)
          if (msg.port != null) daemon.attachPort(msg.port, msg.grants)
        }
      }
    }
    return new ProcessManager({
      daemonPort: daemonPort as unknown as MessagePort,
      workerUrls: { node: nodeWorkerUrl, wasi: wasiWorkerUrl },
      workerFactory: (url: string | URL) =>
        createModuleWorker(url.toString()),
      warmPool: {}
    }) as ProcessManagerType
  })().catch((e) => {
    managerPromise = null
    throw e
  })
  return managerPromise
}
