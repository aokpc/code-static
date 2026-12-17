// resolution.js の型宣言。
export declare const DISPLAY_WIDTH: number
export declare const DISPLAY_HEIGHT: number
export declare const DISPLAY_MIN_WIDTH: number
export declare const DISPLAY_MAX_WIDTH: number
export declare const DISPLAY_MIN_HEIGHT: number
export declare const DISPLAY_MAX_HEIGHT: number

export interface DisplayResolution {
  width: number
  height: number
}

export declare function clampDisplayResolution(
  width: number, height: number
): DisplayResolution
export declare function scaleDisplayResolution(
  current: DisplayResolution, factor: number
): DisplayResolution
export declare function fitDisplayResolution(
  current: DisplayResolution, tabWidth: number, tabHeight: number
): DisplayResolution
