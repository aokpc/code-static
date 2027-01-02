// offline-cache-opfs-core.js の型宣言。

import type { OfflineTarget } from './offline-cache-core.js'
import type { OpfsCacheEntry, OpfsCacheIndex } from './opfs-cache-core.js'

export type { OpfsCacheEntry, OpfsCacheIndex }

export declare function opfsCacheKey(
  target: Pick<OfflineTarget, 'url' | 'cacheName'>,
  baseHref: string
): string

export declare function opfsEntryMatchesTarget(
  entry: OpfsCacheEntry | undefined | null,
  target: Pick<OfflineTarget, 'bytes' | 'sha256'>
): boolean

export declare function pickOpfsContentType(
  headerValue: string | null | undefined,
  url: string,
  fallbackMime: (path: string) => string
): string

export declare function buildOpfsEntry(entry: OpfsCacheEntry): OpfsCacheEntry

export interface OpfsIndexWriterOptions {
  readIndex: () => Promise<OpfsCacheIndex | null>
  writeIndexAtomic: (index: OpfsCacheIndex) => Promise<void>
  initialEntries?: Record<string, OpfsCacheEntry>
  flushEvery?: number
  onFlush?: (keys: string[]) => void
}

export declare class OpfsIndexWriter {
  constructor(options: OpfsIndexWriterOptions)
  readonly wroteIndex: boolean
  readonly hasDirty: boolean
  entryFor(key: string): OpfsCacheEntry | undefined
  isPersisted(key: string): boolean
  dirtyLabels(): { key: string; label: string }[]
  add(key: string, entry: OpfsCacheEntry, label: string): Promise<void>
  flush(): Promise<void>
}
