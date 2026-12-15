// node:http / node:https / node:net（一部）の疑似実装（独自Node第2段階）。
//
// サーバ: listen()するとホスト側（src/node/http-preview.ts）が
// プレビューSWへ疑似サーバを登録し、同一オリジンの
// preview/<id>/... へのリクエストがpostMessageでWorkerへ届く。
// 応答はバッファリングして一括返却する（ストリーミング応答・
// WebSocket upgradeは未対応）。express等の通常のreq/res処理は
// そのまま動くことを目標にする。
// クライアント: fetchへ委譲する（CORSの範囲内）。localhostの
// 自プロセス内サーバ宛はホストを経由せず直接ディスパッチする。
// httpsサーバはTLSをプレビュー配信側が終端する前提でhttpとして扱う。
import EventEmitter from 'events'
import streamShim from './node-stream-shim'

type AnyFn = (...args: any[]) => void

export interface NodeHttpDeps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Buffer: any
  /** イベントループ存続カウントの増減（listen中はプロセスを生かす） */
  keepAlive: (delta: number) => void
  /** ホストへ疑似サーバ登録を依頼する */
  listen: (
    serverId: string,
    port: number,
    host?: string
  ) => Promise<{ port: number; url?: string }>
  closeServer: (serverId: string) => Promise<void>
  unsupported: (name: string) => Error
}

export interface NodeHttpRequestMessage {
  serverId: string
  reqId: number
  method: string
  url: string
  headers: Record<string, string>
  body: Uint8Array
}

export interface NodeHttpResponseMessage {
  reqId: number
  status: number
  statusMessage?: string
  headers: [string, string][]
  body: Uint8Array
}

const STATUS_CODES: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  102: 'Processing',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  203: 'Non-Authoritative Information',
  204: 'No Content',
  205: 'Reset Content',
  206: 'Partial Content',
  207: 'Multi-Status',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  406: 'Not Acceptable',
  407: 'Proxy Authentication Required',
  408: 'Request Timeout',
  409: 'Conflict',
  410: 'Gone',
  411: 'Length Required',
  412: 'Precondition Failed',
  413: 'Payload Too Large',
  414: 'URI Too Long',
  415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable',
  418: "I'm a Teapot",
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout'
}

const METHODS = [
  'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD',
  'LINK', 'LOCK', 'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR',
  'MKCOL', 'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND',
  'PROPPATCH', 'PURGE', 'PUT', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE',
  'SUBSCRIBE', 'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE'
]

class FakeSocket extends EventEmitter {
  remoteAddress = '127.0.0.1'
  remotePort = 0
  remoteFamily = 'IPv4'
  localAddress = '127.0.0.1'
  localPort = 0
  encrypted = false
  destroyed = false
  readable = true
  writable = true
  setTimeout(): this {
    return this
  }
  setNoDelay(): this {
    return this
  }
  setKeepAlive(): this {
    return this
  }
  write(_chunk: unknown, cb?: AnyFn): boolean {
    if (typeof cb === 'function') cb()
    return true
  }
  end(cb?: AnyFn): this {
    if (typeof cb === 'function') cb()
    this.emit('close')
    return this
  }
  destroy(): this {
    this.destroyed = true
    this.emit('close')
    return this
  }
  address(): { port: number; family: string; address: string } {
    return { port: this.localPort, family: 'IPv4', address: this.localAddress }
  }
}

export function makeHttpModules(deps: NodeHttpDeps): {
  http: Record<string, unknown>
  https: Record<string, unknown>
  net: Record<string, unknown>
  handleRequest: (
    message: NodeHttpRequestMessage,
    reply: (response: NodeHttpResponseMessage) => void
  ) => void
  /** localhost:<port> の自サーバがあればfetch互換に応答する */
  dispatchLocalFetch: (
    url: URL,
    init?: RequestInit
  ) => Promise<Response> | null
  closeAll: () => void
} {
  const Buffer = deps.Buffer
  const Readable = streamShim.Readable as unknown as new (
    options?: Record<string, unknown>
  ) => any
  const Writable = streamShim.Writable as unknown as new (
    options?: Record<string, unknown>
  ) => any

  class IncomingMessage extends Readable {
    method = 'GET'
    url = '/'
    httpVersion = '1.1'
    httpVersionMajor = 1
    httpVersionMinor = 1
    headers: Record<string, string | string[] | undefined> = {}
    rawHeaders: string[] = []
    trailers: Record<string, string> = {}
    rawTrailers: string[] = []
    complete = false
    aborted = false
    socket = new FakeSocket()
    connection = this.socket
    statusCode: number | null = null
    statusMessage: string | null = null
    readableEnded = false
    destroyedFlag = false
    constructor() {
      super()
      this.on('end', () => {
        this.complete = true
        this.readableEnded = true
        this.readable = false
      })
    }
    destroy(err?: Error): this {
      this.destroyedFlag = true
      this.destroyed = true
      if (err != null) this.emit('error', err)
      this.emit('close')
      return this
    }
    setTimeout(_msecs: number, cb?: AnyFn): this {
      if (cb != null) this.once('timeout', cb)
      return this
    }
  }

  class ServerResponse extends Writable {
    statusCode = 200
    statusMessage: string | undefined = undefined
    headersSent = false
    writableEnded = false
    writableFinished = false
    finished = false
    chunkedEncoding = false
    shouldKeepAlive = true
    useChunkedEncodingByDefault = true
    sendDate = true
    socket = new FakeSocket()
    connection = this.socket
    req: IncomingMessage | null = null
    private headerMap = new Map<string, { name: string; value: string | string[] }>()
    private chunks: Uint8Array[] = []
    private replied = false
    constructor(
      private reply: (response: {
        status: number
        statusMessage?: string
        headers: [string, string][]
        body: Uint8Array
      }) => void
    ) {
      super()
    }
    setHeader(name: string, value: string | number | string[]): this {
      this.headerMap.set(name.toLowerCase(), {
        name,
        value: Array.isArray(value) ? value.map(String) : String(value)
      })
      return this
    }
    appendHeader(name: string, value: string | string[]): this {
      const key = name.toLowerCase()
      const existing = this.headerMap.get(key)
      const values = Array.isArray(value) ? value : [value]
      if (existing == null) {
        this.headerMap.set(key, { name, value: values })
      } else {
        const current = Array.isArray(existing.value)
          ? existing.value
          : [existing.value]
        existing.value = [...current, ...values]
      }
      return this
    }
    setHeaders(headers: Map<string, string> | Record<string, string>): this {
      const entries =
        headers instanceof Map ? headers.entries() : Object.entries(headers)
      for (const [name, value] of entries) this.setHeader(name, value)
      return this
    }
    getHeader(name: string): string | string[] | undefined {
      return this.headerMap.get(name.toLowerCase())?.value
    }
    getHeaders(): Record<string, string | string[]> {
      const out: Record<string, string | string[]> = {}
      for (const { name, value } of this.headerMap.values()) {
        out[name.toLowerCase()] = value
      }
      return out
    }
    getHeaderNames(): string[] {
      return [...this.headerMap.keys()]
    }
    hasHeader(name: string): boolean {
      return this.headerMap.has(name.toLowerCase())
    }
    removeHeader(name: string): void {
      this.headerMap.delete(name.toLowerCase())
    }
    writeHead(
      statusCode: number,
      statusMessageOrHeaders?:
        | string
        | Record<string, string | string[]>
        | [string, string][],
      maybeHeaders?: Record<string, string | string[]> | [string, string][]
    ): this {
      this.statusCode = statusCode
      let headers = maybeHeaders
      if (typeof statusMessageOrHeaders === 'string') {
        this.statusMessage = statusMessageOrHeaders
      } else if (statusMessageOrHeaders != null) {
        headers = statusMessageOrHeaders
      }
      if (Array.isArray(headers)) {
        for (let i = 0; i + 1 < headers.length; i += 2) {
          this.setHeader(headers[i] as unknown as string, headers[i + 1] as unknown as string)
        }
      } else if (headers != null) {
        for (const [name, value] of Object.entries(headers)) {
          this.setHeader(name, value)
        }
      }
      this.headersSent = true
      return this
    }
    writeContinue(cb?: AnyFn): void {
      if (typeof cb === 'function') cb()
    }
    flushHeaders(): void {
      this.headersSent = true
    }
    addTrailers(_headers: unknown): void {}
    setTimeout(_msecs: number, cb?: AnyFn): this {
      if (cb != null) this.once('timeout', cb)
      return this
    }
    // Writable基底のwrite/endから呼ばれる
    _write = (
      chunk: unknown,
      encoding: unknown,
      cb: (err?: Error) => void
    ): void => {
      this.headersSent = true
      const bytes =
        typeof chunk === 'string'
          ? new Uint8Array(
              Buffer.from(
                chunk,
                typeof encoding === 'string' ? encoding : 'utf8'
              )
            )
          : chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(Buffer.from(String(chunk)))
      this.chunks.push(new Uint8Array(bytes))
      cb()
    }
    end = (
      chunk?: unknown,
      encoding?: unknown,
      cb?: AnyFn
    ): this => {
      if (typeof chunk === 'function') {
        cb = chunk as AnyFn
        chunk = undefined
      } else if (typeof encoding === 'function') {
        cb = encoding as AnyFn
        encoding = undefined
      }
      if (chunk != null) {
        this._write(chunk, encoding, () => {})
      }
      if (!this.writableEnded) {
        this.writableEnded = true
        this.writableFinished = true
        this.finished = true
        this.headersSent = true
        this.emit('finish')
        this.sendReply()
      }
      if (typeof cb === 'function') cb()
      return this
    }
    private sendReply(): void {
      if (this.replied) return
      this.replied = true
      const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
      const body = new Uint8Array(total)
      let offset = 0
      for (const chunk of this.chunks) {
        body.set(chunk, offset)
        offset += chunk.length
      }
      const headers: [string, string][] = []
      for (const { name, value } of this.headerMap.values()) {
        if (Array.isArray(value)) {
          for (const v of value) headers.push([name, v])
        } else {
          headers.push([name, value])
        }
      }
      if (!this.hasHeader('content-length') && this.statusCode !== 204 && this.statusCode !== 304) {
        headers.push(['Content-Length', String(body.length)])
      }
      if (this.sendDate && !this.hasHeader('date')) {
        headers.push(['Date', new Date().toUTCString()])
      }
      this.reply({
        status: this.statusCode,
        statusMessage:
          this.statusMessage ?? STATUS_CODES[this.statusCode],
        headers,
        body
      })
      this.emit('close')
    }
    destroy(err?: Error): this {
      if (err != null) this.emit('error', err)
      if (!this.replied) {
        // 破棄されたら500で打ち切る（SW側を待たせ続けない）
        this.statusCode = 500
        this.chunks = []
        this.sendReply()
      }
      this.emit('close')
      return this
    }
  }

  let serverSeq = 0
  const serversById = new Map<string, Server>()
  const serversByPort = new Map<number, Server>()

  class Server extends EventEmitter {
    listening = false
    maxHeadersCount: number | null = null
    timeout = 0
    headersTimeout = 60000
    requestTimeout = 300000
    keepAliveTimeout = 5000
    maxRequestsPerSocket = 0
    private serverId = `srv-${++serverSeq}-${Math.random().toString(36).slice(2, 10)}`
    private port: number | null = null
    private hostName: string | undefined = undefined
    private counted = false
    private refed = true
    constructor(handler?: AnyFn) {
      super()
      if (handler != null) this.on('request', handler)
    }
    listen(...args: unknown[]): this {
      let port = 0
      let host: string | undefined
      let cb: AnyFn | undefined
      for (const arg of args) {
        if (typeof arg === 'number') port = arg
        else if (typeof arg === 'string') {
          // パス指定（Unixソケット）は未対応。数値文字列はポート扱い
          if (/^\d+$/.test(arg)) port = Number(arg)
          else host = arg
        } else if (typeof arg === 'function') cb = arg as AnyFn
        else if (arg != null && typeof arg === 'object') {
          const options = arg as { port?: number; host?: string; path?: string }
          if (options.path != null) {
            const err = deps.unsupported('http.Server.listen(path)')
            queueMicrotask(() => this.emit('error', err))
            return this
          }
          port = options.port ?? 0
          host = options.host
        }
      }
      if (port === 0) {
        port = 49152 + Math.floor(Math.random() * 10000)
      }
      if (serversByPort.has(port)) {
        const err = new Error(
          `listen EADDRINUSE: address already in use :::${port}`
        ) as Error & { code?: string; errno?: number; syscall?: string; port?: number }
        err.code = 'EADDRINUSE'
        err.errno = -98
        err.syscall = 'listen'
        err.port = port
        queueMicrotask(() => this.emit('error', err))
        return this
      }
      this.port = port
      this.hostName = host
      serversById.set(this.serverId, this)
      serversByPort.set(port, this)
      if (!this.counted) {
        this.counted = true
        if (this.refed) deps.keepAlive(1)
      }
      deps
        .listen(this.serverId, port, host)
        .then(() => {
          this.listening = true
          this.emit('listening')
          cb?.()
        })
        .catch((e: unknown) => {
          this.release()
          this.emit('error', e instanceof Error ? e : new Error(String(e)))
        })
      return this
    }
    private release(): void {
      serversById.delete(this.serverId)
      if (this.port != null && serversByPort.get(this.port) === this) {
        serversByPort.delete(this.port)
      }
      if (this.counted) {
        this.counted = false
        if (this.refed) deps.keepAlive(-1)
      }
      this.listening = false
    }
    close(cb?: AnyFn): this {
      if (!this.listening && this.port == null) {
        const err = new Error('Server is not running.') as Error & {
          code?: string
        }
        err.code = 'ERR_SERVER_NOT_RUNNING'
        if (cb != null) queueMicrotask(() => cb(err))
        return this
      }
      const serverId = this.serverId
      this.port = null
      this.release()
      void deps
        .closeServer(serverId)
        .catch(() => {})
        .then(() => {
          this.emit('close')
          cb?.()
        })
      return this
    }
    address(): { port: number; family: string; address: string } | null {
      if (this.port == null) return null
      return { port: this.port, family: 'IPv6', address: '::' }
    }
    setTimeout(msecs: number, cb?: AnyFn): this {
      this.timeout = msecs
      if (cb != null) this.on('timeout', cb)
      return this
    }
    ref(): this {
      if (!this.refed) {
        this.refed = true
        if (this.counted) deps.keepAlive(1)
      }
      return this
    }
    unref(): this {
      if (this.refed) {
        this.refed = false
        if (this.counted) deps.keepAlive(-1)
      }
      return this
    }
    closeAllConnections(): void {}
    closeIdleConnections(): void {}
    /** ホスト（プレビューSW）経由のリクエストを処理する */
    handle(
      message: NodeHttpRequestMessage,
      reply: (response: NodeHttpResponseMessage) => void
    ): void {
      const req = new IncomingMessage()
      req.method = message.method
      req.url = message.url
      req.headers = { ...message.headers }
      if (
        message.body.length > 0 &&
        req.headers['content-length'] == null
      ) {
        req.headers['content-length'] = String(message.body.length)
      }
      req.rawHeaders = Object.entries(message.headers).flatMap(
        ([name, value]) => [name, value]
      )
      req.socket.localPort = this.port ?? 0
      const res = new ServerResponse((response) =>
        reply({ reqId: message.reqId, ...response })
      )
      res.req = req
      res.socket = req.socket
      res.connection = req.socket
      this.emit('connection', req.socket)
      // 本文はバッファ済み。ハンドラがdata購読を始める前にpushしても
      // streamシムが保持してresume時に流す
      if (message.body.length > 0) req.push(Buffer.from(message.body))
      req.push(null)
      try {
        this.emit('request', req, res)
      } catch (e) {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end(
            e instanceof Error ? (e.stack ?? e.message) : String(e)
          )
        } else {
          res.destroy(e instanceof Error ? e : undefined)
        }
      }
    }
  }

  // --- クライアント ---

  class Agent extends EventEmitter {
    maxSockets = Infinity
    maxFreeSockets = 256
    sockets: Record<string, unknown[]> = {}
    freeSockets: Record<string, unknown[]> = {}
    requests: Record<string, unknown[]> = {}
    constructor(private options: Record<string, unknown> = {}) {
      super()
      if (typeof options.maxSockets === 'number') {
        this.maxSockets = options.maxSockets
      }
    }
    destroy(): void {}
    getName(): string {
      return ''
    }
  }
  const globalAgent = new Agent()

  interface ClientOptions {
    protocol?: string
    hostname?: string
    host?: string
    port?: number | string
    path?: string
    method?: string
    headers?: Record<string, string | string[]>
    auth?: string
    agent?: unknown
    timeout?: number
  }

  class ClientRequest extends Writable {
    method: string
    path: string
    host: string
    protocol: string
    aborted = false
    destroyedFlag = false
    socket = new FakeSocket()
    connection = this.socket
    private headerMap = new Map<string, { name: string; value: string | string[] }>()
    private chunks: Uint8Array[] = []
    private sent = false
    private timeoutMs = 0
    constructor(
      private options: ClientOptions,
      private onResponse?: AnyFn
    ) {
      super()
      this.method = (options.method ?? 'GET').toUpperCase()
      this.path = options.path ?? '/'
      this.host = options.hostname ?? options.host ?? 'localhost'
      this.protocol = options.protocol ?? 'http:'
      if (options.headers != null) {
        for (const [name, value] of Object.entries(options.headers)) {
          this.setHeader(name, value)
        }
      }
      if (options.timeout != null) this.timeoutMs = options.timeout
    }
    setHeader(name: string, value: string | string[]): this {
      this.headerMap.set(name.toLowerCase(), { name, value })
      return this
    }
    getHeader(name: string): string | string[] | undefined {
      return this.headerMap.get(name.toLowerCase())?.value
    }
    removeHeader(name: string): void {
      this.headerMap.delete(name.toLowerCase())
    }
    hasHeader(name: string): boolean {
      return this.headerMap.has(name.toLowerCase())
    }
    setTimeout(msecs: number, cb?: AnyFn): this {
      this.timeoutMs = msecs
      if (cb != null) this.once('timeout', cb)
      return this
    }
    setNoDelay(): this {
      return this
    }
    setSocketKeepAlive(): this {
      return this
    }
    flushHeaders(): void {}
    _write = (
      chunk: unknown,
      encoding: unknown,
      cb: (err?: Error) => void
    ): void => {
      const bytes =
        typeof chunk === 'string'
          ? new Uint8Array(
              Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8')
            )
          : chunk instanceof Uint8Array
            ? chunk
            : new Uint8Array(Buffer.from(String(chunk)))
      this.chunks.push(new Uint8Array(bytes))
      cb()
    }
    end = (
      chunk?: unknown,
      encoding?: unknown,
      cb?: AnyFn
    ): this => {
      if (typeof chunk === 'function') {
        cb = chunk as AnyFn
        chunk = undefined
      } else if (typeof encoding === 'function') {
        cb = encoding as AnyFn
        encoding = undefined
      }
      if (chunk != null) this._write(chunk, encoding, () => {})
      if (typeof cb === 'function') cb()
      if (!this.sent) {
        this.sent = true
        void this.send()
      }
      return this
    }
    abort(): void {
      this.aborted = true
      this.destroy()
    }
    destroy(err?: Error): this {
      this.destroyedFlag = true
      this.destroyed = true
      if (err != null) this.emit('error', err)
      this.emit('close')
      return this
    }
    private async send(): Promise<void> {
      const port = Number(
        this.options.port ?? (this.protocol === 'https:' ? 443 : 80)
      )
      const headers: Record<string, string> = {}
      for (const { name, value } of this.headerMap.values()) {
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      if (!('host' in Object.fromEntries(
        Object.keys(headers).map((k) => [k.toLowerCase(), true])
      ))) {
        headers.Host = port === 80 || port === 443 ? this.host : `${this.host}:${port}`
      }
      const body = Buffer.concat(this.chunks.map((c) => Buffer.from(c)))
      try {
        const local = isLocalHost(this.host)
          ? serversByPort.get(port)
          : undefined
        if (local != null) {
          await new Promise<void>((resolve) => {
            local.handle(
              {
                serverId: '',
                reqId: 0,
                method: this.method,
                url: this.path,
                headers: lowerCaseHeaders(headers),
                body: new Uint8Array(body)
              },
              (response) => {
                this.deliverResponse(
                  response.status,
                  response.statusMessage ?? null,
                  response.headers,
                  response.body
                )
                resolve()
              }
            )
          })
          return
        }
        const url = `${this.protocol}//${this.host}:${port}${this.path}`
        const init: RequestInit = {
          method: this.method,
          headers,
          redirect: 'manual'
        }
        if (this.method !== 'GET' && this.method !== 'HEAD' && body.length > 0) {
          init.body = new Uint8Array(body)
        }
        if (this.timeoutMs > 0) {
          init.signal = AbortSignal.timeout(this.timeoutMs)
        }
        const response = await fetch(url, init)
        const responseBody = new Uint8Array(await response.arrayBuffer())
        const responseHeaders: [string, string][] = []
        response.headers.forEach((value, name) => {
          responseHeaders.push([name, value])
        })
        this.deliverResponse(
          response.status,
          response.statusText || null,
          responseHeaders,
          responseBody
        )
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e))
        if (this.listenerCount('error') > 0) this.emit('error', err)
        else throw err
      }
    }
    private deliverResponse(
      status: number,
      statusMessage: string | null,
      headers: [string, string][],
      body: Uint8Array
    ): void {
      const res = new IncomingMessage()
      res.method = this.method
      res.url = this.path
      res.statusCode = status
      res.statusMessage = statusMessage
      for (const [name, value] of headers) {
        const key = name.toLowerCase()
        const existing = res.headers[key]
        if (existing == null) res.headers[key] = value
        else if (Array.isArray(existing)) existing.push(value)
        else res.headers[key] = [existing, value]
        res.rawHeaders.push(name, value)
      }
      if (body.length > 0) res.push(Buffer.from(body))
      res.push(null)
      this.emit('response', res)
      this.onResponse?.(res)
    }
  }

  function isLocalHost(host: string): boolean {
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host === '0.0.0.0'
    )
  }

  function lowerCaseHeaders(
    headers: Record<string, string>
  ): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
      out[name.toLowerCase()] = value
    }
    return out
  }

  function parseClientArgs(
    args: unknown[],
    defaultProtocol: string
  ): { options: ClientOptions; cb?: AnyFn } {
    let options: ClientOptions = {}
    let cb: AnyFn | undefined
    for (const arg of args) {
      if (typeof arg === 'function') cb = arg as AnyFn
      else if (typeof arg === 'string' || arg instanceof URL) {
        const url = new URL(String(arg))
        options = {
          ...options,
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port === '' ? undefined : Number(url.port),
          path: `${url.pathname}${url.search}`
        }
        if (url.username !== '') {
          options.auth = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`
        }
      } else if (arg != null && typeof arg === 'object') {
        options = { ...options, ...(arg as ClientOptions) }
      }
    }
    options.protocol ??= defaultProtocol
    if (options.auth != null && options.headers?.authorization == null) {
      options.headers = {
        ...options.headers,
        authorization: `Basic ${Buffer.from(options.auth).toString('base64')}`
      }
    }
    return { options, cb }
  }

  function makeClient(protocol: string): {
    request: (...args: unknown[]) => ClientRequest
    get: (...args: unknown[]) => ClientRequest
  } {
    const request = (...args: unknown[]): ClientRequest => {
      const { options, cb } = parseClientArgs(args, protocol)
      return new ClientRequest(options, cb)
    }
    const get = (...args: unknown[]): ClientRequest => {
      const req = request(...args)
      req.end()
      return req
    }
    return { request, get }
  }

  const httpClient = makeClient('http:')
  const httpsClient = makeClient('https:')

  const createServer = (
    optionsOrHandler?: Record<string, unknown> | AnyFn,
    maybeHandler?: AnyFn
  ): Server => {
    const handler =
      typeof optionsOrHandler === 'function'
        ? optionsOrHandler
        : maybeHandler
    return new Server(handler)
  }

  const common = {
    Server,
    IncomingMessage,
    ServerResponse,
    ClientRequest,
    Agent,
    globalAgent,
    createServer,
    METHODS,
    STATUS_CODES,
    maxHeaderSize: 16384,
    setMaxIdleHTTPParsers: () => {},
    validateHeaderName: (name: string) => {
      if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) {
        throw new TypeError(`Invalid character in header name: ${name}`)
      }
    },
    validateHeaderValue: (name: string, value: unknown) => {
      if (value == null) {
        throw new TypeError(`Invalid value "${String(value)}" for header "${name}"`)
      }
    }
  }

  const http = {
    ...common,
    request: httpClient.request,
    get: httpClient.get
  }
  const https = {
    ...common,
    request: httpsClient.request,
    get: httpsClient.get
  }

  const net = {
    Socket: FakeSocket,
    Stream: FakeSocket,
    Server: class extends EventEmitter {
      listen(): never {
        throw deps.unsupported('net.Server.listen')
      }
    },
    createServer: () => {
      throw deps.unsupported('net.createServer')
    },
    connect: () => {
      throw deps.unsupported('net.connect')
    },
    createConnection: () => {
      throw deps.unsupported('net.createConnection')
    },
    isIP: (input: string) =>
      /^\d+\.\d+\.\d+\.\d+$/.test(input)
        ? 4
        : input.includes(':')
          ? 6
          : 0,
    isIPv4: (input: string) => /^\d+\.\d+\.\d+\.\d+$/.test(input),
    isIPv6: (input: string) => input.includes(':')
  }

  return {
    http,
    https,
    net,
    handleRequest: (message, reply) => {
      const server = serversById.get(message.serverId)
      if (server == null) {
        reply({
          reqId: message.reqId,
          status: 503,
          statusMessage: 'Service Unavailable',
          headers: [['Content-Type', 'text/plain; charset=utf-8']],
          body: new TextEncoder().encode('server not running')
        })
        return
      }
      server.handle(message, reply)
    },
    dispatchLocalFetch: (url, init) => {
      if (!isLocalHost(url.hostname)) return null
      const port = url.port === '' ? 80 : Number(url.port)
      const server = serversByPort.get(port)
      if (server == null) return null
      return (async () => {
        const headers: Record<string, string> = {}
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value
        })
        headers.host ??= url.host
        let body = new Uint8Array(0)
        if (init?.body != null) {
          body = new Uint8Array(
            await new Response(init.body as BodyInit).arrayBuffer()
          )
        }
        return await new Promise<Response>((resolve) => {
          server.handle(
            {
              serverId: '',
              reqId: 0,
              method: (init?.method ?? 'GET').toUpperCase(),
              url: `${url.pathname}${url.search}`,
              headers,
              body
            },
            (response) => {
              const responseHeaders = new Headers()
              for (const [name, value] of response.headers) {
                // Responseコンストラクタが拒否するヘッダは落とす
                if (
                  name.toLowerCase() === 'content-length' ||
                  name.toLowerCase() === 'transfer-encoding'
                ) {
                  continue
                }
                responseHeaders.append(name, value)
              }
              resolve(
                new Response(
                  response.status === 204 || response.status === 304
                    ? null
                    : new Uint8Array(response.body),
                  {
                    status: response.status,
                    statusText: response.statusMessage ?? '',
                    headers: responseHeaders
                  }
                )
              )
            }
          )
        })
      })()
    },
    closeAll: () => {
      for (const server of [...serversById.values()]) {
        server.close()
      }
    }
  }
}
