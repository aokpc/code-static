// pyside6-mode.js の型宣言。
export type PySide6Mode = 'disabled' | 'shim' | 'native'
export declare const PYSIDE6_MODES: PySide6Mode[]
export declare function resolvePySide6Mode(input?: {
  env?: Record<string, string | undefined>
  options?: { pyside6?: string }
  display?: { pyside6?: string }
}): PySide6Mode
