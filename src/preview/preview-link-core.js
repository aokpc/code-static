// preview系URLの判定（preview-ui.tsから使う純粋関数）。
//
// preview系URLの形式は2つだけ:
// - 別オリジンホスト: {hostUrl}preview/<id>/...（hostUrl既定
//   https://code-static-prev-host.pages.dev/、設定で変更可）
// - 同一オリジン: {IDEのベースURL}preview/<id>/...
//   （フォルダ配信の同一オリジン版と、Node http疑似サーバーの
//   プレビューが同じ形式を使う）
// ホストの index.html#import=...（外部タブへのファイル転送用）は
// window.openで直接開く前提のURLなので対象にしない。

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

function previewIdUnder(base, url) {
  if (url.origin !== base.origin) return null
  const prefix = `${base.pathname}preview/`
  if (!url.pathname.startsWith(prefix)) return null
  const rest = url.pathname.slice(prefix.length)
  const id = rest.split('/')[0]
  if (!SESSION_ID_PATTERN.test(id)) return null
  // idの直後は末尾かスラッシュ（preview/<id>xxx を弾く）
  if (rest.length > id.length && rest[id.length] !== '/') return null
  return id
}

/**
 * hrefがpreview系URLなら { mode, id, url } を、違えばnullを返す。
 * hostUrlsには設定値と既定ホストの両方を渡す（設定変更前の
 * リンクも拾うため）。空文字・不正URLは無視する。
 */
export function parsePreviewLink(href, { hostUrls = [], ideBaseUrl } = {}) {
  let url
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  for (const hostUrl of hostUrls) {
    if (!hostUrl) continue
    let base
    try {
      base = new URL(hostUrl)
    } catch {
      continue
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const id = previewIdUnder(base, url)
    if (id) return { mode: 'host', id, url: url.href }
  }
  if (ideBaseUrl) {
    let base
    try {
      base = new URL(ideBaseUrl)
    } catch {
      base = null
    }
    if (base) {
      if (!base.pathname.endsWith('/')) base.pathname += '/'
      const id = previewIdUnder(base, url)
      if (id) return { mode: 'same', id, url: url.href }
    }
  }
  return null
}
