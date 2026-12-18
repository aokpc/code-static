export interface SerialChannel {
  sab: SharedArrayBuffer
  rxSab: SharedArrayBuffer
  dispose(): void
}

export interface ArduinoSimEndpointLike {
  isReady(): boolean
  write(data: Uint8Array): boolean
  subscribe(onData: (data: Uint8Array) => void): () => void
  subscribeClose(onClose: () => void): () => void
}

export function createSerialChannel(options?: {
  serialApi?: unknown
  requestPort?: () => Promise<unknown>
  arduinoSim?:
    | ArduinoSimEndpointLike
    | (() => ArduinoSimEndpointLike | null)
    | null
}): SerialChannel
