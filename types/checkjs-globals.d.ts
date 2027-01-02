// checkJs（tsconfig.checkjs.json）専用のグローバル宣言。
// 本体tsconfigのincludeには入らない。

/** viteプラグインがビルド時に差し替えるSWプレースホルダ */
declare const __CODE_STATIC_PRECACHE__: string[]
declare const __CODE_STATIC_TOOLCHAIN__: string[]
declare const __CODE_STATIC_MIME__: Record<string, string>
declare const __CODE_STATIC_MANIFEST_HASHES__: Record<string, string>
/** src/core/opfs-cache-core.js の注入（型は opfs-cache-core.d.ts 参照） */
declare const __CODE_STATIC_OPFS_CORE__: {
  createOpfsCacheStore: (options?: object) => {
    probe: () => Promise<boolean>
    resetHandles: () => void
    readIndex: () => Promise<{ format: number; entries: Record<string, any> }>
    removeEntries: (keys: string[]) => Promise<string[]>
    hasObject: (sha256: string, bytes?: number) => Promise<boolean>
    getObjectFile: (sha256: string) => Promise<File | null>
    gc: (options?: object) => Promise<object>
  }
  sha256Hex: (data: ArrayBuffer) => Promise<string>
}

/** preview-host/mime.js が定義するグローバル */
// PreviewMime / PreviewHostConfig は preview-host/mime.js・config.js
// 自体がcheckJs対象に含まれ定義されるため、ここでは宣言しない
