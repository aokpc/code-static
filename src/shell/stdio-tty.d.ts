// stdio-tty.js の型宣言。
import type { ExternalContext } from './shell'

export interface StdioTty {
  stdin: boolean
  stdout: boolean
  stderr: boolean
}

export declare function stageStdioTty(stage: {
  hasStdinBytes: boolean
  isLast: boolean
  stdoutFile: boolean
  stderrFile: boolean
  stderrToStdout: boolean
  stdoutToStderr: boolean
  ioStdinTerminal?: boolean
  ioStdoutTerminal?: boolean
  ioStderrTerminal?: boolean
}): StdioTty

export declare class AvfsTerminalWriter {
  constructor(ctx: ExternalContext)
  onTermios(state: { canonical?: boolean }): void
  writeStdout(data: string | Uint8Array): void
  writeStderr(data: string | Uint8Array): void
  dispose(): void
}
