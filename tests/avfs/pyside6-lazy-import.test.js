import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { pySide6ImportGatePy } from
  '../../src/avfs/display/pyside6-import-gate.js'

// ローダーは分離配布パッケージ側（public/pyside6/<版>/）にあるため
// 版ディレクトリを探索して読み込む
function loaderPath() {
  const base = new URL('../../public/pyside6/', import.meta.url)
  for (const entry of fs.readdirSync(base)) {
    const candidate = new URL(
      `${entry}/pyside6-loader.mjs`, base)
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error('pyside6-loader.mjs not found')
}

const sha256 = (bytes) =>
  createHash('sha256').update(bytes).digest('hex')

test('pyside6 loader: sha256HexSync が既知ベクトルと一致する', async () => {
  const loader = await import(pathToFileURL(loaderPath().pathname).href)
  assert.equal(
    loader.sha256HexSync(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(
    loader.sha256HexSync(new Uint8Array(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  // ブロック境界を跨ぐ長さでも crypto と一致する
  const big = new Uint8Array(200000)
  for (let i = 0; i < big.length; i++) big[i] = i % 251
  assert.equal(loader.sha256HexSync(big), sha256(big))
})

function fakePyodide() {
  const files = new Map()
  const snippets = []
  return {
    files,
    snippets,
    FS: {
      writeFile: (p, bytes) => files.set(p, bytes),
      unlink: (p) => files.delete(p)
    },
    runPython: (snippet) => {
      snippets.push(snippet)
      return JSON.stringify({
        sitePackages: '/lib/python3.14/site-packages',
        files: 16,
        unpackedBytes: 12345
      })
    }
  }
}

function manifestAndWheel() {
  const wheel = new TextEncoder().encode('fake-wheel-bytes')
  const manifest = {
    name: 'pyside6-pyodide-gpl',
    license: 'GPL-3.0-only',
    version: '6.12.1+test',
    runtime: { qt: '6.12.1', platformPlugin: 'avfs' },
    wheel: { url: 'pkg.whl', sha256: sha256(wheel) },
    correspondingSource: { url: 'source.tar.xz' }
  }
  const manifestBytes =
    new TextEncoder().encode(JSON.stringify(manifest))
  return { wheel, manifestBytes }
}

test('pyside6 loader: enablePySide6Sync が照合して展開し再取得しない',
  async () => {
    const loader = await import(pathToFileURL(loaderPath().pathname).href)
    const { wheel, manifestBytes } = manifestAndWheel()
    const fetched = []
    const fetchSyncImpl = (url) => {
      fetched.push(url)
      if (url.endsWith('manifest.json')) {
        return { status: 200, bytes: manifestBytes }
      }
      if (url.endsWith('pkg.whl')) return { status: 200, bytes: wheel }
      return { status: 404, bytes: new Uint8Array(0) }
    }
    const pyodide = fakePyodide()
    const options = {
      manifestUrl: 'https://example.test/pyside6/manifest.json',
      manifestSha256: sha256(manifestBytes),
      verifyImport: false,
      fetchSyncImpl
    }
    const result = loader.enablePySide6Sync(pyodide, options)
    assert.equal(result.qtVersion, '6.12.1')
    assert.equal(result.version, '6.12.1+test')
    assert.equal(result.files, 16)
    assert.deepEqual(fetched, [
      'https://example.test/pyside6/manifest.json',
      'https://example.test/pyside6/pkg.whl'
    ])
    // 展開スニペットが走り、一時 wheel は消えている
    assert.equal(pyodide.snippets.length, 1)
    assert.match(pyodide.snippets[0], /zipfile/)
    assert.equal(pyodide.files.size, 0)
    // 2回目は取得なしで同じ結果
    const again = loader.enablePySide6Sync(pyodide, options)
    assert.equal(again, result)
    assert.equal(fetched.length, 2)
    assert.equal(loader.isPySide6Enabled(pyodide), true)
  })

test('pyside6 loader: enablePySide6Sync は hash 不一致で止まる',
  async () => {
    const loader = await import(pathToFileURL(loaderPath().pathname).href)
    const { wheel, manifestBytes } = manifestAndWheel()
    const pyodide = fakePyodide()
    assert.throws(
      () => loader.enablePySide6Sync(pyodide, {
        manifestUrl: 'https://example.test/pyside6/manifest.json',
        manifestSha256: '0'.repeat(64),
        verifyImport: false,
        fetchSyncImpl: (url) => url.endsWith('manifest.json')
          ? { status: 200, bytes: manifestBytes }
          : { status: 200, bytes: wheel }
      }),
      /SHA-256 mismatch/)
    assert.equal(pyodide.snippets.length, 0)
  })

// finder（Python コード）を実 CPython で実行して、import 形態ごとに
// 有効化コールバックが呼ばれることを確認する。CPython には
// pyodide.ffi が無いため同期経路（enable(False)）になる。
function runGateScenario(mode, scenarioPy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyside6-gate-'))
  try {
    const harness = `
import builtins, os, sys
sys.path.insert(0, ${JSON.stringify(dir)})
_calls = []
def _enable(use_async):
    _calls.append(use_async)
    pkg = os.path.join(${JSON.stringify(dir)}, 'PySide6')
    if not os.path.isdir(pkg):
        os.makedirs(pkg)
        with open(os.path.join(pkg, '__init__.py'), 'w') as f:
            f.write('VALUE = 42\\n')
        with open(os.path.join(pkg, 'QtWidgets.py'), 'w') as f:
            f.write('NAME = "QtWidgets"\\n')
    return True
builtins.__avfs_pyside6_enable__ = _enable
${pySide6ImportGatePy(mode, 'DISABLED_MESSAGE')}
${scenarioPy}
print('CALLS', _calls)
`
    const file = path.join(dir, 'harness.py')
    fs.writeFileSync(file, harness)
    const result = spawnSync('python3', [file], { encoding: 'utf8' })
    if (result.status !== 0) {
      throw new Error(
        `gate harness failed: ${result.stdout}\n${result.stderr}`)
    }
    return result.stdout + result.stderr
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function python3Available(t) {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    t.skip('python3 not available')
    return false
  }
}

test('pyside6 gate: import / from import / importlib で有効化される',
  (t) => {
    if (!python3Available(t)) return
    const scenarios = [
      'import PySide6\nassert PySide6.VALUE == 42',
      'from PySide6 import QtWidgets\n' +
        'assert QtWidgets.NAME == "QtWidgets"',
      'import importlib\n' +
        'm = importlib.import_module("PySide6.QtWidgets")\n' +
        'assert m.NAME == "QtWidgets"',
      'import importlib\n' +
        'm = importlib.import_module("PySide6")\nassert m.VALUE == 42'
    ]
    for (const scenario of scenarios) {
      const out = runGateScenario('native', scenario)
      assert.match(out, /CALLS \[False/, scenario)
    }
  })

test('pyside6 gate: disabled は案内を出して ImportError で止まる',
  (t) => {
    if (!python3Available(t)) return
    const out = runGateScenario('disabled', `
try:
    import PySide6
    raise AssertionError('import should fail')
except ImportError as e:
    assert 'DISABLED_MESSAGE' in str(e)
`)
    assert.match(out, /DISABLED_MESSAGE/)
    assert.match(out, /CALLS \[\]/)
  })

test('pyside6 gate: 有効化失敗は ImportError になる', (t) => {
  if (!python3Available(t)) return
  const out = runGateScenario('native', `
builtins.__avfs_pyside6_enable__ = (
    lambda use_async: (_ for _ in ()).throw(RuntimeError('boom')))
try:
    import PySide6
    raise AssertionError('import should fail')
except ImportError as e:
    assert 'boom' in str(e), str(e)
`)
  assert.match(out, /CALLS/)
})
