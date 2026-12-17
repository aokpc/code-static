import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import { createSyncChannel } from '../../src/avfs/vfs/protocol.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import {
  Buffer as VfsBuffer, createModuleSystem, createNodeFs, createNodeRuntime,
  EventEmitter, unsupportedError
} from '../../src/avfs/runtimes/node.js'

// --- モジュール解決の単体テスト（同期フェイク FS） ---

function fakeFsSync(files, links = {}) {
  const dirs = new Set(['/'])
  for (const p of [...Object.keys(files), ...Object.keys(links)]) {
    let dir = p.slice(0, p.lastIndexOf('/'))
    while (dir) { dirs.add(dir); dir = dir.slice(0, dir.lastIndexOf('/')) }
  }
  const fail = (code, p) => {
    const e = new Error(`${code}: ${p}`); e.code = code; throw e
  }
  // VFS core と同じく、末尾 symlink は followFinal の時だけ辿る。
  function resolveFake(p, followFinal) {
    const resolved = [] // {name, kind}
    let queue = String(p).split('/')
    let linkCount = 0
    while (queue.length > 0) {
      const part = queue.shift()
      if (part === '' || part === '.') continue
      if (part === '..') { resolved.pop(); continue }
      if (resolved.length > 0 &&
          resolved[resolved.length - 1].kind !== 'directory') {
        fail('ENOTDIR', p)
      }
      const candidate = '/' + [...resolved.map((r) => r.name), part].join('/')
      const isFinal = queue.every((q) => q === '' || q === '.')
      if (candidate in links && (followFinal || !isFinal)) {
        if (++linkCount > 40) fail('ELOOP', p)
        const target = links[candidate]
        if (target.startsWith('/')) resolved.length = 0
        queue = [...target.split('/'), ...queue]
        continue
      }
      if (candidate in links) {
        resolved.push({ name: part, kind: 'symlink', path: candidate })
      } else if (candidate in files) {
        resolved.push({ name: part, kind: 'file', path: candidate })
      } else if (dirs.has(candidate)) {
        resolved.push({ name: part, kind: 'directory', path: candidate })
      } else {
        fail('ENOENT', p)
      }
    }
    const last = resolved[resolved.length - 1]
    return last ?? { name: '', kind: 'directory', path: '/' }
  }
  const statOf = (r) => ({
    kind: r.kind,
    size: r.kind === 'file' ? files[r.path].length
      : r.kind === 'symlink' ? links[r.path].length : 0
  })
  return {
    stat(p) { return statOf(resolveFake(p, true)) },
    lstat(p) { return statOf(resolveFake(p, false)) },
    readlink(p) {
      const r = resolveFake(p, false)
      if (r.kind !== 'symlink') fail('EINVAL', p)
      return links[r.path]
    },
    exists(p) {
      try { resolveFake(p, true); return true } catch { return false }
    },
    readFile(p) {
      const r = resolveFake(p, true)
      if (r.kind !== 'file') fail('EISDIR', p)
      return new TextEncoder().encode(files[r.path])
    }
  }
}

function makeRequire(files, builtins = {}, links = {}) {
  const system = createModuleSystem({
    fsSync: fakeFsSync(files, links), builtins, getCwd: () => '/app',
    globals: { console }
  })
  return system.makeRequire('/app')
}

test('require: 相対パス・拡張子省略・index.js・json・cache・循環参照', () => {
  const require = makeRequire({
    '/app/lib/util.js': 'exports.double = (n) => n * 2',
    '/app/lib/index.js': "module.exports = { name: 'lib' }",
    '/app/data.json': '{"value": 42}',
    '/app/a.js': "const b = require('./b.js'); exports.name = 'a'; exports.bName = b.name",
    '/app/b.js': "const a = require('./a.js'); exports.name = 'b'; exports.aNameAtLoad = a.name"
  })
  assert.equal(require('./lib/util').double(21), 42)
  assert.equal(require('./lib').name, 'lib')
  assert.equal(require('./data.json').value, 42)
  assert.equal(require('./data'), require('./data.json')) // cache 同一オブジェクト
  const a = require('./a.js')
  assert.equal(a.bName, 'b')
  // 循環参照: b が読んだ時点では a.name 未設定（Node と同じ意味論）
  assert.equal(require('./b.js').aNameAtLoad, undefined)
  assert.equal(require.resolve('./lib/util'), '/app/lib/util.js')
  assert.throws(() => require('./nope'),
    (e) => e.code === 'MODULE_NOT_FOUND')
})

test('require: node_modules 上方探索・package.json main/exports', () => {
  const require = makeRequire({
    '/app/node_modules/leftpad/package.json': '{"main": "lib/main.js"}',
    '/app/node_modules/leftpad/lib/main.js': "module.exports = () => 'padded'",
    '/app/node_modules/@scope/pkg/package.json':
      '{"exports": {".": {"require": "./cjs.js", "default": "./esm.js"}, "./sub": "./sub.js"}}',
    '/app/node_modules/@scope/pkg/cjs.js': "module.exports = 'cjs'",
    '/app/node_modules/@scope/pkg/esm.js': "module.exports = 'esm'",
    '/app/node_modules/@scope/pkg/sub.js': "module.exports = 'sub'",
    '/node_modules/rootpkg/index.js': "module.exports = 'root'"
  })
  assert.equal(require('leftpad')(), 'padded')
  assert.equal(require('@scope/pkg'), 'cjs')
  assert.equal(require('@scope/pkg/sub'), 'sub')
  assert.equal(require('rootpkg'), 'root')
  assert.throws(() => require('@scope/pkg/not-exported'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
})

test('require: .node と ESM は明示エラー、http は未対応、net/dgram は netClient 無しで明示エラー', () => {
  const require = makeRequire({
    '/app/native.node': 'binary',
    '/app/esm.mjs': 'export default 1',
    '/app/esmpkg/package.json': '{"type": "module", "main": "index.js"}',
    '/app/esmpkg/index.js': 'export default 1'
  })
  assert.throws(() => require('./native.node'),
    (e) => e.code === 'ERR_NOT_SUPPORTED')
  assert.throws(() => require('./esm.mjs'),
    (e) => e.code === 'ERR_REQUIRE_ESM')
  assert.throws(() => require('./esmpkg'),
    (e) => e.code === 'ERR_REQUIRE_ESM')
  assert.throws(() => require('http'),
    (e) => e.code === 'ERR_NOT_SUPPORTED' && /生 TCP/.test(e.message))
  // builtins に net / dgram が無い（= netClient 無し）環境では明示エラー。
  // netClient がある場合の実通信は tests/avfs/node-net.test.js で検証する。
  assert.throws(() => require('node:net'),
    (e) => e.code === 'ERR_NOT_SUPPORTED' && /netClient/.test(e.message))
  assert.throws(() => require('dgram'),
    (e) => e.code === 'ERR_NOT_SUPPORTED' && /netClient/.test(e.message))
  assert.equal(unsupportedError('dgram').code, 'ERR_NOT_SUPPORTED')
})

test('require: exports パターン・条件・null 封鎖・優先順位', () => {
  const require = makeRequire({
    '/app/node_modules/patpkg/package.json': JSON.stringify({ exports: {
      '.': './index.js',
      './features/*.js': './src/features/*.js',
      './features/*': './src/features/*.js',
      './features/internal/*': null,
      './blocked': null,
      './cond/*': {
        types: './types/*.d.ts', import: './esm/*.js',
        require: './cjs/*.js', default: './def/*.js'
      },
      './condnull': { require: null, default: './index.js' },
      './order': { default: './def.js', require: './req.js' },
      './nested': { node: { import: './esm.js' }, default: './def.js' },
      './arr': [null, 'invalid-target', './arr.js'],
      './arr-missing': ['./missing.js', './arr.js'],
      './deep/*.js': './src/deep/*.js'
    } }),
    '/app/node_modules/patpkg/index.js': "module.exports = 'index'",
    '/app/node_modules/patpkg/src/features/a.js': "module.exports = 'a'",
    '/app/node_modules/patpkg/src/features/internal/secret.js':
      "module.exports = 'secret'",
    '/app/node_modules/patpkg/cjs/x.js': "module.exports = 'cjs-x'",
    '/app/node_modules/patpkg/def.js': "module.exports = 'def'",
    '/app/node_modules/patpkg/req.js': "module.exports = 'req'",
    '/app/node_modules/patpkg/arr.js': "module.exports = 'arr'",
    '/app/node_modules/patpkg/src/deep/nested/b.js': "module.exports = 'b'",
    // 封鎖時に上位 node_modules へフォールバックしないことの確認用
    '/node_modules/patpkg/package.json': JSON.stringify({ exports: {
      '.': './index.js', './blocked': './blocked.js' } }),
    '/node_modules/patpkg/index.js': "module.exports = 'parent-index'",
    '/node_modules/patpkg/blocked.js': "module.exports = 'parent-blocked'",
    '/app/node_modules/emptypkg/package.json': JSON.stringify({ exports: {
      './f/*.js': './src/*.js' } }),
    '/app/node_modules/emptypkg/src/.js': "module.exports = 'empty'",
    '/app/node_modules/badpkg/package.json': JSON.stringify({ exports: {
      '.': '../outside.js' } }),
    '/app/node_modules/nmpkg/package.json': JSON.stringify({ exports: {
      '.': './node_modules/x.js' } }),
    '/app/node_modules/nmpkg/node_modules/x.js': "module.exports = 'x'"
  })
  assert.equal(require('patpkg'), 'index')
  // *.js パターン（キー長で優先）と * パターンの両方
  assert.equal(require('patpkg/features/a.js'), 'a')
  assert.equal(require('patpkg/features/a'), 'a')
  // capture にスラッシュを含む
  assert.equal(require('patpkg/deep/nested/b.js'), 'b')
  // より具体的な null パターンが緩いパターンに勝つ
  assert.throws(() => require('patpkg/features/internal/secret'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  // null 完全一致は上位 node_modules へフォールバックしない
  assert.throws(() => require('patpkg/blocked'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  assert.throws(() => require('patpkg/unknown'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  // 条件付きパターン: types / import は飛ばして require を選ぶ
  assert.equal(require('patpkg/cond/x'), 'cjs-x')
  // 一致条件の null は封鎖で確定（default へ進まない）
  assert.throws(() => require('patpkg/condnull'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  // 条件はキー挿入順（default が先なら default。Node と同じ）
  assert.equal(require('patpkg/order'), 'def')
  // 入れ子条件が全て不一致なら次の条件へ
  assert.equal(require('patpkg/nested'), 'def')
  // 配列は null / 無効要素を飛ばすが、不存在ファイルでは次へ進まない
  assert.equal(require('patpkg/arr'), 'arr')
  assert.throws(() => require('patpkg/arr-missing'),
    (e) => e.code === 'MODULE_NOT_FOUND')
  // 空 capture はパターン不一致
  assert.throws(() => require('emptypkg/f/.js'),
    (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
  // capture の .. は無効な specifier
  assert.throws(() => require('patpkg/features/../../secret'),
    (e) => e.code === 'ERR_INVALID_MODULE_SPECIFIER')
  // パッケージ外・node_modules セグメントへのターゲットは無効
  assert.throws(() => require('badpkg'),
    (e) => e.code === 'ERR_INVALID_PACKAGE_TARGET')
  assert.throws(() => require('nmpkg'),
    (e) => e.code === 'ERR_INVALID_PACKAGE_TARGET')
})

test('require: imports フィールドと self-reference', () => {
  const require = makeRequire({
    '/app/package.json': JSON.stringify({
      name: 'app',
      exports: { '.': './main.js', './sub': './sub.js' },
      imports: {
        '#local': './local.js',
        '#lib/*.js': './lib/*.js',
        '#cond': { require: './local.js', default: './other.js' },
        '#blocked': null,
        '#ext': 'extpkg',
        '#bad': '../outside.js',
        '#builtin': 'node:path',
        '#fs': 'fs'
      }
    }),
    '/app/main.js': "module.exports = 'main'",
    '/app/sub.js': "module.exports = 'sub'",
    '/app/local.js': "module.exports = 'local'",
    '/app/other.js': "module.exports = 'other'",
    '/app/lib/x.js': "module.exports = 'x'",
    '/app/src/inner.js':
      "module.exports = [require('#local'), require('app/sub')]",
    '/app/nested/package.json': JSON.stringify({ name: 'nested' }),
    '/app/nested/mod.js': "module.exports = require('#local')",
    '/app/node_modules/extpkg/package.json':
      JSON.stringify({ exports: { '.': './index.js' } }),
    '/app/node_modules/extpkg/index.js': "module.exports = 'ext'"
  })
  assert.equal(require('#local'), 'local')
  assert.equal(require('#lib/x.js'), 'x')
  assert.equal(require('#cond'), 'local')
  assert.equal(require('#ext'), 'ext')
  assert.throws(() => require('#blocked'),
    (e) => e.code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED')
  assert.throws(() => require('#unknown'),
    (e) => e.code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED')
  assert.throws(() => require('#bad'),
    (e) => e.code === 'ERR_INVALID_PACKAGE_TARGET')
  assert.throws(() => require('#builtin'),
    (e) => e.code === 'ERR_INVALID_PACKAGE_TARGET')
  assert.throws(() => require('#fs'),
    (e) => e.code === 'ERR_INVALID_URL_SCHEME')
  // self-reference（自パッケージ名 + exports）
  assert.equal(require('app/sub'), 'sub')
  assert.equal(require('app'), 'main')
  // サブディレクトリのモジュールからも最寄り package scope を使う
  assert.deepEqual(require('./src/inner.js'), ['local', 'sub'])
  // imports の無い入れ子 package.json が外側を遮る
  assert.throws(() => require('./nested/mod.js'),
    (e) => e.code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED')
})

test('fs.realpath: symlink 解決・相対リンク・ループ・不存在', async () => {
  const fsSync = fakeFsSync({
    '/app/real/file.txt': 'hi',
    '/app/real/sub/deep.txt': 'deep',
    '/app/sub/x.txt': 'sub-x',
    '/app/x.txt': 'root-x',
    '/app/sub/real/f.txt': 'f'
  }, {
    '/app/linkdir': 'real',
    '/app/abslink': '/app/real/sub',
    '/app/filelink': 'real/file.txt',
    '/app/chain1': 'chain2',
    '/app/chain2': 'real/file.txt',
    '/app/link2': 'sub/real',
    '/app/loop1': 'loop2',
    '/app/loop2': 'loop1',
    '/app/selfloop': 'selfloop',
    '/app/broken': 'nope'
  })
  const fsAsync = {
    lstat: async (p) => fsSync.lstat(p),
    readlink: async (p) => fsSync.readlink(p),
    stat: async (p) => fsSync.stat(p)
  }
  const fs = createNodeFs({ fsSync, fsAsync, getCwd: () => '/app' })
  assert.equal(fs.realpathSync('linkdir/file.txt'), '/app/real/file.txt')
  assert.equal(fs.realpathSync('/app/abslink/deep.txt'),
    '/app/real/sub/deep.txt')
  assert.equal(fs.realpathSync('/app/filelink'), '/app/real/file.txt')
  assert.equal(fs.realpathSync('/app/chain1'), '/app/real/file.txt')
  // .. は symlink 展開後の位置から戻る（link2 -> sub/real なので sub/x.txt）
  assert.equal(fs.realpathSync('/app/link2/../x.txt'), '/app/sub/x.txt')
  assert.equal(fs.realpathSync('.'), '/app')
  assert.equal(fs.realpathSync('/'), '/')
  assert.equal(fs.realpathSync('/app/real/file.txt/'), '/app/real/file.txt')
  const asBuffer = fs.realpathSync('/app/filelink', { encoding: 'buffer' })
  assert.ok(asBuffer instanceof VfsBuffer)
  assert.equal(asBuffer.toString(), '/app/real/file.txt')
  assert.equal(fs.realpathSync.native('/app/filelink'), '/app/real/file.txt')
  assert.throws(() => fs.realpathSync('/app/loop1'),
    (e) => e.code === 'ELOOP')
  assert.throws(() => fs.realpathSync('/app/selfloop'),
    (e) => e.code === 'ELOOP')
  assert.throws(() => fs.realpathSync('/app/broken'),
    (e) => e.code === 'ENOENT')
  assert.throws(() => fs.realpathSync('/app/missing'),
    (e) => e.code === 'ENOENT' && e.syscall === 'realpath')
  assert.throws(() => fs.realpathSync('/app/real/file.txt/name'),
    (e) => e.code === 'ENOTDIR')
  assert.equal(fs.lstatSync('/app/filelink').isSymbolicLink(), true)
  assert.equal(fs.statSync('/app/filelink').isFile(), true)

  assert.equal(await fs.promises.realpath('linkdir/sub/deep.txt'),
    '/app/real/sub/deep.txt')
  await assert.rejects(fs.promises.realpath('/app/loop1'),
    (e) => e.code === 'ELOOP')
  await assert.rejects(fs.promises.realpath('/app/missing'),
    (e) => e.code === 'ENOENT')
  const viaCallback = await new Promise((resolve, reject) => {
    fs.realpath('/app/chain1', (err, result) =>
      err ? reject(err) : resolve(result))
  })
  assert.equal(viaCallback, '/app/real/file.txt')
  const callbackError = await new Promise((resolve) => {
    fs.realpath('/app/missing', (err) => resolve(err))
  })
  assert.equal(callbackError.code, 'ENOENT')
})

test('fs.promises.realpath: 実 VFS の symlink', async () => {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  await vfs.mkdir(root, '/real')
  const handle = await vfs.open(root, '/real/f.txt',
    { write: true, create: true, truncate: true })
  await vfs.write(root, handle, new TextEncoder().encode('hi'))
  await vfs.close(root, handle)
  await vfs.symlink(root, 'real', '/link')
  await vfs.symlink(root, 'loop2', '/loop1')
  await vfs.symlink(root, 'loop1', '/loop2')
  const fs = createNodeFs({
    fsSync: {},
    fsAsync: {
      lstat: (p) => vfs.lstat(root, p),
      readlink: (p) => vfs.readlink(root, p)
    },
    getCwd: () => '/'
  })
  assert.equal(await fs.promises.realpath('/link/f.txt'), '/real/f.txt')
  assert.equal(await fs.promises.realpath('link'), '/real')
  await assert.rejects(fs.promises.realpath('/loop1'),
    (e) => e.code === 'ELOOP')
  await assert.rejects(fs.promises.realpath('/missing'),
    (e) => e.code === 'ENOENT')
})

test('require: symlink 経由と実パス経由でキャッシュ共有', () => {
  const require = makeRequire({
    '/app/real/mod.js':
      "const sibling = require('./sibling.js'); " +
      'module.exports = { sibling, file: __filename, dir: __dirname }',
    '/app/real/sibling.js': "module.exports = 'sibling'",
    '/pkgs/realpkg/package.json': JSON.stringify({ main: 'index.js' }),
    '/pkgs/realpkg/index.js':
      "module.exports = { name: 'realpkg', file: __filename }"
  }, {}, {
    '/app/linkmod.js': 'real/mod.js',
    '/app/linkdir': 'real',
    '/app/node_modules/linkpkg': '/pkgs/realpkg',
    '/app/loopmod.js': 'loopmod2.js',
    '/app/loopmod2.js': 'loopmod.js',
    '/app/broken.js': 'nope.js'
  })
  const viaLink = require('./linkmod.js')
  assert.equal(viaLink, require('./real/mod.js'))
  assert.equal(viaLink, require('./linkdir/mod.js'))
  assert.equal(viaLink.sibling, 'sibling')
  assert.equal(viaLink.file, '/app/real/mod.js')
  assert.equal(viaLink.dir, '/app/real')
  assert.equal(require.resolve('./linkdir/mod.js'), '/app/real/mod.js')
  const pkg = require('linkpkg')
  assert.equal(pkg, require('/pkgs/realpkg'))
  assert.equal(pkg.file, '/pkgs/realpkg/index.js')
  assert.throws(() => require('./loopmod.js'), (e) => e.code === 'ELOOP')
  assert.throws(() => require('./broken.js'),
    (e) => e.code === 'MODULE_NOT_FOUND')
})

// --- 統合テスト: 実 VFS + worker_threads 内の Node ランタイム ---
// 同期 FS（SAB）は同一スレッドではデッドロックするため、親ゲストは
// worker_threads の Worker 内で動かし、子はその中から nested 起動する。
// ブラウザの nested Worker と同じ構造（FS プロキシ経由）。

test('統合: require・child_process・worker_threads が共有 FS で動く', async () => {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  const enc = new TextEncoder()
  const write = async (p, text) => {
    const dir = p.slice(0, p.lastIndexOf('/'))
    const parts = dir.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      try { await vfs.mkdir(root, cur) } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
    }
    const h = await vfs.open(root, p, { write: true, create: true, truncate: true })
    await vfs.write(root, h, enc.encode(text))
    await vfs.close(root, h)
  }
  await write('/home/user/app/node_modules/greet/package.json',
    '{"main": "index.js"}')
  await write('/home/user/app/node_modules/greet/index.js',
    "module.exports = (name) => 'hello ' + name")
  await write('/home/user/app/node_modules/patpkg/package.json',
    JSON.stringify({ exports: {
      './features/*.js': './src/*.js', './blocked': null } }))
  await write('/home/user/app/node_modules/patpkg/src/a.js',
    "module.exports = 'pat-a'")
  await write('/home/user/app/package.json',
    JSON.stringify({ name: 'app', imports: { '#local': './local.js' } }))
  await write('/home/user/app/local.js', "module.exports = 'local'")
  await write('/home/user/app/child.js', `
    const fs = require('fs')
    fs.writeFileSync('/home/user/app/from-child.txt', 'child was here')
    console.log('child stdout ' + process.argv[2])
    if (process.send) process.send({ from: 'child' })
  `)
  await write('/home/user/app/worker.js', `
    const { parentPort, workerData } = require('worker_threads')
    const fs = require('fs')
    fs.writeFileSync('/home/user/app/from-worker.txt', 'worker ' + workerData.n)
    parentPort.on('message', (m) => parentPort.postMessage({ echo: m }))
  `)

  const daemon = new VfsDaemon(vfs)
  const sab = createSyncChannel()
  const fsChannel = new MessageChannel()
  const detachSync = daemon.attachSyncChannel(sab)
  const detachPort = daemon.attachPort(fsChannel.port2)

  const nodeUrl = new URL('../../src/avfs/runtimes/node.js', import.meta.url).href
  const clientsUrl = new URL('../../src/avfs/vfs/clients.js', import.meta.url).href
  const protocolUrl = new URL('../../src/avfs/vfs/protocol.js', import.meta.url).href

  const scenario = `
    const { workerData, parentPort, Worker } = await import('node:worker_threads')
    const { createNodeRuntime, serveFsProxy, EventEmitter } =
      await import(workerData.nodeUrl)
    const { SyncFsClient, AsyncFsClient } = await import(workerData.clientsUrl)
    const { createSyncChannel } = await import(workerData.protocolUrl)

    const childBootstrap = \`
      const { workerData, parentPort } = await import('node:worker_threads')
      const { createNodeRuntime, EventEmitter } = await import(workerData.nodeUrl)
      const { SyncFsClient, AsyncFsClient } = await import(workerData.clientsUrl)
      let ipcPort = null
      if (workerData.ipc) {
        ipcPort = new EventEmitter()
        ipcPort.postMessage = (d) => parentPort.postMessage({ ipc: d })
      }
      const runtime = createNodeRuntime({
        fsSync: new SyncFsClient(workerData.sab, workerData.cwd),
        fsAsync: new AsyncFsClient(workerData.fsPort, workerData.cwd),
        cwd: workerData.cwd, argv: workerData.argv, env: workerData.env,
        filename: workerData.filename,
        pid: workerData.pid,
        stdout: { write: (d) => parentPort.postMessage({ stdout: String(d) }) },
        stderr: { write: (d) => parentPort.postMessage({ stderr: String(d) }) },
        isMainThread: !workerData.workerThread,
        parentPort: ipcPort,
        workerData: workerData.workerData ?? null,
        onExit: (code) => parentPort.postMessage({ exit: code })
      })
      parentPort.on('message', (msg) => {
        if (msg.ipc !== undefined) ipcPort?.emit('message', msg.ipc)
        if (msg.stdin !== undefined) runtime.stdinStream.emit('data', msg.stdin)
      })
      try {
        const code = await runtime.run(workerData.code, workerData.filename)
        parentPort.postMessage({ exit: code })
      } catch (e) {
        parentPort.postMessage({ stderr: String(e?.stack ?? e) + '\\\\n' })
        parentPort.postMessage({ exit: 1 })
      }
    \`

    let nextPid = 2000
    function spawnHost(guestFsAsync) {
      return (spec) => {
        const childSab = createSyncChannel()
        const channel = new MessageChannel()
        const stopProxy = serveFsProxy(guestFsAsync, childSab, channel.port2)
        const pid = nextPid++
        const worker = new Worker(childBootstrap, {
          eval: true, type: 'module',
          workerData: {
            nodeUrl: workerData.nodeUrl, clientsUrl: workerData.clientsUrl,
            sab: childSab, fsPort: channel.port1,
            code: spec.code, filename: spec.filename, argv: spec.argv,
            cwd: spec.cwd, env: spec.env, pid,
            ipc: spec.ipc, workerThread: spec.workerThread,
            workerData: spec.workerData
          },
          transferList: [channel.port1]
        })
        const stdoutCbs = [], stderrCbs = [], exitCbs = [], messageCbs = []
        let exited = false
        const fireExit = (code) => {
          if (exited) return
          exited = true
          stopProxy()
          for (const cb of exitCbs) cb(code)
        }
        worker.on('message', (msg) => {
          if (msg.stdout !== undefined) for (const cb of stdoutCbs) cb(msg.stdout)
          else if (msg.stderr !== undefined) for (const cb of stderrCbs) cb(msg.stderr)
          else if (msg.ipc !== undefined) for (const cb of messageCbs) cb(msg.ipc)
          else if (msg.exit !== undefined) { fireExit(msg.exit); worker.terminate() }
        })
        worker.on('error', (e) => {
          for (const cb of stderrCbs) cb(String(e?.stack ?? e) + '\\n')
          fireExit(1)
        })
        return {
          pid,
          onStdout: (cb) => stdoutCbs.push(cb),
          onStderr: (cb) => stderrCbs.push(cb),
          onExit: (cb) => exitCbs.push(cb),
          onMessage: (cb) => messageCbs.push(cb),
          postMessage: (d) => worker.postMessage({ ipc: d }),
          writeStdin: (d) => worker.postMessage({ stdin: d }),
          closeStdin: () => {},
          kill: () => { worker.terminate(); fireExit(137) }
        }
      }
    }

    const guestFsAsync = new AsyncFsClient(workerData.fsPort, '/home/user/app')
    const runtime = createNodeRuntime({
      fsSync: new SyncFsClient(workerData.sab, '/home/user/app'),
      fsAsync: guestFsAsync,
      cwd: '/home/user/app', argv: ['main.js'], env: {}, pid: 1,
      stdout: { write: (d) => parentPort.postMessage({ stdout: String(d) }) },
      stderr: { write: (d) => parentPort.postMessage({ stderr: String(d) }) },
      spawnHost: spawnHost(guestFsAsync)
    })
    try {
      const code = await runtime.run(\`
        const assert = require('assert')
        const fs = require('fs')
        const greet = require('greet')
        assert.strictEqual(greet('world'), 'hello world')

        // exports パターン / null 封鎖 / imports（実 VFS + 同期クライアント）
        assert.strictEqual(require('patpkg/features/a.js'), 'pat-a')
        assert.throws(() => require('patpkg/blocked'),
          (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED')
        assert.strictEqual(require('#local'), 'local')

        // symlink 経由の node_modules は実パスでキャッシュ共有
        fs.symlinkSync('greet', '/home/user/app/node_modules/greet-link')
        assert.strictEqual(require('greet-link'), greet)
        assert.strictEqual(
          fs.realpathSync('/home/user/app/node_modules/greet-link'),
          '/home/user/app/node_modules/greet')
        assert.strictEqual(
          await fs.promises.realpath('node_modules/greet-link/index.js'),
          '/home/user/app/node_modules/greet/index.js')
        const viaCallback = await new Promise((resolve, reject) => {
          fs.realpath('/home/user/app/node_modules/greet-link',
            (err, result) => err ? reject(err) : resolve(result))
        })
        assert.strictEqual(viaCallback, '/home/user/app/node_modules/greet')
        fs.symlinkSync('loop2', '/home/user/app/loop1')
        fs.symlinkSync('loop1', '/home/user/app/loop2')
        assert.throws(() => fs.realpathSync('/home/user/app/loop1'),
          (e) => e.code === 'ELOOP')
        assert.throws(() => fs.realpathSync('/home/user/app/nope'),
          (e) => e.code === 'ENOENT')

        const { execFile, fork, spawn } = require('child_process')
        const result = await new Promise((resolve, reject) => {
          execFile('node', ['child.js', 'arg1'], (err, stdout, stderr) => {
            if (err) reject(new Error(err.message + stderr))
            else resolve(stdout)
          })
        })
        assert.ok(result.includes('child stdout arg1'), result)
        // 子が書いたファイルが親から見える（共有 FS）
        assert.strictEqual(
          fs.readFileSync('/home/user/app/from-child.txt', 'utf8'),
          'child was here')

        // fork + IPC
        const forked = fork('child.js', ['forkarg'])
        const ipcMsg = await new Promise((resolve) => forked.on('message', resolve))
        assert.strictEqual(ipcMsg.from, 'child')
        await new Promise((resolve) => forked.on('exit', resolve))

        // 未知コマンドは ENOENT
        const enoent = await new Promise((resolve) => {
          const c = spawn('definitely-not-a-command')
          c.on('error', (e) => resolve(e.code))
        })
        assert.strictEqual(enoent, 'ENOENT')

        // 同期版は明示エラー
        assert.throws(() => require('child_process').execFileSync('node', []),
          (e) => e.code === 'ERR_NOT_SUPPORTED')

        // worker_threads
        const { Worker, isMainThread } = require('worker_threads')
        assert.strictEqual(isMainThread, true)
        const w = new Worker('worker.js', { workerData: { n: 7 } })
        const echo = await new Promise((resolve) => {
          w.on('message', resolve)
          w.postMessage('ping')
        })
        assert.strictEqual(echo.echo, 'ping')
        await w.terminate()
        assert.strictEqual(
          fs.readFileSync('/home/user/app/from-worker.txt', 'utf8'),
          'worker 7')
        console.log('scenario ok')
      \`, '/home/user/app/main.js')
      parentPort.postMessage({ done: code })
    } catch (e) {
      parentPort.postMessage({ failed: String(e?.stack ?? e) })
    }
  `

  const worker = new Worker(scenario, {
    eval: true, type: 'module',
    workerData: { sab, fsPort: fsChannel.port1, nodeUrl, clientsUrl, protocolUrl },
    transferList: [fsChannel.port1]
  })
  const output = []
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(
      'timeout: ' + output.join(''))), 60000)
    worker.on('message', (msg) => {
      if (msg.stdout) output.push(msg.stdout)
      if (msg.stderr) output.push(msg.stderr)
      if (msg.done !== undefined || msg.failed) {
        clearTimeout(timer)
        resolve(msg)
      }
    })
    worker.on('error', (e) => { clearTimeout(timer); reject(e) })
  })
  await worker.terminate()
  await detachSync()
  await detachPort()
  fsChannel.port2.close()
  assert.equal(result.failed, undefined, result.failed)
  assert.equal(result.done, 0)
  assert.ok(output.join('').includes('scenario ok'), output.join(''))
  // ホスト側からも子の書き込みが見える
  const dec = new TextDecoder()
  assert.equal(dec.decode(await vfs.readFile(root, '/home/user/app/from-child.txt')),
    'child was here')
  assert.equal(dec.decode(await vfs.readFile(root, '/home/user/app/from-worker.txt')),
    'worker 7')
})


// --- アクティブハンドル延命・IPC バッファの回帰テスト ---
// 子 Worker が parentPort.on('message') を登録しても延命されず、
// 親の ping 配送前に終了して統合テストがハングした問題の再発防止。

function makeRuntime(extra = {}) {
  const out = []
  const runtime = createNodeRuntime({
    fsSync: {}, fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out.push(String(d)) },
    stderr: { write: (d) => out.push(String(d)) },
    ...extra
  })
  return { runtime, out }
}

async function withTimeout(promise, ms = 5000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('IPC: リスナー登録前のメッセージはバッファされ、リスナーは延命する', async () => {
  const parentPort = new EventEmitter()
  const sent = []
  parentPort.postMessage = (d) => sent.push(d)
  const { runtime, out } = makeRuntime({ parentPort, isMainThread: false })
  // ゲストがリスナーを登録する前に親が送る（起動競合の再現）
  parentPort.emit('message', 'ping')
  const code = await withTimeout(runtime.run(`
    const { parentPort } = require('worker_threads')
    parentPort.on('message', (m) => {
      console.log('got ' + m)
      parentPort.postMessage({ echo: m })
      parentPort.removeAllListeners('message')
    })
  `, '/app/worker.js'))
  assert.equal(code, 0)
  assert.ok(out.join('').includes('got ping'), out.join(''))
  assert.deepEqual(sent, [{ echo: 'ping' }])
})

test('IPC: リスナーが無ければ fork 子は終了できる', async () => {
  const parentPort = new EventEmitter()
  const sent = []
  parentPort.postMessage = (d) => sent.push(d)
  const { runtime } = makeRuntime({ parentPort })
  const code = await withTimeout(runtime.run(
    "process.send({ from: 'child' })", '/app/child.js'))
  assert.equal(code, 0)
  assert.deepEqual(sent, [{ from: 'child' }])
})

test('IPC: process.on(message) もバッファ＋延命する', async () => {
  const parentPort = new EventEmitter()
  parentPort.postMessage = () => {}
  const { runtime, out } = makeRuntime({ parentPort })
  parentPort.emit('message', 'hello')
  const code = await withTimeout(runtime.run(`
    process.on('message', (m) => {
      console.log('proc got ' + m)
      process.removeAllListeners('message')
    })
  `, '/app/child.js'))
  assert.equal(code, 0)
  assert.ok(out.join('').includes('proc got hello'), out.join(''))
})

test('clearTimeout したタイマーは延命しない', async () => {
  const { runtime } = makeRuntime()
  const code = await withTimeout(runtime.run(`
    const t = setTimeout(() => console.log('never'), 60000)
    clearTimeout(t)
    const i = setImmediate(() => console.log('never2'))
    clearImmediate(i)
  `, '/app/main.js'))
  assert.equal(code, 0)
})

test('stdin: data リスナーは EOF まで延命する', async () => {
  let eof = false
  const stdin = {
    read: () => new Uint8Array(0),
    readAvailable: () => new Uint8Array(0),
    get available() { return 0 },
    get eof() { return eof }
  }
  const { runtime, out } = makeRuntime({ stdin })
  const runPromise = runtime.run(`
    process.stdin.on('data', () => {})
    process.stdin.on('end', () => console.log('stdin end'))
  `, '/app/main.js')
  await new Promise((r) => setTimeout(r, 50))
  eof = true
  const code = await withTimeout(runPromise)
  assert.equal(code, 0)
  assert.ok(out.join('').includes('stdin end'), out.join(''))
})

// --- ESM / crypto / zlib（legacy 撤去に伴う avfs 移行） ---

function makeEsmRuntime(files) {
  const out = []
  const runtime = createNodeRuntime({
    fsSync: fakeFsSync(files), fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out.push(String(d)) },
    stderr: { write: (d) => out.push(String(d)) }
  })
  return { runtime, out }
}

test('ESM: .mjs エントリ・相対 import・CJS/builtin/JSON 相互運用・import.meta', async () => {
  const { runtime, out } = makeEsmRuntime({
    '/app/main.mjs': `
      import { double } from './lib.mjs'
      import cjs from './cjs.js'
      import { readFileSync } from 'node:fs'
      import data from './data.json'
      console.log(double(21), cjs.name, typeof readFileSync, data.value)
      console.log(import.meta.url, import.meta.dirname)
      const dyn = await import('./lib.mjs')
      console.log('dyn', dyn.double(2))
    `,
    '/app/lib.mjs': 'export const double = (n) => n * 2',
    '/app/cjs.js': "module.exports = { name: 'cjs' }",
    '/app/data.json': '{"value": 42}'
  })
  const code = await runtime.run('', '/app/main.mjs')
  assert.equal(code, 0, out.join(''))
  assert.ok(out.join('').includes('42 cjs function 42'), out.join(''))
  assert.ok(out.join('').includes('file:///app/main.mjs /app'), out.join(''))
  assert.ok(out.join('').includes('dyn 4'), out.join(''))
})

test('ESM: "type":"module" 配下 .js と --input-type=module 相当', async () => {
  const { runtime, out } = makeEsmRuntime({
    '/app/package.json': '{"type": "module"}',
    '/app/main.js': "import { x } from './x.js'; console.log('x', x)",
    '/app/x.js': 'export const x = 7'
  })
  assert.equal(await runtime.run('', '/app/main.js'), 0, out.join(''))
  assert.ok(out.join('').includes('x 7'), out.join(''))
  const { runtime: rt2, out: out2 } = makeEsmRuntime({
    '/app/lib.mjs': 'export const y = 9'
  })
  const code = await rt2.run(
    "import { y } from './lib.mjs'; console.log('y', y)",
    '/app/[eval].mjs', { esm: true })
  assert.equal(code, 0, out2.join(''))
  assert.ok(out2.join('').includes('y 9'), out2.join(''))
})

test('ESM: exports の import 条件と循環参照シム', async () => {
  const { runtime, out } = makeEsmRuntime({
    '/app/main.mjs': `
      import pkg from 'condpkg'
      import { aName, bName } from './a.mjs'
      console.log(pkg, aName, bName)
    `,
    '/app/node_modules/condpkg/package.json':
      '{"exports": {".": {"import": "./esm.mjs", "require": "./cjs.js"}}}',
    '/app/node_modules/condpkg/esm.mjs': "export default 'esm-entry'",
    '/app/node_modules/condpkg/cjs.js': "module.exports = 'cjs-entry'",
    '/app/a.mjs': "import { bName } from './b.mjs'; export const aName = 'a'; export { bName }",
    '/app/b.mjs': "import { aName } from './a.mjs'; export const bName = 'b'; console.log('b sees', aName)"
  })
  const code = await runtime.run('', '/app/main.mjs')
  assert.equal(code, 0, out.join(''))
  assert.ok(out.join('').includes('esm-entry a b'), out.join(''))
})

test('crypto/zlib builtin: hash・hmac・gzip 往復・同期版は明示エラー', async () => {
  const { runtime, out } = makeEsmRuntime({})
  const code = await runtime.run(`
    const crypto = require('node:crypto')
    const zlib = require('node:zlib')
    console.log(crypto.createHash('sha256').update('abc').digest('hex'))
    console.log(crypto.createHmac('sha256', 'key').update('abc').digest('hex'))
    console.log(crypto.randomUUID().length, crypto.randomBytes(4).length)
    const gz = await new Promise((resolve, reject) =>
      zlib.gzip('hello zlib', (e, buf) => e ? reject(e) : resolve(buf)))
    const back = await new Promise((resolve, reject) =>
      zlib.gunzip(gz, (e, buf) => e ? reject(e) : resolve(buf)))
    console.log('zlib', back.toString())
    try { zlib.gzipSync('x'); console.log('sync ok') } catch (e) {
      console.log('sync', e.code)
    }
  `, '/app/[eval]')
  assert.equal(code, 0, out.join(''))
  const text = out.join('')
  assert.ok(text.includes(
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), text)
  assert.ok(text.includes('zlib hello zlib'), text)
  assert.ok(text.includes('sync ERR_NOT_SUPPORTED'), text)
})

test('自前実装 builtin は require/import 時に初回のみ警告する', async () => {
  const out = []
  const err = []
  const runtime = createNodeRuntime({
    fsSync: fakeFsSync({}),
    fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out.push(String(d)) },
    stderr: { write: (d) => err.push(String(d)) }
  })
  const code = await runtime.run(`
        const http = require('node:http')
        const { EventEmitter } = require('events')
        const https = require('https')
        const cp = require('node:child_process')
        const wt = require('worker_threads')
        const crypto = require('crypto')
        const zlib = require('node:zlib')
        const stream = require('stream')
        const sp = require('node:stream/promises')
        const buffer = require('buffer')
        const again = require('node:http')
        const fs = require('fs')
        console.log('done', typeof http.createServer,
          typeof EventEmitter, typeof https, typeof cp.spawn,
          typeof wt.Worker, typeof crypto.createHash,
          typeof zlib.gzip, typeof stream.Readable,
          typeof sp.pipeline, typeof buffer.Buffer, again === http,
          typeof fs.readFileSync)
      `, '/app/[eval]')
  assert.equal(code, 0, out.join('') + err.join(''))
  assert.ok(out.join('').includes('done function function'), out.join(''))
  assert.ok(!out.join('').includes('warning:'), out.join(''))
  const warnings = err.join('').split('\n')
    .filter((line) => line.startsWith('warning:'))
  assert.deepEqual(warnings.map((line) => line.split("'")[1]), [
    'http', 'events', 'https', 'child_process', 'worker_threads',
    'crypto', 'zlib', 'stream', 'buffer'
  ], err.join(''))

  // ESM import / 動的 import でも警告し、重複しない
  const out2 = []
  const err2 = []
  const runtime2 = createNodeRuntime({
    fsSync: fakeFsSync({
      '/app/main.mjs': `
        import http from 'node:http'
        import { EventEmitter } from 'events'
        const crypto = await import('node:crypto')
        const again = await import('http')
        console.log('esm done', typeof http.createServer,
          typeof EventEmitter, typeof crypto.createHash,
          again.default === http)
      `
    }),
    fsAsync: {}, cwd: '/app', argv: [], env: {},
    stdout: { write: (d) => out2.push(String(d)) },
    stderr: { write: (d) => err2.push(String(d)) }
  })
  assert.equal(await runtime2.run('', '/app/main.mjs'), 0,
    out2.join('') + err2.join(''))
  assert.ok(out2.join('').includes('esm done function function'),
    out2.join(''))
  const warnings2 = err2.join('').split('\n')
    .filter((line) => line.startsWith('warning:'))
  assert.deepEqual(warnings2.map((line) => line.split("'")[1]),
    ['http', 'events', 'crypto'], err2.join(''))
})
