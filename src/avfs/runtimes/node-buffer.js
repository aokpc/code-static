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

  // 数値読み書き（DataView経由）
  #view() { return new DataView(this.buffer, this.byteOffset, this.byteLength) }
  readUInt8(offset = 0) { return this[offset] }
  readInt8(offset = 0) { return this.#view().getInt8(offset) }
  readUInt16LE(offset = 0) { return this.#view().getUint16(offset, true) }
  readUInt16BE(offset = 0) { return this.#view().getUint16(offset, false) }
  readInt16LE(offset = 0) { return this.#view().getInt16(offset, true) }
  readInt16BE(offset = 0) { return this.#view().getInt16(offset, false) }
  readUInt32LE(offset = 0) { return this.#view().getUint32(offset, true) }
  readUInt32BE(offset = 0) { return this.#view().getUint32(offset, false) }
  readInt32LE(offset = 0) { return this.#view().getInt32(offset, true) }
  readInt32BE(offset = 0) { return this.#view().getInt32(offset, false) }
  readFloatLE(offset = 0) { return this.#view().getFloat32(offset, true) }
  readFloatBE(offset = 0) { return this.#view().getFloat32(offset, false) }
  readDoubleLE(offset = 0) { return this.#view().getFloat64(offset, true) }
  readDoubleBE(offset = 0) { return this.#view().getFloat64(offset, false) }
  readBigUInt64LE(offset = 0) { return this.#view().getBigUint64(offset, true) }
  readBigUInt64BE(offset = 0) { return this.#view().getBigUint64(offset, false) }
  readBigInt64LE(offset = 0) { return this.#view().getBigInt64(offset, true) }
  readBigInt64BE(offset = 0) { return this.#view().getBigInt64(offset, false) }
  readUIntLE(offset, byteLength) {
    let value = 0
    for (let i = byteLength - 1; i >= 0; i--) value = value * 256 + this[offset + i]
    return value
  }
  readUIntBE(offset, byteLength) {
    let value = 0
    for (let i = 0; i < byteLength; i++) value = value * 256 + this[offset + i]
    return value
  }
  readIntLE(offset, byteLength) {
    const value = this.readUIntLE(offset, byteLength)
    const sign = 2 ** (byteLength * 8 - 1)
    return value >= sign ? value - sign * 2 : value
  }
  readIntBE(offset, byteLength) {
    const value = this.readUIntBE(offset, byteLength)
    const sign = 2 ** (byteLength * 8 - 1)
    return value >= sign ? value - sign * 2 : value
  }
  writeUInt8(value, offset = 0) { this[offset] = value & 0xff; return offset + 1 }
  writeInt8(value, offset = 0) { this.#view().setInt8(offset, value); return offset + 1 }
  writeUInt16LE(value, offset = 0) { this.#view().setUint16(offset, value, true); return offset + 2 }
  writeUInt16BE(value, offset = 0) { this.#view().setUint16(offset, value, false); return offset + 2 }
  writeInt16LE(value, offset = 0) { this.#view().setInt16(offset, value, true); return offset + 2 }
  writeInt16BE(value, offset = 0) { this.#view().setInt16(offset, value, false); return offset + 2 }
  writeUInt32LE(value, offset = 0) { this.#view().setUint32(offset, value, true); return offset + 4 }
  writeUInt32BE(value, offset = 0) { this.#view().setUint32(offset, value, false); return offset + 4 }
  writeInt32LE(value, offset = 0) { this.#view().setInt32(offset, value, true); return offset + 4 }
  writeInt32BE(value, offset = 0) { this.#view().setInt32(offset, value, false); return offset + 4 }
  writeFloatLE(value, offset = 0) { this.#view().setFloat32(offset, value, true); return offset + 4 }
  writeFloatBE(value, offset = 0) { this.#view().setFloat32(offset, value, false); return offset + 4 }
  writeDoubleLE(value, offset = 0) { this.#view().setFloat64(offset, value, true); return offset + 8 }
  writeDoubleBE(value, offset = 0) { this.#view().setFloat64(offset, value, false); return offset + 8 }
  writeBigUInt64LE(value, offset = 0) { this.#view().setBigUint64(offset, BigInt(value), true); return offset + 8 }
  writeBigUInt64BE(value, offset = 0) { this.#view().setBigUint64(offset, BigInt(value), false); return offset + 8 }
  writeBigInt64LE(value, offset = 0) { this.#view().setBigInt64(offset, BigInt(value), true); return offset + 8 }
  writeBigInt64BE(value, offset = 0) { this.#view().setBigInt64(offset, BigInt(value), false); return offset + 8 }
  writeUIntLE(value, offset, byteLength) {
    for (let i = 0; i < byteLength; i++) { this[offset + i] = value & 0xff; value = Math.floor(value / 256) }
    return offset + byteLength
  }
  writeUIntBE(value, offset, byteLength) {
    for (let i = byteLength - 1; i >= 0; i--) { this[offset + i] = value & 0xff; value = Math.floor(value / 256) }
    return offset + byteLength
  }
  writeIntLE(value, offset, byteLength) {
    return this.writeUIntLE(value < 0 ? value + 2 ** (byteLength * 8) : value, offset, byteLength)
  }
  writeIntBE(value, offset, byteLength) {
    return this.writeUIntBE(value < 0 ? value + 2 ** (byteLength * 8) : value, offset, byteLength)
  }
  swap16() {
    for (let i = 0; i + 1 < this.length; i += 2) { const t = this[i]; this[i] = this[i + 1]; this[i + 1] = t }
    return this
  }
  swap32() {
    for (let i = 0; i + 3 < this.length; i += 4) {
      const a = this[i], b = this[i + 1]
      this[i] = this[i + 3]; this[i + 1] = this[i + 2]; this[i + 2] = b; this[i + 3] = a
    }
    return this
  }
  swap64() {
    for (let i = 0; i + 7 < this.length; i += 8) {
      for (let j = 0; j < 4; j++) { const t = this[i + j]; this[i + j] = this[i + 7 - j]; this[i + 7 - j] = t }
    }
    return this
  }
  copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
    const n = Math.max(0, Math.min(sourceEnd - sourceStart, target.length - targetStart))
    target.set(this.subarray(sourceStart, sourceStart + n), targetStart)
    return n
  }
  fill(value, offset = 0, end = this.length, encoding) {
    if (typeof offset === 'string') { encoding = offset; offset = 0; end = this.length }
    if (typeof end === 'string') { encoding = end; end = this.length }
    if (typeof value === 'number') { super.fill(value & 0xff, offset, end); return this }
    const bytes = Buffer.from(value, encoding)
    if (bytes.length === 0) { super.fill(0, offset, end); return this }
    for (let i = offset; i < end; i++) this[i] = bytes[(i - offset) % bytes.length]
    return this
  }
  toJSON() { return { type: 'Buffer', data: [...this] } }
  lastIndexOf(value, byteOffset = this.length - 1) {
    const needle = typeof value === 'number' ? null : Buffer.from(value)
    if (needle == null) return super.lastIndexOf(value, byteOffset)
    if (needle.length === 0) return byteOffset
    outer: for (let i = Math.min(byteOffset, this.length - needle.length); i >= 0; i--) {
      for (let j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) continue outer
      }
      return i
    }
    return -1
  }
}
Buffer.poolSize = 8192
