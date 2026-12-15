// .debパッケージの手動インストール（dpkg / aptコマンド）。
//
// 公式ミラー（deb.debian.org等）はAccess-Control-Allow-Originを返さないため、
// ブラウザから直接取得できない。apt install <名前> はまず自動取得を試み、
// CORS等で失敗したらpackages.debian.orgへのリンクと手動導入案内を出す
// （取得先ミラーは設定 browser-ide.apt.mirrorUrl で差し替え可能。
// apt-proxy-worker/ のCORSプロキシ経由URL
// 既定値はデプロイ済みの https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian）。
// 手動持ち込みの.debはarアーカイブを展開し、ZenFSの永続rootfs
// （/home/user/.local/rootfs）へ重ねてインストールする。ELF実行時に
// rootfsがゲストFSへマウントされ、/usr/bin等がPATHから実行できる
// （tools.ts / elf.worker.ts参照）。maintainer scriptは実行しない。
import { t } from '../i18n'
import { isRecord, parseJsonRecord } from '../core/validate'
import {
  decompressCapped,
  fetchBytesCapped,
  importVerifiedModule,
  readStreamCapped,
  sha256Hex
} from '../core/integrity'
import type { ExternalContext } from '../shell/shell'
import { ROOTFS_DIR } from '../shell/tool-protocol'
import { deletePath, refreshRootfsLinks, writeBytes, zenfsPromises } from '../core/vfs'
import { FZSTD_URL, XZ_DECOMPRESS_URL } from '../core/toolchain'

const REGISTRY_PATH = `${ROOTFS_DIR}/.browser-ide/packages.json`
const MAX_DEB_BYTES = 256 * 1024 * 1024
const MAX_FILES = 20000
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024
/** 展開後tarの上限（zip bomb対策。ストリーム累計で打ち切る） */
const MAX_DATA_TAR_BYTES = MAX_TOTAL_BYTES
const MAX_CONTROL_TAR_BYTES = 32 * 1024 * 1024
const MAX_INDEX_GZ_BYTES = 64 * 1024 * 1024
const MAX_INDEX_BYTES = 256 * 1024 * 1024

/**
 * 同梱glibc資産で満たされるため依存不足として警告しないパッケージ。
 * libc6は含めない: 同梱資産はlibc/libm/ld-linuxのみで、libresolv等の
 * 補助ライブラリはlibc6パッケージから入れる必要がある（ghostscriptの
 * 依存連鎖でlibresolv.so.2不足になった実測あり）。libc.so.6自体は
 * elf.workerのstageRootfsが同梱版優先で上書きを防ぐ
 */
const BUNDLED_PACKAGES = new Set(['libstdc++6', 'libgcc-s1'])

export interface DebControl {
  package: string
  version: string
  architecture: string
  depends: string[]
  description?: string
}

interface InstalledPackage {
  version: string
  architecture: string
  depends: string[]
  files: string[]
  links: Record<string, string>
  installedAt: number
}

type Registry = Record<string, InstalledPackage>

/** rootfs変更通知（tools.tsの同期キャッシュ無効化用） */
const changeListeners = new Set<() => void>()
export function onRootfsChanged(listener: () => void): void {
  changeListeners.add(listener)
}
function notifyRootfsChanged(): void {
  for (const listener of changeListeners) listener()
}

// --- ar / tar / 圧縮展開 ---

function parseAr(data: Uint8Array): Map<string, Uint8Array> {
  const magic = new TextDecoder().decode(data.slice(0, 8))
  if (magic !== '!<arch>\n') throw new Error(t('deb.notDeb'))
  const out = new Map<string, Uint8Array>()
  let offset = 8
  while (offset + 60 <= data.length) {
    const header = new TextDecoder().decode(data.slice(offset, offset + 60))
    const name = header.slice(0, 16).trim().replace(/\/$/, '')
    const size = parseInt(header.slice(48, 58).trim(), 10)
    if (Number.isNaN(size)) break
    out.set(name, data.slice(offset + 60, offset + 60 + size))
    offset += 60 + size + (size % 2)
  }
  return out
}

export interface TarEntry {
  path: string
  type: string
  data: Uint8Array
  linkname?: string
  /** tarヘッダのmode（0o7777。読めなければundefined） */
  mode?: number
}

export function parseTar(data: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = []
  const decoder = new TextDecoder()
  let offset = 0
  let longName: string | null = null
  let longLink: string | null = null
  let paxPath: string | null = null
  let paxLink: string | null = null
  const readString = (start: number, length: number): string => {
    const slice = data.slice(start, start + length)
    const nul = slice.indexOf(0)
    return decoder.decode(nul === -1 ? slice : slice.slice(0, nul))
  }
  while (offset + 512 <= data.length) {
    const header = data.slice(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    let name = readString(offset, 100)
    const prefix = readString(offset + 345, 155)
    if (prefix !== '') name = `${prefix}/${name}`
    const sizeText = readString(offset + 124, 12).trim()
    let size = parseInt(sizeText, 8)
    if (Number.isNaN(size)) {
      // base-256（大きいファイル）
      size = 0
      for (let i = 0; i < 12; i++) {
        size = size * 256 + (data[offset + 124 + i] & (i === 0 ? 0x7f : 0xff))
      }
    }
    const type = String.fromCharCode(data[offset + 156] || 48)
    const linkname = readString(offset + 157, 100)
    const modeText = readString(offset + 100, 8).trim()
    const modeValue = parseInt(modeText, 8)
    const mode = Number.isNaN(modeValue) ? undefined : modeValue & 0o7777
    if (size < 0 || offset + 512 + size > data.length) {
      throw new Error(t('deb.badTarSize'))
    }
    const body = data.slice(offset + 512, offset + 512 + size)
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'L') {
      longName = decoder.decode(body).replace(/\0.*$/s, '')
      continue
    }
    if (type === 'K') {
      longLink = decoder.decode(body).replace(/\0.*$/s, '')
      continue
    }
    if (type === 'x' || type === 'g') {
      // pax拡張ヘッダ: "長さ キー=値\n" の繰り返し
      const text = decoder.decode(body)
      let pos = 0
      while (pos < text.length) {
        const space = text.indexOf(' ', pos)
        if (space === -1) break
        const length = parseInt(text.slice(pos, space), 10)
        if (Number.isNaN(length) || length <= 0) break
        const record = text.slice(space + 1, pos + length - 1)
        const eq = record.indexOf('=')
        if (eq > 0) {
          const key = record.slice(0, eq)
          const value = record.slice(eq + 1)
          if (key === 'path') paxPath = value
          if (key === 'linkpath') paxLink = value
        }
        pos += length
      }
      continue
    }
    if (entries.length >= MAX_FILES + 1000) {
      throw new Error(t('deb.tooManyTarEntries'))
    }
    entries.push({
      path: paxPath ?? longName ?? name,
      type,
      data: body,
      linkname: paxLink ?? longLink ?? (linkname !== '' ? linkname : undefined),
      mode
    })
    longName = null
    longLink = null
    paxPath = null
    paxLink = null
  }
  return entries
}

async function gunzip(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  return decompressCapped(data, 'gzip', maxBytes, t('deb.gzipLabel'))
}

/** xz展開（xz-decompress、wasm同梱・遅延ロード。SHA-256照合済みバイト列をimport） */
async function unxz(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const mod = await importVerifiedModule<{
    XzReadableStream?: new (stream: ReadableStream) => ReadableStream<Uint8Array>
    default?: {
      XzReadableStream: new (stream: ReadableStream) => ReadableStream<Uint8Array>
    }
  }>(
    XZ_DECOMPRESS_URL,
    'bfdc62ba4cc8fb39ee69371d8ac2a8af79a5f1f73dc40f199a81dc57d0948203',
    { blob: true, label: 'xz-decompress' }
  )
  const XzReadableStream = mod.XzReadableStream ?? mod.default?.XzReadableStream
  if (XzReadableStream == null) throw new Error(t('deb.xzLoadFailed'))
  const stream = new XzReadableStream(new Blob([data as BlobPart]).stream())
  return readStreamCapped(stream, maxBytes, t('deb.xzLabel'))
}

/** zstd展開（fzstd、pure JS・遅延ロード。ストリーム累計で上限打ち切り） */
async function unzstd(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const mod = await importVerifiedModule<{
    Decompress: new (
      ondata: (chunk: Uint8Array, final: boolean) => void
    ) => { push: (chunk: Uint8Array, final?: boolean) => void }
  }>(
    FZSTD_URL,
    '1a901fc5a58c349bbdb4f2aa1e688637ef56891ec58243a9f0cd863166b0d2a4',
    { blob: true, label: 'fzstd' }
  )
  const chunks: Uint8Array[] = []
  let total = 0
  const decompressor = new mod.Decompress((chunk) => {
    total += chunk.length
    if (total > maxBytes) {
      throw new Error(t('deb.zstdTooLarge', { maxBytes }))
    }
    chunks.push(new Uint8Array(chunk))
  })
  const CHUNK = 64 * 1024
  for (let offset = 0; offset < data.length; offset += CHUNK) {
    decompressor.push(
      data.subarray(offset, offset + CHUNK),
      offset + CHUNK >= data.length
    )
  }
  if (data.length === 0) decompressor.push(new Uint8Array(0), true)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

async function decompressTar(
  members: Map<string, Uint8Array>,
  base: string,
  maxBytes: number
): Promise<TarEntry[]> {
  for (const [suffix, fn] of [
    ['.tar.xz', unxz],
    ['.tar.zst', unzstd],
    ['.tar.gz', gunzip],
    [
      '.tar',
      async (d: Uint8Array, max: number) => {
        if (d.length > max) {
          throw new Error(t('deb.tarTooLarge', { max }))
        }
        return d
      }
    ]
  ] as const) {
    const data = members.get(base + suffix)
    if (data != null) return parseTar(await fn(data, maxBytes))
  }
  const found = [...members.keys()].filter((k) => k.startsWith(base + '.tar'))
  throw new Error(
    t('deb.unsupportedCompression', {
      base,
      found: found.join(', ') || t('deb.notFound')
    })
  )
}

// --- control解析 ---

function parseDepends(value: string | undefined): string[] {
  if (value == null || value.trim() === '') return []
  return value
    .split(',')
    .map((part) => part.split('|')[0].trim())
    .map((part) => part.replace(/\s*\(.*?\)\s*/g, '').replace(/:[a-z0-9-]+$/, '').trim())
    .filter((name) => name !== '')
}

function parseControl(text: string): DebControl {
  const fields = new Map<string, string>()
  let current: string | null = null
  for (const line of text.split('\n')) {
    if (/^[ \t]/.test(line) && current != null) {
      fields.set(current, `${fields.get(current)}\n${line.trim()}`)
      continue
    }
    const colon = line.indexOf(':')
    if (colon === -1) continue
    current = line.slice(0, colon).trim()
    fields.set(current, line.slice(colon + 1).trim())
  }
  return {
    package: fields.get('Package') ?? '',
    version: fields.get('Version') ?? '',
    architecture: fields.get('Architecture') ?? '',
    depends: parseDepends(fields.get('Depends')),
    description: fields.get('Description')?.split('\n')[0]
  }
}

// --- レジストリ ---

async function readRegistry(): Promise<Registry> {
  try {
    const text = await zenfsPromises.readFile(REGISTRY_PATH, 'utf8')
    const parsed = parseJsonRecord(String(text)) ?? {}
    const registry: Registry = {}
    for (const [name, entry] of Object.entries(parsed)) {
      if (isRecord(entry)) registry[name] = entry as unknown as InstalledPackage
    }
    return registry
  } catch {
    return {}
  }
}

async function writeRegistry(registry: Registry): Promise<void> {
  await writeBytes(
    REGISTRY_PATH,
    new TextEncoder().encode(JSON.stringify(registry, null, 2))
  )
}

export async function installedPackages(): Promise<Registry> {
  return readRegistry()
}

// Debianの既定PATH相当。usr/games（sl等のゲーム置き場）も含める
// （含めないと apt install sl しても名前で実行できない）
const ROOTFS_BIN_DIRS = [
  'usr/local/bin',
  'usr/bin',
  'bin',
  'usr/local/sbin',
  'usr/sbin',
  'sbin',
  'usr/games',
  'usr/local/games'
]

/** rootfsのbinディレクトリから実行ファイルを探す（PATH解決用） */
export async function findRootfsCommand(
  name: string
): Promise<string | null> {
  if (name.includes('/')) return null
  for (const dir of ROOTFS_BIN_DIRS) {
    const path = `${ROOTFS_DIR}/${dir}/${name}`
    const stat = await zenfsPromises.stat(path).catch(() => null)
    if (stat?.isFile()) return path
  }
  return null
}

/** rootfsのbinにあるコマンド名の一覧（入力行ハイライトの既知判定用） */
export async function listRootfsCommands(): Promise<string[]> {
  const names = new Set<string>()
  for (const dir of ROOTFS_BIN_DIRS) {
    try {
      const entries = await zenfsPromises.readdir(`${ROOTFS_DIR}/${dir}`, {
        withFileTypes: true
      })
      for (const entry of entries) {
        if (entry.isFile() || entry.isSymbolicLink()) names.add(entry.name)
      }
    } catch {
      // 無いディレクトリは飛ばす
    }
  }
  return [...names]
}

// --- インストール / 削除 ---

function normalizeEntryPath(path: string): string | null {
  const parts: string[] = []
  for (const part of path.replace(/^\.\//, '').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join('/')
}


/**
 * rootfs相対パスとして安全か。.browser-ide（レジストリ置き場）への
 * 書き込みも拒否する（パッケージがレジストリを偽造できないように）。
 */
function isSafeRootfsRel(rel: string): boolean {
  return (
    rel !== '' &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    !rel.includes('\0') &&
    rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..') &&
    rel !== '.browser-ide' &&
    !rel.startsWith('.browser-ide/')
  )
}

/**
 * シンボリックリンク先をrootfs相対へ解決する。絶対パスはゲストルート
 * （=rootfs）基準として解釈し、相対パスはリンクのあるディレクトリ基準。
 * .. でrootfsの外へ出ようとする分はゲストカーネル同様ルートで
 * クランプする（IDE側FSへは決して抜けない）。レジストリ置き場
 * （.browser-ide）を指す場合のみnull。
 */
function resolveLinkTarget(linkRel: string, target: string): string | null {
  if (target === '' || target.includes('\0')) return null
  const baseParts = target.startsWith('/')
    ? []
    : linkRel.split('/').slice(0, -1)
  const parts = [...baseParts]
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      parts.pop() // ルートより上はクランプ
      continue
    }
    parts.push(part)
  }
  const rel = parts.join('/')
  return rel === '' || isSafeRootfsRel(rel) ? rel : null
}

/** fromDir（rootfs相対）からtoRelへの相対パス（ZenFSリンク用）。 */
function relativeLinkTarget(fromDirRel: string, toRel: string): string {
  const from = fromDirRel === '' ? [] : fromDirRel.split('/')
  const to = toRel === '' ? [] : toRel.split('/')
  let common = 0
  while (common < from.length && common < to.length && from[common] === to[common]) {
    common++
  }
  const parts = [
    ...Array.from({ length: from.length - common }, () => '..'),
    ...to.slice(common)
  ]
  return parts.join('/') || '.'
}

/**
 * 既存の祖先シンボリックリンクを辿って実効的なrootfs相対パスを返す
 * （tar slip対策: 先行エントリや既存パッケージが張ったリンク配下へ
 * 書く場合に、rootfs外へ抜けないことを保証する）。解決できない・
 * 外へ出る場合はnull。
 */
async function resolveWithinRootfs(rel: string): Promise<string | null> {
  let current = rel
  for (let hops = 0; hops < 40; hops++) {
    const parts = current.split('/')
    let prefix = ''
    let restarted = false
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix === '' ? parts[i] : `${prefix}/${parts[i]}`
      const lst = await zenfsPromises
        .lstat(`${ROOTFS_DIR}/${prefix}`)
        .catch(() => null)
      if (lst?.isSymbolicLink()) {
        const target = (await zenfsPromises
          .readlink(`${ROOTFS_DIR}/${prefix}`)
          .catch(() => null)) as unknown as string | null
        if (target == null) return null
        // ZenFS上のリンクは相対化して張ってあるが、旧版が張った絶対
        // リンクもあり得る。絶対はrootfs基準として読み替える
        const resolved = resolveLinkTarget(prefix, target)
        if (resolved == null) return null
        const rest = parts.slice(i + 1).join('/')
        current = resolved === '' ? rest : `${resolved}/${rest}`
        if (!isSafeRootfsRel(current)) return null
        restarted = true
        break
      }
    }
    if (!restarted) return current
  }
  return null
}

/** .debのcontrolだけ読む（同時インストール分の依存判定用） */
export async function readDebControl(
  bytes: Uint8Array
): Promise<DebControl | null> {
  try {
    const members = parseAr(bytes)
    const controlEntries = await decompressTar(members, 'control', MAX_CONTROL_TAR_BYTES)
    const controlFile = controlEntries.find(
      (e) => normalizeEntryPath(e.path) === 'control'
    )
    if (controlFile == null) return null
    return parseControl(new TextDecoder().decode(controlFile.data))
  } catch {
    return null
  }
}

/** 依存未インストール警告（リンク案内付き）。失敗時にのみ表示する */
function warnMissingDeps(ctx: ExternalContext, missing: string[]): void {
  if (missing.length === 0) return
  ctx.writeErr(t('deb.missingDeps', { missing: missing.join(', ') }))
  for (const dep of missing) {
    ctx.writeErr(`    ${dep}: https://packages.debian.org/stable/${dep}\n`)
  }
  ctx.writeErr(t('deb.missingDepsHint'))
}

export async function installDebBytes(
  ctx: ExternalContext,
  bytes: Uint8Array,
  sourceName: string,
  alsoInstalling: ReadonlySet<string> = new Set(),
  // apt自動取得では依存も続けて取得するため、途中では警告せず
  // 最終的に失敗した場合にのみ呼び出し側で警告する
  warnMissing = true
): Promise<DebControl> {
  if (bytes.length > MAX_DEB_BYTES) {
    throw new Error(
      t('deb.tooLarge', {
        source: sourceName,
        maxMb: MAX_DEB_BYTES / 1024 / 1024
      })
    )
  }
  const members = parseAr(bytes)
  const controlEntries = await decompressTar(members, 'control', MAX_CONTROL_TAR_BYTES)
  const controlFile = controlEntries.find(
    (e) => normalizeEntryPath(e.path) === 'control'
  )
  if (controlFile == null)
    throw new Error(t('deb.noControl', { source: sourceName }))
  const control = parseControl(new TextDecoder().decode(controlFile.data))
  if (!/^[a-z0-9][a-z0-9+.-]{1,}$/.test(control.package)) {
    throw new Error(
      t('deb.badPackageName', { source: sourceName, name: control.package })
    )
  }
  if (control.architecture !== 'amd64' && control.architecture !== 'all') {
    throw new Error(
      t('deb.badArch', { name: control.package, arch: control.architecture })
    )
  }
  const dataEntries = await decompressTar(members, 'data', MAX_DATA_TAR_BYTES)
  const registry = await readRegistry()
  const files: string[] = []
  const links: Record<string, string> = {}
  let total = 0
  const extracted = new Map<string, Uint8Array>()
  // 書き込み前に全エントリを検証する（途中で拒否して中途半端な
  // インストール状態を残さない。リンク配下書き込みのtar slip対策）
  interface Planned {
    rel: string
    entry: TarEntry
  }
  const planned: Planned[] = []
  for (const entry of dataEntries) {
    const rel = normalizeEntryPath(entry.path)
    if (rel == null || rel === '') {
      if (entry.path.replace(/^\.\//, '') !== '') {
        throw new Error(
          t('deb.badPath', { name: control.package, path: entry.path })
        )
      }
      continue
    }
    if (!isSafeRootfsRel(rel)) {
      throw new Error(
          t('deb.badPath', { name: control.package, path: entry.path })
        )
    }
    if (entry.type === '5') continue // ディレクトリ
    if (entry.type === '2') {
      if (entry.linkname == null || resolveLinkTarget(rel, entry.linkname) == null) {
        throw new Error(
          t('deb.badSymlink', {
            name: control.package,
            rel,
            target: entry.linkname ?? ''
          })
        )
      }
    } else if (entry.type === '1') {
      const targetRel =
        entry.linkname != null ? normalizeEntryPath(entry.linkname) : null
      if (targetRel == null || !isSafeRootfsRel(targetRel)) continue
    } else if (entry.type !== '0' && entry.type !== '\0' && entry.type !== '') {
      continue // デバイスファイル等は無視する
    }
    planned.push({ rel, entry })
  }
  if (planned.length > MAX_FILES) {
    throw new Error(
        t('deb.tooManyFiles', { name: control.package, max: MAX_FILES })
      )
  }
  for (const { rel, entry } of planned) {
    // 祖先リンクを解決した実効パスへ書く（リンク自体は解決しない）
    const effectiveRel = await resolveWithinRootfs(rel)
    if (effectiveRel == null) {
      throw new Error(t('deb.writeUnderLink', { name: control.package, rel }))
    }
    const dest = `${ROOTFS_DIR}/${effectiveRel}`
    if (entry.type === '2' && entry.linkname != null) {
      const targetRel = resolveLinkTarget(rel, entry.linkname)!
      await zenfsPromises.mkdir(dest.slice(0, dest.lastIndexOf('/')), {
        recursive: true
      })
      await deletePath(dest)
      // ZenFS上はrootfs内に収まる相対リンクとして張る（絶対リンクは
      // IDE側FSのルートを指してしまうため）。レジストリにはゲスト用の
      // 元のリンク先を記録する
      const dirRel = effectiveRel.split('/').slice(0, -1).join('/')
      await zenfsPromises.symlink(relativeLinkTarget(dirRel, targetRel), dest)
      links[effectiveRel] = entry.linkname
    } else if (entry.type === '1' && entry.linkname != null) {
      // ハードリンク: 実体をコピーする
      const targetRel = normalizeEntryPath(entry.linkname)
      const data = targetRel != null ? extracted.get(targetRel) : undefined
      if (data == null) continue
      total += data.length
      if (total > MAX_TOTAL_BYTES) {
        throw new Error(t('deb.extractedTooLarge', { name: control.package }))
      }
      await deletePath(dest)
      await writeBytes(dest, data)
      if (entry.mode != null) {
        await zenfsPromises.chmod(dest, entry.mode).catch(() => {})
      }
      extracted.set(rel, data)
      files.push(effectiveRel)
    } else {
      total += entry.data.length
      if (total > MAX_TOTAL_BYTES) {
        throw new Error(t('deb.extractedTooLarge', { name: control.package }))
      }
      await deletePath(dest)
      await writeBytes(dest, entry.data)
      // tarのmodeを反映する（/usr/bin配下の実行ビット等。
      // これが無いとps2pdf等のスクリプトが実行不可判定になる）
      if (entry.mode != null) {
        await zenfsPromises.chmod(dest, entry.mode).catch(() => {})
      }
      extracted.set(rel, entry.data)
      files.push(effectiveRel)
    }
  }
  registry[control.package] = {
    version: control.version,
    architecture: control.architecture,
    depends: control.depends,
    files,
    links,
    installedAt: Date.now()
  }
  await writeRegistry(registry)
  notifyRootfsChanged()
  // /usr 等のシンボリック展開を即時反映する（コマンド終了直後の ls /usr 用）
  await refreshRootfsLinks().catch(() => {})
  ctx.write(
    t('deb.installed', {
      name: control.package,
      version: control.version,
      arch: control.architecture,
      files: files.length,
      links: Object.keys(links).length
    })
  )
  if (control.description != null && control.description !== '') {
    ctx.write(`  ${control.description}\n`)
  }
  const hasScripts = controlEntries.some((e) =>
    /(^|\/)(preinst|postinst|prerm|postrm)$/.test(e.path)
  )
  if (hasScripts) {
    ctx.write(t('deb.maintainerNote'))
  }
  if (warnMissing) {
    warnMissingDeps(
      ctx,
      control.depends.filter(
        (dep) =>
          !(dep in registry) &&
          !BUNDLED_PACKAGES.has(dep) &&
          !alsoInstalling.has(dep)
      )
    )
  }
  return control
}

async function removePackage(
  ctx: ExternalContext,
  name: string
): Promise<number> {
  const registry = await readRegistry()
  const pkg = registry[name]
  if (pkg == null) {
    ctx.writeErr(t('deb.notInstalled', { name }))
    return 1
  }
  const ownedByOthers = new Set<string>()
  for (const [otherName, other] of Object.entries(registry)) {
    if (otherName === name) continue
    for (const file of other.files) ownedByOthers.add(file)
    for (const link of Object.keys(other.links)) ownedByOthers.add(link)
  }
  let removed = 0
  for (const rel of [...pkg.files, ...Object.keys(pkg.links)]) {
    if (ownedByOthers.has(rel)) continue
    // レジストリが改変されていてもrootfs外は消さない
    if (!isSafeRootfsRel(rel)) continue
    await deletePath(`${ROOTFS_DIR}/${rel}`)
    removed++
  }
  delete registry[name]
  await writeRegistry(registry)
  notifyRootfsChanged()
  await refreshRootfsLinks().catch(() => {})
  ctx.write(t('deb.removed', { name, version: pkg.version, removed }))
  return 0
}

async function listPackages(ctx: ExternalContext): Promise<number> {
  const registry = await readRegistry()
  const names = Object.keys(registry).sort()
  if (names.length === 0) {
    ctx.write(t('deb.noneInstalled'))
    return 0
  }
  for (const name of names) {
    const pkg = registry[name]
    ctx.write(`ii  ${name}  ${pkg.version}  ${pkg.architecture}\n`)
  }
  return 0
}

// --- apt自動取得（試行→失敗時リンク案内） ---

/** 取得先ミラー（設定 browser-ide.apt.mirrorUrl から反映される） */
let aptMirrorUrl = 'https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian'
export function setAptMirrorUrl(url: string): void {
  const normalized = url.trim().replace(/\/+$/, '')
  if (normalized === '' || normalized === aptMirrorUrl) return
  // https（localhostのみhttp可）以外は受け付けない。索引SHA256照合は
  // するが、平文・任意スキームの取得先を既定にしない
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return
  }
  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(
    parsed.hostname
  )
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    return
  }
  aptMirrorUrl = normalized
  indexCache = null
}

interface PackageIndexEntry {
  filename: string
  version: string
  depends: string[]
  sha256: string
  size: number
}

/**
 * Releaseファイルから対象ファイルのSHA256を取り出す。
 * 形式: "SHA256:" 節に " <hash> <size> <path>" の行が並ぶ。
 * 署名（InReleaseのPGP）までは検証しないが、索引とReleaseの
 * 不整合・片方だけの差し替えは検出できる。
 */
function releaseSha256For(releaseText: string, path: string): string | null {
  let inSha256 = false
  for (const line of releaseText.split('\n')) {
    if (/^[A-Za-z0-9-]+:/.test(line)) {
      inSha256 = line.startsWith('SHA256:')
      continue
    }
    if (!inSha256) continue
    const match = /^\s+([0-9a-f]{64})\s+\d+\s+(\S+)\s*$/.exec(line)
    if (match && match[2] === path) return match[1]
  }
  return null
}

let indexCache: Map<string, PackageIndexEntry> | null = null

async function fetchPackageIndex(): Promise<Map<string, PackageIndexEntry>> {
  if (indexCache != null) return indexCache
  // 索引の真正性: Release記載のSHA256とPackages.gzを照合してから使う
  const releaseBytes = await fetchBytesCapped(
    `${aptMirrorUrl}/dists/stable/Release`,
    4 * 1024 * 1024,
    t('deb.releaseLabel')
  )
  const expected = releaseSha256For(
    new TextDecoder().decode(releaseBytes),
    'main/binary-amd64/Packages.gz'
  )
  if (expected == null) {
    throw new Error(t('deb.releaseNoHash'))
  }
  const gzBytes = await fetchBytesCapped(
    `${aptMirrorUrl}/dists/stable/main/binary-amd64/Packages.gz`,
    MAX_INDEX_GZ_BYTES,
    t('deb.packagesLabel')
  )
  if ((await sha256Hex(gzBytes)) !== expected) {
    throw new Error(t('deb.packagesHashMismatch'))
  }
  const text = new TextDecoder().decode(await gunzip(gzBytes, MAX_INDEX_BYTES))
  const index = new Map<string, PackageIndexEntry>()
  for (const stanza of text.split('\n\n')) {
    const name = /^Package: (.+)$/m.exec(stanza)?.[1]
    const filename = /^Filename: (.+)$/m.exec(stanza)?.[1]
    const sha256 = /^SHA256: ([0-9a-f]{64})$/m.exec(stanza)?.[1]
    if (name == null || filename == null || sha256 == null) continue
    // Filenameはミラー配下の相対パスだけ（絶対URL・トラバーサル拒否）
    if (
      filename.startsWith('/') ||
      filename.includes('://') ||
      filename.split('/').includes('..')
    ) {
      continue
    }
    index.set(name, {
      filename,
      version: /^Version: (.+)$/m.exec(stanza)?.[1] ?? '',
      depends: parseDepends(/^Depends: (.+)$/m.exec(stanza)?.[1]),
      sha256,
      size: Number(/^Size: (\d+)$/m.exec(stanza)?.[1] ?? 0)
    })
  }
  indexCache = index
  return index
}

function manualInstallGuide(ctx: ExternalContext, name: string): void {
  ctx.writeErr(t('apt.manualGuide', { name }))
}

async function aptInstallRemote(
  ctx: ExternalContext,
  names: string[]
): Promise<number> {
  const registry = await readRegistry()
  const queue = [...names]
  const visited = new Set<string>()
  const installed: DebControl[] = []
  let failed: string | null = null
  while (queue.length > 0) {
    const name = queue.shift()!
    if (visited.has(name) || BUNDLED_PACKAGES.has(name)) {
      continue
    }
    visited.add(name)
    try {
      const index = await fetchPackageIndex()
      const entry = index.get(name)
      if (name in registry) {
        // 導入済みでも依存は辿る。前回途中で失敗した場合に
        // 未導入の依存だけを再開できるようにするため
        if (entry != null) queue.push(...entry.depends)
        continue
      }
      if (entry == null) throw new Error(t('apt.notInIndex', { name }))
      ctx.write(t('apt.fetching', { name, version: entry.version }))
      const bytes = await fetchBytesCapped(
        `${aptMirrorUrl}/${entry.filename}`,
        MAX_DEB_BYTES,
        entry.filename
      )
      // 索引（Release照合済み）記載のSHA256・サイズと照合してから入れる
      if (entry.size > 0 && bytes.length !== entry.size) {
        throw new Error(t('apt.sizeMismatch', { filename: entry.filename }))
      }
      if ((await sha256Hex(bytes)) !== entry.sha256) {
        throw new Error(
          t('apt.hashMismatch', { filename: entry.filename })
        )
      }
      installed.push(
        await installDebBytes(ctx, bytes, entry.filename, new Set(), false)
      )
      queue.push(...entry.depends)
    } catch (e) {
      ctx.writeErr(`${name}: ${e instanceof Error ? e.message : String(e)}\n`)
      failed = name
      break
    }
  }
  if (failed != null) {
    // 依存が未インストールのまま終わる場合にのみ警告する
    const current = await readRegistry()
    const missing = [
      ...new Set(
        installed.flatMap((control) =>
          control.depends.filter(
            (dep) => !(dep in current) && !BUNDLED_PACKAGES.has(dep)
          )
        )
      )
    ]
    warnMissingDeps(ctx, missing)
    manualInstallGuide(ctx, failed)
    // 索引キャッシュ（数万件）はメモリを圧迫するため保持しない
    // （ghostscript導入直後のELF実行でwasm確保に失敗した実測あり）
    indexCache = null
    return 1
  }
  indexCache = null
  return 0
}

// --- コマンド ---

async function installLocalFiles(
  ctx: ExternalContext,
  paths: string[]
): Promise<number> {
  let code = 0
  const loaded: { arg: string; bytes: Uint8Array }[] = []
  for (const arg of paths) {
    const path = arg.startsWith('/') ? arg : `${ctx.cwd}/${arg.replace(/^\.\//, '')}`
    try {
      loaded.push({ arg, bytes: new Uint8Array(await zenfsPromises.readFile(path)) })
    } catch {
      ctx.writeErr(t('dpkg.noSuchFile', { arg }))
      code = 1
    }
  }
  // 同時インストール分は依存不足として警告しない
  const alsoInstalling = new Set<string>()
  for (const { bytes } of loaded) {
    const control = await readDebControl(bytes)
    if (control != null && control.package !== '') {
      alsoInstalling.add(control.package)
    }
  }
  for (const { arg, bytes } of loaded) {
    try {
      await installDebBytes(ctx, bytes, arg, alsoInstalling)
    } catch (e) {
      ctx.writeErr(`dpkg: ${e instanceof Error ? e.message : String(e)}\n`)
      code = 1
    }
  }
  return code
}

export async function dpkgCommand(ctx: ExternalContext): Promise<number> {
  const args = ctx.args
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    ctx.write(t('dpkg.help'))
    return args.length === 0 ? 2 : 0
  }
  if (args[0] === '-i' || args[0] === '--install') {
    if (args.length < 2) {
      ctx.writeErr(t('dpkg.needFile'))
      return 2
    }
    return installLocalFiles(ctx, args.slice(1))
  }
  if (args[0] === '-l' || args[0] === '--list') return listPackages(ctx)
  if (args[0] === '-r' || args[0] === '--remove' || args[0] === '-P') {
    let code = 0
    for (const name of args.slice(1)) {
      code = (await removePackage(ctx, name)) || code
    }
    return code
  }
  if (args[0] === '--print-architecture') {
    ctx.write('amd64\n')
    return 0
  }
  ctx.writeErr(t('dpkg.unsupportedOption', { option: args[0] }))
  return 2
}

export async function aptCommand(ctx: ExternalContext): Promise<number> {
  const args = ctx.args.filter((a) => a !== '-y' && a !== '--yes')
  const sub = args[0]
  if (sub === 'install') {
    const targets = args.slice(1)
    if (targets.length === 0) {
      ctx.writeErr(t('apt.needTarget'))
      return 2
    }
    const local = targets.filter((t) => t.includes('/') || t.endsWith('.deb'))
    const remote = targets.filter((t) => !local.includes(t))
    let code = 0
    if (local.length > 0) code = await installLocalFiles(ctx, local)
    if (remote.length > 0) code = (await aptInstallRemote(ctx, remote)) || code
    return code
  }
  if (sub === 'remove' || sub === 'purge') {
    let code = 0
    for (const name of args.slice(1)) {
      code = (await removePackage(ctx, name)) || code
    }
    return code
  }
  if (sub === 'list') return listPackages(ctx)
  if (sub === 'update') {
    indexCache = null
    try {
      const index = await fetchPackageIndex()
      ctx.write(t('apt.indexFetched', { count: index.size }))
      return 0
    } catch (e) {
      ctx.writeErr(
        `apt update: ${e instanceof Error ? e.message : String(e)}\n` +
          t('apt.updateHint')
      )
      return 1
    }
  }
  ctx.writeErr(t('apt.usage'))
  return 2
}
