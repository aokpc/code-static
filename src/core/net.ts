// fetchのストールタイムアウト。
// 全体時間で切ると低速回線での大きなCDN資産（数十MB）が落ちるため、
// 「ヘッダ到着まで」と「ボディのチャンク間隔」が上限を超えた場合だけ
// AbortControllerで打ち切る。応答が完全に止まった取得でUIやWorkerが
// 永久に待ち続けるのを防ぐ。

import { t } from '../i18n'

export const DEFAULT_STALL_TIMEOUT_MS = 30_000

/**
 * fetchして、無応答・ボディ停止が stallTimeoutMs 続いたら中断する。
 * 呼び出し側の signal があればそちらの中断も伝播する。
 */
export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit = {},
  stallTimeoutMs: number = DEFAULT_STALL_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(init.signal?.reason)
  if (init.signal != null) {
    if (init.signal.aborted) controller.abort(init.signal.reason)
    else init.signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  const arm = () => {
    if (timer != null) clearTimeout(timer)
    timer = setTimeout(() => {
      const error = new Error(
        t('net.stallTimeout', {
          seconds: Math.round(stallTimeoutMs / 1000),
          input: String(input)
        })
      )
      // 再試行側が通常のネットワークエラーと区別できるようにする
      error.name = 'StallTimeoutError'
      controller.abort(error)
    }, stallTimeoutMs)
  }
  const disarm = () => {
    if (timer != null) clearTimeout(timer)
    timer = null
    init.signal?.removeEventListener('abort', onCallerAbort)
  }
  arm()
  let response: Response
  try {
    response = await fetch(input, { ...init, signal: controller.signal })
  } catch (e) {
    disarm()
    throw e
  }
  if (response.body == null) {
    disarm()
    return response
  }
  // ボディ読み取り中もチャンクが来るたびにタイマーを張り直す
  arm()
  const watched = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, streamController) {
        arm()
        streamController.enqueue(chunk)
      },
      flush() {
        disarm()
      }
    })
  )
  return new Response(watched, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers
  })
}
