// x11-bridge.js -- Worker-side JS bridge for the _tkinter socket shim.
//
// The C shim (avfs_x_shim.c, inside the _tkinter side module) reaches
// this object through EM_JS trampolines reading
// globalThis.__avfs_x11_bridge__.  Install it before importing
// _tkinter:
//
//   import { createX11Channels, installX11Bridge } from './x11-bridge.js'
//   const channels = createX11Channels()          // main thread
//   attachX11Pump(shim, channels)                 // main thread (x11-pump.js)
//   worker.postMessage({ channels })              // SABs clone as-is
//   // in the Worker:
//   installX11Bridge(channels)
//
// Channels are pre-distributed at process spawn because connect()
// runs while the Worker thread is blocked in C: it cannot ask main
// for a fresh SAB (a SAB reference cannot travel through a SAB).
// Default pool: 4 channels, c2s 2MB / s2c 1MB each (design doc 3.3).
//
// Ring layout matches src/display/transport.js:
//   header Int32[4] = [writePos, readPos, closed, -], then data.
//   pos counters increase monotonically; slot = pos % capacity.
// Control SAB: Int32[4] = [state, generation, clientClosed, serverClosed]
//   state: 0=FREE 1=CLAIMED 2=OPEN 3=CLOSING
//
// Error convention towards C: negative symbolic codes
//   -1 EAGAIN, -2 ECONNREFUSED, -3 EPIPE, -4 ENOTCONN,
//   -5 EINVAL, -6 ENOENT   (C maps them to errno constants;
//   Emscripten errno values are WASI-numbered.)

export const X11_STATE = { FREE: 0, CLAIMED: 1, OPEN: 2, CLOSING: 3 }
export const X11_ERR = {
  EAGAIN: -1, ECONNREFUSED: -2, EPIPE: -3,
  ENOTCONN: -4, EINVAL: -5, ENOENT: -6
}

const HEADER_BYTES = 16

export function createX11Ring(capacity) {
  return new SharedArrayBuffer(HEADER_BYTES + capacity)
}

export function createX11Channels(count = 4,
  { c2sCapacity = 2 * 1024 * 1024, s2cCapacity = 1024 * 1024 } = {}) {
  const channels = []
  for (let i = 0; i < count; i++) {
    channels.push({
      c2s: createX11Ring(c2sCapacity),
      s2c: createX11Ring(s2cCapacity),
      control: new SharedArrayBuffer(16)
    })
  }
  return channels
}

export function ringViews(sab) {
  return {
    header: new Int32Array(sab, 0, 4),
    data: new Uint8Array(sab, HEADER_BYTES)
  }
}

function ringAvailable(views) {
  return Atomics.load(views.header, 0) - Atomics.load(views.header, 1)
}
function ringFree(views) {
  return views.data.length - ringAvailable(views)
}
function ringClosed(views) {
  return Atomics.load(views.header, 2) !== 0
}

// Copy n bytes out of a ring into heap[ptr..].  peek: do not advance.
function ringReadInto(views, heap, ptr, n, peek) {
  const cap = views.data.length
  const readPos = Atomics.load(views.header, 1)
  const start = readPos % cap
  const first = Math.min(n, cap - start)
  heap.set(views.data.subarray(start, start + first), ptr)
  if (n > first) heap.set(views.data.subarray(0, n - first), ptr + first)
  if (!peek) {
    Atomics.store(views.header, 1, readPos + n)
    Atomics.notify(views.header, 1)
  }
}

// Copy n bytes from heap[ptr..] into a ring.  Caller ensured space.
function ringWriteFrom(views, heap, ptr, n) {
  const cap = views.data.length
  const writePos = Atomics.load(views.header, 0)
  const start = writePos % cap
  const first = Math.min(n, cap - start)
  views.data.set(heap.subarray(ptr, ptr + first), start)
  if (n > first) views.data.set(heap.subarray(ptr + first, ptr + n), 0)
  Atomics.store(views.header, 0, writePos + n)
  Atomics.notify(views.header, 0)
}

class X11Bridge {
  constructor(channels) {
    this.channels = channels.map((ch) => ({
      c2s: ringViews(ch.c2s),
      s2c: ringViews(ch.s2c),
      control: new Int32Array(ch.control)
    }))
    this.channelCount = this.channels.length
  }

  #chan(index) {
    return this.channels[index] ?? null
  }

  /** Claim a FREE channel for a new connection.  -> index | -errno */
  claim() {
    for (let i = 0; i < this.channels.length; i++) {
      const ch = this.channels[i]
      const prev = Atomics.compareExchange(
        ch.control, 0, X11_STATE.FREE, X11_STATE.CLAIMED)
      if (prev !== X11_STATE.FREE) continue
      for (const ring of [ch.c2s, ch.s2c]) {
        Atomics.store(ring.header, 0, 0)
        Atomics.store(ring.header, 1, 0)
        Atomics.store(ring.header, 2, 0)
        Atomics.notify(ring.header, 0)
        Atomics.notify(ring.header, 1)
      }
      Atomics.store(ch.control, 2, 0) // clientClosed
      Atomics.store(ch.control, 3, 0) // serverClosed
      Atomics.store(ch.control, 0, X11_STATE.OPEN)
      Atomics.notify(ch.control, 0)
      return i
    }
    return X11_ERR.ECONNREFUSED
  }

  /**
   * Read up to len bytes from s2c into the wasm heap.
   * Blocking unless nonblock.  -> n (0 = EOF) | -errno
   */
  read(index, ptr, len, peek, nonblock, heap) {
    const ch = this.#chan(index)
    if (!ch) return X11_ERR.ENOTCONN
    for (;;) {
      const avail = ringAvailable(ch.s2c)
      if (avail > 0) {
        const n = Math.min(avail, len)
        ringReadInto(ch.s2c, heap, ptr, n, !!peek)
        return n
      }
      if (ringClosed(ch.s2c)) return 0 // EOF
      if (nonblock) return X11_ERR.EAGAIN
      Atomics.wait(ch.s2c.header, 0, Atomics.load(ch.s2c.header, 0))
    }
  }

  /**
   * Write len bytes from the wasm heap into c2s.
   * Blocking: writes everything (or errors).  Nonblocking: writes
   * what fits, EAGAIN if nothing fits.  -> n | -errno
   */
  write(index, ptr, len, nonblock, heap) {
    const ch = this.#chan(index)
    if (!ch) return X11_ERR.ENOTCONN
    let done = 0
    while (done < len) {
      if (ringClosed(ch.c2s) || Atomics.load(ch.control, 3) !== 0) {
        return done > 0 ? done : X11_ERR.EPIPE
      }
      const free = ringFree(ch.c2s)
      if (free > 0) {
        const n = Math.min(free, len - done)
        ringWriteFrom(ch.c2s, heap, ptr + done, n)
        done += n
        continue
      }
      if (nonblock) return done > 0 ? done : X11_ERR.EAGAIN
      Atomics.wait(ch.c2s.header, 1, Atomics.load(ch.c2s.header, 1))
    }
    return done
  }

  available(index) {
    const ch = this.#chan(index)
    return ch ? ringAvailable(ch.s2c) : 0
  }

  freeSpace(index) {
    const ch = this.#chan(index)
    return ch ? ringFree(ch.c2s) : 0
  }

  /** EOF: server closed s2c and everything queued has been read. */
  isEof(index) {
    const ch = this.#chan(index)
    if (!ch) return 1
    return ringClosed(ch.s2c) && ringAvailable(ch.s2c) === 0 ? 1 : 0
  }

  /**
   * Wait for readiness.  -> mask (1=readable/EOF, 2=writable/closed)
   * timeoutMs < 0 waits in bounded slices until ready.
   */
  wait(index, wantRead, wantWrite, timeoutMs) {
    const ch = this.#chan(index)
    if (!ch) return 3
    const deadline = timeoutMs < 0 ? null : Date.now() + timeoutMs
    for (;;) {
      let mask = 0
      if (wantRead &&
          (ringAvailable(ch.s2c) > 0 || ringClosed(ch.s2c))) mask |= 1
      if (wantWrite &&
          (ringFree(ch.c2s) > 0 || ringClosed(ch.c2s) ||
           Atomics.load(ch.control, 3) !== 0)) mask |= 2
      if (mask !== 0) return mask
      let slice = 100
      if (deadline != null) {
        slice = deadline - Date.now()
        if (slice <= 0) return 0
        if (slice > 100) slice = 100
      }
      // Sleep on the ring the caller cares about; when both are
      // wanted, poll at 5ms (one Atomics.wait can only watch one
      // location).  Notifies: s2c writePos on server->client data
      // and on close; c2s readPos when the pump drains.
      if (wantRead && !wantWrite) {
        Atomics.wait(ch.s2c.header, 0,
          Atomics.load(ch.s2c.header, 0), slice)
      } else if (wantWrite && !wantRead) {
        Atomics.wait(ch.c2s.header, 1,
          Atomics.load(ch.c2s.header, 1), slice)
      } else {
        Atomics.wait(ch.s2c.header, 0,
          Atomics.load(ch.s2c.header, 0), Math.min(slice, 5))
      }
    }
  }

  /** Client close(): no more writes; pump frees the channel. */
  close(index) {
    const ch = this.#chan(index)
    if (!ch) return
    Atomics.store(ch.control, 2, 1) // clientClosed
    Atomics.store(ch.c2s.header, 2, 1)
    Atomics.notify(ch.c2s.header, 0)
    Atomics.notify(ch.control, 2)
    if (Atomics.load(ch.control, 0) === X11_STATE.OPEN) {
      Atomics.store(ch.control, 0, X11_STATE.CLOSING)
      Atomics.notify(ch.control, 0)
    }
  }

  /** shutdown(SHUT_WR): EOF to the server, reads continue. */
  shutdownWrite(index) {
    const ch = this.#chan(index)
    if (!ch) return
    Atomics.store(ch.c2s.header, 2, 1)
    Atomics.notify(ch.c2s.header, 0)
  }
}

/** Install the bridge on globalThis (Worker side).  Returns it. */
export function installX11Bridge(channels) {
  const bridge = new X11Bridge(channels)
  globalThis.__avfs_x11_bridge__ = bridge
  return bridge
}

/**
 * Remove the bridge (process exit).  Reused warm Workers must not
 * retain the previous run's SAB channels until the next run.
 */
export function uninstallX11Bridge() {
  delete globalThis.__avfs_x11_bridge__
}
