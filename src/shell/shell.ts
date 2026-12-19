// UI非依存の最小シェル。
// ターミナル（疑似ターミナル / TerminalBackend）からは ShellSession 経由で使う。
// clang / python / wasm実行などの外部コマンドは ExternalCommandHandler として注入する。
import { t } from '../i18n'
import { stageStdioTty, type StdioTty } from './stdio-tty.js'

export interface ShellFileEntry {
  name: string
  directory: boolean
  symlink?: boolean
  linkTarget?: string
  /** 権限ビット（0o7777。取得できないFSではundefined） */
  mode?: number
}

export interface ShellFileStat {
  directory: boolean
  size: number
  mtime: number
  symlink?: boolean
  linkTarget?: string
  /** 権限ビット（0o7777。取得できないFSではundefined） */
  mode?: number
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
  symlink(target: string, path: string): Promise<void>
  hardlink(target: string, path: string): Promise<void>
  readlink(path: string): Promise<string>
  /** 権限ビット変更（chmod）。未対応FSでは省略可。 */
  chmod?(path: string, mode: number): Promise<void>
  /** 先頭maxBytesバイトだけ読む（shebang判定用）。未対応ならreadで代用する。 */
  readHead?(path: string, maxBytes: number): Promise<Uint8Array>
}

/** 実行中プロセスへの入力・割り込み口。ターミナルがCtrl+C/Dや入力行を届ける。 */
export interface RunningProcess {
  writeStdin(data: string): void
  interrupt(): void
  closeStdin(): void
  /** ProcessManager の pid（ジョブ表示用、任意） */
  pid?: number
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
  /**
   * TUI（nano/less等）用: 改行変換なしでそのまま書く。
   * 通常のwriteはLF→CRLF変換（ONLCR相当）を行うため、
   * 代替画面等のエスケープシーケンス列にはこちらを使う。
   */
  writeRaw?(text: string): void
  /**
   * TUI用: 入力をrawモード（行編集・エコーなし、キー逐次送出、
   * Ctrl+Cもバイトとしてゲストへ）へ切り替える。falseでcookedへ戻す。
   */
  setRawInput?(raw: boolean): void
  /** ターミナルの現在の寸法（winsize相当）。不明ならnull。 */
  terminalSize?(): { cols: number; rows: number } | null
  /**
   * この io の stdio がターミナル直結か（入れ子シェル用）。
   * 未指定は直結とみなす。外側でリダイレクト済みの場合は
   * false を渡し、内側コマンドの tty 判定へ引き継ぐ。
   */
  stdinIsTerminal?: boolean
  stdoutIsTerminal?: boolean
  stderrIsTerminal?: boolean
}

export interface ExternalContext {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /**
   * terminal=生きた入力パイプ（attachProcessで受ける。委譲実行の
   * pipe stdin もこちら）、bytes=パイプ/リダイレクトの確定入力。
   * tty 性そのものは stdinIsTerminal で別に表す。
   */
  stdin: { kind: 'terminal' } | { kind: 'bytes'; data: Uint8Array }
  /** 標準出力がターミナル直結で色付けしてよいか（パイプ/リダイレクト時はfalse） */
  color: boolean
  write(text: string): void
  writeErr(text: string): void
  attachProcess(proc: RunningProcess | null): void
  /** 実行開始前（キュー待機・収集中）にCtrl+Cを受けたか（ツール直列化用）。 */
  interrupted?(): boolean
  /**
   * stdout/stderr のどちらかがターミナル直結のときだけ渡される
   * TUI用出力（改行変換なし）。どちらが直結かは
   * stdoutIsTerminal / stderrIsTerminal で区別する。
   */
  writeRaw?(text: string): void
  /**
   * stdin がターミナル直結のときだけ渡される raw 入力切替。
   * stdout リダイレクト時も termios raw は成立させるため、
   * stdout の行き先とは独立に渡す。
   */
  setRawInput?(raw: boolean): void
  terminalSize?(): { cols: number; rows: number } | null
  /**
   * stdin がターミナル直結か（isatty(0) / tcgetattr(0) の可否）。
   * 未指定は stdin.kind==='terminal' とみなす従来挙動。
   * 委譲実行（child_process の pipe stdin）は kind='terminal' でも
   * false になる。
   */
  stdinIsTerminal?: boolean
  /** stdout がターミナル直結か（リダイレクト/パイプ時はfalse） */
  stdoutIsTerminal?: boolean
  /** stderr がターミナル直結か（リダイレクト時はfalse） */
  stderrIsTerminal?: boolean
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
  if (entry.symlink) return ANSI.boldCyan
  if (entry.directory) return ANSI.boldBlue
  const name = entry.name.toLowerCase()
  if (/\.(tar|tgz|gz|bz2|xz|zip|7z|rar|zst)$/.test(name)) return ANSI.boldRed
  if (/\.(png|jpe?g|gif|webp|svg|ico|bmp)$/.test(name)) return ANSI.boldMagenta
  if (/\.(mp3|wav|ogg|flac|mp4|webm|mov)$/.test(name)) return ANSI.cyan
  if (entry.mode != null && (entry.mode & 0o111) !== 0) {
    return ANSI.boldGreen
  }
  if (/\.(wasm|sh|bash|out|exe|com|bat)$/.test(name) || name === 'a.out') {
    return ANSI.boldGreen
  }
  if (/\.(md|txt|log)$/.test(name)) return null
  return null
}

const BUILTIN_COMMANDS = new Set([
  'help', 'echo', 'printf', 'pwd', 'whoami', 'date', 'true', 'false',
  'clear', 'env', 'export', 'ls', 'cat', 'grep', 'wc', 'head', 'tail',
  'cd', 'mkdir', 'touch', 'rm', 'cp', 'mv', 'ln', 'tree', 'alias', 'unalias',
  'source', '.', 'bash', 'sh', 'exit', 'which', 'chmod', 'test', '[', 'exec',
  'dirname', 'basename', 'shift', 'break', 'continue',
  'jobs', 'fg', 'bg', 'wait', 'kill'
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
    const op = ['2>&1', '1>&2', '&>>', '&&', '||', '>>', '2>>', '2>', '&>', '|', '>', '<', ';', '&'].find((o) =>
      line.startsWith(o, i)
    )
    if (op != null) {
      out += paint(true, ANSI.boldCyan, op)
      i += op.length
      commandPosition = !['>', '>>', '<', '2>', '2>>', '2>&1', '1>&2', '&>', '&>>'].includes(op)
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
    if (commandPosition && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      // FOO=bar cmd の前置代入はコマンドではない。次単語がコマンド位置のまま
      const eq = word.indexOf('=')
      out += paint(true, ANSI.magenta, word.slice(0, eq + 1)) + word.slice(eq + 1)
      i = j
      continue
    }
    if (commandPosition) {
      const known = BUILTIN_COMMANDS.has(word) || knownExternal(word) || word.includes('/')
      out += paint(true, known ? ANSI.boldGreen : ANSI.boldRed, word)
    } else if (word.startsWith('-') && word.length > 1) {
      out += paint(true, ANSI.cyan, word)
    } else if (word.includes('$')) {
      out += word.replace(
        /(\$[A-Za-z_][A-Za-z0-9_]*|\$[?#@*$0-9])/g,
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
  /**
   * 名前で判定できない場合のディスパッチ用マッチャ（wasm実行の「/を含む」等）。
   * rootfs PATH解決のような「他に担当が無ければ拾う」フォールバックも
   * ここで表すため、matchが真でも既知コマンドとは限らない
   * （入力行ハイライトの既知判定には使わない）。
   */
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

/**
 * パイプライン全段を同時実行するハンドラ（第2段階）。
 * ProcessManager.pipeline へ接続する側（tools.ts）が登録する。
 * canHandle は展開前のコマンド名だけで可否を判定し（false なら
 * 従来の逐次キャプチャ実行へ）、run が null を返した場合も
 * 逐次実行へフォールバックする（展開済みステージを再利用する）。
 * リダイレクト付きパイプラインはシェル側で対象外にする。
 */
export interface PipelineStageContext {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
  /** 先頭段のみ意味を持つ（terminal=対話、bytes=確定入力） */
  stdin: { kind: 'terminal' } | { kind: 'bytes'; data: Uint8Array }
  color: boolean
  /** 最終段の stdout 先。中間段は使わない（パイプへ流れる） */
  write(text: string): void
  writeErr(text: string): void
  /** 先頭段の stdin がターミナルのときだけ渡される raw 入力切替 */
  setRawInput?(raw: boolean): void
  /** 最終段の stdout / 各段の stderr 用の raw 出力 */
  writeRaw?(text: string): void
  /** stdin がターミナル直結か（先頭段のみtrueになり得る） */
  stdinIsTerminal?: boolean
  /** stdout がターミナル直結か（最終段のみtrue） */
  stdoutIsTerminal?: boolean
  /** stderr がターミナル直結か */
  stderrIsTerminal?: boolean
  terminalSize?(): { cols: number; rows: number } | null
}

export interface PipelineContext {
  stages: PipelineStageContext[]
  /** 実行中プロセス登録（stdin 配送・Ctrl+C 用） */
  attachProcess(proc: RunningProcess | null): void
}

export interface PipelineHandler {
  canHandle(commands: string[]): boolean
  run(ctx: PipelineContext): Promise<number | null>
}

let pipelineHandler: PipelineHandler | null = null

export function registerPipelineHandler(handler: PipelineHandler): {
  dispose(): void
} {
  pipelineHandler = handler
  return {
    dispose: () => {
      if (pipelineHandler === handler) pipelineHandler = null
    }
  }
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

/**
 * rootfs（dpkgで入れた /usr/bin 等）のコマンド解決。elf拡張が登録する。
 * 戻り値はゲストパス（/usr/bin/nano等）またはnull。
 */
let rootfsCommandFinder: ((name: string) => Promise<string | null>) | null =
  null
export function setRootfsCommandFinder(
  finder: ((name: string) => Promise<string | null>) | null
): void {
  rootfsCommandFinder = finder
}

/**
 * rootfsのbinにあるコマンド名の一覧（入力行ハイライトの既知判定用）。
 * elf拡張が登録する。未登録ならrootfsコマンドは既知扱いにならない。
 */
let rootfsCommandLister: (() => Promise<string[]>) | null = null
export function setRootfsCommandLister(
  lister: (() => Promise<string[]>) | null
): void {
  rootfsCommandLister = lister
}

/**
 * rootfsのbinにあるコマンドの実FSパス（shebangスクリプト実行用）。
 * ELFでないrootfsコマンド（ps2pdf等のshスクリプト）をシェル側で
 * 実行するために使う。elf拡張が登録する。
 */
let rootfsCommandPathFinder: ((name: string) => Promise<string | null>) | null =
  null
export function setRootfsCommandPathFinder(
  finder: ((name: string) => Promise<string | null>) | null
): void {
  rootfsCommandPathFinder = finder
}

function externalHelpLines(): string[] {
  return [...externalCommands]
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .flatMap((spec) => spec.helpLines ?? [])
}

function helpText(color: boolean): string {
  return [
    paint(color, ANSI.boldCyan, t('shell.helpTitle')),
    t('shell.helpBuiltins'),
    // clang / python / git 等は各内蔵拡張が登録した行がここに入る
    ...externalHelpLines(),
    t('shell.helpFooter')
  ].join('\n')
}

interface Token {
  text: string
  /** 演算子トークンならその文字列（| > >> < && || ;） */
  op?: string
  /** シングルクォートを含む場合は $ 展開しない */
  expand: boolean
  /** クォート（' または "）を含むか。含まない展開結果は単語分割する */
  quoted?: boolean
}

interface ShellJob {
  id: number
  text: string
  state: 'running' | 'done'
  code: number | null
  proc: RunningProcess | null
  killRequested: boolean
  promise: Promise<number>
}

interface Stage {
  args: string[]
  stdinFile: string | null
  stdoutFile: { path: string; append: boolean } | null
  stderrFile: { path: string; append: boolean } | null
  /** 2>&1（stdoutがファイルでない場合にstdoutへ合流） */
  stderrToStdout: boolean
  /** 1>&2（stderrがファイルでない場合にstderrへ合流） */
  stdoutToStderr: boolean
}

/** exit 組み込みコマンドによるスクリプト終了（bash/sh/source の内側で捕捉する）。 */
class ShellExit extends Error {
  constructor(public code: number) {
    super(`exit ${code}`)
    this.name = 'ShellExit'
  }
}

/** break / continue によるループ制御（levelsは抜ける段数）。 */
class ShellBreak extends Error {
  constructor(public levels: number) {
    super('break')
    this.name = 'ShellBreak'
  }
}
class ShellContinue extends Error {
  constructor(public levels: number) {
    super('continue')
    this.name = 'ShellContinue'
  }
}

/** 複合コマンド（if/while/for/case）の構文木。 */
type ShellNode =
  | {
      kind: 'list'
      items: {
        op: string | null
        node: ShellNode
        background?: boolean
        text?: string
      }[]
    }
  | { kind: 'pipeline'; tokens: Token[] }
  | { kind: 'not'; node: ShellNode }
  | {
      kind: 'if'
      branches: { cond: ShellNode; body: ShellNode }[]
      elseBody: ShellNode | null
    }
  | { kind: 'while'; until: boolean; cond: ShellNode; body: ShellNode }
  | { kind: 'for'; name: string; words: Token[] | null; body: ShellNode }
  | {
      kind: 'case'
      subject: Token
      arms: { patterns: Token[]; body: ShellNode }[]
    }
  | { kind: 'subshell'; body: ShellNode }

/** 構文エラー。incomplete=trueは複数行入力の続きが必要な場合。 */
class ShellSyntaxError extends Error {
  constructor(
    message: string,
    public incomplete = false
  ) {
    super(message)
    this.name = 'ShellSyntaxError'
  }
}

export class Shell {
  cwd = '/home/user/workspace'
  lastExit = 0
  /** 位置パラメータ（$0 が先頭、$1.. が引数）。 */
  positional: string[] = ['bash']
  /** スクリプト実行の深さ（exit の捕捉範囲判定用）。 */
  private scriptDepth = 0
  /** set -e / bash -e 状態。失敗した文でスクリプトを打ち切る。 */
  private errexit = false
  /** bash/sh へパイプされたstdin（スクリプト内コマンドが読む分）。 */
  private stdinOverride: Uint8Array | null = null
  env: Record<string, string> = {
    HOME: '/home/user',
    PWD: '/home/user/workspace',
    USER: 'user',
    // rootfsは / へシンボリック展開される（/usr -> ~/.local/rootfs/usr）。
    // sl等の置き場 /usr/games も含める（Debian既定PATH相当）
    PATH: '/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin:/usr/games:/usr/local/games'
  }
  /** alias定義（~/.bashrcやaliasコマンドで設定）。 */
  aliases = new Map<string, string>()
  private oldPwd: string | null = null
  /** 設定 code-static.shell.color の反映先（ターミナル側が更新する） */
  colorMode: ShellColorMode = 'auto'
  /** バックグラウンドジョブ（& / jobs / fg / wait / kill %n） */
  private jobsState: {
    nextId: number
    lastPid: number
    jobs: Map<number, ShellJob>
  } = { nextId: 1, lastPid: 0, jobs: new Map() }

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

  /** プロンプト表示用パス（HOME配下は ~ に畳む）。 */
  private displayCwd(): string {
    const home = this.env.HOME
    if (home && this.cwd === home) return '~'
    if (home && this.cwd.startsWith(`${home}/`)) {
      return `~${this.cwd.slice(home.length)}`
    }
    return this.cwd
  }

  prompt(): string {
    const plain = this.promptPlain()
    if (!this.colorEnabled()) return plain
    return (
      paint(true, ANSI.boldGreen, 'user@code-static') +
      ':' +
      paint(true, ANSI.boldBlue, this.displayCwd()) +
      '$ '
    )
  }

  /** 色コードなしのプロンプト（表示幅計算用）。 */
  promptPlain(): string {
    return `user@code-static:${this.displayCwd()}$ `
  }

  /** rootfs/PATHに実在するコマンド名のキャッシュ（ハイライト既知判定用）。 */
  private pathCommands = new Set<string>()
  private pathCommandsAt = 0
  private pathCommandsRefreshing: Promise<void> | null = null
  /** pathCommandsが変わったときに呼ばれる（ターミナルが入力行を再描画する）。 */
  onKnownCommandsChanged: (() => void) | null = null

  /**
   * rootfs（/usr/bin等）とPATH上の実行ファイル一覧を読み直す。
   * ハイライト判定は同期のため、結果はキャッシュして使う。
   * forceでなければ3秒以内の再取得は省く。
   */
  async refreshPathCommands(force = false): Promise<void> {
    if (this.pathCommandsRefreshing != null) {
      // force時は進行中の取得（登録前のlister等、古い条件の可能性あり）の
      // 完了後にもう一度読み直す
      return force
        ? this.pathCommandsRefreshing.then(() => this.refreshPathCommands(true))
        : this.pathCommandsRefreshing
    }
    if (!force && Date.now() - this.pathCommandsAt < 3000) return
    this.pathCommandsRefreshing = (async () => {
      const names = new Set<string>()
      try {
        for (const name of (await rootfsCommandLister?.()) ?? []) {
          names.add(name)
        }
      } catch {
        // rootfs未導入等は空扱い
      }
      for (const dir of (this.env.PATH ?? '').split(':')) {
        if (dir === '') continue
        try {
          for (const entry of await this.fs.list(this.resolve(dir))) {
            if (!entry.directory) names.add(entry.name)
          }
        } catch {
          // PATHの実在しないディレクトリは飛ばす
        }
      }
      const changed =
        names.size !== this.pathCommands.size ||
        [...names].some((name) => !this.pathCommands.has(name))
      this.pathCommands = names
      this.pathCommandsAt = Date.now()
      if (changed) this.onKnownCommandsChanged?.()
    })().finally(() => {
      this.pathCommandsRefreshing = null
    })
    return this.pathCommandsRefreshing
  }

  /**
   * 入力行ハイライト用: 既知コマンドか。
   * alias・名前完全一致の外部コマンド・rootfs/PATH実在のみを既知とする。
   * spec.matchはrootfs PATH解決のようなフォールバック拾いも含むため
   * 既知判定には使わない（使うと未知コマンドまで全部緑になる）。
   */
  isExternalCommand(name: string): boolean {
    if (this.aliases.has(name)) return true
    if (
      [...externalCommands].some((spec) => spec.names?.includes(name) === true)
    ) {
      return true
    }
    if (this.pathCommands.has(name)) return true
    // 未知の名前は、rootfs/PATHへ入った直後かもしれないので裏で読み直す
    void this.refreshPathCommands()
    return false
  }

  private execTail: Promise<unknown> = Promise.resolve()
  private execDepth = 0

  /**
   * 対話実行は直列化する（.bashrc実行中に打ったコマンドや、同一シェルへの
   * 並行execでcwd/env/lastExitが交錯しないように）。スクリプト内部の
   * 行実行はexecInnerを直接使い、再入デッドロックを避ける。
   */
  exec(line: string, io: ShellIO): Promise<void> {
    const run = this.execTail.then(
      () => this.execInner(line, io),
      () => this.execInner(line, io)
    )
    this.execTail = run.catch(() => {})
    return run
  }

  private async execInner(line: string, io: ShellIO): Promise<void> {
    this.execDepth++
    try {
      await this.execInnerBody(line, io)
    } finally {
      this.execDepth--
    }
  }

  private async execInnerBody(line: string, io: ShellIO): Promise<void> {
    let node: ShellNode
    try {
      node = parseShell(line)
    } catch (e) {
      if (e instanceof ShellSyntaxError) {
        io.writeErr(
          paint(
            this.colorEnabled(),
            ANSI.red,
            t('shell.syntaxError', { detail: e.message })
          ) + '\n'
        )
        this.lastExit = 2
        return
      }
      throw e
    }
    try {
      this.lastExit = await this.execNode(node, io)
    } catch (e) {
      if (e instanceof ShellExit && this.scriptDepth === 0) {
        // 対話シェルでの exit はターミナルを閉じず、終了コードだけ残す
        this.lastExit = e.code
        return
      }
      if (e instanceof ShellBreak || e instanceof ShellContinue) {
        // ループ外の break / continue
        io.writeErr(
          paint(
            this.colorEnabled(),
            ANSI.red,
            t('shell.syntaxError', {
              detail: e instanceof ShellBreak ? 'break' : 'continue'
            })
          ) + '\n'
        )
        this.lastExit = 1
        return
      }
      throw e
    }
  }

  /** 状態をコピーしたサブシェルを作る（コマンド置換・( )用）。 */
  private cloneShell(): Shell {
    const sub = new Shell(this.fs, this.external)
    sub.cwd = this.cwd
    sub.env = { ...this.env }
    sub.aliases = new Map(this.aliases)
    sub.positional = [...this.positional]
    sub.lastExit = this.lastExit
    sub.colorMode = this.colorMode
    sub.scriptDepth = this.scriptDepth
    sub.stdinOverride = this.stdinOverride
    sub.oldPwd = this.oldPwd
    sub.errexit = this.errexit
    sub.jobsState = this.jobsState
    return sub
  }

  /** 構文木を実行し、終了コードを返す。inConditionはif/while条件内か。 */
  private async execNode(
    node: ShellNode,
    io: ShellIO,
    inCondition = false
  ): Promise<number> {
    switch (node.kind) {
      case 'list': {
        let code = this.lastExit
        for (let i = 0; i < node.items.length; i++) {
          const item = node.items[i]
          if (item.op === '&&' && this.lastExit !== 0) continue
          if (item.op === '||' && this.lastExit === 0) continue
          if (item.background === true) {
            this.startBackground(item.node, item.text ?? '', io)
            code = 0
            this.lastExit = 0
            continue
          }
          code = await this.execNode(item.node, io, inCondition)
          this.lastExit = code
          // set -e: && / || 連結の途中（最後でない要素）の失敗では止めない
          const next = node.items[i + 1]
          const isAndOrTail = next == null || next.op == null
          if (
            this.errexit &&
            !inCondition &&
            code !== 0 &&
            isAndOrTail &&
            this.scriptDepth > 0
          ) {
            throw new ShellExit(code)
          }
        }
        return code
      }
      case 'pipeline':
        return await this.execPipeline(node.tokens, io)
      case 'not': {
        const code = await this.execNode(node.node, io, true)
        return code === 0 ? 1 : 0
      }
      case 'if': {
        for (const branch of node.branches) {
          const condCode = await this.execNode(branch.cond, io, true)
          this.lastExit = condCode
          if (condCode === 0) {
            const code = await this.execNode(branch.body, io)
            this.lastExit = code
            return code
          }
        }
        if (node.elseBody != null) {
          const code = await this.execNode(node.elseBody, io)
          this.lastExit = code
          return code
        }
        this.lastExit = 0
        return 0
      }
      case 'while': {
        let code = 0
        const MAX_ITERATIONS = 100000
        for (let iteration = 0; ; iteration++) {
          const condCode = await this.execNode(node.cond, io, true)
          this.lastExit = condCode
          const shouldRun = node.until ? condCode !== 0 : condCode === 0
          if (!shouldRun) break
          if (iteration >= MAX_ITERATIONS) {
            io.writeErr(
              t('shell.syntaxError', { detail: 'loop iteration limit' }) + '\n'
            )
            code = 1
            break
          }
          try {
            code = await this.execNode(node.body, io)
            this.lastExit = code
          } catch (e) {
            if (e instanceof ShellBreak) {
              if (e.levels > 1) throw new ShellBreak(e.levels - 1)
              break
            }
            if (e instanceof ShellContinue) {
              if (e.levels > 1) throw new ShellContinue(e.levels - 1)
              continue
            }
            throw e
          }
        }
        this.lastExit = code
        return code
      }
      case 'for': {
        const values: string[] = []
        if (node.words == null) {
          values.push(...this.positional.slice(1))
        } else {
          for (const word of node.words) {
            values.push(...(await this.expandToken(word, io)))
          }
        }
        let code = 0
        for (const value of values) {
          this.env[node.name] = value
          try {
            code = await this.execNode(node.body, io)
            this.lastExit = code
          } catch (e) {
            if (e instanceof ShellBreak) {
              if (e.levels > 1) throw new ShellBreak(e.levels - 1)
              break
            }
            if (e instanceof ShellContinue) {
              if (e.levels > 1) throw new ShellContinue(e.levels - 1)
              continue
            }
            throw e
          }
        }
        this.lastExit = code
        return code
      }
      case 'case': {
        const subject =
          (await this.expandToken(node.subject, io, { noSplit: true, glob: false }))[0] ?? ''
        for (const arm of node.arms) {
          for (const patternToken of arm.patterns) {
            const pattern =
              (
                await this.expandToken(patternToken, io, {
                  noSplit: true,
                  glob: false
                })
              )[0] ?? ''
            const matched = patternToken.quoted
              ? subject === pattern
              : globToRegExp(pattern).test(subject)
            if (matched) {
              const code = await this.execNode(arm.body, io)
              this.lastExit = code
              return code
            }
          }
        }
        this.lastExit = 0
        return 0
      }
      case 'subshell': {
        const sub = this.cloneShell()
        sub.scriptDepth = this.scriptDepth + 1
        let code: number
        try {
          code = await sub.execNode(node.body, io)
        } catch (e) {
          if (e instanceof ShellExit) code = e.code
          else if (e instanceof ShellBreak || e instanceof ShellContinue) code = 1
          else throw e
        }
        if (sub.stdinOverride == null) this.stdinOverride = null
        this.lastExit = code
        return code
      }
    }
  }

  /**
   * 先頭単語のalias展開。alias ls='ls -la' のような自己参照は
   * 1回だけ展開して止める（bash互換）。連鎖展開は上限10回。
   */
  private expandAlias(tokens: Token[]): Token[] {
    let result = tokens
    const expanded = new Set<string>()
    for (let depth = 0; depth < 10; depth++) {
      const first = result.find((t) => t.op == null)
      if (first == null || result[0] !== first) break
      const value = this.aliases.get(first.text)
      if (value == null || expanded.has(first.text)) break
      expanded.add(first.text)
      result = [...parseTokens(value), ...result.slice(1)]
    }
    return result
  }

  /**
   * スクリプト（.bashrc等）を1行ずつ実行する。コメントと空行は飛ばす。
   * 行末バックスラッシュの継続行に対応。exit は ShellExit として伝播する。
   * errexit=true（bash -e）のときは失敗した行で打ち切る。
   */
  async execScript(
    text: string,
    io: ShellIO,
    options: { errexit?: boolean } = {}
  ): Promise<void> {
    // 外部からの呼び出し（.bashrc等）は対話実行と直列化する。
    // 実行中コマンドからのsource等は再入として直接実行する
    if (this.execDepth === 0) {
      const run = this.execTail.then(
        () => this.execScriptInner(text, io, options),
        () => this.execScriptInner(text, io, options)
      )
      this.execTail = run.catch(() => {})
      return run
    }
    return this.execScriptInner(text, io, options)
  }

  private async execScriptInner(
    text: string,
    io: ShellIO,
    options: { errexit?: boolean } = {}
  ): Promise<void> {
    this.scriptDepth++
    const savedErrexit = this.errexit
    if (options.errexit) this.errexit = true
    try {
      const lines = text.split('\n')
      let buffer = ''
      for (let index = 0; index < lines.length; index++) {
        const rawLine = lines[index].replace(/\r$/, '')
        buffer = buffer === '' ? rawLine : `${buffer}\n${rawLine}`
        let node: ShellNode
        try {
          node = parseShell(buffer)
        } catch (e) {
          if (
            e instanceof ShellSyntaxError &&
            e.incomplete &&
            index < lines.length - 1
          ) {
            continue // 複合コマンド・クォートの続きを待つ
          }
          if (e instanceof ShellSyntaxError) {
            io.writeErr(
              paint(
                this.colorEnabled(),
                ANSI.red,
                t('shell.syntaxError', { detail: e.message })
              ) + '\n'
            )
            this.lastExit = 2
            buffer = ''
            if (this.errexit) break
            continue
          }
          throw e
        }
        buffer = ''
        this.lastExit = await this.execNode(node, io)
        if (this.errexit && this.lastExit !== 0) break
      }
    } finally {
      this.errexit = savedErrexit
      this.scriptDepth--
    }
  }

  /**
   * バックグラウンド実行（cmd &）。サブシェルで走らせ、stdin は
   * EOF（パイプ入力がある場合のみそれを渡す）、stdout/stderr は
   * ターミナルへそのまま流す。attachProcess はジョブ側で捕捉し、
   * fg / kill %n から届くようにする（ターミナル入力は奪わない）。
   * avfs プロセスの場合は ProcessManager のジョブとしても登録され、
   * pid が jobs 表示に出る。
   */
  private startBackground(node: ShellNode, text: string, io: ShellIO): void {
    const sub = this.cloneShell()
    sub.stdinOverride = this.stdinOverride ?? new Uint8Array(0)
    if (this.stdinOverride != null) this.stdinOverride = null
    const id = this.jobsState.nextId++
    const job: ShellJob = {
      id,
      text,
      state: 'running',
      code: null,
      proc: null,
      killRequested: false,
      promise: Promise.resolve(0)
    }
    const bgIo: ShellIO = {
      write: (t) => io.write(t),
      writeErr: (t) => io.writeErr(t),
      clear: () => {},
      attachProcess: (proc) => {
        job.proc = proc
        if (proc?.pid != null) this.jobsState.lastPid = proc.pid
        if (proc != null && job.killRequested) proc.interrupt()
      },
      readLine: async () => null,
      terminalSize: io.terminalSize?.bind(io),
      // バックグラウンドはターミナル入力を奪わない（stdin は EOF）
      stdinIsTerminal: false,
      stdoutIsTerminal: io.stdoutIsTerminal,
      stderrIsTerminal: io.stderrIsTerminal
    }
    job.promise = (async () => {
      let code: number
      try {
        code = await sub.execNode(node, bgIo)
      } catch (e) {
        code = e instanceof ShellExit ? e.code : 1
      }
      job.state = 'done'
      job.code = code
      return code
    })()
    this.jobsState.jobs.set(id, job)
    io.writeErr(`[${id}] ${text}\n`)
  }

  /** %n / n / 省略（最新）からジョブを引く。 */
  private findJob(spec: string | undefined): ShellJob | null {
    const jobs = [...this.jobsState.jobs.values()]
    if (jobs.length === 0) return null
    if (spec == null) return jobs[jobs.length - 1]
    const id = Number.parseInt(spec.replace(/^%/, ''), 10)
    if (!Number.isNaN(id) && this.jobsState.jobs.has(id)) {
      return this.jobsState.jobs.get(id) ?? null
    }
    // pid 指定（wait <pid> / kill <pid>）も受ける
    return jobs.find((job) => job.proc?.pid === id) ?? null
  }

  private async execPipeline(tokens: Token[], io: ShellIO): Promise<number> {
    // | でステージ分割
    const stageTokens: Token[][] = [[]]
    for (const token of tokens) {
      if (token.op === '|') stageTokens.push([])
      else stageTokens[stageTokens.length - 1].push(token)
    }

    // 全段同時実行（ProcessManager.pipeline）へ回せる場合はそちらを
    // 優先する。対象はリダイレクト無しの複数段パイプラインのみで、
    // 可否は登録ハンドラがコマンド名と実行系設定で判定する。
    // ハンドラが null を返したら展開済みステージで逐次実行へ戻る
    // （コマンド置換等の展開を二重に走らせないため）。
    let parsedStages: (Stage | null)[] | null = null
    if (stageTokens.length > 1 && pipelineHandler != null) {
      const commands = stageTokens.map((stage) => {
        const first = this.expandAlias(stage).find((t) => t.op == null)
        return first != null && !first.quoted ? first.text : ''
      })
      if (pipelineHandler.canHandle(commands)) {
        parsedStages = []
        for (const stage of stageTokens) {
          parsedStages.push(
            await this.parseStage(this.expandAlias(stage), io))
        }
        const hasRedirect = parsedStages.some(
          (stage) =>
            stage == null ||
            stage.stdinFile != null ||
            stage.stdoutFile != null ||
            stage.stderrFile != null ||
            stage.stderrToStdout ||
            stage.stdoutToStderr ||
            stage.args.length === 0
        )
        if (!hasRedirect) {
          const stdinOverride = this.stdinOverride
          const code = await pipelineHandler.run({
            stages: parsedStages.map((stage, i) => ({
              command: stage!.args[0],
              args: stage!.args.slice(1),
              cwd: this.cwd,
              env: { ...this.env },
              stdin:
                i === 0 && stdinOverride != null
                  ? { kind: 'bytes' as const, data: stdinOverride }
                  : { kind: 'terminal' as const },
              color: false,
              write:
                i === parsedStages!.length - 1
                  ? (text: string) => io.write(text)
                  : () => {},
              writeErr: (text: string) => io.writeErr(text),
              // raw 入力は先頭段の stdin がターミナルのときだけ。
              // 中間段の stdout はパイプ、stderr はターミナル直結
              setRawInput: i === 0 && stdinOverride == null &&
                  io.stdinIsTerminal !== false
                ? io.setRawInput?.bind(io)
                : undefined,
              writeRaw: io.writeRaw?.bind(io),
              stdinIsTerminal: i === 0 && stdinOverride == null &&
                io.stdinIsTerminal !== false,
              stdoutIsTerminal: i === parsedStages!.length - 1 &&
                io.stdoutIsTerminal !== false,
              stderrIsTerminal: io.stderrIsTerminal !== false,
              terminalSize: io.terminalSize?.bind(io)
            })),
            attachProcess: (proc) => io.attachProcess(proc)
          })
          if (code != null) {
            if (stdinOverride != null && this.stdinOverride === stdinOverride) {
              this.stdinOverride = null
            }
            return code
          }
        }
      }
    }

    let stdinBytes: Uint8Array | null = null
    let code = 0
    for (let i = 0; i < stageTokens.length; i++) {
      // bash/sh へパイプされたstdinは、スクリプト内の最初の読み取りコマンドへ渡す
      if (i === 0 && stdinBytes == null && this.stdinOverride != null) {
        // 実際にstdinを読むコマンドが消費するまで保持する（echo等では消えない）
        stdinBytes = this.stdinOverride
      }
      const stage =
        parsedStages != null
          ? parsedStages[i]
          : await this.parseStage(this.expandAlias(stageTokens[i]), io)
      if (stage == null) {
        io.writeErr(
          paint(this.colorEnabled(), ANSI.red, t('shell.syntaxRedirect')) +
            '\n'
        )
        return 2
      }
      const isLast = i === stageTokens.length - 1
      // 入力リダイレクト
      if (stage.stdinFile != null) {
        try {
          stdinBytes =
            this.resolve(stage.stdinFile) === '/dev/null'
              ? new Uint8Array()
              : new TextEncoder().encode(
                  await this.fs.read(this.resolve(stage.stdinFile))
                )
        } catch (e) {
          io.writeErr(`${stage.stdinFile}: ${errorMessage(e)}\n`)
          return 1
        }
      }
      // 出力先: パイプ途中 or リダイレクトならキャプチャ、それ以外はターミナルへ
      const capture = !isLast || stage.stdoutFile != null
      // パイプ/リダイレクトのキャプチャは上限付き（巨大出力でメモリを
      // 使い切らない）。超過分は切り捨て、後で警告する
      const MAX_CAPTURE_CHARS = 32 * 1024 * 1024
      let captured = ''
      let capturedErr = ''
      let captureTruncated = false
      const appendCapped = (current: string, text: string): string => {
        if (current.length >= MAX_CAPTURE_CHARS) {
          captureTruncated = true
          return current
        }
        if (current.length + text.length > MAX_CAPTURE_CHARS) {
          captureTruncated = true
          return current + text.slice(0, MAX_CAPTURE_CHARS - current.length)
        }
        return current + text
      }
      const writeBase = capture
        ? (text: string) => {
            captured = appendCapped(captured, text)
          }
        : (text: string) => io.write(text)
      const writeErrBase =
        stage.stderrFile != null
          ? (text: string) => {
              capturedErr = appendCapped(capturedErr, text)
            }
          : (text: string) => io.writeErr(text)
      const write = stage.stdoutToStderr ? writeErrBase : writeBase
      const writeErr = stage.stderrToStdout ? writeBase : writeErrBase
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
          stage.stderrFile == null && !stage.stderrToStdout && this.colorEnabled(),
          // stdio ごとの tty 判定（stdout リダイレクト時も stdin の
          // termios raw 切替は成立させる）
          stageStdioTty({
            hasStdinBytes: stdinBytes != null,
            isLast,
            stdoutFile: stage.stdoutFile != null,
            stderrFile: stage.stderrFile != null,
            stderrToStdout: stage.stderrToStdout,
            stdoutToStderr: stage.stdoutToStderr,
            ioStdinTerminal: io.stdinIsTerminal,
            ioStdoutTerminal: io.stdoutIsTerminal,
            ioStderrTerminal: io.stderrIsTerminal
          })
        )
      }
      // `> file 2>&1` のようにstdout/stderrが同じファイルなら、
      // 空のstderr側で上書きしないよう合流して1回だけ書く
      const sameFile =
        stage.stdoutFile != null &&
        stage.stderrFile != null &&
        this.resolve(stage.stdoutFile.path) ===
          this.resolve(stage.stderrFile.path)
      const outputs: [Stage['stdoutFile'], string][] = sameFile
        ? [[stage.stdoutFile, captured + capturedErr]]
        : [
            [stage.stdoutFile, captured],
            [stage.stderrFile, capturedErr]
          ]
      for (const [file, content] of outputs) {
        if (file == null) continue
        if (this.resolve(file.path) === '/dev/null') continue
        try {
          await this.fs.write(this.resolve(file.path), content, file.append)
        } catch (e) {
          io.writeErr(`${file.path}: ${errorMessage(e)}\n`)
          return 1
        }
      }
      if (captureTruncated) {
        io.writeErr(
          t('shell.outputTruncated')
        )
      }
      stdinBytes = new TextEncoder().encode(captured)
    }
    return code
  }

  private async parseStage(
    tokens: Token[],
    io: ShellIO
  ): Promise<Stage | null> {
    const args: string[] = []
    let stdinFile: string | null = null
    let stdoutFile: Stage['stdoutFile'] = null
    let stderrFile: Stage['stderrFile'] = null
    let stderrToStdout = false
    let stdoutToStderr = false
    // 先頭の代入（FOO=bar cmd / FOO=bar）は単語分割・glob展開しない
    let leadingAssignments = true
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (token.op === '2>&1') {
        // その時点のstdoutの行き先へstderrを合わせる（bash互換）
        const currentStdout = stdoutFile as Stage['stdoutFile']
        if (currentStdout != null) stderrFile = { path: currentStdout.path, append: currentStdout.append }
        else stderrToStdout = true
      } else if (token.op === '1>&2') {
        const currentStderr = stderrFile as Stage['stderrFile']
        if (currentStderr != null) stdoutFile = { path: currentStderr.path, append: currentStderr.append }
        else stdoutToStderr = true
      } else if (
        token.op === '>' ||
        token.op === '>>' ||
        token.op === '<' ||
        token.op === '2>' ||
        token.op === '2>>' ||
        token.op === '&>' ||
        token.op === '&>>'
      ) {
        const target = tokens[i + 1]
        if (target == null || target.op != null) return null
        const path =
          (
            await this.expandToken(target, io, { noSplit: true, glob: false })
          )[0] ?? ''
        if (token.op === '<') stdinFile = path
        else if (token.op === '2>' || token.op === '2>>') {
          stderrFile = { path, append: token.op === '2>>' }
        } else if (token.op === '&>' || token.op === '&>>') {
          stdoutFile = { path, append: token.op === '&>>' }
          stderrFile = { path: stdoutFile.path, append: stdoutFile.append }
        } else stdoutFile = { path, append: token.op === '>>' }
        i++
      } else if (token.op != null) {
        return null
      } else {
        const isAssignment =
          leadingAssignments &&
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(token.text)
        if (!isAssignment) leadingAssignments = false
        args.push(
          ...(await this.expandToken(
            token,
            io,
            isAssignment ? { noSplit: true, glob: false } : {}
          ))
        )
      }
    }
    return { args, stdinFile, stdoutFile, stderrFile, stderrToStdout, stdoutToStderr }
  }

  /** 変数名・特殊パラメータの値。 */
  private expandName(name: string): string {
    if (name === '?') return String(this.lastExit)
    if (name === '#') return String(Math.max(0, this.positional.length - 1))
    if (name === '@' || name === '*') return this.positional.slice(1).join(' ')
    if (name === '$') return '1'
    if (name === '!') return String(this.jobsState.lastPid || '')
    if (/^[0-9]+$/.test(name)) return this.positional[Number(name)] ?? ''
    return this.env[name] ?? ''
  }

  /** コマンド置換を実行し、標準出力を捕捉する（末尾改行は除去）。 */
  private async execCommandSubstitution(
    command: string,
    io: ShellIO
  ): Promise<string> {
    const sub = this.cloneShell()
    sub.scriptDepth = this.scriptDepth + 1
    sub.colorMode = 'never'
    let captured = ''
    const captureIo: ShellIO = {
      write: (text) => {
        captured += text
      },
      writeErr: (text) => io.writeErr(text),
      clear: () => {},
      attachProcess: (proc) => io.attachProcess(proc),
      readLine: () => io.readLine(),
      // stdout は捕捉（パイプ相当で非 tty）だが stdin/stderr は
      // 外側のまま。`$(./raw)` でも stdin の termios raw 切替と
      // stderr の raw 出力が成立するよう raw 入出力を開く
      writeRaw: io.stderrIsTerminal !== false
        ? io.writeRaw?.bind(io)
        : undefined,
      setRawInput: io.stdinIsTerminal !== false
        ? io.setRawInput?.bind(io)
        : undefined,
      terminalSize: io.terminalSize?.bind(io),
      stdinIsTerminal: io.stdinIsTerminal,
      stdoutIsTerminal: false,
      stderrIsTerminal: io.stderrIsTerminal
    }
    try {
      await sub.execInner(command, captureIo)
    } catch (e) {
      if (e instanceof ShellExit) sub.lastExit = e.code
      else if (e instanceof ShellBreak || e instanceof ShellContinue) {
        sub.lastExit = 1
      } else throw e
    }
    if (sub.stdinOverride == null) this.stdinOverride = null
    this.lastExit = sub.lastExit
    return captured.replace(/\n+$/, '')
  }

  /** 算術展開 $((...)) の評価。変数は数値として読む。 */
  private evalArithmetic(expr: string): string {
    const substituted = expr.replace(
      /\$?([A-Za-z_][A-Za-z0-9_]*)/g,
      (_m, name: string) => {
        const value = Number.parseInt(this.env[name] ?? '0', 10)
        return String(Number.isNaN(value) ? 0 : value)
      }
    )
    if (!/^[0-9\s+\-*/%()<>!=&|^~?:.]+$/.test(substituted)) return '0'
    try {
      // 数値と演算子だけに制限済み
      const value = Function(`"use strict"; return (${substituted})`)() as unknown
      if (typeof value === 'boolean') return value ? '1' : '0'
      const num = Math.trunc(Number(value))
      return Number.isFinite(num) ? String(num) : '0'
    } catch {
      return '0'
    }
  }

  /** ${...} パラメータ展開。 */
  private async expandBrace(inner: string, io: ShellIO): Promise<string> {
    // ${#var} 長さ（${#} は引数の個数、${#@} も個数）
    if (inner.startsWith('#') && inner.length > 1) {
      const name = inner.slice(1)
      if (name === '@' || name === '*') {
        return String(Math.max(0, this.positional.length - 1))
      }
      return String(this.expandName(name).length)
    }
    const match =
      /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!_-])(.*)$/s.exec(inner)
    if (match == null) return ''
    const [, name, rest] = match
    const value = this.expandName(name)
    if (rest === '') return value
    const expandWord = async (word: string): Promise<string> =>
      await this.expandText({ text: word, expand: true, quoted: true }, io)
    // ${var:-word} ${var-word} ${var:=word} ${var=word} ${var:+word} ${var+word}
    const defaultMatch = /^(:?[-=+?])(.*)$/s.exec(rest)
    if (defaultMatch != null) {
      const [, op, word] = defaultMatch
      const useDefault = op.startsWith(':') ? value === '' : this.env[name] == null && !/^[0-9@*#?$]$/.test(name)
      if (op.endsWith('-')) return useDefault ? await expandWord(word) : value
      if (op.endsWith('=')) {
        if (useDefault) {
          const assigned = await expandWord(word)
          if (/^[A-Za-z_]/.test(name)) this.env[name] = assigned
          return assigned
        }
        return value
      }
      if (op.endsWith('+')) return useDefault ? '' : await expandWord(word)
      if (op.endsWith('?')) return useDefault ? '' : value
    }
    // ${var#pattern} ${var##pattern} ${var%pattern} ${var%%pattern}
    const trimMatch = /^(#{1,2}|%{1,2})(.*)$/s.exec(rest)
    if (trimMatch != null) {
      const [, op, patternRaw] = trimMatch
      const pattern = await expandWord(patternRaw)
      const regex = globToRegExp(pattern)
      if (op.startsWith('#')) {
        const longest = op === '##'
        let best: string | null = null
        for (let i = 0; i <= value.length; i++) {
          if (regex.test(value.slice(0, i))) {
            best = value.slice(i)
            if (!longest) break
          }
        }
        return best ?? value
      }
      const longest = op === '%%'
      let best: string | null = null
      for (let i = value.length; i >= 0; i--) {
        if (regex.test(value.slice(i))) {
          best = value.slice(0, i)
          if (!longest) break
        }
      }
      return best ?? value
    }
    // ${var:offset} ${var:offset:length}
    const sliceMatch = /^:\s*(-?[0-9]+)(?::\s*(-?[0-9]+))?$/.exec(rest)
    if (sliceMatch != null) {
      const offset = Number(sliceMatch[1])
      const start = offset < 0 ? Math.max(0, value.length + offset) : offset
      if (sliceMatch[2] == null) return value.slice(start)
      const length = Number(sliceMatch[2])
      return length < 0
        ? value.slice(start, value.length + length)
        : value.slice(start, start + length)
    }
    return value
  }

  /**
   * トークンの展開（チルダ・パラメータ・コマンド置換・算術）。
   * 単語分割とglob展開はexpandToken側で行う。
   */
  private async expandText(token: Token, io: ShellIO): Promise<string> {
    if (!token.expand) return token.text
    let text = token.text
    let prefix = ''
    if (!token.quoted && (text === '~' || text.startsWith('~/'))) {
      prefix = this.env.HOME ?? '/home/user'
      text = text.slice(1)
    }
    let out = prefix
    let i = 0
    while (i < text.length) {
      const c = text[i]
      if (c === '`') {
        const end = scanBacktick(text, i)
        if (end === -1) {
          out += c
          i++
          continue
        }
        const inner = text
          .slice(i + 1, end - 1)
          // 二重引用符内の \" も含め、置換内の引用符エスケープを戻す
          // （ps2pdfの `dirname "$0"` 形式）
          .replace(/\\([$`"\\])/g, '$1')
        out += await this.execCommandSubstitution(inner, io)
        i = end
        continue
      }
      if (c === '$' && text[i + 1] === '(' && text[i + 2] === '(') {
        const end = scanDollarParen(text, i)
        if (end === -1) {
          out += c
          i++
          continue
        }
        out += this.evalArithmetic(text.slice(i + 3, end - 2))
        i = end
        continue
      }
      if (c === '$' && text[i + 1] === '(') {
        const end = scanDollarParen(text, i)
        if (end === -1) {
          out += c
          i++
          continue
        }
        out += await this.execCommandSubstitution(text.slice(i + 2, end - 1), io)
        i = end
        continue
      }
      if (c === '$' && text[i + 1] === '{') {
        const end = scanDollarBrace(text, i)
        if (end === -1) {
          out += c
          i++
          continue
        }
        out += await this.expandBrace(text.slice(i + 2, end - 1), io)
        i = end
        continue
      }
      if (c === '$') {
        const nameMatch = /^\$([?#@*$0-9]|[A-Za-z_][A-Za-z0-9_]*)/.exec(
          text.slice(i)
        )
        if (nameMatch != null) {
          out += this.expandName(nameMatch[1])
          i += nameMatch[0].length
          continue
        }
      }
      out += c
      i++
    }
    return out
  }

  /**
   * トークンを引数列へ展開する。
   * クォート無しの展開結果は空白で単語分割し、glob（* ? [..]）を
   * ファイル名へ展開する（一致が無ければそのまま）。
   * "$@" は位置パラメータを個別の引数にする。
   */
  private async expandToken(
    token: Token,
    io: ShellIO,
    options: { noSplit?: boolean; glob?: boolean } = {}
  ): Promise<string[]> {
    if (
      token.expand &&
      token.quoted &&
      (token.text === '$@' || token.text === '${@}')
    ) {
      return this.positional.slice(1)
    }
    const expanded = await this.expandText(token, io)
    let words: string[]
    if (token.quoted || options.noSplit) {
      words = [expanded]
    } else if (expanded === '') {
      // $EMPTY のような空展開は引数にならない（リテラル部分があれば残る）
      words = token.text === '' ? [''] : []
      if (/[^$]/.test(token.text.replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, ''))) {
        words = [expanded]
      }
    } else {
      words = expanded.split(/\s+/).filter((w) => w !== '')
    }
    if (token.quoted || options.glob === false) return words
    const result: string[] = []
    for (const word of words) {
      result.push(...(await this.expandGlob(word)))
    }
    return result
  }

  /** 単語中のglobをファイル名へ展開する（ディレクトリ部分はリテラルのみ）。 */
  private async expandGlob(word: string): Promise<string[]> {
    if (!/[*?[]/.test(word)) return [word]
    const slash = word.lastIndexOf('/')
    const dirPart = slash === -1 ? '' : word.slice(0, slash + 1)
    const basePattern = slash === -1 ? word : word.slice(slash + 1)
    if (/[*?[]/.test(dirPart)) return [word]
    if (!/[*?[]/.test(basePattern)) return [word]
    const dir = this.resolve(dirPart === '' ? '.' : dirPart)
    let entries: ShellFileEntry[]
    try {
      entries = await this.fs.list(dir)
    } catch {
      return [word]
    }
    const regex = globToRegExp(basePattern)
    const matched = entries
      .map((entry) => entry.name)
      .filter(
        (name) =>
          regex.test(name) &&
          (basePattern.startsWith('.') || !name.startsWith('.'))
      )
      .sort()
      .map((name) => `${dirPart}${name}`)
    return matched.length > 0 ? matched : [word]
  }

  /** which: alias → 組み込み → 内蔵外部コマンド → rootfs → PATH の順で解決する。 */
  private async resolveWhich(name: string): Promise<string | null> {
    if (name.includes('/')) {
      const path = this.resolve(name)
      const stat = await this.fs.stat(path).catch(() => null)
      return stat != null && !stat.directory ? path : null
    }
    if (this.aliases.has(name)) {
      return `alias ${name}='${this.aliases.get(name)}'`
    }
    if (BUILTIN_COMMANDS.has(name)) return `${name}: shell builtin`
    const external = [...externalCommands].some(
      (spec) => spec.names?.includes(name) === true
    )
    if (external) return t('shell.whichBuiltin', { name })
    const rootfsPath = await rootfsCommandFinder?.(name).catch(() => null)
    if (rootfsPath != null) return rootfsPath
    for (const dir of (this.env.PATH ?? '').split(':')) {
      if (dir === '') continue
      const path = `${dir.replace(/\/$/, '')}/${name}`
      const stat = await this.fs.stat(path).catch(() => null)
      if (stat != null && !stat.directory) return path
    }
    return null
  }

  /** ExternalContext へ渡す tty 関連フィールド（stdio ごとに判定）。 */
  private externalTtyFields(
    io: ShellIO,
    tty: StdioTty
  ): Pick<
    ExternalContext,
    'writeRaw' | 'setRawInput' | 'terminalSize' | 'stdinIsTerminal' |
    'stdoutIsTerminal' | 'stderrIsTerminal'
  > {
    return {
      writeRaw: tty.stdout || tty.stderr
        ? io.writeRaw?.bind(io)
        : undefined,
      setRawInput: tty.stdin ? io.setRawInput?.bind(io) : undefined,
      terminalSize: tty.stdin || tty.stdout || tty.stderr
        ? io.terminalSize?.bind(io)
        : undefined,
      stdinIsTerminal: tty.stdin,
      stdoutIsTerminal: tty.stdout,
      stderrIsTerminal: tty.stderr
    }
  }

  /**
   * サブシェル（source / bash）へ渡す io。外側のリダイレクトを
   * 内側へ引き継ぐため write/writeErr は段の行き先へ寄せ、
   * raw 入出力は tty 直結の stdio だけに開く。
   */
  private gatedIo(
    io: ShellIO,
    write: (text: string) => void,
    writeErrRaw: (text: string) => void,
    tty: StdioTty
  ): ShellIO {
    return {
      write,
      writeErr: writeErrRaw,
      clear: () => io.clear(),
      attachProcess: (proc) => io.attachProcess(proc),
      readLine: () => io.readLine(),
      writeRaw: tty.stdout || tty.stderr
        ? io.writeRaw?.bind(io)
        : undefined,
      setRawInput: tty.stdin ? io.setRawInput?.bind(io) : undefined,
      terminalSize: tty.stdin || tty.stdout || tty.stderr
        ? io.terminalSize?.bind(io)
        : undefined,
      stdinIsTerminal: tty.stdin,
      stdoutIsTerminal: tty.stdout,
      stderrIsTerminal: tty.stderr
    }
  }

  private async execCommand(
    args: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    errColor: boolean,
    tty: StdioTty = { stdin: false, stdout: false, stderr: false }
  ): Promise<number> {
    const [cmd, ...rest] = args
    const line = (text: string) => write(text + '\n')
    // 組み込みコマンドのエラーは赤。外部コマンドへは素のwriteErrを渡す
    // （clang診断等の自前色付けや書式を壊さないため）
    const writeErr = (text: string) =>
      writeErrRaw(errColor ? paint(true, ANSI.red, text.replace(/\n$/, '')) + (text.endsWith('\n') ? '\n' : '') : text)
    try {
      // 変数代入。単独（FOO=bar）ならシェルへ、コマンド前置
      // （FOO=bar cmd）ならそのコマンドの間だけ環境へ反映する
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd)) {
        const assignments: [string, string][] = []
        let index = 0
        while (
          index < args.length &&
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[index])
        ) {
          const eq = args[index].indexOf('=')
          assignments.push([args[index].slice(0, eq), args[index].slice(eq + 1)])
          index++
        }
        if (index === args.length) {
          for (const [name, value] of assignments) this.env[name] = value
          return 0
        }
        const saved = assignments.map(
          ([name]) => [name, this.env[name]] as [string, string | undefined]
        )
        for (const [name, value] of assignments) this.env[name] = value
        try {
          return await this.execCommand(
            args.slice(index),
            stdinBytes,
            write,
            writeErrRaw,
            io,
            color,
            errColor,
            tty
          )
        } finally {
          for (const [name, value] of saved) {
            if (value == null) delete this.env[name]
            else this.env[name] = value
          }
        }
      }
      switch (cmd) {
        case 'which': {
          if (rest.length === 0) {
            writeErr(t('shell.whichNeedName'))
            return 1
          }
          let code = 0
          for (const name of rest) {
            const found = await this.resolveWhich(name)
            if (found != null) line(found)
            else code = 1
          }
          return code
        }
        case 'alias': {
          if (rest.length === 0) {
            for (const [name, value] of [...this.aliases].sort()) {
              line(`alias ${name}='${value}'`)
            }
            return 0
          }
          let code = 0
          for (const arg of rest) {
            const eq = arg.indexOf('=')
            if (eq > 0) {
              this.aliases.set(arg.slice(0, eq), arg.slice(eq + 1))
            } else if (this.aliases.has(arg)) {
              line(`alias ${arg}='${this.aliases.get(arg)}'`)
            } else {
              writeErr(t('shell.aliasNotFound', { arg }))
              code = 1
            }
          }
          return code
        }
        case 'unalias': {
          if (rest.includes('-a')) {
            this.aliases.clear()
            return 0
          }
          let code = 0
          for (const name of rest) {
            if (!this.aliases.delete(name)) {
              writeErr(t('shell.unaliasNotFound', { name }))
              code = 1
            }
          }
          return code
        }
        case 'source':
        case '.': {
          if (rest.length === 0) {
            writeErr(t('shell.needFile', { cmd }))
            return 1
          }
          try {
            const text = await this.fs.read(this.resolve(rest[0]))
            // source file args... の間だけ位置パラメータを差し替える（bash互換）
            const saved = this.positional
            if (rest.length > 1) this.positional = [rest[0], ...rest.slice(1)]
            try {
              await this.execScript(
                text, this.gatedIo(io, write, writeErrRaw, tty))
            } finally {
              this.positional = saved
            }
            return this.lastExit
          } catch (e) {
            if (e instanceof ShellExit) throw e
            writeErr(`${cmd}: ${rest[0]}: ${errorMessage(e)}\n`)
            return 1
          }
        }
        case 'exit': {
          const code =
            rest.length === 0 ? this.lastExit : Number.parseInt(rest[0], 10)
          throw new ShellExit(Number.isNaN(code) ? 255 : code & 0xff)
        }
        case 'bash':
        case 'sh': {
          return await this.execBash(
            cmd,
            rest,
            stdinBytes,
            write,
            writeErrRaw,
            io,
            color,
            tty
          )
        }
        case 'ln': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0 || operands.length > 2) {
            writeErr(t('shell.lnUsage'))
            return 1
          }
          const target = operands[0]
          let link = operands[1] ?? target.replace(/\/+$/, '').split('/').pop() ?? ''
          if (link === '') {
            writeErr(t('shell.lnNoName'))
            return 1
          }
          let linkPath = this.resolve(link)
          const linkStat = await this.fs.stat(linkPath)
          if (linkStat?.directory && !linkStat.symlink) {
            linkPath = `${linkPath}/${target.replace(/\/+$/, '').split('/').pop()}`
          }
          const existing = await this.fs.stat(linkPath)
          if (existing != null) {
            if (!flags.has('f')) {
              writeErr(t('shell.lnExists', { link }))
              return 1
            }
            await this.fs.remove(linkPath, existing.directory && !existing.symlink)
          }
          try {
            if (flags.has('s')) {
              // シンボリックリンクのターゲットは書かれたまま保持する（相対可）
              await this.fs.symlink(target, linkPath)
            } else {
              await this.fs.hardlink(this.resolve(target), linkPath)
            }
          } catch (e) {
            const code = (e as { code?: string })?.code
            if (!flags.has('s') && (code === 'EXDEV' || code === 'ENOTSUP' || code === 'EPERM')) {
              writeErr(
                t('shell.lnHardUnsupported', { code })
              )
            } else {
              writeErr(`ln: ${errorMessage(e)}\n`)
            }
            return 1
          }
          return 0
        }
        case 'tree': {
          let maxDepth = Number.POSITIVE_INFINITY
          let showAll = false
          const operands: string[] = []
          for (let i = 0; i < rest.length; i++) {
            if (rest[i] === '-L' && rest[i + 1] != null) {
              maxDepth = Number.parseInt(rest[++i], 10) || 0
            } else if (rest[i] === '-a') showAll = true
            else operands.push(rest[i])
          }
          const root = this.resolve(operands[0] ?? '.')
          const rootStat = await this.fs.stat(root)
          if (rootStat == null) {
            writeErr(t('shell.treeNotExist', { path: operands[0] ?? '.' }))
            return 1
          }
          const counts = { dirs: 0, files: 0 }
          const label = (entry: ShellFileEntry): string => {
            const text = entry.symlink
              ? `${entry.name} -> ${entry.linkTarget ?? '?'}`
              : entry.directory
                ? `${entry.name}/`
                : entry.name
            const code = lsColorCode(entry)
            return code != null ? paint(color, code, text) : text
          }
          line(paint(color, ANSI.boldBlue, operands[0] ?? '.'))
          const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
            if (depth > maxDepth) return
            let entries = await this.fs.list(dir).catch(() => [])
            if (!showAll) {
              entries = entries.filter(
                (e) =>
                  !e.name.startsWith('.') &&
                  e.name !== 'node_modules'
              )
            }
            entries.sort((a, b) => a.name.localeCompare(b.name))
            for (let i = 0; i < entries.length; i++) {
              const entry = entries[i]
              const last = i === entries.length - 1
              line(`${prefix}${last ? '└── ' : '├── '}${label(entry)}`)
              if (entry.directory && !entry.symlink) {
                counts.dirs++
                await walk(
                  `${dir}/${entry.name}`.replace('//', '/'),
                  prefix + (last ? '    ' : '│   '),
                  depth + 1
                )
              } else {
                counts.files++
              }
            }
          }
          if (rootStat.directory) await walk(root, '', 1)
          line('')
          line(`${counts.dirs} directories, ${counts.files} files`)
          return 0
        }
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
            writeErr(t('shell.printfNeedFormat'))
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
          // 循環リンクは stat が ELOOP を投げる。ls はリンク自体を
          // 表示するのが正しいので、readlink できればリンクとして扱う
          const st: ShellFileStat | null = await this.fs
            .stat(dir)
            .catch(async (e: unknown) => {
              const linkTarget = await this.fs.readlink(dir).catch(() => null)
              if (linkTarget == null) throw e
              return {
                directory: false,
                size: linkTarget.length,
                mtime: 0,
                symlink: true,
                linkTarget
              }
            })
          if (st == null) {
            writeErr(t('shell.lsNotExist', { path: operands[0] ?? '.' }))
            return 1
          }
          if (!st.directory) {
            const name = operands[0] ?? dir
            const code = lsColorCode({
              name: name.split('/').pop() ?? name,
              directory: false,
              mode: st.mode
            })
            const display = code != null ? paint(color, code, name) : name
            if (flags.has('l')) {
              const perms = permissionString(st.symlink ? 'l' : '-', st.mode ?? 0o644)
              const size = String(st.size).padStart(8)
              const link =
                st.symlink && st.linkTarget != null
                  ? ` -> ${st.linkTarget}`
                  : ''
              line(
                `${perms} 1 user user ${size} ${formatLsDate(st.mtime)} ${display}${link}`
              )
            } else {
              line(display)
            }
            return 0
          }
          let entries = await this.fs.list(dir)
          if (!flags.has('a')) entries = entries.filter((e) => !e.name.startsWith('.'))
          entries.sort((a, b) => a.name.localeCompare(b.name))
          const displayName = (entry: ShellFileEntry): string => {
            const base = entry.directory && !entry.symlink ? `${entry.name}/` : entry.name
            const text =
              flags.has('l') && entry.symlink
                ? `${base} -> ${entry.linkTarget ?? '?'}`
                : base
            const code = lsColorCode(entry)
            return code != null ? paint(color, code, text) : text
          }
          if (flags.has('l')) {
            for (const entry of entries) {
              // 循環リンク等で stat が失敗しても一覧全体を止めない
              const child = await this.fs
                .stat(`${dir}/${entry.name}`)
                .catch(() => null)
              const mode = child?.mode ?? entry.mode
              const perms = permissionString(
                entry.symlink ? 'l' : entry.directory ? 'd' : '-',
                mode ?? (entry.directory ? 0o755 : 0o644)
              )
              const size = String(
                child?.size ?? entry.linkTarget?.length ?? 0
              ).padStart(8)
              const date = formatLsDate(child?.mtime ?? 0)
              line(`${perms} 1 user user ${size} ${date} ${displayName(entry)}`)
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
            writeErr(t('shell.grepNeedPattern'))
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
          const dest =
            rest[0] === '-' ? (this.oldPwd ?? this.cwd) : (rest[0] ?? this.env.HOME ?? '/home/user')
          const dir = this.resolve(dest)
          const st = await this.fs.stat(dir)
          if (st == null) {
            writeErr(t('shell.cdNotExist', { path: rest[0] }))
            return 1
          }
          if (!st.directory) {
            writeErr(t('shell.cdNotDir', { path: rest[0] }))
            return 1
          }
          this.oldPwd = this.cwd
          this.env.OLDPWD = this.cwd
          this.cwd = dir
          this.env.PWD = dir
          if (rest[0] === '-') line(dir)
          return 0
        }
        case 'mkdir': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) {
            writeErr(t('shell.mkdirNeedDir'))
            return 1
          }
          for (const dir of operands) await this.fs.mkdir(this.resolve(dir), flags.has('p'))
          return 0
        }
        case 'touch': {
          if (rest.length === 0) {
            writeErr(t('shell.touchNeedFile'))
            return 1
          }
          for (const file of rest) await this.fs.touch(this.resolve(file))
          return 0
        }
        case 'rm': {
          const { flags, operands } = splitFlags(rest)
          if (operands.length === 0) {
            writeErr(t('shell.rmNeedPath'))
            return 1
          }
          let code = 0
          for (const target of operands) {
            const path = this.resolve(target)
            const st = await this.fs.stat(path)
            if (st == null) {
              if (!flags.has('f')) {
                writeErr(t('shell.rmNotExist', { target }))
                code = 1
              }
              continue
            }
            if (st.directory && !st.symlink && !flags.has('r')) {
              writeErr(t('shell.rmIsDir', { target }))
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
            writeErr(t('shell.needSrcDest', { cmd }))
            return 1
          }
          const from = this.resolve(operands[0])
          let to = this.resolve(operands[1])
          const fromStat = await this.fs.stat(from)
          if (fromStat == null) {
            writeErr(t('shell.srcNotExist', { cmd, path: operands[0] }))
            return 1
          }
          if (cmd === 'cp' && fromStat.directory && !flags.has('r')) {
            writeErr(t('shell.cpIsDir', { path: operands[0] }))
            return 1
          }
          const toStat = await this.fs.stat(to)
          if (toStat?.directory) to = `${to}/${from.split('/').pop()}`
          if (cmd === 'cp') await this.fs.copy(from, to)
          else await this.fs.move(from, to)
          return 0
        }
        case 'chmod': {
          return await this.execChmod(rest, writeErr)
        }
        case 'test':
        case '[': {
          const args = cmd === '[' && rest[rest.length - 1] === ']'
            ? rest.slice(0, -1)
            : rest
          return (await this.evalTest(args)) ? 0 : 1
        }
        case 'dirname': {
          if (rest.length === 0) {
            writeErr(t('shell.needFile', { cmd }))
            return 1
          }
          for (const path of rest) line(dirnameOf(path))
          return 0
        }
        case 'basename': {
          if (rest.length === 0) {
            writeErr(t('shell.needFile', { cmd }))
            return 1
          }
          let name = basenameOf(rest[0])
          const suffix = rest[1]
          if (suffix != null && suffix !== '' && name !== suffix && name.endsWith(suffix)) {
            name = name.slice(0, -suffix.length)
          }
          line(name)
          return 0
        }
        case 'shift': {
          const count = rest.length === 0 ? 1 : Number.parseInt(rest[0], 10)
          if (Number.isNaN(count) || count < 0 || count > this.positional.length - 1) {
            return 1
          }
          this.positional = [
            this.positional[0],
            ...this.positional.slice(1 + count)
          ]
          return 0
        }
        case 'break': {
          const levels = rest.length === 0 ? 1 : Number.parseInt(rest[0], 10)
          throw new ShellBreak(Number.isNaN(levels) || levels < 1 ? 1 : levels)
        }
        case 'continue': {
          const levels = rest.length === 0 ? 1 : Number.parseInt(rest[0], 10)
          throw new ShellContinue(Number.isNaN(levels) || levels < 1 ? 1 : levels)
        }
        case ':':
          return 0
        case 'set': {
          if (rest.length === 0) {
            for (const [k, v] of Object.entries(this.env)) line(`${k}=${v}`)
            return 0
          }
          let index = 0
          while (index < rest.length) {
            const arg = rest[index]
            if (arg === '--') {
              index++
              break
            }
            if (/^-[a-z]+$/.test(arg)) {
              if (arg.includes('e')) this.errexit = true
              index++
              continue
            }
            if (/^\+[a-z]+$/.test(arg)) {
              if (arg.includes('e')) this.errexit = false
              index++
              continue
            }
            break
          }
          if (index < rest.length || rest.includes('--')) {
            this.positional = [this.positional[0], ...rest.slice(index)]
          }
          return 0
        }
        case 'read': {
          const names = rest.filter((arg) => !arg.startsWith('-'))
          const text = await this.readStdinText(stdinBytes, io)
          const firstLine = text.split('\n')[0] ?? ''
          if (names.length === 0) {
            this.env.REPLY = firstLine
          } else {
            const parts = firstLine.trim().split(/\s+/).filter(Boolean)
            names.forEach((name, i) => {
              this.env[name] =
                i === names.length - 1
                  ? parts.slice(i).join(' ')
                  : (parts[i] ?? '')
            })
          }
          return text === '' ? 1 : 0
        }
        case 'command': {
          if (rest[0] === '-v' || rest[0] === '-V') {
            if (rest[1] == null) return 1
            const found = await this.resolveWhich(rest[1])
            if (found == null) return 1
            line(found)
            return 0
          }
          if (rest.length === 0) return 0
          return await this.execCommand(
            rest,
            stdinBytes,
            write,
            writeErrRaw,
            io,
            color,
            errColor,
            tty
          )
        }
        case 'umask':
          line('0022')
          return 0
        case 'jobs': {
          const jobs = [...this.jobsState.jobs.values()]
          for (const job of jobs) {
            const mark = job === jobs[jobs.length - 1] ? '+' : '-'
            const pid = job.proc?.pid != null ? ` pid=${job.proc.pid}` : ''
            const state =
              job.state === 'running'
                ? t('shell.jobRunning')
                : t('shell.jobDone', { code: job.code ?? 0 })
            line(`[${job.id}]${mark} ${state}${pid} ${job.text}`)
            // 終了済みは一覧表示で回収する（bash互換）
            if (job.state === 'done') this.jobsState.jobs.delete(job.id)
          }
          return 0
        }
        case 'fg': {
          const job = this.findJob(rest[0])
          if (job == null) {
            writeErr(t('shell.noSuchJob', { spec: rest[0] ?? '' }))
            return 1
          }
          line(job.text)
          io.attachProcess(job.proc)
          try {
            const code = await job.promise
            this.jobsState.jobs.delete(job.id)
            return code
          } finally {
            io.attachProcess(null)
          }
        }
        case 'bg': {
          // 停止中（Ctrl+Z）ジョブは未対応のため、再開対象が無い
          writeErr(t('shell.noStoppedJobs'))
          return 1
        }
        case 'wait': {
          if (rest.length === 0) {
            const jobs = [...this.jobsState.jobs.values()]
            await Promise.all(jobs.map((job) => job.promise))
            for (const job of jobs) this.jobsState.jobs.delete(job.id)
            return 0
          }
          let code = 0
          for (const spec of rest) {
            const job = this.findJob(spec)
            if (job == null) {
              writeErr(t('shell.noSuchJob', { spec }))
              code = 127
              continue
            }
            code = await job.promise
            this.jobsState.jobs.delete(job.id)
          }
          return code
        }
        case 'kill': {
          const targets = rest.filter((arg) => !arg.startsWith('-'))
          const isJobSpec = (arg: string) =>
            arg.startsWith('%') ||
            [...this.jobsState.jobs.values()].some(
              (job) => job.proc?.pid === Number.parseInt(arg, 10))
          if (targets.length === 0 || !targets.every(isJobSpec)) {
            // ジョブ指定でなければ外部コマンド（rootfsのkill等）へ回す
            if (this.external != null) {
              const code = await this.external({
                command: cmd,
                args: rest,
                cwd: this.cwd,
                env: { ...this.env },
                stdin:
                  stdinBytes != null
                    ? { kind: 'bytes', data: stdinBytes }
                    : { kind: 'terminal' },
                color,
                write,
                writeErr: writeErrRaw,
                attachProcess: (proc) => io.attachProcess(proc),
                ...this.externalTtyFields(io, tty)
              })
              if (code != null) return code
            }
            writeErr(t('shell.commandNotFound', { cmd }))
            return 127
          }
          let code = 0
          for (const spec of targets) {
            const job = this.findJob(spec)
            if (job == null || job.state !== 'running') {
              writeErr(t('shell.noSuchJob', { spec }))
              code = 1
              continue
            }
            job.killRequested = true
            job.proc?.interrupt()
          }
          return code
        }
        case 'exec': {
          // スクリプト内では「以降を実行して終了」として扱う。
          // 対話シェルでは単にコマンドを実行する（シェルは終わらない）
          if (rest.length === 0) return 0
          const code = await this.execCommand(
            rest,
            stdinBytes,
            write,
            writeErrRaw,
            io,
            color,
            errColor,
            tty
          )
          if (this.scriptDepth > 0) throw new ShellExit(code)
          return code
        }
        default: {
          // パス指定の直接実行（./script.sh 等）: 実行権限とshebangを
          // 外部コマンド（ELF/wasm/node）より先に判定する
          if (cmd.includes('/')) {
            const direct = await this.execPathCommand(
              cmd,
              rest,
              stdinBytes,
              write,
              writeErr,
              writeErrRaw,
              io,
              color,
              tty
            )
            if (direct != null) return direct
          }
          if (this.external != null) {
            if (stdinBytes != null && stdinBytes === this.stdinOverride) {
              this.stdinOverride = null
            }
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
              attachProcess: (proc) => io.attachProcess(proc),
              ...this.externalTtyFields(io, tty)
            })
            if (code != null) return code
          }
          // 名前だけのコマンド: rootfs/PATH上のshebangスクリプト
          // （ps2pdf等のshスクリプト。ELFは外部側で処理済み）
          if (!cmd.includes('/')) {
            const scripted = await this.execNamedScript(
              cmd,
              rest,
              stdinBytes,
              write,
              writeErr,
              writeErrRaw,
              io,
              color,
              tty
            )
            if (scripted != null) return scripted
          }
          writeErr(t('shell.commandNotFound', { cmd }))
          return 127
        }
      }
    } catch (e) {
      if (
        e instanceof ShellExit ||
        e instanceof ShellBreak ||
        e instanceof ShellContinue
      ) {
        throw e
      }
      if ((e as Error)?.name === 'AbortError') return 130
      writeErr(`${cmd}: ${errorMessage(e)}\n`)
      return 1
    }
  }

  /** chmod [-R] <mode> <path>...（8進数と u+x 等のシンボリック形式）。 */
  private async execChmod(
    rest: string[],
    writeErr: (text: string) => void
  ): Promise<number> {
    const { flags, operands } = splitFlags(rest)
    if (operands.length < 2) {
      writeErr(t('shell.chmodUsage'))
      return 1
    }
    if (this.fs.chmod == null) {
      writeErr(t('shell.chmodUnsupported'))
      return 1
    }
    const [modeSpec, ...targets] = operands
    let code = 0
    for (const target of targets) {
      const path = this.resolve(target)
      const st = await this.fs.stat(path)
      if (st == null) {
        writeErr(t('shell.chmodNotExist', { path: target }))
        code = 1
        continue
      }
      const apply = async (p: string, current: ShellFileStat): Promise<void> => {
        const mode = parseChmodMode(modeSpec, current.mode ?? 0o644, current.directory)
        if (mode == null) throw new Error(t('shell.chmodBadMode', { mode: modeSpec }))
        await this.fs.chmod?.(p, mode)
      }
      try {
        await apply(path, st)
        if (flags.has('R') && st.directory && !st.symlink) {
          const walk = async (dir: string): Promise<void> => {
            for (const entry of await this.fs.list(dir)) {
              const child = `${dir}/${entry.name}`.replace('//', '/')
              const childStat = await this.fs.stat(child)
              if (childStat == null || childStat.symlink) continue
              await apply(child, childStat)
              if (childStat.directory) await walk(child)
            }
          }
          await walk(path)
        }
      } catch (e) {
        writeErr(`chmod: ${errorMessage(e)}\n`)
        code = 1
      }
    }
    return code
  }

  /** test / [ の最小実装（-e -f -d -x -r -w -s、文字列・数値比較、! ）。 */
  private async evalTest(args: string[]): Promise<boolean> {
    if (args.length === 0) return false
    if (args[0] === '!') return !(await this.evalTest(args.slice(1)))
    if (args.length === 1) return args[0] !== ''
    if (args.length === 2) {
      const [op, operand] = args
      if (op === '-z') return operand === ''
      if (op === '-n') return operand !== ''
      if (['-e', '-f', '-d', '-x', '-r', '-w', '-s', '-L', '-h'].includes(op)) {
        const st = await this.fs.stat(this.resolve(operand))
        if (op === '-e') return st != null
        if (st == null) return false
        if (op === '-f') return !st.directory
        if (op === '-d') return st.directory
        if (op === '-L' || op === '-h') return st.symlink === true
        if (op === '-s') return st.size > 0
        const mode = st.mode ?? 0o644
        if (op === '-x') return (mode & 0o111) !== 0
        if (op === '-r') return (mode & 0o444) !== 0
        if (op === '-w') return (mode & 0o222) !== 0
      }
      return false
    }
    if (args.length === 3) {
      const [left, op, right] = args
      if (op === '=' || op === '==') return left === right
      if (op === '!=') return left !== right
      const a = Number(left)
      const b = Number(right)
      if (Number.isNaN(a) || Number.isNaN(b)) return false
      switch (op) {
        case '-eq': return a === b
        case '-ne': return a !== b
        case '-lt': return a < b
        case '-le': return a <= b
        case '-gt': return a > b
        case '-ge': return a >= b
        default: return false
      }
    }
    // -a / -o の連結（左結合の最小対応）
    const andIndex = args.indexOf('-a')
    if (andIndex > 0) {
      return (
        (await this.evalTest(args.slice(0, andIndex))) &&
        (await this.evalTest(args.slice(andIndex + 1)))
      )
    }
    const orIndex = args.indexOf('-o')
    if (orIndex > 0) {
      return (
        (await this.evalTest(args.slice(0, orIndex))) ||
        (await this.evalTest(args.slice(orIndex + 1)))
      )
    }
    return false
  }

  /** ファイル先頭をテキストで読む（shebang判定用）。 */
  private async readHeadText(path: string): Promise<string | null> {
    try {
      if (this.fs.readHead != null) {
        return new TextDecoder().decode(await this.fs.readHead(path, 512))
      }
      return (await this.fs.read(path)).slice(0, 512)
    } catch {
      return null
    }
  }

  /**
   * パス指定の直接実行。担当外（ELF/wasm/node等のバイナリ）ならnullで
   * 外部コマンドへ回す。実行権限が無ければ126、shebang/.shなら
   * インタプリタ経由で実行する。
   */
  private async execPathCommand(
    cmd: string,
    rest: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErr: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    tty: StdioTty = { stdin: false, stdout: false, stderr: false }
  ): Promise<number | null> {
    const path = this.resolve(cmd)
    const st = await this.fs.stat(path)
    if (st == null) return null // 外部側の「ファイルがありません」に任せる
    if (st.directory) {
      writeErr(t('shell.isDir', { cmd, file: cmd }))
      return 126
    }
    if (st.mode != null && (st.mode & 0o111) === 0) {
      writeErr(t('shell.permissionDenied', { cmd }))
      return 126
    }
    const head = await this.readHeadText(path)
    if (head == null) return null
    if (head.startsWith('#!')) {
      return await this.execShebang(
        cmd,
        path,
        head,
        rest,
        stdinBytes,
        write,
        writeErr,
        writeErrRaw,
        io,
        color,
        tty
      )
    }
    if (/\.(sh|bash)$/.test(cmd)) {
      return await this.execBash(
        'sh',
        [cmd, ...rest],
        stdinBytes,
        write,
        writeErrRaw,
        io,
        color,
        tty
      )
    }
    return null
  }

  /**
   * 名前だけのコマンドがrootfs/PATH上のshebangスクリプトだった場合に実行する。
   * ELF・node bin等は外部コマンド側で処理済みのため、ここへ来るのは
   * 未解決のものだけ。担当外ならnull。
   */
  private async execNamedScript(
    cmd: string,
    rest: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErr: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    tty: StdioTty = { stdin: false, stdout: false, stderr: false }
  ): Promise<number | null> {
    const candidates: string[] = []
    const rootfsPath = await rootfsCommandPathFinder?.(cmd).catch(() => null)
    if (rootfsPath != null) candidates.push(rootfsPath)
    for (const dir of (this.env.PATH ?? '').split(':')) {
      if (dir === '') continue
      candidates.push(`${this.resolve(dir)}/${cmd}`)
    }
    for (const path of candidates) {
      const st = await this.fs.stat(path)
      if (st == null || st.directory) continue
      if (st.mode != null && (st.mode & 0o111) === 0) continue
      const head = await this.readHeadText(path)
      if (head == null || !head.startsWith('#!')) continue
      return await this.execShebang(
        cmd,
        path,
        head,
        rest,
        stdinBytes,
        write,
        writeErr,
        writeErrRaw,
        io,
        color,
        tty
      )
    }
    return null
  }

  /** shebang行のインタプリタでスクリプトを実行する。 */
  private async execShebang(
    cmd: string,
    path: string,
    head: string,
    rest: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErr: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    tty: StdioTty = { stdin: false, stdout: false, stderr: false }
  ): Promise<number> {
    const firstLine = head.split('\n', 1)[0].slice(2).trim()
    const parts = firstLine.split(/\s+/).filter(Boolean)
    let interpreter = parts[0] ?? ''
    let interpreterArgs = parts.slice(1)
    // #!/usr/bin/env python3 / #!/usr/bin/env -S node --flag 形式
    if (interpreter.split('/').pop() === 'env') {
      const args = interpreterArgs.filter((a) => a !== '-S')
      interpreter = args[0] ?? ''
      interpreterArgs = args.slice(1)
    }
    const name = interpreter.split('/').pop() ?? ''
    if (name === 'sh' || name === 'bash' || name === 'dash') {
      return await this.execBash(
        name === 'bash' ? 'bash' : 'sh',
        [...interpreterArgs, path, ...rest],
        stdinBytes,
        write,
        writeErrRaw,
        io,
        color,
        tty
      )
    }
    // python / node 等は外部コマンドへ委譲する（$0相当はスクリプトパス）
    if (this.external != null && name !== '') {
      const code = await this.external({
        command: name,
        args: [...interpreterArgs, path, ...rest],
        cwd: this.cwd,
        env: { ...this.env },
        stdin:
          stdinBytes != null
            ? { kind: 'bytes', data: stdinBytes }
            : { kind: 'terminal' },
        color,
        write,
        writeErr: writeErrRaw,
        attachProcess: (proc) => io.attachProcess(proc),
        ...this.externalTtyFields(io, tty)
      })
      if (code != null) return code
    }
    writeErr(t('shell.badInterpreter', { cmd, interpreter }))
    return 127
  }

  /**
   * bash / sh: 既存シェルエンジンをサブシェルとして実行する。
   * cd・export・alias・位置パラメータはサブシェル内に閉じ、
   * 呼び出し元シェルへは影響しない（source との違い）。
   * 対応: `bash script.sh [args]` / `bash -c 'cmd' [name [args]]` /
   * stdinからスクリプト（パイプ入力）/ `-e`（失敗で打ち切り）。
   */
  private async execBash(
    cmd: string,
    rest: string[],
    stdinBytes: Uint8Array | null,
    write: (text: string) => void,
    writeErrRaw: (text: string) => void,
    io: ShellIO,
    color: boolean,
    tty: StdioTty = { stdin: false, stdout: false, stderr: false }
  ): Promise<number> {
    const writeErr = (text: string) => writeErrRaw(text)
    let errexit = false
    let stdinScript = false
    let i = 0
    // オプション解析（-c / -e / -s / -- のみ対応）
    let commandString: string | null = null
    while (i < rest.length) {
      const arg = rest[i]
      if (arg === '--') {
        i++
        break
      }
      if (arg === '-c') {
        // glibc system() は sh -c -- 'cmd' で来る（dash/bash とも
        // -- の次をコマンド文字列として扱う）
        const offset = rest[i + 1] === '--' ? 2 : 1
        if (rest[i + offset] == null) {
          writeErr(t('shell.needCommandString', { cmd }))
          return 2
        }
        commandString = rest[i + offset]
        i += offset + 1
        break
      }
      if (arg === '-e') {
        errexit = true
        i++
        continue
      }
      if (arg === '-s') {
        stdinScript = true
        i++
        if (rest[i] === '--') i++
        break
      }
      if (arg.startsWith('-') && arg.length > 1) {
        // -ec のような複合も拾う
        if (/^-[es]+$/.test(arg)) {
          errexit = errexit || arg.includes('e')
          if (arg.includes('s')) {
            stdinScript = true
            i++
            if (rest[i] === '--') i++
            break
          }
          i++
          continue
        }
        if (/^-[es]*c$/.test(arg)) {
          errexit = errexit || arg.includes('e')
          if (rest[i + 1] == null) {
            writeErr(t('shell.needCommandString', { cmd }))
            return 2
          }
          commandString = rest[i + 1]
          i += 2
          break
        }
        writeErr(t('shell.unsupportedOption', { cmd, arg }))
        return 2
      }
      break
    }
    const operands = rest.slice(i)

    // サブシェル生成（状態はコピー、終了後は破棄）
    const sub = new Shell(this.fs, this.external)
    sub.cwd = this.cwd
    sub.env = { ...this.env }
    sub.aliases = new Map(this.aliases)
    sub.colorMode = color ? this.colorMode : 'never'
    sub.lastExit = this.lastExit
    const subIo = this.gatedIo(io, write, writeErrRaw, tty)

    let script: string
    if (commandString != null) {
      script = commandString
      sub.positional = [operands[0] ?? cmd, ...operands.slice(1)]
      // -c 実行中、パイプ入力はスクリプト内コマンドのstdinになる
      sub.stdinOverride = stdinBytes
    } else if (!stdinScript && operands.length > 0) {
      const file = operands[0]
      const path = this.resolve(file)
      const st = await this.fs.stat(path)
      if (st == null) {
        writeErr(t('shell.noSuchFile', { cmd, file }))
        return 127
      }
      if (st.directory) {
        writeErr(t('shell.isDir', { cmd, file }))
        return 126
      }
      try {
        script = await this.fs.read(path)
      } catch (e) {
        writeErr(`${cmd}: ${file}: ${errorMessage(e)}\n`)
        return 126
      }
      sub.positional = [file, ...operands.slice(1)]
      sub.stdinOverride = stdinBytes
    } else if (stdinBytes != null) {
      // パイプ入力: stdin全体をスクリプトとして実行する
      script = new TextDecoder().decode(stdinBytes)
      sub.positional = [cmd, ...operands]
    } else {
      // 対話入力: EOF（Ctrl+D）まで1行ずつ実行する（プロンプトなし）
      sub.positional = [cmd]
      try {
        for (;;) {
          const l = await io.readLine()
          if (l == null) break
          const line = l.trim()
          if (line === '' || line.startsWith('#')) continue
          sub.scriptDepth++
          try {
            await sub.exec(line, subIo)
          } finally {
            sub.scriptDepth--
          }
          if (errexit && sub.lastExit !== 0) break
        }
      } catch (e) {
        if (e instanceof ShellExit) return e.code
        if ((e as Error)?.name === 'AbortError') return 130
        throw e
      }
      return sub.lastExit
    }

    try {
      await sub.execScript(script, subIo, { errexit })
    } catch (e) {
      if (e instanceof ShellExit) return e.code
      if ((e as Error)?.name === 'AbortError') return 130
      throw e
    }
    return sub.lastExit
  }

  private async readStdinText(
    stdinBytes: Uint8Array | null,
    io: ShellIO
  ): Promise<string> {
    if (stdinBytes != null) {
      if (stdinBytes === this.stdinOverride) this.stdinOverride = null
      return new TextDecoder().decode(stdinBytes)
    }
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

/** dirname相当（末尾スラッシュを除いた親ディレクトリ部分）。 */
function dirnameOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '') return path.startsWith('/') ? '/' : '.'
  const slash = trimmed.lastIndexOf('/')
  if (slash === -1) return '.'
  if (slash === 0) return '/'
  return trimmed.slice(0, slash).replace(/\/+$/, '') || '/'
}

/** basename相当（末尾スラッシュを除いた最後の要素）。 */
function basenameOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  if (trimmed === '') return path.startsWith('/') ? '/' : '.'
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

/** ls -l の権限文字列（-rwxr-xr-x 形式）。 */
function permissionString(kind: string, mode: number): string {
  const bits = 'rwxrwxrwx'
  let out = kind
  for (let i = 0; i < 9; i++) {
    out += (mode & (1 << (8 - i))) !== 0 ? bits[i] : '-'
  }
  // setuid/setgid/sticky
  if ((mode & 0o4000) !== 0) out = out.slice(0, 3) + ((mode & 0o100) !== 0 ? 's' : 'S') + out.slice(4)
  if ((mode & 0o2000) !== 0) out = out.slice(0, 6) + ((mode & 0o010) !== 0 ? 's' : 'S') + out.slice(7)
  if ((mode & 0o1000) !== 0) out = out.slice(0, 9) + ((mode & 0o001) !== 0 ? 't' : 'T')
  return out
}

function formatLsDate(mtime: number): string {
  if (!mtime) return '            '
  const d = new Date(mtime)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * chmodのmode指定を解釈する。8進数（755 / 0755 / 4755）と
 * シンボリック形式（u+x、go-w、a=rx、+x 等、カンマ区切り）に対応。
 * 解釈できなければnull。
 */
function parseChmodMode(
  spec: string,
  current: number,
  directory: boolean
): number | null {
  if (/^[0-7]{3,4}$/.test(spec)) return parseInt(spec, 8)
  let mode = current & 0o7777
  for (const clause of spec.split(',')) {
    const match = /^([ugoa]*)([+-=])([rwxXst]*)$/.exec(clause)
    if (match == null) return null
    const [, who, op, perms] = match
    const targets = who === '' || who.includes('a') ? 'ugo' : who
    let bits = 0
    for (const target of targets) {
      const shift = target === 'u' ? 6 : target === 'g' ? 3 : 0
      if (perms.includes('r')) bits |= 0o4 << shift
      if (perms.includes('w')) bits |= 0o2 << shift
      if (perms.includes('x')) bits |= 0o1 << shift
      // X: ディレクトリ、または既にいずれかの実行ビットがある場合のみ
      if (perms.includes('X') && (directory || (current & 0o111) !== 0)) {
        bits |= 0o1 << shift
      }
    }
    if (perms.includes('s')) {
      if (targets.includes('u')) bits |= 0o4000
      if (targets.includes('g')) bits |= 0o2000
    }
    if (perms.includes('t') && targets.includes('o')) bits |= 0o1000
    if (op === '+') mode |= bits
    else if (op === '-') mode &= ~bits
    else {
      // = : 対象範囲のビットを置き換える（特殊ビットは対象に応じて）
      let mask = 0
      for (const target of targets) {
        mask |= target === 'u' ? 0o4700 : target === 'g' ? 0o2070 : 0o1007
      }
      mode = (mode & ~mask) | (bits & mask)
    }
  }
  return mode & 0o7777
}

/** printfの最小実装（%s / %d / %% と書式中の \n \t \\ に対応、引数が余れば繰り返す）。 */
function formatPrintf(format: string, args: string[]): string {
  const unescape = (s: string) =>
    s.replace(/\\(n|t|r|\\)/g, (_m, c: string) =>
      c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : '\\'
    )
  let out = ''
  let argIndex = 0
  // 引数を消費する書式（%s / %d）が無い書式で引数が余ると、従来は
  // argIndexが進まず無限ループになった。消費が無い回で打ち切る。
  // 出力も上限で切る（巨大な繰り返しで固まらないため）
  const MAX_PRINTF_CHARS = 1024 * 1024
  do {
    const before = argIndex
    out += unescape(format).replace(/%([sd%])/g, (_m, spec: string) => {
      if (spec === '%') return '%'
      const arg = args[argIndex++] ?? ''
      return spec === 'd' ? String(Number.parseInt(arg, 10) || 0) : arg
    })
    if (argIndex === before) break
  } while (argIndex < args.length && out.length <= MAX_PRINTF_CHARS)
  return out.slice(0, MAX_PRINTF_CHARS)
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
 * バッククォート置換 `...` の終端（閉じバッククォートの次）を返す。
 * 見つからなければ-1。
 */
function scanBacktick(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '`') return i + 1
  }
  return -1
}

/**
 * $(...) / $((...)) の終端（対応する閉じ括弧の次）を返す。
 * クォート・バッククォート・入れ子を考慮する。見つからなければ-1。
 */
function scanDollarParen(text: string, start: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]
    if (quote != null) {
      if (c === '\\' && quote === '"') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '\\') {
      i++
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      continue
    }
    if (c === '`') {
      const end = scanBacktick(text, i)
      if (end === -1) return -1
      i = end - 1
      continue
    }
    if (c === '(') depth++
    else if (c === ')') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** ${...} の終端（対応する閉じ波括弧の次）を返す。見つからなければ-1。 */
function scanDollarBrace(text: string, start: number): number {
  let depth = 0
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '{') depth++
    else if (text[i] === '}') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/** globパターン（* ? [..]）を正規表現へ変換する。 */
function globToRegExp(pattern: string): RegExp {
  let out = '^'
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') out += '.*'
    else if (c === '?') out += '.'
    else if (c === '[') {
      let j = i + 1
      if (pattern[j] === '!' || pattern[j] === '^') j++
      if (pattern[j] === ']') j++
      while (j < pattern.length && pattern[j] !== ']') j++
      if (j >= pattern.length) {
        out += '\\['
      } else {
        let cls = pattern.slice(i + 1, j)
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`
        out += `[${cls.replace(/\\/g, '\\\\')}]`
        i = j
      }
    } else {
      out += c.replace(/[.+^${}()|\\]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

/**
 * クォート対応の簡易トークナイザ。
 * 演算子（| > >> < && || ; ;; ( )）はクォート外では独立トークンにする。
 * 改行は文の区切り（;）として扱う。コマンド置換（`...` / $(...)）と
 * パラメータ展開（${...}）は単語の一部として丸ごと取り込む。
 * strict=trueではクォート・置換が閉じていない場合に
 * ShellSyntaxError（incomplete）を投げる（複数行入力の判定用）。
 */
function parseTokens(line: string, strict = false): Token[] {
  const tokens: Token[] = []
  let current = ''
  let quote: string | null = null
  let started = false
  let expand = true
  let quoted = false
  const flush = () => {
    if (started || current !== '') tokens.push({ text: current, expand, quoted })
    current = ''
    started = false
    expand = true
    quoted = false
  }
  const pushOp = (op: string) => {
    flush()
    tokens.push({ text: op, op, expand: false })
  }
  // コマンド置換・パラメータ展開を単語の一部として取り込む。
  // 取り込んだらtrue（iは終端の次を指すよう進める）
  const consumeSubst = (i: number): number => {
    const c = line[i]
    let end = -1
    if (c === '`') end = scanBacktick(line, i)
    else if (c === '$' && line[i + 1] === '(') end = scanDollarParen(line, i)
    else if (c === '$' && line[i + 1] === '{') end = scanDollarBrace(line, i)
    else return -1
    if (end === -1) {
      if (strict) throw new ShellSyntaxError('unterminated substitution', true)
      return -1
    }
    current += line.slice(i, end)
    started = true
    return end
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote != null) {
      if (c === quote) quote = null
      else if (
        quote === '"' &&
        (c === '`' || (c === '$' && (line[i + 1] === '(' || line[i + 1] === '{')))
      ) {
        const end = consumeSubst(i)
        if (end !== -1) i = end - 1
        else current += c
      } else if (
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
      quoted = true
      if (c === "'") expand = false
    } else if (
      c === '`' ||
      (c === '$' && (line[i + 1] === '(' || line[i + 1] === '{'))
    ) {
      const end = consumeSubst(i)
      if (end !== -1) i = end - 1
      else {
        current += c
        started = true
      }
    } else if (c === '\\' && i + 1 < line.length) {
      if (line[i + 1] === '\n') {
        i++ // 行継続
      } else {
        current += line[++i]
        started = true
      }
    } else if (c === '\n') {
      pushOp(';')
    } else if (c === '(' || c === ')') {
      pushOp(c)
    } else if (c === '>' || c === '<' || c === ';') {
      // 1> / 2> / 2>> はfdリダイレクト（直前の1文字が数字だけのとき）
      const fd = c === '>' && (current === '1' || current === '2') ? current : null
      if (fd != null) {
        current = ''
        started = false
      }
      if (c === ';' && line[i + 1] === ';') {
        pushOp(';;')
        i++
        // ;& / ;;&（caseのフォールスルー）は ;; として扱う
        if (line[i + 1] === '&') i++
      } else if (c === '>' && line[i + 1] === '&' && (line[i + 2] === '1' || line[i + 2] === '2')) {
        // 2>&1 / 1>&2 / >&2（fd複製）
        pushOp(`${fd ?? '1'}>&${line[i + 2]}`)
        i += 2
      } else if (c === '>' && line[i + 1] === '>') {
        pushOp(fd === '2' ? '2>>' : '>>')
        i++
      } else if (c === '<' && line[i + 1] === '<') {
        // ヒアドキュメントは未対応。<< をそのまま演算子にする
        pushOp('<<')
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
    } else if (
      c === '&' &&
      !(line[i + 1] === '>' && current === '' && !started)
    ) {
      // 単独 &（バックグラウンド実行）。&& は上の分岐で処理済み
      pushOp('&')
    } else if (c === '&' && line[i + 1] === '>' && current === '' && !started) {
      // &> / &>>（stdout+stderr両方をファイルへ）
      if (line[i + 2] === '>') {
        pushOp('&>>')
        i += 2
      } else {
        pushOp('&>')
        i++
      }
    } else if (c === '#' && current === '' && !started) {
      // コメント（行末まで）。改行自体は文区切りとして残す
      while (i < line.length && line[i] !== '\n') i++
      i--
    } else if (/\s/.test(c)) {
      flush()
    } else {
      current += c
      started = true
    }
  }
  if (quote != null && strict) {
    throw new ShellSyntaxError('unterminated quote', true)
  }
  flush()
  return tokens
}

/**
 * 複合コマンド対応のパーサ。トークン列から構文木を作る。
 * 対応: if/elif/else/fi、while/until/do/done、for/in/do/done、
 * case/in/esac、{ ...; }、( ... )、! 否定、&& || ; の連結。
 */
class ShellParser {
  private pos = 0

  constructor(private tokens: Token[]) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++]
  }

  private isWord(token: Token | undefined, word: string): boolean {
    return token != null && token.op == null && token.text === word && !token.quoted
  }

  private skipSeparators(): void {
    while (this.peek()?.op === ';') this.pos++
  }

  /** 期待するキーワードを消費する。無ければ構文エラー（EOFならincomplete）。 */
  private expectWord(word: string): void {
    const token = this.peek()
    if (token == null) {
      throw new ShellSyntaxError(`expected '${word}'`, true)
    }
    if (!this.isWord(token, word)) {
      throw new ShellSyntaxError(`expected '${word}', got '${token.text}'`)
    }
    this.pos++
  }

  parseTop(): ShellNode {
    const node = this.parseList(new Set(), new Set())
    const rest = this.peek()
    if (rest != null) {
      throw new ShellSyntaxError(`unexpected '${rest.text}'`)
    }
    return node
  }

  /**
   * 文の並び。stopWords（then/do/fi等）かstopOps（;; や )）の手前で止まる。
   */
  private parseList(stopWords: Set<string>, stopOps: Set<string>): ShellNode {
    const items: { op: string | null; node: ShellNode }[] = []
    let pendingOp: string | null = null
    for (;;) {
      this.skipSeparators()
      const token = this.peek()
      if (token == null) break
      if (token.op != null && stopOps.has(token.op)) break
      if (token.op == null && stopWords.has(token.text) && !token.quoted) break
      if (token.op === ';;' || token.op === ')') break
      const startPos = this.pos
      const node = this.parseAndOr(stopWords, stopOps)
      const text = this.tokens
        .slice(startPos, this.pos)
        .map((t) => t.text)
        .join(' ')
      const item: {
        op: string | null
        node: ShellNode
        background?: boolean
        text?: string
      } = { op: pendingOp, node, text }
      items.push(item)
      pendingOp = null
      // && / || の連結はparseAndOr内で処理済み。ここでは ; と & を見る
      const sep = this.peek()
      if (sep?.op === '&') {
        item.background = true
        this.pos++
        continue
      }
      if (sep?.op === ';') {
        this.pos++
        continue
      }
      if (sep == null) break
      if (sep.op != null && stopOps.has(sep.op)) break
      if (sep.op == null && stopWords.has(sep.text) && !sep.quoted) break
      if (sep.op === ';;' || sep.op === ')') break
      throw new ShellSyntaxError(`unexpected '${sep.text}'`)
    }
    return { kind: 'list', items }
  }

  private parseAndOr(stopWords: Set<string>, stopOps: Set<string>): ShellNode {
    const items: { op: string | null; node: ShellNode }[] = [
      { op: null, node: this.parseCommand(stopWords, stopOps) }
    ]
    for (;;) {
      const token = this.peek()
      if (token?.op !== '&&' && token?.op !== '||') break
      const op = token.op
      this.pos++
      this.skipSeparators()
      if (this.peek() == null) {
        throw new ShellSyntaxError(`expected command after '${op}'`, true)
      }
      items.push({ op, node: this.parseCommand(stopWords, stopOps) })
    }
    return items.length === 1 ? items[0].node : { kind: 'list', items }
  }

  private parseCommand(stopWords: Set<string>, stopOps: Set<string>): ShellNode {
    const token = this.peek()
    if (token == null) throw new ShellSyntaxError('expected command', true)
    if (this.isWord(token, '!')) {
      this.pos++
      return { kind: 'not', node: this.parseCommand(stopWords, stopOps) }
    }
    if (this.isWord(token, 'if')) return this.parseIf()
    if (this.isWord(token, 'while') || this.isWord(token, 'until')) {
      return this.parseWhile()
    }
    if (this.isWord(token, 'for')) return this.parseFor()
    if (this.isWord(token, 'case')) return this.parseCase()
    if (this.isWord(token, '{')) {
      this.pos++
      const body = this.parseList(new Set(['}']), stopOps)
      this.expectWord('}')
      return body
    }
    if (token.op === '(') {
      this.pos++
      const body = this.parseList(new Set(), new Set([')']))
      if (this.peek()?.op !== ')') {
        throw new ShellSyntaxError("expected ')'", this.peek() == null)
      }
      this.pos++
      return { kind: 'subshell', body }
    }
    // 単純コマンド: ; ;; && || ) の手前まで（| とリダイレクト含む）
    const tokens: Token[] = []
    for (;;) {
      const t = this.peek()
      if (t == null) break
      if (
        t.op === ';' ||
        t.op === ';;' ||
        t.op === '&&' ||
        t.op === '||' ||
        t.op === '&' ||
        t.op === ')'
      ) {
        break
      }
      tokens.push(t)
      this.pos++
    }
    if (tokens.length === 0) {
      throw new ShellSyntaxError(`unexpected '${token.text}'`)
    }
    return { kind: 'pipeline', tokens }
  }

  private parseIf(): ShellNode {
    this.expectWord('if')
    const branches: { cond: ShellNode; body: ShellNode }[] = []
    let cond = this.parseList(new Set(['then']), new Set())
    this.expectWord('then')
    let body = this.parseList(new Set(['elif', 'else', 'fi']), new Set())
    branches.push({ cond, body })
    while (this.isWord(this.peek(), 'elif')) {
      this.pos++
      cond = this.parseList(new Set(['then']), new Set())
      this.expectWord('then')
      body = this.parseList(new Set(['elif', 'else', 'fi']), new Set())
      branches.push({ cond, body })
    }
    let elseBody: ShellNode | null = null
    if (this.isWord(this.peek(), 'else')) {
      this.pos++
      elseBody = this.parseList(new Set(['fi']), new Set())
    }
    this.expectWord('fi')
    return { kind: 'if', branches, elseBody }
  }

  private parseWhile(): ShellNode {
    const until = this.isWord(this.peek(), 'until')
    this.pos++
    const cond = this.parseList(new Set(['do']), new Set())
    this.expectWord('do')
    const body = this.parseList(new Set(['done']), new Set())
    this.expectWord('done')
    return { kind: 'while', until, cond, body }
  }

  private parseFor(): ShellNode {
    this.expectWord('for')
    const nameToken = this.next()
    if (nameToken == null) throw new ShellSyntaxError('expected variable name', true)
    if (nameToken.op != null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameToken.text)) {
      throw new ShellSyntaxError(`bad variable name '${nameToken.text}'`)
    }
    this.skipSeparators()
    let words: Token[] | null = null
    if (this.isWord(this.peek(), 'in')) {
      this.pos++
      words = []
      for (;;) {
        const t = this.peek()
        if (t == null) throw new ShellSyntaxError("expected 'do'", true)
        if (t.op === ';') break
        if (this.isWord(t, 'do') && words.length > 0) break
        if (t.op != null) throw new ShellSyntaxError(`unexpected '${t.text}'`)
        words.push(t)
        this.pos++
      }
      this.skipSeparators()
    }
    this.expectWord('do')
    const body = this.parseList(new Set(['done']), new Set())
    this.expectWord('done')
    return { kind: 'for', name: nameToken.text, words, body }
  }

  private parseCase(): ShellNode {
    this.expectWord('case')
    const subject = this.next()
    if (subject == null) throw new ShellSyntaxError('expected case subject', true)
    if (subject.op != null) {
      throw new ShellSyntaxError(`unexpected '${subject.text}'`)
    }
    this.skipSeparators()
    if (this.isWord(this.peek(), 'in')) this.pos++
    const arms: { patterns: Token[]; body: ShellNode }[] = []
    for (;;) {
      this.skipSeparators()
      const token = this.peek()
      if (token == null) throw new ShellSyntaxError("expected 'esac'", true)
      if (this.isWord(token, 'esac')) {
        this.pos++
        break
      }
      if (token.op === '(') this.pos++
      const patterns: Token[] = []
      for (;;) {
        const pattern = this.next()
        if (pattern == null) throw new ShellSyntaxError('expected pattern', true)
        if (pattern.op != null) {
          throw new ShellSyntaxError(`unexpected '${pattern.text}'`)
        }
        patterns.push(pattern)
        if (this.peek()?.op === '|') {
          this.pos++
          continue
        }
        break
      }
      if (this.peek()?.op !== ')') {
        throw new ShellSyntaxError(
          "expected ')' after case pattern",
          this.peek() == null
        )
      }
      this.pos++
      const body = this.parseList(new Set(['esac']), new Set([';;']))
      arms.push({ patterns, body })
      if (this.peek()?.op === ';;') this.pos++
    }
    return { kind: 'case', subject, arms }
  }
}

/** スクリプト文字列を構文木へ変換する（strict: 未完はincompleteエラー）。 */
function parseShell(text: string): ShellNode {
  return new ShellParser(parseTokens(text, true)).parseTop()
}
