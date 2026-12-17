// tkinter-mode.js の型宣言。
export type TkinterMode = 'shim' | 'native'
export declare const TKINTER_MODES: TkinterMode[]
export declare function resolveTkinterMode(input?: {
  env?: Record<string, string | undefined>
  options?: { tkinter?: string }
  display?: { tkinter?: string }
}): TkinterMode
