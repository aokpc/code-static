// エミュレーターパネルのWebview HTML（IDE内蔵表示）。
//
// 部品ビュー＋配線表示のみ。diagram.jsonの部品配置と接続を描画し、
// 配線は接続先ピンのH/L（PWMは平均レベル）に応じて光る。
// 実行（avr8js）と部品モデルは拡張本体側（emulator-core.ts）が持ち、
// ここは状態スナップショットの描画とボタン／ポテンショメータ入力の
// 送信だけを行う。部品ジオメトリはdiagram.jsonエディター
// （diagram-editor.ts）のカタログと一致させること。

import { currentLocale, t } from '../i18n'

export function emulatorPanelHtml(): string {
  const strings = {
    run: t('arduino.emulator.run'),
    stop: t('arduino.emulator.stop'),
    reset: t('arduino.emulator.reset'),
    reload: t('arduino.emulator.reload'),
    waiting: t('arduino.emulator.waiting'),
    serialMonitor: t('arduino.serialMonitor'),
    serialPlotter: t('arduino.serialPlotter'),
    unsupported: t('diagram.unsupported')
  }
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
    background: var(--vscode-editor-background); margin: 0; padding: 8px;
    display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  button.ctl {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px;
    padding: 3px 10px; font-size: 12px; cursor: pointer; }
  button.ctl:disabled { opacity: 0.5; cursor: default; }
  #status { font-size: 12px; opacity: 0.85; }
  .spacer { flex: 1; }
  /* 部品ビュー背景はdiagram.jsonエディターと揃えて白色固定 */
  #scroll { flex: 1; overflow: auto; position: relative; background: #ffffff;
    border: 1px solid #cccccc; min-height: 0; }
  #stageWrap { position: relative; }
  #stage { position: absolute; left: 0; top: 0; transform-origin: 0 0;
    background-color: #ffffff;
    background-image: radial-gradient(circle, rgba(0,0,0,.14) 1px, transparent 1px);
    background-size: 20px 20px; }
  #wires { position: absolute; left: 0; top: 0; pointer-events: none; }
  .part { position: absolute; border: 1.5px solid #888888; border-radius: 6px;
    background: #f5f5f5; box-sizing: border-box; color: #1e1e1e; user-select: none; }
  .part.unsupported { border-style: dashed; opacity: .8; }
  .part .title { font-size: 12px; font-weight: bold; padding: 4px 6px 0;
    white-space: nowrap; overflow: hidden; }
  .part .subtitle { font-size: 10px; opacity: .7; padding: 0 6px;
    white-space: nowrap; overflow: hidden; }
  .part .warn { font-size: 10px; color: #9a6700; padding: 0 6px; }
  .pin { position: absolute; width: 9px; height: 9px; margin: -5px 0 0 -5px;
    border-radius: 50%; background: #c8a415; border: 1.5px solid #333; z-index: 3; }
  .pin-label { position: absolute; font-size: 9px; transform: translate(-50%, 0);
    white-space: nowrap; opacity: .85; pointer-events: none; z-index: 3; }
  .led-bulb { width: 34px; height: 34px; border-radius: 50%; margin: 8px auto 0;
    border: 2px solid rgba(0,0,0,.35); }
  .board-led13 { position: absolute; width: 12px; height: 12px; border-radius: 50%;
    background: #552200; border: 1px solid rgba(0,0,0,.4); }
  .servo-horn { position: absolute; left: 50%; top: 58%; width: 4px; height: 38px;
    margin-left: -2px; background: #333; border-radius: 2px;
    transform-origin: 50% 0; }
  .servo-hub { position: absolute; left: 50%; top: 58%; width: 14px; height: 14px;
    margin: -7px 0 0 -7px; border-radius: 50%; background: #666;
    border: 2px solid #333; }
  .servo-angle { text-align: center; font-size: 11px; margin-top: 2px; }
  .lcd-screen { margin: 6px 10px; padding: 8px 10px; border-radius: 3px;
    background: #9db38a; color: #16210f; font-family: monospace; font-size: 15px;
    line-height: 1.35; white-space: pre; overflow: hidden; min-height: 40px; }
  .lcd-screen.dark { background: #5c6656; color: #222; }
  .part button.push { display: block; margin: 10px auto 0; width: 44px; height: 44px;
    border-radius: 50%; border: 2px solid rgba(0,0,0,.4); cursor: pointer;
    font-size: 10px; color: #fff; }
  .part button.push.pressed { filter: brightness(1.5); transform: scale(.94); }
  .part input[type=range] { display: block; width: 80%; margin: 18px auto 0; }
  .resistor-body { margin: 8px 14px 0; height: 14px; border-radius: 7px;
    background: #d8b98a; border: 1.5px solid #8a6d3b; text-align: center;
    font-size: 10px; line-height: 14px; }
</style></head><body>
<div class="row">
  <button class="ctl" id="run"></button>
  <button class="ctl" id="stop"></button>
  <button class="ctl" id="reset"></button>
  <button class="ctl" id="reload"></button>
  <span id="status"></span>
  <span class="spacer"></span>
  <button class="ctl" id="openMonitor"></button>
  <button class="ctl" id="openPlotter"></button>
</div>
<div id="scroll"><div id="stageWrap"><div id="stage"><svg id="wires"></svg></div></div></div>
<script>
const vscode = acquireVsCodeApi();
const S = ${JSON.stringify(strings)};
document.getElementById('run').textContent = S.run;
document.getElementById('stop').textContent = S.stop;
document.getElementById('reset').textContent = S.reset;
document.getElementById('reload').textContent = S.reload;
document.getElementById('openMonitor').textContent = S.serialMonitor;
document.getElementById('openPlotter').textContent = S.serialPlotter;
document.getElementById('status').textContent = S.waiting;
for (const action of ['run', 'stop', 'reset', 'reload', 'openMonitor', 'openPlotter']) {
  document.getElementById(action).addEventListener('click', () => {
    vscode.postMessage({ type: 'control', action });
  });
}

// 部品カタログ（diagram-editor.tsとジオメトリを一致させる）
function boardPins(w, h) {
  const pins = {};
  const digital = ['13','12','11','10','9','8','7','6','5','4','3','2','1','0'];
  digital.forEach((name, i) => { pins[name] = [30 + i * ((w - 60) / 13), 0]; });
  const bottom = ['A0','A1','A2','A3','A4','A5','5V','3.3V','GND','GND.1','GND.2','GND.3','VIN'];
  bottom.forEach((name, i) => { pins[name] = [30 + i * ((w - 60) / 12), h]; });
  pins['SDA'] = [w - 14, 0];
  pins['SCL'] = [w - 14, 22];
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
  'wokwi-arduino-uno': { label: 'Arduino Uno', kind: 'board', w: 320, h: 200, pins: boardPins(320, 200) },
  'wokwi-arduino-nano': { label: 'Arduino Nano', kind: 'board', w: 300, h: 150, pins: boardPins(300, 150) },
  'wokwi-led': { label: 'LED', kind: 'led', w: 64, h: 84, pins: { A: [18, 84], C: [46, 84] } },
  'wokwi-pushbutton': { label: 'Push Button', kind: 'pushbutton', w: 76, h: 84, pins: { '1.l': [12, 84], '2.l': [64, 84], '1.r': [12, 0], '2.r': [64, 0] } },
  'wokwi-potentiometer': { label: 'Potentiometer', kind: 'potentiometer', w: 88, h: 92, pins: rowPins(['GND', 'SIG', 'VCC'], 88, 92) },
  'wokwi-lcd1602': { label: 'LCD 1602', kind: 'lcd1602', w: 300, h: 120, pins: rowPins(['VSS','VDD','VO','RS','RW','E','D0','D1','D2','D3','D4','D5','D6','D7','A','K'], 300, 120) },
  'wokwi-servo': { label: 'Servo', kind: 'servo', w: 96, h: 96, pins: rowPins(['PWM', 'V+', 'GND'], 96, 96) },
  'wokwi-resistor': { label: 'Resistor', kind: 'resistor', w: 100, h: 36, pins: { '1': [0, 18], '2': [100, 18] } }
};
const COLOR_HEX = {
  red: '#e53935', green: '#43a047', blue: '#1e88e5', yellow: '#fdd835',
  orange: '#fb8c00', purple: '#8e24aa', black: '#212121', white: '#f5f5f5',
  gray: '#757575', grey: '#757575', brown: '#6d4c41', pink: '#ec407a',
  cyan: '#00acc1'
};
function colorHex(name, fallback) {
  if (typeof name !== 'string') return fallback;
  if (/^#[0-9a-fA-F]{3,8}$/.test(name)) return name;
  return COLOR_HEX[name.toLowerCase()] || fallback;
}

const scrollEl = document.getElementById('scroll');
const stageWrap = document.getElementById('stageWrap');
const stage = document.getElementById('stage');
const wiresSvg = document.getElementById('wires');
const statusEl = document.getElementById('status');
let diagram = null;
let partEls = new Map(); // id -> { part, el, visual }
let wireEls = [];
let offsetX = 20;
let offsetY = 20;

function defOf(part) {
  return CATALOG[part.type] ||
    { label: part.type, kind: 'unsupported', w: 150, h: 64, pins: null };
}
function pinsOf(part) {
  const def = defOf(part);
  if (def.pins) return def.pins;
  const names = [];
  for (const conn of diagram.connections) {
    for (const end of [conn[0], conn[1]]) {
      if (typeof end === 'string' && end.startsWith(part.id + ':')) {
        const name = end.slice(part.id.length + 1);
        if (!names.includes(name)) names.push(name);
      }
    }
  }
  return rowPins(names.length ? names : ['?'], def.w, def.h);
}
function pinPoint(endpoint) {
  const sep = endpoint.indexOf(':');
  if (sep < 0) return null;
  const part = diagram.parts.find((p) => p.id === endpoint.slice(0, sep));
  if (!part) return null;
  const pin = pinsOf(part)[endpoint.slice(sep + 1)];
  if (!pin) return null;
  return [offsetX + (Number(part.left) || 0) + pin[0],
          offsetY + (Number(part.top) || 0) + pin[1]];
}

function renderDiagram() {
  for (const { el } of partEls.values()) el.remove();
  partEls = new Map();
  wireEls = [];
  wiresSvg.innerHTML = '';
  if (!diagram) return;
  // 配置範囲から全体フィット縮小率を決める（負座標も収める）
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const part of diagram.parts) {
    const def = defOf(part);
    minX = Math.min(minX, Number(part.left) || 0);
    minY = Math.min(minY, Number(part.top) || 0);
    maxX = Math.max(maxX, (Number(part.left) || 0) + def.w);
    maxY = Math.max(maxY, (Number(part.top) || 0) + def.h);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 100; maxY = 100; }
  offsetX = 20 - minX;
  offsetY = 20 - minY;
  const stageW = maxX - minX + 40;
  const stageH = maxY - minY + 40;
  stage.style.width = stageW + 'px';
  stage.style.height = stageH + 'px';
  wiresSvg.setAttribute('width', String(stageW));
  wiresSvg.setAttribute('height', String(stageH));
  const availW = Math.max(50, scrollEl.clientWidth - 4);
  const availH = Math.max(50, scrollEl.clientHeight - 4);
  const scale = Math.min(1, availW / stageW, availH / stageH);
  stage.style.transform = 'scale(' + scale + ')';
  stageWrap.style.width = stageW * scale + 'px';
  stageWrap.style.height = stageH * scale + 'px';
  // 配線（部品の下）
  const svgNs = 'http://www.w3.org/2000/svg';
  for (const conn of diagram.connections) {
    const a = pinPoint(conn[0]);
    const b = pinPoint(conn[1]);
    const line = document.createElementNS(svgNs, 'line');
    if (a && b) {
      line.setAttribute('x1', a[0]); line.setAttribute('y1', a[1]);
      line.setAttribute('x2', b[0]); line.setAttribute('y2', b[1]);
    }
    line.dataset.color = colorHex(conn[2], '#43a047');
    line.setAttribute('stroke', line.dataset.color);
    line.setAttribute('stroke-linecap', 'round');
    wiresSvg.appendChild(line);
    wireEls.push(line);
  }
  applyWireLevels([]);
  for (const part of diagram.parts) {
    const def = defOf(part);
    const el = document.createElement('div');
    el.className = 'part' + (def.kind === 'unsupported' ? ' unsupported' : '');
    el.style.left = offsetX + (Number(part.left) || 0) + 'px';
    el.style.top = offsetY + (Number(part.top) || 0) + 'px';
    el.style.width = def.w + 'px';
    el.style.height = def.h + 'px';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = def.label;
    el.appendChild(title);
    const subtitle = document.createElement('div');
    subtitle.className = 'subtitle';
    subtitle.textContent = part.id;
    el.appendChild(subtitle);
    const visual = {};
    const attrs = part.attrs || {};
    if (def.kind === 'unsupported') {
      const warn = document.createElement('div');
      warn.className = 'warn';
      warn.textContent = S.unsupported;
      el.appendChild(warn);
    } else if (def.kind === 'led') {
      const bulb = document.createElement('div');
      bulb.className = 'led-bulb';
      bulb.dataset.color = colorHex(attrs.color, '#e53935');
      bulb.style.background = bulb.dataset.color;
      bulb.style.opacity = '0.25';
      el.appendChild(bulb);
      visual.bulb = bulb;
    } else if (def.kind === 'board') {
      const led13 = document.createElement('div');
      led13.className = 'board-led13';
      led13.style.left = '24px';
      led13.style.top = '44px';
      el.appendChild(led13);
      visual.led13 = led13;
    } else if (def.kind === 'servo') {
      const angle = document.createElement('div');
      angle.className = 'servo-angle';
      angle.textContent = '90°';
      el.appendChild(angle);
      const horn = document.createElement('div');
      horn.className = 'servo-horn';
      el.appendChild(horn);
      const hub = document.createElement('div');
      hub.className = 'servo-hub';
      el.appendChild(hub);
      visual.horn = horn;
      visual.angle = angle;
      setServoAngle(visual, 90);
    } else if (def.kind === 'lcd1602') {
      const screen = document.createElement('div');
      screen.className = 'lcd-screen';
      screen.textContent = '                \\n                ';
      el.appendChild(screen);
      visual.screen = screen;
    } else if (def.kind === 'pushbutton') {
      const button = document.createElement('button');
      button.className = 'push';
      button.style.background = colorHex(attrs.color, '#1e88e5');
      button.textContent = typeof attrs.label === 'string' ? attrs.label : '●';
      const press = (pressed) => (event) => {
        event.preventDefault();
        button.classList.toggle('pressed', pressed);
        vscode.postMessage({ type: 'button', id: part.id, pressed });
      };
      button.addEventListener('pointerdown', press(true));
      button.addEventListener('pointerup', press(false));
      button.addEventListener('pointerleave', press(false));
      el.appendChild(button);
      visual.button = button;
    } else if (def.kind === 'potentiometer') {
      const input = document.createElement('input');
      input.type = 'range';
      input.min = '0';
      input.max = '100';
      const value = Number(attrs.value);
      input.value = String(Number.isFinite(value) ? value : 50);
      input.addEventListener('input', () => {
        vscode.postMessage({
          type: 'pot', id: part.id, ratio: Number(input.value) / 100
        });
      });
      el.appendChild(input);
      visual.input = input;
    } else if (def.kind === 'resistor') {
      const body = document.createElement('div');
      body.className = 'resistor-body';
      body.textContent = attrs.value != null ? String(attrs.value) + 'Ω' : '';
      el.appendChild(body);
    }
    // ピン
    const pins = pinsOf(part);
    for (const [name, pos] of Object.entries(pins)) {
      const dot = document.createElement('div');
      dot.className = 'pin';
      dot.style.left = pos[0] + 'px';
      dot.style.top = pos[1] + 'px';
      el.appendChild(dot);
      if (def.kind !== 'board' || ['13', '5V', 'GND.1', 'A0'].includes(name)) {
        const label = document.createElement('div');
        label.className = 'pin-label';
        label.style.left = pos[0] + 'px';
        label.style.top = (pos[1] >= def.h ? pos[1] - 16 : pos[1] + 8) + 'px';
        label.textContent = name;
        el.appendChild(label);
      }
    }
    stage.appendChild(el);
    partEls.set(part.id, { part, el, visual });
  }
}

function setServoAngle(visual, angle) {
  if (visual.horn) {
    visual.horn.style.transform = 'rotate(' + (angle - 90) + 'deg)';
  }
  if (visual.angle) visual.angle.textContent = Math.round(angle) + '°';
}

// 配線をH/Lに応じて光らせる: Hで太く明るく発光、Lで細く暗く
function applyWireLevels(levels) {
  wireEls.forEach((line, i) => {
    const level = typeof levels[i] === 'number' ? levels[i] : 0;
    line.setAttribute('stroke-width', String(2 + level * 3.5));
    line.setAttribute('stroke-opacity', String(0.3 + level * 0.7));
    line.style.filter = level > 0.02
      ? 'drop-shadow(0 0 ' + (2 + level * 6) + 'px ' + line.dataset.color + ')'
      : 'none';
    line.dataset.level = level.toFixed(2);
  });
}

function applySnapshot(snapshot) {
  if (!snapshot) return;
  applyWireLevels(snapshot.wires || []);
  for (const { part, visual } of partEls.values()) {
    const def = defOf(part);
    if (def.kind === 'led' && visual.bulb) {
      const brightness = snapshot.leds?.[part.id] ?? 0;
      visual.bulb.style.opacity = String(0.25 + brightness * 0.75);
      visual.bulb.style.boxShadow = brightness > 0.02
        ? '0 0 ' + (6 + brightness * 26) + 'px ' + visual.bulb.dataset.color
        : 'none';
      visual.bulb.dataset.brightness = brightness.toFixed(2);
    } else if (def.kind === 'servo') {
      const angle = snapshot.servos?.[part.id];
      if (typeof angle === 'number') setServoAngle(visual, angle);
    } else if (def.kind === 'lcd1602' && visual.screen) {
      const lcd = snapshot.lcds?.[part.id];
      if (lcd) {
        visual.screen.textContent = lcd.text;
        visual.screen.classList.toggle('dark', !lcd.backlight);
      }
    } else if (def.kind === 'board' && visual.led13) {
      visual.led13.style.background = snapshot.boardLed13 ? '#ffb300' : '#552200';
      visual.led13.style.boxShadow = snapshot.boardLed13
        ? '0 0 10px #ffb300' : 'none';
    }
  }
}

window.addEventListener('resize', () => renderDiagram());
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg) return;
  if (msg.type === 'diagram') {
    diagram = msg.diagram;
    renderDiagram();
  } else if (msg.type === 'state') {
    if (typeof msg.running === 'boolean') {
      document.getElementById('run').disabled = msg.running;
      document.getElementById('stop').disabled = !msg.running;
    }
    if (typeof msg.status === 'string') statusEl.textContent = msg.status;
    applySnapshot(msg.snapshot);
  }
});
vscode.postMessage({ type: 'ready' });
</script></body></html>`
}
