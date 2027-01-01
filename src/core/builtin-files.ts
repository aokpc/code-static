// builtinファイル（sysrootヘッダ / typeshedスタブ）の読み取り専用供給。
//
// clangdの定義ジャンプ先 /sysroot/include/... と、basedpyrightの
// 定義ジャンプ先 /typeshed-fallback/... は、それぞれのWorker内FSにしか
// 無くエディタでは開けなかった。ここでは同じ資産を遅延取得して
// VSCode FSプロバイダ（vfs.ts）から読み取り専用で供給する。
// - sysroot: YoWASP clangのllvm-resources.tar（clangdと共有、SWキャッシュ対象）
//   を取得し、include/ 配下をtar内のオフセットで索引化する（展開して保持しない）
// - typeshed: basedpyright npmパッケージの dist/typeshed-fallback/ 全体を
//   束ねた同一オリジンzip（worker同梱スタブと同一バージョン、約4.1MB）を
//   取得し、zip内オフセットで索引化する（展開して保持しない）。
//   オフライン一括ダウンロードの対象でもある。zip取得・照合に失敗した
//   場合はjsDelivrからファイル単位取得へフォールバックする
//   （一覧はdata APIで1回だけ取得）
// どちらもワークスペースには書かず、メモリキャッシュのみ。

import { t } from '../i18n'
import { ARDUINO_CDN_BASE, fetchArduinoManifest } from '../arduino/arduino-assets'
import { sha256Hex } from './integrity'
import { ByteLruCache } from './lru-cache'
import { fetchWithTimeout } from './net'
import {
  inflateTypeshedEntry,
  parseTypeshedZipIndex,
  type TypeshedZipEntry
} from './typeshed-zip-core.js'

export { SYSROOT_TAR_URL } from './toolchain'
import {
  SYSROOT_TAR_URL,
  TYPESHD_BASE_URL,
  TYPESHD_LISTING_URL,
  TYPESHD_ZIP_PATH,
  TYPESHD_ZIP_SHA256
} from './toolchain'

export function isBuiltinPath(path: string): boolean {
  return /^\/(sysroot|typeshed-fallback|arduino|libraries)(\/|$)/.test(path)
}

/**
 * Arduino資産（core/avr-libc/同梱ライブラリのヘッダ）のパスか。
 * clangd内の配置（/arduino/...、/libraries/...、/sysroot/avr|gcc/...）と
 * 同じパスで供給し、定義ジャンプで開けるようにする。
 */
function arduinoAssetPath(path: string): string | null {
  if (/^\/(arduino|libraries)(\/|$)/.test(path)) return path
  if (/^\/sysroot\/(avr|gcc)(\/|$)/.test(path)) return path
  return null
}

interface ArduinoIndex {
  files: Set<string>
  dirs: Set<string>
}

let arduinoIndexPromise: Promise<ArduinoIndex> | null = null
const arduinoContentCache = new ByteLruCache(8 * 1024 * 1024)

function loadArduinoIndex(): Promise<ArduinoIndex> {
  arduinoIndexPromise ??= fetchArduinoManifest()
    .then((manifest) => {
      const files = new Set(manifest.headerFiles)
      const dirs = new Set<string>(['/arduino', '/libraries'])
      for (const file of files) {
        let dir = file.slice(0, file.lastIndexOf('/'))
        while (dir !== '' && dir !== '/') {
          dirs.add(dir)
          dir = dir.slice(0, dir.lastIndexOf('/'))
        }
      }
      return { files, dirs }
    })
    .catch((error) => {
      arduinoIndexPromise = null
      throw error
    })
  return arduinoIndexPromise
}

async function readArduinoAsset(path: string): Promise<Uint8Array> {
  const cached = arduinoContentCache.get(path)
  if (cached != null) return cached
  const response = await fetchWithTimeout(new URL(`assets/fs${path}`, ARDUINO_CDN_BASE))
  if (!response.ok) throw notFound(path)
  const data = new Uint8Array(await response.arrayBuffer())
  arduinoContentCache.set(path, data)
  return data
}

export interface BuiltinStat {
  directory: boolean
  size: number
}

function notFound(path: string): Error & { code: string } {
  const error = new Error(`ENOENT: no such file or directory, '${path}'`) as Error & {
    code: string
  }
  error.code = 'ENOENT'
  return error
}

// --- sysroot（llvm-resources.tar の include/） ---

interface TarEntry {
  offset: number
  size: number
}

interface SysrootIndex {
  /**
   * tar全体（約30MB）。索引だけ残してアイドル時に解放し、
   * 次回読み取りでSWキャッシュから再取得する（常駐させない）。
   */
  data: Uint8Array | null
  files: Map<string, TarEntry> // 'include/...' -> entry
  dirs: Set<string> // 'include/...'（末尾スラッシュなし）
}

const SYSROOT_IDLE_RELEASE_MS = 60_000
let sysrootReleaseTimer: ReturnType<typeof setTimeout> | null = null

function scheduleSysrootRelease(index: SysrootIndex): void {
  if (sysrootReleaseTimer != null) clearTimeout(sysrootReleaseTimer)
  sysrootReleaseTimer = setTimeout(() => {
    sysrootReleaseTimer = null
    index.data = null
  }, SYSROOT_IDLE_RELEASE_MS)
}

let sysrootPromise: Promise<SysrootIndex> | null = null

function parseTar(data: Uint8Array): SysrootIndex {
  const files = new Map<string, TarEntry>()
  const dirs = new Set<string>(['include'])
  const decoder = new TextDecoder()
  const readString = (offset: number, length: number): string => {
    const slice = data.subarray(offset, offset + length)
    const end = slice.indexOf(0)
    return decoder.decode(end === -1 ? slice : slice.subarray(0, end))
  }
  const readOctal = (offset: number, length: number): number => {
    const text = readString(offset, length).trim()
    return text === '' ? 0 : parseInt(text, 8)
  }

  let offset = 0
  let longName: string | null = null
  let paxPath: string | null = null
  while (offset + 512 <= data.length) {
    const header = data.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    let name = readString(offset, 100)
    const prefix = readString(offset + 345, 155)
    if (prefix !== '') name = `${prefix}/${name}`
    const size = readOctal(offset + 124, 12)
    const typeFlag = String.fromCharCode(data[offset + 156] || 48)
    const contentOffset = offset + 512

    if (typeFlag === 'L') {
      // GNU longname
      longName = decoder.decode(data.subarray(contentOffset, contentOffset + size))
        .replace(/\0.*$/s, '')
    } else if (typeFlag === 'x' || typeFlag === 'g') {
      // pax拡張ヘッダ: "NN key=value\n" の並びから path を拾う
      const text = decoder.decode(data.subarray(contentOffset, contentOffset + size))
      const match = /(?:^|\n)\d+ path=([^\n]*)/.exec(text)
      if (match && typeFlag === 'x') paxPath = match[1]
    } else {
      const fullName = (paxPath ?? longName ?? name).replace(/^\.\//, '')
      longName = null
      paxPath = null
      if (fullName.startsWith('include/')) {
        if (typeFlag === '5' || fullName.endsWith('/')) {
          dirs.add(fullName.replace(/\/$/, ''))
        } else if (typeFlag === '0' || typeFlag === '\0' || typeFlag === '') {
          files.set(fullName, { offset: contentOffset, size })
          // 親ディレクトリも索引に入れる（tarに明示エントリが無い場合）
          let dir = fullName.slice(0, fullName.lastIndexOf('/'))
          while (dir.startsWith('include/') || dir === 'include') {
            dirs.add(dir)
            if (dir === 'include') break
            dir = dir.slice(0, dir.lastIndexOf('/'))
          }
        }
      }
    }
    offset = contentOffset + Math.ceil(size / 512) * 512
  }
  return { data, files, dirs }
}

async function fetchSysrootTar(): Promise<Uint8Array> {
  const response = await fetchWithTimeout(SYSROOT_TAR_URL, {}, 60_000)
  if (!response.ok) {
    throw new Error(t('builtinFiles.sysrootFailed', { status: response.status }))
  }
  return new Uint8Array(await response.arrayBuffer())
}

async function loadSysroot(): Promise<SysrootIndex> {
  sysrootPromise ??= (async () => {
    const index = parseTar(await fetchSysrootTar())
    scheduleSysrootRelease(index)
    return index
  })().catch((error) => {
    // 失敗時は次回アクセスで再試行できるようにする
    sysrootPromise = null
    throw error
  })
  return sysrootPromise
}

let sysrootFetchPromise: Promise<Uint8Array> | null = null

/** tar本体が解放済みなら再取得する（SWキャッシュ命中でネットワークは使わない）。 */
async function sysrootData(index: SysrootIndex): Promise<Uint8Array> {
  if (index.data == null) {
    // 並行読み取りで約30MBのtarを二重取得しない
    sysrootFetchPromise ??= fetchSysrootTar().finally(() => {
      sysrootFetchPromise = null
    })
    index.data = await sysrootFetchPromise
  }
  scheduleSysrootRelease(index)
  return index.data
}

/** /sysroot/... -> tar内パス（include/...）。対象外はnull。 */
function sysrootTarPath(path: string): string | null {
  if (path === '/sysroot') return ''
  if (path.startsWith('/sysroot/')) return path.slice('/sysroot/'.length)
  return null
}

// --- typeshed（basedpyright dist/typeshed-fallback/） ---

type TypeshedIndex =
  | {
      kind: 'zip'
      files: Map<string, TypeshedZipEntry> // 'stdlib/...' -> zip entry
      dirs: Set<string>
      /** zip全体（約4.1MB）。sysroot tar同様アイドル時に解放する。 */
      data: Uint8Array | null
    }
  | {
      kind: 'cdn'
      files: Map<string, number> // 'stdlib/...' -> size
      dirs: Set<string>
    }

let typeshedPromise: Promise<TypeshedIndex> | null = null
/** 開いたスタブの内容キャッシュ（LRU、上限つき。無制限に溜めない）。 */
const typeshedContentCache = new ByteLruCache(8 * 1024 * 1024)

const TYPESHED_IDLE_RELEASE_MS = 60_000
let typeshedReleaseTimer: ReturnType<typeof setTimeout> | null = null

function scheduleTypeshedRelease(
  index: Extract<TypeshedIndex, { kind: 'zip' }>
): void {
  if (typeshedReleaseTimer != null) clearTimeout(typeshedReleaseTimer)
  typeshedReleaseTimer = setTimeout(() => {
    typeshedReleaseTimer = null
    index.data = null
  }, TYPESHED_IDLE_RELEASE_MS)
}

async function fetchTypeshedZip(): Promise<Uint8Array> {
  const url = new URL(TYPESHD_ZIP_PATH, document.baseURI).href
  const response = await fetchWithTimeout(url, {}, 60_000)
  if (!response.ok) {
    throw new Error(t('builtinFiles.typeshedFailed', { status: response.status }))
  }
  const data = new Uint8Array(await response.arrayBuffer())
  if ((await sha256Hex(data)) !== TYPESHD_ZIP_SHA256) {
    throw new Error(t('builtinFiles.typeshedFailed', { status: response.status }))
  }
  return data
}

async function loadTypeshedZipIndex(): Promise<TypeshedIndex> {
  const data = await fetchTypeshedZip()
  const { files, dirs } = parseTypeshedZipIndex(data)
  if (files.size === 0) throw new Error(t('builtinFiles.typeshedEmpty'))
  const index: Extract<TypeshedIndex, { kind: 'zip' }> = {
    kind: 'zip',
    files,
    dirs,
    data
  }
  scheduleTypeshedRelease(index)
  return index
}

let typeshedZipFetchPromise: Promise<Uint8Array> | null = null

/** zip本体が解放済みなら再取得する（SWキャッシュ命中でネットワークは使わない）。 */
async function typeshedZipData(
  index: Extract<TypeshedIndex, { kind: 'zip' }>
): Promise<Uint8Array> {
  if (index.data == null) {
    typeshedZipFetchPromise ??= fetchTypeshedZip().finally(() => {
      typeshedZipFetchPromise = null
    })
    index.data = await typeshedZipFetchPromise
  }
  scheduleTypeshedRelease(index)
  return index.data
}

async function loadTypeshedCdnIndex(): Promise<TypeshedIndex> {
  const response = await fetchWithTimeout(TYPESHD_LISTING_URL)
  if (!response.ok) {
    throw new Error(t('builtinFiles.typeshedFailed', { status: response.status }))
  }
  const listing: unknown = await response.json()
  const rawFiles =
    listing != null &&
    typeof listing === 'object' &&
    Array.isArray((listing as { files?: unknown }).files)
      ? ((listing as { files: unknown[] }).files)
      : []
  const files = new Map<string, number>()
  const dirs = new Set<string>([''])
  const prefix = '/dist/typeshed-fallback/'
  for (const rawEntry of rawFiles) {
    if (rawEntry == null || typeof rawEntry !== 'object') continue
    const entry = rawEntry as { name?: unknown; size?: unknown }
    if (typeof entry.name !== 'string') continue
    if (!entry.name.startsWith(prefix)) continue
    const rel = entry.name.slice(prefix.length)
    files.set(rel, typeof entry.size === 'number' ? entry.size : 0)
    let dir = rel.slice(0, rel.lastIndexOf('/'))
    while (dir !== '') {
      dirs.add(dir)
      dir = dir.slice(0, dir.lastIndexOf('/'))
    }
  }
  if (files.size === 0) throw new Error(t('builtinFiles.typeshedEmpty'))
  return { kind: 'cdn', files, dirs }
}

async function loadTypeshedIndex(): Promise<TypeshedIndex> {
  typeshedPromise ??= loadTypeshedZipIndex()
    .catch(() => loadTypeshedCdnIndex())
    .catch((error) => {
      // 失敗時は次回アクセスで再試行できるようにする
      typeshedPromise = null
      throw error
    })
  return typeshedPromise
}

/** /typeshed-fallback/... -> 相対パス。対象外はnull。 */
function typeshedRelPath(path: string): string | null {
  if (path === '/typeshed-fallback') return ''
  if (path.startsWith('/typeshed-fallback/')) {
    return path.slice('/typeshed-fallback/'.length)
  }
  return null
}

// --- FSプロバイダ向けAPI ---

export async function statBuiltin(path: string): Promise<BuiltinStat> {
  const assetPath = arduinoAssetPath(path)
  if (assetPath != null) {
    const index = await loadArduinoIndex()
    if (index.files.has(assetPath)) {
      return { directory: false, size: (await readArduinoAsset(assetPath)).length }
    }
    if (index.dirs.has(assetPath)) return { directory: true, size: 0 }
    throw notFound(path)
  }
  const tarPath = sysrootTarPath(path)
  if (tarPath != null) {
    if (tarPath === '') return { directory: true, size: 0 }
    const index = await loadSysroot()
    const file = index.files.get(tarPath)
    if (file != null) return { directory: false, size: file.size }
    if (index.dirs.has(tarPath)) return { directory: true, size: 0 }
    throw notFound(path)
  }
  const rel = typeshedRelPath(path)
  if (rel != null) {
    if (rel === '') return { directory: true, size: 0 }
    const index = await loadTypeshedIndex()
    const entry = index.files.get(rel)
    if (entry != null) {
      return {
        directory: false,
        size: typeof entry === 'number' ? entry : entry.size
      }
    }
    if (index.dirs.has(rel)) return { directory: true, size: 0 }
    throw notFound(path)
  }
  throw notFound(path)
}

export async function readdirBuiltin(
  path: string
): Promise<[string, boolean][]> {
  const assetPath = arduinoAssetPath(path)
  if (assetPath != null) {
    const index = await loadArduinoIndex()
    const prefix = `${assetPath}/`
    const entries = new Map<string, boolean>()
    const collect = (full: string, directory: boolean): void => {
      if (!full.startsWith(prefix)) return
      const rest = full.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) entries.set(rest, directory)
      else entries.set(rest.slice(0, slash), true)
    }
    for (const dir of index.dirs) collect(dir, true)
    for (const file of index.files) collect(file, false)
    if (entries.size === 0 && !index.dirs.has(assetPath)) throw notFound(path)
    return [...entries.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }
  const tarPath = sysrootTarPath(path)
  if (tarPath != null) {
    const index = await loadSysroot()
    const prefix = tarPath === '' ? '' : `${tarPath}/`
    const entries = new Map<string, boolean>()
    if (tarPath === '') {
      // /sysroot/avr・/sysroot/gcc はArduino資産側で供給される
      // （stat/readは開けるため一覧にも出す）
      const arduinoIndex = await loadArduinoIndex().catch(() => null)
      if (arduinoIndex != null) {
        for (const dir of arduinoIndex.dirs) {
          const match = /^\/sysroot\/([^/]+)$/.exec(dir)
          if (match) entries.set(match[1], true)
        }
      }
    }
    const collect = (full: string, directory: boolean): void => {
      if (!full.startsWith(prefix) || full === tarPath) return
      const rest = full.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) {
        entries.set(rest, directory)
      } else {
        entries.set(rest.slice(0, slash), true)
      }
    }
    for (const dir of index.dirs) collect(dir, true)
    for (const file of index.files.keys()) collect(file, false)
    if (tarPath !== '' && entries.size === 0 && !index.dirs.has(tarPath)) {
      throw notFound(path)
    }
    return [...entries.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }
  const rel = typeshedRelPath(path)
  if (rel != null) {
    const index = await loadTypeshedIndex()
    const prefix = rel === '' ? '' : `${rel}/`
    const entries = new Map<string, boolean>()
    const collect = (full: string, directory: boolean): void => {
      if (full === '' || !full.startsWith(prefix) || full === rel) return
      const rest = full.slice(prefix.length)
      const slash = rest.indexOf('/')
      if (slash === -1) entries.set(rest, directory)
      else entries.set(rest.slice(0, slash), true)
    }
    for (const dir of index.dirs) collect(dir, true)
    for (const file of index.files.keys()) collect(file, false)
    if (rel !== '' && entries.size === 0 && !index.dirs.has(rel)) {
      throw notFound(path)
    }
    return [...entries.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }
  throw notFound(path)
}

export async function readBuiltinFile(path: string): Promise<Uint8Array> {
  const assetPath = arduinoAssetPath(path)
  if (assetPath != null) {
    const index = await loadArduinoIndex()
    if (!index.files.has(assetPath)) throw notFound(path)
    return readArduinoAsset(assetPath)
  }
  const tarPath = sysrootTarPath(path)
  if (tarPath != null) {
    const index = await loadSysroot()
    const file = index.files.get(tarPath)
    if (file == null) throw notFound(path)
    const data = await sysrootData(index)
    return data.slice(file.offset, file.offset + file.size)
  }
  const rel = typeshedRelPath(path)
  if (rel != null) {
    const cached = typeshedContentCache.get(rel)
    if (cached != null) return cached
    const index = await loadTypeshedIndex()
    if (!index.files.has(rel)) throw notFound(path)
    let data: Uint8Array
    if (index.kind === 'zip') {
      data = await inflateTypeshedEntry(
        await typeshedZipData(index),
        index.files.get(rel)!
      )
    } else {
      const response = await fetchWithTimeout(TYPESHD_BASE_URL + rel)
      if (!response.ok) throw notFound(path)
      data = new Uint8Array(await response.arrayBuffer())
    }
    typeshedContentCache.set(rel, data)
    return data
  }
  throw notFound(path)
}
