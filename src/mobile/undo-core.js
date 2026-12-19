// スマホ版エディタのUndo/Redo履歴（純粋クラス、単体テスト対象）。
//
// textarea標準のundoはプログラム的変更（インデント保持の改行挿入、
// Tab挿入等）で履歴が壊れるため、自前スタックで管理する。
// 状態は全文スナップショット＋選択範囲。連続打鍵・連続削除は
// 1単位にまとめ、それ以外（改行・貼り付け・置換等）は1回1単位。

const MAX_ENTRIES = 200
const MAX_TOTAL_CHARS = 4_000_000

/**
 * 編集の種類を前後状態の差分から判定する。
 * hint があればそれを優先する（Enter/Tab等のプログラム的変更）。
 */
export function classifyEdit(before, after, hint) {
  if (hint != null) return hint
  const delta = after.value.length - before.value.length
  if (delta === 1 && after.selectionStart === before.selectionStart + 1) {
    const inserted = after.value[before.selectionStart]
    if (inserted !== '\n') return 'typing'
  }
  if (delta === -1 && after.selectionStart === before.selectionStart - 1) {
    return 'delete'
  }
  return 'other'
}

export class UndoHistory {
  constructor() {
    this.undoStack = []
    this.redoStack = []
    this.current = { value: '', selectionStart: 0, selectionEnd: 0 }
    this.lastKind = null
    this.lastTime = 0
    this.lastInserted = ''
  }

  /** ファイルを開いた等、履歴を捨てて現在状態を置き換える。 */
  reset(state) {
    this.undoStack = []
    this.redoStack = []
    this.current = { ...state }
    this.lastKind = null
    this.lastTime = 0
    this.lastInserted = ''
  }

  /**
   * 編集なしのカーソル移動を選択範囲だけ追随させる。value が現在状態と
   * 食い違う間（input より先に selectionchange が来た編集直後）は
   * 追随しない。選択だけ先に進むと打鍵判定が壊れて単位が割れるため。
   */
  trackSelection(selectionStart, selectionEnd, value) {
    if (value != null && value !== this.current.value) return
    this.current.selectionStart = selectionStart
    this.current.selectionEnd = selectionEnd
  }

  get canUndo() {
    return this.undoStack.length > 0
  }

  get canRedo() {
    return this.redoStack.length > 0
  }

  /**
   * 編集後の状態を記録する。連続打鍵・連続削除は直前の単位へ
   * まとめる（空白を打った直後・改行で区切る。時間間隔では
   * 区切らない: 重い端末で打鍵間隔が開いても単位が割れないため）。
   */
  record(after, hint, now = Date.now()) {
    if (after.value === this.current.value) {
      this.trackSelection(after.selectionStart, after.selectionEnd)
      return
    }
    const kind = classifyEdit(this.current, after, hint)
    const inserted =
      after.value.length > this.current.value.length
        ? after.value.slice(
            this.current.selectionStart,
            this.current.selectionStart +
              (after.value.length - this.current.value.length)
          )
        : ''
    const mergeable =
      (kind === 'typing' || kind === 'delete') &&
      this.lastKind === kind &&
      !this.lastInserted.endsWith(' ') &&
      !this.lastInserted.endsWith('\t') &&
      this.undoStack.length > 0
    if (!mergeable) {
      this.undoStack.push({ ...this.current })
      this.trim()
    }
    this.redoStack = []
    this.current = { ...after }
    this.lastKind = kind
    this.lastTime = now
    this.lastInserted = inserted
  }

  undo() {
    const entry = this.undoStack.pop()
    if (entry == null) return null
    this.redoStack.push({ ...this.current })
    this.current = { ...entry }
    this.lastKind = null
    this.lastInserted = ''
    return { ...entry }
  }

  redo() {
    const entry = this.redoStack.pop()
    if (entry == null) return null
    this.undoStack.push({ ...this.current })
    this.current = { ...entry }
    this.lastKind = null
    this.lastInserted = ''
    return { ...entry }
  }

  trim() {
    while (this.undoStack.length > MAX_ENTRIES) this.undoStack.shift()
    let total = this.undoStack.reduce((sum, e) => sum + e.value.length, 0)
    while (total > MAX_TOTAL_CHARS && this.undoStack.length > 1) {
      total -= this.undoStack.shift().value.length
    }
  }
}
