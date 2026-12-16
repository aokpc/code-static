// clients.js の型宣言（最小API）。実装は素JSのまま移管し、
// TypeScript 側から使う入口だけを型付けする（docs/async-vfs-migration.md §1.4）。

export interface FsGrant {
  prefix: string
  read?: boolean
  write?: boolean
}

export interface FsStat {
  ino: number
  kind: 'file' | 'directory' | 'symlink'
  size: number
  mode: number
  mtimeMs: number
  ctimeMs: number
  nlink: number
  version: number
}

export interface FsDirEntry {
  name: string
  ino: number
  kind: 'file' | 'directory' | 'symlink'
}

export interface OpenFlags {
  read?: boolean
  write?: boolean
  create?: boolean
  truncate?: boolean
  append?: boolean
  exclusive?: boolean
  mode?: number
}

export interface WatchEvent {
  type: string
  path: string
  [key: string]: unknown
}

/** 同期ゲスト用クライアント。Worker 内でのみ使える（Atomics.wait）。 */
export declare class SyncFsClient {
  constructor(sab: SharedArrayBuffer, cwd?: string)
  cwd: string
  callRaw(
    op: string,
    args: unknown[],
    binary?: Uint8Array
  ): { result: unknown; binary: Uint8Array }
  stat(path: string): FsStat
  lstat(path: string): FsStat
  statMany(paths: string[]): Array<FsStat | { error: string }>
  readlink(path: string): string
  open(path: string, flags?: OpenFlags): number
  close(handle: number): void
  seek(handle: number, offset: number, whence?: number): number
  pread(handle: number, offset: number, length: number): Uint8Array
  read(handle: number, length: number): Uint8Array
  pwrite(handle: number, offset: number, data: Uint8Array): number
  write(handle: number, data: Uint8Array): number
  truncateHandle(handle: number, length: number): void
  truncate(path: string, length: number): void
  fsync(handle: number): void
  fstat(handle: number): FsStat
  mkdir(path: string, mode?: number): void
  unlink(path: string): void
  rmdir(path: string): void
  rename(from: string, to: string): void
  link(target: string, path: string): void
  symlink(target: string, path: string): void
  chmod(path: string, mode: number): void
  utimes(path: string, atimeMs: number, mtimeMs: number): void
  lock(handle: number, kind?: 'shared' | 'exclusive', wait?: boolean): void
  unlock(handle: number): void
  readdir(path: string): FsDirEntry[]
  readFile(path: string): Uint8Array
  writeFile(path: string, data: Uint8Array): void
  exists(path: string): boolean
}

/** 非同期利用者用クライアント。port は MessagePort 互換オブジェクト。 */
export declare class AsyncFsClient {
  constructor(port: MessagePort, cwd?: string)
  cwd: string
  callRaw(
    op: string,
    args: unknown[],
    binary?: Uint8Array
  ): Promise<{ result: unknown; binary: Uint8Array }>
  stat(path: string): Promise<FsStat>
  lstat(path: string): Promise<FsStat>
  statMany(paths: string[]): Promise<Array<FsStat | { error: string }>>
  readlink(path: string): Promise<string>
  open(path: string, flags?: OpenFlags): Promise<number>
  close(handle: number): Promise<void>
  seek(handle: number, offset: number, whence?: number): Promise<number>
  pread(handle: number, offset: number, length: number): Promise<Uint8Array>
  read(handle: number, length: number): Promise<Uint8Array>
  pwrite(handle: number, offset: number, data: Uint8Array): Promise<number>
  write(handle: number, data: Uint8Array): Promise<number>
  truncateHandle(handle: number, length: number): Promise<void>
  truncate(path: string, length: number): Promise<void>
  fsync(handle: number): Promise<void>
  fstat(handle: number): Promise<FsStat>
  mkdir(path: string, mode?: number): Promise<void>
  unlink(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  link(target: string, path: string): Promise<void>
  symlink(target: string, path: string): Promise<void>
  chmod(path: string, mode: number): Promise<void>
  utimes(path: string, atimeMs: number, mtimeMs: number): Promise<void>
  lock(handle: number, kind?: 'shared' | 'exclusive', wait?: boolean): Promise<void>
  unlock(handle: number): Promise<void>
  readdir(path: string): Promise<FsDirEntry[]>
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: Uint8Array): Promise<void>
  exists(path: string): Promise<boolean>
  /** watch 購読。解除関数を返す。 */
  watch(
    path: string,
    options: { recursive?: boolean } | null,
    cb: (event: WatchEvent) => void
  ): Promise<() => Promise<void>>
}
