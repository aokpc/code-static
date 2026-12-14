// 最小のLSP JSON-RPCクライアント。
// vscode-languageclient に依存せず、Workerとのメッセージ交換だけを担う。
// 変換（診断・補完・hover等）は bridge.ts 側で行う。

export interface LspTransport {
  send(message: unknown): void
  onMessage(handler: (message: Record<string, unknown>) => void): void
  /** サーバプロセス/Worker自体の異常終了（起動失敗等）の通知 */
  onError?(handler: (message: string) => void): void
  dispose(): void
}

type NotificationHandler = (params: never) => void
type RequestHandler = (params: never) => Promise<unknown> | unknown

interface PendingRequest {
  resolve: (value: never) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}

export class LspClient {
  private nextId = 1
  private pending = new Map<number, PendingRequest>()
  private notificationHandlers = new Map<string, NotificationHandler[]>()
  private requestHandlers = new Map<string, RequestHandler>()
  private disposed = false
  private disposeReason: string | null = null

  constructor(private transport: LspTransport) {
    transport.onMessage((message) => this.handle(message))
  }

  private handle(message: Record<string, unknown>): void {
    const id = message.id as number | string | undefined
    const method = message.method as string | undefined
    if (method != null && id != null) {
      // サーバからのリクエスト
      const handler = this.requestHandlers.get(method)
      const respond = (result: unknown) =>
        this.transport.send({ jsonrpc: '2.0', id, result })
      if (handler == null) {
        respond(null)
        return
      }
      Promise.resolve()
        .then(() => handler(message.params as never))
        .then(respond)
        .catch(() =>
          this.transport.send({
            jsonrpc: '2.0',
            id,
            error: { code: -32603, message: 'client handler error' }
          })
        )
      return
    }
    if (method != null) {
      for (const handler of this.notificationHandlers.get(method) ?? []) {
        try {
          handler(message.params as never)
        } catch {
          // ハンドラの例外で接続を壊さない
        }
      }
      return
    }
    if (id != null) {
      const pending = this.pending.get(id as number)
      if (pending == null) return
      this.pending.delete(id as number)
      if (pending.timer != null) clearTimeout(pending.timer)
      const error = message.error as { message?: string } | undefined
      if (error != null) {
        pending.reject(new Error(error.message ?? 'LSP error'))
      } else {
        pending.resolve(message.result as never)
      }
    }
  }

  request<T>(method: string, params: unknown, timeoutMs = 60000): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error(this.disposeReason ?? 'LSP client disposed'))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new Error(`LSP request timeout: ${method}`))
            }, timeoutMs)
          : null
      this.pending.set(id, {
        resolve: resolve as (value: never) => void,
        reject,
        timer
      })
      this.transport.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (this.disposed) return
    this.transport.send({ jsonrpc: '2.0', method, params })
  }

  onNotification<P>(method: string, handler: (params: P) => void): void {
    const list = this.notificationHandlers.get(method) ?? []
    list.push(handler as NotificationHandler)
    this.notificationHandlers.set(method, list)
  }

  onRequest<P>(method: string, handler: (params: P) => Promise<unknown> | unknown): void {
    this.requestHandlers.set(method, handler as RequestHandler)
  }

  dispose(reason?: string): void {
    this.disposed = true
    if (reason != null) this.disposeReason = reason
    for (const pending of this.pending.values()) {
      if (pending.timer != null) clearTimeout(pending.timer)
      pending.reject(new Error(this.disposeReason ?? 'LSP client disposed'))
    }
    this.pending.clear()
    this.transport.dispose()
  }
}
