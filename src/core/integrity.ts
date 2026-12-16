// 取得物の完全性検証とサイズ上限付き読み取りの共通ヘルパー。
//
// CDNから動的importするJSは、バージョン固定URLでもCDN侵害・差し替えで
// 任意コード実行になるため、既知のSHA-256と照合してから読み込む。
// 相対importやimport.meta.url相対の資産取得を持つモジュールはblob URL化
// すると壊れるため、その場合は「取得して照合→元URLをimport」する
// （照合とimportの間に差し替えられるTOCTOUは残るが、CDNが常時悪意ある
// 内容を配るケースは検出できる）。自己完結モジュールは照合したバイト列
// そのものをblob URLでimportし、TOCTOUも無くす。

import { t } from '../i18n'
import { fetchWithTimeout } from './net'

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data as BufferSource)
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function verifySha256(
  data: Uint8Array,
  expectedHex: string,
  label: string
): Promise<void> {
  const actual = await sha256Hex(data)
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(
      t('integrity.hashMismatch', { label })
    )
  }
}

/** ストリームを累計上限で打ち切りながら読む（zip bomb等の展開後上限用）。 */
export async function readStreamCapped(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  label: string
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      const error = new Error(t('integrity.tooLarge', { label, maxBytes }))
      error.name = 'TooLargeError'
      throw error
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const MAX_FETCH_ATTEMPTS = 5

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Retry-After（秒指定のみ）を尊重する。上限10秒。 */
function retryDelayMs(response: Response | null, attempt: number): number {
  const backoff = 1000 * 2 ** attempt // 1s, 2s, 4s, 8s
  const retryAfter = response?.headers.get('Retry-After')
  if (retryAfter != null && /^\d+$/.test(retryAfter.trim())) {
    return Math.min(Math.max(backoff, Number(retryAfter) * 1000), 10_000)
  }
  return backoff
}

/**
 * fetchして上限付きで読む。HTTPエラーは例外。
 *
 * CDNや経路中継の一時障害（5xx・ネットワークエラー。coi-serviceworkerが
 * fetch失敗時に返す合成504を含む）に備え、最大5回まで1/2/4/8秒の
 * バックオフで自動再試行する。4xxは再試行しない。2回目以降は
 * cache: 'reload' でHTTPキャッシュ（エラー応答含む）を迂回する。
 * キャッシュバスターのクエリ追加と違い、署名付きURLを壊さない。
 * ストールタイムアウト（60秒無応答）は粘っても改善しにくいため
 * 再試行は1回だけ。呼び出し側signalの中断は即座に伝播する。
 * 再試行はconsole.warnに出し、出力チャンネル「console」でも見える。
 */
export async function fetchBytesCapped(
  url: string,
  maxBytes: number,
  label: string,
  init?: RequestInit
): Promise<Uint8Array> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      console.warn(
        t('integrity.retrying', {
          label,
          attempt: attempt + 1,
          max: MAX_FETCH_ATTEMPTS,
          url
        })
      )
    }
    let response: Response | null = null
    try {
      response = await fetchWithTimeout(
        url,
        attempt === 0 ? (init ?? {}) : { ...init, cache: 'reload' },
        60_000
      )
      if (!response.ok) {
        const error = new Error(
          t('integrity.fetchFailed', { label, status: response.status, url })
        )
        // 5xxのみ再試行。4xx（404・403等）は即例外
        error.name = 'HttpError'
        if (response.status < 500 || attempt === MAX_FETCH_ATTEMPTS - 1) {
          throw error
        }
        lastError = error
        await response.body?.cancel().catch(() => {})
        await sleep(retryDelayMs(response, attempt), init?.signal)
        continue
      }
      if (response.body == null) {
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.length > maxBytes) {
          const error = new Error(
            t('integrity.tooLarge', { label, maxBytes })
          )
          error.name = 'TooLargeError'
          throw error
        }
        return bytes
      }
      return await readStreamCapped(response.body, maxBytes, label)
    } catch (e) {
      if (init?.signal?.aborted) throw e
      const name = e instanceof Error ? e.name : ''
      // 上限超過・4xx・最終試行は再試行しない
      if (
        name === 'TooLargeError' ||
        name === 'HttpError' ||
        attempt === MAX_FETCH_ATTEMPTS - 1
      ) {
        throw e
      }
      // HTTP 5xxの例外は上でsleep済みのためここには来ない。
      // ここはネットワークエラー・ボディ読み取り途中エラー・ストール
      if (name === 'StallTimeoutError' && attempt >= 1) throw e
      lastError = e
      await sleep(retryDelayMs(null, attempt), init?.signal)
    }
  }
  throw lastError ?? new Error(t('integrity.fetchFailed', { label, status: 0, url }))
}

/** gzip/deflate-raw展開を展開後サイズ上限付きで行う。 */
export async function decompressCapped(
  data: Uint8Array,
  format: CompressionFormat,
  maxBytes: number,
  label: string
): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream(format))
  return readStreamCapped(stream, maxBytes, label)
}

const MAX_MODULE_BYTES = 64 * 1024 * 1024

/**
 * CDNモジュールをSHA-256照合してからimportする。
 * blob=true は照合済みバイト列自体をimportする（自己完結モジュール用）。
 * blob=false は照合後に元URLをimportする（相対資産参照を持つもの用）。
 */
export async function importVerifiedModule<T>(
  url: string,
  expectedSha256: string,
  options?: { blob?: boolean; label?: string }
): Promise<T> {
  const label = options?.label ?? url
  const bytes = await fetchBytesCapped(url, MAX_MODULE_BYTES, label)
  await verifySha256(bytes, expectedSha256, label)
  if (options?.blob) {
    const blobUrl = URL.createObjectURL(
      new Blob([bytes as BlobPart], { type: 'text/javascript' })
    )
    try {
      return (await import(/* @vite-ignore */ blobUrl)) as T
    } finally {
      URL.revokeObjectURL(blobUrl)
    }
  }
  return (await import(/* @vite-ignore */ url)) as T
}

/** importはせず、取得物のSHA-256照合だけ行う（相対チャンク等の事前検証）。 */
export async function verifyRemoteSha256(
  url: string,
  expectedSha256: string,
  label?: string
): Promise<void> {
  const bytes = await fetchBytesCapped(url, MAX_MODULE_BYTES, label ?? url)
  await verifySha256(bytes, expectedSha256, label ?? url)
}
