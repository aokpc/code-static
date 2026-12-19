// LSPサーバ起動側（pyright.ts / pyside6-stubs.ts）が読む設定の差し替え口。
//
// IDE本体では registerLspServer が vscode.workspace.getConfiguration 経由の
// reader を登録する。スマホ版（/mobile）は workbench を初期化しないため
// reader を登録せず、既定値（typeCheckingMode=standard、PySide6=disabled）
// で起動する。これにより pyright.ts が vscode を静的 import せずに済む。

export type LspConfigReader = (
  section: string,
  key: string,
  fallback: string
) => string

let reader: LspConfigReader | null = null

export function setLspConfigReader(next: LspConfigReader | null): void {
  reader = next
}

export function readLspConfig(
  section: string,
  key: string,
  fallback: string
): string {
  try {
    return reader?.(section, key, fallback) ?? fallback
  } catch {
    return fallback
  }
}
