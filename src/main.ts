// エントリポイント。表示言語を決めてから本体（app.ts）を読み込む。
// 日本語パックはVSCodeの初期化前に読み込む必要があるため、
// workbench関連モジュールのimportより先にここで動的importする。
// 設定 browser-ide.locale の値はlocalStorageへ写してあり（既定ja）、
// 切替時はリロードで反映される。
const LOCALE_STORAGE_KEY = 'browser-ide.locale'

function showBootError(error: unknown): void {
  const loading = document.getElementById('loading')
  const message = document.getElementById('loading-msg')
  if (loading == null || message == null) return
  loading.classList.remove('done')
  const detail = error instanceof Error ? error.message : String(error)
  message.textContent =
    `起動に失敗しました: ${detail}` +
    '（再読み込みしても直らない場合は、ネットワーク接続とブラウザの対応状況を確認してください）'
  if (document.getElementById('loading-reload') == null) {
    const button = document.createElement('button')
    button.id = 'loading-reload'
    button.textContent = '再読み込み'
    button.addEventListener('click', () => window.location.reload())
    loading.appendChild(button)
  }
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
  const locale = localStorage.getItem(LOCALE_STORAGE_KEY) ?? 'ja'
  if (locale === 'ja') {
    await import('@codingame/monaco-vscode-language-pack-ja')
  }
  await import('./core/app')
  booted = true
} catch (error) {
  showBootError(error)
  throw error
}

export {}
