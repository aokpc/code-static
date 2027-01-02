// Arduino exampleカタログの純データ定義。
//
// 表示用i18n・ワークスペースコピーは arduino-examples.ts 側で、
// ここは名前・出所・取得URLだけを持つ。cache.zip生成
// （scripts/build-cache-zip.mjs）がオフライン一括ダウンロード対象と
// 同じ一覧を再利用できるよう、ブラウザAPI・VSCodeに触れない形にする。
// 取得元ベースURLは src/core/toolchain.ts の単一定義を使う。
import {
  ARDUINO_CORE_LIBRARIES_BASE,
  ARDUINO_EXAMPLES_BASE,
  ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE,
  ARDUINO_SERVO_EXAMPLES_BASE
} from '../core/toolchain.ts'

/**
 * exampleカタログ1件。
 * @typedef {object} ArduinoExampleCatalogEntry
 * @property {string} name 表示名（スケッチ名）
 * @property {string} [library] 同梱ライブラリ名。省略時は公式example
 * @property {string} [category] 公式exampleの分類（01.Basics等）
 * @property {string} descriptionKey 説明文のi18nキー
 * @property {string} url 取得URL（タグ固定CDN）
 * @property {string} [requiresLibrary] コンパイルに必要な未同梱ライブラリ名
 */

function official(category, name, descriptionKey) {
  return {
    name,
    category,
    descriptionKey,
    url: `${ARDUINO_EXAMPLES_BASE}/${category}/${name}/${name}.ino`
  }
}

function bundled(library, name, url, descriptionKey, requiresLibrary) {
  return {
    name,
    library,
    descriptionKey,
    url,
    ...(requiresLibrary === undefined ? {} : { requiresLibrary })
  }
}

/** 公式＋同梱ライブラリのexampleカタログ（ATmega328Pで使える代表例）。 */
export const ARDUINO_EXAMPLE_CATALOG = [
  official('01.Basics', 'Blink', 'arduino.example.blink'),
  official('01.Basics', 'Fade', 'arduino.example.fade'),
  official('01.Basics', 'AnalogReadSerial', 'arduino.example.analogReadSerial'),
  official('01.Basics', 'DigitalReadSerial', 'arduino.example.digitalReadSerial'),
  official('01.Basics', 'ReadAnalogVoltage', 'arduino.example.readAnalogVoltage'),
  official('02.Digital', 'Button', 'arduino.example.button'),
  official('02.Digital', 'Debounce', 'arduino.example.debounce'),
  official('03.Analog', 'AnalogInOutSerial', 'arduino.example.analogInOutSerial'),
  official('03.Analog', 'Fading', 'arduino.example.fading'),
  official('04.Communication', 'ASCIITable', 'arduino.example.asciiTable'),
  official('04.Communication', 'Dimmer', 'arduino.example.dimmer'),
  official('05.Control', 'Arrays', 'arduino.example.arrays'),
  official('08.Strings', 'StringLength', 'arduino.example.stringLength'),
  bundled(
    'Wire',
    'master_writer',
    `${ARDUINO_CORE_LIBRARIES_BASE}/Wire/examples/master_writer/master_writer.ino`,
    'arduino.example.i2cMaster'
  ),
  bundled(
    'Wire',
    'slave_receiver',
    `${ARDUINO_CORE_LIBRARIES_BASE}/Wire/examples/slave_receiver/slave_receiver.ino`,
    'arduino.example.i2cSlave'
  ),
  bundled(
    'SPI',
    'DigitalPotControl',
    `${ARDUINO_CORE_LIBRARIES_BASE}/SPI/examples/DigitalPotControl/DigitalPotControl.ino`,
    'arduino.example.spiPot'
  ),
  bundled(
    'Servo',
    'Sweep',
    `${ARDUINO_SERVO_EXAMPLES_BASE}/Sweep/Sweep.ino`,
    'arduino.example.sweep'
  ),
  bundled(
    'Servo',
    'Knob',
    `${ARDUINO_SERVO_EXAMPLES_BASE}/Knob/Knob.ino`,
    'arduino.example.knob'
  ),
  bundled(
    'LiquidCrystal',
    'HelloWorld',
    `${ARDUINO_LIQUIDCRYSTAL_EXAMPLES_BASE}/HelloWorld/HelloWorld.ino`,
    'arduino.example.lcdHello',
    'LiquidCrystal'
  )
]
