// git手動マージ（競合解消）の検証。
// git.ts 本体はvscode/vfs依存でNodeから直接読めないため、
// 純粋ロジック（merge-core.js）と isomorphic-git の
// abortOnConflict: false 挙動（git.ts が前提とする契約）を検証する。
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import test from 'node:test'
import git from 'isomorphic-git'
import {
  conflictKindFromStages,
  conflictShortCode,
  mergedResultFor,
  parseGitIndexEntries,
  parseGitIndexStages
} from '../../src/git/merge-core.js'

const author = { name: 'a', email: 'a@example.com' }

async function setupRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-static-merge-'))
  const put = async (filepath, content) => {
    fs.writeFileSync(path.join(dir, filepath), content)
    await git.add({ fs, dir, filepath })
  }
  await git.init({ fs, dir, defaultBranch: 'main' })
  await put('f.txt', 'base\ncommon\n')
  await put('del-theirs.txt', 'dt\n')
  await put('mod-theirs.txt', 'mt-base\n')
  await git.commit({ fs, dir, author, message: 'base' })
  await git.branch({ fs, dir, ref: 'feature' })
  await put('f.txt', 'main\ncommon\n')
  const mainOid = await git.commit({ fs, dir, author, message: 'main' })
  await git.checkout({ fs, dir, ref: 'feature' })
  await put('f.txt', 'feature\ncommon\n')
  fs.rmSync(path.join(dir, 'del-theirs.txt'))
  await git.remove({ fs, dir, filepath: 'del-theirs.txt' })
  await put('mod-theirs.txt', 'mt-feat\n')
  await put('feat-new.txt', 'fn\n')
  const featOid = await git.commit({ fs, dir, author, message: 'feature' })
  await git.checkout({ fs, dir, ref: 'main' })
  return { dir, mainOid, featOid }
}

test('merge-core: mergedResultFor の3者判定', () => {
  assert.deepEqual(mergedResultFor('b', 'b', 't'), { action: 'take', oid: 't' })
  assert.deepEqual(mergedResultFor('b', 'b', null), { action: 'take', oid: null })
  assert.deepEqual(mergedResultFor('b', 'o', 'b'), { action: 'keep' })
  assert.deepEqual(mergedResultFor('b', 'x', 'x'), { action: 'keep' })
  assert.deepEqual(mergedResultFor(null, null, 't'), { action: 'take', oid: 't' })
  assert.deepEqual(mergedResultFor('b', 'o', 't'), { action: 'clean-both' })
})

test('merge-core: 競合種別と短縮コード', () => {
  assert.equal(conflictKindFromStages([0]), null)
  assert.equal(conflictKindFromStages([1, 2, 3]), 'both-modified')
  assert.equal(conflictKindFromStages([1, 3]), 'deleted-by-us')
  assert.equal(conflictKindFromStages([1, 2]), 'deleted-by-them')
  assert.equal(conflictKindFromStages([2, 3]), 'both-added')
  assert.equal(conflictShortCode('both-modified'), 'UU')
  assert.equal(conflictShortCode('deleted-by-us'), 'DU')
  assert.equal(conflictShortCode('deleted-by-them'), 'UD')
})

test('git merge競合: マーカー・未マージindex・解消commitで親2つ', async () => {
  const { dir, mainOid, featOid } = await setupRepo()
  await assert.rejects(
    git.merge({ fs, dir, theirs: 'feature', author, abortOnConflict: false }),
    (e) => e.code === 'MergeConflictError' && e.data.filepaths.includes('f.txt')
  )
  // 競合マーカーが作業ツリーへ書かれる
  const conflicted = fs.readFileSync(path.join(dir, 'f.txt'), 'utf8')
  assert.match(conflicted, /<<<<<<< main\nmain\n=======\nfeature\n>>>>>>> feature/)
  // indexのstage 1/2/3 が読める
  const stages = parseGitIndexStages(fs.readFileSync(path.join(dir, '.git/index')))
  assert.deepEqual(stages.get('f.txt'), [1, 2, 3])
  assert.equal(conflictKindFromStages(stages.get('f.txt')), 'both-modified')
  // stage別oidが読め、内容がbase/ours/theirsと一致する
  // （3-wayマージエディタへ渡すstage 1/2/3の取得経路）
  const entries = parseGitIndexEntries(
    fs.readFileSync(path.join(dir, '.git/index'))
  ).get('f.txt')
  assert.deepEqual(entries.map((e) => e.stage), [1, 2, 3])
  const contents = []
  for (const entry of entries) {
    assert.match(entry.oid, /^[0-9a-f]{40}$/)
    const { blob } = await git.readBlob({ fs, dir, oid: entry.oid })
    contents.push(Buffer.from(blob).toString('utf8'))
  }
  assert.deepEqual(contents, [
    'base\ncommon\n',
    'main\ncommon\n',
    'feature\ncommon\n'
  ])
  // 未解消のままcommitはエラー
  await assert.rejects(
    git.commit({ fs, dir, author, message: 'premature' }),
    (e) => e.code === 'UnmergedPathsError'
  )
  // 解消してaddすると未マージが消える
  fs.writeFileSync(path.join(dir, 'f.txt'), 'merged\ncommon\n')
  await git.add({ fs, dir, filepath: 'f.txt' })
  const stagesAfter = parseGitIndexStages(
    fs.readFileSync(path.join(dir, '.git/index'))
  )
  assert.equal(conflictKindFromStages(stagesAfter.get('f.txt')), null)
  // 第2親付きでマージコミット
  const oid = await git.commit({
    fs,
    dir,
    author,
    message: "Merge branch 'feature'",
    parent: [mainOid, featOid]
  })
  const { commit } = await git.readCommit({ fs, dir, oid })
  assert.deepEqual(commit.parent, [mainOid, featOid])
})

test('git merge競合: 片側変更はindex未反映（git.ts側で補正する前提）', async () => {
  const { dir } = await setupRepo()
  await assert.rejects(
    git.merge({ fs, dir, theirs: 'feature', author, abortOnConflict: false }),
    (e) => e.code === 'MergeConflictError'
  )
  const matrix = await git.statusMatrix({ fs, dir })
  const byPath = new Map(matrix.map(([p, h, w, s]) => [p, [h, w, s]]))
  // theirs追加ファイルは作業ツリーにあるが未ステージ（untracked相当）
  assert.deepEqual(byPath.get('feat-new.txt'), [0, 2, 0])
  // theirs変更ファイルは未ステージ変更相当
  assert.deepEqual(byPath.get('mod-theirs.txt'), [1, 2, 1])
  // theirs削除ファイルは作業ツリーに残る
  assert.equal(fs.existsSync(path.join(dir, 'del-theirs.txt')), true)
})
