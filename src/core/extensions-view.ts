// 拡張機能ビュー内の「インストール済み（内蔵含む）」一覧。
//
// VSCode標準の「インストール済み」(@installed) は内蔵拡張を除外する
// 仕様のため、内蔵拡張は @builtin でしか見えない。拡張機能コンテナ
// 自体も rejectAddedViews でビュー追加不可。ユーザーの意図
// 「インストール済み一覧で内蔵も含めて全部見たい」に寄せるため、
// アクティビティバーに自前アイコンを置き、ユーザー拡張
// （gallery/VSIX）と内蔵拡張を並べた一覧を出す。項目クリックで
// 標準の拡張詳細（有効/無効切り替えボタンがある画面）を開く。
// 標準の @installed / @builtin の挙動は変えない。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { readExtensionRecords } from './debug'

export interface BuiltinExtensionInfo {
  id: string
  displayName: string
  description: string
  active: boolean
}

type Node =
  | { kind: 'group'; group: 'user' | 'builtin'; label: string }
  | {
      kind: 'extension'
      group: 'user' | 'builtin'
      id: string
      label: string
      description: string
      tooltip: string
      icon: string
    }

class InstalledExtensionsProvider implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<void>()
  readonly onDidChangeTreeData = this.emitter.event
  private cache: Node[] | null = null
  private disposed = false

  dispose(): void {
    this.disposed = true
    this.emitter.dispose()
  }

  constructor(private readonly getBuiltins: () => BuiltinExtensionInfo[]) {}

  refresh(): void {
    if (this.disposed) return
    this.cache = null
    this.emitter.fire()
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(
        node.label,
        vscode.TreeItemCollapsibleState.Expanded
      )
      item.contextValue = 'codeStaticExtensionGroup'
      return item
    }
    const item = new vscode.TreeItem(
      node.label,
      vscode.TreeItemCollapsibleState.None
    )
    item.description = node.description
    item.tooltip = node.tooltip
    item.iconPath = new vscode.ThemeIcon(node.icon)
    item.contextValue = 'codeStaticExtension'
    // 標準の拡張詳細を開く（有効/無効切り替えはそちらで行う）
    item.command = {
      command: 'workbench.extensions.action.showExtensionsWithIds',
      title: t('extView.openDetail'),
      arguments: [[node.id]]
    }
    return item
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (node?.kind === 'group') {
      return (await this.all()).filter(
        (n) => n.kind === 'extension' && n.group === node.group
      )
    }
    if (node != null) return []
    return [
      { kind: 'group', group: 'user', label: t('extView.userGroup') },
      { kind: 'group', group: 'builtin', label: t('extView.builtinGroup') }
    ]
  }

  private async all(): Promise<Node[]> {
    if (this.cache != null) return this.cache
    const nodes: Node[] = []
    const records = await readExtensionRecords().catch(() => [])
    if (records.length === 0) {
      nodes.push({
        kind: 'extension',
        group: 'user',
        id: '',
        label: t('extView.none'),
        description: t('extView.userGroup'),
        tooltip: t('extView.noneTooltip'),
        icon: 'circle-slash'
      })
    }
    for (const record of records) {
      nodes.push({
        kind: 'extension',
        group: 'user',
        id: record.id,
        label: record.id,
        description: t('extView.userDesc', { version: record.version }),
        tooltip: t('extView.userTooltip', {
          id: record.id,
          version: record.version,
          location: record.location
        }),
        icon: 'extensions'
      })
    }
    for (const builtin of this.getBuiltins()) {
      nodes.push({
        kind: 'extension',
        group: 'builtin',
        id: builtin.id,
        label: builtin.displayName,
        description: t('extView.builtinDesc', {
          state: builtin.active ? t('extView.enabled') : t('extView.disabled')
        }),
        tooltip: t('extView.builtinTooltip', {
          id: builtin.id,
          description: builtin.description,
          state: builtin.active
            ? t('extView.enabled')
            : t('extView.disabledReload')
        }),
        icon: builtin.active ? 'check' : 'circle-slash'
      })
    }
    this.cache = nodes
    return nodes
  }
}

/**
 * 「インストール済み（内蔵含む）」ビューと更新コマンドを登録する。
 * ビュー定義自体はcore拡張のmanifest（contributes.views）側にある。
 */
export function registerInstalledExtensionsView(
  api: typeof vscode,
  getBuiltins: () => BuiltinExtensionInfo[]
): vscode.Disposable[] {
  const provider = new InstalledExtensionsProvider(getBuiltins)
  let disposed = false
  const disposables: vscode.Disposable[] = [
    api.window.registerTreeDataProvider(
      'code-static.installedExtensionsView',
      provider
    ),
    api.commands.registerCommand(
      'code-static.installedExtensions.refresh',
      () => provider.refresh()
    ),
    // インストール/アンインストールで一覧を更新する
    api.extensions.onDidChange(() => provider.refresh())
  ]
  // 標準の拡張管理イベントでも更新する（extensions.onDidChangeは
  // 同一ホスト分しか来ないため）
  void (async () => {
    try {
      const { getService, IWorkbenchExtensionManagementService } = await import(
        '@codingame/monaco-vscode-api/services'
      )
      const management = (await getService(
        IWorkbenchExtensionManagementService
      )) as unknown as {
        onDidInstallExtensions?: (
          listener: () => void
        ) => vscode.Disposable
        onDidUninstallExtension?: (
          listener: () => void
        ) => vscode.Disposable
      }
      // dispose後に購読が成立したらその場で外す（disposablesは
      // 呼び出し側で既にdispose済みの可能性がある）
      const subscribe = (
        register:
          | ((listener: () => void) => vscode.Disposable)
          | undefined
      ): void => {
        if (register == null) return
        const disposable = register(() => provider.refresh())
        if (disposed) disposable.dispose()
        else disposables.push(disposable)
      }
      subscribe(management.onDidInstallExtensions)
      subscribe(management.onDidUninstallExtension)
    } catch {
      // 購読できなくても手動更新で足りる
    }
  })()
  return [
    {
      dispose: () => {
        disposed = true
        provider.dispose()
        for (const disposable of disposables.reverse()) disposable.dispose()
      }
    }
  ]
}
