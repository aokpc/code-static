// workbenchスマホ版の判定・設定・下部タッチバー。
// 入口は mobile-workbench.html。IDE本体と同じinitializeをスマホ用
// 構成で起動する。fork改造はせず、configurationDefaults・
// defaultLayout・レイアウトコマンド・CSS上書きだけで組む。
import * as vscode from 'vscode'
import { t } from '../i18n'
import {
  mobileVariantUrl,
  rememberMobileVariant
} from './mobile-choice'

export function isMobileWorkbench(): boolean {
  return /(^|\/)mobile-workbench(\.html)?$/.test(window.location.pathname)
}

/**
 * スマホ用既定値。configurationDefaultsとして渡すためユーザー設定
 * （settings.json）より低優先度で、共有設定を書き換えない。
 * 逆に言うと、ユーザーが明示設定した項目はスマホ版でもそちらが勝つ。
 */
export const MOBILE_WORKBENCH_SETTINGS: Record<string, unknown> = {
  'editor.fontSize': 16,
  'editor.lineHeight': 24,
  'editor.minimap.enabled': false,
  'editor.stickyScroll.enabled': false,
  'editor.wordWrap': 'on',
  'editor.renderWhitespace': 'none',
  'editor.smoothScrolling': false,
  'breadcrumbs.enabled': false,
  'workbench.activityBar.location': 'hidden',
  'workbench.statusBar.visible': false,
  'workbench.sideBar.location': 'left',
  'workbench.panel.defaultLocation': 'bottom',
  'workbench.startupEditor': 'none',
  'workbench.list.smoothScrolling': false,
  'terminal.integrated.fontSize': 15,
  'terminal.integrated.scrollback': 1000,
  'window.zoomLevel': 0,
  // 軽量寄り: 言語サーバー等の常駐を減らす方向（iOSタブメモリ対策）
  'code-static.memory.idleShutdownMinutes': 3
}

const exec = (command: string, ...args: unknown[]): void => {
  void Promise.resolve(
    vscode.commands.executeCommand(command, ...args)
  ).catch((e: unknown) =>
    console.warn(`mobile-workbench: ${command} failed`, e)
  )
}

let sidebarOpen = false
let panelOpen = false

function closeSidebarAndPanel(): void {
  exec('workbench.action.closeSidebar')
  exec('workbench.action.closePanel')
  sidebarOpen = false
  panelOpen = false
}

async function showView(viewCommand: string): Promise<void> {
  exec('workbench.action.closePanel')
  panelOpen = false
  exec(viewCommand)
  sidebarOpen = true
  // サイドバーを広げる: setSidebarWidth相当のコマンドは無いため、
  // サイドバーへフォーカスしてincreaseViewWidthを繰り返す
  // （CSS幅指定はworkbenchのグリッド計算と競合するため使わない）
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (!sidebarOpen) return
  await Promise.resolve(
    vscode.commands.executeCommand('workbench.action.focusSideBar')
  ).catch(() => {})
  for (let i = 0; i < 8; i++) {
    await Promise.resolve(
      vscode.commands.executeCommand('workbench.action.increaseViewWidth')
    ).catch(() => {})
  }
}

function showTerminal(): void {
  exec('workbench.action.closeSidebar')
  sidebarOpen = false
  if (vscode.window.terminals.length === 0) {
    const terminal = vscode.window.createTerminal({ name: t('mobile.terminal') })
    terminal.show()
  } else {
    exec('workbench.action.terminal.toggleTerminal')
  }
  panelOpen = true
  // パネルを大きく取る
  exec('workbench.action.toggleMaximizedPanel')
}

async function runActiveFile(): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (editor == null) return
  const fsPath = editor.document.uri.fsPath
  const ext = fsPath.slice(fsPath.lastIndexOf('.')).toLowerCase()
  const quoted = `'${fsPath.replaceAll("'", "'\\''")}'`
  const command =
    ext === '.py' ? `python ${quoted}` :
    ext === '.js' || ext === '.mjs' ? `node ${quoted}` :
    ext === '.c' ? `clang ${quoted} -o /tmp/a.out && /tmp/a.out` :
    ext === '.cpp' || ext === '.cc' ? `clang++ ${quoted} -o /tmp/a.out && /tmp/a.out` :
    ext === '.sh' ? `sh ${quoted}` : null
  if (command == null) {
    void vscode.window.showInformationMessage(t('mobile.runUnsupported'))
    return
  }
  await editor.document.save()
  closeSidebarAndPanel()
  let terminal = vscode.window.activeTerminal
  if (terminal == null) {
    terminal = vscode.window.createTerminal({ name: t('mobile.terminal') })
  }
  terminal.show()
  if (!panelOpen) exec('workbench.action.toggleMaximizedPanel')
  panelOpen = true
  terminal.sendText(command)
}

/**
 * 軽量版（/mobile）へ移動する。未保存ドキュメントがあれば
 * 保存して移動するか確認する（閉じれば留まる）。同一オリジンで
 * ワークスペースを共有するため、保存すれば続きを編集できる。
 */
async function openLightMobile(): Promise<void> {
  const dirty = vscode.workspace.textDocuments.some((doc) => doc.isDirty)
  if (dirty) {
    const saveAndMove = t('mobileWb.saveAndMove')
    const moveWithoutSave = t('mobileWb.moveWithoutSave')
    const action = await vscode.window.showWarningMessage(
      t('mobileWb.unsavedMove'), saveAndMove, moveWithoutSave)
    if (action == null) return
    if (action === saveAndMove) {
      await vscode.workspace.saveAll(false)
    }
  }
  rememberMobileVariant('light')
  window.location.href = mobileVariantUrl('light').href
}

function sendToTerminal(text: string): void {
  const terminal = vscode.window.activeTerminal
  if (terminal != null) {
    terminal.show()
    terminal.sendText(text, false)
  }
}

interface BarButton {
  label: string
  title: string
  action: () => void
  modifier?: boolean
}

/**
 * workbench初期化前に呼ぶ: タッチバー分の高さを確保した状態で
 * workbenchにレイアウト計算させる（後から縮めると内部グリッドが
 * 追随せず下部がタッチバーに隠れる）。
 */
export function prepareMobileWorkbenchLayout(): void {
  document.body.classList.add('mobile-workbench')
  const sync = (): void => {
    const vv = window.visualViewport
    const height = vv != null ? vv.height : window.innerHeight
    document.documentElement.style.setProperty(
      '--mw-viewport-height', `${Math.round(height)}px`)
  }
  window.visualViewport?.addEventListener('resize', sync)
  window.visualViewport?.addEventListener('scroll', sync)
  window.addEventListener('resize', sync)
  sync()
}

/**
 * 下部タッチバーとvisualViewport追随、初期レイアウト適用。
 * workbench初期化＋内蔵拡張有効化の後に呼ぶ。
 */
export function installMobileWorkbenchUi(): void {
  rememberMobileVariant('workbench')
  document.body.classList.add('mobile-workbench')

  const bar = document.createElement('nav')
  bar.id = 'mobile-touch-bar'
  bar.setAttribute('aria-label', t('mobileWb.barLabel'))

  const mainButtons: BarButton[] = [
    {
      label: t('mobile.files'),
      title: t('mobile.files'),
      action: () => sidebarOpen ? closeSidebarAndPanel() : void showView('workbench.view.explorer')
    },
    {
      label: t('mobile.editor'),
      title: t('mobile.editor'),
      action: () => {
        closeSidebarAndPanel()
        exec('workbench.action.focusActiveEditorGroup')
      }
    },
    {
      label: t('mobile.terminal'),
      title: t('mobile.terminal'),
      action: () => panelOpen ? closeSidebarAndPanel() : showTerminal()
    },
    {
      label: t('mobile.display'),
      title: t('mobile.display'),
      action: () => {
        exec('workbench.action.closeSidebar')
        sidebarOpen = false
        exec('code-static.display.open')
      }
    },
    {
      label: t('mobile.run'),
      title: t('mobile.run'),
      action: () => void runActiveFile()
    },
    {
      label: t('mobile.save'),
      title: t('mobile.save'),
      action: () => exec('workbench.action.files.save')
    },
    {
      label: t('mobileWb.commands'),
      title: t('mobileWb.commands'),
      action: () => exec('workbench.action.showCommands')
    },
    {
      label: 'SCM',
      title: 'SCM',
      action: () => void showView('workbench.view.scm')
    },
    {
      label: t('mobileWb.extensions'),
      title: t('mobileWb.extensions'),
      action: () => void showView('workbench.view.extensions')
    },
    {
      label: t('mobileWb.openLight'),
      title: t('mobileWb.openLight'),
      action: () => void openLightMobile()
    }
  ]
  const modifierButtons: BarButton[] = [
    { label: 'Esc', title: 'Esc', modifier: true, action: () => sendToTerminal('\x1b') },
    { label: 'Tab', title: 'Tab', modifier: true, action: () => sendToTerminal('\t') },
    { label: '^C', title: 'Ctrl+C', modifier: true, action: () => sendToTerminal('\x03') },
    { label: '^D', title: 'Ctrl+D', modifier: true, action: () => sendToTerminal('\x04') },
    { label: '↑', title: '↑', modifier: true, action: () => sendToTerminal('\x1b[A') },
    { label: '↓', title: '↓', modifier: true, action: () => sendToTerminal('\x1b[B') },
    { label: '←', title: '←', modifier: true, action: () => sendToTerminal('\x1b[D') },
    { label: '→', title: '→', modifier: true, action: () => sendToTerminal('\x1b[C') }
  ]

  const mainRow = document.createElement('div')
  mainRow.className = 'mw-row'
  for (const button of mainButtons) {
    const el = document.createElement('button')
    el.type = 'button'
    el.textContent = button.label
    el.title = button.title
    el.addEventListener('click', button.action)
    mainRow.appendChild(el)
  }
  const modifierRow = document.createElement('div')
  modifierRow.className = 'mw-row mw-modifiers'
  modifierRow.hidden = true
  for (const button of modifierButtons) {
    const el = document.createElement('button')
    el.type = 'button'
    el.textContent = button.label
    el.title = button.title
    // ターミナルへフォーカスを移さないようpointerdownで送る
    el.addEventListener('pointerdown', (event) => {
      event.preventDefault()
      button.action()
    })
    modifierRow.appendChild(el)
  }
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.textContent = '⌨'
  toggle.title = t('mobileWb.modifierKeys')
  toggle.setAttribute('aria-label', t('mobileWb.modifierKeys'))
  toggle.addEventListener('click', () => {
    modifierRow.hidden = !modifierRow.hidden
    document.body.classList.toggle('mw-modifiers-open', !modifierRow.hidden)
    syncViewportHeight()
  })
  mainRow.appendChild(toggle)
  bar.append(modifierRow, mainRow)
  document.body.appendChild(bar)

  // キーボード表示時の高さ追随: workbenchとタッチバーを
  // visualViewport内に収める
  const syncViewportHeight = (): void => {
    const vv = window.visualViewport
    const height = vv != null ? vv.height : window.innerHeight
    document.documentElement.style.setProperty(
      '--mw-viewport-height', `${Math.round(height)}px`)
  }
  window.visualViewport?.addEventListener('resize', syncViewportHeight)
  window.visualViewport?.addEventListener('scroll', syncViewportHeight)
  window.addEventListener('resize', syncViewportHeight)
  syncViewportHeight()

  // 初期レイアウト: エディタ最大化（サイドバー・パネル閉）。
  // workbench初期化直後はレイアウト復元が後から効く場合があるため、
  // 利用者がタッチバーを操作するまでは数回再適用する
  let userInteracted = false
  bar.addEventListener('click', () => { userInteracted = true }, true)
  const applyInitialLayout = (): void => {
    if (userInteracted) return
    closeSidebarAndPanel()
    exec('workbench.action.focusActiveEditorGroup')
  }
  applyInitialLayout()
  for (const delay of [300, 1000, 2500]) {
    setTimeout(applyInitialLayout, delay)
  }

  // 検証用フック（既存のwindow.__codeStatic系と同列）
  ;(window as unknown as Record<string, unknown>).__codeStaticMobileWorkbench = {
    sidebarOpen: () => sidebarOpen,
    panelOpen: () => panelOpen,
    executeCommand: (command: string, ...args: unknown[]) =>
      vscode.commands.executeCommand(command, ...args),
    getCommands: () => vscode.commands.getCommands(true)
  }
}
