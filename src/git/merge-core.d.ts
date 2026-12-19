// merge-core.js の型宣言。
export type ConflictKind =
  | 'both-modified'
  | 'deleted-by-us'
  | 'deleted-by-them'
  | 'both-added'
  | 'added-by-us'
  | 'added-by-them'

export function parseGitIndexStages(bytes: Uint8Array): Map<string, number[]>
export function parseGitIndexEntries(
  bytes: Uint8Array
): Map<string, { stage: number; oid: string }[]>
export function conflictKindFromStages(stages: number[]): ConflictKind | null
export function conflictShortCode(kind: ConflictKind): string
export function mergedResultFor(
  baseOid: string | null,
  ourOid: string | null,
  theirOid: string | null
): { action: 'keep' | 'clean-both' } | { action: 'take'; oid: string | null }
