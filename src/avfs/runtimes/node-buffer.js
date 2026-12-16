// node:buffer の最小互換実装（avfs Node ランタイム用）。
// stream / http が共有するため node.js から分離した。
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export class Buffer extends Uint8Array {
  static from(data, encodingOrOffset, length) {
    if (typeof data === 'string') {
      const encoding = encodingOrOffset
      if (encoding === 'base64' || encoding === 'base64url') {
        const normalized = data.replace(/-/g, '+').replace(/_/g, '/')
        const bin = atob(normalized)
        const out = new Buffer(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
      }
      if (encoding === 'hex') {
        const out = new Buffer(Math.floor(data.length / 2))
        for (let i = 0; i < out.length; i++) {
          out[i] = parseInt(data.slice(i * 2, i * 2 + 2), 16)
        }
        return out
      }
      if (encoding === 'latin1' || encoding === 'binary') {
        const out = new Buffer(data.length)
        for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i) & 0xff
        return out
      }
      return new Buffer(encoder.encode(data))
    }
    if (data instanceof ArrayBuffer) {
      const offset = typeof encodingOrOffset === 'number'
        ? encodingOrOffset : 0
      return new Buffer(new Uint8Array(
        data, offset, length ?? (data.byteLength - offset)))
    }
    if (ArrayBuffer.isView(data)) {
      return new Buffer(new Uint8Array(
        data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)))
    }
    return new Buffer(Uint8Array.from(data))
  }
  static alloc(size, fill = 0) {
    const buf = new Buffer(size)
    if (fill) buf.fill(typeof fill === 'string' ? fill.charCodeAt(0) : fill)
    return buf
  }
  static allocUnsafe(size) { return new Buffer(size) }
  static allocUnsafeSlow(size) { return new Buffer(size) }
  static concat(list, totalLength) {
    const total = totalLength ?? list.reduce((n, b) => n + b.length, 0)
    const out = new Buffer(total)
    let at = 0
    for (const b of list) {
      if (at >= total) break
      out.set(b.subarray(0, total - at), at)
      at += b.length
    }
    return out
  }
  static isBuffer(value) { return value instanceof Buffer }
  static isEncoding(encoding) {
    return ['utf8', 'utf-8', 'hex', 'base64', 'base64url', 'latin1',
      'binary', 'ascii', 'ucs2', 'utf16le'].includes(
      String(encoding).toLowerCase())
  }
  static byteLength(data, encoding) {
    if (typeof data !== 'string') return data.length
    if (encoding === 'hex') return Math.floor(data.length / 2)
    if (encoding === 'base64' || encoding === 'base64url') {
      return Math.floor(data.replace(/=+$/, '').length * 3 / 4)
    }
    return encoder.encode(data).length
  }
  static compare(a, b) {
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1
  }
  toString(encoding = 'utf8', start = 0, end = this.length) {
    const view = this.subarray(start, end)
    if (encoding === 'hex') {
      return [...view].map((b) => b.toString(16).padStart(2, '0')).join('')
    }
    if (encoding === 'base64' || encoding === 'base64url') {
      let bin = ''
      for (const b of view) bin += String.fromCharCode(b)
      const b64 = btoa(bin)
      return encoding === 'base64url'
        ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
        : b64
    }
    if (encoding === 'latin1' || encoding === 'binary' ||
        encoding === 'ascii') {
      let out = ''
      for (const b of view) out += String.fromCharCode(b)
      return out
    }
    return decoder.decode(view)
  }
  write(string, offset = 0, length, encoding) {
    if (typeof offset === 'string') { encoding = offset; offset = 0 }
    if (typeof length === 'string') { encoding = length; length = undefined }
    const bytes = Buffer.from(String(string), encoding)
    const n = Math.min(bytes.length, length ?? bytes.length,
      this.length - offset)
    if (n > 0) this.set(bytes.subarray(0, n), offset)
    return Math.max(0, n)
  }
  slice(start, end) {
    // Node の Buffer#slice / subarray はメモリを共有する
    const view = super.subarray(start, end)
    Object.setPrototypeOf(view, Buffer.prototype)
    return view
  }
  subarray(start, end) {
    const view = super.subarray(start, end)
    Object.setPrototypeOf(view, Buffer.prototype)
    return view
  }
  equals(other) {
    return other != null && this.length === other.length &&
      this.every((b, i) => b === other[i])
  }
  compare(other) { return Buffer.compare(this, other) }
  indexOf(value, byteOffset = 0) {
    const needle = typeof value === 'number'
      ? null : Buffer.from(value)
    if (needle == null) return super.indexOf(value, byteOffset)
    if (needle.length === 0) return byteOffset
    outer: for (let i = byteOffset; i + needle.length <= this.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) continue outer
      }
      return i
    }
    return -1
  }
  includes(value, byteOffset = 0) {
    return this.indexOf(value, byteOffset) !== -1
  }
}
