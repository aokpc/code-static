// avfs-files-core.js の型宣言。

export interface AvfsFilesInfo {
  version: string
  assetPath: string
  bytes: number
  sha256: string
  managedDir: string
}

export interface AvfsManifestFile {
  bytes: number
  sha256: string
}

export interface AvfsManifest {
  version: string
  zipSha256?: string
  files: Record<string, AvfsManifestFile>
}

export declare const AVFS_FILES: AvfsFilesInfo
export declare const AVFS_PYTHON_SHIM_DIR: string
export declare const AVFS_GUEST_DIR: string
export declare const AVFS_PYSIDE6_STUBS_DIR: string

export declare function isAvfsManifestCurrent(
  marker: AvfsManifest | null | undefined
): boolean

export declare function avfsFileAction(options: {
  existingHash: string | null
  markerHash: string | null | undefined
  bundleHash: string
}): 'write' | 'keep' | 'skip-modified'

export declare function isSafeAvfsPath(path: unknown): boolean
export declare const GUEST_STUB_FILES: Record<string, string[]>
