// avfs Node の http 疑似サーバ / REPL / child_process 委譲の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodeRuntime } from '../../src/avfs/runtimes/node.js'
import { createHostClient } from '../../src/avfs/runtimes/node-host.js'

function makeRuntime(extra = {}) {
  const out = []
  const err = []
  const runtime = createNodeRuntime({
    fsSync: {}, fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out.push(String(d)) },
    stderr: { write: (d) => err.push(String(d)) },
    ...extra
  })
  return { runtime, out, err }
}

// guest コードを実行して完了を待つ。evaluate は globalThis の
// console/process を guest 用へ差し替えるため保存・復元する。
async function runGuest(runtime, code) {
  const savedConsole = globalThis.console
  const savedProcess = globalThis.process
  try {
    return await runtime.run(code, '/app/main.js')
  } finally {
    globalThis.console = savedConsole
    globalThis.process = savedProcess
  }
}

test('http: listen して http.get / fetch で自サーバへ届く', async () => {
  const { runtime, out } = makeRuntime()
  const code = await runGuest(runtime, `
    const http = require('http')
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        res.writeHead(201, { 'x-method': req.method })
        res.end('hello ' + req.method + ' ' + req.url + ' ' + body)
      })
    })
    server.listen(3456, async () => {
      const viaFetch = await fetch('http://localhost:3456/path?q=1', {
        method: 'POST', body: 'bodydata'
      })
      console.log('fetch', viaFetch.status, await viaFetch.text())
      http.get('http://127.0.0.1:3456/get', (res) => {
        let data = ''
        res.on('data', (c) => { data += c })
        res.on('end', () => {
          console.log('get', res.statusCode, res.headers['x-method'], data)
          server.close(() => console.log('closed'))
        })
      })
    })
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /fetch 201 hello POST \/path\?q=1 bodydata/)
  assert.match(out.join(''), /get 201 GET hello GET \/get /)
  assert.match(out.join(''), /closed/)
})

test('http: ホスト委譲で listen 登録とプレビュー要求を受ける', async () => {
  const posted = []
  const hostClient = createHostClient({
    post: (msg) => posted.push(msg),
    runId: 42
  })
  const { runtime, out } = makeRuntime({ hostClient })
  const savedConsole = globalThis.console
  const savedProcess = globalThis.process
  try {
    const runPromise = runtime.run(`
      const http = require('http')
      const server = http.createServer((req, res) => {
        res.end('preview:' + req.url)
      })
      server.listen(3000, () => console.log('listening'))
    `, '/app/main.js')
    // listen 委譲メッセージが飛ぶまで待つ
    await new Promise((r) => setTimeout(r, 50))
    const listenMsg = posted.find(
      (m) => m.type === 'node-host-request' &&
        m.request.kind === 'http-listen')
    assert.ok(listenMsg, 'http-listen が投稿される')
    assert.equal(listenMsg.id, 42)
    assert.equal(listenMsg.request.port, 3000)
    // ホスト返信（プレビュー URL）
    runtime.handleHostMessage({
      type: 'node-host-response',
      id: 42,
      seq: listenMsg.request.seq,
      ok: true,
      result: { port: 3000, url: 'https://example.test/preview/x/' }
    })
    await new Promise((r) => setTimeout(r, 50))
    assert.match(out.join(''), /listening/)
    // プレビュー経由リクエスト
    runtime.handleHostMessage({
      type: 'node-http-request',
      id: 42,
      serverId: listenMsg.request.serverId,
      reqId: 7,
      method: 'GET',
      url: '/abc',
      headers: { host: 'localhost:3000' },
      body: new Uint8Array(0)
    })
    await new Promise((r) => setTimeout(r, 50))
    const response = posted.find((m) => m.type === 'node-http-response')
    assert.ok(response, 'node-http-response が投稿される')
    assert.equal(response.reqId, 7)
    assert.equal(response.status, 200)
    assert.equal(new TextDecoder().decode(response.body), 'preview:/abc')
    runtime.closeHttp()
    const code = await runPromise
    assert.equal(code, 0)
  } finally {
    globalThis.console = savedConsole
    globalThis.process = savedProcess
  }
})

test('https/net: createServer と isIP、net listen は明示エラー', async () => {
  const { runtime, out } = makeRuntime()
  const code = await runGuest(runtime, `
    const https = require('https')
    const net = require('net')
    console.log('isIP', net.isIP('127.0.0.1'), net.isIPv6('::1'))
    const server = https.createServer((req, res) => res.end('tls'))
    server.listen(8443, async () => {
      const res = await fetch('http://localhost:8443/')
      console.log('https-server', await res.text())
      server.close()
    })
    try {
      net.createServer().listen(9000)
      console.log('net-listen unexpected-ok')
    } catch (e) {
      console.log('net-listen', e.code)
    }
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /isIP 4 true/)
  assert.match(out.join(''), /https-server tls/)
  assert.match(out.join(''), /net-listen ERR_NOT_SUPPORTED/)
})

test('stream: pipe / Transform / async iterator', async () => {
  const { runtime, out } = makeRuntime()
  const code = await runGuest(runtime, `
    const { Readable, Transform, Writable } = require('stream')
    const upper = new Transform({
      transform(chunk, enc, cb) { cb(null, String(chunk).toUpperCase()) }
    })
    const chunks = []
    const sink = new Writable({
      write(chunk, enc, cb) { chunks.push(String(chunk)); cb() }
    })
    sink.on('finish', async () => {
      console.log('piped', chunks.join(''))
      let total = ''
      for await (const c of Readable.from(['a', 'b'])) total += c
      console.log('iter', total)
    })
    Readable.from(['hello ', 'world']).pipe(upper).pipe(sink)
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /piped HELLO WORLD/)
  assert.match(out.join(''), /iter ab/)
})

test('REPL: 式評価・変数保持・複数行・.help・.exit', async () => {
  const { runtime, out } = makeRuntime()
  const savedConsole = globalThis.console
  const savedProcess = globalThis.process
  try {
    const replPromise = runtime.runRepl({
      welcome: 'Welcome test\n',
      help: '.exit  終了\n.help  ヘルプ\n'
    })
    const feed = async (line) => {
      runtime.stdinStream.emit('data', `${line}\n`)
      await new Promise((r) => setTimeout(r, 30))
    }
    await feed('1+2')
    await feed('const x = 40')
    await feed('x + 2')
    await feed('await Promise.resolve(7)')
    await feed('function f() {')
    await feed('return 3')
    await feed('}')
    await feed('f()')
    await feed('.help')
    await feed('.exit')
    const code = await replPromise
    assert.equal(code, 0)
  } finally {
    globalThis.console = savedConsole
    globalThis.process = savedProcess
  }
  const text = out.join('')
  assert.match(text, /Welcome test/)
  assert.match(text, /> 3\n/)
  assert.match(text, /> 42\n/)
  assert.match(text, /> 7\n/)
  assert.match(text, /\.\.\. /)
  assert.match(text, /\.exit {2}終了/)
})

// spawn 委譲のフェイク。コマンドごとに stdout/exit を返す。
function fakeSpawnClient(handlers) {
  let nextPid = 500
  const children = new Map()
  return {
    spawn(spec) {
      const key = spec.shellCommand ?? spec.path
      const handler = handlers[key] ?? handlers['*']
      if (handler == null) {
        const e = new Error(`spawn ${key} ENOENT`)
        e.code = 'ENOENT'
        throw e
      }
      const result = handler(spec)
      const pid = nextPid++
      const stdoutData = new TextEncoder().encode(result.stdout ?? '')
      const stderrData = new TextEncoder().encode(result.stderr ?? '')
      let stdoutRead = false
      let stderrRead = false
      const stdinChunks = []
      children.set(pid, { code: result.code ?? 0, stdinChunks })
      const reader = (data, wasRead) => ({
        readAvailable() {
          if (wasRead()) return new Uint8Array(0)
          return data
        },
        get eof() { return wasRead() },
        close() {}
      })
      return {
        pid,
        stdin: spec.stdin === 'pipe' || spec.stdin == null
          ? {
              write: (d) => stdinChunks.push(d),
              close: () => {}
            }
          : null,
        stdout: reader(stdoutData, () => {
          const was = stdoutRead; stdoutRead = true; return was
        }),
        stderr: reader(stderrData, () => {
          const was = stderrRead; stderrRead = true; return was
        })
      }
    },
    wait(pid, options) {
      const child = children.get(pid)
      if (child == null) return null
      return { code: child.code, signal: null }
    },
    kill() {},
    children
  }
}

test('child_process: spawn 委譲で stdout と終了コード', async () => {
  const spawnClient = fakeSpawnClient({
    echo: () => ({ stdout: 'delegated\n', code: 3 })
  })
  const { runtime, out } = makeRuntime({ spawnClient })
  const code = await runGuest(runtime, `
    const { spawn } = require('child_process')
    const child = spawn('echo', ['hi'])
    let data = ''
    child.stdout.on('data', (c) => { data += c })
    child.on('close', (code) => console.log('close', code, JSON.stringify(data)))
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /close 3 "delegated\\n"/)
})

test('child_process: exec / execFileSync / spawnSync', async () => {
  const spawnClient = fakeSpawnClient({
    'echo shell': () => ({ stdout: 'shell-out\n', code: 0 }),
    mycmd: () => ({ stdout: 'file-out\n', code: 0 }),
    failcmd: () => ({ stdout: '', stderr: 'bad\n', code: 2 })
  })
  const { runtime, out } = makeRuntime({ spawnClient })
  const code = await runGuest(runtime, `
    const cp = require('child_process')
    console.log('sync', JSON.stringify(cp.execFileSync('mycmd').toString()))
    const r = cp.spawnSync('failcmd')
    console.log('spawnSync', r.status, JSON.stringify(r.stderr.toString()))
    cp.exec('echo shell', (err, stdout) => {
      console.log('exec', err, JSON.stringify(stdout))
    })
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /sync "file-out\\n"/)
  assert.match(out.join(''), /spawnSync 2 "bad\\n"/)
  assert.match(out.join(''), /exec null "shell-out\\n"/)
})

test('child_process: ENOENT は error イベント', async () => {
  const spawnClient = fakeSpawnClient({})
  const { runtime, out } = makeRuntime({ spawnClient })
  const code = await runGuest(runtime, `
    const { spawn } = require('child_process')
    const child = spawn('no-such-command-xyz')
    child.on('error', (e) => console.log('error', e.code))
    child.on('close', (code) => console.log('close', code))
  `)
  assert.equal(code, 0)
  assert.match(out.join(''), /error ENOENT/)
})
