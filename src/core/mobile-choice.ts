// スマホ版2種（軽量版 /mobile と workbench版 /mobile-workbench）の
// 選択記憶。利用者がどちらを使ったかをlocalStorageへ残し、小画面
// 誘導通知の既定（先頭ボタン）にする。強制遷移はしない。
export type MobileVariant = 'light' | 'workbench'

const PREFERRED_KEY = 'code-static.mobilePreferred'

export function preferredMobileVariant(): MobileVariant | null {
  try {
    const value = localStorage.getItem(PREFERRED_KEY)
    return value === 'light' || value === 'workbench' ? value : null
  } catch {
    return null
  }
}

export function rememberMobileVariant(variant: MobileVariant): void {
  try {
    localStorage.setItem(PREFERRED_KEY, variant)
  } catch {
    // localStorage不可環境では記憶なしで続行する
  }
}

export function mobileVariantUrl(variant: MobileVariant): URL {
  return new URL(
    variant === 'light' ? 'mobile.html' : 'mobile-workbench.html',
    window.location.href
  )
}
