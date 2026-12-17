// lazy-cli-tools-core.js の型宣言。
export declare const LAZY_CLI_COMMANDS: readonly string[]
export declare function isLazyCliCommand(name: string): boolean
export type LazyCliToolsAction =
  | 'not-target'
  | 'run-existing'
  | 'disabled'
  | 'fetch'
export declare function lazyCliToolsAction(options: {
  command: string
  enabled: boolean
  rootfsPath: string | null
}): LazyCliToolsAction
