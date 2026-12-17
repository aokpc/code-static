// @ts-check
// Webview内スクリプト（部品カタログ定義）。ホスト側TSから
// ?raw import で読み込み、diagramエディタ／エミュレータの
// Webview HTMLへ埋め込む。
// 部品カタログ。サイズとピン座標は@wokwi/elements 1.9.2の
// pinInfo実測値（部品左上原点）。画像表示とピン位置はこの単一定義を
// 共有する。diagram.jsonエディターとエミュレーター部品ビューで共有する。
function pinMap(list) {
  const pins = {};
  for (const [name, x, y] of list) pins[name] = [x, y];
  return pins;
}
function rowPins(names, w, h) {
  const pins = {};
  names.forEach((name, i) => {
    pins[name] = [names.length === 1 ? w / 2 : 16 + i * ((w - 32) / (names.length - 1)), h];
  });
  return pins;
}
const CATALOG = {
  'wokwi-arduino-uno': { kind: 'board', label: 'Arduino Uno', w: 274, h: 202, prefix: 'uno', attrs: [], defaults: {}, pins: pinMap([
    ['A5.2',87,9],['A4.2',97,9],['AREF',106,9],['GND.1',115.5,9],['13',125,9],['12',134.5,9],
    ['11',144,9],['10',153.5,9],['9',163,9],['8',173,9],['7',189,9],['6',198.5,9],['5',208,9],
    ['4',217.5,9],['3',227,9],['2',236.5,9],['1',246,9],['0',255.5,9],
    ['IOREF',131,191.5],['RESET',140.5,191.5],['3.3V',150,191.5],['5V',160,191.5],
    ['GND.2',169.5,191.5],['GND.3',179,191.5],['VIN',188.5,191.5],['A0',208,191.5],
    ['A1',217.5,191.5],['A2',227,191.5],['A3',236.5,191.5],['A4',246,191.5],['A5',255.5,191.5],
    // 旧カタログ互換の別名
    ['GND',115.5,9],['SDA',246,191.5],['SCL',255.5,191.5]
  ]) },
  'wokwi-arduino-nano': { kind: 'board', label: 'Arduino Nano', w: 170, h: 67, prefix: 'nano', attrs: [], defaults: {}, pins: pinMap([
    ['12',19.7,4.8],['11',29.3,4.8],['10',38.9,4.8],['9',48.5,4.8],['8',58.1,4.8],['7',67.7,4.8],
    ['6',77.3,4.8],['5',86.9,4.8],['4',96.5,4.8],['3',106.1,4.8],['2',115.7,4.8],['GND.2',125.3,4.8],
    ['RESET.2',134.9,4.8],['0',144.5,4.8],['1',154.1,4.8],
    ['13',19.7,62.4],['3.3V',29.3,62.4],['AREF',38.9,62.4],['A0',48.5,62.4],['A1',58.1,62.4],
    ['A2',67.7,62.4],['A3',77.3,62.4],['A4',86.9,62.4],['A5',96.5,62.4],['A6',106.1,62.4],
    ['A7',115.7,62.4],['5V',125.3,62.4],['RESET',134.9,62.4],['GND.1',144.5,62.4],['VIN',154.1,62.4],
    ['GND',144.5,62.4],['SDA',86.9,62.4],['SCL',96.5,62.4]
  ]) },
  'wokwi-led': { kind: 'led', label: 'LED', w: 40, h: 50, prefix: 'led', attrs: ['color', 'label'], defaults: { color: 'red' }, pins: pinMap([['A',25,42],['C',15,42]]) },
  'wokwi-pushbutton': { kind: 'pushbutton', label: 'Push Button', w: 67, h: 48, prefix: 'btn', attrs: ['color', 'label'], defaults: { color: 'blue', label: 'BTN' }, pins: pinMap([['1.l',0,13],['2.l',0,32],['1.r',67,13],['2.r',67,32]]) },
  'wokwi-potentiometer': { kind: 'potentiometer', label: 'Potentiometer', w: 76, h: 76, prefix: 'pot', attrs: ['value'], defaults: { value: '50' }, pins: pinMap([['GND',29,68.5],['SIG',39,68.5],['VCC',49,68.5]]) },
  'wokwi-lcd1602': { kind: 'lcd1602', label: 'LCD 1602', w: 302, h: 131, prefix: 'lcd', attrs: ['color', 'background', 'pins'], defaults: {}, pins: pinMap([
    ['VSS',32,131],['VDD',41.5,131],['V0',51.5,131],['VO',51.5,131],['RS',60.5,131],['RW',70.5,131],
    ['E',80,131],['D0',89.5,131],['D1',99.5,131],['D2',109,131],['D3',118.5,131],['D4',128,131],
    ['D5',137.5,131],['D6',147,131],['D7',156.5,131],['A',166.5,131],['K',176,131]
  ]) },
  'wokwi-servo': { kind: 'servo', label: 'Servo', w: 170, h: 120, prefix: 'servo', attrs: ['horn'], defaults: {}, pins: pinMap([['GND',0,50],['V+',0,59.5],['PWM',0,69]]) },
  // 抵抗は実寸の高さが約11pxで掴みにくいため、箱を上下に広げて
  // 画像を中央へ寄せる（imgOffset）。ピン座標もそれに合わせる。
  'wokwi-resistor': { kind: 'resistor', label: 'Resistor', w: 59, h: 24, prefix: 'r', attrs: ['value'], defaults: { value: '220' }, imgOffset: [0, 6], pins: pinMap([['1',0,11.65],['2',58.8,11.65]]) }
};
window.CATALOG = CATALOG
window.rowPins = rowPins

export {}
