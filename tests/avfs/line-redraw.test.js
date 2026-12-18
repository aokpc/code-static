// シェル入力行の再描画（折り返し行の複製防止）の回帰テスト。
// 対象バグ: 横幅以上の文字列を打つと、再描画のたびに折り返した上の行が
// 残り、プロンプト+入力行が複製されて増えていった。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  adjustLineRedrawForResize,
  createLineRedrawState,
  lineRedrawSequence,
  resetLineRedraw
} from '../../src/shell/line-redraw-core.js'

const charW = (ch) => (ch.codePointAt(0) >= 0x1100 ? 2 : 1)
const widthsOf = (text) => [...text].map(charW)

/** 画面状態を検証するための最小ターミナルエミュレータ。 */
class MiniTerm {
  constructor(cols) {
    this.cols = cols
    this.rows = [[]]
    this.row = 0
    this.col = 0
    this.pending = false
  }
  ensureRow(r) {
    while (this.rows.length <= r) this.rows.push([])
  }
  putChar(ch) {
    const w = charW(ch)
    if (this.pending) {
      this.row++
      this.col = 0
      this.pending = false
    }
    if (w === 2 && this.col === this.cols - 1) {
      this.row++
      this.col = 0
    }
    this.ensureRow(this.row)
    this.rows[this.row][this.col] = ch
    if (w === 2) this.rows[this.row][this.col + 1] = ''
    this.col += w
    if (this.col >= this.cols) {
      this.col = this.cols - 1
      this.pending = true
    }
  }
  write(text) {
    let i = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '\x1b' && text[i + 1] === '[') {
        let j = i + 2
        while (j < text.length && !(text[j] >= '@' && text[j] <= '~')) j++
        const params = text.slice(i + 2, j)
        const final = text[j]
        const n = Number.parseInt(params, 10) || 1
        if (final === 'A') this.row = Math.max(0, this.row - n)
        else if (final === 'C') this.col = Math.min(this.cols - 1, this.col + n)
        else if (final === 'D') this.col = Math.max(0, this.col - n)
        else if (final === 'K') {
          this.ensureRow(this.row)
          this.rows[this.row].length = this.col
        } else if (final === 'J') {
          this.ensureRow(this.row)
          this.rows[this.row].length = this.col
          this.rows.length = this.row + 1
        } else if (final === 'H') {
          this.row = 0
          this.col = 0
        }
        if (final !== 'm') this.pending = false
        i = j + 1
        continue
      }
      if (c === '\r') {
        this.col = 0
        this.pending = false
      } else if (c === '\n') {
        this.row++
        this.ensureRow(this.row)
        this.pending = false
      } else {
        const ch = String.fromCodePoint(text.codePointAt(i))
        this.putChar(ch)
        i += ch.length
        continue
      }
      i++
    }
  }
  screen() {
    const lines = this.rows.map((r) => r.join('').trimEnd())
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines
  }
}

/** terminal.ts の redrawLine 相当（プロンプト表示直後の状態から）。 */
function makeDrawer(term, prompt) {
  const state = createLineRedrawState()
  term.write(prompt)
  resetLineRedraw(state)
  return {
    state,
    draw(line, cursorChars = [...line].length, cols = term.cols) {
      term.write(
        lineRedrawSequence(state, {
          cols,
          prompt,
          rendered: line,
          widths: [...widthsOf(prompt), ...widthsOf(line)],
          cursorCount: [...prompt].length + cursorChars
        })
      )
    }
  }
}

const wrap = (text, cols) => {
  const lines = []
  for (let i = 0; i < text.length; i += cols) lines.push(text.slice(i, i + cols))
  return lines
}

test('横幅を超える入力を1文字ずつ打っても行が複製されない', () => {
  const term = new MiniTerm(40)
  const { draw } = makeDrawer(term, 'user@browser-ide:~/workspace$ ')
  let line = ''
  for (const ch of 'echo ' + 'a'.repeat(200)) {
    line += ch
    draw(line)
  }
  assert.deepEqual(
    term.screen(),
    wrap('user@browser-ide:~/workspace$ echo ' + 'a'.repeat(200), 40)
  )
})

test('折り返し行の途中編集・削除でも複製や残骸が出ない', () => {
  const term = new MiniTerm(40)
  const { draw } = makeDrawer(term, 'P$ ')
  let line = 'a'.repeat(120)
  draw(line)
  // 左へ10移動してX挿入、5文字削除
  draw(line, 110)
  line = line.slice(0, 110) + 'X' + line.slice(110)
  draw(line, 111)
  line = line.slice(0, 106) + line.slice(111)
  draw(line, 106)
  assert.deepEqual(term.screen(), wrap('P$ ' + line, 40))
  // Ctrl+U相当: 行を空にすると折り返し行の残骸も消える
  draw('', 0)
  assert.deepEqual(term.screen(), ['P$'])
})

test('履歴呼び戻し（長い行→短い行）で残骸が出ない', () => {
  const term = new MiniTerm(40)
  const { draw } = makeDrawer(term, 'P$ ')
  draw('echo ' + 'b'.repeat(150))
  draw('ls')
  assert.deepEqual(term.screen(), ['P$ ls'])
  draw('echo ' + 'b'.repeat(150))
  assert.deepEqual(term.screen(), wrap('P$ echo ' + 'b'.repeat(150), 40))
})

test('行末ちょうど・境界を跨ぐ入力とカーソル位置', () => {
  const term = new MiniTerm(10)
  const { draw } = makeDrawer(term, 'P$ ')
  draw('1234567') // プロンプト込みでちょうど10セル
  draw('1234567') // 同じ再描画で複製されない
  assert.deepEqual(term.screen(), ['P$ 1234567'])
  draw('12345678') // 1文字折り返す
  assert.deepEqual(term.screen(), ['P$ 1234567', '8'])
  // カーソルを末尾の1つ前へ: 次行先頭の文字セルを指す
  draw('12345678', 7)
  assert.equal(term.row, 1)
  assert.equal(term.col, 0)
  // 先頭へ
  draw('12345678', 0)
  assert.equal(term.row, 0)
  assert.equal(term.col, 3)
  assert.deepEqual(term.screen(), ['P$ 1234567', '8'])
})

test('全角文字が行末で次行へ送られても複製されない', () => {
  const term = new MiniTerm(10)
  const { draw } = makeDrawer(term, 'P$ ')
  const line = 'aaaaaaあいう'
  draw(line)
  draw(line)
  assert.deepEqual(term.screen(), ['P$ aaaaaa', 'あいう'])
})

test('リサイズ（狭く/広く）後の再描画で複製されない', () => {
  const prompt = 'P$ '
  const line = 'echo ' + 'c'.repeat(100)
  for (const newCols of [20, 80]) {
    const term = new MiniTerm(40)
    const { state, draw } = makeDrawer(term, prompt)
    draw(line)
    // xtermのリフロー結果を再現: 論理行を新横幅で描き直した画面
    const reflowed = new MiniTerm(newCols)
    reflowed.write(prompt + line)
    adjustLineRedrawForResize(state, newCols)
    term.cols = newCols
    term.rows = reflowed.rows
    term.row = reflowed.row
    term.col = reflowed.col
    term.pending = reflowed.pending
    draw(line + 'd', [...line].length + 1, newCols)
    assert.deepEqual(term.screen(), wrap(prompt + line + 'd', newCols))
  }
})
