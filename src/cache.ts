// キャッシュ全削除コマンド。
//
// デプロイでハッシュ付きアセット名が変わった直後などに、古い
// index.htmlやエラーレスポンスを掴んで壊れた状態から復旧するための
// 手動手段。Cache Storage全削除＋SW登録解除＋リロードを一括で行う。
// ワークスペース等のIndexedDBデータは消さない。
import * as vscode from 'vscode'

export async function clearCacheAndReloadCommand(): Promise<void> {
  const action = await vscode.window.showWarningMessage(
    'キャッシュを全て削除して再読み込みしますか？\n' +
      '消えるもの: Cache Storage（アプリシェル、CDNツールチェーン、pip wheel、プレビュー登録）\n' +
      '消えないもの: ワークスペース・ホーム（IndexedDB）、設定、インストール済み拡張、開いたフォルダのハンドル\n' +
      '次回起動時にツールチェーン等の再ダウンロードが発生します。',
    { modal: true },
    '削除して再読み込み'
  )
  if (action !== '削除して再読み込み') return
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
      `キャッシュ削除に失敗しました: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
    return
  }
  window.location.reload()
}
