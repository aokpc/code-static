export type ArchiveKind = 'vsix' | 'zip' | 'deb'
export declare function archiveKind(path: string): ArchiveKind | null
export declare function zipDestDir(zipPath: string): string
export declare function safeEntryPath(name: string): string | null
