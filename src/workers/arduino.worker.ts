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

const CDN_BASE =
  'https://cdn.jsdelivr.net/npm/@horang-corp/avr-gcc-wasm@0.2.0/'

export interface ArduinoCompileRequest {
  type: 'compile'
  id: number
  /** 前処理済みスケッチ（C++ソース） */
  source: string
  /** スケッチと同じフォルダのヘッダ等（/build配下に配置） */
  localFiles: Record<string, string>
  /** スケッチがincludeしているライブラリ名（資産選択用） */
  includes: string[]
}

export type ArduinoCompileResponse =
  | { type: 'progress'; id: number; message: string }
  | {
      type: 'done'
      id: number
      hex: string
      flashBytes: number
      sramBytes: number
      stderr: string[]
    }
  | { type: 'error'; id: number; message: string; stderr: string[] }

/* eslint-disable @typescript-eslint/no-explicit-any */
type AnyModule = any

const UNO_APP_FLASH_BYTES = 32256 // 32KB - optiboot 512B
export { UNO_APP_FLASH_BYTES }

function post(message: ArduinoCompileResponse): void {
  ;(self as unknown as Worker).postMessage(message)
}

async function fetchBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(new URL(path, CDN_BASE))
  if (!res.ok) throw new Error(`資産取得失敗 ${path}: HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

interface Manifest {
  headerFiles: string[]
  objectGroups: Record<string, string[]>
  libs: string[]
}

let manifestPromise: Promise<Manifest> | null = null
function getManifest(): Promise<Manifest> {
  manifestPromise ??= fetch(new URL('assets/manifest.json', CDN_BASE)).then(
    async (res) => {
      if (!res.ok) throw new Error(`manifest取得失敗: HTTP ${res.status}`)
      return (await res.json()) as Manifest
    }
  )
  return manifestPromise
}

/**
 * 取得するヘッダを絞る。全504ファイル約30MBの大半は他MCU用io*.hと
 * Adafruitフォント等で、ATmega328Pの通常スケッチには不要。
 * 対応ライブラリをincludeしている場合だけその分を追加する。
 */
function selectHeaders(manifest: Manifest, includes: string[]): string[] {
  const wantLib = (name: string): boolean =>
    includes.some((inc) => inc.toLowerCase().includes(name))
  return manifest.headerFiles.filter((path) => {
    if (path.startsWith('/arduino/')) return true
    if (path.startsWith('/sysroot/gcc/')) return true
    if (path.startsWith('/sysroot/avr/include/avr/io')) {
      // io.h と iom328p.h のみ（他MCU用は不要）
      return path.endsWith('/io.h') || path.endsWith('/iom328p.h')
    }
    if (path.startsWith('/sysroot/')) return true
    if (path.startsWith('/libraries/Servo/')) return true
    if (path.startsWith('/libraries/Adafruit_GFX_Library/Fonts/')) {
      return includes.some((inc) => inc.includes('Fonts/'))
    }
    if (path.startsWith('/libraries/Adafruit_GFX_Library/')) {
      return wantLib('adafruit_gfx') || wantLib('adafruit_ssd1306')
    }
    if (path.startsWith('/libraries/Adafruit_SSD1306/')) {
      return wantLib('adafruit_ssd1306')
    }
    if (path.startsWith('/libraries/Adafruit_BusIO/')) {
      return (
        wantLib('adafruit') || wantLib('dht') || wantLib('vl53l0x')
      )
    }
    if (path.startsWith('/libraries/Adafruit_Unified_Sensor/')) {
      return wantLib('adafruit') || wantLib('dht')
    }
    if (path.startsWith('/libraries/Adafruit_BMP085_Library/')) {
      return wantLib('adafruit_bmp085')
    }
    if (path.startsWith('/libraries/DHT_sensor_library/')) {
      return wantLib('dht')
    }
    if (path.startsWith('/libraries/VL53L0X/')) return wantLib('vl53l0x')
    if (path.startsWith('/libraries/Firmata/')) return wantLib('firmata')
    return false
  })
}

function selectObjects(manifest: Manifest, includes: string[]): string[] {
  const has = (name: string): boolean =>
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
  stderr: string[]
): Promise<Uint8Array> {
  const factory = (
    (await import(/* @vite-ignore */ `${CDN_BASE}tools/${tool}.mjs`)) as {
      default: (options: Record<string, unknown>) => Promise<AnyModule>
    }
  ).default
  const mod = await factory({
    noInitialRun: true,
    locateFile: (path: string) =>
      path.endsWith('.wasm') ? `${CDN_BASE}tools/${tool}.wasm` : path,
    print: () => {},
    printErr: (line: string) => {
      if (line) stderr.push(line)
    }
  })
  await setup(mod.FS)
  try {
    mod.callMain(args)
  } catch (error) {
    const e = error as { status?: number; message?: string }
    if (e.status !== 0 && !/exit\(0\)/.test(String(e.message ?? error))) {
      throw new Error(`${tool} が失敗しました`)
    }
  }
  try {
    return mod.FS.readFile(outputPath) as Uint8Array
  } catch {
    throw new Error(`${tool} が ${outputPath} を生成しませんでした`)
  }
}

const COMPILE_ARGS = [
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
  '/build/sketch.cpp',
  '-mn-flash=1',
  '-mno-skip-bug',
  '-dumpbase',
  'sketch.cpp',
  '-mmcu=avr5',
  '-auxbase-strip',
  '/build/sketch.s',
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
  '/build/sketch.s'
]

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
  try {
    post({
      type: 'progress',
      id: req.id,
      message:
        'avr-gcc（wasm）とArduino coreをロード中…（初回のみダウンロード）'
    })
    const manifest = await getManifest()
    const headers = selectHeaders(manifest, req.includes)
    const headerData = await Promise.all(
      headers.map(async (path) => ({
        path,
        data: await fetchBytes(`assets/fs${path}`)
      }))
    )
    post({ type: 'progress', id: req.id, message: 'コンパイル中…' })
    const assembly = await runTool(
      'cc1plus',
      COMPILE_ARGS,
      (fs) => {
        for (const { path, data } of headerData) writeFile(fs, path, data)
        for (const [name, content] of Object.entries(req.localFiles)) {
          writeFile(fs, `/build/${name}`, content)
        }
        writeFile(fs, '/build/sketch.cpp', req.source)
      },
      '/build/sketch.s',
      stderr
    )
    const object = await runTool(
      'avr-as',
      ['-mmcu=atmega328p', '-o', '/build/sketch.o', '/build/sketch.s'],
      (fs) => writeFile(fs, '/build/sketch.s', assembly),
      '/build/sketch.o',
      stderr
    )
    const objectPaths = selectObjects(manifest, req.includes)
    const [objectData, libData, ldscript] = await Promise.all([
      Promise.all(
        objectPaths.map(async (path) => ({
          path,
          data: await fetchBytes(`assets${path}`)
        }))
      ),
      Promise.all(
        manifest.libs.map(async (path) => ({
          path,
          data: await fetchBytes(`assets${path}`)
        }))
      ),
      fetchBytes('assets/ldscripts/avr5.xn')
    ])
    post({ type: 'progress', id: req.id, message: 'リンク中…' })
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
        ...objectPaths,
        '-L/libs',
        '-lm',
        '-lc',
        '-lgcc'
      ],
      (fs) => {
        writeFile(fs, '/build/sketch.o', object)
        writeFile(fs, '/ldscripts/avr5.xn', ldscript)
        for (const { path, data } of [...objectData, ...libData]) {
          writeFile(fs, path, data)
        }
      },
      '/build/sketch.elf',
      stderr
    )
    const hexBytes = await runTool(
      'avr-objcopy',
      ['-O', 'ihex', '-R', '.eeprom', '/build/sketch.elf', '/build/sketch.hex'],
      (fs) => writeFile(fs, '/build/sketch.elf', elf),
      '/build/sketch.hex',
      stderr
    )
    const hex = new TextDecoder().decode(hexBytes)
    post({
      type: 'done',
      id: req.id,
      hex,
      flashBytes: flashBytesOfHex(hex),
      sramBytes: sramBytesOfElf(elf),
      stderr
    })
  } catch (error) {
    post({
      type: 'error',
      id: req.id,
      message: error instanceof Error ? error.message : String(error),
      stderr
    })
  }
}

self.addEventListener('message', (event: MessageEvent) => {
  const req = event.data as ArduinoCompileRequest
  if (req.type === 'compile') void compile(req)
})
