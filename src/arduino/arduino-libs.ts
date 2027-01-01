// Arduinoライブラリマネージャ相当。
//
// 公式索引 https://downloads.arduino.cc/libraries/library_index.json.gz
// （Access-Control-Allow-Origin: * でブラウザ取得可能、約5.5MB）を
// 遅延取得し、Cache Storageに24時間キャッシュする。TTL切れでも
// ネットワーク取得に失敗した場合は期限切れキャッシュで続行する
// （オフラインでも索引検索・インストール済み判定を使えるように）。
// インストール先は
// ZenFS永続領域 /home/user/.local/arduino/libraries/<名前>。
// 依存ライブラリ（dependencies）も解決して入れる。
import { t } from '../i18n'
import { isRecord, parseJsonRecord } from '../core/validate'
import { decompressCapped, fetchBytesCapped, sha256Hex } from '../core/integrity'
import { extractZip } from '../core/vsix'
import { fetchWithTimeout } from '../core/net'
import { FileChangeType } from '@codingame/monaco-vscode-files-service-override'
import { deletePath, notifyChange, writeBytes, zenfsPromises } from '../core/vfs'

export const ARDUINO_LIBRARIES_DIR = '/home/user/.local/arduino/libraries'
const REGISTRY_PATH = '/home/user/.local/arduino/libraries.json'
const INDEX_URL =
  'https://downloads.arduino.cc/libraries/library_index.json.gz'
const INDEX_CACHE = 'code-static-arduino-index'
const INDEX_TTL_MS = 24 * 60 * 60 * 1000
const MAX_LIB_FILES = 5000
const MAX_LIB_BYTES = 64 * 1024 * 1024

export interface LibraryIndexEntry {
  name: string
  version: string
  author?: string
  sentence?: string
  paragraph?: string
  architectures?: string[]
  dependencies?: { name: string; version?: string }[] | null
  url: string
  archiveFileName?: string
  size?: number
  checksum?: string
  includes?: string[] | null
}

export interface InstalledLibrary {
  name: string
  version: string
  architectures: string[]
  depends: string[]
  /** ARDUINO_LIBRARIES_DIR配下のディレクトリ名 */
  dir: string
  installedAt: number
  source: 'index' | 'zip'
}

type Registry = Record<string, InstalledLibrary>

// --- 索引取得・キャッシュ ---

let indexPromise: Promise<LibraryIndexEntry[]> | null = null

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  return decompressCapped(data, 'gzip', 64 * 1024 * 1024, t('arduino.lib.indexExtractLabel'))
}

async function fetchWithRetry(url: string): Promise<Response> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await fetchWithTimeout(url, {}, 60_000)
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  throw new Error(
    t('arduino.lib.fetchFailed', {
      url,
      detail: lastError instanceof Error ? lastError.message : String(lastError)
    })
  )
}

async function fetchIndexBytes(): Promise<Uint8Array> {
  // Cache Storageに取得時刻付きで保持し、TTL内は再取得しない。
  // TTL切れのキャッシュも、ネットワーク取得失敗時のフォールバック用に
  // 保持しておく（捨てるとオフラインで索引が一切使えなくなる）
  let staleBytes: Uint8Array | null = null
  try {
    const cache = await caches.open(INDEX_CACHE)
    const cached = await cache.match(INDEX_URL)
    if (cached) {
      const fetchedAt = Number(cached.headers.get('x-fetched-at') || 0)
      const cachedBytes = new Uint8Array(await cached.arrayBuffer())
      if (cachedBytes.length > 0) {
        if (Date.now() - fetchedAt < INDEX_TTL_MS) {
          return cachedBytes
        }
        staleBytes = cachedBytes
      }
    }
  } catch {
    // Cache Storage不可でもネットワーク取得へ進む
  }
  let bytes: Uint8Array
  try {
    try {
      bytes = await fetchBytesCapped(INDEX_URL, 32 * 1024 * 1024, t('arduino.lib.indexLabel'))
    } catch {
      // リトライ付き取得へフォールバック（上限は同じ）
      const response = await fetchWithRetry(INDEX_URL)
      if (!response.ok) {
        throw new Error(t('arduino.lib.indexHttp', { status: response.status }))
      }
      bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > 32 * 1024 * 1024) {
        throw new Error(t('arduino.lib.indexTooLarge'))
      }
    }
  } catch (error) {
    // オフライン等で取得できない場合は期限切れキャッシュで続行する。
    // 取得時刻は更新しないため、次回呼び出しで再度ネットワークを試す
    if (staleBytes) {
      console.warn(
        'Arduinoライブラリ索引の取得に失敗したため期限切れキャッシュを使用:',
        error
      )
      return staleBytes
    }
    throw error
  }
  try {
    const cache = await caches.open(INDEX_CACHE)
    await cache.put(
      INDEX_URL,
      new Response(bytes as BodyInit, {
        headers: { 'x-fetched-at': String(Date.now()) }
      })
    )
  } catch {
    // キャッシュ失敗は無視
  }
  return bytes
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((part) => Number(part) || 0)
  const pb = b.split(/[.-]/).map((part) => Number(part) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return a.localeCompare(b)
}

/** 索引（全バージョン）から名前ごとに最新版だけを残す。 */
export function loadLibraryIndex(): Promise<LibraryIndexEntry[]> {
  indexPromise ??= (async () => {
    const bytes = await fetchIndexBytes()
    const jsonBytes =
      bytes[0] === 0x1f && bytes[1] === 0x8b ? await gunzip(bytes) : bytes
    const parsed = parseJsonRecord(new TextDecoder().decode(jsonBytes))
    const rawLibraries = Array.isArray(parsed?.libraries)
      ? parsed.libraries
      : []
    const latest = new Map<string, LibraryIndexEntry>()
    for (const rawEntry of rawLibraries) {
      if (!isRecord(rawEntry)) continue
      const entry = rawEntry as unknown as LibraryIndexEntry
      if (
        typeof entry.name !== 'string' ||
        typeof entry.version !== 'string' ||
        typeof entry.url !== 'string'
      ) {
        continue
      }
      const existing = latest.get(entry.name)
      if (!existing || compareVersions(entry.version, existing.version) > 0) {
        latest.set(entry.name, entry)
      }
    }
    return [...latest.values()]
  })().catch((error) => {
    indexPromise = null
    throw error
  })
  return indexPromise
}

export async function searchLibraries(
  query: string,
  limit = 30
): Promise<LibraryIndexEntry[]> {
  const index = await loadLibraryIndex()
  const q = query.trim().toLowerCase()
  const scored = index
    .map((entry) => {
      const name = entry.name.toLowerCase()
      let score = -1
      if (name === q) score = 100
      else if (name.startsWith(q)) score = 80
      else if (name.includes(q)) score = 60
      else if ((entry.sentence ?? '').toLowerCase().includes(q)) score = 30
      else if ((entry.author ?? '').toLowerCase().includes(q)) score = 20
      return { entry, score }
    })
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
  return scored.slice(0, limit).map(({ entry }) => entry)
}

function architecturesOk(entry: LibraryIndexEntry): boolean {
  const archs = entry.architectures ?? []
  return (
    archs.length === 0 ||
    archs.includes('*') ||
    archs.includes('all') ||
    archs.includes('avr')
  )
}

// --- レジストリ ---

async function readRegistry(): Promise<Registry> {
  try {
    const parsed =
      parseJsonRecord(await zenfsPromises.readFile(REGISTRY_PATH, 'utf8')) ??
      {}
    const registry: Registry = {}
    for (const [name, entry] of Object.entries(parsed)) {
      if (
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        typeof entry.dir === 'string'
      ) {
        registry[name] = entry as unknown as InstalledLibrary
      }
    }
    return registry
  } catch {
    return {}
  }
}

/**
 * レジストリの読み書きとライブラリ配置を直列化する。
 * 並行インストール/削除でread-modify-writeが交錯すると後勝ちで
 * 他方の登録が消えるため。書き込み自体もtmp→renameで原子的に行い、
 * 途中終了でJSONが壊れないようにする。
 */
let registryTail: Promise<unknown> = Promise.resolve()
function withRegistryLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = registryTail.then(fn, fn)
  registryTail = run.catch(() => {})
  return run
}

async function writeRegistry(registry: Registry): Promise<void> {
  const tmpPath = `${REGISTRY_PATH}.tmp-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`
  await writeBytes(
    tmpPath,
    new TextEncoder().encode(JSON.stringify(registry, null, 2))
  )
  try {
    await zenfsPromises.rename(tmpPath, REGISTRY_PATH)
  } catch (e) {
    await deletePath(tmpPath).catch(() => {})
    throw e
  }
  notifyChange(REGISTRY_PATH, FileChangeType.UPDATED)
}

export async function installedLibraries(): Promise<InstalledLibrary[]> {
  const registry = await readRegistry()
  return Object.values(registry).sort((a, b) => a.name.localeCompare(b.name))
}

function sanitizeDirName(name: string): string {
  // '.' / '..' だけの名前は親ディレクトリを指してしまう（削除事故）。
  // 先頭・末尾のドットと空白を落とし、空なら固定名にする
  const sanitized = name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
  return sanitized === '' || sanitized === '.' || sanitized === '..'
    ? 'library'
    : sanitized
}

/** レジストリ記録のdirがライブラリ置き場直下の名前として安全か。 */
function isSafeLibraryDir(dir: unknown): dir is string {
  return (
    typeof dir === 'string' &&
    dir !== '' &&
    dir !== '.' &&
    dir !== '..' &&
    !dir.includes('/') &&
    !dir.includes('\\') &&
    !dir.includes('\0')
  )
}

// --- library.properties ---

export function parseLibraryProperties(text: string): Record<string, string> {
  const props: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq > 0) props[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return props
}

// --- インストール ---

async function verifyChecksum(
  bytes: Uint8Array,
  checksum: string | undefined
): Promise<void> {
  // 索引経由ではチェックサム必須（無い・形式不正は素通りさせない）
  const match = /^SHA-256:([0-9a-fA-F]{64})$/.exec(checksum ?? '')
  if (match == null) {
    throw new Error(t('arduino.lib.noChecksum'))
  }
  if ((await sha256Hex(bytes)) !== match[1].toLowerCase()) {
    throw new Error(t('arduino.lib.checksumMismatch'))
  }
}

/** zipを展開してライブラリディレクトリへ配置する。 */
async function installFromZipBytes(
  bytes: Uint8Array,
  fallbackName: string,
  source: 'index' | 'zip',
  log: (message: string) => void
): Promise<InstalledLibrary> {
  const extracted = await extractZip(bytes, {
    maxFiles: MAX_LIB_FILES,
    maxTotalBytes: MAX_LIB_BYTES
  })
  if (extracted.size > MAX_LIB_FILES) {
    throw new Error(t('arduino.lib.tooManyFiles', { max: MAX_LIB_FILES }))
  }
  let total = 0
  for (const data of extracted.values()) total += data.length
  if (total > MAX_LIB_BYTES) {
    throw new Error(t('arduino.lib.tooLarge', { bytes: total }))
  }
  // トップフォルダ1つに包まれている場合は剥がす
  const names = [...extracted.keys()]
  const topDirs = new Set(names.map((name) => name.split('/')[0]))
  const stripPrefix =
    topDirs.size === 1 && names.every((name) => name.includes('/'))
      ? `${[...topDirs][0]}/`
      : ''
  const files = new Map<string, Uint8Array>()
  for (const [name, data] of extracted) {
    const rel = name.slice(stripPrefix.length)
    if (
      rel === '' ||
      rel.startsWith('/') ||
      rel.includes('\\') ||
      rel.split('/').some((part) => part === '..' || part === '')
    ) {
      continue
    }
    files.set(rel, data)
  }
  const propsText = files.get('library.properties')
  const props = propsText
    ? parseLibraryProperties(new TextDecoder().decode(propsText))
    : {}
  const name = props.name || fallbackName
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
    throw new Error(t('arduino.lib.badName', { name }))
  }
  const dir = sanitizeDirName(name)
  const destDir = `${ARDUINO_LIBRARIES_DIR}/${dir}`
  // 一時ディレクトリへ展開してから入れ替える（途中終了・並行実行で
  // 旧版が消えたまま半端な配置にならないようにする）
  const stagingDir = `${ARDUINO_LIBRARIES_DIR}/.staging-${dir}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`
  const installed: InstalledLibrary = {
    name,
    version: props.version || 'unknown',
    architectures: (props.architectures || '*')
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean),
    depends: (props.depends || '')
      .split(',')
      .map((d) => d.trim().split(/\s+/)[0])
      .filter(Boolean),
    dir,
    installedAt: Date.now(),
    source
  }
  try {
    for (const [rel, data] of files) {
      await writeBytes(`${stagingDir}/${rel}`, data)
    }
    // 配置の入れ替えとレジストリ更新を同じロック内で行う
    // （間に削除が入って実体と記録がずれないように）
    await withRegistryLock(async () => {
      await deletePath(destDir).catch(() => {})
      await zenfsPromises.rename(stagingDir, destDir)
      const registry = await readRegistry()
      registry[name] = installed
      await writeRegistry(registry)
    })
  } catch (e) {
    await deletePath(stagingDir).catch(() => {})
    throw e
  }
  log(
    t('arduino.lib.installedLog', {
      name,
      version: installed.version,
      count: files.size,
      dest: destDir
    })
  )
  return installed
}

/**
 * 索引から名前でインストールする（依存も解決）。
 * architecturesがavr/allでないものは拒否する。
 */
export async function installLibraryByName(
  name: string,
  log: (message: string) => void,
  seen = new Set<string>()
): Promise<InstalledLibrary> {
  if (seen.has(name.toLowerCase())) {
    throw new Error(t('arduino.lib.circularDep', { name }))
  }
  seen.add(name.toLowerCase())
  const index = await loadLibraryIndex()
  const entry =
    index.find((e) => e.name.toLowerCase() === name.toLowerCase()) ??
    (await searchLibraries(name, 1))[0]
  if (!entry) throw new Error(t('arduino.lib.notFound', { name }))
  if (!architecturesOk(entry)) {
    throw new Error(
      t('arduino.lib.archUnsupported', {
        name: entry.name,
        archs: (entry.architectures ?? []).join(',')
      })
    )
  }
  // 依存を先に入れる
  for (const dep of entry.dependencies ?? []) {
    const installed = await installedLibraries()
    if (installed.some((lib) => lib.name.toLowerCase() === dep.name.toLowerCase())) {
      continue
    }
    log(t('arduino.lib.installingDep', { name: dep.name }))
    await installLibraryByName(dep.name, log, seen)
  }
  log(
    t('arduino.lib.downloading', {
      name: entry.name,
      version: entry.version,
      size: entry.size ?? '?'
    })
  )
  // 索引のURLはhttpsのみ（チェックサム照合と併せて差し替えを防ぐ）
  let downloadUrl: URL
  try {
    downloadUrl = new URL(entry.url)
  } catch {
    throw new Error(t('arduino.lib.badIndexUrl', { url: entry.url }))
  }
  if (downloadUrl.protocol !== 'https:') {
    throw new Error(t('arduino.lib.indexUrlHttps', { url: entry.url }))
  }
  let bytes: Uint8Array | null = null
  let lastError: unknown = null
  for (let attempt = 0; attempt < 3 && bytes == null; attempt++) {
    try {
      bytes = await fetchBytesCapped(
        downloadUrl.href,
        MAX_LIB_BYTES,
        t('arduino.lib.zipLabel', { name: entry.name })
      )
    } catch (error) {
      lastError = error
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
    }
  }
  if (bytes == null) {
    throw new Error(
      t('arduino.lib.downloadFailed', {
          url: entry.url,
          detail:
            lastError instanceof Error ? lastError.message : String(lastError)
        })
    )
  }
  if (entry.size != null && entry.size > 0 && bytes.length !== entry.size) {
    throw new Error(t('arduino.lib.sizeMismatch'))
  }
  await verifyChecksum(bytes, entry.checksum)
  return installFromZipBytes(bytes, entry.name, 'index', log)
}

/** ワークスペース内の.zipからインポートする。 */
export async function installLibraryFromZipFile(
  path: string,
  log: (message: string) => void
): Promise<InstalledLibrary> {
  const bytes = await zenfsPromises.readFile(path)
  const fallback = path.split('/').pop()?.replace(/\.zip$/i, '') || 'library'
  const installed = await installFromZipBytes(
    new Uint8Array(bytes),
    fallback,
    'zip',
    log
  )
  // library.propertiesのdependsも解決を試みる
  for (const dep of installed.depends) {
    const all = await installedLibraries()
    if (all.some((lib) => lib.name.toLowerCase() === dep.toLowerCase())) continue
    log(t('arduino.lib.installingDep', { name: dep }))
    await installLibraryByName(dep, log).catch((error) => {
      log(
        t('arduino.lib.depFailed', {
          dep,
          detail: error instanceof Error ? error.message : String(error)
        })
      )
    })
  }
  return installed
}

export async function removeLibrary(name: string): Promise<boolean> {
  return withRegistryLock(async () => {
    const registry = await readRegistry()
    const key = Object.keys(registry).find(
      (k) => k.toLowerCase() === name.toLowerCase()
    )
    if (!key) return false
    if (isSafeLibraryDir(registry[key].dir)) {
      await deletePath(`${ARDUINO_LIBRARIES_DIR}/${registry[key].dir}`).catch(
        () => {}
      )
    }
    delete registry[key]
    await writeRegistry(registry)
    return true
  })
}

// --- コンパイル / clangd連携 ---

export interface UserLibraryFiles {
  /** ゲスト/実パス -> テキスト内容（ヘッダとソース） */
  files: Record<string, string>
  /** includeディレクトリ（filesのキーと同じ座標系） */
  includeDirs: string[]
  /** コンパイル対象ソース（filesのキーと同じ座標系） */
  sources: string[]
  /** マッチしたライブラリ名 */
  names: string[]
}

const SOURCE_RE = /\.(cpp|cc|cxx|c|S)$/
const HEADER_RE = /\.(h|hpp|hh|hxx)$/

async function walkLibrary(
  dir: string,
  base: string,
  out: { rel: string; path: string }[]
): Promise<void> {
  let entries
  try {
    entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries as { name: string; isDirectory(): boolean }[]) {
    if (['examples', 'extras', 'test', 'tests', '.git'].includes(entry.name)) {
      continue
    }
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) await walkLibrary(path, base, out)
    else out.push({ rel: path.slice(base.length + 1), path })
  }
}

/**
 * include一覧にマッチするインストール済みライブラリのファイルを集める。
 * pathPrefixで座標系を選ぶ: コンパイルWorker用は
 * '/arduino-user-libraries'、clangd用は実パス（定義ジャンプで開ける）。
 * ライブラリヘッダ内のincludeも辿って依存ライブラリを拾う。
 */
export async function collectUserLibraries(
  includes: string[],
  pathPrefix: string
): Promise<UserLibraryFiles> {
  const installed = await installedLibraries()
  const result: UserLibraryFiles = {
    files: {},
    includeDirs: [],
    sources: [],
    names: []
  }
  if (installed.length === 0) return result

  // 各ライブラリのヘッダ名一覧を先に調べる
  interface LibInfo {
    lib: InstalledLibrary
    entries: { rel: string; path: string }[]
    headerNames: Set<string>
    includeRootRel: string // 'src' または ''
  }
  const infos: LibInfo[] = []
  for (const lib of installed) {
    if (!isSafeLibraryDir(lib.dir)) continue
    const base = `${ARDUINO_LIBRARIES_DIR}/${lib.dir}`
    const entries: { rel: string; path: string }[] = []
    await walkLibrary(base, base, entries)
    const hasSrc = entries.some((e) => e.rel.startsWith('src/'))
    infos.push({
      lib,
      entries,
      headerNames: new Set(
        entries
          .filter((e) => HEADER_RE.test(e.rel))
          .map((e) => e.rel.split('/').pop() as string)
      ),
      includeRootRel: hasSrc ? 'src' : ''
    })
  }

  const wanted = new Set(includes.map((inc) => inc.split('/').pop() as string))
  const matched = new Set<LibInfo>()
  let changed = true
  while (changed) {
    changed = false
    for (const info of infos) {
      if (matched.has(info)) continue
      const hit = [...wanted].some((inc) => info.headerNames.has(inc))
      if (!hit) continue
      matched.add(info)
      changed = true
      // このライブラリのヘッダがincludeするものも辿る
      for (const entry of info.entries) {
        if (!HEADER_RE.test(entry.rel) && !SOURCE_RE.test(entry.rel)) continue
        try {
          const text = await zenfsPromises.readFile(entry.path, 'utf8')
          for (const m of text.matchAll(/#\s*include\s*[<"]([^>"]+)[>"]/g)) {
            wanted.add(m[1].split('/').pop() as string)
          }
        } catch {
          // 読めないファイルは無視
        }
      }
    }
  }

  const decoder = new TextDecoder()
  for (const info of matched) {
    result.names.push(info.lib.name)
    const guestBase = `${pathPrefix}/${info.lib.dir}`
    result.includeDirs.push(
      info.includeRootRel ? `${guestBase}/${info.includeRootRel}` : guestBase
    )
    for (const entry of info.entries) {
      if (!HEADER_RE.test(entry.rel) && !SOURCE_RE.test(entry.rel)) continue
      // src配下があればソースはsrc配下のみ、無ければルート直下のみ
      const inSrc = entry.rel.startsWith('src/')
      if (info.includeRootRel === 'src' && !inSrc) continue
      if (info.includeRootRel === '' && entry.rel.includes('/')) continue
      const guestPath = `${guestBase}/${entry.rel}`
      try {
        result.files[guestPath] = decoder.decode(
          await zenfsPromises.readFile(entry.path)
        )
      } catch {
        continue
      }
      if (SOURCE_RE.test(entry.rel)) result.sources.push(guestPath)
    }
  }
  // 同一ソース・同一ライブラリの重複を排除する（重複コンパイル防止）
  result.sources = [...new Set(result.sources)]
  result.names = [...new Set(result.names)]
  result.includeDirs = [...new Set(result.includeDirs)]
  return result
}

/** clangd用: インストール済み全ライブラリのヘッダとincludeパス（実パス座標）。 */
export async function collectAllUserLibraryHeaders(): Promise<UserLibraryFiles> {
  const installed = await installedLibraries()
  if (installed.length === 0) {
    return { files: {}, includeDirs: [], sources: [], names: [] }
  }
  // 全ヘッダ名をinclude扱いにして全ライブラリをマッチさせる
  const allIncludes: string[] = []
  for (const lib of installed) {
    if (!isSafeLibraryDir(lib.dir)) continue
    const base = `${ARDUINO_LIBRARIES_DIR}/${lib.dir}`
    const entries: { rel: string; path: string }[] = []
    await walkLibrary(base, base, entries)
    for (const entry of entries) {
      if (HEADER_RE.test(entry.rel)) {
        allIncludes.push(entry.rel.split('/').pop() as string)
      }
    }
  }
  return collectUserLibraries(allIncludes, ARDUINO_LIBRARIES_DIR)
}
