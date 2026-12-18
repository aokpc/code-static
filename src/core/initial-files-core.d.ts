// initial-files-core.js の型宣言。

export interface InitialFile {
  assetPath: string
  fileName: string
  bytes: number
  sha256: string
}

export declare const INITIAL_FILES: readonly InitialFile[]

export declare function initialFilesToDownload(options: {
  completed: boolean
  existingFileNames: Iterable<string>
}): InitialFile[]
