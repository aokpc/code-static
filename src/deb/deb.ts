// .debパッケージの手動インストール（dpkg / aptコマンド）。
//
// 公式ミラー（deb.debian.org等）はAccess-Control-Allow-Originを返さないため、
// ブラウザから直接取得できない。apt install <名前> はまず自動取得を試み、
// CORS等で失敗したらpackages.debian.orgへのリンクと手動導入案内を出す
// （取得先ミラーは設定 code-static.apt.mirrorUrl で差し替え可能。
// apt-proxy-worker/ のCORSプロキシ経由URL
// 既定値はデプロイ済みの https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian）。
// 手動持ち込みの.debはarアーカイブを展開し、ZenFSの永続rootfs
// （/home/user/.local/rootfs）へ重ねてインストールする。ELF実行時に
// rootfsがゲストFSへマウントされ、/usr/bin等がPATHから実行できる
// （tools.ts / elf.worker.ts参照）。maintainer scriptは実行しない。
//
// Architecture wasm-em はemscriptenグルーJS＋wasm、wasm32は
// 純WASI単体wasmのコマンド入りパッケージ。コマンド宣言はdata.tar内の
// マニフェスト /usr/share/code-static/packages/<package>.json で行い、
// 実行系は listWasmPackageManifests / findWasmCommand で読む。
// 権限モデルは無く aptと同じフル権限で実行されるため、
// wasm-em / wasm32 またはマニフェストを含む.debのインストール時は
// 信頼確認を必須とする（下記confirmer。自動インストール導線は無い。
// 文言はkindで出し分ける: emscripten=任意JS、wasi=任意JSではないが
// FS全体・ネットワーク等のフル権限）。
import { FileChangeType } from '@codingame/monaco-vscode-files-service-override'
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
import {
  notifyChange,
  refreshRootfsLinks,
  writeBytes,
  zenfsPromises
} from '../core/vfs'
// マニフェスト解析は実行系（tools.ts）と同一実装を使う
// （素JSモジュール。型宣言は src/avfs/wasm-commands.d.ts）
import {
  guestPathToRealPath,
  isSupportedDebArchitecture,
  isWasmDebArchitecture,
  parseWasmCommandManifest,
  wasmTrustNoteKinds
} from '../avfs/wasm-commands.js'
import { FZSTD_URL, XZ_DECOMPRESS_URL } from '../core/toolchain'

const REGISTRY_PATH = `${ROOTFS_DIR}/.code-static/packages.json`
const MAX_DEB_BYTES = 256 * 1024 * 1024
const MAX_FILES = 20000
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024
/** 展開後tarの上限（zip bomb対策。ストリーム累計で打ち切る） */
const MAX_DATA_TAR_BYTES = MAX_TOTAL_BYTES
const MAX_CONTROL_TAR_BYTES = 32 * 1024 * 1024
const MAX_INDEX_GZ_BYTES = 64 * 1024 * 1024
const MAX_INDEX_BYTES = 256 * 1024 * 1024

/**
 * 許可するArchitectureは amd64 / all / wasm-em / wasm32
 * （判定は wasm-commands.js の isSupportedDebArchitecture。
 * wasm-em=emscriptenグルーJS＋wasm、wasm32=純WASI単体wasm。
 * allはDebian公式のデータパッケージと混ざるためwasm用途に使わない）。
 */

/** マニフェスト置き場（rootfs相対。ゲストからは /usr/share/...） */
const WASM_MANIFEST_DIR_REL = 'usr/share/code-static/packages'
const WASM_MANIFEST_DIR = `${ROOTFS_DIR}/${WASM_MANIFEST_DIR_REL}`
// 実行系は置き場の *.json をファイル名を問わず読むため、信頼確認の
// 対象判定も同じ範囲にする（Debian風の名前でないマニフェストで
// 確認を迂回させない）
const WASM_MANIFEST_RE =
  /^usr\/share\/code-static\/packages\/([^/]+)\.json$/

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
  // wasmマニフェスト由来のコマンド名も既知として扱う
  for (const manifest of await listWasmPackageManifests()) {
    for (const command of manifest.commands) names.add(command.name)
  }
  return [...names]
}

// --- wasmコマンドマニフェスト ---
//
// 形式（data.tar内 /usr/share/code-static/packages/<package>.json）:
// {
//   "commands": [
//     { "name": "uplatex", "kind": "emscripten",
//       "entry": "/usr/lib/uplatex-wasm/euptex.js",
//       "argv0": "/usr/bin/uplatex", "env": { "TEXMFROOT": "..." } },
//     { "name": "wcount", "kind": "wasi",
//       "entry": "/usr/bin/wcount.wasm" }],
//   "readonly": ["/usr/share/texlive", "/usr/share/texmf"]
// }
// kindは emscripten（グルーJS＋wasm、Architecture wasm-em）/
// wasi（単体wasm、Architecture wasm32）。wasiのentry省略時は
// /usr/bin/<name>。entry・argv0・readonlyはゲスト絶対パス。
// 権限宣言フィールドは無い（aptと同じフル権限で実行される）。

export type WasmCommandKind = 'emscripten' | 'wasi'

export interface WasmCommandSpec {
  /** コマンド名（スラッシュなし） */
  name: string
  kind: WasmCommandKind
  /** ゲスト絶対パス（正規化・既定値補完済み）。emscriptenはグルーJS、wasiはwasm実体 */
  entry: string
  /** argv[0]（ゲスト絶対パス。正規化・既定値補完済み） */
  argv0: string
  /** emscriptenのwasm実体ゲストパス（wasiはnull） */
  wasm: string | null
  /** 追加環境変数（シェルenvより優先） */
  env: Record<string, string>
}

export interface WasmPackageManifest {
  /** パッケージ名（マニフェストファイル名のstem） */
  packageName: string
  /** レジストリに在ればその版・Architecture（無ければundefined） */
  version?: string
  architecture?: string
  commands: WasmCommandSpec[]
  /** 読み取り専用として扱うゲスト絶対パス一覧 */
  readonly: string[]
  /** マニフェストのゲストパス */
  manifestPath: string
}

export interface WasmCommandMatch {
  packageName: string
  manifest: WasmPackageManifest
  command: WasmCommandSpec
}

/**
 * マニフェストJSONを検証して正規化する。解析自体は実行系と共通の
 * parseWasmCommandManifest（wasm-commands.js）に任せ、ここでは
 * パッケージ名をファイル名のstemに固定して形を合わせるだけ
 * （マニフェスト内の "package" 宣言で他パッケージを名乗らせない。
 * 実行系のFS直読みも同じくstemへ上書きする）。
 */
function parseWasmManifest(
  packageName: string,
  text: string
): Omit<WasmPackageManifest, 'version' | 'architecture'> | null {
  const parsed = parseWasmCommandManifest(text, packageName)
  if (parsed == null) return null
  return {
    packageName,
    commands: parsed.commands.map((command) => ({
      name: command.name,
      kind: command.kind,
      entry: command.entry,
      argv0: command.argv0,
      wasm: command.wasm,
      env: command.env
    })),
    readonly: parsed.readonly,
    manifestPath: `/${WASM_MANIFEST_DIR_REL}/${packageName}.json`
  }
}

/**
 * インストール済みwasmパッケージのマニフェスト一覧。
 * rootfsのマニフェスト置き場を毎回読む（キャッシュなし）。
 * 対象は実行系のFS直読みと同じく置き場直下の *.json 全て
 * （シンボリックリンクのマニフェストも辿る。ディレクトリ等
 * 読めないものは飛ばす）。
 */
export async function listWasmPackageManifests(): Promise<
  WasmPackageManifest[]
> {
  let names: string[]
  try {
    names = (await zenfsPromises.readdir(WASM_MANIFEST_DIR)) as string[]
  } catch {
    return []
  }
  const registry = await readRegistry()
  const manifests: WasmPackageManifest[] = []
  for (const fileName of names.sort()) {
    if (!fileName.endsWith('.json') || fileName === '.json') continue
    const stem = fileName.slice(0, -'.json'.length)
    const text = await zenfsPromises
      .readFile(`${WASM_MANIFEST_DIR}/${fileName}`, 'utf8')
      .catch(() => null)
    if (text == null) continue
    const manifest = parseWasmManifest(stem, String(text))
    if (manifest == null) continue
    const installed = registry[stem]
    manifests.push({
      ...manifest,
      ...(installed != null
        ? { version: installed.version, architecture: installed.architecture }
        : {})
    })
  }
  return manifests
}

/**
 * コマンド名からwasmマニフェスト宣言を探す（無ければnull）。
 * 同名が複数パッケージにある場合はファイル名順で先勝ち
 * （実行系 resolveWasmCommand のパッケージ名順と一致）。
 * 組込み名の上書き禁止は実行系（tools.ts）が担う。
 */
export async function findWasmCommand(
  name: string
): Promise<WasmCommandMatch | null> {
  if (name === '' || name.includes('/') || name.includes('\0')) return null
  for (const manifest of await listWasmPackageManifests()) {
    const command = manifest.commands.find((c) => c.name === name)
    if (command != null) {
      return { packageName: manifest.packageName, manifest, command }
    }
  }
  return null
}

// --- wasm入り.debの信頼確認 ---
//
// 権限モデルは無い（aptと同じフル権限）。emscriptenグルーは
// 任意JSとしてIDE内で動き、WASI単体wasmも任意JSではないが
// 共有FS全体・ネットワーク等のフル権限で動くため、
// Architecture wasm-em / wasm32、またはマニフェストを含む.debは、
// インストール前に必ず利用者確認を取る（入手元・コマンド名と、
// kindに応じた注意文を表示。判定は wasmTrustNoteKinds）。dpkg -i /
// archiveボタン / apt経路はいずれも installDebBytes を通るので、
// ここ1か所で効く。自動インストール導線は作らない。
// 確認UIは呼び出し側が登録する（workbenchはモーダル通知、
// モバイルはwindow.confirm等）。未登録時はwindow.confirmへ
// フォールバックし、それも無ければインストールを拒否する。

export interface WasmInstallConfirmRequest {
  packageName: string
  version: string
  architecture: string
  /** 入手元（ファイル名・取得先パス等） */
  sourceName: string
  /** マニフェスト宣言コマンド（無ければ空） */
  commands: { name: string; kind: WasmCommandKind }[]
  /** 表示用メッセージ（i18n済み） */
  message: string
}

export type WasmInstallConfirmer = (
  request: WasmInstallConfirmRequest
) => Promise<boolean>

let wasmInstallConfirmer: WasmInstallConfirmer | null = null

/** 信頼確認UIを登録する（nullで解除）。統合側が起動時に配線する。 */
export function setWasmInstallConfirmer(
  confirmer: WasmInstallConfirmer | null
): void {
  wasmInstallConfirmer = confirmer
}

async function confirmWasmInstall(
  request: WasmInstallConfirmRequest
): Promise<void> {
  if (wasmInstallConfirmer != null) {
    if (!(await wasmInstallConfirmer(request))) {
      throw new Error(t('deb.wasmInstallCancelled', { name: request.packageName }))
    }
    return
  }
  const confirmFn = (globalThis as { confirm?: unknown }).confirm
  if (typeof confirmFn === 'function') {
    if (!(confirmFn as (message: string) => boolean)(request.message)) {
      throw new Error(t('deb.wasmInstallCancelled', { name: request.packageName }))
    }
    return
  }
  throw new Error(t('deb.wasmTrustUnavailable', { name: request.packageName }))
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
 * rootfs相対パスとして安全か。.code-static（レジストリ置き場）への
 * 書き込みも拒否する（パッケージがレジストリを偽造できないように）。
 */
function isSafeRootfsRel(rel: string): boolean {
  return (
    rel !== '' &&
    !rel.startsWith('/') &&
    !rel.includes('\\') &&
    !rel.includes('\0') &&
    rel.split('/').every((part) => part !== '' && part !== '.' && part !== '..') &&
    rel !== '.code-static' &&
    !rel.startsWith('.code-static/')
  )
}

/**
 * シンボリックリンク先をrootfs相対へ解決する。絶対パスはゲストルート
 * （=rootfs）基準として解釈し、相対パスはリンクのあるディレクトリ基準。
 * .. でrootfsの外へ出ようとする分はゲストカーネル同様ルートで
 * クランプする（IDE側FSへは決して抜けない）。レジストリ置き場
 * （.code-static）を指す場合のみnull。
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
 *
 * plannedLinksは同一パッケージ内の先行リンクエントリ
 * （rootfs相対 -> 解決済みrootfs相対。まだFSへ張っていない分）、
 * linkCacheはFS上の祖先判定キャッシュ（prefix -> 解決済み先。
 * リンクでなければnull）。texmf級の大量ファイルで祖先lstatを
 * ファイル毎に繰り返さないための高速化で、判定自体は従来通り。
 */
async function resolveWithinRootfs(
  rel: string,
  plannedLinks: ReadonlyMap<string, string> = new Map(),
  linkCache: Map<string, string | null> = new Map()
): Promise<string | null> {
  let current = rel
  for (let hops = 0; hops < 40; hops++) {
    const parts = current.split('/')
    let prefix = ''
    let restarted = false
    for (let i = 0; i < parts.length - 1; i++) {
      prefix = prefix === '' ? parts[i] : `${prefix}/${parts[i]}`
      let resolved: string | null
      const planned = plannedLinks.get(prefix)
      if (planned != null) {
        resolved = planned
      } else if (linkCache.has(prefix)) {
        resolved = linkCache.get(prefix) ?? null
      } else {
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
          resolved = resolveLinkTarget(prefix, target)
          if (resolved == null) return null
        } else {
          resolved = null
        }
        linkCache.set(prefix, resolved)
      }
      if (resolved != null) {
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

/** 並行実行プール（展開・差分削除用）。失敗したら全体を失敗させる。 */
async function runParallel<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  let failure: unknown = null
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (index < items.length && failure == null) {
        const item = items[index++]
        try {
          await fn(item)
        } catch (e) {
          failure = e
        }
      }
    }
  )
  await Promise.all(workers)
  if (failure != null) throw failure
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

/** rootfs相対パスの祖先ディレクトリ一覧（近い順） */
function ancestorsOf(rel: string): string[] {
  const out: string[] = []
  let dir = rel
  let slash = dir.lastIndexOf('/')
  while (slash > 0) {
    dir = dir.slice(0, slash)
    out.push(dir)
    slash = dir.lastIndexOf('/')
  }
  return out
}

/**
 * 変更通知なしの削除（deletePath相当）。展開・差分削除・パッケージ
 * 削除ではファイル毎に通知するとエクスプローラ再描画が大量に走る
 * ため、通知は呼び出し側が親ディレクトリ単位でまとめて出す。
 * リンクはリンク自体だけ、ディレクトリは再帰削除。
 */
async function deletePathQuiet(path: string): Promise<void> {
  const lst = await zenfsPromises.lstat(path).catch((e: { code?: string }) => {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null
    throw e
  })
  if (lst == null) return
  if (lst.isDirectory() && !lst.isSymbolicLink()) {
    await zenfsPromises.rm(path, { recursive: true, force: true })
  } else {
    await zenfsPromises.unlink(path)
  }
}

/** 変更通知を親ディレクトリ単位にまとめて出す（rootfs直下はrootfs自体） */
function notifyParentDirs(rels: Iterable<string>): void {
  const dirs = new Set<string>()
  for (const rel of rels) {
    const slash = rel.lastIndexOf('/')
    dirs.add(slash > 0 ? `${ROOTFS_DIR}/${rel.slice(0, slash)}` : ROOTFS_DIR)
  }
  for (const dir of dirs) notifyChange(dir, FileChangeType.UPDATED)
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
  if (!isSupportedDebArchitecture(control.architecture)) {
    throw new Error(
      t('deb.badArch', { name: control.package, arch: control.architecture })
    )
  }
  const dataEntries = await decompressTar(members, 'data', MAX_DATA_TAR_BYTES)
  const registry = await readRegistry()
  const previous = registry[control.package]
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
  // 実効パス解決（祖先リンク判定はキャッシュし、同一パッケージ内の
  // 先行リンクも辿る）と展開サイズ検査を書き込み前に済ませる。
  // 同一実効パスへの重複エントリは後勝ち（tarの逐次展開と同じ）
  interface Resolved {
    effectiveRel: string
    entry: TarEntry
    /** ファイル実体（通常ファイル／ハードリンク解決済み） */
    data?: Uint8Array
    /** シンボリックリンクの解決済みrootfs相対先 */
    linkTargetRel?: string
  }
  // ハードリンク実体の解決（連鎖・前方参照含む。同一relの重複は後勝ち）
  const plannedByRel = new Map<string, TarEntry>()
  for (const { rel, entry } of planned) plannedByRel.set(rel, entry)
  const hardlinkData = (
    rel: string,
    seen: Set<string>
  ): Uint8Array | undefined => {
    if (seen.has(rel)) return undefined
    seen.add(rel)
    const target = plannedByRel.get(rel)
    if (target == null || target.type === '2') return undefined
    if (target.type !== '1') return target.data
    const next =
      target.linkname != null ? normalizeEntryPath(target.linkname) : null
    return next != null && isSafeRootfsRel(next)
      ? hardlinkData(next, seen)
      : undefined
  }
  const plannedLinks = new Map<string, string>()
  const linkCache = new Map<string, string | null>()
  const resolvedByRel = new Map<string, Resolved>()
  let total = 0
  for (const { rel, entry } of planned) {
    // 祖先リンクを解決した実効パスへ書く（リンク自体は解決しない）
    const effectiveRel = await resolveWithinRootfs(rel, plannedLinks, linkCache)
    if (effectiveRel == null) {
      throw new Error(t('deb.writeUnderLink', { name: control.package, rel }))
    }
    if (entry.type === '2' && entry.linkname != null) {
      const targetRel = resolveLinkTarget(rel, entry.linkname)!
      plannedLinks.set(effectiveRel, targetRel)
      resolvedByRel.set(effectiveRel, { effectiveRel, entry, linkTargetRel: targetRel })
    } else if (entry.type === '1' && entry.linkname != null) {
      // ハードリンク: 実体をコピーする（実体が無いものは従来通り無視）
      const targetRel = normalizeEntryPath(entry.linkname)
      const data =
        targetRel != null ? hardlinkData(targetRel, new Set()) : undefined
      if (data == null) continue
      total += data.length
      // 先行リンクエントリをファイルで上書きする場合はリンク解決を外す
      // （以降の配下エントリを旧リンク先へ書かない）
      plannedLinks.delete(effectiveRel)
      resolvedByRel.set(effectiveRel, { effectiveRel, entry, data })
    } else {
      total += entry.data.length
      plannedLinks.delete(effectiveRel)
      resolvedByRel.set(effectiveRel, { effectiveRel, entry, data: entry.data })
    }
    if (total > MAX_TOTAL_BYTES) {
      throw new Error(t('deb.extractedTooLarge', { name: control.package }))
    }
  }
  const resolved = [...resolvedByRel.values()]
  const files = resolved.filter((r) => r.data != null).map((r) => r.effectiveRel)
  const links: Record<string, string> = {}
  for (const r of resolved) {
    if (r.linkTargetRel != null && r.entry.linkname != null) {
      links[r.effectiveRel] = r.entry.linkname
    }
  }
  // 祖先がファイル／リンクとして同時に存在する展開は並行書き込みで
  // 競合する（配下の書き込みと祖先の置換が互いを消し合う）ため、
  // 書き込み前に拒否する
  const resolvedRels = new Set(resolved.map((r) => r.effectiveRel))
  for (const r of resolved) {
    for (const ancestor of ancestorsOf(r.effectiveRel)) {
      if (resolvedRels.has(ancestor)) {
        throw new Error(
          t('deb.badPath', { name: control.package, path: r.effectiveRel })
        )
      }
    }
  }
  const ownedByOthers = new Set<string>()
  for (const [otherName, other] of Object.entries(registry)) {
    if (otherName === control.package) continue
    for (const file of other.files) ownedByOthers.add(file)
    for (const link of Object.keys(other.links)) ownedByOthers.add(link)
  }
  const ownedAncestorDirs = new Set<string>()
  for (const owned of ownedByOthers) {
    for (const dir of ancestorsOf(owned)) ownedAncestorDirs.add(dir)
  }
  // wasm入り.debの信頼確認（書き込み前）。対象は
  //  - Architecture wasm-em / wasm32
  //  - 実効パスがマニフェスト置き場になるエントリを含む
  //    （祖先シンボリックリンク経由で置き場へ書く場合も含む。
  //    tar上のパスだけ見ると迂回できる）
  //  - 既存マニフェストが指すentry/wasm実体（またはその祖先）を
  //    差し替える（信頼済みパッケージのグルーJS / WASI wasmを
  //    別.debですり替える迂回防止。自パッケージのマニフェストは更新時に
  //    差分削除されるため除く）
  // dpkg -i / archiveボタン / apt経路はいずれもここを通る。
  {
    const commands: { name: string; kind: WasmCommandKind }[] = []
    let needsConfirm = isWasmDebArchitecture(control.architecture)
    // マニフェスト置き場自体（または祖先）がシンボリックリンクの
    // 場合、実行系が読む実体はリンク先ディレクトリになる。置き場の
    // 実効パスを求め、そこへ書かれる *.json も対象にする
    const probe = await resolveWithinRootfs(
      `${WASM_MANIFEST_DIR_REL}/.probe`,
      plannedLinks,
      linkCache
    )
    const effectiveManifestDir =
      probe != null && probe.endsWith('/.probe')
        ? probe.slice(0, -'/.probe'.length)
        : WASM_MANIFEST_DIR_REL
    const effectiveManifestRe = new RegExp(
      `^${effectiveManifestDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)\\.json$`
    )
    for (const r of resolved) {
      const match =
        WASM_MANIFEST_RE.exec(r.effectiveRel) ??
        effectiveManifestRe.exec(r.effectiveRel)
      if (match == null) continue
      needsConfirm = true
      // マニフェスト実体を読む（通常ファイル／ハードリンクはdata、
      // シンボリックリンクは同一パッケージ内のリンク先か既存実体）
      let data = r.data
      if (data == null && r.linkTargetRel != null) {
        data =
          resolvedByRel.get(r.linkTargetRel)?.data ??
          (await zenfsPromises
            .readFile(`${ROOTFS_DIR}/${r.linkTargetRel}`)
            .then((bytes) => new Uint8Array(bytes))
            .catch(() => undefined))
      }
      if (data == null) continue
      const manifest = parseWasmManifest(
        match[1],
        new TextDecoder().decode(data)
      )
      if (manifest == null) continue
      for (const command of manifest.commands) {
        commands.push({ name: command.name, kind: command.kind })
      }
    }
    // マニフェスト置き場（または祖先）へリンクを張り、既存の
    // *.json を新たにマニフェストとして露出させる場合も確認対象
    const redirectsManifestDir = resolved.some(
      (r) =>
        r.linkTargetRel != null &&
        (r.effectiveRel === WASM_MANIFEST_DIR_REL ||
          WASM_MANIFEST_DIR_REL.startsWith(`${r.effectiveRel}/`))
    )
    if (redirectsManifestDir) {
      const existingNames = await zenfsPromises
        .readdir(`${ROOTFS_DIR}/${effectiveManifestDir}`)
        .catch(() => [] as string[])
      for (const fileName of existingNames as string[]) {
        if (!fileName.endsWith('.json') || fileName === '.json') continue
        if (resolvedRels.has(`${effectiveManifestDir}/${fileName}`)) continue
        needsConfirm = true
        const text = await zenfsPromises
          .readFile(`${ROOTFS_DIR}/${effectiveManifestDir}/${fileName}`, 'utf8')
          .catch(() => null)
        if (text == null) continue
        const manifest = parseWasmManifest(
          fileName.slice(0, -'.json'.length),
          String(text)
        )
        if (manifest == null) continue
        for (const command of manifest.commands) {
          commands.push({ name: command.name, kind: command.kind })
        }
      }
    }
    for (const manifest of await listWasmPackageManifests()) {
      if (manifest.packageName === control.package) continue
      for (const command of manifest.commands) {
        const targets = [command.entry, command.wasm].filter(
          (path): path is string => path != null
        )
        const replaced = targets.some((guestPath) => {
          const real = guestPathToRealPath(guestPath, ROOTFS_DIR)
          if (real == null || !real.startsWith(`${ROOTFS_DIR}/`)) return false
          const rel = real.slice(ROOTFS_DIR.length + 1)
          return (
            resolvedRels.has(rel) ||
            ancestorsOf(rel).some((ancestor) => resolvedRels.has(ancestor))
          )
        })
        if (replaced) {
          needsConfirm = true
          commands.push({ name: command.name, kind: command.kind })
        }
      }
    }
    if (needsConfirm) {
      const commandList =
        commands.length > 0
          ? commands.map((c) => `${c.name} (${c.kind})`).join(', ')
          : t('deb.wasmNoCommands')
      // 注意文はkindで出し分ける（emscripten=任意JS、
      // wasi=任意JSではないがフル権限、判定不能=generic）
      const notes = wasmTrustNoteKinds(control.architecture, commands)
        .map((kind) =>
          kind === 'emscripten'
            ? t('deb.wasmTrustNoteEmscripten')
            : kind === 'wasi'
              ? t('deb.wasmTrustNoteWasi')
              : t('deb.wasmTrustNoteGeneric'))
        .join('')
      await confirmWasmInstall({
        packageName: control.package,
        version: control.version,
        architecture: control.architecture,
        sourceName,
        commands,
        message: t('deb.wasmTrustConfirm', {
          name: control.package,
          version: control.version,
          arch: control.architecture,
          source: sourceName,
          commands: commandList,
          notes
        })
      })
    }
  }
  // 展開高速化（親ディレクトリ一括作成＋並行16書き込み）と
  // 下の更新時差分削除は、wasm-em専用ではなくamd64/all含め
  // dpkg -i / apt install / archiveボタンの共通経路
  // （installDebBytes）全体の改良として無条件に適用する。
  // 親ディレクトリを一括で先に作る（ファイル毎のmkdir再帰を避ける。
  // texmf級630ファイルの逐次展開81〜147秒対策の主部）
  const parentDirs = new Set<string>()
  for (const r of resolved) {
    for (const dir of ancestorsOf(r.effectiveRel)) parentDirs.add(dir)
  }
  // 親ディレクトリ位置に既存ファイル等がある場合は書き込み前に拒否
  // （並行書き込みの途中でENOTDIRになり中途半端に残さない）
  await runParallel([...parentDirs], 16, async (dir) => {
    const lst = await zenfsPromises
      .lstat(`${ROOTFS_DIR}/${dir}`)
      .catch(() => null)
    if (lst != null && !lst.isDirectory()) {
      throw new Error(t('deb.badPath', { name: control.package, path: dir }))
    }
  })
  // 浅い順に階層毎に並行mkdir（再帰mkdirの競合を避ける）
  const dirsByDepth = new Map<number, string[]>()
  for (const dir of parentDirs) {
    const depth = dir.split('/').length
    const list = dirsByDepth.get(depth) ?? []
    list.push(dir)
    dirsByDepth.set(depth, list)
  }
  for (const depth of [...dirsByDepth.keys()].sort((a, b) => a - b)) {
    await runParallel(dirsByDepth.get(depth)!, 16, async (dir) => {
      await zenfsPromises.mkdir(`${ROOTFS_DIR}/${dir}`).catch((e: unknown) => {
        if ((e as { code?: string })?.code !== 'EEXIST') throw e
      })
    })
  }
  // 並行書き込み。既存が通常ファイルなら上書きで足り、削除は
  // リンク（書き込みがリンク先へ抜ける）／ディレクトリの場合のみ。
  // ディレクトリ置換で他パッケージ所有ファイルを巻き込まないよう、
  // 配下に他所有がある場合は拒否する。削除・書き込み自体は通知
  // なしで行い、通知は後で親ディレクトリ単位にまとめる
  await runParallel(resolved, 16, async (r) => {
    const dest = `${ROOTFS_DIR}/${r.effectiveRel}`
    const existing = await zenfsPromises.lstat(dest).catch(() => null)
    if (
      existing != null &&
      existing.isDirectory() &&
      !existing.isSymbolicLink() &&
      ownedAncestorDirs.has(r.effectiveRel)
    ) {
      throw new Error(
        t('deb.badPath', { name: control.package, path: r.effectiveRel })
      )
    }
    if (existing != null && (existing.isSymbolicLink() || existing.isDirectory())) {
      await deletePathQuiet(dest)
    }
    if (r.linkTargetRel != null) {
      if (existing != null && !existing.isSymbolicLink() && !existing.isDirectory()) {
        await deletePathQuiet(dest)
      }
      // ZenFS上はrootfs内に収まる相対リンクとして張る（絶対リンクは
      // IDE側FSのルートを指してしまうため）。レジストリにはゲスト用の
      // 元のリンク先を記録する
      const dirRel = r.effectiveRel.split('/').slice(0, -1).join('/')
      await zenfsPromises.symlink(relativeLinkTarget(dirRel, r.linkTargetRel), dest)
      return
    }
    await zenfsPromises.writeFile(dest, r.data!)
    // mode反映: 新規は既定0o644以外、既存上書きは現在modeと違う場合
    // （旧版で実行ビット付きだったファイルが新版で外れる場合も含む）
    const mode = r.entry.mode
    if (mode != null) {
      const currentMode =
        existing != null &&
        !existing.isSymbolicLink() &&
        !existing.isDirectory()
          ? existing.mode & 0o7777
          : 0o644
      if ((mode & 0o7777) !== currentMode) {
        await zenfsPromises.chmod(dest, mode).catch(() => {})
      }
    }
  })
  // 変更通知は親ディレクトリ単位にまとめる（ファイル毎の通知は
  // エクスプローラ再描画を大量に誘発するため）
  notifyParentDirs(resolved.map((r) => r.effectiveRel))
  // 更新時差分削除: 旧版にあって新版に無いファイルを消す
  // （他パッケージ所有は残す。新版ファイルの祖先ディレクトリは消さない）
  if (previous != null) {
    const current = new Set([...files, ...Object.keys(links)])
    const keptAncestors = new Set<string>()
    for (const kept of current) {
      for (const dir of ancestorsOf(kept)) keptAncestors.add(dir)
    }
    const staleCandidates = [
      ...previous.files,
      ...Object.keys(previous.links)
    ].filter(
      (rel) =>
        !current.has(rel) &&
        !ownedByOthers.has(rel) &&
        !keptAncestors.has(rel) &&
        isSafeRootfsRel(rel)
    )
    // 祖先が他パッケージ等のシンボリックリンクに置き換わっている
    // 場合は、リンク先の実体（他所有であり得る）を消さないよう除く
    const stale: string[] = []
    const staleLinkCache = new Map<string, string | null>()
    for (const rel of staleCandidates) {
      const effective = await resolveWithinRootfs(
        rel,
        new Map(),
        staleLinkCache
      )
      if (effective === rel) stale.push(rel)
    }
    // 深い順に階層毎に並行削除（祖先ディレクトリの空判定を配下の
    // 削除後に行うため）
    const deleted: string[] = []
    const staleByDepth = new Map<number, string[]>()
    for (const rel of stale) {
      const depth = rel.split('/').length
      const list = staleByDepth.get(depth) ?? []
      list.push(rel)
      staleByDepth.set(depth, list)
    }
    for (const depth of [...staleByDepth.keys()].sort((a, b) => b - a)) {
      await runParallel(staleByDepth.get(depth)!, 16, async (rel) => {
        const dest = `${ROOTFS_DIR}/${rel}`
        const lst = await zenfsPromises.lstat(dest).catch(() => null)
        if (lst == null) return
        if (lst.isDirectory() && !lst.isSymbolicLink()) {
          // 空でないディレクトリは残す（中身は他パッケージ／利用者のもの）
          const children = await zenfsPromises
            .readdir(dest)
            .catch(() => ['?'])
          if (children.length > 0) return
        }
        await deletePathQuiet(dest)
        deleted.push(rel)
      })
    }
    notifyParentDirs(deleted)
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
  // 削除も展開と同じく並行化する（texmf級の多ファイル削除対策。
  // wasm-emに限らずamd64/all含めdpkg/apt共通経路）。他パッケージ
  // 所有・その祖先ディレクトリ・祖先リンク経由の実体は消さない。
  // 通知は親ディレクトリ単位にまとめる
  const ownedAncestorDirs = new Set<string>()
  for (const owned of ownedByOthers) {
    for (const dir of ancestorsOf(owned)) ownedAncestorDirs.add(dir)
  }
  const candidates = [...pkg.files, ...Object.keys(pkg.links)].filter(
    // レジストリが改変されていてもrootfs外は消さない
    (rel) =>
      !ownedByOthers.has(rel) &&
      !ownedAncestorDirs.has(rel) &&
      isSafeRootfsRel(rel)
  )
  const targets: string[] = []
  const linkCache = new Map<string, string | null>()
  for (const rel of candidates) {
    const effective = await resolveWithinRootfs(rel, new Map(), linkCache)
    if (effective === rel) targets.push(rel)
  }
  const targetsByDepth = new Map<number, string[]>()
  for (const rel of targets) {
    const depth = rel.split('/').length
    const list = targetsByDepth.get(depth) ?? []
    list.push(rel)
    targetsByDepth.set(depth, list)
  }
  for (const depth of [...targetsByDepth.keys()].sort((a, b) => b - a)) {
    await runParallel(targetsByDepth.get(depth)!, 16, async (rel) => {
      const dest = `${ROOTFS_DIR}/${rel}`
      const lst = await zenfsPromises.lstat(dest).catch(() => null)
      if (lst == null) return
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        // 空でないディレクトリは残す（中身は他パッケージ／利用者のもの）
        const children = await zenfsPromises.readdir(dest).catch(() => ['?'])
        if (children.length > 0) return
      }
      await deletePathQuiet(dest)
    })
  }
  notifyParentDirs(targets)
  const removed = targets.length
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

/** 取得先ミラー（設定 code-static.apt.mirrorUrl から反映される） */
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
