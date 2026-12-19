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
  LOCALE_STORAGE_KEY,
  clearUrlAppliedLocale,
  currentLocale,
  t,
  urlAppliedLocale
} from '../i18n'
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
  registerPipelineHandler,
  setRootfsCommandFinder,
  setRootfsCommandLister,
  setRootfsCommandPathFinder
} from '../shell/shell'
import { registerPdfViewer } from '../pdf/pdf-viewer'
import { registerArchiveEditor } from '../archive/archive-editor'
import {
  registerDisplay,
  setDisplayEnabled,
  setDisplayResolutionFromConfig,
  setPySide6Mode
} from '../display/display-tab'
import { registerDrive } from '../drive/drive'
import { registerDropbox } from '../dropbox/dropbox'
import { registerJupyter } from '../jupyter/notebook'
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
import { attachConsoleChannel } from './console-channel'
import {
  ARDUINO_EXAMPLES,
  copyExampleToWorkspace,
  userLibraryExamples
} from '../arduino/arduino-examples'
import { parsePlotLine } from '../arduino/arduino-serial-ui'
import { registerDiagramEditor } from '../arduino/diagram-editor'
import {
  EMPTY_SKETCH,
  arduinoCommandHandler,
  arduinoCompileCommand,
  arduinoEmulateCommand,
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
  stopEmulator,
  stopSerialMonitor
} from '../arduino/arduino'
import { clearCacheAndReloadCommand, openRecoveryPageCommand } from './cache'
import {
  homeBackendInfo,
  refreshHomeBackendInfo,
  setHomeBackendPreference,
  type HomeBackendPreference
} from './avfs-home'
import {
  applyLightweightPresetCommand,
  restoreLightweightPresetCommand
} from './lightweight'
import { findRootfsCommand, listRootfsCommands, setAptMirrorUrl } from '../deb/deb'
import { manCommand } from '../deb/man'
import {
  aptCommandHandler,
  avfsPipelineHandler,
  clangCommandHandler,
  dpkgCommandHandler,
  elfCommandHandler,
  elfPathHandler,
  javaCommandHandler,
  nodeBinHandler,
  nodeCommandHandler,
  nodePathHandler,
  npmCommandHandler,
  pipCommandHandler,
  pythonCommandHandler,
  rootfsPathHandler,
  setJavaEnabled,
  setJavaGuiMode,
  setMemoryBudgetMB,
  setPythonWarmPool,
  setRuntimePool,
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
    description: t('ext.core.description'),
    contributes: {
      commands: [
        {
          command: 'browser-ide.installVsix',
          title: t('cmd.installVsix')
        },
        {
          command: 'browser-ide.installVsixFromUrl',
          title: t('cmd.installVsixFromUrl')
        },
        {
          command: 'browser-ide.uninstallVsix',
          title: t('cmd.uninstallVsix')
        },
        {
          command: 'browser-ide.debug.showInfo',
          title: t('cmd.debugShowInfo')
        },
        {
          command: 'browser-ide.display.open',
          title: t('cmd.displayOpen')
        },
        {
          command: 'browser-ide.clearCacheAndReload',
          title: t('cmd.clearCache')
        },
        {
          command: 'browser-ide.openRecoveryPage',
          title: t('cmd.openRecovery')
        },
        {
          command: 'browser-ide.installedExtensions.refresh',
          title: t('cmd.installedRefresh'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.lightweight.apply',
          title: t('cmd.lightweightApply')
        },
        {
          command: 'browser-ide.lightweight.restore',
          title: t('cmd.lightweightRestore')
        }
      ],
      // 標準の@installedは内蔵拡張を除外し、拡張機能コンテナ自体も
      // rejectAddedViewsでビュー追加不可のため、内蔵含む一覧は
      // 自前のアクティビティバーアイコンで出す（項目クリックで標準の詳細画面へ）
      viewsContainers: {
        activitybar: [
          {
            id: 'browser-ide-extensions',
            title: t('view.extensionsContainer'),
            icon: '$(extensions)'
          }
        ]
      },
      views: {
        'browser-ide-extensions': [
          {
            id: 'browser-ide.installedExtensionsView',
            name: t('view.installedExtensions')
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
              t('config.locale')
          },
          'browser-ide.debug.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.debugEnabled')
          },
          'browser-ide.console.enabled': {
            type: 'boolean',
            default: true,
            description: t('config.consoleEnabled')
          },
          'browser-ide.memory.idleShutdownMinutes': {
            type: 'number',
            default: 10,
            minimum: 0,
            description:
              t('config.idleShutdown')
          },
          'browser-ide.runtime.pool.clang': {
            type: 'number',
            default: 2,
            minimum: 1,
            description:
              t('config.runtimePoolClang')
          },
          'browser-ide.runtime.python.warmPool': {
            type: 'number',
            default: 2,
            minimum: 0,
            description:
              t('config.runtimePythonWarmPool')
          },
          'browser-ide.runtime.python.pyside6': {
            type: 'string',
            enum: ['disabled', 'native'],
            default: 'disabled',
            description:
              t('config.runtimePythonPySide6')
          },
          'browser-ide.runtime.pool.python': {
            type: 'number',
            default: 0,
            minimum: 0,
            description:
              t('config.runtimePoolPython')
          },
          'browser-ide.runtime.memoryBudgetMB': {
            type: 'number',
            default: 512,
            minimum: 64,
            description:
              t('config.runtimeMemoryBudget')
          },
          'browser-ide.runtime.pool.elf': {
            type: 'number',
            default: 4,
            minimum: 1,
            description:
              t('config.runtimePoolElf')
          },
          'browser-ide.runtime.pool.node': {
            type: 'number',
            default: 8,
            minimum: 1,
            description:
              t('config.runtimePoolNode')
          },
          'browser-ide.runtime.pool.wasi': {
            type: 'number',
            default: 8,
            minimum: 1,
            description:
              t('config.runtimePoolWasi')
          },
          'browser-ide.runtime.fs.backend': {
            type: 'string',
            enum: ['opfs', 'indexeddb'],
            default: 'opfs',
            description:
              t('config.runtimeFsBackend')
          },
          'browser-ide.runtime.display.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.runtimeDisplayEnabled')
          },
          'browser-ide.runtime.display.width': {
            type: 'number',
            default: 640,
            minimum: 320,
            maximum: 3840,
            description: t('config.runtimeDisplayWidth')
          },
          'browser-ide.runtime.display.height': {
            type: 'number',
            default: 400,
            minimum: 240,
            maximum: 2160,
            description: t('config.runtimeDisplayHeight')
          },
          'browser-ide.runtime.java.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.runtimeJavaEnabled')
          },
          'browser-ide.runtime.java.guiMode': {
            type: 'string',
            enum: ['xwayland', 'copy', 'overlay'],
            default: 'xwayland',
            description:
              t('config.runtimeJavaGuiMode')
          },
          'browser-ide.runtime.pool.java': {
            type: 'number',
            default: 1,
            minimum: 1,
            description:
              t('config.runtimePoolJava')
          }
        }
      }
    }
  }),
  activate: (api) => {
    // ?lang= 初回適用分をbrowser-ide.locale設定へ永続化する
    // （settings.jsonが既にあった場合はシードで書けていないため。
    // 明示設定との競合はsetup側で解消済み）
    const urlLocale = urlAppliedLocale()
    if (urlLocale != null) {
      clearUrlAppliedLocale()
      void api.workspace
        .getConfiguration('browser-ide')
        .update('locale', urlLocale, api.ConfigurationTarget.Global)
        .then(undefined, () => {})
    } else {
      // 起動前にsettings.jsonを手編集していた等、設定と起動時言語が
      // 食い違う場合は設定側へ寄せてリロードを案内する
      const configured = api.workspace
        .getConfiguration('browser-ide')
        .get<string>('locale', 'ja')
      if (configured !== currentLocale()) {
        localStorage.setItem(LOCALE_STORAGE_KEY, configured)
        void api.window
          .showInformationMessage(
            t('locale.reloadPrompt'),
            t('common.reloadNow')
          )
          .then((action) => {
            if (action === t('common.reloadNow')) window.location.reload()
          })
      }
    }
    const disposables: vscode.Disposable[] = [
      // console・全エラーの出力チャンネル「console」（捕捉自体は
      // main.tsで起動直後から仕掛けてあり、ここで流し込む）
      ...attachConsoleChannel(api),
      ...registerDisplay(api),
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
      api.commands.registerCommand('browser-ide.openRecoveryPage', () =>
        openRecoveryPageCommand()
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
          t('locale.reloadPrompt'),
          t('common.reloadNow')
        )
        if (action === t('common.reloadNow')) window.location.reload()
      })
    ]
    // 新実行基盤（async-vfs）の pool / warmPool 等を設定から反映する
    const applyRuntimeEngines = (): void => {
      // 同時実行上限はProcessManager生成時に固定される（変更はリロード後）
      const pool = api.workspace.getConfiguration('browser-ide.runtime.pool')
      setRuntimePool('elf', pool.get<number>('elf', 4))
      setRuntimePool('node', pool.get<number>('node', 8))
      setRuntimePool('wasi', pool.get<number>('wasi', 8))
      setRuntimePool('clang', pool.get<number>('clang', 2))
      // python は 0 = 動的上限（コア数・メモリから 2〜6）
      setRuntimePool('python', pool.get<number>('python', 0))
      setPythonWarmPool(
        api.workspace
          .getConfiguration('browser-ide.runtime.python')
          .get<number>('warmPool', 2)
      )
      setMemoryBudgetMB(
        api.workspace
          .getConfiguration('browser-ide.runtime')
          .get<number>('memoryBudgetMB', 512)
      )
      const displayConfig = api.workspace.getConfiguration(
        'browser-ide.runtime.display'
      )
      setPySide6Mode(
        api.workspace
          .getConfiguration('browser-ide.runtime.python')
          .get<string>('pyside6', 'disabled')
      )
      setDisplayEnabled(displayConfig.get<boolean>('enabled', true))
      setDisplayResolutionFromConfig(
        displayConfig.get<number>('width', 640),
        displayConfig.get<number>('height', 400)
      )
      setRuntimePool('java', pool.get<number>('java', 1))
      const javaConfig = api.workspace.getConfiguration(
        'browser-ide.runtime.java'
      )
      setJavaEnabled(javaConfig.get<boolean>('enabled', true))
      setJavaGuiMode(javaConfig.get<string>('guiMode', 'xwayland'))
    }
    applyRuntimeEngines()
    // /home保存実体の切替はデーモン起動時に決まるためリロード後に効く。
    // 起動時の希望値と違う値へ変えたらリロードを案内する
    // （実体を戻してもファイルは自動では戻らない旨も文面に含む）
    const startupBackend = homeBackendInfo()?.requested
    const applyHomeBackend = async (): Promise<void> => {
      const backend = api.workspace
        .getConfiguration('browser-ide.runtime.fs')
        .get<string>('backend', 'opfs')
      const preference: HomeBackendPreference =
        backend === 'indexeddb' ? 'indexeddb' : 'opfs'
      setHomeBackendPreference(preference)
      if (startupBackend != null && preference !== startupBackend) {
        const action = await api.window.showInformationMessage(
          t('homeBackend.reloadPrompt'),
          t('common.reloadNow')
        )
        if (action === t('common.reloadNow')) window.location.reload()
      }
    }
    disposables.push(
      api.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browser-ide.runtime')) {
          applyRuntimeEngines()
        }
        if (event.affectsConfiguration('browser-ide.runtime.fs.backend')) {
          void applyHomeBackend()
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
    // eviction対策（/home実体・設定・拡張記録の保護）
    void requestStoragePersistence()
    // /home実体とクォータ目安をデバッグログへ出す（表示用）
    void refreshHomeBackendInfo().then((home) => {
      if (home != null) {
        debugLog(
          `/home実体: requested=${home.requested} actual=${home.actual}` +
            (home.fallbackReason != null
              ? ` fallbackReason=${home.fallbackReason}`
              : '') +
            ` persisted=${home.persisted} usage=${home.usage ?? '?'} ` +
            `quota=${home.quota ?? '?'}`
        )
      }
    })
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

export { LOCALE_STORAGE_KEY }

const shellExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'terminal',
    displayName: 'Browser IDE Shell',
    description: t('ext.shell.description'),
    contributes: {
      commands: [
        { command: 'browser-ide.openShell', title: t('cmd.openShell') },
        {
          command: 'workbench.action.terminal.copySelection',
          title: t('cmd.terminalCopy')
        },
        {
          command: 'workbench.action.terminal.paste',
          title: t('cmd.terminalPaste')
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
              t('config.shellColor')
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
      // 全段avfs対象のパイプラインを同時実行へ接続する
      registerPipelineHandler(avfsPipelineHandler),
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
      t('ext.clang.description')
  }),
  activate: () => [
    registerExternalCommand({
      names: ['clang', 'clang++', 'wasm-ld'],
      helpLines: [t('help.clang'), t('help.wasmLd')],
      handler: clangCommandHandler
    }),
    registerExternalCommand({
      match: (command) => command.includes('/'),
      priority: -1,
      helpLines: [t('help.wasm')],
      handler: wasmCommandHandler
    }),
  ]
}

const elfExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'elf',
    displayName: 'Browser IDE Linux ELF (blink)',
    description:
      t('ext.elf.description'),
    contributes: {
      configuration: {
        title: 'Browser IDE apt',
        properties: {
          'browser-ide.apt.mirrorUrl': {
            type: 'string',
            default: 'https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian',
            description:
              t('config.aptMirror')
          }
        }
      }
    }
  }),
  activate: (api) => {
    const applyMirror = (): void => {
      const config = api.workspace.getConfiguration('browser-ide.apt')
      setAptMirrorUrl(
        config.get<string>('mirrorUrl', 'https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian')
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
    // shebangスクリプト（ps2pdf等）実行用: rootfsコマンドの実FSパス
    setRootfsCommandPathFinder(findRootfsCommand)
    return [
      {
        dispose: () => {
          setRootfsCommandFinder(null)
          setRootfsCommandLister(null)
          setRootfsCommandPathFinder(null)
        }
      },
      api.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('browser-ide.apt')) applyMirror()
      }),
      registerExternalCommand({
        names: ['elf'],
        helpLines: [t('help.elf')],
        handler: elfCommandHandler
      }),
      registerExternalCommand({
        // wasm実行（priority -1）より先にELF判定する。ELFでなければ
        // nullを返してwasm実行へフォールスルーする
        match: (command) => command.includes('/'),
        priority: 0,
        helpLines: [t('help.elfPath')],
        handler: elfPathHandler
      }),
      registerExternalCommand({
        names: ['dpkg'],
        helpLines: [
          t('help.dpkg')
        ],
        handler: dpkgCommandHandler
      }),
      registerExternalCommand({
        names: ['man'],
        helpLines: [t('help.man')],
        handler: manCommand
      }),
      registerExternalCommand({
        names: ['apt', 'apt-get'],
        helpLines: [
          t('help.apt')
        ],
        handler: aptCommandHandler
      }),
      registerExternalCommand({
        // rootfsの/usr/bin等にあるコマンドのPATH解決（他に担当が無い場合のみ）
        match: (command) => !command.includes('/'),
        priority: -2,
        handler: rootfsPathHandler
      }),
    ]
  }
}

const pythonExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'python',
    displayName: 'Browser IDE Python (Pyodide)',
    description: t('ext.python.description')
  }),
  activate: () => [
    registerExternalCommand({
      names: ['python', 'python3'],
      helpLines: [
        t('help.python')
      ],
      handler: pythonCommandHandler
    }),
    registerExternalCommand({
      names: ['pip', 'pip3'],
      helpLines: [
        t('help.pip')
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
      t('ext.node.description')
  }),
  activate: () => [
    registerExternalCommand({
      names: ['node'],
      helpLines: [
        t('help.node')
      ],
      handler: nodeCommandHandler
    }),
    registerExternalCommand({
      names: ['npm'],
      helpLines: [
        t('help.npm')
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
  ]
}

const javaExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'java',
    displayName: 'Browser IDE Java (OpenJDK 21)',
    description: t('ext.java.description')
  }),
  activate: () => [
    registerExternalCommand({
      names: ['java', 'javac'],
      helpLines: [t('help.java')],
      handler: javaCommandHandler
    })
  ]
}

const clangdExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'clangd',
    displayName: 'Browser IDE clangd',
    description: t('ext.clangd.description'),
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
          title: t('cmd.restartClangd')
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
              t('config.clangdEnabled')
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
    description: t('ext.pyright.description'),
    activationEvents: ['onStartupFinished', 'onLanguage:python'],
    contributes: {
      commands: [
        {
          command: 'browser-ide.lsp.restart.pyright',
          title: t('cmd.restartPyright')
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
              t('config.pyrightEnabled')
          },
          'browser-ide.lsp.pyright.typeCheckingMode': {
            type: 'string',
            enum: ['off', 'basic', 'standard', 'strict'],
            default: 'standard',
            description: t('config.pyrightMode')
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
    description: t('ext.git.description'),
    // ソース管理viewの大きなアクションボタン（コミット／同期）
    enabledApiProposals: ['scmActionButton'],
    contributes: {
      commands: [
        { command: 'browser-ide.git.commit', title: t('cmd.gitCommit') },
        { command: 'browser-ide.git.sync', title: t('cmd.gitSync') },
        { command: 'browser-ide.git.pull', title: t('cmd.gitPull') },
        { command: 'browser-ide.git.push', title: t('cmd.gitPush') },
        {
          command: 'browser-ide.git.stage',
          title: t('cmd.gitStage'),
          icon: '$(add)'
        },
        {
          command: 'browser-ide.git.unstage',
          title: t('cmd.gitUnstage'),
          icon: '$(remove)'
        },
        { command: 'browser-ide.git.stageAll', title: t('cmd.gitStageAll') },
        { command: 'browser-ide.git.refresh', title: t('cmd.gitRefresh') },
        {
          command: 'browser-ide.git.checkoutBranch',
          title: t('cmd.gitCheckout')
        },
        { command: 'browser-ide.git.openDiff', title: t('cmd.gitOpenDiff') },
        {
          command: 'browser-ide.git.setToken',
          title: t('cmd.gitSetToken')
        },
        {
          command: 'browser-ide.git.deleteToken',
          title: t('cmd.gitDeleteToken')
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
      helpLines: [t('help.git')],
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
      t('ext.previewServer.description'),
    contributes: {
      commands: [
        {
          command: 'browser-ide.preview.stop',
          title: t('cmd.previewStop')
        }
      ],
      configuration: {
        title: 'Browser IDE Preview',
        properties: {
          'browser-ide.preview.hostUrl': {
            type: 'string',
            default: 'https://code-static-prev-host.pages.dev/',
            description:
              t('config.previewHost')
          },
          'browser-ide.preview.sameOrigin.allowScripts': {
            type: 'boolean',
            default: false,
            description:
              t('config.previewSameOriginAllowScripts')
          },
          'browser-ide.preview.openLinksInIframe': {
            type: 'boolean',
            default: true,
            description:
              t('config.previewOpenLinksInIframe')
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
      t('ext.previewUi.description'),
    contributes: {
      commands: [
        {
          command: 'browser-ide.preview.serve',
          title: t('cmd.previewServe')
        },
        {
          command: 'browser-ide.preview.serveExternal',
          title: t('cmd.previewServeExternal')
        },
        {
          command: 'browser-ide.preview.refresh',
          title: t('cmd.previewRefresh')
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
      t('ext.workspace.description'),
    contributes: {
      commands: [
        { command: 'browser-ide.openFolder', title: t('cmd.openFolder') },
        {
          command: 'browser-ide.reopenFolder',
          title: t('cmd.reopenFolder')
        },
        {
          command: 'browser-ide.uploadFolder',
          title: t('cmd.uploadFolder')
        },
        {
          command: 'browser-ide.unmountFolder',
          title: t('cmd.unmountFolder')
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
    displayName: t('ext.collab.displayName'),
    description:
      t('ext.collab.description'),
    contributes: {
      commands: [
        {
          command: 'browser-ide.collab.start',
          title: t('cmd.collabStart')
        },
        {
          command: 'browser-ide.collab.stop',
          title: t('cmd.collabStop')
        },
        {
          command: 'browser-ide.collab.chat',
          title: t('cmd.collabChat')
        },
        {
          command: 'browser-ide.collab.copyInvite',
          title: t('cmd.collabCopyInvite')
        },
        { command: 'browser-ide.collab.menu', title: t('cmd.collabMenu') },
        {
          command: 'browser-ide.collab.refreshView',
          title: t('cmd.collabRefresh'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.collab.setName',
          title: t('cmd.collabSetName')
        },
        {
          command: 'browser-ide.collab.sendFile',
          title: t('cmd.collabSendFile')
        },
        {
          command: 'browser-ide.collab.sendRange',
          title: t('cmd.collabSendRange')
        },
        {
          command: 'browser-ide.collab.shareTerminal',
          title: t('cmd.collabShareTerminal')
        },
        {
          command: 'browser-ide.collab.stopShareTerminal',
          title: t('cmd.collabStopShareTerminal')
        },
        {
          command: 'browser-ide.collab.openSharedTerminal',
          title: t('cmd.collabOpenSharedTerminal')
        }
      ],
      viewsContainers: {
        activitybar: [
          {
            id: 'browser-ide-collab',
            title: t('view.collabContainer'),
            icon: '$(broadcast)'
          }
        ]
      },
      views: {
        'browser-ide-collab': [
          {
            id: 'browser-ide.collabView',
            name: t('view.collab')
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
        title: t('config.collabTitle'),
        properties: {
          'browser-ide.collab.name': {
            type: 'string',
            default: '',
            description: t('config.collabName')
          },
          'browser-ide.collab.signalingUrls': {
            type: 'array',
            items: { type: 'string' },
            default: [],
            description:
              t('config.collabSignaling')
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
      t('ext.arduino.description'),
    contributes: {
      commands: [
        {
          command: 'browser-ide.arduino.compile',
          title: t('cmd.arduinoCompile')
        },
        {
          command: 'browser-ide.arduino.upload',
          title: t('cmd.arduinoUpload')
        },
        {
          command: 'browser-ide.arduino.emulate',
          title: t('cmd.arduinoEmulate')
        },
        {
          command: 'browser-ide.arduino.monitor',
          title: t('cmd.arduinoMonitor')
        },
        {
          command: 'browser-ide.arduino.plotter',
          title: t('cmd.arduinoPlotter')
        },
        {
          command: 'browser-ide.arduino.newSketch',
          title: t('cmd.arduinoNewSketch')
        },
        {
          command: 'browser-ide.arduino.newExample',
          title: t('cmd.arduinoNewExample')
        },
        {
          command: 'browser-ide.arduino.libraryManager',
          title: t('cmd.arduinoLibraryManager')
        },
        {
          command: 'browser-ide.arduino.selectBoard',
          title: t('cmd.arduinoSelectBoard')
        },
        {
          command: 'browser-ide.arduino.refreshView',
          title: t('cmd.arduinoRefresh'),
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
            name: t('view.arduino')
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
      customEditors: [
        {
          viewType: 'browser-ide.diagramEditor',
          displayName: 'Diagram Editor',
          selector: [{ filenamePattern: 'diagram.json' }],
          priority: 'default'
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
              t('config.arduinoBoard')
          }
          // browser-ide.arduino.emulatorUrl はエミュレーターの
          // IDE内蔵化（2026-12-16）で廃止した。既存設定は無視される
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
    api.commands.registerCommand('browser-ide.arduino.emulate', () =>
      arduinoEmulateCommand()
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
    ...registerDiagramEditor(api),
    registerExternalCommand({
      names: ['arduino'],
      helpLines: [
        t('help.arduinoCompile'),
        t('help.arduinoUpload'),
        t('help.arduinoEmulate')
      ],
      handler: arduinoCommandHandler
    }),
    {
      dispose: () => {
        stopEmulator()
        void stopSerialMonitor()
      }
    }
  ]
}

const pdfExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'pdf',
    displayName: 'Browser IDE PDF Viewer',
    description: t('ext.pdf.description'),
    activationEvents: ['onStartupFinished', 'onCustomEditor:browser-ide.pdfPreview'],
    contributes: {
      customEditors: [
        {
          viewType: 'browser-ide.pdfPreview',
          displayName: 'PDF Preview',
          selector: [{ filenamePattern: '*.pdf' }],
          priority: 'default'
        }
      ]
    }
  }),
  activate: (api) => registerPdfViewer(api)
}

const archiveExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'archive',
    displayName: 'Browser IDE Archive Installer',
    description: t('ext.archive.description'),
    activationEvents: [
      'onStartupFinished',
      'onCustomEditor:browser-ide.archiveEditor'
    ],
    contributes: {
      customEditors: [
        {
          viewType: 'browser-ide.archiveEditor',
          displayName: 'Archive Installer',
          selector: [
            { filenamePattern: '*.vsix' },
            { filenamePattern: '*.zip' },
            { filenamePattern: '*.deb' }
          ],
          priority: 'default'
        }
      ]
    }
  }),
  activate: (api) => registerArchiveEditor(api)
}

const jupyterExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'jupyter',
    displayName: 'Browser IDE Jupyter Notebook',
    description: t('ext.jupyter.description'),
    activationEvents: ['onStartupFinished', 'onNotebook:jupyter-notebook'],
    contributes: {
      notebooks: [
        {
          type: 'jupyter-notebook',
          displayName: 'Jupyter Notebook',
          selector: [{ filenamePattern: '*.ipynb' }]
        }
      ],
      commands: [
        {
          command: 'browser-ide.jupyter.newNotebook',
          title: t('cmd.jupyterNewNotebook')
        },
        {
          command: 'browser-ide.jupyter.restartKernel',
          title: t('cmd.jupyterRestartKernel')
        },
        {
          command: 'browser-ide.jupyter.clearOutputs',
          title: t('cmd.jupyterClearOutputs')
        }
      ],
      menus: {
        'notebook/toolbar': [
          {
            command: 'browser-ide.jupyter.restartKernel',
            group: 'navigation'
          },
          {
            command: 'browser-ide.jupyter.clearOutputs',
            group: 'navigation'
          }
        ]
      }
    }
  }),
  activate: (api) => registerJupyter(api)
}

const driveExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'drive',
    displayName: 'Browser IDE Google Drive',
    description: t('ext.drive.description'),
    // ソース管理viewの大きなアクションボタン（アップロード／同期）
    enabledApiProposals: ['scmActionButton'],
    // アカウントメニューからサインイン／サインアウトできるよう、
    // 認証プロバイダとして宣言する（登録本体はdrive.ts）
    activationEvents: [
      'onStartupFinished',
      'onAuthenticationRequest:browser-ide-google-drive'
    ],
    contributes: {
      authentication: [
        { id: 'browser-ide-google-drive', label: 'Google Drive' }
      ],
      commands: [
        {
          command: 'browser-ide.drive.connect',
          title: t('cmd.driveConnect')
        },
        {
          command: 'browser-ide.drive.disconnect',
          title: t('cmd.driveDisconnect')
        },
        {
          command: 'browser-ide.drive.signIn',
          title: t('cmd.driveSignIn')
        },
        { command: 'browser-ide.drive.sync', title: t('cmd.driveSync') },
        {
          command: 'browser-ide.drive.import',
          title: t('cmd.driveImport')
        },
        {
          command: 'browser-ide.drive.openFolder',
          title: t('cmd.driveOpenFolder')
        },
        {
          command: 'browser-ide.drive.history',
          title: t('cmd.driveHistory')
        },
        { command: 'browser-ide.drive.save', title: t('cmd.driveSave') },
        {
          command: 'browser-ide.drive.openMerge',
          title: t('cmd.driveOpenMerge')
        },
        {
          command: 'browser-ide.drive.resolveConflictLocal',
          title: t('cmd.driveResolveLocal')
        },
        {
          command: 'browser-ide.drive.resolveConflictRemote',
          title: t('cmd.driveResolveRemote')
        },
        {
          command: 'browser-ide.drive.refreshScm',
          title: t('cmd.driveRefreshScm'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.drive.refreshTimeline',
          title: t('cmd.driveRefreshTimeline'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.drive.historyForFile',
          title: t('cmd.driveHistoryForFile')
        },
        {
          command: 'browser-ide.drive.restoreRevision',
          title: t('cmd.driveRestoreRevision')
        },
        {
          command: 'browser-ide.drive.copyRevision',
          title: t('cmd.driveCopyRevision')
        },
        {
          command: 'browser-ide.drive.pinRevision',
          title: t('cmd.drivePinRevision')
        }
      ],
      // monaco-vscode-apiにはTimelineビュー実装が無いため、
      // エクスプローラーへ自前の変更履歴ツリーを出す
      views: {
        explorer: [
          {
            id: 'browser-ide.driveTimeline',
            name: t('view.driveTimeline')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'browser-ide.drive.refreshTimeline',
            when: 'view == browser-ide.driveTimeline',
            group: 'navigation'
          }
        ],
        'view/item/context': [
          {
            command: 'browser-ide.drive.restoreRevision',
            when: 'view == browser-ide.driveTimeline && viewItem == driveRevision',
            group: 'inline'
          },
          {
            command: 'browser-ide.drive.copyRevision',
            when: 'view == browser-ide.driveTimeline && viewItem == driveRevision'
          },
          {
            command: 'browser-ide.drive.pinRevision',
            when: 'view == browser-ide.driveTimeline && viewItem == driveRevision'
          }
        ],
        'scm/title': [
          {
            command: 'browser-ide.drive.save',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          },
          {
            command: 'browser-ide.drive.sync',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          },
          {
            command: 'browser-ide.drive.refreshScm',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          }
        ],
        'scm/resourceState/context': [
          // インラインボタンは既定で非表示。設定で有効化した場合のみ出す。
          // 同じ操作は下の非inline項目からコンテキストメニューでもできる
          {
            command: 'browser-ide.drive.historyForFile',
            when: 'scmProvider == google-drive && config.browser-ide.drive.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'browser-ide.drive.openMerge',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts && config.browser-ide.drive.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'browser-ide.drive.historyForFile',
            when: 'scmProvider == google-drive'
          },
          {
            command: 'browser-ide.drive.openMerge',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          },
          {
            command: 'browser-ide.drive.resolveConflictLocal',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          },
          {
            command: 'browser-ide.drive.resolveConflictRemote',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          }
        ],
        'timeline/item/context': [
          {
            command: 'browser-ide.drive.restoreRevision',
            when: 'timelineItem == driveRevision',
            group: 'inline'
          },
          {
            command: 'browser-ide.drive.copyRevision',
            when: 'timelineItem == driveRevision'
          },
          {
            command: 'browser-ide.drive.pinRevision',
            when: 'timelineItem == driveRevision'
          }
        ],
        'explorer/context': [
          {
            command: 'browser-ide.drive.historyForFile',
            when: 'resourceScheme == file',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'Browser IDE Google Drive',
        properties: {
          'browser-ide.drive.folderName': {
            type: 'string',
            default: 'browser-ide',
            description: t('config.driveFolderName')
          },
          'browser-ide.drive.syncIntervalMinutes': {
            type: 'number',
            default: 0,
            minimum: 0,
            description: t('config.driveSyncInterval')
          },
          'browser-ide.drive.autoSave': {
            type: 'boolean',
            default: false,
            description: t('config.driveAutoSave')
          },
          'browser-ide.drive.autoSaveDebounceSeconds': {
            type: 'number',
            default: 30,
            minimum: 5,
            description: t('config.driveAutoSaveDebounce')
          },
          'browser-ide.drive.showInlineButtons': {
            type: 'boolean',
            default: false,
            description: t('config.driveShowInlineButtons')
          }
        }
      }
    }
  }),
  activate: (api) => registerDrive(api)
}


const dropboxExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'dropbox',
    displayName: 'Browser IDE Dropbox',
    description: t('ext.dropbox.description'),
    enabledApiProposals: ['scmActionButton'],
    activationEvents: [
      'onStartupFinished',
      'onAuthenticationRequest:browser-ide-dropbox'
    ],
    contributes: {
      authentication: [{ id: 'browser-ide-dropbox', label: 'Dropbox' }],
      commands: [
        {
          command: 'browser-ide.dropbox.connect',
          title: t('cmd.dropboxConnect')
        },
        {
          command: 'browser-ide.dropbox.disconnect',
          title: t('cmd.dropboxDisconnect')
        },
        {
          command: 'browser-ide.dropbox.signIn',
          title: t('cmd.dropboxSignIn')
        },
        { command: 'browser-ide.dropbox.sync', title: t('cmd.dropboxSync') },
        {
          command: 'browser-ide.dropbox.openFolder',
          title: t('cmd.dropboxOpenFolder')
        },
        {
          command: 'browser-ide.dropbox.history',
          title: t('cmd.dropboxHistory')
        },
        { command: 'browser-ide.dropbox.save', title: t('cmd.dropboxSave') },
        {
          command: 'browser-ide.dropbox.openMerge',
          title: t('cmd.dropboxOpenMerge')
        },
        {
          command: 'browser-ide.dropbox.resolveConflictLocal',
          title: t('cmd.dropboxResolveLocal')
        },
        {
          command: 'browser-ide.dropbox.resolveConflictRemote',
          title: t('cmd.dropboxResolveRemote')
        },
        {
          command: 'browser-ide.dropbox.refreshScm',
          title: t('cmd.dropboxRefreshScm'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.dropbox.refreshTimeline',
          title: t('cmd.dropboxRefreshTimeline'),
          icon: '$(refresh)'
        },
        {
          command: 'browser-ide.dropbox.historyForFile',
          title: t('cmd.dropboxHistoryForFile')
        },
        {
          command: 'browser-ide.dropbox.restoreRevision',
          title: t('cmd.dropboxRestoreRevision')
        },
        {
          command: 'browser-ide.dropbox.copyRevision',
          title: t('cmd.dropboxCopyRevision')
        }
      ],
      views: {
        explorer: [
          {
            id: 'browser-ide.dropboxTimeline',
            name: t('view.dropboxTimeline')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'browser-ide.dropbox.refreshTimeline',
            when: 'view == browser-ide.dropboxTimeline',
            group: 'navigation'
          }
        ],
        'view/item/context': [
          {
            command: 'browser-ide.dropbox.restoreRevision',
            when: 'view == browser-ide.dropboxTimeline && viewItem == dropboxRevision',
            group: 'inline'
          },
          {
            command: 'browser-ide.dropbox.copyRevision',
            when: 'view == browser-ide.dropboxTimeline && viewItem == dropboxRevision'
          }
        ],
        'scm/title': [
          {
            command: 'browser-ide.dropbox.save',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          },
          {
            command: 'browser-ide.dropbox.sync',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          },
          {
            command: 'browser-ide.dropbox.refreshScm',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          }
        ],
        'scm/resourceState/context': [
          {
            command: 'browser-ide.dropbox.historyForFile',
            when: 'scmProvider == dropbox && config.browser-ide.dropbox.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'browser-ide.dropbox.openMerge',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts && config.browser-ide.dropbox.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'browser-ide.dropbox.historyForFile',
            when: 'scmProvider == dropbox'
          },
          {
            command: 'browser-ide.dropbox.openMerge',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          },
          {
            command: 'browser-ide.dropbox.resolveConflictLocal',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          },
          {
            command: 'browser-ide.dropbox.resolveConflictRemote',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          }
        ],
        'timeline/item/context': [
          {
            command: 'browser-ide.dropbox.restoreRevision',
            when: 'timelineItem == dropboxRevision',
            group: 'inline'
          },
          {
            command: 'browser-ide.dropbox.copyRevision',
            when: 'timelineItem == dropboxRevision'
          }
        ],
        'explorer/context': [
          {
            command: 'browser-ide.dropbox.historyForFile',
            when: 'resourceScheme == file',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'Browser IDE Dropbox',
        properties: {
          'browser-ide.dropbox.appKey': {
            type: 'string',
            default: '',
            description: t('config.dropboxAppKey')
          },
          'browser-ide.dropbox.syncIntervalMinutes': {
            type: 'number',
            default: 0,
            minimum: 0,
            description: t('config.dropboxSyncInterval')
          },
          'browser-ide.dropbox.autoSave': {
            type: 'boolean',
            default: false,
            description: t('config.dropboxAutoSave')
          },
          'browser-ide.dropbox.autoSaveDebounceSeconds': {
            type: 'number',
            default: 30,
            minimum: 5,
            description: t('config.dropboxAutoSaveDebounce')
          },
          'browser-ide.dropbox.showInlineButtons': {
            type: 'boolean',
            default: false,
            description: t('config.dropboxShowInlineButtons')
          }
        }
      }
    }
  }),
  activate: (api) => registerDropbox(api)
}

const builtinExtensions: BuiltinExtension[] = [
  coreExtension,
  shellExtension,
  pdfExtension,
  archiveExtension,
  jupyterExtension,
  clangExtension,
  elfExtension,
  pythonExtension,
  nodeExtension,
  javaExtension,
  clangdExtension,
  pyrightExtension,
  gitExtension,
  previewServerExtension,
  previewUiExtension,
  workspaceExtension,
  collabExtension,
  arduinoExtension,
  driveExtension,
  dropboxExtension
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
            t('ext.disabledReloadIcon', { id: extensionId(state.definition) }),
            t('common.reloadNow')
          )
        )
        .then((action) => {
          if (action === t('common.reloadNow')) window.location.reload()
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
        t('ext.enabledReloadIcon', { id: extensionId(state.definition) }),
        t('common.reloadNow')
      )
      .then((action) => {
        if (action === t('common.reloadNow')) window.location.reload()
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
  // 検証・デバッグ用: 実行中の有効化/無効化（後始末の確認に使う）。
  // フックは ?testhook=1 等の明示有効化時のみ存在する（第7段階）
  const hook = (
    window as unknown as { __browserIde?: Record<string, unknown> }
  ).__browserIde
  if (hook == null) return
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
    },
    nodeExtensions: async () => {
      const { nodeExtensionStates } = await import('./node-extensions')
      return nodeExtensionStates()
    },
    activateNodeExtension: async (id: string) => {
      const { activateNodeExtensionById } = await import('./node-extensions')
      await activateNodeExtensionById(id)
    },
    executeCommand: async (command: string, ...args: unknown[]) =>
      vscode.commands.executeCommand(command, ...args)
  }
  // 検証用: STK500プロトコルをモックtransportで単体検証できるようにする
  hook.arduino = { compileSketch, parseIntelHex, preprocessSketch, stk500Upload, parsePlotLine, ARDUINO_EXAMPLES, copyExampleToWorkspace, userLibraryExamples, EMPTY_SKETCH }
}
