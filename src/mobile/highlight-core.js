// スマホ版エディタ用シンタックスハイライトの純粋ロジック。
// TextMate等のエンジンは使わず、言語ごとの簡易トークナイザで
// コメント・文字列・キーワード・数値・関数名程度を色分けする。
// FSやUIには触らない（単体テスト対象）。
//
// 方式は textarea 背面に色付け済み pre を重ねる定番方式で、
// ここではその pre の中身（エスケープ済みHTML）を生成する。
// 生成HTMLのテキスト内容は入力と完全一致する（末尾改行・タブ・
// 日本語・絵文字もそのまま。位置合わせはCSS側で両要素の
// フォント・行高・パディング・tab-sizeを揃えて担保する）。

/** これを超えるファイルは色付けせずプレーン表示（入力時の再描画負荷対策） */
export const HIGHLIGHT_MAX_CHARS = 256 * 1024

const EXT_LANGUAGES = {
  c: 'cpp', h: 'cpp', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', 'c++': 'cpp',
  hpp: 'cpp', hh: 'cpp', hxx: 'cpp', ino: 'cpp',
  py: 'python', pyi: 'python', pyw: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'javascript', tsx: 'javascript', mts: 'javascript', cts: 'javascript',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  json: 'json', jsonc: 'json',
  html: 'html', htm: 'html',
  css: 'css', scss: 'css', less: 'css'
}
const NAME_LANGUAGES = {
  '.bashrc': 'shell', '.bash_profile': 'shell', '.zshrc': 'shell',
  '.profile': 'shell'
}

/**
 * ファイルパスからハイライト言語を判定する。対象外は null（プレーン）。
 * @param {string} path
 * @returns {string | null}
 */
export function languageForPath(path) {
  const name = (path.split('/').pop() ?? '').toLowerCase()
  if (NAME_LANGUAGES[name] != null) return NAME_LANGUAGES[name]
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  return EXT_LANGUAGES[name.slice(dot + 1)] ?? null
}

const set = (words) => new Set(words.split(' '))

// kw: 宣言・修飾系、ctrl: 制御フロー、type: 組み込み型・関数、
// const: リテラル定数。色は mobile.css の .hl-* に対応する。
const LANGS = {
  cpp: {
    lineComment: '//', blockComment: true, hashComment: false,
    strings: '"\'', template: false,
    kw: set('alignas alignof asm auto class concept const consteval constexpr constinit decltype delete enum explicit export extern final friend inline mutable namespace new noexcept operator override private protected public register requires sizeof static static_assert struct template this typedef typeid typename union using virtual volatile and or not'),
    ctrl: set('break case catch continue co_await co_return co_yield default do else for goto if return switch throw try while'),
    type: set('void bool char wchar_t char8_t char16_t char32_t short int long float double signed unsigned size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t intptr_t uintptr_t FILE'),
    const: set('true false nullptr NULL HIGH LOW INPUT OUTPUT INPUT_PULLUP')
  },
  python: {
    lineComment: null, blockComment: false, hashComment: true,
    strings: '"\'', template: false,
    kw: set('and as assert async await class def del from global import in is lambda nonlocal not or pass with yield match case self cls'),
    ctrl: set('break continue elif else except finally for if raise return try while'),
    type: set('print len range str int float bool list dict set frozenset tuple bytes bytearray type object super isinstance issubclass enumerate zip map filter min max sum abs open repr id input sorted reversed any all chr ord hex bin oct round hasattr getattr setattr callable iter next'),
    const: set('True False None Ellipsis NotImplemented')
  },
  javascript: {
    lineComment: '//', blockComment: true, hashComment: false,
    strings: '"\'`', template: true,
    kw: set('async await class const delete export extends from function import in instanceof let new of static super this typeof var void with yield abstract declare enum implements interface namespace private protected public readonly keyof infer asserts'),
    ctrl: set('break case catch continue debugger default do else finally for if return switch throw try while'),
    type: set('console Math JSON Object Array String Number Boolean Promise Symbol BigInt Error Map Set WeakMap WeakSet Date RegExp Intl parseInt parseFloat isNaN isFinite encodeURIComponent decodeURIComponent require module exports process Buffer window document fetch setTimeout setInterval clearTimeout clearInterval queueMicrotask'),
    const: set('true false null undefined NaN Infinity globalThis')
  },
  shell: {
    lineComment: null, blockComment: false, hashComment: true,
    strings: '"\'', template: false,
    kw: set('function in time coproc local readonly declare typeset export'),
    ctrl: set('if then else elif fi for while until do done case esac select'),
    type: set('echo printf cd pwd set unset shift source alias unalias bg fg jobs kill wait trap eval exec exit return break continue test read mapfile pushd popd dirs history let getopts umask ulimit type hash command builtin enable ls cp mv rm mkdir rmdir cat grep sed awk find chmod chown tar curl wget git python3 python node clang clang++ gcc g++ make sudo apt apt-get dpkg pip pip3 npm java javac ssh scp rsync head tail sort uniq wc xargs diff touch ln stat du df ps env which date sleep basename dirname realpath tee tr cut'),
    const: set('true false')
  },
  json: {
    lineComment: '//', blockComment: true, hashComment: false,
    strings: '"', template: false,
    kw: set(''), ctrl: set(''), type: set(''),
    const: set('true false null')
  }
}

const escapeHtml = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const IDENT_RE = /[\p{L}_$][\p{L}\p{N}_$]*/uy
const IDENT_NO_DOLLAR_RE = /[\p{L}_][\p{L}\p{N}_]*/uy
const NUMBER_RE =
  /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*)?\.\d[\d_]*(?:[eE][+-]?\d+)?|\d(?:[\d_]|'(?=\d))*(?:\.(?!\.))?(?:[eE][+-]?\d+)?)(?:ull|ULL|ll|LL|[uUlLfFnjJi])?/y
const SHELL_IDENT_RE = /[\p{L}_][\p{L}\p{N}_]*(?:-[\p{L}\p{N}_]+)*/uy

/**
 * コードを色付け済みHTMLへ変換する。language が null / 未知、
 * または上限超過の場合はエスケープのみ（プレーン）。
 * @param {string} code
 * @param {string | null} language
 * @returns {string}
 */
export function highlightToHtml(code, language) {
  if (language == null || code.length > HIGHLIGHT_MAX_CHARS) {
    return escapeHtml(code)
  }
  if (language === 'html') return highlightHtml(code)
  if (language === 'css') return highlightCss(code)
  const lang = LANGS[language]
  if (lang == null) return escapeHtml(code)
  return highlightGeneric(code, language, lang)
}

function highlightGeneric(code, language, lang) {
  const out = []
  const push = (text, cls) => {
    if (text === '') return
    out.push(cls == null ? escapeHtml(text) : `<span class="hl-${cls}">${escapeHtml(text)}</span>`)
  }
  const n = code.length
  let i = 0
  // 直前の有意トークン（JSの正規表現判定・プロパティ判定用）。
  // 識別子ならその語、記号ならその文字、文字列/数値なら '#lit'
  let prev = ''
  let prevWord = ''
  let atLineStart = true // 行頭（空白のみ経過）: プリプロセッサ・デコレータ判定
  let commandPos = true // シェル: コマンド位置か
  const identRe = language === 'shell' ? SHELL_IDENT_RE
    : language === 'javascript' ? IDENT_RE : IDENT_NO_DOLLAR_RE

  const nextNonSpace = (from) => {
    let j = from
    while (j < n && (code[j] === ' ' || code[j] === '\t')) j++
    return j < n ? code[j] : ''
  }

  // 引用符文字列を読む。end は閉じ引用符の次（未終端は行末/EOF）
  const readString = (start, quote, raw, multiline) => {
    let j = start + quote.length
    while (j < n) {
      if (!raw && code[j] === '\\') { j += 2; continue }
      if (code.startsWith(quote, j)) return j + quote.length
      if (code[j] === '\n' && !multiline) return j
      j++
    }
    return n
  }

  while (i < n) {
    const c = code[i]
    const rest2 = code.slice(i, i + 2)

    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      let j = i + 1
      while (j < n && ' \t\r\n'.includes(code[j])) j++
      const text = code.slice(i, j)
      push(text)
      if (text.includes('\n')) {
        atLineStart = true
        commandPos = true
        prev = '\n'
        prevWord = ''
      }
      i = j
      continue
    }

    // コメント
    if (lang.lineComment != null && code.startsWith(lang.lineComment, i)) {
      let j = code.indexOf('\n', i)
      if (j < 0) j = n
      push(code.slice(i, j), 'com')
      i = j
      continue
    }
    if (lang.blockComment && rest2 === '/*') {
      const close = code.indexOf('*/', i + 2)
      const j = close < 0 ? n : close + 2
      push(code.slice(i, j), 'com')
      if (code.slice(i, j).includes('\n')) atLineStart = true
      i = j
      continue
    }
    // # コメント（Python/シェル）。シェルは語の途中ではコメントにならない
    if (lang.hashComment && c === '#' &&
        (language === 'python' || i === 0 || ' \t;|&()'.includes(code[i - 1]))) {
      let j = code.indexOf('\n', i)
      if (j < 0) j = n
      push(code.slice(i, j), 'com')
      i = j
      continue
    }
    // C/C++ プリプロセッサ（行頭の #directive）
    if (language === 'cpp' && c === '#' && atLineStart) {
      let j = i + 1
      while (j < n && (code[j] === ' ' || code[j] === '\t')) j++
      IDENT_NO_DOLLAR_RE.lastIndex = j
      const m = IDENT_NO_DOLLAR_RE.exec(code)
      const end = m != null ? j + m[0].length : j
      push(code.slice(i, end), 'pre')
      i = end
      // #include <...> の山括弧は文字列扱い
      if (m != null && (m[0] === 'include' || m[0] === 'import')) {
        let k = i
        while (k < n && (code[k] === ' ' || code[k] === '\t')) k++
        if (code[k] === '<') {
          const close = code.indexOf('>', k)
          const lineEnd = code.indexOf('\n', k)
          if (close >= 0 && (lineEnd < 0 || close < lineEnd)) {
            push(code.slice(i, k))
            push(code.slice(k, close + 1), 'str')
            i = close + 1
          }
        }
      }
      prev = '#'
      prevWord = ''
      atLineStart = false
      continue
    }
    // Python デコレータ
    if (language === 'python' && c === '@' && atLineStart) {
      let j = i + 1
      IDENT_NO_DOLLAR_RE.lastIndex = j
      let m = IDENT_NO_DOLLAR_RE.exec(code)
      if (m != null) {
        j += m[0].length
        while (code[j] === '.') {
          IDENT_NO_DOLLAR_RE.lastIndex = j + 1
          m = IDENT_NO_DOLLAR_RE.exec(code)
          if (m == null) break
          j = j + 1 + m[0].length
        }
        push(code.slice(i, j), 'pre')
        i = j
        prev = '#lit'
        prevWord = ''
        atLineStart = false
        continue
      }
    }
    // シェルの変数展開 $var / ${...} / $(...) / $@ 等
    if (language === 'shell' && c === '$') {
      let j = i + 1
      if (code[j] === '{' || code[j] === '(') {
        const open = code[j]
        const closeCh = open === '{' ? '}' : ')'
        let depth = 0
        while (j < n) {
          if (code[j] === open) depth++
          else if (code[j] === closeCh && --depth === 0) { j++; break }
          else if (code[j] === '\n' && open === '{') break
          j++
        }
      } else if (j < n && /[A-Za-z_][A-Za-z0-9_]*/.test(code[j])) {
        while (j < n && /[A-Za-z0-9_]/.test(code[j])) j++
      } else if (j < n && '@*#?$!-_0123456789'.includes(code[j])) {
        j++
      }
      if (j > i + 1) {
        push(code.slice(i, j), 'prop')
        i = j
        prev = '#lit'
        prevWord = ''
        atLineStart = false
        commandPos = false
        continue
      }
    }
    // JS: shebang行とプライベートフィールド #name
    if (language === 'javascript' && c === '#') {
      if (i === 0 && code[1] === '!') {
        let j = code.indexOf('\n', i)
        if (j < 0) j = n
        push(code.slice(i, j), 'com')
        i = j
        continue
      }
      IDENT_RE.lastIndex = i + 1
      const pm = IDENT_RE.exec(code)
      if (pm != null) {
        push(code.slice(i, i + 1 + pm[0].length), 'prop')
        i += 1 + pm[0].length
        prev = '#lit'
        prevWord = ''
        atLineStart = false
        continue
      }
    }
    // 文字列（プレフィックス付き含む）
    const stringEnd = tryReadString(code, i, language, lang, readString)
    if (stringEnd > i) {
      const isKey = language === 'json' && nextNonSpace(stringEnd) === ':'
      push(code.slice(i, stringEnd), isKey ? 'prop' : 'str')
      i = stringEnd
      prev = '#lit'
      prevWord = ''
      atLineStart = false
      commandPos = false
      continue
    }
    // JS 正規表現リテラル（除算との区別は直前トークンで判定）
    if (language === 'javascript' && c === '/' &&
        rest2 !== '//' && rest2 !== '/*' && rest2 !== '/=' &&
        (prev === '' || prev === '\n' ||
         '(,=:[!&|?{};+-*%<>^~'.includes(prev) ||
         ['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'instanceof', 'yield', 'await'].includes(prevWord))) {
      const end = readRegex(code, i)
      if (end > i) {
        push(code.slice(i, end), 'str')
        i = end
        prev = '#lit'
        prevWord = ''
        atLineStart = false
        continue
      }
    }
    // 数値
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(code[i + 1] ?? ''))) {
      NUMBER_RE.lastIndex = i
      const m = NUMBER_RE.exec(code)
      if (m != null && m[0] !== '') {
        push(m[0], 'num')
        i += m[0].length
        prev = '#lit'
        prevWord = ''
        atLineStart = false
        commandPos = false
        continue
      }
    }
    // 識別子
    identRe.lastIndex = i
    const m = identRe.exec(code)
    if (m != null) {
      const word = m[0]
      const end = i + word.length
      const next = nextNonSpace(end)
      let cls = null
      if (prev === '.' || prev === '->' || prev === '::') {
        cls = next === '(' ? 'fn' : 'prop'
      } else if (lang.ctrl.has(word)) cls = 'ctrl'
      else if (lang.kw.has(word)) cls = 'kw'
      else if (lang.const.has(word)) cls = 'const'
      else if (prevWord === 'def' || prevWord === 'function') cls = 'fn'
      else if (['class', 'struct', 'enum', 'interface', 'namespace', 'union'].includes(prevWord)) cls = 'type'
      else if (language === 'shell' && commandPos && lang.type.has(word)) cls = 'fn'
      else if (lang.type.has(word)) cls = 'type'
      else if (next === '(') cls = 'fn'
      else if (language === 'javascript' && next === ':' &&
               (prev === '{' || prev === ',')) cls = 'prop'
      else if (language === 'shell' && commandPos && next === '=') cls = 'prop'
      else if (/^\p{Lu}/u.test(word) && language !== 'shell') cls = 'type'
      push(word, cls)
      i = end
      prev = word
      prevWord = word
      atLineStart = false
      if (language === 'shell' && !lang.ctrl.has(word) && !lang.kw.has(word)) {
        commandPos = false
      }
      continue
    }
    // 記号（-> :: => ... はまとめて直前トークンにする）
    let sym = c
    if (['->', '::', '=>', '...'].includes(code.slice(i, i + 3))) sym = code.slice(i, i + 3)
    else if (['->', '::', '=>'].includes(rest2)) sym = rest2
    push(sym)
    i += sym.length
    prev = sym
    prevWord = ''
    atLineStart = false
    if (language === 'shell') {
      commandPos = ';|&(\n'.includes(sym) || sym === '&&' || sym === '||'
      if (rest2 === '&&' || rest2 === '||') commandPos = true
    }
  }
  return out.join('')
}

// 文字列リテラルなら終端位置、そうでなければ i を返す
function tryReadString(code, i, language, lang, readString) {
  const c = code[i]
  const n = code.length
  if (language === 'python') {
    // プレフィックス r/b/f/u の組み合わせ + 引用符（三連含む）
    const m = /^[rbfuRBFU]{0,2}('''|"""|'|")/.exec(code.slice(i, i + 5))
    if (m == null) return i
    const quote = m[1]
    const raw = /[rR]/.test(m[0].slice(0, m[0].length - quote.length))
    return readString(i + m[0].length - quote.length, quote, raw,
      quote.length === 3)
  }
  if (language === 'cpp') {
    // 生文字列 R"delim(...)delim"（プレフィックス付き含む）
    const raw = /^(?:u8|u|U|L)?R"([^ \t()\\]{0,16})\(/.exec(code.slice(i, i + 24))
    if (raw != null) {
      const closer = `)${raw[1]}"`
      const close = code.indexOf(closer, i + raw[0].length)
      return close < 0 ? n : close + closer.length
    }
    const m = /^(?:u8|u|U|L)?("|')/.exec(code.slice(i, i + 4))
    if (m == null) return i
    return readString(i + m[0].length - 1, m[1], false, false)
  }
  if (language === 'shell' && c === '$' && (code[i + 1] === "'" || code[i + 1] === '"')) {
    return readString(i + 1, code[i + 1], code[i + 1] === "'", false)
  }
  if (!lang.strings.includes(c)) return i
  // シェルの単一引用符内はエスケープ無効。JSテンプレートは複数行可
  // （${} 内は文字列として一括表示。制限として明記）
  const raw = language === 'shell' && c === "'"
  const multiline = lang.template && c === '`'
  return readString(i, c, raw, multiline)
}

function readRegex(code, i) {
  const n = code.length
  let j = i + 1
  let inClass = false
  while (j < n) {
    const c = code[j]
    if (c === '\\') { j += 2; continue }
    if (c === '\n') return i
    if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) {
      j++
      while (j < n && /[a-z]/i.test(code[j])) j++
      return j
    }
    j++
  }
  return i
}

function highlightHtml(code) {
  const out = []
  const push = (text, cls) => {
    if (text === '') return
    out.push(cls == null ? escapeHtml(text) : `<span class="hl-${cls}">${escapeHtml(text)}</span>`)
  }
  const n = code.length
  let i = 0
  while (i < n) {
    if (code.startsWith('<!--', i)) {
      const close = code.indexOf('-->', i + 4)
      const j = close < 0 ? n : close + 3
      push(code.slice(i, j), 'com')
      i = j
      continue
    }
    if (code[i] === '<' && /[A-Za-z/!]/.test(code[i + 1] ?? '')) {
      // <!DOCTYPE ...> 等の宣言
      if (code[i + 1] === '!') {
        const close = code.indexOf('>', i)
        const j = close < 0 ? n : close + 1
        push(code.slice(i, j), 'pre')
        i = j
        continue
      }
      let j = i + 1
      const closing = code[j] === '/'
      if (closing) j++
      const nameStart = j
      while (j < n && /[A-Za-z0-9-]/.test(code[j])) j++
      const tag = code.slice(nameStart, j).toLowerCase()
      push(code.slice(i, nameStart))
      push(code.slice(nameStart, j), 'tag')
      // 属性
      let selfClosing = false
      while (j < n && code[j] !== '>') {
        if (' \t\r\n'.includes(code[j])) {
          let k = j + 1
          while (k < n && ' \t\r\n'.includes(code[k])) k++
          push(code.slice(j, k))
          j = k
          continue
        }
        if (code[j] === '/' && code[j + 1] === '>') { selfClosing = true; break }
        const attrStart = j
        while (j < n && !' \t\r\n=/>"\''.includes(code[j])) j++
        if (j === attrStart) { push(code[j]); j++; continue }
        push(code.slice(attrStart, j), 'attr')
        // = 値
        let k = j
        while (k < n && (code[k] === ' ' || code[k] === '\t')) k++
        if (code[k] === '=') {
          push(code.slice(j, k + 1))
          j = k + 1
          while (j < n && (code[j] === ' ' || code[j] === '\t')) { push(code[j]); j++ }
          const q = code[j]
          if (q === '"' || q === "'") {
            const close = code.indexOf(q, j + 1)
            const end = close < 0 ? n : close + 1
            push(code.slice(j, end), 'str')
            j = end
          } else {
            const vStart = j
            while (j < n && !' \t\r\n>'.includes(code[j])) j++
            push(code.slice(vStart, j), 'str')
          }
        }
      }
      if (j < n && code[j] === '/') { push('/'); j++ }
      if (j < n && code[j] === '>') { push('>'); j++ }
      i = j
      // <script>/<style> の中身は JS/CSS として色付け
      if (!closing && !selfClosing && (tag === 'script' || tag === 'style')) {
        const closeIdx = code.toLowerCase().indexOf(`</${tag}`, i)
        const end = closeIdx < 0 ? n : closeIdx
        out.push(highlightToHtml(code.slice(i, end),
          tag === 'script' ? 'javascript' : 'css'))
        i = end
      }
      continue
    }
    // テキスト（次の < まで）
    let j = code.indexOf('<', i + 1)
    if (j < 0) j = n
    if (j === i) j = i + 1
    push(code.slice(i, j))
    i = j
  }
  return out.join('')
}

function highlightCss(code) {
  const out = []
  const push = (text, cls) => {
    if (text === '') return
    out.push(cls == null ? escapeHtml(text) : `<span class="hl-${cls}">${escapeHtml(text)}</span>`)
  }
  const n = code.length
  let i = 0
  let depth = 0
  let prev = ''
  while (i < n) {
    const c = code[i]
    if (code.startsWith('/*', i)) {
      const close = code.indexOf('*/', i + 2)
      const j = close < 0 ? n : close + 2
      push(code.slice(i, j), 'com')
      i = j
      continue
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < n && code[j] !== c && code[j] !== '\n') {
        if (code[j] === '\\') j++
        j++
      }
      if (j < n && code[j] === c) j++
      push(code.slice(i, j), 'str')
      i = j
      prev = '#lit'
      continue
    }
    if (c === '@') {
      const m = /^@[\w-]+/.exec(code.slice(i))
      if (m != null) {
        push(m[0], 'ctrl')
        i += m[0].length
        prev = '@'
        continue
      }
    }
    // 色コード #fff / #rrggbb（IDセレクタと区別: 16進のみで長さ3/4/6/8）
    if (c === '#') {
      const m = /^#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![\w-])/.exec(code.slice(i))
      if (m != null && depth > 0) {
        push(m[0], 'num')
        i += m[0].length
        prev = '#lit'
        continue
      }
      const id = /^#[\w-]+/.exec(code.slice(i))
      if (id != null) {
        push(id[0], 'type')
        i += id[0].length
        prev = '#id'
        continue
      }
    }
    if (c === '.' && /[A-Za-z_-]/.test(code[i + 1] ?? '') && depth === 0) {
      const m = /^\.[\w-]+/.exec(code.slice(i))
      push(m[0], 'type')
      i += m[0].length
      prev = '#id'
      continue
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(code[i + 1] ?? '')) ||
        (c === '-' && /[0-9.]/.test(code[i + 1] ?? '') && ':,( '.includes(prev))) {
      const m = /^-?(?:\d+\.?\d*|\.\d+)(?:[a-zA-Z]+|%)?/.exec(code.slice(i))
      if (m != null) {
        push(m[0], 'num')
        i += m[0].length
        prev = '#lit'
        continue
      }
    }
    // カスタムプロパティ --name / 識別子（ハイフン含む）
    const m = /^(--[\w-]+|-?[A-Za-z_][\w-]*)/.exec(code.slice(i))
    if (m != null) {
      const word = m[0]
      const end = i + word.length
      let k = end
      while (k < n && (code[k] === ' ' || code[k] === '\t')) k++
      let cls = null
      if (word.startsWith('--')) cls = 'prop'
      else if (code[k] === '(') cls = 'fn'
      else if ((depth > 0 || prev === '(') && code[k] === ':') cls = 'prop'
      else if (prev === ':' && depth === 0) cls = 'ctrl' // :hover 等の疑似クラス
      else if (word === 'important') cls = 'ctrl'
      push(word, cls)
      i = end
      prev = word
      continue
    }
    if (c === '{') depth++
    if (c === '}') depth = Math.max(0, depth - 1)
    push(c)
    prev = c
    i++
  }
  return out.join('')
}
