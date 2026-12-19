// スマホ版エディタの改行時インデント保持
// （src/mobile/indent-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeBackspaceDeleteCount,
  computeEnterEdit,
  detectIndentUnit
} from '../../src/mobile/indent-core.js'

// Enter編集を適用した結果の文字列とカーソル位置を返す
const applyEnter = (value, start, end, language) => {
  const edit = computeEnterEdit(value, start, end, language)
  const next =
    value.slice(0, start) + edit.text + value.slice(end + edit.absorbAfter)
  return { next, cursor: start + edit.cursorOffset }
}
const at = (value, marker) => value.indexOf(marker)

test('インデント単位の推定', () => {
  assert.equal(detectIndentUnit('a\n  b\n    c'), '  ')
  assert.equal(detectIndentUnit('def f():\n    return 1\n        x'), '    ')
  assert.equal(detectIndentUnit('a\n\tb'), '\t')
  assert.equal(detectIndentUnit('a\nb'), '  ')
  // 空白だけの行は根拠にしない
  assert.equal(detectIndentUnit('def f():\n    x\n  \n    y'), '    ')
})

test('現在行のインデントを引き継ぐ', () => {
  const value = 'def f():\n    return 1'
  const { next, cursor } = applyEnter(value, value.length, value.length, 'python')
  assert.equal(next, 'def f():\n    return 1\n    ')
  assert.equal(cursor, next.length)
})

test('タブ字下げを引き継ぐ', () => {
  const value = 'int main() {\n\treturn 0;'
  const { next } = applyEnter(value, value.length, value.length, 'cpp')
  assert.equal(next, 'int main() {\n\treturn 0;\n\t')
})

test('Pythonの行末:で一段深くする', () => {
  const value = 'def f():'
  const { next, cursor } = applyEnter(value, value.length, value.length, 'python')
  // 単位が判定できない文書は空白2つ（Tab挿入と同幅）
  assert.equal(next, 'def f():\n  ')
  assert.equal(cursor, next.length)
  const nested = 'def f():\n    if x:'
  assert.equal(
    applyEnter(nested, nested.length, nested.length, 'python').next,
    'def f():\n    if x:\n        '
  )
})

test('開き括弧の後で一段深くする', () => {
  const value = 'int main() {'
  assert.equal(
    applyEnter(value, value.length, value.length, 'cpp').next,
    'int main() {\n  '
  )
  const js = 'const xs = ['
  assert.equal(
    applyEnter(js, js.length, js.length, 'javascript').next,
    'const xs = [\n  '
  )
})

test('{ | } の間では中間行を作る', () => {
  const value = 'int main() {}'
  const pos = at(value, '}')
  const { next, cursor } = applyEnter(value, pos, pos, 'cpp')
  assert.equal(next, 'int main() {\n  \n}')
  assert.equal(cursor, 'int main() {\n  '.length)
  // 閉じ括弧直前の空白は吸収する
  const spaced = 'if (x) {   }'
  const pos2 = at(spaced, '{') + 1
  assert.equal(
    applyEnter(spaced, pos2, pos2, 'cpp').next,
    'if (x) {\n  \n}'
  )
})

test('行途中Enterは後半へインデントを付ける', () => {
  const value = '    foo bar'
  const pos = at(value, 'bar')
  const { next, cursor } = applyEnter(value, pos, pos, 'python')
  assert.equal(next, '    foo \n    bar')
  assert.equal(cursor, '    foo \n    '.length)
})

test('選択範囲Enterは選択を置き換えてインデント保持', () => {
  const value = '    foo bar baz'
  const start = at(value, 'bar')
  const end = start + 'bar '.length
  const { next } = applyEnter(value, start, end, 'python')
  assert.equal(next, '    foo \n    baz')
})

test('空行・インデントだけの行でのEnter', () => {
  const value = 'def f():\n    \n    return 1'
  const pos = at(value, '\n    return')
  const { next } = applyEnter(value, pos, pos, 'python')
  assert.equal(next, 'def f():\n    \n    \n    return 1')
  assert.equal(applyEnter('', 0, 0, null).next, '\n')
  assert.equal(applyEnter('abc', 3, 3, null).next, 'abc\n')
})

test('シェルとHTMLの追加インデント', () => {
  const sh = 'if true; then'
  assert.equal(applyEnter(sh, sh.length, sh.length, 'shell').next, `${sh}\n  `)
  const html = '<div>'
  assert.equal(
    applyEnter(html, html.length, html.length, 'html').next,
    '<div>\n  '
  )
  // 空要素と閉じタグでは深くしない
  const br = '<br>'
  assert.equal(applyEnter(br, br.length, br.length, 'html').next, '<br>\n')
  const close = '</div>'
  assert.equal(
    applyEnter(close, close.length, close.length, 'html').next,
    '</div>\n'
  )
})

test('Backspaceはインデント末尾で一段分消す', () => {
  const py = 'def f():\n        return 1'
  const pos = at(py, 'return')
  assert.equal(computeBackspaceDeleteCount(py, pos, pos), 4)
  const tab = 'int main() {\n\t\treturn 0;'
  const pos2 = at(tab, 'return')
  assert.equal(computeBackspaceDeleteCount(tab, pos2, pos2), 1)
  // 単位境界でなければ境界まで
  const odd = 'def f():\n      return 1'
  const pos3 = at(odd, 'return')
  assert.equal(computeBackspaceDeleteCount(odd, pos3, pos3), 2)
})

test('Backspace通常位置では介入しない', () => {
  const value = '    foo'
  assert.equal(computeBackspaceDeleteCount(value, value.length, value.length), 0)
  assert.equal(computeBackspaceDeleteCount(value, 0, 0), 0)
  // 選択範囲があるときは介入しない
  assert.equal(computeBackspaceDeleteCount(value, 2, 4), 0)
  // 行頭（インデントなし）では介入しない
  assert.equal(computeBackspaceDeleteCount('foo\nbar', 4, 4), 0)
})
