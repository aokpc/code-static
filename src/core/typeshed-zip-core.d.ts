// typeshed-zip-core.js の型宣言。

export interface TypeshedZipEntry {
  /** 展開後サイズ。 */
  size: number
  /** 圧縮後サイズ。 */
  compressedSize: number
  /** 圧縮方式（0=stored、8=deflate）。 */
  method: number
  /** zip先頭から圧縮データ先頭へのオフセット。 */
  dataOffset: number
}

export interface TypeshedZipIndex {
  /**
   * zip内パス（例: 'stdlib/os.pyi'）-> entry。
   * ディレクトリエントリは含まない。
   */
  files: Map<string, TypeshedZipEntry>
  /**
   * ディレクトリのzip内パス（末尾スラッシュなし。ルートは ''）。
   * 明示エントリが無くても親ディレクトリをすべて含む。
   */
  dirs: Set<string>
}

/**
 * zipバイト列から索引を作る。壊れたzip・ZIP64・マルチディスク・
 * 暗号化エントリは例外。
 */
export declare function parseTypeshedZipIndex(
  data: Uint8Array
): TypeshedZipIndex

/**
 * 索引entryの内容を展開する。method 0（stored）/ 8（deflate）のみ対応し、
 * 展開後サイズが entry.size と一致しなければ例外。
 * data は parseTypeshedZipIndex に渡したものと同じzipバイト列。
 */
export declare function inflateTypeshedEntry(
  data: Uint8Array,
  entry: TypeshedZipEntry
): Promise<Uint8Array>
