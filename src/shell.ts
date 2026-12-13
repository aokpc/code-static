// UI非依存の最小シェル。
// ターミナル（疑似ターミナル / TerminalBackend）からは ShellSession 経由で使う。
// clang / python / wasm実行などの外部コマンドは ExternalCommandHandler として注入する。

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

/** 実行中プロセスへの入力・割り込み口。ターミナルがCtrl+C/Dや入力行を届ける。 */
export interface RunningProcess {
  writeStdin(data: string): void
  interrupt(): void
  closeStdin(): void
}

/** シェル実行時の入出力。ターミナル側が実装する。 */
export interface ShellIO {
  write(text: string): void
  writeErr(text: string): void
  clear(): void
  /** 実行中プロセスを登録する（終了時にnull）。 */
  attachProcess(proc: RunningProcess | null): void
  /** 組み込みコマンド用にターミナルから1行読む。EOF(Ctrl+D)でnull、Ctrl+Cでreject。 */
  readLine(): Promise<string | null>
}

export interface ExternalContext {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** terminal=対話入力（attachProcessで受ける）、bytes=パイプ/リダイレクトの確定入力 */
  stdin: { kind: 'terminal' } | { kind: 'bytes'; data: Uint8Array }
  /** 標準出力がターミナル直結で色付けしてよいか（パイプ/リダイレクト時はfalse） */
  color: boolean
  write(text: string): void
  writeErr(text: string): void
  attachProcess(proc: RunningProcess | null): void
}

/** 色付けモード。auto=ttyのみ、always=ttyならNO_COLORも無視、never=無効。 */
export type ShellColorMode = 'auto' | 'always' | 'never'

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  boldRed: '\x1b[1;31m',
  boldGreen: '\x1b[1;32m',
  boldBlue: '\x1b[1;34m',
  boldMagenta: '\x1b[1;35m',
  boldCyan: '\x1b[1;36m'
} as const

function paint(enabled: boolean, code: string, text: string): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text
}

/** lsのファイル名色（LS_COLORS相当の常識的配色）。 */
function lsColorCode(entry: ShellFileEntry): string | null {
  if (entry.directory) return ANSI.boldBlue
  const name = entry.name.toLowerCase()
  if (/\.(tar|tgz|gz|bz2|xz|zip|7z|rar|zst)$/.test(name)) return ANSI.boldRed
  if (/\.(png|jpe?g|gif|webp|svg|ico|bmp)$/.test(name)) return ANSI.boldMagenta
  if (/\.(mp3|wav|ogg|flac|mp4|webm|mov)$/.test(name)) return ANSI.cyan
  if (/\.(wasm|sh|bash|out|exe|com|bat)$/.test(name) || name === 'a.out') {
    return ANSI.boldGreen
  }
  if (/\.(md|txt|log)$/.test(name)) return null
  return null
}

const BUILTIN_COMMANDS = new Set([
  'help', 'echo', 'printf', 'pwd', 'whoami', 'date', 'true', 'false',
  'clear', 'env', 'export', 'ls', 'cat', 'grep', 'wc', 'head', 'tail',
  'cd', 'mkdir', 'touch', 'rm', 'cp', 'mv'
])

/** 入力行のシンタックスハイライト（ターミナル表示用。元の行は変えない）。 */
export function highlightShellLine(line: string, knownExternal: (name: string) => boolean): string {
  let out = ''
  let i = 0
  let commandPosition = true
  while (i < line.length) {
    const c = line[i]
    if (c === ' ' || c === '\t') {
      out += c
      i++
      continue
    }
    // 演算子
    const op = ['&&', '||', '>>', '2>>', '2>', '|', '>', '<', ';'].find((o) =>
      line.startsWith(o, i)
    )
    if (op != null) {
      out += paint(true, ANSI.boldCyan, op)
      i += op.length
      commandPosition = op !== '>' && op !== '>>' && op !== '<' && op !== '2>' && op !== '2>>'
      continue
    }
    // クォート文字列
    if (c === '"' || c === "'") {
      const end = line.indexOf(c, i + 1)
      const stop = end === -1 ? line.length : end + 1
      out += paint(true, ANSI.yellow, line.slice(i, stop))
      i = stop
      commandPosition = false
      continue
    }
    // 単語
    let j = i
    while (j < line.length && !/[\s|><;&]/.test(line[j])) j++
    if (j === i) {
      // 単独の & 等、演算子として未完成の文字はそのまま出す
      out += paint(true, ANSI.boldCyan, c)
      i++
      continue
    }
    const word = line.slice(i, j)
    if (commandPosition) {
      const known = BUILTIN_COMMANDS.has(word) || knownExternal(word) || word.includes('/')
      out += paint(true, known ? ANSI.boldGreen : ANSI.boldRed, word)
    } else if (word.startsWith('-') && word.length > 1) {
      out += paint(true, ANSI.cyan, word)
    } else if (word.includes('$')) {
      out += word.replace(
        /(\$[A-Za-z_][A-Za-z0-9_]*|\$\?)/g,
        (m) => paint(true, ANSI.magenta, m)
      )
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      const eq = word.indexOf('=')
      out += paint(true, ANSI.magenta, word.slice(0, eq + 1)) + word.slice(eq + 1)
    } else {
      out += word
    }
    i = j
    commandPosition = false
  }
  return out
}

/** 外部コマンドのハンドラ。担当外ならnull、担当したら終了コードを返す。 */
export type ExternalCommandHandler = (ctx: ExternalContext) => Promise<number | null>

/**
 * 外部コマンド登録（拡張間API）。
 * clang / python / git 等の内蔵拡張が、シェル拡張のexportsとして
 * これを呼んでコマンドを提供する。無効化時はdisposeで外れる。
 */
export interface ExternalCommandSpec {
  /** 完全一致するコマンド名（'clang'、'python' 等） */
  names?: string[]
  /** 名前で判定できない場合のマッチャ（wasm実行の「/を含む」等） */
  match?: (command: string) => boolean
  /** 大きいほど優先。既定0。wasmフォールバックは負の値にする */
  priority?: number
  /** helpに表示する行 */
  helpLines?: string[]
  handler: ExternalCommandHandler
}

const externalCommands = new Set<ExternalCommandSpec>()

export function registerExternalCommand(spec: ExternalCommandSpec): {
  dispose(): void
} {
  externalCommands.add(spec)
  return { dispose: () => externalCommands.delete(spec) }
}

/** 登録済み外部コマンドへディスパッチする。担当が無ければnull。 */
export async function dispatchExternalCommand(
  ctx: ExternalContext
): Promise<number | null> {
  const specs = [...externalCommands].sort(
    (a, b) => (b.priority ?? 0) - (a.priority ?? 0)
  )
  for (const spec of specs) {
    const matched =
      spec.names?.includes(ctx.command) === true ||
      spec.match?.(ctx.command) === true
    if (!matched) continue
    try {
      const code = await spec.handler(ctx)
      if (code != null) return code
    } catch (e) {
      ctx.writeErr(
        `${ctx.command}: ${e instanceof Error ? e.message : String(e)}\n`
      )
      return 1
    }
  }
  return null
}

function externalHelpLines(): string[] {
  return [...externalCommands]
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .flatMap((spec) => spec.helpLines ?? [])
}

function helpText(color: boolean): string {
  return [
    paint(color, ANSI.boldCyan, '利用可能なコマンド:'),
    '  help                 このヘルプを表示',
    '  echo [-n] <text>     テキストを表示',
    '  ls [-la] [dir]       ファイル一覧',
    '  cat <file>...        ファイル内容を表示（引数なしで標準入力）',
    '  pwd / cd <dir>       現在のディレクトリ / 移動',
    '  mkdir [-p] <dir>     ディレクトリ作成',
    '  touch <file>         空ファイル作成 / 更新時刻更新',
    '  rm [-rf] <path>      削除',
    '  cp [-r] <from> <to>  コピー',
    '  mv <from> <to>       移動・改名',
    '  grep <pat> [file]    行検索 / wc / head [-n N] / tail [-n N]',
    // clang / python / git 等は各内蔵拡張が登録した行がここに入る
    ...externalHelpLines(),
    '  env / export K=V     環境変数',
    '  clear / whoami / date / true / false',
    '',
    'パイプ | 、リダイレクト > >> < 2> 、&& || ; 、$? が使えます。',
    '/workspace は永続化されます。開いた実フォルダは /mnt/<名前> にマウントされます。',
    'clang / python は初回のみCDNからダウンロードされます。'
  ].join('\n')
}

interface Token {
  text: string
  /** 演算子トークンならその文字列（| > >> < && || ;） */
  op?: string
  /** シングルクォートを含む場合は $ 展開しない */
  expand: boolean
}

interface Stage {
  args: string[]
  stdinFile: string | null
  stdoutFile: { path: string; append: boolean } | null
  stderrFile: { path: string; append: boolean } | null
}

export class Shell {
  cwd = '/workspace'
  lastExit = 0
  env: Record<string, string> = { HOME: '/workspace', PWD: '/workspace', USER: 'user' }
  /** 設定 browser-ide.shell.color の反映先（ターミナル側が更新する） */
  colorMode: ShellColorMode = 'auto'

  constructor(
    private fs: ShellFileSystem,
    private external?: ExternalCommandHandler
  ) {}

  /** tty直結のとき色付けしてよいか（NO_COLOR / TERM=dumb / 設定を尊重）。 */
  colorEnabled(): boolean {
    if (this.colorMode === 'never') return false
    if (this.colorMode === 'always') return true
    return this.env.NO_COLOR == null && this.env.TERM !== 'dumb'
  }

  prompt(): string {
    const plain = `user@browser-ide:${this.cwd}$ `
    if (!this.colorEnabled()) return plain
    return (
      paint(true, ANSI.boldGreen, 'user@browser-ide') +
      ':' +
      paint(true, ANSI.boldBlue, this.cwd) +
      '$ '
    )
  }

  /** 色コードなしのプロンプト（表示幅計算用）。 */
  promptPlain(): string {
    return `user@browser-ide:${this.cwd}$ `
  }

  /** 入力行ハイライト用: 外部コマンドとして登録済みか。 */
  isExternalCommand(name: string): boolean {
    return [...externalCommands].some(
      (spec) => spec.names?.includes(name) === true || spec.match?.(name) === true
    )
  }

  async exec(line: string, io: ShellIO): Promise<void> {
    const tokens = parseTokens(line)
    if (tokens.length === 0) return
    // ; && || で区切ったシーケンス
    const sequence: { op: string | null; tokens: Token[] }[] = []
    let current: Token[] = []
    let pendingOp: string | null = null
    for (const token of tokens) {
      if (token.op === ';' || token.op === '&&' || token.op === '||') {
        sequence.push({ op: pendingOp, tokens: current })
        current = []
        pendingOp = token.op
      } else {
        current.push(token)
      }
    }
    sequence.push({ op: pendingOp, tokens: current })

    for (const part of sequence) {
      if (part.tokens.length === 0) continue
      if (part.op === '&&' && this.lastExit !== 0) continue
      if (part.op === '||' && this.lastExit === 0) continue
      this.lastExit = await this.execPipeline(part.tokens, io)
    }
  }

  private async execPipeline(tokens: Token[], io: ShellIO): Promise<number> {
    // | でステージ分割
    const stageTokens: Token[][] = [[]]
    for (const token of tokens) {
      if (token.op === '|') stageTokens.push([])
      else stageTokens[stageTokens.length - 1].push(token)
    }

    let stdinBytes: Uint8Array | null = null
    let code = 0
    for (let i = 0; i < stageTokens.length; i++) {
      const stage = this.parseStage(stageTokens[i])
      if (stage == null) {
        io.writeErr(
          paint(this.colorEnabled(), ANSI.red, '構文エラー: リダイレクト先を指定してください') +
            '\n'
        )
        return 2
      }
      const isLast = i === stageTokens.length - 1
      // 入力リダイレクト
      if (stage.stdinFile != null) {
        try {
          stdinBytes = new TextEncoder().encode(
            await this.fs.read(this.resolve(stage.stdinFile))
          )
        } catch (e) {
          io.writeErr(`${stage.stdinFile}: ${errorMessage(e)}\n`)
          return 1
        }
      }
      // 出力先: パイプ途中 or リダイレクトならキャプチャ、それ以外はターミナルへ
      const capture = !isLast || stage.stdoutFile != null
      let captured = ''
      let capturedErr = ''
      const write = capture
        ? (text: string) => {
            captured += text
          }
        : (text: string) => io.write(text)
      const writeErr =
        stage.stderrFile != null
          ? (text: string) => {
              capturedErr += text
            }
          : (text: string) => io.writeErr(text)
      if (stage.args.length === 0) {
        // `> file` だけなら空ファイル化 / 作成
        code = 0
      } else {
        code = await this.execCommand(
          stage.args,
          stdinBytes,
          write,
          writeErr,
          io,
          // パイプ/リダイレクト先へは色コードを混入させない（tty判定相当）
          !capture && this.colorEnabled(),
          stage.stderrFile == null && this.colorEnabled()
        )
      }
      for (const [file, content] of [
        [stage.stdoutFile, captured],
        [stage.stderrFile, capturedErr]
      ] as const) {
        if (file == null) continue
        try {
          await this.fs.write(this.resolve(file.path), content, file.append)
        } catch (e) {
          io.writeErr(`${file.path}: ${errorMessage(e)}\n`)
          return 1
        }
      }
      stdinBytes = new TextEncoder().encode(captured)
    }
    return code
  }

  private parseStage(tokens: Token[]): Stage | null {
    const args: string[] = []
    let stdinFile: string | null = null
    let stdoutFile: Stage['stdoutFile'] = null
    let stderrFile: Stage['stderrFile'] = null
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (
        token.op === '>' ||
        token.op === '>>' ||
        token.op === '<' ||
        token.op === '2>' ||
        token.op === '2>>'
      ) {
        const target = tokens[i + 1]
        if (target == null || target.op != null) return null
        const path = this.expand(target)
        if (token.op === '<') stdinFile = path
        else if (token.op === '2>' || token.op === '2>>') {
          stderrFile = { path, append: token.op === '2>>' }
        } else stdoutFile = { path, append: token.op === '>>' }
        i++
      } else {
        args.push(this.expand(token))
      }
    }
    return { args, stdinFile, stdoutFile, stderrFile }
  }

  private expand(token: Token): string {
    if (!token.expand) return token.text
    return token.text.replace(/\$(\?|[A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) =>
      name === '?' ? String(this.lastExit) : (this.env[name] ?? '')
    )
  }

  private async execCommand(
    args: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    errColor: boolean
  ): Promise<number> {
    const [cmd, ...rest] = args
    const line = (text: string) => write(text + '\n')
    // 組み込みコマンドのエラーは赤。外部コマンドへは素のwriteErrを渡す
    // （clang診断等の自前色付けや書式を壊さないため）
    const writeErr = (text: string) =>
      writeErrRaw(errColor ? paint(true, ANSI.red, text.replace(/\n$/, '')) + (text.endsWith('\n') ? '\n' : '') : text)
    try {
      switch (cmd) {
        case 'help':
          line(helpText(color))
          return 0
        case 'echo': {
          const noNewline = rest[0] === '-n'
          const text = (noNewline ? rest.slice(1) : rest).join(' ')
          write(noNewline ? text : text + '\n')
          return 0
        }
        case 'printf': {
          if (rest.length === 0) {
            writeErr('printf: 書式を指定してください\n')
            return 1
          }
          write(formatPrintf(rest[0], rest.slice(1)))
          return 0
        }
        case 'pwd':
          line(this.cwd)
          return 0
        case 'whoami':
          line('user')
          return 0
        case 'date':
          line(new Date().toString())
          return 0
        case 'true':
          return 0
        case 'false':
          return 1
        case 'clear':
          io.clear()
          return 0
        case 'env':
          for (const [k, v] of Object.entries(this.env)) line(`${paint(color, ANSI.cyan, k)}=${v}`)
          return 0
        case 'export': {
          for (const arg of rest) {
            const eq = arg.indexOf('=')
            if (eq > 0) this.env[arg.slice(0, eq)] = arg.slice(eq + 1)
          }
          return 0
        }
        case 'ls': {
          const { flags, operands } = splitFlags(rest)
          const dir = this.resolve(operands[0] ?? '.')
          const st = await this.fs.stat(dir)
          if (st == null) {
            writeErr(`ls: ${operands[0]}: 存在しません\n`)
            return 1
          }
          if (!st.directory) {
            const name = operands[0] ?? dir
            const code = lsColorCode({ name: name.split('/').pop() ?? name, directory: false })
            line(code != null ? paint(color, code, name) : name)
            return 0
          }
          let entries = await this.fs.list(dir)
          if (!flags.has('a')) entries = entries.filter((e) => !e.name.startsWith('.'))
          entries.sort((a, b) => a.name.localeCompare(b.name))
          const displayName = (entry: ShellFileEntry): string => {
            const text = entry.directory ? `${entry.name}/` : entry.name
            const code = lsColorCode(entry)
            return code != null ? paint(color, code, text) : text
          }
          if (flags.has('l')) {
            for (const entry of entries) {
              const child = await this.fs.stat(`${dir}/${entry.name}`)
              const kind = entry.directory ? 'd' : '-'
              const size = String(child?.size ?? 0).padStart(8)
              line(`${kind} ${size} ${displayName(entry)}`)
            }
          } else if (entries.length > 0) {
            line(entries.map(displayName).join('  '))
          }
          return 0
        }
        case 'cat': {
          if (rest.length === 0) {
            const text = await this.readStdinText(stdinBytes, io)
            if (text !== '') write(text.endsWith('\n') ? text : text + '\n')
            return 0
          }
          let code = 0
          for (const file of rest) {
            try {
              const content = await this.fs.read(this.resolve(file))
              write(content === '' || content.endsWith('\n') ? content : content + '\n')
            } catch (e) {
              writeErr(`cat: ${file}: ${errorMessage(e)}\n`)
              code = 1
            }
          }
          return code
        }
        case 'grep': {
          const { operands } = splitFlags(rest)
          if (operands.length === 0) {
            writeErr('grep: パターンを指定してください\n')
            return 2
          }
          const pattern = operands[0]
          let text: string
          if (operands[1] != null) {
            try {
              text = await this.fs.read(this.resolve(operands[1]))
            } catch (e) {
              writeErr(`grep: ${operands[1]}: ${errorMessage(e)}\n`)
              return 2
            }
          } else {
            text = await this.readStdinText(stdinBytes, io)
          }
          let matched = false
          for (const l of text.split('\n')) {
            if (l.includes(pattern)) {
              line(
                color
                  ? l.split(pattern).join(paint(true, ANSI.boldRed, pattern))
                  : l
              )
              matched = true
            }
          }
          return matched ? 0 : 1
        }
        case 'wc': {
          const { operands } = splitFlags(rest)
          const text =
            operands[0] != null
              ? await this.fs.read(this.resolve(operands[0]))
              : await this.readStdinText(stdinBytes, io)
          const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
          const words = text.split(/\s+/).filter(Boolean).length
          const bytes = new TextEncoder().encode(text).length
          line(`${lines} ${words} ${bytes}${operands[0] != null ? ' ' + operands[0] : ''}`)
          return 0
        }
        case 'head':
        case 'tail': {
          let n = 10
          const operands: string[] = []
          for (let i = 0; i < rest.length; i++) {
            if (rest[i] === '-n' && rest[i + 1] != null) n = Number(rest[++i]) || 10
            else operands.push(rest[i])
          }
          const text =
            operands[0] != null
              ? await this.fs.read(this.resolve(operands[0]))
              : await this.readStdinText(stdinBytes, io)
          const lines = text.replace(/\n$/, '').split('\n')
          const picked = cmd === 'head' ? lines.slice(0, n) : lines.slice(-n)
          if (text !== '') line(picked.join('\n'))
          return 0
        }
        case 'cd': {
          const dir = this.resolve(rest[0] ?? '/workspace')
          const st = await this.fs.stat(dir)
          if (st == null) {
            writeErr(`cd: ${rest[0]}: 存在しません\n`)
            return 1
          }
          if (!st.directory) {
            writeErr(`cd: ${rest[0]}: ディレクトリではありません\n`)
            return 1
          }
          this.cwd = dir
          this.env.PWD = dir
          return 0
        }
        case 'mkdir': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) {
            writeErr('mkdir: ディレクトリを指定してください\n')
            return 1
          }
          for (const dir of operands) await this.fs.mkdir(this.resolve(dir), flags.has('p'))
          return 0
        }
        case 'touch': {
          if (rest.length === 0) {
            writeErr('touch: ファイルを指定してください\n')
            return 1
          }
          for (const file of rest) await this.fs.touch(this.resolve(file))
          return 0
        }
        case 'rm': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) {
            writeErr('rm: パスを指定してください\n')
            return 1
          }
          let code = 0
          for (const target of operands) {
            const path = this.resolve(target)
            const st = await this.fs.stat(path)
            if (st == null) {
              if (!flags.has('f')) {
                writeErr(`rm: ${target}: 存在しません\n`)
                code = 1
              }
              continue
            }
            if (st.directory && !flags.has('r')) {
              writeErr(`rm: ${target}: ディレクトリです（-r が必要）\n`)
              code = 1
              continue
            }
            await this.fs.remove(path, flags.has('r'))
          }
          return code
        }
        case 'cp':
        case 'mv': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length < 2) {
            writeErr(`${cmd}: コピー元とコピー先を指定してください\n`)
            return 1
          }
          const from = this.resolve(operands[0])
          let to = this.resolve(operands[1])
          const fromStat = await this.fs.stat(from)
          if (fromStat == null) {
            writeErr(`${cmd}: ${operands[0]}: 存在しません\n`)
            return 1
          }
          if (cmd === 'cp' && fromStat.directory && !flags.has('r')) {
            writeErr(`cp: ${operands[0]}: ディレクトリです（-r が必要）\n`)
            return 1
          }
          const toStat = await this.fs.stat(to)
          if (toStat?.directory) to = `${to}/${from.split('/').pop()}`
          if (cmd === 'cp') await this.fs.copy(from, to)
          else await this.fs.move(from, to)
          return 0
        }
        default: {
          if (this.external != null) {
            const code = await this.external({
              command: cmd,
              args: rest,
              cwd: this.cwd,
              env: { ...this.env },
              stdin:
                stdinBytes != null ? { kind: 'bytes', data: stdinBytes } : { kind: 'terminal' },
              color,
              write,
              writeErr: writeErrRaw,
              attachProcess: (proc) => io.attachProcess(proc)
            })
            if (code != null) return code
          }
          writeErr(`${cmd}: コマンドが見つかりません（help を参照）\n`)
          return 127
        }
      }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return 130
      writeErr(`${cmd}: ${errorMessage(e)}\n`)
      return 1
    }
  }

  private async readStdinText(
    stdinBytes: Uint8Array | null,
    io: ShellIO
  ): Promise<string> {
    if (stdinBytes != null) return new TextDecoder().decode(stdinBytes)
    const lines: string[] = []
    for (;;) {
      const l = await io.readLine()
      if (l == null) break
      lines.push(l)
    }
    return lines.length === 0 ? '' : lines.join('\n') + '\n'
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

/** printfの最小実装（%s / %d / %% と書式中の \n \t \\ に対応、引数が余れば繰り返す）。 */
function formatPrintf(format: string, args: string[]): string {
  const unescape = (s: string) =>
    s.replace(/\\(n|t|r|\\)/g, (_m, c: string) =>
      c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : '\\'
    )
  let out = ''
  let argIndex = 0
  do {
    out += unescape(format).replace(/%([sd%])/g, (_m, spec: string) => {
      if (spec === '%') return '%'
      const arg = args[argIndex++] ?? ''
      return spec === 'd' ? String(Number.parseInt(arg, 10) || 0) : arg
    })
  } while (argIndex < args.length)
  return out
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
 * クォート対応の簡易トークナイザ。
 * 演算子（| > >> < && || ;）はクォート外では独立トークンにする。
 * バックスラッシュは次の1文字をエスケープする（ダブルクォート内も同様の簡易仕様）。
 */
function parseTokens(line: string): Token[] {
  const tokens: Token[] = []
  let current = ''
  let quote: string | null = null
  let started = false
  let expand = true
  const flush = () => {
    if (started || current !== '') tokens.push({ text: current, expand })
    current = ''
    started = false
    expand = true
  }
  const pushOp = (op: string) => {
    flush()
    tokens.push({ text: op, op, expand: false })
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote != null) {
      if (c === quote) quote = null
      else if (
        c === '\\' &&
        quote === '"' &&
        i + 1 < line.length &&
        '$`"\\'.includes(line[i + 1])
      ) {
        // ダブルクォート内のバックスラッシュは $ ` " \ の前でのみエスケープ（bash互換）
        current += line[++i]
      } else current += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
      if (c === "'") expand = false
    } else if (c === '\\' && i + 1 < line.length) {
      current += line[++i]
      started = true
    } else if (c === '>' || c === '<' || c === ';') {
      // 1> / 2> / 2>> はfdリダイレクト（直前の1文字が数字だけのとき）
      const fd = c === '>' && (current === '1' || current === '2') ? current : null
      if (fd != null) {
        current = ''
        started = false
      }
      if (c === '>' && line[i + 1] === '>') {
        pushOp(fd === '2' ? '2>>' : '>>')
        i++
      } else {
        pushOp(fd === '2' ? '2>' : c)
      }
    } else if (c === '|') {
      if (line[i + 1] === '|') {
        pushOp('||')
        i++
      } else {
        pushOp('|')
      }
    } else if (c === '&' && line[i + 1] === '&') {
      pushOp('&&')
      i++
    } else if (/\s/.test(c)) {
      flush()
    } else {
      current += c
      started = true
    }
  }
  flush()
  return tokens
}
