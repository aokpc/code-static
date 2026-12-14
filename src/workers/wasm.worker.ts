// コンパイル済みwasm（./a.out等）をWASIシムで実行するWorker。
// stdinはSharedArrayBufferチャネルでブロッキング読み取りする（scanf対話対応）。
// cwd配下のファイルはpreopenディレクトリ '.' として渡し、変更分を返す。
import {
  Directory,
  Fd,
  File,
  PreopenDirectory,
  WASI,
  WASIProcExit,
  wasi as wasiDefs,
  type Inode
} from '@bjorn3/browser_wasi_shim'
import { BufferedStdin, StdinReader, type StdinSource } from '../stdin-channel'
import type { FileTree, ToolRequest, ToolResponse } from '../tool-protocol'

function post(message: ToolResponse, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

class StdinFd extends Fd {
  constructor(private reader: StdinSource | null) {
    super()
  }
  override fd_fdstat_get() {
    const fdstat = new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0)
    fdstat.fs_rights_base = BigInt(wasiDefs.RIGHTS_FD_READ)
    return { ret: 0, fdstat }
  }
  override fd_filestat_get() {
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(0n, wasiDefs.FILETYPE_CHARACTER_DEVICE, 0n)
    }
  }
  override fd_read(size: number) {
    if (this.reader == null) return { ret: 0, data: new Uint8Array(0) } // EOF
    return { ret: 0, data: this.reader.read(size) }
  }
}

class OutputFd extends Fd {
  constructor(private emit: (data: Uint8Array) => void) {
    super()
  }
  override fd_fdstat_get() {
    const fdstat = new wasiDefs.Fdstat(wasiDefs.FILETYPE_CHARACTER_DEVICE, 0)
    fdstat.fs_rights_base = BigInt(wasiDefs.RIGHTS_FD_WRITE)
    return { ret: 0, fdstat }
  }
  override fd_filestat_get() {
    return {
      ret: 0,
      filestat: new wasiDefs.Filestat(0n, wasiDefs.FILETYPE_CHARACTER_DEVICE, 0n)
    }
  }
  override fd_write(data: Uint8Array) {
    this.emit(new Uint8Array(data))
    return { ret: 0, nwritten: data.byteLength }
  }
}

/** フラットなファイル群からshimのDirectoryツリーを作る。 */
function buildDirectory(files: FileTree): Map<string, Inode> {
  const root = new Map<string, Inode>()
  for (const [path, data] of Object.entries(files)) {
    const parts = path.split('/')
    let dir = root
    for (let i = 0; i < parts.length - 1; i++) {
      let next = dir.get(parts[i])
      if (!(next instanceof Directory)) {
        next = new Directory(new Map())
        dir.set(parts[i], next)
      }
      dir = (next as Directory).contents
    }
    dir.set(parts[parts.length - 1], new File(new Uint8Array(data)))
  }
  return root
}

function flattenDirectory(contents: Map<string, Inode>, prefix: string, out: FileTree): void {
  for (const [name, inode] of contents) {
    const path = prefix === '' ? name : `${prefix}/${name}`
    if (inode instanceof Directory) flattenDirectory(inode.contents, path, out)
    else if (inode instanceof File) out[path] = new Uint8Array(inode.data)
  }
}

self.onmessage = async (event: MessageEvent<ToolRequest>) => {
  const req = event.data
  if (req.type !== 'run') return
  const { id } = req
  try {
    if (req.wasm == null) throw new Error('wasmバイナリがありません')
    const preopen = new PreopenDirectory('.', buildDirectory(req.files))
    const env = Object.entries(req.env).map(([k, v]) => `${k}=${v}`)
    const wasi = new WASI(req.args, env, [
      new StdinFd(
        req.stdinSab != null
          ? new StdinReader(req.stdinSab)
          : req.stdinBytes != null
            ? new BufferedStdin(req.stdinBytes)
            : null
      ),
      new OutputFd((data) => post({ type: 'stdout', id, data }, [data.buffer as ArrayBuffer])),
      new OutputFd((data) => post({ type: 'stderr', id, data }, [data.buffer as ArrayBuffer])),
      preopen
    ])
    const { instance } = (await WebAssembly.instantiate(req.wasm, {
      wasi_snapshot_preview1: wasi.wasiImport
    })) as unknown as WebAssembly.WebAssemblyInstantiatedSource
    let code = 0
    try {
      code = wasi.start(instance as Parameters<WASI['start']>[0])
    } catch (e) {
      if (e instanceof WASIProcExit) code = e.code
      else throw e
    }
    const files: FileTree = {}
    flattenDirectory(preopen.dir.contents, '', files)
    post(
      { type: 'done', id, code, files },
      Object.values(files).map((data) => data.buffer as ArrayBuffer)
    )
  } catch (e) {
    post({ type: 'error', id, message: e instanceof Error ? e.message : String(e) })
  }
}
