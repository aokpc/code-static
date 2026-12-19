// git手動マージ（競合解消）の純粋ロジック。
//
// isomorphic-git の merge は abortOnConflict: false で競合マーカーと
// 未マージindex（stage 1=base / 2=ours / 3=theirs）を書くが、
// 片側だけの変更（theirs側の追加・変更・削除）はindexへ反映しない。
// その補正判定と、indexファイルからの未マージstage読み取りをここに置く。
// git.ts から使うほか、tests/avfs/git-merge.test.js で単体検証する。

/**
 * .git/index（v2/v3/v4）を読み、パス -> stage番号配列を返す。
 * stage 0 は通常エントリ、1/2/3 が揃い方で競合種別が決まる。
 * 壊れたindexや未知バージョンでは空Mapを返す（statusを落とさない）。
 */
export function parseGitIndexStages(bytes) {
  const out = new Map()
  for (const [name, entries] of parseGitIndexEntries(bytes)) {
    out.set(name, entries.map((entry) => entry.stage))
  }
  return out
}

/**
 * .git/index（v2/v3/v4）を読み、パス -> [{ stage, oid }] を返す。
 * oidはエントリ内SHA-1（40桁hex）。3-wayマージエディタへ
 * stage 1/2/3 の内容を渡すために使う。
 */
export function parseGitIndexEntries(bytes) {
  const out = new Map()
  try {
    if (bytes.length < 12) return out
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const signature = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
    if (signature !== 'DIRC') return out
    const version = view.getUint32(4)
    const count = view.getUint32(8)
    if (version < 2 || version > 4) return out
    const decoder = new TextDecoder()
    let offset = 12
    let prevName = ''
    for (let i = 0; i < count; i++) {
      const entryStart = offset
      if (offset + 62 > bytes.length) break
      const flags = view.getUint16(offset + 60)
      const stage = (flags >> 12) & 0x3
      // SHA-1は固定部62バイトのうち40バイト目から20バイト
      let oid = ''
      for (let j = 0; j < 20; j++) {
        oid += bytes[offset + 40 + j].toString(16).padStart(2, '0')
      }
      const nameLength = flags & 0xfff
      offset += 62
      // v3/v4 で拡張フラグが立つ場合は追加2バイト
      if (version >= 3 && (flags & 0x4000) !== 0) offset += 2
      let name
      if (version === 4) {
        // 前エントリ名から削る文字数（可変長）+ 残りサフィックス（NUL終端）
        let strip = 0
        for (;;) {
          const byte = bytes[offset++]
          strip = (strip << 7) | (byte & 0x7f)
          if ((byte & 0x80) === 0) break
          strip += 1
        }
        let end = offset
        while (end < bytes.length && bytes[end] !== 0) end++
        const suffix = decoder.decode(bytes.subarray(offset, end))
        name = prevName.slice(0, prevName.length - strip) + suffix
        offset = end + 1
      } else {
        // 名前はNUL終端。nameLengthが0xfffの場合は終端まで読む
        let end = offset
        if (nameLength < 0xfff) {
          end = offset + nameLength
        } else {
          while (end < bytes.length && bytes[end] !== 0) end++
        }
        name = decoder.decode(bytes.subarray(offset, end))
        // エントリ全体を8バイト境界へ切り上げ（最低1バイトのNUL）
        offset = entryStart + Math.ceil((end - entryStart + 1) / 8) * 8
      }
      prevName = name
      const entries = out.get(name) ?? []
      entries.push({ stage, oid })
      out.set(name, entries)
    }
  } catch {
    return new Map()
  }
  return out
}

/**
 * 未マージstageの組み合わせから競合種別を返す。
 * stage 0 のみの通常エントリは null。
 */
export function conflictKindFromStages(stages) {
  const has = (stage) => stages.includes(stage)
  if (!has(1) && !has(2) && !has(3)) return null
  if (has(1) && has(2) && has(3)) return 'both-modified'
  if (has(1) && has(3)) return 'deleted-by-us'
  if (has(1) && has(2)) return 'deleted-by-them'
  if (has(2) && has(3)) return 'both-added'
  if (has(2)) return 'added-by-us'
  return 'added-by-them'
}

/** git status --short の2文字コード（競合時）。 */
export function conflictShortCode(kind) {
  switch (kind) {
    case 'both-modified':
      return 'UU'
    case 'deleted-by-us':
      return 'DU'
    case 'deleted-by-them':
      return 'UD'
    case 'both-added':
      return 'AA'
    case 'added-by-us':
      return 'AU'
    case 'added-by-them':
      return 'UA'
    default:
      return 'UU'
  }
}

/**
 * 3者比較でマージ結果のoidを決める（nullは「無い」）。
 * 戻り値:
 * - { action: 'keep' }        index・作業ツリーとも現状（ours）でよい
 * - { action: 'take', oid }   theirs側の結果をindexへ反映する（oid nullは削除）
 * - { action: 'clean-both' }  両側変更だが自動マージ済み（isomorphic-gitが
 *                              stage 0 へ結果を入れている）ので触らない
 */
export function mergedResultFor(baseOid, ourOid, theirOid) {
  if (ourOid === theirOid) return { action: 'keep' }
  if (baseOid === ourOid) return { action: 'take', oid: theirOid }
  if (baseOid === theirOid) return { action: 'keep' }
  return { action: 'clean-both' }
}
