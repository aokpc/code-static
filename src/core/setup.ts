import {
  LogLevel,
  type IEditorOverrideServices,
  type IWorkbenchConstructionOptions
} from '@codingame/monaco-vscode-api'
import type { EnvironmentOverride } from '@codingame/monaco-vscode-api/workbench'
import getAccessibilityServiceOverride from '@codingame/monaco-vscode-accessibility-service-override'
import getAuthenticationServiceOverride from '@codingame/monaco-vscode-authentication-service-override'
import { initUserConfiguration } from '@codingame/monaco-vscode-configuration-service-override/common'
import getConfigurationServiceOverride from '@codingame/monaco-vscode-configuration-service-override'
import getDialogsServiceOverride from '@codingame/monaco-vscode-dialogs-service-override'
import getEnvironmentServiceOverride from '@codingame/monaco-vscode-environment-service-override'
import getExplorerServiceOverride from '@codingame/monaco-vscode-explorer-service-override'
import { createIndexedDBProviders } from '@codingame/monaco-vscode-files-service-override'
import getExtensionGalleryServiceOverride from '@codingame/monaco-vscode-extension-gallery-service-override'
import getExtensionServiceOverride from '@codingame/monaco-vscode-extensions-service-override'
import getKeybindingsServiceOverride, {
  initUserKeybindings
} from '@codingame/monaco-vscode-keybindings-service-override'
import getLanguagesServiceOverride from '@codingame/monaco-vscode-languages-service-override'
import getLifecycleServiceOverride from '@codingame/monaco-vscode-lifecycle-service-override'
import getLogServiceOverride from '@codingame/monaco-vscode-log-service-override'
import getMarkersServiceOverride from '@codingame/monaco-vscode-markers-service-override'
import getModelServiceOverride from '@codingame/monaco-vscode-model-service-override'
import getNotificationServiceOverride from '@codingame/monaco-vscode-notifications-service-override'
import getNotebookServiceOverride from '@codingame/monaco-vscode-notebook-service-override'
import getOutlineServiceOverride from '@codingame/monaco-vscode-outline-service-override'
import getOutputServiceOverride from '@codingame/monaco-vscode-output-service-override'
import getPreferencesServiceOverride from '@codingame/monaco-vscode-preferences-service-override'
import getQuickAccessServiceOverride from '@codingame/monaco-vscode-quickaccess-service-override'
import getScmServiceOverride from '@codingame/monaco-vscode-scm-service-override'
import getSearchServiceOverride from '@codingame/monaco-vscode-search-service-override'
import getSecretStorageServiceOverride from '@codingame/monaco-vscode-secret-storage-service-override'
import getSnippetServiceOverride from '@codingame/monaco-vscode-snippets-service-override'
import getStorageServiceOverride, {
  StorageScope
} from '@codingame/monaco-vscode-storage-service-override'
import getTerminalServiceOverride from '@codingame/monaco-vscode-terminal-service-override'
import getTextmateServiceOverride from '@codingame/monaco-vscode-textmate-service-override'
import getThemeServiceOverride from '@codingame/monaco-vscode-theme-service-override'
import getUserDataProfileServiceOverride from '@codingame/monaco-vscode-user-data-profile-service-override'
import getStatusBarServiceOverride from '@codingame/monaco-vscode-view-status-bar-service-override'
import getTitleBarServiceOverride from '@codingame/monaco-vscode-view-title-bar-service-override'
import getWelcomeServiceOverride from '@codingame/monaco-vscode-welcome-service-override'
import getWorkbenchServiceOverride from '@codingame/monaco-vscode-workbench-service-override'
import getWorkingCopyServiceOverride from '@codingame/monaco-vscode-working-copy-service-override'
import getWorkspaceTrustOverride from '@codingame/monaco-vscode-workspace-trust-service-override'
import { SyncDescriptor } from '@codingame/monaco-vscode-api/vscode/vs/platform/instantiation/common/descriptors'
import { ExtensionManifestPropertiesService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensions/common/extensionManifestPropertiesService'
import { IExtensionManifestPropertiesService } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/extensions/common/extensionManifestPropertiesService.service'
import 'vscode/localExtensionHost'
import * as vscode from 'vscode'

import '@codingame/monaco-vscode-configuration-editing-default-extension'
import '@codingame/monaco-vscode-cpp-default-extension'
import '@codingame/monaco-vscode-css-default-extension'
import '@codingame/monaco-vscode-css-language-features-default-extension'
import '@codingame/monaco-vscode-html-default-extension'
import '@codingame/monaco-vscode-html-language-features-default-extension'
import '@codingame/monaco-vscode-javascript-default-extension'
import '@codingame/monaco-vscode-json-default-extension'
// LaTeX言語・文法（ハイライトのみ。LaTeX Workshopはnode-mainのため不可）
import '@codingame/monaco-vscode-latex-default-extension'
import '@codingame/monaco-vscode-markdown-basics-default-extension'
// MarkdownプレビューとNotebookのtext/markdownレンダラー
// （vscode.markdown-it-renderer）を提供する。basicsだけでは
// Markdownセルのレンダラーが無く警告表示になる
import '@codingame/monaco-vscode-markdown-language-features-default-extension'
// git競合マーカーのハイライトと「現在の変更を取り込む」等のCodeLens
// （vscode.merge-conflict。onStartupFinishedで活性化し、開いた
// ドキュメント内の競合マーカーを走査する）
import '@codingame/monaco-vscode-merge-conflict-default-extension'
import '@codingame/monaco-vscode-notebook-renderers-default-extension'
import '@codingame/monaco-vscode-python-default-extension'
import '@codingame/monaco-vscode-typescript-basics-default-extension'
import '@codingame/monaco-vscode-typescript-language-features-default-extension'
import '@codingame/monaco-vscode-theme-defaults-default-extension'
import '@codingame/monaco-vscode-theme-seti-default-extension'

import { registerBuiltinExtensions } from './builtin-extensions'
import {
  MOBILE_WORKBENCH_SETTINGS,
  isMobileWorkbench
} from './mobile-workbench'
import {
  LOCALE_STORAGE_KEY,
  clearUrlAppliedLocale,
  urlAppliedLocale
} from '../i18n'
import { ShellTerminalBackend } from '../shell/terminal'
import {
  knownInitialized,
  markInitialized,
  prepareInitGitRepo,
  takeInitGitRepoParam,
  validateInitGitRepoUrl
} from './init-git-repo'
import { loadInstalledVsixExtensions } from './vsix'
import { loadNodeExtensions, nodeExtensionIds } from './node-extensions'
import type { HomeBackendPreference } from './avfs-home'
import {
  HOME_DIR,
  REAL_WORKSPACE_DIR,
  WORKSPACE_FILE,
  initWorkspace
} from './workspace'
import { openWorkspaceInPlace } from './workspace-open'

// --- Workers ---
// ?worker importでViteにバンドルさせる（new URL方式だと小さい再exportファイルが
// data: URL化されてbare specifierが解決できなくなる）
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker.js?worker'
import editorWorkerUrl from 'monaco-editor/esm/vs/editor/editor.worker.js?worker&url'
import extensionHostWorkerUrl from '@codingame/monaco-vscode-api/workers/extensionHost.worker?worker&url'
import textMateWorkerUrl from '@codingame/monaco-vscode-textmate-service-override/worker?worker&url'
import outputLinkWorkerUrl from '@codingame/monaco-vscode-output-service-override/worker?worker&url'
import localFileSearchWorkerUrl from '@codingame/monaco-vscode-search-service-override/worker?worker&url'
import notebookWorkerUrl from '@codingame/monaco-vscode-notebook-service-override/worker?worker&url'
import { createModuleWorker } from './worker-blob'

// 内部Workerもconsole捕捉付きBlob経由で起動し、console・エラーが
// 出力チャンネル「console」へ転送されるようにする
const workerUrls: Record<string, string> = {
  editorWorkerService: editorWorkerUrl,
  extensionHostWorkerMain: extensionHostWorkerUrl,
  TextMateWorker: textMateWorkerUrl,
  OutputLinkDetectionWorker: outputLinkWorkerUrl,
  LocalFileSearchWorker: localFileSearchWorkerUrl,
  NotebookEditorWorker: notebookWorkerUrl
}

// extension hostはiframe内でWorkerを生成し、転送メッセージの受け手が
// メイン側に無いため捕捉コードは注入しない（未知メッセージで拡張
// ホストのプロトコルを壊す恐れがある）。拡張ホスト内のconsoleは
// ブラウザコンソール止まりで、未捕捉エラーはメインへ伝播する分を
// 捕捉する。Web拡張のconsole出力は各拡張の出力チャンネルにも出る

window.MonacoEnvironment = {
  getWorker: (_moduleId: string, label: string) => {
    const url = workerUrls[label]
    return url != null
      ? createModuleWorker(url, label)
      : new EditorWorker()
  },
  // extension hostはiframe内でWorkerを生成するためURLも必要
  getWorkerUrl: (_moduleId: string, label: string) =>
    label === 'extensionHostWorkerMain' ? extensionHostWorkerUrl : '',
  getWorkerOptions: () => ({ type: 'module' }) as WorkerOptions
}

// ユーザーデータ（settings.json / インストール済み拡張のextensions.json等）を
// IndexedDBへ永続化する。これを呼ばないとvscode-userdata:がInMemoryのままで、
// 設定変更もギャラリーから入れた拡張もリロードで消える。
// /home実体（OPFS）の選択はワークスペース初期化前に決める必要があるため、
// settings.jsonの読み取りもここで先に行う（ユーザーデータ自体は
// 従来どおりIndexedDB側に残る）。
const userDataProvider = await createIndexedDBProviders()
const existingSettings = await userDataProvider
  .readFile(
    vscode.Uri.from({ scheme: 'vscode-userdata', path: '/User/settings.json' })
  )
  .then((bytes) => new TextDecoder().decode(bytes))
  .catch(() => '')
// settings.jsonはJSONC（コメント可）のため、正規表現で明示値を拾う
const homeBackendPreference: HomeBackendPreference =
  /"code-static\.runtime\.fs\.backend"\s*:\s*"(opfs|indexeddb)"/.exec(
    existingSettings
  )?.[1] === 'indexeddb'
    ? 'indexeddb'
    : 'opfs'

// --- ワークスペース（ZenFS + オーバーレイFSプロバイダ） ---
// ?initgitrepo= は初回起動ならcloneしてから、起動済みなら起動後の
// ダイアログ確認でcloneする（init-git-repo.ts）。パラメーターは
// ここでURLから除去され、再読み込みで繰り返さない
const initGitRepoRaw = takeInitGitRepoParam()
const { firstLaunch, homeBackend, workspaceDir } = await initWorkspace({
  skipSeedIfFirstLaunch:
    initGitRepoRaw != null && validateInitGitRepoUrl(initGitRepoRaw) != null,
  knownInitialized: knownInitialized(),
  homeBackendPreference
  // SAB未対応環境はmain.tsが起動前に旧版案内画面で止める。
  // OPFS不可はデーモン側でIndexedDB（新実体）へフォールバックする
})
/** 起動時の/home実体情報（案内通知用） */
export const startupHomeBackend = homeBackend
export const startupFirstLaunch = firstLaunch
markInitialized()
await prepareInitGitRepo(initGitRepoRaw, firstLaunch)

// 内蔵拡張とVSIX手動インストール分は、拡張機能ビュー（@builtin）の
// スキャン対象に入るようworkbench初期化前に登録する（activateは初期化後）
registerBuiltinExtensions()
await loadInstalledVsixExtensions().catch((e) =>
  console.warn('VSIX拡張の復元に失敗:', e)
)
// Node拡張（mainのみ）もmanifest登録だけ初期化前に行う（mainのみの機能）
await loadNodeExtensions().catch((e) =>
  console.warn('Node拡張の登録に失敗:', e)
)

// --- ユーザー設定の既定値 ---
// 投入方式は2段構えで、既存ユーザーの設定は上書きしない:
// 1. initUserConfiguration: settings.jsonが無い初回だけシードする
//    （テーマのちらつき防止のため初期化前に投入）
// 2. constructOptions.configurationDefaults: ユーザー設定より低優先度の
//    既定値として常時適用されるため、後から追加した既定値も既存ユーザーに効く
const DEFAULT_SETTINGS: Record<string, unknown> = {
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.iconTheme': 'vs-seti',
  'workbench.startupEditor': 'none',
  'editor.fontSize': 14,
  'editor.tabSize': 4,
  'editor.insertSpaces': true,
  'editor.renderWhitespace': 'selection',
  'editor.wordWrap': 'off',
  'editor.minimap.enabled': true,
  'files.autoSave': 'off',
  'files.eol': '\n',
  'terminal.integrated.fontSize': 13,
  'terminal.integrated.cwd': REAL_WORKSPACE_DIR,
  // 大量出力でxtermバッファが際限なく増えないよう上限を明示する
  // （VSCode既定も1000行。増やしたい場合はユーザー設定で上書き可）
  'terminal.integrated.scrollback': 1000,
  // セマンティックハイライト（LSPの変数・関数等の色分け）を常時有効化。
  // 既定のconfiguredByThemeだとDark Modernで効かず、Pythonの変数が白くなる
  'editor.semanticHighlighting.enabled': true,
  // 拡張機能の自動更新は既定で切る（ギャラリー側の差し替え・侵害で
  // インストール済み拡張が黙って置き換わるのを防ぐ。更新は手動で）
  'extensions.autoUpdate': false
}
// ?lang= の初回適用と既存設定の整合: settings.jsonに明示された
// code-static.locale がある既存ユーザーはそちらを優先し、仮適用した
// 言語を戻してリロードする（上書きしない）。明示設定が無ければ
// 初回シードに含め、既存ファイルがある場合はcore拡張が設定へ書く。
const urlLocale = urlAppliedLocale()
let seedSettings: Record<string, unknown> = DEFAULT_SETTINGS
if (urlLocale != null) {
  const explicitLocale =
    /"code-static\.locale"\s*:\s*"(ja|en)"/.exec(existingSettings)?.[1]
  if (
    (explicitLocale === 'ja' || explicitLocale === 'en') &&
    explicitLocale !== urlLocale
  ) {
    localStorage.setItem(LOCALE_STORAGE_KEY, explicitLocale)
    clearUrlAppliedLocale()
    window.location.reload()
    // リロード完了まで起動を止める
    await new Promise<never>(() => {})
  }
  if (explicitLocale === urlLocale) clearUrlAppliedLocale()
  seedSettings = { ...DEFAULT_SETTINGS, 'code-static.locale': urlLocale }
}
await Promise.all([
  initUserConfiguration(JSON.stringify(seedSettings, null, 2)),
  initUserKeybindings('[]')
])

// extension host iframe の代替ドメイン。GitHub Pagesは単一ドメインなので同一オリジン。
const alternateDomainPattern = new URL('.', window.location.href).href

export const services: IEditorOverrideServices = {
  ...getWorkbenchServiceOverride(undefined, {
    webviewIframeAlternateDomains: alternateDomainPattern
  }),
  ...getQuickAccessServiceOverride({
    isKeybindingConfigurationVisible: () => true,
    shouldUseGlobalPicker: () => true
  }),
  ...getExtensionServiceOverride({
    enableWorkerExtensionHost: true,
    iframeAlternateDomain: alternateDomainPattern
  }),
  // 拡張機能ビュー + ギャラリー（Open VSX）。Node拡張も自前Node実行環境で
  // 動かすためwebOnly制限は付けない（mainのみの機能。旧版はWeb拡張のみ）。
  // インストール済み拡張の記録はユーザーデータ（IndexedDB）側に残る
  ...getExtensionGalleryServiceOverride({ webOnly: false }),
  // Node拡張（mainのみ）をギャラリーで弾かない: canInstall判定は
  // canExecuteOnWeb（extensionKind）を見るため、main持ちはweb種別として
  // 扱う（実実行は自前Nodeホスト。信頼確認は変換時に別途行う）
  [IExtensionManifestPropertiesService.toString()]: new SyncDescriptor(
    class extends ExtensionManifestPropertiesService {
      // ギャラリーのプラットフォーム互換判定はuser設定kindを見るため、
      // 未設定の拡張はweb実行可として扱う（Web専用IDEのため全拡張共通）
      override getUserConfiguredExtensionKind(identifier: never) {
        return super.getUserConfiguredExtensionKind(identifier) ?? ['web' as never]
      }
      override getExtensionKind(manifest: never) {
        const m = manifest as { main?: string; browser?: string }
        return m.main != null && m.browser == null
          ? ['web' as never]
          : super.getExtensionKind(manifest)
      }
    },
    [],
    true
  ),
  ...getConfigurationServiceOverride(),
  ...getKeybindingsServiceOverride(),
  ...getModelServiceOverride(),
  ...getNotificationServiceOverride(),
  // Jupyterノートブック（Notebook API）。serializer/controllerは
  // 内蔵拡張code-static.jupyterが登録する
  ...getNotebookServiceOverride(),
  ...getTextmateServiceOverride(),
  ...getThemeServiceOverride(),
  ...getLanguagesServiceOverride(),
  ...getPreferencesServiceOverride(),
  ...getStatusBarServiceOverride(),
  ...getTitleBarServiceOverride(),
  ...getOutputServiceOverride(),
  ...getTerminalServiceOverride(new ShellTerminalBackend()),
  ...getAccessibilityServiceOverride(),
  // workbenchスマホ版ではワークスペーススコープのストレージ
  // （レイアウト状態等）をメモリ内だけにし、IDE本体のレイアウトを
  // 上書きしない。設定・拡張・トークンは従来どおり共有する
  ...(isMobileWorkbench()
    ? getStorageServiceOverride({
        databaseFactories: {
          [StorageScope.WORKSPACE]: () => {
            const items = new Map<string, string>()
            return {
              onDidChangeItemsExternal: (() => ({
                dispose: () => {}
              })) as never,
              getItems: async () => new Map(items),
              updateItems: async (request: {
                insert?: Map<string, string>
                delete?: Set<string>
              }) => {
                for (const [key, value] of request.insert ?? []) {
                  items.set(key, value)
                }
                for (const key of request.delete ?? []) items.delete(key)
              },
              optimize: async () => {},
              close: async () => {}
            } as never
          }
        }
      })
    : getStorageServiceOverride()),
  ...getLifecycleServiceOverride(),
  ...getEnvironmentServiceOverride(),
  ...getWorkspaceTrustOverride(),
  ...getWorkingCopyServiceOverride(),
  ...getScmServiceOverride(),
  ...getUserDataProfileServiceOverride(),
  ...getExplorerServiceOverride(),
  ...getSecretStorageServiceOverride(),
  ...getAuthenticationServiceOverride(),
  ...getLogServiceOverride(),
  ...getOutlineServiceOverride(),
  ...getSnippetServiceOverride(),
  ...getSearchServiceOverride(),
  ...getWelcomeServiceOverride(),
  ...getDialogsServiceOverride(),
  ...getMarkersServiceOverride()
}

export const constructOptions: IWorkbenchConstructionOptions = {
  enableWorkspaceTrust: false,
  windowIndicator: {
    label: 'code-static',
    tooltip: '',
    command: ''
  },
  developmentOptions: {
    logLevel: LogLevel.Info
  },
  configurationDefaults: {
    ...DEFAULT_SETTINGS,
    ...(isMobileWorkbench() ? MOBILE_WORKBENCH_SETTINGS : {}),
    'window.title': 'code-static${separator}${dirty}${activeEditorShort}'
  },
  productConfiguration: {
    // Node拡張（mainのみ）をweb種別として有効化判定を通す（実行は自前Node）
    extensionKind: Object.fromEntries(
      nodeExtensionIds().map((id) => [id, ['web']])
    ),
    nameShort: 'code-static',
    nameLong: 'code-static',
    // ギャラリーはOpen VSX（Microsoft Marketplaceは規約上使えない）
    extensionsGallery: {
      serviceUrl: 'https://open-vsx.org/vscode/gallery',
      itemUrl: 'https://open-vsx.org/vscode/item',
      resourceUrlTemplate:
        'https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}',
      extensionUrlTemplate:
        'https://open-vsx.org/vscode/gallery/{publisher}/{name}/latest',
      controlUrl: '',
      recommendationsUrl: '',
      nlsBaseUrl: ''
    }
  } as unknown as IWorkbenchConstructionOptions['productConfiguration'],
  workspaceProvider: {
    trusted: true,
    // フォルダ/ワークスペース/新規ウィンドウ要求は再読み込みせず
    // 現在のウィンドウで処理する（ターミナルのワークスペース外
    // ディレクトリリンクもここへ届く。workspace-open.ts参照）
    open: openWorkspaceInPlace,
    workspace: {
      workspaceUri: WORKSPACE_FILE
    }
  },
  defaultLayout: {
    editors: isMobileWorkbench()
      ? // workbenchスマホ版: 単一エディタグループのみ
        [{ uri: vscode.Uri.file(`${workspaceDir}/main.c`), viewColumn: 1 }]
      : [
          // 初回は実体 ~/workspace 配下。既存ユーザーは保存済みfolders先頭に
          // 合わせる（workspaceDirはinitVfsが決める。レイアウト保存済みなら
          // defaultLayout自体が使われない）
          { uri: vscode.Uri.file(`${workspaceDir}/main.c`), viewColumn: 1 },
          { uri: vscode.Uri.file(`${workspaceDir}/README.md`), viewColumn: 2 }
        ],
    layout: {
      editors: {
        orientation: 0,
        groups: isMobileWorkbench() ? [{ size: 1 }] : [{ size: 1 }, { size: 1 }]
      }
    },
    views: isMobileWorkbench() ? [] : [{ id: 'workbench.view.explorer' }],
    force: false
  }
}

export const envOptions: EnvironmentOverride = {
  userHome: vscode.Uri.file(HOME_DIR)
}
