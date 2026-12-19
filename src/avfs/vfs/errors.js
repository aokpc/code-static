// errno 文字列を持つ FS エラー。全アダプタ共通。
export class FsError extends Error {
  constructor(code, path) {
    super(path ? `${code}: ${path}` : code)
    this.name = 'FsError'
    this.code = code
    if (path !== undefined) this.path = path
  }
}

export function fsError(code, path) {
  return new FsError(code, path)
}

/** 例外をプロトコル送信用の素オブジェクトへ。 */
export function serializeError(e) {
  return {
    code: e && typeof e === 'object' && 'code' in e ? String(e.code) : 'EIO',
    message: e instanceof Error ? e.message : String(e),
    path:
      e && typeof e === 'object' && typeof e.path === 'string'
        ? e.path
        : undefined
  }
}

export function deserializeError(obj) {
  const e = new FsError(obj?.code ?? 'EIO', obj?.path)
  if (obj?.message) e.message = obj.message
  return e
}
