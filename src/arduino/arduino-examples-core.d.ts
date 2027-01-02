// arduino-examples-core.js の型宣言。

export interface ArduinoExampleCatalogEntry {
  /** 表示名（スケッチ名）。 */
  name: string
  /** 同梱ライブラリ名。省略時は公式example。 */
  library?: string
  /** 公式exampleの分類（01.Basics等）。 */
  category?: string
  /** 説明文のi18nキー（PlainMessageKey）。 */
  descriptionKey: string
  /** 取得URL（タグ固定CDN）。 */
  url: string
  /** コンパイルに必要な未同梱ライブラリ名。 */
  requiresLibrary?: string
}

export declare const ARDUINO_EXAMPLE_CATALOG: ArduinoExampleCatalogEntry[]
