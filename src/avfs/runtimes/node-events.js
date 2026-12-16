// node:events の最小互換実装（avfs Node ランタイム用）。
// stream / http / child_process が共有するため node.js から分離した。

export class EventEmitter {
  #listeners = new Map()
  on(event, fn) {
    const list = this.#listeners.get(event) ?? []
    list.push(fn)
    this.#listeners.set(event, list)
    // Node と同じく newListener を通知する（stream の flowing 判定用）。
    // 'newListener' 自体の登録では再帰しない
    if (event !== 'newListener' && this.listenerCount('newListener') > 0) {
      this.emit('newListener', event, fn)
    }
    return this
  }
  once(event, fn) {
    const wrap = (...args) => { this.off(event, wrap); fn(...args) }
    wrap.listener = fn
    return this.on(event, wrap)
  }
  off(event, fn) {
    const list = this.#listeners.get(event) ?? []
    this.#listeners.set(
      event, list.filter((f) => f !== fn && f.listener !== fn))
    return this
  }
  removeListener(event, fn) { return this.off(event, fn) }
  addListener(event, fn) { return this.on(event, fn) }
  prependListener(event, fn) {
    const list = this.#listeners.get(event) ?? []
    list.unshift(fn)
    this.#listeners.set(event, list)
    return this
  }
  prependOnceListener(event, fn) {
    const wrap = (...args) => { this.off(event, wrap); fn(...args) }
    wrap.listener = fn
    return this.prependListener(event, wrap)
  }
  removeAllListeners(event) {
    if (event == null) this.#listeners.clear()
    else this.#listeners.delete(event)
    return this
  }
  emit(event, ...args) {
    const list = this.#listeners.get(event) ?? []
    if (event === 'error' && list.length === 0) {
      throw args[0] instanceof Error ? args[0] : new Error(String(args[0]))
    }
    for (const fn of [...list]) fn(...args)
    return list.length > 0
  }
  listenerCount(event) { return (this.#listeners.get(event) ?? []).length }
  listeners(event) {
    return (this.#listeners.get(event) ?? []).map((f) => f.listener ?? f)
  }
  rawListeners(event) { return [...(this.#listeners.get(event) ?? [])] }
  eventNames() { return [...this.#listeners.keys()] }
  setMaxListeners() { return this }
  getMaxListeners() { return Infinity }
}

export default EventEmitter
