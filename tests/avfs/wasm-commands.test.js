// wasm32（純 WASI）パッケージ経路の単体テスト。
// Architecture 許可・信頼確認文言判定（wasm-commands.js）、
// wasi マニフェストの既定値、実例 wcount-wasm .deb の中身と
// 既存 wasi runtime（createWasiImports）での実行を検証する。
// ブラウザ実検証（dpkg -i → 名前実行 → パイプ）は QA 側。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import {
  isSupportedDebArchitecture,
  isWasmDebArchitecture,
  parseWasmCommandManifest,
  resolveWasmCommand,
  wasmTrustNoteKinds
} from '../../src/avfs/wasm-commands.js'
import {
  createWasiImports,
  WasiExit
} from '../../src/avfs/runtimes/wasi.js'

test('arch: wasm32 / wasm-em を許可し、他は拒否する', () => {
  for (const arch of ['amd64', 'all', 'wasm-em', 'wasm32']) {
    assert.equal(isSupportedDebArchitecture(arch), true, arch)
  }
  for (const arch of ['arm64', 'i386', 'wasm64', '', 'WASM32']) {
    assert.equal(isSupportedDebArchitecture(arch), false, arch)
  }
  assert.equal(isWasmDebArchitecture('wasm32'), true)
  assert.equal(isWasmDebArchitecture('wasm-em'), true)
  assert.equal(isWasmDebArchitecture('amd64'), false)
  assert.equal(isWasmDebArchitecture('all'), false)
})

test('trust: 注意文は Architecture と kind で出し分ける', () => {
  const wasi = [{ name: 'wcount', kind: 'wasi' }]
  const em = [{ name: 'uplatex', kind: 'emscripten' }]
  // wasm32 は宣言が無くても wasi 文言（任意 JS ではないがフル権限）
  assert.deepEqual(wasmTrustNoteKinds('wasm32', wasi), ['wasi'])
  assert.deepEqual(wasmTrustNoteKinds('wasm32', []), ['wasi'])
  assert.deepEqual(wasmTrustNoteKinds('wasm-em', em), ['emscripten'])
  assert.deepEqual(wasmTrustNoteKinds('wasm-em', []), ['emscripten'])
  // amd64 / all でもマニフェスト宣言があれば kind の文言
  assert.deepEqual(wasmTrustNoteKinds('amd64', wasi), ['wasi'])
  assert.deepEqual(wasmTrustNoteKinds('all', em), ['emscripten'])
  // 混在は両方（emscripten → wasi の順）
  assert.deepEqual(
    wasmTrustNoteKinds('wasm32', [...wasi, ...em]),
    ['emscripten', 'wasi'])
  // 判定不能（壊れたマニフェスト等）は generic
  assert.deepEqual(wasmTrustNoteKinds('amd64', []), ['generic'])
  assert.deepEqual(wasmTrustNoteKinds('amd64', undefined), ['generic'])
})

test('manifest: wasi の entry 既定値と明示 .wasm', () => {
  const manifest = parseWasmCommandManifest({
    commands: [
      { name: 'hello', kind: 'wasi' },
      {
        name: 'wcount', kind: 'wasi',
        entry: '/usr/bin/wcount.wasm',
        env: { WCOUNT_LABEL: 'wasm32-example' }
      }
    ]
  }, 'pkg')
  const [hello, wcount] = manifest.commands
  // entry 省略時は /usr/bin/<name>（拡張子なし単体 wasm）
  assert.equal(hello.entry, '/usr/bin/hello')
  assert.equal(hello.argv0, '/usr/bin/hello')
  assert.equal(hello.wasm, null)
  // 明示 entry はそのまま、argv0 既定は拡張子なし
  assert.equal(wcount.entry, '/usr/bin/wcount.wasm')
  assert.equal(wcount.argv0, '/usr/bin/wcount')
  assert.deepEqual(wcount.env, { WCOUNT_LABEL: 'wasm32-example' })
  // 名前解決は組込み優先（マニフェストで上書き不可）
  assert.equal(
    resolveWasmCommand([manifest], 'wcount', new Set()).entry,
    '/usr/bin/wcount.wasm')
  assert.equal(
    resolveWasmCommand([manifest], 'wcount', new Set(['wcount'])),
    null)
})

// --- 実例 .deb（deb-wasm-em/examples/wcount-wasm） ---

const EXAMPLE_DEB = new URL(
  '../../deb-wasm-em/examples/wcount-wasm/wcount-wasm_1.0_wasm32.deb',
  import.meta.url)

function parseAr(data) {
  assert.equal(new TextDecoder().decode(data.slice(0, 8)), '!<arch>\n')
  const members = new Map()
  let offset = 8
  while (offset + 60 <= data.length) {
    const header = new TextDecoder().decode(data.slice(offset, offset + 60))
    const name = header.slice(0, 16).trim().replace(/\/$/, '')
    const size = parseInt(header.slice(48, 58).trim(), 10)
    members.set(name, data.slice(offset + 60, offset + 60 + size))
    offset += 60 + size + (size % 2)
  }
  return members
}

function parseTarGz(data) {
  const tar = gunzipSync(data)
  const files = new Map()
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.slice(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const name = new TextDecoder()
      .decode(header.slice(0, 100)).replace(/\0.*$/, '')
    const size = parseInt(
      new TextDecoder().decode(header.slice(124, 136)).trim(), 8)
    if (header[156] === 0x30 || header[156] === 0) { // '0' or NUL
      files.set(name, tar.slice(offset + 512, offset + 512 + size))
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

function loadExample() {
  const members = parseAr(readFileSync(EXAMPLE_DEB))
  const control = parseTarGz(members.get('control.tar.gz'))
  const data = parseTarGz(members.get('data.tar.gz'))
  return { members, control, data }
}

test('example: wcount-wasm .deb は wasm32 + wasi マニフェスト', () => {
  const { control, data } = loadExample()
  const controlText = new TextDecoder().decode(control.get('control'))
  assert.match(controlText, /^Package: wcount-wasm$/m)
  assert.match(controlText, /^Architecture: wasm32$/m)
  const manifestText = new TextDecoder().decode(
    data.get('usr/share/code-static/packages/wcount-wasm.json'))
  const manifest = parseWasmCommandManifest(manifestText, 'wcount-wasm')
  assert.equal(manifest.commands.length, 1)
  const [command] = manifest.commands
  assert.equal(command.name, 'wcount')
  assert.equal(command.kind, 'wasi')
  assert.equal(command.entry, '/usr/bin/wcount.wasm')
  assert.equal(command.argv0, '/usr/bin/wcount')
  const wasm = data.get('usr/bin/wcount.wasm')
  assert.deepEqual([...wasm.slice(0, 4)], [0x00, 0x61, 0x73, 0x6d])
  // import は wasi_snapshot_preview1 のみ（任意 JS ではない）
  const imports = WebAssembly.Module.imports(
    new WebAssembly.Module(wasm))
  assert.ok(imports.length > 0)
  assert.ok(imports.every((i) => i.module === 'wasi_snapshot_preview1'))
  const exports = WebAssembly.Module.exports(
    new WebAssembly.Module(wasm))
  assert.ok(exports.some((e) => e.name === '_start' && e.kind === 'function'))
  assert.ok(exports.some((e) => e.name === 'memory' && e.kind === 'memory'))
})

// --- 既存 wasi runtime で実例を実行 ---

function makeMockFsSync(files) {
  const handles = new Map()
  let nextHandle = 1
  const fail = (code) => {
    const error = new Error(code)
    error.code = code
    throw error
  }
  const statOf = (path) => {
    if (files.has(path)) {
      return {
        ino: 1, kind: 'file', size: files.get(path).length,
        mode: 0o644, mtimeMs: 0, nlink: 1
      }
    }
    // 親として現れるパスはディレクトリ扱い
    for (const name of files.keys()) {
      if (name.startsWith(`${path}/`)) {
        return {
          ino: 2, kind: 'directory', size: 0,
          mode: 0o755, mtimeMs: 0, nlink: 2
        }
      }
    }
    fail('ENOENT')
  }
  return {
    stat: statOf,
    lstat: statOf,
    open(path) {
      if (!files.has(path)) fail('ENOENT')
      const handle = nextHandle++
      handles.set(handle, { path, offset: 0 })
      return handle
    },
    read(handle, length) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const data = files.get(entry.path)
      const chunk = data.slice(entry.offset, entry.offset + length)
      entry.offset += chunk.length
      return chunk
    },
    seek(handle, offset, whence) {
      const entry = handles.get(handle) ?? fail('EBADF')
      const base = whence === 0 ? 0
        : whence === 1 ? entry.offset
        : files.get(entry.path).length
      entry.offset = base + offset
      return entry.offset
    },
    close(handle) {
      if (!handles.delete(handle)) fail('EBADF')
    }
  }
}

async function runExample({ args, env = {}, stdin = '', cwd = '/work' }) {
  const { data } = loadExample()
  const wasm = data.get('usr/bin/wcount.wasm')
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const files = new Map([
    ['/work/a.txt', encoder.encode('hello world\nsecond line\n')],
    ['/work/sub/b.txt', encoder.encode('one two three')],
    ['/tmp/c.txt', encoder.encode('x\n')]
  ])
  let stdinBytes = encoder.encode(stdin)
  let stdout = ''
  let stderr = ''
  const { imports, setMemory } = createWasiImports({
    fsSync: makeMockFsSync(files),
    args,
    env: { PWD: cwd, WCOUNT_LABEL: 'wasm32-example', ...env },
    cwd,
    stdin: {
      read(length) {
        const chunk = stdinBytes.slice(0, length)
        stdinBytes = stdinBytes.slice(chunk.length)
        return chunk
      }
    },
    stdout: { write: (bytes) => { stdout += decoder.decode(bytes) } },
    stderr: { write: (bytes) => { stderr += decoder.decode(bytes) } }
  })
  const { instance } = await WebAssembly.instantiate(wasm, {
    wasi_snapshot_preview1: imports
  })
  setMemory(instance.exports.memory)
  let code = 0
  try {
    instance.exports._start()
  } catch (e) {
    if (e instanceof WasiExit) code = e.code
    else throw e
  }
  return { code, stdout, stderr }
}

test('example run: 相対/絶対パス・引数・合計・終了コード', async () => {
  const result = await runExample({
    args: ['/usr/bin/wcount', 'a.txt', 'sub/b.txt', '/tmp/c.txt']
  })
  assert.equal(result.code, 0)
  assert.equal(result.stdout,
    '2 4 24 a.txt\n0 3 13 sub/b.txt\n1 1 2 /tmp/c.txt\n3 8 39 total\n')
  assert.equal(result.stderr, '')
})

test('example run: stdin・オプション・env/argv0・エラー', async () => {
  const stdin = await runExample({
    args: ['/usr/bin/wcount', '-l', '-'], stdin: 'a b\nc\n'
  })
  assert.deepEqual(stdin, { code: 0, stdout: '2 -\n', stderr: '' })

  const version = await runExample({
    args: ['/usr/bin/wcount', '--version']
  })
  assert.equal(version.stdout, '/usr/bin/wcount 1.0 (wasm32-example)\n')
  assert.equal(version.code, 0)

  const missing = await runExample({
    args: ['/usr/bin/wcount', 'missing.txt']
  })
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /wcount: missing\.txt: cannot open/)

  const badOption = await runExample({
    args: ['/usr/bin/wcount', '-x']
  })
  assert.equal(badOption.code, 2)
  assert.match(badOption.stderr, /usage: wcount/)
})
