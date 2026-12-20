import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  INITIAL_FILES,
  INITIAL_FILES_VERSION,
  initialFilesToDownload
} from '../../src/core/initial-files-core.js'

test('initial files: 追加ファイルはdebとdemos zipとfeature-docs zip', () => {
  assert.deepEqual(
    INITIAL_FILES.map((file) => file.fileName),
    [
      'code-static-cli-tools_1.1+debian13_amd64.deb',
      'code-static-demos-1.1.0.zip',
      'code-static-feature-docs-1.0.0.zip'
    ]
  )
  assert.deepEqual(
    INITIAL_FILES.map((file) => file.since),
    [1, 3, 2]
  )
  assert.equal(INITIAL_FILES_VERSION, 3)
})

test('initial files: 新規プロファイルは全件、既存ファイルは除く', () => {
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 0,
      existingFileNames: []
    }).map((file) => file.fileName),
    INITIAL_FILES.map((file) => file.fileName)
  )
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 0,
      existingFileNames: [INITIAL_FILES[0].fileName]
    }).map((file) => file.fileName),
    [INITIAL_FILES[1].fileName, INITIAL_FILES[2].fileName]
  )
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 0,
      existingFileNames: INITIAL_FILES.map((file) => file.fileName)
    }),
    []
  )
})

test('initial files: 世代1完了済みには新しい世代だけ届く', () => {
  // deb / demos が削除されていても再追加せず、docs zipだけ取得する
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 1,
      existingFileNames: []
    }).map((file) => file.fileName),
    ['code-static-demos-1.1.0.zip', 'code-static-feature-docs-1.0.0.zip']
  )
  // 世代2完了済みには新しいdemos zipだけ届く
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 2,
      existingFileNames: []
    }).map((file) => file.fileName),
    ['code-static-demos-1.1.0.zip']
  )
  // docs zip が既にあれば何もしない（完了マーカー更新のみ）
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: 1,
      existingFileNames: ['code-static-feature-docs-1.0.0.zip']
    }).map((file) => file.fileName),
    ['code-static-demos-1.1.0.zip']
  )
  // 最新世代完了後は取得しない
  assert.deepEqual(
    initialFilesToDownload({
      completedVersion: INITIAL_FILES_VERSION,
      existingFileNames: []
    }),
    []
  )
})

test('initial files: public資産のサイズとSHA-256がpinと一致', async () => {
  for (const file of INITIAL_FILES) {
    const bytes = await readFile(
      new URL(`../../public/${file.assetPath}`, import.meta.url)
    )
    assert.equal(bytes.length, file.bytes, file.fileName)
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      file.sha256,
      file.fileName
    )
  }
})

// feature-docs zip が docs/features 原本と一致すること
// （再生成忘れ検出。avfs-files.test.js と同じ方式）
import { readdirSync } from 'node:fs'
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
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const name = new TextDecoder().decode(
      bytes.subarray(offset + 46, offset + 46 + nameLength))
    const dataStart = localOffset + 30 +
      view.getUint16(localOffset + 26, true) +
      view.getUint16(localOffset + 28, true)
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    entries.set(name, method === 0
      ? Buffer.from(compressed)
      : inflateRawSync(compressed))
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

test('feature-docs zip matches docs/features sources', async () => {
  const docsDir = new URL('../../docs/features/', import.meta.url)
  const names = readdirSync(docsDir).filter((name) => name.endsWith('.md'))
  const zip = await readFile(
    new URL('../../public/feature-docs/code-static-feature-docs-1.0.0.zip',
      import.meta.url))
  const entries = readZipEntries(zip)
  assert.deepEqual(
    [...entries.keys()].sort(), names.sort(),
    'zip contents differ from docs/features; rerun ' +
      'scripts/build-feature-docs-zip.py and update initial-files-core.js')
  for (const name of names) {
    assert.deepEqual(
      entries.get(name),
      await readFile(new URL(name, docsDir)),
      name)
  }
})
