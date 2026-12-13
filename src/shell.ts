// UI非依存の最小シェル。
// ターミナル（疑似ターミナル / TerminalBackend）からは ShellSession 経由で使う。
// 将来 clang / python / git コマンドをここに足していく。

export interface ShellFileEntry {
  name: string
  directory: boolean
}

/** シェルが使うファイルシステムの抽象。実体は呼び出し側が注入する。 */
export interface ShellFileSystem {
  list(dir: string): Promise<ShellFileEntry[]>
  read(path: string): Promise<string>
}

export interface ShellResult {
  output: string
  clear?: boolean
}

const HELP = [
  '利用可能なコマンド:',
  '  help          このヘルプを表示',
  '  echo <text>   テキストを表示',
  '  ls [dir]      ファイル一覧',
  '  cat <file>    ファイル内容を表示',
  '  pwd           現在のディレクトリ',
  '  cd <dir>      ディレクトリ移動',
  '  clear         画面クリア',
  '  whoami / date',
  '',
  'clang / python / git は今後のフェーズで追加予定。'
].join('\n')

export class Shell {
  cwd = '/workspace'

  constructor(private fs: ShellFileSystem) {}

  prompt(): string {
    return `user@browser-ide:${this.cwd}$ `
  }

  async exec(line: string): Promise<ShellResult> {
    const args = parseArgs(line)
    if (args.length === 0) return { output: '' }
    const [cmd, ...rest] = args
    try {
      switch (cmd) {
        case 'help':
          return { output: HELP }
        case 'echo':
          return { output: rest.join(' ') }
        case 'pwd':
          return { output: this.cwd }
        case 'whoami':
          return { output: 'user' }
        case 'date':
          return { output: new Date().toString() }
        case 'clear':
          return { output: '', clear: true }
        case 'ls': {
          const dir = this.resolve(rest[0] ?? '.')
          const entries = await this.fs.list(dir)
          const names = entries
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((e) => (e.directory ? `${e.name}/` : e.name))
          return { output: names.join('  ') }
        }
        case 'cat': {
          if (rest.length === 0) return { output: 'cat: ファイルを指定してください' }
          const content = await this.fs.read(this.resolve(rest[0]))
          return { output: content.replace(/\n$/, '') }
        }
        case 'cd': {
          const dir = this.resolve(rest[0] ?? '/workspace')
          await this.fs.list(dir) // 存在確認（失敗したら例外）
          this.cwd = dir
          return { output: '' }
        }
        default:
          return { output: `${cmd}: コマンドが見つかりません（help を参照）` }
      }
    } catch (e) {
      return { output: `${cmd}: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  private resolve(path: string): string {
    const abs = path.startsWith('/') ? path : `${this.cwd}/${path}`
    const parts: string[] = []
    for (const part of abs.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    return '/' + parts.join('/')
  }
}

/** クォート対応の簡易引数分割。パイプ・リダイレクトは未対応。 */
function parseArgs(line: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: string | null = null
  let started = false
  for (const c of line) {
    if (quote != null) {
      if (c === quote) quote = null
      else current += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (/\s/.test(c)) {
      if (started || current !== '') {
        args.push(current)
        current = ''
        started = false
      }
    } else {
      current += c
      started = true
    }
  }
  if (started || current !== '') args.push(current)
  return args
}
