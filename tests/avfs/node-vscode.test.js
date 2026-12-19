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

test('webviewビューのハンドルマーカーでhtml設定・postMessageがホストへ届く', async () => {
  const posted = []
  let handler = null
  const vscode = createVscodeModule({
    host: {
      post: (msg) => posted.push(msg),
      onEvent: (h) => {
        handler = h
      }
    },
    info: { id: 'test.ext', extensionPath: '/tmp/ext', manifest: {} },
    trackActive: () => {}
  })
  let received = null
  // クラスインスタンスprovider（メソッドはprototype側）
  class Provider {
    constructor() {
      // 実拡張のように巨大・循環するオブジェクトグラフを保持する
      this.controller = { self: this, deep: { list: [this] } }
    }
    resolveWebviewView(view) {
      // 同期読み取り用スナップショット
      assert.equal(view.viewType, 'test.view')
      assert.equal(view.visible, true)
      assert.equal(view.webview.cspSource, 'vscode-webview:')
      assert.equal(view.webview.options.enableScripts, true)
      view.webview.html = '<html>hi</html>'
      view.webview.onDidReceiveMessage((msg) => {
        received = msg
      })
      void view.webview.postMessage({ type: 'ready' })
    }
  }
  vscode.window.registerWebviewViewProvider('test.view', new Provider())
  const register = posted.find((m) => m.method === 'registerWebviewViewProvider')
  assert.ok(register)
  assert.deepEqual(Object.keys(register.args[1]), ['resolveWebviewView'])
  const callbackId = register.args[1].resolveWebviewView.id
  handler({
    type: 'node-vscode-invoke',
    seq: 1,
    callbackId,
    args: [
      {
        __t: 'handle',
        id: 7,
        kind: 'webviewHost',
        props: { viewType: 'test.view', visible: true },
        webview: {
          cspSource: 'vscode-webview:',
          options: { enableScripts: true },
          html: ''
        }
      },
      {},
      {}
    ]
  })
  await new Promise((r) => setTimeout(r, 10))
  const htmlSet = posted.find(
    (m) => m.method === 'handleSet' && m.args[1] === 'webview.html'
  )
  assert.deepEqual(htmlSet.args, [7, 'webview.html', '<html>hi</html>'])
  const post = posted.find(
    (m) => m.method === 'handleCall' && m.args[1] === 'webview.postMessage'
  )
  assert.deepEqual(post.args, [7, 'webview.postMessage', [{ type: 'ready' }]])
  const subscribe = posted.find((m) => m.method === 'handleSubscribe')
  assert.equal(subscribe.args[1], 'webview.onDidReceiveMessage')
  handler({
    type: 'node-vscode-invoke',
    seq: 2,
    callbackId: subscribe.args[2].id,
    args: [{ type: 'fromWebview' }]
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(received, { type: 'fromWebview' })
})
