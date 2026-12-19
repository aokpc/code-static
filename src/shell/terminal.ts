import { t } from '../i18n'
import {
  SimpleTerminalBackend,
  SimpleTerminalProcess,
  type ITerminalChildProcess
} from '@codingame/monaco-vscode-terminal-service-override'
import * as vscode from 'vscode'
import {
  Shell,
  dispatchExternalCommand,
  highlightShellLine,
  type RunningProcess,
  type ShellColorMode,
  type ShellIO
} from './shell'
import {
  adjustLineRedrawForResize,
  createLineRedrawState,
  lineRedrawSequence,
  resetLineRedraw
} from './line-redraw-core'

/** 文字の表示幅（東アジア全角=2、それ以外=1。結合文字は0）。 */
function charWidth(cp: number): number {
  if (cp === 0) return 0
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x2e80 && cp <= 0xa4cf) || // CJK部首・漢字・かな等
    (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul音節
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK互換漢字
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK互換形
    (cp >= 0xff00 && cp <= 0xff60) || // 全角形
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff) || // 絵文字
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  if (cp >= 0x300 && cp <= 0x36f) return 0 // 結合ダイアクリティカル
  return 1
}

function displayWidth(text: string): number {
  let width = 0
  for (const ch of text) width += charWidth(ch.codePointAt(0) ?? 0)
  return width
}

/** カーソルを1コードポイント分動かす先のindex。 */
function stepIndex(text: string, index: number, delta: 1 | -1): number {
  if (delta > 0) {
    if (index >= text.length) return text.length
    const cp = text.codePointAt(index) ?? 0
    return index + (cp > 0xffff ? 2 : 1)
  }
  if (index <= 0) return 0
  const prev = text.charCodeAt(index - 1)
  // サロゲートペアの下位なら2つ戻る
  return prev >= 0xdc00 && prev <= 0xdfff && index >= 2 ? index - 2 : index - 1
}
import { BASHRC_PATH, BASH_HISTORY_PATH, REAL_WORKSPACE_DIR, shellFileSystem } from '../core/vfs'

/**
 * シェル内蔵拡張の有効状態。既定ターミナルバックエンドはworkbench初期化前に
 * サービスとして登録されるため拡張として外せず、このフラグで無効化を反映する。
 */
let shellEnabled = true
export function setShellEnabled(enabled: boolean): void {
  shellEnabled = enabled
}
export function isShellEnabled(): boolean {
  return shellEnabled
}

const banner = (): string => t('shell.banner')

/** 生成済みセッション（シェル拡張の無効化時に全て止める） */
/** コマンド履歴の保持上限（メモリ・~/.bash_history共通）。 */
const MAX_HISTORY_LINES = 1000

const activeSessions = new Set<{ dispose(): void }>()

export function disposeAllShellSessions(): void {
  for (const session of [...activeSessions]) session.dispose()
}

/**
 * 共有ターミナル（共同編集）用の出力タップと入力注入。
 * 出力タップは全シェルセッションの書き込みを受ける（ANSI含む生データ）。
 * 入力注入は最も最近に作られたセッションへ届ける。
 */
let outputTap: ((data: string) => void) | null = null
const liveSessions: ShellSession[] = []

export function setTerminalOutputTap(
  tap: ((data: string) => void) | null
): void {
  outputTap = tap
}

export function injectTerminalInput(data: string): boolean {
  const target = liveSessions[liveSessions.length - 1]
  if (target == null) return false
  target.input(data)
  return true
}

export function hasLiveShellSession(): boolean {
  return liveSessions.length > 0
}

/**
 * シェル統合（VSCode TerminalShellExecution相当）の実行記録。
 * コマンド行・開始時cwd・出力チャンク・終了コードを保持し、
 * 出力と終了を購読できる。出力は開始から全て保持するため、
 * read()相当の購読が遅れても取りこぼさない。
 */
export class ShellCommandExecution {
  readonly output: string[] = []
  exitCode: number | undefined = undefined
  ended = false
  private outputListeners = new Set<(data: string) => void>()
  private endListeners = new Set<(exitCode: number | undefined) => void>()

  constructor(
    readonly commandLine: string,
    readonly cwd: string,
    /** Node拡張ホストが同一性保持に使うクライアント発行ID */
    readonly clientId?: string
  ) {}

  appendOutput(data: string): void {
    if (data === '' || this.ended) return
    this.output.push(data)
    for (const listener of [...this.outputListeners]) {
      try {
        listener(data)
      } catch {
        // 購読側の失敗でシェルを止めない
      }
    }
  }

  onOutput(listener: (data: string) => void): { dispose(): void } {
    this.outputListeners.add(listener)
    return { dispose: () => this.outputListeners.delete(listener) }
  }

  onEnd(
    listener: (exitCode: number | undefined) => void
  ): { dispose(): void } {
    if (this.ended) {
      listener(this.exitCode)
      return { dispose: () => {} }
    }
    this.endListeners.add(listener)
    return { dispose: () => this.endListeners.delete(listener) }
  }

  finish(exitCode: number | undefined): void {
    if (this.ended) return
    this.ended = true
    this.exitCode = exitCode
    for (const listener of [...this.endListeners]) {
      try {
        listener(exitCode)
      } catch {
        // 購読側の失敗でシェルを止めない
      }
    }
    this.endListeners.clear()
    this.outputListeners.clear()
  }
}

export interface ShellSessionOptions {
  cwd?: string
  env?: Record<string, string | null | undefined>
}

/** 行編集つきのシェルセッション。疑似ターミナルとTerminalBackendで共有する。 */
class ShellSession {
  private shell = new Shell(shellFileSystem, dispatchExternalCommand)
  private line = ''
  /** line内のカーソル位置（文字列index） */
  private cursor = 0
  private history: string[] = []
  private historyIndex = -1
  /** 履歴を遡る前の打ちかけ行（↓で戻る用） */
  private historyStash = ''
  private running = false
  /** 実行中プロセス（clang/python/wasm等）。入力行とCtrl+C/Dを届ける。 */
  private process: RunningProcess | null = null
  /** 実行中プロセスへの入力行バッファ（cooked mode相当） */
  private stdinLine = ''
  private stdinCursor = 0
  /** 組み込みコマンドのreadLine待ち */
  private pendingReadLine: {
    resolve: (line: string | null) => void
    reject: (e: Error) => void
  } | null = null
  /** プロセス登録前に打たれた入力行（起動待ちの間に失わないよう保持する） */
  private queuedStdin: string[] = []
  /** type-aheadで先行入力された次のコマンド行 */
  private pendingCommands: string[] = []
  /** ターミナルの現在の寸法（winsize相当。TUIへCOLUMNS/LINESで渡す） */
  private dimensions: { cols: number; rows: number } | null = null
  /** 入力行再描画の状態（折り返し行数。line-redraw-core参照） */
  private redrawState = createLineRedrawState()
  /**
   * TUI raw入力中か。trueの間は行編集・エコーをせず、キー入力を
   * そのまま実行中プロセスへ送る（Ctrl+Cもバイトとして届く）。
   * 切り替えは代替画面の出入りを見てtools側が行う。
   */
  private rawInput = false
  /** 初期プロンプト表示済みか（既知コマンド更新時の再描画可否判定用） */
  private started = false
  private startCalled = false
  private disposed = false
  /** シェル統合: コマンド開始・終了の購読者 */
  private commandStartListeners = new Set<
    (execution: ShellCommandExecution) => void
  >()
  private commandEndListeners = new Set<
    (execution: ShellCommandExecution, exitCode: number | undefined) => void
  >()
  /** 実行中のコマンド記録（シェル統合の出力捕捉先） */
  private currentExecution: ShellCommandExecution | null = null
  /** executeCommandLineで投入され、実行待ちのコマンド */
  private queuedExecutions: ShellCommandExecution[] = []

  get cwd(): string {
    return this.shell.cwd
  }

  get isRunning(): boolean {
    return this.running
  }

  onCommandStart(
    listener: (execution: ShellCommandExecution) => void
  ): { dispose(): void } {
    this.commandStartListeners.add(listener)
    return { dispose: () => this.commandStartListeners.delete(listener) }
  }

  onCommandEnd(
    listener: (
      execution: ShellCommandExecution,
      exitCode: number | undefined
    ) => void
  ): { dispose(): void } {
    this.commandEndListeners.add(listener)
    return { dispose: () => this.commandEndListeners.delete(listener) }
  }

  /**
   * シェル統合のexecuteCommand相当。コマンド行をターミナルへ表示して
   * 実行し、実行記録を即座に返す。起動前・実行中は順番待ちにする
   * （VSCodeは実行中だと^Cで割り込むが、連続投入で前のコマンドを
   * 殺さないよう、ここでは直列に実行する）。
   */
  executeCommandLine(
    commandLine: string,
    clientId?: string
  ): ShellCommandExecution {
    const execution = new ShellCommandExecution(
      commandLine,
      this.shell.cwd,
      clientId
    )
    if (this.disposed) {
      execution.finish(undefined)
      return execution
    }
    this.queuedExecutions.push(execution)
    this.pumpQueuedExecutions()
    return execution
  }

  private pumpQueuedExecutions(): void {
    if (!this.started || this.running || this.disposed) return
    const execution = this.queuedExecutions.shift()
    if (execution == null) return
    // 打ちかけの入力行は捨て、コマンド行を表示してから実行する
    this.line = execution.commandLine
    this.cursor = this.line.length
    this.redrawLine()
    this.write('\r\n')
    resetLineRedraw(this.redrawState)
    void this.runLine(execution)
  }

  private finishExecution(
    execution: ShellCommandExecution,
    exitCode: number | undefined
  ): void {
    if (this.currentExecution === execution) this.currentExecution = null
    execution.finish(exitCode)
    for (const listener of [...this.commandEndListeners]) {
      try {
        listener(execution, exitCode)
      } catch {
        // 購読側の失敗でシェルを止めない
      }
    }
  }

  setDimensions(cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return
    const colsChanged = this.dimensions != null && this.dimensions.cols !== cols
    this.dimensions = { cols, rows }
    if (colsChanged && this.started && !this.running && this.line !== '') {
      // xtermのリフローで折り返し位置が変わるため、カーソル行を
      // 新しい横幅で再計算してから描き直す
      adjustLineRedrawForResize(this.redrawState, cols)
      this.redrawLine()
    }
  }

  /**
   * TUI raw入力の切替。解除時は代替画面・括弧付き貼り付け・
   * アプリケーションカーソルキー・カーソル非表示を念のため戻す
   * （ゲストが異常終了して戻し忘れた場合の復元）。
   */
  private setRawInput(raw: boolean): void {
    if (this.rawInput === raw) return
    this.rawInput = raw
    if (!raw) {
      this.stdinLine = ''
      this.stdinCursor = 0
      this.write('\x1b[?1049l\x1b[?2004l\x1b[?1l\x1b>\x1b[?25h')
    }
  }

  constructor(
    private writeRaw: (data: string) => void,
    options?: ShellSessionOptions
  ) {
    if (options?.cwd) {
      this.shell.cwd = options.cwd
      this.shell.env.PWD = options.cwd
    }
    if (options?.env) {
      for (const [key, value] of Object.entries(options.env)) {
        if (value == null) delete this.shell.env[key]
        else this.shell.env[key] = value
      }
    }
    activeSessions.add(this)
    liveSessions.push(this)
    // rootfs/PATHの既知コマンド一覧が更新されたら入力行の色を直す
    this.shell.onKnownCommandsChanged = () => {
      if (this.started && !this.running) this.redrawLine()
    }
  }

  private write(data: string): void {
    this.writeRaw(data)
    outputTap?.(data)
  }

  start(): void {
    if (this.startCalled || this.disposed) return
    this.startCalled = true
    this.applyColorSetting()
    // rootfs/PATHの既知コマンドを先読みして、打ち始めから色が合うようにする
    void this.shell.refreshPathCommands(true)
    void this.init()
  }

  /** ~/.bash_history を読み込み、~/.bashrc を実行してからプロンプトを出す。 */
  private async init(): Promise<void> {
    try {
      const historyText = await shellFileSystem.read(BASH_HISTORY_PATH)
      if (this.disposed) return
      const lines = historyText.split('\n').filter((l) => l.trim() !== '')
      // 連続する同一コマンドは1件に潰す（HISTCONTROL=ignoredups相当）
      const deduped = lines.filter((l, i) => i === 0 || l !== lines[i - 1])
      this.history = deduped.slice(-MAX_HISTORY_LINES)
      // ファイル自体も際限なく育たないよう、大きすぎるか連続重複があれば書き直す
      if (lines.length > MAX_HISTORY_LINES * 2 || deduped.length !== lines.length) {
        void shellFileSystem
          .write(BASH_HISTORY_PATH, this.history.join('\n') + '\n', false)
          .catch(() => {})
      }
    } catch {
      // 履歴が無ければ空で開始
    }
    const io: ShellIO = {
      write: (text) => this.write(text.replace(/\r?\n/g, '\r\n')),
      writeErr: (text) => this.write(text.replace(/\r?\n/g, '\r\n')),
      clear: () => this.write('\x1b[2J\x1b[H'),
      attachProcess: () => {},
      readLine: async () => null,
      writeRaw: (text) => this.write(text),
      setRawInput: (raw) => this.setRawInput(raw),
      terminalSize: () => this.dimensions
    }
    try {
      const rc = await shellFileSystem.read(BASHRC_PATH)
      if (this.disposed) return
      await this.shell.execScript(rc, io)
    } catch {
      // .bashrc が無ければ何もしない
    }
    if (this.disposed) return
    this.started = true
    this.write(banner() + this.shell.prompt())
    resetLineRedraw(this.redrawState)
    if (this.line !== '') this.redrawLine()
    this.pumpQueuedExecutions()
  }

  /** 設定 code-static.shell.color をシェルへ反映する。 */
  private applyColorSetting(): void {
    let mode = 'auto'
    try {
      // 既定ターミナルはworkbench初期化中に作られることがあり、
      // その時点ではvscode APIがまだ使えない（既定値で進める）
      mode = vscode.workspace
        .getConfiguration('code-static.shell')
        .get<string>('color', 'auto')
    } catch {
      mode = 'auto'
    }
    this.shell.colorMode = (
      mode === 'always' || mode === 'never' ? mode : 'auto'
    ) as ShellColorMode
  }

  /** 拡張無効化時の後始末: 実行中プロセスを割り込み、入力待ちを解放する。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    // シェル統合の読み取りがぶら下がらないよう実行中・待ちを終了させる
    if (this.currentExecution != null) {
      this.finishExecution(this.currentExecution, undefined)
    }
    for (const execution of this.queuedExecutions.splice(0)) {
      this.finishExecution(execution, undefined)
    }
    activeSessions.delete(this)
    const index = liveSessions.indexOf(this)
    if (index >= 0) liveSessions.splice(index, 1)
    this.process?.interrupt()
    if (this.pendingReadLine != null) {
      const pending = this.pendingReadLine
      this.pendingReadLine = null
      const error = new Error('interrupted')
      error.name = 'AbortError'
      pending.reject(error)
    }
  }

  input(data: string): void {
    if (this.disposed) return
    if (this.running && this.rawInput) {
      // TUI rawモード: 矢印キー・制御文字・貼り付けをそのままゲストへ。
      // Ctrl+Cも割り込みではなくバイトとして届く（nanoの^C等）。
      // 強制終了はターミナルを閉じる操作で行う
      this.process?.writeStdin(data)
      return
    }
    let i = 0
    while (i < data.length) {
      const c = data[i]
      if (c === '\x1b') {
        i += this.inputEscape(data.slice(i))
        continue
      }
      const cp = data.codePointAt(i) ?? 0
      const ch = String.fromCodePoint(cp)
      i += ch.length
      if (this.running) this.inputWhileRunning(ch)
      else this.inputWhileIdle(ch)
    }
  }

  /** エスケープシーケンスを処理し、消費した長さを返す。 */
  private inputEscape(rest: string): number {
    // CSI: ESC [ params final(@-~)
    if (rest[1] === '[') {
      let j = 2
      while (j < rest.length && !(rest[j] >= '@' && rest[j] <= '~')) j++
      if (j >= rest.length) return rest.length
      const params = rest.slice(2, j)
      const final = rest[j]
      this.handleCsi(params, final)
      return j + 1
    }
    // SS3: ESC O X（矢印・Home/Endの別形式）
    if (rest[1] === 'O' && rest.length >= 3) {
      this.handleCsi('', rest[2])
      return 3
    }
    // Alt+キー
    if (rest.length >= 2) {
      const key = rest[1]
      if (!this.running) {
        if (key === 'b') this.moveWord(-1)
        else if (key === 'f') this.moveWord(1)
        else if (key === 'd') this.killWordForward()
        else if (key === '\x7f') this.killWordBackward()
      }
      return 2
    }
    return 1
  }

  private handleCsi(params: string, final: string): void {
    const parts = params.split(';').map((n) => Number.parseInt(n, 10) || 0)
    const modifier = parts[1] ?? 0
    const ctrl = modifier >= 5 // 5=Ctrl, 6=Shift+Ctrl, 7=Alt+Ctrl, 8=全部
    if (this.running) {
      // 実行中はstdin行の左右移動とDeleteだけ受ける（履歴は無効）
      if (final === 'D') this.moveStdinCursor(-1)
      else if (final === 'C') this.moveStdinCursor(1)
      else if (final === 'H') this.moveStdinCursorTo(0)
      else if (final === 'F') this.moveStdinCursorTo(this.stdinLine.length)
      else if (final === '~' && parts[0] === 3) this.deleteStdinChar()
      return
    }
    switch (final) {
      case 'A':
        this.recallHistory(1)
        break
      case 'B':
        this.recallHistory(-1)
        break
      case 'C':
        if (ctrl) this.moveWord(1)
        else this.moveCursor(1)
        break
      case 'D':
        if (ctrl) this.moveWord(-1)
        else this.moveCursor(-1)
        break
      case 'H':
        this.moveCursorTo(0)
        break
      case 'F':
        this.moveCursorTo(this.line.length)
        break
      case '~':
        if (parts[0] === 1 || parts[0] === 7) this.moveCursorTo(0)
        else if (parts[0] === 4 || parts[0] === 8) this.moveCursorTo(this.line.length)
        else if (parts[0] === 3) this.deleteChar()
        break
      default:
        break
    }
  }

  /**
   * プロンプト＋ハイライト済み入力行を再描画し、カーソル位置へ戻す。
   * 横幅を超えて折り返した行でも複製されないよう、折り返し行数を
   * 数えてプロンプト先頭行まで戻ってから描き直す（line-redraw-core）。
   */
  private redrawLine(): void {
    const rendered = this.shell.colorEnabled()
      ? highlightShellLine(this.line, (name) => this.shell.isExternalCommand(name))
      : this.line
    const promptWidths = [...this.shell.promptPlain()].map((ch) =>
      charWidth(ch.codePointAt(0) ?? 0)
    )
    const lineWidths = [...this.line].map((ch) =>
      charWidth(ch.codePointAt(0) ?? 0)
    )
    this.write(
      lineRedrawSequence(this.redrawState, {
        cols: this.dimensions?.cols ?? 80,
        prompt: this.shell.prompt(),
        rendered,
        widths: [...promptWidths, ...lineWidths],
        cursorCount:
          promptWidths.length + [...this.line.slice(0, this.cursor)].length
      })
    )
  }

  private moveCursor(delta: 1 | -1): void {
    this.cursor = stepIndex(this.line, this.cursor, delta)
    this.redrawLine()
  }

  private moveCursorTo(index: number): void {
    this.cursor = Math.max(0, Math.min(this.line.length, index))
    this.redrawLine()
  }

  private moveWord(delta: 1 | -1): void {
    let i = this.cursor
    if (delta < 0) {
      while (i > 0 && /\s/.test(this.line[i - 1])) i--
      while (i > 0 && !/\s/.test(this.line[i - 1])) i--
    } else {
      while (i < this.line.length && /\s/.test(this.line[i])) i++
      while (i < this.line.length && !/\s/.test(this.line[i])) i++
    }
    this.moveCursorTo(i)
  }

  private deleteChar(): void {
    if (this.cursor >= this.line.length) return
    const next = stepIndex(this.line, this.cursor, 1)
    this.line = this.line.slice(0, this.cursor) + this.line.slice(next)
    this.redrawLine()
  }

  private killWordBackward(): void {
    const before = this.cursor
    let i = this.cursor
    while (i > 0 && /\s/.test(this.line[i - 1])) i--
    while (i > 0 && !/\s/.test(this.line[i - 1])) i--
    this.line = this.line.slice(0, i) + this.line.slice(before)
    this.cursor = i
    this.redrawLine()
  }

  private killWordForward(): void {
    let i = this.cursor
    while (i < this.line.length && /\s/.test(this.line[i])) i++
    while (i < this.line.length && !/\s/.test(this.line[i])) i++
    this.line = this.line.slice(0, this.cursor) + this.line.slice(i)
    this.redrawLine()
  }

  private inputWhileIdle(c: string): void {
    if (c === '\r' || c === '\n') {
      this.cursor = this.line.length
      this.redrawLine()
      this.write('\r\n')
      resetLineRedraw(this.redrawState)
      void this.runLine()
    } else if (c === '\x7f' || c === '\b') {
      if (this.cursor > 0) {
        const prev = stepIndex(this.line, this.cursor, -1)
        this.line = this.line.slice(0, prev) + this.line.slice(this.cursor)
        this.cursor = prev
        this.redrawLine()
      }
    } else if (c === '\x03') {
      // Ctrl+C（折り返し行の途中からでも行末へ移ってから改行する）
      this.cursor = this.line.length
      this.redrawLine()
      this.line = ''
      this.cursor = 0
      this.historyIndex = -1
      this.write('^C\r\n' + this.shell.prompt())
      resetLineRedraw(this.redrawState)
    } else if (c === '\x01') {
      this.moveCursorTo(0) // Ctrl+A
    } else if (c === '\x05') {
      this.moveCursorTo(this.line.length) // Ctrl+E
    } else if (c === '\x0b') {
      // Ctrl+K: カーソル以降を削除
      this.line = this.line.slice(0, this.cursor)
      this.redrawLine()
    } else if (c === '\x15') {
      // Ctrl+U: 行全体を削除
      this.line = ''
      this.cursor = 0
      this.redrawLine()
    } else if (c === '\x17') {
      this.killWordBackward() // Ctrl+W
    } else if (c === '\x04') {
      // Ctrl+D: 行があればカーソル位置の文字を削除、空なら何もしない
      this.deleteChar()
    } else if (c === '\x0c') {
      // Ctrl+L
      this.write('\x1b[2J\x1b[H')
      resetLineRedraw(this.redrawState)
      this.redrawLine()
    } else if (c >= ' ') {
      this.line =
        this.line.slice(0, this.cursor) + c + this.line.slice(this.cursor)
      this.cursor += c.length
      this.redrawLine()
    }
  }

  /** 実行中stdin行のカーソル移動（増分描画）。 */
  private moveStdinCursor(delta: 1 | -1): void {
    const next = stepIndex(this.stdinLine, this.stdinCursor, delta)
    if (next === this.stdinCursor) return
    const moved =
      delta < 0
        ? this.stdinLine.slice(next, this.stdinCursor)
        : this.stdinLine.slice(this.stdinCursor, next)
    const width = displayWidth(moved)
    if (width > 0) this.write(delta < 0 ? `\x1b[${width}D` : `\x1b[${width}C`)
    this.stdinCursor = next
  }

  private moveStdinCursorTo(index: number): void {
    const target = Math.max(0, Math.min(this.stdinLine.length, index))
    while (this.stdinCursor < target) this.moveStdinCursor(1)
    while (this.stdinCursor > target) this.moveStdinCursor(-1)
  }

  /** カーソル以降を再描画してカーソル位置へ戻す（stdin行用）。 */
  private redrawStdinSuffix(): void {
    const suffix = this.stdinLine.slice(this.stdinCursor)
    this.write(suffix + ' \x1b[K')
    const back = displayWidth(suffix) + 1
    this.write(`\x1b[${back}D`)
  }

  private deleteStdinChar(): void {
    if (this.stdinCursor >= this.stdinLine.length) return
    const next = stepIndex(this.stdinLine, this.stdinCursor, 1)
    this.stdinLine =
      this.stdinLine.slice(0, this.stdinCursor) + this.stdinLine.slice(next)
    this.redrawStdinSuffix()
  }

  /** 実行中: 入力行をプロセスへ、Ctrl+Cは割り込み、Ctrl+DはEOF。 */
  private inputWhileRunning(c: string): void {
    if (c === '\x03') {
      // Ctrl+C
      this.write('^C\r\n')
      this.stdinLine = ''
      this.stdinCursor = 0
      if (this.pendingReadLine != null) {
        const pending = this.pendingReadLine
        this.pendingReadLine = null
        const error = new Error('interrupted')
        error.name = 'AbortError'
        pending.reject(error)
      }
      this.process?.interrupt()
      return
    }
    if (c === '\x04') {
      // Ctrl+D: EOF（入力途中の行があれば先に送る）
      if (this.stdinLine !== '') {
        this.deliverStdinLine(false)
      } else if (this.pendingReadLine != null) {
        const pending = this.pendingReadLine
        this.pendingReadLine = null
        pending.resolve(null)
      } else {
        this.process?.closeStdin()
      }
      return
    }
    if (c === '\r' || c === '\n') {
      this.moveStdinCursorTo(this.stdinLine.length)
      this.write('\r\n')
      this.deliverStdinLine(true)
      return
    }
    if (c === '\x7f' || c === '\b') {
      if (this.stdinCursor > 0) {
        const prev = stepIndex(this.stdinLine, this.stdinCursor, -1)
        const width = displayWidth(this.stdinLine.slice(prev, this.stdinCursor))
        this.stdinLine =
          this.stdinLine.slice(0, prev) + this.stdinLine.slice(this.stdinCursor)
        this.stdinCursor = prev
        if (width > 0) this.write(`\x1b[${width}D`)
        this.redrawStdinSuffix()
      }
      return
    }
    if (c === '\x01') return this.moveStdinCursorTo(0)
    if (c === '\x05') return this.moveStdinCursorTo(this.stdinLine.length)
    if (c === '\x0b') {
      // Ctrl+K
      this.stdinLine = this.stdinLine.slice(0, this.stdinCursor)
      this.write('\x1b[K')
      return
    }
    if (c === '\x15') {
      // Ctrl+U
      this.moveStdinCursorTo(0)
      this.stdinLine = ''
      this.stdinCursor = 0
      this.write('\x1b[K')
      return
    }
    if (c === '\x0c') {
      this.write('\x1b[2J\x1b[H' + this.stdinLine)
      const back = displayWidth(this.stdinLine.slice(this.stdinCursor))
      if (back > 0) this.write(`\x1b[${back}D`)
      return
    }
    if (c >= ' ' || c === '\t') {
      this.stdinLine =
        this.stdinLine.slice(0, this.stdinCursor) +
        c +
        this.stdinLine.slice(this.stdinCursor)
      this.stdinCursor += c.length
      this.write(c)
      const suffix = this.stdinLine.slice(this.stdinCursor)
      if (suffix !== '') {
        this.write(suffix)
        const back = displayWidth(suffix)
        if (back > 0) this.write(`\x1b[${back}D`)
      }
    }
  }

  private deliverStdinLine(withNewline: boolean): void {
    const line = this.stdinLine
    this.stdinLine = ''
    this.stdinCursor = 0
    if (this.pendingReadLine != null) {
      const pending = this.pendingReadLine
      this.pendingReadLine = null
      pending.resolve(line)
    } else if (this.process != null) {
      this.process.writeStdin(withNewline ? line + '\n' : line)
    } else if (this.queuedStdin.length < 1000) {
      this.queuedStdin.push(withNewline ? line + '\n' : line)
    }
  }

  private recallHistory(delta: number): void {
    if (this.history.length === 0) return
    if (this.historyIndex === -1 && delta > 0) this.historyStash = this.line
    this.historyIndex = Math.min(
      this.history.length - 1,
      Math.max(-1, this.historyIndex + delta)
    )
    this.line =
      this.historyIndex === -1
        ? this.historyStash
        : this.history[this.history.length - 1 - this.historyIndex]
    this.cursor = this.line.length
    this.redrawLine()
  }

  private async runLine(
    prepared?: ShellCommandExecution
  ): Promise<void> {
    const line = prepared?.commandLine ?? this.line
    this.line = ''
    this.cursor = 0
    this.historyIndex = -1
    this.historyStash = ''
    this.applyColorSetting()
    // シェル統合の実行記録。手入力・sendText経由も同じ形で通知する
    const execution =
      prepared ?? new ShellCommandExecution(line, this.shell.cwd)
    this.currentExecution = execution
    for (const listener of [...this.commandStartListeners]) {
      try {
        listener(execution)
      } catch {
        // 購読側の失敗でシェルを止めない
      }
    }
    // 直前と同一コマンドの連続実行では履歴を増やさない（ignoredups相当）
    if (line.trim() !== '' && this.history[this.history.length - 1] !== line) {
      this.history.push(line)
      if (this.history.length > MAX_HISTORY_LINES) {
        this.history.splice(0, this.history.length - MAX_HISTORY_LINES)
      }
      // ~/.bash_history へ追記して永続化する（失敗してもシェルは止めない）
      void shellFileSystem.write(BASH_HISTORY_PATH, line + '\n', true).catch(() => {})
    }
    this.running = true
    const io: ShellIO = {
      write: (text) => {
        const data = text.replace(/\r?\n/g, '\r\n')
        execution.appendOutput(data)
        this.write(data)
      },
      writeErr: (text) => {
        const data = text.replace(/\r?\n/g, '\r\n')
        execution.appendOutput(data)
        this.write(data)
      },
      clear: () => this.write('\x1b[2J\x1b[H'),
      attachProcess: (proc) => {
        this.process = proc
        if (proc != null) {
          for (const queued of this.queuedStdin) proc.writeStdin(queued)
          this.queuedStdin = []
        }
      },
      readLine: () =>
        new Promise<string | null>((resolve, reject) => {
          if (this.disposed) {
            const error = new Error('interrupted')
            error.name = 'AbortError'
            reject(error)
            return
          }
          // 前の待ちを上書きして未解決のまま残さない
          if (this.pendingReadLine != null) {
            const error = new Error('interrupted')
            error.name = 'AbortError'
            this.pendingReadLine.reject(error)
          }
          this.pendingReadLine = { resolve, reject }
        }),
      writeRaw: (text) => {
        execution.appendOutput(text)
        this.write(text)
      },
      setRawInput: (raw) => this.setRawInput(raw),
      terminalSize: () => this.dimensions
    }
    try {
      await this.shell.exec(line, io)
    } catch (e) {
      const message = `${e instanceof Error ? e.message : String(e)}\r\n`
      execution.appendOutput(message)
      this.write(message)
    } finally {
      // シェル統合の終了通知（プロンプト再表示より前）。
      // 空行は終了コード不明として扱う（VSCodeの仕様に合わせる）
      this.finishExecution(
        execution,
        this.disposed || line.trim() === '' ? undefined : this.shell.lastExit
      )
      // TUIが異常終了した場合も端末状態を必ず戻す
      this.setRawInput(false)
      if (this.disposed) {
        this.running = false
        this.process = null
        this.pendingReadLine = null
        this.pendingCommands = []
        this.queuedStdin = []
        return
      }
      this.running = false
      this.process = null
      this.pendingReadLine = null
      // 実行中に先行入力された行は次のコマンドとして実行し、
      // 打ちかけの行はコマンドラインへ引き継ぐ（type-ahead）
      const queued = [...this.pendingCommands, ...this.queuedStdin]
      this.pendingCommands = []
      this.queuedStdin = []
      const ahead = this.stdinLine
      this.stdinLine = ''
      // dpkg install等でrootfs/PATHのコマンドが増減しているかもしれない
      void this.shell.refreshPathCommands(true)
      this.write(this.shell.prompt())
      resetLineRedraw(this.redrawState)
      if (queued.length > 0) {
        const [first, ...rest] = queued
        this.pendingCommands = rest
        const command = first.replace(/\n$/, '')
        // 入力時にエコー済みなので再表示しない
        this.line = command
        this.cursor = command.length
        void this.runLine()
      } else if (ahead !== '') {
        this.line = ahead
        this.cursor = ahead.length
        this.redrawLine()
        this.pumpQueuedExecutions()
      } else {
        this.pumpQueuedExecutions()
      }
    }
  }
}

/** カスタム拡張として登録する疑似ターミナル。 */
export class ShellPseudoterminal implements vscode.Pseudoterminal {
  private writeEmitter = new vscode.EventEmitter<string>()
  private closeEmitter = new vscode.EventEmitter<number | void>()
  private session: ShellSession

  onDidWrite = this.writeEmitter.event
  onDidClose = this.closeEmitter.event

  constructor(options?: ShellSessionOptions) {
    this.session = new ShellSession(
      (data) => this.writeEmitter.fire(data),
      options
    )
  }

  /** シェル統合: 現在の作業ディレクトリ */
  get cwd(): string {
    return this.session.cwd
  }

  get isRunning(): boolean {
    return this.session.isRunning
  }

  onCommandStart(
    listener: (execution: ShellCommandExecution) => void
  ): { dispose(): void } {
    return this.session.onCommandStart(listener)
  }

  onCommandEnd(
    listener: (
      execution: ShellCommandExecution,
      exitCode: number | undefined
    ) => void
  ): { dispose(): void } {
    return this.session.onCommandEnd(listener)
  }

  executeCommandLine(
    commandLine: string,
    clientId?: string
  ): ShellCommandExecution {
    return this.session.executeCommandLine(commandLine, clientId)
  }

  open(dimensions?: vscode.TerminalDimensions): void {
    if (dimensions != null) {
      this.session.setDimensions(dimensions.columns, dimensions.rows)
    }
    this.session.start()
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.session.setDimensions(dimensions.columns, dimensions.rows)
  }

  close(): void {
    this.session.dispose()
    this.writeEmitter.dispose()
    this.closeEmitter.dispose()
  }

  handleInput(data: string): void {
    this.session.input(data)
  }
}

/** 既定ターミナル用のバックエンド（プロファイル未選択時にもシェルが開く）。 */
export class ShellTerminalBackend extends SimpleTerminalBackend {
  override getDefaultSystemShell = async (): Promise<string> => 'code-static-shell'

  override createProcess = async (): Promise<ITerminalChildProcess> => {
    const dataEmitter = new vscode.EventEmitter<string>()
    const session = new ShellSession((data) => dataEmitter.fire(data))
    class ShellProcess extends SimpleTerminalProcess {
      async start(): Promise<undefined> {
        if (!shellEnabled) {
          dataEmitter.fire(
            t('shell.disabled')
          )
          return undefined
        }
        session.start()
        return undefined
      }
      override shutdown(): void {
        session.dispose()
      }
      override input(data: string): void {
        session.input(data)
      }
      override resize(cols: number, rows: number): void {
        session.setDimensions(cols, rows)
      }
      override clearBuffer(): void {}
      override sendSignal(): void {}
      // SimpleTerminalProcessの既定はundefinedを返し、workbench側の
      // cwd更新で「cwd is not a string」pageerrorになるため上書きする
      override refreshProperty = (async () => REAL_WORKSPACE_DIR) as never
    }
    return new ShellProcess(1, 1, REAL_WORKSPACE_DIR, dataEmitter.event)
  }
}

/**
 * ターミナルのコピー/ペーストコマンド。
 * monaco-vscode-apiのterminal contribはコマンド登録が削られており、
 * Cmd+C / Cmd+V（Mac）やCtrl+Shift+C/Vのキーバインドも無いため、
 * 内部サービス（ITerminalGroupService）経由で自前登録する。
 * キーバインドはシェル拡張のmanifest側で宣言する。
 */
export function registerTerminalClipboardCommands(
  api: typeof vscode
): vscode.Disposable[] {
  const activeInstance = async () => {
    const { getService, ITerminalGroupService } = await import(
      '@codingame/monaco-vscode-api/services'
    )
    const groupService = await getService(ITerminalGroupService)
    return groupService.activeInstance
  }
  return [
    api.commands.registerCommand(
      'workbench.action.terminal.copySelection',
      async () => {
        const instance = await activeInstance().catch(() => undefined)
        instance?.xterm?.copySelection()
      }
    ),
    api.commands.registerCommand('workbench.action.terminal.paste', async () => {
      const instance = await activeInstance().catch(() => undefined)
      if (!instance) return
      let text = ''
      try {
        text = await navigator.clipboard.readText()
      } catch {
        text = await Promise.resolve(api.env.clipboard.readText()).catch(() => '')
      }
      if (text !== '') {
        await instance.sendText(text.replace(/\r\n/g, '\n'), false, false)
      }
    }),
    // 拡張manifestのkeybindingsはこの構成では発火しないため、
    // ターミナルフォーカス時のCmd+C/V（Mac）とCtrl+Shift+C/Vを
    // DOMキーイベントで直接拾う。選択が無いCmd+Cは素通しする
    (() => {
      const onKeyDown = (event: KeyboardEvent) => {
        const target = event.target as HTMLElement | null
        if (!target?.closest?.('.xterm')) return
        const copyPaste =
          (event.metaKey && !event.ctrlKey && !event.altKey) ||
          (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey)
        if (!copyPaste) return
        if (event.code === 'KeyV') {
          event.preventDefault()
          event.stopPropagation()
          void api.commands.executeCommand('workbench.action.terminal.paste')
        } else if (event.code === 'KeyC') {
          const selection = window.getSelection()?.toString() ?? ''
          // xtermの選択はDOM Selectionに出ないことがあるため、
          // コピーコマンド側で選択有無を判定させる（無ければ何もしない）
          event.preventDefault()
          event.stopPropagation()
          void selection
          void api.commands.executeCommand(
            'workbench.action.terminal.copySelection'
          )
        }
      }
      document.addEventListener('keydown', onKeyDown, true)
      return {
        dispose: () =>
          document.removeEventListener('keydown', onKeyDown, true)
      }
    })()
  ]
}
