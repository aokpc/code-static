// スマホ版エディタのC/C++ドライコンパイル診断（純粋関数、単体テスト対象）。
// ファイル変更時に compile_command を実行し、clang/gcc 形式の
// 診断出力（path:line:col: severity: message）を診断リストへ変換する。

const C_EXTS = new Set(['c', 'h'])
const CPP_EXTS = new Set(['cpp', 'cc', 'cxx', 'c++', 'hpp', 'hh', 'hxx'])

/** ドライコンパイル対象か（.inoはArduino環境前提のため対象外）。 */
export function isCPath(path) {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return C_EXTS.has(ext) || CPP_EXTS.has(ext)
}

export function isCppPath(path) {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  return CPP_EXTS.has(ext)
}

/** 設定未指定時の既定コマンド（単純clang、構文チェックのみ）。 */
export function defaultCompileCommand(path) {
  return `${isCppPath(path) ? 'clang++' : 'clang'} -fsyntax-only {file}`
}

const shellQuote = (value) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * compile_command テンプレートへプレースホルダを埋める。
 * {file}: チェック対象の一時ファイル（未保存内容、実ファイルと同ディレクトリ）
 * {dir}: 実ファイルのディレクトリ
 * {file} が無ければ末尾へ一時ファイルを追加する。
 */
export function buildCompileCommand(template, file, dir) {
  let command = template
    .replaceAll('{file}', shellQuote(file))
    .replaceAll('{dir}', shellQuote(dir))
  if (!template.includes('{file}')) command += ` ${shellQuote(file)}`
  return command
}

/** 一時ファイル名。拡張子を残して言語判定を効かせる。 */
export function dryTempPath(path) {
  const slash = path.lastIndexOf('/')
  const dir = slash >= 0 ? path.slice(0, slash) : ''
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  return `${dir}/.${base}.code-static-dry${ext}`
}

const SEVERITY = { error: 1, 'fatal error': 1, warning: 2, note: 3 }

/**
 * clang/gcc形式の診断出力を解析する。対象ファイル（一時ファイル名
 * または実ファイル名）に対する error/warning だけを残し、
 * ヘッダ等の他ファイル分と note は落とす（行番号がエディタと
 * 対応しないため）。ANSIエスケープは除去する。
 */
export function parseCompileDiagnostics(output, tempPath, realPath) {
  const names = new Set([
    tempPath.split('/').pop(),
    realPath.split('/').pop(),
    tempPath,
    realPath
  ])
  const diagnostics = []
  const seen = new Set()
  const clean = output
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '')
  for (const line of clean.split('\n')) {
    const match =
      /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.*)$/.exec(line)
    if (match == null) continue
    const [, file, lineNo, colNo, severity, message] = match
    if (severity === 'note') continue
    const base = file.split('/').pop()
    if (!names.has(file) && !names.has(base)) continue
    const diagnostic = {
      line: Math.max(0, Number(lineNo) - 1),
      character: Math.max(0, Number(colNo) - 1),
      endLine: Math.max(0, Number(lineNo) - 1),
      endCharacter: Math.max(0, Number(colNo) - 1),
      severity: SEVERITY[severity],
      message: message.trim(),
      source: 'compile'
    }
    const key = `${diagnostic.line}:${diagnostic.character}:${diagnostic.severity}:${diagnostic.message}`
    if (seen.has(key)) continue
    seen.add(key)
    diagnostics.push(diagnostic)
    if (diagnostics.length >= 100) break
  }
  return diagnostics
}
