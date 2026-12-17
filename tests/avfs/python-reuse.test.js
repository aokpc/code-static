import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addedDynamicLibraries,
  extensionModuleNames,
  pythonWorkerReusable
} from '../../src/avfs/display/python-reuse.js'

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

test('python reuse: C拡張import済みは再利用しない（cv2/numpy回帰）', () => {
  // warm再利用時のresetでsys.modulesから外すと、単相初期化の拡張は
  // 再ロードできず2回目のimport cv2が
  // ImportError: cannot load module more than once per process
  // （numpy._core._multiarray_umath）で失敗していた
  assert.equal(pythonWorkerReusable({
    tkinterNative: false,
    moduleNames: ['sys', 'cv2', 'numpy'],
    pyside6Mode: 'disabled',
    extensionModules: ['numpy._core._multiarray_umath']
  }), false)
  // sys.modulesに残らない.so（cv2.soはパッケージへ差し替わる）は
  // dlopen済みライブラリの差分で拾う
  assert.equal(pythonWorkerReusable({
    tkinterNative: false,
    moduleNames: ['sys', 'cv2'],
    pyside6Mode: 'disabled',
    dynamicLibraries: ['/home/user/.local/lib/python3.14/' +
      'site-packages/cv2/cv2.so']
  }), false)
  // 拡張なし（stdlibのみ）は従来どおり再利用できる
  assert.equal(pythonWorkerReusable({
    tkinterNative: false,
    moduleNames: ['sys', 'json', 'hashlib'],
    pyside6Mode: 'disabled',
    extensionModules: [],
    dynamicLibraries: []
  }), true)
})

test('extensionModuleNames: baseline外の.so拡張だけを抽出する', () => {
  const entries = [
    ['sys', 'built-in', 'type'],
    // stdlib C拡張はPyodide本体へ静的リンクされたbuiltin
    ['_decimal', 'built-in', 'type'],
    ['json', '/lib/python3.14/json/__init__.py', 'SourceFileLoader'],
    // cv2パッケージ自体はpure Python（nativeはcv2.so側で検出）
    ['cv2', '/site-packages/cv2/__init__.py', 'SourceFileLoader'],
    ['numpy._core._multiarray_umath',
      '/site-packages/numpy/_core/' +
        '_multiarray_umath.cpython-314-wasm32-emscripten.so',
      'ExtensionFileLoader'],
    // originが.soならloader名が違っても拡張扱い
    ['somelib._core', '/site-packages/somelib/_core.so', 'CustomLoader'],
    ['namespace_pkg', '', 'NamespaceLoader'],
    // baselineに既にある拡張は対象外
    ['preloaded_ext', '/lib/preloaded_ext.so', 'ExtensionFileLoader']
  ]
  assert.deepEqual(
    extensionModuleNames(entries, ['sys', 'preloaded_ext']),
    ['numpy._core._multiarray_umath', 'somelib._core'])
  assert.deepEqual(extensionModuleNames([], []), [])
})

test('addedDynamicLibraries: baseline外のdlopen済み.soを抽出する', () => {
  assert.deepEqual(
    addedDynamicLibraries(
      ['__main__', '/site-packages/cv2/cv2.so'],
      ['__main__']),
    ['/site-packages/cv2/cv2.so'])
  assert.deepEqual(
    addedDynamicLibraries(['__main__'], ['__main__']), [])
})
