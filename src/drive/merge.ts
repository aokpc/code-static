// Drive両側変更時の3-way自動マージ（行単位）。
//
// 基準（共通祖先）からローカル／Drive側それぞれへの変更hunkを
// LCSで求め、変更範囲が重ならなければ両方を適用する。
// 競合として残す条件:
// - 同じ行範囲を両側が異なる内容へ変更（削除と変更の衝突を含む）
// - 同じ位置へ両側が異なる行を挿入
// - 片側の挿入位置がもう片側の変更範囲の内部にある
//   （境界への挿入は前後が確定するため自動マージする）
// 同一の変更（同じ行を同じ内容へ、同じ行を同じ位置へ挿入）は
// 1回だけ適用する。行の単純追加同士が別位置なら自動マージできる。

interface Hunk {
  /** 基準行の開始index（挿入は開始=終了） */
  start: number
  /** 基準行の終了index（排他） */
  end: number
  /** 置換後の行 */
  lines: string[]
}

/** 改行を各行の末尾に残して分割する（CRLF・最終行改行なしを保持） */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lines.push(text.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

/** LCS表の上限。これを超える大きなファイルは自動マージしない */
const MAX_LCS_CELLS = 4_000_000

function diffHunks(base: string[], other: string[]): Hunk[] | null {
  const n = base.length
  const m = other.length
  if (n * m > MAX_LCS_CELLS) return null
  // dp[i][j] = base[i:] と other[j:] のLCS長
  const dp: Uint32Array[] = []
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        base[i] === other[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const hunks: Hunk[] = []
  let i = 0
  let j = 0
  let current: Hunk | null = null
  const flush = () => {
    if (current) hunks.push(current)
    current = null
  }
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === other[j]) {
      flush()
      i++
      j++
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      // other側の行を挿入
      if (!current) current = { start: i, end: i, lines: [] }
      current.lines.push(other[j])
      j++
    } else {
      // base側の行を削除／置換
      if (!current) current = { start: i, end: i, lines: [] }
      current.end = i + 1
      i++
    }
  }
  flush()
  return hunks
}

function sameHunk(a: Hunk, b: Hunk): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.lines.length === b.lines.length &&
    a.lines.every((line, index) => line === b.lines[index])
  )
}

function hunksConflict(a: Hunk, b: Hunk): boolean {
  if (sameHunk(a, b)) return false
  const aInsert = a.start === a.end
  const bInsert = b.start === b.end
  if (aInsert && bInsert) return a.start === b.start
  if (aInsert) return a.start > b.start && a.start < b.end
  if (bInsert) return b.start > a.start && b.start < a.end
  return a.start < b.end && b.start < a.end
}

/**
 * 3-wayマージ。成功時はマージ結果、競合・対象外（大きすぎる等）は
 * nullを返す。片側だけの変更や同一変更もそのまま結果になる。
 */
export function merge3(base: string, local: string, remote: string): string | null {
  if (local === remote) return local
  if (local === base) return remote
  if (remote === base) return local
  const baseLines = splitLines(base)
  const localHunks = diffHunks(baseLines, splitLines(local))
  const remoteHunks = diffHunks(baseLines, splitLines(remote))
  if (!localHunks || !remoteHunks) return null
  for (const a of localHunks) {
    for (const b of remoteHunks) {
      if (hunksConflict(a, b)) return null
    }
  }
  // 同一hunkは1回だけ適用する
  const hunks = [
    ...localHunks,
    ...remoteHunks.filter((b) => !localHunks.some((a) => sameHunk(a, b)))
  ].sort((x, y) => x.start - y.start || x.end - y.end)
  const out: string[] = []
  let pos = 0
  for (const hunk of hunks) {
    while (pos < hunk.start) out.push(baseLines[pos++])
    out.push(...hunk.lines)
    pos = Math.max(pos, hunk.end)
  }
  while (pos < baseLines.length) out.push(baseLines[pos++])
  return out.join('')
}
