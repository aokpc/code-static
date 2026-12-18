// initial-files-core.js の型宣言。

export interface InitialFile {
  assetPath: string
  fileName: string
  bytes: number
  sha256: string
  /** 追加世代。完了済み世代以下のファイルは再配布しない。 */
  since: number
}

export declare const INITIAL_FILES: readonly InitialFile[]

export declare const INITIAL_FILES_VERSION: number

export declare function initialFilesToDownload(options: {
  completedVersion: number
  existingFileNames: Iterable<string>
}): InitialFile[]
