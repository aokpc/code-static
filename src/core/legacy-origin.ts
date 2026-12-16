// オリジンに応じた起動時案内通知。
//
// - 旧バージョン配信（aokpc.github.io）: IDE本体は
//   code-static.pages.devへ移行済みで、github.io側は旧バージョン
//   として残る。新バージョンへのリンク付き警告を出す。データは
//   オリジンごとに別（IndexedDB）で自動では引き継がれない。
// - 新バージョン（code-static.pages.dev）でSAB未対応: 新実行基盤が
//   使えないため、github.io版（旧版）への案内を出す。
//   SAB判定は既存の実測プローブ（sharedMemoryProbe）を再利用する。
// - /home実体の案内（第1.5段階）: OPFS新規開始で旧ワークスペースが
//   移行されない旨、OPFS不可時のIndexedDBフォールバック（旧版案内は
//   しない）、クォータ使用量目安を出す。
//
// いずれも起動のたびに非モーダル通知で出す（作業は妨げない）。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { sharedMemoryProbe } from '../shell/stdin-channel'
import {
  refreshHomeBackendInfo,
  type HomeBackendInfo
} from './avfs-home'

export const LEGACY_ORIGIN = 'https://aokpc.github.io'
export const NEW_VERSION_ORIGIN = 'https://code-static.pages.dev'
export const NEW_VERSION_URL = 'https://code-static.pages.dev/'
export const LEGACY_VERSION_URL = 'https://aokpc.github.io/code-static/'

export function isLegacyOrigin(origin: string): boolean {
  return origin === LEGACY_ORIGIN
}

/** SAB対応か。stdinチャネル（sab＋複製可）とclangd（共有メモリ＋複製可）の両条件。 */
export function sabSupported(): boolean {
  const probe = sharedMemoryProbe()
  return probe.sab && probe.sharedMemory && probe.sabCloneable
}

export function shouldNotifySabUnsupported(
  origin: string,
  supported: boolean
): boolean {
  return origin === NEW_VERSION_ORIGIN && !supported
}

export async function notifyOriginGuidance(): Promise<void> {
  const origin = window.location.origin
  if (isLegacyOrigin(origin)) {
    const action = await vscode.window.showWarningMessage(
      t('legacyOrigin.warning'),
      t('legacyOrigin.openNew')
    )
    if (action === t('legacyOrigin.openNew')) {
      window.open(NEW_VERSION_URL, '_blank')
    }
    return
  }
  if (shouldNotifySabUnsupported(origin, sabSupported())) {
    const action = await vscode.window.showWarningMessage(
      t('sabUnsupported.warning'),
      t('sabUnsupported.openLegacy')
    )
    if (action === t('sabUnsupported.openLegacy')) {
      window.open(LEGACY_VERSION_URL, '_blank')
    }
  }
}

const NEW_WORKSPACE_NOTICE_KEY = 'code-static-home-backend-notice-v1'

function formatBytes(bytes: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return '?'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 'B'
  for (const u of units) {
    if (value < 1024) break
    value /= 1024
    unit = u
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`
}

/** 旧ストア browser-ide-home が残っているか（開かずに一覧で確認）。 */
async function legacyHomeStoreExists(): Promise<boolean> {
  try {
    if (typeof indexedDB.databases !== 'function') return false
    const dbs = await indexedDB.databases()
    return dbs.some((db) => db.name === 'browser-ide-home')
  } catch {
    return false
  }
}

/**
 * /home実体の起動時案内。
 * - メモリ実体（揮発）・OPFSフォールバックは毎回警告する
 * - 新規実体での開始（旧データ未移行）は初回だけ案内する
 */
export async function notifyHomeBackendGuidance(
  info: HomeBackendInfo | null,
  firstLaunch: boolean
): Promise<void> {
  if (info == null) return
  const refreshed = (await refreshHomeBackendInfo()) ?? info
  const usage = formatBytes(refreshed.usage)
  const quota = formatBytes(refreshed.quota)
  if (refreshed.actual === 'memory') {
    await vscode.window.showWarningMessage(
      t('homeBackend.memory', {
        reason: refreshed.fallbackReason ?? 'unknown',
        usage,
        quota
      })
    )
    return
  }
  if (refreshed.fallbackReason != null) {
    await vscode.window.showWarningMessage(
      t('homeBackend.fallback', {
        reason: refreshed.fallbackReason,
        usage,
        quota
      })
    )
    return
  }
  let noticed = false
  try {
    noticed = localStorage.getItem(NEW_WORKSPACE_NOTICE_KEY) != null
  } catch {
    // localStorage不可でも案内自体は出す
  }
  if (noticed) return
  if (!firstLaunch && !(await legacyHomeStoreExists())) {
    // 既に新実体で使われていて旧ストアも無い場合は案内不要
    try {
      localStorage.setItem(NEW_WORKSPACE_NOTICE_KEY, '1')
    } catch {}
    return
  }
  try {
    localStorage.setItem(NEW_WORKSPACE_NOTICE_KEY, '1')
  } catch {}
  await vscode.window.showInformationMessage(
    t('homeBackend.newWorkspace', { backend: refreshed.actual })
  )
}
