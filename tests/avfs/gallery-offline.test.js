import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  galleryResourceUrl,
  mergeGalleryExtensionRefs,
  parseGalleryLocation,
  splitExtensionId,
  vsixEntryResourcePath
} from '../../src/core/gallery-offline-core.js'

// ギャラリーWeb拡張のオフライン対応:
// - gallery-offline-core.js の純粋ロジック（列挙・URL生成）
// - 本体SW（public/coi-serviceworker.js）のギャラリー資源
//   cache-first分岐とactivate時掃除を、偽のself/caches/fetch/
//   indexedDBで評価して確認する

test('gallery core: ID分割とlocation解析', () => {
  assert.deepEqual(splitExtensionId('adamraichu.zip-viewer'), {
    publisher: 'adamraichu',
    name: 'zip-viewer'
  })
  assert.equal(splitExtensionId('nodot'), null)
  assert.equal(splitExtensionId('.name'), null)
  assert.deepEqual(
    parseGalleryLocation(
      'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension'
    ),
    { publisher: 'adamraichu', name: 'zip-viewer', version: '3.18.0' }
  )
  assert.equal(
    parseGalleryLocation('https://example.com/vsix-files/a.b'),
    null
  )
  assert.equal(parseGalleryLocation('(不明)'), null)
})

test('gallery core: 資源URLとVSIXエントリの対応', () => {
  const ref = {
    id: 'adamraichu.zip-viewer',
    publisher: 'adamraichu',
    name: 'zip-viewer',
    version: '3.18.0'
  }
  assert.equal(
    galleryResourceUrl(ref, 'dist/ZipEditor.js'),
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js'
  )
  assert.equal(
    galleryResourceUrl(ref, 'media/my icon.png'),
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/media/my%20icon.png'
  )
  assert.equal(vsixEntryResourcePath('extension/package.json'), 'package.json')
  assert.equal(vsixEntryResourcePath('extension/dist/x.js'), 'dist/x.js')
  assert.equal(vsixEntryResourcePath('extension.vsixmanifest'), null)
  assert.equal(vsixEntryResourcePath('[Content_Types].xml'), null)
  assert.equal(vsixEntryResourcePath('extension/'), null)
  assert.equal(vsixEntryResourcePath('extension/../evil.js'), null)
})

test('gallery core: 記録とバックアップの統合・除外', () => {
  const galleryLoc = (pub, name, version) =>
    `https://open-vsx.org/vscode/unpkg/${pub}/${name}/${version}/extension`
  const records = [
    // ギャラリーWeb拡張（対象）
    { id: 'pub.web', version: '1.0.0', location: galleryLoc('pub', 'web', '1.0.0') },
    // 手動VSIX（除外）
    {
      id: 'pub.manual',
      version: '2.0.0',
      location: 'https://example.com/vsix-files/pub.manual'
    },
    // ギャラリー変換済みNode拡張の残存記録（storedIdsで除外）
    { id: 'pub.node', version: '3.0.0', location: galleryLoc('pub', 'node', '3.0.0') },
    // 不明な入手元（除外）
    { id: 'pub.other', version: '1.0.0', location: 'file:///tmp/x' }
  ]
  const backups = [
    // 記録にある分は記録のバージョンを優先する
    { id: 'Pub.Web', version: '0.9.0', location: galleryLoc('pub', 'web', '0.9.0') },
    // 記録から消えた分はバックアップから拾う
    { id: 'pub.lost', version: '1.2.3', location: galleryLoc('pub', 'lost', '1.2.3') }
  ]
  const refs = mergeGalleryExtensionRefs(records, backups, ['pub.node'])
  assert.deepEqual(refs, [
    { id: 'pub.lost', publisher: 'pub', name: 'lost', version: '1.2.3' },
    { id: 'pub.web', publisher: 'pub', name: 'web', version: '1.0.0' }
  ])
})

// ---- 本体SWハーネス ----

const SW_SOURCE = readFileSync(
  new URL('../../public/coi-serviceworker.js', import.meta.url),
  'utf8'
)
const MIME = {
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  png: 'image/png'
}
const GALLERY_CACHE = 'code-static-gallery-extensions-v1'

function loadSw({ upstream, databases = {} } = {}) {
  const listeners = new Map()
  const self = {
    navigator: {
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0 Safari/537.36'
    },
    location: { origin: 'https://example.com', href: 'https://example.com/' },
    registration: { scope: 'https://example.com/' },
    addEventListener: (type, fn) => listeners.set(type, fn),
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => [],
      get: async () => null
    }
  }
  const cacheStores = new Map()
  const cacheFor = (name) => {
    if (!cacheStores.has(name)) cacheStores.set(name, new Map())
    const store = cacheStores.get(name)
    const keyOf = (key) => (typeof key === 'string' ? key : key.url)
    return {
      match: async (key) => {
        const hit = store.get(keyOf(key))
        return hit == null
          ? undefined
          : new Response(hit.body.slice(0), {
              status: hit.status,
              headers: hit.headers
            })
      },
      put: async (key, response) => {
        store.set(keyOf(key), {
          status: response.status,
          headers: [...response.headers.entries()],
          body: await response.arrayBuffer()
        })
      },
      delete: async (key) => store.delete(keyOf(key)),
      keys: async () => [...store.keys()].map((url) => ({ url }))
    }
  }
  const caches = {
    open: async (name) => cacheFor(name),
    keys: async () => [...cacheStores.keys()],
    delete: async (name) => cacheStores.delete(name)
  }
  const fetchCalls = []
  const fakeFetch = async (url, init) => {
    fetchCalls.push([url, init])
    if (upstream == null) throw new Error('no upstream in test')
    return upstream(url, init)
  }
  const indexedDB = {
    databases: async () =>
      Object.keys(databases).map((name) => ({ name, version: 1 })),
    open: (name) => {
      const req = {}
      queueMicrotask(() => {
        const stores = databases[name] ?? {}
        req.result = {
          objectStoreNames: {
            contains: (store) => store in stores
          },
          close() {},
          transaction: (store) => ({
            objectStore: () => {
              const data = stores[store] ?? { keys: [], values: [] }
              const make = (result) => {
                const r = { result }
                queueMicrotask(() => r.onsuccess?.())
                return r
              }
              return {
                getAllKeys: () => make(data.keys),
                getAll: () => make(data.values)
              }
            }
          })
        }
        req.onsuccess?.()
      })
      return req
    }
  }
  new Function(
    'self',
    'caches',
    'fetch',
    'indexedDB',
    '__CODE_STATIC_PRECACHE__',
    '__CODE_STATIC_TOOLCHAIN__',
    '__CODE_STATIC_MIME__',
    SW_SOURCE
  )(self, caches, fakeFetch, indexedDB, [], [], MIME)
  return {
    fetchCalls: () => fetchCalls,
    cacheUrls: (name) => [...(cacheStores.get(name)?.keys() ?? [])],
    async seedCache(name, url, body = 'seeded') {
      await cacheFor(name).put(url, new Response(body, { status: 200 }))
    },
    async fetch(url, { method = 'GET', mode = 'cors' } = {}) {
      let responsePromise = null
      listeners.get('fetch')({
        request: {
          url,
          method,
          mode,
          cache: 'default',
          destination: '',
          referrer: '',
          headers: new Headers()
        },
        clientId: '',
        respondWith: (p) => {
          responsePromise = p
        },
        waitUntil: () => {}
      })
      return responsePromise == null ? null : await responsePromise
    },
    async activate() {
      let done = null
      listeners.get('activate')({
        waitUntil: (p) => {
          done = p
        }
      })
      await done
    }
  }
}

const EXT_JS =
  'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/dist/ZipEditor.js'

test('gallery SW: cache-firstで保存し、MIMEを付け直して返す', async () => {
  const sw = loadSw({
    upstream: async () =>
      new Response('gallery-js', {
        status: 200,
        headers: {
          'content-type': 'text/plain;charset=utf-8',
          vary: 'Accept-Encoding'
        }
      })
  })
  const res = await sw.fetch(EXT_JS)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8')
  assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(await res.text(), 'gallery-js')
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE), [EXT_JS])
  // 2回目はキャッシュから返り、上流へ行かない
  const res2 = await sw.fetch(EXT_JS)
  assert.equal(res2.status, 200)
  assert.equal(await res2.text(), 'gallery-js')
  assert.equal(sw.fetchCalls().length, 1)
})

test('gallery SW: no-cors要求もCORSで取り直してキャッシュする', async () => {
  const sw = loadSw({
    upstream: async () =>
      new Response('png-bytes', {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
  })
  const icon =
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension/logo.png'
  const res = await sw.fetch(icon, { mode: 'no-cors' })
  assert.equal(res.status, 200)
  assert.equal(sw.fetchCalls()[0][1].mode, 'cors')
  assert.equal(sw.fetchCalls()[0][1].credentials, 'omit')
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE), [icon])
})

test('gallery SW: 非200は保存せず、対象外パスは横取りしない', async () => {
  const sw = loadSw({
    upstream: async () => new Response('nope', { status: 404 })
  })
  const res = await sw.fetch(EXT_JS)
  assert.equal(res.status, 404)
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE), [])
  // ギャラリー検索API・VSIX取得は素通し
  assert.equal(
    await sw.fetch('https://open-vsx.org/vscode/gallery/adamraichu/zip-viewer/latest'),
    null
  )
  assert.equal(
    await sw.fetch('https://open-vsx.org/api/adamraichu/zip-viewer/3.18.0'),
    null
  )
  assert.equal(await sw.fetch(EXT_JS, { method: 'POST' }), null)
})

function extensionsJsonDb(entries) {
  return {
    'vscode-web-db': {
      'vscode-userdata-store': {
        keys: ['vscode-userdata:/User/extensions.json'],
        values: [new TextEncoder().encode(JSON.stringify(entries))]
      }
    }
  }
}

test('gallery SW: activate掃除で旧バージョン・未インストール分を消す', async () => {
  const installed = {
    identifier: { id: 'adamraichu.zip-viewer' },
    version: '3.18.0',
    location: {
      scheme: 'https',
      authority: 'open-vsx.org',
      path: '/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension'
    }
  }
  const sw = loadSw({ databases: extensionsJsonDb([installed]) })
  const oldVersion =
    'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.17.0/extension/dist/ZipEditor.js'
  const uninstalled =
    'https://open-vsx.org/vscode/unpkg/other/ext/1.0.0/extension/dist/x.js'
  const foreign = 'https://example.com/keep.js'
  for (const url of [EXT_JS, oldVersion, uninstalled, foreign]) {
    await sw.seedCache(GALLERY_CACHE, url)
  }
  await sw.activate()
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE).sort(), [EXT_JS, foreign].sort())
})

test('gallery SW: 記録が読めない場合は掃除しない（fail-open）', async () => {
  const sw = loadSw({ databases: {} })
  await sw.seedCache(GALLERY_CACHE, EXT_JS)
  await sw.activate()
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE), [EXT_JS])
})

test('gallery SW: 記録が消えてもバックアップ分は保持する', async () => {
  const sw = loadSw({
    databases: {
      'code-static-gallery-backup': {
        extensions: {
          keys: ['adamraichu.zip-viewer'],
          values: [
            {
              id: 'adamraichu.zip-viewer',
              version: '3.18.0',
              location:
                'https://open-vsx.org/vscode/unpkg/adamraichu/zip-viewer/3.18.0/extension',
              savedAt: 0
            }
          ]
        }
      }
    }
  })
  const other =
    'https://open-vsx.org/vscode/unpkg/other/ext/1.0.0/extension/dist/x.js'
  await sw.seedCache(GALLERY_CACHE, EXT_JS)
  await sw.seedCache(GALLERY_CACHE, other)
  await sw.activate()
  assert.deepEqual(sw.cacheUrls(GALLERY_CACHE), [EXT_JS])
})
