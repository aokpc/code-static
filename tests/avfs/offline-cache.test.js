import assert from 'node:assert/strict'
import test from 'node:test'
import {
  arduinoManifestAssetPaths,
  buildOfflineManifest,
  dedupeOfflineTargets,
  formatBytes,
  isOfflineManifestExcluded,
  isSha256Hex,
  parseJsdelivrListing,
  parseOfflineManifest,
  resolvePyodideLockPackages,
  selectPendingTargets,
  summarizeOfflineTargets
} from '../../src/core/offline-cache-core.js'

test('offline manifest: 除外対象を取り除きパス順に並べる', () => {
  const manifest = buildOfflineManifest('abc123', [
    { path: 'index.html', bytes: 100 },
    { path: 'coi-serviceworker.js', bytes: 10 },
    { path: '_headers', bytes: 10 },
    { path: 'offline-manifest.json', bytes: 10 },
    { path: 'recovery.html', bytes: 10 },
    { path: 'drive-auth.html', bytes: 10 },
    { path: 'dropbox-auth.html', bytes: 10 },
    { path: 'privacy.html', bytes: 10 },
    {
      path: 'pyside6/1.0/corresponding-source/source.tar.xz.part00',
      bytes: 20_000_000
    },
    { path: 'pyside6/1.0/manifest.json', bytes: 500 },
    { path: 'assets/index-abc.js', bytes: 200 },
    { path: 'openjdk21/openjdk21.wasm', bytes: 300 }
  ])
  assert.equal(manifest.version, 'abc123')
  // recovery.htmlは明示保存対象（Cache Storage消去後もオフラインで
  // 復旧ページを開けるようOPFSへ入れる）なので除外されない
  assert.deepEqual(manifest.files, [
    { path: 'assets/index-abc.js', bytes: 200 },
    { path: 'index.html', bytes: 100 },
    { path: 'openjdk21/openjdk21.wasm', bytes: 300 },
    { path: 'pyside6/1.0/manifest.json', bytes: 500 },
    { path: 'recovery.html', bytes: 10 }
  ])
})

test('offline manifest: per-file SHA-256を載せ、不正形式は落とす', () => {
  const sha = 'a'.repeat(64)
  const manifest = buildOfflineManifest('abc123', [
    { path: 'index.html', bytes: 100, sha256: sha },
    { path: 'assets/index-abc.js', bytes: 200, sha256: 'not-a-hash' },
    { path: 'openjdk21/openjdk21.wasm', bytes: 300 }
  ])
  assert.deepEqual(manifest.files, [
    { path: 'assets/index-abc.js', bytes: 200 },
    { path: 'index.html', bytes: 100, sha256: sha },
    { path: 'openjdk21/openjdk21.wasm', bytes: 300 }
  ])
  assert.equal(isSha256Hex(sha), true)
  assert.equal(isSha256Hex('A'.repeat(64)), false)
  assert.equal(isSha256Hex('a'.repeat(63)), false)
  assert.equal(isSha256Hex(undefined), false)
})

test('offline manifest: parseはsha256欠落（旧形式）も読める', () => {
  const sha = 'b'.repeat(64)
  assert.deepEqual(
    parseOfflineManifest({
      version: 'v',
      files: [
        { path: 'index.html', bytes: 1 },
        { path: 'assets/a.js', bytes: 2, sha256: sha }
      ]
    }),
    {
      version: 'v',
      files: [
        { path: 'index.html', bytes: 1 },
        { path: 'assets/a.js', bytes: 2, sha256: sha }
      ]
    }
  )
  // 存在して不正なsha256は全体を不正とする
  assert.equal(
    parseOfflineManifest({
      version: 'v',
      files: [{ path: 'index.html', bytes: 1, sha256: 'xyz' }]
    }),
    null
  )
  assert.equal(
    parseOfflineManifest({
      version: 'v',
      files: [{ path: 'index.html', bytes: 1, sha256: 42 }]
    }),
    null
  )
})

test('offline manifest: 除外判定はcorresponding-source区間を見る', () => {
  assert.equal(isOfflineManifestExcluded('pyside6/x/corresponding-source/a'), true)
  assert.equal(isOfflineManifestExcluded('pyside6/x/corresponding-source'), true)
  assert.equal(isOfflineManifestExcluded('pyside6/x/stubs.zip'), false)
  assert.equal(isOfflineManifestExcluded('assets/corresponding-source.js'), false)
})

test('offline manifest: parseは不正形をnullにし除外を落とす', () => {
  assert.equal(parseOfflineManifest(null), null)
  assert.equal(parseOfflineManifest({ version: 1, files: [] }), null)
  assert.equal(parseOfflineManifest({ version: 'v', files: {} }), null)
  assert.equal(
    parseOfflineManifest({ version: 'v', files: [{ path: 'a', bytes: '1' }] }),
    null
  )
  assert.equal(
    parseOfflineManifest({ version: 'v', files: [{ path: '', bytes: 1 }] }),
    null
  )
  assert.deepEqual(
    parseOfflineManifest({
      version: 'v',
      files: [
        { path: 'index.html', bytes: 1 },
        { path: 'drive-auth.html', bytes: 2 },
        { path: 'recovery.html', bytes: 3 }
      ]
    }),
    {
      version: 'v',
      files: [
        { path: 'index.html', bytes: 1 },
        { path: 'recovery.html', bytes: 3 }
      ]
    }
  )
})

test('offline targets: URL重複は先勝ちで不足情報を補う', () => {
  const targets = dedupeOfflineTargets([
    { url: 'https://example.com/a', category: 'app' },
    {
      url: 'https://example.com/a',
      category: 'other',
      bytes: 10,
      sha256: 'ab',
      label: 'a',
      cacheName: 'c'
    },
    { url: 'https://example.com/b', category: 'app', bytes: 5 }
  ])
  assert.deepEqual(targets, [
    {
      url: 'https://example.com/a',
      category: 'app',
      bytes: 10,
      sha256: 'ab',
      label: 'a',
      cacheName: 'c'
    },
    { url: 'https://example.com/b', category: 'app', bytes: 5 }
  ])
})

test('offline targets: 集計と差分選択', () => {
  const targets = [
    { url: 'u1', category: 'app', bytes: 100 },
    { url: 'u2', category: 'app' },
    { url: 'u3', category: 'clang', bytes: 300 }
  ]
  const cached = new Set(['u1', 'u3'])
  const { categories, totals } = summarizeOfflineTargets(targets, cached)
  assert.deepEqual(
    categories.map((row) => row.category),
    ['app', 'clang']
  )
  assert.deepEqual(categories[0], {
    category: 'app',
    total: 2,
    totalBytes: 100,
    totalUnknown: 1,
    cached: 1,
    cachedBytes: 100,
    cachedUnknown: 0,
    pending: 1,
    pendingBytes: 0,
    pendingUnknown: 1
  })
  assert.equal(totals.total, 3)
  assert.equal(totals.cached, 2)
  assert.equal(totals.pending, 1)
  assert.equal(totals.totalBytes, 400)
  assert.deepEqual(
    selectPendingTargets(targets, cached).map((target) => target.url),
    ['u2']
  )
})

test('offline listing: jsDelivr一覧からprefix配下だけ取り出す', () => {
  const listing = {
    files: [
      { name: '/dist/typeshed-fallback/stdlib/os.pyi', size: 10 },
      { name: '/dist/typeshed-fallback/stdlib/sys.pyi', size: 20 },
      { name: '/dist/pyright.js', size: 30 },
      { name: '/cmaps/Adobe-Japan1-UCS2.bcmap', size: 40 },
      { name: 42, size: 50 },
      null
    ]
  }
  assert.deepEqual(
    parseJsdelivrListing(listing, ['/dist/typeshed-fallback/']),
    [
      { path: 'dist/typeshed-fallback/stdlib/os.pyi', size: 10 },
      { path: 'dist/typeshed-fallback/stdlib/sys.pyi', size: 20 }
    ]
  )
  assert.deepEqual(parseJsdelivrListing(null, ['/cmaps/']), [])
  assert.deepEqual(parseJsdelivrListing({ files: 'x' }, ['/cmaps/']), [])
})

test('offline pyodide lock: 依存閉包を解決し欠落を報告する', () => {
  const lock = {
    packages: {
      'pygame-ce': {
        file_name: 'pygame_ce-2.5.7.whl',
        sha256: 'aa',
        depends: []
      },
      micropip: {
        file_name: 'micropip-0.11.1.whl',
        sha256: 'bb',
        depends: ['packaging']
      },
      packaging: { file_name: 'packaging-1.whl', depends: ['micropip'] }
    }
  }
  const { packages, missing } = resolvePyodideLockPackages(lock, [
    'pygame-ce',
    'micropip',
    'no-such-package'
  ])
  assert.deepEqual(
    packages.map((pkg) => pkg.fileName),
    ['pygame_ce-2.5.7.whl', 'micropip-0.11.1.whl', 'packaging-1.whl']
  )
  assert.equal(packages[0].sha256, 'aa')
  assert.equal(packages[2].sha256, undefined)
  assert.deepEqual(missing, ['no-such-package'])
  assert.deepEqual(resolvePyodideLockPackages(null, ['micropip']).missing, [
    'micropip'
  ])
})

test('offline arduino: manifestから取得パス一覧を作る', () => {
  const paths = arduinoManifestAssetPaths({
    headerFiles: ['/arduino/core/Arduino.h', '/libraries/Servo/src/Servo.h'],
    objectGroups: {
      base: ['/objects/core_main.o'],
      oled: ['/objects/lib_GFX.o']
    },
    libs: ['/libs/libc.a']
  })
  assert.deepEqual(paths.sort(), [
    'assets/fs/arduino/core/Arduino.h',
    'assets/fs/libraries/Servo/src/Servo.h',
    'assets/ldscripts/avr5.xn',
    'assets/libs/libc.a',
    'assets/manifest.json',
    'assets/objects/core_abi.o',
    'assets/objects/core_main.o',
    'assets/objects/lib_GFX.o'
  ])
  // 空manifestでも固定分（manifest・ldscript・core_abi.o）は残る
  assert.equal(arduinoManifestAssetPaths({}).length, 3)
})

test('offline formatBytes: 単位と丸め', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(1024), '1 KB')
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(74_467_624), '71 MB')
  assert.equal(formatBytes(1024 * 1024 * 1024), '1 GB')
  assert.equal(formatBytes(-1), '?')
})
