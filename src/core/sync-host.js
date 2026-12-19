// Drive / Dropbox 同期エンジンのUIアダプタ（2026-12-20 スマホ版
// 段階1）。同期ロジック本体（src/drive/drive.ts、
// src/dropbox/dropbox.ts）はIDE本体とスマホ版で1本化し、
// 通知・進捗・設定読み取り・ログだけをホストへ差し替える。
// スマホ版はworkbenchを持たないため、vscode.window の通知や
// workspace.getConfiguration が使えない。ホスト未設定時は
// 従来どおりVSCode APIを使う（IDE本体の挙動は不変）。
//
// 同時同期の競合対策: baseline（localStorage）とトークンを
// IDE本体とスマホ版で共有するため、同期実行中はlocalStorage
// ロックで他ページの同期を止める。ロックは心拍で更新し、
// クラッシュ等で残っても一定時間で失効する。

let host = null

export function setSyncHost(next) {
  host = next
}

export function getSyncHost() {
  return host
}

/** ホストがあればホストへ、無ければVSCode通知（fallback）へ出す */
export function syncNotify(kind, message, fallback) {
  if (host) host.notify(kind, message)
  else fallback()
}

export function syncStateChanged() {
  host?.stateChanged?.()
}

// --- 同時同期ロック（ページ間共有） ---

const LOCK_KEY = 'code-static.sync.lock.v1'
const LOCK_STALE_MS = 60_000
const LOCK_HEARTBEAT_MS = 20_000
const pageOwner =
  Math.random().toString(36).slice(2) + Date.now().toString(36)

function readLock() {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(LOCK_KEY) ?? 'null'
    )
    if (
      parsed &&
      typeof parsed.owner === 'string' &&
      typeof parsed.at === 'number'
    ) {
      return parsed
    }
  } catch {
    // 壊れたロックは無いものとして扱う
  }
  return null
}

function writeLock(service) {
  try {
    localStorage.setItem(
      LOCK_KEY,
      JSON.stringify({ owner: pageOwner, service, at: Date.now() })
    )
  } catch {
    // 保存できなくても同期自体は続ける
  }
}

/**
 * 同期ロックを取得する。別ページが同期中（心拍が新しい）なら
 * null を返し、呼び出し側は同期を中止する。取得できたら
 * 解放関数を返す。
 */
export function acquireSyncLock(service) {
  const current = readLock()
  if (
    current &&
    current.owner !== pageOwner &&
    Date.now() - current.at < LOCK_STALE_MS
  ) {
    return null
  }
  writeLock(service)
  // 書き込み競合で他ページが勝っていたら譲る
  const after = readLock()
  if (after && after.owner !== pageOwner) return null
  const heartbeat = setInterval(() => writeLock(service), LOCK_HEARTBEAT_MS)
  return () => {
    clearInterval(heartbeat)
    const lock = readLock()
    if (lock && lock.owner === pageOwner) {
      try {
        localStorage.removeItem(LOCK_KEY)
      } catch {
        // 失効待ちで問題ない
      }
    }
  }
}
