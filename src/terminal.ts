import {
  SimpleTerminalBackend,
  SimpleTerminalProcess,
  type ITerminalChildProcess
} from '@codingame/monaco-vscode-terminal-service-override'
import * as vscode from 'vscode'
import { Shell } from './shell'
import { shellFileSystem, WORKSPACE_DIR } from './workspace'

const BANNER = 'browser-ide shell — help でコマンド一覧（/workspace は永続化されます）\r\n'

/** 行編集つきのシェルセッション。疑似ターミナルとTerminalBackendで共有する。 */
class ShellSession {
  private shell = new Shell(shellFileSystem)
  private line = ''
  private history: string[] = []
  private historyIndex = -1
  private running = false

  constructor(private write: (data: string) => void) {}

  start(): void {
    this.write(BANNER + this.shell.prompt())
  }

  input(data: string): void {
    if (this.running) return
    let i = 0
    while (i < data.length) {
      const c = data[i]
      if (c === '\x1b') {
        // エスケープシーケンス（上下キーで履歴）
        const seq = data.slice(i, i + 3)
        if (seq === '\x1b[A') this.recallHistory(1)
        else if (seq === '\x1b[B') this.recallHistory(-1)
        i += seq.length
        continue
      }
      i++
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
    try {
      const result = await this.shell.exec(line)
      if (result.clear) this.write('\x1b[2J\x1b[H')
      if (result.output !== '') {
        this.write(result.output.replace(/\n/g, '\r\n') + '\r\n')
      }
    } finally {
      this.running = false
      this.write(this.shell.prompt())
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
        session.start()
        return undefined
      }
      override shutdown(): void {}
      override input(data: string): void {
        session.input(data)
      }
      override resize(): void {}
      override clearBuffer(): void {}
      override sendSignal(): void {}
    }
    return new ShellProcess(1, 1, WORKSPACE_DIR, dataEmitter.event)
  }
}
