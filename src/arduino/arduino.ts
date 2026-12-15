// Arduino IDE機能（ATmega328P / Uno・Nanoのみ）。
//
// コンパイルは専用Worker（workers/arduino.worker.ts）でavr-gcc wasmを
// CDNから遅延ロードして行う。書き込みはWebSerial + STK500v1
// （Uno optiboot 115200bps / Nano旧ブートローダ 57600bps）。
import * as vscode from 'vscode'
import {
  ARDUINO_CDN_BASE,
  extractPrototypes,
  sketchIncludes
} from './arduino-assets'
import {
  ARDUINO_EXAMPLES,
  copyExampleToWorkspace,
  userLibraryExamples,
  type ArduinoExample
} from './arduino-examples'
import {
  collectUserLibraries,
  installLibraryByName,
  installLibraryFromZipFile,
  installedLibraries,
  removeLibrary,
  searchLibraries
} from './arduino-libs'
import {
  parsePlotLine,
  serialMonitorHtml,
  serialPlotterHtml
} from './arduino-serial-ui'
import type { ExternalContext } from '../shell/shell'
import { writeBytes, zenfsPromises } from '../core/vfs'
import arduinoWorkerUrl from '../workers/arduino.worker?worker&url'
import { createModuleWorker } from '../core/worker-blob'
import type {
  ArduinoCompileRequest,
  ArduinoCompileResponse
} from '../workers/arduino.worker'

const FLASH_LIMIT = 32256 // 32KB - optiboot
const SRAM_LIMIT = 2048

/** 新規スケッチの初期内容（setup/loopのみ）。Blinkはexample側にある。 */
export const EMPTY_SKETCH = `void setup() {
  // put your setup code here, to run once:
}

void loop() {
  // put your main code here, to run repeatedly:
}
`

// ---- スケッチ前処理 ----

/**
 * Arduino前処理の最小実装:
 * - Arduino.hが無ければ先頭へ自動include
 * - 関数定義からプロトタイプを生成してinclude直後へ挿入
 *   （setup/loop、既に宣言済みのもの、クラス内メソッド等は対象外）
 */
export function preprocessSketch(source: string): string {
  const hasArduinoH = /#\s*include\s*[<"]Arduino\.h[>"]/.test(source)
  const prototypes = extractPrototypes(source)
  let result = source
  if (!hasArduinoH) result = `#include <Arduino.h>\n${result}`
  if (prototypes.length > 0) {
    const lines = result.split('\n')
    let insertAt = 0
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*#\s*include/.test(lines[i])) insertAt = i + 1
      else if (lines[i].trim() !== '' && insertAt > 0) break
    }
    lines.splice(insertAt, 0, ...prototypes)
    result = lines.join('\n')
  }
  return result
}

export { sketchIncludes }

// ---- Intel HEX ----

export interface HexImage {
  /** アドレス→バイト列（連続区間） */
  data: Uint8Array
  startAddress: number
}

export function parseIntelHex(hex: string): HexImage {
  const bytes = new Map<number, number>()
  let base = 0
  let min = Infinity
  let max = -1
  for (const rawLine of hex.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line[0] !== ':' || line.length < 11) {
      throw new Error(`不正なIntel HEX行: ${line}`)
    }
    const count = parseInt(line.slice(1, 3), 16)
    const address = parseInt(line.slice(3, 7), 16)
    const type = parseInt(line.slice(7, 9), 16)
    const data: number[] = []
    let sum = 0
    for (let i = 0; i < count + 5; i++) {
      const byte = parseInt(line.slice(1 + i * 2, 3 + i * 2), 16)
      if (Number.isNaN(byte)) throw new Error(`不正なIntel HEX行: ${line}`)
      sum = (sum + byte) & 0xff
      if (i >= 4 && i < 4 + count) data.push(byte)
    }
    if (sum !== 0) throw new Error(`Intel HEXチェックサム不一致: ${line}`)
    if (type === 0x00) {
      data.forEach((byte, i) => {
        const addr = base + address + i
        bytes.set(addr, byte)
        min = Math.min(min, addr)
        max = Math.max(max, addr)
      })
    } else if (type === 0x01) {
      break
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) << 4
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) << 16
    }
  }
  if (max < 0) throw new Error('Intel HEXにデータがありません')
  const data = new Uint8Array(max - min + 1).fill(0xff)
  for (const [addr, byte] of bytes) data[addr - min] = byte
  return { data, startAddress: min }
}

// ---- STK500v1 ----

export interface StkTransport {
  write(data: Uint8Array): Promise<void>
  /** nバイト読み切る。タイムアウトでreject */
  readExact(n: number, timeoutMs: number): Promise<Uint8Array>
}

const STK_OK = 0x10
const STK_INSYNC = 0x14
const CRC_EOP = 0x20
const PAGE_SIZE = 128 // ATmega328Pフラッシュページ

async function stkCommand(
  transport: StkTransport,
  command: number[],
  responseBytes = 0,
  timeoutMs = 2000
): Promise<Uint8Array> {
  await transport.write(new Uint8Array([...command, CRC_EOP]))
  const head = await transport.readExact(1, timeoutMs)
  if (head[0] !== STK_INSYNC) {
    throw new Error(
      `STK500: 同期応答が不正です (0x${head[0].toString(16)})。ボードとボーレートを確認してください`
    )
  }
  const body =
    responseBytes > 0
      ? await transport.readExact(responseBytes, timeoutMs)
      : new Uint8Array(0)
  const tail = await transport.readExact(1, timeoutMs)
  if (tail[0] !== STK_OK) {
    throw new Error(`STK500: コマンド失敗 (0x${tail[0].toString(16)})`)
  }
  return body
}

export interface UploadProgress {
  phase: 'sync' | 'write' | 'verify' | 'done'
  done: number
  total: number
}

/**
 * STK500v1でフラッシュへ書き込み、読み戻してベリファイする。
 * transportを差し替えればモックで単体検証できる。
 */
export async function stk500Upload(
  transport: StkTransport,
  image: HexImage,
  onProgress: (p: UploadProgress) => void = () => {}
): Promise<void> {
  if (image.startAddress !== 0) {
    throw new Error('開始アドレスが0でないHEXは書き込めません')
  }
  if (image.data.length > FLASH_LIMIT) {
    throw new Error(
      `スケッチが大きすぎます: ${image.data.length}バイト > 上限${FLASH_LIMIT}バイト`
    )
  }
  onProgress({ phase: 'sync', done: 0, total: image.data.length })
  // 同期（ブートローダ起動直後は応答しないことがあるためリトライ）
  let synced = false
  for (let attempt = 0; attempt < 10 && !synced; attempt++) {
    try {
      await stkCommand(transport, [0x30], 0, 500)
      synced = true
    } catch {
      // 次のリトライへ
    }
  }
  if (!synced) {
    throw new Error(
      'ブートローダと同期できません。ボード選択（Uno 115200 / Nano旧 57600）と接続を確認してください'
    )
  }
  await stkCommand(transport, [0x50]) // ENTER_PROGMODE
  try {
    const total = image.data.length
    for (let offset = 0; offset < total; offset += PAGE_SIZE) {
      const page = image.data.subarray(
        offset,
        Math.min(offset + PAGE_SIZE, total)
      )
      const wordAddress = offset / 2
      await stkCommand(transport, [
        0x55,
        wordAddress & 0xff,
        (wordAddress >> 8) & 0xff
      ]) // LOAD_ADDRESS
      await stkCommand(transport, [
        0x64,
        (page.length >> 8) & 0xff,
        page.length & 0xff,
        0x46, // 'F' = flash
        ...page
      ]) // PROG_PAGE
      onProgress({
        phase: 'write',
        done: Math.min(offset + PAGE_SIZE, total),
        total
      })
    }
    for (let offset = 0; offset < total; offset += PAGE_SIZE) {
      const length = Math.min(PAGE_SIZE, total - offset)
      const wordAddress = offset / 2
      await stkCommand(transport, [
        0x55,
        wordAddress & 0xff,
        (wordAddress >> 8) & 0xff
      ])
      const readBack = await stkCommand(
        transport,
        [0x74, (length >> 8) & 0xff, length & 0xff, 0x46],
        length
      ) // READ_PAGE
      for (let i = 0; i < length; i++) {
        if (readBack[i] !== image.data[offset + i]) {
          throw new Error(
            `ベリファイ失敗: アドレス0x${(offset + i).toString(16)}`
          )
        }
      }
      onProgress({
        phase: 'verify',
        done: Math.min(offset + PAGE_SIZE, total),
        total
      })
    }
  } finally {
    await stkCommand(transport, [0x51]).catch(() => {}) // LEAVE_PROGMODE
  }
  onProgress({ phase: 'done', done: image.data.length, total: image.data.length })
}

// ---- WebSerial ----

/* eslint-disable @typescript-eslint/no-explicit-any */
type SerialPortLike = any

function serialApi(): any | null {
  return (navigator as any).serial ?? null
}

export function webSerialSupported(): boolean {
  return serialApi() != null
}

async function requestPort(): Promise<SerialPortLike> {
  const serial = serialApi()
  if (!serial) {
    throw new Error(
      'WebSerial非対応ブラウザです。Chrome / Edge（デスクトップ）で開いてください'
    )
  }
  return serial.requestPort()
}

/** SerialPortをStkTransportへ適合させる。 */
class SerialTransport implements StkTransport {
  private reader: any
  private writer: any
  private buffer: number[] = []
  private waiters: {
    n: number
    resolve: (data: Uint8Array) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
  }[] = []
  private closed = false
  onData: ((data: Uint8Array) => void) | null = null
  /** 物理切断・読み取りエラー時（セッション側の後始末用） */
  onClose: (() => void) | null = null

  constructor(private port: SerialPortLike) {}

  async open(baudRate: number): Promise<void> {
    await this.port.open({ baudRate })
    if (this.closed) {
      await this.port.close().catch(() => {})
      throw new Error('シリアルポートを閉じました')
    }
    this.writer = this.port.writable.getWriter()
    this.reader = this.port.readable.getReader()
    void this.pump()
  }

  private async pump(): Promise<void> {
    try {
      for (;;) {
        const { value, done } = await this.reader.read()
        if (done) break
        if (value && value.length > 0) {
          this.onData?.(value)
          // モニタ用途（onData有り）ではreadExactで消費されないため
          // バッファに溜めない。書き込み用途でも上限で古い分を捨てる
          if (this.onData == null) {
            this.buffer.push(...value)
            if (this.buffer.length > 1024 * 1024) {
              this.buffer.splice(0, this.buffer.length - 1024 * 1024)
            }
            this.flushWaiters()
          }
        }
      }
    } catch {
      // 切断等。waiterを解放し、セッション側へ通知する
    } finally {
      if (!this.closed) {
        for (const waiter of this.waiters) {
          clearTimeout(waiter.timer)
          waiter.reject(new Error('シリアルポートが切断されました'))
        }
        this.waiters = []
        this.onClose?.()
      }
    }
  }

  private flushWaiters(): void {
    while (this.waiters.length > 0 && this.buffer.length >= this.waiters[0].n) {
      const waiter = this.waiters.shift() as (typeof this.waiters)[number]
      clearTimeout(waiter.timer)
      waiter.resolve(new Uint8Array(this.buffer.splice(0, waiter.n)))
    }
  }

  async write(data: Uint8Array): Promise<void> {
    if (this.closed || this.writer == null) {
      throw new Error('シリアルポートに接続していません')
    }
    await this.writer.write(data)
  }

  readExact(n: number, timeoutMs: number): Promise<Uint8Array> {
    if (this.buffer.length >= n) {
      return Promise.resolve(new Uint8Array(this.buffer.splice(0, n)))
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        n,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter)
          reject(new Error('シリアル応答タイムアウト'))
        }, timeoutMs)
      }
      this.waiters.push(waiter)
    })
  }

  /** DTRトグルでボードをリセットし、ブートローダを起動させる。 */
  async resetBoard(): Promise<void> {
    await this.port.setSignals({ dataTerminalReady: false })
    await new Promise((r) => setTimeout(r, 100))
    this.buffer = []
    await this.port.setSignals({ dataTerminalReady: true })
    await new Promise((r) => setTimeout(r, 250))
    this.buffer = []
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('シリアルポートを閉じました'))
    }
    this.waiters = []
    // 以下はベストエフォートの後始末。既に閉じている等の失敗は無視する
    try {
      await this.reader?.cancel()
    } catch {}
    try {
      this.reader?.releaseLock()
    } catch {}
    try {
      this.writer?.releaseLock()
    } catch {}
    try {
      await this.port.close()
    } catch {}
  }
}

export type BoardKind = 'uno' | 'nano' | 'nano-old'

export function boardBaudRate(board: BoardKind): number {
  return board === 'nano-old' ? 57600 : 115200
}

function configuredBoard(): BoardKind {
  const value = vscode.workspace
    .getConfiguration('browser-ide.arduino')
    .get<string>('board', 'uno')
  return value === 'nano' || value === 'nano-old' ? value : 'uno'
}

// ---- コンパイル ----

export interface CompileResult {
  hex: string
  flashBytes: number
  sramBytes: number
  stderr: string[]
}

let nextCompileId = 1

// ライブラリオブジェクトキャッシュ（IndexedDB）。
// キーは「コンパイラ資産バージョン＋include順序＋スケッチ同フォルダの
// ローカルファイル＋ライブラリ全ファイル内容＋ソースパス」のSHA-256。
// 以前はライブラリ内容とソースパスだけだったため、avr-gcc/core資産の
// 更新後も古いオブジェクトを再利用し、また -I/build が優先される関係で
// ローカルヘッダ（config.h等）をincludeするライブラリソースが
// ローカルファイル変更に追従しなかった。
// ボードはUno/NanoともATmega328Pでコンパイル条件が同一のため、
// ボード設定変更では無効化しない。
const OBJECT_CACHE_DB = 'browser-ide-arduino-cache'
const OBJECT_CACHE_STORE = 'objects'
/** キャッシュ総量の上限（base64文字列長ベース）。超過分は古い順に削除 */
const OBJECT_CACHE_MAX_BYTES = 32 * 1024 * 1024
/** コンパイル条件（フラグ等）を変えたら上げる */
const OBJECT_CACHE_KEY_VERSION = 'v2'

interface CachedObjectEntry {
  data: string
  at: number
}

// 接続は1つだけ保持する（開くたびに閉じ忘れて接続が溜まるのを防ぐ）
let objectCacheDbPromise: Promise<IDBDatabase> | null = null
function openObjectCacheDb(): Promise<IDBDatabase> {
  objectCacheDbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(OBJECT_CACHE_DB, 1)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(OBJECT_CACHE_STORE)
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => {
        db.close()
        objectCacheDbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => {
      objectCacheDbPromise = null
      reject(request.error)
    }
  })
  return objectCacheDbPromise
}

async function sha256HexText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(text)
  )
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

interface ObjectCacheContext {
  files: Record<string, string>
  includeDirs: string[]
  localFiles: Record<string, string>
}

/**
 * ソースパス→キャッシュキーの対応を作る。ファイル群のダイジェストは
 * 1回だけ計算する（以前はソースごとに全ファイル分ハッシュしていた）。
 */
async function libraryCacheKeys(
  context: ObjectCacheContext,
  sourcePaths: string[]
): Promise<Map<string, string>> {
  const filesPart = Object.keys(context.files)
    .sort()
    .map((path) => `${path}\0${context.files[path]}`)
    .join('\0')
  const localPart = Object.keys(context.localFiles)
    .sort()
    .map((path) => `${path}\0${context.localFiles[path]}`)
    .join('\0')
  const contextDigest = await sha256HexText(
    [
      OBJECT_CACHE_KEY_VERSION,
      'atmega328p',
      ARDUINO_CDN_BASE,
      context.includeDirs.join('\0'),
      filesPart,
      localPart
    ].join('\0')
  )
  const keys = new Map<string, string>()
  for (const sourcePath of sourcePaths) {
    keys.set(
      sourcePath,
      await sha256HexText(`${contextDigest}\0${sourcePath}`)
    )
  }
  return keys
}

function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function readCachedObjects(
  userLibraries:
    | { files: Record<string, string>; includeDirs: string[]; sources: string[] }
    | undefined,
  localFiles: Record<string, string>
): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  if (userLibraries == null || userLibraries.sources.length === 0) return out
  try {
    const db = await openObjectCacheDb()
    const keys = await libraryCacheKeys(
      { files: userLibraries.files, includeDirs: userLibraries.includeDirs, localFiles },
      userLibraries.sources
    )
    for (const [sourcePath, key] of keys) {
      const value: unknown = await idbRequest(
        db.transaction(OBJECT_CACHE_STORE, 'readonly')
          .objectStore(OBJECT_CACHE_STORE)
          .get(key)
      ).catch(() => undefined)
      // 旧形式（base64文字列そのまま）も読めるようにする
      if (typeof value === 'string') out[sourcePath] = value
      else if (
        value != null &&
        typeof value === 'object' &&
        typeof (value as CachedObjectEntry).data === 'string'
      ) {
        out[sourcePath] = (value as CachedObjectEntry).data
      }
    }
  } catch {
    // キャッシュが読めなくてもコンパイルは続行する
  }
  return out
}

async function storeCompiledObjects(
  userLibraries:
    | { files: Record<string, string>; includeDirs: string[]; sources: string[] }
    | undefined,
  localFiles: Record<string, string>,
  compiled: Record<string, string>
): Promise<void> {
  if (userLibraries == null) return
  const entries = Object.entries(compiled)
  if (entries.length === 0) return
  try {
    const db = await openObjectCacheDb()
    const keys = await libraryCacheKeys(
      { files: userLibraries.files, includeDirs: userLibraries.includeDirs, localFiles },
      entries.map(([sourcePath]) => sourcePath)
    )
    const now = Date.now()
    for (const [sourcePath, data] of entries) {
      const key = keys.get(sourcePath)
      if (key == null) continue
      const entry: CachedObjectEntry = { data, at: now }
      await idbRequest(
        db.transaction(OBJECT_CACHE_STORE, 'readwrite')
          .objectStore(OBJECT_CACHE_STORE)
          .put(entry, key)
      ).catch(() => {})
    }
    await pruneObjectCache(db)
  } catch {
    // 保存失敗は無視する
  }
}

/** 総量が上限を超えたら古い順（旧形式は最古扱い）に削除する。 */
async function pruneObjectCache(db: IDBDatabase): Promise<void> {
  const store = db
    .transaction(OBJECT_CACHE_STORE, 'readonly')
    .objectStore(OBJECT_CACHE_STORE)
  const [keys, values] = await Promise.all([
    idbRequest(store.getAllKeys()),
    idbRequest(store.getAll())
  ])
  const sized = keys.map((key, i) => {
    const value: unknown = values[i]
    if (typeof value === 'string') return { key, size: value.length, at: 0 }
    if (value != null && typeof value === 'object') {
      const entry = value as Partial<CachedObjectEntry>
      return {
        key,
        size: typeof entry.data === 'string' ? entry.data.length : 0,
        at: typeof entry.at === 'number' ? entry.at : 0
      }
    }
    return { key, size: 0, at: 0 }
  })
  let total = sized.reduce((sum, entry) => sum + entry.size, 0)
  if (total <= OBJECT_CACHE_MAX_BYTES) return
  sized.sort((a, b) => a.at - b.at)
  const writeStore = db
    .transaction(OBJECT_CACHE_STORE, 'readwrite')
    .objectStore(OBJECT_CACHE_STORE)
  for (const entry of sized) {
    if (total <= OBJECT_CACHE_MAX_BYTES) break
    writeStore.delete(entry.key)
    total -= entry.size
  }
}

/** コンパイルは直列化する（Worker・オブジェクトキャッシュ・hex書き込みの競合防止）。 */
let compileTail: Promise<unknown> = Promise.resolve()
export function compileSketch(
  source: string,
  localFiles: Record<string, string>,
  onProgress: (message: string, percent?: number) => void = () => {}
): Promise<CompileResult> {
  const run = compileTail.then(
    () => compileSketchInner(source, localFiles, onProgress),
    () => compileSketchInner(source, localFiles, onProgress)
  )
  compileTail = run.catch(() => {})
  return run
}

async function compileSketchInner(
  source: string,
  localFiles: Record<string, string>,
  onProgress: (message: string, percent?: number) => void = () => {}
): Promise<CompileResult> {
  const includes = sketchIncludes(source)
  const userLibraries = await collectUserLibraries(
    includes,
    '/arduino-user-libraries'
  ).catch(() => undefined)
  if (userLibraries && userLibraries.names.length > 0) {
    onProgress(
      `ユーザーライブラリを使用: ${userLibraries.names.join(', ')}`
    )
  }
  const cachedObjects = await readCachedObjects(userLibraries, localFiles)
  const worker = createModuleWorker(arduinoWorkerUrl)
  const id = nextCompileId++
  return new Promise((resolve, reject) => {
    worker.addEventListener('message', (event: MessageEvent) => {
      const res = event.data as ArduinoCompileResponse
      if (res.id !== id) return
      if (res.type === 'progress') {
        onProgress(res.message, res.percent)
      } else if (res.type === 'done') {
        worker.terminate()
        void storeCompiledObjects(userLibraries, localFiles, res.compiledObjects)
        resolve({
          hex: res.hex,
          flashBytes: res.flashBytes,
          sramBytes: res.sramBytes,
          stderr: res.stderr
        })
      } else {
        worker.terminate()
        const detail = res.stderr.slice(-20).join('\n')
        reject(new Error(detail ? `${res.message}\n${detail}` : res.message))
      }
    })
    worker.addEventListener('error', (event) => {
      worker.terminate()
      reject(new Error(event.message || 'ArduinoコンパイルWorkerエラー'))
    })
    const req: ArduinoCompileRequest = {
      type: 'compile',
      id,
      source: preprocessSketch(source),
      localFiles,
      includes,
      userLibraries,
      cachedObjects
    }
    worker.postMessage(req)
  })
}

function resolvePath(cwd: string, path: string): string {
  if (path.startsWith('/')) return path
  if (path.startsWith('~/')) return `/home/user/${path.slice(2)}`
  return `${cwd.replace(/\/$/, '')}/${path.replace(/^\.\//, '')}`
}

async function readSketchWithLocalFiles(
  path: string
): Promise<{ source: string; localFiles: Record<string, string> }> {
  const source = await zenfsPromises.readFile(path, 'utf8')
  const dir = path.split('/').slice(0, -1).join('/') || '/'
  const localFiles: Record<string, string> = {}
  try {
    const entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    for (const entry of entries as any[]) {
      if (!entry.isFile()) continue
      if (!/\.(h|hpp|hh|cpp|c|ino)$/.test(entry.name)) continue
      if (`${dir}/${entry.name}` === path) continue
      try {
        localFiles[entry.name] = await zenfsPromises.readFile(
          `${dir}/${entry.name}`,
          'utf8'
        )
      } catch {
        // 読めないファイル1つで他のローカルファイルを失わない
      }
    }
  } catch {
    // 同フォルダが読めなくてもスケッチ単体で続行
  }
  return { source, localFiles }
}

function sizeReport(result: CompileResult): string {
  const flashPct = ((result.flashBytes / FLASH_LIMIT) * 100).toFixed(1)
  const sramPct = ((result.sramBytes / SRAM_LIMIT) * 100).toFixed(1)
  return [
    `フラッシュ: ${result.flashBytes} / ${FLASH_LIMIT} バイト (${flashPct}%)`,
    `SRAM（グローバル変数）: ${result.sramBytes} / ${SRAM_LIMIT} バイト (${sramPct}%)`
  ].join('\n')
}

async function compileFile(
  path: string,
  outputPath: string | null,
  log: (message: string) => void,
  onPercent?: (message: string, percent: number) => void
): Promise<{ result: CompileResult; hexPath: string }> {
  const { source, localFiles } = await readSketchWithLocalFiles(path)
  const result = await compileSketch(source, localFiles, (message, percent) => {
    log(percent != null ? `[${percent}%] ${message}` : message)
    if (percent != null) onPercent?.(message, percent)
  })
  for (const line of result.stderr) log(line)
  const hexPath =
    outputPath ?? path.replace(/\.(ino|cpp|c)$/, '') + '.hex'
  await writeBytes(hexPath, new TextEncoder().encode(result.hex))
  log(sizeReport(result))
  if (result.flashBytes > FLASH_LIMIT) {
    log(`警告: フラッシュ上限（${FLASH_LIMIT}バイト）を超えています`)
  }
  log(`生成: ${hexPath}`)
  return { result, hexPath }
}

// ---- 書き込み / シリアルセッション（モニタ・プロッタ・シェル共有） ----

async function uploadHex(
  hex: string,
  board: BoardKind,
  log: (message: string) => void
): Promise<void> {
  const image = parseIntelHex(hex)
  return withSerialOp(async () => {
  // Arduino IDEと同様、書き込み前にモニタ接続を切る
  await disconnectSerialInner()
  const port = await requestPort()
  const transport = new SerialTransport(port)
  try {
    await transport.open(boardBaudRate(board))
    log(`ポートを開きました（${boardBaudRate(board)}bps）。リセット中…`)
    await transport.resetBoard()
    await stk500Upload(transport, image, (p) => {
      if (p.phase === 'write' || p.phase === 'verify') {
        log(
          `${p.phase === 'write' ? '書き込み' : 'ベリファイ'}中… ${p.done}/${p.total}バイト`
        )
      }
    })
    log('書き込み完了（ベリファイOK）')
  } finally {
    await transport.close()
  }
  })
}

/**
 * シリアル接続は1セッションをモニタ／プロッタ／シェルの全消費者で
 * 共有する。受信テキストは登録された全リスナへ流れる。
 */
interface SerialSession {
  transport: SerialTransport
  baudRate: number
}

let serialSession: SerialSession | null = null
/**
 * 接続・切断・書き込みを直列化する。並行connectで片方が上書きされて
 * ポートが漏れたり、connect中にdisconnectしても接続が復活したりしない。
 */
let serialOpTail: Promise<unknown> = Promise.resolve()
function withSerialOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = serialOpTail.then(fn, fn)
  serialOpTail = run.catch(() => {})
  return run
}
const serialListeners = new Set<(text: string) => void>()
const serialStatusListeners = new Set<() => void>()

function notifySerialStatus(): void {
  for (const listener of serialStatusListeners) listener()
}

export function serialConnected(): boolean {
  return serialSession != null
}

export function connectSerial(baudRate: number): Promise<void> {
  return withSerialOp(() => connectSerialInner(baudRate))
}

async function connectSerialInner(baudRate: number): Promise<void> {
  if (serialSession != null) {
    if (serialSession.baudRate === baudRate) return
    await disconnectSerialInner()
  }
  const port = await requestPort()
  const transport = new SerialTransport(port)
  const decoder = new TextDecoder()
  transport.onData = (data) => {
    const text = decoder.decode(data, { stream: true })
    if (text === '') return
    for (const listener of serialListeners) listener(text)
  }
  transport.onClose = () => {
    if (serialSession?.transport === transport) {
      serialSession = null
      notifySerialStatus()
    }
  }
  try {
    await transport.open(baudRate)
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
  serialSession = { transport, baudRate }
  notifySerialStatus()
}

export function disconnectSerial(): Promise<void> {
  return withSerialOp(() => disconnectSerialInner())
}

async function disconnectSerialInner(): Promise<void> {
  const session = serialSession
  serialSession = null
  if (session != null) {
    await session.transport.close().catch(() => {})
    notifySerialStatus()
  }
}

/** 拡張無効化時の後片付け（従来名を維持）。 */
export async function stopSerialMonitor(): Promise<void> {
  await disconnectSerial()
}

async function sendSerialText(text: string): Promise<void> {
  if (serialSession == null) {
    throw new Error('シリアルポートに接続していません')
  }
  await serialSession.transport.write(new TextEncoder().encode(text))
}

/** シェル版モニタ: 共有セッションへ相乗りし、行入力を送信する。 */
async function startSerialMonitor(
  baudRate: number,
  onData: (text: string) => void,
  sendLine: () => Promise<string | null>
): Promise<void> {
  const wasConnected = serialSession != null
  await connectSerial(baudRate)
  serialListeners.add(onData)
  try {
    onData(
      `--- シリアルモニタ開始（${serialSession?.baudRate}bps、Ctrl+Cで終了）---\n`
    )
    for (;;) {
      const line = await sendLine()
      if (line == null) break
      await sendSerialText(`${line}\n`)
    }
  } finally {
    serialListeners.delete(onData)
    // 自分で接続した場合だけ切断する（パネル側の接続は残す）
    if (!wasConnected) await disconnectSerial()
    onData('--- シリアルモニタ終了 ---\n')
  }
}

// ---- シリアルモニタ / プロッタ パネル ----

let monitorPanel: vscode.WebviewPanel | null = null
let plotterPanel: vscode.WebviewPanel | null = null

function postSerialStatus(panel: vscode.WebviewPanel): void {
  void panel.webview.postMessage({
    type: 'status',
    connected: serialSession != null,
    baud: serialSession?.baudRate,
    text:
      serialSession != null
        ? `接続中（${serialSession.baudRate}bps）`
        : webSerialSupported()
          ? '未接続'
          : 'WebSerial非対応（Chrome / Edgeデスクトップで利用可能）'
  })
}

interface SerialPanelMessage {
  type?: string
  baud?: number
  text?: string
}

function wireSerialPanel(
  panel: vscode.WebviewPanel,
  kind: 'monitor' | 'plotter'
): void {
  let lineBuffer = ''
  const onData = (text: string): void => {
    if (kind === 'monitor') {
      void panel.webview.postMessage({ type: 'data', text })
      return
    }
    lineBuffer += text
    const lines = lineBuffer.split(/\r?\n/)
    lineBuffer = lines.pop() ?? ''
    for (const line of lines) {
      const points = parsePlotLine(line)
      if (points.length > 0) {
        void panel.webview.postMessage({ type: 'sample', points })
      }
    }
  }
  const onStatus = (): void => postSerialStatus(panel)
  serialListeners.add(onData)
  serialStatusListeners.add(onStatus)
  panel.onDidDispose(() => {
    serialListeners.delete(onData)
    serialStatusListeners.delete(onStatus)
    if (kind === 'monitor') monitorPanel = null
    else plotterPanel = null
  })
  panel.webview.onDidReceiveMessage((message: SerialPanelMessage) => {
    void (async () => {
      try {
        if (message.type === 'ready') {
          postSerialStatus(panel)
        } else if (message.type === 'connect') {
          await connectSerial(message.baud ?? 9600)
        } else if (message.type === 'disconnect') {
          await disconnectSerial()
        } else if (message.type === 'send' && message.text != null) {
          await sendSerialText(message.text)
        } else if (message.type === 'openPlotter') {
          arduinoPlotterCommand()
        } else if (message.type === 'openMonitor') {
          arduinoMonitorCommand()
        }
      } catch (error) {
        void vscode.window.showErrorMessage(
          error instanceof Error ? error.message : String(error)
        )
        postSerialStatus(panel)
      }
    })()
  })
}

export function arduinoMonitorCommand(): void {
  if (monitorPanel != null) {
    monitorPanel.reveal()
    return
  }
  const panel = vscode.window.createWebviewPanel(
    'browser-ide.arduinoSerialMonitor',
    'シリアルモニタ',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  )
  monitorPanel = panel
  panel.webview.html = serialMonitorHtml(webSerialSupported())
  wireSerialPanel(panel, 'monitor')
}

export function arduinoPlotterCommand(): void {
  if (plotterPanel != null) {
    plotterPanel.reveal()
    return
  }
  const panel = vscode.window.createWebviewPanel(
    'browser-ide.arduinoSerialPlotter',
    'シリアルプロッタ',
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  )
  plotterPanel = panel
  panel.webview.html = serialPlotterHtml(webSerialSupported())
  wireSerialPanel(panel, 'plotter')
}

// ---- VSCodeコマンド ----

function activeSketchPath(): string | null {
  const editor = vscode.window.activeTextEditor
  if (!editor) return null
  const path = editor.document.uri.path
  return /\.ino$/.test(path) ? path : null
}

/** 開いているタブ内の.ino一覧（重複排除）。 */
function openSketchPaths(): string[] {
  const paths = new Set<string>()
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input as { uri?: vscode.Uri } | undefined
      const path = input?.uri?.path
      if (path != null && /\.ino$/.test(path)) paths.add(path)
    }
  }
  return [...paths]
}

/** ディレクトリ配下の.inoを深さ制限付きで探す。 */
async function findSketches(
  root: string,
  maxDepth = 3
): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || out.length >= 50) return
    let entries
    try {
      entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries as { name: string; isDirectory(): boolean }[]) {
      if (['.git', 'node_modules'].includes(entry.name)) continue
      const path = `${dir.replace(/\/$/, '')}/${entry.name}`
      if (entry.isDirectory()) await walk(path, depth + 1)
      else if (/\.ino$/.test(entry.name)) out.push(path)
    }
  }
  await walk(root, 0)
  return out
}

/**
 * 書き込み・コンパイル対象スケッチを推測する。
 * アクティブな.ino → 開いているタブの.ino → ワークスペース内の.ino。
 * 複数候補がある場合だけ選択させる。
 */
async function pickSketchPath(): Promise<string | null> {
  const active = activeSketchPath()
  if (active) return active
  const open = openSketchPaths()
  if (open.length === 1) return open[0]
  if (open.length > 1) {
    return (
      (await vscode.window.showQuickPick(open, {
        title: '対象スケッチを選択（開いているタブ）'
      })) ?? null
    )
  }
  const found = await findSketches('/workspace')
  if (found.length === 1) return found[0]
  if (found.length > 1) {
    return (
      (await vscode.window.showQuickPick(found, {
        title: '対象スケッチを選択（ワークスペース内）'
      })) ?? null
    )
  }
  const input = await vscode.window.showInputBox({
    prompt: 'スケッチ（.ino）のパス',
    value: '/workspace/Blink/Blink.ino'
  })
  return input?.trim() || null
}

/** コンパイルを通知プログレスバー付きで実行する。 */
async function compileWithProgress(
  path: string,
  log: (message: string) => void
): Promise<{ result: CompileResult; hexPath: string }> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Arduinoコンパイル: ${path.split('/').pop()}`,
      cancellable: false
    },
    async (progress) => {
      let last = 0
      return compileFile(path, null, log, (message, percent) => {
        progress.report({
          message: `${message}（${percent}%）`,
          increment: Math.max(0, percent - last)
        })
        last = percent
      })
    }
  )
}

async function saveSketchDocument(path: string): Promise<void> {
  const doc = vscode.workspace.textDocuments.find(
    (d) => d.uri.path === path
  )
  if (doc?.isDirty) await doc.save()
}

export async function arduinoCompileCommand(): Promise<void> {
  const path = await pickSketchPath()
  if (!path) return
  const channel = vscode.window.createOutputChannel('Arduino')
  channel.show(true)
  try {
    await saveSketchDocument(path)
    await compileWithProgress(path, (m) => channel.appendLine(m))
    void vscode.window.showInformationMessage('Arduino: コンパイル完了')
  } catch (error) {
    channel.appendLine(error instanceof Error ? error.message : String(error))
    void vscode.window.showErrorMessage('Arduino: コンパイル失敗（出力パネル参照）')
  }
}

export async function arduinoUploadCommand(): Promise<void> {
  const path = await pickSketchPath()
  if (!path) return
  const channel = vscode.window.createOutputChannel('Arduino')
  channel.show(true)
  try {
    await saveSketchDocument(path)
    const { result } = await compileWithProgress(path, (m) =>
      channel.appendLine(m)
    )
    await uploadHex(result.hex, configuredBoard(), (m) =>
      channel.appendLine(m)
    )
    void vscode.window.showInformationMessage('Arduino: 書き込み完了')
  } catch (error) {
    channel.appendLine(error instanceof Error ? error.message : String(error))
    void vscode.window.showErrorMessage('Arduino: 書き込み失敗（出力パネル参照）')
  }
}

export async function arduinoNewSketchCommand(): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: 'スケッチ名',
    value: 'sketch'
  })
  if (!name?.trim()) return
  const dir = `/workspace/${name.trim()}`
  const path = `${dir}/${name.trim()}.ino`
  await zenfsPromises.mkdir(dir, { recursive: true })
  const exists = await zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
  if (!exists) await writeBytes(path, new TextEncoder().encode(EMPTY_SKETCH))
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path))
  await vscode.window.showTextDocument(doc)
}

/**
 * 「新規example」: 公式／同梱ライブラリ／インストール済み
 * ユーザーライブラリのexampleを一覧から選び、ワークスペースへ
 * コピーして開く。同名フォルダがある場合は連番を付ける。
 */
export async function arduinoNewExampleCommand(): Promise<void> {
  const userExamples = await userLibraryExamples()
  const all = [...ARDUINO_EXAMPLES, ...userExamples]
  type Item = vscode.QuickPickItem & { example?: ArduinoExample }
  const items: Item[] = []
  let lastSource = ''
  for (const example of all) {
    const group = example.category
      ? `${example.source} / ${example.category}`
      : example.source
    if (group !== lastSource) {
      items.push({ label: group, kind: vscode.QuickPickItemKind.Separator })
      lastSource = group
    }
    items.push({
      label: example.name,
      description: example.requiresLibrary
        ? `${example.description ?? ''}（要ライブラリ: ${example.requiresLibrary}）`
        : example.description,
      example
    })
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: '新規example: コピーして開くexampleを選択',
    placeHolder: '公式 / ライブラリ example'
  })
  const example = picked?.example
  if (example == null) return
  try {
    if (example.requiresLibrary != null) {
      const libs = await installedLibraries()
      const installed = libs.some(
        (lib) =>
          lib.name.toLowerCase() ===
          example.requiresLibrary?.toLowerCase()
      )
      if (!installed) {
        const action = await vscode.window.showWarningMessage(
          `このexampleには ${example.requiresLibrary} ライブラリが必要です。インストールしますか？`,
          { modal: true },
          'インストールして開く',
          'そのまま開く'
        )
        if (action == null) return
        if (action === 'インストールして開く') {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: `${example.requiresLibrary} をインストール中…`
            },
            () => installLibraryByName(example.requiresLibrary as string, () => {})
          )
        }
      }
    }
    const path = await copyExampleToWorkspace(example)
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path))
    await vscode.window.showTextDocument(doc)
    void vscode.window.showInformationMessage(
      `exampleをコピーしました: ${path}`
    )
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : String(error)
    )
  }
}

// ---- シェルコマンド ----

const ARDUINO_HELP = [
  '使い方:',
  '  arduino compile [sketch.ino] [-o <out.hex>]  省略時はcwd配下の.inoを推測',
  '  arduino upload [sketch.ino|file.hex] [--board uno|nano|nano-old]',
  '  arduino monitor [baud]',
  '  arduino new [名前]        空スケッチ（setup/loopのみ）を作成',
  '  arduino lib search <語>   公式索引からライブラリ検索',
  '  arduino lib install <名前|.zip>  ライブラリをインストール（依存も解決）',
  '  arduino lib list / remove <名前>  一覧 / 削除',
  '対応ボード: ATmega328P（Uno / Nano）。書き込み・モニタはWebSerial必須'
].join('\n')

/** シェル引数省略時: cwd配下の.inoが1つだけならそれを使う。 */
async function inferShellSketch(
  ctx: ExternalContext
): Promise<string | null> {
  const found = await findSketches(ctx.cwd)
  if (found.length === 1) {
    ctx.write(`対象スケッチを推測: ${found[0]}\n`)
    return found[0]
  }
  if (found.length === 0) {
    ctx.writeErr(
      `cwd配下に.inoがありません。スケッチを指定してください\n${ARDUINO_HELP}\n`
    )
  } else {
    ctx.writeErr(
      `cwd配下に.inoが複数あります。指定してください:\n${found.join('\n')}\n`
    )
  }
  return null
}

export async function arduinoCommandHandler(
  ctx: ExternalContext
): Promise<number> {
  const [sub, ...rest] = ctx.args
  const log = (m: string) => ctx.write(`${m}\n`)
  try {
    if (!sub || sub === 'help' || sub === '--help') {
      log(ARDUINO_HELP)
      return 0
    }
    if (sub === 'new') {
      const name = rest[0] ?? 'sketch'
      const path = resolvePath(ctx.cwd, `${name}/${name}.ino`)
      await zenfsPromises.mkdir(path.split('/').slice(0, -1).join('/'), {
        recursive: true
      })
      const exists = await zenfsPromises
        .stat(path)
        .then(() => true)
        .catch(() => false)
      if (exists) {
        ctx.writeErr(`既に存在します: ${path}\n`)
        return 1
      }
      await writeBytes(path, new TextEncoder().encode(EMPTY_SKETCH))
      log(`作成: ${path}`)
      return 0
    }
    if (sub === 'compile') {
      let file = rest.find((a) => !a.startsWith('-'))
      if (!file) {
        const inferred = await inferShellSketch(ctx)
        if (inferred == null) return 1
        file = inferred
      }
      const outIndex = rest.indexOf('-o')
      const output =
        outIndex >= 0 && rest[outIndex + 1]
          ? resolvePath(ctx.cwd, rest[outIndex + 1])
          : null
      await compileFile(resolvePath(ctx.cwd, file), output, log)
      return 0
    }
    if (sub === 'upload') {
      let file = rest.find((a) => !a.startsWith('-'))
      if (!file) {
        const inferred = await inferShellSketch(ctx)
        if (inferred == null) return 1
        file = inferred
      }
      let board = configuredBoard()
      const boardIndex = rest.indexOf('--board')
      if (boardIndex >= 0 && rest[boardIndex + 1]) {
        const value = rest[boardIndex + 1]
        if (value !== 'uno' && value !== 'nano' && value !== 'nano-old') {
          ctx.writeErr(`不明なボード: ${value}（uno|nano|nano-old）\n`)
          return 1
        }
        board = value
      }
      const path = resolvePath(ctx.cwd, file)
      let hex: string
      if (path.endsWith('.hex')) {
        hex = await zenfsPromises.readFile(path, 'utf8')
      } else {
        hex = (await compileFile(path, null, log)).result.hex
      }
      log('シリアルポートを選択してください…')
      await uploadHex(hex, board, log)
      return 0
    }
    if (sub === 'monitor') {
      const baud = Number(rest[0] ?? 9600)
      if (!Number.isFinite(baud) || baud <= 0) {
        ctx.writeErr(`不正なボーレート: ${rest[0]}\n`)
        return 1
      }
      // ターミナル入力行を送信、Ctrl+Cで終了
      let resolveLine: ((line: string | null) => void) | null = null
      let buffer = ''
      let interrupted = false
      ctx.attachProcess({
        writeStdin: (data) => {
          buffer += data
          const newline = buffer.indexOf('\n')
          if (newline >= 0 && resolveLine) {
            const line = buffer.slice(0, newline).replace(/\r$/, '')
            buffer = buffer.slice(newline + 1)
            const resolve = resolveLine
            resolveLine = null
            resolve(line)
          }
        },
        interrupt: () => {
          interrupted = true
          resolveLine?.(null)
          resolveLine = null
          void stopSerialMonitor()
        },
        closeStdin: () => {
          resolveLine?.(null)
          resolveLine = null
        }
      })
      try {
        await startSerialMonitor(
          baud,
          (text) => ctx.write(text.replace(/\n/g, '\r\n')),
          () =>
            interrupted
              ? Promise.resolve(null)
              : new Promise<string | null>((resolve) => {
                  resolveLine = resolve
                })
        )
      } finally {
        ctx.attachProcess(null)
      }
      return interrupted ? 130 : 0
    }
    if (sub === 'lib') {
      const [libSub, ...libRest] = rest
      if (libSub === 'search') {
        const query = libRest.join(' ')
        if (!query) {
          ctx.writeErr('検索語を指定してください\n')
          return 1
        }
        log('ライブラリ索引を取得中…（初回のみ約5.5MB）')
        const results = await searchLibraries(query, 15)
        if (results.length === 0) log('見つかりませんでした')
        for (const entry of results) {
          const archs = (entry.architectures ?? []).join(',')
          log(
            `${entry.name} ${entry.version} [${archs}] ${entry.sentence ?? ''}`
          )
        }
        return 0
      }
      if (libSub === 'install') {
        const target = libRest.join(' ')
        if (!target) {
          ctx.writeErr('ライブラリ名または.zipパスを指定してください\n')
          return 1
        }
        if (target.endsWith('.zip')) {
          await installLibraryFromZipFile(resolvePath(ctx.cwd, target), log)
        } else {
          await installLibraryByName(target, log)
        }
        return 0
      }
      if (libSub === 'list') {
        const libs = await installedLibraries()
        if (libs.length === 0) log('インストール済みライブラリはありません')
        for (const lib of libs) {
          log(`${lib.name} ${lib.version} [${lib.architectures.join(',')}]`)
        }
        return 0
      }
      if (libSub === 'remove') {
        const target = libRest.join(' ')
        if (!target) {
          ctx.writeErr('ライブラリ名を指定してください\n')
          return 1
        }
        if (await removeLibrary(target)) log(`削除: ${target}`)
        else {
          ctx.writeErr(`インストールされていません: ${target}\n`)
          return 1
        }
        return 0
      }
      ctx.writeErr(`不明なlibサブコマンド: ${libSub ?? ''}\n${ARDUINO_HELP}\n`)
      return 1
    }
    ctx.writeErr(`不明なサブコマンド: ${sub}\n${ARDUINO_HELP}\n`)
    return 1
  } catch (error) {
    ctx.writeErr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

// ---- アクティビティバーのArduinoビュー ----

export const BOARD_LABELS: Record<BoardKind, string> = {
  uno: 'Arduino Uno（ATmega328P）',
  nano: 'Arduino Nano（ATmega328P）',
  'nano-old': 'Arduino Nano 旧ブートローダ（ATmega328P）'
}

interface ArduinoTreeItem {
  label: string
  description?: string
  tooltip?: string
  icon: string
  command?: string
}

class ArduinoViewProvider
  implements vscode.TreeDataProvider<ArduinoTreeItem>
{
  private readonly emitter = new vscode.EventEmitter<
    ArduinoTreeItem | undefined
  >()
  readonly onDidChangeTreeData = this.emitter.event
  private grantedPorts: number | null = null

  refresh(): void {
    void this.updatePortStatus()
    this.emitter.fire(undefined)
  }

  private async updatePortStatus(): Promise<void> {
    const serial = serialApi()
    if (!serial?.getPorts) {
      this.grantedPorts = null
      return
    }
    try {
      const ports = await serial.getPorts()
      const count = Array.isArray(ports) ? ports.length : 0
      if (count !== this.grantedPorts) {
        this.grantedPorts = count
        this.emitter.fire(undefined)
      }
    } catch {
      this.grantedPorts = null
    }
  }

  getTreeItem(item: ArduinoTreeItem): vscode.TreeItem {
    const treeItem = new vscode.TreeItem(item.label)
    treeItem.description = item.description
    treeItem.tooltip = item.tooltip ?? item.label
    treeItem.iconPath = new vscode.ThemeIcon(item.icon)
    if (item.command) {
      treeItem.command = { command: item.command, title: item.label }
    }
    return treeItem
  }

  getChildren(): ArduinoTreeItem[] {
    const board = configuredBoard()
    const supported = webSerialSupported()
    const portDescription = !supported
      ? 'WebSerial非対応（Chrome / Edgeデスクトップで利用可能）'
      : serialSession != null
        ? `シリアル接続中（${serialSession.baudRate}bps）`
        : this.grantedPorts == null
          ? '未確認（更新ボタンで再確認）'
          : this.grantedPorts > 0
            ? `許可済みポート ${this.grantedPorts} 件`
            : '未接続（書き込み/モニタ時に選択）'
    return [
      {
        label: 'ボード',
        description: `${BOARD_LABELS[board]} / ${boardBaudRate(board)}bps`,
        tooltip: 'クリックしてボードを変更（設定 browser-ide.arduino.board）',
        icon: 'circuit-board',
        command: 'browser-ide.arduino.selectBoard'
      },
      {
        label: 'ポート',
        description: portDescription,
        tooltip: supported
          ? 'WebSerialの接続状態。クリックで再確認'
          : 'このブラウザはWebSerialに対応していません。Chrome / Edge（デスクトップ）で開いてください',
        icon: 'plug',
        command: 'browser-ide.arduino.refreshView'
      },
      {
        label: '新規スケッチ',
        description: 'setup/loopのみ',
        icon: 'new-file',
        command: 'browser-ide.arduino.newSketch'
      },
      {
        label: '新規example',
        description: '公式 / ライブラリ',
        icon: 'book',
        command: 'browser-ide.arduino.newExample'
      },
      {
        label: 'スケッチをコンパイル',
        description: '開いている.ino',
        icon: 'play',
        command: 'browser-ide.arduino.compile'
      },
      {
        label: 'ボードへ書き込み',
        description: supported ? undefined : 'WebSerial必須',
        icon: 'cloud-upload',
        command: 'browser-ide.arduino.upload'
      },
      {
        label: 'ライブラリマネージャ',
        description: '検索・インストール・削除',
        icon: 'library',
        command: 'browser-ide.arduino.libraryManager'
      },
      {
        label: 'シリアルモニタ',
        description: supported ? undefined : 'WebSerial必須',
        icon: 'terminal',
        command: 'browser-ide.arduino.monitor'
      },
      {
        label: 'シリアルプロッタ',
        description: supported ? undefined : 'WebSerial必須',
        icon: 'graph-line',
        command: 'browser-ide.arduino.plotter'
      }
    ]
  }
}

export async function arduinoSelectBoardCommand(): Promise<void> {
  const current = configuredBoard()
  const picked = await vscode.window.showQuickPick(
    (Object.keys(BOARD_LABELS) as BoardKind[]).map((board) => ({
      label: BOARD_LABELS[board],
      description: `${boardBaudRate(board)}bps${board === current ? '（現在）' : ''}`,
      board
    })),
    { placeHolder: '書き込み先ボードを選択（ATmega328Pのみ）' }
  )
  if (!picked) return
  await vscode.workspace
    .getConfiguration('browser-ide.arduino')
    .update('board', picked.board, vscode.ConfigurationTarget.Global)
}

/** ライブラリマネージャUI（検索→インストール、一覧→削除、zipインポート）。 */
export async function arduinoLibraryManagerCommand(): Promise<void> {
  const action = await vscode.window.showQuickPick(
    [
      { label: '$(search) ライブラリを検索してインストール', id: 'search' },
      { label: '$(list-unordered) インストール済み一覧 / 削除', id: 'list' },
      { label: '$(file-zip) .zipファイルからインポート', id: 'zip' }
    ],
    { placeHolder: 'Arduinoライブラリマネージャ' }
  )
  if (!action) return
  const log = (message: string): void => {
    void vscode.window.showInformationMessage(message)
  }
  try {
    if (action.id === 'search') {
      const query = await vscode.window.showInputBox({
        prompt: 'ライブラリ名で検索（公式索引、初回のみ約5.5MB取得）',
        placeHolder: '例: ArduinoJson'
      })
      if (!query) return
      const results = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ライブラリ索引を検索中…'
        },
        () => searchLibraries(query, 50)
      )
      if (results.length === 0) {
        void vscode.window.showWarningMessage('見つかりませんでした')
        return
      }
      const picked = await vscode.window.showQuickPick(
        results.map((entry) => ({
          label: entry.name,
          description: `${entry.version} [${(entry.architectures ?? []).join(',')}]`,
          detail: entry.sentence,
          entry
        })),
        { placeHolder: 'インストールするライブラリを選択' }
      )
      if (!picked) return
      const installed = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `${picked.entry.name} をインストール中…`
        },
        () => installLibraryByName(picked.entry.name, () => {})
      )
      log(
        `インストール完了: ${installed.name} ${installed.version}。#includeしてコンパイルできます`
      )
    } else if (action.id === 'list') {
      const libs = await installedLibraries()
      if (libs.length === 0) {
        void vscode.window.showInformationMessage(
          'インストール済みライブラリはありません'
        )
        return
      }
      const picked = await vscode.window.showQuickPick(
        libs.map((lib) => ({
          label: lib.name,
          description: `${lib.version} [${lib.architectures.join(',')}]`,
          detail: '選択すると削除確認を表示します',
          lib
        })),
        { placeHolder: 'インストール済みライブラリ（選択で削除）' }
      )
      if (!picked) return
      const confirm = await vscode.window.showWarningMessage(
        `${picked.lib.name} ${picked.lib.version} を削除しますか？`,
        { modal: true },
        '削除'
      )
      if (confirm !== '削除') return
      await removeLibrary(picked.lib.name)
      log(`削除しました: ${picked.lib.name}`)
    } else {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { 'Arduinoライブラリzip': ['zip'] },
        openLabel: 'インポート'
      })
      const uri = uris?.[0]
      if (!uri) return
      const installed = await installLibraryFromZipFile(uri.path, () => {})
      log(`インポート完了: ${installed.name} ${installed.version}`)
    }
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : String(error)
    )
  }
}

/** Arduinoビューを登録する。拡張無効化時はdisposeでビューごと消える。 */
export function registerArduinoView(
  api: typeof vscode
): vscode.Disposable[] {
  const provider = new ArduinoViewProvider()
  const disposables: vscode.Disposable[] = [
    api.window.registerTreeDataProvider('browser-ide.arduinoView', provider),
    api.commands.registerCommand('browser-ide.arduino.selectBoard', () =>
      arduinoSelectBoardCommand()
    ),
    api.commands.registerCommand('browser-ide.arduino.refreshView', () =>
      provider.refresh()
    ),
    api.commands.registerCommand(
      'browser-ide.arduino.libraryManager',
      () => arduinoLibraryManagerCommand()
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('browser-ide.arduino')) {
        provider.refresh()
      }
    })
  ]
  const serial = serialApi()
  if (serial?.addEventListener) {
    const onChange = (): void => provider.refresh()
    serial.addEventListener('connect', onChange)
    serial.addEventListener('disconnect', onChange)
    disposables.push({
      dispose: () => {
        serial.removeEventListener?.('connect', onChange)
        serial.removeEventListener?.('disconnect', onChange)
      }
    })
  }
  provider.refresh()
  return disposables
}
