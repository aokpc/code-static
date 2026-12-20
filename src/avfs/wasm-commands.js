// ユーザー wasm コマンド（マニフェスト付きパッケージ）の解決。
//
// パッケージ（Architecture: wasm-em = emscripten グルー JS ＋
// wasm、wasm32 = 純 WASI 単体 wasm の .deb）はマニフェストを
// /usr/share/code-static/packages/<package>.json へ置く。形式:
// {
//   "commands": [
//     { "name": "uplatex", "kind": "emscripten",
//       "entry": "/usr/lib/uplatex-wasm/euptex.js",
//       "argv0": "/usr/bin/uplatex",
//       "env": { "TEXMFROOT": "/usr/share/texlive" } },
//     { "name": "hello", "kind": "wasi",
//       "entry": "/usr/bin/hello.wasm" }
//   ],
//   "readonly": ["/usr/share/texlive"]
// }
//
// 権限モデルは無い（ユーザー決定）: マニフェストに権限宣言は
// 持たず、net / spawn 等の既存チャネルは通常プロセスと同じく
// 使える。readonly は権限ではなく性能用キャッシュ指定
// （配下の stat / readdir / 読みブロックを強くキャッシュする）
// で、書き込みを禁止するものではない。
//
// kind は emscripten（グルー JS + wasm、新 runtime emscripten）と
// wasi（単体 wasm、既存 wasi runtime）の 2 種。entry / argv0 /
// readonly はゲストパス（/usr/... 等、rootfs overlay 経由で見える
// 表記）。wasi で entry 省略時は /usr/bin/<name>（拡張子なしの
// 単体 wasm を置く形）、argv0 省略時は /usr/bin/<name> を既定と
// する。entry 明示で /usr/bin/<name>.wasm 等の配置も可（実例
// wcount-wasm はこの形）。emscripten の wasm 実体は既定で
// entry の拡張子を .wasm に替えた同名ファイル（任意フィールド
// "wasm" で明示指定も可）。readonly は emscripten runtime の
// 読みキャッシュ指定で、wasi 実行では使わない。
//
// マニフェスト一覧の取得元（FS 直読み / deb レジストリ経由等）は
// ここでは決めない。ホスト側（src/shell/tools.ts）が注入セッター
// setWasmCommandManifestLister で差し替え可能にし、既定は
// rootfs 実体パス配下の JSON 直読みとする。ここは解析・正規化・
// 名前解決だけを持つ純粋モジュール（Node テスト可能）。

export const WASM_COMMAND_MANIFEST_DIR =
  '/usr/share/code-static/packages'

const ROOTFS_TOPS = new Set([
  'usr', 'etc', 'lib', 'lib64', 'bin', 'sbin', 'var', 'opt', 'root', 'srv'
])

/** ゲストパスを正規化する。絶対パスでなければ null。 */
export function normalizeGuestPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return null
  if (path.includes('\0')) return null
  const parts = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (parts.length === 0) return null
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return `/${parts.join('/')}`
}

/**
 * ゲストパス -> ホスト FS（ZenFS）上の実体パス。
 * rootfs overlay 配下（/usr 等）は rootfsDir 配下の実体を指し、
 * それ以外（/home 等）はゲストパスそのものが実体。
 */
export function guestPathToRealPath(guestPath, rootfsDir) {
  const path = normalizeGuestPath(guestPath)
  if (path == null) return null
  const top = path.split('/')[1]
  if (ROOTFS_TOPS.has(top)) return rootfsDir + path
  return path
}

function isRecord(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeEnv(value) {
  const env = {}
  if (!isRecord(value)) return env
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string' && key !== '' && !key.includes('=') &&
        !key.includes('\0') && !v.includes('\0')) {
      env[key] = v
    }
  }
  return env
}

function normalizeReadonly(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    const path = normalizeGuestPath(entry)
    if (path != null && path !== '/' && !out.includes(path)) out.push(path)
  }
  return out
}

function normalizeCommand(raw, manifest) {
  if (!isRecord(raw)) return null
  const name = raw.name
  if (typeof name !== 'string' || name === '' || name.includes('/') ||
      name === '.' || name === '..' ||
      /[\s\x00-\x1f\x7f]/.test(name)) {
    return null
  }
  const kind = raw.kind
  if (kind !== 'emscripten' && kind !== 'wasi') return null
  let entry = normalizeGuestPath(raw.entry)
  if (entry === '/') entry = null
  if (entry == null) {
    // wasi は /usr/bin/<name> の wasm 実体を既定とする。
    // emscripten はグルー JS の場所が宣言必須。
    if (kind !== 'wasi') return null
    entry = `/usr/bin/${name}`
  }
  const argv0 = normalizeGuestPath(raw.argv0) ?? `/usr/bin/${name}`
  let wasm = normalizeGuestPath(raw.wasm)
  if (wasm === '/') wasm = null
  if (wasm == null && kind === 'emscripten') {
    wasm = /\.(?:mjs|cjs|js)$/.test(entry)
      ? entry.replace(/\.(?:mjs|cjs|js)$/, '.wasm')
      : `${entry}.wasm`
  }
  return {
    name,
    kind,
    entry,
    argv0,
    wasm: kind === 'emscripten' ? wasm : null,
    env: normalizeEnv(raw.env),
    package: manifest.package,
    readonly: manifest.readonly
  }
}

/**
 * マニフェスト 1 件を解析・正規化する。
 * data は JSON 文字列か解析済みオブジェクト。packageName は
 * ファイル名由来のパッケージ名（マニフェスト内の "package" が
 * あればそちらを優先）。不正なコマンドエントリは落とし、
 * トップレベルが不正なら null を返す。
 */
export function parseWasmCommandManifest(data, packageName = '') {
  let parsed = data
  if (typeof data === 'string') {
    try {
      parsed = JSON.parse(data)
    } catch {
      return null
    }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.commands)) return null
  const manifest = {
    package: typeof parsed.package === 'string' && parsed.package !== ''
      ? parsed.package
      : String(packageName ?? ''),
    readonly: normalizeReadonly(parsed.readonly),
    commands: []
  }
  for (const raw of parsed.commands) {
    const command = normalizeCommand(raw, manifest)
    if (command != null) manifest.commands.push(command)
  }
  return manifest
}

/**
 * マニフェスト群からコマンド名を解決する。
 * 組込み名（builtinNames）は上書きさせないため常に null。
 * 同名が複数パッケージにある場合はパッケージ名順で先勝ち
 * （決定的にするため。dpkg 側の競合検出は別途）。
 */
export function resolveWasmCommand(manifests, name, builtinNames) {
  if (typeof name !== 'string' || name === '' || name.includes('/')) {
    return null
  }
  if (builtinNames != null && builtinNames.has(name)) return null
  const sorted = [...(manifests ?? [])].sort((a, b) =>
    String(a.package).localeCompare(String(b.package)))
  for (const manifest of sorted) {
    for (const command of manifest.commands ?? []) {
      if (command.name === name) return command
    }
  }
  return null
}

/** マニフェスト由来のコマンド名一覧（組込み名は除く）。 */
export function listWasmCommandNames(manifests, builtinNames) {
  const names = new Set()
  for (const manifest of manifests ?? []) {
    for (const command of manifest.commands ?? []) {
      if (builtinNames != null && builtinNames.has(command.name)) continue
      names.add(command.name)
    }
  }
  return [...names]
}

// --- .deb Architecture と信頼確認の判定 ---
//
// deb.ts（インストール側）と単体テストで共有する純粋判定。
// Architecture の意味:
//   amd64   … Debian 公式 ELF パッケージ
//   all     … Debian 公式 arch 非依存データ（wasm 用途には使わない）
//   wasm-em … emscripten グルー JS ＋ wasm（kind: emscripten）
//   wasm32  … 純 WASI 単体 wasm（kind: wasi）
// wasm-em / wasm32 はマニフェストの有無によらず信頼確認の対象。
// amd64 / all でもマニフェスト同梱・既存 entry 差し替え等は
// deb.ts 側の判定で確認対象になる（ここでは文言の出し分けだけ）。

export const SUPPORTED_DEB_ARCHITECTURES = [
  'amd64', 'all', 'wasm-em', 'wasm32'
]

/** インストールを許可する .deb Architecture か。 */
export function isSupportedDebArchitecture(architecture) {
  return SUPPORTED_DEB_ARCHITECTURES.includes(architecture)
}

/** wasm コマンド入りを宣言する Architecture か（信頼確認必須）。 */
export function isWasmDebArchitecture(architecture) {
  return architecture === 'wasm-em' || architecture === 'wasm32'
}

/**
 * 信頼確認メッセージに付ける注意文の種別一覧。
 * Architecture と宣言コマンドの kind の両方から決める
 * （wasm32 だが宣言なし → wasi、amd64 だが wasi 宣言あり →
 * wasi、混在 → 両方）。どちらからも決まらなければ ['generic']
 * （マニフェストが壊れている・宣言が空の場合等。確認自体は
 * deb.ts が出す前提で、ここは文言選択だけを担う）。
 * 戻り値は 'emscripten' | 'wasi' | 'generic' の配列
 * （emscripten → wasi の順、重複なし）。
 */
export function wasmTrustNoteKinds(architecture, commands) {
  const kinds = new Set()
  if (architecture === 'wasm-em') kinds.add('emscripten')
  if (architecture === 'wasm32') kinds.add('wasi')
  for (const command of commands ?? []) {
    if (command?.kind === 'emscripten' || command?.kind === 'wasi') {
      kinds.add(command.kind)
    }
  }
  const ordered = ['emscripten', 'wasi'].filter((kind) => kinds.has(kind))
  return ordered.length > 0 ? ordered : ['generic']
}
