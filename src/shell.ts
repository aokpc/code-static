// UI非依存の最小シェル。
// ターミナル（疑似ターミナル / TerminalBackend）からは ShellSession 経由で使う。
// 将来 clang / python / git コマンドをここに足していく。

export interface ShellFileEntry {
  name: string
  directory: boolean
}

export interface ShellFileStat {
  directory: boolean
  size: number
  mtime: number
}

/** シェルが使うファイルシステムの抽象。実体は呼び出し側が注入する。 */
export interface ShellFileSystem {
  list(dir: string): Promise<ShellFileEntry[]>
  read(path: string): Promise<string>
  write(path: string, content: string, append: boolean): Promise<void>
  mkdir(path: string, recursive: boolean): Promise<void>
  remove(path: string, recursive: boolean): Promise<void>
  copy(from: string, to: string): Promise<void>
  move(from: string, to: string): Promise<void>
  stat(path: string): Promise<ShellFileStat | null>
  touch(path: string): Promise<void>
}

export interface ShellResult {
  output: string
  clear?: boolean
}

const HELP = [
  '利用可能なコマンド:',
  '  help                 このヘルプを表示',
  '  echo <text>          テキストを表示（> file / >> file で書き込み）',
  '  ls [-la] [dir]       ファイル一覧',
  '  cat <file>...        ファイル内容を表示',
  '  pwd / cd <dir>       現在のディレクトリ / 移動',
  '  mkdir [-p] <dir>     ディレクトリ作成',
  '  touch <file>         空ファイル作成 / 更新時刻更新',
  '  rm [-r] <path>       削除',
  '  cp [-r] <from> <to>  コピー',
  '  mv <from> <to>       移動・改名',
  '  clear / whoami / date',
  '',
  '/workspace は永続化されます。開いた実フォルダは /mnt/<名前> にマウントされます。',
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

    // リダイレクト（> / >>）を切り離す
    let redirect: { path: string; append: boolean } | null = null
    const redirectIndex = args.findIndex((a) => a === '>' || a === '>>')
    let commandArgs = args
    if (redirectIndex >= 0) {
      const target = args[redirectIndex + 1]
      if (target == null) return { output: 'リダイレクト先を指定してください' }
      redirect = { path: this.resolve(target), append: args[redirectIndex] === '>>' }
      commandArgs = args.slice(0, redirectIndex)
      if (commandArgs.length === 0) {
        // `> file` だけなら空ファイル化 / 作成
        try {
          await this.fs.write(redirect.path, '', redirect.append)
          return { output: '' }
        } catch (e) {
          return { output: errorMessage(e) }
        }
      }
    }

    const result = await this.execCommand(commandArgs)
    if (redirect != null && !result.clear) {
      try {
        await this.fs.write(
          redirect.path,
          result.output === '' ? '' : result.output + '\n',
          redirect.append
        )
        return { output: '' }
      } catch (e) {
        return { output: errorMessage(e) }
      }
    }
    return result
  }

  private async execCommand(args: string[]): Promise<ShellResult> {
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
          const { flags, operands } = splitFlags(rest)
          const dir = this.resolve(operands[0] ?? '.')
          const st = await this.fs.stat(dir)
          if (st == null) return { output: `ls: ${operands[0]}: 存在しません` }
          if (!st.directory) return { output: operands[0] ?? dir }
          let entries = await this.fs.list(dir)
          if (!flags.has('a')) entries = entries.filter((e) => !e.name.startsWith('.'))
          entries.sort((a, b) => a.name.localeCompare(b.name))
          if (flags.has('l')) {
            const lines: string[] = []
            for (const entry of entries) {
              const child = await this.fs.stat(`${dir}/${entry.name}`)
              const kind = entry.directory ? 'd' : '-'
              const size = String(child?.size ?? 0).padStart(8)
              lines.push(`${kind} ${size} ${entry.name}${entry.directory ? '/' : ''}`)
            }
            return { output: lines.join('\n') }
          }
          return {
            output: entries.map((e) => (e.directory ? `${e.name}/` : e.name)).join('  ')
          }
        }
        case 'cat': {
          if (rest.length === 0) return { output: 'cat: ファイルを指定してください' }
          const parts: string[] = []
          for (const file of rest) {
            parts.push((await this.fs.read(this.resolve(file))).replace(/\n$/, ''))
          }
          return { output: parts.join('\n') }
        }
        case 'cd': {
          const dir = this.resolve(rest[0] ?? '/workspace')
          const st = await this.fs.stat(dir)
          if (st == null) return { output: `cd: ${rest[0]}: 存在しません` }
          if (!st.directory) return { output: `cd: ${rest[0]}: ディレクトリではありません` }
          this.cwd = dir
          return { output: '' }
        }
        case 'mkdir': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) return { output: 'mkdir: ディレクトリを指定してください' }
          for (const dir of operands) {
            await this.fs.mkdir(this.resolve(dir), flags.has('p'))
          }
          return { output: '' }
        }
        case 'touch': {
          if (rest.length === 0) return { output: 'touch: ファイルを指定してください' }
          for (const file of rest) await this.fs.touch(this.resolve(file))
          return { output: '' }
        }
        case 'rm': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) return { output: 'rm: パスを指定してください' }
          for (const target of operands) {
            const path = this.resolve(target)
            const st = await this.fs.stat(path)
            if (st == null) {
              if (!flags.has('f')) return { output: `rm: ${target}: 存在しません` }
              continue
            }
            if (st.directory && !flags.has('r')) {
              return { output: `rm: ${target}: ディレクトリです（-r が必要）` }
            }
            await this.fs.remove(path, flags.has('r'))
          }
          return { output: '' }
        }
        case 'cp':
        case 'mv': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length < 2) return { output: `${cmd}: コピー元とコピー先を指定してください` }
          const from = this.resolve(operands[0])
          let to = this.resolve(operands[1])
          const fromStat = await this.fs.stat(from)
          if (fromStat == null) return { output: `${cmd}: ${operands[0]}: 存在しません` }
          if (cmd === 'cp' && fromStat.directory && !flags.has('r')) {
            return { output: `cp: ${operands[0]}: ディレクトリです（-r が必要）` }
          }
          const toStat = await this.fs.stat(to)
          if (toStat?.directory) {
            to = `${to}/${from.split('/').pop()}`
          }
          if (cmd === 'cp') await this.fs.copy(from, to)
          else await this.fs.move(from, to)
          return { output: '' }
        }
        default:
          return { output: `${cmd}: コマンドが見つかりません（help を参照）` }
      }
    } catch (e) {
      return { output: `${cmd}: ${errorMessage(e)}` }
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

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function splitFlags(args: string[]): { flags: Set<string>; operands: string[] } {
  const flags = new Set<string>()
  const operands: string[] = []
  for (const arg of args) {
    if (arg.startsWith('-') && arg.length > 1 && operands.length === 0) {
      for (const c of arg.slice(1)) flags.add(c)
    } else {
      operands.push(arg)
    }
  }
  return { flags, operands }
}

/**
 * クォート対応の簡易引数分割。
 * リダイレクト記号（> / >>）はクォート外では独立トークンにする。パイプは未対応。
 */
function parseArgs(line: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: string | null = null
  let started = false
  const flush = () => {
    if (started || current !== '') args.push(current)
    current = ''
    started = false
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote != null) {
      if (c === quote) quote = null
      else current += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (c === '>') {
      flush()
      if (line[i + 1] === '>') {
        args.push('>>')
        i++
      } else {
        args.push('>')
      }
    } else if (/\s/.test(c)) {
      flush()
    } else {
      current += c
      started = true
    }
  }
  flush()
  return args
}
