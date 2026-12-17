import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pythonWorkerReusable } from
  '../../src/avfs/display/python-reuse.js'

test('python reuse: GUI不使用（tkinter未import）は再利用できる', () => {
  // 表示有効時は資産配置済みでも、importしていなければ戻せる。
  // 一律破棄するとSafari等で冷起動が頻発する回帰の防止
  assert.equal(pythonWorkerReusable({
    tkinterNative: true,
    moduleNames: ['sys', 'os', 'json'],
    pyside6Mode: 'disabled'
  }), true)
})

test('python reuse: tkinter import済みは再利用しない', () => {
  for (const moduleNames of [
    ['tkinter'],
    ['tkinter.ttk'],
    ['_tkinter'],
    ['sys', 'tkinter', 'os']
  ]) {
    assert.equal(pythonWorkerReusable({
      tkinterNative: true,
      moduleNames,
      pyside6Mode: 'disabled'
    }), false)
  }
})

test('python reuse: 表示なし・PySide6 nativeの判定', () => {
  assert.equal(pythonWorkerReusable({
    tkinterNative: false,
    moduleNames: ['sys'],
    pyside6Mode: 'disabled'
  }), true)
  // ローダーがimport確認済みのため一律再利用不可
  assert.equal(pythonWorkerReusable({
    tkinterNative: false,
    moduleNames: ['sys'],
    pyside6Mode: 'native'
  }), false)
})
