// 旧名（browser-ide）時代のブラウザ内データを起動時に削除する。
//
// 2026-12-19にアプリ名・IDをcode-staticへ全変更した。移行は行わず
// リセットする決定のため、旧IDで保存された設定・トークン・拡張
// データ等は読み継がれない。そのまま残すと容量だけ占有するため、
// 起動のたびに冪等に削除する（対象が無ければ何もしない）。
// 失敗してもIDE起動を妨げない。
//
// 消すもの:
// - IndexedDB: browser-ide-secrets（Drive/Dropbox/Gitトークン）、
//   browser-ide-extensions（インストール済みVSIX）、
//   browser-ide-gallery-backup、browser-ide-arduino-cache、
//   browser-ide（実フォルダハンドル）、browser-ide-home（旧版の旧/home実体。
//   旧版も改名済みのため削除対象）
// - localStorage / sessionStorage: 'browser-ide.' / 'browser-ide-'
//   で始まるキー（locale、初期ファイル完了マーカー、Drive/Dropbox
//   基準状態、無効化拡張、Node拡張storage等）
// - Cache Storage: 'browser-ide-' で始まるキャッシュ
//   （app / toolchain / preview-registry / gallery-webview /
//   arduino-index / npm-tarballs）
//
// 消さないもの:
// - workspace内の利用者ファイル（旧名の初期ファイル含む）
// - OPFS上のcode-static-home配下（現行の/home実体）

const OLD_INDEXED_DBS = [
  'browser-ide-secrets',
  'browser-ide-extensions',
  'browser-ide-gallery-backup',
  'browser-ide-arduino-cache',
  'browser-ide',
  'browser-ide-home'
]

function isOldKey(key: string): boolean {
  return key.startsWith('browser-ide.') || key.startsWith('browser-ide-')
}

function cleanWebStorage(storage: Storage): void {
  const keys: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (key != null && isOldKey(key)) keys.push(key)
  }
  for (const key of keys) storage.removeItem(key)
}

function deleteOldIndexedDbs(): void {
  for (const name of OLD_INDEXED_DBS) {
    try {
      // blocked（他タブが開いている等）でも待たない。次回起動で再試行する
      indexedDB.deleteDatabase(name)
    } catch {
      // 削除不可でも起動は続ける
    }
  }
}

async function deleteOldCaches(): Promise<void> {
  if (!('caches' in window)) return
  const names = await caches.keys()
  await Promise.all(
    names
      .filter((name) => name.startsWith('browser-ide-'))
      .map((name) => caches.delete(name).catch(() => false))
  )
}

/** 旧名データを削除する。同期部分は即時、非同期部分は待たない。 */
export function cleanLegacyBrowserIdeData(): void {
  try {
    cleanWebStorage(window.localStorage)
  } catch {
    // localStorage不可環境では何もしない
  }
  try {
    cleanWebStorage(window.sessionStorage)
  } catch {
    // sessionStorage不可環境では何もしない
  }
  try {
    deleteOldIndexedDbs()
  } catch {
    // IndexedDB不可環境では何もしない
  }
  void deleteOldCaches().catch(() => {})
}
