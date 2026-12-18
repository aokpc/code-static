// avfs 同梱ファイル zip の取得・検証・実 FS 展開。
//
// 対象は C guest スタブ（guest/）・Python シム（python-shim/）・
// 初期 FS シード（sample-workspace/）。従来は ?raw で JS バンドルへ
// 取り込んでいたが、zip（約97KB）を同一オリジンに置き、起動時に
// サイズ・SHA-256・manifest のファイルごとハッシュを照合して
// /home/user/.local/avfs-files/ へ展開する。
//
// - 展開済みマーカー（manifest.json）の version + zip sha256 が
//   現行と一致し、全ファイルが存在すれば取得しない
// - 更新時は管理下で未変更のファイルだけ書き換える。利用者が
//   書き換えたファイルは上書きせず警告する
// - 取得失敗時は既存の展開済みコピーがあればそれを使い、無ければ
//   例外にする（呼び出し側が警告して起動を続ける。guest / シム /
//   シードが欠けるだけで IDE 自体は起動する）
// - zip は SW プリキャッシュ対象（vite.config.ts）なので、
//   インストール後のオフライン起動でも取得できる
import {
  fetchBytesCapped,
  sha256Hex,
  verifySha256
} from './integrity'
import { extractZip } from './vsix'
import { writeBytes, zenfsPromises } from './vfs'
import {
  AVFS_FILES,
  avfsFileAction,
  isAvfsManifestCurrent,
  isSafeAvfsPath,
  type AvfsManifest
} from './avfs-files-core.js'

const MANAGED_DIR = AVFS_FILES.managedDir
const MARKER_PATH = `${MANAGED_DIR}/manifest.json`
const LOCK_NAME = 'browser-ide.avfsFiles.v1'
const MAX_ZIP_BYTES = 4 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 8 * 1024 * 1024

export interface AvfsFilesResult {
  /** sample-workspace/ の内容（相対パス -> 本文） */
  sampleFiles: Record<string, string>
  /** zip を取得したか（展開済みで省略したら false） */
  fetched: boolean
  /** 利用者の変更を守って上書きしなかったファイル */
  skippedModified: string[]
}

async function readMarker(): Promise<AvfsManifest | null> {
  try {
    const text = await zenfsPromises.readFile(MARKER_PATH, 'utf8')
    const marker = JSON.parse(text) as AvfsManifest
    if (marker?.files == null || typeof marker.files !== 'object') {
      return null
    }
    return marker
  } catch {
    return null
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await zenfsPromises.lstat(path)
    return true
  } catch {
    return false
  }
}

async function existingHash(path: string): Promise<string | null> {
  try {
    const data = await zenfsPromises.readFile(path)
    return await sha256Hex(new Uint8Array(data))
  } catch {
    return null
  }
}

function sampleFilesFrom(
  entries: Map<string, Uint8Array>
): Record<string, string> {
  const decoder = new TextDecoder()
  const sample: Record<string, string> = {}
  for (const [name, data] of entries) {
    if (name.startsWith('sample-workspace/')) {
      sample[name.slice('sample-workspace/'.length)] = decoder.decode(data)
    }
  }
  return sample
}

async function sampleFilesFromManaged(
  marker: AvfsManifest
): Promise<Record<string, string>> {
  const entries = new Map<string, Uint8Array>()
  for (const name of Object.keys(marker.files)) {
    if (!name.startsWith('sample-workspace/')) continue
    const data = await zenfsPromises
      .readFile(`${MANAGED_DIR}/${name}`)
      .catch(() => null)
    if (data != null) entries.set(name, new Uint8Array(data))
  }
  return sampleFilesFrom(entries)
}

interface Bundle {
  manifest: AvfsManifest
  files: Map<string, Uint8Array>
}

async function loadBundle(): Promise<Bundle> {
  const url = new URL(AVFS_FILES.assetPath, document.baseURI).href
  const bytes = await fetchBytesCapped(
    url,
    MAX_ZIP_BYTES,
    AVFS_FILES.assetPath
  )
  if (bytes.length !== AVFS_FILES.bytes) {
    throw new Error(
      `${AVFS_FILES.assetPath}: size mismatch ` +
        `(expected ${AVFS_FILES.bytes}, got ${bytes.length})`
    )
  }
  await verifySha256(bytes, AVFS_FILES.sha256, AVFS_FILES.assetPath)
  const entries = await extractZip(bytes, {
    maxFiles: 256,
    maxTotalBytes: MAX_EXTRACTED_BYTES
  })
  const manifestBytes = entries.get('manifest.json')
  if (manifestBytes == null) {
    throw new Error(`${AVFS_FILES.assetPath}: manifest.json missing`)
  }
  const manifest = JSON.parse(
    new TextDecoder().decode(manifestBytes)
  ) as AvfsManifest
  if (manifest.version !== AVFS_FILES.version) {
    throw new Error(
      `${AVFS_FILES.assetPath}: version mismatch ` +
        `(expected ${AVFS_FILES.version}, got ${manifest.version})`
    )
  }
  const files = new Map<string, Uint8Array>()
  for (const [name, info] of Object.entries(manifest.files)) {
    if (!isSafeAvfsPath(name)) {
      throw new Error(`${AVFS_FILES.assetPath}: unsafe path ${name}`)
    }
    const data = entries.get(name)
    if (data == null || data.length !== info.bytes) {
      throw new Error(`${AVFS_FILES.assetPath}: ${name} size mismatch`)
    }
    await verifySha256(data, info.sha256, name)
    files.set(name, data)
  }
  return { manifest, files }
}

async function ensureAvfsFilesInner(): Promise<AvfsFilesResult> {
  const marker = await readMarker()
  if (isAvfsManifestCurrent(marker)) {
    const names = Object.keys(marker!.files)
    const present = await Promise.all(
      names.map((name) => pathExists(`${MANAGED_DIR}/${name}`))
    )
    if (present.every(Boolean)) {
      return {
        sampleFiles: await sampleFilesFromManaged(marker!),
        fetched: false,
        skippedModified: []
      }
    }
    // 削除されたファイルがある: 再取得して不足分を補う
  }
  let bundle: Bundle
  try {
    bundle = await loadBundle()
  } catch (e) {
    if (marker != null) {
      // 旧版でも展開済みコピーがあればそれで継続する
      console.warn(
        `avfs-files: fetch failed, using existing copy ` +
          `(${e instanceof Error ? e.message : e})`
      )
      return {
        sampleFiles: await sampleFilesFromManaged(marker),
        fetched: false,
        skippedModified: []
      }
    }
    throw e
  }
  const skippedModified: string[] = []
  const markerFiles: AvfsManifest['files'] = {}
  for (const [name, data] of bundle.files) {
    const info = bundle.manifest.files[name]
    const path = `${MANAGED_DIR}/${name}`
    const action = avfsFileAction({
      existingHash: await existingHash(path),
      markerHash: marker?.files[name]?.sha256,
      bundleHash: info.sha256
    })
    if (action === 'write') {
      await writeBytes(path, data)
      markerFiles[name] = info
    } else if (action === 'keep') {
      markerFiles[name] = info
    } else {
      skippedModified.push(name)
      const old = marker?.files[name]
      if (old != null) markerFiles[name] = old
    }
  }
  if (skippedModified.length > 0) {
    console.warn(
      'avfs-files: kept locally modified files: ' +
        skippedModified.join(', ')
    )
  }
  const newMarker: AvfsManifest = {
    version: AVFS_FILES.version,
    zipSha256: AVFS_FILES.sha256,
    files: markerFiles
  }
  await writeBytes(
    MARKER_PATH,
    new TextEncoder().encode(JSON.stringify(newMarker, null, 2) + '\n')
  )
  return {
    sampleFiles: sampleFilesFrom(bundle.files),
    fetched: true,
    skippedModified
  }
}

let inFlight: Promise<AvfsFilesResult> | null = null

/**
 * 同梱ファイル zip を必要なら取得・展開し、シード内容を返す。
 * FS 初期化（initVfs）後に呼ぶこと。複数タブ同時起動でも
 * Web Locks で展開を1本にまとめる。
 */
export function ensureAvfsFiles(): Promise<AvfsFilesResult> {
  inFlight ??= (async () => {
    try {
      if (navigator.locks != null) {
        return await navigator.locks.request(LOCK_NAME, () =>
          ensureAvfsFilesInner()
        )
      }
      return await ensureAvfsFilesInner()
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}
