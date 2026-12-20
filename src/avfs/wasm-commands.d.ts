// wasm-commands.js の型宣言（マニフェスト付きユーザー wasm コマンド）。
export interface WasmCommand {
  name: string
  kind: 'emscripten' | 'wasi'
  /** ゲストパス（emscripten: グルー JS、wasi: wasm 実体） */
  entry: string
  argv0: string
  /** emscripten の wasm 実体ゲストパス（wasi は null） */
  wasm: string | null
  env: Record<string, string>
  package: string
  /** 性能用キャッシュ指定（権限ではない。書き込み禁止ではない） */
  readonly: string[]
}

export interface WasmCommandManifest {
  package: string
  /** 性能用キャッシュ指定（権限ではない。書き込み禁止ではない） */
  readonly: string[]
  commands: WasmCommand[]
}

export declare const WASM_COMMAND_MANIFEST_DIR: string

export declare function normalizeGuestPath(path: unknown): string | null

export declare function guestPathToRealPath(
  guestPath: string,
  rootfsDir: string
): string | null

export declare function parseWasmCommandManifest(
  data: string | unknown,
  packageName?: string
): WasmCommandManifest | null

export declare function resolveWasmCommand(
  manifests: WasmCommandManifest[],
  name: string,
  builtinNames?: Set<string>
): WasmCommand | null

export declare function listWasmCommandNames(
  manifests: WasmCommandManifest[],
  builtinNames?: Set<string>
): string[]

/** 許可する .deb Architecture（amd64 / all / wasm-em / wasm32） */
export declare const SUPPORTED_DEB_ARCHITECTURES: string[]

export declare function isSupportedDebArchitecture(
  architecture: string
): boolean

/** wasm-em / wasm32（マニフェスト有無によらず信頼確認必須）か */
export declare function isWasmDebArchitecture(
  architecture: string
): boolean

export type WasmTrustNoteKind = 'emscripten' | 'wasi' | 'generic'

/** 信頼確認メッセージの注意文種別（Architecture と kind から判定） */
export declare function wasmTrustNoteKinds(
  architecture: string,
  commands?: { name: string; kind: 'emscripten' | 'wasi' }[]
): WasmTrustNoteKind[]
