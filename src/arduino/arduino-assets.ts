// Arduino資産（@horang-corp/avr-gcc-wasm同梱のcore/avr-libc/ライブラリ
// ヘッダ）の共有定義。コンパイルWorkerとclangd連携の両方から使う。
// 資産はjsDelivr CDNから遅延ロードし、SWツールチェーンキャッシュ対象。

export { ARDUINO_CDN_BASE } from '../core/toolchain'
import { t } from '../i18n'
import { asStringArray, isRecord } from '../core/validate'
import { ARDUINO_CDN_BASE } from '../core/toolchain'
import { fetchWithTimeout } from '../core/net'

export interface ArduinoManifest {
  headerFiles: string[]
  objectGroups: Record<string, string[]>
  libs: string[]
}

let manifestPromise: Promise<ArduinoManifest> | null = null

export function fetchArduinoManifest(): Promise<ArduinoManifest> {
  manifestPromise ??= fetchWithTimeout(new URL('assets/manifest.json', ARDUINO_CDN_BASE))
    .then(async (res) => {
      if (!res.ok) throw new Error(t('arduino.assets.manifestHttp', { status: res.status }))
      const raw: unknown = await res.json()
      if (!isRecord(raw)) throw new Error(t('arduino.assets.manifestInvalid'))
      const objectGroups: Record<string, string[]> = {}
      if (isRecord(raw.objectGroups)) {
        for (const [name, files] of Object.entries(raw.objectGroups)) {
          objectGroups[name] = asStringArray(files)
        }
      }
      return {
        headerFiles: asStringArray(raw.headerFiles),
        objectGroups,
        libs: asStringArray(raw.libs)
      }
    })
    .catch((error) => {
      manifestPromise = null
      throw error
    })
  return manifestPromise
}

/**
 * 取得するヘッダを絞る。全504ファイルの大半は他MCU用io*.hと
 * Adafruitフォント等で、ATmega328Pの通常スケッチには不要。
 * 対応ライブラリをincludeしている場合だけその分を追加する。
 */
export function selectArduinoHeaders(
  manifest: ArduinoManifest,
  includes: string[]
): string[] {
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
      return wantLib('adafruit') || wantLib('dht') || wantLib('vl53l0x')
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

/** ヘッダ資産をテキストで取得する（clangd FS投入用）。パス→内容。 */
export async function fetchArduinoHeaderTexts(
  includes: string[]
): Promise<Record<string, string>> {
  const manifest = await fetchArduinoManifest()
  const paths = selectArduinoHeaders(manifest, includes)
  const entries = await Promise.all(
    paths.map(async (path) => {
      const res = await fetchWithTimeout(new URL(`assets/fs${path}`, ARDUINO_CDN_BASE))
      if (!res.ok) throw new Error(t('arduino.assets.fetchHttp', { path, status: res.status }))
      return [path, await res.text()] as const
    })
  )
  return Object.fromEntries(entries)
}

/** コンパイル時（arduino.worker COMPILE_ARGS）と揃えた定義・includeパス。 */
export const ARDUINO_DEFINES = [
  '-D__AVR_ATmega328P__',
  '-D__AVR_DEVICE_NAME__=atmega328p',
  '-DF_CPU=16000000L',
  '-DARDUINO=10819',
  '-DARDUINO_AVR_UNO',
  '-DARDUINO_ARCH_AVR'
]

export const ARDUINO_INCLUDE_DIRS = [
  '/arduino/core',
  '/arduino/variant',
  '/arduino/libraries/Wire/src',
  '/arduino/libraries/Wire/src/utility',
  '/arduino/libraries/SPI/src',
  '/libraries/Servo/src',
  '/libraries/Servo/src/avr',
  '/libraries/Firmata',
  '/libraries/Firmata/utility',
  '/libraries/Adafruit_BMP085_Library',
  '/libraries/DHT_sensor_library',
  '/libraries/Adafruit_GFX_Library',
  '/libraries/Adafruit_SSD1306',
  '/libraries/VL53L0X',
  '/libraries/Adafruit_BusIO',
  '/libraries/Adafruit_Unified_Sensor'
]

/** clangdへ渡すArduino向けフラグ（dirはスケッチのあるフォルダ）。 */
export function arduinoClangFlags(
  dir: string,
  userIncludeDirs: string[] = []
): string[] {
  return [
    '--target=avr',
    '-mmcu=atmega328p',
    ...ARDUINO_DEFINES,
    '-nostdinc',
    '-isystem',
    '/sysroot/gcc/include',
    '-isystem',
    '/sysroot/avr/include',
    '-I',
    dir,
    // ユーザーライブラリは同梱ライブラリより優先
    ...userIncludeDirs.flatMap((includeDir) => ['-I', includeDir]),
    ...ARDUINO_INCLUDE_DIRS.flatMap((includeDir) => ['-I', includeDir]),
    '-std=gnu++11',
    '-fpermissive',
    '-fno-exceptions',
    '-fno-rtti'
  ]
}

const ARDUINO_INCLUDE_RE =
  /#\s*include\s*[<"](Arduino|Wire|SPI|Servo|Firmata|DHT|Adafruit_\w+|VL53L0X)\.h[>"]/

/**
 * Arduino向けファイルか判定する。.inoは常にArduino。
 * .cpp/.h等はArduino系ヘッダのinclude、または同じフォルダに
 * .inoがある場合にArduino向けとみなす。
 */
export function isArduinoSource(
  path: string,
  text: string | null,
  hasSiblingIno = false
): boolean {
  if (/\.ino$/i.test(path)) return true
  if (!/\.(cpp|cc|cxx|c|h|hpp|hh|hxx)$/i.test(path)) return false
  if (hasSiblingIno) return true
  return text != null && ARDUINO_INCLUDE_RE.test(text)
}

export function sketchIncludes(source: string): string[] {
  return [...source.matchAll(/#\s*include\s*[<"]([^>"]+)[>"]/g)].map(
    (m) => m[1]
  )
}

/** 関数定義からプロトタイプを生成する（setup/loop・宣言済みは除外）。 */
export function extractPrototypes(source: string): string[] {
  const prototypes: string[] = []
  const declared = new Set<string>()
  for (const m of source.matchAll(
    /^\s*(?:static\s+|inline\s+)?[\w:<>,*&]+\s+(\w+)\s*\([^;{}]*\)\s*;/gm
  )) {
    declared.add(m[1])
  }
  const definition =
    /^([ \t]*(?:static\s+|inline\s+)?[\w:<>,*&]+(?:\s+[\w:<>,*&]+)*?)\s+(\w+)\s*\(([^;{}]*)\)\s*\{/gm
  for (const m of source.matchAll(definition)) {
    const [, returnType, name, args] = m
    if (name === 'setup' || name === 'loop') continue
    if (['if', 'for', 'while', 'switch', 'return'].includes(name)) continue
    if (declared.has(name)) continue
    // デフォルト引数はプロトタイプ側に残すと再定義になるため除去
    const cleanArgs = args.replace(/=[^,)]+/g, '').trim()
    prototypes.push(`${returnType.trim()} ${name}(${cleanArgs});`)
    declared.add(name)
  }
  return prototypes
}

/**
 * clangdへ送る.inoテキストの変換。Arduino前処理（Arduino.h自動includeと
 * プロトタイプ生成）を、行数を変えずに適用する（診断・補完の行位置を
 * エディタと一致させるため）。挿入はinclude群の直後の行の先頭へ
 * 同一行で足すため、その行だけ列位置がずれる。
 */
export function transformSketchForClangd(source: string): string {
  // Arduino.h自動includeはclangdフラグの -include Arduino.h で行う
  // （同一行挿入ではプリプロセッサ指令がプロトタイプを飲み込むため）
  const prototypes = extractPrototypes(source)
  if (prototypes.length === 0) return source
  const prefix = prototypes.join(' ')
  const lines = source.split('\n')
  // #include群（と空行・コメント行）を飛ばした最初の行へ同一行で足す。
  // #include自体は行頭でなければならないため、その行には足せない
  let insertAt = lines.findIndex((line) => {
    const trimmed = line.trim()
    return (
      trimmed !== '' &&
      !trimmed.startsWith('#') &&
      !trimmed.startsWith('//')
    )
  })
  if (insertAt === -1) insertAt = lines.length - 1
  lines[insertAt] = `${prefix} ${lines[insertAt]}`
  return lines.join('\n')
}
