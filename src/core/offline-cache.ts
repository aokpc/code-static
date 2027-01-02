// オフライン起動用キャッシュの一括ダウンロード。
//
// 明示保存の保存先はOPFS専用dir（code-static-cache/、設計
// docs/cache-zip-design.md §1・§4）。Cache Storage消去で明示保存分
// まで失わないためで、保存完了後に同じURLのCache Storageエントリ
// （app / toolchain / 専用キャッシュ横断）を削除する。OPFSが
// 使えない環境では現行どおりCache Storageへ保存する
// （事前表示に保存先を出す）。
//
// 対象:
// - 同一オリジン: offline-manifest.json（ビルド時にdist全ファイルから
//   生成）の一覧。per-file SHA-256があれば差分判定・照合に使う
// - CDNツールチェーン: バージョン固定URL
// - PySide6 wheelは専用キャッシュの論理名を区分として保存する
// - 初回追加ファイルは ensureInitialFiles() でワークスペースへ配置する
//
// 取得済み分は再取得しない（差分取得）。OPFS索引のSHA-256と対象の
// 既知ハッシュが一致すれば取得せず、既存利用者のCache Storage
// 保存分は再取得せずOPFSへ移行する（本文コピー＋ハッシュ照合）。
// 途中失敗・キャンセルでも保存済み分は残り、索引は保存完了分
// だけを指す。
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
import { mimeTypeFor } from './mime'
import { fetchWithTimeout } from './net'
import {
  buildOpfsEntry,
  opfsCacheKey,
  opfsEntryMatchesTarget,
  OpfsIndexWriter,
  pickOpfsContentType
} from './offline-cache-opfs-core.js'
import {
  createOpfsCacheStore,
  OPFS_CACHE_UPDATED_MESSAGE,
  type OpfsCacheEntry
} from './opfs-cache-core.js'

const opfsStore = createOpfsCacheStore()
const probeOpfsCache = () => opfsStore.probe()
const readOpfsIndex = () => opfsStore.readIndex()
const writeOpfsIndexAtomic = (index: {
  format: number
  entries: Record<string, OpfsCacheEntry>
}) => opfsStore.writeIndexAtomic(index)
const putOpfsObject = (sha256: string, data: Uint8Array) =>
  opfsStore.putObject(sha256, data)
const hasOpfsObject = (sha256: string) => opfsStore.hasObject(sha256)
const removeOpfsEntries = (keys: string[]) => opfsStore.removeEntries(keys)
const gcOpfsObjects = () => opfsStore.gc()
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
/**
 * OPFS保存では本文全体のSHA-256がオブジェクト名になるため、
 * サイズ不明対象もメモリへ読む。その上限（現行最大はclang core
 * 74MB・clangd.wasm約61.6MB）。bytes既知の対象はそのサイズが上限。
 */
const OPFS_UNKNOWN_SIZE_CAP = 128 * 1024 * 1024
/** これを超える本文の読み取り・照合・書き込みの同時実行を絞る。 */
const LARGE_BODY_BYTES = 16 * 1024 * 1024
/** OPFS索引を何件ごとに書き込むか（索引全体の書き直し回数を抑える）。 */
const OPFS_INDEX_FLUSH_EVERY = 25
const DOWNLOAD_CONCURRENCY = 12
const CHECK_CONCURRENCY = 12
/** サイズ不明対象の並び順用の見込み（大きいものから始めるため）。 */
const UNKNOWN_SIZE_GUESS = 4 * 1024 * 1024
const MAX_FAILURE_LINES = 20

/** 直近のoffline-manifestのビルドversion（OPFS索引エントリ用）。 */
let appManifestVersion = ''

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

/** offline-manifestの1ファイル分のSHA-256（無ければundefined）。 */
function manifestFileSha256(file: {
  path: string
  bytes: number
}): string | undefined {
  const sha256 = (file as { sha256?: unknown }).sha256
  return typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256)
    ? sha256
    : undefined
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
  appManifestVersion = manifest.version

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
      // offline-manifestのper-file SHA-256（フェーズ0で追加。
      // 旧manifestには無いため欠落時は固定リスト側のハッシュ、
      // それも無ければbytes/存在判定へフォールバックする）
      sha256: isWheel
        ? wheel.sha256
        : (manifestFileSha256(file) ?? shaByPath.get(file.path)),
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
/** OPFS保存で大ファイル本文を保持する同時実行数。 */
const largeBodySemaphore = new Semaphore(2)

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

// --- OPFS保存（明示保存の既定保存先） ---

interface OpfsBulkContext {
  writer: OpfsIndexWriter
  /** 存在確認済み・書き込み済みのオブジェクトSHA-256。 */
  knownObjects: Set<string>
  /** 同一SHA-256の並行書き込みを1回にまとめる。 */
  objectWrites: Map<string, Promise<void>>
  /** 索引flush後にCache Storage重複を消す対象（索引キー→対象）。 */
  dupDeletes: Map<string, OfflineTarget>
  dupDeletePromises: Promise<void>[]
  /** 今回保存した索引キー（検証用。旧エントリの残存と区別する）。 */
  savedKeys: Set<string>
}

function createOpfsContext(
  initialEntries: Record<string, OpfsCacheEntry>
): OpfsBulkContext {
  const ctx: OpfsBulkContext = {
    // onFlushはwriter生成後にしか呼ばれないため後から代入する
    writer: undefined as unknown as OpfsIndexWriter,
    knownObjects: new Set(),
    objectWrites: new Map(),
    dupDeletes: new Map(),
    dupDeletePromises: [],
    savedKeys: new Set()
  }
  ctx.writer = new OpfsIndexWriter({
    readIndex: readOpfsIndex,
    writeIndexAtomic: writeOpfsIndexAtomic,
    initialEntries,
    flushEvery: OPFS_INDEX_FLUSH_EVERY,
    onFlush: (keys) => {
      // 索引へ書けた分だけCache Storage重複を消す（設計§4-3）。
      // 索引未flushのまま消すと、途中終了時にどちらにも無い状態になる
      const urls: string[] = []
      for (const key of keys) {
        const target = ctx.dupDeletes.get(key)
        if (target != null) {
          urls.push(target.url)
          ctx.dupDeletes.delete(key)
        }
      }
      if (urls.length > 0) {
        ctx.dupDeletePromises.push(deleteCachedUrls(urls).catch(() => {}))
      }
    }
  })
  return ctx
}

/**
 * OPFS保存の準備。probe失敗・索引読み取り失敗時はnullを返し、
 * 呼び出し側はCache Storage保存へフォールバックする。
 */
async function initOpfsBulk(): Promise<OpfsBulkContext | null> {
  try {
    if (!(await probeOpfsCache())) return null
    const index = await readOpfsIndex()
    return createOpfsContext(index?.entries ?? {})
  } catch {
    return null
  }
}

function contentLengthOf(response: Response): number | undefined {
  const value = Number(response.headers.get('content-length'))
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Cache Storage内の保存分（専用キャッシュ指定時はその中だけ）。 */
async function matchCachedResponse(
  target: OfflineTarget
): Promise<Response | undefined> {
  try {
    return target.cacheName != null
      ? await (await caches.open(target.cacheName)).match(target.url)
      : await caches.match(target.url, { ignoreVary: true })
  } catch {
    return undefined
  }
}

/**
 * 既存利用者のCache Storage保存分をOPFSへ移行できる候補か。
 * 本文のハッシュ照合は移行実行時に行い、不一致なら捨てて取得する。
 * サイズが既知と食い違う保存分は古い版としてここで捨てる
 * （残すとSWが古い内容を返し続ける）。
 */
async function isMigrateCandidate(target: OfflineTarget): Promise<boolean> {
  const response = await matchCachedResponse(target)
  if (response == null || response.status !== 200) return false
  const length = contentLengthOf(response)
  await response.body?.cancel().catch(() => {})
  if (target.bytes != null && length != null && length !== target.bytes) {
    await deleteCached(target)
    return false
  }
  return true
}

interface ClassifiedTargets {
  /** 取得済み扱い（OPFS保存済み＋移行候補）。集計のcached側。 */
  satisfiedUrls: Set<string>
  migrateTargets: OfflineTarget[]
  fetchTargets: OfflineTarget[]
}

/**
 * OPFS索引のSHA-256と既知ハッシュで差分判定する（設計§4-1）。
 * 索引一致でも本文オブジェクトが欠けていれば保存済みにしない。
 */
async function classifyOpfsTargets(
  targets: OfflineTarget[],
  ctx: OpfsBulkContext
): Promise<ClassifiedTargets> {
  const satisfiedUrls = new Set<string>()
  const migrateTargets: OfflineTarget[] = []
  const fetchTargets: OfflineTarget[] = []
  await runPool(targets, CHECK_CONCURRENCY, async (target) => {
    const key = opfsCacheKey(target, document.baseURI)
    const entry = ctx.writer.entryFor(key)
    if (
      entry != null &&
      opfsEntryMatchesTarget(entry, target) &&
      (await hasOpfsObject(entry.sha256).catch(() => false))
    ) {
      ctx.knownObjects.add(entry.sha256)
      satisfiedUrls.add(target.url)
      return
    }
    if (await isMigrateCandidate(target)) {
      satisfiedUrls.add(target.url)
      migrateTargets.push(target)
      return
    }
    fetchTargets.push(target)
  })
  return { satisfiedUrls, migrateTargets, fetchTargets }
}

class BodyMismatchError extends Error {}

interface VerifiedBody {
  bytes: Uint8Array
  sha256: string
  contentType: string
}

/**
 * 本文をメモリへ読み、サイズ・SHA-256を照合する。OPFS保存では
 * 本文全体のハッシュがオブジェクト名になるため、サイズ不明・
 * 大ファイルも含め全対象で読む（上限はOPFS_UNKNOWN_SIZE_CAP）。
 */
async function readVerifiedBody(
  response: Response,
  target: OfflineTarget
): Promise<VerifiedBody> {
  const cap = target.bytes ?? OPFS_UNKNOWN_SIZE_CAP
  const length = contentLengthOf(response)
  if (length != null && length > cap) {
    await response.body?.cancel().catch(() => {})
    throw new BodyMismatchError(
      t('offline.sizeMismatch', {
        expected: formatBytes(cap),
        actual: formatBytes(length)
      })
    )
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > cap || (target.bytes != null && bytes.length !== target.bytes)) {
    throw new BodyMismatchError(
      t('offline.sizeMismatch', {
        expected: formatBytes(cap),
        actual: formatBytes(bytes.length)
      })
    )
  }
  const sha256 = await sha256Hex(bytes)
  if (target.sha256 != null && sha256 !== target.sha256) {
    throw new BodyMismatchError(t('offline.hashMismatch'))
  }
  return {
    bytes,
    sha256,
    contentType: pickOpfsContentType(
      response.headers.get('content-type'),
      target.url,
      mimeTypeFor
    )
  }
}

async function withBodySemaphore<T>(
  sizeHint: number,
  task: () => Promise<T>
): Promise<T> {
  return sizeHint > LARGE_BODY_BYTES
    ? largeBodySemaphore.run(task)
    : task()
}

/** 本文オブジェクトを書く。既存オブジェクトは書き込みを省略する。 */
async function ensureOpfsObject(
  ctx: OpfsBulkContext,
  sha256: string,
  bytes: Uint8Array
): Promise<void> {
  if (ctx.knownObjects.has(sha256)) return
  const inflight = ctx.objectWrites.get(sha256)
  if (inflight != null) {
    await inflight
    return
  }
  const write = (async () => {
    if (!(await hasOpfsObject(sha256).catch(() => false))) {
      await putOpfsObject(sha256, bytes)
    }
    ctx.knownObjects.add(sha256)
  })()
  ctx.objectWrites.set(sha256, write)
  try {
    await write
  } finally {
    ctx.objectWrites.delete(sha256)
  }
}

/**
 * 照合済み本文をOPFSへ保存する（オブジェクト→索引登録の順）。
 * 索引flushの失敗はここでは表面化させず、最終flushでも失敗した
 * 分だけを失敗一覧へ回す（writerが変更分を保持して再試行する）。
 */
async function saveToOpfs(
  ctx: OpfsBulkContext,
  target: OfflineTarget,
  body: VerifiedBody
): Promise<void> {
  await ensureOpfsObject(ctx, body.sha256, body.bytes)
  const key = opfsCacheKey(target, document.baseURI)
  ctx.dupDeletes.set(key, target)
  ctx.savedKeys.add(key)
  await ctx.writer
    .add(
      key,
      buildOpfsEntry({
        sha256: body.sha256,
        bytes: body.bytes.length,
        contentType: body.contentType,
        source: 'bulk',
        savedAt: new Date().toISOString(),
        version: appManifestVersion
      }),
      target.label ?? target.url
    )
    .catch(() => {})
}

/** URL群を全キャッシュ横断で削除する（重複削除）。 */
async function deleteCachedUrls(urls: string[]): Promise<void> {
  // 同じ本文が別URL形でキャッシュされている複製も消す:
  // index.html↔スコープ直下、.html資産↔クリーンURL（.html除去）
  const expanded = new Set(urls)
  for (const url of urls) {
    if (url.endsWith('/index.html')) {
      expanded.add(url.slice(0, -'index.html'.length))
    }
    if (url.endsWith('.html')) {
      expanded.add(url.slice(0, -'.html'.length))
    }
  }
  const names = await caches.keys().catch(() => [] as string[])
  await runPool(names, 4, async (name) => {
    const cache = await caches.open(name).catch(() => null)
    if (cache == null) return
    for (const url of expanded) {
      await cache.delete(url).catch(() => false)
    }
  })
}

/**
 * Cache Storage保存分を再取得せずOPFSへ移す（設計§4移行）。
 * 本文コピー＋ハッシュ照合に失敗したら保存分を捨て、nullを返して
 * 呼び出し側で通常取得へ回す。
 */
async function migrateOnceOpfs(
  ctx: OpfsBulkContext,
  target: OfflineTarget
): Promise<number | null> {
  const response = await matchCachedResponse(target)
  if (response == null || response.status !== 200) return null
  const sizeHint =
    target.bytes ?? contentLengthOf(response) ?? Number.POSITIVE_INFINITY
  let body: VerifiedBody
  try {
    body = await withBodySemaphore(sizeHint, () =>
      readVerifiedBody(response, target)
    )
  } catch {
    await deleteCached(target)
    await removeStaleOpfsEntry(ctx, target)
    return null
  }
  await saveToOpfs(ctx, target, body)
  return body.bytes.length
}

/** 今回保存した分が索引へ書き込まれ、本文も存在するか確認する。 */
async function checkOpfsSaved(
  ctx: OpfsBulkContext,
  targets: OfflineTarget[]
): Promise<Set<string>> {
  const saved = new Set<string>()
  await runPool(targets, CHECK_CONCURRENCY, async (target) => {
    const key = opfsCacheKey(target, document.baseURI)
    const entry = ctx.writer.entryFor(key)
    if (
      entry != null &&
      ctx.savedKeys.has(key) &&
      ctx.writer.isPersisted(key) &&
      opfsEntryMatchesTarget(entry, target) &&
      (await hasOpfsObject(entry.sha256).catch(() => false))
    ) {
      saved.add(target.url)
    }
  })
  return saved
}

/**
 * 古いOPFSエントリを取り除く。残すとSWがOPFS優先で古い本文を
 * 返し続け、再取得しても照合不一致になる。索引再読をSWへ通知し、
 * 再試行時のfetchがネットワークへ届くようにする。
 */
async function removeStaleOpfsEntry(
  ctx: OpfsBulkContext,
  target: OfflineTarget
): Promise<void> {
  const key = opfsCacheKey(target, document.baseURI)
  if (ctx.writer.entryFor(key) == null) return
  await removeOpfsEntries([key]).catch(() => {})
  notifyServiceWorkerOpfsIndexReload()
}

/** 索引更新をSWへ通知し、メモリ索引を再読させる（設計§3）。 */
function notifyServiceWorkerOpfsIndexReload(): void {
  try {
    navigator.serviceWorker.controller?.postMessage({
      type: OPFS_CACHE_UPDATED_MESSAGE
    })
  } catch {
    // SW不在時は次回SW起動時の索引読み込みで反映される
  }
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

/**
 * 取得→SHA-256照合→objects書き込み→索引登録（設計§4-2）。
 * SWがCache Storageへ入れた重複は索引flush後に削除される。
 * 照合不一致はSWの古い保存分を掴んだ可能性があるため、
 * それを捨てて再試行可能にする。
 */
async function downloadOnceOpfs(
  ctx: OpfsBulkContext,
  target: OfflineTarget,
  signal: AbortSignal
): Promise<number> {
  const response = await fetchOk(target, signal)
  const sizeHint =
    target.bytes ?? contentLengthOf(response) ?? Number.POSITIVE_INFINITY
  let body: VerifiedBody
  try {
    body = await withBodySemaphore(sizeHint, () =>
      readVerifiedBody(response, target)
    )
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof BodyMismatchError) {
      await deleteCached(target)
      await removeStaleOpfsEntry(ctx, target)
      throw retryableError(error.message)
    }
    throw retryableError(errorMessage(error))
  }
  await saveToOpfs(ctx, target, body)
  return body.bytes.length
}

async function downloadWithRetry(
  once: () => Promise<number>,
  signal: AbortSignal
): Promise<number> {
  // SW側でもツールチェーン取得は再試行されるため、ここは控えめに3回まで
  for (let attempt = 0; ; attempt++) {
    try {
      return await once()
    } catch (error) {
      if (signal.aborted) throw error
      if (!(error as RetryableError)?.retryable || attempt >= 2) throw error
      await sleep(1000 * 2 ** attempt, signal)
    }
  }
}

async function downloadTarget(
  target: OfflineTarget,
  signal: AbortSignal
): Promise<number> {
  return downloadWithRetry(() => downloadOnce(target, signal), signal)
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
  appManifestVersion = ''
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
        // 明示保存先はOPFS。使えない環境だけCache Storageへ
        // フォールバックする（保存先は事前表示に出す）
        const opfs = await initOpfsBulk()
        const classified =
          opfs != null
            ? await classifyOpfsTargets(collected.targets, opfs)
            : null
        const cachedUrls =
          classified?.satisfiedUrls ??
          (await checkCachedTargets(collected.targets))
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
          opfs,
          migrateTargets: classified?.migrateTargets ?? [],
          fetchTargets: classified?.fetchTargets ?? null,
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

  const {
    targets,
    errors,
    cachedUrls,
    opfs,
    migrateTargets,
    fetchTargets,
    initial,
    galleryExtensions
  } = prepared
  const summary = summarizeOfflineTargets(targets, cachedUrls)
  const pendingTargets =
    fetchTargets ?? selectPendingTargets(targets, cachedUrls)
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
  // 温めだけ行い、結果を表示する）。Cache Storage保存分のOPFS移行は
  // 再取得ではないが作業として数え、移行だけでも確認を出す
  const pendingCount =
    summary.totals.pending + initial.pending + galleryExtensions.length
  const workCount = pendingCount + migrateTargets.length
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
  if (migrateTargets.length > 0) {
    const migrateBytes = migrateTargets.reduce(
      (sum, target) => sum + (target.bytes ?? 0),
      0
    )
    const migrateUnknown = migrateTargets.filter(
      (target) => target.bytes == null
    ).length
    confirmLines.push(
      t('offline.migrateLine', {
        count: migrateTargets.length,
        size: sizeText(migrateBytes, migrateUnknown)
      })
    )
  }
  confirmLines.push(
    opfs != null
      ? t('offline.storageOpfs')
      : t('offline.storageCacheFallback')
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

  if (workCount === 0) {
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
  let migratedBytes = 0
  let cancelled = false
  const phaseResults: {
    gallery: GalleryPrefetchResult | null
    preview: PreviewHostWarmResult | null
  } = { gallery: null, preview: null }

  // 失敗・キャンセル時も保存済み分を索引へ書き、重複削除と
  // SWへの索引再読通知まで行う（索引整合を保つ）
  const finalizeOpfs = async (): Promise<void> => {
    if (opfs == null) return
    await opfs.writer.flush().catch(() => {})
    await Promise.all(opfs.dupDeletePromises)
    if (opfs.writer.hasDirty) {
      for (const { label } of opfs.writer.dirtyLabels()) {
        if (!failures.some((failure) => failure.label === label)) {
          failures.push({ label, detail: t('offline.notCached') })
        }
      }
    } else {
      // 索引から参照されない旧本文・途中失敗分の後始末。
      // 未flush分があると保存済み本文を消しかねないため行わない
      await gcOpfsObjects().catch(() => {})
    }
    if (opfs.writer.wroteIndex) notifyServiceWorkerOpfsIndexReload()
  }

  await Promise.resolve(
    vscode.window.withProgress(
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
          migrateTargets.length +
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
              size: formatBytes(downloadedBytes + migratedBytes),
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
        // 再実行で短時間に完了できる。移行分も同じプールで処理する
        interface WorkItem {
          target: OfflineTarget
          migrate: boolean
        }
        const sorted: WorkItem[] = [
          ...migrateTargets.map((target) => ({ target, migrate: true })),
          ...pendingTargets.map((target) => ({ target, migrate: false }))
        ].sort(
          (a, b) =>
            (b.target.bytes ?? UNKNOWN_SIZE_GUESS) -
            (a.target.bytes ?? UNKNOWN_SIZE_GUESS)
        )
        const downloadPool = async (
          poolItems: WorkItem[],
          countDone: boolean
        ): Promise<void> => {
          await runPool(poolItems, DOWNLOAD_CONCURRENCY, async (item) => {
            if (controller.signal.aborted) return
            const { target } = item
            const label = target.label ?? target.url
            report(label)
            try {
              if (opfs != null && item.migrate) {
                const migrated = await migrateOnceOpfs(opfs, target)
                if (migrated != null) {
                  cachedUrls.add(target.url)
                  migratedBytes += migrated
                } else {
                  // 保存分が照合不一致等で使えなかった分は通常取得する
                  const bytes = await downloadWithRetry(
                    () => downloadOnceOpfs(opfs, target, controller.signal),
                    controller.signal
                  )
                  cachedUrls.add(target.url)
                  downloadedBytes += bytes
                }
              } else if (opfs != null) {
                const bytes = await downloadWithRetry(
                  () => downloadOnceOpfs(opfs, target, controller.signal),
                  controller.signal
                )
                cachedUrls.add(target.url)
                downloadedBytes += bytes
              } else {
                const bytes = await downloadTarget(target, controller.signal)
                cachedUrls.add(target.url)
                downloadedBytes += bytes
              }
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
        // 保存失敗（容量・競合等）は取得成功として見えてしまうため、
        // 実保存先を再確認し、欠けている分だけ再取得する
        const verifySaved = async (
          items: WorkItem[]
        ): Promise<Set<string>> => {
          if (opfs != null) {
            await opfs.writer.flush().catch(() => {})
            return checkOpfsSaved(
              opfs,
              items.map((item) => item.target)
            )
          }
          return checkCachedTargets(items.map((item) => item.target))
        }
        for (let round = 0; round < 2 && !controller.signal.aborted; round++) {
          const verified = await verifySaved(sorted)
          const missing = sorted.filter(
            (item) => !verified.has(item.target.url)
          )
          for (const item of sorted) {
            if (verified.has(item.target.url)) cachedUrls.add(item.target.url)
            else cachedUrls.delete(item.target.url)
          }
          if (missing.length === 0) break
          report(t('offline.verifying', { count: missing.length }), true)
          // 再取得分は移行でなく通常取得（保存分は削除済みか不一致）
          await downloadPool(
            missing.map((item) => ({ target: item.target, migrate: false })),
            false
          )
        }
        if (!controller.signal.aborted) {
          const verified = await verifySaved(sorted)
          for (const { target } of sorted) {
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
  ).finally(finalizeOpfs)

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
      storage: opfs != null ? 'opfs' : 'cache-storage',
      downloadedBytes,
      migratedBytes,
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
