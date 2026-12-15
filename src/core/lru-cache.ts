// バイト数上限付きLRUキャッシュ（builtinファイル内容キャッシュ用）。
// 以前は arduino / typeshed で同じLRU実装が重複していた。

export class ByteLruCache {
  private readonly entries = new Map<string, Uint8Array>()
  private bytes = 0

  constructor(private readonly maxBytes: number) {}

  get(key: string): Uint8Array | undefined {
    const cached = this.entries.get(key)
    if (cached != null) {
      // 最近使ったものを末尾へ
      this.entries.delete(key)
      this.entries.set(key, cached)
    }
    return cached
  }

  set(key: string, data: Uint8Array): void {
    const existing = this.entries.get(key)
    if (existing != null) this.bytes -= existing.length
    this.entries.delete(key)
    this.entries.set(key, data)
    this.bytes += data.length
    while (this.bytes > this.maxBytes && this.entries.size > 1) {
      const oldest = this.entries.keys().next().value as string
      this.bytes -= this.entries.get(oldest)?.length ?? 0
      this.entries.delete(oldest)
    }
  }
}
