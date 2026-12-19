// Dropbox同期コア（.dbignore・同期計画・content_hash）の検証。
// 実アカウントが無いため、Dropbox APIモック相当として
// ローカル／リモート／基準状態の組み合わせで計画を検証する。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  parseDbignore,
  isDbignored,
  planDropboxSync,
  dropboxContentHash
} from '../../src/dropbox/sync-core.js'

const entry = (rev, localHash) => ({ rev, contentHash: `ch-${rev}`, localHash })
const remoteFile = (rev) => ({ rev, contentHash: `ch-${rev}` })

function plan({ local = {}, remote = {}, baseline = {}, ignore = '', mode = 'sync' }) {
  return planDropboxSync({
    local: new Map(Object.entries(local).map(([rel, hash]) => [rel, { hash }])),
    remote: new Map(Object.entries(remote).map(([rel, rev]) => [rel, remoteFile(rev)])),
    baseline,
    rules: parseDbignore(ignore),
    mode
  })
}

const types = (result) =>
  Object.fromEntries(result.actions.map((a) => [a.rel, a.type]))

test('.dbignore: 基本形・否定・常時除外・.dbignore自体', () => {
  const rules = parseDbignore('*.log\nbuild/\n!important.log\n/docs/*.tmp\n')
  assert.equal(isDbignored('a.log', rules), true)
  assert.equal(isDbignored('sub/a.log', rules), true)
  assert.equal(isDbignored('important.log', rules), false)
  assert.equal(isDbignored('build/x.js', rules), true)
  assert.equal(isDbignored('docs/a.tmp', rules), true)
  assert.equal(isDbignored('sub/docs/a.tmp', rules), false)
  assert.equal(isDbignored('.dbignore', rules), false)
  // 常時除外は否定でも外せない
  const negated = parseDbignore('!.git/\n!node_modules/\n')
  assert.equal(isDbignored('.git/config', negated), true)
  assert.equal(isDbignored('node_modules/x/index.js', negated), true)
  assert.equal(isDbignored('a/__pycache__/x.pyc', negated), true)
})

test('同期計画: アップロード／ダウンロード／未変更', () => {
  const result = plan({
    local: { 'up.txt': 'h2', 'same.txt': 'h1', 'new.txt': 'h9', 'down.txt': 'h1' },
    remote: { 'up.txt': 'r1', 'same.txt': 'r1', 'down.txt': 'r2', 'fresh.txt': 'r9' },
    baseline: {
      'up.txt': entry('r1', 'h1'),
      'same.txt': entry('r1', 'h1'),
      'down.txt': entry('r1', 'h1')
    }
  })
  assert.deepEqual(types(result), {
    'down.txt': 'download',
    'fresh.txt': 'download',
    'new.txt': 'upload',
    'same.txt': 'none',
    'up.txt': 'upload'
  })
})

test('同期計画: 削除伝播と削除×変更の競合', () => {
  const result = plan({
    local: { 'remote-deleted.txt': 'h1', 'remote-deleted-changed.txt': 'h2' },
    remote: { 'local-deleted.txt': 'r1', 'local-deleted-changed.txt': 'r2' },
    baseline: {
      'remote-deleted.txt': entry('r1', 'h1'),
      'remote-deleted-changed.txt': entry('r1', 'h1'),
      'local-deleted.txt': entry('r1', 'h1'),
      'local-deleted-changed.txt': entry('r1', 'h1')
    }
  })
  assert.deepEqual(types(result), {
    'local-deleted-changed.txt': 'conflict',
    'local-deleted.txt': 'deleteRemote',
    'remote-deleted-changed.txt': 'conflict',
    'remote-deleted.txt': 'deleteLocal'
  })
})

test('同期計画: 両側変更はbothChanged、保存モードは取り込まない', () => {
  const both = plan({
    local: { 'a.txt': 'h2' },
    remote: { 'a.txt': 'r2' },
    baseline: { 'a.txt': entry('r1', 'h1') }
  })
  assert.equal(types(both)['a.txt'], 'bothChanged')
  const save = plan({
    mode: 'save',
    local: { 'keep.txt': 'h1', 'down.txt': 'h1' },
    remote: { 'down.txt': 'r2' },
    baseline: {
      'keep.txt': entry('r1', 'h1'),
      'down.txt': entry('r1', 'h1')
    }
  })
  // saveではDropbox側更新・削除を取り込まない（keep.txtは
  // Dropbox側削除でもローカルを消さない）
  assert.deepEqual(types(save), { 'down.txt': 'none', 'keep.txt': 'none' })
})

test('.dbignore対象は双方向とも同期せず基準状態を残す', () => {
  const result = plan({
    ignore: 'secret.txt\nignored-dir/\n',
    local: { 'secret.txt': 'h2', 'ignored-dir/a.txt': 'h2', '.dbignore': 'h1' },
    remote: { 'secret.txt': 'r2', 'ignored-dir/b.txt': 'r2', '.dbignore': 'r1' },
    baseline: {
      'secret.txt': entry('r1', 'h1'),
      'ignored-dir/a.txt': entry('r1', 'h1'),
      '.dbignore': entry('r1', 'h1')
    }
  })
  // 除外対象はactionsに出ず、基準状態はpreservedで残る
  // （除外を外したときに競合扱いにならない）
  assert.deepEqual(types(result), { '.dbignore': 'none' })
  assert.deepEqual(result.preserved.sort(), [
    'ignored-dir/a.txt',
    'secret.txt'
  ])
  // 除外を外すと通常判定に戻る（両側変更として扱われる）
  const unignored = plan({
    local: { 'secret.txt': 'h2' },
    remote: { 'secret.txt': 'r2' },
    baseline: { 'secret.txt': entry('r1', 'h1') }
  })
  assert.equal(types(unignored)['secret.txt'], 'bothChanged')
})

test('content_hash: 公式仕様（4MiBブロックSHA-256の連結SHA-256）', async () => {
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest()
  const expected = (bytes) => {
    const blocks = []
    for (let i = 0; i < bytes.length; i += 4 * 1024 * 1024) {
      blocks.push(sha256(bytes.subarray(i, i + 4 * 1024 * 1024)))
    }
    return sha256(Buffer.concat(blocks)).toString('hex')
  }
  assert.equal(
    await dropboxContentHash(new Uint8Array(0)),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  )
  const small = new TextEncoder().encode('hello dropbox')
  assert.equal(await dropboxContentHash(small), expected(small))
  const large = new Uint8Array(4 * 1024 * 1024 + 123).fill(7)
  assert.equal(await dropboxContentHash(large), expected(large))
})
