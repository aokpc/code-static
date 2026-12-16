// node:http / node:https / node:net（一部）の疑似実装（avfs Node）。
//
// legacy src/workers/node-http.ts の移植。サーバは listen() すると
// ホスト側（src/node/http-preview.ts、NodeHostBridge 経由）が
// プレビュー SW へ疑似サーバを登録し、同一オリジンの
// preview/<id>/... へのリクエストが postMessage で Worker へ届く。
// 応答はバッファリングして一括返却する（ストリーミング応答・
// WebSocket upgrade は未対応）。express 等の通常の req/res 処理は
// そのまま動くことを目標にする。
// クライアントは fetch へ委譲する（CORS の範囲内）。localhost の
// 自プロセス内サーバ宛はホストを経由せず直接ディスパッチする。
// https サーバは TLS をプレビュー配信側が終端する前提で http として扱う。
// ホスト委譲が無い環境（listen 注入なし）ではローカル
// ディスパッチのみ有効で、listening はそのまま発火する。
import { EventEmitter } from './node-events.js'
import streamModule from './node-stream.js'

const STATUS_CODES = {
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
  setTimeout() { return this }
  setNoDelay() { return this }
  setKeepAlive() { return this }
  write(_chunk, cb) {
    if (typeof cb === 'function') cb()
    return true
  }
  end(cb) {
    if (typeof cb === 'function') cb()
    this.emit('close')
    return this
  }
  destroy() {
    this.destroyed = true
    this.emit('close')
    return this
  }
  address() {
    return { port: this.localPort, family: 'IPv4', address: this.localAddress }
  }
}

/**
 * deps:
 * - Buffer: avfs Buffer クラス
 * - trackActive: () => done 関数（listen 中プロセスを生かす）
 * - listen(serverId, port, host): Promise<{port, url?}> ホスト登録。
 *   未指定ならローカルディスパッチのみ
 * - closeServer(serverId): Promise<void>
 * - unsupported(name): Error
 */
export function makeHttpModules(deps) {
  const Buffer = deps.Buffer
  const Readable = streamModule.Readable
  const Writable = streamModule.Writable

  class IncomingMessage extends Readable {
    method = 'GET'
    url = '/'
    httpVersion = '1.1'
    httpVersionMajor = 1
    httpVersionMinor = 1
    headers = {}
    rawHeaders = []
    trailers = {}
    rawTrailers = []
    complete = false
    aborted = false
    socket = new FakeSocket()
    connection = this.socket
    statusCode = null
    statusMessage = null
    constructor() {
      super()
      this.on('end', () => { this.complete = true })
    }
    destroy(err) {
      this.destroyed = true
      this.readable = false
      if (err != null && this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      this.emit('close')
      return this
    }
    setTimeout(_msecs, cb) {
      if (cb != null) this.once('timeout', cb)
      return this
    }
  }

  class ServerResponse extends Writable {
    statusCode = 200
    statusMessage = undefined
    headersSent = false
    finished = false
    chunkedEncoding = false
    shouldKeepAlive = true
    useChunkedEncodingByDefault = true
    sendDate = true
    socket = new FakeSocket()
    connection = this.socket
    req = null
    #headerMap = new Map()
    #chunks = []
    #replied = false
    #reply
    constructor(reply) {
      super()
      this.#reply = reply
    }
    setHeader(name, value) {
      this.#headerMap.set(name.toLowerCase(), {
        name,
        value: Array.isArray(value) ? value.map(String) : String(value)
      })
      return this
    }
    appendHeader(name, value) {
      const key = name.toLowerCase()
      const existing = this.#headerMap.get(key)
      const values = Array.isArray(value) ? value : [value]
      if (existing == null) {
        this.#headerMap.set(key, { name, value: values })
      } else {
        const current = Array.isArray(existing.value)
          ? existing.value : [existing.value]
        existing.value = [...current, ...values]
      }
      return this
    }
    setHeaders(headers) {
      const entries = headers instanceof Map
        ? headers.entries() : Object.entries(headers)
      for (const [name, value] of entries) this.setHeader(name, value)
      return this
    }
    getHeader(name) {
      return this.#headerMap.get(name.toLowerCase())?.value
    }
    getHeaders() {
      const out = {}
      for (const { name, value } of this.#headerMap.values()) {
        out[name.toLowerCase()] = value
      }
      return out
    }
    getHeaderNames() { return [...this.#headerMap.keys()] }
    hasHeader(name) { return this.#headerMap.has(name.toLowerCase()) }
    removeHeader(name) {
      this.#headerMap.delete(name.toLowerCase())
    }
    writeHead(statusCode, statusMessageOrHeaders, maybeHeaders) {
      this.statusCode = statusCode
      let headers = maybeHeaders
      if (typeof statusMessageOrHeaders === 'string') {
        this.statusMessage = statusMessageOrHeaders
      } else if (statusMessageOrHeaders != null) {
        headers = statusMessageOrHeaders
      }
      if (Array.isArray(headers)) {
        for (let i = 0; i + 1 < headers.length; i += 2) {
          this.setHeader(String(headers[i]), String(headers[i + 1]))
        }
      } else if (headers != null) {
        for (const [name, value] of Object.entries(headers)) {
          this.setHeader(name, value)
        }
      }
      this.headersSent = true
      return this
    }
    writeContinue(cb) {
      if (typeof cb === 'function') cb()
    }
    flushHeaders() { this.headersSent = true }
    addTrailers(_headers) {}
    setTimeout(_msecs, cb) {
      if (cb != null) this.once('timeout', cb)
      return this
    }
    // Writable 基底の write/end から呼ばれる
    _write = (chunk, encoding, cb) => {
      this.headersSent = true
      const bytes = typeof chunk === 'string'
        ? new Uint8Array(Buffer.from(
            chunk, typeof encoding === 'string' ? encoding : 'utf8'))
        : chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(Buffer.from(String(chunk)))
      this.#chunks.push(new Uint8Array(bytes))
      cb()
    }
    _final = (cb) => {
      this.finished = true
      this.headersSent = true
      this.#sendReply()
      cb()
    }
    #sendReply() {
      if (this.#replied) return
      this.#replied = true
      const total = this.#chunks.reduce((sum, c) => sum + c.length, 0)
      const body = new Uint8Array(total)
      let offset = 0
      for (const chunk of this.#chunks) {
        body.set(chunk, offset)
        offset += chunk.length
      }
      const headers = []
      for (const { name, value } of this.#headerMap.values()) {
        if (Array.isArray(value)) {
          for (const v of value) headers.push([name, v])
        } else {
          headers.push([name, value])
        }
      }
      if (!this.hasHeader('content-length') &&
          this.statusCode !== 204 && this.statusCode !== 304) {
        headers.push(['Content-Length', String(body.length)])
      }
      if (this.sendDate && !this.hasHeader('date')) {
        headers.push(['Date', new Date().toUTCString()])
      }
      this.#reply({
        status: this.statusCode,
        statusMessage: this.statusMessage ?? STATUS_CODES[this.statusCode],
        headers,
        body
      })
      this.emit('close')
    }
    destroy(err) {
      if (err != null && this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      if (!this.#replied) {
        // 破棄されたら 500 で打ち切る（SW 側を待たせ続けない）
        this.statusCode = 500
        this.#chunks = []
        this.#sendReply()
      }
      this.destroyed = true
      this.emit('close')
      return this
    }
  }

  let serverSeq = 0
  const serversById = new Map()
  const serversByPort = new Map()

  class Server extends EventEmitter {
    listening = false
    maxHeadersCount = null
    timeout = 0
    headersTimeout = 60000
    requestTimeout = 300000
    keepAliveTimeout = 5000
    maxRequestsPerSocket = 0
    #serverId = `srv-${++serverSeq}-${Math.random().toString(36).slice(2, 10)}`
    #port = null
    #hostName = undefined
    #done = null
    #refed = true
    constructor(handler) {
      super()
      if (handler != null) this.on('request', handler)
    }
    listen(...args) {
      let port = 0
      let host
      let cb
      for (const arg of args) {
        if (typeof arg === 'number') port = arg
        else if (typeof arg === 'string') {
          // パス指定（Unix ソケット）は未対応。数値文字列はポート扱い
          if (/^\d+$/.test(arg)) port = Number(arg)
          else host = arg
        } else if (typeof arg === 'function') cb = arg
        else if (arg != null && typeof arg === 'object') {
          if (arg.path != null) {
            const err = deps.unsupported('http.Server.listen(path)')
            queueMicrotask(() => this.emit('error', err))
            return this
          }
          port = arg.port ?? 0
          host = arg.host
        }
      }
      if (port === 0) {
        port = 49152 + Math.floor(Math.random() * 10000)
      }
      if (serversByPort.has(port)) {
        const err = new Error(
          `listen EADDRINUSE: address already in use :::${port}`)
        err.code = 'EADDRINUSE'
        err.errno = -98
        err.syscall = 'listen'
        err.port = port
        queueMicrotask(() => this.emit('error', err))
        return this
      }
      this.#port = port
      this.#hostName = host
      serversById.set(this.#serverId, this)
      serversByPort.set(port, this)
      if (this.#refed && this.#done == null) {
        this.#done = deps.trackActive?.() ?? null
      }
      const register = deps.listen != null
        ? deps.listen(this.#serverId, port, host)
        : Promise.resolve({ port })
      register
        .then((result) => {
          this.listening = true
          this.previewUrl = result?.url
          this.emit('listening')
          cb?.()
        })
        .catch((e) => {
          this.#release()
          this.emit('error', e instanceof Error ? e : new Error(String(e)))
        })
      return this
    }
    #release() {
      serversById.delete(this.#serverId)
      if (this.#port != null && serversByPort.get(this.#port) === this) {
        serversByPort.delete(this.#port)
      }
      this.#done?.()
      this.#done = null
      this.listening = false
    }
    close(cb) {
      if (!this.listening && this.#port == null) {
        const err = new Error('Server is not running.')
        err.code = 'ERR_SERVER_NOT_RUNNING'
        if (cb != null) queueMicrotask(() => cb(err))
        return this
      }
      const serverId = this.#serverId
      this.#port = null
      this.#release()
      const closeHost = deps.closeServer != null
        ? deps.closeServer(serverId)
        : Promise.resolve()
      void closeHost
        .catch(() => {})
        .then(() => {
          this.emit('close')
          cb?.()
        })
      return this
    }
    address() {
      if (this.#port == null) return null
      return { port: this.#port, family: 'IPv6', address: '::' }
    }
    setTimeout(msecs, cb) {
      this.timeout = msecs
      if (cb != null) this.on('timeout', cb)
      return this
    }
    ref() {
      if (!this.#refed) {
        this.#refed = true
        if (this.#port != null && this.#done == null) {
          this.#done = deps.trackActive?.() ?? null
        }
      }
      return this
    }
    unref() {
      if (this.#refed) {
        this.#refed = false
        this.#done?.()
        this.#done = null
      }
      return this
    }
    closeAllConnections() {}
    closeIdleConnections() {}
    /** ホスト（プレビュー SW）経由のリクエストを処理する */
    handle(message, reply) {
      const req = new IncomingMessage()
      req.method = message.method
      req.url = message.url
      req.headers = { ...message.headers }
      if (message.body.length > 0 &&
          req.headers['content-length'] == null) {
        req.headers['content-length'] = String(message.body.length)
      }
      req.rawHeaders = Object.entries(message.headers).flatMap(
        ([name, value]) => [name, value])
      req.socket.localPort = this.#port ?? 0
      const res = new ServerResponse((response) =>
        reply({ reqId: message.reqId, ...response }))
      res.req = req
      res.socket = req.socket
      res.connection = req.socket
      this.emit('connection', req.socket)
      // 本文はバッファ済み。ハンドラが data 購読を始める前に push
      // しても stream 実装が保持して resume 時に流す
      if (message.body.length > 0) req.push(Buffer.from(message.body))
      req.push(null)
      try {
        this.emit('request', req, res)
      } catch (e) {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end(e instanceof Error ? (e.stack ?? e.message) : String(e))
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
    sockets = {}
    freeSockets = {}
    requests = {}
    constructor(options = {}) {
      super()
      if (typeof options.maxSockets === 'number') {
        this.maxSockets = options.maxSockets
      }
    }
    destroy() {}
    getName() { return '' }
  }
  const globalAgent = new Agent()

  class ClientRequest extends Writable {
    aborted = false
    socket = new FakeSocket()
    connection = this.socket
    #headerMap = new Map()
    #chunks = []
    #sent = false
    #timeoutMs = 0
    #options
    #onResponse
    constructor(options, onResponse) {
      super()
      this.#options = options
      this.#onResponse = onResponse
      this.method = (options.method ?? 'GET').toUpperCase()
      this.path = options.path ?? '/'
      this.host = options.hostname ?? options.host ?? 'localhost'
      this.protocol = options.protocol ?? 'http:'
      if (options.headers != null) {
        for (const [name, value] of Object.entries(options.headers)) {
          this.setHeader(name, value)
        }
      }
      if (options.timeout != null) this.#timeoutMs = options.timeout
    }
    setHeader(name, value) {
      this.#headerMap.set(name.toLowerCase(), { name, value })
      return this
    }
    getHeader(name) {
      return this.#headerMap.get(name.toLowerCase())?.value
    }
    removeHeader(name) {
      this.#headerMap.delete(name.toLowerCase())
    }
    hasHeader(name) { return this.#headerMap.has(name.toLowerCase()) }
    setTimeout(msecs, cb) {
      this.#timeoutMs = msecs
      if (cb != null) this.once('timeout', cb)
      return this
    }
    setNoDelay() { return this }
    setSocketKeepAlive() { return this }
    flushHeaders() {}
    _write = (chunk, encoding, cb) => {
      const bytes = typeof chunk === 'string'
        ? new Uint8Array(Buffer.from(
            chunk, typeof encoding === 'string' ? encoding : 'utf8'))
        : chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(Buffer.from(String(chunk)))
      this.#chunks.push(new Uint8Array(bytes))
      cb()
    }
    end = (chunk, encoding, cb) => {
      if (typeof chunk === 'function') {
        cb = chunk
        chunk = undefined
      } else if (typeof encoding === 'function') {
        cb = encoding
        encoding = undefined
      }
      if (chunk != null) this._write(chunk, encoding, () => {})
      if (typeof cb === 'function') cb()
      if (!this.#sent) {
        this.#sent = true
        void this.#send()
      }
      return this
    }
    abort() {
      this.aborted = true
      this.destroy()
    }
    destroy(err) {
      this.destroyed = true
      if (err != null && this.listenerCount('error') > 0) {
        this.emit('error', err)
      }
      this.emit('close')
      return this
    }
    async #send() {
      const options = this.#options
      const port = Number(
        options.port ?? (this.protocol === 'https:' ? 443 : 80))
      const headers = {}
      for (const { name, value } of this.#headerMap.values()) {
        headers[name] = Array.isArray(value) ? value.join(', ') : value
      }
      const hasHost = Object.keys(headers)
        .some((k) => k.toLowerCase() === 'host')
      if (!hasHost) {
        headers.Host = port === 80 || port === 443
          ? this.host : `${this.host}:${port}`
      }
      const body = Buffer.concat(this.#chunks.map((c) => Buffer.from(c)))
      try {
        const local = isLocalHost(this.host)
          ? serversByPort.get(port) : undefined
        if (local != null) {
          await new Promise((resolve) => {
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
                this.#deliverResponse(
                  response.status,
                  response.statusMessage ?? null,
                  response.headers,
                  response.body)
                resolve()
              })
          })
          return
        }
        const url = `${this.protocol}//${this.host}:${port}${this.path}`
        const init = { method: this.method, headers, redirect: 'manual' }
        if (this.method !== 'GET' && this.method !== 'HEAD' &&
            body.length > 0) {
          init.body = new Uint8Array(body)
        }
        if (this.#timeoutMs > 0 && typeof AbortSignal !== 'undefined' &&
            typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(this.#timeoutMs)
        }
        const fetchImpl = deps.fetch ?? globalThis.fetch
        const response = await fetchImpl(url, init)
        const responseBody = new Uint8Array(await response.arrayBuffer())
        const responseHeaders = []
        response.headers.forEach((value, name) => {
          responseHeaders.push([name, value])
        })
        this.#deliverResponse(
          response.status,
          response.statusText || null,
          responseHeaders,
          responseBody)
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e))
        if (this.listenerCount('error') > 0) this.emit('error', err)
        else throw err
      }
    }
    #deliverResponse(status, statusMessage, headers, body) {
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
      this.#onResponse?.(res)
    }
  }

  function isLocalHost(host) {
    return host === 'localhost' || host === '127.0.0.1' ||
      host === '::1' || host === '[::1]' || host === '0.0.0.0'
  }

  function lowerCaseHeaders(headers) {
    const out = {}
    for (const [name, value] of Object.entries(headers)) {
      out[name.toLowerCase()] = value
    }
    return out
  }

  function parseClientArgs(args, defaultProtocol) {
    let options = {}
    let cb
    for (const arg of args) {
      if (typeof arg === 'function') cb = arg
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
          options.auth =
            `${decodeURIComponent(url.username)}:` +
            `${decodeURIComponent(url.password)}`
        }
      } else if (arg != null && typeof arg === 'object') {
        options = { ...options, ...arg }
      }
    }
    options.protocol ??= defaultProtocol
    if (options.auth != null && options.headers?.authorization == null) {
      options.headers = {
        ...options.headers,
        authorization:
          `Basic ${Buffer.from(options.auth).toString('base64')}`
      }
    }
    return { options, cb }
  }

  function makeClient(protocol) {
    const request = (...args) => {
      const { options, cb } = parseClientArgs(args, protocol)
      return new ClientRequest(options, cb)
    }
    const get = (...args) => {
      const req = request(...args)
      req.end()
      return req
    }
    return { request, get }
  }

  const httpClient = makeClient('http:')
  const httpsClient = makeClient('https:')

  const createServer = (optionsOrHandler, maybeHandler) => {
    const handler = typeof optionsOrHandler === 'function'
      ? optionsOrHandler : maybeHandler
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
    validateHeaderName: (name) => {
      if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name)) {
        throw new TypeError(`Invalid character in header name: ${name}`)
      }
    },
    validateHeaderValue: (name, value) => {
      if (value == null) {
        throw new TypeError(
          `Invalid value "${String(value)}" for header "${name}"`)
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
      listen() { throw deps.unsupported('net.Server.listen') }
    },
    createServer: () => { throw deps.unsupported('net.createServer') },
    connect: () => { throw deps.unsupported('net.connect') },
    createConnection: () => {
      throw deps.unsupported('net.createConnection')
    },
    isIP: (input) => /^\d+\.\d+\.\d+\.\d+$/.test(input)
      ? 4 : input.includes(':') ? 6 : 0,
    isIPv4: (input) => /^\d+\.\d+\.\d+\.\d+$/.test(input),
    isIPv6: (input) => input.includes(':')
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
        const headers = {}
        new Headers(init?.headers).forEach((value, name) => {
          headers[name] = value
        })
        headers.host ??= url.host
        let body = new Uint8Array(0)
        if (init?.body != null) {
          body = new Uint8Array(
            await new Response(init.body).arrayBuffer())
        }
        return await new Promise((resolve) => {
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
                // Response コンストラクタが拒否するヘッダは落とす
                if (name.toLowerCase() === 'content-length' ||
                    name.toLowerCase() === 'transfer-encoding') {
                  continue
                }
                responseHeaders.append(name, value)
              }
              resolve(new Response(
                response.status === 204 || response.status === 304
                  ? null : new Uint8Array(response.body),
                {
                  status: response.status,
                  statusText: response.statusMessage ?? '',
                  headers: responseHeaders
                }))
            })
        })
      })()
    },
    closeAll: () => {
      for (const server of [...serversById.values()]) server.close()
    }
  }
}
