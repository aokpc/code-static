// スマホ版エディタのシンタックスハイライト
// （src/mobile/highlight-core.js）の単体テスト。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  HIGHLIGHT_MAX_CHARS,
  highlightToHtml,
  languageForPath
} from '../../src/mobile/highlight-core.js'

const span = (cls, text) => `<span class="hl-${cls}">${text}</span>`
// 生成HTMLからタグを剥がして実体参照を戻すと入力と一致するはず
const unhighlight = (html) =>
  html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')

test('拡張子・ファイル名から言語判定', () => {
  assert.equal(languageForPath('/home/user/workspace/main.cpp'), 'cpp')
  assert.equal(languageForPath('/a/b.H'), 'cpp')
  assert.equal(languageForPath('/a/sketch.ino'), 'cpp')
  assert.equal(languageForPath('/a/main.py'), 'python')
  assert.equal(languageForPath('/a/app.tsx'), 'javascript')
  assert.equal(languageForPath('/a/run.sh'), 'shell')
  assert.equal(languageForPath('/home/user/.bashrc'), 'shell')
  assert.equal(languageForPath('/a/data.json'), 'json')
  assert.equal(languageForPath('/a/index.html'), 'html')
  assert.equal(languageForPath('/a/style.css'), 'css')
  assert.equal(languageForPath('/a/readme.md'), null)
  assert.equal(languageForPath('/a/Makefile'), null)
  assert.equal(languageForPath('/a/.gitignore'), null)
})

test('C/C++: プリプロセッサ・型・文字列・コメント・数値', () => {
  const html = highlightToHtml(
    '#include <stdio.h>\nint main(void) {\n  printf("hi %d\\n", 42); // 挨拶\n  return 0;\n}',
    'cpp'
  )
  assert.ok(html.includes(span('pre', '#include')))
  assert.ok(html.includes(span('str', '&lt;stdio.h&gt;')))
  assert.ok(html.includes(span('type', 'int')))
  assert.ok(html.includes(span('fn', 'main')))
  assert.ok(html.includes(span('fn', 'printf')))
  assert.ok(html.includes(span('str', '"hi %d\\n"')))
  assert.ok(html.includes(span('num', '42')))
  assert.ok(html.includes(span('com', '// 挨拶')))
  assert.ok(html.includes(span('ctrl', 'return')))
  // 文字リテラルと桁区切り・生文字列
  assert.ok(highlightToHtml("char c = 'x';", 'cpp')
    .includes(span('str', "'x'")))
  assert.ok(highlightToHtml("auto v = 1'000'000;", 'cpp')
    .includes(span('num', "1'000'000")))
  assert.ok(highlightToHtml('auto s = R"(a"b)";', 'cpp')
    .includes(span('str', 'R"(a"b)"')))
  // ブロックコメント内のキーワードは色付けしない
  assert.ok(highlightToHtml('/* int */ int x;', 'cpp')
    .includes(span('com', '/* int */')))
})

test('Python: def・デコレータ・f文字列・三連引用符', () => {
  const html = highlightToHtml(
    '@decorator\ndef greet(name):\n    return f"hi {name}"  # 挨拶\n',
    'python'
  )
  assert.ok(html.includes(span('pre', '@decorator')))
  assert.ok(html.includes(span('kw', 'def')))
  assert.ok(html.includes(span('fn', 'greet')))
  assert.ok(html.includes(span('ctrl', 'return')))
  assert.ok(html.includes(span('str', 'f"hi {name}"')))
  assert.ok(html.includes(span('com', '# 挨拶')))
  const doc = highlightToHtml('s = """a\nb"""\nx = 1', 'python')
  assert.ok(doc.includes(span('str', '"""a\nb"""')))
  assert.ok(doc.includes(span('num', '1')))
  // 属性名がソフトキーワードでもプロパティ扱い
  assert.ok(highlightToHtml('m = re.match(p)', 'python')
    .includes(span('fn', 'match')))
})

test('JS/TS: 正規表現と除算の区別、テンプレート、プロパティ', () => {
  const html = highlightToHtml(
    'const re = /ab+c/gi;\nlet q = x / y / z;\nobj.method(1);',
    'javascript'
  )
  assert.ok(html.includes(span('kw', 'const')))
  assert.ok(html.includes(span('str', '/ab+c/gi')))
  assert.ok(!html.includes(span('str', '/ y /')))
  assert.ok(html.includes(span('fn', 'method')))
  assert.ok(highlightToHtml('const s = `a${x}b`;', 'javascript')
    .includes(span('str', '`a${x}b`')))
  assert.ok(highlightToHtml('const o = { key: 1, other: true };', 'javascript')
    .includes(span('prop', 'key')))
  assert.ok(highlightToHtml('interface Foo { bar: string }', 'javascript')
    .includes(span('type', 'Foo')))
  // 数値メソッド呼び出しを数値に巻き込まない
  assert.ok(highlightToHtml('let s = (1).toString();', 'javascript')
    .includes(span('fn', 'toString')))
})

test('シェル: コマンド・変数・コメント位置', () => {
  const html = highlightToHtml(
    'echo "hi $USER" # 挨拶\nif [ -f x ]; then ls -la; fi\nFOO=bar\necho a#b',
    'shell'
  )
  assert.ok(html.includes(span('fn', 'echo')))
  assert.ok(html.includes(span('str', '"hi $USER"')))
  assert.ok(html.includes(span('com', '# 挨拶')))
  assert.ok(html.includes(span('ctrl', 'if')))
  assert.ok(html.includes(span('fn', 'ls')))
  assert.ok(html.includes(span('prop', 'FOO')))
  // 語の途中の # はコメントではない
  assert.ok(!html.includes(span('com', '#b')))
  assert.ok(highlightToHtml('echo ${HOME}/x $(pwd)', 'shell')
    .includes(span('prop', '${HOME}')))
})

test('JSON: キーと文字列の区別', () => {
  const html = highlightToHtml('{"key": [1, true, null, "s"]}', 'json')
  assert.ok(html.includes(span('prop', '"key"')))
  assert.ok(html.includes(span('str', '"s"')))
  assert.ok(html.includes(span('const', 'true')))
  assert.ok(html.includes(span('num', '1')))
})

test('HTML: タグ・属性・script/style内包', () => {
  const html = highlightToHtml(
    '<div class="a">hi<!-- c --><script>const x = 1;</script>' +
      '<style>.a { color: red; }</style></div>',
    'html'
  )
  assert.ok(html.includes(span('tag', 'div')))
  assert.ok(html.includes(span('attr', 'class')))
  assert.ok(html.includes(span('str', '"a"')))
  assert.ok(html.includes(span('com', '&lt;!-- c --&gt;')))
  assert.ok(html.includes(span('kw', 'const')))
  assert.ok(html.includes(span('prop', 'color')))
})

test('CSS: セレクタ・プロパティ・色・数値', () => {
  const html = highlightToHtml(
    '.a:hover { color: #fff; margin: 0px; width: calc(100% - 8px); }',
    'css'
  )
  assert.ok(html.includes(span('type', '.a')))
  assert.ok(html.includes(span('ctrl', 'hover')))
  assert.ok(html.includes(span('prop', 'color')))
  assert.ok(html.includes(span('num', '#fff')))
  assert.ok(html.includes(span('num', '0px')))
  assert.ok(html.includes(span('fn', 'calc')))
  // 値の識別子は疑似クラス扱いしない
  assert.ok(!highlightToHtml('a{color:red}', 'css')
    .includes(span('ctrl', 'red')))
})

test('XSS: 入力のタグはエスケープされ、テキストは完全一致', () => {
  const samples = [
    ['<script>alert(1)</script>', 'python'],
    ['const s = "</span><img src=x onerror=alert(1)>";', 'javascript'],
    ['<div title="\\"><svg onload=alert(1)>">x</div>', 'html'],
    ['a { content: "</style><script>alert(1)</script>"; }', 'css'],
    ['{"k": "<b>&amp;</b>"}', 'json'],
    ['echo "<b>" && ls', 'shell'],
    ['// <b>\nint x = a < b && c > d;', 'cpp'],
    ['日本語の識別子 = "絵文字😀"\t# コメント\n', 'python'],
    ['末尾改行なし', 'javascript'],
    ['末尾改行あり\n', 'javascript'],
    ['', 'cpp'],
    ['\n\n\n', 'shell']
  ]
  for (const [code, lang] of samples) {
    const html = highlightToHtml(code, lang)
    assert.equal(unhighlight(html), code, `${lang}: ${JSON.stringify(code)}`)
    // span 以外のタグが生成されていない
    const tags = html.match(/<[^>]+>/g) ?? []
    for (const tag of tags) {
      assert.match(tag, /^<\/?span( class="hl-[a-z]+")?>$/)
    }
  }
})

test('プレーン: 未知言語・null・上限超過はエスケープのみ', () => {
  assert.equal(highlightToHtml('<b>x</b>', null), '&lt;b&gt;x&lt;/b&gt;')
  assert.equal(highlightToHtml('<b>x</b>', 'unknown'), '&lt;b&gt;x&lt;/b&gt;')
  const big = 'int x;\n'.repeat(HIGHLIGHT_MAX_CHARS)
  assert.ok(big.length > HIGHLIGHT_MAX_CHARS)
  assert.equal(highlightToHtml(big, 'cpp'), big)
})

test('未終端の文字列・コメントでも落ちない', () => {
  for (const [code, lang] of [
    ['const s = "abc', 'javascript'],
    ['/* abc', 'cpp'],
    ["s = '''abc", 'python'],
    ['<div class="a', 'html'],
    ['a { color: "red', 'css'],
    ['echo ${HOME', 'shell'],
    ['const re = /abc', 'javascript']
  ]) {
    assert.equal(unhighlight(highlightToHtml(code, lang)), code)
  }
})
