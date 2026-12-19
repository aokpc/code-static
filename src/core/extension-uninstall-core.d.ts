export declare function shouldCleanupOnStandardUninstall(input: {
  id: string
  error?: unknown
  suppressedIds: Set<string>
  knownIds: Iterable<string>
}): boolean

export declare function isNodeExtensionStorageKey(
  key: string,
  id: string
): boolean
