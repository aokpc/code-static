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
      throw new Error(t('integrity.tooLarge', { label, maxBytes }))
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

/** fetchして上限付きで読む。HTTPエラーは例外。 */
export async function fetchBytesCapped(
  url: string,
  maxBytes: number,
  label: string,
  init?: RequestInit
): Promise<Uint8Array> {
  const response = await fetchWithTimeout(url, init ?? {}, 60_000)
  if (!response.ok) {
    throw new Error(
      t('integrity.fetchFailed', { label, status: response.status, url })
    )
  }
  if (response.body == null) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > maxBytes) {
      throw new Error(t('integrity.tooLarge', { label, maxBytes }))
    }
    return bytes
  }
  return readStreamCapped(response.body, maxBytes, label)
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
