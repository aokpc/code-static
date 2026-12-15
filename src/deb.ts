// .debパッケージの手動インストール（dpkg / aptコマンド）。
//
// 公式ミラー（deb.debian.org等）はAccess-Control-Allow-Originを返さないため、
// ブラウザから直接取得できない。apt install <名前> はまず自動取得を試み、
// CORS等で失敗したらpackages.debian.orgへのリンクと手動導入案内を出す
// （取得先ミラーは設定 browser-ide.apt.mirrorUrl で差し替え可能。
// apt-proxy-worker/ のCORSプロキシ経由URL
// 既定値はデプロイ済みの https://apt-proxy.staticode.f5.si/deb.debian.org/debian）。
// 手動持ち込みの.debはarアーカイブを展開し、ZenFSの永続rootfs
// （/home/user/.local/rootfs）へ重ねてインストールする。ELF実行時に
// rootfsがゲストFSへマウントされ、/usr/bin等がPATHから実行できる
// （tools.ts / elf.worker.ts参照）。maintainer scriptは実行しない。
import type { ExternalContext } from './shell'
import { ROOTFS_DIR } from './tool-protocol'
import { deletePath, writeBytes, zenfsPromises } from './vfs'

const REGISTRY_PATH = `${ROOTFS_DIR}/.browser-ide/packages.json`
const MAX_DEB_BYTES = 256 * 1024 * 1024
const MAX_FILES = 20000
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024

/** 同梱glibc資産で満たされるため依存不足として警告しないパッケージ */
const BUNDLED_PACKAGES = new Set(['libc6', 'libstdc++6', 'libgcc-s1'])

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
  if (magic !== '!<arch>\n') throw new Error('.deb形式ではありません（arアーカイブでない）')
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

interface TarEntry {
  path: string
  type: string
  data: Uint8Array
  linkname?: string
}

function parseTar(data: Uint8Array): TarEntry[] {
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
    entries.push({
      path: paxPath ?? longName ?? name,
      type,
      data: body,
      linkname: paxLink ?? longLink ?? (linkname !== '' ? linkname : undefined)
    })
    longName = null
    longLink = null
    paxPath = null
    paxLink = null
  }
  return entries
}

async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** xz展開（xz-decompress、wasm同梱・遅延ロード） */
async function unxz(data: Uint8Array): Promise<Uint8Array> {
  const url = 'https://cdn.jsdelivr.net/npm/xz-decompress@0.2.3/+esm'
  const mod = (await import(/* @vite-ignore */ url)) as {
    XzReadableStream: new (stream: ReadableStream) => ReadableStream
    default?: { XzReadableStream: new (stream: ReadableStream) => ReadableStream }
  }
  const XzReadableStream = mod.XzReadableStream ?? mod.default?.XzReadableStream
  if (XzReadableStream == null) throw new Error('xz展開ライブラリを読み込めません')
  const stream = new XzReadableStream(new Blob([data as BlobPart]).stream())
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** zstd展開（fzstd、pure JS・遅延ロード） */
async function unzstd(data: Uint8Array): Promise<Uint8Array> {
  const url = 'https://cdn.jsdelivr.net/npm/fzstd@0.1.1/esm/index.mjs'
  const mod = (await import(/* @vite-ignore */ url)) as {
    decompress: (data: Uint8Array) => Uint8Array
  }
  return mod.decompress(data)
}

async function decompressTar(
  members: Map<string, Uint8Array>,
  base: string
): Promise<TarEntry[]> {
  for (const [suffix, fn] of [
    ['.tar.xz', unxz],
    ['.tar.zst', unzstd],
    ['.tar.gz', gunzip],
    ['.tar', async (d: Uint8Array) => d]
  ] as const) {
    const data = members.get(base + suffix)
    if (data != null) return parseTar(await fn(data))
  }
  const found = [...members.keys()].filter((k) => k.startsWith(base + '.tar'))
  throw new Error(
    `${base}.tar の圧縮形式に対応していません（${found.join(', ') || '見つかりません'}）。xz / zst / gz のみ対応`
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
    return JSON.parse(text as unknown as string) as Registry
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

const ROOTFS_BIN_DIRS = [
  'usr/local/bin',
  'usr/bin',
  'bin',
  'usr/local/sbin',
  'usr/sbin',
  'sbin'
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

/** .debのcontrolだけ読む（同時インストール分の依存判定用） */
export async function readDebControl(
  bytes: Uint8Array
): Promise<DebControl | null> {
  try {
    const members = parseAr(bytes)
    const controlEntries = await decompressTar(members, 'control')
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
  ctx.writeErr(`  警告: 依存パッケージが未インストールです: ${missing.join(', ')}\n`)
  for (const dep of missing) {
    ctx.writeErr(`    ${dep}: https://packages.debian.org/stable/${dep}\n`)
  }
  ctx.writeErr('    .debを持ち込んで dpkg -i で入れてください（apt install <名前> の自動取得も試せます）\n')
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
    throw new Error(`${sourceName}: .debが大きすぎます（上限${MAX_DEB_BYTES / 1024 / 1024}MB）`)
  }
  const members = parseAr(bytes)
  const controlEntries = await decompressTar(members, 'control')
  const controlFile = controlEntries.find(
    (e) => normalizeEntryPath(e.path) === 'control'
  )
  if (controlFile == null) throw new Error(`${sourceName}: controlが見つかりません`)
  const control = parseControl(new TextDecoder().decode(controlFile.data))
  if (control.package === '') throw new Error(`${sourceName}: Package名がありません`)
  if (control.architecture !== 'amd64' && control.architecture !== 'all') {
    throw new Error(
      `${control.package}: Architecture ${control.architecture} は実行できません（amd64 / all のみ対応）`
    )
  }
  const dataEntries = await decompressTar(members, 'data')
  const registry = await readRegistry()
  const files: string[] = []
  const links: Record<string, string> = {}
  let total = 0
  const extracted = new Map<string, Uint8Array>()
  for (const entry of dataEntries) {
    const rel = normalizeEntryPath(entry.path)
    if (rel == null || rel === '') continue
    if (entry.type === '5') continue // ディレクトリ
    if (files.length + Object.keys(links).length >= MAX_FILES) {
      throw new Error(`${control.package}: ファイル数が上限（${MAX_FILES}）を超えています`)
    }
    const dest = `${ROOTFS_DIR}/${rel}`
    if (entry.type === '2' && entry.linkname != null) {
      // シンボリックリンク
      await zenfsPromises.mkdir(dest.slice(0, dest.lastIndexOf('/')), {
        recursive: true
      })
      await deletePath(dest)
      await zenfsPromises.symlink(entry.linkname, dest)
      links[rel] = entry.linkname
    } else if (entry.type === '1' && entry.linkname != null) {
      // ハードリンク: 実体をコピーする
      const targetRel = normalizeEntryPath(entry.linkname)
      const data = targetRel != null ? extracted.get(targetRel) : undefined
      if (data == null) continue
      await writeBytes(dest, data)
      extracted.set(rel, data)
      files.push(rel)
    } else if (entry.type === '0' || entry.type === '\0' || entry.type === '') {
      total += entry.data.length
      if (total > MAX_TOTAL_BYTES) {
        throw new Error(`${control.package}: 展開サイズが上限を超えています`)
      }
      await deletePath(dest)
      await writeBytes(dest, entry.data)
      extracted.set(rel, entry.data)
      files.push(rel)
    }
    // デバイスファイル等は無視する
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
  ctx.write(
    `${control.package} ${control.version} (${control.architecture}) をインストールしました（ファイル${files.length}件、リンク${Object.keys(links).length}件）\n`
  )
  if (control.description != null && control.description !== '') {
    ctx.write(`  ${control.description}\n`)
  }
  const hasScripts = controlEntries.some((e) =>
    /(^|\/)(preinst|postinst|prerm|postrm)$/.test(e.path)
  )
  if (hasScripts) {
    ctx.write('  注意: maintainer scriptは実行していません\n')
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
    ctx.writeErr(`dpkg: ${name} はインストールされていません\n`)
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
    await deletePath(`${ROOTFS_DIR}/${rel}`)
    removed++
  }
  delete registry[name]
  await writeRegistry(registry)
  notifyRootfsChanged()
  ctx.write(`${name} ${pkg.version} を削除しました（${removed}件）\n`)
  return 0
}

async function listPackages(ctx: ExternalContext): Promise<number> {
  const registry = await readRegistry()
  const names = Object.keys(registry).sort()
  if (names.length === 0) {
    ctx.write('インストール済みパッケージはありません（dpkg -i <file.deb> で導入）\n')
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
let aptMirrorUrl = 'https://apt-proxy.staticode.f5.si/deb.debian.org/debian'
export function setAptMirrorUrl(url: string): void {
  const normalized = url.trim().replace(/\/+$/, '')
  if (normalized !== '' && normalized !== aptMirrorUrl) {
    aptMirrorUrl = normalized
    indexCache = null
  }
}

interface PackageIndexEntry {
  filename: string
  version: string
  depends: string[]
}

let indexCache: Map<string, PackageIndexEntry> | null = null

async function fetchPackageIndex(): Promise<Map<string, PackageIndexEntry>> {
  if (indexCache != null) return indexCache
  const url = `${aptMirrorUrl}/dists/stable/main/binary-amd64/Packages.gz`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Packages索引の取得に失敗: HTTP ${response.status}`)
  const text = new TextDecoder().decode(
    await gunzip(new Uint8Array(await response.arrayBuffer()))
  )
  const index = new Map<string, PackageIndexEntry>()
  for (const stanza of text.split('\n\n')) {
    const name = /^Package: (.+)$/m.exec(stanza)?.[1]
    const filename = /^Filename: (.+)$/m.exec(stanza)?.[1]
    if (name == null || filename == null) continue
    index.set(name, {
      filename,
      version: /^Version: (.+)$/m.exec(stanza)?.[1] ?? '',
      depends: parseDepends(/^Depends: (.+)$/m.exec(stanza)?.[1])
    })
  }
  indexCache = index
  return index
}

function manualInstallGuide(ctx: ExternalContext, name: string): void {
  ctx.writeErr(
    [
      `自動取得できませんでした（取得先に接続できないか、応答が不正です）。`,
      `設定 browser-ide.apt.mirrorUrl の値を確認してください（既定: https://apt-proxy.staticode.f5.si/deb.debian.org/debian。公式ミラーはCORSを許可していないため直接は取得できません）。`,
      `手動でダウンロードして持ち込むこともできます:`,
      `  https://packages.debian.org/stable/${name}`,
      `ダウンロードした.debをワークスペースへ置き、次でインストールできます:`,
      `  dpkg -i <ファイル.deb>   （または apt install ./<ファイル.deb>）`,
      ''
    ].join('\n')
  )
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
    if (visited.has(name) || name in registry || BUNDLED_PACKAGES.has(name)) {
      continue
    }
    visited.add(name)
    try {
      const index = await fetchPackageIndex()
      const entry = index.get(name)
      if (entry == null) throw new Error(`パッケージ ${name} が索引にありません`)
      ctx.write(`${name} ${entry.version} を取得中…\n`)
      const response = await fetch(`${aptMirrorUrl}/${entry.filename}`)
      if (!response.ok) throw new Error(`取得に失敗: HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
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
    return 1
  }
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
      ctx.writeErr(`dpkg: ${arg}: ファイルが存在しません\n`)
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
    ctx.write(
      [
        '使い方:',
        '  dpkg -i <file.deb>...   .debをrootfsへインストール',
        '  dpkg -l                 インストール済み一覧',
        '  dpkg -r <名前>          削除',
        '  apt install <名前>      自動取得を試み、失敗時は手動案内',
        '  apt install ./<file.deb>  ローカル.debをインストール',
        ''
      ].join('\n')
    )
    return args.length === 0 ? 2 : 0
  }
  if (args[0] === '-i' || args[0] === '--install') {
    if (args.length < 2) {
      ctx.writeErr('dpkg: -i には.debファイルを指定してください\n')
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
  ctx.writeErr(`dpkg: 未対応のオプションです: ${args[0]}（dpkg --help を参照）\n`)
  return 2
}

export async function aptCommand(ctx: ExternalContext): Promise<number> {
  const args = ctx.args.filter((a) => a !== '-y' && a !== '--yes')
  const sub = args[0]
  if (sub === 'install') {
    const targets = args.slice(1)
    if (targets.length === 0) {
      ctx.writeErr('apt: installにはパッケージ名か.debファイルを指定してください\n')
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
      ctx.write(`パッケージ索引を取得しました（${index.size}件）\n`)
      return 0
    } catch (e) {
      ctx.writeErr(
        `apt update: ${e instanceof Error ? e.message : String(e)}\n` +
          '設定 browser-ide.apt.mirrorUrl の値を確認してください（既定: https://apt-proxy.staticode.f5.si/deb.debian.org/debian。公式ミラーはCORSを許可していないため直接は取得できません）。' +
          '.debを手動で持ち込んで dpkg -i で入れてください\n'
      )
      return 1
    }
  }
  ctx.writeErr(
    '使い方: apt install <名前>|./<file.deb> / apt remove <名前> / apt list / apt update\n'
  )
  return 2
}
