// Python subprocess（avfs）の単体テスト。
// - SUBPROCESS_PY を CPython + フェイクホストで実行し API 面を検証
// - makeSubprocessHost の JSON プロトコル（drain / timeout / kill）
// - ProcessManager 委譲: 組み込みコマンド名（python / node / java）、
//   PATH 上の .py（sys.argv 実パス化）、commandRunner
//   （シェル組み込み・shellCommand）、stderr=STDOUT 合流、
//   wait timeout + kill、inherit 出力。ゲスト側は worker_threads で
//   SpawnClient + makeSubprocessHost を実際に回す。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { ProcessManager } from '../../src/avfs/process/manager.js'
import { StdinReader } from '../../src/avfs/vfs/protocol.js'
import {
  SUBPROCESS_PY, makeSubprocessHost
} from '../../src/avfs/workers/python-subprocess.js'

test('SUBPROCESS_PY: CPython + フェイクホストで API 面が動く', () => {
  const dir = fs.mkdtempSync(
    path.join(process.cwd(), '.scratch', 'subprocess-test-'))
  try {
    fs.writeFileSync(path.join(dir, 'shim.py'), SUBPROCESS_PY)
    fs.writeFileSync(path.join(dir, 'main.py'), `
import base64, json, os, sys

class Host:
    def __init__(self):
        self.specs = []
        self.stdin_data = b''
        self.killed = []
        self.seq = 0
    def start(self, payload):
        spec = json.loads(payload)
        self.specs.append(spec)
        self.killed = []
        self.seq += 1
        if spec['command'] == 'missing-cmd':
            return json.dumps({'seq': self.seq, 'pid': None,
                               'error': 'no such file',
                               'errorCode': 'ENOENT'})
        return json.dumps({'seq': self.seq, 'pid': 4242, 'error': None})
    def stdin(self, seq, data):
        if data:
            self.stdin_data += base64.b64decode(data)
    def kill(self, seq, signal):
        self.killed.append(signal)
    def _result(self, spec):
        code = 3 if 'fail' in spec['args'] else 0
        signal = 9 if self.killed else None
        if signal:
            code = 137
        out = b'out:' + self.stdin_data
        return json.dumps({
            'done': True, 'code': code, 'signal': signal,
            'stdout': base64.b64encode(out).decode(),
            'stderr': base64.b64encode(b'err').decode(),
            'truncated': False})
    def wait(self, seq, timeout_ms):
        spec = self.specs[-1]
        if spec['command'] == 'sleep' and not self.killed:
            return json.dumps({'done': False})
        return self._result(spec)
    def poll(self, seq):
        return self.wait(seq, 0)

host = Host()
__avfs_subprocess_host = host
exec(compile(open('shim.py').read(), 'shim.py', 'exec'), globals())
import subprocess

# run + capture_output + text + input + cwd/env
r = subprocess.run(['python', '-c', 'x'], input='hello',
                   capture_output=True, text=True,
                   cwd='/home/user/workspace', env={'A': '1'})
assert r.returncode == 0, r
assert r.stdout == 'out:hello', r.stdout
assert r.stderr == 'err'
spec = host.specs[-1]
assert spec['command'] == 'python' and spec['args'] == ['-c', 'x']
assert spec['cwd'] == '/home/user/workspace' and spec['env'] == {'A': '1'}
assert spec['stdout'] == {'mode': 'pipe'}

# 終了コード + check
r = subprocess.run(['python', 'fail'], capture_output=True)
assert r.returncode == 3 and r.stdout == b'out:hello'
try:
    subprocess.run(['python', 'fail'], check=True, capture_output=True)
    raise AssertionError('check should raise')
except subprocess.CalledProcessError as e:
    assert e.returncode == 3

# コマンド不在は Popen コンストラクタで FileNotFoundError
try:
    subprocess.Popen(['missing-cmd'])
    raise AssertionError('should raise')
except FileNotFoundError:
    pass

# sys.executable 読み替え
subprocess.run([sys.executable, '-c', 'x'], capture_output=True)
assert host.specs[-1]['command'] == 'python'

# shell=True / getoutput / stderr=STDOUT / DEVNULL / file
assert subprocess.getoutput('echo hi') == 'out:hello'
assert host.specs[-1]['shellCommand'] == 'echo hi'
subprocess.run(['python'], stdout=subprocess.PIPE,
               stderr=subprocess.STDOUT)
assert host.specs[-1]['stderr'] == {'mode': 'stdout'}
subprocess.run(['python'], stdout=subprocess.DEVNULL)
assert host.specs[-1]['stdout'] == {'mode': 'null'}
with open('out.txt', 'w') as f:
    subprocess.run(['python'], stdout=f)
assert host.specs[-1]['stdout']['mode'] == 'file'
assert host.specs[-1]['stdout']['path'].endswith('out.txt')

# timeout: run が kill して TimeoutExpired
try:
    subprocess.run(['sleep'], timeout=0.1, capture_output=True)
    raise AssertionError('should time out')
except subprocess.TimeoutExpired:
    assert host.killed == ['SIGKILL']

# Popen: stdin write + communicate、poll/wait、text stdout
host.stdin_data = b''
p = subprocess.Popen(['python'], stdin=subprocess.PIPE,
                     stdout=subprocess.PIPE, text=True)
p.stdin.write('abc')
p.stdin.close()
out, err = p.communicate()
assert out == 'out:abc' and err is None
assert p.returncode == 0 and p.poll() == 0 and p.wait() == 0
assert p.stdout.read() == 'out:abc'

# check_output / os.system / list2cmdline
assert subprocess.check_output(['python']) == b'out:abc'
assert os.system('echo hi') == 0
assert subprocess.list2cmdline(['a b', 'c']) == '"a b" c'
print('PY_SHIM_OK')
`)
    const out = execFileSync('python3', ['main.py'], {
      cwd: dir, encoding: 'utf8', timeout: 30_000
    })
    assert.match(out, /PY_SHIM_OK/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('makeSubprocessHost: drain しながら wait し、kill を写像する', () => {
  const chunks = [new TextEncoder().encode('hello '),
    new TextEncoder().encode('world')]
  let waitCalls = 0
  const kills = []
  const stdinWrites = []
  const spawnClient = {
    spawn(spec) {
      assert.equal(spec.path, 'python')
      assert.deepEqual(spec.argv, ['python', '-c', 'x'])
      return {
        pid: 77,
        stdin: {
          write: (d) => stdinWrites.push(new TextDecoder().decode(d)),
          close: () => stdinWrites.push('<eof>')
        },
        stdout: {
          readAvailable: () => chunks.shift() ?? new Uint8Array(0),
          read: () => new Uint8Array(0),
          close() {},
          eof: true
        },
        stderr: null
      }
    },
    wait(pid, { timeoutMs }) {
      assert.equal(pid, 77)
      assert.ok(timeoutMs > 0 && timeoutMs <= 50)
      waitCalls++
      return waitCalls < 3 ? null : { pid, code: 5, signal: null }
    },
    kill(pid, signal) { kills.push([pid, signal]) }
  }
  const host = makeSubprocessHost({ spawnClient })
  const started = JSON.parse(host.start(JSON.stringify({
    command: 'python', args: ['-c', 'x'], cwd: '/', env: {},
    stdin: { mode: 'pipe' }, stdout: { mode: 'pipe' },
    stderr: { mode: 'inherit' }
  })))
  assert.equal(started.pid, 77)
  host.stdin(started.seq, Buffer.from('input').toString('base64'))
  host.stdin(started.seq, null)
  assert.deepEqual(stdinWrites, ['input', '<eof>'])
  host.kill(started.seq, 'SIGTERM')
  assert.deepEqual(kills, [[77, 15]])
  const result = JSON.parse(host.wait(started.seq, -1))
  assert.equal(result.done, true)
  assert.equal(result.code, 5)
  assert.equal(
    Buffer.from(result.stdout, 'base64').toString(), 'hello world')
  // 完了後はキャッシュを返す
  assert.equal(JSON.parse(host.poll(started.seq)).code, 5)
})

test('makeSubprocessHost: spawn チャネル無しは ENOSYS', () => {
  const host = makeSubprocessHost({ spawnClient: null })
  const started = JSON.parse(host.start(JSON.stringify({
    command: 'python', args: [], cwd: '/', env: {}
  })))
  assert.equal(started.errorCode, 'ENOSYS')
})

// --- ProcessManager 委譲（worker_threads ゲスト） ---

class FakeRuntimeWorker {
  constructor(runtime, record) {
    this.runtime = runtime
    this.record = record
    this.listeners = new Map()
    this.terminated = false
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((f) => f !== fn))
  }
  emit(data) {
    for (const fn of this.listeners.get('message') ?? []) fn({ data })
  }
  postMessage(msg) {
    if (msg.type !== 'init') return
    this.record.push({ runtime: this.runtime, msg })
    void this.run(msg)
  }
  async run(msg) {
    const env = msg.env ?? {}
    let stdinText = ''
    if (msg.stdinSab != null) {
      const reader = new StdinReader(msg.stdinSab)
      const deadline = Date.now() + 3000
      while (!reader.eof && Date.now() < deadline && !this.terminated) {
        const data = reader.readAvailable(4096)
        if (data.length > 0) stdinText += new TextDecoder().decode(data)
        else await new Promise((r) => setTimeout(r, 5))
      }
      const rest = reader.readAvailable(4096)
      if (rest.length > 0) stdinText += new TextDecoder().decode(rest)
    }
    const delay = Number(env.FAKE_DELAY_MS ?? 0)
    if (delay > 0) {
      await new Promise((r) => setTimeout(r, delay))
    }
    if (this.terminated) return
    const stdout = env.FAKE_STDOUT ??
      `runtime=${this.runtime} argv=${JSON.stringify(msg.argv)} ` +
      `filename=${msg.filename ?? ''} stdin=${stdinText}`
    this.emit({
      type: 'stdout', data: new TextEncoder().encode(stdout)
    })
    if (env.FAKE_STDERR != null) {
      this.emit({
        type: 'stderr', data: new TextEncoder().encode(env.FAKE_STDERR)
      })
    }
    this.emit({
      type: 'exit',
      code: Number(env.FAKE_EXIT ?? 0),
      heapBytes: 0,
      reusable: false
    })
  }
  terminate() { this.terminated = true }
}

test('ProcessManager 委譲: 組み込み名・runner・合流・timeout', async () => {
  const spawned = []
  const runnerCalls = []
  const files = new Map([
    ['/usr/bin/tool.py', new TextEncoder().encode('print(1)')]
  ])
  const inheritOut = []
  const manager = new ProcessManager({
    daemonPort: { postMessage() {} },
    workerUrls: {
      python: 'python', node: 'node', elf: 'elf', wasi: 'wasi',
      clang: 'clang', java: 'java'
    },
    workerFactory: (url) => new FakeRuntimeWorker(String(url), spawned),
    warmPool: {},
    fsAsync: {
      readFile: async (p) => {
        const data = files.get(p)
        if (data == null) {
          const e = new Error(`ENOENT: ${p}`)
          e.code = 'ENOENT'
          throw e
        }
        return data
      }
    },
    runtimeOptions: {
      python: () => ({ pyodideUrl: 'https://example.invalid/pyodide.mjs' }),
      java: async () => null // 無効化 → runner へ
    },
    commandRunner: async (spec) => {
      runnerCalls.push(spec.command)
      if (spec.shellCommand != null) {
        spec.onStdoutBytes(
          new TextEncoder().encode(`shell:${spec.shellCommand}\n`))
      } else if (spec.command === 'sh' || spec.command === 'bash') {
        spec.onStdoutBytes(
          new TextEncoder().encode(
            `${spec.command}:${spec.args.join(' ')}\n`))
      } else if (spec.command === 'echo') {
        spec.onStdoutBytes(
          new TextEncoder().encode(`echo:${spec.args.join(' ')}\n`))
      } else if (spec.command === 'java') {
        spec.onStderrBytes(new TextEncoder().encode('java disabled\n'))
        return {
          exit: Promise.resolve({ code: 1 }),
          kill() {}, writeStdin() {}, closeStdin() {}
        }
      } else {
        return null
      }
      let resolveExit
      const exit = new Promise((r) => { resolveExit = r })
      return {
        exit,
        kill: () => resolveExit({ code: 137 }),
        writeStdin() {},
        closeStdin: () => resolveExit({ code: 0 })
      }
    }
  })
  const parentSpec = {
    cwd: '/home/user/workspace',
    env: { PATH: '/usr/bin:/bin' },
    onStdoutBytes: (d) => inheritOut.push(new TextDecoder().decode(d)),
    onStderrBytes: () => {}
  }
  const delegated = manager.serveDelegatedSpawn(parentSpec)
  const guestCode = `
    import { parentPort, workerData } from 'node:worker_threads'
    import { SpawnClient } from ${JSON.stringify(
      new URL('../../src/avfs/process/spawn.js', import.meta.url).href)}
    import { makeSubprocessHost } from ${JSON.stringify(
      new URL('../../src/avfs/workers/python-subprocess.js',
        import.meta.url).href)}
    const spawnClient = new SpawnClient({
      sab: workerData.spawnSab, pipes: workerData.spawnPipes,
      cwd: '/home/user/workspace', env: {}
    })
    const host = makeSubprocessHost({ spawnClient })
    const run = (spec, input = null) => {
      const started = JSON.parse(host.start(JSON.stringify(spec)))
      if (started.error) return started
      if (input != null) {
        host.stdin(started.seq,
          Buffer.from(input).toString('base64'))
        host.stdin(started.seq, null)
      }
      const result = JSON.parse(host.wait(started.seq, 10000))
      return {
        pid: started.pid,
        code: result.code,
        signal: result.signal,
        stdout: Buffer.from(result.stdout, 'base64').toString(),
        stderr: Buffer.from(result.stderr, 'base64').toString()
      }
    }
    const base = {
      cwd: '/home/user/workspace', env: { PATH: '/usr/bin:/bin' },
      stdin: { mode: 'inherit' }, stdout: { mode: 'pipe' },
      stderr: { mode: 'pipe' }
    }
    const out = {}
    out.python = run({ ...base, command: 'python',
      args: ['-c', 'print(1)'],
      env: { PATH: '/usr/bin', FAKE_EXIT: '3' } })
    out.node = run({ ...base, command: 'node',
      args: ['-e', 'console.log(1)', 'a'],
      stdin: { mode: 'pipe' } }, 'hello-stdin')
    out.missing = run({ ...base, command: 'no-such-cmd-xyz', args: [] })
    out.echo = run({ ...base, command: 'echo', args: ['hi'] })
    // make のレシピ実行形: /bin/sh -c はシェル組み込みへ寄せる
    out.binsh = run({ ...base, command: '/bin/sh',
      args: ['-c', 'echo hi'] })
    out.binbash = run({ ...base, command: '/usr/bin/bash',
      args: ['-c', 'echo hi'] })
    // make の既定 CC=cc / CXX=g++ は clang へ写像する
    out.cc = run({ ...base, command: 'cc', args: ['-c', 'main.c'] })
    out.gxx = run({ ...base, command: 'g++', args: ['-c', 'main.cpp'] })
    // execvp の PATH 候補形（/usr/bin/cc 等）も basename で解決する
    out.usrbincc = run({ ...base, command: '/usr/bin/cc',
      args: ['-c', 'main.c'] })
    out.usrbinecho = run({ ...base, command: '/usr/bin/echo',
      args: ['hi'] })
    out.shell = run({ ...base, command: 'sh', args: [],
      shellCommand: 'echo shell' })
    out.merge = run({ ...base, command: 'python', args: ['-c', 'x'],
      env: { FAKE_STDOUT: 'out', FAKE_STDERR: 'err' },
      stderr: { mode: 'stdout' } })
    out.pyfile = run({ ...base, command: 'tool.py', args: ['x'] })
    out.java = run({ ...base, command: 'java', args: ['-version'] })
    out.inherit = run({ ...base, command: 'python',
      args: ['-c', 'x'], stdout: { mode: 'inherit' },
      env: { FAKE_STDOUT: 'inherited' } })
    // wait timeout + kill
    const started = JSON.parse(host.start(JSON.stringify({
      ...base, command: 'python', args: ['-c', 'sleep'],
      env: { FAKE_DELAY_MS: '5000' }
    })))
    out.timeout = JSON.parse(host.wait(started.seq, 100))
    host.kill(started.seq, 'SIGKILL')
    const killed = JSON.parse(host.wait(started.seq, 10000))
    out.killed = { code: killed.code, signal: killed.signal }
    parentPort.postMessage(out)
  `
  const worker = new Worker(guestCode, {
    eval: true,
    type: 'module',
    workerData: {
      spawnSab: delegated.spawnSab,
      spawnPipes: delegated.spawnPipes
    }
  })
  try {
    const out = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('guest timeout')), 30_000)
      worker.once('message', (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      worker.once('error', (e) => {
        clearTimeout(timer)
        reject(e)
      })
    })
    assert.equal(out.python.code, 3)
    assert.match(out.python.stdout, /runtime=python/)
    assert.match(out.python.stdout, /argv=\["-c","print\(1\)"\]/)
    assert.match(out.node.stdout, /runtime=node/)
    assert.match(out.node.stdout, /argv=\["a"\]/)
    assert.match(out.node.stdout, /stdin=hello-stdin/)
    assert.equal(out.missing.errorCode, 'ENOENT')
    assert.equal(out.echo.stdout, 'echo:hi\n')
    assert.equal(out.binsh.stdout, 'sh:-c echo hi\n')
    assert.equal(out.binbash.stdout, 'bash:-c echo hi\n')
    assert.match(out.cc.stdout, /runtime=clang/)
    assert.match(out.cc.stdout, /argv=\["clang","-c","main\.c"\]/)
    assert.match(out.gxx.stdout, /argv=\["clang\+\+","-c","main\.cpp"\]/)
    assert.match(out.usrbincc.stdout, /argv=\["clang","-c","main\.c"\]/)
    assert.equal(out.usrbinecho.stdout, 'echo:hi\n')
    assert.equal(out.shell.stdout, 'shell:echo shell\n')
    assert.equal(out.merge.stdout, 'outerr')
    assert.equal(out.merge.stderr, '')
    assert.match(out.pyfile.stdout, /argv=\["\/usr\/bin\/tool\.py","x"\]/)
    assert.equal(out.java.code, 1)
    assert.equal(out.java.stderr, 'java disabled\n')
    assert.deepEqual(inheritOut, ['inherited'])
    assert.equal(out.timeout.done, false)
    assert.equal(out.killed.signal, 9)
    // python 子へ runtimeOptions が渡る
    const pythonSpawn = spawned.find((s) => s.runtime === 'python')
    assert.equal(
      pythonSpawn.msg.options.pyodideUrl,
      'https://example.invalid/pyodide.mjs')
    assert.ok(runnerCalls.includes('echo'))
  } finally {
    delegated.dispose()
    await worker.terminate()
  }
})
