import assert from 'node:assert/strict'
import test from 'node:test'
import { buildVsixFilesWebviewPatch } from '../../src/core/vsix-webview-sw-patch.js'

// Webview用SWへ前置する vsix-files 配信パッチを、偽の
// self / indexedDB で評価して fetch ハンドラの挙動を確認する。
// 実ブラウザでの一覧表示確認はヘッドレスChrome QA（作業報告）側。

const MIME = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }

function loadPatch({ scope, records, upstream }) {
  const listeners = []
  const self = {
    location: { origin: new URL(scope).origin },
    registration: { scope },
    addEventListener: (type, fn) => listeners.push([type, fn])
  }
  let openCalls = 0
  const indexedDB = {
    databases: async () =>
      records == null ? [] : [{ name: 'code-static-extensions', version: 1 }],
    open: () => {
      openCalls++
      const req = {}
      queueMicrotask(() => {
        req.result = {
          objectStoreNames: { contains: (name) => name === 'vsix' },
          onversionchange: null,
          close() {},
          transaction: () => ({
            objectStore: () => ({
              get: (id) => {
                const getReq = {}
                queueMicrotask(() => {
                  getReq.result = records?.[id]
                  getReq.onsuccess?.()
                })
                return getReq
              }
            })
          })
        }
        req.onsuccess?.()
      })
      return req
    }
  }
  const fetchCalls = []
  const fakeFetch = async (url, init) => {
    fetchCalls.push([url, init])
    if (upstream == null) throw new Error('no upstream in test')
    return upstream(url, init)
  }
  const cacheStore = new Map()
  const caches = {
    open: async () => ({
      match: async (url) => cacheStore.get(url)?.clone(),
      put: async (url, res) => cacheStore.set(url, res)
    })
  }
  const patch = buildVsixFilesWebviewPatch(MIME)
  new Function('self', 'indexedDB', 'fetch', 'caches', patch)(
    self,
    indexedDB,
    fakeFetch,
    caches
  )
  const handler = listeners.find(([type]) => type === 'fetch')?.[1]
  assert.ok(handler, 'fetch handler registered')
  return {
    openCalls: () => openCalls,
    fetchCalls: () => fetchCalls,
    async fetch(url, method = 'GET') {
      let responsePromise = null
      handler({
        request: { url, method },
        respondWith: (p) => {
          responsePromise = p
        }
      })
      return responsePromise == null ? null : await responsePromise
    }
  }
}

const records = {
  'adamraichu.zip-viewer': {
    id: 'adamraichu.zip-viewer',
    files: [
      { path: 'dist/ZipEditor.js', data: new TextEncoder().encode('editor-js') },
      { path: 'media/ZipEditor.css', data: new TextEncoder().encode('editor-css') }
    ]
  }
}

test('vsix webview SW: スコープ直下のvsix-filesを正しいMIMEで返す', async () => {
  const sw = loadPatch({ scope: 'https://example.com/code-static/assets/', records })
  const res = await sw.fetch(
    'https://example.com/code-static/vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js'
  )
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(await res.text(), 'editor-js')
  const css = await sw.fetch(
    'https://example.com/code-static/vsix-files/adamraichu.zip-viewer/media/ZipEditor.css'
  )
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
})

test('vsix webview SW: 対象外パス・他オリジン・POSTは横取りしない', async () => {
  const sw = loadPatch({ scope: 'https://example.com/assets/', records })
  // プレビュー配下等、スコープ直下でない vsix-files セグメントは対象外
  assert.equal(
    await sw.fetch('https://example.com/preview/x/vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js'),
    null
  )
  assert.equal(
    await sw.fetch('https://other.example/vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js'),
    null
  )
  assert.equal(
    await sw.fetch('https://example.com/vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js', 'POST'),
    null
  )
})

test('vsix webview SW: 無いファイルは404、DB未作成時はopenしない', async () => {
  const sw = loadPatch({ scope: 'https://example.com/assets/', records })
  const res = await sw.fetch('https://example.com/vsix-files/adamraichu.zip-viewer/dist/nope.js')
  assert.equal(res.status, 404)

  const empty = loadPatch({ scope: 'https://example.com/assets/', records: null })
  const res2 = await empty.fetch(
    'https://example.com/vsix-files/adamraichu.zip-viewer/dist/ZipEditor.js'
  )
  assert.equal(res2.status, 404)
  assert.equal(empty.openCalls(), 0)
})

test('vsix webview SW: ギャラリー資源（open-vsx unpkg）を正MIME・CORPで中継しキャッシュする', async () => {
  const sw = loadPatch({
    scope: 'https://example.com/assets/',
    records,
    upstream: async () =>
      new Response('gallery-js', {
        status: 200,
        headers: { 'content-type': 'text/plain;charset=utf-8' }
      })
  })
  const url =
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js'
  const res = await sw.fetch(url)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(await res.text(), 'gallery-js')
  assert.equal(sw.fetchCalls().length, 1)
  assert.equal(sw.fetchCalls()[0][1].mode, 'cors')
  assert.equal(sw.fetchCalls()[0][1].credentials, 'omit')
  // 2回目はCache Storageから返り、上流へは行かない
  const res2 = await sw.fetch(url)
  assert.equal(res2.status, 200)
  assert.equal(await res2.text(), 'gallery-js')
  assert.equal(sw.fetchCalls().length, 1)
})

test('vsix webview SW: ギャラリー中継はopen-vsx unpkg配下GET/HEADのみ', async () => {
  const sw = loadPatch({
    scope: 'https://example.com/assets/',
    records,
    upstream: async () => new Response('x', { status: 200 })
  })
  // unpkg配下でないopen-vsxパス、他オリジン、POSTは横取りしない
  assert.equal(
    await sw.fetch('https://open-vsx.org/vscode/gallery/adamraichu/zip-viewer/latest'),
    null
  )
  assert.equal(
    await sw.fetch('https://other.example/vscode/unpkg/a/b/1.0.0/extension/x.js'),
    null
  )
  assert.equal(
    await sw.fetch(
      'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js',
      'POST'
    ),
    null
  )
  assert.equal(sw.fetchCalls().length, 0)
})

test('vsix webview SW: ギャラリー取得失敗は502、上流404はそのまま返す', async () => {
  const failing = loadPatch({
    scope: 'https://example.com/assets/',
    records,
    upstream: async () => {
      throw new Error('network down')
    }
  })
  const res = await failing.fetch(
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js'
  )
  assert.equal(res.status, 502)
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')

  const notFound = loadPatch({
    scope: 'https://example.com/assets/',
    records,
    upstream: async () =>
      new Response('nope', {
        status: 404,
        headers: { 'content-type': 'text/plain;charset=utf-8' }
      })
  })
  const res2 = await notFound.fetch(
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/nope.js'
  )
  assert.equal(res2.status, 404)
})
