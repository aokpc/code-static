// x11-bridge.js の型宣言（最小API）。
export interface X11Channel {
  control: SharedArrayBuffer
  c2s: SharedArrayBuffer
  s2c: SharedArrayBuffer
}
export declare const X11_STATE: Record<string, number>
export declare function ringViews(sab: SharedArrayBuffer): {
  header: Int32Array
  data: Uint8Array
  capacity: number
}
export declare function createX11Channels(count?: number): X11Channel[]
export declare function installX11Bridge(channels: X11Channel[]): void
