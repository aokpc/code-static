// zip-wasi の単体検証。Node の WASI（node:wasi）で、.deb に入っている
// usr/bin/zip（= usr/bin/unzip と同一バイナリ）を直接実行する。
//
//   node deb-wasm-em/examples/zip-wasi/test/test.mjs [debパス]
//
// deb パス省略時は ../zip-wasi_1.0_wasm32.deb。ブラウザでの
// .deb インストール経由の検証は別途 QA で行う。
import { WASI } from 'node:wasi'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const debPath = process.argv[2] ??
  path.join(here, '..', 'zip-wasi_1.0_wasm32.deb')
const repoRoot = path.join(here, '..', '..', '..', '..')

// --- .deb（ar + data.tar.gz）から usr/bin/zip を取り出す ---
function extractWasmFromDeb(deb) {
  const buf = fs.readFileSync(deb)
  if (buf.subarray(0, 8).toString() !== '!<arch>\n') {
    throw new Error('not a .deb (ar) file')
  }
  let pos = 8
  let dataTar = null
  while (pos + 60 <= buf.length) {
    const name = buf.subarray(pos, pos + 16).toString().trim()
    const size = parseInt(buf.subarray(pos + 48, pos + 58).toString(), 10)
    const body = buf.subarray(pos + 60, pos + 60 + size)
    if (name.startsWith('data.tar')) {
      dataTar = name.endsWith('.gz') ? zlib.gunzipSync(body) : body
    }
    pos += 60 + size + (size % 2)
  }
  if (!dataTar) throw new Error('data.tar not found in .deb')
  // 最小 tar リーダ（ustar の name + prefix のみ）
  let at = 0
  const files = new Map()
  while (at + 512 <= dataTar.length) {
    const header = dataTar.subarray(at, at + 512)
    if (header.every((b) => b === 0)) break
    const name = header.subarray(0, 100).toString().split('\0')[0]
    const prefix = header.subarray(345, 500).toString().split('\0')[0]
    const size = parseInt(
      header.subarray(124, 136).toString().trim() || '0', 8)
    const full = prefix ? `${prefix}/${name}` : name
    files.set(full.replace(/^\.\//, ''),
      dataTar.subarray(at + 512, at + 512 + size))
    at += 512 + Math.ceil(size / 512) * 512
  }
  const zip = files.get('usr/bin/zip')
  const unzip = files.get('usr/bin/unzip')
  if (!zip || !unzip) throw new Error('usr/bin/zip|unzip not in .deb')
  if (!zip.equals(unzip)) throw new Error('zip and unzip binaries differ')
  const manifest = JSON.parse(
    files.get('usr/share/code-static/packages/zip-wasi.json').toString())
  const names = manifest.commands.map((c) => `${c.name}:${c.kind}`).sort()
  if (names.join(',') !== 'unzip:wasi,zip:wasi') {
    throw new Error(`unexpected manifest commands: ${names}`)
  }
  return zip
}

const wasmBytes = extractWasmFromDeb(debPath)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-wasi-test-'))
let runCount = 0

// WASI 実行。stdout/stderr はファイル経由で捕捉し、stdin は
// バイト列を渡せる。戻り値 {code, stdout(Buffer), stderr(string)}
// 既定は "." を cwd に preopen する形。env / preopens を渡すと
// IDE の実行条件（cwd と "/" の名前付き preopen + PWD 環境変数）を
// 再現できる
async function run(argv, { stdin = null, cwd = work, env = {},
                           preopens = null } = {}) {
  const id = runCount++
  const outPath = path.join(work, `.stdout-${id}`)
  const errPath = path.join(work, `.stderr-${id}`)
  const inPath = path.join(work, `.stdin-${id}`)
  fs.writeFileSync(inPath, stdin ?? Buffer.alloc(0))
  const stdinFd = fs.openSync(inPath, 'r')
  const stdoutFd = fs.openSync(outPath, 'w')
  const stderrFd = fs.openSync(errPath, 'w')
  try {
    const wasi = new WASI({
      version: 'preview1',
      args: argv,
      env,
      preopens: preopens ?? { '.': cwd },
      stdin: stdinFd,
      stdout: stdoutFd,
      stderr: stderrFd
    })
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
      wasi_snapshot_preview1: wasi.wasiImport
    })
    let code
    try {
      code = wasi.start(instance)
    } catch (e) {
      // proc_exit は例外で来る場合がある
      if (typeof e?.code === 'number') code = e.code
      else throw e
    }
    return {
      code,
      stdout: fs.readFileSync(outPath),
      stderr: fs.readFileSync(errPath, 'utf8')
    }
  } finally {
    fs.closeSync(stdinFd)
    fs.closeSync(stdoutFd)
    fs.closeSync(stderrFd)
  }
}

let failures = 0
function check(label, cond, detail = '') {
  if (cond) {
    console.log(`ok - ${label}`)
  } else {
    failures++
    console.log(`FAIL - ${label}${detail ? ` (${detail})` : ''}`)
  }
}

// CRC-32（traversal zip の手作り用）
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
// stored エントリだけの最小 zip を作る
function makeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(10, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    chunks.push(local, nameBuf, data)
    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE((3 << 8) | 20, 4)
    cen.writeUInt16LE(10, 6)
    cen.writeUInt16LE(0x0800, 8)
    cen.writeUInt32LE(crc, 16)
    cen.writeUInt32LE(data.length, 20)
    cen.writeUInt32LE(data.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    cen.writeUInt32LE(offset, 42)
    central.push(cen, nameBuf)
    offset += 30 + nameBuf.length + data.length
  }
  const cd = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cd, eocd])
}

async function main() {
  // --- 往復: 日本語名・空ディレクトリ・大きいファイル・symlink ---
  const src = path.join(work, 'src')
  fs.mkdirSync(path.join(src, 'dir/sub'), { recursive: true })
  fs.mkdirSync(path.join(src, '空ディレクトリ'))
  fs.writeFileSync(path.join(src, 'dir/a.txt'), 'hello\n')
  fs.writeFileSync(path.join(src, '日本語.txt'), '日本語ファイル\n')
  const big = Buffer.alloc(3 * 1024 * 1024)
  let seed = 12345
  for (let i = 0; i < big.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    big[i] = (seed >> 8) & 0xff
  }
  fs.writeFileSync(path.join(src, 'dir/sub/big.bin'), big)
  fs.writeFileSync(path.join(src, 'dir/repeat.txt'), 'abc123\n'.repeat(50000))
  fs.symlinkSync('a.txt', path.join(src, 'dir/link.txt'))
  fs.symlinkSync('/etc/hostname', path.join(src, 'abslink'))

  let r = await run(['/usr/bin/zip', 'archive.zip', 'src'])
  check('zip creates archive', r.code === 0, r.stderr)
  r = await run(['unzip', '-l', 'archive.zip'])
  const listing = r.stdout.toString()
  check('unzip -l lists entries',
    r.code === 0 && listing.includes('src/日本語.txt') &&
    listing.includes('src/空ディレクトリ/') &&
    listing.includes('src/dir/sub/big.bin'), listing)
  r = await run(['unzip', '-t', 'archive.zip'])
  check('unzip -t verifies CRC', r.code === 0, r.stderr)
  r = await run(['unzip', 'archive.zip', '-d', 'out'])
  check('unzip extracts', r.code === 0, r.stderr)
  const out = path.join(work, 'out/src')
  check('content matches (text)',
    fs.readFileSync(path.join(out, 'dir/a.txt'), 'utf8') === 'hello\n' &&
    fs.readFileSync(path.join(out, '日本語.txt'), 'utf8') ===
      '日本語ファイル\n')
  check('content matches (3MiB binary)',
    fs.readFileSync(path.join(out, 'dir/sub/big.bin')).equals(big))
  check('empty directory recreated',
    fs.statSync(path.join(out, '空ディレクトリ')).isDirectory())
  check('relative symlink recreated',
    fs.readlinkSync(path.join(out, 'dir/link.txt')) === 'a.txt')
  check('absolute symlink extracted as regular file',
    !fs.lstatSync(path.join(out, 'abslink')).isSymbolicLink() &&
    fs.readFileSync(path.join(out, 'abslink'), 'utf8') === '/etc/hostname')

  // --- 上書き挙動: 既定は上書き、-n はスキップ ---
  fs.writeFileSync(path.join(out, 'dir/a.txt'), 'modified\n')
  r = await run(['unzip', '-q', 'archive.zip', '-d', 'out'])
  check('unzip overwrites by default',
    r.code === 0 &&
    fs.readFileSync(path.join(out, 'dir/a.txt'), 'utf8') === 'hello\n')
  fs.writeFileSync(path.join(out, 'dir/a.txt'), 'modified\n')
  r = await run(['unzip', '-q', '-n', 'archive.zip', '-d', 'out'])
  check('unzip -n never overwrites',
    r.code === 0 &&
    fs.readFileSync(path.join(out, 'dir/a.txt'), 'utf8') === 'modified\n')

  // --- パターン指定 ---
  r = await run(['unzip', '-q', 'archive.zip', 'src/dir/*.txt', '-d', 'pat'])
  check('unzip pattern extraction',
    r.code === 0 &&
    fs.existsSync(path.join(work, 'pat/src/dir/a.txt')) &&
    !fs.existsSync(path.join(work, 'pat/src/日本語.txt')))
  r = await run(['unzip', 'archive.zip', 'no-such-*'])
  check('unzip no match exits 1', r.code === 1)

  // --- 既存アーカイブの上書き（更新ではなく作り直し） ---
  r = await run(['zip', '-q', 'archive.zip', 'src/dir/a.txt'])
  const r2 = await run(['unzip', '-l', '-q', 'archive.zip'])
  check('zip recreates existing archive',
    r.code === 0 && r2.stdout.toString().trim() === 'src/dir/a.txt',
    r2.stdout.toString())

  // --- アーカイブ自身の除外 ---
  const selfDir = path.join(work, 'self')
  fs.mkdirSync(selfDir)
  fs.writeFileSync(path.join(selfDir, 'x.txt'), 'x')
  fs.writeFileSync(path.join(selfDir, 'self.zip'), 'old')
  r = await run(['zip', '-q', 'self.zip', '.'], { cwd: selfDir })
  const r3 = await run(['unzip', '-l', '-q', 'self.zip'], { cwd: selfDir })
  check('zip excludes archive itself',
    r.code === 0 && r3.stdout.toString().trim() === 'x.txt',
    r3.stdout.toString())

  // --- IDE 実行条件での相対パス（cwd + "/" preopen、PWD 環境変数） ---
  // code-static の WASI runtime は cwd と "/" を名前付き preopen し、
  // PWD で cwd を渡す。wasi-libc の初期 cwd は "/" なので、zip 側が
  // PWD へ chdir しないと相対パスがすべて "/" 基準になって失敗する
  // （"." preopen の既定形では再現しないため、ここで条件を再現する）。
  // ゲスト "/" 直下に同名の囮を置き、そちらを読んでいないことも見る
  const ideRoot = path.join(work, 'ide-root')
  const ideWs = path.join(ideRoot, 'home/user/workspace')
  fs.mkdirSync(path.join(ideWs, 'qa-zip-src/sub'), { recursive: true })
  fs.writeFileSync(path.join(ideWs, 'qa-zip-src/hello.txt'),
    'from workspace\n')
  fs.writeFileSync(path.join(ideWs, 'qa-zip-src/sub/nested.txt'), 'nested\n')
  fs.mkdirSync(path.join(ideRoot, 'qa-zip-src'), { recursive: true })
  fs.writeFileSync(path.join(ideRoot, 'qa-zip-src/hello.txt'),
    'decoy at root\n')
  const ideEnv = { PWD: '/home/user/workspace' }
  const idePreopens = { '/home/user/workspace': ideWs, '/': ideRoot }
  r = await run(['zip', '-r', 'qa.zip', 'qa-zip-src'],
    { env: ideEnv, preopens: idePreopens })
  check('relative zip under IDE preopens + PWD',
    r.code === 0 && fs.existsSync(path.join(ideWs, 'qa.zip')) &&
    !fs.existsSync(path.join(ideRoot, 'qa.zip')), r.stderr)
  r = await run(['unzip', '-l', '-q', 'qa.zip'],
    { env: ideEnv, preopens: idePreopens })
  check('relative unzip -l under IDE preopens + PWD',
    r.code === 0 &&
    r.stdout.toString().includes('qa-zip-src/sub/nested.txt'),
    r.stdout.toString() + r.stderr)
  r = await run(['unzip', '-q', 'qa.zip', '-d', 'out-rel'],
    { env: ideEnv, preopens: idePreopens })
  const extractedHello =
    path.join(ideWs, 'out-rel/qa-zip-src/hello.txt')
  check('relative unzip -d lands under PWD, not /',
    r.code === 0 && fs.existsSync(extractedHello) &&
    fs.readFileSync(extractedHello, 'utf8') === 'from workspace\n' &&
    !fs.existsSync(path.join(ideRoot, 'out-rel')), r.stderr)
  // サブディレクトリへ cd した状態（PWD と cwd preopen がその配下）。
  // "../" で cwd preopen の外へ出る形は Node WASI が拒否する
  // （Capabilities insufficient。IDE の WASI runtime は許可する）
  // ため、ここでは使わない
  const subEnv = { PWD: '/home/user/workspace/qa-zip-src' }
  const subPreopens = {
    '/home/user/workspace/qa-zip-src': path.join(ideWs, 'qa-zip-src'),
    '/': ideRoot
  }
  r = await run(['zip', '-q', '-r', 'qa2.zip', 'sub'],
    { env: subEnv, preopens: subPreopens })
  const r5 = await run(['unzip', '-l', '-q', 'qa2.zip'],
    { env: subEnv, preopens: subPreopens })
  check('relative paths from a subdirectory PWD',
    r.code === 0 &&
    fs.existsSync(path.join(ideWs, 'qa-zip-src/qa2.zip')) &&
    !fs.existsSync(path.join(ideWs, 'qa2.zip')) &&
    r5.code === 0 && r5.stdout.toString().includes('sub/nested.txt'),
    r.stderr + r5.stderr)
  // PWD へ chdir できなくても絶対パスは従来通り動く（失敗は無視）
  r = await run(['zip', '-q', '/home/user/workspace/abs.zip',
                 '/home/user/workspace/qa-zip-src/hello.txt'],
    { env: { PWD: '/no/such/dir' }, preopens: idePreopens })
  check('unusable PWD is ignored, absolute paths still work',
    r.code === 0 && fs.existsSync(path.join(ideWs, 'abs.zip')) &&
    r.stderr === '', r.stderr)

  // --- stdin / stdout ---
  r = await run(['zip', '-q', '-', 'src/dir/a.txt'])
  check('zip to stdout', r.code === 0 && r.stdout.subarray(0, 2).toString() === 'PK')
  const stdoutZip = r.stdout
  r = await run(['unzip', '-p', '-', 'src/dir/a.txt'], { stdin: stdoutZip })
  check('unzip -p from stdin archive',
    r.code === 0 && r.stdout.toString() === 'hello\n', r.stderr)
  // zip 単体の stdout バイナリ自体は正しい（IDE シェルのテキスト前提
  // パイプで壊れるのは経路側の制限。README の制限参照）。
  // -q なしでも adding メッセージは stderr へ行き stdout は汚れない
  r = await run(['zip', '-q', 'stdout-bin.zip', 'src/dir/a.txt'])
  const fileZip = fs.readFileSync(path.join(work, 'stdout-bin.zip'))
  r = await run(['zip', '-', 'src/dir/a.txt'])
  check('zip stdout binary is byte-identical to file output',
    r.code === 0 && r.stdout.equals(fileZip) &&
    r.stderr.includes('adding:'), r.stderr)
  r = await run(['unzip', '-l', '-q', '-'], { stdin: r.stdout })
  check('unzip -l reads binary archive from stdin',
    r.code === 0 && r.stdout.toString().trim() === 'src/dir/a.txt',
    r.stderr)
  r = await run(['zip', '-q', 'stdin.zip', '-'],
    { stdin: Buffer.from('from stdin\n') })
  const r4 = await run(['unzip', '-p', 'stdin.zip'])
  check('zip reads stdin entry',
    r.code === 0 && r4.stdout.toString() === 'from stdin\n')

  // --- 圧縮レベル ---
  r = await run(['zip', '-q', '-0', 'stored.zip', 'src/dir/repeat.txt'])
  const storedSize = fs.statSync(path.join(work, 'stored.zip')).size
  r = await run(['zip', '-q', '-9', 'best.zip', 'src/dir/repeat.txt'])
  const bestSize = fs.statSync(path.join(work, 'best.zip')).size
  check('-0 stores, -9 compresses',
    r.code === 0 && storedSize > 300000 && bestSize < 10000,
    `stored=${storedSize} best=${bestSize}`)

  // --- traversal 拒否（何も書かない） ---
  for (const [label, name] of [
    ['dotdot', '../evil.txt'],
    ['absolute', '/evil.txt'],
    ['drive letter', 'C:/evil.txt'],
    ['backslash dotdot', '..\\evil.txt'],
    ['nested dotdot', 'a/../../evil.txt']
  ]) {
    fs.writeFileSync(path.join(work, 'evil.zip'),
      makeZip([{ name: 'good.txt', data: Buffer.from('good') },
               { name, data: Buffer.from('evil') }]))
    const dest = path.join(work, 'evil-out')
    fs.rmSync(dest, { recursive: true, force: true })
    r = await run(['unzip', 'evil.zip', '-d', 'evil-out'])
    check(`traversal rejected: ${label}`,
      r.code === 1 && !fs.existsSync(path.join(dest, 'good.txt')) &&
      !fs.existsSync(path.join(work, 'evil.txt')), r.stderr)
  }

  // --- 実 zip（demos）の展開 ---
  const demos = path.join(repoRoot, 'public/demos/code-static-demos-1.1.0.zip')
  if (fs.existsSync(demos)) {
    fs.copyFileSync(demos, path.join(work, 'demos.zip'))
    r = await run(['unzip', '-l', '-q', 'demos.zip'])
    const entries = r.stdout.toString().trim().split('\n')
    r = await run(['unzip', '-q', 'demos.zip', '-d', 'demos-out'])
    let extracted = 0
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(dir, e.name))
        else extracted++
      }
    }
    walk(path.join(work, 'demos-out'))
    const fileEntries = entries.filter((n) => !n.endsWith('/')).length
    check('real demos zip extracts',
      r.code === 0 && extracted === fileEntries && fileEntries > 0,
      `entries=${fileEntries} extracted=${extracted} ${r.stderr}`)
    r = await run(['unzip', '-t', '-q', 'demos.zip'])
    check('real demos zip CRC ok', r.code === 0, r.stderr)
  } else {
    console.log('skip - demos zip not found')
  }

  // --- 終了コード ---
  r = await run(['zip'])
  check('zip usage exits 2', r.code === 2)
  r = await run(['zip', 'a.zip', 'no-such-file'])
  check('zip missing input exits 1', r.code === 1)
  r = await run(['unzip', 'no-such.zip'])
  check('unzip missing archive exits 1', r.code === 1)
  fs.writeFileSync(path.join(work, 'notzip.zip'), 'not a zip')
  r = await run(['unzip', 'notzip.zip'])
  check('unzip non-zip exits 1', r.code === 1)

  console.log(failures === 0 ? '\nall tests passed' :
    `\n${failures} test(s) failed`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
