// Wayland ワイヤプロトコルのコーデック。
//
// メッセージ形式は本物の Wayland と同一:
//   u32 object_id, u16 opcode, u16 size（ヘッダ込みバイト数）, 引数列
// 引数型（シグネチャ文字）:
//   i int32 / u uint32 / f fixed(24.8) / s string / o object id /
//   n new_id / a array / h fd
//
// 本物との差異は fd のみ: 本物は SCM_RIGHTS の ancillary data で運ばれ
// ストリームには現れない。ブラウザ内には fd が無いため、ここでは
// 「共有バッファ登録ハンドル」u32 をストリーム内に置く置換方式を取る
// （docs/wayland.md 参照）。ハンドルの実体（ArrayBuffer /
// SharedArrayBuffer）は輸送層の制御メッセージで事前登録する。

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function pad4(n) { return (n + 3) & ~3 }

/** シグネチャと引数列からメッセージを組み立てる。 */
export function encodeMessage(id, opcode, signature, args) {
  const parts = []
  let size = 8
  const push = (bytes) => { parts.push(bytes); size += bytes.length }
  const u32 = (v) => {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setUint32(0, v >>> 0, true)
    push(b)
  }
  const i32 = (v) => {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setInt32(0, v | 0, true)
    push(b)
  }
  for (let i = 0; i < signature.length; i++) {
    const type = signature[i]
    const arg = args[i]
    switch (type) {
      case 'i': i32(arg); break
      case 'u': case 'o': case 'n': case 'h': u32(arg ?? 0); break
      case 'f': i32(Math.round(arg * 256)); break
      case 's': {
        if (arg == null) { u32(0); break }
        const bytes = encoder.encode(arg)
        u32(bytes.length + 1) // NUL 込み
        const padded = new Uint8Array(pad4(bytes.length + 1))
        padded.set(bytes)
        push(padded)
        break
      }
      case 'a': {
        const bytes = arg == null ? new Uint8Array(0)
          : arg instanceof Uint8Array ? arg : new Uint8Array(arg)
        u32(bytes.length)
        const padded = new Uint8Array(pad4(bytes.length))
        padded.set(bytes)
        push(padded)
        break
      }
      default: throw new Error(`unknown signature type: ${type}`)
    }
  }
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint32(0, id >>> 0, true)
  view.setUint16(4, opcode, true)
  view.setUint16(6, size, true)
  let offset = 8
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

/**
 * バッファ先頭のメッセージを1つ読む。
 * 不完全なら null（追加データ待ち）。読めたら
 * {id, opcode, args, bytesConsumed} を返す。
 * signature が null の場合は引数を解釈せず生バイト列を返す。
 */
export function decodeMessage(buffer, signature) {
  if (buffer.length < 8) return null
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.length)
  const id = view.getUint32(0, true)
  const opcode = view.getUint16(4, true)
  const size = view.getUint16(6, true)
  if (size < 8) throw new Error(`invalid wayland message size: ${size}`)
  if (buffer.length < size) return null
  if (signature == null) {
    return { id, opcode, args: null, raw: buffer.slice(0, size), bytesConsumed: size }
  }
  const args = []
  let offset = 8
  // シグネチャが要求する引数がメッセージ size 内に収まるか検証する。
  // 検証しないと、後続メッセージが同じチャンクに無い場合だけ
  // DataView の RangeError になり、ある場合は次メッセージの
  // ヘッダを引数として誤読する（create_buffer のシグネチャ誤りで
  // 実際に起きた。2026-12-16）。
  const need = (n) => {
    if (offset + n > size) {
      throw new Error(
        `wayland message too short: id=${id} opcode=${opcode} ` +
        `size=${size} signature=${signature} offset=${offset}`)
    }
  }
  for (const type of signature) {
    switch (type) {
      case 'i': need(4); args.push(view.getInt32(offset, true)); offset += 4; break
      case 'u': case 'o': case 'n': case 'h':
        need(4); args.push(view.getUint32(offset, true)); offset += 4; break
      case 'f': need(4); args.push(view.getInt32(offset, true) / 256); offset += 4; break
      case 's': {
        need(4)
        const len = view.getUint32(offset, true); offset += 4
        if (len === 0) { args.push(null); break }
        need(pad4(len))
        args.push(decoder.decode(buffer.subarray(offset, offset + len - 1)))
        offset += pad4(len)
        break
      }
      case 'a': {
        need(4)
        const len = view.getUint32(offset, true); offset += 4
        need(pad4(len))
        args.push(buffer.slice(offset, offset + len))
        offset += pad4(len)
        break
      }
      default: throw new Error(`unknown signature type: ${type}`)
    }
  }
  return { id, opcode, args, bytesConsumed: size }
}

/** ストリーム断片を溜めて完全なメッセージを切り出すバッファ。 */
export class MessageStream {
  #pending = new Uint8Array(0)

  push(chunk) {
    const merged = new Uint8Array(this.#pending.length + chunk.length)
    merged.set(this.#pending)
    merged.set(chunk, this.#pending.length)
    this.#pending = merged
  }

  /** signature 解決関数 (id, opcode) => signature|null を受けて1件読む。 */
  next(resolveSignature) {
    if (this.#pending.length < 8) return null
    const view = new DataView(
      this.#pending.buffer, this.#pending.byteOffset, this.#pending.length)
    const id = view.getUint32(0, true)
    const opcode = view.getUint16(4, true)
    const size = view.getUint16(6, true)
    if (size < 8) throw new Error(`invalid wayland message size: ${size}`)
    if (this.#pending.length < size) return null
    const msg = decodeMessage(this.#pending, resolveSignature(id, opcode))
    this.#pending = this.#pending.slice(msg.bytesConsumed)
    return msg
  }

  get pendingBytes() { return this.#pending.length }
}
