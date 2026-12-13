import { initialize } from '@codingame/monaco-vscode-api'
import { registerExtension } from '@codingame/monaco-vscode-api/extensions'
import { ExtensionHostKind } from '@codingame/monaco-vscode-extensions-service-override'
import * as vscode from 'vscode'
import {
  installTestHook,
  openFolderCommand,
  promptReopenLastFolder,
  reopenFolderCommand
} from './folder'
import { initLsp, restartLspServer } from './lsp'
import { registerGitScm } from './scm'
import { constructOptions, envOptions, services } from './setup'
import { ShellPseudoterminal } from './terminal'
import './style.css'

const container = document.createElement('div')
container.id = 'workbench'
document.body.replaceChildren(container)

await initialize(services, container, constructOptions, envOptions)

// カスタム拡張として疑似ターミナルプロファイルとコマンドを登録する。
// LSP（clangd / Pyright）は src/lsp/、git SCMは src/scm.ts から接続する。
await registerExtension(
  {
    name: 'browser-ide',
    publisher: 'browser-ide',
    version: '0.1.0',
    engines: { vscode: '*' },
    activationEvents: ['onStartupFinished'],
    contributes: {
      commands: [
        { command: 'browser-ide.openShell', title: 'Browser IDE: シェルを開く' },
        { command: 'browser-ide.openFolder', title: 'Browser IDE: フォルダを開く' },
        {
          command: 'browser-ide.reopenFolder',
          title: 'Browser IDE: 前回のフォルダを再度開く'
        },
        {
          command: 'browser-ide.lsp.restart.clangd',
          title: 'Browser IDE: clangdを再起動'
        },
        {
          command: 'browser-ide.lsp.restart.pyright',
          title: 'Browser IDE: Pyrightを再起動'
        },
        { command: 'browser-ide.git.commit', title: 'Git: コミット' },
        {
          command: 'browser-ide.git.stage',
          title: 'Git: 変更をステージ',
          icon: '$(add)'
        },
        {
          command: 'browser-ide.git.unstage',
          title: 'Git: ステージを解除',
          icon: '$(remove)'
        },
        { command: 'browser-ide.git.stageAll', title: 'Git: すべての変更をステージ' },
        { command: 'browser-ide.git.refresh', title: 'Git: 更新' },
        { command: 'browser-ide.git.checkoutBranch', title: 'Git: ブランチを切り替える' },
        { command: 'browser-ide.git.openDiff', title: 'Git: 差分を開く' }
      ],
      menus: {
        'scm/resourceState/context': [
          {
            command: 'browser-ide.git.stage',
            when: 'scmProvider == git && scmResourceGroup != index',
            group: 'inline'
          },
          {
            command: 'browser-ide.git.unstage',
            when: 'scmProvider == git && scmResourceGroup == index',
            group: 'inline'
          }
        ],
        'scm/title': [
          {
            command: 'browser-ide.git.stageAll',
            when: 'scmProvider == git',
            group: 'navigation'
          },
          {
            command: 'browser-ide.git.refresh',
            when: 'scmProvider == git',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'Browser IDE LSP',
        properties: {
          'browser-ide.lsp.clangd.enabled': {
            type: 'boolean',
            default: true,
            description: 'C/C++ファイルでclangd（診断・補完・hover・定義・シグネチャ）を有効にする'
          },
          'browser-ide.lsp.pyright.enabled': {
            type: 'boolean',
            default: true,
            description: 'PythonファイルでPyright（診断・補完・hover・定義）を有効にする'
          },
          'browser-ide.lsp.pyright.typeCheckingMode': {
            type: 'string',
            enum: ['off', 'basic', 'standard', 'strict'],
            default: 'standard',
            description: 'Pyrightの型チェックモード（変更後はPyright再起動で反映）'
          }
        }
      },
      terminal: {
        profiles: [{ id: 'browser-ide.shell', title: 'Browser IDE Shell' }]
      }
    }
  } as Parameters<typeof registerExtension>[0],
  ExtensionHostKind.LocalProcess
).setAsDefaultApi()

vscode.window.registerTerminalProfileProvider('browser-ide.shell', {
  provideTerminalProfile: () => ({
    options: { name: 'shell', pty: new ShellPseudoterminal() }
  })
})

vscode.commands.registerCommand('browser-ide.openShell', () => {
  const terminal = vscode.window.createTerminal({
    name: 'shell',
    pty: new ShellPseudoterminal()
  })
  terminal.show()
})

vscode.commands.registerCommand('browser-ide.openFolder', () => openFolderCommand())
vscode.commands.registerCommand('browser-ide.reopenFolder', () => reopenFolderCommand())
vscode.commands.registerCommand('browser-ide.lsp.restart.clangd', () =>
  restartLspServer('clangd')
)
vscode.commands.registerCommand('browser-ide.lsp.restart.pyright', () =>
  restartLspServer('pyright')
)

initLsp()
registerGitScm()

installTestHook()
void promptReopenLastFolder()

// 起動時にターミナルパネルを開く（既存ターミナルがある場合は何もしない）
if (vscode.window.terminals.length === 0) {
  const terminal = vscode.window.createTerminal({
    name: 'shell',
    pty: new ShellPseudoterminal()
  })
  terminal.show()
}
