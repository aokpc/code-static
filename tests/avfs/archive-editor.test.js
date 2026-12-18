// .vsix/.zip/.deb簡易カスタムエディタの純粋ロジック
// （src/archive/archive-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  archiveKind,
  safeEntryPath,
  zipDestDir
} from '../../src/archive/archive-core.js'

test('種別判定', () => {
  assert.equal(archiveKind('/home/user/workspace/a.vsix'), 'vsix')
  assert.equal(archiveKind('/home/user/workspace/a.ZIP'), 'zip')
  assert.equal(archiveKind('/home/user/workspace/a.deb'), 'deb')
  assert.equal(archiveKind('/home/user/workspace/a.tar.gz'), null)
  assert.equal(archiveKind('/home/user/workspace/zip'), null)
})

test('zip展開先は元ファイルと同じディレクトリ配下', () => {
  assert.equal(
    zipDestDir('/home/user/workspace/browser-ide-demos-1.0.0.zip'),
    '/home/user/workspace/browser-ide-demos-1.0.0_unzipped'
  )
  assert.equal(zipDestDir('/a/b/c.zip'), '/a/b/c_unzipped')
})

test('エントリパスの検証', () => {
  assert.equal(safeEntryPath('dir/code.py'), 'dir/code.py')
  assert.equal(safeEntryPath('./dir//code.py'), 'dir/code.py')
  assert.equal(safeEntryPath('dir\\code.py'), 'dir/code.py')
  // パストラバーサル・絶対パスは拒否
  assert.equal(safeEntryPath('../evil.txt'), null)
  assert.equal(safeEntryPath('dir/../../evil.txt'), null)
  assert.equal(safeEntryPath('..\\evil.txt'), null)
  assert.equal(safeEntryPath('/etc/passwd'), null)
  assert.equal(safeEntryPath('C:/evil.txt'), null)
  assert.equal(safeEntryPath(''), null)
  assert.equal(safeEntryPath('./'), null)
})
