import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  LAZY_CLI_COMMANDS,
  isLazyCliCommand,
  lazyCliToolsAction
} from '../../src/deb/lazy-cli-tools-core.js'

test('lazy cli tools: 対象コマンド', () => {
  assert.deepEqual(LAZY_CLI_COMMANDS, [
    'nano',
    'find',
    'tar',
    'zip',
    'unzip',
    'vi',
    'vim'
  ])
  assert.equal(isLazyCliCommand('nano'), true)
  assert.equal(isLazyCliCommand('jq'), false)
})

test('lazy cli tools: 取得判定', () => {
  const base = { command: 'nano', enabled: true, rootfsPath: null }
  assert.equal(lazyCliToolsAction(base), 'fetch')
  assert.equal(
    lazyCliToolsAction({ ...base, rootfsPath: '/x/usr/bin/nano' }),
    'run-existing'
  )
  assert.equal(
    lazyCliToolsAction({ ...base, enabled: false }),
    'disabled'
  )
  // 無効でも導入済み実体は実行する
  assert.equal(
    lazyCliToolsAction({
      ...base,
      enabled: false,
      rootfsPath: '/x/usr/bin/nano'
    }),
    'run-existing'
  )
  assert.equal(
    lazyCliToolsAction({ ...base, command: 'jq' }),
    'not-target'
  )
})

test('lazy cli tools: 配置debがtoolchain定数と一致', async () => {
  const toolchain = await readFile(
    new URL('../../src/core/toolchain.ts', import.meta.url),
    'utf8'
  )
  const name = toolchain.match(/CLI_TOOLS_DEB_NAME =\s*'([^']+)'/)?.[1]
  const bytes = Number(
    toolchain.match(/CLI_TOOLS_DEB_BYTES = ([\d_]+)/)?.[1].replaceAll('_', '')
  )
  const sha256 = toolchain.match(/CLI_TOOLS_DEB_SHA256 =\s*'([0-9a-f]+)'/)?.[1]
  assert.ok(name && bytes > 0 && sha256)
  const deb = await readFile(
    new URL(`../../public/cli-tools/${name}`, import.meta.url)
  )
  assert.equal(deb.length, bytes)
  assert.equal(createHash('sha256').update(deb).digest('hex'), sha256)
})
