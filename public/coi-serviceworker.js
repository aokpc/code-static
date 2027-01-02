/* code-static の Service Worker（1本で2役）:
   1. GitHub Pages等、COOP/COEPヘッダを設定できない静的配信で
      cross-origin isolation（SharedArrayBuffer有効化）を後付けする
      （coi-serviceworker https://github.com/gzuidhof/coi-serviceworker, MIT の方式）
   2. PWAキャッシュ:
      - アプリシェル: ビルドごとに変わるキャッシュ名で、activate時に旧版を削除。
        ハッシュ付き /assets/ は cache-first、ナビゲーションは network-first
        （HTTPキャッシュを再検証し、古いindex.htmlが削除済みハッシュ資産を
        参照し続けないようにする。オフライン時はキャッシュしたindex.html）、
        その他同一オリジンは stale-while-revalidate。
        コアファイルはinstall時にプリキャッシュ。
        エラーレスポンス（非200）は一切キャッシュせず、過去に混入した
        非200キャッシュは読むときに捨てる。ハッシュ資産が404の場合のみ
        （ネットワークエラーでは通知しない＝一時オフラインで発火させない）、
        キャッシュしたindex.htmlを捨ててページへ自己修復を通知する。
        ページ側は新index.htmlの取得成功を確認できた場合に限り、
        アプリキャッシュ（code-static-app-*）のみを掃除して再読み込みする。
      - CDNツールチェーン（バージョン固定URLのみ）: 別キャッシュに cache-first で
        保持し、アプリ更新では消さない。固定バージョンを変えたら
        TOOLCHAIN_PREFIXES を更新すること（activate時に範囲外エントリを掃除する）。
      - ギャラリー（Open VSX）Web拡張資源
        （open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/...）:
        専用キャッシュに cache-first で保持し、アプリ更新では消さない。
        URLにバージョンが入るため陳腐化しない。activate時に
        インストール記録・記録バックアップに無い拡張／バージョンの
        エントリを掃除する（記録が読めない場合は何も消さない）。
        一括取得は src/core/gallery-offline.ts。
   ビルドバージョン・プリキャッシュ一覧・ツールチェーンURL・MIME表・
   マニフェストハッシュ・OPFSコアのプレースホルダは vite.config.ts の
   プラグインがビルド時（dev時は配信時）に差し替える（プレースホルダ名を
   ここに書くとコメント内まで置換されるため書かない）。
   ツールチェーンURLとMIME表の単一定義は src/core/toolchain.ts /
   src/core/mime.ts。マニフェストハッシュは自ビルドの同一オリジン
   全ファイルのパス→SHA-256（offline-manifest.json 取得に頼らず
   オフラインinstall時も使えるよう注入する。設計 §5）。
   OPFSコアは src/core/opfs-cache-core.js の本文をIIFE化した注入で、
   ページ側と単一定義を共有する（importScriptsは使わない）。

   明示保存分（コマンドパレット一括ダウンロード・cache.zip適用）は
   OPFS専用dir code-static-cache/ に内容アドレスで保存され（設計 §1・§2）、
   配信順序は OPFS → Cache Storage → ネットワーク。OPFSヒット時は
   fetch自体をしないため、明示保存分がCache Storageへ二重に入ることは
   ない。マニフェストハッシュと一致する同一オリジン資産は
   stale-while-revalidateの再検証fetchも抑制する（例外: ナビゲーション、
   offline-manifest.json、プレビュー等の動的経路、SWスクリプト自体）。
   OPFS読み取り失敗時はCache Storage→ネットワークへフォールスルーする。

   3. プレビュー配信: ./preview/<セッションID>/... を横取りし、IDEページへ
      postMessageで問い合わせてZenFS（/workspace・/mnt）から配信する。
      セッション登録（ID→フォルダ）はCache Storageに永続化するので
      SW再起動後もURLは生きるが、IDEタブが開いていないと配信できない
      （503を返す）。配信コンテンツのJSは既定で拒否する
      （CSP script-src 'none'。設定
      code-static.preview.sameOrigin.allowScripts を明示的に有効化した
      場合のみ許可し、その場合はIDEと同一オリジンで動くため
      信頼できる自分のコード専用）。JS拒否中はプレビュータブの
      iframe表示とその配下のサブリソースだけを通し、新規タブ等の
      トップレベル遷移や無関係クライアントからの取得は403にする。
      別オリジン版は preview-host/ 参照。 */
const BUILD_VERSION = '__CODE_STATIC_BUILD_VERSION__'
const PRECACHE_URLS =
  typeof __CODE_STATIC_PRECACHE__ !== 'undefined' ? __CODE_STATIC_PRECACHE__ : []
const APP_CACHE = 'code-static-app-' + BUILD_VERSION
const TOOLCHAIN_CACHE = 'code-static-toolchain-v1'
// src/core/gallery-offline-core.js の GALLERY_EXTENSION_CACHE と一致させること
const GALLERY_CACHE = 'code-static-gallery-extensions-v1'
// src/core/toolchain.ts の TOOLCHAIN_CACHE_PREFIXES を注入（単一定義）
const TOOLCHAIN_PREFIXES =
  typeof __CODE_STATIC_TOOLCHAIN__ !== 'undefined'
    ? __CODE_STATIC_TOOLCHAIN__
    : []
// 自ビルドの同一オリジンファイル パス→SHA-256（設計 §5）
const MANIFEST_HASHES =
  typeof __CODE_STATIC_MANIFEST_HASHES__ !== 'undefined'
    ? __CODE_STATIC_MANIFEST_HASHES__
    : {}
// src/core/opfs-cache-core.js の注入（単一定義）。未注入環境
// （viteを通さない素配信）ではnullで、OPFS経路は丸ごと無効になる
const OpfsCacheCore =
  typeof __CODE_STATIC_OPFS_CORE__ !== 'undefined'
    ? __CODE_STATIC_OPFS_CORE__
    : null

if (typeof window === 'undefined') {
  // ---- Service Worker側 ----
  // checkJs用にServiceWorkerGlobalScopeとして扱う
  const swSelf =
    /** @type {ServiceWorkerGlobalScope} */ (
      /** @type {unknown} */ (self)
    )
  // Safari（WebKit）はCOEP credentialless未対応で、付けても無視されて
  // cross-origin isolationが成立しない。WebKit系UAではrequire-corpにする
  // （iOSのChrome/FirefoxもエンジンはWebKitのため同じ扱い）。
  // Chromium/Firefoxはクロスオリジンno-cors資源（Open VSXアイコン等）を
  // そのまま通せるcredentiallessを維持する
  const IS_WEBKIT =
    /AppleWebKit/.test(swSelf.navigator.userAgent) &&
    !/Chrome|Chromium|Edg\//.test(swSelf.navigator.userAgent)
  const COEP_VALUE = IS_WEBKIT ? 'require-corp' : 'credentialless'

  // ---- OPFS明示保存キャッシュ（設計 §2・§3・§5）----
  // 索引はメモリに保持し、ページからのpostMessage
  // （code-static-opfs-cache-updated、opfs-cache-core.js の
  // OPFS_CACHE_UPDATED_MESSAGE）で再読する。SW再起動時は
  // 次回リクエストで遅延ロードする
  const opfsStore =
    OpfsCacheCore != null ? OpfsCacheCore.createOpfsCacheStore() : null
  const MANIFEST_HASH_COUNT = Object.keys(MANIFEST_HASHES).length
  /** @type {Map<string, any> | null} 索引キー→エントリ */
  let opfsEntries = null
  /** @type {Map<string, string> | null} 相対パス/絶対URL→索引キー */
  let opfsSuffix = null
  let opfsLoadPromise = null
  let opfsUnavailable = false
  let opfsLoadFailedAt = 0

  function rebuildOpfsMaps(entries) {
    opfsEntries = new Map(Object.entries(entries))
    opfsSuffix = new Map()
    // 専用キャッシュ区分（pyside6 wheel等）のエントリも相対パス／
    // 絶対URLで引けるようにする。app区分を優先する
    for (const pass of [true, false]) {
      for (const key of opfsEntries.keys()) {
        const slash = key.indexOf('/')
        const category = key.slice(0, slash)
        if ((category === 'app') !== pass) continue
        const rest = key.slice(slash + 1)
        if (!opfsSuffix.has(rest)) opfsSuffix.set(rest, key)
      }
    }
  }

  // 索引を（再）読する。OPFS不可・破損時はfalseを返し、呼び出し側は
  // Cache Storage→ネットワークへフォールスルーする（配信を止めない）
  function loadOpfsIndex(force) {
    if (opfsStore == null || opfsUnavailable) return Promise.resolve(false)
    if (opfsEntries != null && !force) return Promise.resolve(true)
    if (opfsLoadPromise != null) return opfsLoadPromise
    if (!force && Date.now() - opfsLoadFailedAt < 30_000) {
      return Promise.resolve(false)
    }
    opfsLoadPromise = (async () => {
      try {
        // 復旧ページの消去・zip適用で専用dirが作り直されている
        // 可能性があるため、強制再読ではハンドルキャッシュを捨てる
        if (force && typeof opfsStore.resetHandles === 'function') {
          opfsStore.resetHandles()
        }
        if (!(await opfsStore.probe())) {
          // Safariプライベート等、書けない環境では以後試さない
          // （明示保存側もCache Storageへフォールバックする。設計 §1）
          opfsUnavailable = true
          return false
        }
        const index = await opfsStore.readIndex()
        rebuildOpfsMaps(index.entries)
        return true
      } catch (e) {
        console.warn('coi-serviceworker: OPFS索引の読み込みに失敗', e)
        opfsLoadFailedAt = Date.now()
        return false
      } finally {
        opfsLoadPromise = null
      }
    })()
    return opfsLoadPromise
  }

  // スコープ相対パス（'' はスコープ直下）。スコープ外はnull
  function relPathOf(url) {
    const scopePath = new URL(swSelf.registration.scope).pathname
    if (!url.pathname.startsWith(scopePath)) return null
    const rel = url.pathname.slice(scopePath.length)
    try {
      return decodeURIComponent(rel)
    } catch (e) {
      return rel
    }
  }

  // メモリ索引で引く（同期）。クエリ付きURLは動的応答の可能性がある
  // ため対象外（保存キーはクエリ無しURLと一致させる前提）。
  // 例外: マニフェスト既知の同一オリジン静的資産はクエリ付きでも引く
  // （拡張ホストiframeの ?vscode-coi=... 等。クエリで本文は変わらず、
  // 陳腐判定もマニフェストハッシュで効くため動的応答を掴まない）
  function opfsLookup(url) {
    if (opfsEntries == null || opfsSuffix == null) return null
    let key = null
    let rel = null
    if (url.origin === swSelf.location.origin) {
      rel = relPathOf(url)
      if (rel == null) return null
      if (rel === '') rel = 'index.html'
      if (
        url.search &&
        !MANIFEST_HASHES[rel] &&
        !MANIFEST_HASHES[rel + '.html']
      ) {
        return null
      }
      key = opfsEntries.has('app/' + rel)
        ? 'app/' + rel
        : (opfsSuffix.get(rel) ?? null)
      if (key == null && !rel.split('/').pop().includes('.')) {
        // クリーンURL（.html除去）で要求されるHTML資産
        // （webview SWが拡張ホストiframe等をこの形で取得する）。
        // 索引キーは.html付きのため、付けて引き直す。
        // relも.html付きに揃えないと陳腐判定で外されてしまう
        const htmlRel = rel + '.html'
        if (opfsEntries.has('app/' + htmlRel)) {
          key = 'app/' + htmlRel
          rel = htmlRel
        }
      }
    } else {
      if (url.search) return null
      key = opfsEntries.has('toolchain/' + url.href)
        ? 'toolchain/' + url.href
        : (opfsSuffix.get(url.href) ?? null)
    }
    if (key == null) return null
    return { key, entry: opfsEntries.get(key), rel }
  }

  // エントリが現行ビルド・固定範囲に対して古いか（設計 §5）。
  // app／pyside6専用区分はマニフェストハッシュと照合し、不一致・
  // 削除済みパスは古い本文を配信しない。toolchain区分は固定
  // バージョン範囲外を古いとする。その他区分は所有側の管理に任せ、
  // ここでは判定しない
  function opfsEntryStale(key, entry, rel) {
    const slash = key.indexOf('/')
    const category = key.slice(0, slash)
    const rest = key.slice(slash + 1)
    if (category === 'toolchain') {
      return (
        TOOLCHAIN_PREFIXES.length > 0 &&
        !TOOLCHAIN_PREFIXES.some((prefix) => rest.startsWith(prefix))
      )
    }
    if (rel != null && (category === 'app' || category === 'pyside6' || category.startsWith('pyside6-'))) {
      // 復旧ページはオフライン入口として残す（マニフェスト対象外）
      if (rel === 'recovery.html') return false
      const expected = MANIFEST_HASHES[rel]
      if (expected) return entry.sha256 !== expected
      return MANIFEST_HASH_COUNT > 0
    }
    return false
  }

  // 索引エントリを外す（本文はactivate時gc等で消える）。
  // メモリ索引からは即座に外し、永続側は非同期に追随する
  function scheduleOpfsEntryRemoval(key, event) {
    if (opfsEntries != null) opfsEntries.delete(key)
    if (opfsSuffix != null) {
      for (const [suffix, suffixKey] of opfsSuffix) {
        if (suffixKey === key) opfsSuffix.delete(suffix)
      }
    }
    if (opfsStore == null) return
    const removal = opfsStore.removeEntries([key]).catch((e) => {
      console.warn('coi-serviceworker: OPFS索引エントリ削除に失敗', key, e)
    })
    if (event) {
      try {
        event.waitUntil(removal)
      } catch (e) {
        /* waitUntil不可でも削除自体は進む */
      }
    }
  }

  // OPFSから配信する。ヒットしなければnull（呼び出し側が
  // Cache Storage→ネットワークへ進む）。本文欠落・サイズ不一致を
  // 検出したらエントリを索引から外してnullを返す（設計 §3）
  async function serveFromOpfs(request, event, options) {
    if (!(await loadOpfsIndex(false))) return null
    const url = new URL(request.url)
    const hit = opfsLookup(url)
    if (hit == null) return null
    if (opfsEntryStale(hit.key, hit.entry, hit.rel)) {
      scheduleOpfsEntryRemoval(hit.key, event)
      return null
    }
    let file
    try {
      file = await opfsStore.getObjectFile(hit.entry.sha256)
    } catch (e) {
      // 一時的な読み取り失敗ではエントリを消さずフォールスルーする
      console.warn('coi-serviceworker: OPFS本文の読み取りに失敗', hit.key, e)
      return null
    }
    if (file == null || file.size !== hit.entry.bytes) {
      scheduleOpfsEntryRemoval(hit.key, event)
      return null
    }
    const headers = new Headers()
    headers.set(
      'Content-Type',
      hit.entry.contentType ||
        previewMime(hit.rel != null ? hit.rel : url.pathname)
    )
    headers.set('Content-Length', String(file.size))
    // HTTPキャッシュへ二重に残さず、更新時の陳腐化も避ける
    headers.set('Cache-Control', 'no-store')
    const response = new Response(
      request.method === 'HEAD' ? null : file,
      { status: 200, headers }
    )
    // 復旧ページはCOOP/COEPなしが前提のため合成しない
    return options != null && options.coi === false
      ? response
      : withCoiHeaders(response, request)
  }

  // activate時のOPFS整理（設計 §4・§5）: マニフェスト不一致・
  // 削除パス・固定範囲外ツールチェーンのエントリを外し、未参照本文を
  // gcし、OPFSと重複するCache Storageエントリを横断削除する
  async function cleanupOpfsOnActivate() {
    if (opfsStore == null) return
    if (!(await loadOpfsIndex(true))) return
    const removeKeys = []
    for (const [key, entry] of opfsEntries) {
      const rest = key.slice(key.indexOf('/') + 1)
      const rel =
        rest.startsWith('http://') || rest.startsWith('https://')
          ? null
          : rest
      if (opfsEntryStale(key, entry, rel)) removeKeys.push(key)
    }
    if (removeKeys.length > 0) {
      await opfsStore.removeEntries(removeKeys)
      await loadOpfsIndex(true)
    }
    // 重複削除: OPFSにあるURLのCache Storage複製を消す
    // （通常利用で紛れ込んだ分・移行期の旧保存分の後始末）
    const urls = new Set()
    const scope = swSelf.registration.scope
    for (const key of opfsEntries.keys()) {
      const rest = key.slice(key.indexOf('/') + 1)
      if (rest.startsWith('http://') || rest.startsWith('https://')) {
        urls.add(rest)
      } else {
        urls.add(new URL(rest, scope).href)
        if (rest === 'index.html') urls.add(scope)
        // クリーンURL（.html除去）でキャッシュされた複製も消す
        if (rest.endsWith('.html')) {
          urls.add(new URL(rest.slice(0, -'.html'.length), scope).href)
        }
      }
    }
    if (urls.size > 0) {
      for (const name of await caches.keys()) {
        // プレビュー登録は資産キャッシュではないため触らない
        if (name === 'code-static-preview-registry') continue
        const cache = await caches.open(name)
        for (const request of await cache.keys()) {
          if (urls.has(request.url)) {
            await cache.delete(request).catch(() => {})
          }
        }
      }
    }
    await opfsStore.gc()
  }

  // precacheの旧世代コピー（設計 §5）: OPFSに無いコアファイルは、
  // 旧世代Cache Storageに同一ハッシュの本文があればコピーして
  // fetchを避ける。ハッシュ付きassetsは名前自体が内容ハッシュのため、
  // マニフェストが無い場合（dev等）でも名前一致でコピーしてよい
  async function copyFromPreviousAppCache(url, rel, cache) {
    const expected = MANIFEST_HASHES[rel]
    if (!expected && !rel.includes('assets/')) return false
    if (expected && OpfsCacheCore == null) return false
    for (const name of await caches.keys()) {
      if (!name.startsWith('code-static-app-') || name === APP_CACHE) {
        continue
      }
      const cached = await validCached(await caches.open(name), url)
      if (cached == null) continue
      if (expected) {
        const hash = await OpfsCacheCore.sha256Hex(
          await cached.clone().arrayBuffer()
        ).catch(() => null)
        if (hash !== expected) continue
      }
      await cache.put(url, cached)
      return true
    }
    return false
  }

  swSelf.addEventListener('install', (event) => {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(APP_CACHE)
        // プリキャッシュは全てコアファイル（index.html・参照アセット・
        // PWA資産）。1つでも欠けたままactivateすると、旧キャッシュ削除後に
        // オフライン起動できない／旧タブの遅延チャンクが404になる不完全な
        // 世代が残るため、失敗したらinstall自体を失敗させて旧SW・旧キャッシュ
        // を保持する（次回更新確認で再試行される）
        const failures = []
        // OPFSに現行ビルドと同一ハッシュの本文があるコアファイルは
        // precache自体を省略する（OPFSから配信される。設計 §3）。
        // OPFS不可・破損時は通常どおり全件取得する
        await loadOpfsIndex(true)
        await Promise.all(
          PRECACHE_URLS.map(async (url) => {
            try {
              const rel =
                url === './' ? 'index.html' : url.replace(/^\.\//, '')
              const hit = opfsLookup(new URL(url, swSelf.registration.scope))
              if (
                hit != null &&
                !opfsEntryStale(hit.key, hit.entry, rel) &&
                (await opfsStore
                  .hasObject(hit.entry.sha256, hit.entry.bytes)
                  .catch(() => false))
              ) {
                return
              }
              if (await copyFromPreviousAppCache(url, rel, cache)) return
              const response = await fetch(url, { cache: 'reload' })
              if (!response.ok || response.status !== 200) {
                throw new Error('HTTP ' + response.status)
              }
              await cache.put(url, response)
            } catch (e) {
              failures.push(url + ' (' + (e && e.message ? e.message : e) + ')')
            }
          })
        )
        if (failures.length > 0) {
          // 不完全な新世代キャッシュを残さない（旧世代フォールバック検索で
          // 拾われないように）
          await caches.delete(APP_CACHE).catch(() => {})
          throw new Error(
            'precache failed, install aborted: ' + failures.join(', ')
          )
        }
        await swSelf.skipWaiting()
      })()
    )
  })

  swSelf.addEventListener('activate', (event) => {
    event.waitUntil(
      (async () => {
        // 旧ビルドのアプリキャッシュを整理する（ツールチェーンは残す）。
        // 直前世代だけは /assets/ 配下を残す: 更新前に開いていた旧タブが
        // 遅延チャンク（旧ハッシュ資産）を要求したとき、サーバからは
        // 削除済みで404になるため、cacheFirstの旧世代フォールバックで
        // 供給して強制リロード（作業状態喪失）を避ける。
        // それより古い世代と、直前世代の非assets（index.html等、古い
        // シェルを掴む原因）は削除する。容量は最大で約2世代分になる
        const appCaches = (await caches.keys()).filter((name) =>
          name.startsWith('code-static-app-')
        )
        const previous = appCaches.filter((name) => name !== APP_CACHE).pop()
        for (const name of appCaches) {
          if (name === APP_CACHE) continue
          if (name !== previous) {
            await caches.delete(name)
            continue
          }
          try {
            const prevCache = await caches.open(name)
            for (const request of await prevCache.keys()) {
              if (!new URL(request.url).pathname.includes('/assets/')) {
                await prevCache.delete(request)
              }
            }
          } catch (e) {
            console.warn('previous app cache prune failed', e)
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
        // ギャラリー拡張キャッシュから、インストール記録・記録
        // バックアップに無い拡張／旧バージョンのエントリを掃除する
        // （記録が読めない場合は何も消さない。pruneGalleryCache参照）
        try {
          await pruneGalleryCache()
        } catch (e) {
          console.warn('gallery cache prune failed', e)
        }
        // OPFS明示保存分の整理（不一致・削除パス・範囲外の削除、
        // 未参照本文gc、Cache Storage重複削除。設計 §4・§5）。
        // 失敗してもactivateは止めない（次回更新時に再試行される）
        try {
          await cleanupOpfsOnActivate()
        } catch (e) {
          console.warn('opfs cache cleanup failed', e)
        }
        await swSelf.clients.claim()
        // 旧ページコード救済: 旧SW制御下で読み込まれた文書はCOEPヘッダが
        // 付いておらず隔離未成立だが、ページ側の自己修復コードも旧版
        // （リロード試行を使い切っている等）だと自力でリロードできない。
        // 新コードのページは隔離状態を応答するので、応答が無いクライアント
        // （旧コード）だけをnavigateして新SW下で読み直させる。
        // 隔離済みタブや新コードのタブは触らない（作業状態を失わない）
        try {
          const scopePath = new URL(swSelf.registration.scope).pathname
          const clients = await swSelf.clients.matchAll({
            type: 'window',
            includeUncontrolled: true
          })
          for (const client of clients) {
            const url = new URL(client.url)
            if (
              url.origin !== swSelf.location.origin ||
              (url.pathname !== scopePath &&
                url.pathname !== scopePath + 'index.html')
            ) {
              continue
            }
            const isolated = await new Promise((resolve) => {
              const channel = new MessageChannel()
              const timer = setTimeout(() => resolve(null), 1000)
              channel.port1.onmessage = (event) => {
                clearTimeout(timer)
                resolve(!!(event.data && event.data.crossOriginIsolated))
              }
              try {
                client.postMessage({ type: 'code-static-coi-check' }, [
                  channel.port2
                ])
              } catch (e) {
                clearTimeout(timer)
                resolve(null)
              }
            })
            if (isolated === null && typeof client.navigate === 'function') {
              console.warn(
                'coi-serviceworker: 旧ページコードのクライアントを再読み込みします',
                client.url
              )
              await client.navigate(client.url).catch(() => {})
            }
          }
        } catch (e) {
          console.warn('coi-serviceworker: クライアント救済に失敗', e)
        }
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
      request && request.destination === 'iframe' ? 'require-corp' : COEP_VALUE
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

  // fetchの落とし穴対策:
  // - 304が返るとCOEPヘッダ無しのままWorker起動等が弾かれるため再取得する
  // - cache: only-if-cached のリクエストはSW内fetchで失敗し得るため
  //   通常モードで取り直す
  async function fetchNetwork(request, init) {
    let response
    try {
      response = await fetch(request, init)
    } catch (e) {
      if (request.cache === 'only-if-cached') {
        return fetch(request.url, { cache: 'default', credentials: 'same-origin' })
      }
      throw e
    }
    if (response.status === 304) {
      response = await fetch(request.url, {
        cache: 'reload',
        credentials: 'same-origin'
      })
    }
    return response
  }

  async function networkOnly(request) {
    return withCoiHeaders(await fetchNetwork(request), request)
  }

  // respondWithのPromiseがrejectするとブラウザはCOEPヘッダ無しの
  // ネットワーク取得へフォールバックし、Worker起動が
  // 「not-set cross-origin-embedder-policy」で弾かれる。
  // 例外時はネットワーク取得＋COIヘッダで返し、それも駄目なら
  // COIヘッダ付き504を返す（rejectしない）
  function safeRespond(event, promise, request) {
    event.respondWith(
      Promise.resolve(promise).catch(async (e) => {
        console.warn('coi-serviceworker: fetch handler error', request.url, e)
        try {
          return await networkOnly(request)
        } catch {
          return withCoiHeaders(
            new Response('service worker fetch failed', { status: 504 }),
            request
          )
        }
      })
    )
  }

  // キャッシュ済みレスポンスが正常（200）か。過去の不具合や手動操作で
  // 非200が混入していたら捨ててネットワークへ行く（掴み続けない）
  async function validCached(cache, request, ignoreSearch) {
    // Vary（CDNのAccept-Encoding等）で照合が外れるとオフラインで
    // 取得済み資産が引けないため、URL一致で引く
    const cached = await cache.match(request, {
      ignoreVary: true,
      ignoreSearch: !!ignoreSearch
    })
    if (!cached) return null
    if (cached.status !== 200) {
      await cache.delete(request, { ignoreSearch: !!ignoreSearch }).catch(
        () => {}
      )
      return null
    }
    return cached
  }

  // マニフェスト既知の同一オリジン静的資産か（クエリで本文が変わらない）。
  // Webview iframeは毎回ランダムなクエリ付きURLで開かれるため、
  // 保存・照合はクエリ無しURLへ正規化しないとオフラインで引けない
  function manifestRelOf(url) {
    if (url.origin !== swSelf.location.origin) return null
    let rel = relPathOf(url)
    if (rel == null) return null
    if (rel === '') rel = 'index.html'
    if (MANIFEST_HASHES[rel]) return rel
    if (MANIFEST_HASHES[rel + '.html']) return rel + '.html'
    return null
  }

  function querylessHref(url, rel) {
    const clean = new URL(url.href)
    clean.search = ''
    clean.hash = ''
    if (rel != null) {
      const scopePath = new URL(swSelf.registration.scope).pathname
      clean.pathname = scopePath + rel
    }
    return clean.href
  }

  // ハッシュ付き資産が404 = 古いindex.html（削除済み資産を参照）を
  // 掴んでいる可能性が高い。キャッシュしたindex.htmlを捨て、
  // ページ側の自己修復（キャッシュ掃除+再読み込み）を促す。
  // 呼ぶのはサーバが404を返したときだけ。ネットワークエラー
  // （オフライン・一時的な切断）では呼ばない。実際に掃除+再読み込み
  // するかはページ側が新index.htmlの取得成功を確認してから決める
  async function notifyAssetMissing(url) {
    try {
      const cache = await caches.open(APP_CACHE)
      await cache.delete('./index.html')
      await cache.delete('./')
    } catch (e) {
      /* ignore */
    }
    const clients = await swSelf.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    })
    for (const client of clients) {
      client.postMessage({ type: 'code-static-asset-missing', url, status: 404 })
    }
  }

  // cache-first（ハッシュ付きアセット / 固定バージョンCDN資産）
  async function cacheFirst(request, cacheName, event) {
    // cache: 'reload' / 'no-store' は再試行側の明示的な再取得要求。
    // OPFS・SWキャッシュを引かずネットワークへ行く（成功時は保存）
    const bypassCache =
      request.cache === 'reload' || request.cache === 'no-store'
    // 配信順序: OPFS → Cache Storage → ネットワーク（設計 §3）
    if (!bypassCache) {
      const opfs = await serveFromOpfs(request, event)
      if (opfs != null) return opfs
    }
    const cache = await caches.open(cacheName)
    const manifestRel = manifestRelOf(new URL(request.url))
    const cached = bypassCache
      ? null
      : (await validCached(cache, request)) ||
        (manifestRel != null
          ? await validCached(
              cache,
              querylessHref(new URL(request.url), manifestRel),
              true
            )
          : null)
    if (cached) return withCoiHeaders(cached, request)
    // 旧タブの遅延チャンク: 現世代に無いハッシュ資産は直前世代キャッシュ
    // （activate時にassetsのみ保持）から供給する。現世代へコピーしない
    // （新シェルが旧資産を掴み続ける原因にしない）
    if (cacheName === APP_CACHE) {
      const url = new URL(request.url)
      if (
        url.origin === swSelf.location.origin &&
        url.pathname.includes('/assets/')
      ) {
        for (const name of await caches.keys()) {
          if (!name.startsWith('code-static-app-') || name === APP_CACHE) {
            continue
          }
          const prev =
            (await validCached(await caches.open(name), request)) ||
            (manifestRel != null
              ? await validCached(
                  await caches.open(name),
                  querylessHref(url, manifestRel),
                  true
                )
              : null)
          if (prev) return withCoiHeaders(prev, request)
        }
      }
    }
    // ネットワークエラー（オフライン・一時的な切断）はデプロイ更新の
    // 不整合とは限らないため、自己修復は促さずそのまま伝播させる。
    // 一時オフラインでキャッシュ全削除+強制リロードが走るのを防ぐ
    // ツールチェーンCDN取得は、一時障害（5xx・ネットワークエラー）で
    // 合成504に落とす前にSW内でも短く再試行する。fetchBytesCappedを
    // 経由しない動的import等の取得にも効く。クライアント側再試行
    // （fetchBytesCapped、最大5回）と重なるためSW側は最大3回・短間隔
    let response
    const maxAttempts = cacheName === TOOLCHAIN_CACHE ? 3 : 1
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetchNetwork(
          request,
          attempt === 0 ? undefined : { cache: 'reload' }
        )
      } catch (e) {
        if (attempt >= maxAttempts - 1) throw e
        await new Promise((r) => setTimeout(r, 500 * 3 ** attempt))
        continue
      }
      if (response.status < 500 || attempt >= maxAttempts - 1) break
      await response.body?.cancel().catch(() => {})
      await new Promise((r) => setTimeout(r, 500 * 3 ** attempt))
    }
    if (response.ok && response.status === 200) {
      // マニフェスト既知資産はクエリ無しURLで保存する（次回の
      // ランダムクエリ付き要求でも引けるように）
      await cache
        .put(
          manifestRel != null
            ? querylessHref(new URL(request.url), manifestRel)
            : request,
          response.clone()
        )
        .catch(() => {})
    } else {
      // 404等のエラーレスポンスはキャッシュしない（掴み続けない）
      await cache.delete(request).catch(() => {})
      // 自己修復を促すのは、サーバが応答したうえで同一オリジンの
      // ハッシュ付き資産（/assets/）が404だった場合のみ
      // （CDNツールチェーンの404や5xxでは促さない）
      const url = new URL(request.url)
      if (
        response.status === 404 &&
        url.origin === swSelf.location.origin &&
        url.pathname.includes('/assets/')
      ) {
        await notifyAssetMissing(request.url)
      }
    }
    return withCoiHeaders(response, request)
  }

  // stale-while-revalidate（同一オリジンの非ハッシュ資産）
  async function staleWhileRevalidate(request, event) {
    const bypassCache =
      request.cache === 'reload' || request.cache === 'no-store'
    if (!bypassCache) {
      const opfs = await serveFromOpfs(request, event)
      if (opfs != null) return opfs
    }
    const cache = await caches.open(APP_CACHE)
    const manifestRel = manifestRelOf(new URL(request.url))
    const cached =
      (await validCached(cache, request)) ||
      (manifestRel != null
        ? await validCached(
            cache,
            querylessHref(new URL(request.url), manifestRel),
            true
          )
        : null)
    // マニフェスト一致時の再検証fetch抑制（設計 §5）: 同一オリジン
    // ファイルの中身が変わるのはデプロイ時だけで、デプロイされれば
    // 新しいSW（新しいAPP_CACHE世代）がinstallされる。現世代
    // キャッシュ内のコピーは現ビルドのものとして再検証しない。
    // 例外（ナビゲーション・offline-manifest.json・動的経路・
    // SWスクリプト）はfetchハンドラ側で別経路に振り分け済み
    if (cached && !bypassCache && manifestRel != null) {
      return withCoiHeaders(cached, request)
    }
    const network = fetchNetwork(request)
      .then(async (response) => {
        if (response.ok && response.status === 200) {
          await cache
            .put(
              manifestRel != null
                ? querylessHref(new URL(request.url), manifestRel)
                : request,
              response.clone()
            )
            .catch(() => {})
        } else if (response.status === 404) {
          // 削除されたファイルの古いキャッシュを残さない
          await cache.delete(request).catch(() => {})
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

  // ナビゲーション: network-first（HTTPキャッシュは再検証）、
  // オフライン時はキャッシュしたindex.html
  async function navigate(request, event) {
    const cache = await caches.open(APP_CACHE)
    const url = new URL(request.url)
    const scopePath = new URL(swSelf.registration.scope).pathname
    const rel = url.pathname.startsWith(scopePath)
      ? url.pathname.slice(scopePath.length)
      : url.pathname
    const isAppDocument =
      request.destination === 'document' && (rel === '' || rel === 'index.html')
    // マニフェスト既知の静的資産へのiframeナビゲーション
    // （VSCode Webview host/fake/拡張ホスト等。URLには毎回ランダムな
    // クエリが付く）は、本文がビルドで固定されるためキャッシュ優先で
    // 配信する。従来はnetwork-firstで保存もされず、明示保存（OPFS）が
    // 現行版でない環境ではオフライン初回表示がエラー頁になっていた
    // （2027-01-02 Arduinoエミュレータ実機報告）
    const manifestRel = isAppDocument ? null : manifestRelOf(url)
    if (manifestRel != null) {
      const opfs = await serveFromOpfs(request, event).catch(() => null)
      if (opfs != null) return opfs
      const clean = querylessHref(url, manifestRel)
      const cached =
        (await validCached(cache, clean, true)) ||
        (await validCached(cache, request, true))
      if (cached) return withCoiHeaders(cached, request)
      for (const name of await caches.keys()) {
        if (!name.startsWith('code-static-app-') || name === APP_CACHE) {
          continue
        }
        const prev = await validCached(
          await caches.open(name),
          clean,
          true
        )
        if (prev) return withCoiHeaders(prev, request)
      }
    }
    try {
      // GitHub PagesのCache-Control（max-age=600）で古いindex.htmlが
      // HTTPキャッシュから返り、削除済みハッシュ資産を参照し続けるのを防ぐ
      // iframeナビゲーション（VSCode Webviewのfake.html等）は、navigate
      // リクエストをそのままfetchするとredirect:manualで308が返り、
      // 合成レスポンスとして返すとブラウザがERR_FAILEDにする
      // （Cloudflare PagesのクリーンURLリダイレクトで顕在化し、
      // diagram/emulator/notebook等のWebviewが空白になった）。
      // URL指定fetchでリダイレクトを追従して200本文を返す
      const response = isAppDocument
        ? await fetchNetwork(request, { cache: 'no-cache' })
        : await fetch(
            // クリーンURL（.html除去）を直接取得し、308自体を踏まない
            request.url.replace(/\.html(\?|$)/, '$1'),
            { cache: 'no-cache', credentials: 'same-origin' }
          )
      if (response.ok && response.status === 200) {
        if (isAppDocument) {
          // OPFSに現行index.htmlがある場合はCache Storageへ二重に
          // 入れない（オフライン時はOPFSから配信する）
          const hit = opfsLookup(url)
          if (hit == null || opfsEntryStale(hit.key, hit.entry, 'index.html')) {
            await cache.put('./index.html', response.clone()).catch(() => {})
          }
        } else if (manifestRel != null) {
          // 次回のオフライン表示用にクエリ無しURLで保存する
          await cache
            .put(querylessHref(url, manifestRel), response.clone())
            .catch(() => {})
        }
      }
      return withCoiHeaders(response, request)
    } catch (e) {
      // オフライン時: OPFS（明示保存分）を優先し、無ければ
      // Cache Storageのコピーを使う（設計 §3）。クエリ付きURLは
      // クエリ無し保存分・直前世代分も引く
      const opfs = await serveFromOpfs(request, event).catch(() => null)
      if (opfs != null) return opfs
      let cached =
        (await validCached(cache, request, true)) ||
        (manifestRel != null
          ? await validCached(cache, querylessHref(url, manifestRel), true)
          : null) ||
        (isAppDocument ? await validCached(cache, './index.html') : null)
      if (!cached && manifestRel != null) {
        for (const name of await caches.keys()) {
          if (!name.startsWith('code-static-app-') || name === APP_CACHE) {
            continue
          }
          cached = await validCached(
            await caches.open(name),
            querylessHref(url, manifestRel),
            true
          )
          if (cached) break
        }
      }
      if (cached) return withCoiHeaders(cached, request)
      throw e
    }
  }

  // ---- ギャラリー（Open VSX）Web拡張資源 ----
  // 拡張ホスト（同一オリジンiframe内のWorker）・ワークベンチ本体からの
  // 取得はこのSWを通る。Webview内側iframeからの取得はWebview用SW
  // （スコープ/assets/）が処理し、そちらは別キャッシュ
  // （code-static-gallery-webview-v1、vsix-webview-sw-patch.js）。
  // 保存規約は src/core/gallery-offline.ts の一括取得と共通:
  // キーはURL文字列、Vary・Content-Encoding・Content-Lengthを落とし、
  // 既知の拡張子はMIME表でContent-Typeを付け直す（実サーバは.jsでも
  // text/plain + nosniffを返すため）
  async function galleryCacheFirst(request, event) {
    const cache = await caches.open(GALLERY_CACHE)
    // cache: 'reload' / 'no-store' は明示的な再取得要求（cacheFirstと同じ）
    const bypassCache =
      request.cache === 'reload' || request.cache === 'no-store'
    if (!bypassCache) {
      const opfs = await serveFromOpfs(request, event)
      if (opfs != null) return opfs
      const cached = await cache.match(request.url).catch(() => undefined)
      if (cached && cached.status === 200) {
        return withCoiHeaders(cached, request)
      }
      if (cached) await cache.delete(request.url).catch(() => {})
    }
    // no-cors要求（拡張機能ビューのアイコン等）もCORSで取り直して
    // 保存できる形にする。実サーバは Access-Control-Allow-Origin: *
    // を返す。一時障害（5xx・ネットワークエラー）はツールチェーン
    // 取得と同様に短く再試行する
    let response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await fetch(request.url, {
          mode: 'cors',
          credentials: 'omit',
          cache: attempt === 0 ? 'default' : 'reload'
        })
      } catch (e) {
        if (attempt >= 2) throw e
        await new Promise((r) => setTimeout(r, 500 * 3 ** attempt))
        continue
      }
      if (response.status < 500 || attempt >= 2) break
      await response.body?.cancel().catch(() => {})
      await new Promise((r) => setTimeout(r, 500 * 3 ** attempt))
    }
    if (response.status !== 200) {
      // 非200は保存しない。既存エントリも消さない: バージョン固定URLの
      // 資源は不変のはずで、404等は一時的な不整合の可能性があるため、
      // オフライン用に保持した複製を優先する
      return withCoiHeaders(response, request)
    }
    const headers = new Headers(response.headers)
    const ext =
      new URL(request.url).pathname.split('.').pop()?.toLowerCase() ?? ''
    // PREVIEW_MIMEはプレビュー配信節で定義（単一定義の注入）。呼び出しは
    // スクリプト評価後なので参照できる
    if (PREVIEW_MIME[ext]) headers.set('Content-Type', PREVIEW_MIME[ext])
    headers.delete('Vary')
    headers.delete('Content-Encoding')
    headers.delete('Content-Length')
    const stored = new Response(response.body, {
      status: 200,
      statusText: response.statusText,
      headers
    })
    await cache.put(request.url, stored.clone()).catch(() => {})
    return withCoiHeaders(stored, request)
  }

  // IndexedDBを読み取り専用に開く。DBが無い状態でopenすると空のDBが
  // 作られ、後から本体側がストアを作れなくなる恐れがあるため、
  // 存在確認を先に行い、upgradeが走ったら中断する
  // （vsix-webview-sw-patch.jsと同じ方式）。
  // 戻り値: {keys, values} / {absent: true}（DB不在が確定） /
  // null（存在するが読めない、または不在か判定できない）
  async function idbReadAll(dbName, storeName) {
    try {
      if (indexedDB.databases) {
        const dbs = await indexedDB.databases().catch(() => null)
        if (dbs && !dbs.some((d) => d.name === dbName)) {
          return { absent: true }
        }
      }
      const db = await new Promise((resolve) => {
        const req = indexedDB.open(dbName)
        req.onupgradeneeded = (e) => {
          /** @type {IDBOpenDBRequest} */ (e.target).transaction?.abort()
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
        req.onblocked = () => resolve(null)
      })
      if (db == null) return null
      try {
        if (!db.objectStoreNames.contains(storeName)) return null
        return await new Promise((resolve) => {
          const store = db.transaction(storeName, 'readonly').objectStore(storeName)
          const keysRequest = store.getAllKeys()
          const valuesRequest = store.getAll()
          valuesRequest.onsuccess = () =>
            resolve({ keys: keysRequest.result, values: valuesRequest.result })
          valuesRequest.onerror = () => resolve(null)
        })
      } finally {
        db.close()
      }
    } catch (e) {
      return null
    }
  }

  function decodeStoredText(value) {
    if (typeof value === 'string') return value
    if (value instanceof Uint8Array) return new TextDecoder().decode(value)
    if (value instanceof ArrayBuffer) return new TextDecoder().decode(value)
    if (value != null && typeof value === 'object') {
      return new TextDecoder().decode(
        new Uint8Array(Object.values(value))
      )
    }
    return ''
  }

  // 保持すべきギャラリー資源URLの接頭辞（小文字化済み）を集める。
  // 記録（extensions.json）と記録バックアップの両方が読めない場合は
  // nullを返し、呼び出し側は何も消さない（fail-open）。
  // 記録だけ消えてバックアップが残る復旧待ち状態では、バックアップ分を
  // 保持する。バックアップが読めない（DB破損等）場合も何も消さない
  async function galleryKeepPrefixes() {
    const prefixes = new Set()
    const addPrefix = (publisher, name, version) => {
      if (!publisher || !name) return
      const base =
        'https://open-vsx.org/vscode/unpkg/' + publisher + '/' + name + '/'
      // version不明時はその拡張の全バージョンを保持する
      prefixes.add((version ? base + version + '/' : base).toLowerCase())
    }
    const addEntry = (id, version, location) => {
      if (typeof location === 'string' && location !== '') {
        let url = null
        try {
          url = new URL(location)
        } catch (e) {
          /* 不正なlocationはID分割へ落とす */
        }
        if (url != null) {
          const segments = url.pathname.split('/').filter((s) => s !== '')
          if (
            url.origin === 'https://open-vsx.org' &&
            segments[0] === 'vscode' &&
            segments[1] === 'unpkg'
          ) {
            addPrefix(segments[2], segments[3], segments[4])
          }
          // ギャラリー以外のlocation（vsix-files等）は保持対象にしない
          return
        }
      }
      if (typeof id === 'string') {
        const dot = id.indexOf('.')
        if (dot > 0) {
          addPrefix(
            id.slice(0, dot),
            id.slice(dot + 1),
            typeof version === 'string' && version !== '(不明)'
              ? version
              : null
          )
        }
      }
    }
    // 記録バックアップ（code-static-gallery-backup、extension-backup.ts）
    const backupData = await idbReadAll('code-static-gallery-backup', 'extensions')
    // バックアップDBが存在するのに読めない場合は、記録から消えた
    // 拡張（復旧待ち）の分まで消しかねないため何も消さない。
    // DB不在が確定した場合のみ「バックアップ無し」として扱う
    if (backupData == null) return null
    const backups = backupData.absent
      ? []
      : backupData.values.filter((v) => v != null && typeof v === 'object')
    // インストール記録（vscode-userdata:/User/extensions.json）
    let records = null
    const userData = await idbReadAll('vscode-web-db', 'vscode-userdata-store')
    if (userData != null && !userData.absent) {
      const parsed = []
      let found = false
      for (let i = 0; i < userData.keys.length; i++) {
        if (!String(userData.keys[i]).endsWith('/extensions.json')) continue
        found = true
        try {
          const entries = JSON.parse(decodeStoredText(userData.values[i]))
          if (Array.isArray(entries)) parsed.push(...entries)
        } catch (e) {
          /* 壊れた記録は無視する（バックアップ側で保持される） */
        }
      }
      if (found) records = parsed
    }
    if (records == null && backups.length === 0) {
      return null
    }
    for (const entry of records ?? []) {
      const loc = entry?.location
      const location =
        loc != null && typeof loc === 'object' && loc.scheme != null
          ? loc.scheme + '://' + (loc.authority ?? '') + (loc.path ?? '')
          : null
      addEntry(entry?.identifier?.id, entry?.version, location)
    }
    for (const entry of backups) {
      addEntry(entry.id, entry.version, entry.location)
    }
    return prefixes
  }

  // アンインストール済み・旧バージョンのギャラリー資源を掃除する。
  // activate時（アプリ更新時）のみ実行し、通常起動では触らない
  async function pruneGalleryCache() {
    const cache = await caches.open(GALLERY_CACHE)
    const requests = await cache.keys()
    if (requests.length === 0) return
    const keep = await galleryKeepPrefixes()
    if (keep == null) return
    const prefixes = [...keep]
    for (const request of requests) {
      const url = request.url.toLowerCase()
      if (!url.startsWith('https://open-vsx.org/vscode/unpkg/')) continue
      if (prefixes.some((prefix) => url.startsWith(prefix))) continue
      await cache.delete(request.url).catch(() => {})
    }
  }

  // ---- プレビュー配信 ----
  const PREVIEW_REGISTRY_CACHE = 'code-static-preview-registry'
  const previewSessions = new Map() // id -> {root, allowScripts}
  // 独自Nodeのhttp疑似サーバ（id集合。永続化しない。SW再起動時は
  // IDE側の実行も終わっているか、再listenで登録し直される）
  const nodeHttpSessions = new Set()
  const livereloadWaiters = new Map() // id -> Set<resolve>
  let previewRegistryLoaded = false

  // src/core/mime.ts の MIME_TABLE を注入（単一定義）
  const PREVIEW_MIME =
    typeof __CODE_STATIC_MIME__ !== 'undefined' ? __CODE_STATIC_MIME__ : {}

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
        for (const [id, entry] of Object.entries(registry)) {
          if (previewSessions.has(id)) continue
          // 旧形式（id -> root文字列）はJS拒否として読む
          if (typeof entry === 'string') {
            previewSessions.set(id, { root: entry, allowScripts: false })
          } else if (entry && typeof entry.root === 'string') {
            previewSessions.set(id, {
              root: entry.root,
              allowScripts: entry.allowScripts === true
            })
          }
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

  // IDEトップページからのメッセージだけ受け付ける。同一オリジンの
  // プレビューコンテンツ（preview/<id>/配下）からSWへ直接postMessage
  // して任意rootを登録・解除できると、ワークスペース外のファイルまで
  // 配信対象にできてしまうため、送信元クライアントのURLで判定する
  function isIdeClient(event) {
    const source = event.source
    if (!source || typeof source.url !== 'string') return false
    try {
      const url = new URL(source.url)
      const scopePath = new URL(swSelf.registration.scope).pathname
      return (
        url.origin === swSelf.location.origin &&
        (url.pathname === scopePath || url.pathname === scopePath + 'index.html')
      )
    } catch (e) {
      return false
    }
  }

  // 素通しページ（drive-auth等）のclientId集合。ページ側が
  // code-static-bypass-client で登録し、fetchハンドラが同期的に
  // event.clientId で判定する。request.referrerは
  // strict-origin-when-cross-originでパスが落ちるため使えない
  // （nonce付きURLをunsafe-urlで漏らすのも避ける）。
  // SW再起動で消えるが、ページは読み込み試行ごとに登録し直す
  const bypassClientIds = new Set()
  function isBypassPageUrl(rawUrl) {
    try {
      const url = new URL(rawUrl)
      if (url.origin !== swSelf.location.origin) return false
      const scopePath = new URL(swSelf.registration.scope).pathname
      const rel = url.pathname.startsWith(scopePath)
        ? url.pathname.slice(scopePath.length)
        : null
      return (
        rel === 'recovery.html' ||
        rel === 'recovery' ||
        rel === 'drive-auth.html' ||
        rel === 'dropbox-auth.html' ||
        rel === 'dropbox-auth' ||
        rel === 'drive-auth' ||
        rel === 'privacy.html' ||
        rel === 'privacy'
      )
    } catch (e) {
      return false
    }
  }

  swSelf.addEventListener('message', (event) => {
    const data = event.data || {}
    if (
      (data.type === 'preview-register' ||
        data.type === 'preview-unregister' ||
        data.type === 'preview-changed' ||
        data.type === 'node-http-register' ||
        data.type === 'node-http-unregister') &&
      !isIdeClient(event)
    ) {
      return
    }
    if (data.type === 'code-static-bypass-client') {
      // 素通しページ自身からの登録だけ受ける（source.urlで検証）
      const source = event.source
      if (source && typeof source.id === 'string' && isBypassPageUrl(source.url)) {
        bypassClientIds.add(source.id)
      }
      const port = event.ports && event.ports[0]
      if (port) port.postMessage({ type: 'code-static-bypass-client' })
    } else if (data.type === 'code-static-sw-info') {
      // デバッグ情報・自己修復用: このSWの世代とCOEPモードを返す。
      // 旧SW（このハンドラが無い版）は応答しないため、ページ側は
      // タイムアウトで「旧世代」と判別できる
      const port = event.ports && event.ports[0]
      if (port) {
        port.postMessage({
          type: 'code-static-sw-info',
          buildVersion: BUILD_VERSION,
          coep: COEP_VALUE,
          isWebKit: IS_WEBKIT,
          scope: swSelf.registration.scope
        })
      }
    } else if (data.type === 'code-static-opfs-cache-updated') {
      // 明示保存（ページ一括ダウンロード・復旧ページzip適用）後の
      // 索引再読通知（設計 §3）。IDEトップページと復旧ページからだけ受ける
      const source = /** @type {Client | null} */ (event.source)
      if (
        isIdeClient(event) ||
        (source && typeof source.url === 'string' && isBypassPageUrl(source.url))
      ) {
        const port = event.ports && event.ports[0]
        ;/** @type {ExtendableMessageEvent} */ (event).waitUntil(
          loadOpfsIndex(true).then((ok) => {
            if (port) {
              port.postMessage({
                type: 'code-static-opfs-cache-updated',
                ok,
                entries: opfsEntries != null ? opfsEntries.size : 0
              })
            }
          })
        )
      }
    } else if (data.type === 'preview-register') {
      if (
        typeof data.id !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(data.id) ||
        typeof data.root !== 'string' ||
        !data.root.startsWith('/')
      ) {
        return
      }
      previewSessions.set(data.id, {
        root: data.root,
        allowScripts: data.allowScripts === true
      })
      previewRegistryLoaded = true
      ;/** @type {ExtendableMessageEvent} */ (event).waitUntil(
        savePreviewRegistry()
      )
    } else if (data.type === 'preview-unregister') {
      previewSessions.delete(data.id)
      ;/** @type {ExtendableMessageEvent} */ (event).waitUntil(
        savePreviewRegistry()
      )
    } else if (data.type === 'node-http-register') {
      if (
        typeof data.id === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(data.id)
      ) {
        nodeHttpSessions.add(data.id)
      }
    } else if (data.type === 'node-http-unregister') {
      nodeHttpSessions.delete(data.id)
    } else if (data.type === 'preview-changed') {
      const waiters = livereloadWaiters.get(data.id)
      if (waiters) {
        livereloadWaiters.delete(data.id)
        for (const resolve of waiters) resolve()
      }
    }
  })

  function previewHeaders(contentType, request, blockScripts, scriptNonce) {
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Cross-Origin-Embedder-Policy':
        request && request.destination === 'iframe' ? 'require-corp' : COEP_VALUE,
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Content-Type-Options': 'nosniff'
    }
    // 同一オリジン版は既定でJS実行を拒否する。文書のmeta CSPでは
    // 緩められないヘッダCSPで、インライン/外部/イベントハンドラ/
    // javascript: URL/Workerをまとめて止める。ライブリロード用
    // スクリプトだけは応答ごとに生成するnonceで通す（配信コンテンツ
    // 側はnonceを知り得ない）
    if (blockScripts) {
      headers['Content-Security-Policy'] =
        (scriptNonce
          ? "script-src 'nonce-" + scriptNonce + "'; "
          : "script-src 'none'; ") +
        "script-src-attr 'none'; worker-src 'none'; object-src 'none'; " +
        // 外部サイトのiframe埋め込みも塞ぐ。プレビュータブの祖先は
        // 全てIDEオリジン（Webview含む。2026-12-18実測）なので通る
        "frame-ancestors 'self'"
    }
    // COOPは新規タブ（トップレベル）時のみ。iframe埋め込み時に付けると
    // sandbox化されたWebview内iframe等でブロックされる
    if (request && request.destination === 'document') {
      headers['Cross-Origin-Opener-Policy'] = 'same-origin'
    }
    return headers
  }

  // detailにはリクエストパス（relPath）が含まれるため、IDEオリジンでの
  // 反射XSSを防ぐために必ずエスケープする
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function previewErrorPage(status, title, detail, request) {
    const scope = swSelf.registration.scope
    const body =
      '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
      '<title>' + status + ' ' + escapeHtml(title) + '</title></head><body>' +
      '<h1>' + status + ' ' + escapeHtml(title) + '</h1><p>' + escapeHtml(detail) + '</p>' +
      '<p><a href="' + escapeHtml(scope) + '">code-staticを開く</a></p></body></html>'
    return new Response(body, {
      status,
      headers: previewHeaders('text/html; charset=utf-8', request)
    })
  }

  // JS拒否中の同一オリジンプレビューはiframe表示のみ許可する。
  // 判定材料:
  // - プレビュータブのiframe遷移: request.destination === 'iframe'
  // - プレビュー内ページからのサブリソース（CSS・画像・fetch・
  //   ライブリロード）: 発信クライアント（event.clientId）のURLが
  //   当該 preview/<id>/ 配下。clientIdが取れない環境向けに
  //   referrer（同一オリジンではパスまで残る）でも判定する。
  //   referrerは発信ページのURLそのものなので、無関係ページが
  //   preview配下を名乗ることはできない
  // トップレベル遷移（新規タブ・直打ち・リンククリック）は
  // destination === 'document' になり、ここで弾かれる
  function isPreviewPathUrl(rawUrl, id) {
    try {
      const url = new URL(rawUrl)
      const scopePath = new URL(swSelf.registration.scope).pathname
      return (
        url.origin === swSelf.location.origin &&
        url.pathname.startsWith(scopePath + 'preview/' + id + '/')
      )
    } catch (e) {
      return false
    }
  }

  async function previewIframeOnlyAllows(event, request, id) {
    if (request.destination === 'iframe') {
      // 外部サイトからの埋め込みは弾く。プレビュータブ内iframeの
      // referrerは同一オリジン（Webview文書。2026-12-18実測）。
      // referrerが無い場合はここでは通し、CSP frame-ancestors
      // 'self' が外部埋め込みの描画を止める
      if (!request.referrer) return true
      try {
        return new URL(request.referrer).origin === swSelf.location.origin
      } catch (e) {
        return false
      }
    }
    if (request.referrer && isPreviewPathUrl(request.referrer, id)) {
      return true
    }
    if (!event.clientId) return false
    try {
      const client = await swSelf.clients.get(event.clientId)
      return !!client && isPreviewPathUrl(client.url, id)
    } catch (e) {
      return false
    }
  }

  function previewIframeOnlyError(request) {
    return previewErrorPage(
      403,
      'Forbidden',
      '同一オリジンプレビューのJavaScript拒否設定中は、プレビューは' +
        'IDE内のプレビュータブ（iframe）でのみ表示できます。' +
        '新規タブや直接のURL指定では開けません。' +
        '新規タブで開くには設定 ' +
        'code-static.preview.sameOrigin.allowScripts を有効化してください' +
        '（信頼できる自分のコードでのみ有効化してください）。',
      request
    )
  }

  // IDEページへファイル内容を問い合わせる。複数タブがあれば順に試す
  // （/mntマウントはタブごとに異なるため root-unavailable なら次へ）。
  async function askIdePage(message, timeoutMs) {
    const clients = await swSelf.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    })
    // IDEトップページだけに問い合わせる（Webview/拡張ホストのiframeに
    // 送ると応答が無くタイムアウト待ちになる）
    const scopePath = new URL(swSelf.registration.scope).pathname
    const ideClients = clients.filter((client) => {
      const url = new URL(client.url)
      return (
        url.origin === swSelf.location.origin &&
        (url.pathname === scopePath || url.pathname === scopePath + 'index.html')
      )
    })
    // 全タブへ並行に問い合わせる（直列だと応答しないタブ1つで
    // 8秒×タブ数待たされる）。503でない最初の応答を優先する
    const results = await Promise.all(
      ideClients.map(
        (client) =>
          new Promise((resolve) => {
            const channel = new MessageChannel()
            const timer = setTimeout(() => {
              channel.port1.close()
              resolve(null)
            }, timeoutMs || 8000)
            channel.port1.onmessage = (event) => {
              clearTimeout(timer)
              channel.port1.close()
              resolve(event.data)
            }
            client.postMessage(message, [channel.port2])
          })
      )
    )
    return (
      results.find((result) => result != null && result.status !== 503) ??
      results.find((result) => result != null) ??
      null
    )
  }

  function livereloadSnippet(nonce) {
    return (
      '<script' +
      (nonce ? ' nonce="' + nonce + '"' : '') +
      '>(function(){async function poll(){try{' +
      "var r=await fetch('__code_static_livereload__', {cache:'no-store'});" +
      'if(r.status===200){location.reload();return;}' +
      '}catch(e){await new Promise(function(res){setTimeout(res,1000)});}' +
      'poll();}poll();})();</' +
      'script>'
    )
  }

  function randomNonce() {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  }

  async function serveNodeHttp(request, id, relPath) {
    const url = new URL(request.url)
    const headers = {}
    request.headers.forEach((value, name) => {
      headers[name] = value
    })
    let body = null
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = await request.arrayBuffer()
      if (body.byteLength > 16 * 1024 * 1024) {
        return previewErrorPage(
          413,
          'Payload Too Large',
          'リクエスト本文が上限（16MB）を超えています。',
          request
        )
      }
    }
    const result = await askIdePage(
      {
        type: 'node-http-request',
        id,
        method: request.method,
        url: '/' + relPath + url.search,
        headers,
        body
      },
      65000
    )
    if (result == null || result.status === 503) {
      return previewErrorPage(
        503,
        'Service Unavailable',
        'Node.jsのhttpサーバが実行されていません。IDEのターミナルでサーバを起動したままにしてください。',
        request
      )
    }
    if (result.status === 413) {
      return previewErrorPage(
        413,
        'Payload Too Large',
        'リクエスト本文が上限（16MB）を超えています。',
        request
      )
    }
    const responseHeaders = {}
    for (const [name, value] of result.headers || []) {
      const key = name.toLowerCase()
      // SWが付け直すヘッダと、本文長が変わり得るものは除外する
      if (
        key === 'content-length' ||
        key === 'transfer-encoding' ||
        key === 'connection' ||
        key === 'cross-origin-embedder-policy' ||
        key === 'cross-origin-resource-policy' ||
        key === 'cross-origin-opener-policy'
      ) {
        continue
      }
      if (responseHeaders[name] != null) {
        // set-cookie等の複数値は配列で保持する（Headersが結合する）
        const current = responseHeaders[name]
        responseHeaders[name] = Array.isArray(current)
          ? [...current, value]
          : [current, value]
      } else {
        responseHeaders[name] = value
      }
    }
    const contentType =
      responseHeaders['Content-Type'] ||
      responseHeaders['content-type'] ||
      'text/html; charset=utf-8'
    const baseHeaders = previewHeaders(contentType, request)
    const data = result.data || new ArrayBuffer(0)
    return new Response(
      request.method === 'HEAD' || result.status === 204 || result.status === 304
        ? null
        : data,
      {
        status: result.status,
        statusText: result.statusMessage || undefined,
        headers: {
          ...baseHeaders,
          ...responseHeaders,
          'Content-Length': String(data.byteLength)
        }
      }
    )
  }

  async function servePreview(event, request, id, relPath) {
    // 独自Nodeのhttp疑似サーバ: 全メソッドをIDEページ経由でWorkerへ転送。
    // JS拒否設定の対象は同一オリジンの静的プレビューのみで、
    // Node http疑似サーバは対象外（従来どおり新規タブでも開ける）
    if (nodeHttpSessions.has(id)) {
      return serveNodeHttp(request, id, relPath)
    }
    await loadPreviewRegistry()
    const entry = previewSessions.get(id)
    const root = entry && entry.root
    const blockScripts = !(entry && entry.allowScripts)
    // JS拒否中はiframe表示とその配下のサブリソースだけ通す
    // （ライブリロードのロングポーリングもこの判定を通る）
    if (
      entry &&
      blockScripts &&
      !(await previewIframeOnlyAllows(event, request, id))
    ) {
      return previewIframeOnlyError(request)
    }
    // ライブリロードのロングポーリング
    if (relPath.endsWith('__code_static_livereload__')) {
      const changed = await new Promise((resolve) => {
        let waiters = livereloadWaiters.get(id)
        if (!waiters) livereloadWaiters.set(id, (waiters = new Set()))
        const waiter = () => {
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          // タイムアウトしたwaiterを残さない（蓄積防止）
          waiters.delete(waiter)
          if (waiters.size === 0) livereloadWaiters.delete(id)
          resolve(false)
        }, 25000)
        waiters.add(waiter)
      })
      return new Response(changed ? 'reload' : '', {
        status: changed ? 200 : 204,
        headers: previewHeaders('text/plain; charset=utf-8', request)
      })
    }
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
      const scopePath = new URL(swSelf.registration.scope).pathname
      return new Response(null, {
        status: 301,
        headers: {
          ...previewHeaders('text/plain; charset=utf-8', request, blockScripts),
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
    // HTMLにはライブリロード用スクリプトを注入する（JS拒否中は
    // nonce付きで注入し、CSPでそれだけを通す）
    const scriptNonce =
      blockScripts && contentType.startsWith('text/html')
        ? randomNonce()
        : undefined
    if (contentType.startsWith('text/html')) {
      const html = new TextDecoder().decode(body)
      const snippet = livereloadSnippet(scriptNonce)
      const injected = html.includes('</body>')
        ? html.replace('</body>', snippet + '</body>')
        : html + snippet
      body = new TextEncoder().encode(injected)
    }
    const headers = previewHeaders(
      contentType,
      request,
      blockScripts,
      scriptNonce
    )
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
        'Cross-Origin-Embedder-Policy': COEP_VALUE,
        'Cache-Control': 'no-store'
      }
    })
  }

  // 復旧ページ配信: network-first＋キャッシュフォールバック。
  // 従来はSW素通しで、プリキャッシュ済みコピーがあってもオフラインで
  // 開けなかった（設計 §9の既存不具合）。オンライン時は従来どおり
  // ネットワーク本文をそのまま返し（COOP/COEPは付けない）、
  // コピーをAPP_CACHEへ残す。オフライン時はOPFS明示保存分→
  // Cache Storageコピーの順で返す
  async function serveRecovery(request, event) {
    const cache = await caches.open(APP_CACHE)
    const recoveryUrl = new URL('./recovery.html', swSelf.registration.scope)
    try {
      const response = await fetch(recoveryUrl, {
        cache: 'no-cache',
        credentials: 'same-origin'
      })
      if (response.ok && response.status === 200) {
        await cache.put('./recovery.html', response.clone()).catch(() => {})
      }
      return response
    } catch (e) {
      const opfs = await serveFromOpfs(
        new Request(recoveryUrl),
        event,
        { coi: false }
      ).catch(() => null)
      if (opfs != null) return opfs
      const cached = await validCached(cache, './recovery.html')
      if (cached != null) return cached
      throw e
    }
  }

  swSelf.addEventListener('fetch', (event) => {
    const request = event.request
    const url = new URL(request.url)
    // 登録済み素通しページ（drive-auth等）の要求は一切横取りしない。
    // ナビゲーション素通しだけでは不十分で、ページ内script取得が
    // require-corp救済経路に入りSW生成504になっていた
    if (event.clientId && bypassClientIds.has(event.clientId)) return
    // 復旧ページのナビゲーションは network-first＋キャッシュ
    // フォールバックで配信する（serveRecovery）。オンライン時は
    // ネットワーク直行と等価でCOOP/COEPも付けないため、SWや
    // キャッシュが壊れた状態でも開ける性質は維持しつつ、
    // オフラインでもプリキャッシュ／OPFSコピーを開ける。
    // ナビゲーション以外の復旧ページ配下要求は従来どおり素通しする。
    // Google Drive認証ページも同様に素通しする: COOP/COEPを付けると
    // GISポップアップのopener連携が切れ、Picker iframeがSafariの
    // require-corpでブロックされるため、認証・PickerはCOOP/COEPなしの
    // 専用ページで行う（public/drive-auth.html）。
    // Cloudflare PagesはクリーンURLへ308リダイレクトする
    // （/drive-auth.html → /drive-auth）ため、拡張子なしのパスも
    // 素通し対象にする。これを欠くとリダイレクト先のナビゲーションを
    // SWが横取りしてCOOP/COEPを付け、pages.devでのみ認証・Pickerが
    // 「Popup window closed」で失敗する（2026-12-16実機で確認）。
    // recovery.htmlも同じ理由で両表記を対象にする
    // privacy.html（プライバシーポリシー）も素通しする: OAuthアプリ
    // 公開審査等で直接開かれる単体ページであり、COOP/COEPを付ける
    // 必要がなく、navigate()のindex.htmlキャッシュ汚染も防ぐ
    if (url.origin === swSelf.location.origin) {
      const scopePath = new URL(swSelf.registration.scope).pathname
      const rel = url.pathname.startsWith(scopePath)
        ? url.pathname.slice(scopePath.length)
        : null
      if (rel === 'recovery.html' || rel === 'recovery') {
        if (request.mode === 'navigate') {
          event.respondWith(
            serveRecovery(request, event).catch(
              () =>
                new Response('recovery page unavailable offline', {
                  status: 504,
                  headers: { 'Content-Type': 'text/plain; charset=utf-8' }
                })
            )
          )
        }
        return
      }
      if (
        rel === 'drive-auth.html' ||
        rel === 'dropbox-auth.html' ||
        rel === 'dropbox-auth' ||
        rel === 'drive-auth' ||
        rel === 'privacy.html' ||
        rel === 'privacy'
      ) {
        return
      }
    }
    // 素通しページ（drive-auth等）からのサブリソース要求も素通しする。
    // ナビゲーションをrespondWithしなくても、スコープ内のページはSWの
    // 制御下に入るため、drive-auth.html内のscript取得
    // （accounts.google.com/gsi/client、mode: no-cors）が下の
    // require-corp救済経路に入り、CORS再取得失敗時にSW生成の504が
    // 返っていた（2026-12-17 Safari実機で確認。GIS応答は
    // CORP: cross-originだがACAOを返さないためCORS取得は必ず失敗する）。
    // 認証ページはCOOP/COEPなしが前提なので、配下の取得も一切触らない。
    // 主判定は冒頭のbypassClientIds（ページ登録）。referrer判定は
    // 同一オリジン要求向けの補助（クロスオリジンではパスが落ちる）
    if (request.referrer) {
      try {
        const ref = new URL(request.referrer)
        if (ref.origin === swSelf.location.origin) {
          const scopePath = new URL(swSelf.registration.scope).pathname
          const rel = ref.pathname.startsWith(scopePath)
            ? ref.pathname.slice(scopePath.length)
            : null
          if (
            rel === 'recovery.html' ||
            rel === 'recovery' ||
            rel === 'drive-auth.html' ||
            rel === 'dropbox-auth.html' ||
            rel === 'dropbox-auth' ||
            rel === 'drive-auth' ||
            rel === 'privacy.html' ||
            rel === 'privacy'
          ) {
            return
          }
        }
      } catch (e) {
        /* referrerが不正なら通常経路へ */
      }
    }
    // プレビュー配信（同一スコープ配下の preview/<id>/...）
    if (url.origin === swSelf.location.origin) {
      const scopePath = new URL(swSelf.registration.scope).pathname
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
          event.respondWith(servePreview(event, request, id, relPath))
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
    if (
      request.cache === 'only-if-cached' &&
      url.origin !== swSelf.location.origin
    ) {
      return
    }
    if (!url.protocol.startsWith('http')) return
    // Rangeリクエストはキャッシュできない。同一オリジンだけCOIヘッダを付け、
    // クロスオリジンは素通しする（下記の理由）
    if (request.headers.has('range')) {
      if (url.origin === swSelf.location.origin) {
        safeRespond(event, networkOnly(request), request)
      }
      return
    }
    if (request.mode === 'navigate') {
      // クロスオリジンiframe（プレビューホスト等）はcredentialless属性で
      // 埋め込む前提なので横取りしない。SWがfetchして返すとCORP判定で弾かれる
      // 同一オリジンiframe（VSCode Webviewのhost/fake.html等）は
      // navigate()側でクリーンURLを直接取得する（308合成レスポンスは
      // ERR_FAILEDになりWebviewが空白になる。2026-12-16 pages.dev実測）
      if (url.origin === swSelf.location.origin) {
        safeRespond(event, navigate(request, event), request)
      }
      return
    }
    if (url.origin === swSelf.location.origin) {
      // 開発サーバ（Vite）のモジュールはキャッシュしない
      if (
        url.pathname.includes('/src/') ||
        url.pathname.includes('/node_modules/') ||
        url.search.includes('import')
      ) {
        safeRespond(event, networkOnly(request), request)
        return
      }
      if (url.searchParams.has('code-static-heal-check')) {
        // ページ側自己修復の事前確認（新index.htmlが実際に取得できるか）。
        // キャッシュ済みindex.htmlで「成功」と誤判定しないよう、
        // 必ずネットワークへ行く（旧SW下でもクエリ付きURLは
        // キャッシュに一致しないためネットワーク取得になる）
        safeRespond(
          event,
          (async () =>
            withCoiHeaders(
              await fetchNetwork(request, { cache: 'no-store' }),
              request
            ))(),
          request
        )
      } else if (url.pathname.endsWith('/coi-serviceworker.js')) {
        // SWスクリプト自体（ページ側の登録・自己修復コード含む）は
        // SWRで古い版を返さない。古い自己修復コードが残ると、
        // 新SWが有効化されてもリロードされず隔離が成立しない
        safeRespond(
          event,
          (async () =>
            withCoiHeaders(
              await fetchNetwork(request, { cache: 'no-cache' }),
              request
            ))(),
          request
        )
      } else if (relPathOf(url) === 'offline-manifest.json') {
        // 新版確認用マニフェストはfetch抑制の例外。常にno-storeで
        // ネットワークへ行き、OPFS・Cache Storageへも入れない（設計 §5）
        safeRespond(
          event,
          (async () =>
            withCoiHeaders(
              await fetchNetwork(request, { cache: 'no-store' }),
              request
            ))(),
          request
        )
      } else if (url.pathname.includes('/assets/')) {
        safeRespond(event, cacheFirst(request, APP_CACHE, event), request)
      } else {
        safeRespond(event, staleWhileRevalidate(request, event), request)
      }
      return
    }
    // ギャラリーWeb拡張資源（open-vsx unpkg配下のみ）は専用キャッシュへ
    // cache-firstで保存・配信する。no-cors要求（アイコン等）も含め、
    // 下のrequire-corp救済より先に処理する（救済経路はキャッシュしない
    // ため、Safariで毎回取り直しになる）。非GET・Range・navigate・
    // only-if-cachedは上で除外済み。ギャラリー検索APIやVSIX取得
    // （/vscode/gallery・/api配下）は対象外で従来どおり素通しする
    if (
      url.origin === 'https://open-vsx.org' &&
      url.pathname.startsWith('/vscode/unpkg/')
    ) {
      safeRespond(event, galleryCacheFirst(request, event), request)
      return
    }
    if (
      request.mode !== 'no-cors' &&
      TOOLCHAIN_PREFIXES.some((prefix) => request.url.startsWith(prefix))
    ) {
      safeRespond(event, cacheFirst(request, TOOLCHAIN_CACHE, event), request)
      return
    }
    // OPFS明示保存分（専用区分等で絶対URLキーを持つもの）は配信する。
    // respondWith後のフォールスルーはできないため、メモリ索引に
    // ある場合だけ横取りし、未ロード時は索引読み込みだけ進めて
    // 今回は素通しする（次回からヒットする）
    if (opfsEntries != null && opfsLookup(url) != null) {
      safeRespond(
        event,
        (async () =>
          (await serveFromOpfs(request, event)) ??
          (await networkOnly(request)))(),
        request
      )
      return
    }
    if (opfsEntries == null) void loadOpfsIndex(false)
    // その他のクロスオリジン（Open VSXのアイコン・VSIX取得、gitプロキシ等）は
    // 原則横取りしない。SWがfetch(request)して返すと、no-cors画像等はopaque
    // レスポンス（CORPヘッダ無し）になり、COEP下のクライアントへ渡す際に
    // 「Cross-Origin-Resource-Policy prevented from serving the response」で
    // 弾かれる。credentialless下では素通しすればブラウザが正しく処理する。
    // ただしrequire-corp（Safari）下では素通しのno-cors資源がCORP無しで
    // ブロックされるため、CORSモードで取り直してCORPを付けて返す救済を行う
    // （ACAOを返す資源のみ成功する。失敗したらCORP付き504で静かに落とす）
    if (COEP_VALUE === 'require-corp' && request.mode === 'no-cors') {
      safeRespond(
        event,
        (async () => {
          // 一時的なネットワーク障害で即504にせず、短く再試行する。
          // ACAOを返さない資源は毎回失敗するが、試行は3回・短間隔で
          // 打ち切る。サーバが応答した場合はそのstatusをそのまま返す
          for (let attempt = 0; ; attempt++) {
            try {
              const response = await fetch(request.url, {
                mode: 'cors',
                credentials: 'omit',
                redirect: 'follow',
                cache: attempt === 0 ? 'default' : 'reload'
              })
              if (response.status < 500 || attempt >= 2) {
                return withCoiHeaders(response, request)
              }
              await response.body?.cancel().catch(() => {})
            } catch (e) {
              if (attempt >= 2) {
                return withCoiHeaders(
                  new Response(
                    'cross-origin resource blocked (no CORS/CORP)',
                    { status: 504 }
                  ),
                  request
                )
              }
            }
            await new Promise((r) => setTimeout(r, 500 * 3 ** attempt))
          }
        })(),
        request
      )
      return
    }
  })
} else {
  // ---- ページ側: 登録し、cross-origin isolationが効くまで一度だけリロード ----
  ;(async () => {
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      console.warn('coi-serviceworker: secure context / serviceWorker が必要です')
      return
    }
    const scriptUrl =
      /** @type {HTMLScriptElement | null} */ (document.currentScript)?.src
    if (!scriptUrl) return
    const RELOAD_FLAG = 'code-static-coi-reloaded'
    // 制御中SWへ世代・COEPモードを問い合わせる。旧SW（応答ハンドラが
    // 無い版）はタイムアウトしてnullになる＝旧世代と判別できる
    const querySwInfo = (worker) =>
      new Promise((resolve) => {
        if (!worker) {
          resolve(null)
          return
        }
        const channel = new MessageChannel()
        const timer = setTimeout(() => resolve(null), 1000)
        channel.port1.onmessage = (event) => {
          clearTimeout(timer)
          resolve(event.data)
        }
        try {
          worker.postMessage({ type: 'code-static-sw-info' }, [channel.port2])
        } catch (e) {
          clearTimeout(timer)
          resolve(null)
        }
      })
    // 隔離が成立していない文書を、SW世代ごとに上限付きでリロードする。
    // ガードを世代別にするのが要点: 旧SW（credentialless固定等）の下で
    // 試行回数を使い切っても、新SWが有効化されたら改めてリロードできる
    // （従来は回数が永続し、Safariで新SWが来てもリロードされなかった）
    const reloadOnce = (swVersion) => {
      if (window.crossOriginIsolated) return
      const version = swVersion || 'unknown'
      let attempts = 0
      try {
        const parsed = JSON.parse(sessionStorage.getItem(RELOAD_FLAG) || 'null')
        if (parsed && parsed.version === version && typeof parsed.count === 'number') {
          if (Date.now() - parsed.at < 3000) return
          attempts = parsed.count
        }
        if (attempts >= 3) {
          console.warn(
            'coi-serviceworker: isolationが有効化されませんでした (SW世代=' +
              version +
              ')'
          )
          return
        }
        sessionStorage.setItem(
          RELOAD_FLAG,
          JSON.stringify({ version, at: Date.now(), count: attempts + 1 })
        )
      } catch (e) {
        /* sessionStorage不可でも一度だけ試す */
      }
      setTimeout(() => window.location.reload(), 100)
    }
    try {
      if (window.crossOriginIsolated) {
        try {
          sessionStorage.removeItem(RELOAD_FLAG)
        } catch (e) {
          /* ignore */
        }
      }
      // SWスクリプト自体はHTTPキャッシュを使わず毎回再検証する
      // （デプロイ後に古いSWが残り続けるのを防ぐ）
      const registration = await navigator.serviceWorker.register(scriptUrl, {
        updateViaCache: 'none'
      })
      const checkForUpdate = () => registration.update().catch(() => {})
      setInterval(checkForUpdate, 30 * 60 * 1000)
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') checkForUpdate()
      })
      // 自己修復: ハッシュ資産の404（古いindex.htmlを掴んだ状態）や
      // チャンク読み込み失敗を検知しても、即座には掃除しない。
      // 一時オフラインや一時的な切断でも同じ症状が出るため、
      // 「オンラインで新index.htmlが実際に取得でき、かつその新indexが
      // 欠けた資産を参照していない（＝古いindexを掴んでいる）」ことを
      // 確認できた場合に限り、アプリキャッシュのみ掃除して
      // 一度だけ再読み込みする（無限リロード防止のガード付き）
      const HEAL_FLAG = 'code-static-cache-healed-at'
      let healInProgress = false
      let lastHealAttemptAt = 0
      // 新index.htmlの取得確認。取得できない/200でない/自アプリの
      // indexでない場合はnull（＝自己修復しない）。
      // navigator.onLineは事前の足切りに過ぎず、成否は実際の取得で判定する
      const fetchFreshIndex = async () => {
        if (!navigator.onLine) return null
        try {
          const indexUrl = new URL('./index.html', scriptUrl)
          indexUrl.searchParams.set(
            'code-static-heal-check',
            String(Date.now())
          )
          const response = await fetch(indexUrl, {
            cache: 'no-store',
            credentials: 'same-origin'
          })
          if (!response.ok || response.status !== 200) return null
          const text = await response.text()
          // キャプティブポータル等の別ページを「新index取得成功」と
          // 誤判定しないよう、自アプリのindexであることを確認する
          if (!text.includes('coi-serviceworker.js')) return null
          return text
        } catch (e) {
          return null
        }
      }
      const heal = async (reason, missingUrl) => {
        if (healInProgress) return
        // 検知が連発しても確認fetchを連打しない。確認に失敗した場合は
        // HEAL_FLAGを消費しないので、復旧後の再検知で改めて試せる
        if (Date.now() - lastHealAttemptAt < 15 * 1000) return
        lastHealAttemptAt = Date.now()
        healInProgress = true
        try {
          const freshIndex = await fetchFreshIndex()
          if (freshIndex == null) {
            console.warn(
              'coi-serviceworker: 新index.htmlを取得できないため自己修復しません（オフライン/サーバ不達の可能性）',
              reason
            )
            return
          }
          if (missingUrl) {
            const missingName = new URL(missingUrl, scriptUrl).pathname
              .split('/')
              .pop()
            if (missingName && freshIndex.includes(missingName)) {
              // 現在のindex自体が欠けた資産を参照している＝デプロイ側の
              // 不整合（CDN伝播待ち等）で、掃除+再読み込みでは直らない
              console.warn(
                'coi-serviceworker: 現在のindex.htmlが欠けた資産を参照しているため自己修復しません',
                reason
              )
              return
            }
          }
          try {
            const last = Number(sessionStorage.getItem(HEAL_FLAG) || 0)
            if (Date.now() - last < 60 * 1000) {
              console.warn('coi-serviceworker: 自己修復済みのため再実行しません', reason)
              return
            }
            sessionStorage.setItem(HEAL_FLAG, String(Date.now()))
          } catch (e) {
            /* sessionStorage不可でも一度だけ試す */
          }
          console.warn('coi-serviceworker: アプリキャッシュを掃除して再読み込みします', reason)
          try {
            // 削除はアプリ自身のキャッシュ（code-static-app-*）のみ。
            // ツールチェーン（再取得が高コスト）、プレビュー登録、
            // 同一オリジンの他アプリのキャッシュには触らない
            for (const name of await caches.keys()) {
              if (name.startsWith('code-static-app-')) {
                await caches.delete(name)
              }
            }
            // 制御中SWが現行世代なら、再読み込みはnetwork-firstで
            // 新indexを取得できるため登録解除しない（隔離も維持される）。
            // 旧世代/無応答のSWだけ、古いSWに掴まれ続けないよう
            // 自分の登録のみ解除する（他アプリの登録には触らない）
            const info = await querySwInfo(
              navigator.serviceWorker.controller || registration.active
            )
            if (!info || info.buildVersion !== BUILD_VERSION) {
              await registration.unregister()
            }
          } catch (e) {
            console.warn('coi-serviceworker: キャッシュ掃除に失敗', e)
          }
          window.location.reload()
        } finally {
          healInProgress = false
        }
      }
      navigator.serviceWorker.addEventListener('message', (event) => {
        if (event.data && event.data.type === 'code-static-asset-missing') {
          // status付き通知は404の場合のみ対象（旧SWのstatus無し通知は、
          // heal側の新index取得確認でオフライン誤発火を弾く）
          if (event.data.status && event.data.status !== 404) return
          void heal('asset missing: ' + event.data.url, event.data.url)
        }
        if (event.data && event.data.type === 'code-static-coi-check') {
          // 新SWのactivate時救済への応答（応答が無い旧コードだけ
          // SW側がnavigateする）
          const port = event.ports && event.ports[0]
          if (port) {
            port.postMessage({
              type: 'code-static-coi-check',
              crossOriginIsolated: window.crossOriginIsolated
            })
          }
        }
      })
      const isChunkError = (message) =>
        /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|ChunkLoadError/.test(
          String(message || '')
        )
      // チャンク読み込み失敗のメッセージから欠けた資産のURLを取り出す
      // （新indexが参照しているかの確認に使う。取れなければURL無しで
      // 新index取得成功のみを条件にする）
      const chunkErrorUrl = (message) => {
        const match = /https?:\/\/[^\s'")]+/.exec(String(message || ''))
        return match ? match[0] : undefined
      }
      window.addEventListener('error', (event) => {
        if (isChunkError(event.message)) {
          void heal(event.message, chunkErrorUrl(event.message))
        }
      })
      window.addEventListener('unhandledrejection', (event) => {
        const reason = event.reason
        const message = reason && (reason.message || reason)
        if (isChunkError(message)) {
          void heal(message, chunkErrorUrl(message))
        }
      })
      if (!window.crossOriginIsolated) {
        // 自己修復: 隔離が成立していない文書は、まずSW更新を確認し、
        // 新SWの有効化（skipWaiting+claim）を待ってからリロードする。
        // 旧SW制御下で読み込まれた文書は、claim済みでもCOEPヘッダが
        // 付いていないため、リロードしないと隔離は成立しない。
        // リロード回数はSW世代別に上限を付ける（reloadOnce参照）
        let healing = false
        const waitForActivation = (worker) =>
          /** @type {Promise<void>} */ (
            new Promise((resolve) => {
            if (!worker || worker.state === 'activated') {
              resolve()
              return
            }
            const timer = setTimeout(resolve, 20000)
            worker.addEventListener('statechange', () => {
              if (worker.state === 'activated' || worker.state === 'redundant') {
                clearTimeout(timer)
                resolve()
              }
            })
            })
          )
        const healIsolation = async () => {
          if (window.crossOriginIsolated || healing) return
          healing = true
          try {
            await registration.update().catch(() => {})
            const pending = registration.installing || registration.waiting
            if (pending) await waitForActivation(pending)
            if (window.crossOriginIsolated) return
            const info = await querySwInfo(
              navigator.serviceWorker.controller || registration.active
            )
            console.warn(
              'coi-serviceworker: 隔離未成立のためSW更新確認後にリロードします',
              info
            )
            reloadOnce(info && info.buildVersion)
          } finally {
            healing = false
          }
        }
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          void healIsolation()
        })
        registration.addEventListener('updatefound', () => {
          void healIsolation()
        })
        void healIsolation()
      }
      // SW更新時は強制リロードしない（skipWaiting済みなので次回ナビゲーションで新版）。
      // 作業中の状態を失わないため。
    } catch (e) {
      console.error('coi-serviceworker: 登録に失敗', e)
    }
  })()
}
