// 内蔵機能の拡張化（Phase 8）。
//
// これまで1つのカスタム拡張に集まっていた機能を、機能ごとの内蔵拡張
// （code-static.terminal / .clang / .python / .clangd / .pyright / .git /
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
import { retryRealFolderSync } from './vfs'
import {
  mobileVariantUrl,
  preferredMobileVariant,
  rememberMobileVariant
} from './mobile-choice'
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
import { downloadOfflineCacheCommand } from './offline-cache'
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
import {
  findRootfsCommand,
  listRootfsCommands,
  setAptMirrorUrl,
  setWasmInstallConfirmer
} from '../deb/deb'
import { manCommand } from '../deb/man'
import {
  aptCommandHandler,
  avfsPipelineHandler,
  clangCommandHandler,
  dpkgCommandHandler,
  elfCommandHandler,
  elfPathHandler,
  findWasmCommand,
  javaCommandHandler,
  listWasmCommandNames,
  manifestCommandHandler,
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
  publisher: 'code-static',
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
    displayName: 'code-static Core',
    description: t('ext.core.description'),
    contributes: {
      commands: [
        {
          command: 'code-static.installVsix',
          title: t('cmd.installVsix')
        },
        {
          command: 'code-static.installVsixFromUrl',
          title: t('cmd.installVsixFromUrl')
        },
        {
          command: 'code-static.uninstallVsix',
          title: t('cmd.uninstallVsix')
        },
        {
          command: 'code-static.debug.showInfo',
          title: t('cmd.debugShowInfo')
        },
        {
          command: 'code-static.display.open',
          title: t('cmd.displayOpen')
        },
        {
          command: 'code-static.openMobile',
          title: t('cmd.openMobile')
        },
        {
          command: 'code-static.openMobileWorkbench',
          title: t('cmd.openMobileWorkbench')
        },
        {
          command: 'code-static.clearCacheAndReload',
          title: t('cmd.clearCache')
        },
        {
          command: 'code-static.downloadOfflineCache',
          title: t('cmd.downloadOfflineCache')
        },
        {
          command: 'code-static.openRecoveryPage',
          title: t('cmd.openRecovery')
        },
        {
          command: 'code-static.installedExtensions.refresh',
          title: t('cmd.installedRefresh'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.lightweight.apply',
          title: t('cmd.lightweightApply')
        },
        {
          command: 'code-static.lightweight.restore',
          title: t('cmd.lightweightRestore')
        }
      ],
      // 標準の@installedは内蔵拡張を除外し、拡張機能コンテナ自体も
      // rejectAddedViewsでビュー追加不可のため、内蔵含む一覧は
      // 自前のアクティビティバーアイコンで出す（項目クリックで標準の詳細画面へ）
      viewsContainers: {
        activitybar: [
          {
            id: 'code-static-extensions',
            title: t('view.extensionsContainer'),
            icon: '$(extensions)'
          }
        ]
      },
      views: {
        'code-static-extensions': [
          {
            id: 'code-static.installedExtensionsView',
            name: t('view.installedExtensions')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'code-static.installedExtensions.refresh',
            when: 'view == code-static.installedExtensionsView',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'code-static',
        properties: {
          'code-static.locale': {
            type: 'string',
            enum: ['ja', 'en'],
            default: 'ja',
            description:
              t('config.locale')
          },
          'code-static.debug.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.debugEnabled')
          },
          'code-static.console.enabled': {
            type: 'boolean',
            default: true,
            description: t('config.consoleEnabled')
          },
          'code-static.memory.idleShutdownMinutes': {
            type: 'number',
            default: 10,
            minimum: 0,
            description:
              t('config.idleShutdown')
          },
          'code-static.runtime.pool.clang': {
            type: 'number',
            default: 2,
            minimum: 1,
            description:
              t('config.runtimePoolClang')
          },
          'code-static.runtime.python.warmPool': {
            type: 'number',
            default: 2,
            minimum: 0,
            description:
              t('config.runtimePythonWarmPool')
          },
          'code-static.runtime.python.pyside6': {
            type: 'string',
            enum: ['disabled', 'native'],
            default: 'disabled',
            description:
              t('config.runtimePythonPySide6')
          },
          'code-static.runtime.pool.python': {
            type: 'number',
            default: 0,
            minimum: 0,
            description:
              t('config.runtimePoolPython')
          },
          'code-static.runtime.memoryBudgetMB': {
            type: 'number',
            default: 512,
            minimum: 64,
            description:
              t('config.runtimeMemoryBudget')
          },
          'code-static.runtime.pool.elf': {
            type: 'number',
            default: 4,
            minimum: 1,
            description:
              t('config.runtimePoolElf')
          },
          'code-static.runtime.pool.node': {
            type: 'number',
            default: 8,
            minimum: 1,
            description:
              t('config.runtimePoolNode')
          },
          'code-static.runtime.pool.wasi': {
            type: 'number',
            default: 8,
            minimum: 1,
            description:
              t('config.runtimePoolWasi')
          },
          'code-static.runtime.pool.emscripten': {
            type: 'number',
            default: 8,
            minimum: 1,
            description:
              t('config.runtimePoolEmscripten')
          },
          'code-static.runtime.fs.backend': {
            type: 'string',
            enum: ['opfs', 'indexeddb'],
            default: 'opfs',
            description:
              t('config.runtimeFsBackend')
          },
          'code-static.runtime.display.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.runtimeDisplayEnabled')
          },
          'code-static.runtime.display.width': {
            type: 'number',
            default: 640,
            minimum: 320,
            maximum: 3840,
            description: t('config.runtimeDisplayWidth')
          },
          'code-static.runtime.display.height': {
            type: 'number',
            default: 400,
            minimum: 240,
            maximum: 2160,
            description: t('config.runtimeDisplayHeight')
          },
          'code-static.runtime.java.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.runtimeJavaEnabled')
          },
          'code-static.runtime.java.guiMode': {
            type: 'string',
            enum: ['xwayland', 'copy', 'overlay'],
            default: 'xwayland',
            description:
              t('config.runtimeJavaGuiMode')
          },
          'code-static.runtime.pool.java': {
            type: 'number',
            default: 1,
            minimum: 1,
            description:
              t('config.runtimePoolJava')
          },
          'code-static.mobile.c.compileCommand': {
            type: 'string',
            default: 'clang -fsyntax-only {file}',
            description:
              t('config.mobileCCompileCommand', {
                file: '{file}',
                dir: '{dir}'
              })
          }
        }
      }
    }
  }),
  activate: (api) => {
    // ?lang= 初回適用分をcode-static.locale設定へ永続化する
    // （settings.jsonが既にあった場合はシードで書けていないため。
    // 明示設定との競合はsetup側で解消済み）
    const urlLocale = urlAppliedLocale()
    if (urlLocale != null) {
      clearUrlAppliedLocale()
      void api.workspace
        .getConfiguration('code-static')
        .update('locale', urlLocale, api.ConfigurationTarget.Global)
        .then(undefined, () => {})
    } else {
      // 起動前にsettings.jsonを手編集していた等、設定と起動時言語が
      // 食い違う場合は設定側へ寄せてリロードを案内する
      const configured = api.workspace
        .getConfiguration('code-static')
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
    // wasm入り.deb（Architecture wasm-em / マニフェスト同梱）の
    // 信頼確認。VSIX同様のモーダルで、入手元・追加コマンド・
    // 任意JSである旨（request.messageにi18n済みで含まれる）を出す。
    // dpkg -i / archiveボタン / apt経路はいずれもinstallDebBytesを
    // 通るため、ここ1か所の登録で全経路に効く
    setWasmInstallConfirmer(async (request) => {
      const choice = await api.window.showWarningMessage(
        request.message,
        { modal: true },
        t('vsix.install')
      )
      return choice === t('vsix.install')
    })
    const disposables: vscode.Disposable[] = [
      { dispose: () => setWasmInstallConfirmer(null) },
      // console・全エラーの出力チャンネル「console」（捕捉自体は
      // main.tsで起動直後から仕掛けてあり、ここで流し込む）
      ...attachConsoleChannel(api),
      ...registerDisplay(api),
      api.commands.registerCommand('code-static.openMobile', () => {
        rememberMobileVariant('light')
        window.open(mobileVariantUrl('light'), '_blank')
      }),
      api.commands.registerCommand('code-static.openMobileWorkbench', () => {
        rememberMobileVariant('workbench')
        window.open(mobileVariantUrl('workbench'), '_blank')
      }),
      api.commands.registerCommand('code-static.installVsix', () =>
        installVsixCommand(api)
      ),
      api.commands.registerCommand('code-static.installVsixFromUrl', () =>
        installVsixFromUrlCommand(api)
      ),
      api.commands.registerCommand('code-static.uninstallVsix', () =>
        uninstallVsixCommand(api)
      ),
      api.commands.registerCommand('code-static.clearCacheAndReload', () =>
        clearCacheAndReloadCommand()
      ),
      api.commands.registerCommand('code-static.downloadOfflineCache', () =>
        downloadOfflineCacheCommand()
      ),
      api.commands.registerCommand('code-static.openRecoveryPage', () =>
        openRecoveryPageCommand()
      ),
      api.commands.registerCommand('code-static.lightweight.apply', () =>
        applyLightweightPresetCommand()
      ),
      api.commands.registerCommand('code-static.lightweight.restore', () =>
        restoreLightweightPresetCommand()
      ),
      api.commands.registerCommand('code-static.debug.showInfo', () =>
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
        if (!event.affectsConfiguration('code-static.locale')) return
        const locale = api.workspace
          .getConfiguration('code-static')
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
    // 小画面ではスマホ版2種への誘導を一度だけ出す（強制遷移は
    // しない）。前回使った方を先頭ボタンにする
    if (
      window.innerWidth < 600 &&
      !/(^|\/)mobile-workbench(\.html)?$/.test(window.location.pathname) &&
      localStorage.getItem('code-static.mobileNoticeDismissed') == null
    ) {
      const light = t('mobile.openMobile')
      const workbench = t('mobile.openMobileWorkbench')
      const choices = preferredMobileVariant() === 'workbench'
        ? [workbench, light]
        : [light, workbench]
      void api.window
        .showInformationMessage(
          t('mobile.narrowNotice'),
          ...choices,
          t('mobile.dontShow')
        )
        .then((action) => {
          if (action === light) {
            rememberMobileVariant('light')
            window.open(mobileVariantUrl('light'), '_blank')
          } else if (action === workbench) {
            rememberMobileVariant('workbench')
            window.open(mobileVariantUrl('workbench'), '_blank')
          } else if (action === t('mobile.dontShow')) {
            localStorage.setItem('code-static.mobileNoticeDismissed', '1')
          }
        })
    }
    // 新実行基盤（async-vfs）の pool / warmPool 等を設定から反映する
    const applyRuntimeEngines = (): void => {
      // 同時実行上限はProcessManager生成時に固定される（変更はリロード後）
      const pool = api.workspace.getConfiguration('code-static.runtime.pool')
      setRuntimePool('elf', pool.get<number>('elf', 4))
      setRuntimePool('node', pool.get<number>('node', 8))
      setRuntimePool('wasi', pool.get<number>('wasi', 8))
      setRuntimePool('emscripten', pool.get<number>('emscripten', 8))
      setRuntimePool('clang', pool.get<number>('clang', 2))
      // python は 0 = 動的上限（コア数・メモリから 2〜6）
      setRuntimePool('python', pool.get<number>('python', 0))
      setPythonWarmPool(
        api.workspace
          .getConfiguration('code-static.runtime.python')
          .get<number>('warmPool', 2)
      )
      setMemoryBudgetMB(
        api.workspace
          .getConfiguration('code-static.runtime')
          .get<number>('memoryBudgetMB', 512)
      )
      const displayConfig = api.workspace.getConfiguration(
        'code-static.runtime.display'
      )
      setPySide6Mode(
        api.workspace
          .getConfiguration('code-static.runtime.python')
          .get<string>('pyside6', 'disabled')
      )
      setDisplayEnabled(displayConfig.get<boolean>('enabled', true))
      setDisplayResolutionFromConfig(
        displayConfig.get<number>('width', 640),
        displayConfig.get<number>('height', 400)
      )
      setRuntimePool('java', pool.get<number>('java', 1))
      const javaConfig = api.workspace.getConfiguration(
        'code-static.runtime.java'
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
        .getConfiguration('code-static.runtime.fs')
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
        if (event.affectsConfiguration('code-static.runtime')) {
          applyRuntimeEngines()
        }
        if (event.affectsConfiguration('code-static.runtime.fs.backend')) {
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
    displayName: 'code-static Shell',
    description: t('ext.shell.description'),
    contributes: {
      commands: [
        { command: 'code-static.openShell', title: t('cmd.openShell') },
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
        { command: 'code-static.openShell', key: 'ctrl+alt+t' },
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
        title: 'code-static Shell',
        properties: {
          'code-static.shell.color': {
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
      api.window.registerTerminalProfileProvider('code-static.shell', {
        provideTerminalProfile: () => ({
          options: { name: 'shell', pty: new ShellPseudoterminal() }
        })
      }),
      ...registerTerminalClipboardCommands(api),
      api.commands.registerCommand('code-static.openShell', () => {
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
    displayName: 'code-static C/C++ (clang)',
    description:
      t('ext.clang.description')
  }),
  activate: () => [
    registerExternalCommand({
      // cc / gcc 等も clang へ写像する（make の既定 CC=cc / CXX=g++ 対応）
      names: ['clang', 'clang++', 'wasm-ld', 'cc', 'c++', 'gcc', 'g++'],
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
    displayName: 'code-static Linux ELF (blink)',
    description:
      t('ext.elf.description'),
    contributes: {
      configuration: {
        title: 'code-static apt',
        properties: {
          'code-static.apt.mirrorUrl': {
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
      const config = api.workspace.getConfiguration('code-static.apt')
      setAptMirrorUrl(
        config.get<string>('mirrorUrl', 'https://code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian')
      )
    }
    applyMirror()
    // which用: ユーザーwasm（マニフェスト）を先に、次にrootfsのbinを
    // ゲストパス（/usr/bin/...）で返す
    setRootfsCommandFinder(async (name) => {
      const wasmCommand = await findWasmCommand(name)
      if (wasmCommand != null) return wasmCommand.argv0
      const path = await findRootfsCommand(name)
      return path?.replace(/^\/home\/user\/.local\/rootfs/, '') ?? null
    })
    // 入力行ハイライト用: rootfsのbin + マニフェスト由来のコマンド名一覧
    setRootfsCommandLister(async () => [
      ...new Set([
        ...(await listRootfsCommands()),
        ...(await listWasmCommandNames())
      ])
    ])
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
        if (event.affectsConfiguration('code-static.apt')) applyMirror()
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
        // ユーザーwasmコマンド（マニフェスト）。組込み・node binより後、
        // rootfs PATH解決より先
        match: (command) => !command.includes('/'),
        priority: -2,
        helpLines: [t('help.wasmCommand')],
        handler: manifestCommandHandler
      }),
      registerExternalCommand({
        // rootfsの/usr/bin等にあるコマンドのPATH解決（他に担当が無い場合のみ）
        match: (command) => !command.includes('/'),
        priority: -3,
        handler: rootfsPathHandler
      }),
    ]
  }
}

const pythonExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'python',
    displayName: 'code-static Python (Pyodide)',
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
    displayName: 'code-static Node.js',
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
    displayName: 'code-static Java (OpenJDK 21)',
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
    displayName: 'code-static clangd',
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
          command: 'code-static.lsp.restart.clangd',
          title: t('cmd.restartClangd')
        }
      ],
      keybindings: [
        { command: 'code-static.lsp.restart.clangd', key: 'ctrl+alt+c' }
      ],
      configuration: {
        title: 'code-static clangd',
        properties: {
          'code-static.lsp.clangd.enabled': {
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
    displayName: 'code-static Pyright',
    description: t('ext.pyright.description'),
    activationEvents: ['onStartupFinished', 'onLanguage:python'],
    contributes: {
      commands: [
        {
          command: 'code-static.lsp.restart.pyright',
          title: t('cmd.restartPyright')
        }
      ],
      keybindings: [
        { command: 'code-static.lsp.restart.pyright', key: 'ctrl+alt+p' }
      ],
      configuration: {
        title: 'code-static Pyright',
        properties: {
          'code-static.lsp.pyright.enabled': {
            type: 'boolean',
            default: true,
            description:
              t('config.pyrightEnabled')
          },
          'code-static.lsp.pyright.typeCheckingMode': {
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
    displayName: 'code-static Git',
    description: t('ext.git.description'),
    // ソース管理viewの大きなアクションボタン（コミット／同期）
    enabledApiProposals: ['scmActionButton'],
    contributes: {
      commands: [
        { command: 'code-static.git.commit', title: t('cmd.gitCommit') },
        { command: 'code-static.git.sync', title: t('cmd.gitSync') },
        { command: 'code-static.git.pull', title: t('cmd.gitPull') },
        { command: 'code-static.git.push', title: t('cmd.gitPush') },
        {
          command: 'code-static.git.stage',
          title: t('cmd.gitStage'),
          icon: '$(add)'
        },
        {
          command: 'code-static.git.unstage',
          title: t('cmd.gitUnstage'),
          icon: '$(remove)'
        },
        { command: 'code-static.git.stageAll', title: t('cmd.gitStageAll') },
        { command: 'code-static.git.refresh', title: t('cmd.gitRefresh') },
        {
          command: 'code-static.git.checkoutBranch',
          title: t('cmd.gitCheckout')
        },
        { command: 'code-static.git.openDiff', title: t('cmd.gitOpenDiff') },
        {
          command: 'code-static.git.openMergeEditor',
          title: t('cmd.gitOpenMergeEditor')
        },
        {
          command: 'code-static.git.setToken',
          title: t('cmd.gitSetToken')
        },
        {
          command: 'code-static.git.deleteToken',
          title: t('cmd.gitDeleteToken')
        }
      ],
      menus: {
        'scm/resourceState/context': [
          {
            command: 'code-static.git.stage',
            when: 'scmProvider == git && scmResourceGroup != index',
            group: 'inline'
          },
          {
            command: 'code-static.git.unstage',
            when: 'scmProvider == git && scmResourceGroup == index',
            group: 'inline'
          },
          {
            command: 'code-static.git.openMergeEditor',
            when: 'scmProvider == git && scmResourceGroup == merge',
            group: '1_modification'
          }
        ],
        'editor/title': [
          {
            command: 'code-static.git.openMergeEditor',
            when: '!isMergeEditor && mergeConflictsCount && mergeConflictsCount != 0',
            group: 'navigation'
          }
        ],
        'scm/title': [
          {
            command: 'code-static.git.stageAll',
            when: 'scmProvider == git',
            group: 'navigation'
          },
          {
            command: 'code-static.git.refresh',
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
    api.commands.registerCommand('code-static.git.setToken', () =>
      setGitTokenCommand()
    ),
    api.commands.registerCommand('code-static.git.deleteToken', () =>
      deleteGitTokenCommand()
    ),
    { dispose: clearSessionTokens }
  ]
}

const previewServerExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'preview-server',
    displayName: 'code-static Preview Server',
    description:
      t('ext.previewServer.description'),
    contributes: {
      commands: [
        {
          command: 'code-static.preview.stop',
          title: t('cmd.previewStop')
        }
      ],
      configuration: {
        title: 'code-static Preview',
        properties: {
          'code-static.preview.hostUrl': {
            type: 'string',
            default: 'https://code-static-prev-host.pages.dev/',
            description:
              t('config.previewHost')
          },
          'code-static.preview.sameOrigin.allowScripts': {
            type: 'boolean',
            default: false,
            description:
              t('config.previewSameOriginAllowScripts')
          },
          'code-static.preview.openLinksInIframe': {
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
    displayName: 'code-static Preview UI',
    description:
      t('ext.previewUi.description'),
    contributes: {
      commands: [
        {
          command: 'code-static.preview.serve',
          title: t('cmd.previewServe')
        },
        {
          command: 'code-static.preview.serveExternal',
          title: t('cmd.previewServeExternal')
        },
        {
          command: 'code-static.preview.refresh',
          title: t('cmd.previewRefresh')
        }
      ],
      menus: {
        'explorer/context': [
          {
            command: 'code-static.preview.serve',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
          },
          {
            command: 'code-static.preview.serveExternal',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
          }
        ]
      },
      keybindings: [{ command: 'code-static.preview.serve', key: 'ctrl+alt+v' }]
    }
  }),
  // preview-server拡張より後にactivateされる（builtinExtensionsの順序）。
  // サーバが無効でもコマンドは登録し、実行時にその旨を表示する
  activate: (api) => [registerPreviewUi(api)]
}

const workspaceExtension: BuiltinExtension = {
  manifest: manifest({
    name: 'workspace',
    displayName: 'code-static Workspace',
    description:
      t('ext.workspace.description'),
    contributes: {
      commands: [
        { command: 'code-static.openFolder', title: t('cmd.openFolder') },
        {
          command: 'code-static.reopenFolder',
          title: t('cmd.reopenFolder')
        },
        {
          command: 'code-static.uploadFolder',
          title: t('cmd.uploadFolder')
        },
        {
          command: 'code-static.unmountFolder',
          title: t('cmd.unmountFolder')
        },
        {
          command: 'code-static.retryFolderSync',
          title: t('cmd.retryFolderSync')
        }
      ],
      menus: {
        'explorer/context': [
          {
            command: 'code-static.openFolder',
            group: 'navigation'
          },
          {
            command: 'code-static.reopenFolder',
            group: 'navigation'
          },
          {
            command: 'code-static.unmountFolder',
            when: 'resourcePath =~ /^\\/mnt\\//',
            group: 'navigation'
          },
          {
            command: 'code-static.uploadFolder',
            when: 'explorerResourceIsFolder',
            group: 'navigation'
          }
        ]
      },
      keybindings: [
        { command: 'code-static.openFolder', key: 'ctrl+k ctrl+o' },
        { command: 'code-static.reopenFolder', key: 'ctrl+k ctrl+shift+o' }
      ]
    }
  }),
  activate: (api) => {
    const disposables: vscode.Disposable[] = [
      api.commands.registerCommand('code-static.openFolder', () =>
        openFolderCommand()
      ),
      api.commands.registerCommand('code-static.reopenFolder', () =>
        reopenFolderCommand()
      ),
      api.commands.registerCommand(
        'code-static.uploadFolder',
        (uri?: vscode.Uri) => uploadFolderCommand(uri)
      ),
      api.commands.registerCommand(
        'code-static.unmountFolder',
        (uri?: vscode.Uri) => unmountFolderCommand(uri)
      ),
      api.commands.registerCommand('code-static.retryFolderSync', () =>
        retryRealFolderSync()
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
          command: 'code-static.collab.start',
          title: t('cmd.collabStart')
        },
        {
          command: 'code-static.collab.stop',
          title: t('cmd.collabStop')
        },
        {
          command: 'code-static.collab.chat',
          title: t('cmd.collabChat')
        },
        {
          command: 'code-static.collab.copyInvite',
          title: t('cmd.collabCopyInvite')
        },
        { command: 'code-static.collab.menu', title: t('cmd.collabMenu') },
        {
          command: 'code-static.collab.refreshView',
          title: t('cmd.collabRefresh'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.collab.setName',
          title: t('cmd.collabSetName')
        },
        {
          command: 'code-static.collab.sendFile',
          title: t('cmd.collabSendFile')
        },
        {
          command: 'code-static.collab.sendRange',
          title: t('cmd.collabSendRange')
        },
        {
          command: 'code-static.collab.shareTerminal',
          title: t('cmd.collabShareTerminal')
        },
        {
          command: 'code-static.collab.stopShareTerminal',
          title: t('cmd.collabStopShareTerminal')
        },
        {
          command: 'code-static.collab.openSharedTerminal',
          title: t('cmd.collabOpenSharedTerminal')
        }
      ],
      viewsContainers: {
        activitybar: [
          {
            id: 'code-static-collab',
            title: t('view.collabContainer'),
            icon: '$(broadcast)'
          }
        ]
      },
      views: {
        'code-static-collab': [
          {
            id: 'code-static.collabView',
            name: t('view.collab')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'code-static.collab.refreshView',
            when: 'view == code-static.collabView',
            group: 'navigation'
          }
        ],
        'editor/context': [
          {
            command: 'code-static.collab.sendRange',
            when: 'editorHasSelection',
            group: '9_cutcopypaste'
          }
        ]
      },
      configuration: {
        title: t('config.collabTitle'),
        properties: {
          'code-static.collab.name': {
            type: 'string',
            default: '',
            description: t('config.collabName')
          },
          'code-static.collab.signalingUrls': {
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
        'code-static.collab.start',
        async (options?: { room?: string; password?: string; name?: string }) =>
          (await load()).startCollab(options ?? {})
      ),
      api.commands.registerCommand('code-static.collab.stop', async () =>
        (await load()).stopCollab()
      ),
      api.commands.registerCommand('code-static.collab.chat', async () =>
        (await load()).openChatPanel()
      ),
      api.commands.registerCommand('code-static.collab.copyInvite', async () =>
        (await load()).copyInviteLink()
      ),
      api.commands.registerCommand('code-static.collab.menu', async () =>
        (await load()).collabMenu()
      ),
      api.commands.registerCommand(
        'code-static.collab.sendChat',
        async (text: string) => (await load()).sendChatMessage(text)
      ),
      api.commands.registerCommand('code-static.collab.sendFile', async () =>
        (await load()).sendFileToChatCommand()
      ),
      api.commands.registerCommand('code-static.collab.sendRange', async () =>
        (await load()).sendRangeToChatCommand()
      ),
      api.commands.registerCommand(
        'code-static.collab.shareTerminal',
        async (options?: { allowInput?: boolean }) =>
          (await load()).shareTerminalCommand(options)
      ),
      api.commands.registerCommand(
        'code-static.collab.stopShareTerminal',
        async () => (await load()).stopShareTerminalCommand()
      ),
      api.commands.registerCommand(
        'code-static.collab.openSharedTerminal',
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
    displayName: 'code-static Arduino (ATmega328P)',
    description:
      t('ext.arduino.description'),
    contributes: {
      commands: [
        {
          command: 'code-static.arduino.compile',
          title: t('cmd.arduinoCompile')
        },
        {
          command: 'code-static.arduino.upload',
          title: t('cmd.arduinoUpload')
        },
        {
          command: 'code-static.arduino.emulate',
          title: t('cmd.arduinoEmulate')
        },
        {
          command: 'code-static.arduino.monitor',
          title: t('cmd.arduinoMonitor')
        },
        {
          command: 'code-static.arduino.plotter',
          title: t('cmd.arduinoPlotter')
        },
        {
          command: 'code-static.arduino.newSketch',
          title: t('cmd.arduinoNewSketch')
        },
        {
          command: 'code-static.arduino.newExample',
          title: t('cmd.arduinoNewExample')
        },
        {
          command: 'code-static.arduino.libraryManager',
          title: t('cmd.arduinoLibraryManager')
        },
        {
          command: 'code-static.arduino.selectBoard',
          title: t('cmd.arduinoSelectBoard')
        },
        {
          command: 'code-static.arduino.refreshView',
          title: t('cmd.arduinoRefresh'),
          icon: '$(refresh)'
        }
      ],
      viewsContainers: {
        activitybar: [
          {
            id: 'code-static-arduino',
            title: 'Arduino',
            icon: '$(circuit-board)'
          }
        ]
      },
      views: {
        'code-static-arduino': [
          {
            id: 'code-static.arduinoView',
            name: t('view.arduino')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'code-static.arduino.refreshView',
            when: 'view == code-static.arduinoView',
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
          viewType: 'code-static.diagramEditor',
          displayName: 'Diagram Editor',
          selector: [{ filenamePattern: 'diagram.json' }],
          priority: 'default'
        }
      ],
      configuration: {
        title: 'code-static Arduino',
        properties: {
          'code-static.arduino.board': {
            type: 'string',
            enum: ['uno', 'nano', 'nano-old'],
            default: 'uno',
            description:
              t('config.arduinoBoard')
          }
          // code-static.arduino.emulatorUrl はエミュレーターの
          // IDE内蔵化（2026-12-16）で廃止した。既存設定は無視される
        }
      }
    }
  }),
  activate: (api) => [
    api.commands.registerCommand('code-static.arduino.compile', () =>
      arduinoCompileCommand()
    ),
    api.commands.registerCommand('code-static.arduino.upload', () =>
      arduinoUploadCommand()
    ),
    api.commands.registerCommand('code-static.arduino.emulate', () =>
      arduinoEmulateCommand()
    ),
    api.commands.registerCommand('code-static.arduino.monitor', () =>
      arduinoMonitorCommand()
    ),
    api.commands.registerCommand('code-static.arduino.plotter', () =>
      arduinoPlotterCommand()
    ),
    api.commands.registerCommand('code-static.arduino.newSketch', () =>
      arduinoNewSketchCommand()
    ),
    api.commands.registerCommand('code-static.arduino.newExample', () =>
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
    displayName: 'code-static PDF Viewer',
    description: t('ext.pdf.description'),
    activationEvents: ['onStartupFinished', 'onCustomEditor:code-static.pdfPreview'],
    contributes: {
      customEditors: [
        {
          viewType: 'code-static.pdfPreview',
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
    displayName: 'code-static Archive Installer',
    description: t('ext.archive.description'),
    activationEvents: [
      'onStartupFinished',
      'onCustomEditor:code-static.archiveEditor'
    ],
    contributes: {
      customEditors: [
        {
          viewType: 'code-static.archiveEditor',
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
    displayName: 'code-static Jupyter Notebook',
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
          command: 'code-static.jupyter.newNotebook',
          title: t('cmd.jupyterNewNotebook')
        },
        {
          command: 'code-static.jupyter.restartKernel',
          title: t('cmd.jupyterRestartKernel')
        },
        {
          command: 'code-static.jupyter.clearOutputs',
          title: t('cmd.jupyterClearOutputs')
        }
      ],
      menus: {
        'notebook/toolbar': [
          {
            command: 'code-static.jupyter.restartKernel',
            group: 'navigation'
          },
          {
            command: 'code-static.jupyter.clearOutputs',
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
    displayName: 'code-static Google Drive',
    description: t('ext.drive.description'),
    // ソース管理viewの大きなアクションボタン（アップロード／同期）
    enabledApiProposals: ['scmActionButton'],
    // アカウントメニューからサインイン／サインアウトできるよう、
    // 認証プロバイダとして宣言する（登録本体はdrive.ts）
    activationEvents: [
      'onStartupFinished',
      'onAuthenticationRequest:code-static-google-drive'
    ],
    contributes: {
      authentication: [
        { id: 'code-static-google-drive', label: 'Google Drive' }
      ],
      commands: [
        {
          command: 'code-static.drive.connect',
          title: t('cmd.driveConnect')
        },
        {
          command: 'code-static.drive.disconnect',
          title: t('cmd.driveDisconnect')
        },
        {
          command: 'code-static.drive.signIn',
          title: t('cmd.driveSignIn')
        },
        { command: 'code-static.drive.sync', title: t('cmd.driveSync') },
        {
          command: 'code-static.drive.import',
          title: t('cmd.driveImport')
        },
        {
          command: 'code-static.drive.openFolder',
          title: t('cmd.driveOpenFolder')
        },
        {
          command: 'code-static.drive.history',
          title: t('cmd.driveHistory')
        },
        { command: 'code-static.drive.save', title: t('cmd.driveSave') },
        {
          command: 'code-static.drive.openMerge',
          title: t('cmd.driveOpenMerge')
        },
        {
          command: 'code-static.drive.resolveConflictLocal',
          title: t('cmd.driveResolveLocal')
        },
        {
          command: 'code-static.drive.resolveConflictRemote',
          title: t('cmd.driveResolveRemote')
        },
        {
          command: 'code-static.drive.refreshScm',
          title: t('cmd.driveRefreshScm'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.drive.refreshTimeline',
          title: t('cmd.driveRefreshTimeline'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.drive.historyForFile',
          title: t('cmd.driveHistoryForFile')
        },
        {
          command: 'code-static.drive.restoreRevision',
          title: t('cmd.driveRestoreRevision')
        },
        {
          command: 'code-static.drive.copyRevision',
          title: t('cmd.driveCopyRevision')
        },
        {
          command: 'code-static.drive.pinRevision',
          title: t('cmd.drivePinRevision')
        }
      ],
      // monaco-vscode-apiにはTimelineビュー実装が無いため、
      // エクスプローラーへ自前の変更履歴ツリーを出す
      views: {
        explorer: [
          {
            id: 'code-static.driveTimeline',
            name: t('view.driveTimeline')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'code-static.drive.refreshTimeline',
            when: 'view == code-static.driveTimeline',
            group: 'navigation'
          }
        ],
        'view/item/context': [
          {
            command: 'code-static.drive.restoreRevision',
            when: 'view == code-static.driveTimeline && viewItem == driveRevision',
            group: 'inline'
          },
          {
            command: 'code-static.drive.copyRevision',
            when: 'view == code-static.driveTimeline && viewItem == driveRevision'
          },
          {
            command: 'code-static.drive.pinRevision',
            when: 'view == code-static.driveTimeline && viewItem == driveRevision'
          }
        ],
        'scm/title': [
          {
            command: 'code-static.drive.save',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          },
          {
            command: 'code-static.drive.sync',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          },
          {
            command: 'code-static.drive.refreshScm',
            when: 'scmProvider == google-drive',
            group: 'navigation'
          }
        ],
        'scm/resourceState/context': [
          // インラインボタンは既定で非表示。設定で有効化した場合のみ出す。
          // 同じ操作は下の非inline項目からコンテキストメニューでもできる
          {
            command: 'code-static.drive.historyForFile',
            when: 'scmProvider == google-drive && config.code-static.drive.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'code-static.drive.openMerge',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts && config.code-static.drive.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'code-static.drive.historyForFile',
            when: 'scmProvider == google-drive'
          },
          {
            command: 'code-static.drive.openMerge',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          },
          {
            command: 'code-static.drive.resolveConflictLocal',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          },
          {
            command: 'code-static.drive.resolveConflictRemote',
            when: 'scmProvider == google-drive && scmResourceGroup == drive-conflicts'
          }
        ],
        'timeline/item/context': [
          {
            command: 'code-static.drive.restoreRevision',
            when: 'timelineItem == driveRevision',
            group: 'inline'
          },
          {
            command: 'code-static.drive.copyRevision',
            when: 'timelineItem == driveRevision'
          },
          {
            command: 'code-static.drive.pinRevision',
            when: 'timelineItem == driveRevision'
          }
        ],
        'explorer/context': [
          {
            command: 'code-static.drive.historyForFile',
            when: 'resourceScheme == file',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'code-static Google Drive',
        properties: {
          'code-static.drive.folderName': {
            type: 'string',
            default: 'code-static',
            description: t('config.driveFolderName')
          },
          'code-static.drive.syncIntervalMinutes': {
            type: 'number',
            default: 0,
            minimum: 0,
            description: t('config.driveSyncInterval')
          },
          'code-static.drive.autoSave': {
            type: 'boolean',
            default: false,
            description: t('config.driveAutoSave')
          },
          'code-static.drive.autoSaveDebounceSeconds': {
            type: 'number',
            default: 30,
            minimum: 5,
            description: t('config.driveAutoSaveDebounce')
          },
          'code-static.drive.showInlineButtons': {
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
    displayName: 'code-static Dropbox',
    description: t('ext.dropbox.description'),
    enabledApiProposals: ['scmActionButton'],
    activationEvents: [
      'onStartupFinished',
      'onAuthenticationRequest:code-static-dropbox'
    ],
    contributes: {
      authentication: [{ id: 'code-static-dropbox', label: 'Dropbox' }],
      commands: [
        {
          command: 'code-static.dropbox.connect',
          title: t('cmd.dropboxConnect')
        },
        {
          command: 'code-static.dropbox.disconnect',
          title: t('cmd.dropboxDisconnect')
        },
        {
          command: 'code-static.dropbox.signIn',
          title: t('cmd.dropboxSignIn')
        },
        { command: 'code-static.dropbox.sync', title: t('cmd.dropboxSync') },
        {
          command: 'code-static.dropbox.openFolder',
          title: t('cmd.dropboxOpenFolder')
        },
        {
          command: 'code-static.dropbox.history',
          title: t('cmd.dropboxHistory')
        },
        { command: 'code-static.dropbox.save', title: t('cmd.dropboxSave') },
        {
          command: 'code-static.dropbox.openMerge',
          title: t('cmd.dropboxOpenMerge')
        },
        {
          command: 'code-static.dropbox.resolveConflictLocal',
          title: t('cmd.dropboxResolveLocal')
        },
        {
          command: 'code-static.dropbox.resolveConflictRemote',
          title: t('cmd.dropboxResolveRemote')
        },
        {
          command: 'code-static.dropbox.refreshScm',
          title: t('cmd.dropboxRefreshScm'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.dropbox.refreshTimeline',
          title: t('cmd.dropboxRefreshTimeline'),
          icon: '$(refresh)'
        },
        {
          command: 'code-static.dropbox.historyForFile',
          title: t('cmd.dropboxHistoryForFile')
        },
        {
          command: 'code-static.dropbox.restoreRevision',
          title: t('cmd.dropboxRestoreRevision')
        },
        {
          command: 'code-static.dropbox.copyRevision',
          title: t('cmd.dropboxCopyRevision')
        }
      ],
      views: {
        explorer: [
          {
            id: 'code-static.dropboxTimeline',
            name: t('view.dropboxTimeline')
          }
        ]
      },
      menus: {
        'view/title': [
          {
            command: 'code-static.dropbox.refreshTimeline',
            when: 'view == code-static.dropboxTimeline',
            group: 'navigation'
          }
        ],
        'view/item/context': [
          {
            command: 'code-static.dropbox.restoreRevision',
            when: 'view == code-static.dropboxTimeline && viewItem == dropboxRevision',
            group: 'inline'
          },
          {
            command: 'code-static.dropbox.copyRevision',
            when: 'view == code-static.dropboxTimeline && viewItem == dropboxRevision'
          }
        ],
        'scm/title': [
          {
            command: 'code-static.dropbox.save',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          },
          {
            command: 'code-static.dropbox.sync',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          },
          {
            command: 'code-static.dropbox.refreshScm',
            when: 'scmProvider == dropbox',
            group: 'navigation'
          }
        ],
        'scm/resourceState/context': [
          {
            command: 'code-static.dropbox.historyForFile',
            when: 'scmProvider == dropbox && config.code-static.dropbox.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'code-static.dropbox.openMerge',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts && config.code-static.dropbox.showInlineButtons',
            group: 'inline'
          },
          {
            command: 'code-static.dropbox.historyForFile',
            when: 'scmProvider == dropbox'
          },
          {
            command: 'code-static.dropbox.openMerge',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          },
          {
            command: 'code-static.dropbox.resolveConflictLocal',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          },
          {
            command: 'code-static.dropbox.resolveConflictRemote',
            when: 'scmProvider == dropbox && scmResourceGroup == dropbox-conflicts'
          }
        ],
        'timeline/item/context': [
          {
            command: 'code-static.dropbox.restoreRevision',
            when: 'timelineItem == dropboxRevision',
            group: 'inline'
          },
          {
            command: 'code-static.dropbox.copyRevision',
            when: 'timelineItem == dropboxRevision'
          }
        ],
        'explorer/context': [
          {
            command: 'code-static.dropbox.historyForFile',
            when: 'resourceScheme == file',
            group: 'navigation'
          }
        ]
      },
      configuration: {
        title: 'code-static Dropbox',
        properties: {
          'code-static.dropbox.syncIntervalMinutes': {
            type: 'number',
            default: 0,
            minimum: 0,
            description: t('config.dropboxSyncInterval')
          },
          'code-static.dropbox.autoSave': {
            type: 'boolean',
            default: false,
            description: t('config.dropboxAutoSave')
          },
          'code-static.dropbox.autoSaveDebounceSeconds': {
            type: 'number',
            default: 30,
            minimum: 5,
            description: t('config.dropboxAutoSaveDebounce')
          },
          'code-static.dropbox.showInlineButtons': {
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
const DISABLED_STORAGE_KEY = 'code-static.disabledExtensions'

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
  if (extensionId(state.definition) === 'code-static.core') {
    // モジュールがimportする既定APIはcore拡張のものにする
    await result.setAsDefaultApi()
  }
  const enabled = await result.isEnabled().catch(() => true)
  if (!enabled) {
    console.warn(`内蔵拡張が無効化されています: ${extensionId(state.definition)}`)
    // 拡張機能タブで無効化されている: 登録だけしてactivateしない。
    // シェルは既定ターミナルバックエンド側にも反映する
    if (extensionId(state.definition) === 'code-static.terminal') {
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
    window as unknown as { __codeStatic?: Record<string, unknown> }
  ).__codeStatic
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
