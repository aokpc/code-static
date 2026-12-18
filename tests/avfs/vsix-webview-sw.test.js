import assert from 'node:assert/strict'
import test from 'node:test'
import { buildVsixFilesWebviewPatch } from '../../src/core/vsix-webview-sw-patch.js'

// Webview用SWへ前置する vsix-files 配信パッチを、偽の
// self / indexedDB で評価して fetch ハンドラの挙動を確認する。
// 実ブラウザでの一覧表示確認はヘッドレスChrome QA（作業報告）側。

const MIME = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' }

function loadPatch({ scope, records }) {
  const listeners = []
  const self = {
    location: { origin: new URL(scope).origin },
    registration: { scope },
    addEventListener: (type, fn) => listeners.push([type, fn])
  }
  let openCalls = 0
  const indexedDB = {
    databases: async () =>
      records == null ? [] : [{ name: 'browser-ide-extensions', version: 1 }],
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
  const patch = buildVsixFilesWebviewPatch(MIME)
  new Function('self', 'indexedDB', patch)(self, indexedDB)
  const handler = listeners.find(([type]) => type === 'fetch')?.[1]
  assert.ok(handler, 'fetch handler registered')
  return {
    openCalls: () => openCalls,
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
