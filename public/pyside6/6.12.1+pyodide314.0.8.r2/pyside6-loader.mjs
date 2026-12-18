// pyside6-pyodide-gpl 遅延ローダー (GPL-3.0-only)。
//
// 役割: ユーザーが明示的に有効化したときだけ、wheel を取得し、
// SHA-256 を照合したバイト列そのものを Pyodide の site-packages へ
// 展開して `import PySide6.QtCore` 等を可能にする。
//
// 境界 (README.md「本体との境界」参照):
// - このローダーは分離パッケージ側のコードであり、async-vfs-runtime /
//   code-static 本体には同梱しない。本体側に置いてよいのは
//   「任意の URL + SHA-256 を受け取り、有効化 API を呼ぶ」汎用機構だけ。
// - 本体側の integrity.ts には依存しない (import すると分離が崩れる)。
//   代わりに同方式 (上限付き読み取り / SHA-256 照合 / 5xx・ネットワーク
//   エラーのみ指数バックオフ再試行 / 2回目以降 cache:'reload') を
//   ここへ最小再実装する。照合したバイト列自体を展開するので
//   照合と利用の間の TOCTOU は無い。
//
// 形式判断: 配布物は wheel。ただし取得・展開は micropip / loadPackage
// に任せず本ローダーが行う。理由は README.md「配布形式の判断」。
//
// 有効化 API は2つある:
// - enablePySide6: 非同期版（fetch + Cache Storage）。通常はこちら。
// - enablePySide6Sync: 同期版。Python の `import PySide6` をトリガーに
//   読み込むホストでは、同期 import の中で取得を完了させる必要があり、
//   JSPI（run_sync）が使えない環境向けに同期 XHR + 純 JS SHA-256 で
//   同じ照合・展開を行う。Cache Storage は同期 API が無いため使わず、
//   HTTP キャッシュに委ねる。
// 同期版を import トリガーで使うホストは、本ファイル自体も同期取得して
// `export ` を剥がして評価することがあるため、このファイルは
// import 文を持たず、export は行頭の `export class/function` のみに
// 保つこと。

export class PySide6LoadError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PySide6LoadError'
    this.code = code
  }
}

const DEFAULT_MAX_WHEEL_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_UNPACKED_BYTES = 1024 * 1024 * 1024
const MAX_FETCH_ATTEMPTS = 5
const CACHE_PREFIX = 'pyside6-pyodide-gpl-'

// pyodide インスタンスごとの有効化状態。同一インスタンスへの再有効化は
// 同じ Promise を返し、二重展開・二重 dlopen を防ぐ。
const enableState = new WeakMap()
// 有効化完了結果（同期版が非同期版の完了済み結果を再取得なしで
// 返せるようにする）
const enableResults = new WeakMap()

async function sha256Hex(data) {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

// crypto.subtle は非同期 API のみのため、同期版用に純 JS 実装を持つ。
// wheel 約13MB でも Worker 内で数百 ms 級であり、import トリガーの
// ブロッキング取得の一部として許容する。
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

export function sha256HexSync(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  const bitLength = bytes.length * 8
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6)
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  // 64bit 長は上位32bitが 0 になる範囲（512MB 上限）だけを扱う
  view.setUint32(paddedLength - 4, bitLength >>> 0)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000))
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19
  const w = new Int32Array(64)
  const rotr = (x, n) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getInt32(offset + i * 4)
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a = h0, b = h1, c = h2, d = h3
    let e = h4, f = h5, g = h6, h = h7
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (s0 + maj) | 0
      h = g; g = f; f = e
      e = (d + temp1) | 0
      d = c; c = b; b = a
      a = (temp1 + temp2) | 0
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0
    h2 = (h2 + c) | 0; h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0
    h6 = (h6 + g) | 0; h7 = (h7 + h) | 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => (x >>> 0).toString(16).padStart(8, '0'))
    .join('')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function readCapped(response, maxBytes, label) {
  if (response.body == null) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > maxBytes) {
      throw new PySide6LoadError(
        'TOO_LARGE',
        `${label}: ${bytes.length} bytes exceeds cap ${maxBytes}`
      )
    }
    return bytes
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new PySide6LoadError(
        'TOO_LARGE',
        `${label}: exceeds cap ${maxBytes} bytes while downloading`
      )
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

// integrity.ts の fetchBytesCapped と同方針: 5xx / ネットワークエラーのみ
// 最大5回・1/2/4/8秒バックオフ (Retry-After 秒指定を上限10秒で尊重)、
// 4xx と上限超過は即失敗、2回目以降は cache:'reload'。
async function fetchBytesCapped(url, maxBytes, label, { signal, fetchImpl }) {
  let lastError = null
  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
    let response = null
    try {
      response = await fetchImpl(url, {
        signal,
        ...(attempt === 0 ? {} : { cache: 'reload' }),
      })
      if (!response.ok) {
        const error = new PySide6LoadError(
          'FETCH_FAILED',
          `${label}: HTTP ${response.status} (${url})`
        )
        if (response.status < 500 || attempt === MAX_FETCH_ATTEMPTS - 1) {
          throw error
        }
        lastError = error
        await response.body?.cancel().catch(() => {})
        const retryAfter = response.headers?.get?.('Retry-After')
        const backoff = 1000 * 2 ** attempt
        const delay =
          retryAfter != null && /^\d+$/.test(retryAfter.trim())
            ? Math.min(Math.max(backoff, Number(retryAfter) * 1000), 10_000)
            : backoff
        await sleep(delay, signal)
        continue
      }
      return await readCapped(response, maxBytes, label)
    } catch (e) {
      if (signal?.aborted) throw e
      const code = e instanceof PySide6LoadError ? e.code : ''
      if (
        code === 'TOO_LARGE' ||
        code === 'FETCH_FAILED' ||
        attempt === MAX_FETCH_ATTEMPTS - 1
      ) {
        throw e
      }
      lastError = e
      await sleep(1000 * 2 ** attempt, signal)
    }
  }
  throw lastError ??
    new PySide6LoadError('FETCH_FAILED', `${label}: fetch failed (${url})`)
}

async function verifySha256(bytes, expectedHex, label) {
  const actual = await sha256Hex(bytes)
  if (actual !== expectedHex.toLowerCase()) {
    throw new PySide6LoadError(
      'HASH_MISMATCH',
      `${label}: SHA-256 mismatch (expected ${expectedHex.toLowerCase()}, got ${actual}). ` +
        'Refusing to install; the download may be corrupted or substituted.'
    )
  }
}

function verifySha256Sync(bytes, expectedHex, label) {
  const actual = sha256HexSync(bytes)
  if (actual !== expectedHex.toLowerCase()) {
    throw new PySide6LoadError(
      'HASH_MISMATCH',
      `${label}: SHA-256 mismatch (expected ${expectedHex.toLowerCase()}, got ${actual}). ` +
        'Refusing to install; the download may be corrupted or substituted.'
    )
  }
}

function sleepSync(ms) {
  // Worker / Node では Atomics.wait で寝られる。メインスレッドでは
  // 同期版自体を使わない前提（同期 XHR もメインスレッドでは不可）。
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy wait fallback */ }
  }
}

// 同期取得。fetchSyncImpl(url) は {status, bytes} を返す注入点
// （テスト用）。既定は Worker 内の同期 XMLHttpRequest。
// 非同期版と同じく 5xx / ネットワークエラーのみ再試行する。
function fetchBytesCappedSync(url, maxBytes, label, { fetchSyncImpl }) {
  const impl = fetchSyncImpl ?? ((u) => {
    if (typeof XMLHttpRequest === 'undefined') {
      throw new PySide6LoadError(
        'FETCH_FAILED',
        `${label}: synchronous XMLHttpRequest is not available (${u})`
      )
    }
    const xhr = new XMLHttpRequest()
    xhr.open('GET', u, false)
    xhr.responseType = 'arraybuffer'
    xhr.send()
    return {
      status: xhr.status,
      bytes: xhr.response == null
        ? new Uint8Array(0)
        : new Uint8Array(xhr.response),
    }
  })
  let lastError = null
  for (let attempt = 0; attempt < MAX_FETCH_ATTEMPTS; attempt++) {
    let result = null
    try {
      result = impl(url)
    } catch (e) {
      if (e instanceof PySide6LoadError) throw e
      lastError = e
      if (attempt === MAX_FETCH_ATTEMPTS - 1) throw e
      sleepSync(1000 * 2 ** attempt)
      continue
    }
    if (result.status < 200 || result.status >= 300) {
      const error = new PySide6LoadError(
        'FETCH_FAILED',
        `${label}: HTTP ${result.status} (${url})`
      )
      if (result.status < 500 || attempt === MAX_FETCH_ATTEMPTS - 1) {
        throw error
      }
      lastError = error
      sleepSync(1000 * 2 ** attempt)
      continue
    }
    const bytes = result.bytes instanceof Uint8Array
      ? result.bytes
      : new Uint8Array(result.bytes)
    if (bytes.length > maxBytes) {
      throw new PySide6LoadError(
        'TOO_LARGE',
        `${label}: ${bytes.length} bytes exceeds cap ${maxBytes}`
      )
    }
    return bytes
  }
  throw lastError ??
    new PySide6LoadError('FETCH_FAILED', `${label}: fetch failed (${url})`)
}

// キャッシュ方針:
// - URL は版固定・不変であることが前提 (manifest.example.json 参照)。
// - Cache Storage が使えれば `pyside6-pyodide-gpl-<sha256先頭16桁>` に
//   wheel バイト列を保存し、次回はネットワーク無しで読む。
//   ただしキャッシュヒット時も SHA-256 照合は毎回行う (改竄・破損検出)。
// - Cache Storage が無い環境 (非 secure context 等) は HTTP キャッシュ
//   任せで毎回 fetch する。照合は同様に行う。
// - 旧版キャッシュは有効化成功後に掃除する (同一 prefix の他キー削除)。
async function fetchWheelBytes(url, sha256, maxBytes, opts) {
  const cacheName = CACHE_PREFIX + sha256.slice(0, 16)
  let cache = null
  if (opts.cache !== false && typeof caches !== 'undefined') {
    try {
      cache = await caches.open(cacheName)
      const hit = await cache.match(url)
      if (hit) {
        const bytes = await readCapped(hit, maxBytes, 'PySide6 wheel (cache)')
        await verifySha256(bytes, sha256, 'PySide6 wheel (cache)')
        return { bytes, fromCache: true, cacheName }
      }
    } catch (e) {
      if (e instanceof PySide6LoadError && e.code === 'HASH_MISMATCH') {
        // 破損キャッシュは捨てて取り直す
        await cache?.delete(url).catch(() => {})
      } else if (e instanceof PySide6LoadError) {
        throw e
      }
      // Cache Storage 自体の失敗は致命的でない: ネットワークへ倒す
    }
  }
  const bytes = await fetchBytesCapped(url, maxBytes, 'PySide6 wheel', opts)
  await verifySha256(bytes, sha256, 'PySide6 wheel')
  if (cache) {
    try {
      await cache.put(
        url,
        new Response(bytes, {
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      )
    } catch {
      // クォータ不足等で保存できなくても有効化は続行する
    }
  }
  return { bytes, fromCache: false, cacheName }
}

async function pruneOldCaches(keepName) {
  if (typeof caches === 'undefined') return
  try {
    for (const name of await caches.keys()) {
      if (name.startsWith(CACHE_PREFIX) && name !== keepName) {
        await caches.delete(name)
      }
    }
  } catch {
    // 掃除失敗は無視
  }
}

function validateManifest(manifest) {
  const bad = (msg) =>
    new PySide6LoadError('BAD_MANIFEST', `manifest: ${msg}`)
  if (manifest == null || typeof manifest !== 'object') throw bad('not an object')
  if (manifest.name !== 'pyside6-pyodide-gpl') throw bad('name mismatch')
  if (manifest.license !== 'GPL-3.0-only') throw bad('license must be GPL-3.0-only')
  const wheel = manifest.wheel
  if (!wheel?.url || !/^[0-9a-f]{64}$/.test(wheel.sha256 ?? '')) {
    throw bad('wheel.url / wheel.sha256 missing or malformed')
  }
  if (!manifest.correspondingSource?.url) {
    throw bad('correspondingSource.url missing (GPLv3 source offer is required)')
  }
  return manifest
}

// wheel 展開は Python 側 zipfile で行う: zip-slip 検査・展開後サイズ
// 上限・RECORD の SHA-256 照合までを 1 スニペットで完結させるため。
// (JS 側に zip パーサを持ち込まない。micropip にも任せない。)
const INSTALL_SNIPPET = `
import base64, hashlib, io, json, os, sys, sysconfig, zipfile

_wheel_path = __PYSIDE6_WHEEL_PATH__
_max_unpacked = __PYSIDE6_MAX_UNPACKED__

_existing = sys.modules.get("PySide6")
if _existing is not None:
    _f = getattr(_existing, "__file__", None) or ""
    raise RuntimeError(
        "PySide6 is already imported from %r; enable the real package "
        "before importing PySide6 (a display shim may already be active). "
        "Restart the Python process and enable first." % (_f,)
    )

with open(_wheel_path, "rb") as fh:
    _data = fh.read()
_zf = zipfile.ZipFile(io.BytesIO(_data))
_site = sysconfig.get_paths()["purelib"]
_total = 0
_members = []
for _info in _zf.infolist():
    _name = _info.filename
    if _name.endswith("/"):
        continue
    if _name.startswith("/") or ".." in _name.split("/"):
        raise RuntimeError("unsafe path in wheel: %r" % (_name,))
    _total += _info.file_size
    if _total > _max_unpacked:
        raise RuntimeError("wheel unpacked size exceeds cap")
    _members.append(_info)

# RECORD 照合 (wheel 自体の SHA-256 は JS 側で照合済み。ここは二重防御と
# 展開破損検出)。RECORD 自身の行は hash 空が正規形。
_record_name = next(
    (m.filename for m in _members if m.filename.endswith(".dist-info/RECORD")),
    None,
)
if _record_name is None:
    raise RuntimeError("wheel has no .dist-info/RECORD")
_record = {}
for _line in _zf.read(_record_name).decode("utf-8").splitlines():
    _parts = _line.rsplit(",", 2)
    if len(_parts) == 3 and _parts[1].startswith("sha256="):
        _record[_parts[0]] = _parts[1][len("sha256="):]
for _info in _members:
    if _info.filename == _record_name:
        continue
    _expected = _record.get(_info.filename)
    if _expected is None:
        raise RuntimeError("file not in RECORD: %r" % (_info.filename,))
    _digest = base64.urlsafe_b64encode(
        hashlib.sha256(_zf.read(_info.filename)).digest()
    ).rstrip(b"=").decode("ascii")
    if _digest != _expected:
        raise RuntimeError("RECORD hash mismatch: %r" % (_info.filename,))

for _info in _members:
    _dest = os.path.join(_site, _info.filename)
    os.makedirs(os.path.dirname(_dest), exist_ok=True)
    with open(_dest, "wb") as fh:
        fh.write(_zf.read(_info.filename))

import importlib
importlib.invalidate_caches()
json.dumps({"sitePackages": _site, "files": len(_members),
            "unpackedBytes": _total})
`

const VERIFY_SNIPPET = `
import json, os
os.environ.setdefault("QT_QPA_PLATFORM", __PYSIDE6_PLATFORM__)
import PySide6
import PySide6.QtCore
import PySide6.QtGui
import PySide6.QtWidgets
import shiboken6
from shiboken6 import Shiboken
json.dumps({
    "pyside6File": PySide6.__file__,
    "qtVersion": PySide6.QtCore.qVersion(),
    "platform": os.environ.get("QT_QPA_PLATFORM"),
})
`

// manifest バイト列（照合済み）から取得先情報を取り出す共通処理。
function parseManifestBytes(manifestBytes, options) {
  let manifest
  try {
    manifest = JSON.parse(new TextDecoder().decode(manifestBytes))
  } catch (e) {
    throw new PySide6LoadError('BAD_MANIFEST', 'manifest is not valid JSON', { cause: e })
  }
  validateManifest(manifest)
  return {
    wheelUrl: new URL(manifest.wheel.url, options.manifestUrl).href,
    wheelSha256: manifest.wheel.sha256,
    version: manifest.version,
    platformPlugin: manifest.runtime?.platformPlugin,
    // verifyImport を行わない場合（import トリガー経路）でも
    // 有効化表示に使えるよう、manifest 宣言の Qt 版を保持する
    qtVersion: manifest.runtime?.qt ?? null,
    sourceUrl: new URL(
      manifest.correspondingSource.url,
      options.manifestUrl
    ).href,
  }
}

function directWheelOptions(options) {
  if (options.wheelUrl && options.wheelSha256) {
    return {
      wheelUrl: options.wheelUrl,
      wheelSha256: options.wheelSha256,
      version: options.version ?? null,
      platformPlugin: options.platformPlugin,
      qtVersion: options.qtVersion ?? null,
      sourceUrl: options.correspondingSourceUrl ?? null,
    }
  }
  throw new PySide6LoadError(
    'BAD_ARGUMENT',
    'pass either {manifestUrl, manifestSha256} or {wheelUrl, wheelSha256}'
  )
}

function checkManifestPin(options) {
  if (!options.manifestSha256 && !options.allowUnpinnedManifest) {
    throw new PySide6LoadError(
      'UNPINNED_MANIFEST',
      'manifestSha256 is required (or pass allowUnpinnedManifest: true ' +
        'only for local development). Without a pinned hash the manifest ' +
        'cannot act as a trust anchor for the wheel hash.'
    )
  }
}

function finalizeWheelTarget(target, options) {
  if (!/^[0-9a-fA-F]{64}$/.test(target.wheelSha256)) {
    throw new PySide6LoadError('BAD_ARGUMENT', 'wheelSha256 must be 64 hex chars')
  }
  return {
    ...target,
    wheelSha256: target.wheelSha256.toLowerCase(),
    platformPlugin: options.platformPlugin ?? target.platformPlugin ?? 'avfs',
  }
}

// wheel バイト列を site-packages へ展開し、必要なら import 確認する。
// import トリガー経路では verifyImport: false を渡すこと（find_spec の
// 中で PySide6 を import すると import ロックと競合するため。実 import は
// finder が spec を返した後に import システムが行う）。
function installWheel(pyodide, bytes, target, options) {
  const onProgress = options.onProgress ?? (() => {})
  const maxUnpackedBytes =
    options.maxUnpackedBytes ?? DEFAULT_MAX_UNPACKED_BYTES
  const tmpPath = '/tmp/pyside6-pyodide-gpl.whl'
  let installInfo
  try {
    pyodide.FS.writeFile(tmpPath, bytes)
    const snippet = INSTALL_SNIPPET
      .replace('__PYSIDE6_WHEEL_PATH__', JSON.stringify(tmpPath))
      .replace('__PYSIDE6_MAX_UNPACKED__', String(maxUnpackedBytes))
    installInfo = JSON.parse(pyodide.runPython(snippet))
  } catch (e) {
    throw new PySide6LoadError(
      'INSTALL_FAILED',
      `failed to install PySide6 wheel into site-packages: ${e?.message ?? e}`,
      { cause: e }
    )
  } finally {
    try {
      pyodide.FS.unlink(tmpPath)
    } catch {
      // 一時ファイル削除失敗は無視
    }
  }

  let qtVersion = target.qtVersion ?? null
  if (options.verifyImport !== false) {
    onProgress({ phase: 'verify' })
    try {
      const snippet = VERIFY_SNIPPET.replace(
        '__PYSIDE6_PLATFORM__',
        JSON.stringify(target.platformPlugin)
      )
      const info = JSON.parse(pyodide.runPython(snippet))
      qtVersion = info.qtVersion ?? qtVersion
    } catch (e) {
      throw new PySide6LoadError(
        'IMPORT_FAILED',
        'wheel installed but `import PySide6.QtWidgets` failed: ' +
          `${e?.message ?? e}. Check Pyodide/Emscripten version match ` +
          'and that no PySide6 shim was imported first.',
        { cause: e }
      )
    }
  }
  return { installInfo, qtVersion }
}

function enableResult(target, fromCache, installInfo, qtVersion) {
  return {
    version: target.version,
    fromCache,
    sitePackages: installInfo.sitePackages,
    files: installInfo.files,
    qtVersion,
    correspondingSourceUrl: target.sourceUrl,
  }
}

/**
 * PySide6 分離パッケージを有効化する。
 *
 * どちらか一方を指定する:
 * - { manifestUrl, manifestSha256 }: manifest を取得・照合してから wheel を取得
 * - { wheelUrl, wheelSha256, version?, platformPlugin? }: 直接指定
 *
 * manifestSha256 / wheelSha256 は信頼の起点であり、ホスト側設定に
 * 固定 (pin) すること。省略した manifest は照合できないため、
 * allowUnpinnedManifest: true を明示しない限りエラーになる。
 *
 * @returns {Promise<{version: string|null, fromCache: boolean,
 *   sitePackages: string, files: number, qtVersion: string|null,
 *   correspondingSourceUrl: string|null}>}
 */
export async function enablePySide6(pyodide, options = {}) {
  if (pyodide == null || typeof pyodide.runPython !== 'function') {
    throw new PySide6LoadError('BAD_ARGUMENT', 'a Pyodide instance is required')
  }
  const existing = enableState.get(pyodide)
  if (existing) return existing

  const promise = (async () => {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)
    if (typeof fetchImpl !== 'function') {
      throw new PySide6LoadError('BAD_ARGUMENT', 'fetch is not available')
    }
    const signal = options.signal
    const onProgress = options.onProgress ?? (() => {})
    const maxWheelBytes = options.maxWheelBytes ?? DEFAULT_MAX_WHEEL_BYTES

    let target
    if (options.manifestUrl) {
      onProgress({ phase: 'manifest', url: options.manifestUrl })
      const manifestBytes = await fetchBytesCapped(
        options.manifestUrl,
        1024 * 1024,
        'PySide6 manifest',
        { signal, fetchImpl }
      )
      if (options.manifestSha256) {
        await verifySha256(manifestBytes, options.manifestSha256, 'PySide6 manifest')
      } else {
        checkManifestPin(options)
      }
      target = parseManifestBytes(manifestBytes, options)
    } else {
      target = directWheelOptions(options)
    }
    target = finalizeWheelTarget(target, options)

    onProgress({ phase: 'download', url: target.wheelUrl, version: target.version })
    const { bytes, fromCache, cacheName } = await fetchWheelBytes(
      target.wheelUrl,
      target.wheelSha256,
      maxWheelBytes,
      { signal, fetchImpl, cache: options.cache }
    )

    onProgress({ phase: 'install', bytes: bytes.length, fromCache })
    const { installInfo, qtVersion } =
      installWheel(pyodide, bytes, target, options)

    await pruneOldCaches(cacheName)
    onProgress({ phase: 'done', version: target.version, qtVersion })
    const result = enableResult(target, fromCache, installInfo, qtVersion)
    enableResults.set(pyodide, result)
    return result
  })()

  enableState.set(pyodide, promise)
  // 失敗時は状態を消し、修正後に再試行できるようにする
  promise.catch(() => {
    if (enableState.get(pyodide) === promise) enableState.delete(pyodide)
  })
  return promise
}

/**
 * enablePySide6 の同期版。Python の同期 import の中から呼ぶ用途で、
 * 取得は同期 XHR（options.fetchSyncImpl で注入可）、SHA-256 照合は
 * 純 JS 実装で行う。Cache Storage は使わない（HTTP キャッシュ任せ）。
 * 引数・戻り値は enablePySide6 と同じ（戻り値は Promise でない）。
 */
export function enablePySide6Sync(pyodide, options = {}) {
  if (pyodide == null || typeof pyodide.runPython !== 'function') {
    throw new PySide6LoadError('BAD_ARGUMENT', 'a Pyodide instance is required')
  }
  const done = enableResults.get(pyodide)
  if (done) return done
  if (enableState.has(pyodide)) {
    throw new PySide6LoadError(
      'ENABLE_IN_PROGRESS',
      'asynchronous PySide6 enablement is already in progress; ' +
        'synchronous enablement cannot wait for it'
    )
  }
  const onProgress = options.onProgress ?? (() => {})
  const maxWheelBytes = options.maxWheelBytes ?? DEFAULT_MAX_WHEEL_BYTES
  const fetchSyncImpl = options.fetchSyncImpl

  let target
  if (options.manifestUrl) {
    onProgress({ phase: 'manifest', url: options.manifestUrl })
    const manifestBytes = fetchBytesCappedSync(
      options.manifestUrl,
      1024 * 1024,
      'PySide6 manifest',
      { fetchSyncImpl }
    )
    if (options.manifestSha256) {
      verifySha256Sync(manifestBytes, options.manifestSha256, 'PySide6 manifest')
    } else {
      checkManifestPin(options)
    }
    target = parseManifestBytes(manifestBytes, options)
  } else {
    target = directWheelOptions(options)
  }
  target = finalizeWheelTarget(target, options)

  onProgress({ phase: 'download', url: target.wheelUrl, version: target.version })
  const bytes = fetchBytesCappedSync(
    target.wheelUrl,
    maxWheelBytes,
    'PySide6 wheel',
    { fetchSyncImpl }
  )
  verifySha256Sync(bytes, target.wheelSha256, 'PySide6 wheel')

  onProgress({ phase: 'install', bytes: bytes.length, fromCache: false })
  const { installInfo, qtVersion } =
    installWheel(pyodide, bytes, target, options)
  onProgress({ phase: 'done', version: target.version, qtVersion })
  const result = enableResult(target, false, installInfo, qtVersion)
  enableResults.set(pyodide, result)
  enableState.set(pyodide, Promise.resolve(result))
  return result
}

/** 有効化済みかどうか (同一 Pyodide インスタンス内のみ)。 */
export function isPySide6Enabled(pyodide) {
  return enableState.has(pyodide)
}
