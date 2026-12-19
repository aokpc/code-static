// clang 直接 WASI 実行の統合テスト（移行第4段階）。
// async-vfs-runtime の test/clang.test.js を移管し、sysroot 投入を
// ファイルごとの seeding から overlay 下層マウント（parseTar）へ
// 置き換えた。YoWASP 資産（llvm.core.wasm + llvm-resources.tar）が
// ローカルに無い環境では skip。資産パスは環境変数 CLANG_WASM /
// CLANG_TAR で上書き可能。
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { VfsDaemon } from '../../src/avfs/vfs/daemon.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import {
  OverlayProvider, parseTar, staticTree
} from '../../src/avfs/vfs/backend-overlay.js'
import { createSyncChannel } from '../../src/avfs/vfs/protocol.js'

const wasmPath = process.env.CLANG_WASM ??
  '/home/hatch/workspace/clang-wasm-min/node_modules/@yowasp/clang/gen/llvm.core.wasm'
const tarPath = process.env.CLANG_TAR ??
  '/home/hatch/workspace/clang-wasm-min/node_modules/@yowasp/clang/gen/llvm-resources.tar'
const available = existsSync(wasmPath) && existsSync(tarPath)

async function setupVfs() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  const mkdirp = async (p) => {
    let cur = ''
    for (const part of p.split('/').filter(Boolean)) {
      cur += '/' + part
      try { await vfs.mkdir(root, cur) } catch (e) {
        if (e.code !== 'EEXIST') throw e
      }
    }
  }
  await mkdirp('/home/user/inc')
  await mkdirp('/usr')
  await mkdirp('/tmp')
  // sysroot は overlay 下層としてマウントする（展開・投入なし）。
  // guest スタブのヘッダ補完もデーモン側と同じ形で混ぜる
  const lower = parseTar(await readFile(tarPath))
  const termiosH = await readFile(
    new URL('../../src/avfs/guest/termios.h', import.meta.url), 'utf8')
  const termiosC = await readFile(
    new URL('../../src/avfs/guest/termios.c', import.meta.url), 'utf8')
  for (const [path, node] of staticTree({
    '/include/termios.h': { data: termiosH },
    '/share/avfs-guest/termios.h': { data: termiosH },
    '/share/avfs-guest/termios.c': { data: termiosC }
  })) {
    if (!lower.has(path)) lower.set(path, node)
  }
  const provider = new OverlayProvider({ lower })
  await provider.init()
  vfs.mount('/usr', provider)
  const write = async (path, text) => {
    const h = await vfs.open(root, path,
      { write: true, create: true, truncate: true })
    await vfs.write(root, h, new TextEncoder().encode(text))
    await vfs.close(root, h)
  }
  return { vfs, root, write }
}

let wasmModulePromise = null
async function runGuest(vfs, guestSource) {
  // 製品経路と同じく Module を1回だけコンパイルして渡す
  // （バイト列の都度 instantiate は 74MB の再コンパイルになる）
  wasmModulePromise ??= readFile(wasmPath)
    .then((bytes) => WebAssembly.compile(bytes))
  const wasmModule = await wasmModulePromise
  const daemon = new VfsDaemon(vfs)
  const sab = createSyncChannel()
  const detach = daemon.attachSyncChannel(sab)
  const worker = new Worker(guestSource, {
    eval: true, type: 'module',
    workerData: {
      sab, wasmModule,
      clientsUrl: new URL(
        '../../src/avfs/vfs/clients.js', import.meta.url).href,
      clangUrl: new URL(
        '../../src/avfs/runtimes/clang.js', import.meta.url).href,
      wasiUrl: new URL(
        '../../src/avfs/runtimes/wasi.js', import.meta.url).href
    }
  })
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), 540000)
      worker.on('message', (msg) => { clearTimeout(timer); resolve(msg) })
      worker.on('error', (e) => { clearTimeout(timer); reject(e) })
    })
  } finally {
    await worker.terminate()
    await detach()
  }
}

test('compileWasi: 共有FS上のソースを -cc1→wasm-ld でコンパイル',
  { skip: available ? false : 'YoWASP 資産が無い', timeout: 600000 },
  async () => {
    const { vfs, root, write } = await setupVfs()
    await write('/home/user/main.c',
      '#include <stdio.h>\nint main(void){ printf("hi\\n"); return 42; }\n')
    const res = await runGuest(vfs, `
      const { workerData, parentPort } = await import('node:worker_threads')
      const { SyncFsClient } = await import(workerData.clientsUrl)
      const { compileWasi, runClangWasi } = await import(workerData.clangUrl)
      const fsSync = new SyncFsClient(workerData.sab, '/home/user')
      let err = ''
      const stderr = { write: (d) => { err += new TextDecoder().decode(d) } }
      const driver = await runClangWasi({
        wasmModule: workerData.wasmModule, fsSync, cwd: '/home/user', stderr,
        args: ['clang', '/home/user/main.c', '-o', '/home/user/driver.wasm']
      })
      const compiled = await compileWasi({
        wasmModule: workerData.wasmModule, fsSync, cwd: '/home/user', stderr,
        sources: ['/home/user/main.c'], output: '/home/user/main.wasm'
      })
      parentPort.postMessage({ driver, compiled, err })
    `)
    // ドライバは子プロセス起動不可で失敗する（既知の制限。
    // compile() のドライバ引数互換層で代替する）
    assert.notEqual(res.driver.code, 0)
    assert.match(res.err, /does not support spawning subprocesses/)
    assert.deepEqual(res.compiled, { code: 0, stage: 'done' })
    const st = await vfs.stat(root, '/home/user/main.wasm')
    assert.ok(st.size > 1000, `main.wasm size ${st.size}`)
    const bytes = await vfs.readFile(root, '/home/user/main.wasm')
    assert.equal(bytes[0], 0x00)
    assert.equal(new TextDecoder().decode(bytes.subarray(1, 4)), 'asm')
    // sysroot は overlay 下層から読める（投入ファイルは無い）
    const stdio = await vfs.stat(
      root, '/usr/include/wasm32-wasip1/stdio.h')
    assert.ok(stdio.size > 0)
  })

test('compile: ドライバ引数互換（C/C++/-shared/-E/-S/エラー系）',
  { skip: available ? false : 'YoWASP 資産が無い', timeout: 600000 },
  async () => {
    const { vfs, root, write } = await setupVfs()
    await write('/home/user/inc/answer.h', '#pragma once\n#define ANSWER 42\n')
    await write('/home/user/main.c',
      '#include <stdio.h>\n#include "answer.h"\n' +
      'int main(void) { printf("%s %d\\n", GREETING, ANSWER); return 0; }\n')
    await write('/home/user/main.cpp',
      '#include <iostream>\n#include <string>\n#include <vector>\n' +
      'struct Base { virtual ~Base() = default;' +
      ' virtual const char* name() { return "base"; } };\n' +
      'struct Derived : Base {' +
      ' const char* name() override { return "derived"; } };\n' +
      'int main() { std::vector<std::string> v = {"a", "b"};' +
      ' Base* b = new Derived();' +
      ' std::cout << b->name() << " size=" << v.size()' +
      ' << " rtti=" << (dynamic_cast<Derived*>(b) != nullptr) << std::endl;' +
      ' delete b; return 7; }\n')
    await write('/home/user/foo.c',
      'int add(int a, int b) { return a + b; }\n' +
      'int answer(void) { return 42; }\n')
    await write('/home/user/fileio.c',
      '#include <stdio.h>\n#include <unistd.h>\n' +
      'int main(void) { char buf[256]; printf("cwd=%s\\n", getcwd(buf, sizeof buf));' +
      ' FILE *f = fopen("products.csv", "w"); if (!f) return 1;' +
      ' fprintf(f, "pen,1.50,10\\n"); fclose(f);' +
      ' f = fopen("products.csv", "r"); if (!f) return 2;' +
      ' char line[64]; while (fgets(line, sizeof line, f)) printf("%s", line);' +
      ' fclose(f); return 0; }\n')
    await write('/home/user/tty.c',
      '#include <termios.h>\n#include <stdio.h>\n' +
      'int main(void) { struct termios t; ' +
      'printf("tcgetattr=%d\\n", tcgetattr(0, &t)); return 0; }\n')
    const res = await runGuest(vfs, `
      const { workerData, parentPort } = await import('node:worker_threads')
      const { SyncFsClient } = await import(workerData.clientsUrl)
      const { compile } = await import(workerData.clangUrl)
      const { createWasiImports, WasiExit } = await import(workerData.wasiUrl)
      const fsSync = new SyncFsClient(workerData.sab, '/home/user')
      let err = ''
      let out = ''
      const stderr = { write: (d) => { err += new TextDecoder().decode(d) } }
      const stdout = { write: (d) => { out += new TextDecoder().decode(d) } }
      const run = async (args) => compile({
        wasmModule: workerData.wasmModule, fsSync, cwd: '/home/user',
        args, stdout, stderr
      })
      const runWasm = async (path) => {
        let wasmOut = ''
        const { imports, ttyImports, displayImports, spawnImports, setMemory } =
          createWasiImports({
            fsSync, args: [path], env: { PWD: '/home/user' }, cwd: '/home/user',
            stdout: { write: (d) => { wasmOut += new TextDecoder().decode(d) } },
            stderr, onExit: () => {}
          })
        const { instance } = await WebAssembly.instantiate(
          fsSync.readFile(path), {
            wasi_snapshot_preview1: imports,
            avfs_tty: ttyImports,
            avfs_display: displayImports,
            avfs_spawn: spawnImports
          })
        setMemory(instance.exports.memory)
        let code = 0
        try { instance.exports._start() } catch (e) {
          if (e instanceof WasiExit) code = e.code; else throw e
        }
        return { code, out: wasmOut.trim() }
      }
      const c = await run(['clang', 'main.c', '-I', 'inc',
        '-DGREETING="hello"', '-O2', '-Wall', '-g', '-std=c17',
        '-o', 'main.wasm'])
      const cRun = await runWasm('/home/user/main.wasm')
      const cxx = await run(['clang++', 'main.cpp', '-std=c++17', '-O2',
        '-o', 'maincpp.wasm'])
      const cxxRun = await runWasm('/home/user/maincpp.wasm')
      const shared = await run(['clang', '-shared', 'foo.c', '-O2',
        '-o', 'foo.so'])
      // legacy runShared が付与していた指定の互換
      const sharedCompat = await run(['clang', '-shared', 'foo.c',
        '-target', 'wasm32-unknown-emscripten', '-fPIC',
        '-fwasm-exceptions', '-mllvm', '-wasm-enable-sjlj',
        '-sSIDE_MODULE=1', '-o', 'foo2.so'])
      const preprocessed = await run(['clang', '-E', 'foo.c'])
      const asm = await run(['clang', '-S', 'foo.c', '-o', 'foo.s'])
      const tty = await run(['clang', 'tty.c',
        '/usr/share/avfs-guest/termios.c', '-o', 'tty.wasm'])
      const ttyRun = tty.code === 0
        ? await runWasm('/home/user/tty.wasm') : null
      const fileio = await run(['clang', 'fileio.c', '-o', 'fileio.wasm'])
      const fileioRun = fileio.code === 0
        ? await runWasm('/home/user/fileio.wasm') : null
      const syntaxOnly = await run(['clang', '-fsyntax-only', 'foo.c'])
      const badTarget = await run(['clang', '--target=x86_64-linux-gnu',
        'main.c'])
      const badArg = await run(['clang', '-frobnicate', 'main.c'])
      parentPort.postMessage({
        c, cRun, cxx, cxxRun, shared, sharedCompat, preprocessed, asm,
        tty, ttyRun, fileio, fileioRun, syntaxOnly, badTarget, badArg,
        err, out
      })
    `)
    assert.deepEqual(res.c,
      { code: 0, stage: 'done', outputs: ['/home/user/main.wasm'] })
    assert.deepEqual(res.cRun, { code: 0, out: 'hello 42' })
    assert.deepEqual(res.cxx,
      { code: 0, stage: 'done', outputs: ['/home/user/maincpp.wasm'] })
    assert.deepEqual(res.cxxRun, { code: 7, out: 'derived size=2 rtti=1' })
    assert.deepEqual(res.shared,
      { code: 0, stage: 'done', outputs: ['/home/user/foo.so'] })
    const so = await vfs.readFile(root, '/home/user/foo.so')
    assert.ok(so.length > 100, `foo.so size ${so.length}`)
    assert.equal(res.sharedCompat.code, 0, res.err)
    assert.equal(res.preprocessed.code, 0, res.err)
    assert.match(res.out, /int add\(int a, int b\)/)
    assert.equal(res.asm.code, 0, res.err)
    const asmText = new TextDecoder().decode(
      await vfs.readFile(root, '/home/user/foo.s'))
    assert.match(asmText, /add/)
    assert.equal(res.tty.code, 0, res.err)
    assert.equal(res.ttyRun.code, 0, res.err)
    assert.match(res.ttyRun.out, /tcgetattr=/)
    assert.equal(res.fileio.code, 0, res.err)
    assert.deepEqual(res.fileioRun,
      { code: 0, out: 'cwd=/home/user\npen,1.50,10' })
    assert.deepEqual(res.syntaxOnly,
      { code: 0, stage: 'done', outputs: [] }, res.err)
    assert.equal(res.badTarget.code, 1)
    assert.equal(res.badTarget.stage, 'args')
    assert.equal(res.badArg.code, 1)
    assert.match(res.err, /unsupported target 'x86_64-linux-gnu'/)
    assert.match(res.err, /unsupported argument: '-frobnicate'/)
  })
