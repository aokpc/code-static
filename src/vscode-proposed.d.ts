// monaco-vscode-api 41の提案API型（vscode.proposed.scmActionButton）の
// うち、ソース管理viewの大きなアクションボタンに使う分だけを補う。
// 実行時は内蔵拡張manifestのenabledApiProposals宣言で有効化する。
declare module 'vscode' {
  export interface SourceControlActionButton {
    command: Command & { shortTitle?: string }
    secondaryCommands?: Command[][]
    enabled: boolean
  }

  export interface SourceControl {
    actionButton?: SourceControlActionButton
  }
}
