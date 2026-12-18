// VSCode Webview用SW（assets/service-worker-*.js、スコープ/assets/）へ
// ビルド時に前置する vsix-files 配信パッチの生成。
//
// Webview内側iframe（fake.html）はこのSWに制御されるため、その
// サブリソース要求は本体SW（coi-serviceworker.js、スコープ/）には
// 届かない。手動VSIXインストールした拡張のwebviewが asWebviewUri で
// 指す vsix-files/<id>/<path> は、ここで横取りしないとネットワークへ
// 直行し、pages.devではSPAフォールバックHTML（MIME不一致）、
// github.ioでは404になって一覧等が表示されない（Zip Tools実測）。
// ファイル実体は本体SW経由と同じIndexedDB
// （browser-ide-extensions/vsix、src/core/vsix.ts）から直接読む。
// 対象は自スコープ直下の vsix-files/ のみで、保存済みファイルへの
// 完全一致だけを返す（本体SW側の配信範囲を広げない）。
//
// あわせて、Open VSXギャラリーからインストールした拡張のwebview資源
// （https://open-vsx.org/vscode/unpkg/<publisher>/<name>/<version>/...）
// もここで中継する。実サーバ応答は Access-Control-Allow-Origin: *
// でCORSでは読めるが、.jsでも Content-Type: text/plain でCORP
// ヘッダが無く、COEP下のwebview内では
// ERR_BLOCKED_BY_RESPONSE.NotSameOriginAfterDefaultedToSameOriginByCoep
// になってスクリプトが実行できない（Zip Tools実測）。対象は
// open-vsx.org の /vscode/unpkg/ 配下GET/HEADのみに限定し、
// 任意クロスオリジン資源の汎用プロキシにはしない。URLに拡張
// バージョンが含まれるため、200応答はCache Storageへ保存して
// オフライン再訪でも使えるようにする。

/**
 * @param {Readonly<Record<string, string>>} mimeTable
 *   src/core/mime.ts の MIME_TABLE（単一定義を注入する）
 * @returns {string} Webview用SWの先頭へ前置するJS
 */
export function buildVsixFilesWebviewPatch(mimeTable) {
  return [
    '// browser-ide: Webviewからのvsix-files配信（IndexedDB直読み）とギャラリー資源中継',
    '(() => {',
    `  const MIME = ${JSON.stringify(mimeTable)}`,
    '  let dbPromise = null',
    '  function openDb() {',
    '    if (dbPromise == null) {',
    '      dbPromise = (async () => {',
    '        // DBが無い状態でopenすると空のv1 DBが作られ、後から',
    '        // vsix.tsがストアを作れなくなるため、存在確認を先に行う',
    '        if (indexedDB.databases) {',
    '          const dbs = await indexedDB.databases().catch(() => null)',
    "          if (dbs && !dbs.some((d) => d.name === 'browser-ide-extensions')) return null",
    '        }',
    '        return await new Promise((resolve) => {',
    "          const req = indexedDB.open('browser-ide-extensions', 1)",
    '          req.onupgradeneeded = (e) => { e.target.transaction.abort() }',
    '          req.onsuccess = () => {',
    '            const db = req.result',
    '            db.onversionchange = () => { db.close(); dbPromise = null }',
    '            resolve(db)',
    '          }',
    '          req.onerror = () => resolve(null)',
    '          req.onblocked = () => resolve(null)',
    '        })',
    '      })()',
    '      // 未作成等でnullだった場合は次回再試行できるようキャッシュしない',
    '      dbPromise.then((db) => { if (db == null) dbPromise = null })',
    '    }',
    '    return dbPromise',
    '  }',
    '  function notFound() {',
    "    return new Response('not found', {",
    '      status: 404,',
    "      headers: { 'Cross-Origin-Resource-Policy': 'cross-origin' }",
    '    })',
    '  }',
    '  async function serveVsixFile(request, id, relPath) {',
    '    const db = await openDb()',
    "    if (db == null || !db.objectStoreNames.contains('vsix')) return notFound()",
    '    const stored = await new Promise((resolve) => {',
    "      const req = db.transaction('vsix', 'readonly').objectStore('vsix').get(id)",
    '      req.onsuccess = () => resolve(req.result)',
    '      req.onerror = () => resolve(undefined)',
    '    }).catch(() => undefined)',
    '    const file = stored?.files?.find((f) => f.path === relPath)',
    '    if (file == null) return notFound()',
    "    const ext = relPath.split('.').pop()?.toLowerCase() ?? ''",
    "    return new Response(request.method === 'HEAD' ? null : file.data, {",
    '      status: 200,',
    '      headers: {',
    "        'Content-Type': MIME[ext] ?? 'application/octet-stream',",
    "        'Cross-Origin-Resource-Policy': 'cross-origin',",
    "        'Cross-Origin-Embedder-Policy': 'require-corp',",
    "        'Cache-Control': 'no-store'",
    '      }',
    '    })',
    '  }',
    '  async function serveGalleryResource(request, url) {',
    "    const cacheName = 'browser-ide-gallery-webview-v1'",
    '    let cache = null',
    '    try { cache = await caches.open(cacheName) } catch { cache = null }',
    '    if (cache && request.method === \'GET\') {',
    '      const hit = await cache.match(request.url).catch(() => undefined)',
    '      if (hit) return hit',
    '    }',
    '    let upstream',
    '    try {',
    '      upstream = await fetch(request.url, {',
    '        method: request.method,',
    "        mode: 'cors',",
    "        credentials: 'omit'",
    '      })',
    '    } catch {',
    "      return new Response('gallery resource fetch failed', {",
    '        status: 502,',
    "        headers: { 'Cross-Origin-Resource-Policy': 'cross-origin' }",
    '      })',
    '    }',
    "    const ext = url.pathname.split('.').pop()?.toLowerCase() ?? ''",
    '    const headers = {',
    '      // 実サーバは .js でも text/plain を返すため、拡張子から',
    '      // MIME表で付け直す。未知の拡張子は上流の値をそのまま使う',
    "      'Content-Type':",
    "        MIME[ext] ?? upstream.headers.get('content-type') ?? 'application/octet-stream',",
    "      'Cross-Origin-Resource-Policy': 'cross-origin',",
    "      'Cross-Origin-Embedder-Policy': 'require-corp',",
    "      'Cache-Control': 'public, max-age=86400'",
    '    }',
    '    const body =',
    "      request.method === 'HEAD' ? null : await upstream.arrayBuffer()",
    '    const response = new Response(body, {',
    '      status: upstream.status,',
    '      statusText: upstream.statusText,',
    '      headers',
    '    })',
    '    if (cache && request.method === \'GET\' && upstream.status === 200) {',
    '      // URLに拡張バージョンが含まれるため古い資源を掴む心配は小さい',
    '      await cache.put(request.url, response.clone()).catch(() => {})',
    '    }',
    '    return response',
    '  }',
    "  self.addEventListener('fetch', (event) => {",
    '    const request = event.request',
    "    if (request.method !== 'GET' && request.method !== 'HEAD') return",
    '    const url = new URL(request.url)',
    '    // ギャラリー拡張のwebview資源（open-vsx unpkg配下のみ）',
    "    if (url.origin === 'https://open-vsx.org' && url.pathname.startsWith('/vscode/unpkg/')) {",
    '      event.respondWith(serveGalleryResource(request, url))',
    '      return',
    '    }',
    '    if (url.origin !== self.location.origin) return',
    "    const base = new URL(self.registration.scope).pathname.replace(/assets\\/$/, '')",
    "    const prefix = base + 'vsix-files/'",
    '    if (!url.pathname.startsWith(prefix)) return',
    '    const rest = url.pathname.slice(prefix.length)',
    "    const slash = rest.indexOf('/')",
    '    if (slash === -1) return',
    '    let id, relPath',
    '    try {',
    '      id = decodeURIComponent(rest.slice(0, slash))',
    '      relPath = decodeURIComponent(rest.slice(slash + 1))',
    '    } catch { return }',
    '    event.respondWith(serveVsixFile(request, id, relPath))',
    '  })',
    '})()',
    ''
  ].join('\n')
}
