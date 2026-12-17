// 仮想ディスプレイ解像度の計算（表示タブの拡大/縮小/フィット）。
// 表示スケーリングではなく解像度そのものを変える:
// - 拡大/縮小: 比率を維持して 10/9 倍 / 9/10 倍
// - フィット: 高さを基準に 幅 = 高さ ×（タブ表示領域の幅/高さ）
// 上下限は設定 browser-ide.runtime.display.width/height の
// minimum/maximum と同じ。整数へ丸めるため比率には最大で
// 1px 未満の誤差が出る（拡大→縮小でほぼ元の寸法へ戻る）。

export const DISPLAY_WIDTH = 640
export const DISPLAY_HEIGHT = 400
export const DISPLAY_MIN_WIDTH = 320
export const DISPLAY_MAX_WIDTH = 3840
export const DISPLAY_MIN_HEIGHT = 240
export const DISPLAY_MAX_HEIGHT = 2160

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** 解像度を上下限内・整数へ寄せる。不正値は既定へ戻す。 */
export function clampDisplayResolution(width, height) {
  return {
    width: Number.isFinite(width)
      ? clamp(Math.round(width), DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH)
      : DISPLAY_WIDTH,
    height: Number.isFinite(height)
      ? clamp(Math.round(height), DISPLAY_MIN_HEIGHT, DISPLAY_MAX_HEIGHT)
      : DISPLAY_HEIGHT
  }
}

/**
 * 比率を維持して解像度を factor 倍する。上下限に当たる場合は
 * 比率を崩さず、限界までの倍率へ切り詰める（限界では無変更）。
 */
export function scaleDisplayResolution(current, factor) {
  const { width, height } = clampDisplayResolution(
    current?.width, current?.height)
  if (!Number.isFinite(factor) || factor <= 0) return { width, height }
  const maxFactor = Math.min(
    DISPLAY_MAX_WIDTH / width, DISPLAY_MAX_HEIGHT / height)
  const minFactor = Math.max(
    DISPLAY_MIN_WIDTH / width, DISPLAY_MIN_HEIGHT / height)
  const applied = clamp(factor, minFactor, maxFactor)
  return clampDisplayResolution(width * applied, height * applied)
}

/**
 * フィット: 現在の高さを基準に、解像度幅をタブ表示領域の
 * 比率へ合わせる（幅 = 高さ × タブ幅/タブ高さ）。高さは変えない。
 * 幅が上下限に当たる場合は限界値になり、比率は完全には合わない。
 */
export function fitDisplayResolution(current, tabWidth, tabHeight) {
  const { width, height } = clampDisplayResolution(
    current?.width, current?.height)
  if (!Number.isFinite(tabWidth) || !Number.isFinite(tabHeight) ||
      tabWidth <= 0 || tabHeight <= 0) {
    return { width, height }
  }
  return {
    width: clamp(
      Math.round(height * tabWidth / tabHeight),
      DISPLAY_MIN_WIDTH, DISPLAY_MAX_WIDTH),
    height
  }
}
