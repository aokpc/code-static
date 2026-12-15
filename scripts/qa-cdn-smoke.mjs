// 実CDN到達スモーク（開発専用）: node scripts/qa-cdn-smoke.mjs
// qa-browser.mjs の標準手順（中継プロキシ＋証明書エラー無視）で、
// IDEが使う主要CDNへブラウザから実際にfetchできることを確認する。
// HTTPステータスが返れば到達成功とみなす（404等は到達している）。

import { launchQaBrowser } from './qa-browser.mjs'

const URLS = [
  'https://cdn.jsdelivr.net/npm/memfs@4.80.1/package.json',
  'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.js',
  'https://unpkg.com/memfs@4.80.1/package.json',
  'https://open-vsx.org/api/-/search?query=test',
  'https://registry.npmjs.org/memfs/latest',
  'https://downloads.arduino.cc/libraries/library_index.json.gz',
  // ルートはCORSヘッダが無くfetchできないため実ファイルで確認する
  'https://files.pythonhosted.org/packages/d9/5a/e7c31adbe875f2abbb91bd84cf2dc52d792b5a01506781dbcf25c91daf11/six-1.16.0-py2.py3-none-any.whl',
]

const { browser, page } = await launchQaBrowser()
let failed = 0
try {
  await page.goto('about:blank')
  for (const url of URLS) {
    const result = await page.evaluate(async (u) => {
      try {
        // HEAD不可・CORSヘッダ無しのホストがあるためGETでヘッダだけ受ける
        const res = await fetch(u)
        const status = res.status
        await res.body?.cancel()
        return `HTTP ${status}`
      } catch (e) {
        return `ERR ${e.message}`
      }
    }, url)
    if (result.startsWith('ERR')) failed++
    console.log(result.padEnd(12), url)
  }
} finally {
  await browser.close()
}
if (failed > 0) {
  console.error(`CDNスモーク失敗: ${failed}/${URLS.length} 件到達不可`)
  process.exit(1)
}
console.log(`CDNスモーク成功: ${URLS.length} 件すべて到達`)
