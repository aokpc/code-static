// オリジンに応じた起動時案内通知。
//
// - 旧バージョン配信（aokpc.github.io）: IDE本体は
//   code-static.pages.devへ移行済みで、github.io側は旧バージョン
//   として残る。新バージョンへのリンク付き警告を出す。データは
//   オリジンごとに別（IndexedDB）で自動では引き継がれない。
// - 新バージョン（code-static.pages.dev）でSAB未対応: clangdや
//   対話stdin等が制限されるため、github.io版への案内を出す。
//   SAB判定は既存の実測プローブ（sharedMemoryProbe）を再利用する。
//
// いずれも起動のたびに非モーダル通知で出す（作業は妨げない）。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { sharedMemoryProbe } from '../shell/stdin-channel'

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
