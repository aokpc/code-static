// デバッグ用ログと状態表示。
//
// 実機（特にモバイル）ではコンソールが見られないため、拡張機能の
// インストール記録まわり等の状態をIDE内の出力パネル（「Browser IDE
// Debug」チャンネル）に出し、コマンド一発で一括表示＋クリップボード
// コピーできるようにする。設定 browser-ide.debug.enabled（既定true）
// で自動ログを止められる（コマンド自体は常に使える）。
//
// あわせて、gallery（Open VSX）経由で入れた拡張の記録を自前の
// IndexedDBへバックアップし、起動時に標準記録（extensions.json）から
// 消えていたら再登録する。VSIX経由はvsix.ts側に同等の仕組みがある。
import * as vscode from 'vscode'
import { getLspStates } from './lsp'
import { getPreviewServerApi } from './preview-server'
import { getToolWorkerStates } from './tools'

const CHANNEL_NAME = 'Browser IDE Debug'
const MAX_LOG_LINES = 500

let channel: vscode.OutputChannel | null = null
const logLines: string[] = []

function isDebugEnabled(): boolean {
  return vscode.workspace
    .getConfiguration('browser-ide.debug')
    .get<boolean>('enabled', true)
}

/** デバッグログを出力パネルとコンソールへ出す（設定で無効化可）。 */
export function debugLog(message: string): void {
  const line = `[${new Date().toISOString()}] ${message}`
  logLines.push(line)
  if (logLines.length > MAX_LOG_LINES) logLines.splice(0, logLines.length - MAX_LOG_LINES)
  console.info(`[browser-ide] ${message}`)
  if (!isDebugEnabled()) return
  channel ??= vscode.window.createOutputChannel(CHANNEL_NAME)
  channel.appendLine(line)
}

// --- インストール記録（extensions.json）の読み取り ---

interface ExtensionRecord {
  id: string
  version: string
  location: string
  hasManifest: boolean
  source: string
}

function idbGetAll(
  dbName: string,
  storeName: string
): Promise<{ keys: IDBValidKey[]; values: unknown[] }> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(storeName)) {
        db.close()
        resolve({ keys: [], values: [] })
        return
      }
      const tx = db.transaction(storeName, 'readonly')
      const store = tx.objectStore(storeName)
      const keysRequest = store.getAllKeys()
      const valuesRequest = store.getAll()
      tx.oncomplete = () => {
        db.close()
        resolve({ keys: keysRequest.result, values: valuesRequest.result })
      }
      tx.onerror = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}

function decodeStoredValue(value: unknown): string {
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(value)
  if (value != null && typeof value === 'object') {
    return new TextDecoder().decode(
      new Uint8Array(Object.values(value as Record<string, number>))
    )
  }
  return String(value ?? '')
}

/**
 * 標準の拡張管理が書くインストール記録
 * （vscode-userdata:/User/extensions.json、IndexedDB内）を読む。
 * 記録が無い場合は空配列、読めない場合は例外。
 */
export async function readExtensionRecords(): Promise<ExtensionRecord[]> {
  const { keys, values } = await idbGetAll('vscode-web-db', 'vscode-userdata-store')
  const index = keys.findIndex((key) => String(key).endsWith('/extensions.json'))
  if (index < 0) return []
  const parsed = JSON.parse(decodeStoredValue(values[index])) as Array<{
    identifier?: { id?: string }
    version?: string
    location?: { scheme?: string; authority?: string; path?: string }
    manifest?: unknown
    metadata?: { source?: string }
  }>
  if (!Array.isArray(parsed)) return []
  return parsed.map((entry) => {
    const loc = entry.location ?? {}
    const location =
      loc.scheme != null
        ? `${loc.scheme}://${loc.authority ?? ''}${loc.path ?? ''}`
        : '(不明)'
    return {
      id: entry.identifier?.id ?? '(不明)',
      version: entry.version ?? '(不明)',
      location,
      hasManifest: entry.manifest != null,
      source: entry.metadata?.source ?? '(記録なし)'
    }
  })
}

// --- gallery拡張記録のバックアップと復旧 ---

const BACKUP_DB = 'browser-ide-gallery-backup'
const BACKUP_STORE = 'extensions'

interface BackupEntry {
  id: string
  version: string
  location: string
  savedAt: number
}

function backupDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(BACKUP_DB, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(BACKUP_STORE, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function backupPut(entry: BackupEntry): Promise<void> {
  const db = await backupDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readwrite')
      tx.objectStore(BACKUP_STORE).put(entry)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function backupDelete(id: string): Promise<void> {
  const db = await backupDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readwrite')
      tx.objectStore(BACKUP_STORE).delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function backupAll(): Promise<BackupEntry[]> {
  // idbGetAllで開くとストア無しの空DBが作られて以後のputが失敗するため、
  // 必ずbackupDb（onupgradeneededでストア作成）経由で開く
  const db = await backupDb().catch(() => null)
  if (db == null) return []
  try {
    return await new Promise<BackupEntry[]>((resolve, reject) => {
      const tx = db.transaction(BACKUP_STORE, 'readonly')
      const request = tx.objectStore(BACKUP_STORE).getAll()
      request.onsuccess = () => resolve(request.result as BackupEntry[])
      request.onerror = () => reject(request.error)
    })
  } catch {
    return []
  } finally {
    db.close()
  }
}

/** VSIX手動インストール分はvsix.tsが復旧するため、バックアップ対象外。 */
function isVsixLocation(location: string): boolean {
  return location.includes('/vsix-files/')
}

/**
 * 現在のインストール記録をバックアップへ写し、記録から消えている
 * バックアップ分があれば再登録する。起動時とインストール完了時に呼ぶ。
 */
export async function syncExtensionBackup(
  api: typeof vscode = vscode
): Promise<void> {
  const records = await readExtensionRecords().catch((e) => {
    debugLog(`拡張機能: インストール記録の読み取りに失敗: ${String(e)}`)
    return [] as ExtensionRecord[]
  })
  const recordIds = new Set(records.map((r) => r.id.toLowerCase()))
  for (const record of records) {
    if (isVsixLocation(record.location)) continue
    await backupPut({
      id: record.id,
      version: record.version,
      location: record.location,
      savedAt: Date.now()
    }).catch(() => {})
  }
  const backups = await backupAll()
  for (const backup of backups) {
    if (recordIds.has(backup.id.toLowerCase())) continue
    // 記録から消えている: locationから再登録して復旧する
    debugLog(
      `拡張機能: 記録に無い ${backup.id}@${backup.version} を再登録します (${backup.location})`
    )
    try {
      const { getService, IWorkbenchExtensionManagementService } = await import(
        '@codingame/monaco-vscode-api/services'
      )
      const management = await getService(IWorkbenchExtensionManagementService)
      await management.installFromLocation(api.Uri.parse(backup.location))
      debugLog(`拡張機能: ${backup.id} の再登録に成功しました`)
      void api.window.showInformationMessage(
        `拡張機能「${backup.id}」のインストール記録が消えていたため再登録しました。反映にはリロードが必要な場合があります。`,
        '今すぐリロード'
      ).then((action) => {
        if (action === '今すぐリロード') window.location.reload()
      })
    } catch (e) {
      debugLog(`拡張機能: ${backup.id} の再登録に失敗: ${String(e)}`)
    }
  }
}

/**
 * 拡張管理サービスのイベントを購読してデバッグログへ出す。
 * インストール開始・完了（失敗含む）・アンインストールが対象。
 */
export async function watchExtensionManagement(): Promise<vscode.Disposable[]> {
  const disposables: vscode.Disposable[] = []
  try {
    const { getService, IWorkbenchExtensionManagementService } = await import(
      '@codingame/monaco-vscode-api/services'
    )
    const management = (await getService(
      IWorkbenchExtensionManagementService
    )) as unknown as {
      onInstallExtension?: (
        listener: (e: { identifier: { id: string } }) => void
      ) => vscode.Disposable
      onDidInstallExtensions?: (
        listener: (
          results: Array<{
            identifier: { id: string }
            local?: unknown
            error?: unknown
          }>
        ) => void
      ) => vscode.Disposable
      onDidUninstallExtension?: (
        listener: (e: { identifier: { id: string }; error?: unknown }) => void
      ) => vscode.Disposable
    }
    if (management.onInstallExtension) {
      disposables.push(
        management.onInstallExtension((e) =>
          debugLog(`拡張機能: インストール開始 ${e.identifier.id}`)
        )
      )
    }
    if (management.onDidInstallExtensions) {
      disposables.push(
        management.onDidInstallExtensions((results) => {
          for (const result of results) {
            if (result.error != null) {
              debugLog(
                `拡張機能: インストール失敗 ${result.identifier.id}: ${String(result.error)}`
              )
            } else {
              debugLog(`拡張機能: インストール完了 ${result.identifier.id}`)
            }
          }
          void syncExtensionBackup().catch(() => {})
        })
      )
    }
    if (management.onDidUninstallExtension) {
      disposables.push(
        management.onDidUninstallExtension((e) => {
          debugLog(
            `拡張機能: アンインストール ${e.identifier.id}${e.error != null ? ` (失敗: ${String(e.error)})` : ''}`
          )
          if (e.error == null) void backupDelete(e.identifier.id).catch(() => {})
        })
      )
    }
  } catch (e) {
    debugLog(`拡張機能: 管理サービスの購読に失敗: ${String(e)}`)
  }
  return disposables
}

// --- デバッグ情報の一括表示 ---

async function collectDebugInfo(
  builtinStates: Array<{ id: string; active: boolean }>
): Promise<string> {
  const lines: string[] = []
  const push = (line = ''): void => {
    lines.push(line)
  }
  push(`browser-ide デバッグ情報 (${new Date().toISOString()})`)
  push(`URL: ${window.location.href}`)
  push(`UA: ${navigator.userAgent}`)
  push(
    `viewport: ${window.innerWidth}x${window.innerHeight} (devicePixelRatio=${window.devicePixelRatio})`
  )
  push(`crossOriginIsolated: ${window.crossOriginIsolated}`)
  push(`SharedArrayBuffer: ${typeof SharedArrayBuffer !== 'undefined'}`)
  push(`online: ${navigator.onLine}`)

  // Service Worker
  try {
    const registration = await navigator.serviceWorker?.getRegistration()
    push(
      `ServiceWorker: controller=${!!navigator.serviceWorker?.controller} ` +
        `scope=${registration?.scope ?? '(なし)'} ` +
        `active=${registration?.active?.state ?? '-'} ` +
        `waiting=${registration?.waiting?.state ?? '-'} ` +
        `installing=${registration?.installing?.state ?? '-'}`
    )
  } catch (e) {
    push(`ServiceWorker: 取得失敗 ${String(e)}`)
  }

  // ストレージ
  try {
    const estimate = await navigator.storage?.estimate()
    const persisted = await navigator.storage?.persisted()
    push(
      `Storage: usage=${estimate?.usage ?? '?'} quota=${estimate?.quota ?? '?'} persisted=${persisted}`
    )
  } catch (e) {
    push(`Storage: 取得失敗 ${String(e)}`)
  }

  // 拡張機能
  push('')
  push('[拡張機能]')
  push(
    `vscode.extensions.all (${vscode.extensions.all.length}): ` +
      vscode.extensions.all.map((e) => e.id).join(', ')
  )
  try {
    const records = await readExtensionRecords()
    push(`インストール記録 extensions.json (${records.length}件):`)
    for (const record of records) {
      push(
        `  - ${record.id}@${record.version} source=${record.source} ` +
          `manifest=${record.hasManifest ? 'あり' : 'なし'} location=${record.location}`
      )
    }
  } catch (e) {
    push(`インストール記録の読み取りに失敗: ${String(e)}`)
  }
  const backups = await backupAll()
  push(
    `gallery記録バックアップ (${backups.length}件): ` +
      backups.map((b) => `${b.id}@${b.version}`).join(', ')
  )
  push(
    '内蔵拡張: ' +
      builtinStates.map((s) => `${s.id}=${s.active ? 'active' : 'inactive'}`).join(', ')
  )

  // サブシステム
  push('')
  push('[サブシステム]')
  push(`実行Worker: ${JSON.stringify(getToolWorkerStates())}`)
  push(`LSP: ${JSON.stringify(getLspStates())}`)
  const previewApi = getPreviewServerApi()
  push(
    `プレビュー配信: ${
      previewApi == null
        ? '(preview-server拡張が無効)'
        : JSON.stringify(previewApi.list().map((s) => `${s.root} -> ${s.url}`))
    }`
  )
  try {
    const collab = await import('./collab')
    push(`共同編集: ${collab.collabActive() ? '実行中' : '停止中'}`)
  } catch {
    push('共同編集: (未ロード)')
  }

  push('')
  push('[最近のデバッグログ]')
  push(...logLines.slice(-50))
  return lines.join('\n')
}

/** 「Browser IDE: デバッグ情報を表示」コマンド本体。 */
export async function showDebugInfoCommand(
  api: typeof vscode,
  builtinStates: Array<{ id: string; active: boolean }>
): Promise<void> {
  const text = await collectDebugInfo(builtinStates)
  channel ??= api.window.createOutputChannel(CHANNEL_NAME)
  channel.appendLine('')
  channel.appendLine(text)
  channel.show(true)
  try {
    await api.env.clipboard.writeText(text)
    void api.window.showInformationMessage(
      'デバッグ情報を出力パネルに表示し、クリップボードへコピーしました。'
    )
  } catch {
    void api.window.showInformationMessage(
      'デバッグ情報を出力パネルに表示しました（クリップボードコピーに失敗）。'
    )
  }
}

/** 起動時の拡張機能状態ログ（記録と実行中一覧の突き合わせ）。 */
export async function logExtensionStateOnStartup(): Promise<void> {
  try {
    const records = await readExtensionRecords()
    debugLog(
      `拡張機能: 起動時インストール記録 ${records.length}件` +
        (records.length > 0
          ? ` (${records.map((r) => `${r.id}@${r.version}`).join(', ')})`
          : '')
    )
    const running = new Set(
      vscode.extensions.all.map((e) => e.id.toLowerCase())
    )
    for (const record of records) {
      if (!running.has(record.id.toLowerCase())) {
        debugLog(
          `拡張機能: 記録にある ${record.id} が実行中一覧にありません (location=${record.location})`
        )
      }
    }
  } catch (e) {
    debugLog(`拡張機能: 起動時状態の取得に失敗: ${String(e)}`)
  }
}
