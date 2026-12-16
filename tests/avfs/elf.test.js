import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createBlinkCapability } from '../../src/avfs/runtimes/elf.js'

// SyncFsClient 形の最小モック。fork 版 blink の拡張 capability
// （mkdir/symlink/readlink/link/chmod/utimes/flock/stat詳細）が
// fsSync へ正しく写ることを確認する。実 ELF での検証は
// forks/blink/verify/run.mjs（dist ビルドと静的 ELF が要るため
// 通常の npm test には含めない）。
function mockFsSync() {
  const nodes = new Map()
  const handles = new Map()
  let nextHandle = 1
  let nextIno = 100
  const err = (code) => Object.assign(new Error(code), { code })
  const dir = (mode = 0o40755) => ({
    kind: 'directory', size: 0, mode, mtimeMs: 1000, ctimeMs: 1000,
    nlink: 2, ino: nextIno++
  })
  nodes.set('/home', dir())
  nodes.set('/home/user', dir())
  return {
    nodes,
    stat(path, { follow = true } = {}) {
      const node = nodes.get(path)
      if (!node) throw err('ENOENT')
      if (follow && node.kind === 'symlink') {
        const target = node.target.startsWith('/')
          ? node.target
          : path.slice(0, path.lastIndexOf('/') + 1) + node.target
        return this.stat(target, { follow })
      }
      return { ...node, size: node.data?.length ?? node.size ?? 0 }
    },
    lstat(path) { return this.stat(path, { follow: false }) },
    readdir(path) {
      const prefix = path + '/'
      return [...nodes]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(([p, n]) => ({ name: p.slice(prefix.length), kind: n.kind, ino: n.ino }))
    },
    open(path, flags) {
      let node = nodes.get(path)
      if (!node) {
        if (!flags.create) throw err('ENOENT')
        node = {
          kind: 'file', size: 0, mode: 0o100640, mtimeMs: 2000,
          ctimeMs: 2000, nlink: 1, ino: nextIno++, data: new Uint8Array(0)
        }
        nodes.set(path, node)
      }
      if (node.kind === 'symlink') return this.open(
        path.slice(0, path.lastIndexOf('/') + 1) + node.target, flags)
      const handle = nextHandle++
      handles.set(handle, node)
      return handle
    },
    close(handle) { handles.delete(handle) },
    pread(handle, offset, length) {
      return handles.get(handle).data.slice(offset, offset + length)
    },
    pwrite(handle, offset, data) {
      const node = handles.get(handle)
      const next = new Uint8Array(Math.max(node.data.length, offset + data.length))
      next.set(node.data); next.set(data, offset); node.data = next
      return data.length
    },
    write(handle, data) {
      return this.pwrite(handle, handles.get(handle).data.length, data)
    },
    truncateHandle(handle, length) {
      const node = handles.get(handle)
      node.data = node.data.slice(0, length)
    },
    fstat(handle) {
      const node = handles.get(handle)
      return { ...node, size: node.data?.length ?? 0 }
    },
    unlink(path) { if (!nodes.delete(path)) throw err('ENOENT') },
    rmdir(path) {
      if (this.readdir(path).length) throw err('ENOTEMPTY')
      if (!nodes.delete(path)) throw err('ENOENT')
    },
    rename(from, to) {
      for (const [p, node] of [...nodes]) {
        if (p === from || p.startsWith(from + '/')) {
          nodes.delete(p)
          nodes.set(to + p.slice(from.length), node)
        }
      }
    },
    mkdir(path, mode = 0o755) {
      if (nodes.has(path)) throw err('EEXIST')
      nodes.set(path, dir(0o40000 | mode))
    },
    symlink(target, path) {
      nodes.set(path, {
        kind: 'symlink', size: target.length, mode: 0o120777,
        mtimeMs: 3000, ctimeMs: 3000, nlink: 1, ino: nextIno++, target
      })
    },
    readlink(path) { return nodes.get(path).target },
    link(target, path) {
      const node = nodes.get(target)
      node.nlink++
      nodes.set(path, node)
    },
    chmod(path, mode) {
      const node = nodes.get(path)
      node.mode = (node.mode & 0o170000) | mode
    },
    utimes(path, atimeMs, mtimeMs) { nodes.get(path).mtimeMs = mtimeMs },
    lock() {},
    unlock() {}
  }
}

test('拡張 capability: mkdir/symlink/readlink/link/chmod/utimes/stat詳細', () => {
  const fsSync = mockFsSync()
  const cap = createBlinkCapability(fsSync, {
    root: '/', cwd: '/home/user', mountPath: '/home/user'
  })
  // capability パスはマウント相対
  cap.mkdir('sub', 0o755)
  const fd = cap.open('sub/data.txt', { access: 'read-write', create: true })
  cap.pwrite(fd, 0, new TextEncoder().encode('abc'))
  const st = cap.fstat(fd)
  assert.equal(st.kind, 'file')
  assert.equal(st.size, 3)
  assert.equal(st.mode & 0o7777, 0o640)
  assert.ok(st.ino >= 100)
  assert.equal(st.mtimeMs, 2000)
  cap.flock(fd, 'exclusive', true)
  cap.flock(fd, 'unlock')
  cap.close(fd)

  cap.symlink('sub/data.txt', 'link.txt')
  assert.equal(cap.readlink('link.txt'), 'sub/data.txt')
  assert.equal(cap.stat('link.txt').kind, 'symlink')
  assert.deepEqual(
    cap.list('').map((e) => e.name).sort(),
    ['link.txt', 'sub']
  )

  cap.link('sub/data.txt', 'hard.txt')
  assert.equal(cap.stat('hard.txt').nlink, 2)

  cap.chmod('sub/data.txt', 0o600)
  assert.equal(cap.stat('sub/data.txt').mode & 0o7777, 0o600)
  cap.utimes('sub/data.txt', 1234000, 1234000)
  assert.equal(cap.stat('sub/data.txt').mtimeMs, 1234000)

  cap.rename('sub', 'sub2')
  assert.equal(cap.stat('sub2/data.txt').size, 3)
  cap.mkdir('empty')
  cap.rmdir('empty')
  assert.equal(cap.stat('empty'), undefined)
})

test('マウント相対でない旧来の解決も維持する', () => {
  const fsSync = mockFsSync()
  const cap = createBlinkCapability(fsSync, { root: '/', cwd: '/home/user' })
  const fd = cap.open('a.txt', { access: 'write', create: true })
  cap.pwrite(fd, 0, new TextEncoder().encode('x'))
  cap.close(fd)
  assert.ok(fsSync.nodes.has('/home/user/a.txt'))
})
