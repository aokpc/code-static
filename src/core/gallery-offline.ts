// ギャラリー（Open VSX）Web拡張のオフライン対応。
//
// ギャラリーWeb拡張の実体はローカルに保存されず、起動・有効化のたびに
// https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/...
// から取得される（src/core/setup.ts の resourceUrlTemplate）。
// 本体SW（public/coi-serviceworker.js）がこの配下を専用Cache Storage
// （GALLERY_EXTENSION_CACHE）へcache-firstで保存・配信するため、
// 一度オンラインで使ったファイルはオフラインでも使える。
// このモジュールは、インストール済みギャラリーWeb拡張の列挙と、
// 全ファイルの一括取得（プリフェッチ）を提供する。一括ダウンロードの
// UI・コマンドは別途この関数を呼ぶ。
//
// ファイル一覧はVSIXを取得して列挙する。package.jsonのcontributesを
// 辿る方式では、動的importのチャンク・webview資産・wasm等、
// 実行時に初めて取得されるファイルを網羅できないため。
// VSIX自体は一覧化にだけ使い、保存は各ファイルをunpkgから取得して
// 行う（SWが通常取得時に保存する応答と揃えるため）。
import { t } from '../i18n'
import { readExtensionRecords } from './debug'
import { listExtensionBackups } from './extension-backup'
import {
  GALLERY_TARGET_PLATFORMS,
  galleryDownloadUrl,
  galleryMetadataUrl,
  galleryVsixTooLarge
} from './gallery-vsix-core'
import {
  GALLERY_EXTENSION_CACHE,
  galleryResourceUrl,
  mergeGalleryExtensionRefs,
  vsixEntryResourcePath,
  type GalleryExtensionRef
} from './gallery-offline-core'
import { fetchBytesCapped } from './integrity'
import { MIME_TABLE } from './mime'
import { listStoredExtensions, listZipEntries } from './vsix'

export { GALLERY_EXTENSION_CACHE, type GalleryExtensionRef }

/** VSIX取得の上限（vsix.tsのMAX_VSIX_BYTESと同値）。 */
const MAX_VSIX_BYTES = 64 * 1024 * 1024
/** ファイル取得の同時実行数。 */
const FETCH_CONCURRENCY = 6

/**
 * インストール済みギャラリーWeb拡張の一覧。
 * 記録（extensions.json）と記録バックアップを統合し、手動VSIX・
 * 自前管理分（ギャラリー変換済みNode拡張含む。実体がIndexedDBに
 * ありオフライン可）は除く。記録が読めない場合はバックアップのみで
 * 判定する（どちらも無ければ空配列）。
 */
export async function listGalleryWebExtensions(): Promise<
  GalleryExtensionRef[]
> {
  const [records, backups, stored] = await Promise.all([
    readExtensionRecords().catch(() => []),
    listExtensionBackups().catch(() => []),
    listStoredExtensions().catch(() => [])
  ])
  return mergeGalleryExtensionRefs(
    records,
    backups,
    stored.map((entry) => entry.id)
  )
}

export interface GalleryPrefetchProgress {
  /** listing: VSIXからファイル一覧化中 / downloading: ファイル取得中 */
  phase: 'listing' | 'downloading'
  /** 処理中の拡張ID */
  extensionId: string
  /** 一覧化が終わった拡張数（listing）／対象拡張総数（downloading） */
  extensionsDone: number
  extensionsTotal: number
  /** 処理済みファイル数（保存・スキップ・失敗の合計） */
  filesDone: number
  /** 総ファイル数。一覧化が終わるまでnull */
  filesTotal: number | null
  /** この実行で新たに保存したバイト数 */
  bytesCached: number
}

export interface GalleryPrefetchFailure {
  extensionId: string
  /** 失敗したファイルのURL。一覧化自体の失敗ではVSIXのURLかnull */
  url: string | null
  message: string
}

export interface GalleryPrefetchResult {
  extensionsTotal: number
  filesTotal: number
  /** 新たに保存したファイル数 */
  filesCached: number
  /** 既にキャッシュにあり取得しなかったファイル数 */
  filesSkipped: number
  filesFailed: number
  bytesCached: number
  failures: GalleryPrefetchFailure[]
  /** AbortSignalで中断されたか（途中までの結果を返す） */
  cancelled: boolean
}

export interface GalleryPrefetchOptions {
  /** 対象拡張。省略時はインストール済みギャラリーWeb拡張の全件 */
  extensions?: GalleryExtensionRef[]
  onProgress?: (progress: GalleryPrefetchProgress) => void
  signal?: AbortSignal
}

/**
 * Open VSXメタデータからVSIX取得先を解決する。universal版を優先し、
 * プラットフォーム別しか無い場合はlinux-x64版を選ぶ
 * （node-extensions.tsのresolveGalleryVsixと同じ方針。あちらは
 * 未exportのため、共通の純粋関数 gallery-vsix-core を使ってここでも
 * 解決する）。取得先が無ければnull。
 */
async function resolveGalleryVsixUrl(
  ref: GalleryExtensionRef,
  signal?: AbortSignal
): Promise<string | null> {
  for (const platform of GALLERY_TARGET_PLATFORMS) {
    const metadataUrl = galleryMetadataUrl(
      ref.publisher,
      ref.name,
      ref.version,
      platform
    )
    const response = await fetch(metadataUrl, { signal }).catch((e) => {
      if (signal?.aborted) throw e
      return null
    })
    if (response == null || !response.ok) continue
    const metadata = await response.json().catch(() => null)
    const url = galleryDownloadUrl(metadata, platform)
    if (url != null) return url
  }
  return null
}

/** HEADでVSIXサイズを調べる。不明ならnull（取得時上限に委ねる）。 */
async function galleryVsixSize(
  url: string,
  signal?: AbortSignal
): Promise<number | null> {
  const response = await fetch(url, { method: 'HEAD', signal }).catch(
    (e) => {
      if (signal?.aborted) throw e
      return null
    }
  )
  if (response == null || !response.ok) return null
  const length = Number(response.headers.get('content-length'))
  return Number.isFinite(length) && length > 0 ? length : null
}

interface PrefetchFile {
  ref: GalleryExtensionRef
  url: string
}

/** 1拡張分のファイル一覧をVSIXから得る。失敗時は例外。 */
async function listExtensionFiles(
  ref: GalleryExtensionRef,
  signal?: AbortSignal
): Promise<PrefetchFile[]> {
  const vsixUrl = await resolveGalleryVsixUrl(ref, signal)
  if (vsixUrl == null) {
    throw new Error(
      t('nodeExt.galleryVsixNotFound', { id: ref.id, version: ref.version })
    )
  }
  const size = await galleryVsixSize(vsixUrl, signal)
  if (galleryVsixTooLarge(size, MAX_VSIX_BYTES)) {
    throw new Error(
      t('galleryOffline.vsixTooLarge', {
        id: ref.id,
        maxMb: MAX_VSIX_BYTES / 1024 / 1024
      })
    )
  }
  const bytes = await fetchBytesCapped(vsixUrl, MAX_VSIX_BYTES, 'VSIX', {
    signal
  })
  const files: PrefetchFile[] = []
  const seen = new Set<string>()
  for (const entry of listZipEntries(bytes)) {
    const relPath = vsixEntryResourcePath(entry.name)
    if (relPath == null || seen.has(relPath)) continue
    seen.add(relPath)
    files.push({ ref, url: galleryResourceUrl(ref, relPath) })
  }
  return files
}

/**
 * キャッシュへ保存する応答を作る。本体SWのgalleryCacheFirstと
 * 同じ規約: キーはURL文字列、Vary・Content-Encoding・Content-Lengthは
 * 落とし（本文はデコード済み）、既知の拡張子はMIME表で
 * Content-Typeを付け直す（実サーバは.jsでもtext/plainを返す）。
 */
function storedGalleryResponse(
  upstream: Response,
  body: ArrayBuffer,
  url: string
): Response {
  const headers = new Headers(upstream.headers)
  const ext = new URL(url).pathname.split('.').pop()?.toLowerCase() ?? ''
  const mime = MIME_TABLE[ext]
  if (mime != null) headers.set('Content-Type', mime)
  headers.delete('Vary')
  headers.delete('Content-Encoding')
  headers.delete('Content-Length')
  return new Response(body, { status: 200, headers })
}

/**
 * ギャラリーWeb拡張の全ファイルを専用キャッシュへ一括取得する。
 * 既にキャッシュにあるファイルは取得しない（差分取得）。
 * 個別の失敗はfailuresへ集めて続行し、中断（signal）時は
 * 途中までの結果を cancelled: true で返す（例外にしない）。
 * Cache Storage自体が使えない場合のみ例外。
 */
export async function prefetchGalleryExtensions(
  options: GalleryPrefetchOptions = {}
): Promise<GalleryPrefetchResult> {
  const { onProgress, signal } = options
  if (typeof caches === 'undefined') {
    throw new Error(t('galleryOffline.cacheUnavailable'))
  }
  const cache = await caches.open(GALLERY_EXTENSION_CACHE)
  const refs = options.extensions ?? (await listGalleryWebExtensions())
  const result: GalleryPrefetchResult = {
    extensionsTotal: refs.length,
    filesTotal: 0,
    filesCached: 0,
    filesSkipped: 0,
    filesFailed: 0,
    bytesCached: 0,
    failures: [],
    cancelled: false
  }
  const report = (progress: GalleryPrefetchProgress) => {
    try {
      onProgress?.(progress)
    } catch {
      // 進捗表示側の例外で取得を止めない
    }
  }

  // 1. 全拡張のファイル一覧化（総数を確定してから取得に入る）
  const files: PrefetchFile[] = []
  for (const [index, ref] of refs.entries()) {
    if (signal?.aborted) break
    try {
      files.push(...(await listExtensionFiles(ref, signal)))
    } catch (e) {
      if (signal?.aborted) break
      result.failures.push({
        extensionId: ref.id,
        url: null,
        message: e instanceof Error ? e.message : String(e)
      })
    }
    report({
      phase: 'listing',
      extensionId: ref.id,
      extensionsDone: index + 1,
      extensionsTotal: refs.length,
      filesDone: 0,
      filesTotal: null,
      bytesCached: 0
    })
  }
  result.filesTotal = files.length
  if (signal?.aborted) {
    result.cancelled = true
    return result
  }

  // 2. ファイル取得（同時実行数を絞る）
  let nextIndex = 0
  const worker = async () => {
    while (!signal?.aborted) {
      const file = files[nextIndex++]
      if (file == null) return
      try {
        const cached = await cache.match(file.url).catch(() => undefined)
        if (cached != null && cached.status === 200) {
          result.filesSkipped++
        } else {
          const response = await fetch(file.url, {
            mode: 'cors',
            credentials: 'omit',
            signal
          })
          if (response.status !== 200) {
            await response.body?.cancel().catch(() => {})
            throw new Error(
              t('galleryOffline.httpError', { status: response.status })
            )
          }
          const body = await response.arrayBuffer()
          await cache.put(
            file.url,
            storedGalleryResponse(response, body, file.url)
          )
          result.filesCached++
          result.bytesCached += body.byteLength
        }
      } catch (e) {
        if (signal?.aborted) return
        result.filesFailed++
        result.failures.push({
          extensionId: file.ref.id,
          url: file.url,
          message: e instanceof Error ? e.message : String(e)
        })
      }
      report({
        phase: 'downloading',
        extensionId: file.ref.id,
        extensionsDone: refs.length,
        extensionsTotal: refs.length,
        filesDone:
          result.filesCached + result.filesSkipped + result.filesFailed,
        filesTotal: result.filesTotal,
        bytesCached: result.bytesCached
      })
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(FETCH_CONCURRENCY, files.length) }, worker)
  )
  result.cancelled = signal?.aborted ?? false
  return result
}
