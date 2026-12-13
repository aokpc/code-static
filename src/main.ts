// エントリポイント。表示言語を決めてから本体（app.ts）を読み込む。
// 日本語パックはVSCodeの初期化前に読み込む必要があるため、
// workbench関連モジュールのimportより先にここで動的importする。
// 設定 browser-ide.locale の値はlocalStorageへ写してあり（既定ja）、
// 切替時はリロードで反映される。
const LOCALE_STORAGE_KEY = 'browser-ide.locale'

const locale = localStorage.getItem(LOCALE_STORAGE_KEY) ?? 'ja'
if (locale === 'ja') {
  await import('@codingame/monaco-vscode-language-pack-ja')
}
await import('./app')

export {}
