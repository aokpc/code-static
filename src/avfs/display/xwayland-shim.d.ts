// xwayland-shim.js の型宣言（最小API）。
import type { Compositor } from './compositor.js'

export interface XConnection {
  receive(chunk: Uint8Array): void
  registerBuffer(handle: number, buffer: Uint8Array): void
  close(): void
}

export declare class XWaylandShim {
  constructor(compositor: Compositor)
  connect(
    send: (bytes: Uint8Array) => void,
    options?: { buffers?: Array<{ handle: number; buffer: Uint8Array }> }
  ): XConnection
}
