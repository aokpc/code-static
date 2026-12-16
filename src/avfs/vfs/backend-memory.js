// メモリバックエンド。テストと /tmp 相当用。
export class MemoryBackend {
  #records = new Map()
  async load() {
    return [...this.#records.values()].map((r) => structuredClone(r))
  }
  async put(record) {
    this.#records.set(record.ino, structuredClone(record))
  }
  async delete(ino) {
    this.#records.delete(ino)
  }
}
