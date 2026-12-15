// Node.js実行（BrowserPod PoC）。
//
// BrowserPod（@leaningtech/browserpod、実Node.js 22をwasmのLinux-like
// カーネル上で実行するmicroVM）を遅延ロードし、シェルの node / npm
// コマンドとして提供する。本体はBrowserPodのCDNから読み込む
// （Community Licenceの条件。自己ホスティング・vendoringはしない）。
// 帰属表示「Powered by BrowserPod」はステータスバーとREPLパネル、
// READMEに置く。
//
// FS同期:
// - 実行前にcwd配下（.git / node_modules除く）をPod内へ投入し、
//   実行後に差分をZenFSへ回収する（既存ツールと同じスナップショット方式）
// - 実行中はPod内でポーリング監視プロセス（node、250ms間隔）を回し、
//   書き込み・削除・リネームをデバウンス200msでZenFSへ反映する
//   （BrowserPodにFS監視APIが無いため。fs.watchはPod内でイベントが
//   届かないことを実測したのでポーリングにした）
// - node_modulesはPod内FS（storageKeyで永続化）にだけ置き、ZenFSへは
//   同期しない。package.json / package-lock.jsonは同期されるので、
//   Pod側が消えても npm install / npm ci で復元できる
//
// 対話入力:
// - createCustomTerminalには入力APIが無い（Terminal.writeは出力専用）ため、
//   スクリプト実行中の対話stdinは渡せない。パイプ/リダイレクト入力は
//   一時ファイル経由で渡す。REPL（引数なしnode）はcreateDefaultTerminalを
//   workbench上のオーバーレイに開いて対話する
// - Ctrl+CはPod内でpkillして割り込む（kill APIが無いため）
import * as vscode from 'vscode'
import { registerExternalCommand, type ExternalContext } from './shell'
import { stdinChannelSupported } from './stdin-channel'
import { deletePath, writeBytes, zenfsPromises } from './vfs'

// BrowserPodはCommunity Licence上自己ホスト不可で、CDNがバージョン配下の
// 資産を動的に配信するため、他CDNモジュールのようなSHA-256固定はできない
// （integrity.ts参照）。バージョン固定URL+httpsのみで取得する
const BROWSERPOD_VERSION = '4.3.1'
const BROWSERPOD_CDN = `https://rt.browserpod.io/${BROWSERPOD_VERSION}/browserpod.js`
const STORAGE_KEY = 'browser-ide-node-v1'
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '__pycache__'])
const MAX_FILES = 5000
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const SYNC_DEBOUNCE_MS = 200

// --- BrowserPod APIの最小型（パッケージはCDNロードのため自前宣言） ---

interface PodTerminal {
  write(data: string | Uint8Array): void
}
interface PodBinaryFile {
  write(data: ArrayBuffer): Promise<number>
  read(length: number): Promise<ArrayBuffer>
  getSize(): Promise<number>
  close(): Promise<void>
}
interface PodTextFile {
  write(data: string): Promise<number>
  read(length: number): Promise<string>
  getSize(): Promise<number>
  close(): Promise<void>
}
interface Pod {
  run(
    executable: string,
    args: string[],
    opts: {
      terminal: PodTerminal
      env?: string[]
      cwd?: string
      echo?: boolean
    }
  ): PromiseLike<number>
  onPortal(cb: (args: { url: string; port: number }) => void): void
  createDirectory(path: string, opts?: { recursive?: boolean }): Promise<void>
  createFile(path: string, mode: 'binary'): Promise<PodBinaryFile>
  createFile(path: string, mode: 'utf-8'): Promise<PodTextFile>
  openFile(path: string, mode: 'binary'): Promise<PodBinaryFile>
  createCustomTerminal(opts: {
    cols?: number
    rows?: number
    onOutput: (buffer: Uint8Array, vt?: number) => void
  }): Promise<PodTerminal>
  createDefaultTerminal(element: HTMLElement): Promise<PodTerminal>
}
interface BrowserPodStatic {
  boot(opts?: {
    nodeVersion?: string
    storageKey?: string
    network?: unknown
  }): Promise<Pod>
  createFetchNetwork(opts?: {
    fetch?: (url: string, init: unknown) => Promise<Response>
  }): Promise<unknown>
  opinionatedFetch(url: string, init: unknown): Promise<Response>
}

// --- Podの起動（遅延・単一） ---

let podPromise: Promise<Pod> | null = null
let podBooted = false
let onFirstBoot: (() => void) | null = null

async function ensurePod(): Promise<Pod> {
  if (!stdinChannelSupported()) {
    throw new Error(
      'この環境ではNode.jsは使えません（SharedArrayBuffer／cross-origin isolationが必要です。Safari等では診断・補完なしで編集・コンパイル・実行のみ利用できます）'
    )
  }
  if (podPromise == null) {
    podPromise = (async () => {
      let mod: { BrowserPod: BrowserPodStatic }
      try {
        mod = (await import(
          /* @vite-ignore */ BROWSERPOD_CDN
        )) as { BrowserPod: BrowserPodStatic }
      } catch (e) {
        throw new Error(
          `BrowserPodの読み込みに失敗しました（CDN ${BROWSERPOD_CDN} に到達できません）: ${String(e)}`
        )
      }
      // opinionatedFetchでnpm registry等へ届くfetchネットワークを使う
      // （Edge/APIキーなし。Portalは使えない）
      const network = await mod.BrowserPod.createFetchNetwork({
        fetch: mod.BrowserPod.opinionatedFetch
      })
      const pod = await mod.BrowserPod.boot({
        nodeVersion: '22',
        storageKey: STORAGE_KEY,
        network
      })
      podBooted = true
      onFirstBoot?.()
      return pod
    })()
    // 失敗したら次回再試行できるようにする
    podPromise.catch(() => {
      podPromise = null
    })
  }
  return podPromise
}

// --- パス対応とダイジェスト ---

/** ZenFSのcwdをPod内パスへ写す。 */
function podDirFor(cwd: string): string {
  if (cwd === '/workspace') return '/home/user/workspace'
  if (cwd.startsWith('/workspace/')) {
    return `/home/user/workspace${cwd.slice('/workspace'.length)}`
  }
  if (cwd === '/home/user' || cwd.startsWith('/home/user/')) return cwd
  if (cwd.startsWith('/mnt/')) return `/home/user${cwd}`
  return `/home/user/mirror${cwd}`
}

function digestBytes(data: Uint8Array): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < data.length; i++) {
    h1 = Math.imul(h1 ^ data[i], 0x01000193)
    h2 = Math.imul(h2 ^ data[i], 0x811c9dc5)
  }
  return `${data.length}:${h1 >>> 0}:${h2 >>> 0}`
}

/** 同期済み状態（Pod内ディレクトリ -> 相対パス -> ダイジェスト）。 */
const manifests = new Map<string, Map<string, string>>()

function manifestFor(podDir: string): Map<string, string> {
  let manifest = manifests.get(podDir)
  if (manifest == null) {
    manifest = new Map()
    manifests.set(podDir, manifest)
  }
  return manifest
}

async function collectZenfsTree(
  cwd: string
): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>()
  let total = 0
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (EXCLUDE_DIRS.has(entry.name)) continue
      const path = `${dir}/${entry.name}`
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(path, rel)
      } else if (
        entry.isSymbolicLink() &&
        (await zenfsPromises.stat(path).catch(() => null))?.isDirectory()
      ) {
        continue
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (out.size >= MAX_FILES) {
          throw new Error(`ファイル数が上限（${MAX_FILES}）を超えています`)
        }
        const data = new Uint8Array(await zenfsPromises.readFile(path))
        total += data.length
        if (total > MAX_TOTAL_BYTES) {
          throw new Error(
            `合計サイズが上限（${MAX_TOTAL_BYTES / 1024 / 1024}MB）を超えています`
          )
        }
        out.set(rel, data)
      }
    }
  }
  await walk(cwd, '')
  return out
}

async function writePodFile(
  pod: Pod,
  path: string,
  data: Uint8Array
): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf('/'))
  if (dir !== '') await pod.createDirectory(dir, { recursive: true })
  const file = await pod.createFile(path, 'binary')
  try {
    await file.write(
      data.buffer.slice(
        data.byteOffset,
        data.byteOffset + data.byteLength
      ) as ArrayBuffer
    )
  } finally {
    await file.close()
  }
}

async function readPodFile(pod: Pod, path: string): Promise<Uint8Array> {
  const file = await pod.openFile(path, 'binary')
  try {
    const size = await file.getSize()
    const chunks: Uint8Array[] = []
    let read = 0
    while (read < size) {
      const buf = await file.read(Math.min(size - read, 1024 * 1024))
      if (buf.byteLength === 0) break
      chunks.push(new Uint8Array(buf))
      read += buf.byteLength
    }
    const out = new Uint8Array(read)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  } finally {
    await file.close()
  }
}

function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** Pod内でbashコマンドを静かに実行する（出力は捨てる）。 */
async function podBash(
  pod: Pod,
  script: string,
  cwd: string
): Promise<{ code: number; out: string }> {
  let out = ''
  const decoder = new TextDecoder()
  const terminal = await pod.createCustomTerminal({
    cols: 200,
    rows: 50,
    onOutput: (buffer) => {
      // bufferはSAB裏付けの場合がありTextDecoderへ直接渡せない
      out += decoder.decode(new Uint8Array(buffer))
    }
  })
  try {
    const code = await pod.run('bash', ['-c', script], { terminal, cwd })
    return { code, out }
  } catch {
    return { code: 1, out }
  }
}

/** ZenFS cwd -> Pod内へ投入する（変更分のみ、削除も反映）。 */
async function syncIn(pod: Pod, cwd: string, podDir: string): Promise<void> {
  await pod.createDirectory(podDir, { recursive: true })
  const tree = await collectZenfsTree(cwd)
  const manifest = manifestFor(podDir)
  for (const [rel, data] of tree) {
    const digest = digestBytes(data)
    if (manifest.get(rel) === digest) continue
    await writePodFile(pod, `${podDir}/${rel}`, data)
    manifest.set(rel, digest)
  }
  const removed = [...manifest.keys()].filter((rel) => !tree.has(rel))
  if (removed.length > 0) {
    const script = removed
      .map((rel) => `rm -f -- ${shellQuote(`${podDir}/${rel}`)}`)
      .join('; ')
    await podBash(pod, script, podDir)
    for (const rel of removed) manifest.delete(rel)
  }
}


/** Podから回収する相対パスとして安全か（改行含む名前は許容、脱出は拒否）。 */
function isSafePodRel(rel: string): boolean {
  if (rel === '' || rel.startsWith('/') || rel.includes('\0')) return false
  return rel
    .split('/')
    .every(
      (part) => part !== '' && part !== '.' && part !== '..' && !EXCLUDE_DIRS.has(part)
    )
}

async function hasSymlinkAncestor(cwd: string, rel: string): Promise<boolean> {
  const parts = rel.split('/')
  let prefix = cwd
  for (let i = 0; i < parts.length - 1; i++) {
    prefix = `${prefix}/${parts[i]}`
    const lst = await zenfsPromises.lstat(prefix).catch(() => null)
    if (lst?.isSymbolicLink()) return true
  }
  return false
}

async function writePodBack(cwd: string, rel: string, data: Uint8Array): Promise<boolean> {
  if (!isSafePodRel(rel) || (await hasSymlinkAncestor(cwd, rel))) return false
  const dest = `${cwd}/${rel}`
  const lst = await zenfsPromises.lstat(dest).catch(() => null)
  if (lst?.isSymbolicLink()) await deletePath(dest)
  await writeBytes(dest, data)
  return true
}

async function deletePodBack(cwd: string, rel: string): Promise<boolean> {
  if (!isSafePodRel(rel) || (await hasSymlinkAncestor(cwd, rel))) return false
  await deletePath(`${cwd}/${rel}`)
  return true
}

/** Pod内の1ファイルをZenFSへ反映する（無ければ削除）。 */
async function syncOneOut(
  pod: Pod,
  cwd: string,
  podDir: string,
  rel: string
): Promise<void> {
  if (!isSafePodRel(rel)) return
  const manifest = manifestFor(podDir)
  let data: Uint8Array
  try {
    data = await readPodFile(pod, `${podDir}/${rel}`)
  } catch {
    if (manifest.delete(rel)) await deletePodBack(cwd, rel)
    return
  }
  const digest = digestBytes(data)
  if (manifest.get(rel) === digest) return
  if (await writePodBack(cwd, rel, data)) manifest.set(rel, digest)
}

/** Pod内cwd配下の全ファイル（node_modules/.git除く）をZenFSへ回収する。 */
async function syncOut(pod: Pod, cwd: string, podDir: string): Promise<void> {
  const { out } = await podBash(
    pod,
    // 改行・タブを含むファイル名でも壊れないようNUL区切りで列挙する
    'find . -path ./node_modules -prune -o -path ./.git -prune -o -type f -print0',
    podDir
  )
  const rels = out
    .split('\0')
    .filter((line) => line.startsWith('./'))
    .map((line) => line.slice(2))
    .filter((rel) => isSafePodRel(rel))
  const manifest = manifestFor(podDir)
  const seen = new Set(rels)
  for (const rel of [...manifest.keys()]) {
    if (!seen.has(rel)) {
      manifest.delete(rel)
      await deletePodBack(cwd, rel)
    }
  }
  let total = 0
  for (const rel of rels.slice(0, MAX_FILES)) {
    try {
      const data = await readPodFile(pod, `${podDir}/${rel}`)
      total += data.length
      if (total > MAX_TOTAL_BYTES) break
      const digest = digestBytes(data)
      if (manifest.get(rel) === digest) continue
      if (await writePodBack(cwd, rel, data)) manifest.set(rel, digest)
    } catch {
      // 読めないファイルは飛ばす
    }
  }
}

// --- 実行中書き込み同期（Pod内ポーリング監視） ---

const POLLER_SOURCE = `
const fs = require('fs')
const path = require('path')
const root = process.argv[2]
let prev = new Map()
let first = true
function scan(dir, rel, out) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === '__pycache__') continue
    const r = rel ? rel + '/' + e.name : e.name
    const p = path.join(dir, e.name)
    if (e.isDirectory()) scan(p, r, out)
    else if (e.isFile()) {
      try { const s = fs.statSync(p); out.set(r, s.size + ':' + s.mtimeMs) } catch {}
    }
  }
}
function tick() {
  const cur = new Map()
  scan(root, '', cur)
  if (!first) {
    // 改行・タブ含む名前でも壊れないようJSON 1行で送る
    for (const [k, v] of cur) if (prev.get(k) !== v) console.log(JSON.stringify(['CHG', k]))
    for (const k of prev.keys()) if (!cur.has(k)) console.log(JSON.stringify(['DEL', k]))
  }
  first = false
  prev = cur
}
tick()
console.log('READY')
setInterval(tick, 250)
`

interface Watcher {
  podDir: string
  cwd: string
  stop: () => Promise<void>
}

let watcher: Watcher | null = null

async function ensureWatcher(
  pod: Pod,
  cwd: string,
  podDir: string
): Promise<void> {
  if (watcher?.podDir === podDir) {
    watcher.cwd = cwd
    return
  }
  if (watcher != null) await watcher.stop()
  await pod.createDirectory('/home/user/.browser-ide', { recursive: true })
  const script = await pod.createFile(
    '/home/user/.browser-ide/poller.js',
    'utf-8'
  )
  await script.write(POLLER_SOURCE)
  await script.close()

  const pending = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  const flush = (): void => {
    timer = null
    const rels = [...pending]
    pending.clear()
    void (async () => {
      for (const rel of rels) {
        if (!stopped) await syncOneOut(pod, cwd, podDir, rel).catch(() => {})
      }
    })()
  }
  const schedule = (rel: string): void => {
    pending.add(rel)
    if (timer != null) clearTimeout(timer)
    timer = setTimeout(flush, SYNC_DEBOUNCE_MS)
  }

  let buffer = ''
  const decoder = new TextDecoder()
  const terminal = await pod.createCustomTerminal({
    cols: 200,
    rows: 50,
    onOutput: (data) => {
      buffer += decoder.decode(new Uint8Array(data))
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        try {
          const parsed = JSON.parse(line) as unknown
          if (
            Array.isArray(parsed) &&
            (parsed[0] === 'CHG' || parsed[0] === 'DEL') &&
            typeof parsed[1] === 'string' &&
            isSafePodRel(parsed[1])
          ) {
            schedule(parsed[1])
          }
        } catch {
          // READY等の非JSON行は無視
        }
      }
    }
  })
  const proc = pod.run(
    'node',
    ['/home/user/.browser-ide/poller.js', podDir],
    { terminal, cwd: '/home/user' }
  )
  // pkillで止めたときのrejectを未処理にしない
  void Promise.resolve(proc).catch(() => {})
  watcher = {
    podDir,
    cwd,
    stop: async () => {
      stopped = true
      if (timer != null) clearTimeout(timer)
      await podBash(pod, "pkill -f '[p]oller.js' || true", '/home/user')
      if (watcher?.podDir === podDir) watcher = null
    }
  }
}

// --- コマンド実行 ---

/** node/npm実行の直列化（Podとターミナル出力を共有するため）。 */
let runQueue: Promise<unknown> = Promise.resolve()
function serialize<T>(task: () => Promise<T>): Promise<T> {
  const result = runQueue.then(task, task)
  runQueue = result.catch(() => {})
  return result
}

function envArray(ctx: ExternalContext): string[] {
  // BrowserPod既定の環境変数（HOME / TERM等）を上書きするとnpmが
  // 起動に失敗する（実測: HOMEやTERMを含む複数envで
  // `node:https:` エラー）。既定と重なるキーは渡さず、
  // ユーザーがexportした変数だけを渡す
  const reserved = new Set([
    'HOME',
    'PWD',
    'OLDPWD',
    'USER',
    'TERM',
    'PATH',
    'SHELL',
    'LANG',
    'LC_ALL'
  ])
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(ctx.env)) {
    if (!reserved.has(key)) env[key] = value
  }
  if (!ctx.color) env.NO_COLOR = '1'
  return Object.entries(env).map(([key, value]) => `${key}=${value}`)
}

/** pkill -f用に、先頭1文字をブラケット化して自分自身にmatchさせない。 */
function pkillPattern(text: string): string {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return `[${escaped[0]}]${escaped.slice(1)}`
}

async function runInPod(
  ctx: ExternalContext,
  command: string,
  args: string[]
): Promise<number> {
  const firstBoot = !podBooted
  if (firstBoot) {
    ctx.writeErr(
      'BrowserPodを起動しています（初回はNode.jsランタイムのダウンロードに時間がかかります）…\n'
    )
  }
  const pod = await ensurePod()
  const podDir = podDirFor(ctx.cwd)
  await syncIn(pod, ctx.cwd, podDir)
  await ensureWatcher(pod, ctx.cwd, podDir)

  const decoder = new TextDecoder()
  const terminal = await pod.createCustomTerminal({
    cols: ctx.terminalSize?.()?.cols ?? 100,
    rows: ctx.terminalSize?.()?.rows ?? 30,
    onOutput: (buffer) => {
      const text = decoder.decode(new Uint8Array(buffer))
      if (ctx.stdin.kind === 'terminal' && ctx.writeRaw != null) {
        ctx.writeRaw(text)
      } else {
        ctx.write(text.replace(/\r\n/g, '\n'))
      }
    }
  })

  let interrupted = false
  ctx.attachProcess({
    writeStdin: () => {
      // createCustomTerminalに入力APIが無いため対話stdinは渡せない
    },
    closeStdin: () => {},
    interrupt: () => {
      interrupted = true
      const pattern = pkillPattern(
        args.length > 0 ? `${command} ${args[0]}` : command
      )
      void podBash(pod, `pkill -f ${shellQuote(pattern)} || true`, podDir)
    }
  })

  try {
    let code: number
    if (ctx.stdin.kind === 'bytes') {
      // パイプ/リダイレクト入力は一時ファイル経由で渡す
      const stdinPath = `/tmp/browser-ide-stdin-${Date.now()}`
      await writePodFile(pod, stdinPath, ctx.stdin.data)
      const script = `exec ${[command, ...args].map(shellQuote).join(' ')} < ${shellQuote(stdinPath)}`
      code = await pod.run('bash', ['-c', script], {
        terminal,
        cwd: podDir,
        env: envArray(ctx)
      })
    } else {
      code = await pod.run(command, args, {
        terminal,
        cwd: podDir,
        env: envArray(ctx)
      })
    }
    return interrupted ? 130 : code
  } catch (e) {
    if (interrupted) return 130
    const message = e instanceof Error ? e.message : String(e)
    const signal = /Killed by signal (\d+)/.exec(message)
    if (signal) return 128 + Number(signal[1])
    throw e
  } finally {
    ctx.attachProcess(null)
    await syncOut(pod, ctx.cwd, podDir).catch(() => {})
  }
}

export async function nodeCommandHandler(
  ctx: ExternalContext
): Promise<number> {
  const interactive =
    ctx.args.length === 0 ||
    ctx.args.includes('-i') ||
    ctx.args.includes('--interactive')
  if (interactive && ctx.stdin.kind === 'terminal') {
    return serialize(async () => {
      await openReplPanel(ctx.cwd)
      return 0
    })
  }
  return serialize(() => runInPod(ctx, 'node', ctx.args))
}

export async function npmCommandHandler(
  ctx: ExternalContext
): Promise<number> {
  return serialize(() => runInPod(ctx, 'npm', ctx.args))
}

// --- REPL（createDefaultTerminalで対話する） ---
//
// createCustomTerminalには入力APIが無いため、REPLはBrowserPodの
// xterm.jsターミナルをworkbench上のオーバーレイ要素に載せて対話する
// （Webview内DOMへはメインスレッドから触れないため）。

let replOverlay: HTMLDivElement | null = null
let replRunning = false

async function openReplPanel(cwd: string): Promise<void> {
  const pod = await ensurePod()
  const podDir = podDirFor(cwd)
  await syncIn(pod, cwd, podDir)
  await ensureWatcher(pod, cwd, podDir)

  if (replOverlay != null && replRunning) {
    replOverlay.style.display = 'flex'
    replOverlay.querySelector<HTMLElement>('#browser-ide-node-console')?.focus()
    return
  }
  // 前回REPLが終了していたら、古いターミナルを捨てて新規に起動する
  replOverlay?.remove()
  replOverlay = null
  const overlay = document.createElement('div')
  overlay.style.cssText = [
    'position:fixed',
    'inset:48px 24px 32px 24px',
    'z-index:10000',
    'display:flex',
    'flex-direction:column',
    'background:#1e1e1e',
    'border:1px solid #555',
    'border-radius:6px',
    'box-shadow:0 8px 32px rgba(0,0,0,.5)',
    'overflow:hidden'
  ].join(';')
  const header = document.createElement('div')
  header.style.cssText =
    'display:flex;justify-content:space-between;align-items:center;padding:6px 10px;color:#ccc;font-size:12px;background:#252526'
  const title = document.createElement('span')
  title.textContent = 'Node.js REPL'
  const credit = document.createElement('span')
  credit.innerHTML =
    'Powered by <a href="https://browserpod.io" target="_blank" rel="noreferrer" style="color:#4ec9b0">BrowserPod</a>'
  const close = document.createElement('button')
  close.textContent = '閉じる'
  close.style.cssText =
    'background:#3c3c3c;color:#ccc;border:1px solid #555;border-radius:4px;padding:2px 10px;cursor:pointer'
  close.onclick = () => {
    overlay.style.display = 'none'
  }
  const right = document.createElement('span')
  right.style.cssText = 'display:flex;gap:12px;align-items:center'
  right.append(credit, close)
  header.append(title, right)
  const consoleElement = document.createElement('div')
  consoleElement.id = 'browser-ide-node-console'
  consoleElement.style.cssText = 'flex:1;min-height:0'
  overlay.append(header, consoleElement)
  document.body.append(overlay)
  replOverlay = overlay

  const terminal = await pod.createDefaultTerminal(consoleElement)
  consoleElement.focus()
  replRunning = true
  // REPLは長生きするので、他のnode/npm実行を塞がないよう待たずに返す。
  // 終了時（Ctrl+C含む）に回収する。実行中の書き込みは監視が反映する
  void Promise.resolve(pod.run('node', [], { terminal, cwd: podDir }))
    .catch(() => {})
    .finally(async () => {
      replRunning = false
      await syncOut(pod, cwd, podDir).catch(() => {})
    })
}

// --- 拡張登録 ---

export function registerNodeExtension(api: typeof vscode): vscode.Disposable[] {
  const status = api.window.createStatusBarItem(
    api.StatusBarAlignment.Right,
    90
  )
  status.text = '$(terminal) Powered by BrowserPod'
  status.tooltip = 'Node.js実行はBrowserPodによるものです（https://browserpod.io）'
  status.command = 'browser-ide.node.openBrowserPod'
  onFirstBoot = () => status.show()
  if (podBooted) status.show()

  return [
    status,
    api.commands.registerCommand('browser-ide.node.openBrowserPod', () =>
      api.env.openExternal(api.Uri.parse('https://browserpod.io'))
    ),
    api.commands.registerCommand('browser-ide.node.repl', () =>
      serialize(async () => {
        const cwd =
          api.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/workspace'
        await openReplPanel(cwd)
      })
    ),
    registerExternalCommand({
      names: ['node'],
      helpLines: [
        '  node [script.js]     Node.js 22実行（引数なしでREPLパネル、BrowserPod）'
      ],
      handler: nodeCommandHandler
    }),
    registerExternalCommand({
      names: ['npm'],
      helpLines: [
        '  npm <command>        npm（install等、node_modulesはPod内に永続化）'
      ],
      handler: npmCommandHandler
    }),
    {
      dispose: () => {
        onFirstBoot = null
        void watcher?.stop()
        replOverlay?.remove()
        replOverlay = null
        replRunning = false
      }
    }
  ]
}

/** デバッグ情報用: Podの状態。 */
export function nodePodState(): string {
  return podBooted ? 'booted' : podPromise != null ? 'booting' : 'stopped'
}
