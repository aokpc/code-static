// メッセージカタログと表示言語の解決。
//
// 表示言語は起動時に一度だけ決まる（言語パックもmanifestの表示名も
// workbench初期化前に確定するため）。解決順:
// 1. localStorage 'code-static.locale'（設定 code-static.locale の写し）
// 2. URLパラメータ ?lang=ja|en（初回起動時のみ。localStorageへ写し、
//    sessionStorageに印を付けてsetup/core側でsettings.jsonへ反映する。
//    既存ユーザーの明示設定がある場合はsetup側でそちらへ戻す）
// 3. 既定 'ja'
// 設定変更時はcore拡張がlocalStorageへ写してリロードを案内する
// （既存挙動）。リロード後はこのモジュールも新しい言語で解決される。
import { ja, type MessageKey } from './messages.ja'
import { en } from './messages.en'

export type Locale = 'ja' | 'en'
export type { MessageKey }

export const LOCALE_STORAGE_KEY = 'code-static.locale'
/** ?lang= を初回適用した印（sessionStorage。settings反映後に消す） */
export const URL_LOCALE_SESSION_KEY = 'code-static.locale.fromUrl'

const catalogs = { ja, en } as const

function isLocale(value: string | null): value is Locale {
  return value === 'ja' || value === 'en'
}

let overrideLocale: Locale | null = null

function resolveLocale(): Locale {
  if (typeof window === 'undefined') return 'ja'
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    if (isLocale(stored)) return stored
    const fromUrl = new URLSearchParams(window.location.search).get('lang')
    if (isLocale(fromUrl)) {
      // 初回起動時のみ: 以後は通常の設定として扱う
      window.localStorage.setItem(LOCALE_STORAGE_KEY, fromUrl)
      window.sessionStorage.setItem(URL_LOCALE_SESSION_KEY, fromUrl)
      return fromUrl
    }
  } catch {
    // localStorage不可（プライベートモード等）は既定で起動する
  }
  return 'ja'
}

const resolvedLocale: Locale = resolveLocale()

export function currentLocale(): Locale {
  return overrideLocale ?? resolvedLocale
}

/** Worker等、URL/localStorageを持たない文脈へ言語を渡すための上書き。 */
export function setLocaleOverride(locale: Locale | null): void {
  overrideLocale = locale
}

/** ?lang= で初回適用された言語（settings.json未反映ならその値、無ければnull）。 */
export function urlAppliedLocale(): Locale | null {
  if (typeof window === 'undefined') return null
  try {
    const value = window.sessionStorage.getItem(URL_LOCALE_SESSION_KEY)
    return isLocale(value) ? value : null
  } catch {
    return null
  }
}

export function clearUrlAppliedLocale(): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(URL_LOCALE_SESSION_KEY)
  } catch {
    // 無視
  }
}

type ParamNames<S extends string> =
  S extends `${string}{${infer Name}}${infer Rest}`
    ? Name | ParamNames<Rest>
    : never

type ParamsFor<K extends MessageKey> = Record<
  ParamNames<(typeof ja)[K]>,
  string | number
>

/** {param} を含まないキー（変数経由で t(key) と呼べる）。 */
export type PlainMessageKey = {
  [K in MessageKey]: ParamNames<(typeof ja)[K]> extends never ? K : never
}[MessageKey]

/**
 * カタログからメッセージを引く。{name} はparamsで置換する。
 * パラメータの有無・名前はjaカタログの文字列型から型検査される。
 */
export function t<K extends MessageKey>(
  key: K,
  ...args: ParamNames<(typeof ja)[K]> extends never ? [] : [ParamsFor<K>]
): string {
  const template: string = catalogs[currentLocale()][key] ?? ja[key] ?? key
  const params = (args[0] ?? {}) as Record<string, string | number>
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole
  )
}
