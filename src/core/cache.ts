// キャッシュ全削除コマンド。
//
// デプロイでハッシュ付きアセット名が変わった直後などに、古い
// index.htmlやエラーレスポンスを掴んで壊れた状態から復旧するための
// 手動手段。Cache Storage全削除＋SW登録解除＋リロードを一括で行う。
// ワークスペース等のIndexedDBデータは消さない。
import { t } from '../i18n'
import * as vscode from 'vscode'

/** 復旧ページ（recovery.html）を別タブで開く。SWを通らない静的ページで、
 *  ワークスペース・設定・キャッシュ等を項目ごとに消去できる */
export function openRecoveryPageCommand(): void {
  window.open(new URL('recovery.html', window.location.href), '_blank')
}

export async function clearCacheAndReloadCommand(): Promise<void> {
  const action = await vscode.window.showWarningMessage(
    t('cache.confirm'),
    { modal: true },
    t('cache.deleteAndReload')
  )
  if (action !== t('cache.deleteAndReload')) return
  try {
    if ('caches' in window) {
      for (const name of await caches.keys()) {
        await caches.delete(name)
      }
    }
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations()
      await Promise.all(registrations.map((r) => r.unregister()))
    }
  } catch (error) {
    await vscode.window.showErrorMessage(
      t('cache.failed', {
        detail: error instanceof Error ? error.message : String(error)
      })
    )
    return
  }
  window.location.reload()
}
