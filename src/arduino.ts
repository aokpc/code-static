// Arduino IDE機能（ATmega328P / Uno・Nanoのみ）。
//
// コンパイルは専用Worker（workers/arduino.worker.ts）でavr-gcc wasmを
// CDNから遅延ロードして行う。書き込みはWebSerial + STK500v1
// （Uno optiboot 115200bps / Nano旧ブートローダ 57600bps）。
import * as vscode from 'vscode'
import { extractPrototypes, sketchIncludes } from './arduino-assets'
import {
  collectUserLibraries,
  installLibraryByName,
  installLibraryFromZipFile,
  installedLibraries,
  removeLibrary,
  searchLibraries
} from './arduino-libs'
import type { ExternalContext } from './shell'
import { writeBytes, zenfsPromises } from './vfs'
import arduinoWorkerUrl from './workers/arduino.worker?worker&url'
import { createModuleWorker } from './worker-blob'
import type {
  ArduinoCompileRequest,
  ArduinoCompileResponse
} from './workers/arduino.worker'

const FLASH_LIMIT = 32256 // 32KB - optiboot
const SRAM_LIMIT = 2048

export const BLINK_SKETCH = `// Blink: 内蔵LED（13番ピン）を1秒間隔で点滅させる
void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
}

void loop() {
  digitalWrite(LED_BUILTIN, HIGH);
  delay(1000);
  digitalWrite(LED_BUILTIN, LOW);
  delay(1000);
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

  constructor(private port: SerialPortLike) {}

  async open(baudRate: number): Promise<void> {
    await this.port.open({ baudRate })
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
          this.buffer.push(...value)
          this.flushWaiters()
        }
      }
    } catch {
      // 切断等。waiterはタイムアウト/closeで処理する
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

export async function compileSketch(
  source: string,
  localFiles: Record<string, string>,
  onProgress: (message: string) => void = () => {}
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
  const worker = createModuleWorker(arduinoWorkerUrl)
  const id = nextCompileId++
  return new Promise((resolve, reject) => {
    worker.addEventListener('message', (event: MessageEvent) => {
      const res = event.data as ArduinoCompileResponse
      if (res.id !== id) return
      if (res.type === 'progress') {
        onProgress(res.message)
      } else if (res.type === 'done') {
        worker.terminate()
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
      userLibraries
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
      localFiles[entry.name] = await zenfsPromises.readFile(
        `${dir}/${entry.name}`,
        'utf8'
      )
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
  log: (message: string) => void
): Promise<{ result: CompileResult; hexPath: string }> {
  const { source, localFiles } = await readSketchWithLocalFiles(path)
  const result = await compileSketch(source, localFiles, log)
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

// ---- 書き込み / シリアルモニタ ----

async function uploadHex(
  hex: string,
  board: BoardKind,
  log: (message: string) => void
): Promise<void> {
  const image = parseIntelHex(hex)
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
}

let monitorTransport: SerialTransport | null = null

export async function stopSerialMonitor(): Promise<void> {
  await monitorTransport?.close()
  monitorTransport = null
}

async function startSerialMonitor(
  baudRate: number,
  onData: (text: string) => void,
  sendLine: () => Promise<string | null>
): Promise<void> {
  await stopSerialMonitor()
  const port = await requestPort()
  const transport = new SerialTransport(port)
  monitorTransport = transport
  const decoder = new TextDecoder()
  transport.onData = (data) => onData(decoder.decode(data, { stream: true }))
  try {
    await transport.open(baudRate)
    onData(`--- シリアルモニタ開始（${baudRate}bps、Ctrl+Cで終了）---\n`)
    for (;;) {
      const line = await sendLine()
      if (line == null) break
      await transport.write(new TextEncoder().encode(`${line}\n`))
    }
  } finally {
    await stopSerialMonitor()
    onData('--- シリアルモニタ終了 ---\n')
  }
}

// ---- VSCodeコマンド ----

function activeSketchPath(): string | null {
  const editor = vscode.window.activeTextEditor
  if (!editor) return null
  const path = editor.document.uri.path
  return /\.(ino|cpp|c)$/.test(path) ? path : null
}

async function pickSketchPath(): Promise<string | null> {
  const active = activeSketchPath()
  if (active) return active
  const input = await vscode.window.showInputBox({
    prompt: 'スケッチ（.ino）のパス',
    value: '/workspace/Blink/Blink.ino'
  })
  return input?.trim() || null
}

export async function arduinoCompileCommand(): Promise<void> {
  const path = await pickSketchPath()
  if (!path) return
  const channel = vscode.window.createOutputChannel('Arduino')
  channel.show(true)
  try {
    await vscode.window.activeTextEditor?.document.save()
    await compileFile(path, null, (m) => channel.appendLine(m))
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
    await vscode.window.activeTextEditor?.document.save()
    const { result } = await compileFile(path, null, (m) =>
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

export async function arduinoMonitorCommand(): Promise<void> {
  const baud = await vscode.window.showQuickPick(
    ['9600', '19200', '38400', '57600', '115200'],
    { placeHolder: 'ボーレートを選択' }
  )
  if (!baud) return
  const channel = vscode.window.createOutputChannel('Arduino Serial')
  channel.show(true)
  try {
    await startSerialMonitor(
      Number(baud),
      (text) => channel.append(text),
      async () => {
        const line = await vscode.window.showInputBox({
          prompt: '送信文字列（キャンセルでモニタ終了）'
        })
        return line ?? null
      }
    )
  } catch (error) {
    channel.appendLine(error instanceof Error ? error.message : String(error))
  }
}

export async function arduinoNewSketchCommand(): Promise<void> {
  const name = await vscode.window.showInputBox({
    prompt: 'スケッチ名',
    value: 'Blink'
  })
  if (!name?.trim()) return
  const dir = `/workspace/${name.trim()}`
  const path = `${dir}/${name.trim()}.ino`
  await zenfsPromises.mkdir(dir, { recursive: true })
  const exists = await zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
  if (!exists) await writeBytes(path, new TextEncoder().encode(BLINK_SKETCH))
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path))
  await vscode.window.showTextDocument(doc)
}

// ---- シェルコマンド ----

const ARDUINO_HELP = [
  '使い方:',
  '  arduino compile <sketch.ino> [-o <out.hex>]',
  '  arduino upload <sketch.ino|file.hex> [--board uno|nano|nano-old]',
  '  arduino monitor [baud]',
  '  arduino new [名前]        Blinkスケッチを作成',
  '  arduino lib search <語>   公式索引からライブラリ検索',
  '  arduino lib install <名前|.zip>  ライブラリをインストール（依存も解決）',
  '  arduino lib list / remove <名前>  一覧 / 削除',
  '対応ボード: ATmega328P（Uno / Nano）。書き込み・モニタはWebSerial必須'
].join('\n')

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
      const name = rest[0] ?? 'Blink'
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
      await writeBytes(path, new TextEncoder().encode(BLINK_SKETCH))
      log(`作成: ${path}`)
      return 0
    }
    if (sub === 'compile') {
      const file = rest.find((a) => !a.startsWith('-'))
      if (!file) {
        ctx.writeErr(`${ARDUINO_HELP}\n`)
        return 1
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
      const file = rest.find((a) => !a.startsWith('-'))
      if (!file) {
        ctx.writeErr(`${ARDUINO_HELP}\n`)
        return 1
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
      : monitorTransport != null
        ? 'シリアルモニタ接続中'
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
        label: '新規スケッチ（Blink）',
        icon: 'new-file',
        command: 'browser-ide.arduino.newSketch'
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
