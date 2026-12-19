// Arduinoエミュレーター核（IDE内蔵）。
//
// 方針転換（2026-12-16、ユーザー指示）: CircuitJS1の利用をやめ、
// 別オリジン配信だった avr-circuit-emu（GitHubリポジトリは凍結）を
// IDE本体へ組み込んだ。表示は部品ビュー＋配線表示のみで、配線は
// 接続先ピンのH/L（PWMは平均レベル）に応じて光る。
//
// - ATmega328P実行は avr8js（MIT、Uri Shaked and contributors）。
//   「エミュレーターで実行」時にCDNから遅延取得し、SHA-256照合
//   後に元URLをimportする（使わないユーザーは取得しない）。
//   blob importはSafari（COEP require-corp下のWorker）で読み込めない
//   報告があるため避ける。jsDelivr応答はACAO:* / CORP: cross-origin
//   実測済みで、require-corp下でもCORS importが通る
// - 部品モデル（DiagramModel）とIntel HEXパーサは、凍結した
//   avr-circuit-emu側の自前実装（parts.js / hex.js / avr.js）を
//   TypeScriptへ移したもの。CircuitJS1由来コードは含まない
// - 対応部品: Uno/Nano、LED、ボタン、ポテンショメータ、
//   LCD1602（パラレル接続のみ）、サーボ、抵抗。未対応部品は
//   プレースホルダ表示＋警告で、他部品は動かす

import { t } from '../i18n'
import { importVerifiedModule } from '../core/integrity'
import { AVR8JS_BUNDLE_URL } from '../core/toolchain'

// jsDelivrの+esmバンドル（単一ファイル）。生成物のため、jsDelivr側の
// 再生成でハッシュが変わったらここを更新する（xz-decompressと同じ方式）
const AVR8JS_SHA256 =
  '23f89054d4aac140e2dd6fb8f0c002d51b70a98ee9fe040f73d8dc72de6b9778'

export const CLOCK_HZ = 16000000
const MAX_CYCLES_PER_FRAME = CLOCK_HZ / 10 // 100ms分まで

// ---- Intel HEX ----------------------------------------------------------

export function parseIntelHex(text: string, flashBytes = 0x8000): Uint8Array {
  const flash = new Uint8Array(flashBytes).fill(0xff)
  let base = 0
  let maxAddr = -1
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    if (line[0] !== ':')
      throw new Error(`Intel HEX: ${i + 1}行目が ':' で始まっていません`)
    const bytes: number[] = []
    for (let j = 1; j + 1 < line.length; j += 2) {
      const b = parseInt(line.slice(j, j + 2), 16)
      if (Number.isNaN(b))
        throw new Error(`Intel HEX: ${i + 1}行目に16進でない文字があります`)
      bytes.push(b)
    }
    if (bytes.length < 5)
      throw new Error(`Intel HEX: ${i + 1}行目が短すぎます`)
    const count = bytes[0]
    if (bytes.length !== count + 5)
      throw new Error(`Intel HEX: ${i + 1}行目のバイト数が合いません`)
    let sum = 0
    for (const b of bytes) sum = (sum + b) & 0xff
    if (sum !== 0)
      throw new Error(`Intel HEX: ${i + 1}行目のチェックサムが合いません`)
    const addr = (bytes[1] << 8) | bytes[2]
    const type = bytes[3]
    const data = bytes.slice(4, 4 + count)
    if (type === 0x00) {
      const start = base + addr
      if (start + count > flashBytes) {
        throw new Error(
          `Intel HEX: アドレス 0x${start.toString(16)} がフラッシュ容量を超えています`
        )
      }
      flash.set(data, start)
      maxAddr = Math.max(maxAddr, start + count - 1)
    } else if (type === 0x01) {
      break
    } else if (type === 0x02) {
      base = ((data[0] << 8) | data[1]) << 4
    } else if (type === 0x04) {
      base = ((data[0] << 8) | data[1]) << 16
    }
    // type 0x03 / 0x05（開始アドレス）は無視する
  }
  if (maxAddr < 0) throw new Error('Intel HEX: データレコードがありません')
  return flash
}

// ---- ピン対応 -----------------------------------------------------------
// [表示名, ポート, ビット, ADCチャネル]。A0-A5はデジタル14-19でも可。

const PIN_DEFS: Array<[string, string, number, number]> = [
  ...Array.from({ length: 8 }, (_, i): [string, string, number, number] => [
    `pin ${i}`,
    'D',
    i,
    -1
  ]),
  ...Array.from({ length: 6 }, (_, i): [string, string, number, number] => [
    `pin ${8 + i}`,
    'B',
    i,
    -1
  ]),
  ...Array.from({ length: 6 }, (_, i): [string, string, number, number] => [
    `A${i}`,
    'C',
    i,
    i
  ])
]

interface PinDef {
  name: string
  port: string
  bit: number
  adc: number
}

function pinNameAliases(): Map<string, PinDef> {
  const map = new Map<string, PinDef>()
  for (const [name, port, bit, adc] of PIN_DEFS) {
    map.set(name, { name, port, bit, adc })
  }
  for (let i = 0; i < 6; i++) {
    map.set(`pin ${14 + i}`, map.get(`A${i}`)!)
  }
  return map
}

const PIN_BY_PORT_BIT: Record<string, string> = {}
for (const [name, port, bit] of PIN_DEFS) {
  PIN_BY_PORT_BIT[`${port}${bit}`] = name
}

// ボード上のピン名 → 正規ピン名または電源レール
const BOARD_PINS: Record<string, string> = {}
for (let i = 0; i <= 13; i++) BOARD_PINS[String(i)] = `pin ${i}`
for (let i = 0; i <= 5; i++) BOARD_PINS[`A${i}`] = `A${i}`
Object.assign(BOARD_PINS, {
  '5V': 'rail:5V',
  '3.3V': 'rail:3.3V',
  '3V3': 'rail:3.3V',
  VIN: 'rail:5V',
  GND: 'rail:GND',
  'GND.1': 'rail:GND',
  'GND.2': 'rail:GND',
  'GND.3': 'rail:GND',
  SDA: 'A4',
  SCL: 'A5'
})

// ---- avr8js実行 ---------------------------------------------------------

interface Avr8jsModule {
  CPU: new (program: Uint16Array) => {
    cycles: number
    tick: () => void
  }
  avrInstruction: (cpu: unknown) => void
  AVRTimer: new (cpu: unknown, config: unknown) => unknown
  AVRIOPort: new (
    cpu: unknown,
    config: unknown
  ) => {
    addListener: (fn: (value: number, oldValue: number) => void) => void
    pinState: (bit: number) => number
    setPin: (bit: number, high: boolean) => void
  }
  AVRUSART: new (
    cpu: unknown,
    config: unknown,
    clockHz: number
  ) => {
    onByteTransmit: ((byte: number) => void) | null
    writeByte: (byte: number) => boolean | undefined
    rxBusy: boolean
  }
  AVRADC: new (
    cpu: unknown,
    config: unknown
  ) => { channelValues: number[] }
  timer0Config: unknown
  timer1Config: unknown
  timer2Config: unknown
  portBConfig: unknown
  portCConfig: unknown
  portDConfig: unknown
  usart0Config: unknown
  adcConfig: unknown
  PinState: { High: number; Low: number; Input: number; InputPullUp: number }
  [key: string]: unknown
}

let avr8jsPromise: Promise<Avr8jsModule> | null = null

function loadAvr8js(): Promise<Avr8jsModule> {
  avr8jsPromise ??= importVerifiedModule<Avr8jsModule>(
    AVR8JS_BUNDLE_URL,
    AVR8JS_SHA256,
    { blob: false, label: 'avr8js' }
  ).catch((error: unknown) => {
    avr8jsPromise = null
    throw error
  })
  return avr8jsPromise
}

export interface PinEdge {
  port: string
  bit: number
  level: boolean
  cycles: number
}

export interface PinInfo {
  name: string
  mode: 'high' | 'low' | 'input' | 'inputPullUp'
  level: boolean | null
}

/**
 * ATmega328P実行。実時間（16MHz）に合わせて16ms間隔で進めるが、
 * 1回の実行が壁時計予算を超えたら打ち切り、遅れた分は捨てる
 * （タブ復帰時に一気に進めない）。専用Workerで回す前提。
 */
export class AvrRunner {
  private mod: Avr8jsModule
  private onSerialByte: (byte: number) => void
  onStateChange: () => void = () => {}
  /** フレーム実行直前（部品モデルの入力駆動更新用） */
  onBeforeFrame: () => void = () => {}

  private cpu: { cycles: number; tick: () => void } | null = null
  private ports: Record<
    string,
    InstanceType<Avr8jsModule['AVRIOPort']>
  > | null = null
  private usart: InstanceType<Avr8jsModule['AVRUSART']> | null = null
  private adc: InstanceType<Avr8jsModule['AVRADC']> | null = null
  private hexText: string | null = null
  /** Serial 入力キュー（avr8js writeByte は受信中のバイトを落とす） */
  private serialRxQueue: number[] = []
  running = false
  private timerId: ReturnType<typeof setInterval> | null = null
  private lastTime = 0
  private pinAliases = pinNameAliases()
  private inputOverrides = new Map<string, number>()
  private pinEdgeListeners = new Set<(edge: PinEdge) => void>()

  private frameBudgetMs: number

  private constructor(
    mod: Avr8jsModule,
    onSerialByte: (byte: number) => void,
    frameBudgetMs: number
  ) {
    this.mod = mod
    this.onSerialByte = onSerialByte
    this.frameBudgetMs = frameBudgetMs
  }

  static async create(
    onSerialByte: (byte: number) => void,
    options?: { frameBudgetMs?: number }
  ): Promise<AvrRunner> {
    const mod = await loadAvr8js()
    return new AvrRunner(mod, onSerialByte, options?.frameBudgetMs ?? 12)
  }

  get loaded(): boolean {
    return this.cpu !== null
  }

  loadHex(hexText: string): void {
    const mod = this.mod
    const flash = parseIntelHex(hexText)
    this.hexText = hexText
    this.serialRxQueue = []
    const program = new Uint16Array(
      flash.buffer,
      flash.byteOffset,
      flash.byteLength / 2
    )
    this.cpu = new mod.CPU(program)
    new mod.AVRTimer(this.cpu, mod.timer0Config)
    new mod.AVRTimer(this.cpu, mod.timer1Config)
    new mod.AVRTimer(this.cpu, mod.timer2Config)
    this.ports = {
      B: new mod.AVRIOPort(this.cpu, mod.portBConfig),
      C: new mod.AVRIOPort(this.cpu, mod.portCConfig),
      D: new mod.AVRIOPort(this.cpu, mod.portDConfig)
    }
    for (const [portName, port] of Object.entries(this.ports)) {
      port.addListener((value, oldValue) => {
        const changed = value ^ oldValue
        if (!changed) return
        for (let bit = 0; bit < 8; bit++) {
          if (changed & (1 << bit)) {
            const edge: PinEdge = {
              port: portName,
              bit,
              level: !!(value & (1 << bit)),
              cycles: this.cpu ? this.cpu.cycles : 0
            }
            for (const listener of this.pinEdgeListeners) listener(edge)
          }
        }
      })
    }
    // 入力上書き（部品モデル）を新しいCPUへ再適用する
    for (const name of this.inputOverrides.keys()) {
      this.applyInputOverride(name)
    }
    this.usart = new mod.AVRUSART(this.cpu, mod.usart0Config, CLOCK_HZ)
    this.usart.onByteTransmit = (byte) => this.onSerialByte(byte)
    this.adc = new mod.AVRADC(this.cpu, mod.adcConfig)
    // SPI/TWI/EEPROM/Watchdogは存在する場合のみ生成する
    for (const [clsName, cfgName] of [
      ['AVRSPI', 'spiConfig'],
      ['AVRTWI', 'twiConfig'],
      ['AVREEPROM', 'eepromConfig'],
      ['AVRWatchdog', 'watchdogConfig']
    ] as const) {
      const Cls = mod[clsName] as
        | (new (cpu: unknown, config: unknown) => unknown)
        | undefined
      const cfg = mod[cfgName]
      if (Cls && cfg) {
        try {
          new Cls(this.cpu, cfg)
        } catch {
          // 周辺機器なしで続行
        }
      }
    }
    this.onStateChange()
  }

  start(): void {
    if (!this.cpu || this.running) return
    this.running = true
    this.lastTime = performance.now()
    this.timerId = setInterval(() => this.frame(), 16)
    this.onStateChange()
  }

  private frame(): void {
    if (!this.running || !this.cpu) return
    const now = performance.now()
    const elapsedMs = now - this.lastTime
    this.lastTime = now
    this.onBeforeFrame()
    let cycles = Math.floor((elapsedMs / 1000) * CLOCK_HZ)
    if (cycles > MAX_CYCLES_PER_FRAME) cycles = MAX_CYCLES_PER_FRAME
    const target = this.cpu.cycles + cycles
    const deadline = now + this.frameBudgetMs
    while (this.cpu.cycles < target) {
      // 壁時計予算を超えたら残りは捨てる（IDE操作を止めない）
      for (let i = 0; i < 2048 && this.cpu.cycles < target; i++) {
        this.mod.avrInstruction(this.cpu)
        this.cpu.tick()
      }
      // Serial 入力は受信完了のたびに次バイトを流す
      this.pumpSerialRx()
      if (performance.now() > deadline) break
    }
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    if (this.timerId !== null) clearInterval(this.timerId)
    this.timerId = null
    this.onStateChange()
  }

  reset(): void {
    const wasRunning = this.running
    this.stop()
    if (this.hexText) this.loadHex(this.hexText)
    if (wasRunning) this.start()
    this.onStateChange()
  }

  dispose(): void {
    this.stop()
    this.serialRxQueue = []
    this.pinEdgeListeners.clear()
    this.inputOverrides.clear()
  }

  onPinEdge(listener: (edge: PinEdge) => void): () => void {
    this.pinEdgeListeners.add(listener)
    return () => this.pinEdgeListeners.delete(listener)
  }

  cycles(): number {
    return this.cpu ? this.cpu.cycles : 0
  }

  pinInfo(name: string): PinInfo | null {
    const def = this.pinAliases.get(name)
    if (!def || !this.cpu || !this.ports) return null
    const { PinState } = this.mod
    const state = this.ports[def.port].pinState(def.bit)
    return {
      name: def.name,
      mode:
        state === PinState.High
          ? 'high'
          : state === PinState.Low
            ? 'low'
            : state === PinState.InputPullUp
              ? 'inputPullUp'
              : 'input',
      level:
        state === PinState.High
          ? true
          : state === PinState.Low
            ? false
            : null
    }
  }

  /** 部品モデルからの入力駆動（voltage=nullで解除）。 */
  setInputOverride(name: string, voltage: number | null): void {
    const def = this.pinAliases.get(name)
    if (!def) return
    if (voltage === null || voltage === undefined) {
      this.inputOverrides.delete(def.name)
      return
    }
    this.inputOverrides.set(def.name, voltage)
    this.applyInputOverride(def.name)
  }

  private applyInputOverride(name: string): void {
    if (!this.cpu || !this.ports) return
    const def = this.pinAliases.get(name)
    if (!def) return
    const voltage = this.inputOverrides.get(def.name)
    if (voltage === undefined) return
    const port = this.ports[def.port]
    const state = port.pinState(def.bit)
    const { PinState } = this.mod
    if (state === PinState.Input || state === PinState.InputPullUp) {
      port.setPin(def.bit, voltage > 2.5)
    }
    if (def.adc >= 0 && this.adc) {
      this.adc.channelValues[def.adc] = Math.min(5, Math.max(0, voltage))
    }
  }

  serialWrite(bytes: Uint8Array): void {
    if (!this.usart) return
    // avr8js の writeByte は受信中（rxBusy）や RX 無効時に
    // バイトを落とすため、キューへ積んで受信完了ごとに流す。
    // 一括送信（モニタの行送信・pyserial の write）でも欠けない
    for (const b of bytes) this.serialRxQueue.push(b)
    this.pumpSerialRx()
  }

  private pumpSerialRx(): void {
    if (!this.usart) return
    while (this.serialRxQueue.length > 0 && !this.usart.rxBusy) {
      const byte = this.serialRxQueue[0]
      if (this.usart.writeByte(byte) === false) break
      this.serialRxQueue.shift()
    }
  }
}

// ---- 部品モデル ---------------------------------------------------------

export const SUPPORTED_PARTS: Record<string, string> = {
  'wokwi-arduino-uno': 'board',
  'wokwi-arduino-nano': 'board',
  'wokwi-led': 'led',
  'wokwi-pushbutton': 'pushbutton',
  'wokwi-potentiometer': 'potentiometer',
  'wokwi-lcd1602': 'lcd1602',
  'wokwi-servo': 'servo',
  'wokwi-resistor': 'resistor'
}

export interface DiagramPart {
  id: string
  type: string
  kind: string
  left: number
  top: number
  attrs: Record<string, unknown>
}

export interface ParsedDiagram {
  parts: Map<string, DiagramPart>
  /** [from, to, color] */
  connections: Array<[string, string, string]>
  warnings: string[]
}

export function parseDiagram(diagram: unknown): ParsedDiagram {
  const warnings: string[] = []
  let data: unknown = diagram
  if (typeof diagram === 'string') {
    try {
      data = JSON.parse(diagram)
    } catch (err) {
      throw new Error(
        t('arduino.emulator.diagramParseFailed', {
          message: err instanceof Error ? err.message : String(err)
        })
      )
    }
  }
  if (
    !data ||
    typeof data !== 'object' ||
    !Array.isArray((data as { parts?: unknown }).parts)
  ) {
    throw new Error(t('arduino.emulator.diagramPartsRequired'))
  }
  const raw = data as {
    parts: Array<Record<string, unknown>>
    connections?: unknown
  }
  const parts = new Map<string, DiagramPart>()
  for (const part of raw.parts) {
    if (
      !part ||
      typeof part.id !== 'string' ||
      typeof part.type !== 'string'
    ) {
      warnings.push(t('arduino.emulator.partNoIdType'))
      continue
    }
    if (parts.has(part.id)) {
      warnings.push(
        t('arduino.emulator.partDuplicateId', { id: part.id })
      )
      continue
    }
    const kind = SUPPORTED_PARTS[part.type] || 'unsupported'
    if (kind === 'unsupported') {
      warnings.push(
        t('arduino.emulator.partUnsupported', {
          type: part.type,
          id: part.id
        })
      )
    }
    parts.set(part.id, {
      id: part.id,
      type: part.type,
      kind,
      left: Number(part.left) || 0,
      top: Number(part.top) || 0,
      attrs:
        part.attrs && typeof part.attrs === 'object'
          ? (part.attrs as Record<string, unknown>)
          : {}
    })
  }
  const connections: Array<[string, string, string]> = []
  for (const conn of Array.isArray(raw.connections) ? raw.connections : []) {
    if (!Array.isArray(conn) || conn.length < 2) continue
    const [from, to, color] = conn as [unknown, unknown, unknown]
    if (typeof from !== 'string' || typeof to !== 'string') continue
    connections.push([
      from,
      to,
      typeof color === 'string' && color !== '' ? color : 'green'
    ])
  }
  if (![...parts.values()].some((p) => p.kind === 'board')) {
    warnings.push(t('arduino.emulator.noBoard'))
  }
  return { parts, connections, warnings }
}

/** diagram.jsonが無い場合の既定図（pin13→抵抗→LED）。 */
export const DEFAULT_DIAGRAM = {
  version: 1,
  author: 'code-static',
  editor: 'wokwi',
  parts: [
    { type: 'wokwi-arduino-uno', id: 'uno', top: 20, left: 20, attrs: {} },
    {
      type: 'wokwi-resistor',
      id: 'r1',
      top: 20,
      left: 420,
      attrs: { value: '220' }
    },
    {
      type: 'wokwi-led',
      id: 'led1',
      top: 90,
      left: 460,
      attrs: { color: 'red' }
    }
  ],
  connections: [
    ['uno:13', 'r1:1', 'green', []],
    ['r1:2', 'led1:A', 'green', []],
    ['led1:C', 'uno:GND.1', 'black', []]
  ],
  dependencies: {}
}

/** 新規スケッチ／example作成時に置く空の図（Unoのみ、配線なし）。 */
export const EMPTY_DIAGRAM = {
  version: 1,
  author: 'code-static',
  editor: 'wokwi',
  parts: [
    { type: 'wokwi-arduino-uno', id: 'uno', top: 20, left: 20, attrs: {} }
  ],
  connections: [],
  dependencies: {}
}

// HD44780（LCD1602）モデル。4ビット/8ビット両対応。
export class Hd44780 {
  private ddram = new Uint8Array(128).fill(0x20)
  private cgram = new Uint8Array(64)
  private address = 0
  private target: 'ddram' | 'cgram' = 'ddram'
  private entryIncrement = true
  private displayOn = false
  private cursorOn = false
  private blinkOn = false
  private mode4bit = false
  private pendingNibble: number | null = null

  writeNibble(rs: number, nibble: number): void {
    nibble &= 0x0f
    if (!this.mode4bit) {
      this.execute(rs, nibble << 4)
      return
    }
    if (this.pendingNibble === null) {
      this.pendingNibble = nibble
      return
    }
    const byte = (this.pendingNibble << 4) | nibble
    this.pendingNibble = null
    this.execute(rs, byte)
  }

  writeByte(rs: number, byte: number): void {
    this.execute(rs, byte & 0xff)
  }

  private execute(rs: number, byte: number): void {
    if (rs) {
      if (this.target === 'ddram') this.ddram[this.address & 0x7f] = byte
      else this.cgram[this.address & 0x3f] = byte
      const step = this.entryIncrement ? 1 : -1
      const mask = this.target === 'ddram' ? 0x7f : 0x3f
      this.address = (this.address + step) & mask
      return
    }
    if (byte === 0x01) {
      this.ddram.fill(0x20)
      this.address = 0
      this.target = 'ddram'
    } else if (byte === 0x02 || byte === 0x03) {
      this.address = 0
      this.target = 'ddram'
    } else if ((byte & 0xfc) === 0x04) {
      this.entryIncrement = !!(byte & 0x02)
    } else if ((byte & 0xf8) === 0x08) {
      this.displayOn = !!(byte & 0x04)
      this.cursorOn = !!(byte & 0x02)
      this.blinkOn = !!(byte & 0x01)
    } else if ((byte & 0xf0) === 0x10) {
      if (!(byte & 0x08)) {
        this.address = (this.address + (byte & 0x04 ? 1 : -1)) & 0x7f
      }
    } else if ((byte & 0xe0) === 0x20) {
      this.mode4bit = !(byte & 0x10)
      this.pendingNibble = null
    } else if ((byte & 0xc0) === 0x40) {
      this.target = 'cgram'
      this.address = byte & 0x3f
    } else if (byte & 0x80) {
      this.target = 'ddram'
      this.address = byte & 0x7f
    }
  }

  displayState(): { text: string; backlightReady: boolean } {
    const characters = new Uint8Array(32).fill(0x20)
    if (this.displayOn) {
      characters.set(this.ddram.subarray(0x00, 0x10), 0)
      characters.set(this.ddram.subarray(0x40, 0x50), 16)
    }
    return {
      text: [0, 16]
        .map((off) =>
          String.fromCharCode(...characters.subarray(off, off + 16))
        )
        .join('\n'),
      backlightReady: this.displayOn
    }
  }
}

// サーボPWMパルス幅（µs）→角度。Arduino Servo既定 544-2400µs。
export function servoAngleFromPulseUs(pulseUs: number): number {
  const angle = ((pulseUs - 544) / (2400 - 544)) * 180
  return Math.min(180, Math.max(0, angle))
}

interface PinHistory {
  level: boolean
  since: number
  segments: Array<{ start: number; end: number; level: boolean }>
}

export class DiagramModel {
  parts: Map<string, DiagramPart>
  connections: Array<[string, string, string]>
  warnings: string[]
  private runner: AvrRunner
  private buttonPressed = new Map<string, boolean>()
  private potRatio = new Map<string, number>()
  private drivenPins = new Set<string>()
  servoAngles = new Map<string, number>()
  private servoRising = new Map<string, number>()
  lcds = new Map<string, Hd44780>()
  private pinHistory = new Map<string, PinHistory>()
  private unsubscribeEdge: (() => void) | null

  constructor(diagram: unknown, runner: AvrRunner) {
    const { parts, connections, warnings } = parseDiagram(diagram)
    this.parts = parts
    this.connections = connections
    this.warnings = warnings
    this.runner = runner
    for (const part of parts.values()) {
      if (part.kind === 'potentiometer') {
        const value = Number(part.attrs.value)
        this.potRatio.set(
          part.id,
          Number.isFinite(value)
            ? Math.min(1, Math.max(0, value / 100))
            : 0.5
        )
      } else if (part.kind === 'lcd1602') {
        this.lcds.set(part.id, new Hd44780())
        if (part.attrs.pins === 'i2c') {
          this.warnings.push(
            t('arduino.emulator.lcdI2cUnsupported', { id: part.id })
          )
        }
      }
    }
    this.unsubscribeEdge = runner.onPinEdge((edge) => this.onPinEdge(edge))
    this.updateDrives()
  }

  dispose(): void {
    this.unsubscribeEdge?.()
    for (const pin of this.drivenPins) {
      this.runner.setInputOverride(pin, null)
    }
    this.drivenPins.clear()
  }

  // --- ネット解決 -------------------------------------------------------
  // 接続グラフをBFSする。抵抗は導通、ボタン内部は常時導通、
  // 押下中は1側-2側も導通として扱う。
  private netEndpoints(
    start: string,
    options: { throughButton?: boolean } = {}
  ): Set<string> {
    const throughButton = options.throughButton ?? true
    const adjacency = new Map<string, string[]>()
    const addEdge = (a: string, b: string) => {
      if (!adjacency.has(a)) adjacency.set(a, [])
      if (!adjacency.has(b)) adjacency.set(b, [])
      adjacency.get(a)!.push(b)
      adjacency.get(b)!.push(a)
    }
    for (const [from, to] of this.connections) addEdge(from, to)
    for (const part of this.parts.values()) {
      if (part.kind === 'resistor') {
        addEdge(`${part.id}:1`, `${part.id}:2`)
      } else if (part.kind === 'pushbutton') {
        addEdge(`${part.id}:1.l`, `${part.id}:1.r`)
        addEdge(`${part.id}:2.l`, `${part.id}:2.r`)
        if (throughButton && this.buttonPressed.get(part.id)) {
          addEdge(`${part.id}:1.l`, `${part.id}:2.l`)
        }
      }
    }
    const seen = new Set([start])
    const queue = [start]
    while (queue.length) {
      const current = queue.shift()!
      for (const next of adjacency.get(current) || []) {
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    return seen
  }

  private netSources(
    endpoint: string,
    options?: { throughButton?: boolean }
  ): { pins: string[]; rails: Set<string> } {
    const pins: string[] = []
    const rails = new Set<string>()
    for (const ep of this.netEndpoints(endpoint, options)) {
      const sep = ep.indexOf(':')
      if (sep < 0) continue
      const part = this.parts.get(ep.slice(0, sep))
      if (!part || part.kind !== 'board') continue
      const mapped = BOARD_PINS[ep.slice(sep + 1)]
      if (!mapped) continue
      if (mapped.startsWith('rail:')) rails.add(mapped.slice(5))
      else if (!pins.includes(mapped)) pins.push(mapped)
    }
    return { pins, rails }
  }

  private pinForEndpoint(endpoint: string): string | null {
    return this.netSources(endpoint).pins[0] || null
  }

  // --- 入力駆動（ボタン / ポテンショメータ） -----------------------------
  setButtonPressed(id: string, pressed: boolean): void {
    this.buttonPressed.set(id, !!pressed)
    this.updateDrives()
  }

  setPotRatio(id: string, ratio: number): void {
    this.potRatio.set(id, Math.min(1, Math.max(0, ratio)))
    this.updateDrives()
  }

  updateDrives(): void {
    const desired = new Map<string, number>()
    for (const part of this.parts.values()) {
      if (part.kind === 'potentiometer') {
        const sig = this.netSources(`${part.id}:SIG`)
        const vcc = this.netSources(`${part.id}:VCC`)
        const gnd = this.netSources(`${part.id}:GND`)
        const ratio = this.potRatio.get(part.id) ?? 0.5
        const reversed = vcc.rails.has('GND') && gnd.rails.has('5V')
        const voltage = (reversed ? 1 - ratio : ratio) * 5
        for (const pin of sig.pins) desired.set(pin, voltage)
      } else if (part.kind === 'pushbutton') {
        const pressed = !!this.buttonPressed.get(part.id)
        const sideA = this.netSources(`${part.id}:1.l`, {
          throughButton: false
        })
        const sideB = this.netSources(`${part.id}:2.l`, {
          throughButton: false
        })
        const driveSide = (
          side: { pins: string[]; rails: Set<string> },
          other: { pins: string[]; rails: Set<string> }
        ) => {
          for (const pin of side.pins) {
            if (pressed) {
              if (other.rails.has('GND')) desired.set(pin, 0)
              else if (other.rails.has('5V')) desired.set(pin, 5)
              else if (other.rails.has('3.3V')) desired.set(pin, 3.3)
              else if (other.pins.length) {
                const info = this.runner.pinInfo(other.pins[0])
                if (info && info.level !== null) {
                  desired.set(pin, info.level ? 5 : 0)
                }
              }
            } else {
              const info = this.runner.pinInfo(pin)
              if (info && info.mode === 'inputPullUp') desired.set(pin, 5)
            }
          }
        }
        driveSide(sideA, sideB)
        driveSide(sideB, sideA)
      }
    }
    for (const pin of this.drivenPins) {
      if (!desired.has(pin)) this.runner.setInputOverride(pin, null)
    }
    for (const [pin, voltage] of desired) {
      this.runner.setInputOverride(pin, voltage)
    }
    this.drivenPins = new Set(desired.keys())
  }

  // --- ピンエッジ（サーボ / LCD / デューティ履歴） ------------------------
  private onPinEdge({ port, bit, level, cycles }: PinEdge): void {
    const pinName = PIN_BY_PORT_BIT[`${port}${bit}`]
    if (!pinName) return
    let history = this.pinHistory.get(pinName)
    if (!history) {
      history = { level, since: cycles, segments: [] }
      this.pinHistory.set(pinName, history)
    } else if (history.level !== level) {
      history.segments.push({
        start: history.since,
        end: cycles,
        level: history.level
      })
      history.level = level
      history.since = cycles
      const cutoff = cycles - 1600000 // 100ms分だけ保持
      history.segments = history.segments.filter((s) => s.end > cutoff)
    }
    for (const part of this.parts.values()) {
      if (part.kind !== 'servo') continue
      if (this.pinForEndpoint(`${part.id}:PWM`) !== pinName) continue
      if (level) {
        this.servoRising.set(part.id, cycles)
      } else if (this.servoRising.has(part.id)) {
        const pulseUs = (cycles - this.servoRising.get(part.id)!) / 16
        if (pulseUs >= 300 && pulseUs <= 3000) {
          this.servoAngles.set(part.id, servoAngleFromPulseUs(pulseUs))
        }
        this.servoRising.delete(part.id)
      }
    }
    if (!level) {
      for (const part of this.parts.values()) {
        if (part.kind !== 'lcd1602') continue
        if (this.pinForEndpoint(`${part.id}:E`) !== pinName) continue
        this.latchLcd(part)
      }
    }
  }

  private latchLcd(part: DiagramPart): void {
    const lcd = this.lcds.get(part.id)
    if (!lcd) return
    const levelOf = (pinLabel: string): number => {
      const sources = this.netSources(`${part.id}:${pinLabel}`)
      if (sources.rails.has('5V')) return 1
      if (sources.rails.has('GND')) return 0
      const pin = sources.pins[0]
      if (!pin) return 0
      const info = this.runner.pinInfo(pin)
      return info && info.level ? 1 : 0
    }
    if (levelOf('RW')) return
    const rs = levelOf('RS')
    const hasLowBits = ['D0', 'D1', 'D2', 'D3'].some(
      (label) => this.netSources(`${part.id}:${label}`).pins.length > 0
    )
    if (hasLowBits) {
      let byte = 0
      for (let i = 0; i < 8; i++) byte |= levelOf(`D${i}`) << i
      lcd.writeByte(rs, byte)
    } else {
      let nibble = 0
      for (let i = 0; i < 4; i++) nibble |= levelOf(`D${4 + i}`) << i
      lcd.writeNibble(rs, nibble)
    }
  }

  /** ピンの平均レベル（0-1、直近30ms）。PWMの明るさ近似用。 */
  pinAverageLevel(pinName: string, nowCycles: number): number {
    const history = this.pinHistory.get(pinName)
    const info = this.runner.pinInfo(pinName)
    if (!history) {
      if (!info) return 0
      return info.level ? 1 : info.mode === 'inputPullUp' ? 1 : 0
    }
    const windowCycles = 480000 // 30ms @16MHz
    const from = nowCycles - windowCycles
    let high = 0
    let total = 0
    const addSegment = (start: number, end: number, level: boolean) => {
      const s = Math.max(start, from)
      const e = Math.min(end, nowCycles)
      if (e <= s) return
      total += e - s
      if (level) high += e - s
    }
    for (const seg of history.segments) {
      addSegment(seg.start, seg.end, seg.level)
    }
    addSegment(history.since, nowCycles, history.level)
    if (total === 0) return history.level ? 1 : 0
    if (total < windowCycles) {
      const rest = windowCycles - total
      total = windowCycles
      if (history.level) high += rest
    }
    return high / total
  }

  private netVoltage(
    endpoint: string,
    nowCycles: number,
    pick: 'min' | 'max'
  ): number {
    const { pins, rails } = this.netSources(endpoint)
    const voltages: number[] = []
    if (rails.has('5V')) voltages.push(5)
    if (rails.has('3.3V')) voltages.push(3.3)
    if (rails.has('GND')) voltages.push(0)
    for (const pin of pins) {
      voltages.push(this.pinAverageLevel(pin, nowCycles) * 5)
    }
    if (voltages.length === 0) return 0
    return pick === 'min' ? Math.min(...voltages) : Math.max(...voltages)
  }

  ledBrightness(part: DiagramPart, nowCycles: number): number {
    const anode = this.netVoltage(`${part.id}:A`, nowCycles, 'max')
    const cathode = this.netVoltage(`${part.id}:C`, nowCycles, 'min')
    return Math.min(1, Math.max(0, (anode - cathode) / 5))
  }

  lcdBacklight(part: DiagramPart): boolean {
    const a = this.netSources(`${part.id}:A`)
    const k = this.netSources(`${part.id}:K`)
    if (a.rails.has('GND') || k.rails.has('5V')) return false
    if (a.pins.length) {
      const info = this.runner.pinInfo(a.pins[0])
      if (info && info.level === false) return false
    }
    return true
  }

  /**
   * 配線ごとの光り具合（0-1、connectionsと同じ順序）。
   * ネット電圧の平均レベルで決める。PWM信号（サーボ等）は
   * デューティが小さいため、H区間がある配線は最低限光らせる。
   */
  wireLevels(nowCycles: number): number[] {
    return this.connections.map(([from, to]) => {
      const voltage = Math.max(
        this.netVoltage(from, nowCycles, 'max'),
        this.netVoltage(to, nowCycles, 'max')
      )
      const level = Math.min(1, Math.max(0, voltage / 5))
      return level <= 0.001 ? 0 : 0.3 + 0.7 * level
    })
  }

  /** 表示用スナップショット（Webviewへ送る）。 */
  snapshot(nowCycles: number): {
    wires: number[]
    leds: Record<string, number>
    servos: Record<string, number>
    lcds: Record<string, { text: string; backlight: boolean }>
    boardLed13: boolean
  } {
    const leds: Record<string, number> = {}
    const lcds: Record<string, { text: string; backlight: boolean }> = {}
    for (const part of this.parts.values()) {
      if (part.kind === 'led') {
        leds[part.id] = this.ledBrightness(part, nowCycles)
      } else if (part.kind === 'lcd1602') {
        const lcd = this.lcds.get(part.id)
        if (lcd) {
          lcds[part.id] = {
            text: lcd.displayState().text,
            backlight: this.lcdBacklight(part)
          }
        }
      }
    }
    const info13 = this.runner.pinInfo('pin 13')
    return {
      wires: this.wireLevels(nowCycles),
      leds,
      servos: Object.fromEntries(this.servoAngles),
      lcds,
      boardLed13: !!(info13 && info13.level)
    }
  }
}
