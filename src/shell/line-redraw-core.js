// シェル入力行の再描画シーケンス生成。
//
// 入力行がターミナル横幅を超えて折り返すと、単純な「\r + 行末まで消去 +
// 全文再印字」ではカーソルのある最終行しか消えず、折り返した上の行が
// 残ったまま全文が再印字されて行が複製される（1文字打つたびに増える）。
// ここでは前回描画でカーソルがプロンプト先頭行から何行下にあるかを
// 保持し、再描画時にそこまで戻って画面下部を消してから描き直す。

/**
 * 再描画状態。cursorRow はカーソルの行位置（プロンプト先頭行=0）。
 * widths/cursorCount は直近描画の文字幅列とカーソル位置（文字数）で、
 * リサイズ後の行位置再計算に使う。
 * @returns {{cursorRow: number, widths: number[], cursorCount: number}}
 */
export function createLineRedrawState() {
  return { cursorRow: 0, widths: [], cursorCount: 0 }
}

/** プロンプトを新規表示した直後など、描画行を忘れてよい場面で呼ぶ。 */
export function resetLineRedraw(state) {
  state.cursorRow = 0
  state.widths = []
  state.cursorCount = 0
}

/**
 * widths の先頭 count 文字を cols 幅で印字した後のカーソル位置。
 * 行末ちょうどで終わる場合は折り返し保留（pending wrap）として
 * その行の末尾に留まる。
 */
function simulate(widths, count, cols) {
  let row = 0
  let col = 0
  let pending = false
  for (let i = 0; i < count; i++) {
    const w = widths[i]
    if (w === 0) continue
    if (pending) {
      row++
      col = 0
      pending = false
    }
    // 全角文字が行末1セルに収まらない場合は次行へ送られる
    if (w === 2 && col === cols - 1) {
      row++
      col = 0
    }
    col += w
    if (col >= cols) {
      col = cols - 1
      pending = true
    }
  }
  return { row, col, pending }
}

/** カーソルが指す文字セルの位置（行末カーソルは保留位置のまま）。 */
function cursorPosition(widths, cursorCount, cols) {
  const pos = simulate(widths, cursorCount, cols)
  if (cursorCount >= widths.length) return { row: pos.row, col: pos.col }
  if (pos.pending) return { row: pos.row + 1, col: 0 }
  // 次の文字が全角で次行へ送られる場合、カーソルも次行先頭
  if (widths[cursorCount] === 2 && pos.col === cols - 1) {
    return { row: pos.row + 1, col: 0 }
  }
  return { row: pos.row, col: pos.col }
}

/**
 * 入力行の再描画シーケンスを作り、state を更新する。
 * prompt/rendered は表示文字列（ANSI色コード含んでよい）、
 * widths はプロンプト+入力行の文字ごとの表示幅、
 * cursorCount はプロンプト文字数+カーソル前文字数。
 * @param {{cursorRow: number, widths: number[], cursorCount: number}} state
 * @param {{cols: number, prompt: string, rendered: string,
 *   widths: number[], cursorCount: number}} draw
 * @returns {string}
 */
export function lineRedrawSequence(state, draw) {
  const cols = Math.max(1, draw.cols)
  const end = simulate(draw.widths, draw.widths.length, cols)
  const target = cursorPosition(draw.widths, draw.cursorCount, cols)
  let out = ''
  if (state.cursorRow > 0) out += `\x1b[${state.cursorRow}A`
  out += '\r\x1b[J' + draw.prompt + draw.rendered
  if (draw.cursorCount < draw.widths.length) {
    const up = end.row - target.row
    if (up > 0) out += `\x1b[${up}A`
    out += '\r'
    if (target.col > 0) out += `\x1b[${target.col}C`
  }
  state.cursorRow = target.row
  state.widths = draw.widths
  state.cursorCount = draw.cursorCount
  return out
}

/**
 * ターミナルリサイズ後、xterm のリフローでカーソル行が変わるため、
 * 直近描画の内容から新しい横幅でのカーソル行を再計算する。
 * @param {{cursorRow: number, widths: number[], cursorCount: number}} state
 * @param {number} cols
 */
export function adjustLineRedrawForResize(state, cols) {
  if (state.widths.length === 0) {
    state.cursorRow = 0
    return
  }
  state.cursorRow = cursorPosition(
    state.widths,
    state.cursorCount,
    Math.max(1, cols)
  ).row
}
