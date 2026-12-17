export interface SerialChannel {
  sab: SharedArrayBuffer
  rxSab: SharedArrayBuffer
  dispose(): void
}

export function createSerialChannel(options?: {
  serialApi?: unknown
  requestPort?: () => Promise<unknown>
}): SerialChannel
