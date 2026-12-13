import {
  SimpleTerminalBackend,
  SimpleTerminalProcess,
  type ITerminalChildProcess
} from '@codingame/monaco-vscode-terminal-service-override'
import * as vscode from 'vscode'
import {
  Shell,
  dispatchExternalCommand,
  type RunningProcess,
  type ShellIO
} from './shell'
import { shellFileSystem, WORKSPACE_DIR } from './workspace'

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

const BANNER = 'browser-ide shell — help でコマンド一覧（/workspace は永続化されます）\r\n'

/** 生成済みセッション（シェル拡張の無効化時に全て止める） */
const activeSessions = new Set<{ dispose(): void }>()

export function disposeAllShellSessions(): void {
  for (const session of [...activeSessions]) session.dispose()
}

/** 行編集つきのシェルセッション。疑似ターミナルとTerminalBackendで共有する。 */
class ShellSession {
  private shell = new Shell(shellFileSystem, dispatchExternalCommand)
  private line = ''
  private history: string[] = []
  private historyIndex = -1
  private running = false
  /** 実行中プロセス（clang/python/wasm等）。入力行とCtrl+C/Dを届ける。 */
  private process: RunningProcess | null = null
  /** 実行中プロセスへの入力行バッファ（cooked mode相当） */
  private stdinLine = ''
  /** 組み込みコマンドのreadLine待ち */
  private pendingReadLine: {
    resolve: (line: string | null) => void
    reject: (e: Error) => void
  } | null = null
  /** プロセス登録前に打たれた入力行（起動待ちの間に失わないよう保持する） */
  private queuedStdin: string[] = []
  /** type-aheadで先行入力された次のコマンド行 */
  private pendingCommands: string[] = []

  constructor(private write: (data: string) => void) {
    activeSessions.add(this)
  }

  start(): void {
    this.write(BANNER + this.shell.prompt())
  }

  /** 拡張無効化時の後始末: 実行中プロセスを割り込み、入力待ちを解放する。 */
  dispose(): void {
    activeSessions.delete(this)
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
    let i = 0
    while (i < data.length) {
      const c = data[i]
      if (c === '\x1b') {
        // エスケープシーケンス（上下キーで履歴。実行中は無視）
        const seq = data.slice(i, i + 3)
        if (!this.running) {
          if (seq === '\x1b[A') this.recallHistory(1)
          else if (seq === '\x1b[B') this.recallHistory(-1)
        }
        i += seq.length
        continue
      }
      i++
      if (this.running) this.inputWhileRunning(c)
      else this.inputWhileIdle(c)
    }
  }

  private inputWhileIdle(c: string): void {
    if (c === '\r' || c === '\n') {
      this.write('\r\n')
      void this.runLine()
    } else if (c === '\x7f' || c === '\b') {
      if (this.line.length > 0) {
        this.line = this.line.slice(0, -1)
        this.write('\b \b')
      }
    } else if (c === '\x03') {
      // Ctrl+C
      this.line = ''
      this.write('^C\r\n' + this.shell.prompt())
    } else if (c === '\x0c') {
      // Ctrl+L
      this.write('\x1b[2J\x1b[H' + this.shell.prompt() + this.line)
    } else if (c >= ' ') {
      this.line += c
      this.write(c)
    }
  }

  /** 実行中: 入力行をプロセスへ、Ctrl+Cは割り込み、Ctrl+DはEOF。 */
  private inputWhileRunning(c: string): void {
    if (c === '\x03') {
      // Ctrl+C
      this.write('^C\r\n')
      this.stdinLine = ''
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
      this.write('\r\n')
      this.deliverStdinLine(true)
      return
    }
    if (c === '\x7f' || c === '\b') {
      if (this.stdinLine.length > 0) {
        this.stdinLine = this.stdinLine.slice(0, -1)
        this.write('\b \b')
      }
      return
    }
    if (c === '\x0c') {
      this.write('\x1b[2J\x1b[H')
      return
    }
    if (c >= ' ' || c === '\t') {
      this.stdinLine += c
      this.write(c)
    }
  }

  private deliverStdinLine(withNewline: boolean): void {
    const line = this.stdinLine
    this.stdinLine = ''
    if (this.pendingReadLine != null) {
      const pending = this.pendingReadLine
      this.pendingReadLine = null
      pending.resolve(line)
    } else if (this.process != null) {
      this.process.writeStdin(withNewline ? line + '\n' : line)
    } else {
      this.queuedStdin.push(withNewline ? line + '\n' : line)
    }
  }

  private recallHistory(delta: number): void {
    if (this.history.length === 0) return
    this.historyIndex = Math.min(
      this.history.length - 1,
      Math.max(-1, this.historyIndex + delta)
    )
    const next =
      this.historyIndex === -1
        ? ''
        : this.history[this.history.length - 1 - this.historyIndex]
    this.write('\r\x1b[K' + this.shell.prompt() + next)
    this.line = next
  }

  private async runLine(): Promise<void> {
    const line = this.line
    this.line = ''
    this.historyIndex = -1
    if (line.trim() !== '') this.history.push(line)
    this.running = true
    const io: ShellIO = {
      write: (text) => this.write(text.replace(/\r?\n/g, '\r\n')),
      writeErr: (text) => this.write(text.replace(/\r?\n/g, '\r\n')),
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
          this.pendingReadLine = { resolve, reject }
        })
    }
    try {
      await this.shell.exec(line, io)
    } catch (e) {
      this.write(`${e instanceof Error ? e.message : String(e)}\r\n`)
    } finally {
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
      this.write(this.shell.prompt())
      if (queued.length > 0) {
        const [first, ...rest] = queued
        this.pendingCommands = rest
        const command = first.replace(/\n$/, '')
        // 入力時にエコー済みなので再表示しない
        this.line = command
        void this.runLine()
      } else if (ahead !== '') {
        this.line = ahead
        this.write(ahead)
      }
    }
  }
}

/** カスタム拡張として登録する疑似ターミナル。 */
export class ShellPseudoterminal implements vscode.Pseudoterminal {
  private writeEmitter = new vscode.EventEmitter<string>()
  private closeEmitter = new vscode.EventEmitter<number | void>()
  private session = new ShellSession((data) => this.writeEmitter.fire(data))

  onDidWrite = this.writeEmitter.event
  onDidClose = this.closeEmitter.event

  open(): void {
    this.session.start()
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
  override getDefaultSystemShell = async (): Promise<string> => 'browser-ide-shell'

  override createProcess = async (): Promise<ITerminalChildProcess> => {
    const dataEmitter = new vscode.EventEmitter<string>()
    const session = new ShellSession((data) => dataEmitter.fire(data))
    class ShellProcess extends SimpleTerminalProcess {
      async start(): Promise<undefined> {
        if (!shellEnabled) {
          dataEmitter.fire(
            'シェル拡張（browser-ide.terminal）が無効化されています。拡張機能ビューで有効化してください。\r\n'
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
      override resize(): void {}
      override clearBuffer(): void {}
      override sendSignal(): void {}
      // SimpleTerminalProcessの既定はundefinedを返し、workbench側の
      // cwd更新で「cwd is not a string」pageerrorになるため上書きする
      override refreshProperty = (async () => WORKSPACE_DIR) as never
    }
    return new ShellProcess(1, 1, WORKSPACE_DIR, dataEmitter.event)
  }
}
