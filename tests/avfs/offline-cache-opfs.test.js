import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildOpfsEntry,
  opfsCacheKey,
  opfsEntryMatchesTarget,
  OpfsIndexWriter,
  pickOpfsContentType
} from '../../src/core/offline-cache-opfs-core.js'

const entry = (sha256, bytes = 10) => ({
  sha256,
  bytes,
  contentType: 'application/octet-stream',
  source: 'bulk',
  savedAt: '2027-01-02T00:00:00.000Z',
  version: 'abc123'
})

test('opfs key: 同一オリジンはbase相対のappキーになる', () => {
  assert.equal(
    opfsCacheKey(
      { url: 'https://code-static.pages.dev/assets/app-XXXX.js' },
      'https://code-static.pages.dev/'
    ),
    'app/assets/app-XXXX.js'
  )
  // github.ioサブパスでも同じキーになる
  assert.equal(
    opfsCacheKey(
      { url: 'https://aokpc.github.io/code-static/assets/app-XXXX.js' },
      'https://aokpc.github.io/code-static/'
    ),
    'app/assets/app-XXXX.js'
  )
  // baseURIがindex.htmlでもディレクトリ相対として扱う
  assert.equal(
    opfsCacheKey(
      { url: 'https://code-static.pages.dev/index.html' },
      'https://code-static.pages.dev/index.html'
    ),
    'app/index.html'
  )
  assert.equal(
    opfsCacheKey(
      { url: 'https://code-static.pages.dev/' },
      'https://code-static.pages.dev/'
    ),
    'app/index.html'
  )
})

test('opfs key: CDNはtoolchain+絶対URL、専用キャッシュは論理名', () => {
  assert.equal(
    opfsCacheKey(
      { url: 'https://cdn.jsdelivr.net/npm/x@1.0.0/a.js' },
      'https://code-static.pages.dev/'
    ),
    'toolchain/https://cdn.jsdelivr.net/npm/x@1.0.0/a.js'
  )
  // queryもキーに含める（jsDelivr一覧API等）
  assert.equal(
    opfsCacheKey(
      { url: 'https://data.jsdelivr.com/v1/packages/npm/x@1?structure=flat' },
      'https://code-static.pages.dev/'
    ),
    'toolchain/https://data.jsdelivr.com/v1/packages/npm/x@1?structure=flat'
  )
  // PySide6 wheel: 専用キャッシュ論理名 + 同一オリジン相対パス
  assert.equal(
    opfsCacheKey(
      {
        url: 'https://code-static.pages.dev/pyside6/1.0/wheel.whl',
        cacheName: 'pyside6-pyodide-gpl-0123456789abcdef'
      },
      'https://code-static.pages.dev/'
    ),
    'pyside6-pyodide-gpl-0123456789abcdef/pyside6/1.0/wheel.whl'
  )
})

test('opfs差分判定: 既知ハッシュ優先、欠落時はbytes/存在へフォールバック', () => {
  const sha = 'a'.repeat(64)
  assert.equal(
    opfsEntryMatchesTarget(entry(sha, 10), { sha256: sha, bytes: 10 }),
    true
  )
  assert.equal(
    opfsEntryMatchesTarget(entry(sha, 10), {
      sha256: 'b'.repeat(64),
      bytes: 10
    }),
    false
  )
  // ハッシュ一致でもbytes不一致は不整合として弾く
  assert.equal(
    opfsEntryMatchesTarget(entry(sha, 9), { sha256: sha, bytes: 10 }),
    false
  )
  assert.equal(opfsEntryMatchesTarget(entry(sha, 10), { bytes: 10 }), true)
  assert.equal(opfsEntryMatchesTarget(entry(sha, 10), { bytes: 11 }), false)
  assert.equal(opfsEntryMatchesTarget(entry(sha, 10), {}), true)
  assert.equal(opfsEntryMatchesTarget(undefined, {}), false)
  assert.equal(opfsEntryMatchesTarget(entry('', 10), {}), false)
})

test('opfs contentType: 拡張子で分かる型を優先し、他はヘッダを使う', () => {
  const mime = (path) =>
    path.endsWith('.js')
      ? 'text/javascript; charset=utf-8'
      : path.endsWith('.wasm')
        ? 'application/wasm'
        : 'application/octet-stream'
  // SPAフォールバックHTMLのヘッダでも.jsはJSとして保存する
  assert.equal(
    pickOpfsContentType('text/html', 'https://example.com/app.js', mime),
    'text/javascript; charset=utf-8'
  )
  assert.equal(
    pickOpfsContentType(
      'application/octet-stream',
      'https://example.com/a.wasm',
      mime
    ),
    'application/wasm'
  )
  assert.equal(
    pickOpfsContentType(
      'application/zip',
      'https://example.com/typeshed.zip',
      mime
    ),
    'application/zip'
  )
  assert.equal(
    pickOpfsContentType(null, 'https://example.com/a.tar', mime),
    'application/octet-stream'
  )
})

test('opfs entry: 契約フィールドだけを持つ', () => {
  assert.deepEqual(buildOpfsEntry({ ...entry('a'.repeat(64)), extra: 1 }), {
    sha256: 'a'.repeat(64),
    bytes: 10,
    contentType: 'application/octet-stream',
    source: 'bulk',
    savedAt: '2027-01-02T00:00:00.000Z',
    version: 'abc123'
  })
})

// OPFSストアのモック（フェーズ1契約の readIndex/writeIndexAtomic のみ）
function mockStore(initialEntries = {}) {
  const state = {
    index: { format: 1, entries: { ...initialEntries } },
    writes: 0,
    failWrites: 0
  }
  return {
    state,
    readIndex: async () => structuredClone(state.index),
    writeIndexAtomic: async (index) => {
      if (state.failWrites > 0) {
        state.failWrites--
        throw new Error('quota exceeded')
      }
      state.writes++
      state.index = structuredClone(index)
    }
  }
}

test('index writer: flushEvery件ごとに書き、残りはflushで書く', async () => {
  const store = mockStore()
  const flushed = []
  const writer = new OpfsIndexWriter({
    ...store,
    flushEvery: 3,
    onFlush: (keys) => flushed.push(...keys)
  })
  await writer.add('app/a.js', entry('a'.repeat(64)), 'a.js')
  await writer.add('app/b.js', entry('b'.repeat(64)), 'b.js')
  assert.equal(store.state.writes, 0)
  assert.equal(writer.isPersisted('app/a.js'), false)
  await writer.add('app/c.js', entry('c'.repeat(64)), 'c.js')
  assert.equal(store.state.writes, 1)
  assert.equal(writer.isPersisted('app/a.js'), true)
  assert.deepEqual(flushed, ['app/a.js', 'app/b.js', 'app/c.js'])
  await writer.add('app/d.js', entry('d'.repeat(64)), 'd.js')
  assert.equal(writer.hasDirty, true)
  await writer.flush()
  assert.equal(writer.hasDirty, false)
  assert.equal(writer.wroteIndex, true)
  assert.deepEqual(Object.keys(store.state.index.entries).sort(), [
    'app/a.js',
    'app/b.js',
    'app/c.js',
    'app/d.js'
  ])
  // 空flushは書かない
  await writer.flush()
  assert.equal(store.state.writes, 2)
})

test('index writer: flush時に再読マージし、外部の変更を消さない', async () => {
  const store = mockStore({ 'app/old.js': entry('0'.repeat(64)) })
  const writer = new OpfsIndexWriter({
    ...store,
    initialEntries: store.state.index.entries,
    flushEvery: 100
  })
  await writer.add('app/new.js', entry('1'.repeat(64)), 'new.js')
  // 実行中にSWのGCがoldを外し、zip適用が別エントリを足した想定
  delete store.state.index.entries['app/old.js']
  store.state.index.entries['toolchain/https://example.com/x'] =
    entry('2'.repeat(64))
  await writer.flush()
  assert.deepEqual(Object.keys(store.state.index.entries).sort(), [
    'app/new.js',
    'toolchain/https://example.com/x'
  ])
  assert.equal(writer.entryFor('app/old.js'), undefined)
})

test('index writer: flush失敗時は変更分を保持し再試行できる', async () => {
  const store = mockStore()
  store.state.failWrites = 1
  const writer = new OpfsIndexWriter({ ...store, flushEvery: 1 })
  await assert.rejects(
    writer.add('app/a.js', entry('a'.repeat(64)), 'a.js'),
    /quota exceeded/
  )
  assert.equal(writer.hasDirty, true)
  assert.deepEqual(writer.dirtyLabels(), [
    { key: 'app/a.js', label: 'a.js' }
  ])
  assert.equal(writer.wroteIndex, false)
  await writer.flush()
  assert.equal(writer.hasDirty, false)
  assert.equal(writer.isPersisted('app/a.js'), true)
  assert.equal(store.state.index.entries['app/a.js'].sha256, 'a'.repeat(64))
})

test('index writer: 並行addとflushが直列化され取りこぼさない', async () => {
  const store = mockStore()
  const writer = new OpfsIndexWriter({ ...store, flushEvery: 2 })
  await Promise.all([
    writer.add('app/a.js', entry('a'.repeat(64)), 'a.js'),
    writer.add('app/b.js', entry('b'.repeat(64)), 'b.js'),
    writer.add('app/c.js', entry('c'.repeat(64)), 'c.js'),
    writer.add('app/d.js', entry('d'.repeat(64)), 'd.js'),
    writer.add('app/e.js', entry('e'.repeat(64)), 'e.js')
  ])
  await writer.flush()
  assert.equal(writer.hasDirty, false)
  assert.deepEqual(Object.keys(store.state.index.entries).sort(), [
    'app/a.js',
    'app/b.js',
    'app/c.js',
    'app/d.js',
    'app/e.js'
  ])
})
