// 型定義を持たないpolyfillパッケージの最小宣言（node.worker用）。
declare module 'events' {
  class EventEmitter {
    static defaultMaxListeners: number
    on(event: string | symbol, listener: (...args: any[]) => void): this
    once(event: string | symbol, listener: (...args: any[]) => void): this
    off(event: string | symbol, listener: (...args: any[]) => void): this
    removeListener(
      event: string | symbol,
      listener: (...args: any[]) => void
    ): this
    removeAllListeners(event?: string | symbol): this
    emit(event: string | symbol, ...args: unknown[]): boolean
    listenerCount(event: string | symbol): number
    listeners(event: string | symbol): Array<(...args: any[]) => void>
    setMaxListeners(n: number): this
    addListener(
      event: string | symbol,
      listener: (...args: any[]) => void
    ): this
    prependListener(
      event: string | symbol,
      listener: (...args: any[]) => void
    ): this
  }
  export default EventEmitter
}

declare module 'path-browserify' {
  const path: {
    resolve(...paths: string[]): string
    normalize(p: string): string
    isAbsolute(p: string): boolean
    join(...paths: string[]): string
    relative(from: string, to: string): string
    dirname(p: string): string
    basename(p: string, ext?: string): string
    extname(p: string): string
    parse(p: string): {
      root: string
      dir: string
      base: string
      ext: string
      name: string
    }
    format(obj: {
      root?: string
      dir?: string
      base?: string
      ext?: string
      name?: string
    }): string
    sep: string
    delimiter: string
    posix: unknown
    win32: unknown
  }
  export default path
}
