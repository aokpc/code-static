// オフライン起動用キャッシュの一括ダウンロード。
//
// 対象は通常のfetchでSWの正しいキャッシュへ入るものだけに絞る:
// - 同一オリジン: offline-manifest.json（ビルド時にdist全ファイルから
//   生成）の一覧をfetchし、/assets/ はcache-first、その他はSWRで
//   アプリキャッシュへ入る
// - CDNツールチェーン: バージョン固定URLをfetchし、SWが
//   code-static-toolchain-v1 へcache-firstで入れる
// - PySide6 wheelだけは専用キャッシュが正のため、loaderと同じ
//   キー・形式で直接putする
// - 初回追加ファイルは ensureInitialFiles() でワークスペースへ配置する
//
// 取得済み分は再取得しない（差分取得）。SHA-256定義のある対象は
// キャッシュ内容を照合し、不一致なら捨てて取り直す。途中失敗・
// キャンセルでも取得済み分は残る。
//
// ギャラリーWeb拡張（gallery-offline.ts）とプレビューホスト温め
// （preview-server.ts の warmPreviewHost）は専用フェーズとして実行する。
// registerOfflineCategoryProvider() は追加カテゴリ用の差し込み口。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { fetchArduinoManifest } from '../arduino/arduino-assets'
import { ARDUINO_EXAMPLES } from '../arduino/arduino-examples'
import { sha256Hex } from './integrity'
import { INITIAL_FILES } from './initial-files-core.js'
import { ensureInitialFiles, initialFilesPending } from './initial-files'
import { fetchWithTimeout } from './net'
import {
  arduinoManifestAssetPaths,
  dedupeOfflineTargets,
  formatBytes,
  OFFLINE_MANIFEST_FILE,
  parseJsdelivrListing,
  parseOfflineManifest,
  resolvePyodideLockPackages,
  selectPendingTargets,
  summarizeOfflineTargets,
  type OfflineCategorySummary,
  type OfflineTarget
} from './offline-cache-core.js'
import {
  ARDUINO_CDN_BASE,
  JAVA_ASSET_DIR,
  JAVA_ASSETS,
  OFFLINE_FIXED_TARGETS,
  PDFJS_CDN_BASE,
  PDFJS_LISTING_URL,
  PYODIDE_CDN_BASE,
  PYODIDE_LOCK_URL,
  PYODIDE_OFFLINE_PACKAGES,
  PYSIDE6_ASSET_DIR,
  PYSIDE6_MANIFEST_SHA256,
  TKINTER_ASSET_DIR,
  TKINTER_ASSETS,
  TYPESHD_ZIP_PATH,
  TYPESHD_ZIP_SHA256
} from './toolchain'
import { isRecord } from './validate'
import {
  listGalleryWebExtensions,
  prefetchGalleryExtensions,
  type GalleryPrefetchResult
} from './gallery-offline'
import {
  warmPreviewHost,
  type PreviewHostWarmResult
} from '../preview/preview-server'

export type { OfflineTarget }

/**
 * 追加カテゴリの差し込み口。collect() が返した対象は
 * category=provider.id に揃えて本体と同じ差分取得・進捗・集計に乗る。
 * label は表示名（呼び出し側でi18n済みの文字列）。
 */
export interface OfflineCategoryProvider {
  id: string
  label: string
  collect: () => Promise<OfflineTarget[]>
}

const extraProviders: OfflineCategoryProvider[] = []

export function registerOfflineCategoryProvider(
  provider: OfflineCategoryProvider
): void {
  const index = extraProviders.findIndex((entry) => entry.id === provider.id)
  if (index >= 0) extraProviders[index] = provider
  else extraProviders.push(provider)
}

const LOCK_NAME = 'code-static.offlineCache'
/**
 * SHA-256照合でメモリへ読む上限。これを超える対象（clang core 74MB等）は
 * 存在・サイズ確認のみ。sysroot 29.6MB・Java分割20MB・PySide6 wheel
 * 13.4MB・pygame-ce wheel（サイズ未知）は上限内に収まる想定。
 */
const HASH_LIMIT_BYTES = 64 * 1024 * 1024
const DOWNLOAD_CONCURRENCY = 12
const CHECK_CONCURRENCY = 12
/** サイズ不明対象の並び順用の見込み（大きいものから始めるため）。 */
const UNKNOWN_SIZE_GUESS = 4 * 1024 * 1024
const MAX_FAILURE_LINES = 20

const CATEGORY_ORDER = [
  'app',
  'pyside6',
  'clang',
  'clangd',
  'python',
  'pyright',
  'arduino',
  'arduinoExamples',
  'pdf',
  'misc',
  'initialFiles',
  'gallery',
  'previewHost'
]

function categoryLabel(category: string): string {
  switch (category) {
    case 'app':
      return t('offline.category.app')
    case 'pyside6':
      return t('offline.category.pyside6')
    case 'clang':
      return t('offline.category.clang')
    case 'clangd':
      return t('offline.category.clangd')
    case 'python':
      return t('offline.category.python')
    case 'pyright':
      return t('offline.category.pyright')
    case 'arduino':
      return t('offline.category.arduino')
    case 'arduinoExamples':
      return t('offline.category.arduinoExamples')
    case 'pdf':
      return t('offline.category.pdf')
    case 'misc':
      return t('offline.category.misc')
    case 'initialFiles':
      return t('offline.category.initialFiles')
    case 'gallery':
      return t('offline.category.gallery')
    case 'previewHost':
      return t('offline.category.previewHost')
    default:
      return (
        extraProviders.find((provider) => provider.id === category)?.label ??
        category
      )
  }
}

function categoryOrder(category: string): number {
  const index = CATEGORY_ORDER.indexOf(category)
  return index >= 0 ? index : CATEGORY_ORDER.length
}

interface CollectError {
  category: string
  detail: string
}

interface Collected {
  targets: OfflineTarget[]
  errors: CollectError[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
  // 一覧取得の失敗でカテゴリ全体が欠けるため、5xx・ネットワークエラーは
  // 数回再試行する（CDNの一時的な504対策）
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchWithTimeout(url, { signal })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(t('offline.httpError', { status: response.status }))
      }
      return await response.json()
    } catch (error) {
      if (signal.aborted || attempt >= 3) throw error
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt))
    }
  }
}

/**
 * PySide6 wheelの専用キャッシュ投入に必要な情報。
 * manifest取得に失敗した場合はnull（wheelはアプリキャッシュ側で
 * 温めるだけにし、loaderがオフラインでそこから読んで専用キャッシュへ
 * 移す経路に任せる）。
 */
async function resolvePySide6Wheel(signal: AbortSignal): Promise<{
  path: string
  bytes?: number
  sha256: string
  cacheName: string
} | null> {
  try {
    const manifestUrl = new URL(
      `${PYSIDE6_ASSET_DIR}manifest.json`,
      document.baseURI
    ).href
    const json = await fetchJson(manifestUrl, signal)
    if (!isRecord(json) || !isRecord(json.wheel)) return null
    const { file, sha256, bytes } = json.wheel
    if (
      typeof file !== 'string' ||
      file.includes('/') ||
      typeof sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) {
      return null
    }
    return {
      path: PYSIDE6_ASSET_DIR + file,
      bytes: typeof bytes === 'number' ? bytes : undefined,
      sha256,
      // pyside6-loader.mjs の fetchWheelBytes と同じ命名
      cacheName: `pyside6-pyodide-gpl-${sha256.slice(0, 16)}`
    }
  } catch {
    return null
  }
}

async function collectAppTargets(signal: AbortSignal): Promise<Collected> {
  const manifestUrl = new URL(OFFLINE_MANIFEST_FILE, document.baseURI).href
  const response = await fetchWithTimeout(manifestUrl, { signal })
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {})
    throw new Error(t('offline.manifestMissing'))
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(t('offline.httpError', { status: response.status }))
  }
  const manifest = parseOfflineManifest(
    await response.json().catch(() => null)
  )
  if (manifest == null) throw new Error(t('offline.manifestInvalid'))

  // SHA-256定義のある同一オリジン資産は照合対象にする
  const shaByPath = new Map<string, string>()
  for (const asset of JAVA_ASSETS) {
    shaByPath.set(JAVA_ASSET_DIR + asset.name, asset.sha256)
  }
  for (const asset of TKINTER_ASSETS) {
    shaByPath.set(TKINTER_ASSET_DIR + asset.name, asset.sha256)
  }
  for (const file of INITIAL_FILES) shaByPath.set(file.assetPath, file.sha256)
  shaByPath.set(
    `${PYSIDE6_ASSET_DIR}manifest.json`,
    PYSIDE6_MANIFEST_SHA256
  )
  shaByPath.set(TYPESHD_ZIP_PATH, TYPESHD_ZIP_SHA256)

  const wheel = await resolvePySide6Wheel(signal)
  const targets: OfflineTarget[] = manifest.files.map((file) => {
    const isWheel = wheel != null && file.path === wheel.path
    return {
      url: new URL(file.path, document.baseURI).href,
      // typeshed zipはアプリ資産だがPyrightカテゴリで数える
      category: isWheel
        ? 'pyside6'
        : file.path === TYPESHD_ZIP_PATH
          ? 'pyright'
          : 'app',
      label: file.path,
      bytes: file.bytes,
      sha256: isWheel ? wheel.sha256 : shaByPath.get(file.path),
      ...(isWheel ? { cacheName: wheel.cacheName } : {})
    }
  })
  if (wheel != null && !manifest.files.some((file) => file.path === wheel.path)) {
    targets.push({
      url: new URL(wheel.path, document.baseURI).href,
      category: 'pyside6',
      label: wheel.path,
      bytes: wheel.bytes,
      sha256: wheel.sha256,
      cacheName: wheel.cacheName
    })
  }
  return { targets, errors: [] }
}

async function collectPyodidePackages(
  signal: AbortSignal
): Promise<Collected> {
  const lock = await fetchJson(PYODIDE_LOCK_URL, signal)
  const { packages, missing } = resolvePyodideLockPackages(
    lock,
    [...PYODIDE_OFFLINE_PACKAGES]
  )
  return {
    targets: packages.map((pkg) => ({
      url: PYODIDE_CDN_BASE + pkg.fileName,
      category: 'python',
      label: pkg.fileName,
      sha256: pkg.sha256
    })),
    errors:
      missing.length > 0
        ? [
            {
              category: 'python',
              detail: t('offline.lockMissing', { names: missing.join(', ') })
            }
          ]
        : []
  }
}

async function collectPdfAssets(signal: AbortSignal): Promise<Collected> {
  const listing = await fetchJson(PDFJS_LISTING_URL, signal)
  const entries = parseJsdelivrListing(listing, [
    '/cmaps/',
    '/standard_fonts/',
    '/wasm/'
  ])
  if (entries.length === 0) throw new Error(t('offline.listingEmpty'))
  return {
    targets: entries.map((entry) => ({
      url: PDFJS_CDN_BASE + entry.path,
      category: 'pdf',
      label: entry.path,
      bytes: entry.size
    })),
    errors: []
  }
}

async function collectArduino(): Promise<Collected> {
  const manifest = await fetchArduinoManifest()
  return {
    targets: arduinoManifestAssetPaths(manifest).map((path) => ({
      url: new URL(path, ARDUINO_CDN_BASE).href,
      category: 'arduino',
      label: path
    })),
    errors: []
  }
}

function collectExamples(): Collected {
  return {
    targets: ARDUINO_EXAMPLES.flatMap((example) =>
      example.url == null
        ? []
        : [
            {
              url: example.url,
              category: 'arduinoExamples',
              label: example.name
            }
          ]
    ),
    errors: []
  }
}

/**
 * 全カテゴリの対象リストを組み立てる。1カテゴリの列挙失敗で
 * 全体を止めず、エラーとして集計・表示に回す。
 */
async function collectAll(signal: AbortSignal): Promise<Collected> {
  const wrap = async (
    category: string,
    collect: () => Promise<Collected>
  ): Promise<Collected> => {
    try {
      return await collect()
    } catch (error) {
      if (signal.aborted) throw error
      return {
        targets: [],
        errors: [{ category, detail: errorMessage(error) }]
      }
    }
  }
  const parts = await Promise.all([
    wrap('app', () => collectAppTargets(signal)),
    wrap('python', () => collectPyodidePackages(signal)),
    wrap('pdf', () => collectPdfAssets(signal)),
    wrap('arduino', async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await collectArduino()
        } catch (error) {
          if (signal.aborted || attempt >= 3) throw error
          await new Promise((resolve) =>
            setTimeout(resolve, 1000 * 2 ** attempt)
          )
        }
      }
    }),
    ...extraProviders.map((provider) =>
      wrap(provider.id, async () => ({
        targets: (await provider.collect()).map((target) => ({
          ...target,
          category: provider.id
        })),
        errors: []
      }))
    )
  ])
  const fixed: Collected = {
    targets: [...OFFLINE_FIXED_TARGETS],
    errors: []
  }
  const all = [fixed, collectExamples(), ...parts]
  return {
    targets: dedupeOfflineTargets(all.flatMap((part) => part.targets)),
    errors: all.flatMap((part) => part.errors)
  }
}

// --- 取得済み確認 ---

class Semaphore {
  private available: number
  private waiters: (() => void)[] = []

  constructor(limit: number) {
    this.available = limit
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available <= 0) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    } else {
      this.available--
    }
    try {
      return await task()
    } finally {
      const next = this.waiters.shift()
      if (next != null) next()
      else this.available++
    }
  }
}

/** 照合用に本文をメモリへ読む同時実行数（大ファイルの同時保持を避ける）。 */
const hashSemaphore = new Semaphore(2)

async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (index < items.length) {
        const item = items[index++]
        await worker(item)
      }
    }
  )
  await Promise.all(runners)
}

/** 上限付きで本文を読む。超えたらnull（読み捨てて中断する）。 */
async function readBodyCapped(
  response: Response,
  maxBytes: number
): Promise<Uint8Array | null> {
  if (response.body == null) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.length <= maxBytes ? bytes : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      return null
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

async function deleteCached(target: OfflineTarget): Promise<void> {
  try {
    if (target.cacheName != null) {
      await (await caches.open(target.cacheName)).delete(target.url)
      return
    }
    for (const name of await caches.keys()) {
      await (await caches.open(name)).delete(target.url)
    }
  } catch {
    // 削除失敗時は次回照合で再び不一致として扱われる
  }
}

async function isCached(target: OfflineTarget): Promise<boolean> {
  try {
    const response =
      target.cacheName != null
        ? await (await caches.open(target.cacheName)).match(target.url)
        : await caches.match(target.url, { ignoreVary: true })
    if (response == null || response.status !== 200) return false
    // SHA-256定義があり、メモリへ読める大きさのものだけ内容照合する。
    // clang core（74MB）等は存在確認のみ（取得時も同様）
    if (
      target.sha256 == null ||
      (target.bytes != null && target.bytes > HASH_LIMIT_BYTES)
    ) {
      return true
    }
    return await hashSemaphore.run(async () => {
      const bytes = await readBodyCapped(response, HASH_LIMIT_BYTES)
      if (bytes == null || (await sha256Hex(bytes)) !== target.sha256) {
        // 不一致のままfetchしてもSWが古い内容を返すため、先に捨てる
        await deleteCached(target)
        return false
      }
      return true
    })
  } catch {
    return false
  }
}

async function checkCachedTargets(
  targets: OfflineTarget[]
): Promise<Set<string>> {
  const cached = new Set<string>()
  await runPool(targets, CHECK_CONCURRENCY, async (target) => {
    if (await isCached(target)) cached.add(target.url)
  })
  return cached
}

// --- 取得 ---

interface RetryableError extends Error {
  retryable?: boolean
}

function retryableError(message: string): RetryableError {
  const error = new Error(message) as RetryableError
  error.retryable = true
  return error
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true }
    )
  })
}

async function fetchOk(
  target: OfflineTarget,
  signal: AbortSignal
): Promise<Response> {
  let response: Response
  try {
    // cache:'reload' は使わない。SWのcache-first / SWRに任せる
    response = await fetchWithTimeout(target.url, { signal }, 60_000)
  } catch (error) {
    if (signal.aborted) throw error
    throw retryableError(errorMessage(error))
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const message = t('offline.httpError', { status: response.status })
    throw response.status >= 500
      ? retryableError(message)
      : new Error(message)
  }
  return response
}

/** 本文をメモリへ読み、サイズ・SHA-256を照合する（上限内のみ）。 */
async function fetchVerifiedBytes(
  target: OfflineTarget,
  signal: AbortSignal
): Promise<{ bytes: Uint8Array; contentType: string | null }> {
  const response = await fetchOk(target, signal)
  const contentType = response.headers.get('content-type')
  let bytes: Uint8Array | null
  try {
    bytes = await readBodyCapped(response, HASH_LIMIT_BYTES)
  } catch (error) {
    if (signal.aborted) throw error
    throw retryableError(errorMessage(error))
  }
  if (bytes == null) {
    await deleteCached(target)
    throw new Error(
      t('offline.sizeMismatch', {
        expected: formatBytes(target.bytes ?? HASH_LIMIT_BYTES),
        actual: `${formatBytes(HASH_LIMIT_BYTES)}+`
      })
    )
  }
  if (target.bytes != null && bytes.length !== target.bytes) {
    // SPAフォールバックHTML等を掴んだ可能性があるため捨てる
    await deleteCached(target)
    throw new Error(
      t('offline.sizeMismatch', {
        expected: formatBytes(target.bytes),
        actual: formatBytes(bytes.length)
      })
    )
  }
  if (
    target.sha256 != null &&
    (await sha256Hex(bytes)) !== target.sha256
  ) {
    await deleteCached(target)
    throw new Error(t('offline.hashMismatch'))
  }
  return { bytes, contentType }
}

let appCacheNamePromise: Promise<string | null> | null = null

/** SWのアプリキャッシュ名（ビルド版数付き）を既存キャッシュから見つける。 */
function appCacheName(): Promise<string | null> {
  appCacheNamePromise ??= caches
    .keys()
    .then((names) => {
      const app = names.filter((name) => name.startsWith('code-static-app-'))
      return app.length > 0 ? app[app.length - 1] : null
    })
    .catch(() => null)
  return appCacheNamePromise
}

/**
 * 取得先キャッシュ名。SW側のcache.putは失敗が握りつぶされるため、
 * ページ側でも同じキャッシュへ直接保存し、失敗を表面化させる。
 */
async function targetCacheName(
  target: OfflineTarget
): Promise<string | null> {
  if (target.cacheName != null) return target.cacheName
  const url = new URL(target.url)
  if (url.origin === location.origin) return appCacheName()
  return 'code-static-toolchain-v1'
}

async function downloadOnce(
  target: OfflineTarget,
  signal: AbortSignal
): Promise<number> {
  const cacheName = await targetCacheName(target)
  const verifyHash =
    target.sha256 != null &&
    (target.bytes == null || target.bytes <= HASH_LIMIT_BYTES)
  if (verifyHash || target.cacheName != null) {
    const { bytes, contentType } = await hashSemaphore.run(() =>
      fetchVerifiedBytes(target, signal)
    )
    if (cacheName != null) {
      const cache = await caches.open(cacheName)
      // SW側で保存済み（Content-Type正常）なら二重書き込みしない
      const existing = await cache
        .match(target.url, { ignoreVary: true })
        .catch(() => undefined)
      const existingType = existing?.headers.get('content-type')
      if (
        existing == null ||
        existingType == null ||
        existingType.startsWith('application/octet-stream')
      ) {
        // Content-Typeを保持する（octet-stream化するとモジュール
        // importやwasmコンパイルがオフラインで弾かれる）
        await cache.put(
          target.url,
          new Response(bytes as BodyInit, {
            headers: {
              'Content-Type': contentType ?? 'application/octet-stream'
            }
          })
        )
      }
    }
    return bytes.length
  }
  const response = await fetchOk(target, signal)
  const clone = cacheName != null ? response.clone() : null
  let counted: number
  if (response.body == null) {
    counted = (await response.arrayBuffer()).byteLength
  } else {
    const reader = response.body.getReader()
    counted = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        counted += value.length
      }
    } catch (error) {
      if (signal.aborted) throw error
      throw retryableError(errorMessage(error))
    }
  }
  if (cacheName != null && clone != null) {
    const cache = await caches.open(cacheName)
    // SW側のcache.putが成功していれば二重書き込みしない
    // （大ファイルの二重書き込みは容量圧迫でQuota exceededになる）。
    // 欠けている場合だけページ側で保存し、失敗を表面化させる
    const existing = await cache
      .match(target.url, { ignoreVary: true })
      .catch(() => undefined)
    if (existing != null) {
      await clone.body?.cancel().catch(() => {})
    } else {
      await cache.put(target.url, clone)
    }
  }
  if (target.bytes != null && counted !== target.bytes) {
    await deleteCached(target)
    throw new Error(
      t('offline.sizeMismatch', {
        expected: formatBytes(target.bytes),
        actual: formatBytes(counted)
      })
    )
  }
  return counted
}

async function downloadTarget(
  target: OfflineTarget,
  signal: AbortSignal
): Promise<number> {
  // SW側でもツールチェーン取得は再試行されるため、ここは控えめに3回まで
  for (let attempt = 0; ; attempt++) {
    try {
      return await downloadOnce(target, signal)
    } catch (error) {
      if (signal.aborted) throw error
      if (!(error as RetryableError)?.retryable || attempt >= 2) throw error
      await sleep(1000 * 2 ** attempt, signal)
    }
  }
}

// --- 表示組み立て ---

function sizeText(bytes: number, unknownCount: number): string {
  return `${unknownCount > 0 ? t('offline.approx') : ''}${formatBytes(bytes)}`
}

function sortedRows(
  categories: OfflineCategorySummary[]
): OfflineCategorySummary[] {
  return [...categories].sort(
    (a, b) => categoryOrder(a.category) - categoryOrder(b.category)
  )
}

interface InitialFilesState {
  total: number
  totalBytes: number
  pending: number
  pendingBytes: number
}

async function initialFilesState(): Promise<InitialFilesState> {
  const pending = await initialFilesPending()
  return {
    total: INITIAL_FILES.length,
    totalBytes: INITIAL_FILES.reduce((sum, file) => sum + file.bytes, 0),
    pending: pending.length,
    pendingBytes: pending.reduce((sum, file) => sum + file.bytes, 0)
  }
}

async function storageInfo(): Promise<{
  usage?: number
  quota?: number
  persisted: boolean
}> {
  try {
    const estimate = await navigator.storage
      ?.estimate?.()
      .catch(() => null)
    const persisted =
      (await navigator.storage?.persisted?.().catch(() => false)) ?? false
    return { usage: estimate?.usage, quota: estimate?.quota, persisted }
  } catch {
    return { persisted: false }
  }
}

// --- コマンド本体 ---

async function runOfflineDownload(): Promise<void> {
  const collectController = new AbortController()
  const prepared = await Promise.resolve(
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: t('offline.collecting'),
        cancellable: true
      },
      async (_progress, token) => {
        token.onCancellationRequested(() => collectController.abort())
        const collected = await collectAll(collectController.signal)
        const cachedUrls = await checkCachedTargets(collected.targets)
        const initial = await initialFilesState().catch(
          (): InitialFilesState => ({
            total: INITIAL_FILES.length,
            totalBytes: INITIAL_FILES.reduce(
              (sum, file) => sum + file.bytes,
              0
            ),
            pending: 0,
            pendingBytes: 0
          })
        )
        const galleryExtensions = await listGalleryWebExtensions().catch(
          () => []
        )
        return {
          ...collected,
          cachedUrls,
          initial,
          galleryExtensions,
          cancelled: token.isCancellationRequested
        }
      }
    )
  ).catch((error: unknown) => {
    if (collectController.signal.aborted) return null
    throw error
  })
  if (prepared == null || prepared.cancelled) return

  const { targets, errors, cachedUrls, initial, galleryExtensions } =
    prepared
  const summary = summarizeOfflineTargets(targets, cachedUrls)
  const pendingTargets = selectPendingTargets(targets, cachedUrls)
  const storage = await storageInfo()

  const confirmLines = sortedRows(summary.categories).map((row) =>
    t('offline.categoryLine', {
      label: categoryLabel(row.category),
      cached: row.cached,
      cachedSize: sizeText(row.cachedBytes, row.cachedUnknown),
      pending: row.pending,
      pendingSize: sizeText(row.pendingBytes, row.pendingUnknown)
    })
  )
  confirmLines.push(
    t('offline.categoryLine', {
      label: categoryLabel('initialFiles'),
      cached: initial.total - initial.pending,
      cachedSize: formatBytes(initial.totalBytes - initial.pendingBytes),
      pending: initial.pending,
      pendingSize: formatBytes(initial.pendingBytes)
    })
  )
  confirmLines.push(
    t('offline.galleryLine', { count: galleryExtensions.length })
  )
  confirmLines.push(t('offline.previewHostLine'))
  // プレビューホスト温めは件数に数えない（全取得済みでも確認なしで
  // 温めだけ行い、結果を表示する）
  const pendingCount =
    summary.totals.pending + initial.pending + galleryExtensions.length
  const pendingBytes = summary.totals.pendingBytes + initial.pendingBytes
  confirmLines.push(
    t('offline.totalLine', {
      pending: pendingCount,
      pendingSize: sizeText(pendingBytes, summary.totals.pendingUnknown),
      total: summary.totals.total + initial.total,
      totalSize: sizeText(
        summary.totals.totalBytes + initial.totalBytes,
        summary.totals.totalUnknown
      )
    })
  )
  for (const error of errors) {
    confirmLines.push(
      t('offline.categoryUnavailable', {
        label: categoryLabel(error.category),
        detail: error.detail
      })
    )
  }
  if (storage.usage != null && storage.quota != null) {
    const remaining = Math.max(0, storage.quota - storage.usage)
    confirmLines.push(
      t('offline.storageLine', {
        remaining: formatBytes(remaining),
        usage: formatBytes(storage.usage),
        quota: formatBytes(storage.quota)
      })
    )
    if (pendingBytes > remaining) {
      confirmLines.push(t('offline.quotaWarning'))
    }
  } else {
    confirmLines.push(t('offline.storageUnknown'))
  }
  confirmLines.push(
    storage.persisted ? t('offline.persisted') : t('offline.notPersisted')
  )

  if (pendingCount === 0) {
    const preview = await warmPreviewHost()
    confirmLines.push(
      preview.status === 'warmed'
        ? t('offline.previewHostWarmed')
        : preview.status === 'skipped'
          ? t('offline.previewHostSkipped')
          : t('offline.previewHostFailed', { detail: preview.reason ?? '' })
    )
    const detail = confirmLines.join('\n')
    if (errors.length > 0) {
      await vscode.window.showWarningMessage(
        t('offline.doneWithFailures', { count: errors.length }),
        { modal: true, detail }
      )
    } else {
      await vscode.window.showInformationMessage(
        t('offline.nothingToDownload'),
        { modal: true, detail }
      )
    }
    return
  }

  const action = await vscode.window.showWarningMessage(
    t('offline.confirm'),
    { modal: true, detail: confirmLines.join('\n') },
    t('offline.download')
  )
  if (action !== t('offline.download')) return

  if (!storage.persisted) {
    // 起動時にも要求しているが、大量取得の前に改めて試す
    await navigator.storage?.persist?.().catch(() => false)
  }

  const failures: { label: string; detail: string }[] = errors.map(
    (error) => ({
      label: categoryLabel(error.category),
      detail: error.detail
    })
  )
  let downloadedBytes = 0
  let cancelled = false
  const phaseResults: {
    gallery: GalleryPrefetchResult | null
    preview: PreviewHostWarmResult | null
  } = { gallery: null, preview: null }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t('offline.progressTitle'),
      cancellable: true
    },
    async (progress, token) => {
      const controller = new AbortController()
      token.onCancellationRequested(() => controller.abort())
      const totalCount =
        pendingTargets.length +
        (initial.pending > 0 ? 1 : 0) +
        galleryExtensions.length +
        1
      let done = 0
      let lastPercent = 0
      let lastReportAt = 0
      const report = (current: string, force = false): void => {
        const percent =
          totalCount > 0 ? Math.floor((done / totalCount) * 100) : 100
        const now = Date.now()
        if (!force && percent === lastPercent && now - lastReportAt < 250) {
          return
        }
        progress.report({
          increment: percent - lastPercent,
          message: t('offline.progress', {
            done,
            total: totalCount,
            size: formatBytes(downloadedBytes),
            current
          })
        })
        lastPercent = percent
        lastReportAt = now
      }

      if (initial.pending > 0 && !controller.signal.aborted) {
        report(categoryLabel('initialFiles'), true)
        await ensureInitialFiles()
        const after = await initialFilesState().catch(() => initial)
        if (after.pending > 0) {
          failures.push({
            label: categoryLabel('initialFiles'),
            detail: t('offline.initialFilesFailed')
          })
        } else {
          downloadedBytes += initial.pendingBytes
        }
        done++
        report('', true)
      }

      // 大きいものから始める。キャンセル時に残るのは小ファイル中心になり、
      // 再実行で短時間に完了できる
      const sorted = [...pendingTargets].sort(
        (a, b) =>
          (b.bytes ?? UNKNOWN_SIZE_GUESS) - (a.bytes ?? UNKNOWN_SIZE_GUESS)
      )
      const downloadPool = async (
        poolTargets: OfflineTarget[],
        countDone: boolean
      ): Promise<void> => {
        await runPool(poolTargets, DOWNLOAD_CONCURRENCY, async (target) => {
          if (controller.signal.aborted) return
          const label = target.label ?? target.url
          report(label)
          try {
            const bytes = await downloadTarget(target, controller.signal)
            cachedUrls.add(target.url)
            downloadedBytes += bytes
          } catch (error) {
            if (!controller.signal.aborted && countDone) {
              failures.push({ label, detail: errorMessage(error) })
            }
          } finally {
            if (countDone) done++
            report(label)
          }
        })
      }
      await downloadPool(sorted, true)
      // SWのcache.put失敗（容量・競合等）は取得成功として見えてしまうため、
      // 実キャッシュを再確認し、欠けている分だけ再取得する
      for (let round = 0; round < 2 && !controller.signal.aborted; round++) {
        const verified = await checkCachedTargets(sorted)
        const missing = sorted.filter((target) => !verified.has(target.url))
        for (const target of sorted) {
          if (verified.has(target.url)) cachedUrls.add(target.url)
          else cachedUrls.delete(target.url)
        }
        if (missing.length === 0) break
        report(t('offline.verifying', { count: missing.length }), true)
        await downloadPool(missing, false)
      }
      if (!controller.signal.aborted) {
        const verified = await checkCachedTargets(sorted)
        for (const target of sorted) {
          if (verified.has(target.url)) {
            cachedUrls.add(target.url)
          } else {
            cachedUrls.delete(target.url)
            if (
              !failures.some(
                (failure) => failure.label === (target.label ?? target.url)
              )
            ) {
              failures.push({
                label: target.label ?? target.url,
                detail: t('offline.notCached')
              })
            }
          }
        }
      }
      if (!controller.signal.aborted && galleryExtensions.length > 0) {
        report(categoryLabel('gallery'), true)
        try {
          phaseResults.gallery = await prefetchGalleryExtensions({
            extensions: galleryExtensions,
            signal: controller.signal,
            onProgress: (galleryProgress) => {
              report(
                `${categoryLabel('gallery')} ${galleryProgress.extensionId}`
              )
            }
          })
          downloadedBytes += phaseResults.gallery.bytesCached
          for (const failure of phaseResults.gallery.failures) {
            failures.push({
              label: `${categoryLabel('gallery')} ${failure.extensionId}`,
              detail: failure.message
            })
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            failures.push({
              label: categoryLabel('gallery'),
              detail: errorMessage(error)
            })
          }
        }
        done += galleryExtensions.length
        report('', true)
      } else {
        done += galleryExtensions.length
      }
      if (!controller.signal.aborted) {
        report(categoryLabel('previewHost'), true)
        phaseResults.preview = await warmPreviewHost()
        if (phaseResults.preview.status === 'failed') {
          failures.push({
            label: categoryLabel('previewHost'),
            detail: phaseResults.preview.reason ?? ''
          })
        }
      }
      done++
      cancelled = controller.signal.aborted
      report('', true)
    }
  )

  const finalSummary = summarizeOfflineTargets(targets, cachedUrls)
  const finalInitial = await initialFilesState().catch(() => initial)
  const resultLines = sortedRows(finalSummary.categories).map((row) =>
    t('offline.resultLine', {
      label: categoryLabel(row.category),
      cached: row.cached,
      total: row.total,
      size: sizeText(row.cachedBytes, row.cachedUnknown)
    })
  )
  resultLines.push(
    t('offline.resultLine', {
      label: categoryLabel('initialFiles'),
      cached: finalInitial.total - finalInitial.pending,
      total: finalInitial.total,
      size: formatBytes(finalInitial.totalBytes - finalInitial.pendingBytes)
    })
  )
  if (phaseResults.gallery != null) {
    resultLines.push(
      t('offline.galleryResultLine', {
        cached:
          phaseResults.gallery.filesCached +
          phaseResults.gallery.filesSkipped,
        total: phaseResults.gallery.filesTotal,
        size: formatBytes(phaseResults.gallery.bytesCached)
      })
    )
  }
  if (phaseResults.preview != null) {
    resultLines.push(
      phaseResults.preview.status === 'warmed'
        ? t('offline.previewHostWarmed')
        : phaseResults.preview.status === 'skipped'
          ? t('offline.previewHostSkipped')
          : t('offline.previewHostFailed', {
              detail: phaseResults.preview.reason ?? ''
            })
    )
  }
  resultLines.push(
    t('offline.resultTotalLine', {
      cached:
        finalSummary.totals.cached +
        (finalInitial.total - finalInitial.pending),
      total: finalSummary.totals.total + finalInitial.total,
      size: sizeText(
        finalSummary.totals.cachedBytes +
          (finalInitial.totalBytes - finalInitial.pendingBytes),
        finalSummary.totals.cachedUnknown
      )
    })
  )
  if (failures.length > 0) {
    resultLines.push(t('offline.failuresTitle'))
    for (const failure of failures.slice(0, MAX_FAILURE_LINES)) {
      resultLines.push(`${failure.label}: ${failure.detail}`)
    }
    if (failures.length > MAX_FAILURE_LINES) {
      resultLines.push(
        t('offline.moreFailures', {
          count: failures.length - MAX_FAILURE_LINES
        })
      )
    }
  }
  console.info(
    '[code-static] offline cache:',
    JSON.stringify({
      cancelled,
      downloadedBytes,
      cached: finalSummary.totals.cached,
      total: finalSummary.totals.total,
      failures
    })
  )
  const detail = resultLines.join('\n')
  if (cancelled) {
    await vscode.window.showInformationMessage(t('offline.cancelled'), {
      modal: true,
      detail
    })
  } else if (failures.length > 0) {
    await vscode.window.showWarningMessage(
      t('offline.doneWithFailures', { count: failures.length }),
      { modal: true, detail }
    )
  } else {
    await vscode.window.showInformationMessage(t('offline.done'), {
      modal: true,
      detail
    })
  }
}

let inFlight = false

export async function downloadOfflineCacheCommand(): Promise<void> {
  if (
    !('serviceWorker' in navigator) ||
    navigator.serviceWorker.controller == null ||
    !('caches' in window)
  ) {
    await vscode.window.showErrorMessage(t('offline.noServiceWorker'))
    return
  }
  if (navigator.locks != null) {
    await navigator.locks.request(
      LOCK_NAME,
      { ifAvailable: true },
      async (lock) => {
        if (lock == null) {
          await vscode.window.showInformationMessage(
            t('offline.alreadyRunning')
          )
          return
        }
        await runOfflineDownload()
      }
    )
    return
  }
  if (inFlight) {
    await vscode.window.showInformationMessage(t('offline.alreadyRunning'))
    return
  }
  inFlight = true
  try {
    await runOfflineDownload()
  } finally {
    inFlight = false
  }
}
