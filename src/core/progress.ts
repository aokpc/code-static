// HTTPリクエストを伴うボタン操作の進捗通知。
//
// VSCode標準の進捗通知（window.withProgress、通知エリア）を出す。
// 完了・失敗の通知は呼び出し側が従来どおり出す（進捗通知は
// 処理中表示専用で、終われば自動で消える）。
// スマホ版ではsync-hostアダプタ経由で自前UIへ出す
// （src/core/sync-host.ts）。
import * as vscode from 'vscode'
import { getSyncHost } from './sync-host'

export type ProgressReporter = vscode.Progress<{
  message?: string
  increment?: number
}>

export function withNotificationProgress<T>(
  title: string,
  task: (progress: ProgressReporter) => Promise<T>
): Promise<T> {
  const host = getSyncHost()
  if (host) {
    return host.progress(title, (report) =>
      task({ report: (value) => report(value.message) })
    )
  }
  return Promise.resolve(vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title,
      cancellable: false
    },
    task
  ))
}
