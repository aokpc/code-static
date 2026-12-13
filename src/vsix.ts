// .vsixファイルからの手動インストール。
//
// 標準の「Install from VSIX」はWeb専用構成では出ない（ローカル/リモート
// サーバ前提）ため、自前で実装する:
// 1. vsix（zip）を展開し、extension/package.jsonを検証する
//    - browserエントリがある、または宣言のみ（mainなし）= Web拡張として許可
//    - mainのみ（Node用）= 理由を表示して拒否
// 2. ファイル群をIndexedDBへ保存し（/workspaceは汚さない）、
//    registerExtension + registerFileUrl（blob URL）で内蔵拡張として登録する
// 3. リロード時はIndexedDBから復元して再登録する
// アンインストールは専用コマンド（内蔵扱いのため拡張機能ビューの
// アンインストールは使えない）。有効化/無効化は拡張機能ビューで可能。
import {
  registerExtension,
  type RegisterLocalExtensionResult
} from '@codingame/monaco-vscode-api/extensions'
import { ExtensionHostKind } from '@codingame/monaco-vscode-extensions-service-override'
import * as vscode from 'vscode'

const DB_NAME = 'browser-ide-extensions'
const STORE_NAME = 'vsix'
const MAX_VSIX_BYTES = 64 * 1024 * 1024
const MAX_FILES = 5000

interface StoredFile {
  path: string
  data: ArrayBuffer
}

interface StoredExtension {
  id: string
  manifest: Record<string, unknown>
  files: StoredFile[]
  installedAt: number
}

const registered = new Map<string, RegisterLocalExtensionResult>()
let swHandlerInstalled = false

/**
 * SWからのファイル問い合わせに応答する。
 * 拡張ファイルは同一オリジンの vsix-files/<id>/<path> で配信する
 * （blob URLは拡張ホストiframeからfetchできないため）。
 */
function installSwReadHandler(): void {
  if (swHandlerInstalled || !('serviceWorker' in navigator)) return
  swHandlerInstalled = true
  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data as
      | { type?: string; id?: string; path?: string }
      | undefined
    if (data?.type !== 'vsix-read' || !data.id) return
    const port = event.ports[0]
    if (!port) return
    void (async () => {
      const stored = await idb<StoredExtension | undefined>('readonly', (store) =>
        store.get(data.id as string)
      ).catch(() => undefined)
      const file = stored?.files.find((f) => f.path === data.path)
      if (file == null) {
        port.postMessage({ status: 404 })
        return
      }
      const copy = file.data.slice(0)
      port.postMessage(
        { status: 200, data: copy, mime: mimeTypeFor(file.path) },
        [copy]
      )
    })()
  })
}

// --- IndexedDB ---

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function idb<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode)
      const request = run(tx.objectStore(STORE_NAME))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

// --- zip展開（vsixはzip。DecompressionStreamでdeflateを解く） ---

async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  localHeaderOffset: number
}

function parseZipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // End of Central Directoryを探す（末尾から最大64KB+22）
  let eocd = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zipとして読めません（EOCDが見つかりません）')
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const entries: ZipEntry[] = []
  const decoder = new TextDecoder()
  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error('zipの中央ディレクトリが壊れています')
    }
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localHeaderOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    entries.push({ name, method, compressedSize, localHeaderOffset })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

async function extractZip(bytes: Uint8Array): Promise<Map<string, Uint8Array>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const files = new Map<string, Uint8Array>()
  for (const entry of parseZipEntries(bytes)) {
    if (entry.name.endsWith('/')) continue
    if (files.size >= MAX_FILES) {
      throw new Error(`ファイル数が上限（${MAX_FILES}）を超えています`)
    }
    const offset = entry.localHeaderOffset
    if (view.getUint32(offset, true) !== 0x04034b50) {
      throw new Error(`zipのローカルヘッダが壊れています: ${entry.name}`)
    }
    const nameLength = view.getUint16(offset + 26, true)
    const extraLength = view.getUint16(offset + 28, true)
    const dataStart = offset + 30 + nameLength + extraLength
    const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize)
    if (entry.method === 0) {
      files.set(entry.name, new Uint8Array(compressed))
    } else if (entry.method === 8) {
      files.set(entry.name, await inflate(compressed))
    } else {
      throw new Error(`未対応の圧縮方式です（method=${entry.method}）: ${entry.name}`)
    }
  }
  return files
}

// --- 検証と登録 ---

function mimeTypeFor(path: string): string {
  if (path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs')) {
    return 'text/javascript'
  }
  if (path.endsWith('.json')) return 'application/json'
  if (path.endsWith('.css')) return 'text/css'
  if (path.endsWith('.html')) return 'text/html'
  if (path.endsWith('.svg')) return 'image/svg+xml'
  if (path.endsWith('.png')) return 'image/png'
  if (path.endsWith('.wasm')) return 'application/wasm'
  return 'application/octet-stream'
}

function validateManifest(manifest: Record<string, unknown>): string {
  const name = manifest.name
  const publisher = manifest.publisher
  const version = manifest.version
  if (
    typeof name !== 'string' ||
    typeof publisher !== 'string' ||
    typeof version !== 'string'
  ) {
    throw new Error('package.jsonにname / publisher / versionがありません')
  }
  const browser = manifest.browser
  const main = manifest.main
  if (typeof browser !== 'string' && typeof main === 'string') {
    throw new Error(
      `「${publisher}.${name}」はWeb拡張ではありません（browserエントリが無く、Node用のmainのみ）。` +
        'ブラウザ上では実行できないためインストールを中止しました'
    )
  }
  return `${publisher}.${name}`
}

function registerStored(stored: StoredExtension): void {
  installSwReadHandler()
  const previous = registered.get(stored.id)
  if (previous) void previous.dispose().catch(() => {})

  const result = registerExtension(
    stored.manifest as Parameters<typeof registerExtension>[0],
    ExtensionHostKind.LocalWebWorker,
    {
      // system扱いで拡張機能ビューの@builtinに載せる（アンインストールは専用コマンド）
      system: true,
      readmePath:
        typeof stored.manifest.readme === 'string'
          ? (stored.manifest.readme as string)
          : undefined
    }
  )
  const base = new URL('vsix-files/', window.location.href)
  for (const file of stored.files) {
    const url =
      base.href +
      encodeURIComponent(stored.id) +
      '/' +
      file.path.split('/').map(encodeURIComponent).join('/')
    result.registerFileUrl(file.path, url, {
      mimeType: mimeTypeFor(file.path),
      size: file.data.byteLength
    })
  }
  registered.set(stored.id, result)
}

async function installFromBytes(
  api: typeof vscode,
  bytes: Uint8Array,
  sourceName: string
): Promise<void> {
  if (bytes.length > MAX_VSIX_BYTES) {
    throw new Error(`vsixが大きすぎます（上限${MAX_VSIX_BYTES / 1024 / 1024}MB）`)
  }
  const extracted = await extractZip(bytes)
  const manifestBytes = extracted.get('extension/package.json')
  if (manifestBytes == null) {
    throw new Error('extension/package.jsonが見つかりません（vsix形式ではありません）')
  }
  const manifest = JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<
    string,
    unknown
  >
  const id = validateManifest(manifest)
  const files: StoredFile[] = []
  for (const [name, data] of extracted) {
    if (!name.startsWith('extension/')) continue
    const path = name.slice('extension/'.length)
    if (path === '' || path.split('/').includes('..')) continue
    files.push({
      path,
      data: data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer
    })
  }
  const stored: StoredExtension = {
    id,
    manifest,
    files,
    installedAt: Date.now()
  }
  await idb('readwrite', (store) => store.put(stored))
  registerStored(stored)
  const displayName =
    typeof manifest.displayName === 'string' ? manifest.displayName : id
  void api.window
    .showInformationMessage(
      `拡張機能「${displayName}」(${id}@${String(manifest.version)}) をインストールしました（${sourceName}）。` +
        '有効化にはリロードが必要な場合があります。',
      '今すぐリロード'
    )
    .then((action) => {
      if (action === '今すぐリロード') window.location.reload()
    })
}

/** 検証用: バイト列から直接インストールする。 */
export async function installVsixBytes(
  api: typeof vscode,
  bytes: Uint8Array
): Promise<void> {
  await installFromBytes(api, bytes, 'test')
}

/** 起動時: IndexedDBに保存済みのVSIX拡張を再登録する。 */
export async function loadInstalledVsixExtensions(): Promise<void> {
  const all = await idb<StoredExtension[]>('readonly', (store) => store.getAll())
  for (const stored of all ?? []) {
    try {
      registerStored(stored)
    } catch (e) {
      console.warn(`VSIX拡張の登録に失敗 (${stored.id}):`, e)
    }
  }
}

// --- コマンド ---

export async function installVsixCommand(api: typeof vscode): Promise<void> {
  const file = await new Promise<File | null>((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.vsix'
    input.onchange = () => resolve(input.files?.[0] ?? null)
    input.oncancel = () => resolve(null)
    input.click()
  })
  if (file == null) return
  try {
    await installFromBytes(api, new Uint8Array(await file.arrayBuffer()), file.name)
  } catch (e) {
    await api.window.showErrorMessage(
      `VSIXのインストールに失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

export async function installVsixFromUrlCommand(api: typeof vscode): Promise<void> {
  const url = await api.window.showInputBox({
    title: 'VSIXのURL',
    prompt: '.vsixファイルのURL（CORSで取得できるもの）',
    ignoreFocusOut: true
  })
  if (!url) return
  try {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`取得に失敗しました（HTTP ${response.status}）`)
    await installFromBytes(api, new Uint8Array(await response.arrayBuffer()), url)
  } catch (e) {
    await api.window.showErrorMessage(
      `VSIXのインストールに失敗しました: ${e instanceof Error ? e.message : String(e)}`
    )
  }
}

/** 検証用・内部用: ID指定でアンインストールする。 */
export async function uninstallVsixById(id: string): Promise<void> {
  await idb('readwrite', (store) => store.delete(id))
  const result = registered.get(id)
  registered.delete(id)
  await result?.dispose().catch(() => {})
}

export async function uninstallVsixCommand(api: typeof vscode): Promise<void> {
  const all = (await idb<StoredExtension[]>('readonly', (store) =>
    store.getAll()
  )) ?? []
  if (all.length === 0) {
    await api.window.showInformationMessage(
      'VSIXでインストールした拡張機能はありません。'
    )
    return
  }
  const picked = await api.window.showQuickPick(
    all.map((stored) => ({
      label:
        typeof stored.manifest.displayName === 'string'
          ? (stored.manifest.displayName as string)
          : stored.id,
      description: `${stored.id}@${String(stored.manifest.version)}`,
      id: stored.id
    })),
    { title: 'アンインストールする拡張機能を選択' }
  )
  if (picked == null) return
  await uninstallVsixById(picked.id)
  void api.window
    .showInformationMessage(
      `拡張機能「${picked.label}」をアンインストールしました。完全な反映にはリロードが必要です。`,
      '今すぐリロード'
    )
    .then((action) => {
      if (action === '今すぐリロード') window.location.reload()
    })
}
