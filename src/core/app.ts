// workbench初期化と内蔵拡張の有効化。
// 表示言語（日本語パック）はmain.tsがこのモジュールより先に読み込む。
import { initialize } from '@codingame/monaco-vscode-api'
import { activateBuiltinExtensions } from './builtin-extensions'
import { activateNodeExtensions } from './node-extensions'
import {
  constructOptions,
  envOptions,
  services,
  startupFirstLaunch,
  startupHomeBackend
} from './setup'
import { promptPendingInitGitRepo } from './init-git-repo'
import { ensureInitialFiles } from './initial-files'
import {
  notifyHomeBackendGuidance,
  notifyOriginGuidance
} from './legacy-origin'
import {
  installMobileWorkbenchUi,
  isMobileWorkbench,
  prepareMobileWorkbenchLayout
} from './mobile-workbench'
import './style.css'

if (isMobileWorkbench()) prepareMobileWorkbenchLayout()

const container = document.createElement('div')
container.id = 'workbench'
// index.htmlのローディング表示はworkbench初期化が終わるまで残す
document.body.appendChild(container)

await initialize(services, container, constructOptions, envOptions)

// 機能ごとの内蔵拡張（shell / clang / python / clangd / pyright /
// git / preview / workspace / core）を登録・有効化する
await activateBuiltinExtensions()

// Node拡張（mainのみ）のプレースホルダ設置と起動時有効化（mainのみの機能）
await activateNodeExtensions().catch((e) =>
  console.warn('Node拡張の有効化に失敗:', e)
)

// workbenchスマホ版（試作）: 下部タッチバーと初期レイアウト
if (isMobileWorkbench()) installMobileWorkbenchUi()

// ローディング表示を消す
const loading = document.getElementById('loading')
if (loading) {
  loading.classList.add('done')
  setTimeout(() => loading.remove(), 400)
}

// 初回起動FSへの遅延追加（通知を出して追加ファイルを
// ~/workspace へダウンロードする。完了後は以後何もしない）
if (!isMobileWorkbench()) void ensureInitialFiles().catch((e) =>
  console.warn('追加ファイルのダウンロードに失敗:', e)
)

// ?initgitrepo= の起動済みclone確認・エラー表示（ダイアログは
// workbench初期化後でないと出せないためここで行う）
void promptPendingInitGitRepo().catch((e) =>
  console.warn('initgitrepoの処理に失敗:', e)
)

// オリジンに応じた起動時案内（旧バージョン警告）。
// SAB未対応時はmain.tsが起動前に旧版案内画面で止める
void notifyOriginGuidance().catch((e) =>
  console.warn('オリジン案内通知の表示に失敗:', e)
)
// /home実体の案内（OPFS新規開始・フォールバック・クォータ目安）
void notifyHomeBackendGuidance(startupHomeBackend, startupFirstLaunch).catch(
  (e) => console.warn('/home実体案内通知の表示に失敗:', e)
)
