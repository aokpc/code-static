// typeshed zip（basedpyright dist/typeshed-fallback を同一オリジン資産
// としてzip化したもの）の索引・読み取り用パーサ。依存なしの純ロジックで、
// ブラウザAPIは展開時の DecompressionStream のみ使う（Node 18+でも動く）。
// 実行側は src/core/builtin-files.ts、検証は
// tests/avfs/typeshed-zip.test.js。
//
// 索引はセントラルディレクトリから作り、ファイル内容は dataOffset から
// 必要時にだけ展開する（zip全体を展開して保持しない）。ZIP64・マルチ
// ディスク・暗号化は未対応で例外にする（生成側は通常zipで出す前提）。

/**
 * zip内ファイル1件の索引。
 * @typedef {object} TypeshedZipEntry
 * @property {number} size 展開後サイズ
 * @property {number} compressedSize 圧縮後サイズ
 * @property {number} method 圧縮方式（0=stored、8=deflate）
 * @property {number} dataOffset zip先頭から圧縮データ先頭へのオフセット
 */

/**
 * zipの索引。
 * @typedef {object} TypeshedZipIndex
 * @property {Map<string, TypeshedZipEntry>} files
 *   zip内パス（例: 'stdlib/os.pyi'）-> entry。ディレクトリは含まない
 * @property {Set<string>} dirs
 *   ディレクトリのzip内パス（末尾スラッシュなし。ルートは ''）。
 *   明示エントリが無くても親ディレクトリをすべて含む
 */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
// EOCD（22バイト）+ コメント最大65535バイト
const EOCD_SEARCH_LIMIT = 22 + 0xffff

/** 親ディレクトリをすべて dirs へ追加する（ルート '' 含む）。 */
function addParentDirs(dirs, path) {
  dirs.add('')
  let slash = path.lastIndexOf('/')
  while (slash > 0) {
    dirs.add(path.slice(0, slash))
    slash = path.lastIndexOf('/', slash - 1)
  }
}

/**
 * zipバイト列から索引を作る。壊れたzip・ZIP64は例外。
 * @param {Uint8Array} data
 * @returns {TypeshedZipIndex}
 */
export function parseTypeshedZipIndex(data) {
  if (!(data instanceof Uint8Array)) {
    throw new TypeError('typeshed zip: Uint8Array が必要')
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)

  // EOCDを末尾から探す。コメント内に同じシグネチャがあっても、
  // コメント長が末尾と一致し、セントラルディレクトリがその直前で
  // 終わるものだけを本物とみなす（ZIP64センチネルは例外用に拾う。
  // 先頭に余分なデータのある自己展開形式は未対応）
  let eocd = -1
  const searchStart = Math.max(0, data.length - EOCD_SEARCH_LIMIT)
  for (let i = data.length - 22; i >= searchStart; i--) {
    if (view.getUint32(i, true) !== EOCD_SIGNATURE) continue
    if (i + 22 + view.getUint16(i + 20, true) !== data.length) continue
    const isZip64 =
      view.getUint16(i + 10, true) === 0xffff ||
      view.getUint32(i + 12, true) === 0xffffffff ||
      view.getUint32(i + 16, true) === 0xffffffff
    const centralEndsHere =
      view.getUint32(i + 16, true) + view.getUint32(i + 12, true) === i
    if (isZip64 || centralEndsHere) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('typeshed zip: EOCDが見つからない')

  const diskNumber = view.getUint16(eocd + 4, true)
  const centralDisk = view.getUint16(eocd + 6, true)
  const diskCount = view.getUint16(eocd + 8, true)
  const count = view.getUint16(eocd + 10, true)
  const centralSize = view.getUint32(eocd + 12, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  if (
    count === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff ||
    (eocd >= 20 &&
      view.getUint32(eocd - 20, true) === ZIP64_LOCATOR_SIGNATURE) ||
    (eocd >= 56 && view.getUint32(eocd - 56, true) === ZIP64_EOCD_SIGNATURE)
  ) {
    throw new Error('typeshed zip: ZIP64は未対応')
  }
  if (diskNumber !== 0 || centralDisk !== 0 || diskCount !== count) {
    throw new Error('typeshed zip: マルチディスクは未対応')
  }
  if (centralOffset + centralSize > eocd) {
    throw new Error('typeshed zip: セントラルディレクトリが範囲外')
  }
  const centralEnd = centralOffset + centralSize

  const files = new Map()
  const dirs = new Set([''])
  const decoder = new TextDecoder()
  let offset = centralOffset
  for (let n = 0; n < count; n++) {
    if (
      offset + 46 > centralEnd ||
      view.getUint32(offset, true) !== CENTRAL_SIGNATURE
    ) {
      throw new Error('typeshed zip: セントラルディレクトリが壊れている')
    }
    const flags = view.getUint16(offset + 8, true)
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const size = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localOffset = view.getUint32(offset + 42, true)
    const nameStart = offset + 46
    const nameEnd = nameStart + nameLength
    const entryEnd = nameEnd + extraLength + commentLength
    if (entryEnd > centralEnd) {
      throw new Error('typeshed zip: セントラルディレクトリが壊れている')
    }
    const name = decoder.decode(data.subarray(nameStart, nameEnd))
    offset = entryEnd
    if (name === '') {
      throw new Error('typeshed zip: 名前の無いエントリがある')
    }
    if (
      compressedSize === 0xffffffff ||
      size === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new Error(`typeshed zip: ZIP64は未対応 (${name})`)
    }
    if (flags & 0x0001) {
      throw new Error(`typeshed zip: 暗号化エントリは未対応 (${name})`)
    }
    if (name.endsWith('/')) {
      // ディレクトリエントリは files に入れず dirs のみに反映する
      const dir = name.slice(0, -1)
      if (dir !== '') dirs.add(dir)
      addParentDirs(dirs, dir)
      continue
    }
    if (files.has(name)) {
      throw new Error(`typeshed zip: エントリが重複している (${name})`)
    }

    // ローカルヘッダから圧縮データ先頭を求める。extra長はセントラル側と
    // 異なり得るので、必ずローカル側の値を使う。サイズはデータ
    // ディスクリプタ付き（flags bit 3）だとローカル側が0のため見ない
    if (
      localOffset + 30 > data.length ||
      view.getUint32(localOffset, true) !== LOCAL_SIGNATURE
    ) {
      throw new Error(`typeshed zip: ローカルヘッダが壊れている (${name})`)
    }
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const localNameStart = localOffset + 30
    const dataOffset = localNameStart + localNameLength + localExtraLength
    const localName = decoder.decode(
      data.subarray(localNameStart, localNameStart + localNameLength)
    )
    if (localName !== name || dataOffset + compressedSize > data.length) {
      throw new Error(`typeshed zip: ローカルヘッダが壊れている (${name})`)
    }
    files.set(name, { size, compressedSize, method, dataOffset })
    addParentDirs(dirs, name)
  }
  if (offset !== centralEnd) {
    throw new Error('typeshed zip: セントラルディレクトリが壊れている')
  }
  return { files, dirs }
}

/**
 * 索引entryの内容を展開する。method 0（stored）/ 8（deflate）のみ。
 * 展開後サイズが entry.size と一致しなければ例外。
 * @param {Uint8Array} data parseTypeshedZipIndex に渡したものと同じzip
 * @param {TypeshedZipEntry} entry
 * @returns {Promise<Uint8Array>}
 */
export async function inflateTypeshedEntry(data, entry) {
  if (!(data instanceof Uint8Array)) {
    throw new TypeError('typeshed zip: Uint8Array が必要')
  }
  const { size, compressedSize, method, dataOffset } = entry ?? {}
  for (const value of [size, compressedSize, dataOffset]) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error('typeshed zip: entryが不正')
    }
  }
  if (dataOffset + compressedSize > data.length) {
    throw new Error('typeshed zip: entryがzipの範囲外')
  }
  const compressed = data.subarray(dataOffset, dataOffset + compressedSize)
  if (method === 0) {
    if (compressedSize !== size) {
      throw new Error('typeshed zip: storedのサイズが一致しない')
    }
    // 元zipを保持し続けないようコピーを返す
    return new Uint8Array(compressed)
  }
  if (method !== 8) {
    throw new Error(`typeshed zip: 未対応の圧縮方式 (${method})`)
  }
  if (size === 0 && compressedSize === 0) return new Uint8Array(0)
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('typeshed zip: DecompressionStreamが無い')
  }

  const stream = new DecompressionStream('deflate-raw')
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  // 書き込みと読み取りを並行させる（片方だけ進めると詰まり得る）。
  // 書き込み側の失敗は読み取り側にも現れるため、ここでは保持だけする
  let writeError = null
  const writeDone = (async () => {
    await writer.write(compressed)
    await writer.close()
  })().catch((error) => {
    writeError = error
  })

  const out = new Uint8Array(size)
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.length > size) {
        await reader.cancel().catch(() => {})
        await writeDone
        throw new Error('typeshed zip: 展開後サイズが一致しない')
      }
      out.set(value, total)
      total += value.length
    }
  } catch (error) {
    await writeDone
    if (error instanceof Error && error.message.startsWith('typeshed zip:')) {
      throw error
    }
    throw new Error('typeshed zip: deflate展開に失敗', { cause: error })
  }
  await writeDone
  if (writeError != null) {
    throw new Error('typeshed zip: deflate展開に失敗', { cause: writeError })
  }
  if (total !== size) {
    throw new Error('typeshed zip: 展開後サイズが一致しない')
  }
  return out
}
