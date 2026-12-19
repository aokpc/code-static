// Node拡張用vscode shim（ゲスト側）の単体テスト。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  Uri,
  Position,
  Range,
  Disposable,
  EventEmitter,
  TerminalShellExecutionCommandLineConfidence,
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

test('terminal shell integration: executeCommand→read→exitCodeとイベント同一性', async () => {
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
  const respond = (msg, result) =>
    handler({ type: 'node-vscode-response', seq: msg.seq, ok: true, result })
  const tick = () => new Promise((r) => setTimeout(r, 5))

  const started = []
  const ended = []
  vscode.window.onDidStartTerminalShellExecution((e) => started.push(e))
  vscode.window.onDidEndTerminalShellExecution((e) => ended.push(e))
  assert.ok(
    posted.some(
      (m) =>
        m.method === 'subscribeEvent' &&
        m.args[0] === 'window.onDidStartTerminalShellExecution'
    )
  )

  const terminal = vscode.window.createTerminal({
    name: 'test-term',
    cwd: '/home/user/workspace'
  })
  assert.equal(terminal.name, 'test-term')
  assert.ok(terminal.shellIntegration)
  assert.equal(
    terminal.shellIntegration.cwd.fsPath,
    '/home/user/workspace'
  )
  const create = posted.find((m) => m.method === 'createTerminal')
  const terminalClientId = create.args[1]
  respond(create, {
    __t: 'handle',
    id: 11,
    kind: 'terminal',
    props: {
      name: 'test-term',
      cwd: { __t: 'uri', value: 'file:///home/user/workspace' },
      shellIntegrationAvailable: true,
      __clientId: terminalClientId
    }
  })
  await tick()

  const execution = terminal.shellIntegration.executeCommand(
    'echo',
    ['hello world']
  )
  assert.equal(execution.commandLine.value, "echo 'hello world'")
  assert.equal(
    execution.commandLine.confidence,
    TerminalShellExecutionCommandLineConfidence.High
  )
  await tick()
  const exec = posted.find((m) => m.method === 'terminalExecuteCommand')
  assert.deepEqual(exec.args.slice(0, 2), [11, "echo 'hello world'"])
  const execClientId = exec.args[2]
  // 開始イベントがexecuteCommand応答より先に届いても同一オブジェクト
  handler({
    type: 'node-vscode-event',
    event: 'window.onDidStartTerminalShellExecution',
    data: {
      terminal: {
        __t: 'handle',
        id: 11,
        kind: 'terminal',
        props: { name: 'test-term', shellIntegrationAvailable: true }
      },
      shellIntegration: {
        __t: 'terminalShellIntegration',
        terminal: {
          __t: 'handle',
          id: 11,
          kind: 'terminal',
          props: { name: 'test-term', shellIntegrationAvailable: true }
        }
      },
      execution: {
        __t: 'handle',
        id: 12,
        kind: 'terminalShellExecution',
        props: {
          commandLine: {
            value: "echo 'hello world'",
            isTrusted: true,
            confidence: 2
          },
          cwd: { __t: 'uri', value: 'file:///home/user/workspace' },
          __clientId: execClientId
        }
      }
    }
  })
  assert.equal(started.length, 1)
  assert.equal(started[0].terminal, terminal)
  assert.equal(started[0].execution, execution)
  assert.equal(started[0].shellIntegration, terminal.shellIntegration)
  respond(exec, {
    __t: 'handle',
    id: 12,
    kind: 'terminalShellExecution',
    props: { __clientId: execClientId }
  })
  await tick()

  const reading = (async () => {
    let out = ''
    for await (const data of execution.read()) out += data
    return out
  })()
  await tick()
  const read = posted.find((m) => m.method === 'terminalExecutionRead')
  assert.equal(read.args[0], 12)
  const readCallbackId = read.args[1].id
  handler({
    type: 'node-vscode-invoke',
    seq: 90,
    callbackId: readCallbackId,
    args: [{ data: 'hello world\r\n' }]
  })
  handler({
    type: 'node-vscode-invoke',
    seq: 91,
    callbackId: readCallbackId,
    args: [{ done: true, exitCode: 0 }]
  })
  assert.equal(await reading, 'hello world\r\n')

  const exitPromise = execution.exitCode
  await tick()
  const wait = posted.find((m) => m.method === 'terminalExecutionWait')
  respond(wait, 0)
  assert.equal(await exitPromise, 0)

  handler({
    type: 'node-vscode-event',
    event: 'window.onDidEndTerminalShellExecution',
    data: {
      terminal: {
        __t: 'handle',
        id: 11,
        kind: 'terminal',
        props: {
          name: 'test-term',
          cwd: { __t: 'uri', value: 'file:///home/user' },
          shellIntegrationAvailable: true
        }
      },
      shellIntegration: {
        __t: 'terminalShellIntegration',
        terminal: {
          __t: 'handle',
          id: 11,
          kind: 'terminal',
          props: { name: 'test-term', shellIntegrationAvailable: true }
        }
      },
      execution: {
        __t: 'handle',
        id: 12,
        kind: 'terminalShellExecution',
        props: {}
      },
      exitCode: 0
    }
  })
  assert.equal(ended.length, 1)
  assert.equal(ended[0].execution, execution)
  assert.equal(ended[0].exitCode, 0)
  // cwd更新がterminalへ反映される
  assert.equal(terminal.shellIntegration.cwd.fsPath, '/home/user')
})
