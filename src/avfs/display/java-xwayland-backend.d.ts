// java-xwayland-backend.js の型宣言（最小API）。
import type { Compositor } from './compositor.js'
import type { XWaylandShim } from './xwayland-shim.js'

export interface JavaXWaylandBackend {
  stats: Record<string, unknown>
  resources: Map<number, { kind: string; mapped?: boolean }>
  attachModule(module: unknown): void
  requestWindowClose(id: number, time?: number): number
  onServerBytes(bytes: Uint8Array): void
  close(): void
  [key: string]: unknown
}

export declare function createXWaylandBackend(options: {
  compositor?: Compositor
  width?: number
  height?: number
  send?: (bytes: Uint8Array) => void
  log?: (message: string) => void
}): JavaXWaylandBackend

export declare function attachJavaDisplayPort(
  port: MessagePort,
  compositor: Compositor,
  options?: { shim?: XWaylandShim }
): { shim: XWaylandShim; close: () => void }
