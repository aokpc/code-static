// workspace-open-core.js の型宣言。

export type WorkspaceOpenPlan =
  | { type: 'reveal-folder'; path: string; addFolder: boolean }
  | { type: 'open-file'; path: string }
  | { type: 'notify-missing'; path: string }
  | { type: 'notify-unsupported'; detail: string }

export declare function normalizePath(path: string): string
export declare function pathAliases(path: string): string[]
export declare function isCoveredByFolders(
  path: string,
  folders: readonly string[] | undefined
): boolean
export declare function isCurrentWorkspaceFile(path: string): boolean
export declare function planFolderOpen(
  path: string,
  targetKind: 'directory' | 'file' | 'missing',
  folders: readonly string[] | undefined
): WorkspaceOpenPlan
export declare function planOpenPayload(
  payload: unknown
): WorkspaceOpenPlan | null
export declare function workspaceFileFolders(
  content: string,
  workspaceFilePath: string
): string[] | null
