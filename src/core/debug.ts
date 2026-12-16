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
import { t } from '../i18n'
import { isRecord } from './validate'
import * as vscode from 'vscode'
import { getClangdDiagnostics, getLspStates } from '../lsp'
import { sharedMemoryProbe } from '../shell/stdin-channel'
import { getPreviewServerApi } from '../preview/preview-server'
import { getToolWorkerStates } from '../shell/tools'
import { refreshHomeBackendInfo } from './avfs-home'

const CHANNEL_NAME = 'Browser IDE Debug'
const MAX_LOG_LINES = 500

let channel: vscode.OutputChannel | null = null
const logLines: string[] = []

/**
 * デバッグ情報はクリップボードへコピーされ共有される前提のため、
 * 能力を持つURL要素を伏せる: 招待リンクのルーム名・パスワード
 * （#collab=...&pwd=...）とプレビューセッションID（知る者は閲覧可能）。
 */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.hash) {
      const params = new URLSearchParams(url.hash.replace(/^#/, ''))
      let changed = false
      for (const key of ['pwd', 'password', 'collab', 'import']) {
        if (params.has(key)) {
          params.set(key, '(伏字)')
          changed = true
        }
      }
      url.hash = changed ? params.toString() : '(伏字)'
    }
    url.pathname = url.pathname.replace(
      /(\/preview\/)[A-Za-z0-9_-]+/g,
      '$1(伏字)'
    )
    for (const key of ['pwd', 'password', 'token']) {
      if (url.searchParams.has(key)) url.searchParams.set(key, '(伏字)')
    }
    return url.href
  } catch {
    return '(URL解析不可)'
  }
}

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
  const parsed: unknown = JSON.parse(decodeStoredValue(values[index]))
  if (!Array.isArray(parsed)) return []
  return parsed.filter(isRecord).map((rawEntry) => {
    const entry = rawEntry as {
      identifier?: { id?: string }
      version?: string
      location?: { scheme?: string; authority?: string; path?: string }
      manifest?: unknown
      metadata?: { source?: string }
    }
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
        t('debug.reregistered', { id: backup.id }),
        t('common.reloadNow')
      ).then((action) => {
        if (action === t('common.reloadNow')) window.location.reload()
      })
    } catch (e) {
      debugLog(`拡張機能: ${backup.id} の再登録に失敗: ${String(e)}`)
    }
  }
}

// --- workbench側の登録・有効化状態 ---
//
// vscode.extensions.all は「同一拡張ホストで動く拡張」しか含まない
// （内蔵拡張はメインスレッド、gallery拡張はWeb Worker拡張ホスト）。
// そのため gallery拡張が有効化されていても extensions.all には現れず、
// 以前の起動時チェックは誤って「実行中一覧にありません」と出していた。
// 登録・有効化の判定は workbench の IExtensionService で行う。

interface ExtensionServiceLike {
  extensions: ReadonlyArray<{ identifier: { value: string } }>
  whenInstalledExtensionsRegistered(): Promise<boolean>
  getExtensionsStatus(): Record<
    string,
    {
      activationStarted: boolean
      activationTimes?: { codeLoadingTime: number; activateCallTime: number; activateResolvedTime: number }
      runtimeErrors: Error[]
    }
  >
  onDidChangeExtensionsStatus: (
    listener: (ids: Array<{ value: string }>) => void
  ) => vscode.Disposable
  onDidChangeExtensions: (
    listener: (e: {
      added: ReadonlyArray<{ identifier: { value: string } }>
      removed: ReadonlyArray<{ identifier: { value: string } }>
    }) => void
  ) => vscode.Disposable
}

async function getExtensionService(): Promise<ExtensionServiceLike | null> {
  try {
    const { getService, IExtensionService } = await import(
      '@codingame/monaco-vscode-api/services'
    )
    return (await getService(IExtensionService)) as unknown as ExtensionServiceLike
  } catch {
    return null
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
  ])
}

/** 記録にある拡張の登録・有効化状態を1行で表す。 */
function describeExtensionState(
  service: ExtensionServiceLike | null,
  id: string
): string {
  if (service == null) return '登録状態不明（IExtensionService取得失敗）'
  const registered = service.extensions.some(
    (e) => e.identifier.value.toLowerCase() === id.toLowerCase()
  )
  if (!registered) return 'workbench未登録（読み込み失敗の可能性）'
  const status = Object.entries(service.getExtensionsStatus()).find(
    ([key]) => key.toLowerCase() === id.toLowerCase()
  )?.[1]
  if (status == null) return '登録済み・有効化状態不明'
  if (status.runtimeErrors.length > 0) {
    return `登録済み・実行時エラー: ${status.runtimeErrors.map((e) => String(e)).join(' | ')}`
  }
  if (status.activationTimes != null) return '登録済み・有効化済み'
  if (status.activationStarted) return '登録済み・有効化中'
  return '登録済み・未有効化（activationEvents待ちの可能性）'
}

/**
 * インストール完了後、記録がIndexedDBへ保存されたことを確認して
 * バックアップへ写す。保存は非同期のため、完了イベント直後に
 * 読むとまだ書かれていない場合がある（そのままタブを閉じると
 * 記録もバックアップも残らない）。最大15秒ポーリングする。
 */
async function confirmRecordSaved(id: string): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const records = await readExtensionRecords().catch(() => [])
    const record = records.find((r) => r.id.toLowerCase() === id.toLowerCase())
    if (record != null) {
      debugLog(
        `拡張機能: 記録保存を確認 ${record.id}@${record.version} (記録${records.length}件, location=${record.location})`
      )
      if (!isVsixLocation(record.location)) {
        await backupPut({
          id: record.id,
          version: record.version,
          location: record.location,
          savedAt: Date.now()
        }).catch((e) => debugLog(`拡張機能: バックアップ保存に失敗: ${String(e)}`))
        const backups = await backupAll()
        debugLog(`拡張機能: バックアップ保存済み（${backups.length}件）`)
      }
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  debugLog(
    `拡張機能: 警告 ${id} のインストール完了後15秒経っても記録が保存されていません`
  )
}

/**
 * ストレージの永続化を要求する（eviction対策）。
 * /home実体（OPFS/IndexedDB）・設定・拡張記録を守るため、
 * 起動時に一度要求して結果をログへ出す。
 */
export async function requestStoragePersistence(): Promise<void> {
  try {
    if (navigator.storage?.persist == null) return
    const already = await navigator.storage.persisted()
    if (already) {
      debugLog('ストレージ: 永続化済み')
      return
    }
    const granted = await navigator.storage.persist()
    debugLog(
      `ストレージ: 永続化要求の結果=${granted ? '許可' : '不許可（容量逼迫時にデータが消える可能性）'}`
    )
  } catch (e) {
    debugLog(`ストレージ: 永続化要求に失敗: ${String(e)}`)
  }
}

/**
 * 拡張管理サービスのイベントを購読してデバッグログへ出す。
 * インストール開始・完了（失敗含む）・アンインストール・有効化が対象。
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
              void confirmRecordSaved(result.identifier.id).catch(() => {})
            }
          }
          void syncExtensionBackup().catch(() => {})
        })
      )
    }
    // 有効化試行と失敗理由をログへ出す（ユーザー拡張のみ。内蔵は対象外）
    const service = await getExtensionService()
    if (service != null) {
      const loggedActivated = new Set<string>()
      disposables.push(
        service.onDidChangeExtensionsStatus((ids) => {
          const statuses = service.getExtensionsStatus()
          for (const id of ids) {
            if (id.value.startsWith('browser-ide.')) continue
            const status = statuses[id.value]
            if (status == null) continue
            if (status.runtimeErrors.length > 0) {
              debugLog(
                `拡張機能: ${id.value} 実行時エラー: ${status.runtimeErrors.map((e) => String(e)).join(' | ')}`
              )
            } else if (
              status.activationTimes != null &&
              !loggedActivated.has(id.value)
            ) {
              loggedActivated.add(id.value)
              debugLog(`拡張機能: ${id.value} 有効化完了`)
            } else if (status.activationStarted && !loggedActivated.has(id.value)) {
              debugLog(`拡張機能: ${id.value} 有効化開始`)
            }
          }
        })
      )
      disposables.push(
        service.onDidChangeExtensions((e) => {
          for (const added of e.added) {
            if (added.identifier.value.startsWith('browser-ide.')) continue
            debugLog(`拡張機能: ${added.identifier.value} がworkbenchへ登録されました`)
          }
          for (const removed of e.removed) {
            if (removed.identifier.value.startsWith('browser-ide.')) continue
            debugLog(`拡張機能: ${removed.identifier.value} がworkbenchから外れました`)
          }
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
  push(`URL: ${redactUrl(window.location.href)}`)
  push(`UA: ${navigator.userAgent}`)
  push(
    `viewport: ${window.innerWidth}x${window.innerHeight} (devicePixelRatio=${window.devicePixelRatio})`
  )
  push(`crossOriginIsolated: ${window.crossOriginIsolated}`)
  push(`SharedArrayBuffer: ${typeof SharedArrayBuffer !== 'undefined'}`)
  push(`共有メモリプローブ(メイン): ${JSON.stringify(sharedMemoryProbe())}`)
  push(`clangd診断: ${JSON.stringify(getClangdDiagnostics())}`)
  push(`online: ${navigator.onLine}`)

  // Service Worker（世代・COEPモードまで出す。新SWが効いているかの判別用）
  try {
    const registration = await navigator.serviceWorker?.getRegistration()
    push(
      `ServiceWorker: controller=${!!navigator.serviceWorker?.controller} ` +
        `scope=${registration?.scope ?? '(なし)'} ` +
        `active=${registration?.active?.state ?? '-'} ` +
        `waiting=${registration?.waiting?.state ?? '-'} ` +
        `installing=${registration?.installing?.state ?? '-'}`
    )
    const isWebKit =
      /AppleWebKit/.test(navigator.userAgent) &&
      !/Chrome|Chromium|Edg\//.test(navigator.userAgent)
    push(
      `SW期待COEP: ${isWebKit ? 'require-corp' : 'credentialless'} (WebKit判定=${isWebKit})`
    )
    const querySwInfo = (
      worker: ServiceWorker | null | undefined
    ): Promise<Record<string, unknown> | null> =>
      new Promise((resolve) => {
        if (worker == null) {
          resolve(null)
          return
        }
        const channel = new MessageChannel()
        const timer = setTimeout(() => resolve(null), 1000)
        channel.port1.onmessage = (event) => {
          clearTimeout(timer)
          resolve(event.data as Record<string, unknown>)
        }
        try {
          worker.postMessage({ type: 'browser-ide-sw-info' }, [channel.port2])
        } catch {
          clearTimeout(timer)
          resolve(null)
        }
      })
    const describeWorker = async (
      label: string,
      worker: ServiceWorker | null | undefined
    ): Promise<void> => {
      if (worker == null) return
      const info = await querySwInfo(worker)
      push(
        info == null
          ? `SW情報(${label}): 応答なし（旧世代SWの可能性） state=${worker.state} script=${worker.scriptURL}`
          : `SW情報(${label}): 世代=${String(info.buildVersion)} COEP=${String(info.coep)} ` +
              `WebKit判定=${String(info.isWebKit)} state=${worker.state} script=${worker.scriptURL}`
      )
    }
    await describeWorker('controller', navigator.serviceWorker?.controller)
    if (registration?.active !== navigator.serviceWorker?.controller) {
      await describeWorker('active', registration?.active)
    }
    await describeWorker('waiting', registration?.waiting)
    await describeWorker('installing', registration?.installing)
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
    const home = await refreshHomeBackendInfo()
    push(
      home == null
        ? 'HomeBackend: legacy-indexeddb (browser-ide-home, SAB未対応時の旧経路)'
        : `HomeBackend: requested=${home.requested} actual=${home.actual} ` +
            `fallbackReason=${home.fallbackReason ?? '-'} ` +
            `persisted=${home.persisted} usage=${home.usage ?? '?'} ` +
            `quota=${home.quota ?? '?'} role=${home.role ?? '-'} ` +
            `multiTabShared=${home.multiTabShared}`
    )
  } catch (e) {
    push(`Storage: 取得失敗 ${String(e)}`)
  }

  // Gitトークン（有無のみ。値は出さない）
  try {
    const { gitTokenConfigured } = await import('../git/git')
    push(
      `Git HTTPSトークン: ${(await gitTokenConfigured()) ? '設定済み' : '未設定'}`
    )
  } catch {
    push('Git HTTPSトークン: 取得失敗')
  }

  // 拡張機能
  push('')
  push('[拡張機能]')
  push(
    `vscode.extensions.all (${vscode.extensions.all.length}件、同一拡張ホスト分のみ): ` +
      vscode.extensions.all.map((e) => e.id).join(', ')
  )
  const service = await getExtensionService()
  if (service != null) {
    push(
      `workbench登録済み拡張 (${service.extensions.length}件): ` +
        service.extensions.map((e) => e.identifier.value).join(', ')
    )
  }
  try {
    const records = await readExtensionRecords()
    push(`インストール記録 extensions.json (${records.length}件):`)
    for (const record of records) {
      push(
        `  - ${record.id}@${record.version} source=${record.source} ` +
          `manifest=${record.hasManifest ? 'あり' : 'なし'} ` +
          `状態=${describeExtensionState(service, record.id)} location=${record.location}`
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
        : JSON.stringify(previewApi.list().map((s) => `${s.root} -> ${redactUrl(s.url)}`))
    }`
  )
  try {
    const collab = await import('../collab/collab')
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
      t('debug.infoCopied')
    )
  } catch {
    void api.window.showInformationMessage(
      t('debug.infoShown')
    )
  }
}

/**
 * 起動時の拡張機能状態ログ（記録とworkbench登録状態の突き合わせ）。
 * 登録完了を待ってから判定する。vscode.extensions.all は同一拡張
 * ホスト分しか含まないため使わない（gallery拡張は別ホストで動く）。
 */
export async function logExtensionStateOnStartup(): Promise<void> {
  try {
    const records = await readExtensionRecords()
    const backups = await backupAll()
    debugLog(
      `拡張機能: 起動時インストール記録 ${records.length}件` +
        (records.length > 0
          ? ` (${records.map((r) => `${r.id}@${r.version}`).join(', ')})`
          : '') +
        ` / バックアップ ${backups.length}件`
    )
    if (records.length === 0) return
    const service = await getExtensionService()
    if (service != null) {
      await withTimeout(
        service.whenInstalledExtensionsRegistered().catch(() => false),
        30000
      )
    }
    for (const record of records) {
      debugLog(
        `拡張機能: ${record.id}@${record.version} ${describeExtensionState(service, record.id)} (location=${record.location})`
      )
    }
  } catch (e) {
    debugLog(`拡張機能: 起動時状態の取得に失敗: ${String(e)}`)
  }
}
