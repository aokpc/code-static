export interface EditorState {
  value: string
  selectionStart: number
  selectionEnd: number
}

export declare function classifyEdit(
  before: EditorState,
  after: EditorState,
  hint?: string | null
): string

export declare class UndoHistory {
  constructor()
  readonly canUndo: boolean
  readonly canRedo: boolean
  reset(state: EditorState): void
  trackSelection(
    selectionStart: number,
    selectionEnd: number,
    value?: string
  ): void
  record(after: EditorState, hint?: string | null, now?: number): void
  undo(): EditorState | null
  redo(): EditorState | null
}
