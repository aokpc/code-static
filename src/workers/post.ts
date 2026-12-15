// WorkerからメインスレッドへのpostMessage共通処理。
// 各Workerで同じキャスト付きボイラープレートが重複していたため集約する。

export function postToMain<T>(message: T, transfer?: Transferable[]): void {
  ;(self as unknown as Worker).postMessage(message, transfer ?? [])
}
