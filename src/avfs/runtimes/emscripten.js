// emscripten グルー形式ユーザー wasm コマンドの実行系。
//
// マニフェスト付きパッケージ（Architecture: wasm-em）の
// kind:"emscripten" コマンドを ProcessManager の新 runtime
// "emscripten" で実行する。グルー JS は共有 FS から読んで Blob URL
// で import し（workers/emscripten.worker.js）、MODULARIZE
// ファクトリへ Module 設定を渡す:
//   thisProgram = argv0、ENV = シェル env + マニフェスト env
//   （マージはホスト側）、print/printErr -> stdout/stderr、
//   noInitialRun + callMain(args)、ExitStatus -> 終了コード。
// Ctrl+C は既存どおり Worker kill -> 130（シグナル配送は無い）。
//
// FS は SAB 同期 RPC（SyncFsClient）+ emscripten カスタム FS
// バックエンド（runtimes/python.js の createEmscriptenFsType を
// 共用）。共有 FS のトップレベル（/home /tmp /usr /etc 等）を
// MEMFS ルート配下へマウントし、/dev・/proc は emscripten 既定を
// 使う。読み性能のため fsSync へキャッシュ層を挟む:
//   - 読みブロックキャッシュ: 192KB（CHUNK_BYTES）単位で先読みし、
//     libc の小さい read を RPC 回数から切り離す
//   - lookup 否定キャッシュ: kpathsea 等の存在しないパス探りを
//     プロセス内で吸収（短い TTL + 自プロセスの変更で無効化）
//   - readonly 指定配下は stat / readdir / 読みブロックを
//     ハンドルを跨いで強くキャッシュ（更新は再起動で反映）。
//     readonly は性能用キャッシュ指定であり権限ではない
//     （書き込み禁止ではなく、自プロセスの書き込みでは
//     キャッシュを無効化する）
//
// argv0 実体の合成: マニフェストの argv0（例 /usr/bin/uplatex）は
// entry（/usr/bin/uplatex.js）と別名で、実ファイルが無いことがある。
// kpathsea 等が argv0 を lstat して自己位置を解決するため、実 FS に
// 無い場合だけ空の実行可能ファイルとして合成する（実物があれば
// 常に実物優先。壊れた symlink も実物として扱う）。合成ファイルへの
// 書き込みはプロセス内の仮想ファイルへ copy-on-write し、実 FS は
// 汚さない。削除・rename した合成ファイルは復活しない。祖先
// ディレクトリが欠けている場合はそこも合成するが、合成祖先は
// 不変（rename / rmdir / 兄弟ファイル作成は EROFS 等で失敗し、
// 状態は壊れない）。合成対象は argv0 の正確なパスだけで、
// symlink 経由の別名やルート直下・/dev・/proc 配下（マウント対象外）
// は対象外。
//
// 前提: グルーは MODULARIZE + EXPORTED_RUNTIME_METHODS に
// FS,callMain,ENV を含む形でビルドされていること（FS が無いと
// 共有 FS をマウントできない。ENV が無いと環境変数を渡せない:
// 新しめの emscripten は Module.ENV / Module.wasmBinary を
// 読まないため、ENV は preRun で Module.ENV オブジェクトへ
// 直接書き込み、wasm 実体は instantiateWasm で渡す）。
// errno は WASI 番号（ENOENT=44 等。変換は python.js 側の
// ERRNO_CODES が正）。
import { createEmscriptenFsType } from './python.js'

export const EMSCRIPTEN_READ_BLOCK_BYTES = 192 * 1024

const SKIP_MOUNT_TOPS = new Set(['dev', 'proc', 'sys'])
const FALLBACK_MOUNT_TOPS = [
  'home', 'tmp', 'mnt', 'usr', 'etc', 'lib', 'lib64', 'bin', 'sbin',
  'var', 'opt', 'root', 'srv'
]

function normalizePath(path) {
  const parts = []
  for (const part of String(path).split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

function parentPath(path) {
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

/**
 * fsSync へ読みキャッシュ層を挟んだラッパを作る。
 * options: { readonly?: string[], blockBytes?, maxBlocks?,
 *            negativeCacheTtlMs?, now?, argv0?, cwd? }
 * argv0 はパス形式（'/' を含む）のときだけ、実 FS に無い場合に
 * 空ファイルとして合成する。相対 argv0 は cwd（省略時 fsSync.cwd）
 * 基準で解決する。
 * 戻り値は fsSync と同形 + _cacheStats（検証用カウンタ）。
 */
export function createCachingFsSync(fsSync, options = {}) {
  const readonlyPrefixes = (options.readonly ?? [])
    .map(normalizePath)
    .filter((p) => p !== '/')
  const blockBytes = options.blockBytes ?? EMSCRIPTEN_READ_BLOCK_BYTES
  const maxBlocks = options.maxBlocks ?? 96
  const negativeTtlMs = options.negativeCacheTtlMs ?? 2000
  const now = options.now ?? Date.now
  const stats = {
    preadRpc: 0, blockHits: 0, negativeHits: 0,
    statCacheHits: 0, readdirCacheHits: 0
  }
  const isReadonly = (path) =>
    readonlyPrefixes.some((p) => path === p || path.startsWith(`${p}/`))
  // stat（追跡）と lstat（非追跡）は結果が違うため分けて持つ。
  // 壊れた symlink では stat=ENOENT / lstat=成功になるので
  // 否定キャッシュも op 別にする。
  const negativeCache = new Map() // `${op}:${path}` -> expiresAt
  const statCache = new Map() // readonly `${op}:${path}` -> stat
  const readdirCache = new Map() // readonly path -> entries
  const blocks = new Map() // key -> Uint8Array (LRU)
  const handles = new Map() // handle -> {path, readonly}

  // 相対パスは fsSync.cwd 基準で絶対化する（fsSync 本体と同じ意味論。
  // python.js 経由では絶対パスしか来ないが、直接利用でも壊さない）。
  const abs = (path) => {
    const text = String(path)
    return normalizePath(
      text.startsWith('/') ? text : `${fsSync.cwd ?? '/'}/${text}`)
  }

  // --- argv0 合成ファイル ---
  // syntheticPath: 合成対象（null なら無効）。virtualFiles は
  // 書き込み・rename・link で実体化した仮想ファイル（path -> entry。
  // link では同じ entry を共有する）。tombstones は削除・rename で
  // 消えた仮想／合成パスで、背後の実物や合成が復活しないよう塞ぐ
  // （自プロセスの新規作成で解除される）。
  const syntheticPath = (() => {
    const argv0 = options.argv0
    if (typeof argv0 !== 'string' || !argv0.includes('/') ||
        argv0.includes('\0')) {
      return null
    }
    const base = options.cwd ?? fsSync.cwd ?? '/'
    const resolved = normalizePath(
      argv0.startsWith('/') ? argv0 : `${base}/${argv0}`)
    return resolved === '/' ? null : resolved
  })()
  const syntheticAncestors = []
  if (syntheticPath != null) {
    for (let p = parentPath(syntheticPath); p !== '/'; p = parentPath(p)) {
      syntheticAncestors.unshift(p)
    }
  }
  const ancestorSet = new Set(syntheticAncestors)
  // 実 ino（連番）と衝突しにくい大きな値。wasm 側 i32 に収める。
  const SYNTHETIC_INO_BASE = 0x70000000
  let syntheticEntry = null
  const virtualFiles = new Map()
  const tombstones = new Set()
  const ancestorMeta = new Map() // path -> {mode, mtimeMs, ctimeMs}
  let nextVirtualHandle = -1
  let nextVirtualIno = SYNTHETIC_INO_BASE + 0x1000

  function fsError(code, path) {
    const error = new Error(`${code}: ${path}`)
    error.code = code
    return error
  }

  function newVirtualEntry(ino) {
    const timestamp = now()
    return {
      ino,
      data: new Uint8Array(0),
      mode: 0o100755,
      mtimeMs: timestamp,
      ctimeMs: timestamp,
      nlink: 1,
      version: 1
    }
  }

  function getSyntheticEntry() {
    if (syntheticEntry == null) {
      syntheticEntry = newVirtualEntry(SYNTHETIC_INO_BASE)
    }
    return syntheticEntry
  }

  function entryStat(entry) {
    return {
      ino: entry.ino,
      kind: 'file',
      size: entry.data.length,
      mode: entry.mode,
      mtimeMs: entry.mtimeMs,
      ctimeMs: entry.ctimeMs,
      nlink: entry.nlink,
      version: entry.version
    }
  }

  function ancestorStat(path) {
    let meta = ancestorMeta.get(path)
    if (meta == null) {
      meta = {}
      ancestorMeta.set(path, meta)
    }
    meta.mode ??= 0o40755
    meta.mtimeMs ??= now()
    meta.ctimeMs ??= meta.mtimeMs
    return {
      ino: SYNTHETIC_INO_BASE + 1 + syntheticAncestors.indexOf(path),
      kind: 'directory',
      size: 0,
      mode: meta.mode,
      mtimeMs: meta.mtimeMs,
      ctimeMs: meta.ctimeMs,
      nlink: 2,
      version: 1
    }
  }

  // 実物の lstat。ENOENT だけ null にし、ENOTDIR 等はそのまま投げる
  // （祖先が通常ファイルなら合成せず実エラーを優先する）。
  function realLstat(path) {
    try {
      return fsSync.lstat(path)
    } catch (e) {
      if (e?.code === 'ENOENT') return null
      throw e
    }
  }

  // 合成ファイルが今見えているか（実物が現れたら実物優先で false）。
  function syntheticActive() {
    return syntheticPath != null && !tombstones.has(syntheticPath) &&
      !virtualFiles.has(syntheticPath) &&
      realLstat(syntheticPath) == null
  }

  function ancestorActive(path) {
    return ancestorSet.has(path) && !tombstones.has(path) &&
      realLstat(path) == null
  }

  // path が仮想／合成ファイルの配下なら、その親ファイルの状態を返す。
  // 'virtual' | 'synthetic' | 'tombstone' | null
  function fileAncestorState(path) {
    for (const key of virtualFiles.keys()) {
      if (path.startsWith(`${key}/`)) return 'virtual'
    }
    if (syntheticPath != null && path.startsWith(`${syntheticPath}/`)) {
      if (tombstones.has(syntheticPath)) return 'tombstone'
      if (!virtualFiles.has(syntheticPath) &&
          realLstat(syntheticPath) == null) {
        return 'synthetic'
      }
    }
    for (const key of tombstones) {
      if (path.startsWith(`${key}/`)) return 'tombstone'
    }
    return null
  }

  // 仮想／合成ファイル配下へのアクセスは ENOTDIR、削除済み配下は
  // ENOENT で塞ぐ（背後の実物へ漏らさない）。該当しなければ null。
  function descendantError(path) {
    const state = fileAncestorState(path)
    if (state === 'virtual' || state === 'synthetic') {
      return fsError('ENOTDIR', path)
    }
    if (state === 'tombstone') return fsError('ENOENT', path)
    return null
  }

  function touchEntry(entry) {
    entry.mtimeMs = now()
    entry.ctimeMs = entry.mtimeMs
    entry.version++
  }

  // entry が今見えている全パスを仮想ファイルとして固定する
  // （copy-on-write。削除済みで見えていない場合は何もしない）。
  function activateVirtual(entry) {
    let activated = false
    for (const value of virtualFiles.values()) {
      if (value === entry) activated = true
    }
    if (entry === syntheticEntry && syntheticPath != null &&
        !tombstones.has(syntheticPath) &&
        !virtualFiles.has(syntheticPath)) {
      virtualFiles.set(syntheticPath, entry)
      activated = true
    }
    return activated
  }

  // 親ディレクトリの状態。'real' | 'synthetic' | 'missing'。
  // 親がファイルなら ENOTDIR、削除済みなら ENOENT を投げる。
  function parentState(path) {
    const parent = parentPath(path)
    if (parent === '/') return 'real'
    const err = descendantError(path)
    if (err != null) throw err
    if (virtualFiles.has(parent) ||
        (parent === syntheticPath && syntheticActive())) {
      throw fsError('ENOTDIR', path)
    }
    if (tombstones.has(parent)) throw fsError('ENOENT', path)
    if (ancestorActive(parent)) return 'synthetic'
    const stat = realLstat(parent)
    if (stat == null) return 'missing'
    if (stat.kind === 'symlink') {
      // symlink 先がディレクトリなら実親として使える
      let target = null
      try {
        target = fsSync.stat(parent)
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e
      }
      if (target == null) return 'missing'
      if (target.kind !== 'directory') throw fsError('ENOTDIR', path)
      return 'real'
    }
    if (stat.kind !== 'directory') throw fsError('ENOTDIR', path)
    return 'real'
  }

  // 仮想ファイルを置く先の親が使えるか確認する。
  function requireVirtualParent(path) {
    if (parentState(path) === 'missing') {
      throw fsError('ENOENT', path)
    }
  }

  function hasVirtualDescendant(path) {
    const prefix = path === '/' ? '/' : `${path}/`
    for (const key of virtualFiles.keys()) {
      if (key.startsWith(prefix)) return true
    }
    return syntheticPath != null && syntheticPath.startsWith(prefix) &&
      !tombstones.has(syntheticPath) &&
      (virtualFiles.has(syntheticPath) ||
        realLstat(syntheticPath) == null)
  }

  function setCapped(map, key, value, cap) {
    map.delete(key)
    map.set(key, value)
    while (map.size > cap) map.delete(map.keys().next().value)
  }

  function invalidatePath(path) {
    const p = abs(path)
    for (const op of ['stat', 'lstat']) {
      negativeCache.delete(`${op}:${p}`)
      statCache.delete(`${op}:${p}`)
    }
    readdirCache.delete(p)
    readdirCache.delete(parentPath(p))
    for (const key of [...blocks.keys()]) {
      if (key.startsWith(`ro:${p}:`)) blocks.delete(key)
    }
    for (const [handle, info] of handles) {
      if (info.path === p) {
        for (const key of [...blocks.keys()]) {
          if (key.startsWith(`h:${handle}:`)) blocks.delete(key)
        }
      }
    }
  }

  // ディレクトリ rename 等で配下のキャッシュが旧パスに残らないよう
  // 部分木ごと落とす。
  function invalidateSubtree(path) {
    const p = abs(path)
    const prefix = `${p}/`
    for (const map of [negativeCache, statCache]) {
      for (const key of [...map.keys()]) {
        const keyPath = key.slice(key.indexOf(':') + 1)
        if (keyPath === p || keyPath.startsWith(prefix)) map.delete(key)
      }
    }
    for (const key of [...readdirCache.keys()]) {
      if (key === p || key.startsWith(prefix)) readdirCache.delete(key)
    }
    for (const key of [...blocks.keys()]) {
      if (key.startsWith(`ro:${p}:`) || key.startsWith(`ro:${prefix}`)) {
        blocks.delete(key)
      }
    }
    for (const [handle, info] of handles) {
      if (info.path === p || info.path.startsWith(prefix)) {
        for (const key of [...blocks.keys()]) {
          if (key.startsWith(`h:${handle}:`)) blocks.delete(key)
        }
      }
    }
    readdirCache.delete(parentPath(p))
  }

  function statLike(op, path) {
    const p = abs(path)
    // 仮想／合成／削除済みパスはキャッシュを介さず毎回解決する。
    // 否定キャッシュに合成対象を入れると復活・実物出現と矛盾し、
    // readonly stat キャッシュに入れると書き込み・削除が古くなる。
    if (virtualFiles.has(p)) return entryStat(virtualFiles.get(p))
    if (tombstones.has(p)) throw fsError('ENOENT', p)
    if (p === syntheticPath || ancestorSet.has(p)) {
      // 実物の有無は lstat で判定する（壊れた symlink は実物優先で、
      // stat の ENOENT を合成で上書きしない）。
      const real = realLstat(p)
      if (real != null) return op === 'lstat' ? real : fsSync.stat(p)
      return p === syntheticPath
        ? entryStat(getSyntheticEntry())
        : ancestorStat(p)
    }
    const descendantErr = descendantError(p)
    if (descendantErr != null) throw descendantErr
    const key = `${op}:${p}`
    if (isReadonly(p) && statCache.has(key)) {
      stats.statCacheHits++
      return { ...statCache.get(key) }
    }
    const expires = negativeCache.get(key)
    if (expires != null && expires > now()) {
      stats.negativeHits++
      const error = new Error(`ENOENT: ${p}`)
      error.code = 'ENOENT'
      throw error
    }
    try {
      const stat = fsSync[op](p)
      negativeCache.delete(key)
      if (isReadonly(p)) setCapped(statCache, key, { ...stat }, 8192)
      return stat
    } catch (e) {
      if (e?.code === 'ENOENT' && negativeTtlMs > 0) {
        setCapped(negativeCache, key, now() + negativeTtlMs, 8192)
      }
      throw e
    }
  }

  function getBlock(handle, info, blockIndex) {
    const key = info.readonly
      ? `ro:${info.path}:${blockIndex}`
      : `h:${handle}:${blockIndex}`
    const cached = blocks.get(key)
    if (cached != null) {
      stats.blockHits++
      blocks.delete(key)
      blocks.set(key, cached) // LRU 更新
      return cached
    }
    stats.preadRpc++
    const data = fsSync.pread(handle, blockIndex * blockBytes, blockBytes)
    const block = data instanceof Uint8Array ? data : new Uint8Array(data)
    // readonly 外の短いブロック（EOF 含む）はキャッシュしない。
    // 他プロセスの追記が同じハンドルから見えなくなるため。
    // 満杯ブロックの外部上書きは再起動まで見えない（読みキャッシュの
    // 前提。書き込み側は自プロセス変更で無効化する）。
    if (info.readonly || block.length >= blockBytes) {
      blocks.set(key, block)
      while (blocks.size > maxBlocks) {
        blocks.delete(blocks.keys().next().value)
      }
    }
    return block
  }

  function resizeEntry(entry, length) {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw fsError('EINVAL', syntheticPath ?? '')
    }
    if (length === entry.data.length) return
    const next = new Uint8Array(length)
    next.set(entry.data.subarray(0, length))
    entry.data = next
    touchEntry(entry)
  }

  function toBytes(data) {
    if (data instanceof Uint8Array) return data
    if (typeof data === 'string') return new TextEncoder().encode(data)
    return new Uint8Array(data)
  }

  function isSyntheticParent(path) {
    const parent = parentPath(path)
    return ancestorSet.has(parent) && ancestorActive(parent)
  }

  function writeEntry(entry, offset, data) {
    const bytes = toBytes(data)
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw fsError('EINVAL', syntheticPath ?? '')
    }
    if (bytes.length === 0) return 0
    const end = offset + bytes.length
    if (end > entry.data.length) {
      const next = new Uint8Array(end)
      next.set(entry.data)
      entry.data = next
    }
    entry.data.set(bytes, offset)
    touchEntry(entry)
    return bytes.length
  }

  // 仮想ファイルのハンドルを開く。読みはブロックキャッシュを介さず
  // entry を直接読むため、別ハンドル・link 先からの書き込みとも
  // 常に整合する。
  function openVirtual(path, entry, flags) {
    if (flags?.create && flags?.exclusive) {
      throw fsError('EEXIST', path)
    }
    if (flags?.truncate) {
      resizeEntry(entry, 0)
      activateVirtual(entry)
      invalidatePath(path)
    }
    const handle = nextVirtualHandle--
    handles.set(handle, {
      path,
      readonly: false,
      virtual: entry,
      offset: flags?.append ? entry.data.length : 0,
      append: flags?.append === true
    })
    return handle
  }

  // readdir 結果へ仮想／合成の子を混ぜ、削除済みの子を除く。
  // readonly キャッシュには実エントリだけを入れ、混ぜ合わせは
  // 毎回行う（書き込み・削除・実物出現で古くならない）。
  function mergeDirEntries(dir, realEntries, copyIfUnchanged = false) {
    const relevant =
      (syntheticPath != null &&
        (parentPath(syntheticPath) === dir ||
          syntheticAncestors.some((a) => parentPath(a) === dir))) ||
      [...virtualFiles.keys(), ...tombstones]
        .some((p) => parentPath(p) === dir)
    if (!relevant) {
      return copyIfUnchanged
        ? realEntries.map((e) => ({ ...e }))
        : realEntries
    }
    const byName = new Map()
    for (const entry of realEntries) byName.set(entry.name, { ...entry })
    const childName = (path) => {
      if (parentPath(path) !== dir) return null
      return path.slice(dir === '/' ? 1 : dir.length + 1)
    }
    for (const path of tombstones) {
      const name = childName(path)
      if (name != null && !virtualFiles.has(path)) byName.delete(name)
    }
    for (const [path, entry] of virtualFiles) {
      const name = childName(path)
      if (name != null) {
        byName.set(name, { name, kind: 'file', ino: entry.ino })
      }
    }
    if (syntheticPath != null) {
      const leafName = childName(syntheticPath)
      if (leafName != null && !byName.has(leafName) &&
          !tombstones.has(syntheticPath) &&
          !virtualFiles.has(syntheticPath)) {
        // 実エントリに無い＝実物が無いので合成が見える
        byName.set(leafName, {
          name: leafName, kind: 'file', ino: getSyntheticEntry().ino
        })
      }
      for (const ancestor of syntheticAncestors) {
        const name = childName(ancestor)
        if (name != null && !byName.has(name) &&
            !tombstones.has(ancestor)) {
          byName.set(name, {
            name, kind: 'directory', ino: ancestorStat(ancestor).ino
          })
        }
      }
    }
    return [...byName.values()]
  }

  const wrapper = {
    _cacheStats: stats,
    get cwd() { return fsSync.cwd },
    set cwd(value) { fsSync.cwd = value },

    stat: (path) => statLike('stat', path),
    lstat: (path) => statLike('lstat', path),
    exists(path) {
      try {
        statLike('stat', path)
        return true
      } catch (e) {
        if (e?.code === 'ENOENT') return false
        throw e
      }
    },
    readdir(path) {
      const p = abs(path)
      if (virtualFiles.has(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('ENOTDIR', p)
      }
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      if (ancestorActive(p)) {
        return mergeDirEntries(p, [])
      }
      let entries
      let fromCache = false
      if (isReadonly(p) && readdirCache.has(p)) {
        stats.readdirCacheHits++
        entries = readdirCache.get(p)
        fromCache = true
      } else {
        entries = fsSync.readdir(p)
        if (isReadonly(p)) {
          setCapped(readdirCache, p, entries.map((e) => ({ ...e })), 2048)
        }
      }
      return mergeDirEntries(p, entries, fromCache)
    },
    readlink(path) {
      const p = abs(path)
      if (virtualFiles.has(p) || ancestorActive(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('EINVAL', p)
      }
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      return fsSync.readlink(p)
    },
    statMany(paths) {
      return paths.map((path) => {
        try {
          return statLike('stat', path)
        } catch (e) {
          return { error: e?.code ?? 'EIO' }
        }
      })
    },

    open(path, flags) {
      const p = abs(path)
      if (virtualFiles.has(p)) {
        return openVirtual(p, virtualFiles.get(p), flags)
      }
      if (ancestorActive(p)) throw fsError('EISDIR', p)
      if (p === syntheticPath && syntheticActive()) {
        return openVirtual(p, getSyntheticEntry(), flags)
      }
      if (tombstones.has(p)) {
        if (!flags?.create) throw fsError('ENOENT', p)
        if (isSyntheticParent(p) || realLstat(p) != null) {
          // 合成祖先配下では実作成できない。背後に隠れた実物が
          // ある場合も、それを露出・上書きせず仮想で作り直す
          const entry = newVirtualEntry(nextVirtualIno++)
          if (p === syntheticPath) syntheticEntry = entry
          virtualFiles.set(p, entry)
          tombstones.delete(p)
          invalidatePath(p)
          return openVirtual(p, entry, { ...flags, exclusive: false })
        }
        // 実作成で tombstone を解除する（下の実 open へ進む）
      } else {
        const descendantErr = descendantError(p)
        if (descendantErr != null) throw descendantErr
        if (flags?.create && isSyntheticParent(p) &&
            realLstat(p) == null) {
          throw fsError('EROFS', p)
        }
      }
      const handle = fsSync.open(p, flags)
      tombstones.delete(p)
      if (flags?.create || flags?.truncate) {
        invalidatePath(p)
      } else {
        negativeCache.delete(`stat:${p}`)
        negativeCache.delete(`lstat:${p}`)
      }
      handles.set(handle, { path: p, readonly: isReadonly(p) })
      return handle
    },
    close(handle) {
      const info = handles.get(handle)
      handles.delete(handle)
      for (const key of [...blocks.keys()]) {
        if (key.startsWith(`h:${handle}:`)) blocks.delete(key)
      }
      if (info?.virtual != null) return undefined
      return fsSync.close(handle)
    },
    pread(handle, offset, length) {
      if (length <= 0) return new Uint8Array(0)
      const info = handles.get(handle)
      if (info?.virtual != null) {
        if (!Number.isSafeInteger(offset) || offset < 0) {
          throw fsError('EINVAL', info.path)
        }
        return info.virtual.data.slice(offset, offset + length)
      }
      // ハンドル不明・巨大読みは素通し（ブロック化の利益が無い）
      if (info == null || length > blockBytes * 2) {
        stats.preadRpc++
        return fsSync.pread(handle, offset, length)
      }
      const out = new Uint8Array(length)
      let done = 0
      while (done < length) {
        const pos = offset + done
        const blockIndex = Math.floor(pos / blockBytes)
        const block = getBlock(handle, info, blockIndex)
        const within = pos - blockIndex * blockBytes
        if (within >= block.length) break // EOF
        const n = Math.min(block.length - within, length - done)
        out.set(block.subarray(within, within + n), done)
        done += n
        if (block.length < blockBytes && within + n >= block.length) break
      }
      return out.subarray(0, done)
    },
    read(handle, length) {
      const info = handles.get(handle)
      if (info?.virtual != null) {
        const data = info.virtual.data.slice(
          info.offset, info.offset + Math.max(0, length))
        info.offset += data.length
        return data
      }
      // 位置が追えないためキャッシュしない
      return fsSync.read(handle, length)
    },
    pwrite(handle, offset, data) {
      const info = handles.get(handle)
      if (info?.virtual != null) {
        const result = writeEntry(info.virtual, offset, data)
        if (result > 0) {
          activateVirtual(info.virtual)
          invalidatePath(info.path)
        }
        return result
      }
      const result = fsSync.pwrite(handle, offset, data)
      if (info != null) invalidatePath(info.path)
      return result
    },
    write(handle, data) {
      const info = handles.get(handle)
      if (info?.virtual != null) {
        const offset = info.append
          ? info.virtual.data.length
          : info.offset
        const result = writeEntry(info.virtual, offset, data)
        info.offset = offset + result
        if (result > 0) {
          activateVirtual(info.virtual)
          invalidatePath(info.path)
        }
        return result
      }
      const result = fsSync.write(handle, data)
      if (info != null) invalidatePath(info.path)
      return result
    },
    fstat(handle) {
      const info = handles.get(handle)
      if (info?.virtual != null) return entryStat(info.virtual)
      const key = info != null ? `stat:${info.path}` : null
      if (info?.readonly && statCache.has(key)) {
        stats.statCacheHits++
        return { ...statCache.get(key) }
      }
      const stat = fsSync.fstat(handle)
      if (info?.readonly) setCapped(statCache, key, { ...stat }, 8192)
      return stat
    },
    seek(handle, offset, whence) {
      const info = handles.get(handle)
      if (info?.virtual != null) {
        let position = offset
        if (whence === 1) position += info.offset
        else if (whence === 2) position += info.virtual.data.length
        else if (whence !== 0 && whence != null) {
          throw fsError('EINVAL', info.path)
        }
        if (!Number.isSafeInteger(position) || position < 0) {
          throw fsError('EINVAL', info.path)
        }
        info.offset = position
        return position
      }
      return fsSync.seek(handle, offset, whence)
    },
    fsync(handle) {
      const info = handles.get(handle)
      if (info?.virtual != null) return undefined
      return fsSync.fsync(handle)
    },
    lock(handle, kind, wait) {
      const info = handles.get(handle)
      if (info?.virtual != null) return undefined
      return fsSync.lock?.(handle, kind, wait)
    },
    unlock(handle) {
      const info = handles.get(handle)
      if (info?.virtual != null) return undefined
      return fsSync.unlock?.(handle)
    },
    truncateHandle(handle, length) {
      const info = handles.get(handle)
      if (info?.virtual != null) {
        resizeEntry(info.virtual, length)
        activateVirtual(info.virtual)
        invalidatePath(info.path)
        return undefined
      }
      const result = fsSync.truncateHandle(handle, length)
      if (info != null) invalidatePath(info.path)
      return result
    },
    truncate(path, length) {
      const p = abs(path)
      if (virtualFiles.has(p)) {
        resizeEntry(virtualFiles.get(p), length)
        invalidatePath(p)
        return undefined
      }
      if (p === syntheticPath && syntheticActive()) {
        const entry = getSyntheticEntry()
        resizeEntry(entry, length)
        activateVirtual(entry)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(p)) throw fsError('EISDIR', p)
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      const result = fsSync.truncate(p, length)
      invalidatePath(p)
      return result
    },
    mkdir(path, mode) {
      const p = abs(path)
      if (virtualFiles.has(p) || ancestorActive(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('EEXIST', p)
      }
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      if (isSyntheticParent(p) ||
          (tombstones.has(p) && realLstat(p) != null)) {
        throw fsError('EROFS', p)
      }
      const result = fsSync.mkdir(p, mode)
      tombstones.delete(p)
      invalidatePath(p)
      return result
    },
    unlink(path) {
      const p = abs(path)
      if (virtualFiles.has(p)) {
        virtualFiles.get(p).nlink--
        virtualFiles.delete(p)
        tombstones.add(p)
        invalidatePath(p)
        return undefined
      }
      if (p === syntheticPath && syntheticActive()) {
        getSyntheticEntry().nlink--
        tombstones.add(p)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(p)) throw fsError('EISDIR', p)
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      const result = fsSync.unlink(p)
      // 実 argv0 を消しても合成で復活させない
      if (p === syntheticPath) tombstones.add(p)
      invalidatePath(p)
      return result
    },
    rmdir(path) {
      const p = abs(path)
      if (virtualFiles.has(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('ENOTDIR', p)
      }
      if (ancestorActive(p)) {
        throw fsError(
          hasVirtualDescendant(p) ? 'ENOTEMPTY' : 'EROFS', p)
      }
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      if (hasVirtualDescendant(p)) throw fsError('ENOTEMPTY', p)
      const result = fsSync.rmdir(p)
      if (p === syntheticPath) tombstones.add(p)
      invalidateSubtree(p)
      return result
    },
    rename(from, to) {
      const f = abs(from)
      const t = abs(to)
      if (f === t) {
        statLike('lstat', f)
        return undefined
      }
      const fromVirtual = virtualFiles.get(f)
      const fromSynthetic = fromVirtual == null &&
        f === syntheticPath && syntheticActive()
      if (fromVirtual != null || fromSynthetic) {
        const entry = fromVirtual ?? getSyntheticEntry()
        if (t.startsWith(`${f}/`)) throw fsError('EINVAL', t)
        const descendantErr = descendantError(t)
        if (descendantErr != null) throw descendantErr
        if (ancestorActive(t)) throw fsError('EISDIR', t)
        const destVirtual = virtualFiles.get(t)
        const destSynthetic = destVirtual == null &&
          t === syntheticPath && syntheticActive()
        if (destVirtual == null && !destSynthetic) {
          const realDest = realLstat(t)
          if (realDest?.kind === 'directory') {
            throw fsError('EISDIR', t)
          }
        }
        requireVirtualParent(t)
        if (destVirtual != null) destVirtual.nlink--
        else if (destSynthetic) getSyntheticEntry().nlink--
        virtualFiles.delete(f)
        tombstones.add(f)
        virtualFiles.set(t, entry)
        for (const info of handles.values()) {
          if (info.virtual === entry && info.path === f) info.path = t
        }
        invalidateSubtree(f)
        invalidateSubtree(t)
        return undefined
      }
      if (ancestorActive(f)) throw fsError('EROFS', f)
      if (tombstones.has(f)) throw fsError('ENOENT', f)
      const fromErr = descendantError(f)
      if (fromErr != null) throw fromErr
      const toErr = descendantError(t)
      if (toErr != null) throw toErr
      if (ancestorActive(t)) {
        const realFrom = realLstat(f)
        if (realFrom == null) throw fsError('ENOENT', f)
        throw fsError(
          realFrom.kind === 'directory' ? 'ENOTEMPTY' : 'EISDIR', t)
      }
      // 仮想／合成の子を含む実ディレクトリを動かすと名前空間が
      // 割れるため、状態を変えずに失敗させる
      if (hasVirtualDescendant(f)) throw fsError('EBUSY', f)
      const destVirtual = virtualFiles.get(t)
      const destSynthetic = destVirtual == null &&
        t === syntheticPath && syntheticActive()
      if (destVirtual != null || destSynthetic || tombstones.has(t)) {
        if (isSyntheticParent(t)) throw fsError('EXDEV', t)
        const realFrom = realLstat(f)
        if (realFrom == null) throw fsError('ENOENT', f)
        if (realFrom.kind === 'directory' &&
            (destVirtual != null || destSynthetic)) {
          throw fsError('ENOTDIR', t)
        }
        const result = fsSync.rename(f, t)
        if (destVirtual != null) {
          destVirtual.nlink--
          virtualFiles.delete(t)
        } else if (destSynthetic) {
          getSyntheticEntry().nlink--
        }
        tombstones.delete(t)
        if (f === syntheticPath) tombstones.add(f)
        invalidateSubtree(f)
        invalidateSubtree(t)
        return result
      }
      const result = fsSync.rename(f, t)
      if (f === syntheticPath) tombstones.add(f)
      invalidateSubtree(f)
      invalidateSubtree(t)
      return result
    },
    symlink(target, path) {
      const p = abs(path)
      if (virtualFiles.has(p) || ancestorActive(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('EEXIST', p)
      }
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      if (isSyntheticParent(p) ||
          (tombstones.has(p) && realLstat(p) != null)) {
        throw fsError('EROFS', p)
      }
      const result = fsSync.symlink(target, p)
      tombstones.delete(p)
      invalidatePath(p)
      return result
    },
    link(target, path) {
      const source = abs(target)
      const p = abs(path)
      if (virtualFiles.has(p) || ancestorActive(p) ||
          (p === syntheticPath && syntheticActive())) {
        throw fsError('EEXIST', p)
      }
      const destErr = descendantError(p)
      if (destErr != null) throw destErr
      const sourceVirtual = virtualFiles.get(source)
      const sourceSynthetic = sourceVirtual == null &&
        source === syntheticPath && syntheticActive()
      if (sourceVirtual != null || sourceSynthetic) {
        const entry = sourceVirtual ?? getSyntheticEntry()
        requireVirtualParent(p)
        entry.nlink++
        virtualFiles.set(p, entry)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(source)) throw fsError('EPERM', source)
      if (tombstones.has(source)) throw fsError('ENOENT', source)
      const sourceErr = descendantError(source)
      if (sourceErr != null) throw sourceErr
      if (isSyntheticParent(p) ||
          (tombstones.has(p) && realLstat(p) != null)) {
        throw fsError('EXDEV', p)
      }
      const result = fsSync.link(source, p)
      tombstones.delete(p)
      invalidatePath(p)
      return result
    },
    chmod(path, mode) {
      const p = abs(path)
      if (virtualFiles.has(p) ||
          (p === syntheticPath && syntheticActive())) {
        const entry = virtualFiles.get(p) ?? getSyntheticEntry()
        entry.mode = 0o100000 | (mode & 0o7777)
        entry.ctimeMs = now()
        entry.version++
        activateVirtual(entry)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(p)) {
        const meta = ancestorMeta.get(p) ?? {}
        meta.mode = 0o040000 | (mode & 0o7777)
        meta.ctimeMs = now()
        ancestorMeta.set(p, meta)
        invalidatePath(p)
        return undefined
      }
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      const result = fsSync.chmod(p, mode)
      invalidatePath(p)
      return result
    },
    utimes(path, atimeMs, mtimeMs) {
      const p = abs(path)
      if (virtualFiles.has(p) ||
          (p === syntheticPath && syntheticActive())) {
        const entry = virtualFiles.get(p) ?? getSyntheticEntry()
        entry.mtimeMs = mtimeMs
        entry.ctimeMs = now()
        entry.version++
        activateVirtual(entry)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(p)) {
        const meta = ancestorMeta.get(p) ?? {}
        meta.mtimeMs = mtimeMs
        meta.ctimeMs = now()
        ancestorMeta.set(p, meta)
        invalidatePath(p)
        return undefined
      }
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      const result = fsSync.utimes(p, atimeMs, mtimeMs)
      // 時刻だけの変更は内容キャッシュを落とさない
      statCache.delete(`stat:${p}`)
      statCache.delete(`lstat:${p}`)
      return result
    },
    readFile(path) {
      const p = abs(path)
      if (virtualFiles.has(p)) return virtualFiles.get(p).data.slice()
      if (p === syntheticPath && syntheticActive()) {
        return getSyntheticEntry().data.slice()
      }
      if (ancestorActive(p)) throw fsError('EISDIR', p)
      if (tombstones.has(p)) throw fsError('ENOENT', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      const data = fsSync.readFile(p)
      negativeCache.delete(`stat:${p}`)
      negativeCache.delete(`lstat:${p}`)
      return data
    },
    writeFile(path, data) {
      const p = abs(path)
      if (virtualFiles.has(p) ||
          (p === syntheticPath && syntheticActive())) {
        const entry = virtualFiles.get(p) ?? getSyntheticEntry()
        entry.data = toBytes(data).slice()
        touchEntry(entry)
        activateVirtual(entry)
        invalidatePath(p)
        return undefined
      }
      if (ancestorActive(p)) throw fsError('EISDIR', p)
      const descendantErr = descendantError(p)
      if (descendantErr != null) throw descendantErr
      if (isSyntheticParent(p) ||
          (tombstones.has(p) && realLstat(p) != null)) {
        if (!tombstones.has(p)) throw fsError('EROFS', p)
        // 背後に隠れた実物を上書きせず仮想で作り直す
        const entry = newVirtualEntry(nextVirtualIno++)
        entry.data = toBytes(data).slice()
        if (p === syntheticPath) syntheticEntry = entry
        virtualFiles.set(p, entry)
        tombstones.delete(p)
        invalidatePath(p)
        return undefined
      }
      const result = fsSync.writeFile(p, data)
      tombstones.delete(p)
      invalidatePath(p)
      return result
    }
  }
  // 上記に無いメソッドは素通しする
  return new Proxy(wrapper, {
    get(target, prop) {
      if (prop in target) return target[prop]
      const value = fsSync[prop]
      return typeof value === 'function' ? value.bind(fsSync) : value
    }
  })
}

/**
 * グルー JS ソースを ES モジュールとして import できる形へ整える。
 * ESM 形式（export あり）はそのまま。CJS 形式
 * （module.exports = createX）は module/exports の器を用意して
 * default export へ寄せる。MODULARIZE の var createX=... 形式も
 * 末尾の module.exports 代入で拾える。
 */
export function wrapGlueSource(source) {
  if (/^\s*export\s/m.test(source)) return source
  return 'const module = { exports: {} };\n' +
    'const exports = module.exports;\n' +
    'const define = undefined;\n' +
    `${source}\n` +
    ';export default module.exports?.default ?? module.exports;\n'
}

/** import したグルーモジュールから MODULARIZE ファクトリを取り出す。 */
export function resolveGlueFactory(mod) {
  if (typeof mod === 'function') return mod
  if (typeof mod?.default === 'function') return mod.default
  if (mod != null && typeof mod === 'object') {
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function' && name.startsWith('create')) {
        return value
      }
    }
  }
  return null
}

/**
 * グルーソースを importer（Blob URL import 等）で読み込み、
 * ファクトリを返す。importer はソース文字列を受けて
 * モジュール名前空間を返す関数。
 */
export async function loadGlueFactory(source, importer) {
  const mod = await importer(wrapGlueSource(source))
  const factory = resolveGlueFactory(mod)
  if (factory == null) {
    throw new Error(
      'emscripten glue does not export a MODULARIZE factory ' +
      '(build with -sMODULARIZE=1)')
  }
  return factory
}

function defaultTermiosState() {
  const cc = new Array(32).fill(0)
  cc[0] = 3 // VINTR
  cc[1] = 28 // VQUIT
  cc[2] = 127 // VERASE
  cc[3] = 21 // VKILL
  cc[4] = 4 // VEOF
  cc[6] = 1 // VMIN
  cc[8] = 17 // VSTART
  cc[9] = 19 // VSTOP
  cc[10] = 26 // VSUSP
  cc[12] = 18 // VREPRINT
  cc[13] = 15 // VDISCARD
  cc[14] = 23 // VWERASE
  cc[15] = 22 // VLNEXT
  return {
    c_iflag: 0x100 | 0x400,
    c_oflag: 0x1 | 0x2,
    c_cflag: 0x30 | 0x80 | 0x400,
    c_lflag: 0x1 | 0x2 | 0x8 | 0x10 | 0x20 | 0x8000,
    c_cc: cc
  }
}

/**
 * MODULARIZE ファクトリを共有 FS 上で実行し終了コードを返す。
 * deps: {
 *   factory, fsSync, stdin, stdout, stderr,
 *   argv?, argv0?, env?, cwd?, readonly?,
 *   wasmBinary?, locateAsset?: (name) => string|null,
 *   stdinIsTty?, stdoutIsTty?, stderrIsTty?,
 *   terminalSize?: {cols, rows}（外部から書き換え可）,
 *   onTermiosChange?
 * }
 * stdin は guest 形 {read(length), readAvailable?, readTimed?, eof}、
 * stdout / stderr は {write(Uint8Array|string)}。
 * 戻り値 {code, module, envApplied}（code は 0-255 に丸める）。
 */
export async function runEmscriptenModule(deps) {
  const {
    factory, fsSync, stdin, stdout, stderr,
    argv = [], argv0 = './this.program', env = {}, cwd = '/',
    readonly = [], wasmBinary = null, locateAsset = null,
    stdinIsTty = false, stdoutIsTty = false, stderrIsTty = false,
    terminalSize = null, onTermiosChange = null
  } = deps
  const cachingFs = createCachingFsSync(fsSync, { readonly, argv0, cwd })
  const termiosState = defaultTermiosState()
  const cleanEnv = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string' && key !== '' && !key.includes('=') &&
        !key.includes('\0') && !value.includes('\0')) {
      cleanEnv[key] = value
    }
  }

  // --- stdout / stderr: char デバイス経由のバイト列を溜めて流す。
  // 行・サイズ・stdin 読み待ち・終了で flush する（対話プロンプトと
  // バイナリ出力の両方を壊さないため print の行単位に寄せない）。
  // fd 1/2 の stream_ops は下でバルク書き込みへ差し替えるため、
  // putChar 経路は /dev/stdout 再オープン等のフォールバック用。
  const makeOutput = (sink) => {
    const buffer = new Uint8Array(8192)
    let size = 0
    const flush = () => {
      if (size === 0) return
      const data = buffer.slice(0, size)
      size = 0
      sink.write(data)
    }
    return {
      flush,
      putChar(byte) {
        buffer[size++] = byte & 0xff
        if (byte === 10 || size >= buffer.length) flush()
      },
      writeBytes(data) {
        flush()
        sink.write(data instanceof Uint8Array ? data : new Uint8Array(data))
      },
      writeLine(text) {
        flush()
        sink.write(`${text}\n`)
      }
    }
  }
  const out = makeOutput(stdout)
  const err = makeOutput(stderr)

  // --- stdin: fd 0 の stream_ops.read をバルク読みへ差し替える
  // （char 単位コールバックでは read システムコールの境界が分からず、
  // パイプの短い読み・tty の行読みで次入力までブロックしてしまう）。
  // getChar は /dev/stdin 再オープン等のフォールバック用で、
  // バルク読みと入力キューを共有する。
  let inputQueue = new Uint8Array(0)
  let inputOffset = 0
  let inputEof = false
  const isRawTty = () =>
    stdinIsTty && (termiosState.c_lflag & 0x2) === 0
  const readStdin = (length, nonblock) => {
    if (inputOffset < inputQueue.length) {
      const chunk = inputQueue.subarray(
        inputOffset, Math.min(inputQueue.length, inputOffset + length))
      inputOffset += chunk.length
      return chunk
    }
    if (inputEof) return new Uint8Array(0)
    out.flush()
    err.flush()
    let data
    if (nonblock && typeof stdin.readAvailable === 'function') {
      data = stdin.readAvailable(length)
    } else if (isRawTty() && typeof stdin.readTimed === 'function') {
      data = stdin.readTimed(length, {
        vmin: termiosState.c_cc[6],
        vtimeMs: termiosState.c_cc[5] * 100
      })
    } else {
      // ブロッキング read: 1 バイト以上か EOF で返る（短い読み可）
      data = stdin.read(length)
    }
    if (data.length === 0 && stdin.eof) inputEof = true
    return data
  }
  const getChar = () => {
    if (inputOffset >= inputQueue.length) {
      if (inputEof) return null
      const data = readStdin(4096, false)
      if (data.length === 0) {
        // raw tty の VMIN=0 タイムアウトは EAGAIN（undefined）。
        // EOF なら null。
        return inputEof || stdin.eof ? null : undefined
      }
      inputQueue = data
      inputOffset = 0
    }
    return inputQueue[inputOffset++]
  }

  let moduleRef = null
  let moduleConfig = null
  let envApplied = false
  // 環境変数の届け方はグルーの世代で違う:
  // - 旧グルー: Module.ENV（config）を glue 本体で読む
  // - 新グルー: Module.ENV を読まない。ENV が
  //   EXPORTED_RUNTIME_METHODS で公開されていれば内部 ENV
  //   オブジェクトが Module.ENV へ代入されるので、preRun
  //   （ctors より前）でそこへ書き込む
  // どちらでもない場合は届かない。config.ENV への getter/setter で
  // 「グルーが読んだ」「内部 ENV が代入された」を判別する
  // （Module === config オブジェクトそのもののため、単に
  // Module.ENV を見るだけでは自分の config を見てしまう）。
  const configEnv = { ...cleanEnv }
  let envReadByGlue = false
  let exportedEnv = null
  const applyEnv = (Module) => {
    const target = exportedEnv ??
      (Module !== moduleConfig && Module?.ENV != null &&
        typeof Module.ENV === 'object' && Module.ENV !== configEnv
        ? Module.ENV
        : null)
    if (target != null) {
      for (const [key, value] of Object.entries(cleanEnv)) {
        target[key] = value
      }
      envApplied = true
    } else if (envReadByGlue) {
      envApplied = true
    }
    return envApplied
  }

  const mountSharedFs = (Module) => {
    applyEnv(Module)
    const FS = Module.FS
    if (FS == null || typeof FS.mount !== 'function') {
      throw new Error(
        'emscripten glue does not export FS ' +
        '(build with -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV)')
    }
    const type = createEmscriptenFsType(FS, cachingFs, { module: Module })
    let tops = null
    try {
      tops = fsSync.readdir('/')
    } catch {
      tops = null
    }
    const mountTop = (name) => {
      if (SKIP_MOUNT_TOPS.has(name)) return
      try {
        FS.mkdirTree(`/${name}`)
      } catch { /* 既存（/home /tmp 等） */ }
      FS.mount(type, { root: `/${name}` }, `/${name}`)
    }
    if (tops != null) {
      for (const entry of tops) {
        if (entry.kind === 'directory') {
          try {
            mountTop(entry.name)
          } catch (e) {
            err.writeLine(`emscripten: mount /${entry.name} failed: ${e?.message ?? e}`)
          }
        } else if (entry.kind === 'symlink') {
          try {
            FS.symlink(fsSync.readlink(`/${entry.name}`), `/${entry.name}`)
          } catch { /* 既存・リンク切れは無視 */ }
        }
        // ルート直下の通常ファイルは MEMFS 側に無いまま
        // （共有 FS のルート直下ファイルは対象外）
      }
    } else {
      for (const name of FALLBACK_MOUNT_TOPS) {
        try {
          mountTop(name)
        } catch { /* 無いトップは飛ばす */ }
      }
    }
    try {
      FS.chdir(cwd)
    } catch (e) {
      throw new Error(
        `emscripten: cannot chdir to ${cwd}: ${e?.message ?? e}`)
    }
  }

  // fd 0/1/2 の stream_ops をバルク入出力へ差し替え、tty の場合は
  // stream.tty を付ける（isatty / tcgetattr / TIOCGWINSZ の判定源）。
  const patchStdioStreams = (Module) => {
    const FS = Module.FS
    if (FS == null || typeof FS.getStream !== 'function') return
    const errnoError = (code) => FS.ErrnoError != null
      ? new FS.ErrnoError(code)
      : Object.assign(new Error(`errno ${code}`), { errno: code })
    const fdTty = [stdinIsTty, stdoutIsTty, stderrIsTty]
    for (let fd = 0; fd < 3; fd++) {
      const stream = FS.getStream(fd)
      if (stream == null) continue
      const origOps = stream.stream_ops ?? {}
      if (fd === 0) {
        const ops = {
          ...origOps,
          read(_stream, buffer, offset, length) {
            if (length <= 0) return 0
            const nonblock = (_stream.flags & 2048) !== 0 // O_NONBLOCK
            const data = readStdin(length, nonblock)
            if (data.length === 0 && nonblock && !inputEof && !stdin.eof) {
              throw errnoError(6) // EAGAIN
            }
            buffer.set(data.subarray(0, length), offset)
            return Math.min(data.length, length)
          },
          llseek() { throw errnoError(70) }, // ESPIPE
          fsync: () => 0
        }
        stream.stream_ops = ops
        // /dev/stdin の再オープンでも同じ経路になるよう node 側も寄せる
        if (stream.node != null) stream.node.stream_ops = ops
      } else {
        const sink = fd === 1 ? out : err
        const ops = {
          ...origOps,
          write(_stream, buffer, offset, length) {
            if (length > 0) {
              sink.writeBytes(buffer.slice(offset, offset + length))
            }
            return length
          },
          llseek() { throw errnoError(70) }, // ESPIPE
          fsync() {
            sink.flush()
            return 0
          }
        }
        stream.stream_ops = ops
        if (stream.node != null) stream.node.stream_ops = ops
      }
      if (!fdTty[fd]) continue
      stream.tty = {
        input: [],
        output: [],
        ops: {
          ioctl_tcgets: () => ({
            ...termiosState, c_cc: [...termiosState.c_cc]
          }),
          ioctl_tcsets: (tty, optional, data) => {
            Object.assign(termiosState, data)
            onTermiosChange?.({
              type: 'termios',
              canonical: (data.c_lflag & 0x2) !== 0,
              echo: (data.c_lflag & 0x8) !== 0,
              isig: (data.c_lflag & 0x1) !== 0,
              lflag: data.c_lflag,
              iflag: data.c_iflag,
              oflag: data.c_oflag
            })
            return 0
          },
          ioctl_tiocgwinsz: () => [
            terminalSize?.rows ?? 24,
            terminalSize?.cols ?? 80
          ],
          fsync: () => {
            out.flush()
            err.flush()
          }
        }
      }
    }
  }

  moduleConfig = {
    thisProgram: argv0,
    noInitialRun: true,
    print: (text) => out.writeLine(String(text)),
    printErr: (text) => err.writeLine(String(text)),
    stdin: getChar,
    stdout: out.putChar,
    stderr: err.putChar,
    preRun: [mountSharedFs],
    onRuntimeInitialized() {
      const Module = moduleRef ?? this
      if (!envApplied) applyEnv(Module)
      if (!envApplied && Object.keys(cleanEnv).length > 0) {
        err.writeLine(
          'emscripten: warning: glue does not export ENV; ' +
          'environment variables are not applied ' +
          '(rebuild with -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV)')
      }
      patchStdioStreams(Module)
    },
    ...(wasmBinary != null
      ? {
          // 旧グルー向け。wasmBinary を読まない新グルーでは
          // instantiateWasm が実体を渡す（locateFile の fetch に
          // 頼らない。同期コンパイルは Worker 内なので可）。
          wasmBinary,
          instantiateWasm: (imports, successCallback) => {
            const module = new WebAssembly.Module(wasmBinary)
            const instance = new WebAssembly.Instance(module, imports)
            successCallback(instance, module)
            return {}
          }
        }
      : {}),
    locateFile: (path, prefix) => {
      // wasm 本体は instantiateWasm / wasmBinary で渡すため取得させない
      if (wasmBinary != null && path.endsWith('.wasm')) return path
      return locateAsset?.(path) ?? `${prefix ?? ''}${path}`
    }
  }
  Object.defineProperty(moduleConfig, 'ENV', {
    enumerable: true,
    configurable: true,
    get() {
      envReadByGlue = true
      return exportedEnv ?? configEnv
    },
    set(value) {
      exportedEnv = value != null && typeof value === 'object'
        ? value
        : null
    }
  })

  let code
  try {
    moduleRef = await factory(moduleConfig)
    if (typeof moduleRef?.callMain !== 'function') {
      throw new Error(
        'emscripten glue does not export callMain ' +
        '(build with -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV)')
    }
    try {
      code = moduleRef.callMain(argv)
    } catch (e) {
      if (e != null && (e.name === 'ExitStatus' ||
          typeof e.status === 'number')) {
        code = e.status
      } else {
        throw e
      }
    }
  } catch (e) {
    const message = String(e?.message ?? e)
    if (/^Aborted/.test(message) ||
        (e instanceof WebAssembly.RuntimeError && /Aborted/.test(message))) {
      err.writeLine(message)
      code = 1
    } else {
      throw e
    }
  } finally {
    out.flush()
    err.flush()
  }
  const numeric = typeof code === 'number' && Number.isFinite(code) ? code : 0
  return {
    code: ((Math.trunc(numeric) % 256) + 256) % 256,
    module: moduleRef,
    envApplied
  }
}
