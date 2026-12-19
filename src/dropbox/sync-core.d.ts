// sync-core.js の型宣言。
export const DROPBOX_EXCLUDE_DIRS: Set<string>
export const DBIGNORE_NAME: string
export interface DbignoreRule {
  negated: boolean
  dirOnly: boolean
  regex: RegExp
}
export function parseDbignore(text: string): DbignoreRule[]
export function isDbignored(rel: string, rules: DbignoreRule[]): boolean
export function dropboxContentHash(bytes: Uint8Array): Promise<string>
export type DropboxSyncActionType =
  | 'upload'
  | 'download'
  | 'deleteLocal'
  | 'deleteRemote'
  | 'bothChanged'
  | 'conflict'
  | 'none'
export interface DropboxSyncAction {
  rel: string
  type: DropboxSyncActionType
}
export function planDropboxSync(input: {
  local: Map<string, { hash: string }>
  remote: Map<string, { rev: string; contentHash?: string }>
  baseline: Record<
    string,
    { rev: string; contentHash: string; localHash: string }
  >
  rules: DbignoreRule[]
  mode: 'sync' | 'save'
}): { actions: DropboxSyncAction[]; preserved: string[] }
