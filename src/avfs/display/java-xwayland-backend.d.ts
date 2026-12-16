// java-xwayland-backend.js の型宣言（最小API）。
import type { Compositor } from './compositor.js'

export interface JavaXWaylandBackend {
  stats: Record<string, unknown>
  resources: Map<number, { kind: string; mapped?: boolean }>
  attachModule(module: unknown): void
  requestWindowClose(id: number, time?: number): number
  [key: string]: unknown
}

export declare function createXWaylandBackend(options: {
  compositor: Compositor
  log?: (message: string) => void
}): JavaXWaylandBackend
