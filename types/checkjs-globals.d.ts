// checkJs（tsconfig.checkjs.json）専用のグローバル宣言。
// 本体tsconfigのincludeには入らない。

/** viteプラグインがビルド時に差し替えるSWプレースホルダ */
declare const __BROWSER_IDE_PRECACHE__: string[]
declare const __BROWSER_IDE_TOOLCHAIN__: string[]
declare const __BROWSER_IDE_MIME__: Record<string, string>

/** preview-host/mime.js が定義するグローバル */
// PreviewMime / PreviewHostConfig は preview-host/mime.js・config.js
// 自体がcheckJs対象に含まれ定義されるため、ここでは宣言しない
