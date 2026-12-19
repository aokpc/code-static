// Arduino IDE機能（ATmega328P / Uno・Nanoのみ）。
//
// コンパイルは専用Worker（workers/arduino.worker.ts）でavr-gcc wasmを
// CDNから遅延ロードして行う。書き込みはWebSerial + STK500v1
// （Uno optiboot 115200bps / Nano旧ブートローダ 57600bps）。
import { currentLocale, t } from '../i18n'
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
import { ensureEmptyDiagram } from './diagram-seed'
import { DEFAULT_DIAGRAM } from './emulator-core'
import { emulatorPanelHtml } from './emulator-view'
import { loadElementsScript } from './part-catalog'
import type { ExternalContext } from '../shell/shell'
import { writeBytes, zenfsPromises } from '../core/vfs'
import arduinoWorkerUrl from '../workers/arduino.worker?worker&url'
import emulatorWorkerUrl from '../workers/emulator.worker?worker&url'
import { createModuleWorker } from '../core/worker-blob'
import { registerArduinoSimEndpoint } from '../serial/arduino-sim'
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
      throw new Error(t('arduino.badHexLine', { line }))
    }
    const count = parseInt(line.slice(1, 3), 16)
    const address = parseInt(line.slice(3, 7), 16)
    const type = parseInt(line.slice(7, 9), 16)
    const data: number[] = []
    let sum = 0
    for (let i = 0; i < count + 5; i++) {
      const byte = parseInt(line.slice(1 + i * 2, 3 + i * 2), 16)
      if (Number.isNaN(byte)) throw new Error(t('arduino.badHexLine', { line }))
      sum = (sum + byte) & 0xff
      if (i >= 4 && i < 4 + count) data.push(byte)
    }
    if (sum !== 0) throw new Error(t('arduino.hexChecksum', { line }))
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
  if (max < 0) throw new Error(t('arduino.hexEmpty'))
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
      t('arduino.stkSync', { code: head[0].toString(16) })
    )
  }
  const body =
    responseBytes > 0
      ? await transport.readExact(responseBytes, timeoutMs)
      : new Uint8Array(0)
  const tail = await transport.readExact(1, timeoutMs)
  if (tail[0] !== STK_OK) {
    throw new Error(t('arduino.stkFailed', { code: tail[0].toString(16) }))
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
    throw new Error(t('arduino.hexNonZeroStart'))
  }
  if (image.data.length > FLASH_LIMIT) {
    throw new Error(
      t('arduino.sketchTooLarge', { bytes: image.data.length, limit: FLASH_LIMIT })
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
      t('arduino.syncFailed')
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
            t('arduino.verifyFailed', { address: (offset + i).toString(16) })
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
      t('arduino.webSerialUnsupported')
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
      throw new Error(t('arduino.portClosed'))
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
          waiter.reject(new Error(t('arduino.portDisconnected')))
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
      throw new Error(t('arduino.portNotConnected'))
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
          reject(new Error(t('arduino.serialTimeout')))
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
      waiter.reject(new Error(t('arduino.portClosed')))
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
    .getConfiguration('code-static.arduino')
    .get<string>('board', 'uno')
  return value === 'nano' || value === 'nano-old' ? value : 'uno'
}

// ---- コンパイル ----

// 出力チャンネルは1つだけ保持して使い回す（コンパイルのたびに
// 同名チャンネルが増え続けるのを防ぐ）。古い出力は消さず追記する
// （従来も各チャンネルに残っていたため、履歴として残す意図に合わせる）
let arduinoOutputChannel: vscode.OutputChannel | null = null
function arduinoChannel(): vscode.OutputChannel {
  arduinoOutputChannel ??= vscode.window.createOutputChannel('Arduino')
  return arduinoOutputChannel
}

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
const OBJECT_CACHE_DB = 'code-static-arduino-cache'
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
      t('arduino.usingUserLibs', { names: userLibraries.names.join(', ') })
    )
  }
  const cachedObjects = await readCachedObjects(userLibraries, localFiles)
  // SafariではコンパイルWorkerが無応答のまま止まることがある
  // （50%＝スケッチのcc1plus段階で報告。Chromeでは再現しない）。
  // 進捗・ログが一定時間途絶えたらWorkerを破棄して1回だけ再試行する
  for (let attempt = 1; ; attempt++) {
    try {
      return await compileInWorker(
        source,
        localFiles,
        includes,
        userLibraries,
        cachedObjects,
        onProgress,
        attempt
      )
    } catch (error) {
      if (attempt >= 2 || !(error instanceof CompileStalledError)) throw error
      onProgress(t('arduino.compileRetry'))
    }
  }
}

class CompileStalledError extends Error {}

/**
 * Workerからの進捗・ログが途絶えたら停止とみなすまでの時間。
 * Workerは非同期段階で15秒ごとにハートビートログを出すため、
 * 取得・インスタンス化が長引いても誤検知しない。同期実行
 * （callMain）中はハートビートも止まるので、その停止を拾う。
 */
const COMPILE_STALL_TIMEOUT_MS = 60_000

function compileInWorker(
  source: string,
  localFiles: Record<string, string>,
  includes: string[],
  userLibraries: Awaited<ReturnType<typeof collectUserLibraries>> | undefined,
  cachedObjects: Record<string, string> | undefined,
  onProgress: (message: string, percent?: number) => void,
  attempt: number
): Promise<CompileResult> {
  const worker = createModuleWorker(arduinoWorkerUrl, 'arduino')
  const id = nextCompileId++
  onProgress(t('arduino.compileWorkerStart', { attempt }))
  return new Promise((resolve, reject) => {
    let settled = false
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (stallTimer != null) clearTimeout(stallTimer)
      worker.terminate()
      fn()
    }
    const armStallTimer = (): void => {
      if (stallTimer != null) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        onProgress(
          t('arduino.compileStalled', {
            seconds: COMPILE_STALL_TIMEOUT_MS / 1000
          })
        )
        finish(() =>
          reject(new CompileStalledError(t('arduino.compileStalledShort')))
        )
      }, COMPILE_STALL_TIMEOUT_MS)
    }
    armStallTimer()
    worker.addEventListener('message', (event: MessageEvent) => {
      const res = event.data as ArduinoCompileResponse
      if (res.id !== id || settled) return
      armStallTimer()
      if (res.type === 'progress') {
        onProgress(res.message, res.percent)
      } else if (res.type === 'log') {
        onProgress(res.message)
      } else if (res.type === 'done') {
        finish(() => {
          void storeCompiledObjects(
            userLibraries,
            localFiles,
            res.compiledObjects
          )
          resolve({
            hex: res.hex,
            flashBytes: res.flashBytes,
            sramBytes: res.sramBytes,
            stderr: res.stderr
          })
        })
      } else {
        finish(() => {
          const detail = res.stderr.slice(-20).join('\n')
          reject(new Error(detail ? `${res.message}\n${detail}` : res.message))
        })
      }
    })
    worker.addEventListener('error', (event) => {
      finish(() =>
        reject(new Error(event.message || t('arduino.workerError')))
      )
    })
    const req: ArduinoCompileRequest = {
      type: 'compile',
      id,
      locale: currentLocale(),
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
    t('arduino.flashUsage', {
      bytes: result.flashBytes,
      limit: FLASH_LIMIT,
      pct: flashPct
    }),
    t('arduino.sramUsage', {
      bytes: result.sramBytes,
      limit: SRAM_LIMIT,
      pct: sramPct
    })
  ].join('\n')
}

async function compileFile(
  path: string,
  outputPath: string | null,
  log: (message: string) => void,
  onPercent?: (message: string, percent: number) => void,
  mirrorToChannel = false
): Promise<{ result: CompileResult; hexPath: string }> {
  const { source, localFiles } = await readSketchWithLocalFiles(path)
  // 詳細ログは実行経路によらずArduino出力チャンネルにも残す
  // （シェル実行時はターミナルと出力チャンネルの両方に出る）
  const writeLog = mirrorToChannel
    ? (message: string) => {
        log(message)
        arduinoChannel().appendLine(message)
      }
    : log
  const result = await compileSketch(source, localFiles, (message, percent) => {
    writeLog(percent != null ? `[${percent}%] ${message}` : message)
    if (percent != null) onPercent?.(message, percent)
  })
  for (const line of result.stderr) writeLog(line)
  const hexPath =
    outputPath ?? path.replace(/\.(ino|cpp|c)$/, '') + '.hex'
  await writeBytes(hexPath, new TextEncoder().encode(result.hex))
  writeLog(sizeReport(result))
  if (result.flashBytes > FLASH_LIMIT) {
    writeLog(t('arduino.flashOver', { limit: FLASH_LIMIT }))
  }
  writeLog(t('arduino.generated', { path: hexPath }))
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
    log(t('arduino.portOpened', { baud: boardBaudRate(board) }))
    await transport.resetBoard()
    await stk500Upload(transport, image, (p) => {
      if (p.phase === 'write' || p.phase === 'verify') {
        log(
          t('arduino.progress', {
            phase: p.phase === 'write' ? t('arduino.writing') : t('arduino.verifying'),
            done: p.done,
            total: p.total
          })
        )
      }
    })
    log(t('arduino.uploadDone'))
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
  if (serialSession != null) {
    await serialSession.transport.write(new TextEncoder().encode(text))
    return
  }
  // 物理ポートが無い場合はエミュレーターへ送る（モニタ／プロッタ／
  // シェルの入力をそのままスケッチのSerial入力にできる）
  if (sendEmulatorSerial(text)) return
  throw new Error(t('arduino.portNotConnected'))
}

/** シェル版モニタ: 共有セッションへ相乗りし、行入力を送信する。 */
async function startSerialMonitor(
  baudRate: number,
  onData: (text: string) => void,
  sendLine: () => Promise<string | null>
): Promise<void> {
  const wasConnected = serialSession != null
  const viaEmulator = serialSession == null && emulatorReady()
  if (!viaEmulator) await connectSerial(baudRate)
  serialListeners.add(onData)
  try {
    onData(
      viaEmulator
        ? t('arduino.emulator.monitorStart')
        : t('arduino.monitorStart', { baud: serialSession?.baudRate ?? '' })
    )
    for (;;) {
      const line = await sendLine()
      if (line == null) break
      await sendSerialText(`${line}\n`)
    }
  } finally {
    serialListeners.delete(onData)
    // 自分で接続した場合だけ切断する（パネル側の接続は残す。
    // エミュレーター経由の場合もエミュレーターは止めない）
    if (!wasConnected && !viaEmulator) await disconnectSerial()
    onData(t('arduino.monitorEnd'))
  }
}

// ---- シリアルモニタ / プロッタ パネル ----

let monitorPanel: vscode.WebviewPanel | null = null
let plotterPanel: vscode.WebviewPanel | null = null

function postSerialStatus(panel: vscode.WebviewPanel): void {
  const viaEmulator = serialSession == null && emulatorReady()
  void panel.webview.postMessage({
    type: 'status',
    connected: serialSession != null || viaEmulator,
    baud: serialSession?.baudRate,
    text:
      serialSession != null
        ? t('arduino.connectedBaud', { baud: serialSession.baudRate })
        : viaEmulator
          ? t('arduino.emulator.serialConnected')
          : webSerialSupported()
            ? t('arduino.notConnected')
            : t('arduino.webSerialUnsupportedShort')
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
          // エミュレーター実行中は物理ポートへ接続し直さない
          // （出力中継は既に流れている。物理接続はエミュレーターを
          // 閉じてから）
          if (!emulatorReady()) await connectSerial(message.baud ?? 9600)
          postSerialStatus(panel)
        } else if (message.type === 'disconnect') {
          if (serialSession != null) await disconnectSerial()
          else emulatorControl('stop')
          postSerialStatus(panel)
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
    'code-static.arduinoSerialMonitor',
    t('arduino.serialMonitor'),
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
    'code-static.arduinoSerialPlotter',
    t('arduino.serialPlotter'),
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  )
  plotterPanel = panel
  panel.webview.html = serialPlotterHtml(webSerialSupported())
  wireSerialPanel(panel, 'plotter')
}
// ---- エミュレーター（IDE内蔵） ----
//
// 方針転換（2026-12-16、ユーザー指示）: CircuitJS1の利用をやめ、
// 別オリジン配信だった avr-circuit-emu（GitHubリポジトリは凍結）
// をIDE本体へ組み込んだ。実行は avr8js（MIT、実行時にCDN遅延
// 取得＋SHA-256照合）を専用Worker（workers/emulator.worker.ts）で
// 回し、表示は部品ビュー＋配線表示のみで、配線は接続先ピンの
// H/Lに応じて光る（emulator-core.ts / emulator-view.ts）。
//
// - 回路データはスケッチ同フォルダの diagram.json（Wokwi形式の
//   部品図）優先、無ければ既定図（pin13→抵抗→LED）。
//   circuit.txt（CircuitJS1回路テキスト）は廃止し、あれば
//   その旨をログへ出して既定図で続行する
// - シリアル出力は共有シリアルリスナへ流し、既存のシリアル
//   モニタ／プロッタ／シェルモニタでそのまま表示する。入力は
//   物理ポート未接続時にモニタ等からエミュレーターへ送る。
//   pyserial シムの arduinosim:// も同じ Serial 入出力へ接続する
//   （端点登録は src/serial/arduino-sim.ts 経由）
// - 設定 code-static.arduino.emulatorUrl は廃止した（既存設定は
//   無視される）

interface EmulatorSession {
  panel: vscode.WebviewPanel
  worker: Worker
  /** Webviewからreadyを受けたか（diagram投入の前提） */
  viewReady: boolean
  running: boolean
  loaded: boolean
  /** Workerから受けた図（部品ビュー投入用） */
  diagram: unknown
  sketchPath: string | null
  decoder: TextDecoder
  loadSeq: number
  pendingLoads: Map<
    number,
    { resolve: () => void; reject: (error: Error) => void }
  >
}

let emulatorSession: EmulatorSession | null = null
const emulatorStateListeners = new Set<() => void>()

function notifyEmulatorState(): void {
  for (const listener of emulatorStateListeners) listener()
  // シリアルモニタ／プロッタのステータス表示も追従させる
  notifySerialStatus()
}

function emulatorReady(): boolean {
  return emulatorSession?.loaded === true
}

function postEmulatorViewState(
  session: EmulatorSession,
  snapshot: unknown
): void {
  if (!session.viewReady) return
  void session.panel.webview.postMessage({
    type: 'state',
    running: session.running,
    status: session.running
      ? t('arduino.emulator.running')
      : t('arduino.emulator.stopped'),
    snapshot
  })
}

function postEmulatorDiagram(session: EmulatorSession): void {
  if (!session.viewReady || session.diagram == null) return
  void session.panel.webview.postMessage({
    type: 'diagram',
    diagram: session.diagram
  })
}

async function loadIntoEmulator(
  session: EmulatorSession,
  hex: string,
  diagram: unknown
): Promise<void> {
  const id = ++session.loadSeq
  await new Promise<void>((resolve, reject) => {
    session.pendingLoads.set(id, { resolve, reject })
    session.worker.postMessage({
      type: 'load',
      id,
      hex,
      diagram,
      locale: currentLocale()
    })
  })
  notifyEmulatorState()
}

function emulatorControl(action: 'run' | 'stop' | 'reset'): void {
  emulatorSession?.worker.postMessage({ type: 'control', action })
}

/** モニタ等からのシリアル入力をエミュレーターへ。送れたらtrue。 */
function sendEmulatorSerial(text: string): boolean {
  return sendEmulatorSerialBytes(new TextEncoder().encode(text))
}

function sendEmulatorSerialBytes(data: Uint8Array): boolean {
  if (!emulatorReady() || emulatorSession == null) return false
  emulatorSession.worker.postMessage({
    type: 'serialInput',
    data: [...data]
  })
  return true
}

// pyserial シムの arduinosim:// 用端点。スケッチ読み込み済みの
// ときだけ open でき、Serial 出力バイトを購読者へそのまま流す
// （シリアルモニタ等のテキストリスナとは別系統で併存する）。
const emulatorSerialByteListeners =
  new Set<(data: Uint8Array) => void>()
const emulatorCloseListeners = new Set<() => void>()

registerArduinoSimEndpoint({
  isReady: () => emulatorReady(),
  write: (data) => sendEmulatorSerialBytes(data),
  subscribe: (onData) => {
    emulatorSerialByteListeners.add(onData)
    return () => {
      emulatorSerialByteListeners.delete(onData)
    }
  },
  subscribeClose: (onClose) => {
    emulatorCloseListeners.add(onClose)
    return () => {
      emulatorCloseListeners.delete(onClose)
    }
  }
})

interface EmulatorPanelMessage {
  type?: string
  action?: string
  id?: string
  pressed?: boolean
  ratio?: number
  message?: string
}

interface EmulatorWorkerMessage {
  type?: string
  id?: number
  running?: boolean
  loaded?: boolean
  snapshot?: unknown
  diagram?: unknown
  warnings?: string[]
  data?: number[]
  message?: string
}

function openEmulatorPanel(): EmulatorSession {
  if (emulatorSession != null) {
    emulatorSession.panel.reveal()
    return emulatorSession
  }
  const panel = vscode.window.createWebviewPanel(
    'code-static.arduinoEmulator',
    t('arduino.emulator.title'),
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  )
  const worker = createModuleWorker(emulatorWorkerUrl, 'emulator')
  const session: EmulatorSession = {
    panel,
    worker,
    viewReady: false,
    running: false,
    loaded: false,
    diagram: null,
    sketchPath: null,
    decoder: new TextDecoder(),
    loadSeq: 0,
    pendingLoads: new Map()
  }
  emulatorSession = session
  worker.onmessage = (event: MessageEvent<EmulatorWorkerMessage>) => {
    const message = event.data
    if (message.type === 'loaded' && message.id != null) {
      session.diagram = message.diagram ?? null
      session.loaded = true
      if (message.warnings != null && message.warnings.length > 0) {
        void vscode.window.showWarningMessage(
          t('arduino.emulator.diagramWarnings', {
            warnings: message.warnings.join(' / ')
          })
        )
      }
      postEmulatorDiagram(session)
      session.pendingLoads.get(message.id)?.resolve()
      session.pendingLoads.delete(message.id)
      notifyEmulatorState()
    } else if (message.type === 'state') {
      const running = message.running === true
      if (running !== session.running) {
        session.running = running
        notifyEmulatorState()
      }
      session.loaded = message.loaded === true
      postEmulatorViewState(session, message.snapshot ?? null)
    } else if (message.type === 'serial') {
      const bytes = new Uint8Array(message.data ?? [])
      for (const listener of emulatorSerialByteListeners) {
        listener(bytes)
      }
      const text = session.decoder.decode(bytes, { stream: true })
      if (text !== '') {
        for (const listener of serialListeners) listener(text)
      }
    } else if (message.type === 'error') {
      const error = new Error(message.message ?? '')
      if (message.id != null && session.pendingLoads.has(message.id)) {
        session.pendingLoads.get(message.id)?.reject(error)
        session.pendingLoads.delete(message.id)
      } else {
        void vscode.window.showErrorMessage(
          t('arduino.emulator.error', { message: error.message })
        )
      }
    }
  }
  worker.onerror = (event) => {
    void vscode.window.showErrorMessage(
      t('arduino.emulator.error', { message: event.message })
    )
  }
  panel.webview.html = emulatorPanelHtml()
  panel.onDidDispose(() => {
    worker.postMessage({ type: 'dispose' })
    worker.terminate()
    // arduinosim:// 接続中なら EOF を伝える
    for (const listener of emulatorCloseListeners) listener()
    for (const pending of session.pendingLoads.values()) {
      pending.reject(new Error(t('arduino.emulator.stopped')))
    }
    session.pendingLoads.clear()
    if (emulatorSession === session) {
      emulatorSession = null
      notifyEmulatorState()
    }
  })
  panel.webview.onDidReceiveMessage((message: EmulatorPanelMessage) => {
    if (message.type === 'ready') {
      session.viewReady = true
      postEmulatorDiagram(session)
      postEmulatorViewState(session, null)
      // 部品画像バンドルを遅延取得して渡す（失敗時は自前描画）
      void loadElementsScript((message) =>
        arduinoChannel().appendLine(message)
      ).then((script) => {
        if (script != null) {
          void panel.webview.postMessage({ type: 'elements', script })
        }
      })
    } else if (message.type === 'elementsError') {
      arduinoChannel().appendLine(
        `@wokwi/elements実行失敗: ${message.message ?? ''}`
      )
    } else if (message.type === 'control') {
      if (
        message.action === 'run' ||
        message.action === 'stop' ||
        message.action === 'reset'
      ) {
        emulatorControl(message.action)
      } else if (message.action === 'reload') {
        // 同じスケッチを再コンパイルして投入し直す
        void arduinoEmulateCommand(session.sketchPath ?? undefined).catch(
          (error: unknown) => {
            void vscode.window.showErrorMessage(
              error instanceof Error ? error.message : String(error)
            )
          }
        )
      } else if (message.action === 'openMonitor') {
        arduinoMonitorCommand()
      } else if (message.action === 'openPlotter') {
        arduinoPlotterCommand()
      }
    } else if (message.type === 'button' && message.id != null) {
      worker.postMessage({
        type: 'button',
        id: message.id,
        pressed: message.pressed === true
      })
    } else if (message.type === 'pot' && message.id != null) {
      worker.postMessage({
        type: 'pot',
        id: message.id,
        ratio: message.ratio ?? 0.5
      })
    }
  })
  notifyEmulatorState()
  return session
}

/** 拡張無効化時の後片付け。 */
export function stopEmulator(): void {
  emulatorSession?.panel.dispose()
  emulatorSession = null
}

/**
 * スケッチ同フォルダの部品図を読む。diagram.json優先、無ければ
 * 既定図。circuit.txtはCircuitJS1廃止に伴い使わない。
 */
async function readSketchDiagram(
  sketchPath: string,
  log: (message: string) => void
): Promise<unknown> {
  const dir = sketchPath.split('/').slice(0, -1).join('/') || '/'
  const diagramPath = `${dir}/diagram.json`
  try {
    const text = await zenfsPromises.readFile(diagramPath, 'utf8')
    const diagram: unknown = JSON.parse(text)
    log(t('arduino.emulator.diagramLoaded', { path: diagramPath }))
    return diagram
  } catch (error) {
    const code = (error as { code?: string })?.code
    if (code !== 'ENOENT') {
      log(
        t('arduino.emulator.diagramInvalid', {
          path: diagramPath,
          message: error instanceof Error ? error.message : String(error)
        })
      )
      return DEFAULT_DIAGRAM
    }
  }
  const circuitPath = `${dir}/circuit.txt`
  try {
    await zenfsPromises.stat(circuitPath)
    log(t('arduino.emulator.circuitUnsupported', { path: circuitPath }))
  } catch {
    // circuit.txtも無ければ既定図
  }
  return DEFAULT_DIAGRAM
}

/**
 * 「エミュレーターで実行」: スケッチをコンパイルし、.hexと部品図を
 * 内蔵エミュレーターへ投入して実行開始する。
 */
export async function arduinoEmulateCommand(
  sketchPath?: string,
  log?: (message: string) => void
): Promise<void> {
  const path = sketchPath ?? (await pickSketchPath())
  if (!path) return
  const channel = arduinoChannel()
  const writeLog = log ?? ((m: string) => channel.appendLine(m))
  if (log == null) channel.show(true)
  try {
    await saveSketchDocument(path)
    const { result } = await compileWithProgress(path, writeLog, log != null)
    const diagram = await readSketchDiagram(path, writeLog)
    const session = openEmulatorPanel()
    session.sketchPath = path
    await loadIntoEmulator(session, result.hex, diagram)
    writeLog(t('arduino.emulator.started'))
    if (log == null) {
      void vscode.window.showInformationMessage(
        t('arduino.emulator.startedMsg')
      )
    }
  } catch (error) {
    writeLog(error instanceof Error ? error.message : String(error))
    if (log == null) {
      void vscode.window.showErrorMessage(t('arduino.emulator.failed'))
    } else {
      throw error
    }
  }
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
        title: t('arduino.pickSketchTabs')
      })) ?? null
    )
  }
  const found = await findSketches('/workspace')
  if (found.length === 1) return found[0]
  if (found.length > 1) {
    return (
      (await vscode.window.showQuickPick(found, {
        title: t('arduino.pickSketchWorkspace')
      })) ?? null
    )
  }
  const input = await vscode.window.showInputBox({
    prompt: t('arduino.sketchPathPrompt'),
    value: '/workspace/Blink/Blink.ino'
  })
  return input?.trim() || null
}

/** コンパイルを通知プログレスバー付きで実行する。 */
async function compileWithProgress(
  path: string,
  log: (message: string) => void,
  mirrorToChannel = false
): Promise<{ result: CompileResult; hexPath: string }> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t('arduino.compileTitle', { name: path.split('/').pop() ?? path }),
      cancellable: false
    },
    async (progress) => {
      let last = 0
      return compileFile(
        path,
        null,
        log,
        (message, percent) => {
          progress.report({
            message: `${message}（${percent}%）`,
            increment: Math.max(0, percent - last)
          })
          last = percent
        },
        mirrorToChannel
      )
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
  const channel = arduinoChannel()
  channel.show(true)
  try {
    await saveSketchDocument(path)
    await compileWithProgress(path, (m) => channel.appendLine(m))
    void vscode.window.showInformationMessage(t('arduino.compileDone'))
  } catch (error) {
    channel.appendLine(error instanceof Error ? error.message : String(error))
    void vscode.window.showErrorMessage(t('arduino.compileFailed'))
  }
}

export async function arduinoUploadCommand(): Promise<void> {
  const path = await pickSketchPath()
  if (!path) return
  const channel = arduinoChannel()
  channel.show(true)
  try {
    await saveSketchDocument(path)
    const { result } = await compileWithProgress(path, (m) =>
      channel.appendLine(m)
    )
    await uploadHex(result.hex, configuredBoard(), (m) =>
      channel.appendLine(m)
    )
    void vscode.window.showInformationMessage(t('arduino.uploadDoneMsg'))
  } catch (error) {
    channel.appendLine(error instanceof Error ? error.message : String(error))
    void vscode.window.showErrorMessage(t('arduino.uploadFailed'))
  }
}

export async function arduinoNewSketchCommand(): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: t('arduino.sketchNamePrompt'),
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
  await ensureEmptyDiagram(dir)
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
        ? t('arduino.exampleRequires', {
            description: example.description ?? '',
            library: example.requiresLibrary
          })
        : example.description,
      example
    })
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: t('arduino.pickExample'),
    placeHolder: t('arduino.examplePlaceholder')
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
          t('arduino.exampleNeedsLib', { library: example.requiresLibrary }),
          { modal: true },
          t('arduino.installAndOpen'),
          t('arduino.openAsIs')
        )
        if (action == null) return
        if (action === t('arduino.installAndOpen')) {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: t('arduino.installingLib', { library: example.requiresLibrary })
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
      t('arduino.exampleCopied', { path })
    )
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : String(error)
    )
  }
}

// ---- シェルコマンド ----

function arduinoHelp(): string {
  return t('arduino.help')
}

/** シェル引数省略時: cwd配下の.inoが1つだけならそれを使う。 */
async function inferShellSketch(
  ctx: ExternalContext
): Promise<string | null> {
  const found = await findSketches(ctx.cwd)
  if (found.length === 1) {
    ctx.write(t('arduino.inferredSketch', { path: found[0] }))
    return found[0]
  }
  if (found.length === 0) {
    ctx.writeErr(
      t('arduino.noSketch', { help: arduinoHelp() })
    )
  } else {
    ctx.writeErr(
      t('arduino.multipleSketches', { paths: found.join('\n') })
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
      log(arduinoHelp())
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
        ctx.writeErr(t('arduino.alreadyExists', { path }))
        return 1
      }
      await writeBytes(path, new TextEncoder().encode(EMPTY_SKETCH))
      await ensureEmptyDiagram(path.split('/').slice(0, -1).join('/'))
      log(t('arduino.created', { path }))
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
      await compileFile(resolvePath(ctx.cwd, file), output, log, undefined, true)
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
          ctx.writeErr(t('arduino.unknownBoard', { value }))
          return 1
        }
        board = value
      }
      const path = resolvePath(ctx.cwd, file)
      let hex: string
      if (path.endsWith('.hex')) {
        hex = await zenfsPromises.readFile(path, 'utf8')
      } else {
        hex = (await compileFile(path, null, log, undefined, true)).result.hex
      }
      log(t('arduino.pickPort'))
      await uploadHex(hex, board, log)
      return 0
    }
    if (sub === 'emulate') {
      let file = rest.find((a) => !a.startsWith('-'))
      if (!file) {
        const inferred = await inferShellSketch(ctx)
        if (inferred == null) return 1
        file = inferred
      }
      log(t('arduino.emulator.shellStart'))
      await arduinoEmulateCommand(resolvePath(ctx.cwd, file), log)
      return 0
    }
    if (sub === 'monitor') {
      const baud = Number(rest[0] ?? 9600)
      if (!Number.isFinite(baud) || baud <= 0) {
        ctx.writeErr(t('arduino.badBaud', { value: rest[0] }))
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
          ctx.writeErr(t('arduino.needSearchTerm'))
          return 1
        }
        log(t('arduino.fetchingIndex'))
        const results = await searchLibraries(query, 15)
        if (results.length === 0) log(t('arduino.notFound'))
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
          ctx.writeErr(t('arduino.needLibNameOrZip'))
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
        if (libs.length === 0) log(t('arduino.noLibsInstalled'))
        for (const lib of libs) {
          log(`${lib.name} ${lib.version} [${lib.architectures.join(',')}]`)
        }
        return 0
      }
      if (libSub === 'remove') {
        const target = libRest.join(' ')
        if (!target) {
          ctx.writeErr(t('arduino.needLibName'))
          return 1
        }
        if (await removeLibrary(target)) log(t('arduino.removed', { name: target }))
        else {
          ctx.writeErr(t('arduino.libNotInstalled', { name: target }))
          return 1
        }
        return 0
      }
      ctx.writeErr(t('arduino.unknownLibSub', { sub: libSub ?? '', help: arduinoHelp() }))
      return 1
    }
    ctx.writeErr(t('arduino.unknownSub', { sub, help: arduinoHelp() }))
    return 1
  } catch (error) {
    ctx.writeErr(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

// ---- アクティビティバーのArduinoビュー ----

const BOARD_KINDS: BoardKind[] = ['uno', 'nano', 'nano-old']

function boardLabel(board: BoardKind): string {
  return board === 'nano-old'
    ? t('arduino.boardNanoOld')
    : board === 'uno'
      ? 'Arduino Uno（ATmega328P）'
      : 'Arduino Nano（ATmega328P）'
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
      ? t('arduino.webSerialUnsupportedShort')
      : serialSession != null
        ? t('arduino.serialConnectedBaud', { baud: serialSession.baudRate })
        : this.grantedPorts == null
          ? t('arduino.portUnchecked')
          : this.grantedPorts > 0
            ? t('arduino.grantedPorts', { count: this.grantedPorts })
            : t('arduino.portNotConnectedHint')
    return [
      {
        label: t('arduino.view.board'),
        description: `${boardLabel(board)} / ${boardBaudRate(board)}bps`,
        tooltip: t('arduino.view.boardTooltip'),
        icon: 'circuit-board',
        command: 'code-static.arduino.selectBoard'
      },
      {
        label: t('arduino.view.port'),
        description: portDescription,
        tooltip: supported
          ? t('arduino.view.portTooltip')
          : t('arduino.view.portUnsupported'),
        icon: 'plug',
        command: 'code-static.arduino.refreshView'
      },
      {
        label: t('arduino.view.newSketch'),
        description: t('arduino.view.newSketchDesc'),
        icon: 'new-file',
        command: 'code-static.arduino.newSketch'
      },
      {
        label: t('arduino.view.newExample'),
        description: t('arduino.view.newExampleDesc'),
        icon: 'book',
        command: 'code-static.arduino.newExample'
      },
      {
        label: t('arduino.view.compile'),
        description: t('arduino.view.compileDesc'),
        icon: 'play',
        command: 'code-static.arduino.compile'
      },
      {
        label: t('arduino.view.emulate'),
        description: emulatorReady()
          ? t('arduino.view.emulateRunning')
          : t('arduino.view.emulateDesc'),
        icon: 'play-circle',
        command: 'code-static.arduino.emulate'
      },
      {
        label: t('arduino.view.upload'),
        description: supported ? undefined : t('arduino.view.webSerialRequired'),
        icon: 'cloud-upload',
        command: 'code-static.arduino.upload'
      },
      {
        label: t('arduino.view.libraryManager'),
        description: t('arduino.view.libraryManagerDesc'),
        icon: 'library',
        command: 'code-static.arduino.libraryManager'
      },
      {
        label: t('arduino.serialMonitor'),
        description: supported ? undefined : t('arduino.view.webSerialRequired'),
        icon: 'terminal',
        command: 'code-static.arduino.monitor'
      },
      {
        label: t('arduino.serialPlotter'),
        description: supported ? undefined : t('arduino.view.webSerialRequired'),
        icon: 'graph-line',
        command: 'code-static.arduino.plotter'
      }
    ]
  }
}

export async function arduinoSelectBoardCommand(): Promise<void> {
  const current = configuredBoard()
  const picked = await vscode.window.showQuickPick(
    BOARD_KINDS.map((board) => ({
      label: boardLabel(board),
      description: `${boardBaudRate(board)}bps${board === current ? t('arduino.currentSuffix') : ''}`,
      board
    })),
    { placeHolder: t('arduino.pickBoard') }
  )
  if (!picked) return
  await vscode.workspace
    .getConfiguration('code-static.arduino')
    .update('board', picked.board, vscode.ConfigurationTarget.Global)
}

/** ライブラリマネージャUI（検索→インストール、一覧→削除、zipインポート）。 */
export async function arduinoLibraryManagerCommand(): Promise<void> {
  const action = await vscode.window.showQuickPick(
    [
      { label: t('arduino.libSearchInstall'), id: 'search' },
      { label: t('arduino.libListRemove'), id: 'list' },
      { label: t('arduino.libImportZip'), id: 'zip' }
    ],
    { placeHolder: t('arduino.libManagerPlaceholder') }
  )
  if (!action) return
  const log = (message: string): void => {
    void vscode.window.showInformationMessage(message)
  }
  try {
    if (action.id === 'search') {
      const query = await vscode.window.showInputBox({
        prompt: t('arduino.libSearchPrompt'),
        placeHolder: t('arduino.libSearchPlaceholder')
      })
      if (!query) return
      const results = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('arduino.libSearching')
        },
        () => searchLibraries(query, 50)
      )
      if (results.length === 0) {
        void vscode.window.showWarningMessage(t('arduino.notFound'))
        return
      }
      const picked = await vscode.window.showQuickPick(
        results.map((entry) => ({
          label: entry.name,
          description: `${entry.version} [${(entry.architectures ?? []).join(',')}]`,
          detail: entry.sentence,
          entry
        })),
        { placeHolder: t('arduino.pickLibInstall') }
      )
      if (!picked) return
      const installed = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: t('arduino.installingLib', { library: picked.entry.name })
        },
        () => installLibraryByName(picked.entry.name, () => {})
      )
      log(
        t('arduino.libInstalled', { name: installed.name, version: installed.version })
      )
    } else if (action.id === 'list') {
      const libs = await installedLibraries()
      if (libs.length === 0) {
        void vscode.window.showInformationMessage(
          t('arduino.noLibsInstalled')
        )
        return
      }
      const picked = await vscode.window.showQuickPick(
        libs.map((lib) => ({
          label: lib.name,
          description: `${lib.version} [${lib.architectures.join(',')}]`,
          detail: t('arduino.libRemoveDetail'),
          lib
        })),
        { placeHolder: t('arduino.pickLibRemove') }
      )
      if (!picked) return
      const confirm = await vscode.window.showWarningMessage(
        t('arduino.libRemoveConfirm', { name: picked.lib.name, version: picked.lib.version }),
        { modal: true },
        t('common.delete')
      )
      if (confirm !== t('common.delete')) return
      await removeLibrary(picked.lib.name)
      log(t('arduino.libRemoved', { name: picked.lib.name }))
    } else {
      const uris = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { [t('arduino.libZipFilter')]: ['zip'] },
        openLabel: t('arduino.import')
      })
      const uri = uris?.[0]
      if (!uri) return
      const installed = await installLibraryFromZipFile(uri.path, () => {})
      log(t('arduino.libImported', { name: installed.name, version: installed.version }))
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
  const onEmulatorState = (): void => provider.refresh()
  emulatorStateListeners.add(onEmulatorState)
  const disposables: vscode.Disposable[] = [
    api.window.registerTreeDataProvider('code-static.arduinoView', provider),
    api.commands.registerCommand('code-static.arduino.selectBoard', () =>
      arduinoSelectBoardCommand()
    ),
    api.commands.registerCommand('code-static.arduino.refreshView', () =>
      provider.refresh()
    ),
    api.commands.registerCommand(
      'code-static.arduino.libraryManager',
      () => arduinoLibraryManagerCommand()
    ),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('code-static.arduino')) {
        provider.refresh()
      }
    }),
    {
      dispose: () => {
        emulatorStateListeners.delete(onEmulatorState)
      }
    }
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
