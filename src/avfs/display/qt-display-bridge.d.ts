// qt-display-bridge.js の型宣言（最小API）。
import type { Compositor } from './compositor.js'
import type { SabChannel } from './transport.js'

export interface QtWorkerDisplay {
  c2s: SabChannel['c2s']
  s2c: SabChannel['s2c']
  poolSab: SharedArrayBuffer
  poolHandle: number
}

export declare function createQtDisplay(
  compositor: Compositor,
  transport: typeof import('./transport.js'),
  opts?: { poolBytes?: number; poolHandle?: number }
): {
  spec: {
    channel: SabChannel
    buffers: Array<{ handle: number; sab: SharedArrayBuffer }>
    workerDisplay: QtWorkerDisplay
  }
  close: () => void
}

export declare function installQtDisplay(
  workerDisplay: QtWorkerDisplay
): QtWorkerDisplay

export declare function uninstallQtDisplay(): void
