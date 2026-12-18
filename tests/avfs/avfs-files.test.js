// avfs 同梱ファイル zip（guest / Python シム / シード）の回帰テスト。
// zip がソースと一致すること（再生成忘れ検出）と、展開時の
// 更新判定・マーカー判定を検証する。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  AVFS_FILES,
  GUEST_STUB_FILES,
  avfsFileAction,
  isAvfsManifestCurrent,
  isSafeAvfsPath
} from '../../src/core/avfs-files-core.js'

const root = fileURLToPath(new URL('../../', import.meta.url))

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

// zip の中央ディレクトリからエントリ名と圧縮方式だけ読む
// （展開はブラウザ側 extractZip の担当。ここでは格納内容の
// 一致を manifest 経由で検証するため、manifest 自体は
// stored/deflate のどちらでも読めるよう zlib で解く）
import { inflateRawSync } from 'node:zlib'

function readZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  assert.notEqual(eocd, -1, 'zip EOCD not found')
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const entries = new Map()
  for (let n = 0; n < count; n++) {
    assert.equal(view.getUint32(offset, true), 0x02014b50)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength))
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    entries.set(name, method === 0
      ? Buffer.from(compressed)
      : inflateRawSync(compressed))
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function collectSources() {
  const sources = new Map()
  const walk = (arcRoot, baseDir, dir, suffixes) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__pycache__') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(arcRoot, baseDir, path, suffixes)
      } else if (suffixes == null ||
          suffixes.some((suffix) => entry.name.endsWith(suffix))) {
        const rel = relative(baseDir, path).split('\\').join('/')
        sources.set(`${arcRoot}/${rel}`, readFileSync(path))
      }
    }
  }
  for (const [arcRoot, dir, suffix] of [
    ['guest', 'src/avfs/guest', null],
    ['python-shim', 'src/avfs/display/python-shim', ['.py', '.pyi']],
    ['sample-workspace', 'src/sample-workspace', null]
  ]) {
    const abs = join(root, dir)
    walk(arcRoot, abs, abs, suffix)
  }
  return sources
}

test('avfs-files zip matches pin and sources', () => {
  const zipPath = join(root, 'public', AVFS_FILES.assetPath)
  const zip = readFileSync(zipPath)
  assert.equal(zip.length, AVFS_FILES.bytes)
  assert.equal(sha256(zip), AVFS_FILES.sha256)
  const entries = readZipEntries(zip)
  const manifest = JSON.parse(entries.get('manifest.json').toString())
  assert.equal(manifest.version, AVFS_FILES.version)
  const sources = collectSources()
  assert.deepEqual(
    Object.keys(manifest.files).sort(),
    [...sources.keys()].sort(),
    'zip contents differ from sources; rerun ' +
      'scripts/build-avfs-files-zip.py and update avfs-files-core.js')
  for (const [name, data] of sources) {
    assert.equal(manifest.files[name].bytes, data.length, name)
    assert.equal(manifest.files[name].sha256, sha256(data), name)
    assert.deepEqual(entries.get(name), data, name)
  }
})

test('avfsFileAction update decisions', () => {
  assert.equal(avfsFileAction({
    existingHash: null, markerHash: null, bundleHash: 'b'
  }), 'write')
  assert.equal(avfsFileAction({
    existingHash: 'b', markerHash: 'a', bundleHash: 'b'
  }), 'keep')
  assert.equal(avfsFileAction({
    existingHash: 'a', markerHash: 'a', bundleHash: 'b'
  }), 'write')
  assert.equal(avfsFileAction({
    existingHash: 'x', markerHash: 'a', bundleHash: 'b'
  }), 'skip-modified')
  assert.equal(avfsFileAction({
    existingHash: 'x', markerHash: null, bundleHash: 'b'
  }), 'skip-modified')
})

test('manifest currency and path safety', () => {
  assert.equal(isAvfsManifestCurrent({
    version: AVFS_FILES.version,
    zipSha256: AVFS_FILES.sha256,
    files: {}
  }), true)
  assert.equal(isAvfsManifestCurrent({
    version: '0.0.0', zipSha256: AVFS_FILES.sha256, files: {}
  }), false)
  assert.equal(isAvfsManifestCurrent(null), false)
  assert.equal(isSafeAvfsPath('guest/sys/wait.h'), true)
  assert.equal(isSafeAvfsPath('../etc/passwd'), false)
  assert.equal(isSafeAvfsPath('/etc/passwd'), false)
  assert.equal(isSafeAvfsPath('a//b'), false)
})

test('stub files are in zip at real-path locations', () => {
  const zip = readFileSync(join(root, 'public', AVFS_FILES.assetPath))
  const manifest = JSON.parse(
    readZipEntries(zip).get('manifest.json').toString())
  // C guest スタブ: 提供 path の元ファイルが全て zip にある
  for (const name of Object.keys(GUEST_STUB_FILES)) {
    assert.ok(manifest.files[`guest/${name}`], `guest/${name}`)
  }
  // Python 型スタブ: シム本体と同所（python-shim/）に .pyi がある
  for (const rel of [
    'cv2_imshow.pyi',
    'serial/__init__.pyi',
    'serial/serialutil.pyi',
    'serial/tools/__init__.pyi',
    'serial/tools/list_ports.pyi'
  ]) {
    assert.ok(manifest.files[`python-shim/${rel}`], `python-shim/${rel}`)
    // .py 本体も併置される（stub-only 警告回避）
    assert.ok(
      manifest.files[`python-shim/${rel.replace(/\.pyi$/, '.py')}`],
      `python-shim/${rel} companion .py`)
  }
})
