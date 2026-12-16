// compositor.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
export interface DisplaySurface {
  title: string
  appId: string
  role: string | null
  mapped: boolean
  minimized: boolean
  x: number
  y: number
  width: number
  height: number
  destroyed: boolean
  // copy 方式（Java GUI フォールバック）が使う内部 surface 項目
  pixels?: Uint8ClampedArray | null
  damageRects?: unknown
  inputHandler?: unknown
  onCloseRequest?: (() => void) | null
  onResizeRequest?: unknown
  maximized?: boolean
  fullscreen?: boolean
}

export declare class Compositor {
  constructor(options?: {
    width?: number
    height?: number
    autoPresent?: boolean
    decorations?: boolean
    taskbar?: boolean
    animations?: boolean
  })
  width: number
  height: number
  decorations: boolean
  surfaces: DisplaySurface[]
  clients: Set<unknown>
  canvas: HTMLCanvasElement | null
  ctx: CanvasRenderingContext2D | null
  renderingEnabled: boolean
  onWindowMapped: ((surface: DisplaySurface) => void) | null
  onRender: (() => void) | null
  attachCanvas(canvas: HTMLCanvasElement): void
  resize(width: number, height: number): boolean
  onResize(listener: (width: number, height: number) => void): () => void
  detachCanvas(): void
  setRenderingEnabled(enabled: boolean): void
  notifyWindowMapped(
    surface: DisplaySurface,
    options?: { force?: boolean }
  ): void
  connect(send: (bytes: Uint8Array) => void): {
    registerBuffer(handle: number, buffer: Uint8Array): void
    receive(chunk: Uint8Array): void
    close(): void
    onServerBuffer: ((handle: number, buffer: Uint8Array) => void) | null
  }
  raiseSurface(surface: DisplaySurface): void
  createInternalSurface(): DisplaySurface & Record<string, unknown>
  removeSurface(surface: DisplaySurface): void
  requestPresent(): void
  present(): void
  render(): void
  pointerMotion(x: number, y: number): void
  pointerButton(button: number, pressed: boolean): void
  pointerAxis(axis: number, value: number): void
  pointerLeave(): void
  key(evdevCode: number, pressed: boolean): void
  touchDown(id: number, x: number, y: number): void
  touchMotion(id: number, x: number, y: number): void
  touchUp(id: number): void
  touchCancel(): void
}

export declare const EVDEV_KEYS: Record<string, number>
export declare function attachCanvasInput(
  canvas: HTMLCanvasElement,
  compositor: Compositor
): () => void
