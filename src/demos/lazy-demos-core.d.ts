export function isSafeDemoEntry(name: string): boolean
export function demosFetchNeeded(options: {
  marker: { version?: string; sha256?: string } | null
  version: string
  sha256: string
  force: boolean
}): boolean
export const DEMO_EXECUTABLES: string[]
