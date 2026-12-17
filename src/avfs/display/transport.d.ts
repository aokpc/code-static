// transport.js の型宣言（最小API）。
import type { Compositor } from './compositor.js'

export interface SabChannel {
  c2s: SharedArrayBuffer
  s2c: SharedArrayBuffer
  buffers: Array<{ handle: number; sab: SharedArrayBuffer }>
  arena: unknown
  arenas: unknown
  serverBuffers: Array<{ handle: number; sab: SharedArrayBuffer }>
}

export declare function createSabChannel(options?: {
  buffers?: Array<{ handle: number; sab: SharedArrayBuffer }>
  arena?: unknown
  arenas?: unknown
  serverBuffers?: Array<{ handle: number; sab: SharedArrayBuffer }>
}): SabChannel
export declare function createDisplayArena(
  byteLength?: number,
  options?: { baseHandle?: number; slotSize?: number }
): unknown
export declare function createDisplayArenaSet(
  byteLengths: number[],
  options?: { baseHandle?: number; slotSize?: number }
): unknown[]
export declare function attachSabChannel(
  compositor: Compositor,
  channel: SabChannel
): {
  connection: {
    registerBuffer(handle: number, buffer: Uint8Array): void
    close(): void
  }
  close(): void
  done: Promise<void>
}
export declare class SabRingReader {
  constructor(sab: SharedArrayBuffer)
  readonly available: number
  readonly closed: boolean
  readAvailable(max?: number): Uint8Array
  close(): void
  waitReadable(): Promise<void>
}
export declare class SabRingWriter {
  constructor(sab: SharedArrayBuffer)
  write(bytes: Uint8Array): void
  writeAvailable(bytes: Uint8Array): number
  waitWritable(): Promise<void>
  close(): void
}
export declare function createRingSender(writer: SabRingWriter): {
  send(bytes: Uint8Array): void
  readonly queuedBytes: number
}
