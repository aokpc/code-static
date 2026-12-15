// 書き込み時同期のWorker側レポーター（clang / wasm / python / elf共通）。
//
// Worker側FSの書き込み・削除・リネームを検出した時点でホストへ
// postMessageし、ホストがZenFSへ適用する。ゲストはブロックしない。
//
// デバウンスはリーディング＋トレーリング方式:
// - 前回送信から間隔（既定200ms）以上空いていれば即時送信する。
//   PythonのようにJSスレッドを塞いだまま入力待ちで止まる実行系でも、
//   書き込み時点のコールバックで送れるためタイマーに依存しない
// - 間隔内の変更はまとめ、タイマーか次の変更・close・終了で送る
// - close/fsync相当とリネームはflushNowで即時送信する
// - 大きいファイル群を送った直後は間隔を伸ばし、コピー負荷を抑える
import type { FileSyncChange } from '../shell/tool-protocol'

type Pending =
  | { kind: 'write'; read: () => Uint8Array | null }
  | { kind: 'delete' }
  | { kind: 'rename'; from: string; read: () => Uint8Array | null }

export class WriteSyncReporter {
  private pending = new Map<string, Pending>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private lastFlushAt = 0
  private cooldownMs: number

  constructor(
    private send: (changes: FileSyncChange[], transfer: ArrayBuffer[]) => void,
    private debounceMs = 200
  ) {
    this.cooldownMs = debounceMs
  }

  /** ファイル書き込み（作成・truncate含む）。readは送信時点で最新内容を返す。 */
  write(path: string, read: () => Uint8Array | null): void {
    if (path === '') return
    this.pending.set(path, { kind: 'write', read })
    this.maybeFlush()
  }

  delete(path: string): void {
    if (path === '') return
    this.pending.set(path, { kind: 'delete' })
    this.maybeFlush()
  }

  /** リネームは保存の確定点（nano等）なので即時送信する。 */
  rename(from: string, to: string, read: () => Uint8Array | null): void {
    if (from === '' || to === '' || from === to) return
    this.pending.delete(from)
    this.pending.set(to, { kind: 'rename', from, read })
    this.flushNow()
  }

  /** close/fsync相当: そのパスが未送信なら即時送信する（他も一緒に送る）。 */
  flushPath(path: string): void {
    if (this.pending.has(path)) this.flushNow()
  }

  flushNow(): void {
    if (this.timer != null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.pending.size === 0) return
    const changes: FileSyncChange[] = []
    const transfer: ArrayBuffer[] = []
    let totalBytes = 0
    for (const [path, pending] of this.pending) {
      if (pending.kind === 'delete') {
        changes.push({ kind: 'delete', path })
        continue
      }
      let data: Uint8Array | null = null
      try {
        const current = pending.read()
        // 送信後にWorker側が書き換えても壊れないようコピーしてtransferする
        if (current != null) data = new Uint8Array(current)
      } catch {
        data = null
      }
      if (data == null) {
        // 送信時点で消えていたら削除として扱う
        changes.push(
          pending.kind === 'rename'
            ? { kind: 'delete', path: pending.from }
            : { kind: 'delete', path }
        )
        continue
      }
      totalBytes += data.length
      transfer.push(data.buffer as ArrayBuffer)
      changes.push(
        pending.kind === 'rename'
          ? { kind: 'rename', from: pending.from, to: path, data }
          : { kind: 'write', path, data }
      )
    }
    this.pending.clear()
    this.lastFlushAt = Date.now()
    // 大きい送信の直後は間隔を伸ばす（最大2秒）。小さい変更は200ms間隔
    this.cooldownMs = Math.min(
      2000,
      this.debounceMs + Math.floor(totalBytes / (8 * 1024 * 1024)) * 200
    )
    if (changes.length > 0) this.send(changes, transfer)
  }

  private maybeFlush(): void {
    const elapsed = Date.now() - this.lastFlushAt
    if (elapsed >= this.cooldownMs) {
      this.flushNow()
      return
    }
    if (this.timer == null) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.flushNow()
      }, this.cooldownMs - elapsed)
    }
  }
}
