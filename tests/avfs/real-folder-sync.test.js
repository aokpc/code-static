import assert from 'node:assert/strict'
import test from 'node:test'
import { BackgroundSyncQueue } from '../../src/core/real-folder-sync-core.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const enc = (s) => new TextEncoder().encode(s)
const dec = (b) => new TextDecoder().decode(b)

test('enqueue returns immediately while write is slow', async () => {
  let written = null
  const queue = new BackgroundSyncQueue({
    write: async (path, content) => {
      await delay(200)
      written = dec(content)
    }
  })
  const started = Date.now()
  queue.enqueue('/mnt/x/a.txt', enc('hello'))
  assert.ok(Date.now() - started < 50, 'enqueue must not wait for write')
  assert.equal(queue.pendingCount, 1)
  await queue.flush('/mnt/x/a.txt')
  assert.equal(written, 'hello')
  assert.equal(queue.pendingCount, 0)
})

test('rapid saves coalesce to latest content', async () => {
  const writes = []
  const queue = new BackgroundSyncQueue({
    write: async (path, content) => {
      await delay(30)
      writes.push(dec(content))
    }
  })
  queue.enqueue('/mnt/x/a.txt', enc('v1'))
  await delay(5)
  queue.enqueue('/mnt/x/a.txt', enc('v2'))
  queue.enqueue('/mnt/x/a.txt', enc('v3'))
  await queue.flush('/mnt/x/a.txt')
  // v1 の書き込み中に来た v2/v3 は最新 v3 だけが書かれる
  assert.deepEqual(writes, ['v1', 'v3'])
  assert.equal(queue.pendingCount, 0)
})

test('failure keeps entry and retry succeeds', async () => {
  let attempts = 0
  const queue = new BackgroundSyncQueue({
    write: async () => {
      attempts++
      if (attempts === 1) throw new Error('disk busy')
    }
  })
  queue.enqueue('/mnt/x/a.txt', enc('data'))
  await assert.rejects(queue.flush('/mnt/x/a.txt'), /disk busy/)
  assert.equal(queue.failedCount, 1)
  assert.equal(dec(queue.get('/mnt/x/a.txt').content), 'data')
  queue.retry()
  await queue.flush('/mnt/x/a.txt')
  assert.equal(attempts, 2)
  assert.equal(queue.pendingCount, 0)
})

test('new save after failure resumes sync', async () => {
  let fail = true
  const writes = []
  const queue = new BackgroundSyncQueue({
    write: async (path, content) => {
      if (fail) throw new Error('nope')
      writes.push(dec(content))
    }
  })
  queue.enqueue('/mnt/x/a.txt', enc('old'))
  await delay(10)
  assert.equal(queue.failedCount, 1)
  fail = false
  queue.enqueue('/mnt/x/a.txt', enc('new'))
  await queue.flush('/mnt/x/a.txt')
  assert.deepEqual(writes, ['new'])
})

test('flush waits for children and onSynced fires', async () => {
  const synced = []
  const queue = new BackgroundSyncQueue({
    write: async () => {
      await delay(20)
      return { sig: '1:2' }
    },
    onSynced: (path, entry, result) => synced.push([path, result.sig])
  })
  queue.enqueue('/mnt/x/a.txt', enc('a'))
  queue.enqueue('/mnt/x/sub/b.txt', enc('b'))
  queue.enqueue('/mnt/y/c.txt', enc('c'))
  await queue.flush('/mnt/x')
  assert.deepEqual(synced.sort(), [
    ['/mnt/x/a.txt', '1:2'],
    ['/mnt/x/sub/b.txt', '1:2']
  ])
  await queue.flush('/mnt/y')
  assert.equal(queue.pendingCount, 0)
})

test('baseline sig advances after own write (no false conflict)', async () => {
  let actual = 'initial'
  let sig = '0:7'
  const queue = new BackgroundSyncQueue({
    write: async (path, content, entry) => {
      await delay(20)
      if (entry.meta.baselineSig === undefined) {
        entry.meta.baselineSig = sig
      } else if (sig !== entry.meta.baselineSig) {
        throw new Error('conflict')
      }
      actual = dec(content)
      sig = `${Date.now()}:${content.length}`
      return { sig }
    }
  })
  queue.enqueue('/mnt/x/a.txt', enc('v1'))
  await delay(5)
  queue.enqueue('/mnt/x/a.txt', enc('v2'))
  await queue.flush('/mnt/x/a.txt')
  assert.equal(actual, 'v2')
  assert.equal(queue.failedCount, 0)
})
