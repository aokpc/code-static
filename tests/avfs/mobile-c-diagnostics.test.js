// スマホ版C/C++ドライコンパイル診断
// （src/mobile/c-diagnostics-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildCompileCommand,
  defaultCompileCommand,
  dryTempPath,
  isCPath,
  parseCompileDiagnostics
} from '../../src/mobile/c-diagnostics-core.js'

test('対象拡張子の判定', () => {
  assert.equal(isCPath('/w/main.c'), true)
  assert.equal(isCPath('/w/main.h'), true)
  assert.equal(isCPath('/w/main.cpp'), true)
  assert.equal(isCPath('/w/main.hpp'), true)
  assert.equal(isCPath('/w/sketch.ino'), false)
  assert.equal(isCPath('/w/main.py'), false)
})

test('既定コマンドは単純clangの構文チェックのみ', () => {
  assert.equal(defaultCompileCommand('/w/main.c'), 'clang -fsyntax-only {file}')
  assert.equal(
    defaultCompileCommand('/w/main.cpp'),
    'clang++ -fsyntax-only {file}'
  )
})

test('プレースホルダ展開と引用', () => {
  assert.equal(
    buildCompileCommand('clang -fsyntax-only {file}', '/w/.main.dry.c', '/w'),
    "clang -fsyntax-only '/w/.main.dry.c'"
  )
  assert.equal(
    buildCompileCommand('make -C {dir} check {file}', '/w/a.c', '/w'),
    "make -C '/w' check '/w/a.c'"
  )
  // {file} が無ければ末尾へ追加
  assert.equal(
    buildCompileCommand('clang -fsyntax-only', '/w/a.c', '/w'),
    "clang -fsyntax-only '/w/a.c'"
  )
  // 空白・引用符を含むパス
  assert.equal(
    buildCompileCommand('clang {file}', "/w/a'b c.c", '/w'),
    "clang '/w/a'\\''b c.c'"
  )
})

test('一時ファイルは同ディレクトリで拡張子を残す', () => {
  assert.equal(
    dryTempPath('/home/user/workspace/main.c'),
    '/home/user/workspace/.main.code-static-dry.c'
  )
  assert.equal(dryTempPath('/w/a.test.cpp'), '/w/.a.test.code-static-dry.cpp')
})

test('clang形式の診断解析', () => {
  const output = [
    "/w/.main.code-static-dry.c:3:5: error: expected ';' after expression",
    '    foo()',
    '        ^',
    '/w/.main.code-static-dry.c:5:10: warning: unused variable \'x\' [-Wunused-variable]',
    '/w/.main.code-static-dry.c:3:5: note: expanded from macro',
    '/usr/include/stdio.h:10:1: error: header side error',
    '1 warning and 1 error generated.'
  ].join('\n')
  const diagnostics = parseCompileDiagnostics(
    output,
    '/w/.main.code-static-dry.c',
    '/w/main.c'
  )
  assert.equal(diagnostics.length, 2)
  assert.deepEqual(diagnostics[0], {
    line: 2,
    character: 4,
    endLine: 2,
    endCharacter: 4,
    severity: 1,
    message: "expected ';' after expression",
    source: 'compile'
  })
  assert.equal(diagnostics[1].severity, 2)
  assert.equal(diagnostics[1].line, 4)
})

test('ANSI除去・重複除去・fatal error', () => {
  const output =
    '\x1b[31m/w/.main.code-static-dry.c:1:10: fatal error: \'foo.h\' file not found\x1b[0m\n' +
    "/w/.main.code-static-dry.c:1:10: fatal error: 'foo.h' file not found\n"
  const diagnostics = parseCompileDiagnostics(
    output,
    '/w/.main.code-static-dry.c',
    '/w/main.c'
  )
  assert.equal(diagnostics.length, 1)
  assert.equal(diagnostics[0].severity, 1)
  assert.equal(diagnostics[0].message, "'foo.h' file not found")
})

test('診断なし出力は空', () => {
  assert.deepEqual(
    parseCompileDiagnostics('', '/w/.main.code-static-dry.c', '/w/main.c'),
    []
  )
})
