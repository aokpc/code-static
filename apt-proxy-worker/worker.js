// apt-proxy: 公式aptミラーへの許可リスト方式CORSプロキシ（Cloudflare Worker）
//
// ブラウザIDEの `apt install <名前>` 自動取得用。公式ミラーは
// Access-Control-Allow-Originを返さないため、ブラウザから直接fetchできない。
// このWorkerが中継し、CORS/CORPヘッダを付けて返す。
//
// URL形式: https://<このWorkerのホスト>/<上流ホスト>/<パス...>
//   例: https://apt-proxy.staticode.f5.si/deb.debian.org/debian/dists/stable/main/binary-amd64/Packages.gz
//       https://apt-proxy.staticode.f5.si/deb.debian.org/debian/pool/main/h/hello/hello_2.10-3_amd64.deb
//
// IDE側の設定 browser-ide.apt.mirrorUrl には
//   https://apt-proxy.staticode.f5.si/deb.debian.org/debian
// のように「プロキシ + 上流ホスト + ミラーパス」を指定する。
//
// オープンプロキシ化防止のため、上流ホストは下記の許可リストのみ、
// メソッドはGET/HEADのみ（プリフライト用のOPTIONSも応答する）。

const ALLOWED_HOSTS = new Set([
  'deb.debian.org',
  'ftp.debian.org',
  'archive.debian.org',
  'packages.debian.org',
  'archive.ubuntu.com',
  'security.ubuntu.com',
  'ports.ubuntu.com',
  'dl-cdn.alpinelinux.org'
])

// キャッシュTTL（秒）。pool配下の.deb等はファイル名にバージョンが入り
// 内容が変わらないため長く、dists配下の索引は更新されるため短くする。
function cacheTtlSeconds(pathname) {
  if (/\/pool\//.test(pathname) || /\.(deb|apk|udeb)$/.test(pathname)) {
    return 30 * 24 * 60 * 60 // 30日
  }
  if (/\/dists\//.test(pathname) || /(Packages|Sources|Release|InRelease)(\.(gz|xz|bz2|zst))?$/.test(pathname)) {
    return 5 * 60 // 5分
  }
  return 60 * 60 // 1時間
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-None-Match, If-Modified-Since',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  }
}

function textResponse(status, body, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(),
      ...extraHeaders
    }
  })
}

export async function handleRequest(request) {
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: { ...corsHeaders(), 'Access-Control-Max-Age': '86400' }
    })
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return textResponse(405, 'Method Not Allowed: GET/HEAD only\n', {
      Allow: 'GET, HEAD, OPTIONS'
    })
  }

  const url = new URL(request.url)
  // 先頭セグメントが上流ホスト、残りがそのまま上流パス
  const segments = url.pathname.split('/').filter((s) => s !== '')
  if (segments.length === 0) {
    return textResponse(
      200,
      [
        'apt-proxy: 公式aptミラーへの許可リスト方式CORSプロキシ',
        '',
        '使い方: /<上流ホスト>/<パス...>',
        '例: /deb.debian.org/debian/dists/stable/main/binary-amd64/Packages.gz',
        '',
        '許可ホスト:',
        ...[...ALLOWED_HOSTS].map((h) => `  ${h}`),
        ''
      ].join('\n')
    )
  }

  let host
  try {
    host = decodeURIComponent(segments[0]).toLowerCase()
  } catch {
    return textResponse(400, 'Bad Request: invalid host segment\n')
  }
  if (!ALLOWED_HOSTS.has(host)) {
    return textResponse(403, `Forbidden: host not allowed: ${host}\n`)
  }

  const upstreamPath = '/' + segments.slice(1).join('/')
  const upstreamUrl = `https://${host}${upstreamPath}${url.search}`

  // 透過するリクエストヘッダは必要最小限（Rangeと条件付きリクエストのみ。
  // CookieやAuthorization等は上流へ送らない）
  const upstreamHeaders = new Headers()
  for (const name of ['range', 'if-none-match', 'if-modified-since']) {
    const value = request.headers.get(name)
    if (value != null) upstreamHeaders.set(name, value)
  }
  upstreamHeaders.set('User-Agent', 'browser-ide-apt-proxy/1.0')

  const ttl = cacheTtlSeconds(upstreamPath)
  let upstream
  try {
    upstream = await fetch(upstreamUrl, {
      method: request.method,
      headers: upstreamHeaders,
      redirect: 'follow',
      // Cloudflareエッジキャッシュ（Workers上でのみ有効。Node等の
      // ローカル実行では無視される）
      cf: {
        cacheEverything: true,
        cacheTtlByStatus: {
          '200-299': ttl,
          '301-308': 60 * 60,
          '404': 60,
          '500-599': 0
        }
      }
    })
  } catch (e) {
    return textResponse(
      502,
      `Bad Gateway: upstream fetch failed: ${e instanceof Error ? e.message : String(e)}\n`
    )
  }

  const headers = new Headers(upstream.headers)
  // hop-by-hopヘッダとCookieは返さない
  for (const name of [
    'connection',
    'keep-alive',
    'transfer-encoding',
    'set-cookie',
    'content-security-policy',
    'x-frame-options'
  ]) {
    headers.delete(name)
  }
  for (const [name, value] of Object.entries(corsHeaders())) {
    headers.set(name, value)
  }
  if (upstream.ok || upstream.status === 206) {
    headers.set(
      'Cache-Control',
      ttl >= 24 * 60 * 60
        ? `public, max-age=${ttl}, immutable`
        : `public, max-age=${ttl}`
    )
  } else {
    headers.set('Cache-Control', 'no-store')
  }

  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers
  })
}

export default {
  fetch: handleRequest
}
