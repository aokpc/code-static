/* GitHub Pages等、COOP/COEPヘッダを設定できない静的配信で
   cross-origin isolation（SharedArrayBuffer有効化）を後付けするService Worker。
   coi-serviceworker (https://github.com/gzuidhof/coi-serviceworker, MIT) の方式に準拠。 */
if (typeof window === 'undefined') {
  // Service Worker側
  self.addEventListener('install', () => self.skipWaiting())
  self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
  self.addEventListener('fetch', (event) => {
    const request = event.request
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.status === 0) return response
          const headers = new Headers(response.headers)
          headers.set('Cross-Origin-Embedder-Policy', 'credentialless')
          headers.set('Cross-Origin-Opener-Policy', 'same-origin')
          headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
          return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers
          })
        })
        .catch((e) => console.error(e))
    )
  })
} else {
  // ページ側: 登録して、制御下に入ったら一度だけリロード
  ;(async () => {
    if (window.crossOriginIsolated) return
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      console.warn('coi-serviceworker: secure context / serviceWorker が必要です')
      return
    }
    const scriptUrl = document.currentScript?.src
    if (!scriptUrl) return
    try {
      const registration = await navigator.serviceWorker.register(scriptUrl)
      if (registration.active && !navigator.serviceWorker.controller) {
        window.location.reload()
      }
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!window.crossOriginIsolated) window.location.reload()
      })
    } catch (e) {
      console.error('coi-serviceworker: 登録に失敗', e)
    }
  })()
}
