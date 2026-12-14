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
   vite.config.ts のプラグインがビルド時に差し替える。

   3. プレビュー配信: ./preview/<セッションID>/... を横取りし、IDEページへ
      postMessageで問い合わせてZenFS（/workspace・/mnt）から配信する。
      セッション登録（ID→フォルダ）はCache Storageに永続化するので
      SW再起動後もURLは生きるが、IDEタブが開いていないと配信できない
      （503を返す）。配信コンテンツは同一オリジンで動くため、
      信頼できる自分のコード専用。別オリジン版は preview-host/ 参照。 */
const BUILD_VERSION = '__BROWSER_IDE_BUILD_VERSION__'
const PRECACHE_URLS =
  typeof __BROWSER_IDE_PRECACHE__ !== 'undefined' ? __BROWSER_IDE_PRECACHE__ : []
const APP_CACHE = 'browser-ide-app-' + BUILD_VERSION
const TOOLCHAIN_CACHE = 'browser-ide-toolchain-v1'
const TOOLCHAIN_PREFIXES = [
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/',
  'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/',
  'https://cdn.jsdelivr.net/npm/browser-basedpyright@1.40.2/',
  // typeshedスタブのエディタ供給（builtin-files.ts）用
  'https://cdn.jsdelivr.net/npm/basedpyright@1.40.2/',
  'https://data.jsdelivr.com/v1/packages/npm/basedpyright@1.40.2',
  'https://unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/',
  // ELF実行（blink wasm化 @specy/x86。glibc資産含む）
  'https://cdn.jsdelivr.net/npm/@specy/x86@7.0.0/',
  // pip（micropip）が取得するwheel。再取得を避けるためキャッシュする
  // （PyPIのJSON API自体はバージョン解決が古くならないようキャッシュしない）
  'https://files.pythonhosted.org/',
  // .deb展開（data.tar.xz / .zst）
  'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/',
  'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/',
  // Arduino（avr-gcc wasm + Arduino core資産）
  'https://cdn.jsdelivr.net/npm/@horang-corp/avr-gcc-wasm@0.2.0/'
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

  // COOPはトップレベルナビゲーション時のみ付ける。iframe（特にsandbox化された
  // VSCode Webviewの内側iframe）にCOOP: same-originを付けると
  // ERR_BLOCKED_BY_RESPONSEでブロックされるため。
  function withCoiHeaders(response, request) {
    if (response.status === 0 || [204, 205, 304].includes(response.status)) {
      return response
    }
    const headers = new Headers(response.headers)
    // iframe埋め込み時はCOEP require-corpにする。credentiallessのままだと
    // COEP下の親（VSCode Webview等）から互換性なしと判定され
    // ERR_BLOCKED_BY_RESPONSEになる（credentialless属性付きiframeは除く）
    headers.set(
      'Cross-Origin-Embedder-Policy',
      request && request.destination === 'iframe'
        ? 'require-corp'
        : 'credentialless'
    )
    if (!request || request.destination === 'document') {
      headers.set('Cross-Origin-Opener-Policy', 'same-origin')
    } else {
      headers.delete('Cross-Origin-Opener-Policy')
    }
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
    // 合成レスポンスはURLを持たないため、モジュールWorker等のCORS判定で
    // ACAO不足とみなされるブラウザがある。常に明示する
    if (!headers.has('Access-Control-Allow-Origin')) {
      headers.set('Access-Control-Allow-Origin', '*')
    }
    // bodyはデコード済みストリームなので、圧縮時のヘッダを残すと
    // 二重デコードや長さ不一致で弾かれる場合がある
    headers.delete('Content-Encoding')
    headers.delete('Content-Length')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  async function networkOnly(request) {
    return withCoiHeaders(await fetch(request), request)
  }

  // cache-first（ハッシュ付きアセット / 固定バージョンCDN資産）
  async function cacheFirst(request, cacheName) {
    const cache = await caches.open(cacheName)
    const cached = await cache.match(request)
    if (cached) return withCoiHeaders(cached, request)
    const response = await fetch(request)
    if (response.ok && response.status === 200) {
      await cache.put(request, response.clone()).catch(() => {})
    }
    return withCoiHeaders(response, request)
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
      return withCoiHeaders(cached, request)
    }
    return withCoiHeaders(await network, request)
  }

  // ナビゲーション: network-first、オフライン時はキャッシュしたindex.html
  async function navigate(request) {
    const cache = await caches.open(APP_CACHE)
    try {
      const response = await fetch(request)
      if (response.ok) {
        await cache.put('./index.html', response.clone()).catch(() => {})
      }
      return withCoiHeaders(response, request)
    } catch (e) {
      const cached =
        (await cache.match(request)) || (await cache.match('./index.html'))
      if (cached) return withCoiHeaders(cached, request)
      throw e
    }
  }

  // ---- プレビュー配信 ----
  const PREVIEW_REGISTRY_CACHE = 'browser-ide-preview-registry'
  const previewSessions = new Map() // id -> root
  const livereloadWaiters = new Map() // id -> Set<resolve>
  let previewRegistryLoaded = false

  const PREVIEW_MIME = {
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    json: 'application/json; charset=utf-8',
    map: 'application/json; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    ico: 'image/x-icon',
    wasm: 'application/wasm',
    pdf: 'application/pdf',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    mp4: 'video/mp4',
    webm: 'video/webm',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf'
  }

  function previewMime(path) {
    const ext = path.split('.').pop().toLowerCase()
    return PREVIEW_MIME[ext] || 'application/octet-stream'
  }

  async function loadPreviewRegistry() {
    if (previewRegistryLoaded) return
    previewRegistryLoaded = true
    try {
      const cache = await caches.open(PREVIEW_REGISTRY_CACHE)
      const stored = await cache.match('./__registry__')
      if (stored) {
        const registry = await stored.json()
        for (const [id, root] of Object.entries(registry)) {
          if (!previewSessions.has(id)) previewSessions.set(id, root)
        }
      }
    } catch (e) {
      console.warn('preview registry load failed', e)
    }
  }

  async function savePreviewRegistry() {
    try {
      const cache = await caches.open(PREVIEW_REGISTRY_CACHE)
      await cache.put(
        './__registry__',
        new Response(JSON.stringify(Object.fromEntries(previewSessions)), {
          headers: { 'Content-Type': 'application/json' }
        })
      )
    } catch (e) {
      console.warn('preview registry save failed', e)
    }
  }

  self.addEventListener('message', (event) => {
    const data = event.data || {}
    if (data.type === 'preview-register') {
      previewSessions.set(data.id, data.root)
      previewRegistryLoaded = true
      event.waitUntil(savePreviewRegistry())
    } else if (data.type === 'preview-unregister') {
      previewSessions.delete(data.id)
      event.waitUntil(savePreviewRegistry())
    } else if (data.type === 'preview-changed') {
      const waiters = livereloadWaiters.get(data.id)
      if (waiters) {
        livereloadWaiters.delete(data.id)
        for (const resolve of waiters) resolve()
      }
    }
  })

  function previewHeaders(contentType, request) {
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Cross-Origin-Embedder-Policy':
        request && request.destination === 'iframe'
          ? 'require-corp'
          : 'credentialless',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff'
    }
    // COOPは新規タブ（トップレベル）時のみ。iframe埋め込み時に付けると
    // sandbox化されたWebview内iframe等でブロックされる
    if (request && request.destination === 'document') {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin'
    }
    return headers
  }

  function previewErrorPage(status, title, detail, request) {
    const scope = self.registration.scope
    const body =
      '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
      '<title>' + status + ' ' + title + '</title></head><body>' +
      '<h1>' + status + ' ' + title + '</h1><p>' + detail + '</p>' +
      '<p><a href="' + scope + '">browser-ideを開く</a></p></body></html>'
    return new Response(body, {
      status,
      headers: previewHeaders('text/html; charset=utf-8', request)
    })
  }

  // IDEページへファイル内容を問い合わせる。複数タブがあれば順に試す
  // （/mntマウントはタブごとに異なるため root-unavailable なら次へ）。
  async function askIdePage(message) {
    const clients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    })
    // IDEトップページだけに問い合わせる（Webview/拡張ホストのiframeに
    // 送ると応答が無くタイムアウト待ちになる）
    const scopePath = new URL(self.registration.scope).pathname
    const ideClients = clients.filter((client) => {
      const url = new URL(client.url)
      return (
        url.origin === self.location.origin &&
        (url.pathname === scopePath || url.pathname === scopePath + 'index.html')
      )
    })
    let lastResult = null
    for (const client of ideClients) {
      const result = await new Promise((resolve) => {
        const channel = new MessageChannel()
        const timer = setTimeout(() => resolve(null), 8000)
        channel.port1.onmessage = (event) => {
          clearTimeout(timer)
          resolve(event.data)
        }
        client.postMessage(message, [channel.port2])
      })
      if (result == null) continue
      lastResult = result
      if (result.status !== 503) return result
    }
    return lastResult
  }

  const LIVERELOAD_SNIPPET =
    '<script>(function(){async function poll(){try{' +
    "var r=await fetch('__browser_ide_livereload__', {cache:'no-store'});" +
    'if(r.status===200){location.reload();return;}' +
    '}catch(e){await new Promise(function(res){setTimeout(res,1000)});}' +
    'poll();}poll();})();</' + 'script>'

  async function servePreview(request, id, relPath) {
    // ライブリロードのロングポーリング
    if (relPath.endsWith('__browser_ide_livereload__')) {
      const changed = await Promise.race([
        new Promise((resolve) => {
          let waiters = livereloadWaiters.get(id)
          if (!waiters) livereloadWaiters.set(id, (waiters = new Set()))
          waiters.add(() => resolve(true))
        }),
        new Promise((resolve) => setTimeout(() => resolve(false), 25000))
      ])
      return new Response(changed ? 'reload' : '', {
        status: changed ? 200 : 204,
        headers: previewHeaders('text/plain; charset=utf-8', request)
      })
    }
    await loadPreviewRegistry()
    const root = previewSessions.get(id)
    if (!root) {
      return previewErrorPage(
        404,
        'Not Found',
        'このプレビューセッションは登録されていません。IDEから「フォルダをプレビュー配信」を実行してください。',
        request
      )
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return previewErrorPage(405, 'Method Not Allowed', 'プレビュー配信はGET/HEADのみ対応です。', request)
    }
    const result = await askIdePage({ type: 'preview-read', root, path: relPath })
    if (result == null || result.status === 503) {
      return previewErrorPage(
        503,
        'Service Unavailable',
        'IDEタブが開いていない（または対象フォルダがマウントされていない）ため配信できません。IDEを開いたままにしてください。',
        request
      )
    }
    if (result.status === 301) {
      const scopePath = new URL(self.registration.scope).pathname
      return new Response(null, {
        status: 301,
        headers: {
          ...previewHeaders('text/plain; charset=utf-8', request),
          Location: scopePath + 'preview/' + id + '/' + result.location
        }
      })
    }
    if (result.status !== 200) {
      return previewErrorPage(404, 'Not Found', 'ファイルが見つかりません: ' + relPath, request)
    }
    const isIndex = relPath === '' || relPath.endsWith('/')
    const contentType = previewMime(isIndex ? 'index.html' : relPath)
    let body = result.data
    // HTMLにはライブリロード用スクリプトを注入する
    if (contentType.startsWith('text/html')) {
      const html = new TextDecoder().decode(body)
      const injected = html.includes('</body>')
        ? html.replace('</body>', LIVERELOAD_SNIPPET + '</body>')
        : html + LIVERELOAD_SNIPPET
      body = new TextEncoder().encode(injected)
    }
    const headers = previewHeaders(contentType, request)
    // Rangeリクエスト（メディアのシーク等）には部分応答を返す
    const range = request.headers.get('range')
    const total = body.byteLength
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (match) {
        let start = match[1] === '' ? Math.max(0, total - Number(match[2])) : Number(match[1])
        let end = match[2] === '' || match[1] === '' ? total - 1 : Math.min(Number(match[2]), total - 1)
        if (start <= end && start < total) {
          headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total
          headers['Content-Length'] = String(end - start + 1)
          headers['Accept-Ranges'] = 'bytes'
          return new Response(
            request.method === 'HEAD' ? null : body.slice(start, end + 1),
            { status: 206, headers }
          )
        }
      }
    }
    headers['Content-Length'] = String(total)
    headers['Accept-Ranges'] = 'bytes'
    return new Response(request.method === 'HEAD' ? null : body, {
      status: 200,
      headers
    })
  }

  // VSIX手動インストールした拡張のファイル配信（vsix-files/<id>/<path>）。
  // blob URLは拡張ホストiframeからfetchできないため、同一オリジンURLで
  // IDEページ（IndexedDB保持）へ問い合わせて返す。
  async function serveVsixFile(request, id, relPath) {
    const result = await askIdePage({ type: 'vsix-read', id, path: relPath })
    if (result == null || result.status !== 200) {
      return new Response('not found', { status: 404 })
    }
    return new Response(request.method === 'HEAD' ? null : result.data, {
      status: 200,
      headers: {
        'Content-Type': result.mime || 'application/octet-stream',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
        'Cache-Control': 'no-store'
      }
    })
  }

  self.addEventListener('fetch', (event) => {
    const request = event.request
    const url = new URL(request.url)
    // プレビュー配信（同一スコープ配下の preview/<id>/...）
    if (url.origin === self.location.origin) {
      const scopePath = new URL(self.registration.scope).pathname
      if (url.pathname.startsWith(scopePath + 'preview/')) {
        const rest = url.pathname.slice(scopePath.length + 'preview/'.length)
        const slash = rest.indexOf('/')
        const id = slash === -1 ? rest : rest.slice(0, slash)
        const relPath =
          slash === -1 ? '' : decodeURIComponent(rest.slice(slash + 1))
        if (slash === -1) {
          event.respondWith(
            Promise.resolve(
              new Response(null, {
                status: 301,
                headers: { Location: scopePath + 'preview/' + id + '/' }
              })
            )
          )
        } else {
          event.respondWith(servePreview(request, id, relPath))
        }
        return
      }
      if (url.pathname.startsWith(scopePath + 'vsix-files/')) {
        const rest = url.pathname.slice(scopePath.length + 'vsix-files/'.length)
        const slash = rest.indexOf('/')
        if (slash !== -1) {
          const id = decodeURIComponent(rest.slice(0, slash))
          const relPath = decodeURIComponent(rest.slice(slash + 1))
          event.respondWith(serveVsixFile(request, id, relPath))
          return
        }
      }
    }
    if (request.method !== 'GET') return
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return
    if (!url.protocol.startsWith('http')) return
    // Rangeリクエストはキャッシュできない。同一オリジンだけCOIヘッダを付け、
    // クロスオリジンは素通しする（下記の理由）
    if (request.headers.has('range')) {
      if (url.origin === self.location.origin) {
        event.respondWith(networkOnly(request))
      }
      return
    }
    if (request.mode === 'navigate') {
      // クロスオリジンiframe（プレビューホスト等）はcredentialless属性で
      // 埋め込む前提なので横取りしない。SWがfetchして返すとCORP判定で弾かれる
      if (url.origin === self.location.origin) {
        event.respondWith(navigate(request))
      }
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
    if (
      request.mode !== 'no-cors' &&
      TOOLCHAIN_PREFIXES.some((prefix) => request.url.startsWith(prefix))
    ) {
      event.respondWith(cacheFirst(request, TOOLCHAIN_CACHE))
      return
    }
    // その他のクロスオリジン（Open VSXのアイコン・VSIX取得、gitプロキシ等）は
    // 横取りしない。SWがfetch(request)して返すと、no-cors画像等はopaque
    // レスポンス（CORPヘッダ無し）になり、COEP credentialless下のクライアントへ
    // 渡す際に「Cross-Origin-Resource-Policy prevented from serving the
    // response」で弾かれる。素通しすればブラウザがcredentiallessとして
    // 正しく処理する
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
