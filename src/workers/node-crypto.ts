// node:crypto の自前実装（独自Node.js第2段階）。
//
// createHash / createHmac は同期APIのためWebCrypto（非同期）では
// 代替できず、純JSで実装する。対応: md5 / sha1 / sha224 / sha256 /
// sha384 / sha512 / sha512-224 / sha512-256 / sha3-224/256/384/512、
// HMAC、PBKDF2、scrypt、HKDF、timingSafeEqual、乱数系。
// 暗号化（createCipheriv等）・署名・鍵生成は理由付きエラー。
// 依存追加なし（自作）。検証は src/node/compat-tests.mjs で
// 実Nodeのcryptoと突き合わせる。
import streamShim from './node-stream-shim'

type BufferCtor = {
  from(data: Uint8Array | string, encoding?: string): Uint8Array & {
    toString(encoding?: string): string
  }
  alloc(size: number): Uint8Array
  concat(list: Uint8Array[]): Uint8Array
  isBuffer(value: unknown): boolean
}

const encoder = new TextEncoder()

function toBytes(
  Buffer: BufferCtor,
  data: unknown,
  encoding?: string
): Uint8Array {
  if (typeof data === 'string') {
    return encoding != null && encoding !== 'utf8' && encoding !== 'utf-8'
      ? new Uint8Array(Buffer.from(data, encoding))
      : encoder.encode(data)
  }
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  throw new TypeError('The "data" argument must be of type string or Buffer')
}

function digestOut(
  Buffer: BufferCtor,
  bytes: Uint8Array,
  encoding?: string
): unknown {
  const buf = Buffer.from(new Uint8Array(bytes))
  return encoding != null ? buf.toString(encoding) : buf
}

// --- MD5 ---

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
]
const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32)
)

function md5(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8
  const padded = new Uint8Array(
    Math.ceil((data.length + 9) / 64) * 64
  )
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, bitLen >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor(bitLen / 2 ** 32), true)
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]
  const m = new Uint32Array(16)
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true)
    let [a, b, c, d] = [a0, b0, c0, d0]
    for (let i = 0; i < 64; i++) {
      let f: number
      let g: number
      if (i < 16) {
        f = (b & c) | (~b & d)
        g = i
      } else if (i < 32) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        f = b ^ c ^ d
        g = (3 * i + 5) % 16
      } else {
        f = c ^ (b | ~d)
        g = (7 * i) % 16
      }
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0
      const rotated = (sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i]))
      a = d
      d = c
      c = b
      b = (b + rotated) >>> 0
    }
    a0 = (a0 + a) >>> 0
    b0 = (b0 + b) >>> 0
    c0 = (c0 + c) >>> 0
    d0 = (d0 + d) >>> 0
  }
  const out = new Uint8Array(16)
  const outView = new DataView(out.buffer)
  ;[a0, b0, c0, d0].forEach((v, i) => outView.setUint32(i * 4, v, true))
  return out
}

// --- SHA-1 / SHA-2（32bit系） ---

function padMerkle(data: Uint8Array, littleEndianLength = false): Uint8Array {
  const bitLen = data.length * 8
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  if (littleEndianLength) {
    view.setUint32(padded.length - 8, bitLen >>> 0, true)
    view.setUint32(padded.length - 4, Math.floor(bitLen / 2 ** 32), true)
  } else {
    view.setUint32(padded.length - 4, bitLen >>> 0)
    view.setUint32(padded.length - 8, Math.floor(bitLen / 2 ** 32))
  }
  return padded
}

function sha1(data: Uint8Array): Uint8Array {
  const padded = padMerkle(data)
  const view = new DataView(padded.buffer)
  let h = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]
  const w = new Uint32Array(80)
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]
      w[i] = (x << 1) | (x >>> 31)
    }
    let [a, b, c, d, e] = h
    for (let i = 0; i < 80; i++) {
      let f: number
      let k: number
      if (i < 20) {
        f = (b & c) | (~b & d)
        k = 0x5a827999
      } else if (i < 40) {
        f = b ^ c ^ d
        k = 0x6ed9eba1
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d)
        k = 0x8f1bbcdc
      } else {
        f = b ^ c ^ d
        k = 0xca62c1d6
      }
      const temp =
        ((((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0)
      e = d
      d = c
      c = (b << 30) | (b >>> 2)
      b = a
      a = temp
    }
    h = h.map((v, i) => (v + [a, b, c, d, e][i]) >>> 0)
  }
  const out = new Uint8Array(20)
  const outView = new DataView(out.buffer)
  h.forEach((v, i) => outView.setUint32(i * 4, v))
  return out
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

function sha256Family(
  data: Uint8Array,
  initial: number[],
  outLength: number
): Uint8Array {
  const padded = padMerkle(data)
  const view = new DataView(padded.buffer)
  const h = [...initial]
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) >>> 0
      hh = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    const vars = [a, b, c, d, e, f, g, hh]
    for (let i = 0; i < 8; i++) h[i] = (h[i] + vars[i]) >>> 0
  }
  const out = new Uint8Array(32)
  const outView = new DataView(out.buffer)
  h.forEach((v, i) => outView.setUint32(i * 4, v))
  return out.slice(0, outLength)
}

// --- SHA-512系（BigInt 64bit） ---

const MASK64 = (1n << 64n) - 1n
const SHA512_K = [
  '428a2f98d728ae22', '7137449123ef65cd', 'b5c0fbcfec4d3b2f', 'e9b5dba58189dbbc',
  '3956c25bf348b538', '59f111f1b605d019', '923f82a4af194f9b', 'ab1c5ed5da6d8118',
  'd807aa98a3030242', '12835b0145706fbe', '243185be4ee4b28c', '550c7dc3d5ffb4e2',
  '72be5d74f27b896f', '80deb1fe3b1696b1', '9bdc06a725c71235', 'c19bf174cf692694',
  'e49b69c19ef14ad2', 'efbe4786384f25e3', '0fc19dc68b8cd5b5', '240ca1cc77ac9c65',
  '2de92c6f592b0275', '4a7484aa6ea6e483', '5cb0a9dcbd41fbd4', '76f988da831153b5',
  '983e5152ee66dfab', 'a831c66d2db43210', 'b00327c898fb213f', 'bf597fc7beef0ee4',
  'c6e00bf33da88fc2', 'd5a79147930aa725', '06ca6351e003826f', '142929670a0e6e70',
  '27b70a8546d22ffc', '2e1b21385c26c926', '4d2c6dfc5ac42aed', '53380d139d95b3df',
  '650a73548baf63de', '766a0abb3c77b2a8', '81c2c92e47edaee6', '92722c851482353b',
  'a2bfe8a14cf10364', 'a81a664bbc423001', 'c24b8b70d0f89791', 'c76c51a30654be30',
  'd192e819d6ef5218', 'd69906245565a910', 'f40e35855771202a', '106aa07032bbd1b8',
  '19a4c116b8d2d0c8', '1e376c085141ab53', '2748774cdf8eeb99', '34b0bcb5e19b48a8',
  '391c0cb3c5c95a63', '4ed8aa4ae3418acb', '5b9cca4f7763e373', '682e6ff3d6b2b8a3',
  '748f82ee5defb2fc', '78a5636f43172f60', '84c87814a1f0ab72', '8cc702081a6439ec',
  '90befffa23631e28', 'a4506cebde82bde9', 'bef9a3f7b2c67915', 'c67178f2e372532b',
  'ca273eceea26619c', 'd186b8c721c0c207', 'eada7dd6cde0eb1e', 'f57d4f7fee6ed178',
  '06f067aa72176fba', '0a637dc5a2c898a6', '113f9804bef90dae', '1b710b35131c471b',
  '28db77f523047d84', '32caab7b40c72493', '3c9ebe0a15c9bebc', '431d67c49c100d4c',
  '4cc5d4becb3e42b6', '597f299cfc657e2a', '5fcb6fab3ad6faec', '6c44198c4a475817'
].map((hex) => BigInt(`0x${hex}`))

function sha512Family(
  data: Uint8Array,
  initialHex: string[],
  outLength: number
): Uint8Array {
  const bitLen = BigInt(data.length) * 8n
  const padded = new Uint8Array(Math.ceil((data.length + 17) / 128) * 128)
  padded.set(data)
  padded[data.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setBigUint64(padded.length - 8, bitLen)
  const h = initialHex.map((hex) => BigInt(`0x${hex}`))
  const w = new Array<bigint>(80).fill(0n)
  const rotr = (x: bigint, n: bigint) =>
    ((x >> n) | (x << (64n - n))) & MASK64
  for (let offset = 0; offset < padded.length; offset += 128) {
    for (let i = 0; i < 16; i++) w[i] = view.getBigUint64(offset + i * 8)
    for (let i = 16; i < 80; i++) {
      const s0 = rotr(w[i - 15], 1n) ^ rotr(w[i - 15], 8n) ^ (w[i - 15] >> 7n)
      const s1 = rotr(w[i - 2], 19n) ^ rotr(w[i - 2], 61n) ^ (w[i - 2] >> 6n)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 80; i++) {
      const s1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (hh + s1 + ch + SHA512_K[i] + w[i]) & MASK64
      const s0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) & MASK64
      hh = g
      g = f
      f = e
      e = (d + temp1) & MASK64
      d = c
      c = b
      b = a
      a = (temp1 + temp2) & MASK64
    }
    const vars = [a, b, c, d, e, f, g, hh]
    for (let i = 0; i < 8; i++) h[i] = (h[i] + vars[i]) & MASK64
  }
  const out = new Uint8Array(64)
  const outView = new DataView(out.buffer)
  h.forEach((v, i) => outView.setBigUint64(i * 8, v & MASK64))
  return out.slice(0, outLength)
}

// --- SHA-3（Keccak-f1600） ---

const KECCAK_RC = [
  '0000000000000001', '0000000000008082', '800000000000808a', '8000000080008000',
  '000000000000808b', '0000000080000001', '8000000080008081', '8000000000008009',
  '000000000000008a', '0000000000000088', '0000000080008009', '000000008000000a',
  '000000008000808b', '800000000000008b', '8000000000008089', '8000000000008003',
  '8000000000008002', '8000000000000080', '000000000000800a', '800000008000000a',
  '8000000080008081', '8000000000008080', '0000000080000001', '8000000080008008'
].map((hex) => BigInt(`0x${hex}`))
const KECCAK_ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14]
]

function keccakF(state: bigint[]): void {
  const rotl = (x: bigint, n: number) =>
    n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK64
  for (let round = 0; round < 24; round++) {
    const c: bigint[] = []
    const d: bigint[] = []
    for (let x = 0; x < 5; x++) {
      c[x] =
        state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20]
    }
    for (let x = 0; x < 5; x++) {
      d[x] = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1)
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) state[x + 5 * y] ^= d[x]
    }
    const b = new Array<bigint>(25).fill(0n)
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(
          state[x + 5 * y],
          KECCAK_ROT[x][y]
        )
      }
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        state[x + 5 * y] =
          b[x + 5 * y] ^
          (~b[((x + 1) % 5) + 5 * y] & b[((x + 2) % 5) + 5 * y])
        state[x + 5 * y] &= MASK64
      }
    }
    state[0] ^= KECCAK_RC[round]
  }
}

function sha3(data: Uint8Array, outLength: number): Uint8Array {
  const rate = 200 - outLength * 2
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate)
  padded.set(data)
  padded[data.length] ^= 0x06
  padded[padded.length - 1] ^= 0x80
  const state = new Array<bigint>(25).fill(0n)
  const view = new DataView(padded.buffer)
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let i = 0; i < rate / 8; i++) {
      state[i] ^= view.getBigUint64(offset + i * 8, true)
    }
    keccakF(state)
  }
  const out = new Uint8Array(outLength)
  const outView = new DataView(out.buffer)
  let written = 0
  while (written < outLength) {
    for (let i = 0; i < rate / 8 && written < outLength; i++) {
      const lane = state[i]
      for (let j = 0; j < 8 && written < outLength; j++) {
        out[written++] = Number((lane >> BigInt(j * 8)) & 0xffn)
      }
    }
    if (written < outLength) keccakF(state)
  }
  void outView
  return out
}

// --- アルゴリズム表 ---

interface HashSpec {
  digest(data: Uint8Array): Uint8Array
  blockSize: number
  digestSize: number
}

const SHA256_IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
  0x1f83d9ab, 0x5be0cd19
]
const SHA224_IV = [
  0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511,
  0x64f98fa7, 0xbefa4fa4
]
const SHA512_IV = [
  '6a09e667f3bcc908', 'bb67ae8584caa73b', '3c6ef372fe94f82b', 'a54ff53a5f1d36f1',
  '510e527fade682d1', '9b05688c2b3e6c1f', '1f83d9abfb41bd6b', '5be0cd19137e2179'
]
const SHA384_IV = [
  'cbbb9d5dc1059ed8', '629a292a367cd507', '9159015a3070dd17', '152fecd8f70e5939',
  '67332667ffc00b31', '8eb44a8768581511', 'db0c2e0d64f98fa7', '47b5481dbefa4fa4'
]
const SHA512_224_IV = [
  '8c3d37c819544da2', '73e1996689dcd4d6', '1dfab7ae32ff9c82', '679dd514582f9fcf',
  '0f6d2b697bd44da8', '77e36f7304c48942', '3f9d85a86a1d36c8', '1112e6ad91d692a1'
]
const SHA512_256_IV = [
  '22312194fc2bf72c', '9f555fa3c84c64c2', '2393b86b6f53b151', '963877195940eabd',
  '96283ee2a88effe3', 'be5e1e2553863992', '2b0199fc2c85b8aa', '0eb72ddc81c52ca2'
]

const HASHES: Record<string, HashSpec> = {
  md5: { digest: md5, blockSize: 64, digestSize: 16 },
  sha1: { digest: sha1, blockSize: 64, digestSize: 20 },
  sha224: {
    digest: (d) => sha256Family(d, SHA224_IV, 28),
    blockSize: 64,
    digestSize: 28
  },
  sha256: {
    digest: (d) => sha256Family(d, SHA256_IV, 32),
    blockSize: 64,
    digestSize: 32
  },
  sha384: {
    digest: (d) => sha512Family(d, SHA384_IV, 48),
    blockSize: 128,
    digestSize: 48
  },
  sha512: {
    digest: (d) => sha512Family(d, SHA512_IV, 64),
    blockSize: 128,
    digestSize: 64
  },
  'sha512-224': {
    digest: (d) => sha512Family(d, SHA512_224_IV, 28),
    blockSize: 128,
    digestSize: 28
  },
  'sha512-256': {
    digest: (d) => sha512Family(d, SHA512_256_IV, 32),
    blockSize: 128,
    digestSize: 32
  },
  'sha3-224': { digest: (d) => sha3(d, 28), blockSize: 144, digestSize: 28 },
  'sha3-256': { digest: (d) => sha3(d, 32), blockSize: 136, digestSize: 32 },
  'sha3-384': { digest: (d) => sha3(d, 48), blockSize: 104, digestSize: 48 },
  'sha3-512': { digest: (d) => sha3(d, 64), blockSize: 72, digestSize: 64 }
}

function normalizeAlgo(algorithm: string): string {
  return algorithm.toLowerCase().replace(/_/g, '-')
}

function hashSpec(
  algorithm: string,
  unsupported: (name: string) => Error
): HashSpec {
  const spec = HASHES[normalizeAlgo(algorithm)]
  if (spec == null) throw unsupported(`crypto.createHash('${algorithm}')`)
  return spec
}

function hmacBytes(
  spec: HashSpec,
  key: Uint8Array,
  data: Uint8Array
): Uint8Array {
  let keyBytes = key
  if (keyBytes.length > spec.blockSize) keyBytes = spec.digest(keyBytes)
  const inner = new Uint8Array(spec.blockSize + data.length)
  const outerPad = new Uint8Array(spec.blockSize)
  for (let i = 0; i < spec.blockSize; i++) {
    const k = i < keyBytes.length ? keyBytes[i] : 0
    inner[i] = k ^ 0x36
    outerPad[i] = k ^ 0x5c
  }
  inner.set(data, spec.blockSize)
  const innerHash = spec.digest(inner)
  const outer = new Uint8Array(spec.blockSize + innerHash.length)
  outer.set(outerPad)
  outer.set(innerHash, spec.blockSize)
  return spec.digest(outer)
}

function pbkdf2Bytes(
  spec: HashSpec,
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLength: number
): Uint8Array {
  const out = new Uint8Array(keyLength)
  let offset = 0
  let blockIndex = 1
  while (offset < keyLength) {
    const first = new Uint8Array(salt.length + 4)
    first.set(salt)
    new DataView(first.buffer).setUint32(salt.length, blockIndex)
    let u = hmacBytes(spec, password, first)
    const t = new Uint8Array(u)
    for (let i = 1; i < iterations; i++) {
      u = hmacBytes(spec, password, u)
      for (let j = 0; j < t.length; j++) t[j] ^= u[j]
    }
    const take = Math.min(t.length, keyLength - offset)
    out.set(t.subarray(0, take), offset)
    offset += take
    blockIndex++
  }
  return out
}

// --- scrypt（Salsa20/8 + BlockMix + ROMix） ---

function salsa208(block: Uint32Array): void {
  const x = new Uint32Array(block)
  const rotl = (v: number, n: number) => (v << n) | (v >>> (32 - n))
  for (let round = 0; round < 8; round += 2) {
    x[4] ^= rotl((x[0] + x[12]) >>> 0, 7)
    x[8] ^= rotl((x[4] + x[0]) >>> 0, 9)
    x[12] ^= rotl((x[8] + x[4]) >>> 0, 13)
    x[0] ^= rotl((x[12] + x[8]) >>> 0, 18)
    x[9] ^= rotl((x[5] + x[1]) >>> 0, 7)
    x[13] ^= rotl((x[9] + x[5]) >>> 0, 9)
    x[1] ^= rotl((x[13] + x[9]) >>> 0, 13)
    x[5] ^= rotl((x[1] + x[13]) >>> 0, 18)
    x[14] ^= rotl((x[10] + x[6]) >>> 0, 7)
    x[2] ^= rotl((x[14] + x[10]) >>> 0, 9)
    x[6] ^= rotl((x[2] + x[14]) >>> 0, 13)
    x[10] ^= rotl((x[6] + x[2]) >>> 0, 18)
    x[3] ^= rotl((x[15] + x[11]) >>> 0, 7)
    x[7] ^= rotl((x[3] + x[15]) >>> 0, 9)
    x[11] ^= rotl((x[7] + x[3]) >>> 0, 13)
    x[15] ^= rotl((x[11] + x[7]) >>> 0, 18)
    x[1] ^= rotl((x[0] + x[3]) >>> 0, 7)
    x[2] ^= rotl((x[1] + x[0]) >>> 0, 9)
    x[3] ^= rotl((x[2] + x[1]) >>> 0, 13)
    x[0] ^= rotl((x[3] + x[2]) >>> 0, 18)
    x[6] ^= rotl((x[5] + x[4]) >>> 0, 7)
    x[7] ^= rotl((x[6] + x[5]) >>> 0, 9)
    x[4] ^= rotl((x[7] + x[6]) >>> 0, 13)
    x[5] ^= rotl((x[4] + x[7]) >>> 0, 18)
    x[11] ^= rotl((x[10] + x[9]) >>> 0, 7)
    x[8] ^= rotl((x[11] + x[10]) >>> 0, 9)
    x[9] ^= rotl((x[8] + x[11]) >>> 0, 13)
    x[10] ^= rotl((x[9] + x[8]) >>> 0, 18)
    x[12] ^= rotl((x[15] + x[14]) >>> 0, 7)
    x[13] ^= rotl((x[12] + x[15]) >>> 0, 9)
    x[14] ^= rotl((x[13] + x[12]) >>> 0, 13)
    x[15] ^= rotl((x[14] + x[13]) >>> 0, 18)
  }
  for (let i = 0; i < 16; i++) block[i] = (block[i] + x[i]) >>> 0
}

function scryptBytes(
  password: Uint8Array,
  salt: Uint8Array,
  keyLength: number,
  N: number,
  r: number,
  p: number
): Uint8Array {
  const sha256 = HASHES.sha256
  const blockWords = 32 * r
  const initial = pbkdf2Bytes(sha256, password, salt, 1, p * blockWords * 4)
  const words = new Uint32Array(
    initial.buffer,
    initial.byteOffset,
    initial.byteLength / 4
  )
  // pbkdf2出力はリトルエンディアンとして読む（プラットフォーム依存を避ける）
  const leWords = new Uint32Array(words.length)
  const view = new DataView(initial.buffer, initial.byteOffset, initial.byteLength)
  for (let i = 0; i < words.length; i++) leWords[i] = view.getUint32(i * 4, true)

  const blockMix = (input: Uint32Array): Uint32Array => {
    const x = new Uint32Array(input.subarray((2 * r - 1) * 16, 2 * r * 16))
    const y = new Uint32Array(blockWords)
    for (let i = 0; i < 2 * r; i++) {
      for (let j = 0; j < 16; j++) x[j] ^= input[i * 16 + j]
      salsa208(x)
      y.set(x, i * 16)
    }
    const out = new Uint32Array(blockWords)
    for (let i = 0; i < r; i++) {
      out.set(y.subarray(i * 32, i * 32 + 16), i * 16)
      out.set(y.subarray(i * 32 + 16, i * 32 + 32), (r + i) * 16)
    }
    return out
  }
  const integerify = (block: Uint32Array): number =>
    block[(2 * r - 1) * 16] % N

  for (let i = 0; i < p; i++) {
    let block: Uint32Array = leWords.slice(i * blockWords, (i + 1) * blockWords)
    const v: Uint32Array[] = []
    for (let j = 0; j < N; j++) {
      v.push(block)
      block = blockMix(block)
    }
    for (let j = 0; j < N; j++) {
      const index = integerify(block)
      const mixed = new Uint32Array(blockWords)
      for (let k = 0; k < blockWords; k++) mixed[k] = block[k] ^ v[index][k]
      block = blockMix(mixed)
    }
    leWords.set(block, i * blockWords)
  }
  const mixedBytes = new Uint8Array(leWords.length * 4)
  const mixedView = new DataView(mixedBytes.buffer)
  for (let i = 0; i < leWords.length; i++) {
    mixedView.setUint32(i * 4, leWords[i], true)
  }
  return pbkdf2Bytes(sha256, password, mixedBytes, 1, keyLength)
}

// --- モジュール本体 ---

export function makeCryptoModule(
  Buffer: BufferCtor,
  unsupported: (name: string) => Error
): Record<string, unknown> {
  const Transform = streamShim.Transform as unknown as new (
    options?: Record<string, unknown>
  ) => Record<string, unknown> & {
    push(chunk: unknown): boolean
    on(event: string, listener: (...args: unknown[]) => void): void
  }

  class Hash extends Transform {
    private chunks: Uint8Array[] = []
    private finishedDigest: Uint8Array | null = null
    private spec: HashSpec
    constructor(spec: HashSpec) {
      super()
      this.spec = spec
    }
    _transform = (
      chunk: unknown,
      _encoding: unknown,
      cb: (err?: Error) => void
    ): void => {
      this.chunks.push(toBytes(Buffer, chunk))
      cb()
    }
    update(data: unknown, encoding?: string): this {
      if (this.finishedDigest != null) {
        throw new Error('Digest already called')
      }
      this.chunks.push(toBytes(Buffer, data, encoding))
      return this
    }
    digest(encoding?: string): unknown {
      if (this.finishedDigest == null) {
        const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
        const joined = new Uint8Array(total)
        let offset = 0
        for (const chunk of this.chunks) {
          joined.set(chunk, offset)
          offset += chunk.length
        }
        this.finishedDigest = this.spec.digest(joined)
        this.chunks = []
        // ストリームとして読んでいる場合にも流す
        this.push(Buffer.from(new Uint8Array(this.finishedDigest)))
        this.push(null)
      }
      return digestOut(Buffer, this.finishedDigest, encoding)
    }
    _flush = (
      cb: (err?: Error, data?: unknown) => void
    ): void => {
      // ストリームとしてendされたらdigestを流す
      if (this.finishedDigest == null) {
        const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
        const joined = new Uint8Array(total)
        let offset = 0
        for (const chunk of this.chunks) {
          joined.set(chunk, offset)
          offset += chunk.length
        }
        this.finishedDigest = this.spec.digest(joined)
        this.chunks = []
      }
      cb(undefined, Buffer.from(new Uint8Array(this.finishedDigest)))
    }
    copy(): Hash {
      const clone = new Hash(this.spec)
      clone.chunks = [...this.chunks]
      return clone
    }
  }

  class Hmac extends Transform {
    private chunks: Uint8Array[] = []
    private finishedDigest: Uint8Array | null = null
    private spec: HashSpec
    private key: Uint8Array
    constructor(spec: HashSpec, key: Uint8Array) {
      super()
      this.spec = spec
      this.key = key
    }
    _transform = (
      chunk: unknown,
      _encoding: unknown,
      cb: (err?: Error) => void
    ): void => {
      this.chunks.push(toBytes(Buffer, chunk))
      cb()
    }
    update(data: unknown, encoding?: string): this {
      if (this.finishedDigest != null) {
        throw new Error('Digest already called')
      }
      this.chunks.push(toBytes(Buffer, data, encoding))
      return this
    }
    digest(encoding?: string): unknown {
      if (this.finishedDigest == null) {
        const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
        const joined = new Uint8Array(total)
        let offset = 0
        for (const chunk of this.chunks) {
          joined.set(chunk, offset)
          offset += chunk.length
        }
        this.finishedDigest = hmacBytes(this.spec, this.key, joined)
        this.chunks = []
        this.push(Buffer.from(new Uint8Array(this.finishedDigest)))
        this.push(null)
      }
      return digestOut(Buffer, this.finishedDigest, encoding)
    }
    _flush = (
      cb: (err?: Error, data?: unknown) => void
    ): void => {
      if (this.finishedDigest == null) {
        const total = this.chunks.reduce((sum, c) => sum + c.length, 0)
        const joined = new Uint8Array(total)
        let offset = 0
        for (const chunk of this.chunks) {
          joined.set(chunk, offset)
          offset += chunk.length
        }
        this.finishedDigest = hmacBytes(this.spec, this.key, joined)
        this.chunks = []
      }
      cb(undefined, Buffer.from(new Uint8Array(this.finishedDigest)))
    }
  }

  const randomBytes = (
    size: number,
    cb?: (err: unknown, buf: unknown) => void
  ): unknown => {
    const buf = Buffer.alloc(size)
    crypto.getRandomValues(buf as Uint8Array<ArrayBuffer>)
    if (cb != null) {
      queueMicrotask(() => cb(null, buf))
      return undefined
    }
    return buf
  }

  const unsupportedFn = (name: string) => () => {
    throw unsupported(name)
  }

  return {
    createHash: (algorithm: string) =>
      new Hash(hashSpec(algorithm, unsupported)),
    createHmac: (algorithm: string, key: unknown) =>
      new Hmac(
        hashSpec(algorithm, unsupported),
        toBytes(Buffer, key)
      ),
    getHashes: () => Object.keys(HASHES),
    Hash,
    Hmac,
    randomBytes,
    pseudoRandomBytes: randomBytes,
    randomFillSync: (buf: Uint8Array, offset = 0, size?: number) => {
      const view = buf.subarray(offset, size != null ? offset + size : undefined)
      crypto.getRandomValues(view as Uint8Array<ArrayBuffer>)
      return buf
    },
    randomFill: (
      buf: Uint8Array,
      offsetOrCb: number | ((err: unknown, buf: Uint8Array) => void),
      sizeOrCb?: number | ((err: unknown, buf: Uint8Array) => void),
      maybeCb?: (err: unknown, buf: Uint8Array) => void
    ) => {
      const cb =
        typeof offsetOrCb === 'function'
          ? offsetOrCb
          : typeof sizeOrCb === 'function'
            ? sizeOrCb
            : maybeCb
      const offset = typeof offsetOrCb === 'number' ? offsetOrCb : 0
      const size = typeof sizeOrCb === 'number' ? sizeOrCb : undefined
      const view = buf.subarray(
        offset,
        size != null ? offset + size : undefined
      )
      crypto.getRandomValues(view as Uint8Array<ArrayBuffer>)
      if (cb != null) queueMicrotask(() => cb(null, buf))
    },
    randomUUID: () => crypto.randomUUID(),
    randomInt: (
      minOrMax: number,
      maxOrCb?: number | ((err: unknown, value: number) => void),
      maybeCb?: (err: unknown, value: number) => void
    ) => {
      const min = typeof maxOrCb === 'number' ? minOrMax : 0
      const max = typeof maxOrCb === 'number' ? maxOrCb : minOrMax
      const cb = typeof maxOrCb === 'function' ? maxOrCb : maybeCb
      if (!(max > min)) {
        throw new RangeError(
          'The value of "max" is out of range. It must be greater than the value of "min"'
        )
      }
      const range = max - min
      // 剰余バイアスを避ける棄却サンプリング
      const limit = Math.floor(2 ** 48 / range) * range
      let value = 0
      for (;;) {
        const bytes = new Uint8Array(6)
        crypto.getRandomValues(bytes)
        value = bytes.reduce((acc, b) => acc * 256 + b, 0)
        if (value < limit) break
      }
      const result = min + (value % range)
      if (cb != null) {
        queueMicrotask(() => cb(null, result))
        return undefined
      }
      return result
    },
    getRandomValues: (buf: Uint8Array) =>
      crypto.getRandomValues(buf as Uint8Array<ArrayBuffer>),
    timingSafeEqual: (a: Uint8Array, b: Uint8Array) => {
      if (a.length !== b.length) {
        throw new RangeError(
          'Input buffers must have the same byte length'
        )
      }
      let diff = 0
      for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i]
      return diff === 0
    },
    pbkdf2Sync: (
      password: unknown,
      salt: unknown,
      iterations: number,
      keyLength: number,
      digest: string
    ) =>
      Buffer.from(
        pbkdf2Bytes(
          hashSpec(digest, unsupported),
          toBytes(Buffer, password),
          toBytes(Buffer, salt),
          iterations,
          keyLength
        )
      ),
    pbkdf2: (
      password: unknown,
      salt: unknown,
      iterations: number,
      keyLength: number,
      digest: string,
      cb: (err: unknown, key?: unknown) => void
    ) => {
      try {
        const key = pbkdf2Bytes(
          hashSpec(digest, unsupported),
          toBytes(Buffer, password),
          toBytes(Buffer, salt),
          iterations,
          keyLength
        )
        queueMicrotask(() => cb(null, Buffer.from(key)))
      } catch (e) {
        queueMicrotask(() => cb(e))
      }
    },
    scryptSync: (
      password: unknown,
      salt: unknown,
      keyLength: number,
      options: { N?: number; r?: number; p?: number; cost?: number; blockSize?: number; parallelization?: number } = {}
    ) =>
      Buffer.from(
        scryptBytes(
          toBytes(Buffer, password),
          toBytes(Buffer, salt),
          keyLength,
          options.N ?? options.cost ?? 16384,
          options.r ?? options.blockSize ?? 8,
          options.p ?? options.parallelization ?? 1
        )
      ),
    scrypt: (
      password: unknown,
      salt: unknown,
      keyLength: number,
      optionsOrCb:
        | { N?: number; r?: number; p?: number }
        | ((err: unknown, key?: unknown) => void),
      maybeCb?: (err: unknown, key?: unknown) => void
    ) => {
      const options =
        typeof optionsOrCb === 'object' ? optionsOrCb : {}
      const cb =
        typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb
      try {
        const key = scryptBytes(
          toBytes(Buffer, password),
          toBytes(Buffer, salt),
          keyLength,
          options.N ?? 16384,
          options.r ?? 8,
          options.p ?? 1
        )
        queueMicrotask(() => cb?.(null, Buffer.from(key)))
      } catch (e) {
        queueMicrotask(() => cb?.(e))
      }
    },
    hkdfSync: (
      digest: string,
      ikm: unknown,
      salt: unknown,
      info: unknown,
      keyLength: number
    ) => {
      const spec = hashSpec(digest, unsupported)
      const saltBytes =
        salt == null || (salt as Uint8Array).length === 0
          ? new Uint8Array(spec.digestSize)
          : toBytes(Buffer, salt)
      const prk = hmacBytes(spec, saltBytes, toBytes(Buffer, ikm))
      const infoBytes = toBytes(Buffer, info ?? '')
      const out = new Uint8Array(keyLength)
      let previous: Uint8Array = new Uint8Array(0)
      let offset = 0
      let counter = 1
      while (offset < keyLength) {
        const input = new Uint8Array(previous.length + infoBytes.length + 1)
        input.set(previous)
        input.set(infoBytes, previous.length)
        input[input.length - 1] = counter++
        previous = hmacBytes(spec, prk, input)
        const take = Math.min(previous.length, keyLength - offset)
        out.set(previous.subarray(0, take), offset)
        offset += take
      }
      // NodeはArrayBufferを返す
      return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength)
    },
    createCipheriv: unsupportedFn('crypto.createCipheriv'),
    createDecipheriv: unsupportedFn('crypto.createDecipheriv'),
    createSign: unsupportedFn('crypto.createSign'),
    createVerify: unsupportedFn('crypto.createVerify'),
    sign: unsupportedFn('crypto.sign'),
    verify: unsupportedFn('crypto.verify'),
    generateKeyPair: unsupportedFn('crypto.generateKeyPair'),
    generateKeyPairSync: unsupportedFn('crypto.generateKeyPairSync'),
    createDiffieHellman: unsupportedFn('crypto.createDiffieHellman'),
    createECDH: unsupportedFn('crypto.createECDH'),
    subtle: crypto.subtle,
    webcrypto: crypto,
    constants: {}
  }
}
