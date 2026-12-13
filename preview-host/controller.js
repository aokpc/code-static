/* プレビューホストのコントローラ。
 *
 * IDE（別オリジン）から隠しiframeで読み込まれ、postMessageで受け取った
 * ファイル群をこのオリジンのCache Storageへ格納する。配信はsw.jsが行う。
 * ライブリロードはBroadcastChannelでプレビューページへ通知する
 * （sw.jsがHTMLに注入するスクリプトが受け取る）。
 *
 * メッセージプロトコル（IDE -> controller）:
 *   {type:'preview-sync',   id, files:[{path, data:ArrayBuffer}]}
 *   {type:'preview-update', id, path, data:ArrayBuffer|null}  null=削除
 *   {type:'preview-stop',   id}
 * 応答（controller -> IDE）:
 *   {type:'preview-controller-ready'}
 *   {type:'<元のtype>-ack', id, error?}
 */
;(async function () {
  'use strict'
  var statusEl = document.getElementById('status')
  function setStatus(text) {
    if (statusEl) statusEl.textContent = text
  }

  if (!('serviceWorker' in navigator)) {
    setStatus('Service Worker非対応ブラウザです。')
    return
  }
  try {
    await navigator.serviceWorker.register('./sw.js')
    await navigator.serviceWorker.ready
  } catch (e) {
    setStatus('Service Worker登録に失敗: ' + e)
    return
  }
  setStatus('プレビューホスト稼働中。IDEから「フォルダをプレビュー配信」を実行してください。')

  // 新規タブ用インポート: IDEの同一オリジン配信からファイル群を取得して
  // このオリジン（通常パーティション）のCache Storageへ格納し、プレビューへ遷移する。
  // credentialless iframe経由の同期は分離パーティションに入るため、
  // トップレベル表示にはこの取り込みが必要。
  // 新規タブ用インポート: IDEがファイル群をURLフラグメントで渡し、
  // このオリジン（通常パーティション）のCache Storageへ格納してプレビューへ遷移する。
  // credentialless iframe経由の同期は分離パーティションに入るためトップレベルから
  // 見えず、クロスオリジンfetch/iframeもSW横取り・COOPの制約で使えない。
  if (location.hash.startsWith('#import=') && window.parent === window) {
    try {
      setStatus('プレビューを取り込んでいます…')
      var encoded = location.hash.slice('#import='.length)
      var binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
      var bytes = new Uint8Array(binary.length)
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      var payload = JSON.parse(new TextDecoder().decode(bytes))
      await caches.delete('browser-ide-preview-' + payload.id)
      var importCache = await caches.open('browser-ide-preview-' + payload.id)
      for (var j = 0; j < payload.files.length; j++) {
        var fileBinary = atob(payload.files[j].b64)
        var fileBytes = new Uint8Array(fileBinary.length)
        for (var k = 0; k < fileBinary.length; k++) fileBytes[k] = fileBinary.charCodeAt(k)
        await importCache.put(
          new URL('preview/' + payload.id + '/' + payload.files[j].path, location.href).href,
          new Response(fileBytes, {
            headers: { 'Content-Type': PreviewMime.of(payload.files[j].path) }
          })
        )
      }
      location.replace('preview/' + payload.id + '/')
      return
    } catch (e) {
      setStatus('プレビューの取り込みに失敗しました: ' + e)
    }
  }

  var channel =
    'BroadcastChannel' in window ? new BroadcastChannel('browser-ide-preview') : null

  function cacheName(id) {
    return 'browser-ide-preview-' + id
  }

  function fileUrl(id, path) {
    return new URL('preview/' + id + '/' + path, location.href).href
  }

  function normalizePath(path) {
    var parts = []
    for (var i = 0; i < path.split('/').length; i++) {
      var part = path.split('/')[i]
      if (part === '' || part === '.') continue
      if (part === '..') return null
      parts.push(part)
    }
    return parts.join('/')
  }

  async function putFile(cache, id, path, data) {
    var rel = normalizePath(path)
    if (rel == null || rel === '') return
    await cache.put(
      fileUrl(id, rel),
      new Response(data, {
        headers: { 'Content-Type': PreviewMime.of(rel) }
      })
    )
  }

  window.addEventListener('message', async function (event) {
    if (!PreviewHostConfig.allowedParents.includes(event.origin)) return
    var data = event.data || {}
    if (typeof data.type !== 'string' || !data.type.startsWith('preview-')) return
    var reply = function (error) {
      event.source.postMessage(
        { type: data.type + '-ack', id: data.id, error: error || undefined },
        event.origin
      )
    }
    try {
      if (data.type === 'preview-sync') {
        // セッションのキャッシュを作り直して全ファイルを格納
        await caches.delete(cacheName(data.id))
        var cache = await caches.open(cacheName(data.id))
        for (var i = 0; i < data.files.length; i++) {
          await putFile(cache, data.id, data.files[i].path, data.files[i].data)
        }
        setStatus('同期済み: preview/' + data.id + '/ (' + data.files.length + ' files)')
        reply()
      } else if (data.type === 'preview-update') {
        var updateCache = await caches.open(cacheName(data.id))
        var rel = normalizePath(data.path)
        if (rel != null && rel !== '') {
          if (data.data == null) await updateCache.delete(fileUrl(data.id, rel))
          else await putFile(updateCache, data.id, rel, data.data)
        }
        if (channel) channel.postMessage({ type: 'changed', id: data.id })
        reply()
      } else if (data.type === 'preview-stop') {
        await caches.delete(cacheName(data.id))
        reply()
      }
    } catch (e) {
      reply(String(e && e.message ? e.message : e))
    }
  })

  // 親（IDE）へ準備完了を通知。allowlistのうち該当するオリジンだけに届く。
  // 初回はSW未登録でCOEPヘッダが付かずIDEの隠しiframeで読み込めないため、
  // ユーザーがこのページを一度直接開いてSWを登録する必要がある。
  var targets = []
  if (window.parent !== window) targets.push(window.parent)
  if (window.opener) targets.push(window.opener)
  for (var t = 0; t < targets.length; t++) {
    for (var i = 0; i < PreviewHostConfig.allowedParents.length; i++) {
      targets[t].postMessage(
        { type: 'preview-controller-ready' },
        PreviewHostConfig.allowedParents[i]
      )
    }
  }
})()
