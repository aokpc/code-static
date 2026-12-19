import type { HighlightLanguage } from './highlight-core.js'

export interface EnterEdit {
  /** 選択範囲と置き換える挿入文字列（改行＋インデント）。 */
  text: string
  /** 挿入開始位置からのカーソルオフセット。 */
  cursorOffset: number
  /** 選択範囲直後から吸収して消す空白文字数（閉じ括弧直前のみ）。 */
  absorbAfter: number
}

export declare function detectIndentUnit(value: string): string
export declare function computeEnterEdit(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  language: HighlightLanguage | null
): EnterEdit
export declare function computeBackspaceDeleteCount(
  value: string,
  selectionStart: number,
  selectionEnd: number
): number
