// typeshed zipパーサ（src/core/typeshed-zip-core.js）の検証。
// 小さなzipをテスト内で手組みし（CRCも正しく入れる）、索引と
// stored/deflate展開、壊れたzipの例外を見る。
import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import {
  inflateTypeshedEntry,
  parseTypeshedZipIndex
} from '../../src/core/typeshed-zip-core.js'

const encoder = new TextEncoder()

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * entries: {name, data?: string|Uint8Array, method?: 0|8,
 *           localExtra?: Uint8Array, centralExtra?: Uint8Array}[]
 * comment: EOCDコメント（Uint8Array）
 */
function buildZip(entries, comment = new Uint8Array(0)) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.name)
    const raw =
      typeof entry.data === 'string'
        ? encoder.encode(entry.data)
        : (entry.data ?? new Uint8Array(0))
    const method = entry.method ?? 0
    const compressed = method === 8 ? deflateRawSync(raw) : raw
    const localExtra = entry.localExtra ?? new Uint8Array(0)
    const centralExtra = entry.centralExtra ?? new Uint8Array(0)
    const flags = name.some((byte) => byte >= 0x80) ? 0x0800 : 0

    const local = new Uint8Array(30)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, method === 8 ? 20 : 10, true)
    localView.setUint16(6, flags, true)
    localView.setUint16(8, method, true)
    localView.setUint32(14, crc32(raw), true)
    localView.setUint32(18, compressed.length, true)
    localView.setUint32(22, raw.length, true)
    localView.setUint16(26, name.length, true)
    localView.setUint16(28, localExtra.length, true)
    locals.push(local, name, localExtra, compressed)

    const central = new Uint8Array(46)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, method === 8 ? 20 : 10, true)
    centralView.setUint16(8, flags, true)
    centralView.setUint16(10, method, true)
    centralView.setUint32(16, crc32(raw), true)
    centralView.setUint32(20, compressed.length, true)
    centralView.setUint32(24, raw.length, true)
    centralView.setUint16(28, name.length, true)
    centralView.setUint16(30, centralExtra.length, true)
    centralView.setUint32(42, offset, true)
    centrals.push(central, name, centralExtra)

    offset += local.length + name.length + localExtra.length + compressed.length
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(8, entries.length, true)
  eocdView.setUint16(10, entries.length, true)
  eocdView.setUint32(12, centralSize, true)
  eocdView.setUint32(16, offset, true)
  eocdView.setUint16(20, comment.length, true)

  const parts = [...locals, ...centrals, eocd, comment]
  const zip = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of parts) {
    zip.set(part, pos)
    pos += part.length
  }
  return zip
}

const OS_PYI = 'def getcwd() -> str: ...\n'.repeat(40)
const INIT_PYI = 'class deque: ...\n'

function sampleZip() {
  return buildZip([
    { name: 'stdlib/' },
    // ローカルとセントラルでextra長が違う場合もdataOffsetが合うこと
    {
      name: 'stdlib/os.pyi',
      data: OS_PYI,
      method: 8,
      localExtra: new Uint8Array([0x55, 0x54, 5, 0, 1, 0, 0, 0, 0]),
      centralExtra: new Uint8Array([0x55, 0x54, 1, 0, 1])
    },
    // 明示ディレクトリエントリの無い親（stdlib/collections）
    { name: 'stdlib/collections/__init__.pyi', data: INIT_PYI, method: 0 },
    { name: 'VERSION', data: '3.13\n', method: 0 },
    { name: 'stubs/empty.pyi', data: '', method: 0 },
    { name: 'stubs/empty-deflate.pyi', data: '', method: 8 }
  ])
}

test('typeshed zip: 索引（ファイル・ディレクトリ・サイズ）', () => {
  const zip = sampleZip()
  const { files, dirs } = parseTypeshedZipIndex(zip)
  assert.deepEqual([...files.keys()].sort(), [
    'VERSION',
    'stdlib/collections/__init__.pyi',
    'stdlib/os.pyi',
    'stubs/empty-deflate.pyi',
    'stubs/empty.pyi'
  ])
  // ディレクトリエントリはfilesに入らず、親は明示無しでもdirsに入る
  assert.deepEqual([...dirs].sort(), [
    '',
    'stdlib',
    'stdlib/collections',
    'stubs'
  ])

  const os = files.get('stdlib/os.pyi')
  assert.equal(os.size, encoder.encode(OS_PYI).length)
  assert.equal(os.method, 8)
  assert.equal(
    os.compressedSize,
    deflateRawSync(encoder.encode(OS_PYI)).length
  )
  assert.ok(os.compressedSize < os.size)
  // dataOffsetは圧縮データ先頭を指す
  assert.deepEqual(
    zip.subarray(os.dataOffset, os.dataOffset + os.compressedSize),
    new Uint8Array(deflateRawSync(encoder.encode(OS_PYI)))
  )

  const init = files.get('stdlib/collections/__init__.pyi')
  assert.equal(init.method, 0)
  assert.equal(init.size, encoder.encode(INIT_PYI).length)
  assert.equal(init.compressedSize, init.size)
  assert.equal(files.get('stubs/empty.pyi').size, 0)
})

test('typeshed zip: stored/deflate/空ファイルの展開', async () => {
  const zip = sampleZip()
  const { files } = parseTypeshedZipIndex(zip)
  assert.deepEqual(
    await inflateTypeshedEntry(zip, files.get('stdlib/os.pyi')),
    encoder.encode(OS_PYI)
  )
  assert.deepEqual(
    await inflateTypeshedEntry(
      zip,
      files.get('stdlib/collections/__init__.pyi')
    ),
    encoder.encode(INIT_PYI)
  )
  assert.deepEqual(
    await inflateTypeshedEntry(zip, files.get('VERSION')),
    encoder.encode('3.13\n')
  )
  assert.deepEqual(
    await inflateTypeshedEntry(zip, files.get('stubs/empty.pyi')),
    new Uint8Array(0)
  )
  assert.deepEqual(
    await inflateTypeshedEntry(zip, files.get('stubs/empty-deflate.pyi')),
    new Uint8Array(0)
  )
})

test('typeshed zip: byteOffsetのあるビュー・EOCDコメント', async () => {
  // コメント内にEOCDシグネチャがあっても本物を見失わない
  const comment = new Uint8Array([
    0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0
  ])
  const zip = buildZip(
    [{ name: 'stdlib/sys.pyi', data: 'argv: list[str]\n', method: 8 }],
    comment
  )
  const padded = new Uint8Array(zip.length + 7)
  padded.set(zip, 7)
  const view = padded.subarray(7)
  const { files } = parseTypeshedZipIndex(view)
  assert.deepEqual(
    await inflateTypeshedEntry(view, files.get('stdlib/sys.pyi')),
    encoder.encode('argv: list[str]\n')
  )
})

test('typeshed zip: 壊れたzipは例外', () => {
  assert.throws(() => parseTypeshedZipIndex(new Uint8Array(0)), /EOCD/)
  assert.throws(
    () => parseTypeshedZipIndex(encoder.encode('not a zip at all........')),
    /EOCD/
  )
  const zip = sampleZip()
  // 末尾（EOCD）を切り落とす
  assert.throws(() => parseTypeshedZipIndex(zip.subarray(0, zip.length - 10)))
  // セントラルディレクトリのシグネチャを壊す
  const brokenCentral = new Uint8Array(zip)
  const centralAt = brokenCentral.findIndex(
    (_, i) =>
      brokenCentral[i] === 0x50 &&
      brokenCentral[i + 1] === 0x4b &&
      brokenCentral[i + 2] === 0x01 &&
      brokenCentral[i + 3] === 0x02
  )
  brokenCentral[centralAt + 2] = 0x7f
  assert.throws(() => parseTypeshedZipIndex(brokenCentral), /セントラル/)
  // ローカルヘッダのシグネチャを壊す（先頭エントリはstdlib/）
  const brokenLocal = new Uint8Array(zip)
  brokenLocal[2] = 0x7f
  // ディレクトリエントリのローカルヘッダは読まないので、ファイル側も壊す
  const secondLocal = 30 + 'stdlib/'.length
  brokenLocal[secondLocal + 2] = 0x7f
  assert.throws(() => parseTypeshedZipIndex(brokenLocal), /ローカルヘッダ/)
  // 重複エントリ
  assert.throws(
    () =>
      parseTypeshedZipIndex(
        buildZip([
          { name: 'a.pyi', data: 'x' },
          { name: 'a.pyi', data: 'y' }
        ])
      ),
    /重複/
  )
})

test('typeshed zip: ZIP64は例外', () => {
  const zip = buildZip([{ name: 'a.pyi', data: 'x' }])
  const eocdAt = zip.length - 22
  // EOCDの件数がZIP64センチネル
  const byCount = new Uint8Array(zip)
  new DataView(byCount.buffer).setUint16(eocdAt + 10, 0xffff, true)
  new DataView(byCount.buffer).setUint16(eocdAt + 8, 0xffff, true)
  assert.throws(() => parseTypeshedZipIndex(byCount), /ZIP64/)
  // セントラル側のサイズがZIP64センチネル
  const bySize = new Uint8Array(zip)
  const centralAt = bySize.findIndex(
    (_, i) =>
      bySize[i] === 0x50 &&
      bySize[i + 1] === 0x4b &&
      bySize[i + 2] === 0x01 &&
      bySize[i + 3] === 0x02
  )
  new DataView(bySize.buffer).setUint32(centralAt + 24, 0xffffffff, true)
  assert.throws(() => parseTypeshedZipIndex(bySize), /ZIP64/)
})

test('typeshed zip: 展開の異常は例外', async () => {
  const zip = sampleZip()
  const { files } = parseTypeshedZipIndex(zip)
  const os = files.get('stdlib/os.pyi')
  // サイズ不一致（宣言より大きい・小さい）
  await assert.rejects(
    inflateTypeshedEntry(zip, { ...os, size: os.size + 1 }),
    /サイズが一致しない/
  )
  await assert.rejects(
    inflateTypeshedEntry(zip, { ...os, size: os.size - 1 }),
    /サイズが一致しない/
  )
  // storedで圧縮後と展開後が違う
  const version = files.get('VERSION')
  await assert.rejects(
    inflateTypeshedEntry(zip, { ...version, size: version.size + 1 }),
    /サイズが一致しない/
  )
  // 未対応方式・範囲外
  await assert.rejects(
    inflateTypeshedEntry(zip, { ...os, method: 9 }),
    /未対応の圧縮方式/
  )
  await assert.rejects(
    inflateTypeshedEntry(zip, { ...os, dataOffset: zip.length }),
    /範囲外/
  )
  // 壊れたdeflateデータ
  const corrupt = new Uint8Array(zip)
  corrupt.fill(0xff, os.dataOffset, os.dataOffset + os.compressedSize)
  await assert.rejects(inflateTypeshedEntry(corrupt, os), /deflate展開に失敗/)
})
