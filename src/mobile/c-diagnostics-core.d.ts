import type { MobileDiagnostic } from './pyright-diagnostics'

export declare function isCPath(path: string): boolean
export declare function isCppPath(path: string): boolean
export declare function defaultCompileCommand(path: string): string
export declare function buildCompileCommand(
  template: string,
  file: string,
  dir: string
): string
export declare function dryTempPath(path: string): string
export declare function parseCompileDiagnostics(
  output: string,
  tempPath: string,
  realPath: string
): MobileDiagnostic[]
