// workspaceProvider.open の振り分け（src/core/workspace-open-core.js）の単体テスト。
// ターミナルのワークスペース外ディレクトリリンク
// （/usr/share/texlive/... 等）でページが再読み込みされていた不具合の回帰テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isCoveredByFolders,
  isCurrentWorkspaceFile,
  normalizePath,
  pathAliases,
  planFolderOpen,
  planOpenPayload,
  workspaceFileFolders
} from '../../src/core/workspace-open-core.js'

const FOLDERS = ['/home/user/workspace']

test('ワークスペース外ディレクトリはフォルダ追加してエクスプローラ表示', () => {
  assert.deepEqual(
    planFolderOpen(
      '/usr/share/texlive/texmf-dist/tex/latex/',
      'directory',
      FOLDERS
    ),
    {
      type: 'reveal-folder',
      path: '/usr/share/texlive/texmf-dist/tex/latex',
      addFolder: true
    }
  )
  assert.deepEqual(planFolderOpen('/home/user', 'directory', FOLDERS), {
    type: 'reveal-folder',
    path: '/home/user',
    addFolder: true
  })
})

test('既存フォルダ配下（別名表記含む）は追加せず表示のみ', () => {
  // ワークスペース内
  assert.equal(
    planFolderOpen('/home/user/workspace/site', 'directory', FOLDERS)
      .addFolder,
    false
  )
  // /workspace ⇔ /home/user/workspace
  assert.equal(
    planFolderOpen('/workspace/site', 'directory', FOLDERS).addFolder,
    false
  )
  assert.equal(
    planFolderOpen('/home/user/workspace', 'directory', ['/workspace'])
      .addFolder,
    false
  )
  // rootfs展開: /usr/... ⇔ /home/user/.local/rootfs/usr/...
  assert.equal(
    isCoveredByFolders('/usr/share/texlive', [
      '/home/user/.local/rootfs/usr/share'
    ]),
    true
  )
  assert.equal(
    isCoveredByFolders('/home/user/.local/rootfs/usr/share/texlive', [
      '/usr/share'
    ]),
    true
  )
  // 予約名トップレベルはrootfs別名にしない
  assert.equal(
    isCoveredByFolders('/home/user/workspace', [
      '/home/user/.local/rootfs/home'
    ]),
    false
  )
  // 前方一致だけの別フォルダは配下とみなさない
  assert.equal(
    isCoveredByFolders('/home/user/workspace2', FOLDERS),
    false
  )
})

test('ファイルはエディタ、存在しないパスは通知のみ', () => {
  assert.deepEqual(
    planFolderOpen('/usr/share/doc/readme.txt', 'file', FOLDERS),
    { type: 'open-file', path: '/usr/share/doc/readme.txt' }
  )
  assert.deepEqual(planFolderOpen('/no/such/path/', 'missing', FOLDERS), {
    type: 'notify-missing',
    path: '/no/such/path'
  })
})

test('パス正規化と別名', () => {
  assert.equal(normalizePath('/usr/share/'), '/usr/share')
  assert.equal(normalizePath('/'), '/')
  assert.ok(pathAliases('/usr/bin').includes('/home/user/.local/rootfs/usr/bin'))
  assert.ok(pathAliases('/home/user/.local/rootfs').includes('/'))
  assert.equal(isCurrentWorkspaceFile('/workspace.code-workspace'), true)
  assert.equal(
    isCurrentWorkspaceFile('/home/user/workspace.code-workspace'),
    true
  )
  assert.equal(isCurrentWorkspaceFile('/home/user/other.code-workspace'), false)
})

test('空ウィンドウpayload: openFileはファイルを開き、未対応は通知', () => {
  assert.equal(planOpenPayload(undefined), null)
  assert.equal(planOpenPayload([]), null)
  assert.deepEqual(
    planOpenPayload([['openFile', 'file:///home/user/workspace/a%20b.txt']]),
    { type: 'open-file', path: '/home/user/workspace/a b.txt' }
  )
  assert.equal(
    planOpenPayload([
      ['diffFilePrimary', 'file:///a'],
      ['diffFileSecondary', 'file:///b']
    ])?.type,
    'notify-unsupported'
  )
})

test('.code-workspace の folders 解決', () => {
  assert.deepEqual(
    workspaceFileFolders(
      JSON.stringify({
        folders: [{ path: '/usr/share' }, { path: '../other' }, { path: '.' }]
      }),
      '/home/user/ws/main.code-workspace'
    ),
    ['/usr/share', '/home/user/other', '/home/user/ws']
  )
  assert.equal(workspaceFileFolders('not json', '/x.code-workspace'), null)
  assert.equal(workspaceFileFolders('{}', '/x.code-workspace'), null)
})
