#!/usr/bin/env node
// cache.zip 生成（docs/cache-zip-design.md §6、フェーズ0）。
//
// dist（同一オリジン資産）＋CDNツールチェーン資産を取得し、
// cache.zip / cache-manifest.json / cache.zip.sha256 を生成する。
// 対象一覧はオフライン一括ダウンロードの単一定義を再利用する:
// - 同一オリジン: dist/offline-manifest.json（vite.config.ts 生成）
// - 固定CDN対象・列挙用URL・版固定: src/core/toolchain.ts
// - 列挙ロジック（jsDelivr一覧・Pyodide lock・Arduino manifest）:
//   src/core/offline-cache-core.js
// - Arduino example: src/arduino/arduino-examples-core.js
// - 初回追加ファイル・世代: src/core/initial-files-core.js
// 動的列挙の組み立ては src/core/offline-cache.ts の collectAll と
// 同じ構成（固定＋Pyodideパッケージ＋pdf.js副資産＋Arduino資産＋
// example）。ギャラリー拡張・プレビューホストは設計どおり含めない。
// ブラウザ側と違い、列挙・取得の失敗は全体を失敗させる
// （欠けたままのzipをReleaseへ出さない）。
//
// 形式（全フェーズ共通契約）:
// - cache-manifest.json: {format:1, version, gitSha, generatedAt,
//   totalBytes, entryCount, initialFiles, entries}
//   entries は OPFS index.json と同形で、キーは「区分/キー」
//   （app=同一オリジン相対パス、toolchain=絶対URL、
//   pyside6=wheelの同一オリジン相対パス）。
//   totalBytes は本文SHA-256で重複排除した展開後総容量
//   （wheelは app と pyside6 の両エントリから参照されるが1回だけ数える）。
// - cache.zip: cache-manifest.json ＋ files/app/<相対パス> ＋
//   files/toolchain/<sha256> ＋ files/pyside6/<sha256>
// - 決定的: zipエントリはパス順、タイムスタンプ固定、
//   generatedAt は SOURCE_DATE_EPOCH / gitコミット時刻から取る
//   （--generated-at で上書き可）。既圧縮形式はstore、他はdeflate。
//
// 使い方:
//   node scripts/build-cache-zip.mjs [--dist dist] [--out cache-release]
//     [--cache-dir .cache/cache-zip] [--app-only] [--no-cache]
//     [--concurrency 8] [--generated-at <ISO>] [--git-sha <sha>]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { deflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  arduinoManifestAssetPaths,
  dedupeOfflineTargets,
  isSha256Hex,
  OFFLINE_MANIFEST_FILE,
  parseJsdelivrListing,
  parseOfflineManifest,
  resolvePyodideLockPackages
} from '../src/core/offline-cache-core.js'
import {
  INITIAL_FILES,
  INITIAL_FILES_VERSION
} from '../src/core/initial-files-core.js'
import { ARDUINO_EXAMPLE_CATALOG } from '../src/arduino/arduino-examples-core.js'
import { MIME_TABLE } from '../src/core/mime.ts'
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
} from '../src/core/toolchain.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// --- 純ロジック（tests/avfs/cache-zip.test.js で検証） ---

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** zip用CRC-32。 */
export function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

// 既圧縮形式（deflateしても縮まない・CPUだけ使う）。設計§6の
// wasm/gz/whl/zip/deb に、画像・フォント・圧縮アーカイブを足す。
const STORE_EXTENSIONS = new Set([
  'wasm', 'gz', 'whl', 'zip', 'deb', 'bz2', 'xz', 'zst', '7z', 'rar',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico',
  'woff', 'woff2', 'mp3', 'mp4', 'webm', 'ogg', 'pdf'
])

/** パス／URLの拡張子からstore格納すべきか判定する。 */
export function shouldStore(name) {
  const base = name.split(/[?#]/)[0].split('/').pop() ?? ''
  // 分割配置（*.gz.part00 等）は中身が圧縮済み
  if (/\.part\d+$/.test(base)) return true
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : ''
  return STORE_EXTENSIONS.has(ext)
}

// MIME_TABLE（プレビュー配信の単一定義）に無い拡張子の補完。
// OPFS配信時のContent-Typeに使うため、モジュール/wasm等の
// 実行可否に関わるものはMIME_TABLE側を優先する。
const EXTRA_MIME = {
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  whl: 'application/octet-stream',
  deb: 'application/vnd.debian.binary-package',
  xz: 'application/x-xz',
  bz2: 'application/x-bzip2',
  zst: 'application/zstd',
  webmanifest: 'application/manifest+json',
  ino: 'text/plain; charset=utf-8',
  h: 'text/plain; charset=utf-8',
  hpp: 'text/plain; charset=utf-8',
  c: 'text/plain; charset=utf-8',
  cpp: 'text/plain; charset=utf-8',
  pyi: 'text/plain; charset=utf-8',
  py: 'text/plain; charset=utf-8',
  xn: 'text/plain; charset=utf-8'
}

/**
 * エントリのContent-Typeを決める。既知拡張子はMIME表を優先し
 * （CDNが.jsへtext/plain/octet-streamを返しても実行可能にする）、
 * 不明なものは取得時ヘッダ、それも無ければoctet-stream。
 */
export function contentTypeFor(name, headerValue) {
  const base = name.split(/[?#]/)[0].split('/').pop() ?? ''
  const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : ''
  if (MIME_TABLE[ext]) return MIME_TABLE[ext]
  if (EXTRA_MIME[ext]) return EXTRA_MIME[ext]
  if (headerValue) return headerValue
  return 'application/octet-stream'
}

/** zipエントリの固定タイムスタンプ（DOS形式 1980-01-01 00:00:00）。 */
export const ZIP_DOS_TIME = 0
export const ZIP_DOS_DATE = (1 << 5) | 1

/**
 * cache-manifest.json の中身を組み立てる。
 * @param {object} input
 * @param {string} input.version ビルドバージョン（dist内容ハッシュ先頭12桁）
 * @param {string} input.gitSha
 * @param {string} input.generatedAt ISO文字列
 * @param {Map<string, {sha256: string, bytes: number, contentType: string}>} input.entries
 *   キーは「区分/キー」
 * @param {object} input.initialFiles 初回追加ファイルの世代情報
 */
export function buildCacheManifest({
  version,
  gitSha,
  generatedAt,
  entries,
  initialFiles
}) {
  const sorted = {}
  const uniqueBodies = new Map()
  for (const key of [...entries.keys()].sort()) {
    const entry = entries.get(key)
    sorted[key] = {
      sha256: entry.sha256,
      bytes: entry.bytes,
      contentType: entry.contentType,
      source: 'zip',
      savedAt: generatedAt,
      version
    }
    uniqueBodies.set(entry.sha256, entry.bytes)
  }
  let totalBytes = 0
  for (const bytes of uniqueBodies.values()) totalBytes += bytes
  return {
    format: 1,
    version,
    gitSha,
    generatedAt,
    totalBytes,
    entryCount: Object.keys(sorted).length,
    initialFiles,
    entries: sorted
  }
}

// --- 引数・環境 ---

function parseArgs(argv) {
  const options = {
    dist: 'dist',
    out: 'cache-release',
    cacheDir: '.cache/cache-zip',
    appOnly: false,
    noCache: false,
    concurrency: 8,
    generatedAt: null,
    gitSha: null
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} に値が必要です`)
      return argv[++i]
    }
    switch (arg) {
      case '--dist': options.dist = next(); break
      case '--out': options.out = next(); break
      case '--cache-dir': options.cacheDir = next(); break
      case '--app-only': options.appOnly = true; break
      case '--no-cache': options.noCache = true; break
      case '--concurrency': options.concurrency = Number(next()); break
      case '--generated-at': options.generatedAt = next(); break
      case '--git-sha': options.gitSha = next(); break
      case '--help':
        console.log('usage: node scripts/build-cache-zip.mjs [--dist dist] ' +
          '[--out cache-release] [--cache-dir .cache/cache-zip] ' +
          '[--app-only] [--no-cache] [--concurrency 8] ' +
          '[--generated-at <ISO>] [--git-sha <sha>]')
        process.exit(0)
        break
      default:
        throw new Error(`不明な引数: ${arg}`)
    }
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error('--concurrency は1以上の整数で指定してください')
  }
  return options
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function resolveGeneratedAt(options) {
  if (options.generatedAt) {
    const date = new Date(options.generatedAt)
    if (Number.isNaN(date.getTime())) {
      throw new Error(`--generated-at が不正です: ${options.generatedAt}`)
    }
    return date.toISOString()
  }
  const epoch = process.env.SOURCE_DATE_EPOCH
  if (epoch) {
    const seconds = Number(epoch)
    if (!Number.isFinite(seconds)) {
      throw new Error(`SOURCE_DATE_EPOCH が不正です: ${epoch}`)
    }
    return new Date(seconds * 1000).toISOString()
  }
  // 決定的生成のため既定はHEADコミット時刻（生成時刻ではない）
  const commitTime = git(['log', '-1', '--format=%cI'])
  if (commitTime) return new Date(commitTime).toISOString()
  return new Date().toISOString()
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// --- 同一オリジン資産（dist） ---

/**
 * dist/offline-manifest.json を読み、全ファイルの実体
 * （bytes・SHA-256）を検証する。sha256欠落の旧manifestでは
 * 実体から計算する（警告付き）。
 * @returns {{version: string, files: Map<string, {path: string,
 *   bytes: number, sha256: string, bodyPath: string}>}}
 */
function readAppAssets(distDir) {
  const manifestPath = path.join(distDir, OFFLINE_MANIFEST_FILE)
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `${manifestPath} がありません。先に npm run build を実行してください`)
  }
  const manifest = parseOfflineManifest(
    JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
  if (manifest == null) throw new Error('offline-manifest.json が不正です')
  const files = new Map()
  let missingSha = 0
  for (const file of manifest.files) {
    const bodyPath = path.join(distDir, file.path)
    if (!fs.existsSync(bodyPath)) {
      throw new Error(`distに実体がありません: ${file.path}`)
    }
    const body = fs.readFileSync(bodyPath)
    if (body.length !== file.bytes) {
      throw new Error(
        `サイズ不一致: ${file.path} manifest=${file.bytes} 実体=${body.length}`)
    }
    const sha256 = sha256Hex(body)
    if (file.sha256 == null) missingSha++
    else if (file.sha256 !== sha256) {
      throw new Error(`SHA-256不一致: ${file.path}`)
    }
    files.set(file.path, {
      path: file.path, bytes: body.length, sha256, bodyPath
    })
  }
  if (missingSha > 0) {
    console.warn(
      `警告: offline-manifest.json の ${missingSha} 件にsha256が無いため実体から計算しました（旧ビルド）`)
  }
  // 既知pinとの照合（distが古い／資産が差し替わったままの生成を防ぐ）
  const pins = new Map()
  for (const asset of JAVA_ASSETS) {
    pins.set(JAVA_ASSET_DIR + asset.name, asset)
  }
  for (const asset of TKINTER_ASSETS) {
    pins.set(TKINTER_ASSET_DIR + asset.name, asset)
  }
  pins.set(TYPESHD_ZIP_PATH, { sha256: TYPESHD_ZIP_SHA256 })
  pins.set(`${PYSIDE6_ASSET_DIR}manifest.json`, {
    sha256: PYSIDE6_MANIFEST_SHA256
  })
  for (const file of INITIAL_FILES) {
    pins.set(file.assetPath, file)
  }
  for (const [pinPath, pin] of pins) {
    const file = files.get(pinPath)
    if (file == null) throw new Error(`pin資産がdistにありません: ${pinPath}`)
    if (file.sha256 !== pin.sha256) {
      throw new Error(`pin SHA-256不一致: ${pinPath}`)
    }
    if (pin.bytes != null && file.bytes !== pin.bytes) {
      throw new Error(`pinサイズ不一致: ${pinPath}`)
    }
  }
  return { version: manifest.version, files }
}

/** PySide6 wheel（専用キャッシュ分）をdistのmanifestから解決する。 */
function resolvePySide6Wheel(distDir, appFiles) {
  const manifestPath = path.join(distDir, PYSIDE6_ASSET_DIR, 'manifest.json')
  const json = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const wheel = json?.wheel
  if (
    wheel == null ||
    typeof wheel.file !== 'string' ||
    wheel.file.includes('/') ||
    !isSha256Hex(wheel.sha256)
  ) {
    throw new Error('PySide6 manifest.json のwheel情報が不正です')
  }
  const wheelPath = PYSIDE6_ASSET_DIR + wheel.file
  const file = appFiles.get(wheelPath)
  if (file == null) {
    throw new Error(`PySide6 wheelがdistにありません: ${wheelPath}`)
  }
  if (file.sha256 !== wheel.sha256) {
    throw new Error(`PySide6 wheel SHA-256不一致: ${wheelPath}`)
  }
  if (typeof wheel.bytes === 'number' && file.bytes !== wheel.bytes) {
    throw new Error(`PySide6 wheelサイズ不一致: ${wheelPath}`)
  }
  return file
}

// --- CDNツールチェーン資産 ---

async function fetchWithRetry(url, { json = false } = {}) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'code-static-cache-zip' },
        signal: AbortSignal.timeout(300_000)
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${response.status}: ${url}`)
      }
      return json ? await response.json() : response
    } catch (error) {
      lastError = error
      if (attempt < 2) {
        await new Promise((resolve) =>
          setTimeout(resolve, 1000 * 2 ** attempt))
      }
    }
  }
  throw lastError
}

/**
 * 一括ダウンロード対象（CDN分）を列挙する。
 * offline-cache.ts collectAll のCDN分と同じ構成。
 */
async function collectToolchainTargets() {
  const [lock, listing, arduinoManifest] = await Promise.all([
    fetchWithRetry(PYODIDE_LOCK_URL, { json: true }),
    fetchWithRetry(PDFJS_LISTING_URL, { json: true }),
    fetchWithRetry(new URL('assets/manifest.json', ARDUINO_CDN_BASE).href, {
      json: true
    })
  ])
  const { packages, missing } = resolvePyodideLockPackages(lock, [
    ...PYODIDE_OFFLINE_PACKAGES
  ])
  if (missing.length > 0) {
    throw new Error(`Pyodide lockに無いパッケージ: ${missing.join(', ')}`)
  }
  const pdfEntries = parseJsdelivrListing(listing, [
    '/cmaps/',
    '/standard_fonts/',
    '/wasm/'
  ])
  if (pdfEntries.length === 0) {
    throw new Error('pdf.js資産一覧が空です')
  }
  if (
    arduinoManifest == null ||
    typeof arduinoManifest !== 'object' ||
    Array.isArray(arduinoManifest)
  ) {
    throw new Error('Arduino manifestが不正です')
  }
  const targets = dedupeOfflineTargets([
    ...OFFLINE_FIXED_TARGETS,
    ...packages.map((pkg) => ({
      url: PYODIDE_CDN_BASE + pkg.fileName,
      category: 'python',
      label: pkg.fileName,
      sha256: pkg.sha256
    })),
    ...pdfEntries.map((entry) => ({
      url: PDFJS_CDN_BASE + entry.path,
      category: 'pdf',
      label: entry.path,
      bytes: entry.size
    })),
    ...arduinoManifestAssetPaths(arduinoManifest).map((assetPath) => ({
      url: new URL(assetPath, ARDUINO_CDN_BASE).href,
      category: 'arduino',
      label: assetPath
    })),
    ...ARDUINO_EXAMPLE_CATALOG.map((example) => ({
      url: example.url,
      category: 'arduinoExamples',
      label: example.name
    }))
  ])
  return targets
}

/** 取得済み本文キャッシュ（URL→メタ、本文はobjects/<sha256>）。 */
class DownloadCache {
  constructor(dir, enabled) {
    this.dir = dir
    this.enabled = enabled
    this.objectsDir = path.join(dir, 'objects')
    this.indexPath = path.join(dir, 'index.json')
    this.index = {}
    if (enabled && fs.existsSync(this.indexPath)) {
      try {
        this.index = JSON.parse(fs.readFileSync(this.indexPath, 'utf8'))
      } catch {
        this.index = {}
      }
    }
  }

  /** キャッシュ済みなら検証してメタを返す。無ければnull。 */
  lookup(url) {
    if (!this.enabled) return null
    const meta = this.index[url]
    if (meta == null || !isSha256Hex(meta.sha256)) return null
    const bodyPath = path.join(this.objectsDir, meta.sha256)
    if (!fs.existsSync(bodyPath)) return null
    const body = fs.readFileSync(bodyPath)
    if (body.length !== meta.bytes || sha256Hex(body) !== meta.sha256) {
      return null
    }
    return { ...meta, bodyPath }
  }

  store(url, meta) {
    this.index[url] = {
      sha256: meta.sha256,
      bytes: meta.bytes,
      contentType: meta.contentType
    }
  }

  save() {
    fs.mkdirSync(this.objectsDir, { recursive: true })
    const sorted = {}
    for (const url of Object.keys(this.index).sort()) {
      sorted[url] = this.index[url]
    }
    fs.writeFileSync(this.indexPath, JSON.stringify(sorted, null, 2) + '\n')
  }
}

async function downloadTarget(target, cache) {
  const cached = cache.lookup(target.url)
  if (cached != null) {
    if (target.sha256 != null && cached.sha256 !== target.sha256) {
      throw new Error(`キャッシュSHA-256がpinと不一致: ${target.url}`)
    }
    if (target.bytes != null && cached.bytes !== target.bytes) {
      throw new Error(`キャッシュサイズが既知値と不一致: ${target.url}`)
    }
    return cached
  }
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    const tmpPath = path.join(
      cache.objectsDir, `.tmp-${process.pid}-${attempt}-${Math.random()}`)
    try {
      const response = await fetchWithRetry(target.url)
      const headerType = response.headers.get('content-type')
      const hash = createHash('sha256')
      let bytes = 0
      const tap = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk)
          bytes += chunk.length
          callback(null, chunk)
        }
      })
      fs.mkdirSync(cache.objectsDir, { recursive: true })
      await pipeline(
        Readable.fromWeb(response.body),
        tap,
        fs.createWriteStream(tmpPath)
      )
      const sha256 = hash.digest('hex')
      if (target.bytes != null && bytes !== target.bytes) {
        throw new Error(
          `サイズ不一致: ${target.url} 期待=${target.bytes} 実測=${bytes}`)
      }
      if (target.sha256 != null && sha256 !== target.sha256) {
        throw new Error(`SHA-256不一致: ${target.url}`)
      }
      const bodyPath = path.join(cache.objectsDir, sha256)
      if (fs.existsSync(bodyPath)) fs.rmSync(tmpPath)
      else fs.renameSync(tmpPath, bodyPath)
      const meta = {
        sha256,
        bytes,
        contentType: contentTypeFor(target.url, headerType),
        bodyPath
      }
      cache.store(target.url, meta)
      return meta
    } catch (error) {
      lastError = error
      fs.rmSync(tmpPath, { force: true })
      if (attempt < 2) {
        await new Promise((resolve) =>
          setTimeout(resolve, 1000 * 2 ** attempt))
      }
    }
  }
  throw lastError
}

async function downloadAll(targets, cache, concurrency) {
  const results = new Map()
  let index = 0
  let done = 0
  const runners = Array.from(
    { length: Math.min(concurrency, targets.length) },
    async () => {
      while (index < targets.length) {
        const target = targets[index++]
        results.set(target.url, await downloadTarget(target, cache))
        done++
        if (done % 100 === 0 || done === targets.length) {
          console.log(`toolchain: ${done}/${targets.length}`)
        }
      }
    }
  )
  await Promise.all(runners)
  cache.save()
  return results
}

// --- zip書き出し（決定的・Zip64なし） ---

/**
 * zipを書き出す。エントリは呼び出し側でパス順に並べること。
 * @param {string} outPath
 * @param {{name: string, body?: Buffer, bodyPath?: string,
 *   store: boolean}[]} entries 本文はbodyPath指定時に1件ずつ読む
 * @returns {{bytes: number, sha256: string}}
 */
export function writeDeterministicZip(outPath, entries) {
  if (entries.length >= 0xffff) {
    throw new Error(`zipエントリ数がZip64なし上限を超えます: ${entries.length}`)
  }
  const fd = fs.openSync(outPath, 'w')
  const zipHash = createHash('sha256')
  let offset = 0
  const write = (buffer) => {
    fs.writeSync(fd, buffer)
    zipHash.update(buffer)
    offset += buffer.length
  }
  const central = []
  try {
    for (const entry of entries) {
      const body = entry.body ?? fs.readFileSync(entry.bodyPath)
      const nameBytes = Buffer.from(entry.name, 'utf8')
      const crc = crc32(body)
      let method = 0
      let data = body
      if (!entry.store && body.length > 0) {
        const deflated = deflateRawSync(body, { level: 9 })
        if (deflated.length < body.length) {
          method = 8
          data = deflated
        }
      }
      if (body.length >= 0xffffffff || data.length >= 0xffffffff) {
        throw new Error(`zipエントリがZip64なし上限を超えます: ${entry.name}`)
      }
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(method === 8 ? 20 : 10, 4)
      local.writeUInt16LE(0x0800, 6) // UTF-8ファイル名
      local.writeUInt16LE(method, 8)
      local.writeUInt16LE(ZIP_DOS_TIME, 10)
      local.writeUInt16LE(ZIP_DOS_DATE, 12)
      local.writeUInt32LE(crc, 14)
      local.writeUInt32LE(data.length, 18)
      local.writeUInt32LE(body.length, 22)
      local.writeUInt16LE(nameBytes.length, 26)
      local.writeUInt16LE(0, 28)
      central.push({
        nameBytes, method, crc,
        compressed: data.length,
        size: body.length,
        localOffset: offset
      })
      write(local)
      write(nameBytes)
      write(data)
    }
    const centralStart = offset
    for (const entry of central) {
      const record = Buffer.alloc(46)
      record.writeUInt32LE(0x02014b50, 0)
      record.writeUInt16LE((3 << 8) | 20, 4) // made by: Unix, version 2.0
      record.writeUInt16LE(entry.method === 8 ? 20 : 10, 6)
      record.writeUInt16LE(0x0800, 8)
      record.writeUInt16LE(entry.method, 10)
      record.writeUInt16LE(ZIP_DOS_TIME, 12)
      record.writeUInt16LE(ZIP_DOS_DATE, 14)
      record.writeUInt32LE(entry.crc, 16)
      record.writeUInt32LE(entry.compressed, 20)
      record.writeUInt32LE(entry.size, 24)
      record.writeUInt16LE(entry.nameBytes.length, 28)
      // extra/comment/disk/internal attrs は0
      record.writeUInt32LE((0o100644 << 16) >>> 0, 38)
      record.writeUInt32LE(entry.localOffset, 42)
      write(record)
      write(entry.nameBytes)
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(central.length, 8)
    end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(offset - centralStart, 12)
    end.writeUInt32LE(centralStart, 16)
    write(end)
  } finally {
    fs.closeSync(fd)
  }
  if (offset >= 0xffffffff) {
    throw new Error('zip全体がZip64なし上限を超えます')
  }
  return { bytes: offset, sha256: zipHash.digest('hex') }
}

// --- 本体 ---

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const distDir = path.resolve(ROOT, options.dist)
  const outDir = path.resolve(ROOT, options.out)
  const cacheDir = path.resolve(ROOT, options.cacheDir)
  const generatedAt = resolveGeneratedAt(options)
  // checkout先HEADを正とする（workflow_dispatchでmainをcheckoutした
  // 場合、GITHUB_SHAは起動元ブランチのSHAでずれるため）
  const gitSha =
    options.gitSha ?? git(['rev-parse', 'HEAD']) ?? process.env.GITHUB_SHA ??
    'unknown'

  const app = readAppAssets(distDir)
  const wheel = resolvePySide6Wheel(distDir, app.files)
  console.log(
    `app: ${app.files.size} files, version=${app.version}`)

  const entries = new Map()
  const zipBodies = new Map() // zip内パス -> {bodyPath|body, storeHint}
  for (const file of app.files.values()) {
    entries.set(`app/${file.path}`, {
      sha256: file.sha256,
      bytes: file.bytes,
      contentType: contentTypeFor(file.path, null)
    })
    zipBodies.set(`files/app/${file.path}`, {
      bodyPath: file.bodyPath,
      storeHint: file.path
    })
  }
  // PySide6 wheelは専用キャッシュ分としても参照される
  // （本文はapp分と同一。OPFSでは内容アドレスで1件に集約される）
  entries.set(`pyside6/${wheel.path}`, {
    sha256: wheel.sha256,
    bytes: wheel.bytes,
    contentType: contentTypeFor(wheel.path, null)
  })
  zipBodies.set(`files/pyside6/${wheel.sha256}`, {
    bodyPath: wheel.bodyPath,
    storeHint: wheel.path
  })

  let toolchainCount = 0
  if (!options.appOnly) {
    const targets = await collectToolchainTargets()
    console.log(`toolchain targets: ${targets.length}`)
    const cache = new DownloadCache(cacheDir, !options.noCache)
    const downloaded = await downloadAll(targets, cache, options.concurrency)
    for (const target of targets) {
      const meta = downloaded.get(target.url)
      entries.set(`toolchain/${target.url}`, {
        sha256: meta.sha256,
        bytes: meta.bytes,
        contentType: meta.contentType
      })
      // 同一本文の複数URLはzip内では1件に集約する
      zipBodies.set(`files/toolchain/${meta.sha256}`, {
        bodyPath: meta.bodyPath,
        storeHint: target.url
      })
    }
    toolchainCount = targets.length
  } else {
    console.log('toolchain: skipped (--app-only)')
  }

  const manifest = buildCacheManifest({
    version: app.version,
    gitSha,
    generatedAt,
    entries,
    initialFiles: {
      // 初回追加ファイルは同一オリジン資産としてapp分に含まれる。
      // 適用側は配置後にこの世代マーカー（localStorage）を書く
      version: INITIAL_FILES_VERSION,
      completedVersionKey: 'code-static.initialFiles.completedVersion',
      files: INITIAL_FILES.map((file) => ({
        assetPath: file.assetPath,
        fileName: file.fileName,
        bytes: file.bytes,
        sha256: file.sha256,
        since: file.since
      }))
    }
  })
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n'

  const zipEntries = [
    {
      name: 'cache-manifest.json',
      body: Buffer.from(manifestJson, 'utf8'),
      store: false
    },
    ...[...zipBodies.entries()].map(([name, body]) => ({
      name,
      bodyPath: body.bodyPath,
      store: shouldStore(body.storeHint)
    }))
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  fs.mkdirSync(outDir, { recursive: true })
  const zipPath = path.join(outDir, 'cache.zip')
  const zip = writeDeterministicZip(zipPath, zipEntries)
  fs.writeFileSync(path.join(outDir, 'cache-manifest.json'), manifestJson)
  fs.writeFileSync(
    path.join(outDir, 'cache.zip.sha256'),
    `${zip.sha256}  cache.zip\n`)

  console.log(`version=${manifest.version}`)
  console.log(`gitSha=${gitSha}`)
  console.log(`generatedAt=${generatedAt}`)
  console.log(
    `entries=${manifest.entryCount} (app=${app.files.size} ` +
    `toolchain=${toolchainCount} pyside6=1)`)
  console.log(`totalBytes=${manifest.totalBytes}`)
  console.log(`zipEntries=${zipEntries.length}`)
  console.log(`cache.zip: ${zip.bytes} bytes sha256=${zip.sha256}`)
  console.log(`output: ${outDir}`)
}

const isMain =
  process.argv[1] != null &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
