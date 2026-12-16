// パス正規化。デーモンは絶対パスのみ扱う。相対パスはクライアント側で
// cwd 基準に絶対化してから送る。
import { fsError } from './errors.js'

export function normalizePath(path) {
  if (typeof path !== 'string' || path.includes('\0')) throw fsError('EINVAL', String(path))
  if (!path.startsWith('/')) throw fsError('EINVAL', path)
  const parts = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return '/' + parts.join('/')
}

export function resolvePath(cwd, path) {
  if (typeof path !== 'string' || path.includes('\0')) throw fsError('EINVAL', String(path))
  if (path.startsWith('/')) return normalizePath(path)
  return normalizePath(`${cwd}/${path}`)
}

export function dirname(path) {
  const p = normalizePath(path)
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

export function basename(path) {
  const p = normalizePath(path)
  return p.slice(p.lastIndexOf('/') + 1)
}

export function isUnder(path, prefix) {
  const p = normalizePath(path)
  const pre = normalizePath(prefix)
  return pre === '/' || p === pre || p.startsWith(pre + '/')
}
