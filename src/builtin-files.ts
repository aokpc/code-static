// builtinファイル（sysrootヘッダ / typeshedスタブ）の読み取り専用供給。
//
// clangdの定義ジャンプ先 /sysroot/include/... と、basedpyrightの
// 定義ジャンプ先 /typeshed-fallback/... は、それぞれのWorker内FSにしか
// 無くエディタでは開けなかった。ここでは同じ資産を遅延取得して
// VSCode FSプロバイダ（vfs.ts）から読み取り専用で供給する。
// - sysroot: YoWASP clangのllvm-resources.tar（clangdと共有、SWキャッシュ対象）
//   を取得し、include/ 配下をtar内のオフセットで索引化する（展開して保持しない）
// - typeshed: basedpyright npmパッケージの dist/typeshed-fallback/ を
//   jsDelivrからファイル単位で取得する（worker同梱スタブと同一バージョン）。
//   一覧はjsDelivrのdata APIで1回だけ取得する
// どちらもワークスペースには書かず、メモリキャッシュのみ。

import { ARDUINO_CDN_BASE, fetchArduinoManifest } from './arduino-assets'

export const SYSROOT_TAR_URL =
  'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/gen/llvm-resources.tar'
export const TYPESHD_BASE_URL =
  'https://cdn.jsdelivr.net/npm/basedpyright@1.40.2/dist/typeshed-fallback/'
const TYPESHD_LISTING_URL =
  'https://data.jsdelivr.com/v1/packages/npm/basedpyright@1.40.2?structure=flat'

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
const arduinoContentCache = new Map<string, Uint8Array>()
let arduinoContentBytes = 0
const MAX_ARDUINO_CACHE_BYTES = 8 * 1024 * 1024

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
  if (cached != null) {
    arduinoContentCache.delete(path)
    arduinoContentCache.set(path, cached)
    return cached
  }
  const response = await fetch(new URL(`assets/fs${path}`, ARDUINO_CDN_BASE))
  if (!response.ok) throw notFound(path)
  const data = new Uint8Array(await response.arrayBuffer())
  arduinoContentCache.set(path, data)
  arduinoContentBytes += data.length
  while (
    arduinoContentBytes > MAX_ARDUINO_CACHE_BYTES &&
    arduinoContentCache.size > 1
  ) {
    const oldest = arduinoContentCache.keys().next().value as string
    arduinoContentBytes -= arduinoContentCache.get(oldest)?.length ?? 0
    arduinoContentCache.delete(oldest)
  }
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
  const response = await fetch(SYSROOT_TAR_URL)
  if (!response.ok) {
    throw new Error(`sysrootヘッダの取得に失敗: ${response.status}`)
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

/** tar本体が解放済みなら再取得する（SWキャッシュ命中でネットワークは使わない）。 */
async function sysrootData(index: SysrootIndex): Promise<Uint8Array> {
  index.data ??= await fetchSysrootTar()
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

interface TypeshedIndex {
  files: Map<string, number> // 'stdlib/...' -> size
  dirs: Set<string>
}

let typeshedPromise: Promise<TypeshedIndex> | null = null
/** 開いたスタブの内容キャッシュ（LRU、上限つき。無制限に溜めない）。 */
const typeshedContentCache = new Map<string, Uint8Array>()
let typeshedContentBytes = 0
const MAX_TYPESHD_CACHE_BYTES = 8 * 1024 * 1024

function typeshedCacheGet(rel: string): Uint8Array | undefined {
  const cached = typeshedContentCache.get(rel)
  if (cached != null) {
    // LRU: 最近使ったものを末尾へ
    typeshedContentCache.delete(rel)
    typeshedContentCache.set(rel, cached)
  }
  return cached
}

function typeshedCacheSet(rel: string, data: Uint8Array): void {
  const existing = typeshedContentCache.get(rel)
  if (existing != null) typeshedContentBytes -= existing.length
  typeshedContentCache.delete(rel)
  typeshedContentCache.set(rel, data)
  typeshedContentBytes += data.length
  while (
    typeshedContentBytes > MAX_TYPESHD_CACHE_BYTES &&
    typeshedContentCache.size > 1
  ) {
    const oldest = typeshedContentCache.keys().next().value as string
    typeshedContentBytes -= typeshedContentCache.get(oldest)?.length ?? 0
    typeshedContentCache.delete(oldest)
  }
}

async function loadTypeshedIndex(): Promise<TypeshedIndex> {
  typeshedPromise ??= (async () => {
    const response = await fetch(TYPESHD_LISTING_URL)
    if (!response.ok) {
      throw new Error(`typeshed一覧の取得に失敗: ${response.status}`)
    }
    const listing = (await response.json()) as {
      files?: { name: string; size?: number }[]
    }
    const files = new Map<string, number>()
    const dirs = new Set<string>([''])
    const prefix = '/dist/typeshed-fallback/'
    for (const entry of listing.files ?? []) {
      if (!entry.name.startsWith(prefix)) continue
      const rel = entry.name.slice(prefix.length)
      files.set(rel, entry.size ?? 0)
      let dir = rel.slice(0, rel.lastIndexOf('/'))
      while (dir !== '') {
        dirs.add(dir)
        dir = dir.slice(0, dir.lastIndexOf('/'))
      }
    }
    if (files.size === 0) throw new Error('typeshed一覧が空でした')
    return { files, dirs }
  })().catch((error) => {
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
    const size = index.files.get(rel)
    if (size != null) return { directory: false, size }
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
    const cached = typeshedCacheGet(rel)
    if (cached != null) return cached
    const response = await fetch(TYPESHD_BASE_URL + rel)
    if (!response.ok) throw notFound(path)
    const data = new Uint8Array(await response.arrayBuffer())
    typeshedCacheSet(rel, data)
    return data
  }
  throw notFound(path)
}
