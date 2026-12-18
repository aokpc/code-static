// line-redraw-core.js の型宣言。
export interface LineRedrawState {
  cursorRow: number
  widths: number[]
  cursorCount: number
}

export declare function createLineRedrawState(): LineRedrawState
export declare function resetLineRedraw(state: LineRedrawState): void
export declare function lineRedrawSequence(
  state: LineRedrawState,
  draw: {
    cols: number
    prompt: string
    rendered: string
    widths: number[]
    cursorCount: number
  }
): string
export declare function adjustLineRedrawForResize(
  state: LineRedrawState,
  cols: number
): void
