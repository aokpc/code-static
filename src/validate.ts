// 外部由来JSON（CDN・localStorage・ワークスペース内レジストリ等）の
// 境界検証ヘルパー。`as` キャストで未検証のまま使うと、壊れた/細工された
// データで例外や想定外の値が奥へ伝播するため、入口で形を確認する。

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/** JSON文字列をパースし、オブジェクトでなければnull。 */
export function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}
