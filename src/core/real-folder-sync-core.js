// 実フォルダ（/mnt/<name>）への保存をバックグラウンド同期するキュー。
//
// エディタ保存はこのキューへ積んだ時点で完了させ、実フォルダへの
// 書き込みは非同期に行う。同一パスへの連続保存は最新内容へ集約し、
// 書き込み中の古い内容で新しい内容を上書きしない（世代管理）。
// 失敗した分はエントリを残し、再試行または次の保存で再開する。

export class BackgroundSyncQueue {
  #write
  #onChange
  #onSynced
  #entries = new Map() // path -> entry
  #draining = new Set() // path
  #waiters = new Map() // path -> [{resolve, reject}]

  /**
   * write(path, content, entry) は実フォルダへの書き込み。
   * 戻り値は同期完了情報（実ファイルの署名等）で、entry.synced へ入る。
   * onChange(queue) は状態が変わるたびに呼ばれる（表示更新用）。
   */
  constructor({ write, onChange, onSynced }) {
    this.#write = write
    this.#onChange = onChange ?? (() => {})
    this.#onSynced = onSynced ?? (() => {})
  }

  /**
   * 保存を受け付ける。即座に返る。同一パスの未同期分は最新内容へ
   * 置き換わる。meta は書き込み側・永続化側が使う付随情報
   * （mountPoint / baselineSig / restored 等）。
   */
  enqueue(path, content, meta = {}) {
    const now = Date.now()
    let entry = this.#entries.get(path)
    if (entry == null) {
      entry = {
        path,
        content,
        generation: 0,
        savedAt: now,
        state: 'pending', // pending | writing | failed
        error: null,
        force: false,
        meta: {}
      }
      this.#entries.set(path, entry)
    }
    entry.content = content
    entry.generation++
    entry.savedAt = now
    entry.state = this.#draining.has(path) ? 'writing' : 'pending'
    entry.error = null
    entry.force = meta.force === true
    entry.meta = { ...entry.meta, ...meta }
    delete entry.meta.force
    this.#onChange(this)
    void this.#drain(path)
    return entry
  }

  /** 未同期エントリ（無ければ null）。 */
  get(path) {
    return this.#entries.get(path) ?? null
  }

  /** 未同期エントリ一覧。 */
  entries() {
    return [...this.#entries.values()]
  }

  get pendingCount() {
    return this.#entries.size
  }

  get failedCount() {
    let count = 0
    for (const entry of this.#entries.values()) {
      if (entry.state === 'failed') count++
    }
    return count
  }

  /** 失敗分を再試行する。path 省略時は全件。force は競合上書き許可。 */
  retry(path, { force = false } = {}) {
    for (const entry of this.#entries.values()) {
      if (path != null && entry.path !== path) continue
      if (entry.state !== 'failed') continue
      entry.state = 'pending'
      entry.error = null
      if (force) entry.force = true
      void this.#drain(entry.path)
    }
    this.#onChange(this)
  }

  /**
   * path（配下含む）の同期完了を待つ。失敗したら例外を投げる。
   * 削除・リネーム・アンマウント等、実体操作の前に使う。
   */
  async flush(path) {
    const targets = this.entries().filter(
      (entry) => entry.path === path || entry.path.startsWith(`${path}/`)
    )
    await Promise.all(targets.map((entry) => this.#waitEntry(entry.path)))
  }

  #waitEntry(path) {
    const entry = this.#entries.get(path)
    if (entry == null) return Promise.resolve()
    if (entry.state === 'failed') return Promise.reject(entry.error)
    return new Promise((resolve, reject) => {
      const waiters = this.#waiters.get(path) ?? []
      waiters.push({ resolve, reject })
      this.#waiters.set(path, waiters)
    })
  }

  #settleWaiters(path, error) {
    const waiters = this.#waiters.get(path)
    if (waiters == null) return
    this.#waiters.delete(path)
    for (const waiter of waiters) {
      if (error != null) waiter.reject(error)
      else waiter.resolve()
    }
  }

  async #drain(path) {
    if (this.#draining.has(path)) return
    this.#draining.add(path)
    try {
      for (;;) {
        const entry = this.#entries.get(path)
        if (entry == null || entry.state === 'failed') return
        const generation = entry.generation
        const content = entry.content
        entry.state = 'writing'
        this.#onChange(this)
        let synced
        try {
          synced = await this.#write(path, content, entry)
        } catch (e) {
          const current = this.#entries.get(path)
          if (current != null && current.generation !== generation) {
            // 書き込み中に新しい保存が来た。失敗したのは古い世代
            // なので、最新内容で書き直す
            continue
          }
          if (current != null) {
            current.state = 'failed'
            current.error = e
          }
          this.#onChange(this)
          this.#settleWaiters(path, e)
          return
        }
        const current = this.#entries.get(path)
        if (current == null) {
          this.#settleWaiters(path, null)
          return
        }
        // 自分が書いた分は基準署名を進める（次の世代の書き込みが
        // 自分の書き込みを外部変更と誤認しないため）
        if (synced != null && typeof synced.sig === 'string') {
          current.meta.baselineSig = synced.sig
        }
        if (current.generation !== generation) {
          // 書き込み中に新しい保存が来た。最新内容を続けて書く
          // （古い書き込み完了で未同期扱いを消さない）
          continue
        }
        this.#entries.delete(path)
        entry.synced = synced
        this.#onSynced(path, entry, synced)
        this.#onChange(this)
        this.#settleWaiters(path, null)
        return
      }
    } finally {
      this.#draining.delete(path)
    }
  }
}
