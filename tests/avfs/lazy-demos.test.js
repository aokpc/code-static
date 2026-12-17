import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEMO_EXECUTABLES,
  demosFetchNeeded,
  isSafeDemoEntry
} from '../../src/demos/lazy-demos-core.js'

test('lazy-demos: zip エントリの安全性', () => {
  assert.equal(isSafeDemoEntry('python/tkinter_demo.py'), true)
  assert.equal(isSafeDemoEntry('README.md'), true)
  assert.equal(isSafeDemoEntry('../evil'), false)
  assert.equal(isSafeDemoEntry('a/../../evil'), false)
  assert.equal(isSafeDemoEntry('/abs/path'), false)
  assert.equal(isSafeDemoEntry('a\\b'), false)
  assert.equal(isSafeDemoEntry(''), false)
})

test('lazy-demos: 取得要否（キャッシュ判定）', () => {
  const base = { version: '1.0.0', sha256: 'abc', force: false }
  assert.equal(demosFetchNeeded({ ...base, marker: null }), true)
  assert.equal(
    demosFetchNeeded({
      ...base,
      marker: { version: '1.0.0', sha256: 'abc' }
    }),
    false
  )
  assert.equal(
    demosFetchNeeded({
      ...base,
      marker: { version: '0.9.0', sha256: 'abc' }
    }),
    true
  )
  assert.equal(
    demosFetchNeeded({
      ...base,
      marker: { version: '1.0.0', sha256: 'xyz' }
    }),
    true
  )
  assert.equal(
    demosFetchNeeded({
      ...base,
      force: true,
      marker: { version: '1.0.0', sha256: 'abc' }
    }),
    true
  )
})

test('lazy-demos: 事前コンパイル ELF 一覧', () => {
  assert.ok(DEMO_EXECUTABLES.includes('elf/wayland-demo-app'))
  for (const rel of DEMO_EXECUTABLES) assert.equal(isSafeDemoEntry(rel), true)
})
