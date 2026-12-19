// スマホ版エディタのUndo/Redo履歴
// （src/mobile/undo-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { UndoHistory } from '../../src/mobile/undo-core.js'

const state = (value, cursor = value.length) => ({
  value,
  selectionStart: cursor,
  selectionEnd: cursor
})

test('連続打鍵は1単位にまとまる', () => {
  const h = new UndoHistory()
  h.reset(state(''))
  h.record(state('a'), null, 1000)
  h.record(state('ab'), null, 1100)
  h.record(state('abc'), null, 1200)
  assert.equal(h.undo().value, '')
  assert.equal(h.canUndo, false)
  assert.equal(h.redo().value, 'abc')
})

test('空白の後で単位が区切れる（時間間隔では区切らない）', () => {
  const h = new UndoHistory()
  h.reset(state(''))
  h.record(state('a'), null, 1000)
  h.record(state('a '), null, 1100)
  h.record(state('a b'), null, 1200)
  assert.equal(h.undo().value, 'a ')
  assert.equal(h.undo().value, '')
  const h2 = new UndoHistory()
  h2.reset(state(''))
  h2.record(state('a'), null, 1000)
  h2.record(state('ab'), null, 3000)
  assert.equal(h2.undo().value, '')
})

test('改行挿入（インデント保持）は独立した単位', () => {
  const h = new UndoHistory()
  h.reset(state('    foo'))
  h.record(state('    foo\n    '), 'other', 1000)
  h.record(state('    foo\n    x'), null, 1100)
  assert.equal(h.undo().value, '    foo\n    ')
  assert.equal(h.undo().value, '    foo')
  assert.equal(h.redo().value, '    foo\n    ')
})

test('連続削除は1単位、カーソル位置も復元', () => {
  const h = new UndoHistory()
  h.reset(state('abc'))
  h.record(state('ab'), null, 1000)
  h.record(state('a'), null, 1100)
  const undone = h.undo()
  assert.equal(undone.value, 'abc')
  assert.equal(undone.selectionStart, 3)
})

test('undo後の新規編集でredoは消える', () => {
  const h = new UndoHistory()
  h.reset(state(''))
  h.record(state('a'), null, 1000)
  h.undo()
  assert.equal(h.canRedo, true)
  h.record(state('b'), null, 2000)
  assert.equal(h.canRedo, false)
  assert.equal(h.undo().value, '')
})

test('resetで履歴が消える（ファイル切替）', () => {
  const h = new UndoHistory()
  h.reset(state(''))
  h.record(state('a'), null, 1000)
  h.reset(state('other file'))
  assert.equal(h.canUndo, false)
  assert.equal(h.undo(), null)
})

test('カーソル移動だけでは履歴が増えない', () => {
  const h = new UndoHistory()
  h.reset(state('abc'))
  h.trackSelection(0, 0)
  h.record(state('xabc', 1), null, 1000)
  const undone = h.undo()
  assert.equal(undone.value, 'abc')
  assert.equal(undone.selectionStart, 0)
})

test('inputより先のselectionchangeで単位が割れない', () => {
  const h = new UndoHistory()
  h.reset(state(''))
  // 打鍵直後、input記録前に選択だけ進んだ状態で追随が来る
  h.trackSelection(1, 1, 'a')
  h.record(state('a'), null, 1000)
  h.trackSelection(2, 2, 'ab')
  h.record(state('ab'), null, 1100)
  assert.equal(h.undo().value, '')
})

test('選択範囲の置換は独立単位で選択も復元', () => {
  const h = new UndoHistory()
  h.reset({ value: 'foo bar', selectionStart: 4, selectionEnd: 7 })
  h.record(state('foo baz'), 'other', 1000)
  const undone = h.undo()
  assert.equal(undone.value, 'foo bar')
  assert.equal(undone.selectionStart, 4)
  assert.equal(undone.selectionEnd, 7)
})
