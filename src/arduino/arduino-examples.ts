// Arduino example一覧とコピー。
//
// 公式exampleはarduino/arduino-examples（LGPL-2.1+）、同梱ライブラリの
// exampleはArduinoCore-avr（LGPL-2.1+）/ arduino-libraries（各ライセンス、
// Servo・LiquidCrystalはLGPL-2.1+）から、jsDelivr CDN経由で遅延取得する
// （Access-Control-Allow-Origin: * / CORP: cross-originを確認済み）。
// 取得したスケッチはワークスペースへコピーして開く。example本文の
// ライセンス表記は各ファイル冒頭に含まれるため、そのまま保持する。
// インストール済みユーザーライブラリのexamplesフォルダも走査する。
import {
  ARDUINO_LIBRARIES_DIR,
  installedLibraries
} from './arduino-libs'
import { writeBytes, zenfsPromises } from '../core/vfs'
import { fetchWithTimeout } from '../core/net'
import {
  ARDUINO_CORE_LIBRARIES_BASE,
  ARDUINO_EXAMPLES_BASE,
  ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE,
  ARDUINO_SERVO_EXAMPLES_BASE
} from '../core/toolchain'

export interface ArduinoExample {
  /** 表示名（スケッチ名） */
  name: string
  /** 出所分類（公式 / ライブラリ名） */
  source: string
  /** 分類内のカテゴリ（公式の01.Basics等） */
  category?: string
  description?: string
  /** 取得URL（リモートexample） */
  url?: string
  /** ローカルパス（ユーザーライブラリexampleのフォルダ） */
  localDir?: string
  /** コンパイルに必要な未同梱ライブラリ名（インストール導線用） */
  requiresLibrary?: string
}

const OFFICIAL_BASE = ARDUINO_EXAMPLES_BASE
const CORE_BASE = ARDUINO_CORE_LIBRARIES_BASE

function official(
  category: string,
  name: string,
  description: string
): ArduinoExample {
  return {
    name,
    source: '公式',
    category,
    description,
    url: `${OFFICIAL_BASE}/${category}/${name}/${name}.ino`
  }
}

function bundled(
  library: string,
  name: string,
  url: string,
  description?: string,
  requiresLibrary?: string
): ArduinoExample {
  return {
    name,
    source: `ライブラリ: ${library}`,
    description,
    url,
    requiresLibrary
  }
}

/** 公式＋同梱ライブラリのexampleカタログ（ATmega328Pで使える代表例）。 */
export const ARDUINO_EXAMPLES: ArduinoExample[] = [
  official('01.Basics', 'Blink', '内蔵LEDを1秒間隔で点滅'),
  official('01.Basics', 'Fade', 'LEDをPWMでフェード'),
  official('01.Basics', 'AnalogReadSerial', 'アナログ入力をシリアル出力'),
  official('01.Basics', 'DigitalReadSerial', 'デジタル入力をシリアル出力'),
  official('01.Basics', 'ReadAnalogVoltage', 'アナログ入力を電圧換算して出力'),
  official('02.Digital', 'Button', 'ボタン入力でLED点灯'),
  official('02.Digital', 'Debounce', 'ボタンのチャタリング除去'),
  official('03.Analog', 'AnalogInOutSerial', 'アナログ入出力とシリアル表示'),
  official('03.Analog', 'Fading', 'LEDをPWMでフェード（forループ）'),
  official('04.Communication', 'ASCIITable', 'ASCII表をシリアル出力'),
  official('04.Communication', 'Dimmer', 'シリアル受信値でLED調光'),
  official('05.Control', 'Arrays', '配列でLEDを順に点灯'),
  official('08.Strings', 'StringLength', 'Stringの長さ表示'),
  bundled(
    'Wire',
    'master_writer',
    `${CORE_BASE}/Wire/examples/master_writer/master_writer.ino`,
    'I2Cマスター送信'
  ),
  bundled(
    'Wire',
    'slave_receiver',
    `${CORE_BASE}/Wire/examples/slave_receiver/slave_receiver.ino`,
    'I2Cスレーブ受信'
  ),
  bundled(
    'SPI',
    'DigitalPotControl',
    `${CORE_BASE}/SPI/examples/DigitalPotControl/DigitalPotControl.ino`,
    'SPIでデジタルポテンショメータ制御'
  ),
  bundled(
    'Servo',
    'Sweep',
    `${ARDUINO_SERVO_EXAMPLES_BASE}/Sweep/Sweep.ino`,
    'サーボを往復回転'
  ),
  bundled(
    'Servo',
    'Knob',
    `${ARDUINO_SERVO_EXAMPLES_BASE}/Knob/Knob.ino`,
    '可変抵抗でサーボ角度制御'
  ),
  bundled(
    'LiquidCrystal',
    'HelloWorld',
    `${ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE}/HelloWorld/HelloWorld.ino`,
    'LCDにHello World表示（LiquidCrystalライブラリのインストールが必要）',
    'LiquidCrystal'
  )
]

/** インストール済みユーザーライブラリのexamplesフォルダを走査する。 */
export async function userLibraryExamples(): Promise<ArduinoExample[]> {
  const out: ArduinoExample[] = []
  let libs
  try {
    libs = await installedLibraries()
  } catch {
    return out
  }
  for (const lib of libs) {
    const examplesDir = `${ARDUINO_LIBRARIES_DIR}/${lib.dir}/examples`
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 3 || out.length >= 200) return
      let entries
      try {
        entries = await zenfsPromises.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      const inoFiles = (
        entries as { name: string; isDirectory(): boolean }[]
      ).filter((e) => !e.isDirectory() && /\.ino$/i.test(e.name))
      if (inoFiles.length > 0) {
        // スケッチフォルダ単位で1件（フォルダ名＝スケッチ名が通常）
        const name = dir.split('/').pop() ?? inoFiles[0].name
        out.push({
          name,
          source: `ライブラリ: ${lib.name}`,
          description: `${lib.name} ${lib.version} のexample`,
          localDir: dir
        })
        return
      }
      for (const entry of entries as {
        name: string
        isDirectory(): boolean
      }[]) {
        if (entry.isDirectory()) await walk(`${dir}/${entry.name}`, depth + 1)
      }
    }
    await walk(examplesDir, 0)
  }
  return out
}

async function pathExists(path: string): Promise<boolean> {
  return zenfsPromises
    .stat(path)
    .then(() => true)
    .catch(() => false)
}

/**
 * exampleをワークスペースへコピーし、開くべき.inoパスを返す。
 * 同名フォルダがある場合は連番（Name2, Name3…）を付ける。
 */
export async function copyExampleToWorkspace(
  example: ArduinoExample
): Promise<string> {
  const baseName = example.name.replace(/[\\/:*?"<>|]/g, '_')
  let dir = `/workspace/${baseName}`
  for (let i = 2; await pathExists(dir); i++) {
    dir = `/workspace/${baseName}${i}`
  }
  const folderName = dir.split('/').pop() as string
  await zenfsPromises.mkdir(dir, { recursive: true })
  if (example.localDir != null) {
    // フォルダ内の全ファイルをコピー（.inoはフォルダ名に合わせて改名）
    const entries = await zenfsPromises.readdir(example.localDir, {
      withFileTypes: true
    })
    let mainIno: string | null = null
    for (const entry of entries as {
      name: string
      isDirectory(): boolean
    }[]) {
      if (entry.isDirectory()) continue
      const data = await zenfsPromises.readFile(
        `${example.localDir}/${entry.name}`
      )
      const destName = /\.ino$/i.test(entry.name)
        ? `${folderName}.ino`
        : entry.name
      await writeBytes(`${dir}/${destName}`, new Uint8Array(data as any))
      if (/\.ino$/i.test(entry.name)) mainIno = `${dir}/${destName}`
    }
    if (mainIno == null) throw new Error('exampleに.inoがありません')
    return mainIno
  }
  if (example.url == null) throw new Error('exampleの取得先がありません')
  const res = await fetchWithTimeout(example.url)
  if (!res.ok) {
    throw new Error(`example取得失敗: HTTP ${res.status} (${example.url})`)
  }
  const text = await res.text()
  const path = `${dir}/${folderName}.ino`
  await writeBytes(path, new TextEncoder().encode(text))
  return path
}
