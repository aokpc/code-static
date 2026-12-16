// java-gui.js の型宣言（最小API）。docs/async-vfs-migration.md §1.4 参照。
import type { Compositor } from './compositor.js'

export type JavaGuiMode = 'xwayland' | 'copy' | 'overlay'

export interface JavaGuiHandle {
  exit: Promise<{ code: number; files: Map<string, Uint8Array> }>
  writeStdin(data: string | Uint8Array): void
  closeStdin(): void
  /** 協調 close 要求（強制終了は不可）。試した手段を返す */
  requestClose(): string[]
  state: {
    mode: JavaGuiMode
    ready: boolean
    exited: boolean
    exitCode: number | null
    lines: string[]
    copyMode: boolean
    xwaylandBackend: unknown
  }
}

export declare function javaGuiRunning(): boolean

export declare function startJavaGui(options: {
  root: HTMLElement
  scriptUrl: string
  scriptSha256?: string
  args?: string[]
  files?: Map<string, Uint8Array>
  cwd?: string
  collectRoot?: string
  env?: Record<string, string>
  mode?: JavaGuiMode
  compositor?: Compositor
  onStdout?: (line: string) => void
  onStderr?: (line: string) => void
  log?: (message: string) => void
}): Promise<JavaGuiHandle | null>
