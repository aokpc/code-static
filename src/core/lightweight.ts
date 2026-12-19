// 軽量設定プリセット: 描画・メモリ負荷を下げる設定一式をユーザー設定へ
// 適用する。適用前に変更内容を確認し、適用前の値をlocalStorageへ保存して
// 「復元」コマンドで元に戻せるようにする。
import { isRecord } from './validate'
import { t, type PlainMessageKey } from '../i18n'
import * as vscode from 'vscode'

const BACKUP_KEY = 'code-static.lightweight.backup'

interface PresetEntry {
  key: string
  value: unknown
  effectKey: PlainMessageKey
}

const PRESET: PresetEntry[] = [
  {
    key: 'editor.minimap.enabled',
    value: false,
    effectKey: 'lightweight.effect.minimap'
  },
  {
    key: 'editor.stickyScroll.enabled',
    value: false,
    effectKey: 'lightweight.effect.sticky'
  },
  {
    key: 'editor.bracketPairColorization.enabled',
    value: false,
    effectKey: 'lightweight.effect.bracket'
  },
  {
    key: 'editor.renderWhitespace',
    value: 'none',
    effectKey: 'lightweight.effect.whitespace'
  },
  {
    key: 'editor.semanticHighlighting.enabled',
    value: false,
    effectKey: 'lightweight.effect.semantic'
  },
  {
    key: 'editor.maxTokenizationLineLength',
    value: 2000,
    effectKey: 'lightweight.effect.tokenize'
  },
  {
    key: 'editor.smoothScrolling',
    value: false,
    effectKey: 'lightweight.effect.smoothEditor'
  },
  {
    key: 'workbench.list.smoothScrolling',
    value: false,
    effectKey: 'lightweight.effect.smoothList'
  },
  {
    key: 'terminal.integrated.scrollback',
    value: 1000,
    effectKey: 'lightweight.effect.scrollback'
  },
  {
    key: 'code-static.memory.idleShutdownMinutes',
    value: 3,
    effectKey: 'lightweight.effect.idle'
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
  return value === undefined ? t('lightweight.unset') : JSON.stringify(value)
}

/** 「code-static: 軽量設定プリセットを適用」コマンド本体。 */
export async function applyLightweightPresetCommand(): Promise<void> {
  const changes = PRESET.map((entry) => ({
    ...entry,
    before: currentValue(entry.key)
  })).filter((entry) => entry.before !== entry.value)
  if (changes.length === 0) {
    void vscode.window.showInformationMessage(
      t('lightweight.already')
    )
    return
  }
  const detail = changes
    .map(
      (entry) =>
        `${entry.key}: ${formatValue(entry.before)} → ${formatValue(entry.value)}\n  ${t(entry.effectKey)}`
    )
    .join('\n')
  const action = await vscode.window.showInformationMessage(
    t('lightweight.applyConfirm'),
    { modal: true, detail },
    t('lightweight.apply')
  )
  if (action !== t('lightweight.apply')) return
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
    t('lightweight.applied', { count: changes.length })
  )
}

/** 「code-static: 軽量設定プリセットを復元」コマンド本体。 */
export async function restoreLightweightPresetCommand(): Promise<void> {
  const raw = localStorage.getItem(BACKUP_KEY)
  if (raw == null) {
    void vscode.window.showInformationMessage(
      t('lightweight.noBackup')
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
      t('lightweight.backupBroken')
    )
    return
  }
  const action = await vscode.window.showInformationMessage(
    t('lightweight.restoreConfirm'),
    { modal: true },
    t('lightweight.restore')
  )
  if (action !== t('lightweight.restore')) return
  for (const entry of PRESET) {
    const before = backup[entry.key]
    await updateValue(entry.key, before === null ? undefined : before)
  }
  localStorage.removeItem(BACKUP_KEY)
  void vscode.window.showInformationMessage(
    t('lightweight.restored')
  )
}
