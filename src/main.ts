// エントリポイント。表示言語を決めてから本体（app.ts）を読み込む。
// 日本語パックはVSCodeの初期化前に読み込む必要があるため、
// workbench関連モジュールのimportより先にここで動的importする。
// 設定 code-static.locale の値はlocalStorageへ写してあり（既定ja）、
// 切替時はリロードで反映される。
import { currentLocale, t } from './i18n'
import { installConsoleCapture } from './core/console-channel'
import { cleanLegacyBrowserIdeData } from './core/legacy-cleanup'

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

try {
  document.documentElement.lang = currentLocale()
  const loadingMsg = document.getElementById('loading-msg')
  if (loadingMsg != null) loadingMsg.textContent = t('boot.loading')
  // ?lang=ja|en は初回起動時（保存済み言語が無い場合）のみ適用される
  if (currentLocale() === 'ja') {
    await import('@codingame/monaco-vscode-language-pack-ja')
  }
  await import('./core/app')
  booted = true
} catch (error) {
  showBootError(error)
  throw error
}

export {}
