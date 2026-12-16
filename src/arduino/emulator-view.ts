// エミュレーターパネルのWebview HTML（IDE内蔵表示）。
//
// 部品ビュー＋配線表示のみ。diagram.jsonの部品配置と接続を描画し、
// 配線は接続先ピンのH/L（PWMは平均レベル）に応じて光る。
// 実行（avr8js）と部品モデルは拡張本体側（emulator-core.ts）が持ち、
// ここは状態スナップショットの描画とボタン／ポテンショメータ入力の
// 送信だけを行う。部品表示は@wokwi/elements画像（diagram.json
// エディターと同じ遅延取得＋SHA-256照合、part-catalog.tsで共有）
// を使い、取得失敗時は自前描画へフォールバックする。部品サイズ・
// ピン座標は共有カタログの単一定義から使う。

import { currentLocale, t } from '../i18n'
import { PART_CATALOG_JS } from './part-catalog'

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
  .part.image { border-color: transparent; background: transparent; }
  .part-img { position: absolute; }
  .idchip { position: absolute; left: 2px; top: 2px; z-index: 4;
    background: rgba(255,255,255,.85); border: 1px solid #bbbbbb;
    border-radius: 3px; padding: 0 4px; font-size: 10px; }
  .part .title { font-size: 12px; font-weight: bold; padding: 4px 6px 0;
    white-space: nowrap; overflow: hidden; }
  .part .subtitle { font-size: 10px; opacity: .7; padding: 0 6px;
    white-space: nowrap; overflow: hidden; }
  .part .warn { font-size: 10px; color: #9a6700; padding: 0 6px; }
  .pin { position: absolute; width: 9px; height: 9px; margin: -5px 0 0 -5px;
    border-radius: 50%; background: #c8a415; border: 1.5px solid #333; z-index: 3; }
  .pin-label { position: absolute; font-size: 9px; transform: translate(-50%, 0);
    white-space: nowrap; opacity: .85; pointer-events: none; z-index: 3; }
  .led-bulb { width: 26px; height: 26px; border-radius: 50%; margin: 8px auto 0;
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
  .part button.push { display: block; margin: 4px auto 0; width: 36px; height: 36px;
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

${PART_CATALOG_JS}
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
let elementsReady = false;
let lastSnapshot = null;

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

// 属性を@wokwi/elements要素へ反映する（diagram.jsonエディターと同等）
function applyPartAttrs(part, el) {
  const attrs = part.attrs && typeof part.attrs === 'object' ? part.attrs : {};
  const set = (name, value) => {
    if (value == null || value === '') return;
    try { el[name] = value; } catch (err) { /* 型不一致は無視 */ }
    el.setAttribute(name, String(value));
  };
  const kind = defOf(part).kind;
  if (kind === 'board') {
    el.ledPower = true;
  } else if (kind === 'led') {
    set('color', attrs.color);
    set('label', attrs.label);
    el.value = false;
    el.brightness = 0;
  } else if (kind === 'pushbutton') {
    set('color', attrs.color);
    set('label', attrs.label);
  } else if (kind === 'potentiometer') {
    el.min = 0;
    el.max = 100;
    const value = Number(attrs.value);
    el.value = isFinite(value) ? Math.max(0, Math.min(100, value)) : 50;
  } else if (kind === 'resistor') {
    set('value', attrs.value);
  } else if (kind === 'servo') {
    set('horn', attrs.horn);
    el.angle = 90;
  } else if (kind === 'lcd1602') {
    set('color', attrs.color);
    set('background', attrs.background);
    el.backlight = true;
  }
}

function wireImageEvents(part, img) {
  const kind = defOf(part).kind;
  if (kind === 'pushbutton') {
    img.addEventListener('button-press', () =>
      vscode.postMessage({ type: 'button', id: part.id, pressed: true }));
    img.addEventListener('button-release', () =>
      vscode.postMessage({ type: 'button', id: part.id, pressed: false }));
  } else if (kind === 'potentiometer') {
    img.addEventListener('input', (event) => {
      const value = typeof event.detail === 'number' ? event.detail : img.value;
      vscode.postMessage({ type: 'pot', id: part.id, ratio: value / 100 });
    });
  } else if (kind === 'board') {
    img.addEventListener('button-press', () =>
      vscode.postMessage({ type: 'control', action: 'reset' }));
  }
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
    const useImage = elementsReady && !!CATALOG[part.type];
    const el = document.createElement('div');
    el.className = 'part' + (def.kind === 'unsupported' ? ' unsupported' : '') +
      (useImage ? ' image' : '');
    el.style.left = offsetX + (Number(part.left) || 0) + 'px';
    el.style.top = offsetY + (Number(part.top) || 0) + 'px';
    el.style.width = def.w + 'px';
    el.style.height = def.h + 'px';
    const visual = {};
    const attrs = part.attrs || {};
    if (useImage) {
      const img = document.createElement(part.type);
      img.className = 'part-img';
      const imgOffset = def.imgOffset || [0, 0];
      img.style.left = imgOffset[0] + 'px';
      img.style.top = imgOffset[1] + 'px';
      applyPartAttrs(part, img);
      wireImageEvents(part, img);
      const chip = document.createElement('div');
      chip.className = 'idchip';
      chip.textContent = part.id;
      el.append(img, chip);
      visual.img = img;
    } else {
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = def.label;
    el.appendChild(title);
    const subtitle = document.createElement('div');
    subtitle.className = 'subtitle';
    subtitle.textContent = part.id;
    el.appendChild(subtitle);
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
    }
    // ピン
    const pins = pinsOf(part);
    for (const [name, pos] of Object.entries(pins)) {
      const dot = document.createElement('div');
      dot.className = 'pin';
      dot.style.left = pos[0] + 'px';
      dot.style.top = pos[1] + 'px';
      el.appendChild(dot);
      const endpoint = part.id + ':' + name;
      const connected = diagram.connections.some((conn) =>
        conn[0] === endpoint || conn[1] === endpoint);
      if (connected) {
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
  lastSnapshot = snapshot;
  applyWireLevels(snapshot.wires || []);
  for (const { part, visual } of partEls.values()) {
    const def = defOf(part);
    if (visual.img) {
      // @wokwi/elements要素へ状態を反映する
      const img = visual.img;
      if (def.kind === 'led') {
        const brightness = snapshot.leds?.[part.id] ?? 0;
        img.brightness = brightness;
        img.value = brightness > 0.05;
        img.dataset.brightness = brightness.toFixed(2);
      } else if (def.kind === 'servo') {
        const angle = snapshot.servos?.[part.id];
        if (typeof angle === 'number') img.angle = angle;
      } else if (def.kind === 'lcd1602') {
        const lcd = snapshot.lcds?.[part.id];
        if (lcd) {
          const lines = lcd.text.split('\\n');
          const chars = new Uint8Array(32).fill(0x20);
          for (let row = 0; row < 2; row++) {
            const line = lines[row] || '';
            for (let i = 0; i < Math.min(16, line.length); i++) {
              chars[row * 16 + i] = line.charCodeAt(i) & 0xff;
            }
          }
          img.characters = chars;
          img.backlight = lcd.backlight;
        }
      } else if (def.kind === 'board') {
        img.led13 = !!snapshot.boardLed13;
        img.ledPower = true;
      }
    } else if (def.kind === 'led' && visual.bulb) {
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
  if (msg.type === 'elements' && typeof msg.script === 'string') {
    // ホストでSHA-256照合済みの@wokwi/elementsバンドルを実行し、
    // 部品を画像表示へ切り替える。blob URLのscriptはSafari
    // （COEP require-corp下のWebview）で読み込めない報告があるため、
    // CSPで許可済みのインラインscriptとして実行する。
    // 失敗時は自前描画のまま、理由をホストへ送ってログに残す。
    try {
      const script = document.createElement('script');
      script.textContent = msg.script;
      document.head.appendChild(script);
      script.remove();
      if (customElements.get('wokwi-led')) {
        elementsReady = true;
        renderDiagram();
        if (lastSnapshot) applySnapshot(lastSnapshot);
      } else {
        vscode.postMessage({ type: 'elementsError',
          message: 'wokwi-ledが登録されませんでした' });
      }
    } catch (err) {
      vscode.postMessage({ type: 'elementsError',
        message: String(err && err.message ? err.message : err) });
    }
    return;
  }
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
