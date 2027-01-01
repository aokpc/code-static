// Arduino (ATmega328P) コンパイルWorker。
//
// コンパイラは @horang-corp/avr-gcc-wasm 0.2.0（avr-gcc 7.3.0 + binutils 2.42
// をEmscriptenでwasm化したもの、GPL-3.0）をjsDelivr CDNから遅延ロードする。
// GCCドライバはvfork依存のため使わず、cc1plus → avr-as → avr-ld →
// avr-objcopy を直接駆動する（パッケージ同梱のfirmware-builder.jsと同じ方式だが、
// こちらは取得資産をATmega328Pに必要な分へ絞り、ELFからSRAM使用量も出す）。
// Arduino core / Wire / SPI / Servo のオブジェクトはパッケージ同梱の
// プリコンパイル済み資産（Arduino AVR core、LGPL-2.1+）を使う。
// 資産はSWのツールチェーンキャッシュ対象（初回のみダウンロード）。

import { setLocaleOverride, t } from '../i18n'
import { postToMain, serialMessageHandler } from './post'
import { base64ToBytes as fromBase64, bytesToBase64 as toBase64 } from '../core/bytes'
import { fetchBytesCapped, importVerifiedModule } from '../core/integrity'
import {
  ARDUINO_CDN_BASE as CDN_BASE,
  fetchArduinoManifest,
  selectArduinoHeaders,
  type ArduinoManifest as Manifest
} from '../arduino/arduino-assets'
import type { ARDUINO_TOOLS } from '../core/toolchain'

export interface ArduinoCompileRequest {
  type: 'compile'
  id: number
  /** 表示言語（Worker側メッセージ用） */
  locale?: 'ja' | 'en'
  /** 前処理済みスケッチ（C++ソース） */
  source: string
  /** スケッチと同じフォルダのヘッダ等（/build配下に配置） */
  localFiles: Record<string, string>
  /** スケッチがincludeしているライブラリ名（資産選択用） */
  includes: string[]
  /** インストール済みユーザーライブラリ（arduino-libs.tsが収集） */
  userLibraries?: {
    files: Record<string, string>
    includeDirs: string[]
    sources: string[]
    names: string[]
  }
  /** ライブラリオブジェクトキャッシュ（ソースパス -> base64）。内容ハッシュで検証済みのものだけ渡される */
  cachedObjects?: Record<string, string>
}

export type ArduinoCompileResponse =
  | { type: 'progress'; id: number; message: string; percent?: number }
  | { type: 'log'; id: number; message: string }
  | {
      type: 'done'
      id: number
      hex: string
      flashBytes: number
      sramBytes: number
      stderr: string[]
      /** 今回コンパイルしたライブラリオブジェクト（キャッシュ保存用） */
      compiledObjects: Record<string, string>
    }
  | { type: 'error'; id: number; message: string; stderr: string[] }

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyModule = any

const UNO_APP_FLASH_BYTES = 32256 // 32KB - optiboot 512B
export { UNO_APP_FLASH_BYTES }

const post = postToMain<ArduinoCompileResponse>

type LogFn = (message: string) => void

async function fetchBytes(path: string, log?: LogFn): Promise<Uint8Array> {
  const url = new URL(path, CDN_BASE).href
  // SafariではCDN取得が無応答のまま止まることがある（Chromeでは再現
  // しない）。取得失敗・ストール時は1回だけ再試行し、詳細ログに残す
  for (let attempt = 1; ; attempt++) {
    const started = performance.now()
    try {
      const bytes = await fetchBytesCapped(
        url,
        64 * 1024 * 1024,
        t('worker.arduino.assetLabel', { path })
      )
      const ms = Math.round(performance.now() - started)
      if (ms >= 5000 || attempt > 1) {
        log?.(
          t('worker.arduino.logFetch', {
            path,
            bytes: bytes.length,
            ms,
            attempt
          })
        )
      }
      return bytes
    } catch (error) {
      const ms = Math.round(performance.now() - started)
      log?.(
        t('worker.arduino.logFetchFailed', {
          path,
          ms,
          attempt,
          message: error instanceof Error ? error.message : String(error)
        })
      )
      if (attempt >= 2) throw error
    }
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(t('worker.arduino.logTimeout', { label, seconds: ms / 1000 }))
          ),
        ms
      )
    )
  ])
}

/**
 * ツールJS（.mjs）のSHA-256。wasm資産はlocateFile経由で対象外。
 * ツール名の単一定義は toolchain.ts の ARDUINO_TOOLS
 * （オフライン一括取得の対象と揃えるため型で縛る）。
 */
const TOOL_SHA256: Record<(typeof ARDUINO_TOOLS)[number], string> = {
  cc1plus: 'b33f286338e5774ed705f321d05556a533bf8b43dd8f832144905b2bce08e2d7',
  'avr-as': 'f87023c95bb4fb900a8787eadf8058b657fbc8117aa212e1faf629e20ed5a38b',
  'avr-ld': 'f7e7434ee053a8b86349e20b828cbc96e5b7dde7596ea992d775b70881dc1229',
  'avr-objcopy':
    '6bda2f075bcbab021b5506175631008ef1f0db4ac8ff9ff78c2b6f7d89fb9416'
}

function selectObjects(
  manifest: Manifest,
  includes: string[],
  userLibraryNames: string[] = []
): string[] {
  // ユーザーライブラリが同名機能を提供する場合は同梱オブジェクトを
  // リンクしない（重複シンボル防止。ユーザーライブラリ優先）
  const userProvides = (name: string): boolean =>
    userLibraryNames.some((lib) =>
      lib.toLowerCase().replace(/[^a-z0-9]/g, '').includes(name)
    )
  const has = (name: string): boolean =>
    !userProvides(name) &&
    includes.some((inc) => inc.toLowerCase().includes(name))
  const objects = ['/objects/core_abi.o']
  for (const path of manifest.objectGroups.base ?? []) {
    if (path.includes('/core_')) objects.push(path)
    else if (path.endsWith('lib_SPI.o') && has('spi')) objects.push(path)
    else if (
      (path.endsWith('lib_Wire.o') || path.endsWith('lib_twi.o')) &&
      has('wire')
    ) {
      objects.push(path)
    } else if (path.endsWith('lib_Servo.o') && has('servo')) {
      objects.push(path)
    } else if (path.endsWith('lib_Firmata.o') && has('firmata')) {
      objects.push(path)
    } else if (path.endsWith('lib_DHT.o') && has('dht')) {
      objects.push(path)
    } else if (path.endsWith('lib_BMP085.o') && has('adafruit_bmp085')) {
      objects.push(path)
    } else if (
      (path.endsWith('lib_BusIO_Register.o') ||
        path.endsWith('lib_I2CDevice.o') ||
        path.endsWith('lib_SPIDevice.o')) &&
      has('adafruit')
    ) {
      objects.push(path)
    }
  }
  if (has('adafruit_ssd1306') || has('adafruit_gfx')) {
    objects.push(...(manifest.objectGroups.oled ?? []))
  }
  if (has('vl53l0x')) objects.push(...(manifest.objectGroups.tof ?? []))
  return objects
}

function ensureDir(fs: AnyModule, dir: string): void {
  if (!dir || dir === '/') return
  let current = ''
  for (const part of dir.split('/').filter(Boolean)) {
    current += `/${part}`
    try {
      fs.mkdir(current)
    } catch {
      // 既存なら無視
    }
  }
}

function writeFile(fs: AnyModule, path: string, data: Uint8Array | string): void {
  ensureDir(fs, path.split('/').slice(0, -1).join('/'))
  fs.writeFile(path, data)
}

async function runTool(
  tool: string,
  args: string[],
  setup: (fs: AnyModule) => Promise<void> | void,
  outputPath: string,
  stderr: string[],
  log: LogFn = () => {}
): Promise<Uint8Array> {
  const expected = TOOL_SHA256[tool as (typeof ARDUINO_TOOLS)[number]]
  if (expected == null) throw new Error(t('worker.arduino.unsupportedTool', { tool }))
  const toolStarted = performance.now()
  log(t('worker.arduino.logToolFetch', { tool, url: `${CDN_BASE}tools/${tool}.mjs` }))
  const factory = (
    await withTimeout(
      importVerifiedModule<{
        default: (options: Record<string, unknown>) => Promise<AnyModule>
      }>(`${CDN_BASE}tools/${tool}.mjs`, expected, {
        label: `${tool}.mjs`
      }),
      90_000,
      `${tool}.mjs import`
    )
  ).default
  log(
    t('worker.arduino.logToolInstantiate', {
      tool,
      ms: Math.round(performance.now() - toolStarted),
      url: `${CDN_BASE}tools/${tool}.wasm`
    })
  )
  const instantiateStarted = performance.now()
  const mod = await withTimeout(
    factory({
    noInitialRun: true,
    locateFile: (path: string) =>
      path.endsWith('.wasm') ? `${CDN_BASE}tools/${tool}.wasm` : path,
    // Safariでは同一ページ2回目のコンパイルでリンク段階（avr-ld）が
    // 無応答になる報告がある。Workerはコンパイルごとに作り直しており
    // 再利用していないため、SWキャッシュ済みwasmに対する
    // WebAssembly.instantiateStreaming経路を疑い、バイト列取得
    // （ストールタイムアウト＋再試行付き）→通常instantiateへ寄せる
    instantiateWasm: (
      imports: WebAssembly.Imports,
      success: (instance: WebAssembly.Instance) => void
    ) => {
      void (async () => {
        const bytes = await fetchBytes(`tools/${tool}.wasm`, log)
        log(
          t('worker.arduino.logWasmBytes', { tool, bytes: bytes.length })
        )
        const { instance } = await WebAssembly.instantiate(
          bytes as BufferSource,
          imports
        )
        success(instance)
      })().catch((error: unknown) => {
        log(
          t('worker.arduino.logFailed', {
            ms: Math.round(performance.now() - toolStarted),
            message:
              error instanceof Error ? error.message : String(error)
          })
        )
        throw error
      })
      return {}
    },
    print: () => {},
      printErr: (line: string) => {
        if (line) stderr.push(line)
      }
    }),
    120_000,
    `${tool}.wasm instantiate`
  )
  log(
    t('worker.arduino.logToolRun', {
      tool,
      ms: Math.round(performance.now() - instantiateStarted),
      args: args.join(' ')
    })
  )
  const runStarted = performance.now()
  await setup(mod.FS)
  try {
    mod.callMain(args)
  } catch (error) {
    const e = error as { status?: number; message?: string }
    if (e.status !== 0 && !/exit\(0\)/.test(String(e.message ?? error))) {
      throw new Error(t('worker.arduino.toolFailed', { tool }))
    }
  }
  try {
    const output = mod.FS.readFile(outputPath) as Uint8Array
    log(
      t('worker.arduino.logToolDone', {
        tool,
        ms: Math.round(performance.now() - runStarted),
        totalMs: Math.round(performance.now() - toolStarted),
        output: outputPath,
        bytes: output.length
      })
    )
    return output
  } catch {
    throw new Error(
        t('worker.arduino.toolNoOutput', { tool, output: outputPath })
      )
  }
}

function compileArgs(
  input: string,
  output: string,
  userIncludeDirs: string[] = []
): string[] {
  return [
  '-quiet',
  '-imultilib',
  'avr5',
  '-D__AVR_ATmega328P__',
  '-D__AVR_DEVICE_NAME__=atmega328p',
  '-DF_CPU=16000000L',
  '-DARDUINO=10819',
  '-DARDUINO_AVR_UNO',
  '-DARDUINO_ARCH_AVR',
  '-isystem',
  '/sysroot/gcc/include',
  '-isystem',
  '/sysroot/avr/include',
  '-I',
  '/build',
  // ユーザーライブラリは同梱ライブラリより優先する（Arduino IDE互換）
  ...userIncludeDirs.flatMap((dir) => ['-I', dir]),
  '-I',
  '/arduino/core',
  '-I',
  '/arduino/variant',
  '-I',
  '/arduino/libraries/Wire/src',
  '-I',
  '/arduino/libraries/Wire/src/utility',
  '-I',
  '/arduino/libraries/SPI/src',
  '-I',
  '/libraries/Servo/src',
  '-I',
  '/libraries/Servo/src/avr',
  '-I',
  '/libraries/Firmata',
  '-I',
  '/libraries/Firmata/utility',
  '-I',
  '/libraries/Adafruit_BMP085_Library',
  '-I',
  '/libraries/DHT_sensor_library',
  '-I',
  '/libraries/Adafruit_GFX_Library',
  '-I',
  '/libraries/Adafruit_SSD1306',
  '-I',
  '/libraries/VL53L0X',
  '-I',
  '/libraries/Adafruit_BusIO',
  '-I',
  '/libraries/Adafruit_Unified_Sensor',
  input,
  '-mn-flash=1',
  '-mno-skip-bug',
  '-dumpbase',
  input.split('/').pop() ?? 'sketch.cpp',
  '-mmcu=avr5',
  '-auxbase-strip',
  output,
  '-Os',
  '-std=gnu++11',
  '-fpermissive',
  '-fno-exceptions',
  '-fno-threadsafe-statics',
  '-fno-rtti',
  '-fno-enforce-eh-specs',
  '-ffunction-sections',
  '-fdata-sections',
  '-Wall',
  '-o',
  output
  ]
}

/** ELF32のセクションサイズからSRAM使用量（.data+.bss+.noinit）を出す。 */
function sramBytesOfElf(elf: Uint8Array): number {
  const view = new DataView(elf.buffer, elf.byteOffset, elf.byteLength)
  if (elf[0] !== 0x7f || elf[1] !== 0x45) return 0
  const shoff = view.getUint32(32, true)
  const shentsize = view.getUint16(46, true)
  const shnum = view.getUint16(48, true)
  const shstrndx = view.getUint16(50, true)
  const section = (i: number) => {
    const off = shoff + i * shentsize
    return {
      name: view.getUint32(off, true),
      size: view.getUint32(off + 20, true),
      offset: view.getUint32(off + 16, true)
    }
  }
  const strtab = section(shstrndx)
  const nameOf = (nameOff: number): string => {
    let end = strtab.offset + nameOff
    while (elf[end] !== 0) end++
    return new TextDecoder().decode(
      elf.subarray(strtab.offset + nameOff, end)
    )
  }
  let total = 0
  for (let i = 0; i < shnum; i++) {
    const s = section(i)
    const name = nameOf(s.name)
    if (name === '.data' || name === '.bss' || name === '.noinit') {
      total += s.size
    }
  }
  return total
}

function flashBytesOfHex(hex: string): number {
  let total = 0
  for (const line of hex.split(/\r?\n/)) {
    if (line.length < 11 || line[0] !== ':') continue
    if (line.slice(7, 9) === '00') total += parseInt(line.slice(1, 3), 16)
  }
  return total
}


async function compile(req: ArduinoCompileRequest): Promise<void> {
  const stderr: string[] = []
  const compiledObjects: Record<string, string> = {}
  // 進捗: 資産ロード1 + スケッチ1 + ライブラリ各1 + リンク1 + objcopy1
  const libSources = [...new Set(req.userLibraries?.sources ?? [])]
  const totalSteps = 4 + libSources.length
  let step = 0
  const compileStarted = performance.now()
  const log: LogFn = (message) => {
    post({
      type: 'log',
      id: req.id,
      message: `[arduino +${((performance.now() - compileStarted) / 1000).toFixed(1)}s] ${message}`
    })
  }
  const progress = (message: string): void => {
    step++
    post({
      type: 'progress',
      id: req.id,
      message,
      percent: Math.min(100, Math.round((step / totalSteps) * 100))
    })
  }
  // 非同期段階（取得・インスタンス化）が長引いてもホスト側の
  // 無応答検知に掛からないよう、定期的に生存ログを出す。
  // 同期実行（callMain）中はタイマーも止まるため、その停止は
  // ホスト側検知で拾える
  const heartbeat = setInterval(() => {
    log(t('worker.arduino.logHeartbeat'))
  }, 15_000)
  try {
    progress(t('worker.arduino.loading'))
    log(
      t('worker.arduino.logStart', {
        includes: req.includes.join(', ') || '-',
        libs: libSources.length,
        cached: Object.keys(req.cachedObjects ?? {}).length,
        localFiles: Object.keys(req.localFiles).length
      })
    )
    const manifestStarted = performance.now()
    const manifest = await fetchArduinoManifest()
    log(
      t('worker.arduino.logManifest', {
        ms: Math.round(performance.now() - manifestStarted),
        headers: manifest.headerFiles.length
      })
    )
    const headers = selectArduinoHeaders(manifest, req.includes)
    const headersStarted = performance.now()
    const headerData = await Promise.all(
      headers.map(async (path) => ({
        path,
        data: await fetchBytes(`assets/fs${path}`, log)
      }))
    )
    log(
      t('worker.arduino.logHeaders', {
        count: headerData.length,
        bytes: headerData.reduce((sum, h) => sum + h.data.length, 0),
        ms: Math.round(performance.now() - headersStarted)
      })
    )
    progress(t('worker.arduino.compiling'))
    const userLibs = req.userLibraries ?? {
      files: {},
      includeDirs: [],
      sources: [],
      names: []
    }
    const setupFs = (fs: AnyModule): void => {
      for (const { path, data } of headerData) writeFile(fs, path, data)
      for (const [name, content] of Object.entries(req.localFiles)) {
        writeFile(fs, `/build/${name}`, content)
      }
      for (const [path, content] of Object.entries(userLibs.files)) {
        writeFile(fs, path, content)
      }
      writeFile(fs, '/build/sketch.cpp', req.source)
    }
    const assembly = await runTool(
      'cc1plus',
      compileArgs('/build/sketch.cpp', '/build/sketch.s', userLibs.includeDirs),
      setupFs,
      '/build/sketch.s',
      stderr,
      log
    )
    if (stderr.some((line) => line.includes('fatal error'))) {
      throw new Error(t('worker.arduino.compileFailed'))
    }
    const object = await runTool(
      'avr-as',
      ['-mmcu=atmega328p', '-o', '/build/sketch.o', '/build/sketch.s'],
      (fs) => writeFile(fs, '/build/sketch.s', assembly),
      '/build/sketch.o',
      stderr,
      log
    )
    // ユーザーライブラリのソースもコンパイルする（同一ソースは1回だけ。
    // キャッシュ済みオブジェクトがあれば再利用する）
    const userObjects: { path: string; data: Uint8Array }[] = []
    for (const [index, sourcePath] of libSources.entries()) {
      const asmPath = `/build/userlib-${index}.s`
      const objPath = `/build/userlib-${index}.o`
      const cached = req.cachedObjects?.[sourcePath]
      if (cached != null) {
        progress(
          t('worker.arduino.libCached', { name: sourcePath.split('/').pop() ?? '' })
        )
        userObjects.push({ path: objPath, data: fromBase64(cached) })
        continue
      }
      progress(
        t('worker.arduino.libCompiling', {
          name: sourcePath.split('/').pop() ?? ''
        })
      )
      const libAssembly = await runTool(
        'cc1plus',
        compileArgs(sourcePath, asmPath, userLibs.includeDirs),
        setupFs,
        asmPath,
        stderr,
        log
      )
      const libObject = await runTool(
        'avr-as',
        ['-mmcu=atmega328p', '-o', objPath, asmPath],
        (fs) => writeFile(fs, asmPath, libAssembly),
        objPath,
        stderr,
        log
      )
      userObjects.push({ path: objPath, data: libObject })
      compiledObjects[sourcePath] = toBase64(libObject)
    }
    const objectPaths = selectObjects(manifest, req.includes, userLibs.names)
    const [objectData, libData, ldscript] = await Promise.all([
      Promise.all(
        objectPaths.map(async (path) => ({
          path,
          data: await fetchBytes(`assets${path}`, log)
        }))
      ),
      Promise.all(
        manifest.libs.map(async (path) => ({
          path,
          data: await fetchBytes(`assets${path}`, log)
        }))
      ),
      fetchBytes('assets/ldscripts/avr5.xn', log)
    ])
    log(
      t('worker.arduino.logLinkAssets', {
        objects: objectData.length,
        libs: libData.length,
        bytes: [...objectData, ...libData].reduce(
          (sum, o) => sum + o.data.length,
          0
        )
      })
    )
    progress(t('worker.arduino.linking'))
    const elf = await runTool(
      'avr-ld',
      [
        '-m',
        'avr5',
        // ATmega328PのSRAM開始は0x100（0x60-0xFFはI/Oレジスタ）。
        // avr5既定の0x800060のままだとグローバル変数がレジスタと重なる
        '-Tdata=0x800100',
        '--gc-sections',
        '-o',
        '/build/sketch.elf',
        '/libs/crtatmega328p.o',
        '/build/sketch.o',
        ...userObjects.map((obj) => obj.path),
        ...objectPaths,
        '-L/libs',
        '-lm',
        '-lc',
        '-lgcc'
      ],
      (fs) => {
        writeFile(fs, '/build/sketch.o', object)
        for (const obj of userObjects) writeFile(fs, obj.path, obj.data)
        writeFile(fs, '/ldscripts/avr5.xn', ldscript)
        for (const { path, data } of [...objectData, ...libData]) {
          writeFile(fs, path, data)
        }
      },
      '/build/sketch.elf',
      stderr,
      log
    )
    progress(t('worker.arduino.hexGenerating'))
    const hexBytes = await runTool(
      'avr-objcopy',
      ['-O', 'ihex', '-R', '.eeprom', '/build/sketch.elf', '/build/sketch.hex'],
      (fs) => writeFile(fs, '/build/sketch.elf', elf),
      '/build/sketch.hex',
      stderr,
      log
    )
    const hex = new TextDecoder().decode(hexBytes)
    log(
      t('worker.arduino.logDone', {
        ms: Math.round(performance.now() - compileStarted),
        flash: flashBytesOfHex(hex),
        sram: sramBytesOfElf(elf)
      })
    )
    post({
      type: 'done',
      id: req.id,
      hex,
      flashBytes: flashBytesOfHex(hex),
      sramBytes: sramBytesOfElf(elf),
      stderr,
      compiledObjects
    })
  } catch (error) {
    log(
      t('worker.arduino.logFailed', {
        ms: Math.round(performance.now() - compileStarted),
        message: error instanceof Error ? error.message : String(error)
      })
    )
    post({
      type: 'error',
      id: req.id,
      message: error instanceof Error ? error.message : String(error),
      stderr
    })
  } finally {
    clearInterval(heartbeat)
  }
}

self.addEventListener(
  'message',
  serialMessageHandler<ArduinoCompileRequest>(async (event) => {
    const req = event.data
    setLocaleOverride(req.locale ?? null)
    if (req.type === 'compile') await compile(req)
  })
)
