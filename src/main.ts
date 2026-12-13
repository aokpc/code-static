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
import { registerPreview } from './preview'
import { registerGitScm } from './scm'
import { constructOptions, envOptions, services } from './setup'
import { ShellPseudoterminal } from './terminal'
import './style.css'

const container = document.createElement('div')
container.id = 'workbench'
// index.htmlのローディング表示はworkbench初期化が終わるまで残す
document.body.appendChild(container)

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
        { command: 'browser-ide.git.openDiff', title: 'Git: 差分を開く' },
        {
          command: 'browser-ide.preview.serve',
          title: 'Browser IDE: フォルダをプレビュー配信'
        },
        {
          command: 'browser-ide.preview.serveExternal',
          title: 'Browser IDE: フォルダをプレビュー配信して新規タブで開く'
        },
        { command: 'browser-ide.preview.stop', title: 'Browser IDE: プレビュー配信を停止' },
        { command: 'browser-ide.preview.refresh', title: 'Browser IDE: プレビューを再読み込み' }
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
        'explorer/context': [
          {
            command: 'browser-ide.preview.serve',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
          },
          {
            command: 'browser-ide.preview.serveExternal',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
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
          },
          'browser-ide.preview.hostUrl': {
            type: 'string',
            default: 'https://sw-preview.f5.si/',
            description:
              '別オリジンプレビューホストのURL。設定するとプレビュー配信を別オリジンで行い、配信コンテンツをIDEから隔離する。空にすると同一オリジン版を使う。接続できない場合は同一オリジン版へのフォールバックを確認する（preview-host/README.md参照）'
          }
        }
      },
      // 既定キーバインド（ユーザーのkeybindings.jsonで上書き可能）。
      // ターミナルパネルの表示切替はVSCode既定の Ctrl+` がそのまま使える
      keybindings: [
        { command: 'browser-ide.openFolder', key: 'ctrl+k ctrl+o' },
        { command: 'browser-ide.reopenFolder', key: 'ctrl+k ctrl+shift+o' },
        { command: 'browser-ide.openShell', key: 'ctrl+alt+t' },
        { command: 'browser-ide.lsp.restart.clangd', key: 'ctrl+alt+c' },
        { command: 'browser-ide.lsp.restart.pyright', key: 'ctrl+alt+p' },
        { command: 'browser-ide.preview.serve', key: 'ctrl+alt+v' }
      ],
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
registerPreview()

installTestHook()
void promptReopenLastFolder()

// 起動時にターミナルパネルを開く。
// Phase 1で「作成したのにパネルが開かない」ケースが1回あったため、
// レイアウト復元と競合しないよう少し待ってから作成し、表示を再確認する。
async function ensureInitialTerminal(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (vscode.window.terminals.length === 0) {
      const terminal = vscode.window.createTerminal({
        name: 'shell',
        pty: new ShellPseudoterminal()
      })
      terminal.show()
    } else {
      vscode.window.terminals[0].show()
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    if (vscode.window.terminals.length > 0) {
      // パネルが隠れたままならフォーカスコマンドで開く
      await vscode.commands
        .executeCommand('workbench.action.terminal.focus')
        .then(undefined, () => {})
      return
    }
  }
}
void ensureInitialTerminal()

// ローディング表示を消す
const loading = document.getElementById('loading')
if (loading) {
  loading.classList.add('done')
  setTimeout(() => loading.remove(), 400)
}
