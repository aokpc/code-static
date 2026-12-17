// 自前npmインストーラ（独自Node.js実装 第1段階）。
//
// registry.npmjs.org（ACAO:*）から省略メタデータ
// （application/vnd.npm.install-v1+json）を取得し、semver解決→
// tarball取得→dist.integrity（SHA-512）照合→tar展開（deb.tsの
// parseTar流用、gzipはDecompressionStream）→node_modules配置までを
// ホスト側（メインスレッド）で行い、ZenFSのワークスペースへ直接書く。
// node実行時はPoCの収集・同期経路（node_modules込み）に乗る。
//
// 範囲: install（引数あり/なし）、uninstall、list、
// run / test / start（package.json scripts、pre/post含む）、
// exec（node_modules/.bin実行）。scriptsはIDEシェルエンジンで
// 実行し、node_modules/.binをPATH先頭に置く。
// - 依存解決は単純なフラットhoisting＋競合時ネスト
// - installスクリプトは実行せず警告する（ネイティブビルド不可のため）
// - ネイティブアドオン（.node）を含むパッケージは理由を表示する
// - binはnode_modules/.bin/<名前> のJSシムとして配置し、
//   nodeローダ経由で実行する（./node_modules/.bin/<名前>、
//   または名前だけでもシェルから実行可能。tools.ts参照）
import { t } from '../i18n'
import { FileChangeType } from '@codingame/monaco-vscode-files-service-override'
import semver from 'semver'
import { parseTar } from '../deb/deb'
import { decompressCapped, fetchBytesCapped } from '../core/integrity'
import {
  Shell,
  dispatchExternalCommand,
  type ExternalContext,
  type ShellIO
} from '../shell/shell'
import { shellFileSystem } from '../core/vfs'
import { deletePath, notifyChange, writeBytes, zenfsPromises } from '../core/vfs'

const DEFAULT_REGISTRY = 'https://registry.npmjs.org'
const MAX_PACKAGES = 1000
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024
const MAX_FILES = 20000
const FETCH_TIMEOUT_MS = 60_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

interface VersionMeta {
  name: string
  version: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
  bin?: string | Record<string, string>
  dist: { tarball: string; integrity?: string; shasum?: string }
  engines?: Record<string, string>
  os?: string[]
  cpu?: string[]
  hasInstallScript?: boolean
  deprecated?: string
}

interface PackageMeta {
  name: string
  'dist-tags': Record<string, string>
  versions: Record<string, VersionMeta>
}

interface Placed {
  name: string
  version: string
  /** ルート相対パス（例: node_modules/lodash、node_modules/a/node_modules/b） */
  path: string
  meta: VersionMeta
  dev: boolean
  optional: boolean
}

interface Requirement {
  name: string
  range: string
  /** 要求元の配置パス（''はルート） */
  parentPath: string
  dev: boolean
  optional: boolean
  requester: string
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

async function readJson(path: string): Promise<JsonRecord | null> {
  try {
    const data = await zenfsPromises.readFile(path)
    const parsed = JSON.parse(decoder.decode(new Uint8Array(data))) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

/** "lodash@^4.0.0" / "@scope/pkg@1.0.0" / "lodash" を名前と指定子へ分ける。 */
export function parsePackageSpec(spec: string): { name: string; range: string } {
  const at = spec.lastIndexOf('@')
  if (at > 0) {
    return { name: spec.slice(0, at), range: spec.slice(at + 1) || 'latest' }
  }
  return { name: spec, range: 'latest' }
}

function assertSupportedSpec(name: string, range: string): void {
  if (
    /^(git\+|https?:|file:|link:|workspace:|npm:|github:)/.test(range) ||
    range.includes('://')
  ) {
    throw new Error(
      t('npm.unsupportedSpec', { name, range })
    )
  }
}

// セッション内メタデータキャッシュ（uninstall等の再解決で
// 全パッケージ分を再取得しないため。5分で失効）
const metaCache = new Map<
  string,
  { at: number; pending: Promise<PackageMeta> }
>()
const META_CACHE_TTL_MS = 5 * 60_000

class Registry {
  constructor(private base: string) {}

  meta(name: string): Promise<PackageMeta> {
    const key = `${this.base}/${name}`
    const cached = metaCache.get(key)
    if (cached != null && Date.now() - cached.at < META_CACHE_TTL_MS) {
      return cached.pending
    }
    const pending = this.fetchMeta(name)
    metaCache.set(key, { at: Date.now(), pending })
    pending.catch(() => metaCache.delete(key))
    return pending
  }

  private async fetchMeta(name: string): Promise<PackageMeta> {
    const url = `${this.base}/${encodeURIComponent(name)}`
    let response: Response
    try {
      response = await fetch(url, {
        headers: { accept: 'application/vnd.npm.install-v1+json' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
    } catch (e) {
      throw new Error(
        t('npm.metadataFailed', {
          name,
          detail: e instanceof Error ? e.message : String(e)
        })
      )
    }
    if (response.status === 404) {
      throw new Error(t('npm.notInRegistry', { name }))
    }
    if (!response.ok) {
      throw new Error(t('npm.metadataHttp', { name, status: response.status }))
    }
    const data = (await response.json()) as PackageMeta
    if (!isRecord(data) || !isRecord(data.versions)) {
      throw new Error(t('npm.metadataInvalid', { name }))
    }
    data['dist-tags'] ??= {}
    return data
  }
}

/** parentPathから見えるnode_modules配置パス候補（近い順）。 */
function visibleSlots(parentPath: string, name: string): string[] {
  const slots: string[] = []
  let dir = parentPath
  for (;;) {
    slots.push(dir === '' ? `node_modules/${name}` : `${dir}/node_modules/${name}`)
    if (dir === '') break
    const idx = dir.lastIndexOf('/node_modules/')
    dir = idx >= 0 ? dir.slice(0, idx) : ''
  }
  return slots
}

function pickVersion(
  meta: PackageMeta,
  range: string,
  preferred: string | undefined
): string | null {
  const versions = Object.keys(meta.versions)
  if (
    preferred != null &&
    meta.versions[preferred] != null &&
    semver.satisfies(preferred, range, { includePrerelease: true })
  ) {
    return preferred
  }
  const tagged = meta['dist-tags'][range]
  if (tagged != null && meta.versions[tagged] != null) return tagged
  if (semver.valid(range) != null) {
    return meta.versions[range] != null ? range : null
  }
  if (semver.validRange(range) == null) return null
  return semver.maxSatisfying(versions, range)
}

interface ResolveResult {
  placed: Placed[]
  warnings: string[]
}

/**
 * 依存ツリーを解決する。ルート要求を先に配置し、推移的依存は
 * ルートへhoistを試み、競合したら要求元の配下へネストする。
 * lockPreferredはpackage-lock.jsonの既存バージョン（範囲を満たせば優先）。
 */
async function resolveTree(
  registry: Registry,
  rootRequirements: Requirement[],
  lockPreferred: Map<string, string>
): Promise<ResolveResult> {
  const placedByPath = new Map<string, Placed>()
  const warnings: string[] = []
  const queue: Requirement[] = [...rootRequirements]
  for (const req of rootRequirements) {
    void registry.meta(req.name).catch(() => {})
  }
  const peerChecks: { placed: Placed; name: string; range: string }[] = []

  while (queue.length > 0) {
    const req = queue.shift()!
    assertSupportedSpec(req.name, req.range)
    // 既に見える配置で満たせるか
    let satisfied = false
    for (const slot of visibleSlots(req.parentPath, req.name)) {
      const existing = placedByPath.get(slot)
      if (existing != null && semver.satisfies(existing.version, req.range, { includePrerelease: true })) {
        if (!req.dev) existing.dev = false
        satisfied = true
        break
      }
    }
    if (satisfied) continue
    if (placedByPath.size >= MAX_PACKAGES) {
      throw new Error(t('npm.tooManyPackages', { max: MAX_PACKAGES }))
    }

    let meta: PackageMeta
    try {
      meta = await registry.meta(req.name)
    } catch (e) {
      if (req.optional) {
        warnings.push(
          t('npm.optionalSkippedFetch', {
              name: req.name,
              detail: e instanceof Error ? e.message : String(e)
            })
        )
        continue
      }
      throw e
    }
    const version = pickVersion(meta, req.range, lockPreferred.get(req.name))
    if (version == null) {
      const message = t('npm.noMatchingVersion', {
          name: req.name,
          range: req.range,
          requester: req.requester
        })
      if (req.optional) {
        warnings.push(t('npm.optionalSkipped', { message }))
        continue
      }
      throw new Error(message)
    }
    const versionMeta = meta.versions[version]

    // 配置先: ルートhoist優先、競合時は要求元配下
    const rootSlot = `node_modules/${req.name}`
    const nestedSlot =
      req.parentPath === '' ? null : `${req.parentPath}/node_modules/${req.name}`
    let slot: string | null = null
    if (!placedByPath.has(rootSlot)) slot = rootSlot
    else if (nestedSlot != null && !placedByPath.has(nestedSlot)) slot = nestedSlot
    if (slot == null) {
      throw new Error(
        t('npm.placementConflict', {
            name: req.name,
            range: req.range,
            requester: req.requester
          })
      )
    }
    const placed: Placed = {
      name: req.name,
      version,
      path: slot,
      meta: versionMeta,
      dev: req.dev,
      optional: req.optional
    }
    placedByPath.set(slot, placed)

    if (versionMeta.deprecated != null && versionMeta.deprecated !== '') {
      warnings.push(
        t('npm.deprecated', {
          name: req.name,
          version,
          message: versionMeta.deprecated
        })
      )
    }
    if (versionMeta.hasInstallScript === true) {
      warnings.push(
        t('npm.installScriptSkipped', { name: req.name, version })
      )
    }
    const osList = versionMeta.os
    if (osList != null && osList.length > 0 && !osList.includes('linux') && !osList.some((o) => o.startsWith('!'))) {
      warnings.push(
        t('npm.osMismatch', { name: req.name, version, osList: osList.join(', ') })
      )
    }

    const deps = versionMeta.dependencies ?? {}
    const optionalDeps = versionMeta.optionalDependencies ?? {}
    for (const [depName, depRange] of Object.entries(deps)) {
      void registry.meta(depName).catch(() => {})
      queue.push({
        name: depName,
        range: depRange,
        parentPath: slot,
        dev: req.dev,
        optional: false,
        requester: `${req.name}@${version}`
      })
    }
    for (const [depName, depRange] of Object.entries(optionalDeps)) {
      if (depName in deps) continue
      void registry.meta(depName).catch(() => {})
      queue.push({
        name: depName,
        range: depRange,
        parentPath: slot,
        dev: req.dev,
        optional: true,
        requester: `${req.name}@${version}`
      })
    }
    for (const [peerName, peerRange] of Object.entries(
      versionMeta.peerDependencies ?? {}
    )) {
      if (versionMeta.peerDependenciesMeta?.[peerName]?.optional === true) continue
      peerChecks.push({ placed, name: peerName, range: peerRange })
    }
  }

  for (const check of peerChecks) {
    const visible = visibleSlots(check.placed.path, check.name)
      .map((slot) => placedByPath.get(slot))
      .find((p) => p != null)
    if (visible == null) {
      warnings.push(
        t('npm.peerMissing', {
          name: check.placed.name,
          version: check.placed.version,
          peer: check.name,
          range: check.range
        })
      )
    } else if (!semver.satisfies(visible.version, check.range, { includePrerelease: true })) {
      warnings.push(
        t('npm.peerMismatch', {
          name: check.placed.name,
          version: check.placed.version,
          peer: check.name,
          range: check.range,
          visible: visible.version
        })
      )
    }
  }

  return { placed: [...placedByPath.values()], warnings }
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** dist.integrity（sha512）またはdist.shasum（sha1）を照合する。 */
export async function verifyIntegrity(
  data: Uint8Array,
  dist: { integrity?: string; shasum?: string },
  label: string
): Promise<void> {
  if (dist.integrity != null && dist.integrity !== '') {
    for (const entry of dist.integrity.trim().split(/\s+/)) {
      const dash = entry.indexOf('-')
      if (dash <= 0) continue
      const algo = entry.slice(0, dash)
      const expected = entry.slice(dash + 1)
      const subtleAlgo =
        algo === 'sha512'
          ? 'SHA-512'
          : algo === 'sha384'
            ? 'SHA-384'
            : algo === 'sha256'
              ? 'SHA-256'
              : algo === 'sha1'
                ? 'SHA-1'
                : null
      if (subtleAlgo == null) continue
      const digest = new Uint8Array(
        await crypto.subtle.digest(subtleAlgo, data as BufferSource)
      )
      if (base64(digest) !== expected) {
        throw new Error(
          t('npm.integrityMismatch', { label, algo })
        )
      }
      return
    }
    throw new Error(
      t('npm.integrityUnsupported', { label, integrity: dist.integrity })
    )
  }
  if (dist.shasum != null && dist.shasum !== '') {
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-1', data as BufferSource)
    )
    if (hex(digest) !== dist.shasum.toLowerCase()) {
      throw new Error(
        t('npm.shasumMismatch', { label })
      )
    }
    return
  }
  throw new Error(t('npm.noIntegrity', { label }))
}

interface ExtractedPackage {
  files: { rel: string; data: Uint8Array }[]
  nativeFiles: string[]
  skippedLinks: number
}

const TARBALL_CACHE = 'browser-ide-npm-tarballs'

async function downloadAndExtract(placed: Placed): Promise<ExtractedPackage> {
  const label = `${placed.name}@${placed.version}`
  const url = placed.meta.dist.tarball
  let tarball: Uint8Array | null = null
  const cache = await caches.open(TARBALL_CACHE).catch(() => null)
  const cached = await cache?.match(url).catch(() => undefined)
  if (cached != null) {
    const bytes = new Uint8Array(await cached.arrayBuffer())
    if (bytes.length <= MAX_TARBALL_BYTES) tarball = bytes
  }
  if (tarball == null) {
    tarball = await fetchBytesCapped(url, MAX_TARBALL_BYTES, `${label} tarball`)
    await verifyIntegrity(tarball, placed.meta.dist, label)
    await cache
      ?.put(url, new Response(tarball as BodyInit))
      .catch(() => {})
  } else {
    await verifyIntegrity(tarball, placed.meta.dist, label)
  }
  const tar = await decompressCapped(
    tarball,
    'gzip',
    MAX_EXTRACTED_BYTES,
    t('npm.extractLabel', { label })
  )
  const entries = parseTar(tar)
  const files: ExtractedPackage['files'] = []
  const nativeFiles: string[] = []
  let skippedLinks = 0
  for (const entry of entries) {
    // npm tarballは package/ 配下に中身が入る
    const rel = entry.path.replace(/^[^/]+\//, '')
    if (rel === '' || rel.endsWith('/')) continue
    if (
      rel.startsWith('/') ||
      rel.split('/').some((part) => part === '..' || part === '')
    ) {
      throw new Error(t('npm.badTarPath', { label, path: entry.path }))
    }
    if (entry.type === '1' || entry.type === '2') {
      skippedLinks++
      continue
    }
    if (entry.type !== '0' && entry.type !== '\0' && entry.type !== '') continue
    if (rel.endsWith('.node')) nativeFiles.push(rel)
    files.push({ rel, data: entry.data })
  }
  return { files, nativeFiles, skippedLinks }
}

/** lockfileの配置パス -> バージョン。 */
function lockPlacedVersions(lock: JsonRecord | null): Map<string, string> {
  const out = new Map<string, string>()
  if (lock == null || !isRecord(lock.packages)) return out
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path !== '' && isRecord(entry) && typeof entry.version === 'string') {
      out.set(path, entry.version)
    }
  }
  return out
}

/**
 * 配置ツリーをnode_modulesへ書き出す。既存lockfileと比べて
 * 変わっていないパッケージは書き直さず、消えた配置だけ削除する
 * （全書き直しはIndexedDBへの数千ファイル書き込みで遅いため）。
 * extractedに無いパッケージは既存配置をそのまま使う。
 */
async function writeTree(
  root: string,
  placed: Placed[],
  extracted: Map<string, ExtractedPackage>,
  ctx: ExternalContext,
  previousLock: JsonRecord | null
): Promise<void> {
  const nodeModules = `${root}/node_modules`
  const previous = lockPlacedVersions(previousLock)
  if (previous.size === 0) {
    await deletePath(nodeModules)
  } else {
    const nextPaths = new Set(placed.map((pkg) => pkg.path))
    const removed = [...previous.keys()]
      .filter((path) => !nextPaths.has(path))
      .sort((a, b) => b.length - a.length)
    for (const path of removed) await deletePath(`${root}/${path}`)
    await deletePath(`${nodeModules}/.bin`)
  }
  const madeDirs = new Set<string>()
  const mkdir = async (dir: string) => {
    if (madeDirs.has(dir)) return
    madeDirs.add(dir)
    await zenfsPromises.mkdir(dir, { recursive: true })
  }
  let totalFiles = 0
  let totalBytes = 0
  for (const pkg of placed) {
    const ext = extracted.get(`${pkg.name}@${pkg.version}`)
    if (ext == null) continue
    if (previous.get(pkg.path) !== pkg.version) {
      await deletePath(`${root}/${pkg.path}`)
    }
    for (const file of ext.files) {
      totalFiles++
      totalBytes += file.data.length
      if (totalFiles > MAX_FILES || totalBytes > MAX_EXTRACTED_BYTES) {
        throw new Error(
          t('npm.extractedTooLarge', {
            maxFiles: MAX_FILES,
            maxMb: MAX_EXTRACTED_BYTES / 1024 / 1024
          })
        )
      }
      const dest = `${root}/${pkg.path}/${file.rel}`
      await mkdir(dest.slice(0, dest.lastIndexOf('/')))
      await zenfsPromises.writeFile(dest, file.data)
    }
    if (ext.nativeFiles.length > 0) {
      ctx.writeErr(
        t('npm.nativeAddon', {
          name: pkg.name,
          version: pkg.version,
          files: ext.nativeFiles.join(', ')
        })
      )
    }
    if (ext.skippedLinks > 0) {
      ctx.writeErr(
        t('npm.linksSkipped', {
          name: pkg.name,
          version: pkg.version,
          count: ext.skippedLinks
        })
      )
    }
  }

  // binシム（node_modules/.bin/<名前>）。実体はnodeローダ経由で実行する
  const binDir = `${nodeModules}/.bin`
  const seenBins = new Set<string>()
  for (const pkg of placed) {
    const bin = pkg.meta.bin
    if (bin == null) continue
    const entries: [string, string][] =
      typeof bin === 'string'
        ? [[pkg.name.replace(/^@[^/]+\//, ''), bin]]
        : Object.entries(bin)
    for (const [binName, binPath] of entries) {
      if (binName.includes('/') || seenBins.has(binName)) continue
      seenBins.add(binName)
      const target = `${pkg.path}/${binPath.replace(/^\.\//, '')}`
      // .binから見た相対パス（node_modules/.bin -> ../<target配下>）
      const rel = `../${target.slice('node_modules/'.length)}`
      const shim = [
        '#!/usr/bin/env node',
        "'use strict'",
        '// browser-ide npm binシム（nodeローダ経由で実体を実行）',
        'try {',
        `  require(${JSON.stringify(rel)})`,
        '} catch (e) {',
        "  if (e != null && e.code === 'ERR_REQUIRE_ESM') {",
        `    import(${JSON.stringify(rel)})`,
        '  } else {',
        '    throw e',
        '  }',
        '}',
        ''
      ].join('\n')
      await mkdir(binDir)
      await zenfsPromises.writeFile(`${binDir}/${binName}`, encoder.encode(shim))
      await zenfsPromises.chmod(`${binDir}/${binName}`, 0o755).catch(() => {})
    }
  }
  notifyChange(nodeModules, FileChangeType.UPDATED)
}

function buildLockfile(
  pkgJson: JsonRecord,
  placed: Placed[]
): JsonRecord {
  const packages: Record<string, JsonRecord> = {}
  packages[''] = {
    name: typeof pkgJson.name === 'string' ? pkgJson.name : 'app',
    version: typeof pkgJson.version === 'string' ? pkgJson.version : '1.0.0',
    dependencies: stringRecord(pkgJson.dependencies),
    devDependencies: stringRecord(pkgJson.devDependencies)
  }
  for (const pkg of [...placed].sort((a, b) => a.path.localeCompare(b.path))) {
    const entry: JsonRecord = {
      version: pkg.version,
      resolved: pkg.meta.dist.tarball
    }
    if (pkg.meta.dist.integrity != null) entry.integrity = pkg.meta.dist.integrity
    if (pkg.dev) entry.dev = true
    if (pkg.optional) entry.optional = true
    if (pkg.meta.hasInstallScript === true) entry.hasInstallScript = true
    const deps = pkg.meta.dependencies ?? {}
    if (Object.keys(deps).length > 0) entry.dependencies = deps
    const optionalDeps = pkg.meta.optionalDependencies ?? {}
    if (Object.keys(optionalDeps).length > 0) {
      entry.optionalDependencies = optionalDeps
    }
    const peerDeps = pkg.meta.peerDependencies ?? {}
    if (Object.keys(peerDeps).length > 0) entry.peerDependencies = peerDeps
    if (pkg.meta.bin != null) entry.bin = pkg.meta.bin
    if (pkg.meta.engines != null) entry.engines = pkg.meta.engines
    packages[pkg.path] = entry
  }
  return {
    name: packages[''].name,
    version: packages[''].version,
    lockfileVersion: 3,
    requires: true,
    packages
  }
}

function lockPreferredVersions(lock: JsonRecord | null): Map<string, string> {
  const out = new Map<string, string>()
  if (lock == null || !isRecord(lock.packages)) return out
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!isRecord(entry) || typeof entry.version !== 'string') continue
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(path)
    if (match != null && !out.has(match[1])) out.set(match[1], entry.version)
  }
  return out
}

interface InstallOptions {
  saveDev: boolean
  saveExact: boolean
  noSave: boolean
  quiet?: boolean
}

async function install(
  ctx: ExternalContext,
  specs: string[],
  options: InstallOptions
): Promise<number> {
  const root = ctx.cwd
  const pkgJsonPath = `${root}/package.json`
  const existing = await readJson(pkgJsonPath)
  const pkgJson: JsonRecord = existing ?? {
    name: root.split('/').filter(Boolean).pop() ?? 'app',
    version: '1.0.0',
    private: true
  }
  const dependencies = stringRecord(pkgJson.dependencies)
  const devDependencies = stringRecord(pkgJson.devDependencies)

  const requested = specs.map(parsePackageSpec)
  for (const { name, range } of requested) {
    assertSupportedSpec(name, range)
    if (options.saveDev) {
      devDependencies[name] = range
      delete dependencies[name]
    } else {
      dependencies[name] = range
      delete devDependencies[name]
    }
  }
  if (Object.keys(dependencies).length + Object.keys(devDependencies).length === 0) {
    ctx.writeErr(t('npm.noDeps'))
    return 1
  }

  const registry = new Registry(
    (ctx.env.npm_config_registry ?? ctx.env.NPM_CONFIG_REGISTRY ?? DEFAULT_REGISTRY).replace(/\/$/, '')
  )
  const lock = await readJson(`${root}/package-lock.json`)
  const rootRequirements: Requirement[] = [
    ...Object.entries(dependencies).map(([name, range]) => ({
      name,
      range,
      parentPath: '',
      dev: false,
      optional: false,
      requester: 'package.json'
    })),
    ...Object.entries(devDependencies).map(([name, range]) => ({
      name,
      range,
      parentPath: '',
      dev: true,
      optional: false,
      requester: 'package.json'
    }))
  ]

  const { placed, warnings } = await resolveTree(
    registry,
    rootRequirements,
    lockPreferredVersions(lock)
  )
  for (const warning of warnings) ctx.writeErr(t('npm.warning', { warning }))

  // 取得・照合・展開をすべて終えてから書き込む（失敗時に既存を壊さない）。
  // lockfileと同バージョンで配置済みのものは取得自体を省略する
  const previous = lockPlacedVersions(lock)
  const extracted = new Map<string, ExtractedPackage>()
  const unique = new Map<string, Placed>()
  for (const pkg of placed) {
    if (previous.get(pkg.path) === pkg.version) {
      const exists = await zenfsPromises
        .stat(`${root}/${pkg.path}/package.json`)
        .catch(() => null)
      if (exists != null) continue
    }
    unique.set(`${pkg.name}@${pkg.version}`, pkg)
  }
  const queue = [...unique.values()]
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (;;) {
      const pkg = queue.shift()
      if (pkg == null) return
      extracted.set(
        `${pkg.name}@${pkg.version}`,
        await downloadAndExtract(pkg)
      )
    }
  })
  await Promise.all(workers)

  await writeTree(root, placed, extracted, ctx, lock)

  if (!options.noSave) {
    // 保存する範囲は解決済みバージョンから ^x.y.z（--save-exact時は固定）
    for (const { name } of requested) {
      const placedRoot = placed.find(
        (p) => p.name === name && p.path === `node_modules/${name}`
      )
      if (placedRoot == null) continue
      const saved = options.saveExact
        ? placedRoot.version
        : `^${placedRoot.version}`
      if (options.saveDev) devDependencies[name] = saved
      else dependencies[name] = saved
    }
    if (Object.keys(dependencies).length > 0) {
      pkgJson.dependencies = Object.fromEntries(
        Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))
      )
    } else {
      delete pkgJson.dependencies
    }
    if (Object.keys(devDependencies).length > 0) {
      pkgJson.devDependencies = Object.fromEntries(
        Object.entries(devDependencies).sort(([a], [b]) => a.localeCompare(b))
      )
    } else {
      delete pkgJson.devDependencies
    }
    await writeBytes(
      pkgJsonPath,
      encoder.encode(`${JSON.stringify(pkgJson, null, 2)}\n`)
    )
    await writeBytes(
      `${root}/package-lock.json`,
      encoder.encode(`${JSON.stringify(buildLockfile(pkgJson, placed), null, 2)}\n`)
    )
  }

  if (options.quiet !== true) {
    ctx.write(
      t('npm.added', { count: placed.length })
    )
  }
  return 0
}

async function uninstall(ctx: ExternalContext, names: string[]): Promise<number> {
  const root = ctx.cwd
  const pkgJson = await readJson(`${root}/package.json`)
  if (pkgJson == null) {
    ctx.writeErr(t('npm.noPackageJson'))
    return 1
  }
  const dependencies = stringRecord(pkgJson.dependencies)
  const devDependencies = stringRecord(pkgJson.devDependencies)
  let removed = 0
  for (const name of names) {
    if (name in dependencies) {
      delete dependencies[name]
      removed++
    }
    if (name in devDependencies) {
      delete devDependencies[name]
      removed++
    }
  }
  if (removed === 0) {
    ctx.writeErr(t('npm.notInPackageJson', { names: names.join(', ') }))
    return 1
  }
  // 残りの依存で再解決して配置し直す（不要になった推移的依存も消える）
  pkgJson.dependencies = dependencies
  pkgJson.devDependencies = devDependencies
  await writeBytes(
    `${root}/package.json`,
    encoder.encode(`${JSON.stringify(pkgJson, null, 2)}\n`)
  )
  if (Object.keys(dependencies).length + Object.keys(devDependencies).length === 0) {
    await deletePath(`${root}/node_modules`)
    await writeBytes(
      `${root}/package-lock.json`,
      encoder.encode(
        `${JSON.stringify(buildLockfile(pkgJson, []), null, 2)}\n`
      )
    )
    ctx.write(t('npm.removed', { count: removed }))
    return 0
  }
  const code = await install(ctx, [], {
    saveDev: false,
    saveExact: false,
    noSave: false,
    quiet: true
  })
  if (code === 0) {
    ctx.write(t('npm.removed', { count: removed }))
  }
  return code
}

async function list(ctx: ExternalContext): Promise<number> {
  const root = ctx.cwd
  const pkgJson = await readJson(`${root}/package.json`)
  const name =
    pkgJson != null && typeof pkgJson.name === 'string' ? pkgJson.name : 'app'
  const version =
    pkgJson != null && typeof pkgJson.version === 'string'
      ? pkgJson.version
      : '1.0.0'
  ctx.write(`${name}@${version} ${root}\n`)
  const lock = await readJson(`${root}/package-lock.json`)
  const entries: { path: string; version: string }[] = []
  if (lock != null && isRecord(lock.packages)) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path === '' || !isRecord(entry) || typeof entry.version !== 'string') {
        continue
      }
      entries.push({ path, version: entry.version })
    }
  }
  if (entries.length === 0) {
    ctx.write('└── (empty)\n')
    return 0
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  entries.forEach((entry, i) => {
    const pkgName = entry.path.replace(/^.*node_modules\//, '')
    const depth = entry.path.split('/node_modules/').length - 1
    const branch = i === entries.length - 1 ? '└──' : '├──'
    ctx.write(`${'  '.repeat(depth)}${branch} ${pkgName}@${entry.version}\n`)
  })
  return 0
}

// --- package.json scripts / bin実行（第2段階） ---

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** scriptsをIDEシェルで1行実行する。入出力は呼び出し元へ直結する。 */
async function runShellLine(
  ctx: ExternalContext,
  line: string,
  env: Record<string, string>
): Promise<number> {
  const shell = new Shell(shellFileSystem, dispatchExternalCommand)
  shell.cwd = ctx.cwd
  shell.env = env
  const io: ShellIO = {
    write: (text) => ctx.write(text),
    writeErr: (text) => ctx.writeErr(text),
    clear: () => {},
    attachProcess: (proc) => ctx.attachProcess(proc),
    readLine: async () => null,
    writeRaw: ctx.writeRaw,
    setRawInput: ctx.setRawInput,
    terminalSize: ctx.terminalSize,
    stdinIsTerminal: ctx.stdinIsTerminal ??
      (ctx.stdin.kind === 'terminal'),
    stdoutIsTerminal: ctx.stdoutIsTerminal,
    stderrIsTerminal: ctx.stderrIsTerminal
  }
  await shell.exec(line, io)
  return shell.lastExit
}

function scriptEnv(
  ctx: ExternalContext,
  pkgJson: JsonRecord,
  lifecycleEvent: string
): Record<string, string> {
  const binDir = `${ctx.cwd}/node_modules/.bin`
  const env: Record<string, string> = {
    ...ctx.env,
    PATH:
      ctx.env.PATH != null && ctx.env.PATH !== ''
        ? `${binDir}:${ctx.env.PATH}`
        : binDir,
    INIT_CWD: ctx.cwd,
    npm_lifecycle_event: lifecycleEvent,
    npm_package_name:
      typeof pkgJson.name === 'string' ? pkgJson.name : '',
    npm_package_version:
      typeof pkgJson.version === 'string' ? pkgJson.version : '',
    npm_config_user_agent: 'npm/10.0.0 browser-ide',
    npm_execpath: 'npm',
    npm_node_execpath: 'node'
  }
  return env
}

async function runScript(
  ctx: ExternalContext,
  name: string,
  extraArgs: string[]
): Promise<number> {
  const pkgJson = await readJson(`${ctx.cwd}/package.json`)
  if (pkgJson == null) {
    ctx.writeErr(t('npm.noPackageJson'))
    return 1
  }
  const scripts = stringRecord(pkgJson.scripts)
  let command = scripts[name]
  if (command == null) {
    if (name === 'start') {
      // npm既定: server.jsがあればnode server.js
      const stat = await zenfsPromises
        .stat(`${ctx.cwd}/server.js`)
        .catch(() => null)
      if (stat != null && stat.isFile()) command = 'node server.js'
    } else if (name === 'test') {
      ctx.writeErr(t('npm.noTestScript'))
      return 1
    }
  }
  if (command == null) {
    ctx.writeErr(t('npm.missingScript', { name }))
    const available = Object.keys(scripts)
    if (available.length > 0) {
      ctx.writeErr(
        t('npm.availableScripts', { names: available.join(', ') })
      )
    }
    return 1
  }
  const runOne = async (
    event: string,
    scriptCommand: string,
    args: string[]
  ): Promise<number> => {
    ctx.write(t('npm.scriptBanner', { event, command: scriptCommand }))
    const line =
      args.length > 0
        ? `${scriptCommand} ${args.map(shellQuote).join(' ')}`
        : scriptCommand
    return runShellLine(ctx, line, scriptEnv(ctx, pkgJson, event))
  }
  const pre = scripts[`pre${name}`]
  if (pre != null) {
    const code = await runOne(`pre${name}`, pre, [])
    if (code !== 0) return code
  }
  const code = await runOne(name, command, extraArgs)
  if (code !== 0) return code
  const post = scripts[`post${name}`]
  if (post != null) {
    return runOne(`post${name}`, post, [])
  }
  return code
}

async function listScripts(ctx: ExternalContext): Promise<number> {
  const pkgJson = await readJson(`${ctx.cwd}/package.json`)
  if (pkgJson == null) {
    ctx.writeErr(t('npm.noPackageJson'))
    return 1
  }
  const scripts = stringRecord(pkgJson.scripts)
  const names = Object.keys(scripts)
  if (names.length === 0) {
    ctx.write(t('npm.noScripts'))
    return 0
  }
  ctx.write(t('npm.scriptsHeader'))
  for (const name of names) {
    ctx.write(`  ${name}\n    ${scripts[name]}\n`)
  }
  return 0
}

/** npm exec <bin> [args]: node_modules/.binのシムを実行する。 */
async function execBin(
  ctx: ExternalContext,
  args: string[]
): Promise<number> {
  const [binName, ...rest] = args
  if (binName == null || binName.startsWith('-')) {
    ctx.writeErr(t('npm.execNeedBin'))
    return 1
  }
  const binPath = `${ctx.cwd}/node_modules/.bin/${binName}`
  const stat = await zenfsPromises.stat(binPath).catch(() => null)
  if (stat == null || !stat.isFile()) {
    ctx.writeErr(t('npm.binNotFound', { name: binName }))
    return 1
  }
  const pkgJson = (await readJson(`${ctx.cwd}/package.json`)) ?? {}
  const line = [
    `node_modules/.bin/${binName}`,
    ...rest.map(shellQuote)
  ].join(' ')
  return runShellLine(ctx, line, scriptEnv(ctx, pkgJson, 'exec'))
}

const npmHelp = (): string => t('npm.help')

export async function npmCommand(ctx: ExternalContext): Promise<number> {
  const [command, ...rest] = ctx.args
  try {
    switch (command) {
      case undefined:
      case '-h':
      case '--help':
      case 'help':
        ctx.write(npmHelp())
        return 0
      case '-v':
      case '--version':
      case 'version':
        ctx.write(t('npm.version'))
        return 0
      case 'install':
      case 'i':
      case 'add': {
        const options: InstallOptions = {
          saveDev: false,
          saveExact: false,
          noSave: false
        }
        const specs: string[] = []
        for (const arg of rest) {
          if (arg === '-D' || arg === '--save-dev') options.saveDev = true
          else if (arg === '-E' || arg === '--save-exact') options.saveExact = true
          else if (arg === '--no-save') options.noSave = true
          else if (arg === '-S' || arg === '--save' || arg === '--ignore-scripts') {
            // 既定動作と同じ
          } else if (arg.startsWith('-')) {
            ctx.writeErr(t('npm.unknownOption', { arg }))
            return 1
          } else specs.push(arg)
        }
        return await install(ctx, specs, options)
      }
      case 'uninstall':
      case 'remove':
      case 'rm':
      case 'un': {
        const names = rest.filter((arg) => !arg.startsWith('-'))
        if (names.length === 0) {
          ctx.writeErr(t('npm.needRemoveName'))
          return 1
        }
        return await uninstall(ctx, names)
      }
      case 'list':
      case 'ls':
        return await list(ctx)
      case 'run':
      case 'run-script': {
        const [scriptName, ...scriptArgs] = rest
        if (scriptName == null) return await listScripts(ctx)
        const dashDash = scriptArgs.indexOf('--')
        const extraArgs =
          dashDash >= 0 ? scriptArgs.slice(dashDash + 1) : scriptArgs
        return await runScript(ctx, scriptName, extraArgs)
      }
      case 'test':
      case 'tst':
      case 't': {
        const dashDash = rest.indexOf('--')
        const extraArgs = dashDash >= 0 ? rest.slice(dashDash + 1) : rest
        return await runScript(ctx, 'test', extraArgs)
      }
      case 'start': {
        const dashDash = rest.indexOf('--')
        const extraArgs = dashDash >= 0 ? rest.slice(dashDash + 1) : rest
        return await runScript(ctx, 'start', extraArgs)
      }
      case 'exec':
      case 'x': {
        const dashDash = rest.indexOf('--')
        const binArgs =
          dashDash >= 0
            ? [...rest.slice(0, dashDash), ...rest.slice(dashDash + 1)]
            : rest
        return await execBin(ctx, binArgs)
      }
      default:
        ctx.writeErr(t('npm.unsupportedCommand', { command }))
        ctx.writeErr(npmHelp())
        return 1
    }
  } catch (e) {
    ctx.writeErr(`npm: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
}
