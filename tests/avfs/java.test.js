import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  loadJavaRuntime, prefetchJavaAssets
} from '../../src/avfs/runtimes/java.js'

// 実 OpenJDK 資産での検証は forks/openjdk/probe/qa.mjs（headless Chrome）。
// ここではアダプタの配線（preRun マウント・引数・終了コード）を
// フェイク factory で確認する。

function fakeFactory(capture) {
  return async (moduleArg) => {
    capture.moduleArg = moduleArg
    const mounts = []
    const FS = {
      filesystems: { MEMFS: {} },
      mkdirTree() {},
      mount(type, opts, mountpoint) { mounts.push({ type, opts, mountpoint }) },
      chdir(path) { capture.chdir = path },
      writeFile(path, data) { (capture.written ??= []).push([path, data]) },
      createNode(parent, name, mode, dev) {
        return { parent, name, mode, dev, id: 1, mount: null }
      },
      getPath(node) { return node.name === '/' ? '/' : `/${node.name}` },
      isDir: (mode) => (mode & 0o170000) === 0o040000,
      isFile: (mode) => (mode & 0o170000) === 0o100000,
      isLink: (mode) => (mode & 0o170000) === 0o120000,
      ErrnoError: class extends Error {
        constructor(errno) { super(String(errno)); this.errno = errno; this.name = 'ErrnoError' }
      }
    }
    capture.mounts = mounts
    // Emscripten の順序を模す: preRun -> ready -> callMain -> onExit
    const heap = new Uint8Array(new ArrayBuffer(1024 * 1024))
    let bump = 1024
    const fakeModule = {
      FS,
      HEAPU8: heap,
      _malloc(size) { const p = bump; bump += size; return p },
      _free() {}
    }
    capture.fakeModule = fakeModule
    for (const fn of moduleArg.preRun) fn(fakeModule)
    return {
      FS,
      HEAPU8: new Uint8Array(new ArrayBuffer(1024)),
      callMain(args) {
        capture.args = args
        moduleArg.print('hello')
        moduleArg.onExit(3)
      }
    }
  }
}

const fakeFsSync = {
  open: () => 1,
  lstat: () => ({
    ino: 1, kind: 'directory', size: 0, mode: 0o755,
    mtimeMs: 0, ctimeMs: 0, nlink: 2, version: 1
  })
}

test('loadJavaRuntime: preRun で AVFS をマウントし callMain へ引数を渡す', async () => {
  const capture = {}
  const lines = []
  const runtime = await loadJavaRuntime({
    scriptUrl: 'https://example.invalid/jvm/openjdk21.js',
    fsSync: fakeFsSync,
    cwd: '/home/user/workspace',
    factory: fakeFactory(capture),
    print: (l) => lines.push(l)
  })
  assert.equal(capture.moduleArg.mainScriptUrlOrBlob,
    'https://example.invalid/jvm/openjdk21.js')
  assert.equal(capture.moduleArg.locateFile('openjdk21.wasm'),
    'https://example.invalid/jvm/openjdk21.wasm')
  assert.equal(capture.moduleArg.javaEnv.DISPLAY, '')
  assert.deepEqual(capture.mounts.map((m) => m.mountpoint),
    ['/home', '/tmp', '/mnt'])
  assert.equal(capture.chdir, '/home/user/workspace')
  assert.equal(runtime.heapBytes(), 1024)

  const code = await runtime.run(['/home/user/workspace/Hello.java'])
  assert.equal(code, 3)
  assert.deepEqual(capture.args, [
    '-Xmx256m', '-Duser.dir=/home/user/workspace',
    '/home/user/workspace/Hello.java'
  ])
  assert.deepEqual(lines, ['hello'])
  await assert.rejects(() => runtime.run([]), /再実行できません/)
})

test('loadJavaRuntime: -Xmx / -Duser.dir 指定済みなら重ねない', async () => {
  const capture = {}
  const runtime = await loadJavaRuntime({
    scriptUrl: 'https://example.invalid/openjdk21.js',
    fsSync: fakeFsSync,
    factory: fakeFactory(capture)
  })
  await runtime.run(['-Xmx64m', '-Duser.dir=/tmp', '-version'])
  assert.deepEqual(capture.args, ['-Xmx64m', '-Duser.dir=/tmp', '-version'])
})

test('loadJavaRuntime: _malloc 経由で mmap 経路が有効になる', async () => {
  const capture = {}
  await loadJavaRuntime({
    scriptUrl: 'https://example.invalid/openjdk21.js',
    fsSync: fakeFsSync,
    factory: fakeFactory(capture)
  })
  // _emscripten_builtin_memalign が無くても _malloc で canMmap になる
  assert.equal(capture.mounts[0].type.canMmap, true)
})

test('loadJavaRuntime: GUI経路（fsSyncなし・files配置・moduleArg追加）', async () => {
  const capture = {}
  await loadJavaRuntime({
    scriptUrl: 'https://example.invalid/jvm/openjdk21.js',
    mounts: [],
    files: new Map([['/home/user/workspace/Gui.java',
      new TextEncoder().encode('class Gui {}')]]),
    moduleArg: { x11WasmRoot: 'ROOT' },
    factory: fakeFactory(capture)
  })
  assert.equal(capture.moduleArg.x11WasmRoot, 'ROOT')
  assert.deepEqual(capture.mounts, [])
  assert.equal(capture.written[0][0], '/home/user/workspace/Gui.java')
  assert.equal(new TextDecoder().decode(capture.written[0][1]), 'class Gui {}')
})

test('prefetchJavaAssets: 6資産を取得し合計バイト数を返す', async () => {
  const urls = []
  const bytes = await prefetchJavaAssets(
    'https://example.invalid/jvm/openjdk21.js',
    async (url) => {
      urls.push(url)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(10) }
    })
  assert.equal(bytes, 60)
  assert.deepEqual(urls.map((u) => u.split('/').pop()), [
    'openjdk21.js', 'openjdk21.wasm',
    'openjdk21-jre.json', 'openjdk21-jre.data.gz.part00',
    'openjdk21-jre.data.gz.part01', 'openjdk21-jre.data.gz.part02'
  ])
})
