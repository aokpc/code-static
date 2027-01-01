// .vsixファイルからの手動インストール。
//
// 標準の「Install from VSIX」はWeb専用構成では出ない（ローカル/リモート
// サーバ前提）ため、自前で実装する:
// 1. vsix（zip）を展開し、extension/package.jsonを検証する
//    - browserエントリがある、または宣言のみ（mainなし）= Web拡張
//    - mainのみ（Node用）= Node拡張として自前Node実行環境で動かす
//      （src/core/node-extensions.ts。mainのみの機能）
// 2. ファイル群をIndexedDBへ保存し（ワークスペースは汚さない）、
//    SW配信URL（vsix-files/<id>）をlocationとして、標準の拡張管理
//    サービス（installFromLocation）でユーザー拡張として登録する。
//    これにより拡張機能ビューの「インストール済み」(@installed)に表示され、
//    有効化/無効化/アンインストールも標準UIでできる
//    （以前はregisterExtensionの内蔵扱いで@builtinにしか出ず、
//    @installedは内蔵を除外するVSCode仕様のため0件に見えていた）
// 3. リロード時はextensions.json（ユーザーデータ）の記録から
//    スキャナが自動で読み込む。旧方式で保存済みの分は起動後に移行する
import { t } from '../i18n'
import { parseJsonRecord } from './validate'
import { mimeTypeFor } from './mime'
import * as vscode from 'vscode'
import { decompressCapped, fetchBytesCapped } from './integrity'
import { deleteExtensionBackup } from './extension-backup'

const DB_NAME = 'code-static-extensions'
const STORE_NAME = 'vsix'
const MAX_VSIX_BYTES = 64 * 1024 * 1024
/** 展開後合計の上限（zip bomb対策） */
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024
const MAX_FILES = 5000

interface StoredFile {
  path: string
  data: ArrayBuffer
}

export interface StoredExtension {
  id: string
  manifest: Record<string, unknown>
  files: StoredFile[]
  installedAt: number
  /** 標準の拡張管理（extensions.json）へ登録済みか。旧方式からの移行判定用。 */
  synced?: boolean
  /** 'node' = mainのみのNode拡張（自前Node実行環境で有効化）。未指定はWeb拡張。 */
  kind?: 'web' | 'node'
  /** 入手元（'gallery'等）。Node拡張の信頼確認・表示用。 */
  source?: string
}

/** Node拡張インストール後の処理（ファイル配置・登録）。node-extensions.tsが設定する。 */
let nodeExtensionHook:
  | ((stored: StoredExtension) => Promise<void>)
  | null = null
export function setNodeExtensionHook(
  hook: (stored: StoredExtension) => Promise<void>
): void {
  nodeExtensionHook = hook
}

let nodeExtensionUninstallHook: ((id: string) => Promise<void>) | null = null
export function setNodeExtensionUninstallHook(
  hook: (id: string) => Promise<void>
): void {
  nodeExtensionUninstallHook = hook
}

/** 保存済みVSIX拡張の一覧（Node拡張ホストの起動時登録用）。 */
export async function listStoredExtensions(): Promise<StoredExtension[]> {
  return (
    (await idb<StoredExtension[]>('readonly', (store) => store.getAll())) ??
    []
  )
}

export async function getStoredExtension(
  id: string
): Promise<StoredExtension | undefined> {
  return idb<StoredExtension | undefined>('readonly', (store) =>
    store.get(id)
  ).catch(() => undefined)
}

export async function putStoredExtension(
  stored: StoredExtension
): Promise<void> {
  await idb('readwrite', (store) => store.put(stored))
}

let swHandlerInstalled = false

/** SW配信する拡張ファイルのベースURL（locationとして登録する）。 */
function extensionLocationUrl(id: string): string {
  return new URL(`vsix-files/${encodeURIComponent(id)}`, window.location.href)
    .href
}

/**
 * SWからのファイル問い合わせに応答する。
 * 拡張ファイルは同一オリジンの vsix-files/<id>/<path> で配信する
 * （blob URLは拡張ホストiframeからfetchできないため）。
 */
function installSwReadHandler(): void {
  if (swHandlerInstalled || !('serviceWorker' in navigator)) return
  swHandlerInstalled = true
  navigator.serviceWorker.addEventListener('message', (event) => {
    // 送信元がこのオリジンのSWであることを確認する（同一オリジンの
    // プレビューコンテンツ等からの偽装メッセージに応答しない）
    const source = event.source as ServiceWorker | null
    if (
      source == null ||
      typeof source.scriptURL !== 'string' ||
      !source.scriptURL.startsWith(`${window.location.origin}/`)
    ) {
      return
    }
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

async function inflate(
  data: Uint8Array,
  maxBytes: number
): Promise<Uint8Array> {
  return decompressCapped(data, 'deflate-raw', maxBytes, t('vsix.zipLabel'))
}

interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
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
  if (eocd < 0) throw new Error(t('vsix.zipUnreadable'))
  const count = view.getUint16(eocd + 10, true)
  let offset = view.getUint32(eocd + 16, true)
  const entries: ZipEntry[] = []
  const decoder = new TextDecoder()
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error(t('vsix.zipCentralBroken'))
    }
    const method = view.getUint16(offset + 10, true)
    const compressedSize = view.getUint32(offset + 20, true)
    const uncompressedSize = view.getUint32(offset + 24, true)
    const nameLength = view.getUint16(offset + 28, true)
    const extraLength = view.getUint16(offset + 30, true)
    const commentLength = view.getUint16(offset + 32, true)
    const localHeaderOffset = view.getUint32(offset + 42, true)
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLength))
    entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

export interface ExtractZipOptions {
  maxFiles?: number
  /** 展開後合計バイト上限（ストリーム累計で打ち切る） */
  maxTotalBytes?: number
}

export async function extractZip(
  bytes: Uint8Array,
  options: ExtractZipOptions = {}
): Promise<Map<string, Uint8Array>> {
  const maxFiles = options.maxFiles ?? MAX_FILES
  const maxTotalBytes = options.maxTotalBytes ?? MAX_EXTRACTED_BYTES
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const files = new Map<string, Uint8Array>()
  let total = 0
  for (const entry of parseZipEntries(bytes)) {
    if (entry.name.endsWith('/')) continue
    if (files.size >= maxFiles) {
      throw new Error(t('vsix.tooManyFiles', { max: maxFiles }))
    }
    if (files.has(entry.name)) {
      throw new Error(t('vsix.duplicateFile', { name: entry.name }))
    }
    // 宣言サイズの時点で上限を超えるものは展開前に拒否する
    // （宣言が嘘の場合も下のストリーム累計で打ち切る）
    if (
      entry.uncompressedSize !== 0xffffffff &&
      total + entry.uncompressedSize > maxTotalBytes
    ) {
      throw new Error(t('vsix.extractedTooLarge', { max: maxTotalBytes }))
    }
    const offset = entry.localHeaderOffset
    if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) {
      throw new Error(t('vsix.zipLocalBroken', { name: entry.name }))
    }
    const nameLength = view.getUint16(offset + 26, true)
    const extraLength = view.getUint16(offset + 28, true)
    const dataStart = offset + 30 + nameLength + extraLength
    if (dataStart + entry.compressedSize > bytes.length) {
      throw new Error(t('vsix.zipDataBroken', { name: entry.name }))
    }
    const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize)
    let data: Uint8Array
    if (entry.method === 0) {
      data = new Uint8Array(compressed)
    } else if (entry.method === 8) {
      data = await inflate(compressed, maxTotalBytes - total)
    } else {
      throw new Error(
        t('vsix.unsupportedMethod', { method: entry.method, name: entry.name })
      )
    }
    total += data.length
    if (total > maxTotalBytes) {
      throw new Error(t('vsix.extractedTooLarge', { max: maxTotalBytes }))
    }
    files.set(entry.name, data)
  }
  return files
}

export interface ZipEntryInfo {
  name: string
  uncompressedSize: number
}

/**
 * zip内ファイルの一覧だけを返す（展開しない）。
 * ギャラリー拡張のファイル列挙（gallery-offline.ts）用。
 */
export function listZipEntries(bytes: Uint8Array): ZipEntryInfo[] {
  return parseZipEntries(bytes)
    .filter((entry) => !entry.name.endsWith('/'))
    .map((entry) => ({
      name: entry.name,
      uncompressedSize: entry.uncompressedSize
    }))
}

// --- 検証と登録 ---


export function extensionKindOf(
  manifest: Record<string, unknown>
): 'web' | 'node' {
  return typeof manifest.browser !== 'string' &&
    typeof manifest.main === 'string'
    ? 'node'
    : 'web'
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
    throw new Error(t('vsix.manifestMissingFields'))
  }
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(publisher) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name) ||
    !/^[0-9]+\.[0-9]+\.[0-9]+/.test(version)
  ) {
    throw new Error(t('vsix.manifestBadFormat'))
  }
  return `${publisher}.${name}`
}

/**
 * 標準の拡張管理サービスへユーザー拡張として登録する。
 * locationはSW配信URLで、manifest取得も拡張ホストの読み込みも
 * vsix-files/<id>/<path> 経由になる。
 */
async function registerAsUserExtension(id: string): Promise<void> {
  installSwReadHandler()
  const { getService, IWorkbenchExtensionManagementService } = await import(
    '@codingame/monaco-vscode-api/services'
  )
  const management = await getService(IWorkbenchExtensionManagementService)
  await management.installFromLocation(
    vscode.Uri.parse(extensionLocationUrl(id))
  )
}

/** 旧方式（内蔵扱い）で保存済みのVSIXをユーザー拡張へ移行する。起動後に呼ぶ。 */
export async function syncInstalledVsixExtensions(): Promise<void> {
  installSwReadHandler()
  const all =
    (await idb<StoredExtension[]>('readonly', (store) => store.getAll())) ?? []
  for (const stored of all) {
    if (stored.synced || stored.kind === 'node') continue
    try {
      await registerAsUserExtension(stored.id)
      stored.synced = true
      await idb('readwrite', (store) => store.put(stored))
    } catch (e) {
      console.warn(`VSIX拡張の移行に失敗 (${stored.id}):`, e)
    }
  }
}

async function installFromBytes(
  api: typeof vscode,
  bytes: Uint8Array,
  sourceName: string,
  options: { confirmTrust?: boolean; source?: string } = {}
): Promise<void> {
  if (bytes.length > MAX_VSIX_BYTES) {
    throw new Error(
      t('vsix.tooLarge', { maxMb: MAX_VSIX_BYTES / 1024 / 1024 })
    )
  }
  const extracted = await extractZip(bytes)
  const manifestBytes = extracted.get('extension/package.json')
  if (manifestBytes == null) {
    throw new Error(t('vsix.noManifest'))
  }
  const manifest = parseJsonRecord(
    new TextDecoder().decode(manifestBytes)
  )
  if (manifest == null) {
    throw new Error(t('vsix.manifestNotObject'))
  }
  const id = validateManifest(manifest)
  // ID衝突: 内蔵・ギャラリー由来の同ID拡張をVSIXで上書きしない。
  // 既にVSIXで入れた同IDの再インストール（更新）のみ許可する
  const existing = await idb<StoredExtension | undefined>('readonly', (store) =>
    store.get(id)
  ).catch(() => undefined)
  if (existing == null && api.extensions.getExtension(id) != null) {
    throw new Error(
      t('vsix.idConflict', { id })
    )
  }
  if (options.confirmTrust !== false) {
    const displayName =
      typeof manifest.displayName === 'string' ? manifest.displayName : id
    const choice = await api.window.showWarningMessage(
      t('vsix.installConfirm', {
        displayName,
        id,
        version: String(manifest.version),
        source: sourceName,
        overwrite:
          (existing != null
            ? t('vsix.overwriteNote', {
                version: String(existing.manifest.version)
              })
            : '') +
          (extensionKindOf(manifest) === 'node'
            ? t('vsix.nodeExtensionNote')
            : '')
      }),
      { modal: true },
      t('vsix.install')
    )
    if (choice !== t('vsix.install')) {
      throw new Error(t('vsix.installCancelled'))
    }
  }
  const files: StoredFile[] = []
  for (const [name, data] of extracted) {
    if (!name.startsWith('extension/')) continue
    const path = name.slice('extension/'.length)
    if (
      path === '' ||
      path.startsWith('/') ||
      path.includes('\\') ||
      path.split('/').some((part) => part === '..' || part === '')
    ) {
      continue
    }
    files.push({
      path,
      data: data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer
    })
  }
  const kind = extensionKindOf(manifest)
  const stored: StoredExtension = {
    id,
    manifest,
    files,
    installedAt: Date.now(),
    synced: false,
    kind,
    source: options.source
  }
  await idb('readwrite', (store) => store.put(stored))
  if (kind === 'node') {
    // Node拡張は標準の拡張管理へ登録せず、自前Node実行環境の
    // ホスト（node-extensions.ts）がmanifest登録と有効化を担う
    if (nodeExtensionHook == null) {
      throw new Error(t('vsix.nodeHostUnavailable', { id }))
    }
    await nodeExtensionHook(stored)
  } else {
    await registerAsUserExtension(id)
  }
  stored.synced = true
  await idb('readwrite', (store) => store.put(stored))
  const displayName =
    typeof manifest.displayName === 'string' ? manifest.displayName : id
  void api.window
    .showInformationMessage(
      t('vsix.installed', {
        displayName,
        id,
        version: String(manifest.version),
        source: sourceName
      }),
      t('common.reloadNow')
    )
    .then((action) => {
      if (action === t('common.reloadNow')) window.location.reload()
    })
}

/**
 * ファイル（.vsixカスタムエディタ）からインストールする。
 * 信頼確認・web拡張判定・ID衝突判定は手動インストールと共通。
 */
export async function installVsixFromFile(
  api: typeof vscode,
  bytes: Uint8Array,
  sourceName: string
): Promise<void> {
  await installFromBytes(api, bytes, sourceName)
}

/** ギャラリー経由で取得したVSIXをインストールする（信頼確認は呼び出し側）。 */
export async function installVsixFromGallery(
  api: typeof vscode,
  bytes: Uint8Array,
  sourceName: string
): Promise<void> {
  await installFromBytes(api, bytes, sourceName, {
    confirmTrust: false,
    source: 'gallery'
  })
}

/** 検証用: バイト列から直接インストールする。 */
export async function installVsixBytes(
  api: typeof vscode,
  bytes: Uint8Array
): Promise<void> {
  await installFromBytes(api, bytes, 'test', { confirmTrust: false })
}

/**
 * 起動時（workbench初期化前）: SWのファイル問い合わせハンドラだけ用意する。
 * 拡張自体はextensions.jsonの記録からスキャナが読み込むため、
 * ここでの登録は不要（旧方式分の移行は初期化後のsyncで行う）。
 */
export async function loadInstalledVsixExtensions(): Promise<void> {
  installSwReadHandler()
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
    if (file.size > MAX_VSIX_BYTES) {
      throw new Error(
      t('vsix.tooLarge', { maxMb: MAX_VSIX_BYTES / 1024 / 1024 })
    )
    }
    await installFromBytes(api, new Uint8Array(await file.arrayBuffer()), file.name)
  } catch (e) {
    await api.window.showErrorMessage(
      t('vsix.installFailed', {
        detail: e instanceof Error ? e.message : String(e)
      })
    )
  }
}

export async function installVsixFromUrlCommand(api: typeof vscode): Promise<void> {
  const url = await api.window.showInputBox({
    title: t('vsix.urlTitle'),
    prompt: t('vsix.urlPrompt'),
    ignoreFocusOut: true
  })
  if (!url) return
  try {
    const parsed = new URL(url)
    const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(
      parsed.hostname
    )
    if (
      parsed.protocol !== 'https:' &&
      !(parsed.protocol === 'http:' && isLocalhost)
    ) {
      throw new Error(t('vsix.urlHttps'))
    }
    const bytes = await fetchBytesCapped(url, MAX_VSIX_BYTES, 'VSIX')
    await installFromBytes(api, bytes, url)
  } catch (e) {
    await api.window.showErrorMessage(
      t('vsix.installFailed', {
        detail: e instanceof Error ? e.message : String(e)
      })
    )
  }
}

/** 検証用・内部用: ID指定でアンインストールする。 */
export async function uninstallVsixById(id: string): Promise<void> {
  // 保存時のID表記と大文字小文字が違う場合があるため実キーへ寄せる
  const stored = (await listStoredExtensions().catch(() => [])).find(
    (entry) => entry.id.toLowerCase() === id.toLowerCase()
  )
  const storedId = stored?.id ?? id
  // Node拡張は実行中ホストの停止と展開ファイル削除も行う
  await nodeExtensionUninstallHook?.(storedId).catch((e) =>
    console.warn(`Node拡張の後始末に失敗 (${id}):`, e)
  )
  await idb('readwrite', (store) => store.delete(storedId))
  // gallery記録バックアップも消す（残ると起動時の復旧で再登録される）
  await deleteExtensionBackup(id).catch(() => {})
  // 標準の拡張管理側の記録（extensions.json）も消す
  try {
    const {
      getService,
      IWebExtensionsScannerService,
      IUserDataProfileService
    } = await import('@codingame/monaco-vscode-api/services')
    const [scanner, profile] = await Promise.all([
      getService(IWebExtensionsScannerService),
      getService(IUserDataProfileService)
    ])
    const profileLocation = profile.currentProfile.extensionsResource
    const installed = await scanner.scanUserExtensions(profileLocation)
    const target = installed.find(
      (e) => e.identifier.id.toLowerCase() === id.toLowerCase()
    )
    if (target) await scanner.removeExtension(target, profileLocation)
  } catch (e) {
    console.warn(`VSIX拡張の登録解除に失敗 (${id}):`, e)
  }
}

export async function uninstallVsixCommand(api: typeof vscode): Promise<void> {
  const all = (await idb<StoredExtension[]>('readonly', (store) =>
    store.getAll()
  )) ?? []
  if (all.length === 0) {
    await api.window.showInformationMessage(
      t('vsix.noneInstalled')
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
    { title: t('vsix.pickUninstall') }
  )
  if (picked == null) return
  await uninstallVsixById(picked.id)
  void api.window
    .showInformationMessage(
      t('vsix.uninstalled', { label: picked.label }),
      t('common.reloadNow')
    )
    .then((action) => {
      if (action === t('common.reloadNow')) window.location.reload()
    })
}
