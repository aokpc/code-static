// ギャラリーNode拡張のVSIX取得先解決（プラットフォーム別対応）。
// Open VSX API応答の形は2026-12-19実測に基づく。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  GALLERY_TARGET_PLATFORMS,
  galleryDownloadUrl,
  galleryMetadataUrl,
  galleryVsixTooLarge
} from '../../src/core/gallery-vsix-core.js'

test('universal優先、次にlinux-x64', () => {
  assert.deepEqual(GALLERY_TARGET_PLATFORMS, ['universal', 'linux-x64'])
})

test('メタデータURL: universalは素、プラットフォーム別はパス形式', () => {
  assert.equal(
    galleryMetadataUrl('saoudrizwan', 'claude-dev', '4.1.30', 'universal'),
    'https://open-vsx.org/api/saoudrizwan/claude-dev/4.1.30'
  )
  assert.equal(
    galleryMetadataUrl('openai', 'chatgpt', '26.51215.40051', 'linux-x64'),
    'https://open-vsx.org/api/openai/chatgpt/linux-x64/26.51215.40051'
  )
})

test('ダウンロードURL: 一致するプラットフォームのみ通す', () => {
  const universal = {
    targetPlatform: 'universal',
    files: {
      download:
        'https://open-vsx.org/api/saoudrizwan/claude-dev/4.1.30/file/saoudrizwan.claude-dev-4.1.30.vsix'
    }
  }
  assert.equal(
    galleryDownloadUrl(universal, 'universal'),
    universal.files.download
  )
  // プラットフォーム別のみの拡張で素のURLが任意プラットフォームを
  // 返しても、universalとして採用しない
  const alpine = {
    targetPlatform: 'alpine-arm64',
    files: {
      download:
        'https://open-vsx.org/api/openai/chatgpt/alpine-arm64/26.51215.40051/file/openai.chatgpt-26.51215.40051@alpine-arm64.vsix'
    }
  }
  assert.equal(galleryDownloadUrl(alpine, 'universal'), null)
  const linux = {
    targetPlatform: 'linux-x64',
    files: {
      download:
        'https://open-vsx.org/api/openai/chatgpt/linux-x64/26.51215.40051/file/openai.chatgpt-26.51215.40051@linux-x64.vsix'
    }
  }
  assert.equal(galleryDownloadUrl(linux, 'linux-x64'), linux.files.download)
})

test('ダウンロードURL: error応答・他オリジン・httpは弾く', () => {
  assert.equal(
    galleryDownloadUrl({ error: 'Extension not found' }, 'universal'),
    null
  )
  assert.equal(
    galleryDownloadUrl(
      {
        targetPlatform: 'universal',
        files: { download: 'https://example.com/x.vsix' }
      },
      'universal'
    ),
    null
  )
  assert.equal(
    galleryDownloadUrl(
      {
        targetPlatform: 'universal',
        files: { download: 'http://open-vsx.org/x.vsix' }
      },
      'universal'
    ),
    null
  )
  assert.equal(galleryDownloadUrl(null, 'universal'), null)
})

test('サイズガード: 上限超過のみ止める、不明は通す', () => {
  const max = 64 * 1024 * 1024
  assert.equal(galleryVsixTooLarge(460930668, max), true)
  assert.equal(galleryVsixTooLarge(14389948, max), false)
  assert.equal(galleryVsixTooLarge(max, max), false)
  assert.equal(galleryVsixTooLarge(null, max), false)
})
