// 軽量設定プリセット: 描画・メモリ負荷を下げる設定一式をユーザー設定へ
// 適用する。適用前に変更内容を確認し、適用前の値をlocalStorageへ保存して
// 「復元」コマンドで元に戻せるようにする。
import { isRecord } from './validate'
import * as vscode from 'vscode'

const BACKUP_KEY = 'browser-ide.lightweight.backup'

interface PresetEntry {
  key: string
  value: unknown
  effect: string
}

const PRESET: PresetEntry[] = [
  {
    key: 'editor.minimap.enabled',
    value: false,
    effect: 'ミニマップ描画を止める（大きなファイルで効く）'
  },
  {
    key: 'editor.stickyScroll.enabled',
    value: false,
    effect: 'スティッキースクロールの再描画を止める'
  },
  {
    key: 'editor.bracketPairColorization.enabled',
    value: false,
    effect: '括弧ペア色付けの計算を止める'
  },
  {
    key: 'editor.renderWhitespace',
    value: 'none',
    effect: '空白文字描画を止める'
  },
  {
    key: 'editor.semanticHighlighting.enabled',
    value: false,
    effect: 'セマンティックハイライト（LSPトークン描画）を止める'
  },
  {
    key: 'editor.maxTokenizationLineLength',
    value: 2000,
    effect: '長い行のトークン化を早めに打ち切る'
  },
  {
    key: 'editor.smoothScrolling',
    value: false,
    effect: 'スムーススクロールアニメーションを止める'
  },
  {
    key: 'workbench.list.smoothScrolling',
    value: false,
    effect: 'リストのスムーススクロールを止める'
  },
  {
    key: 'terminal.integrated.scrollback',
    value: 1000,
    effect: 'ターミナルのスクロールバック保持を減らす'
  },
  {
    key: 'browser-ide.memory.idleShutdownMinutes',
    value: 3,
    effect: '大型Workerを3分アイドルで停止してメモリを解放する'
  }
]

function currentValue(key: string): unknown {
  const dot = key.lastIndexOf('.')
  const section = key.slice(0, dot)
  const name = key.slice(dot + 1)
  return vscode.workspace.getConfiguration(section).get(name)
}

async function updateValue(key: string, value: unknown): Promise<void> {
  const dot = key.lastIndexOf('.')
  const section = key.slice(0, dot)
  const name = key.slice(dot + 1)
  await vscode.workspace
    .getConfiguration(section)
    .update(name, value, vscode.ConfigurationTarget.Global)
}

function formatValue(value: unknown): string {
  return value === undefined ? '（未設定）' : JSON.stringify(value)
}

/** 「Browser IDE: 軽量設定プリセットを適用」コマンド本体。 */
export async function applyLightweightPresetCommand(): Promise<void> {
  const changes = PRESET.map((entry) => ({
    ...entry,
    before: currentValue(entry.key)
  })).filter((entry) => entry.before !== entry.value)
  if (changes.length === 0) {
    void vscode.window.showInformationMessage(
      '既に軽量設定プリセットの値になっています'
    )
    return
  }
  const detail = changes
    .map(
      (entry) =>
        `${entry.key}: ${formatValue(entry.before)} → ${formatValue(entry.value)}\n  ${entry.effect}`
    )
    .join('\n')
  const action = await vscode.window.showInformationMessage(
    '以下の設定をユーザー設定へ適用します。適用前の値は保存され、「Browser IDE: 軽量設定プリセットを復元」で元に戻せます。',
    { modal: true, detail },
    '適用する'
  )
  if (action !== '適用する') return
  // 適用前の値を保存（既にバックアップがあれば上書きしない）
  if (localStorage.getItem(BACKUP_KEY) == null) {
    const backup: Record<string, unknown> = {}
    for (const entry of PRESET) {
      backup[entry.key] = currentValue(entry.key) ?? null
    }
    localStorage.setItem(BACKUP_KEY, JSON.stringify(backup))
  }
  for (const entry of changes) {
    await updateValue(entry.key, entry.value)
  }
  void vscode.window.showInformationMessage(
    `軽量設定プリセットを適用しました（${changes.length}項目）`
  )
}

/** 「Browser IDE: 軽量設定プリセットを復元」コマンド本体。 */
export async function restoreLightweightPresetCommand(): Promise<void> {
  const raw = localStorage.getItem(BACKUP_KEY)
  if (raw == null) {
    void vscode.window.showInformationMessage(
      '軽量設定プリセットの適用前バックアップがありません'
    )
    return
  }
  let backup: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) throw new Error('backup is not an object')
    backup = parsed
  } catch {
    localStorage.removeItem(BACKUP_KEY)
    void vscode.window.showWarningMessage(
      'バックアップが壊れているため削除しました'
    )
    return
  }
  const action = await vscode.window.showInformationMessage(
    '軽量設定プリセット適用前の設定へ戻しますか？',
    { modal: true },
    '復元する'
  )
  if (action !== '復元する') return
  for (const entry of PRESET) {
    const before = backup[entry.key]
    await updateValue(entry.key, before === null ? undefined : before)
  }
  localStorage.removeItem(BACKUP_KEY)
  void vscode.window.showInformationMessage(
    '軽量設定プリセット適用前の設定へ復元しました'
  )
}
