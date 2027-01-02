import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import { inflateRawSync } from 'node:zlib'
import {
  buildCacheManifest,
  contentTypeFor,
  crc32,
  shouldStore,
  writeDeterministicZip,
  ZIP_DOS_DATE,
  ZIP_DOS_TIME
} from '../../scripts/build-cache-zip.mjs'

test('cache-zip crc32: 既知ベクタ', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(Buffer.alloc(0)), 0)
})

test('cache-zip shouldStore: 既圧縮はstore、他はdeflate', () => {
  for (const name of [
    'llvm.core.wasm',
    'python_stdlib.zip',
    'pygame_ce.whl',
    'tools.deb',
    'jre.data.gz.part00',
    'icon-192.png',
    'font.woff2',
    'https://cdn.example.com/a/b.wasm?x=1'
  ]) {
    assert.equal(shouldStore(name), true, name)
  }
  for (const name of [
    'assets/index-abc.js',
    'index.html',
    'llvm-resources.tar',
    'Arduino.h',
    'core_main.o',
    'manifest.json',
    'https://cdn.example.com/+esm'
  ]) {
    assert.equal(shouldStore(name), false, name)
  }
})

test('cache-zip contentTypeFor: MIME表優先、次にヘッダ', () => {
  assert.equal(
    contentTypeFor('assets/a.js', 'application/octet-stream'),
    'text/javascript; charset=utf-8'
  )
  assert.equal(contentTypeFor('a.wasm', null), 'application/wasm')
  assert.equal(contentTypeFor('typeshed.zip', null), 'application/zip')
  assert.equal(
    contentTypeFor('https://cdn.example.com/+esm', 'application/javascript'),
    'application/javascript'
  )
  assert.equal(contentTypeFor('a.unknown', null), 'application/octet-stream')
})

test('cache-zip manifest: キー順・重複排除したtotalBytes・同形エントリ', () => {
  const wheelSha = 'a'.repeat(64)
  const manifest = buildCacheManifest({
    version: 'abc123def456',
    gitSha: 'deadbeef',
    generatedAt: '2027-01-02T00:00:00.000Z',
    entries: new Map([
      ['toolchain/https://cdn.example.com/a.js', {
        sha256: 'b'.repeat(64), bytes: 10, contentType: 'text/javascript'
      }],
      ['pyside6/pyside6/1.0/wheel.whl', {
        sha256: wheelSha, bytes: 100, contentType: 'application/octet-stream'
      }],
      ['app/pyside6/1.0/wheel.whl', {
        sha256: wheelSha, bytes: 100, contentType: 'application/octet-stream'
      }],
      ['app/index.html', {
        sha256: 'c'.repeat(64), bytes: 5, contentType: 'text/html'
      }]
    ]),
    initialFiles: { version: 3, files: [] }
  })
  assert.equal(manifest.format, 1)
  assert.equal(manifest.entryCount, 4)
  // wheelは2エントリから参照されるが1回だけ数える
  assert.equal(manifest.totalBytes, 115)
  assert.deepEqual(Object.keys(manifest.entries), [
    'app/index.html',
    'app/pyside6/1.0/wheel.whl',
    'pyside6/pyside6/1.0/wheel.whl',
    'toolchain/https://cdn.example.com/a.js'
  ])
  assert.deepEqual(manifest.entries['app/index.html'], {
    sha256: 'c'.repeat(64),
    bytes: 5,
    contentType: 'text/html',
    source: 'zip',
    savedAt: '2027-01-02T00:00:00.000Z',
    version: 'abc123def456'
  })
})

/** 中央ディレクトリを読んでエントリ一覧と本文を返す（検証用）。 */
function readZip(buffer) {
  const eocd = buffer.length - 22
  assert.equal(buffer.readUInt32LE(eocd), 0x06054b50)
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const entries = []
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50)
    const method = buffer.readUInt16LE(offset + 10)
    const time = buffer.readUInt16LE(offset + 12)
    const date = buffer.readUInt16LE(offset + 14)
    const crc = buffer.readUInt32LE(offset + 16)
    const compressed = buffer.readUInt32LE(offset + 20)
    const size = buffer.readUInt32LE(offset + 24)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString(
      'utf8', offset + 46, offset + 46 + nameLength)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = buffer.subarray(dataStart, dataStart + compressed)
    const body = method === 8 ? inflateRawSync(data) : Buffer.from(data)
    entries.push({ name, method, time, date, crc, size, body })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

test('cache-zip zip: 決定的でstore/deflate・CRC・固定時刻が正しい', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-zip-test-'))
  try {
    const entries = [
      {
        name: 'cache-manifest.json',
        body: Buffer.from('{"format":1}\n'.repeat(100)),
        store: false
      },
      {
        name: 'files/app/index.html',
        body: Buffer.from('<html>hello</html>'),
        store: false
      },
      {
        name: `files/toolchain/${'a'.repeat(64)}`,
        body: Buffer.from([0x00, 0x61, 0x73, 0x6d, 1, 2, 3]),
        store: true
      }
    ]
    const first = writeDeterministicZip(path.join(dir, 'a.zip'), entries)
    const second = writeDeterministicZip(path.join(dir, 'b.zip'), entries)
    assert.equal(first.sha256, second.sha256)
    assert.equal(first.bytes, fs.statSync(path.join(dir, 'a.zip')).size)

    const read = readZip(fs.readFileSync(path.join(dir, 'a.zip')))
    assert.deepEqual(read.map((entry) => entry.name), [
      'cache-manifest.json',
      'files/app/index.html',
      `files/toolchain/${'a'.repeat(64)}`
    ])
    for (const [index, entry] of read.entries()) {
      assert.equal(entry.time, ZIP_DOS_TIME)
      assert.equal(entry.date, ZIP_DOS_DATE)
      assert.equal(entry.crc, crc32(entries[index].body))
      assert.equal(entry.size, entries[index].body.length)
      assert.deepEqual(entry.body, entries[index].body)
    }
    // 繰り返し本文はdeflate、store指定はstore
    assert.equal(read[0].method, 8)
    assert.equal(read[2].method, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
