// エントリポイント。表示言語を決めてから本体（app.ts）を読み込む。
// 日本語パックはVSCodeの初期化前に読み込む必要があるため、
// workbench関連モジュールのimportより先にここで動的importする。
// 設定 code-static.locale の値はlocalStorageへ写してあり（既定ja）、
// 切替時はリロードで反映される。
import { currentLocale, t } from './i18n'
import { installConsoleCapture } from './core/console-channel'
import { cleanLegacyBrowserIdeData } from './core/legacy-cleanup'
import { sabSupported } from './shell/stdin-channel'

// 旧名（browser-ide）時代のブラウザ内データを削除する（移行なし・
// リセット決定。失敗しても起動を妨げない）
cleanLegacyBrowserIdeData()

// ページ上のconsole・全エラーを出力チャンネル「console」へ転送する。
// 起動中のエラーも拾うため、workbench読み込みより先に仕掛ける
installConsoleCapture()

function showBootError(error: unknown): void {
  const loading = document.getElementById('loading')
  const message = document.getElementById('loading-msg')
  if (loading == null || message == null) return
  loading.classList.remove('done')
  const detail = error instanceof Error ? error.message : String(error)
  message.textContent = t('boot.failed', { detail })
  if (document.getElementById('loading-reload') == null) {
    const button = document.createElement('button')
    button.id = 'loading-reload'
    button.textContent = t('boot.reload')
    button.addEventListener('click', () => window.location.reload())
    loading.appendChild(button)
  }
  const recovery = document.getElementById('loading-recovery')
  if (recovery != null) recovery.hidden = false
}

// 起動完了前の未処理Promise拒否・エラーでローディング画面のまま
// 止まらないようにする（起動後はコンソールへ出すだけ）
let booted = false
window.addEventListener('unhandledrejection', (event) => {
  if (!booted) showBootError(event.reason)
})
window.addEventListener('error', (event) => {
  if (!booted) showBootError(event.error ?? event.message)
})

const LEGACY_VERSION_URL = 'https://aokpc.github.io/code-static/'

/**
 * SAB未対応時はIDEを起動せず旧版案内画面で止める（2026-12-17決定:
 * 新版はSAB必須、互換経路は残さない）。ただし初回訪問では
 * coi-serviceworkerの登録→リロードで隔離が成立してSABが使える
 * ようになるため、隔離未成立かつSWリロード試行が残っている間は
 * リロードを待つ（案内を先に出すと使える環境でも旧版へ誘導して
 * しまう）。隔離成立済みでSAB不可、SW不可、試行上限到達の
 * いずれかなら即案内する。
 */
async function waitForSabOrShowLegacyGuidance(): Promise<boolean> {
  if (sabSupported()) return true
  const coiReloadPending = (): boolean => {
    if (window.crossOriginIsolated) return false
    if (!window.isSecureContext || !('serviceWorker' in navigator)) return false
    try {
      const parsed = JSON.parse(
        sessionStorage.getItem('code-static-coi-reloaded') ?? 'null'
      ) as { count?: unknown } | null
      if (parsed != null && typeof parsed.count === 'number' && parsed.count >= 3) {
        return false
      }
    } catch {
      // sessionStorage不可でもリロード待ちは試みる
    }
    return true
  }
  if (coiReloadPending()) {
    // SW登録・有効化・リロード完了を待つ。リロードが起きれば
    // この文書自体が破棄され、次文書で再判定される
    await new Promise((resolve) => setTimeout(resolve, 15000))
    if (sabSupported()) return true
  }
  const loading = document.getElementById('loading')
  const message = document.getElementById('loading-msg')
  if (loading != null && message != null) {
    loading.classList.remove('done')
    const bar = loading.querySelector('.bar')
    if (bar instanceof HTMLElement) bar.style.display = 'none'
    message.textContent = t('sabUnsupported.warning')
    if (document.getElementById('loading-legacy-link') == null) {
      const link = document.createElement('a')
      link.id = 'loading-legacy-link'
      link.href = LEGACY_VERSION_URL
      link.textContent = t('sabUnsupported.openLegacy')
      link.style.cssText = 'color:#4daafc;font-size:15px'
      loading.appendChild(link)
    }
    const recovery = document.getElementById('loading-recovery')
    if (recovery != null) recovery.hidden = true
  }
  return false
}

try {
  document.documentElement.lang = currentLocale()
  const loadingMsg = document.getElementById('loading-msg')
  if (loadingMsg != null) loadingMsg.textContent = t('boot.loading')
  if (!(await waitForSabOrShowLegacyGuidance())) {
    // SAB未対応: 旧版案内画面のまま止める（IDEは起動しない）
    booted = true
  } else {
  // ?lang=ja|en は初回起動時（保存済み言語が無い場合）のみ適用される
  if (currentLocale() === 'ja') {
    await import('@codingame/monaco-vscode-language-pack-ja')
  }
  await import('./core/app')
  booted = true
  }
} catch (error) {
  showBootError(error)
  throw error
}

export {}
