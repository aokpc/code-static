import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isNodeExtensionStorageKey,
  shouldCleanupOnStandardUninstall
} from '../../src/core/extension-uninstall-core.js'

test('標準アンインストールで自前管理Node拡張も消す', () => {
  assert.equal(
    shouldCleanupOnStandardUninstall({
      id: 'saoudrizwan.claude-dev',
      suppressedIds: new Set(),
      knownIds: ['saoudrizwan.claude-dev']
    }),
    true
  )
  // IDの大文字小文字が違っても一致する
  assert.equal(
    shouldCleanupOnStandardUninstall({
      id: 'SaoudRizwan.Claude-Dev',
      suppressedIds: new Set(),
      knownIds: ['saoudrizwan.claude-dev']
    }),
    true
  )
})

test('ギャラリー変換時の内部アンインストールでは消さない', () => {
  assert.equal(
    shouldCleanupOnStandardUninstall({
      id: 'saoudrizwan.claude-dev',
      suppressedIds: new Set(['saoudrizwan.claude-dev']),
      knownIds: ['saoudrizwan.claude-dev']
    }),
    false
  )
})

test('失敗したアンインストール・無関係な拡張では消さない', () => {
  assert.equal(
    shouldCleanupOnStandardUninstall({
      id: 'saoudrizwan.claude-dev',
      error: new Error('failed'),
      suppressedIds: new Set(),
      knownIds: ['saoudrizwan.claude-dev']
    }),
    false
  )
  assert.equal(
    shouldCleanupOnStandardUninstall({
      id: 'other.extension',
      suppressedIds: new Set(),
      knownIds: ['saoudrizwan.claude-dev']
    }),
    false
  )
})

test('Node拡張のMemento/secretsキー判定', () => {
  const id = 'saoudrizwan.claude-dev'
  assert.equal(
    isNodeExtensionStorageKey(`code-static.nodeExt.global.${id}`, id),
    true
  )
  assert.equal(
    isNodeExtensionStorageKey(`code-static.nodeExt.workspace.${id}`, id),
    true
  )
  assert.equal(
    isNodeExtensionStorageKey(
      `code-static.nodeExt.secret.${id}.apiKey`,
      id
    ),
    true
  )
  // 別拡張・接頭辞が似ただけのキーは対象外
  assert.equal(
    isNodeExtensionStorageKey(
      'code-static.nodeExt.global.other.extension',
      id
    ),
    false
  )
  assert.equal(
    isNodeExtensionStorageKey(
      `code-static.nodeExt.global.${id}-extra`,
      id
    ),
    false
  )
})
