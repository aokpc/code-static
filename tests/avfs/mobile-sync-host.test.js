// スマホ版段階1: 同期UIアダプタと同時同期ロックの単体テスト。
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acquireSyncLock,
  getSyncHost,
  setSyncHost,
  syncNotify
} from '../../src/core/sync-host.js'

function installLocalStorage() {
  const map = new Map()
  globalThis.localStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  }
  return map
}

test('syncNotifyはホスト未設定時にfallback、設定時にホストへ出す', () => {
  setSyncHost(null)
  let fallback = 0
  syncNotify('info', 'a', () => fallback++)
  assert.equal(fallback, 1)
  const seen = []
  setSyncHost({
    notify: (kind, message) => seen.push([kind, message]),
    progress: async (_title, task) => task(() => {}),
    configValue: () => undefined
  })
  syncNotify('warning', 'b', () => fallback++)
  assert.equal(fallback, 1)
  assert.deepEqual(seen, [['warning', 'b']])
  assert.ok(getSyncHost() != null)
  setSyncHost(null)
})

test('同時同期ロック: 他ページの新しいロックでは取得できない', () => {
  const map = installLocalStorage()
  map.set(
    'code-static.sync.lock.v1',
    JSON.stringify({ owner: 'other-page', service: 'drive', at: Date.now() })
  )
  assert.equal(acquireSyncLock('drive'), null)
})

test('同時同期ロック: 失効したロックは奪え、解放で消える', () => {
  const map = installLocalStorage()
  map.set(
    'code-static.sync.lock.v1',
    JSON.stringify({
      owner: 'other-page',
      service: 'drive',
      at: Date.now() - 10 * 60_000
    })
  )
  const release = acquireSyncLock('dropbox')
  assert.ok(release != null)
  const lock = JSON.parse(map.get('code-static.sync.lock.v1'))
  assert.equal(lock.service, 'dropbox')
  release()
  assert.equal(map.has('code-static.sync.lock.v1'), false)
})
