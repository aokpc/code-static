// 第2段階: rootfs overlay（下層=基本ファイル、上層=apt導入先
// ツリー）と実行中ファイル保護（ETXTBSY/EBUSY）のテスト。
// デーモン Worker（vfs-daemon.worker.js）のマウント構成を再現する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AsyncVFS } from '../../src/avfs/vfs/core.js'
import { MemoryBackend } from '../../src/avfs/vfs/backend-memory.js'
import {
  OverlayProvider,
  SubtreeVfs,
  staticTree
} from '../../src/avfs/vfs/backend-overlay.js'
import { ROOTFS_BASICS } from '../../src/avfs/vfs/rootfs-basics.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const ROOTFS_DIR = '/home/user/.local/rootfs'
const ROOTFS_TOPS = [
  'usr', 'etc', 'lib', 'lib64', 'bin', 'sbin', 'var', 'opt', 'root', 'srv'
]

async function makeRootfsVfs() {
  const vfs = new AsyncVFS({ backend: new MemoryBackend() })
  await vfs.init()
  const root = vfs.createSession()
  for (const dir of ['/home', '/home/user', '/home/user/workspace', '/tmp']) {
    await vfs.mkdir(root, dir).catch(() => {})
  }
  for (const top of ROOTFS_TOPS) {
    await vfs.mkdir(root, `/${top}`).catch(() => {})
    const provider = new OverlayProvider({
      lower: staticTree(ROOTFS_BASICS[top] ?? {}),
      upper: new SubtreeVfs(vfs, `${ROOTFS_DIR}/${top}`, root)
    })
    await provider.init()
    vfs.mount(`/${top}`, provider)
  }
  return { vfs, root, s: vfs.createSession() }
}

async function writeFile(vfs, s, path, text) {
  const h = await vfs.open(s, path, { write: true, create: true, truncate: true })
  await vfs.write(s, h, enc.encode(text))
  await vfs.close(s, h)
}

test('rootfs overlay: 基本ファイルが下層から読める', async () => {
  const { vfs, s } = await makeRootfsVfs()
  assert.match(dec.decode(await vfs.readFile(s, '/etc/passwd')), /root/)
  assert.match(dec.decode(await vfs.readFile(s, '/etc/group')), /root/)
  const terminfo = await vfs.readFile(
    s, '/usr/share/terminfo/x/xterm-256color')
  assert.ok(terminfo.length > 1000)
  // 上層ツリーには実体化されていない
  await assert.rejects(
    vfs.stat(s, `${ROOTFS_DIR}/etc/passwd`), (e) => e.code === 'ENOENT')
})

test('rootfs overlay: apt相当の書き込みが /usr から見え、逆も同一実体', async () => {
  const { vfs, s } = await makeRootfsVfs()
  // apt/dpkg は導入先ツリーへ書く（既存経路そのまま）
  for (const dir of ['/home/user/.local', ROOTFS_DIR,
    `${ROOTFS_DIR}/usr`, `${ROOTFS_DIR}/usr/bin`]) {
    await vfs.mkdir(s, dir).catch(() => {})
  }
  await writeFile(vfs, s, `${ROOTFS_DIR}/usr/bin/sl`, 'ELF-sl')
  // ゲストの /usr/bin/sl として読める
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/sl')), 'ELF-sl')
  const { entries } = await vfs.readdir(s, '/usr/bin')
  assert.ok(entries.map((e) => e.name).includes('sl'))
  // ゲストが /usr へ書いた変更は導入先ツリーへ copy-on-write される
  await writeFile(vfs, s, '/usr/bin/newcmd', 'ELF-new')
  assert.equal(
    dec.decode(await vfs.readFile(s, `${ROOTFS_DIR}/usr/bin/newcmd`)),
    'ELF-new')
  // 基本ファイルの上書きも上層へ
  await writeFile(vfs, s, '/etc/passwd', 'custom\n')
  assert.equal(dec.decode(await vfs.readFile(s, '/etc/passwd')), 'custom\n')
  assert.equal(
    dec.decode(await vfs.readFile(s, `${ROOTFS_DIR}/etc/passwd`)),
    'custom\n')
})

test('rootfs overlay: 下層ファイル削除は whiteout で隠れ、再作成できる', async () => {
  const { vfs, s } = await makeRootfsVfs()
  await vfs.unlink(s, '/etc/papersize')
  await assert.rejects(
    vfs.stat(s, '/etc/papersize'), (e) => e.code === 'ENOENT')
  // whiteout マーカーが上層ツリーに残る（legacy収集側で除外する）
  const { entries } = await vfs.readdir(s, `${ROOTFS_DIR}/etc`)
  assert.ok(entries.some((e) => e.name.startsWith('.wh.')))
  await writeFile(vfs, s, '/etc/papersize', 'a4\n')
  assert.equal(dec.decode(await vfs.readFile(s, '/etc/papersize')), 'a4\n')
})

test('保護: 実行中ファイルへの書き込みは ETXTBSY、削除・改名は EBUSY', async () => {
  const { vfs, s } = await makeRootfsVfs()
  for (const dir of ['/home/user/.local', ROOTFS_DIR,
    `${ROOTFS_DIR}/usr`, `${ROOTFS_DIR}/usr/bin`]) {
    await vfs.mkdir(s, dir).catch(() => {})
  }
  await writeFile(vfs, s, `${ROOTFS_DIR}/usr/bin/sl`, 'ELF-sl')
  // manager はゲスト表記と実体表記の両方を登録する
  vfs.protectPath('/usr/bin/sl')
  vfs.protectPath(`${ROOTFS_DIR}/usr/bin/sl`)
  try {
    await assert.rejects(
      vfs.open(s, '/usr/bin/sl', { write: true }),
      (e) => e.code === 'ETXTBSY')
    await assert.rejects(
      vfs.open(s, `${ROOTFS_DIR}/usr/bin/sl`, { write: true, truncate: true }),
      (e) => e.code === 'ETXTBSY')
    await assert.rejects(
      vfs.unlink(s, '/usr/bin/sl'), (e) => e.code === 'EBUSY')
    await assert.rejects(
      vfs.rename(s, '/usr/bin/sl', '/usr/bin/sl2'),
      (e) => e.code === 'EBUSY')
    // 祖先ディレクトリの改名も止める
    await assert.rejects(
      vfs.rename(s, `${ROOTFS_DIR}/usr/bin`, `${ROOTFS_DIR}/usr/bin2`),
      (e) => e.code === 'EBUSY')
    // 読み取りは可能
    assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/sl')), 'ELF-sl')
  } finally {
    vfs.unprotectPath('/usr/bin/sl')
    vfs.unprotectPath(`${ROOTFS_DIR}/usr/bin/sl`)
  }
  // 解除後は書ける
  await writeFile(vfs, s, '/usr/bin/sl', 'ELF-sl2')
  assert.equal(dec.decode(await vfs.readFile(s, '/usr/bin/sl')), 'ELF-sl2')
})

test('保護: 参照数（複数プロセス実行中は最後の解除まで有効）', async () => {
  const { vfs, s } = await makeRootfsVfs()
  await writeFile(vfs, s, '/home/user/workspace/prog', 'ELF')
  vfs.protectPath('/home/user/workspace/prog')
  vfs.protectPath('/home/user/workspace/prog')
  vfs.unprotectPath('/home/user/workspace/prog')
  await assert.rejects(
    vfs.open(s, '/home/user/workspace/prog', { write: true }),
    (e) => e.code === 'ETXTBSY')
  vfs.unprotectPath('/home/user/workspace/prog')
  await writeFile(vfs, s, '/home/user/workspace/prog', 'ELF2')
  assert.equal(
    dec.decode(await vfs.readFile(s, '/home/user/workspace/prog')), 'ELF2')
  assert.deepEqual(vfs.protectedPaths(), [])
})

test('保護: 保護前に開いた handle からの書き込みも止める', async () => {
  const { vfs, s } = await makeRootfsVfs()
  await writeFile(vfs, s, '/home/user/workspace/prog', 'ELF')
  const h = await vfs.open(s, '/home/user/workspace/prog', { write: true })
  vfs.protectPath('/home/user/workspace/prog')
  try {
    await assert.rejects(
      vfs.write(s, h, enc.encode('x')), (e) => e.code === 'ETXTBSY')
  } finally {
    vfs.unprotectPath('/home/user/workspace/prog')
    await vfs.close(s, h)
  }
})

test('rootfs overlay: 組み込みコマンドのプレースホルダ', async () => {
  const { vfs, s } = await makeRootfsVfs()
  // make が exec 前に stat する /bin/sh と PATH 候補が存在する
  for (const path of ['/bin/sh', '/bin/bash', '/usr/bin/sh',
    '/usr/bin/cc', '/usr/bin/echo', '/usr/bin/rm', '/usr/bin/python3']) {
    const st = await vfs.stat(s, path)
    assert.ok(!st.directory, path)
    assert.ok((st.mode & 0o111) !== 0, path)
  }
  // apt 相当の実物が上層に入ればそちらが優先される
  for (const dir of ['/home/user/.local', ROOTFS_DIR,
    `${ROOTFS_DIR}/bin`]) {
    await vfs.mkdir(s, dir).catch(() => {})
  }
  await writeFile(vfs, s, `${ROOTFS_DIR}/bin/sh`, 'ELF-dash')
  assert.equal(dec.decode(await vfs.readFile(s, '/bin/sh')), 'ELF-dash')
})
