// Webview内スクリプト（*.webview.js）のcheckJs用グローバル宣言。
// ホスト側TSの型検査にも含まれるが、実体はWebview側にのみある。

interface VsCodeWebviewApi {
  postMessage(message: unknown): void
  getState(): unknown
  setState(state: unknown): void
}

declare function acquireVsCodeApi(): VsCodeWebviewApi

interface Window {
  /** ホストがwebviewConfigScriptで渡す設定値（i18n文字列等） */
  __browserIdeConfig: Record<string, any>
  /** 表示タブ直接接続口（display-tab.tsがtopへ設置） */
  CATALOG: Record<string, any>
  rowPins: (names: string[], w: number, h: number) => Record<string, any>
  __browserIdeDisplayHost?: {
    attach(canvas: HTMLCanvasElement): boolean
  }
}

/** 部品カタログ（part-catalog.webview.jsが定義） */
declare const CATALOG: Record<string, any>

interface Document {
  getElementById(elementId: string): any
}

declare const rowPins: Window['rowPins']
