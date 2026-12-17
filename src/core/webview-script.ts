// Webview内スクリプトは独立した .webview.js ファイルで管理し、
// ホスト側TSが Vite の ?raw import で読み込んで HTML へ埋め込む。
// 設定値（i18n文字列等）はこのヘルパーで window.__browserIdeConfig
// へ渡す。スクリプト本体へ文字列補間しないことで、構文・型の
// 検証（tsconfig.webview.json の checkJs）が効く。

/** 設定値を Webview へ渡す script 要素の中身を返す。 */
export function webviewConfigScript(config: unknown): string {
  return `window.__browserIdeConfig = ${
    JSON.stringify(config).replace(/</g, '\\u003c')
  }`
}
