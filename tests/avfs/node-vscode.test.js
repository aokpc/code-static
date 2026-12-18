// Node拡張用vscode shim（ゲスト側）の単体テスト。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  Uri,
  Position,
  Range,
  Disposable,
  EventEmitter,
  createVscodeModule
} from '../../src/avfs/runtimes/node-vscode.js'

test('Uri.file / parse / joinPath / fsPath', () => {
  const uri = Uri.file('/home/user/workspace/a b.txt')
  assert.equal(uri.scheme, 'file')
  assert.equal(uri.fsPath, '/home/user/workspace/a b.txt')
  const parsed = Uri.parse('file:///home/user/workspace/a%20b.txt')
  assert.equal(parsed.fsPath, '/home/user/workspace/a b.txt')
  const joined = Uri.joinPath(Uri.file('/home/user'), 'x', 'y.txt')
  assert.equal(joined.fsPath, '/home/user/x/y.txt')
})

test('Position / Range / Disposable / EventEmitter', () => {
  const range = new Range(new Position(1, 2), new Position(3, 4))
  assert.equal(range.start.line, 1)
  assert.equal(range.end.character, 4)
  let disposed = false
  const disposable = new Disposable(() => {
    disposed = true
  })
  disposable.dispose()
  assert.equal(disposed, true)
  const emitter = new EventEmitter()
  let received = null
  const sub = emitter.event((value) => {
    received = value
  })
  emitter.fire(42)
  assert.equal(received, 42)
  sub.dispose()
  emitter.fire(1)
  assert.equal(received, 42)
})

test('未実装namespaceは明示エラーになる', () => {
  const vscode = createVscodeModule({
    host: { post: () => {}, onEvent: () => {} },
    info: { id: 'test.ext', extensionPath: '/tmp/ext', manifest: {} },
    trackActive: () => {}
  })
  assert.throws(
    () => vscode.debug.startDebugging(),
    (error) => error.code === 'ERR_NOT_IMPLEMENTED'
  )
  assert.throws(
    () => vscode.tasks.fetchTasks(),
    (error) => error.code === 'ERR_NOT_IMPLEMENTED'
  )
})
