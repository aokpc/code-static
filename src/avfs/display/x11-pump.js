// x11-pump.js -- main-thread pump between SAB channels and the
// XWayland shim (src/display/xwayland-shim.js).
//
//   import { createX11Channels } from './x11-bridge.js'
//   import { attachX11Pump } from './x11-pump.js'
//   const channels = createX11Channels()
//   const pump = attachX11Pump(xwaylandShim, channels)
//   worker.postMessage({ channels })
//   // on process kill: pump.close()
//
// Hard rule: never Atomics.wait on the main thread.  The s2c
// direction uses a non-blocking ring writer plus a send queue
// (GetImage replies can be MB-sized; the existing Wayland
// attachSabChannel writer blocks when the ring is full and must not
// be reused here -- design doc 1.4 / 3.3).  Waiting is done with
// Atomics.waitAsync (with a setTimeout fallback), raced across the
// locations that can change state, each bounded to 50ms so close /
// kill handling stays responsive even if a notify is missed.
//
// Per-channel lifecycle (control SAB state machine, design doc 3.2):
//   FREE --(worker claim)--> OPEN --(client close)--> CLOSING
//   The XConnection is created lazily on first client data, so
//   unused pool channels do not spawn root windows.
//   c2s closed + drained -> conn.close(), s2c closed, queue dropped,
//   serverClosed=1; once clientClosed is also set the rings are
//   reset and the channel returns to FREE (generation++).
//   shutdown(SHUT_WR) without close() therefore keeps the channel
//   occupied until close(), which is the correct socket semantics.

import { X11_STATE, ringViews } from './x11-bridge.js'

function waitAsyncOrTimeout(header, index, value, timeoutMs) {
  if (typeof Atomics.waitAsync === 'function') {
    const result = Atomics.waitAsync(header, index, value, timeoutMs)
    if (result.async) return result.value
    return Promise.resolve(result.value)
  }
  return new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 4)))
}

class ChannelPump {
  constructor(shim, channel, index, log) {
    this.shim = shim
    this.index = index
    this.log = log
    this.c2s = ringViews(channel.c2s)
    this.s2c = ringViews(channel.s2c)
    this.control = new Int32Array(channel.control)
    this.conn = null
    this.sendQueue = [] // Uint8Array chunks waiting for s2c space
    this.sendQueueBytes = 0
    this.serverDone = false // conn closed, s2c closed flag set
    this.stopped = false
    this.bytesC2S = 0
    this.bytesS2C = 0
    this.connections = 0
  }

  #c2sAvailable() {
    return Atomics.load(this.c2s.header, 0) -
      Atomics.load(this.c2s.header, 1)
  }

  #c2sClosed() {
    return Atomics.load(this.c2s.header, 2) !== 0
  }

  #s2cFree() {
    return this.s2c.data.length -
      (Atomics.load(this.s2c.header, 0) - Atomics.load(this.s2c.header, 1))
  }

  #ensureConn() {
    if (this.conn != null) return this.conn
    this.connections++
    this.conn = this.shim.connect((bytes) => this.#enqueue(bytes))
    this.log?.(`x11-pump[${this.index}]: connection #${this.connections} open`)
    return this.conn
  }

  #enqueue(bytes) {
    if (this.serverDone || this.stopped) return
    // Copy: the shim may reuse its send buffer.
    const copy = bytes.slice()
    this.sendQueue.push(copy)
    this.sendQueueBytes += copy.length
    this.bytesS2C += copy.length
    this.#drainSendQueue()
  }

  /** Non-blocking s2c writer: move what fits, keep the rest queued. */
  #drainSendQueue() {
    while (this.sendQueue.length > 0) {
      const free = this.#s2cFree()
      if (free <= 0) return
      const head = this.sendQueue[0]
      const n = Math.min(free, head.length)
      const cap = this.s2c.data.length
      const writePos = Atomics.load(this.s2c.header, 0)
      const start = writePos % cap
      const first = Math.min(n, cap - start)
      this.s2c.data.set(head.subarray(0, first), start)
      if (n > first) this.s2c.data.set(head.subarray(first, n), 0)
      Atomics.store(this.s2c.header, 0, writePos + n)
      Atomics.notify(this.s2c.header, 0)
      this.sendQueueBytes -= n
      if (n === head.length) this.sendQueue.shift()
      else this.sendQueue[0] = head.subarray(n)
    }
  }

  /** Move all available c2s bytes into the XConnection. */
  #drainC2S() {
    for (;;) {
      const avail = this.#c2sAvailable()
      if (avail <= 0) return
      const cap = this.c2s.data.length
      const readPos = Atomics.load(this.c2s.header, 1)
      const start = readPos % cap
      const first = Math.min(avail, cap - start)
      const chunk = new Uint8Array(avail)
      chunk.set(this.c2s.data.subarray(start, start + first), 0)
      if (avail > first) {
        chunk.set(this.c2s.data.subarray(0, avail - first), first)
      }
      Atomics.store(this.c2s.header, 1, readPos + avail)
      Atomics.notify(this.c2s.header, 1)
      this.bytesC2S += avail
      this.#ensureConn().receive(chunk)
      // receive() may enqueue replies synchronously; they were
      // already offered to the ring by #enqueue.
    }
  }

  #finishServerSide() {
    if (this.serverDone) return
    this.serverDone = true
    if (this.conn != null) {
      this.conn.close()
      this.conn = null
    }
    this.sendQueue = []
    this.sendQueueBytes = 0
    Atomics.store(this.control, 3, 1) // serverClosed
    Atomics.store(this.s2c.header, 2, 1) // s2c EOF
    Atomics.notify(this.s2c.header, 0)
    this.log?.(`x11-pump[${this.index}]: server side closed ` +
      `(c2s=${this.bytesC2S}B s2c=${this.bytesS2C}B)`)
  }

  #maybeFree() {
    if (!this.serverDone) return false
    if (Atomics.load(this.control, 2) === 0) return false // client open
    for (const ring of [this.c2s, this.s2c]) {
      Atomics.store(ring.header, 0, 0)
      Atomics.store(ring.header, 1, 0)
      Atomics.store(ring.header, 2, 0)
      Atomics.notify(ring.header, 0)
      Atomics.notify(ring.header, 1)
    }
    Atomics.store(this.control, 2, 0)
    Atomics.store(this.control, 3, 0)
    Atomics.add(this.control, 1, 1) // generation++
    Atomics.store(this.control, 0, X11_STATE.FREE)
    Atomics.notify(this.control, 0)
    this.serverDone = false
    this.log?.(`x11-pump[${this.index}]: channel FREE ` +
      `(generation=${Atomics.load(this.control, 1)})`)
    return true
  }

  async run() {
    while (!this.stopped) {
      const state = Atomics.load(this.control, 0)
      if (state !== X11_STATE.FREE) {
        this.#drainC2S()
        this.#drainSendQueue()
        if (this.#c2sClosed() && this.#c2sAvailable() === 0) {
          this.#finishServerSide()
        }
        this.#maybeFree()
      }
      // Wait for anything that can change: client data / close
      // (c2s writePos + closed flag share notify on index 0),
      // clientClosed, s2c space (readPos), or channel claim.
      const waits = [
        waitAsyncOrTimeout(this.c2s.header, 0,
          Atomics.load(this.c2s.header, 0), 50),
        waitAsyncOrTimeout(this.control, 0,
          Atomics.load(this.control, 0), 50),
        waitAsyncOrTimeout(this.control, 2,
          Atomics.load(this.control, 2), 50)
      ]
      if (this.sendQueue.length > 0) {
        waits.push(waitAsyncOrTimeout(this.s2c.header, 1,
          Atomics.load(this.s2c.header, 1), 50))
      }
      await Promise.race(waits)
    }
  }

  close() {
    this.stopped = true
    if (this.conn != null ||
        Atomics.load(this.control, 0) !== X11_STATE.FREE) {
      this.#finishServerSide()
    }
    // Wake the run loop so it can observe `stopped`.
    Atomics.notify(this.c2s.header, 0)
    Atomics.notify(this.control, 0)
  }

  stats() {
    return {
      index: this.index,
      state: Atomics.load(this.control, 0),
      generation: Atomics.load(this.control, 1),
      connections: this.connections,
      bytesC2S: this.bytesC2S,
      bytesS2C: this.bytesS2C,
      queuedS2C: this.sendQueueBytes,
      hasConn: this.conn != null
    }
  }
}

/**
 * Attach pumps for all channels to an XWaylandShim.
 * options.log: optional (msg) => void.
 * Returns { close(), stats() }.
 */
export function attachX11Pump(shim, channels, options = {}) {
  const pumps = channels.map(
    (ch, i) => new ChannelPump(shim, ch, i, options.log))
  for (const pump of pumps) {
    pump.run().catch((err) => {
      console.error(`x11-pump[${pump.index}] failed:`, err)
    })
  }
  return {
    pumps,
    close() {
      for (const pump of pumps) pump.close()
    },
    stats() {
      return pumps.map((p) => p.stats())
    }
  }
}
