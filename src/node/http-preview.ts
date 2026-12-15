// http疑似サーバのプレビュー連携（独自Node第2段階、ホスト側）。
//
// node.workerでlisten()された疑似サーバを、同一オリジンプレビュー
// （public/coi-serviceworker.jsのpreview/<id>/...横取り）へ登録する。
// SWはリクエストをIDEページへpostMessageし、ここが実行中Workerへ
// 中継して応答を返す。別オリジンプレビューホスト（preview-host/）
// 経由は対象外で、同一オリジン版のみ（配信コンテンツはIDEと同一
// オリジンで動くため、信頼できる自分のコード用）。
// セッションIDは推測できない乱数で、知る者は閲覧できる。
export interface NodeHttpPreviewRequest {
  method: string
  url: string
  headers: Record<string, string>
  body: Uint8Array
}

export interface NodeHttpPreviewResponse {
  status: number
  statusMessage?: string
  headers: [string, string][]
  body: Uint8Array
}

type Handler = (
  request: NodeHttpPreviewRequest
) => Promise<NodeHttpPreviewResponse>

const MAX_BODY_BYTES = 16 * 1024 * 1024

const servers = new Map<string, Handler>() // previewId -> handler
let listenerInstalled = false

function randomPreviewId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function swController(): Promise<ServiceWorker | null> {
  if (!('serviceWorker' in navigator)) return null
  const registration = await navigator.serviceWorker.ready.catch(() => null)
  return navigator.serviceWorker.controller ?? registration?.active ?? null
}

function installListener(): void {
  if (listenerInstalled || !('serviceWorker' in navigator)) return
  listenerInstalled = true
  navigator.serviceWorker.addEventListener('message', (event) => {
    // 送信元がこのオリジンのSWであることを確認する
    // （preview-server.tsのswReadHandlerと同じ判定）
    const source = event.source as ServiceWorker | null
    if (
      source == null ||
      typeof source.scriptURL !== 'string' ||
      !source.scriptURL.startsWith(`${window.location.origin}/`)
    ) {
      return
    }
    const data = event.data as
      | {
          type?: string
          id?: string
          method?: string
          url?: string
          headers?: Record<string, string>
          body?: ArrayBuffer
        }
      | undefined
    if (data?.type !== 'node-http-request' || data.id == null) return
    const port = event.ports[0]
    if (!port) return
    const handler = servers.get(data.id)
    if (handler == null) {
      // このタブでは動いていない（別タブが応答するかもしれない）
      port.postMessage({ status: 503, reason: 'server-not-active' })
      return
    }
    const body =
      data.body != null ? new Uint8Array(data.body) : new Uint8Array(0)
    if (body.length > MAX_BODY_BYTES) {
      port.postMessage({ status: 413, reason: 'request-too-large' })
      return
    }
    void handler({
      method: data.method ?? 'GET',
      url: data.url ?? '/',
      headers: data.headers ?? {},
      body
    })
      .then((response) => {
        const responseBody =
          response.body.length > MAX_BODY_BYTES
            ? response.body.slice(0, MAX_BODY_BYTES)
            : response.body
        const buffer = responseBody.buffer.slice(
          responseBody.byteOffset,
          responseBody.byteOffset + responseBody.byteLength
        ) as ArrayBuffer
        port.postMessage(
          {
            status: response.status,
            statusMessage: response.statusMessage,
            headers: response.headers,
            data: buffer
          },
          [buffer]
        )
      })
      .catch((e: unknown) => {
        port.postMessage({
          status: 500,
          reason: e instanceof Error ? e.message : String(e)
        })
      })
  })
}

export interface NodeHttpPreviewRegistration {
  id: string
  /** プレビューURL。SW未制御で登録できない場合はundefined */
  url?: string
  dispose: () => Promise<void>
}

/**
 * 疑似サーバをプレビューSWへ登録する。
 * SWが使えない場合はurlなしで返し、ローカルディスパッチのみ有効になる。
 */
export async function registerNodeHttpPreview(
  handler: Handler
): Promise<NodeHttpPreviewRegistration> {
  installListener()
  const id = randomPreviewId()
  servers.set(id, handler)
  const controller = await swController()
  let url: string | undefined
  if (controller != null) {
    controller.postMessage({ type: 'node-http-register', id })
    url = new URL(`preview/${id}/`, new URL('.', window.location.href)).href
  }
  return {
    id,
    url,
    dispose: async () => {
      servers.delete(id)
      const current = await swController()
      current?.postMessage({ type: 'node-http-unregister', id })
    }
  }
}
