// 部品カタログと@wokwi/elementsバンドルの遅延取得（共有）。
//
// diagram.jsonエディターとエミュレーター部品ビューで、部品サイズ・
// ピン座標の単一定義と画像バンドルの取得・SHA-256照合を共有する。
// バンドル（MIT、bundle.min.js約446KB）は必要になった時にCDNから
// 遅延取得し、照合後にwebviewへ渡す。使わないユーザーには
// ダウンロードさせない。取得できない場合（オフライン等）は
// webview側が自前描画へフォールバックする。

import { fetchBytesCapped, verifySha256 } from '../core/integrity'
import { WOKWI_ELEMENTS_BUNDLE_URL } from '../core/toolchain'
import partCatalogScript from './part-catalog.webview.js?raw'

/** @wokwi/elements bundle.min.js（1.9.2）のSHA-256。 */
const WOKWI_ELEMENTS_SHA256 =
  'ed4d37538924828fe78aa3163ee98130ecc1d7bdc533575dbf127383317605b0'

let elementsScriptPromise: Promise<string | null> | null = null

/**
 * 部品画像バンドルを取得してSHA-256照合する（プロセス内で1回だけ）。
 * 失敗時はnullを返し、webview側は自前描画のままにする。
 * SWツールチェーンキャッシュ対象のため、2回目以降はオフラインでも
 * 取得できる。
 */
export function loadElementsScript(
  log?: (message: string) => void
): Promise<string | null> {
  elementsScriptPromise ??= (async () => {
    try {
      const bytes = await fetchBytesCapped(
        WOKWI_ELEMENTS_BUNDLE_URL,
        2 * 1024 * 1024,
        '@wokwi/elements'
      )
      await verifySha256(bytes, WOKWI_ELEMENTS_SHA256, '@wokwi/elements')
      return new TextDecoder().decode(bytes)
    } catch (error) {
      // 無言で自前描画へ落とさず、理由をログへ残す（Safariの
      // require-corp等で取得が弾かれた場合の切り分け用）
      const message = error instanceof Error ? error.message : String(error)
      log?.(`@wokwi/elements取得失敗: ${message}`)
      console.warn('@wokwi/elements取得失敗', error)
      // 次回開いた時に再試行できるようキャッシュを捨てる
      elementsScriptPromise = null
      return null
    }
  })()
  return elementsScriptPromise
}

/**
 * webviewへ埋め込む部品カタログ定義（pinMap / rowPins / CATALOG）。
 * サイズとピン座標は@wokwi/elements 1.9.2のpinInfo実測値
 * （部品左上原点）。画像表示とピン位置はこの単一定義を共有する。
 */
export const PART_CATALOG_JS: string = partCatalogScript
