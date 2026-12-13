/* browser-ide の Service Worker（1本で2役）:
   1. GitHub Pages等、COOP/COEPヘッダを設定できない静的配信で
      cross-origin isolation（SharedArrayBuffer有効化）を後付けする
      （coi-serviceworker https://github.com/gzuidhof/coi-serviceworker, MIT の方式）
   2. PWAキャッシュ:
      - アプリシェル: ビルドごとに変わるキャッシュ名で、activate時に旧版を削除。
        ハッシュ付き /assets/ は cache-first、ナビゲーションは network-first
        （オフライン時はキャッシュしたindex.html）、その他同一オリジンは
        stale-while-revalidate。コアファイルはinstall時にプリキャッシュ。
      - CDNツールチェーン（バージョン固定URLのみ）: 別キャッシュに cache-first で
        保持し、アプリ更新では消さない。固定バージョンを変えたら
        TOOLCHAIN_PREFIXES を更新すること（activate時に範囲外エントリを掃除する）。
   __BROWSER_IDE_BUILD_VERSION__ と __BROWSER_IDE_PRECACHE__ は
   vite.config.ts のプラグインがビルド時に差し替える。 */
const BUILD_VERSION = '__BROWSER_IDE_BUILD_VERSION__'
const PRECACHE_URLS =
  typeof __BROWSER_IDE_PRECACHE__ !== 'undefined' ? __BROWSER_IDE_PRECACHE__ : []
const APP_CACHE = 'browser-ide-app-' + BUILD_VERSION
const TOOLCHAIN_CACHE = 'browser-ide-toolchain-v1'
const TOOLCHAIN_PREFIXES = [
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/',
  'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/',
  'https://cdn.jsdelivr.net/npm/browser-basedpyright@1.40.2/',
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/'
]

if (typeof window === 'undefined') {
  // ---- Service Worker側 ----
  self.addEventListener('install', (event) => {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(APP_CACHE)
        // 1ファイルの失敗でinstall全体を落とさない
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            try {
              const response = await fetch(url, { cache: 'reload' })
              if (response.ok) await cache.put(url, response)
            } catch (e) {
              console.warn('precache failed', url, e)
            }
          })
        )
        await self.skipWaiting()
      })()
    )
  })

  self.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        // 旧ビルドのアプリキャッシュを削除（ツールチェーンは残す）
        for (const name of await caches.keys()) {
          if (name.startsWith('browser-ide-app-') && name !== APP_CACHE) {
            await caches.delete(name)
          }
        }
        // ツールチェーンキャッシュから、現在の固定バージョン範囲外を掃除
        try {
          const toolchain = await caches.open(TOOLCHAIN_CACHE)
          for (const request of await toolchain.keys()) {
            if (!TOOLCHAIN_PREFIXES.some((prefix) => request.url.startsWith(prefix))) {
              await toolchain.delete(request)
            }
          }
        } catch (e) {
          console.warn('toolchain cache prune failed', e)
        }
        await self.clients.claim()
      })()
    )
  })

  function withCoiHeaders(response) {
    if (response.status === 0 || [204, 205, 304].includes(response.status)) {
      return response
    }
    const headers = new Headers(response.headers)
    headers.set('Cross-Origin-Embedder-Policy', 'credentialless')
    headers.set('Cross-Origin-Opener-Policy', 'same-origin')
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  async function networkOnly(request) {
    return withCoiHeaders(await fetch(request))
  }

  // cache-first（ハッシュ付きアセット / 固定バージョンCDN資産）
  async function cacheFirst(request, cacheName) {
    const cache = await caches.open(cacheName)
    const cached = await cache.match(request)
    if (cached) return withCoiHeaders(cached)
    const response = await fetch(request)
    if (response.ok && response.status === 200) {
      await cache.put(request, response.clone()).catch(() => {})
    }
    return withCoiHeaders(response)
  }

  // stale-while-revalidate（同一オリジンの非ハッシュ資産）
  async function staleWhileRevalidate(request, event) {
    const cache = await caches.open(APP_CACHE)
    const cached = await cache.match(request)
    const network = fetch(request)
      .then(async (response) => {
        if (response.ok && response.status === 200) {
          await cache.put(request, response.clone()).catch(() => {})
        }
        return response
      })
      .catch((e) => {
        if (cached) return cached
        throw e
      })
    if (cached) {
      event.waitUntil(network.catch(() => {}))
      return withCoiHeaders(cached)
    }
    return withCoiHeaders(await network)
  }

  // ナビゲーション: network-first、オフライン時はキャッシュしたindex.html
  async function navigate(request) {
    const cache = await caches.open(APP_CACHE)
    try {
      const response = await fetch(request)
      if (response.ok) {
        await cache.put('./index.html', response.clone()).catch(() => {})
      }
      return withCoiHeaders(response)
    } catch (e) {
      const cached =
        (await cache.match(request)) || (await cache.match('./index.html'))
      if (cached) return withCoiHeaders(cached)
      throw e
    }
  }

  self.addEventListener('fetch', (event) => {
    const request = event.request
    if (request.method !== 'GET') return
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return
    const url = new URL(request.url)
    if (!url.protocol.startsWith('http')) return
    // Rangeリクエストはキャッシュできないので素通し
    if (request.headers.has('range')) {
      event.respondWith(networkOnly(request))
      return
    }
    if (request.mode === 'navigate') {
      event.respondWith(navigate(request))
      return
    }
    if (url.origin === self.location.origin) {
      // 開発サーバ（Vite）のモジュールはキャッシュしない
      if (
        url.pathname.includes('/src/') ||
        url.pathname.includes('/node_modules/') ||
        url.search.includes('import')
      ) {
        event.respondWith(networkOnly(request))
        return
      }
      if (url.pathname.includes('/assets/')) {
        event.respondWith(cacheFirst(request, APP_CACHE))
      } else {
        event.respondWith(staleWhileRevalidate(request, event))
      }
      return
    }
    if (TOOLCHAIN_PREFIXES.some((prefix) => request.url.startsWith(prefix))) {
      event.respondWith(cacheFirst(request, TOOLCHAIN_CACHE))
      return
    }
    // その他のクロスオリジン（gitプロキシ等）はキャッシュせず素通し
    event.respondWith(networkOnly(request))
  })
} else {
  // ---- ページ側: 登録し、cross-origin isolationが効くまで一度だけリロード ----
  ;(async () => {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      console.warn('coi-serviceworker: secure context / serviceWorker が必要です')
      return
    }
    const scriptUrl = document.currentScript?.src
    if (!scriptUrl) return
    const RELOAD_FLAG = 'browser-ide-coi-reloaded'
    const reloadOnce = () => {
      if (window.crossOriginIsolated) return
      try {
        if (sessionStorage.getItem(RELOAD_FLAG)) {
          console.warn('coi-serviceworker: isolationが有効化されませんでした')
          return
        }
        sessionStorage.setItem(RELOAD_FLAG, '1')
      } catch (e) {
        /* sessionStorage不可でも一度だけ試す */
      }
      window.location.reload()
    }
    try {
      if (window.crossOriginIsolated) {
        try {
          sessionStorage.removeItem(RELOAD_FLAG)
        } catch (e) {
          /* ignore */
        }
      }
      const registration = await navigator.serviceWorker.register(scriptUrl)
      if (!window.crossOriginIsolated) {
        if (registration.active && !navigator.serviceWorker.controller) {
          reloadOnce()
        }
        navigator.serviceWorker.addEventListener('controllerchange', reloadOnce)
      }
      // SW更新時は強制リロードしない（skipWaiting済みなので次回ナビゲーションで新版）。
      // 作業中の状態を失わないため。
    } catch (e) {
      console.error('coi-serviceworker: 登録に失敗', e)
    }
  })()
}
