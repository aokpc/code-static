import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createOpfsCacheStore,
  normalizeOpfsCacheIndex,
  opfsCacheKey,
  parseOpfsCacheKey,
  sha256Hex
} from '../../src/core/opfs-cache-core.js'

// OPFS の非同期API（getDirectoryHandle / getFileHandle / createWritable /
// getFile / move / removeEntry / values）を模したフェイクFS。
// move 対応・非対応の両方を切り替えて検証する
class FakeFileHandle {
  constructor(dir, name, options) {
    this.kind = 'file'
    this.name = name
    this.dir = dir
    this.options = options
    if (options.move) {
      this.move = async (newName) => {
        const data = this.dir.files.get(this.name)
        this.dir.files.delete(this.name)
        this.dir.files.set(newName, data)
        this.name = newName
      }
    }
  }

  async getFile() {
    const data = this.dir.files.get(this.name)
    if (data == null) {
      const error = new Error('not found')
      error.name = 'NotFoundError'
      throw error
    }
    const blob = new Blob([data.bytes])
    return {
      size: data.bytes.byteLength,
      lastModified: data.lastModified,
      text: () => blob.text(),
      arrayBuffer: () => blob.arrayBuffer()
    }
  }

  async createWritable() {
    const dir = this.dir
    const name = this.name
    const options = this.options
    let buffer = new Uint8Array(0)
    return {
      async write(data) {
        const bytes =
          typeof data === 'string'
            ? new TextEncoder().encode(data)
            : data instanceof Blob
              ? new Uint8Array(await data.arrayBuffer())
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : data
        const next = new Uint8Array(buffer.byteLength + bytes.byteLength)
        next.set(buffer)
        next.set(bytes, buffer.byteLength)
        buffer = next
      },
      async close() {
        dir.files.set(name, {
          bytes: buffer,
          lastModified: options.now()
        })
      }
    }
  }
}

class FakeDirHandle {
  constructor(name, options) {
    this.kind = 'directory'
    this.name = name
    this.options = options
    this.dirs = new Map()
    this.files = new Map()
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    let dir = this.dirs.get(name)
    if (dir == null) {
      if (!create) {
        const error = new Error('not found')
        error.name = 'NotFoundError'
        throw error
      }
      dir = new FakeDirHandle(name, this.options)
      this.dirs.set(name, dir)
    }
    return dir
  }

  async getFileHandle(name, { create = false } = {}) {
    if (!this.files.has(name)) {
      if (!create) {
        const error = new Error('not found')
        error.name = 'NotFoundError'
        throw error
      }
      this.files.set(name, {
        bytes: new Uint8Array(0),
        lastModified: this.options.now()
      })
    }
    return new FakeFileHandle(this, name, this.options)
  }

  async removeEntry(name) {
    if (!this.files.delete(name) && !this.dirs.delete(name)) {
      const error = new Error('not found')
      error.name = 'NotFoundError'
      throw error
    }
  }

  async *values() {
    for (const dir of this.dirs.values()) yield dir
    for (const name of this.files.keys()) {
      yield new FakeFileHandle(this, name, this.options)
    }
  }
}

function makeStore({ move = true, locks = null, now = () => Date.now() } = {}) {
  const options = { move, now }
  const root = new FakeDirHandle('', options)
  const store = createOpfsCacheStore({
    getRoot: async () => root,
    locks,
    now
  })
  return { root, store, options }
}

function entry(sha256, bytes) {
  return {
    sha256,
    bytes,
    contentType: 'text/javascript',
    source: 'bulk',
    savedAt: '2027-01-02T00:00:00Z',
    version: 'abc123'
  }
}

async function putEntry(store, key, text) {
  const bytes = new TextEncoder().encode(text)
  const sha256 = await sha256Hex(bytes)
  await store.putObject(sha256, bytes)
  await store.updateIndex((entries) => {
    entries[key] = entry(sha256, bytes.byteLength)
  })
  return sha256
}

test('キー生成・分解: toolchain絶対URLのスラッシュはキー側に残る', () => {
  assert.equal(opfsCacheKey('app', 'assets/a.js'), 'app/assets/a.js')
  assert.deepEqual(parseOpfsCacheKey('app/assets/a.js'), {
    category: 'app',
    key: 'assets/a.js'
  })
  assert.deepEqual(
    parseOpfsCacheKey('toolchain/https://cdn.jsdelivr.net/npm/x@1/a.js'),
    { category: 'toolchain', key: 'https://cdn.jsdelivr.net/npm/x@1/a.js' }
  )
  assert.equal(parseOpfsCacheKey('noslash'), null)
  assert.equal(parseOpfsCacheKey('/leading'), null)
  assert.equal(parseOpfsCacheKey('trailing/'), null)
})

test('索引正規化: 不正エントリを落とし、形が壊れていればnull', () => {
  const sha = 'a'.repeat(64)
  const index = normalizeOpfsCacheIndex({
    format: 1,
    entries: {
      'app/ok.js': entry(sha, 10),
      'app/bad-sha.js': entry('xyz', 10),
      'app/bad-bytes.js': entry(sha, -1),
      badkey: entry(sha, 10)
    }
  })
  assert.deepEqual(Object.keys(index.entries), ['app/ok.js'])
  assert.equal(normalizeOpfsCacheIndex({ format: 2, entries: {} }), null)
  assert.equal(normalizeOpfsCacheIndex(null), null)
  assert.equal(normalizeOpfsCacheIndex({ format: 1, entries: [] }), null)
})

test('probe・空索引・putObject省略・getObjectFile', async () => {
  const { store } = makeStore()
  assert.equal(await store.probe(), true)
  assert.deepEqual(await store.readIndex(), { format: 1, entries: {} })

  const bytes = new TextEncoder().encode('hello')
  const sha256 = await sha256Hex(bytes)
  assert.equal(await store.hasObject(sha256), false)
  assert.equal(await store.getObjectFile(sha256), null)
  assert.deepEqual(await store.putObject(sha256, bytes), {
    written: true,
    bytes: 5
  })
  // 同一本文は書き込み省略（内容アドレスの重複排除）
  assert.deepEqual(await store.putObject(sha256, new Blob([bytes])), {
    written: false,
    bytes: 5
  })
  assert.equal(await store.hasObject(sha256, 5), true)
  assert.equal(await store.hasObject(sha256, 6), false)
  const file = await store.getObjectFile(sha256)
  assert.equal(await file.text(), 'hello')
  await assert.rejects(() => store.putObject('bad', bytes), /invalid sha256/)
})

test('move()あり: index.json原子的置換で世代が進む', async () => {
  const { root, store } = makeStore({ move: true })
  await putEntry(store, 'app/a.js', 'aaa')
  await putEntry(store, 'app/b.js', 'bbb')
  const dir = root.dirs.get('code-static-cache')
  assert.equal(dir.files.has('index.json'), true)
  assert.equal(dir.files.has('index-a.json'), false)
  const raw = JSON.parse(
    new TextDecoder().decode(dir.files.get('index.json').bytes)
  )
  assert.equal(raw.format, 1)
  assert.equal(raw.generation, 2)
  assert.deepEqual(Object.keys(raw.entries).sort(), ['app/a.js', 'app/b.js'])
  // 一時ファイルが残らない
  assert.equal(
    [...dir.files.keys()].some((name) => name.includes('.tmp-')),
    false
  )
  const index = await store.readIndex()
  assert.equal(index.entries['app/a.js'].contentType, 'text/javascript')
})

test('move()なし: 二重スロット代替で交互に書き、壊れた側を避けて読む', async () => {
  const { root, store } = makeStore({ move: false })
  await putEntry(store, 'app/a.js', 'aaa')
  await putEntry(store, 'app/b.js', 'bbb')
  await putEntry(store, 'app/c.js', 'ccc')
  const dir = root.dirs.get('code-static-cache')
  assert.equal(dir.files.has('index.json'), false)
  assert.equal(dir.files.has('index-a.json'), true)
  assert.equal(dir.files.has('index-b.json'), true)
  let index = await store.readIndex()
  assert.deepEqual(Object.keys(index.entries).sort(), [
    'app/a.js',
    'app/b.js',
    'app/c.js'
  ])
  // 最新スロット（世代3 = index-a）を壊すと、世代2のスロットへ落ちる
  dir.files.set('index-a.json', {
    bytes: new TextEncoder().encode('{broken'),
    lastModified: Date.now()
  })
  index = await store.readIndex()
  assert.deepEqual(Object.keys(index.entries).sort(), ['app/a.js', 'app/b.js'])
  // 全候補破損は例外（空索引扱いでgcが全消しするのを防ぐ）
  dir.files.set('index-b.json', {
    bytes: new TextEncoder().encode('{broken'),
    lastModified: Date.now()
  })
  await assert.rejects(() => store.readIndex(), /corrupt/)
})

test('Web Locks直列化＋再読マージ: 並行updateIndexが互いを消さない', async () => {
  // 2ストア（別コンテキスト相当）で同じルートと同じロックを共有する
  let lockTail = Promise.resolve()
  const locks = {
    request: (name, options, callback) => {
      const run = lockTail.then(callback)
      lockTail = run.catch(() => {})
      return run
    }
  }
  const { root, store: storeA, options } = makeStore({ locks })
  const storeB = createOpfsCacheStore({
    getRoot: async () => root,
    locks,
    now: options.now
  })
  const shaA = await sha256Hex(new TextEncoder().encode('a'))
  const shaB = await sha256Hex(new TextEncoder().encode('b'))
  await Promise.all([
    storeA.updateIndex(async (entries) => {
      // ロック保持中に遅延しても、相手は再読してからマージする
      await new Promise((resolve) => setTimeout(resolve, 20))
      entries['app/a.js'] = entry(shaA, 1)
    }),
    storeB.updateIndex((entries) => {
      entries['app/b.js'] = entry(shaB, 1)
    })
  ])
  const index = await storeA.readIndex()
  assert.deepEqual(Object.keys(index.entries).sort(), ['app/a.js', 'app/b.js'])
})

test('Web Locksなし: 同一ストア内の並行更新もキューで直列化する', async () => {
  const { store } = makeStore({ locks: null })
  const sha = 'b'.repeat(64)
  await Promise.all([
    store.updateIndex(async (entries) => {
      await new Promise((resolve) => setTimeout(resolve, 10))
      entries['app/a.js'] = entry(sha, 1)
    }),
    store.updateIndex((entries) => {
      entries['app/b.js'] = entry(sha, 1)
    })
  ])
  const index = await store.readIndex()
  assert.deepEqual(Object.keys(index.entries).sort(), ['app/a.js', 'app/b.js'])
})

test('removeEntries・findMissingEntries・gc（猶予期間つき）', async () => {
  let clock = 1_000_000
  const now = () => clock
  const { store } = makeStore({ now })
  const shaA = await putEntry(store, 'app/a.js', 'aaa')
  const shaB = await putEntry(store, 'app/b.js', 'bbb')
  // 同一本文を別キーでも参照（内容アドレス集約）
  await store.updateIndex((entries) => {
    entries['toolchain/https://example.com/a.js'] = entry(shaA, 3)
  })
  assert.deepEqual(await store.findMissingEntries(), [])

  // b を外す。直後の gc は猶予期間内のため本文を残す
  assert.deepEqual(await store.removeEntries(['app/b.js', 'app/none.js']), [
    'app/b.js'
  ])
  let result = await store.gc()
  assert.equal(result.removedObjects, 0)
  assert.equal(await store.hasObject(shaB), true)

  // 猶予を過ぎれば未参照本文だけ消え、参照中（2キー共有）は残る
  clock += 61_000
  result = await store.gc()
  assert.equal(result.removedObjects, 1)
  assert.equal(result.removedBytes, 3)
  assert.equal(await store.hasObject(shaB), false)
  assert.equal(await store.hasObject(shaA), true)

  // 本文欠落検出: 索引だけあって本文が無いエントリ
  const shaMissing = 'c'.repeat(64)
  await store.updateIndex((entries) => {
    entries['app/missing.js'] = entry(shaMissing, 10)
  })
  assert.deepEqual(await store.findMissingEntries(), ['app/missing.js'])
  // サイズ不一致も欠落として検出する
  await store.putObject(shaMissing, new TextEncoder().encode('short'))
  assert.deepEqual(await store.findMissingEntries(), ['app/missing.js'])
  // graceMs:0 なら即時回収
  await store.removeEntries(['app/missing.js'])
  result = await store.gc({ graceMs: 0 })
  assert.equal(result.removedObjects, 1)
  assert.equal(await store.hasObject(shaMissing), false)
})

test('probe失敗: getRootが失敗する環境ではfalse', async () => {
  const store = createOpfsCacheStore({
    getRoot: async () => {
      throw new Error('denied')
    },
    locks: null
  })
  assert.equal(await store.probe(), false)
})

test('resetHandles: 専用dir外部削除後に作り直しを読み直せる', async () => {
  const { root, store } = makeStore()
  await putEntry(store, 'app/a.js', 'aaa')
  // 復旧ページ相当の外部削除＋別ストアで作り直し
  root.dirs.delete('code-static-cache')
  const other = createOpfsCacheStore({
    getRoot: async () => root,
    locks: null
  })
  await putEntry(other, 'app/b.js', 'bbb')
  store.resetHandles()
  const index = await store.readIndex()
  assert.deepEqual(Object.keys(index.entries), ['app/b.js'])
})
