// x11-pump.js の型宣言（最小API）。
import type { XWaylandShim } from './xwayland-shim.js'
import type { X11Channel } from './x11-bridge.js'

export declare function attachX11Pump(
  shim: XWaylandShim,
  channels: X11Channel[],
  opts?: { log?: (message: string) => void }
): { close: () => void }
