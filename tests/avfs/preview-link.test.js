// preview系URL判定（src/preview/preview-link-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePreviewLink } from '../../src/preview/preview-link-core.js'

const HOST = 'https://code-static-prev-host.pages.dev/'
const IDE = 'https://code-static.pages.dev/'
const options = { hostUrls: [HOST], ideBaseUrl: IDE }

test('別オリジンホストのpreview URLを拾う', () => {
  assert.deepEqual(
    parsePreviewLink(`${HOST}preview/abc123/index.html`, options),
    { mode: 'host', id: 'abc123', url: `${HOST}preview/abc123/index.html` }
  )
  assert.equal(parsePreviewLink(`${HOST}preview/abc123`, options)?.id, 'abc123')
})

test('同一オリジンのpreview URLを拾う（サブパス配信含む）', () => {
  assert.equal(
    parsePreviewLink(`${IDE}preview/xyz/`, options)?.mode,
    'same'
  )
  const gh = { hostUrls: [HOST], ideBaseUrl: 'https://aokpc.github.io/code-static/' }
  assert.equal(
    parsePreviewLink('https://aokpc.github.io/code-static/preview/xyz/a.html', gh)?.id,
    'xyz'
  )
  // ベースパス外のpreviewは対象外
  assert.equal(
    parsePreviewLink('https://aokpc.github.io/preview/xyz/', gh),
    null
  )
})

test('設定変更前の既定ホストも拾い、空・不正なhostUrlは無視する', () => {
  const custom = {
    hostUrls: ['https://example.com/prev', HOST, '', 'not a url'],
    ideBaseUrl: IDE
  }
  assert.equal(
    parsePreviewLink('https://example.com/prev/preview/id1/', custom)?.mode,
    'host'
  )
  assert.equal(parsePreviewLink(`${HOST}preview/id1/`, custom)?.mode, 'host')
})

test('通常リンク・import転送・不正形式は対象外', () => {
  assert.equal(parsePreviewLink('https://example.com/preview/abc/', options), null)
  assert.equal(parsePreviewLink(`${HOST}index.html#import=xyz`, options), null)
  assert.equal(parsePreviewLink(`${HOST}preview/`, options), null)
  assert.equal(parsePreviewLink(`${HOST}preview/a b/`, options), null)
  assert.equal(parsePreviewLink('javascript:alert(1)', options), null)
  assert.equal(parsePreviewLink('not a url', options), null)
  assert.equal(
    parsePreviewLink('https://user:pass@code-static-prev-host.pages.dev/preview/abc/', options),
    null
  )
})
