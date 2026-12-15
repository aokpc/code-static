// WorkerからメインスレッドへのpostMessage共通処理。
// 各Workerで同じキャスト付きボイラープレートが重複していたため集約する。

export function postToMain<T>(message: T, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}

/**
 * WorkerのmessageハンドラをFIFO直列化する再入ガード。
 * メイン側ToolWorkerも直列化するが、Worker単体でも複数リクエストが
 * 同時実行されると共有状態（currentId・emulator等）が競合するため、
 * 二重に防ぐ。前のリクエストが失敗しても次は実行される。
 */
export function serialMessageHandler<T>(
  handler: (event: MessageEvent<T>) => Promise<void>
): (event: MessageEvent<T>) => void {
  let tail: Promise<void> = Promise.resolve()
  return (event) => {
    tail = tail.then(() => handler(event)).catch(() => {})
  }
}
