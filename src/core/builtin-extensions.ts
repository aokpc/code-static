// 内蔵機能の拡張化（Phase 8）。
//
// これまで1つのカスタム拡張に集まっていた機能を、機能ごとの内蔵拡張
// （browser-ide.terminal / .clang / .python / .clangd / .pyright / .git /
// .preview-server / .preview-ui / .workspace / .core）に分割する。各拡張は独立したmanifestを
// 持ち、拡張機能タブに一覧表示され、個別に有効化/無効化できる
// （無効化の反映はVSCode標準どおりリロード時。実行中の後始末は
// activateが返したDisposableで行う）。
//
// 実行方式は従来どおりlocalExtensionHost（メインスレッド）。
// ZenFSやDOMへ直接触る必要があり、Workerサンドボックス化すると
// APIブリッジが大量に必要になるため。基盤（ZenFS FSプロバイダ、
// Service Worker、workbenchサービス構成）は拡張の外に残す。
//
// 拡張間連携はシェルの外部コマンドレジストリ（shell.tsの
// registerExternalCommand）が中心で、clang / python / git 拡張が
// シェル拡張のexports相当としてコマンドを登録する。
import {
  registerExtension,
  type RegisterLocalProcessExtensionResult
} from '@codingame/monaco-vscode-api/extensions'
import { ExtensionHostKind } from '@codingame/monaco-vscode-extensions-service-override'
import * as vscode from 'vscode'
import {
  installTestHook,
  openFolderCommand,
  promptReopenLastFolder,
  reopenFolderCommand,
  unmountFolderCommand
} from './folder'
import {
  clearSessionTokens,
  deleteGitTokenCommand,
  runGitCommand,
  setGitTokenCommand
} from '../git/git'
import { clangdDefinition, pyrightDefinition, registerLspServer } from '../lsp'
import { registerPreviewServer } from '../preview/preview-server'
import { registerPreviewUi } from '../preview/preview-ui'
import { registerGitScm } from '../git/scm'
import {
  registerExternalCommand,
  setRootfsCommandFinder,
  setRootfsCommandLister
} from '../shell/shell'
import { uploadFolderCommand } from './upload'
import {
  ShellPseudoterminal,
  disposeAllShellSessions,
  isShellEnabled,
  registerTerminalClipboardCommands,
  setShellEnabled
} from '../shell/terminal'
import {
  debugLog,
  logExtensionStateOnStartup,
  requestStoragePersistence,
  showDebugInfoCommand,
  syncExtensionBackup,
  watchExtensionManagement
} from './debug'
import { registerInstalledExtensionsView } from './extensions-view'
import {
  ARDUINO_EXAMPLES,
  copyExampleToWorkspace,
  userLibraryExamples
} from '../arduino/arduino-examples'
import { parsePlotLine } from '../arduino/arduino-serial-ui'
import {
  EMPTY_SKETCH,
  arduinoCommandHandler,
  arduinoCompileCommand,
  compileSketch,
  arduinoMonitorCommand,
  arduinoNewExampleCommand,
  arduinoNewSketchCommand,
  arduinoPlotterCommand,
  arduinoUploadCommand,
  parseIntelHex,
  registerArduinoView,
  preprocessSketch,
  stk500Upload,
  stopSerialMonitor
} from '../arduino/arduino'
import { clearCacheAndReloadCommand } from './cache'
import {
  applyLightweightPresetCommand,
  restoreLightweightPresetCommand
} from './lightweight'
import { findRootfsCommand, listRootfsCommands, setAptMirrorUrl } from '../deb/deb'
import {
  aptCommandHandler,
  clangCommandHandler,
  dpkgCommandHandler,
  elfCommandHandler,
  elfPathHandler,
  nodeBinHandler,
  nodeCommandHandler,
  nodePathHandler,
  npmCommandHandler,
  pipCommandHandler,
  pythonCommandHandler,
  rootfsPathHandler,
  setCollectLimits,
  setIdleShutdownMinutes,
  terminateClangWorkers,
  terminateElfWorker,
  terminateNodeWorker,
  terminatePythonWorker,
  wasmCommandHandler
} from '../shell/tools'
import {
  installVsixBytes,
  installVsixCommand,
  installVsixFromUrlCommand,
  syncInstalledVsixExtensions,
  uninstallVsixById,
  uninstallVsixCommand
} from './vsix'

type Manifest = Parameters<typeof registerExtension>[0]

interface BuiltinExtension {
  manifest: Manifest
  activate: (api: typeof vscode) => vscode.Disposable[]
}

const base = {
  publisher: 'browser-ide',
  categories: ['Other'],
  version: '0.1.0',
  engines: { vscode: '*' },
  activationEvents: ['onStartupFinished']
} as const

function manifest(partial: Record<string, unknown>): Manifest {
  return { ...base, ...partial } as unknown as Manifest
}

const coreExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'core',
    displayName: 'Browser IDE Core',
    description: '表示言語の切替とVSIX手動インストール',
    contributes: {
      commands: [
        {
          command: 'browser-ide.installVsix',
          title: 'Browser IDE: VSIXから拡張機能をインストール'
        },
        {
          command: 'browser-ide.installVsixFromUrl',
          title: 'Browser IDE: URLからVSIX拡張機能をインストール'
        },
        {
          command: 'browser-ide.uninstallVsix',
          title: 'Browser IDE: VSIXで入れた拡張機能をアンインストール'
        },
        {
          command: 'browser-ide.debug.showInfo',
          title: 'Browser IDE: デバッグ情報を表示'
        },
        {
          command: 'browser-ide.clearCacheAndReload',
          title: 'Browser IDE: キャッシュを全て削除して再読み込み'
        },
        {
          command: 'browser-ide.installedExtensions.refresh',
          title: 'Browser IDE: インストール済み一覧を更新',
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.lightweight.apply',
          title: 'Browser IDE: 軽量設定プリセットを適用'
        },
        {
          command: 'browser-ide.lightweight.restore',
          title: 'Browser IDE: 軽量設定プリセットを復元'
        }
      ],
      // 標準の@installedは内蔵拡張を除外し、拡張機能コンテナ自体も
      // rejectAddedViewsでビュー追加不可のため、内蔵含む一覧は
      // 自前のアクティビティバーアイコンで出す（項目クリックで標準の詳細画面へ）
      viewsContainers: {
        activitybar: [
          {
            id: 'browser-ide-extensions',
            title: '拡張機能一覧',
            icon: '$(extensions)'
          }
        ]
      },
      views: {
        'browser-ide-extensions': [
          {
            id: 'browser-ide.installedExtensionsView',
            name: 'インストール済み（内蔵含む）'
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'browser-ide.installedExtensions.refresh',
            when: 'view == browser-ide.installedExtensionsView',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'Browser IDE',
        properties: {
          'browser-ide.locale': {
            type: 'string',
            enum: ['ja', 'en'],
            default: 'ja',
            description:
              'workbenchの表示言語（ja=日本語、en=英語）。変更はリロード後に反映されます'
          },
          'browser-ide.debug.enabled': {
            type: 'boolean',
            default: true,
            description:
              'デバッグログ（拡張機能のインストール記録等）を出力パネル「Browser IDE Debug」へ出す。実機での切り分け用。「Browser IDE: デバッグ情報を表示」コマンドはこの設定によらず使えます'
          },
          'browser-ide.memory.idleShutdownMinutes': {
            type: 'number',
            default: 10,
            minimum: 0,
            description:
              'アイドル時に大型Worker（clang / Python実行、対象ファイルが開いていないclangd / Pyright）を停止してメモリを解放するまでの分数。0で無効。停止後の次回利用では再初期化に数秒かかり、Pythonのimport済みモジュールは失われます'
          },
          'browser-ide.fs.collectMaxFiles': {
            type: 'number',
            default: 2000,
            minimum: 1,
            description:
              'clang / Python / ELF等の実行前にcwd配下から収集するファイル数の上限。大きくすると開始時のコピーとメモリ使用量が増えます。1未満の値は既定値に戻ります'
          },
          'browser-ide.fs.collectMaxTotalMB': {
            type: 'number',
            default: 64,
            minimum: 1,
            description:
              'clang / Python / ELF等の実行前にcwd配下から収集する合計サイズの上限（MB）。大きくすると開始時のコピーとメモリ使用量が増えます。1未満の値は既定値に戻ります'
          },
          'browser-ide.fs.nodeCollectMaxFiles': {
            type: 'number',
            default: 20000,
            minimum: 1,
            description:
              'Node実行前にcwd配下（node_modules含む）から収集するファイル数の上限。1未満の値は既定値に戻ります'
          },
          'browser-ide.fs.nodeCollectMaxTotalMB': {
            type: 'number',
            default: 256,
            minimum: 1,
            description:
              'Node実行前にcwd配下（node_modules含む）から収集する合計サイズの上限（MB）。1未満の値は既定値に戻ります'
          }
        }
      }
    }
  }),
  activate: (api) => {
    const disposables: vscode.Disposable[] = [
      api.commands.registerCommand('browser-ide.installVsix', () =>
        installVsixCommand(api)
      ),
      api.commands.registerCommand('browser-ide.installVsixFromUrl', () =>
        installVsixFromUrlCommand(api)
      ),
      api.commands.registerCommand('browser-ide.uninstallVsix', () =>
        uninstallVsixCommand(api)
      ),
      api.commands.registerCommand('browser-ide.clearCacheAndReload', () =>
        clearCacheAndReloadCommand()
      ),
      api.commands.registerCommand('browser-ide.lightweight.apply', () =>
        applyLightweightPresetCommand()
      ),
      api.commands.registerCommand('browser-ide.lightweight.restore', () =>
        restoreLightweightPresetCommand()
      ),
      api.commands.registerCommand('browser-ide.debug.showInfo', () =>
        showDebugInfoCommand(
          api,
          [...states.entries()].map(([id, state]) => ({
            id,
            active: state.active
          }))
        )
      ),
      // 表示言語の切替: 設定値をlocalStorageへ写し、リロードを案内する
      // （言語パックはworkbench初期化前に読み込む必要があるため）
      api.workspace.onDidChangeConfiguration(async (event) => {
        if (!event.affectsConfiguration('browser-ide.locale')) return
        const locale = api.workspace
          .getConfiguration('browser-ide')
          .get<string>('locale', 'ja')
        if (localStorage.getItem(LOCALE_STORAGE_KEY) === locale) return
        localStorage.setItem(LOCALE_STORAGE_KEY, locale)
        const action = await api.window.showInformationMessage(
          '表示言語の変更はリロード後に反映されます。',
          '今すぐリロード'
        )
        if (action === '今すぐリロード') window.location.reload()
      })
    ]
    // アイドル時Worker停止の設定をtools側へ反映する（LSP側はlsp/index.tsが読む）
    const applyIdleShutdown = (): void => {
      setIdleShutdownMinutes(
        api.workspace
          .getConfiguration('browser-ide.memory')
          .get<number>('idleShutdownMinutes', 10)
      )
    }
    applyIdleShutdown()
    disposables.push(
      api.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browser-ide.memory')) {
          applyIdleShutdown()
        }
      })
    )
    // 実行前ファイル収集の上限を設定からtools側へ反映する
    const applyCollectLimits = (): void => {
      const config = api.workspace.getConfiguration('browser-ide.fs')
      setCollectLimits({
        maxFiles: config.get<number>('collectMaxFiles', 2000),
        maxTotalMB: config.get<number>('collectMaxTotalMB', 64),
        nodeMaxFiles: config.get<number>('nodeCollectMaxFiles', 20000),
        nodeMaxTotalMB: config.get<number>('nodeCollectMaxTotalMB', 256)
      })
    }
    applyCollectLimits()
    disposables.push(
      api.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browser-ide.fs')) {
          applyCollectLimits()
        }
      })
    )
    // 旧方式（内蔵扱い）で保存済みのVSIXをユーザー拡張へ移行する。
    // 新規インストール分は標準の拡張管理に直接登録される
    void syncInstalledVsixExtensions().catch((e) =>
      console.warn('VSIX拡張の移行に失敗:', e)
    )
    // デバッグログ: 拡張管理イベントの購読、起動時の記録確認、
    // gallery記録のバックアップ同期（消えていたら再登録）
    void watchExtensionManagement()
      .then((watchers) => disposables.push(...watchers))
      .catch((e) => debugLog(`拡張機能: 購読開始に失敗: ${String(e)}`))
    void logExtensionStateOnStartup()
    void syncExtensionBackup(api).catch((e) =>
      debugLog(`拡張機能: バックアップ同期に失敗: ${String(e)}`)
    )
    // IndexedDB eviction対策（ワークスペース・設定・拡張記録の保護）
    void requestStoragePersistence()
    // 拡張機能ビュー内の「インストール済み（内蔵含む）」一覧
    disposables.push(
      ...registerInstalledExtensionsView(api, () =>
        [...states.values()].map((state) => {
          const m = state.definition.manifest as {
            displayName?: string
            description?: string
          }
          return {
            id: extensionId(state.definition),
            displayName: m.displayName ?? extensionId(state.definition),
            description: m.description ?? '',
            active: state.active
          }
        })
      )
    )
    return disposables
  }
}

export const LOCALE_STORAGE_KEY = 'browser-ide.locale'

const shellExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'terminal',
    displayName: 'Browser IDE Shell',
    description: '仮想シェル（疑似ターミナル）。外部コマンドは各拡張が登録する',
    contributes: {
      commands: [
        { command: 'browser-ide.openShell', title: 'Browser IDE: シェルを開く' },
        {
          command: 'workbench.action.terminal.copySelection',
          title: 'ターミナル: 選択範囲をコピー'
        },
        {
          command: 'workbench.action.terminal.paste',
          title: 'ターミナル: 貼り付け'
        }
      ],
      keybindings: [
        { command: 'browser-ide.openShell', key: 'ctrl+alt+t' },
        // monaco-vscode-apiのterminal contribにはコピー/ペーストの
        // コマンド・キーバインドが含まれていないため自前で宣言する
        {
          command: 'workbench.action.terminal.copySelection',
          key: 'ctrl+shift+c',
          mac: 'cmd+c',
          when: 'terminalFocus'
        },
        {
          command: 'workbench.action.terminal.paste',
          key: 'ctrl+shift+v',
          mac: 'cmd+v',
          when: 'terminalFocus'
        }
      ],
      configuration: {
        title: 'Browser IDE Shell',
        properties: {
          'browser-ide.shell.color': {
            type: 'string',
            enum: ['auto', 'always', 'never'],
            default: 'auto',
            description:
              'シェルの色付け。auto=ターミナル直結時のみ（NO_COLOR環境変数で無効化）、always=NO_COLORを無視、never=無効。パイプ・リダイレクト先には常に色コードを出しません'
          }
        }
      }
      // 注: contributes.terminal.profiles を書くと拡張自体が無効判定される
      // （検証済み）。プロファイルはAPI登録のみで提供する
    }
  }),
  activate: (api) => {
    setShellEnabled(true)
    const disposables: vscode.Disposable[] = [
      api.window.registerTerminalProfileProvider('browser-ide.shell', {
        provideTerminalProfile: () => ({
          options: { name: 'shell', pty: new ShellPseudoterminal() }
        })
      }),
      ...registerTerminalClipboardCommands(api),
      api.commands.registerCommand('browser-ide.openShell', () => {
        const terminal = api.window.createTerminal({
          name: 'shell',
          pty: new ShellPseudoterminal()
        })
        terminal.show()
      }),
      {
        dispose: () => {
          setShellEnabled(false)
          disposeAllShellSessions()
        }
      }
    ]
    void ensureInitialTerminal(api)
    return disposables
  }
}

/** 起動時にターミナルパネルを開く（レイアウト復元との競合対策つき）。 */
async function ensureInitialTerminal(api: typeof vscode): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (!isShellEnabled()) return
    if (api.window.terminals.length === 0) {
      const terminal = api.window.createTerminal({
        name: 'shell',
        pty: new ShellPseudoterminal()
      })
      terminal.show()
    } else {
      api.window.terminals[0].show()
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
    if (api.window.terminals.length > 0) {
      await api.commands
        .executeCommand('workbench.action.terminal.focus')
        .then(undefined, () => {})
      return
    }
  }
}

const clangExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'clang',
    displayName: 'Browser IDE C/C++ (clang)',
    description:
      'シェルのclang / clang++ / ./a.out（YoWASP clang + WASI実行、Worker内）'
  }),
  activate: () => [
    registerExternalCommand({
      names: ['clang', 'clang++'],
      helpLines: ['  clang <args>         Cをコンパイル（clang++でC++）'],
      handler: clangCommandHandler
    }),
    registerExternalCommand({
      match: (command) => command.includes('/'),
      priority: -1,
      helpLines: ['  ./a.out [args]       コンパイル済みwasmを実行'],
      handler: wasmCommandHandler
    }),
    { dispose: terminateClangWorkers }
  ]
}

const elfExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'elf',
    displayName: 'Browser IDE Linux ELF (blink)',
    description:
      'シェルのelf / ./prog.elf / dpkg / apt（blinkユーザーモードエミュレーション、Worker内）',
    contributes: {
      configuration: {
        title: 'Browser IDE apt',
        properties: {
          'browser-ide.apt.mirrorUrl': {
            type: 'string',
            default: 'https://apt-proxy.staticode.f5.si/deb.debian.org/debian',
            description:
              'apt install <名前> の自動取得先ミラー（Packages索引と.debの取得元）。既定はデプロイ済みのapt-proxy-worker経由URL。公式ミラーはCORSを許可していないため直接は取得できず、手動導入案内になる'
          }
        }
      }
    }
  }),
  activate: (api) => {
    const applyMirror = (): void => {
      setAptMirrorUrl(
        api.workspace
          .getConfiguration('browser-ide.apt')
          .get<string>('mirrorUrl', 'https://apt-proxy.staticode.f5.si/deb.debian.org/debian')
      )
    }
    applyMirror()
    // which用: rootfsのbinをゲストパス（/usr/bin/...）で返す
    setRootfsCommandFinder(async (name) => {
      const path = await findRootfsCommand(name)
      return path?.replace(/^\/home\/user\/.local\/rootfs/, '') ?? null
    })
    // 入力行ハイライト用: rootfsのbinにあるコマンド名一覧
    setRootfsCommandLister(listRootfsCommands)
    return [
      {
        dispose: () => {
          setRootfsCommandFinder(null)
          setRootfsCommandLister(null)
        }
      },
      api.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browser-ide.apt')) applyMirror()
      }),
      registerExternalCommand({
        names: ['elf'],
        helpLines: ['  elf <file> [args]    Linux x86-64 ELFを実行'],
        handler: elfCommandHandler
      }),
      registerExternalCommand({
        // wasm実行（priority -1）より先にELF判定する。ELFでなければ
        // nullを返してwasm実行へフォールスルーする
        match: (command) => command.includes('/'),
        priority: 0,
        helpLines: ['  ./prog.elf [args]    Linux x86-64 ELFを実行（wasmも可）'],
        handler: elfPathHandler
      }),
      registerExternalCommand({
        names: ['dpkg'],
        helpLines: [
          '  dpkg -i <file.deb>   .debをrootfsへインストール（-l一覧 / -r削除）'
        ],
        handler: dpkgCommandHandler
      }),
      registerExternalCommand({
        names: ['apt', 'apt-get'],
        helpLines: [
          '  apt install <名前>   自動取得を試み、失敗時は手動案内（./file.debも可）'
        ],
        handler: aptCommandHandler
      }),
      registerExternalCommand({
        // rootfsの/usr/bin等にあるコマンドのPATH解決（他に担当が無い場合のみ）
        match: (command) => !command.includes('/'),
        priority: -2,
        handler: rootfsPathHandler
      }),
      { dispose: terminateElfWorker }
    ]
  }
}

const pythonExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'python',
    displayName: 'Browser IDE Python (Pyodide)',
    description: 'シェルのpython / python3 / pip（Pyodide、Worker内）'
  }),
  activate: () => [
    registerExternalCommand({
      names: ['python', 'python3'],
      helpLines: [
        '  python [script.py]   Python実行（引数なしでREPL、python3も可）'
      ],
      handler: pythonCommandHandler
    }),
    registerExternalCommand({
      names: ['pip', 'pip3'],
      helpLines: [
        '  pip install <pkg>    パッケージ導入（永続化、list/uninstall等も可）'
      ],
      handler: pipCommandHandler
    }),
    { dispose: terminatePythonWorker }
  ]
}

const nodeExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'node',
    displayName: 'Browser IDE Node.js',
    description:
      'シェルのnode / npm（独自Node.js互換実装、Worker内。CommonJS / ESM・純JSパッケージのみ）'
  }),
  activate: () => [
    registerExternalCommand({
      names: ['node'],
      helpLines: [
        '  node [script.js]     Node.js互換実行（引数なしでREPL、-e評価も可）'
      ],
      handler: nodeCommandHandler
    }),
    registerExternalCommand({
      names: ['npm'],
      helpLines: [
        '  npm install <pkg>    パッケージ導入（list/uninstall等も可）'
      ],
      handler: npmCommandHandler
    }),
    registerExternalCommand({
      // ./script.js・./script.mjs・./node_modules/.bin/<名前> の直接実行
      // （ELF/wasm判定より先。ファイルが無ければ次へ回る）
      match: (command) =>
        command.includes('/') &&
        (/\.(js|mjs|cjs)$/.test(command) ||
          command.includes('node_modules/.bin/')),
      priority: 1,
      handler: nodePathHandler
    }),
    registerExternalCommand({
      // node_modules/.bin/<名前> を名前だけで実行（rootfs解決より優先）
      match: (command) => !command.includes('/'),
      priority: -1,
      handler: nodeBinHandler
    }),
    { dispose: terminateNodeWorker }
  ]
}

const clangdExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'clangd',
    displayName: 'Browser IDE clangd',
    description: 'C/C++言語サーバ（clangd.wasm、Worker内）',
    activationEvents: [
      'onStartupFinished',
      'onLanguage:c',
      'onLanguage:cpp'
    ],
    contributes: {
      // .inoはC++として扱う（Arduino拡張が無効でもハイライト/clangdが効く）
      languages: [{ id: 'cpp', extensions: ['.ino'] }],
      commands: [
        {
          command: 'browser-ide.lsp.restart.clangd',
          title: 'Browser IDE: clangdを再起動'
        }
      ],
      keybindings: [
        { command: 'browser-ide.lsp.restart.clangd', key: 'ctrl+alt+c' }
      ],
      configuration: {
        title: 'Browser IDE clangd',
        properties: {
          'browser-ide.lsp.clangd.enabled': {
            type: 'boolean',
            default: true,
            description:
              'C/C++ファイルでclangd（診断・補完・hover・定義・シグネチャ）を有効にする'
          }
        }
      }
    }
  }),
  activate: (api) => [registerLspServer(clangdDefinition, api)]
}

const pyrightExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'pyright',
    displayName: 'Browser IDE Pyright',
    description: 'Python言語サーバ（basedpyright、Worker内）',
    activationEvents: ['onStartupFinished', 'onLanguage:python'],
    contributes: {
      commands: [
        {
          command: 'browser-ide.lsp.restart.pyright',
          title: 'Browser IDE: Pyrightを再起動'
        }
      ],
      keybindings: [
        { command: 'browser-ide.lsp.restart.pyright', key: 'ctrl+alt+p' }
      ],
      configuration: {
        title: 'Browser IDE Pyright',
        properties: {
          'browser-ide.lsp.pyright.enabled': {
            type: 'boolean',
            default: true,
            description:
              'PythonファイルでPyright（診断・補完・hover・定義）を有効にする'
          },
          'browser-ide.lsp.pyright.typeCheckingMode': {
            type: 'string',
            enum: ['off', 'basic', 'standard', 'strict'],
            default: 'standard',
            description: 'Pyrightの型チェックモード（変更後はPyright再起動で反映）'
          }
        }
      }
    }
  }),
  activate: (api) => [registerLspServer(pyrightDefinition, api)]
}

const gitExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'git',
    displayName: 'Browser IDE Git',
    description: 'シェルのgitコマンドとSCMビュー（isomorphic-git）',
    contributes: {
      commands: [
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
        {
          command: 'browser-ide.git.checkoutBranch',
          title: 'Git: ブランチを切り替える'
        },
        { command: 'browser-ide.git.openDiff', title: 'Git: 差分を開く' },
        {
          command: 'browser-ide.git.setToken',
          title: 'Browser IDE: Git HTTPSトークンを設定'
        },
        {
          command: 'browser-ide.git.deleteToken',
          title: 'Browser IDE: Git HTTPSトークンを削除'
        }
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
      }
    }
  }),
  activate: (api) => [
    registerGitScm(api),
    registerExternalCommand({
      names: ['git'],
      helpLines: ['  git <command>        git（git --help で詳細）'],
      handler: (ctx) => runGitCommand(ctx)
    }),
    api.commands.registerCommand('browser-ide.git.setToken', () =>
      setGitTokenCommand()
    ),
    api.commands.registerCommand('browser-ide.git.deleteToken', () =>
      deleteGitTokenCommand()
    ),
    { dispose: clearSessionTokens }
  ]
}

const previewServerExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'preview-server',
    displayName: 'Browser IDE Preview Server',
    description:
      'プレビュー配信の実体（SW疑似HTTPサーバーのセッション管理とファイル供給）',
    contributes: {
      commands: [
        {
          command: 'browser-ide.preview.stop',
          title: 'Browser IDE: プレビュー配信を停止'
        }
      ],
      configuration: {
        title: 'Browser IDE Preview',
        properties: {
          'browser-ide.preview.hostUrl': {
            type: 'string',
            default: 'https://swprev.staticode.f5.si/',
            description:
              '別オリジンプレビューホストのURL。設定するとプレビュー配信を別オリジンで行い、配信コンテンツをIDEから隔離する。空にすると同一オリジン版を使う。接続できない場合は同一オリジン版へのフォールバックを確認する（preview-host/README.md参照）'
          }
        }
      }
    }
  }),
  activate: (api) => [registerPreviewServer(api)]
}

const previewUiExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'preview-ui',
    displayName: 'Browser IDE Preview UI',
    description:
      'プレビューのiframeタブ・再読み込み/停止ボタン・配信中通知（配信実体はpreview-server拡張）',
    contributes: {
      commands: [
        {
          command: 'browser-ide.preview.serve',
          title: 'Browser IDE: フォルダをプレビュー配信'
        },
        {
          command: 'browser-ide.preview.serveExternal',
          title: 'Browser IDE: フォルダをプレビュー配信して新規タブで開く'
        },
        {
          command: 'browser-ide.preview.refresh',
          title: 'Browser IDE: プレビューを再読み込み'
        }
      ],
      menus: {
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
        ]
      },
      keybindings: [{ command: 'browser-ide.preview.serve', key: 'ctrl+alt+v' }]
    }
  }),
  // preview-server拡張より後にactivateされる（builtinExtensionsの順序）。
  // サーバが無効でもコマンドは登録し、実行時にその旨を表示する
  activate: (api) => [registerPreviewUi(api)]
}

const workspaceExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'workspace',
    displayName: 'Browser IDE Workspace',
    description:
      'Chromeのフォルダを開く（File System Access、/mntへマウント）とフォルダのアップロード',
    contributes: {
      commands: [
        { command: 'browser-ide.openFolder', title: 'Browser IDE: フォルダを開く' },
        {
          command: 'browser-ide.reopenFolder',
          title: 'Browser IDE: 前回のフォルダを再度開く'
        },
        {
          command: 'browser-ide.uploadFolder',
          title: 'Browser IDE: フォルダをアップロード'
        },
        {
          command: 'browser-ide.unmountFolder',
          title: 'Browser IDE: フォルダのマウントを解除'
        }
      ],
      menus: {
        'explorer/context': [
          {
            command: 'browser-ide.openFolder',
            group: 'navigation'
          },
          {
            command: 'browser-ide.reopenFolder',
            group: 'navigation'
          },
          {
            command: 'browser-ide.unmountFolder',
            when: 'resourcePath =~ /^\\/mnt\\//',
            group: 'navigation'
          },
          {
            command: 'browser-ide.uploadFolder',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
          }
        ]
      },
      keybindings: [
        { command: 'browser-ide.openFolder', key: 'ctrl+k ctrl+o' },
        { command: 'browser-ide.reopenFolder', key: 'ctrl+k ctrl+shift+o' }
      ]
    }
  }),
  activate: (api) => {
    const disposables: vscode.Disposable[] = [
      api.commands.registerCommand('browser-ide.openFolder', () =>
        openFolderCommand()
      ),
      api.commands.registerCommand('browser-ide.reopenFolder', () =>
        reopenFolderCommand()
      ),
      api.commands.registerCommand(
        'browser-ide.uploadFolder',
        (uri?: vscode.Uri) => uploadFolderCommand(uri)
      ),
      api.commands.registerCommand(
        'browser-ide.unmountFolder',
        (uri?: vscode.Uri) => unmountFolderCommand(uri)
      )
    ]
    void promptReopenLastFolder()
    return disposables
  }
}

const collabExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'collab',
    displayName: 'Browser IDE 共同編集 (Yjs)',
    description:
      'y-webrtcによる共同編集（ワークスペース共有、チャット、参加者表示）',
    contributes: {
      commands: [
        {
          command: 'browser-ide.collab.start',
          title: 'Browser IDE: 共同編集を開始 / 参加'
        },
        {
          command: 'browser-ide.collab.stop',
          title: 'Browser IDE: 共同編集を停止'
        },
        {
          command: 'browser-ide.collab.chat',
          title: 'Browser IDE: 共同編集チャットを開く'
        },
        {
          command: 'browser-ide.collab.copyInvite',
          title: 'Browser IDE: 共同編集の招待リンクをコピー'
        },
        { command: 'browser-ide.collab.menu', title: 'Browser IDE: 共同編集メニュー' },
        {
          command: 'browser-ide.collab.refreshView',
          title: 'Browser IDE: 共同編集ビューを更新',
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.collab.setName',
          title: 'Browser IDE: 共同編集の表示名を設定'
        },
        {
          command: 'browser-ide.collab.sendFile',
          title: 'Browser IDE: 共同編集チャットへファイルを添付'
        },
        {
          command: 'browser-ide.collab.sendRange',
          title: 'Browser IDE: 共同編集チャットへ選択範囲を送る'
        },
        {
          command: 'browser-ide.collab.shareTerminal',
          title: 'Browser IDE: 共同編集でターミナルを共有'
        },
        {
          command: 'browser-ide.collab.stopShareTerminal',
          title: 'Browser IDE: 共同編集のターミナル共有を停止'
        },
        {
          command: 'browser-ide.collab.openSharedTerminal',
          title: 'Browser IDE: 共同編集の共有ターミナルを開く'
        }
      ],
      viewsContainers: {
        activitybar: [
          {
            id: 'browser-ide-collab',
            title: '共同編集',
            icon: '$(broadcast)'
          }
        ]
      },
      views: {
        'browser-ide-collab': [
          {
            id: 'browser-ide.collabView',
            name: '共同編集（Yjs）'
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'browser-ide.collab.refreshView',
            when: 'view == browser-ide.collabView',
            group: 'navigation'
          }
        ],
        'editor/context': [
          {
            command: 'browser-ide.collab.sendRange',
            when: 'editorHasSelection',
            group: '9_cutcopypaste'
          }
        ]
      },
      configuration: {
        title: 'Browser IDE 共同編集',
        properties: {
          'browser-ide.collab.name': {
            type: 'string',
            default: '',
            description: '共同編集での表示名（空欄ならguest-xxxx）'
          },
          'browser-ide.collab.signalingUrls': {
            type: 'array',
            items: { type: 'string' },
            default: [],
            description:
              'y-webrtcシグナリングサーバURL一覧（空欄ならy-webrtc既定の公開サーバ）'
          }
        }
      }
    }
  }),
  activate: (api) => {
    // yjs / y-webrtcは開始時に遅延ロードする
    const load = () => import('../collab/collab')
    void load().then((collab) => collab.checkInviteHash())
    // アクティビティバーの共同編集ビュー（無効化時はdisposeで消える）
    const viewDisposables: vscode.Disposable[] = []
    void load().then((collab) =>
      viewDisposables.push(...collab.registerCollabView(api))
    )
    return [
      api.commands.registerCommand(
        'browser-ide.collab.start',
        async (options?: { room?: string; password?: string; name?: string }) =>
          (await load()).startCollab(options ?? {})
      ),
      api.commands.registerCommand('browser-ide.collab.stop', async () =>
        (await load()).stopCollab()
      ),
      api.commands.registerCommand('browser-ide.collab.chat', async () =>
        (await load()).openChatPanel()
      ),
      api.commands.registerCommand('browser-ide.collab.copyInvite', async () =>
        (await load()).copyInviteLink()
      ),
      api.commands.registerCommand('browser-ide.collab.menu', async () =>
        (await load()).collabMenu()
      ),
      api.commands.registerCommand(
        'browser-ide.collab.sendChat',
        async (text: string) => (await load()).sendChatMessage(text)
      ),
      api.commands.registerCommand('browser-ide.collab.sendFile', async () =>
        (await load()).sendFileToChatCommand()
      ),
      api.commands.registerCommand('browser-ide.collab.sendRange', async () =>
        (await load()).sendRangeToChatCommand()
      ),
      api.commands.registerCommand(
        'browser-ide.collab.shareTerminal',
        async (options?: { allowInput?: boolean }) =>
          (await load()).shareTerminalCommand(options)
      ),
      api.commands.registerCommand(
        'browser-ide.collab.stopShareTerminal',
        async () => (await load()).stopShareTerminalCommand()
      ),
      api.commands.registerCommand(
        'browser-ide.collab.openSharedTerminal',
        async () => (await load()).openSharedTerminalCommand()
      ),
      {
        dispose: () => {
          for (const disposable of viewDisposables) disposable.dispose()
          void load().then((collab) => collab.stopCollab())
        }
      }
    ]
  }
}

const arduinoExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'arduino',
    displayName: 'Browser IDE Arduino (ATmega328P)',
    description:
      'avr-gcc wasmでスケッチをコンパイルし、WebSerial + STK500でUno/Nanoへ書き込み。シリアルモニタ/プロッタ、example付き',
    contributes: {
      commands: [
        {
          command: 'browser-ide.arduino.compile',
          title: 'Arduino: スケッチをコンパイル'
        },
        {
          command: 'browser-ide.arduino.upload',
          title: 'Arduino: ボードへ書き込み'
        },
        {
          command: 'browser-ide.arduino.monitor',
          title: 'Arduino: シリアルモニタ'
        },
        {
          command: 'browser-ide.arduino.plotter',
          title: 'Arduino: シリアルプロッタ'
        },
        {
          command: 'browser-ide.arduino.newSketch',
          title: 'Arduino: 新規スケッチ'
        },
        {
          command: 'browser-ide.arduino.newExample',
          title: 'Arduino: 新規example'
        },
        {
          command: 'browser-ide.arduino.libraryManager',
          title: 'Arduino: ライブラリマネージャ'
        },
        {
          command: 'browser-ide.arduino.selectBoard',
          title: 'Arduino: ボードを選択'
        },
        {
          command: 'browser-ide.arduino.refreshView',
          title: 'Arduino: ビューを更新',
          icon: '$(refresh)'
        }
      ],
      viewsContainers: {
        activitybar: [
          {
            id: 'browser-ide-arduino',
            title: 'Arduino',
            icon: '$(circuit-board)'
          }
        ]
      },
      views: {
        'browser-ide-arduino': [
          {
            id: 'browser-ide.arduinoView',
            name: 'Arduino（ATmega328P）'
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'browser-ide.arduino.refreshView',
            when: 'view == browser-ide.arduinoView',
            group: 'navigation'
          }
        ]
      },
      languages: [
        {
          id: 'cpp',
          extensions: ['.ino']
        }
      ],
      configuration: {
        title: 'Browser IDE Arduino',
        properties: {
          'browser-ide.arduino.board': {
            type: 'string',
            enum: ['uno', 'nano', 'nano-old'],
            default: 'uno',
            description:
              '書き込み先ボード（ATmega328Pのみ）。uno/nanoは115200bps、nano-oldは旧ブートローダ57600bps'
          }
        }
      }
    }
  }),
  activate: (api) => [
    api.commands.registerCommand('browser-ide.arduino.compile', () =>
      arduinoCompileCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.upload', () =>
      arduinoUploadCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.monitor', () =>
      arduinoMonitorCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.plotter', () =>
      arduinoPlotterCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.newSketch', () =>
      arduinoNewSketchCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.newExample', () =>
      arduinoNewExampleCommand()
    ),
    ...registerArduinoView(api),
    registerExternalCommand({
      names: ['arduino'],
      helpLines: [
        '  arduino compile <sketch.ino>  ATmega328P向けにコンパイル',
        '  arduino upload <sketch.ino>   WebSerialで書き込み（monitor/newも可）'
      ],
      handler: arduinoCommandHandler
    }),
    {
      dispose: () => {
        void stopSerialMonitor()
      }
    }
  ]
}

const builtinExtensions: BuiltinExtension[] = [
  coreExtension,
  shellExtension,
  clangExtension,
  elfExtension,
  pythonExtension,
  nodeExtension,
  clangdExtension,
  pyrightExtension,
  gitExtension,
  previewServerExtension,
  previewUiExtension,
  workspaceExtension,
  collabExtension,
  arduinoExtension
]

interface ExtensionState {
  definition: BuiltinExtension
  result: RegisterLocalProcessExtensionResult | null
  disposables: vscode.Disposable[]
  active: boolean
  /** 無効化フラグによりviewsContainersを除いて登録したか */
  strippedView: boolean
}

const states = new Map<string, ExtensionState>()

function extensionId(definition: BuiltinExtension): string {
  const m = definition.manifest as { publisher: string; name: string }
  return `${m.publisher}.${m.name}`
}

// 無効化された内蔵拡張のアクティビティバーアイコンを消すためのフラグ。
// workbench初期化前の登録時点では有効/無効を判定できない（isEnabledは
// 初期化後）ため、前回起動時に無効だった拡張IDをlocalStorageへ写し、
// 次回登録時にviewsContainers/viewsを除いたmanifestで登録する。
// 拡張自体は@builtinに残るので再有効化できる。
const DISABLED_STORAGE_KEY = 'browser-ide.disabledExtensions'

function disabledExtensionIds(): Set<string> {
  try {
    const parsed = JSON.parse(
      localStorage.getItem(DISABLED_STORAGE_KEY) ?? '[]'
    ) as unknown
    return new Set(Array.isArray(parsed) ? parsed.map(String) : [])
  } catch {
    return new Set()
  }
}

function setExtensionDisabledFlag(id: string, disabled: boolean): void {
  const ids = disabledExtensionIds()
  if (disabled) ids.add(id)
  else ids.delete(id)
  localStorage.setItem(DISABLED_STORAGE_KEY, JSON.stringify([...ids]))
}

function hasViewContainer(definition: BuiltinExtension): boolean {
  const contributes = (
    definition.manifest as { contributes?: Record<string, unknown> }
  ).contributes
  return contributes?.viewsContainers != null
}

function registerState(state: ExtensionState): void {
  if (state.result != null) return
  let manifest = state.definition.manifest
  state.strippedView = false
  if (
    hasViewContainer(state.definition) &&
    disabledExtensionIds().has(extensionId(state.definition))
  ) {
    const clone = JSON.parse(JSON.stringify(manifest)) as {
      contributes?: Record<string, unknown>
    }
    if (clone.contributes) {
      delete clone.contributes.viewsContainers
      delete clone.contributes.views
    }
    manifest = clone as Manifest
    state.strippedView = true
  }
  state.result = registerExtension(
    manifest,
    ExtensionHostKind.LocalProcess,
    // system扱いにしないと拡張機能ビューの@builtinにも@installedにも出ない
    { system: true }
  )
}

/**
 * workbench初期化前に全内蔵拡張を登録する（setup.tsから呼ぶ）。
 * 初期化後のdeltaExtensions追加だと拡張機能ビュー（@builtin）の
 * スキャン対象に入らないため、登録だけ先に行いactivateは後で行う。
 */
export function registerBuiltinExtensions(): void {
  for (const definition of builtinExtensions) {
    const id = extensionId(definition)
    if (!states.has(id)) {
      states.set(id, {
        definition,
        result: null,
        disposables: [],
        active: false,
        strippedView: false
      })
    }
    registerState(states.get(id) as ExtensionState)
  }
}

async function activateExtension(state: ExtensionState): Promise<void> {
  registerState(state)
  const result = state.result as RegisterLocalProcessExtensionResult
  if (extensionId(state.definition) === 'browser-ide.core') {
    // モジュールがimportする既定APIはcore拡張のものにする
    await result.setAsDefaultApi()
  }
  const enabled = await result.isEnabled().catch(() => true)
  if (!enabled) {
    console.warn(`内蔵拡張が無効化されています: ${extensionId(state.definition)}`)
    // 拡張機能タブで無効化されている: 登録だけしてactivateしない。
    // シェルは既定ターミナルバックエンド側にも反映する
    if (extensionId(state.definition) === 'browser-ide.terminal') {
      setShellEnabled(false)
    }
    setExtensionDisabledFlag(extensionId(state.definition), true)
    state.active = false
    // アイコン付き拡張は、次回起動時の登録でアイコンが消える。
    // 今回分がまだ表示されている場合はリロードを案内する
    if (hasViewContainer(state.definition) && !state.strippedView) {
      // activate全体を止めないよう案内は待たない
      void result
        .getApi()
        .then((api) =>
          api.window.showInformationMessage(
            `${extensionId(state.definition)} の無効化をアイコンへ反映するにはリロードが必要です。`,
            '今すぐリロード'
          )
        )
        .then((action) => {
          if (action === '今すぐリロード') window.location.reload()
        })
        .catch(() => {})
    }
    return
  }
  setExtensionDisabledFlag(extensionId(state.definition), false)
  const api = await result.getApi()
  state.disposables = state.definition.activate(api)
  state.active = true
  if (state.strippedView) {
    // 前回無効だったためアイコン無しで登録されている。再有効化を
    // アイコンへ反映するにはリロードが要る（activate全体は止めない）
    void api.window
      .showInformationMessage(
        `${extensionId(state.definition)} のアイコンを表示するにはリロードが必要です。`,
        '今すぐリロード'
      )
      .then((action) => {
        if (action === '今すぐリロード') window.location.reload()
      })
  }
}

async function deactivateExtension(state: ExtensionState): Promise<void> {
  for (const disposable of state.disposables.reverse()) {
    try {
      disposable.dispose()
    } catch (e) {
      console.warn(`拡張の後始末に失敗 (${extensionId(state.definition)}):`, e)
    }
  }
  state.disposables = []
  state.active = false
  setExtensionDisabledFlag(extensionId(state.definition), true)
  await state.result?.dispose().catch(() => {})
  state.result = null
}

/** 全内蔵拡張を登録し、有効なものをactivateする。 */
export async function activateBuiltinExtensions(): Promise<void> {
  registerBuiltinExtensions()
  for (const definition of builtinExtensions) {
    const state = states.get(extensionId(definition)) as ExtensionState
    await activateExtension(state)
  }
  installTestHook()
  // 検証・デバッグ用: 実行中の有効化/無効化（後始末の確認に使う）
  const hook = (window as unknown as { __browserIde: Record<string, unknown> })
    .__browserIde
  hook.extensions = {
    list: () =>
      [...states.entries()].map(([id, state]) => ({ id, active: state.active })),
    disable: async (id: string) => {
      const state = states.get(id)
      if (state) await deactivateExtension(state)
    },
    enable: async (id: string) => {
      const state = states.get(id)
      if (state && !state.active) await activateExtension(state)
    },
    installVsixBytes: async (bytes: number[]) => {
      await installVsixBytes(vscode, new Uint8Array(bytes))
    },
    uninstallVsix: async (id: string) => {
      await uninstallVsixById(id)
    }
  }
  // 検証用: STK500プロトコルをモックtransportで単体検証できるようにする
  hook.arduino = { compileSketch, parseIntelHex, preprocessSketch, stk500Upload, parsePlotLine, ARDUINO_EXAMPLES, copyExampleToWorkspace, userLibraryExamples, EMPTY_SKETCH }
}
