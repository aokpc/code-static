// スマホ版エディタの改行時インデント保持（純粋関数、単体テスト対象）。
// textarea には Monaco の autoIndent が無いため、Enter / Backspace の
// 編集内容だけをここで計算し、mobile.ts が適用する。
//
// 範囲:
// - 現在行のインデント（先頭の空白・タブ）を次行へ引き継ぐ
// - 言語ごとの追加インデント: 開き括弧 { [ ( の後（全言語）、
//   Python の行末 : の後、シェルの then / do / else の後、
//   HTML の開始タグの後で一段深くする
// - 開き括弧と閉じ括弧の間での Enter は中間行を作り、
//   閉じ括弧側を元のインデントへ戻す（{ | } 形式）
// - Backspace はインデント末尾で一段分（タブ1つ／空白は単位境界まで）
//   まとめて消す
// 入れていないもの: コメント継続（// や * の自動挿入）、
// 閉じ括弧を打った時点の自動デデント、Shift+Tab、
// 文字列・コメント内の括弧や : の除外（行末判定の単純ヒューリスティック）

const VOID_TAGS = new Set(
  'area base br col embed hr img input link meta param source track wbr'.split(' ')
)

/**
 * 文書からインデント単位を推定する。タブ字下げの行があればタブ、
 * 空白字下げは最小の正の字下げ幅（2〜4で頭打ち。深い行しか無い文書で
 * 8空白を単位と誤認しないため）を単位とし、判定できなければ
 * スマホ版の Tab 挿入と同じ半角空白2つ。
 */
export function detectIndentUnit(value) {
  let minSpaces = Infinity
  for (const line of value.split('\n')) {
    const match = /^[ \t]+/.exec(line)
    if (match == null) continue
    const indent = match[0]
    if (indent.includes('\t')) return '\t'
    // 空白だけの行は字下げ幅の根拠にしない
    if (line.trim() === '') continue
    if (indent.length < minSpaces) minSpaces = indent.length
  }
  if (Number.isFinite(minSpaces) && minSpaces >= 2) {
    return ' '.repeat(Math.min(minSpaces, 4))
  }
  return '  '
}

function lineStartOf(value, offset) {
  return value.lastIndexOf('\n', offset - 1) + 1
}

function indentOfLine(value, offset) {
  const start = lineStartOf(value, offset)
  const match = /^[ \t]*/.exec(value.slice(start))
  return match == null ? '' : match[0]
}

/** 行末（カーソル直前まで）が追加インデント対象か。 */
function opensBlock(beforeCursor, language) {
  const trimmed = beforeCursor.replace(/[ \t]+$/, '')
  if (trimmed === '') return false
  const last = trimmed[trimmed.length - 1]
  if (last === '{' || last === '[' || last === '(') return true
  if (language === 'python') {
    // def f(): / if x: / else: 等。辞書やスライスの : が行末に来る
    // ことは稀なので単純判定でよい
    if (last === ':') return true
  }
  if (language === 'shell') {
    if (/(?:^|[;&|]\s*)(?:then|do|else)$/.test(trimmed)) return true
  }
  if (language === 'html') {
    const tag = /<([a-zA-Z][\w-]*)(?:\s[^>]*)?>$/.exec(trimmed)
    if (tag != null && !trimmed.endsWith('/>')) {
      return !VOID_TAGS.has(tag[1].toLowerCase())
    }
  }
  return false
}

const CLOSER_FOR = { '{': '}', '[': ']', '(': ')' }

/**
 * Enter 押下時の編集を計算する。選択範囲は置き換え前提で、
 * 挿入文字列と挿入後のカーソル位置（挿入開始からのオフセット）を返す。
 */
export function computeEnterEdit(value, selectionStart, selectionEnd, language) {
  const indent = indentOfLine(value, selectionStart)
  const beforeCursor = value.slice(lineStartOf(value, selectionStart), selectionStart)
  const afterCursor = value.slice(selectionEnd)
  const unit = detectIndentUnit(value)
  const extra = opensBlock(beforeCursor, language) ? unit : ''
  const nextIndent = indent + extra

  // { | } の間: 中間行を一段深く作り、閉じ括弧側は元の深さへ
  const trimmedBefore = beforeCursor.replace(/[ \t]+$/, '')
  const opener = trimmedBefore[trimmedBefore.length - 1]
  const closer = CLOSER_FOR[opener]
  if (closer != null && afterCursor.replace(/^[ \t]+/, '').startsWith(closer)) {
    // 閉じ括弧直前の空白は中間行側へ残さない（選択範囲直後の空白を吸収）
    const absorb = /^[ \t]*/.exec(afterCursor)[0].length
    const text = `\n${nextIndent}\n${indent}`
    return { text, cursorOffset: 1 + nextIndent.length, absorbAfter: absorb }
  }

  const text = `\n${nextIndent}`
  return { text, cursorOffset: text.length, absorbAfter: 0 }
}

/**
 * Backspace 押下時にまとめて消す文字数を返す。カーソルがインデント
 * 末尾（行頭からカーソルまでが空白・タブのみで、選択なし）のときだけ
 * 一段分、それ以外は 0（通常の1文字削除に任せる）。
 */
export function computeBackspaceDeleteCount(value, selectionStart, selectionEnd) {
  if (selectionStart !== selectionEnd || selectionStart === 0) return 0
  const beforeCursor = value.slice(lineStartOf(value, selectionStart), selectionStart)
  if (beforeCursor === '' || !/^[ \t]+$/.test(beforeCursor)) return 0
  if (beforeCursor.endsWith('\t')) return 1
  const unit = detectIndentUnit(value)
  const unitWidth = unit === '\t' ? 4 : unit.length
  const remainder = beforeCursor.length % unitWidth
  return remainder === 0 ? unitWidth : remainder
}
