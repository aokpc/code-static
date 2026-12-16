// diagram.json（Wokwi形式）カスタムエディタ。
//
// 部品表示は@wokwi/elements（MIT、bundle.min.js約446KB）を
// エディターを開いた時にCDNから遅延取得し、SHA-256照合後に
// webviewへ渡して画像表示する。使わないユーザーにはダウンロード
// させない。取得できない場合（オフライン等）は自前描画
// （HTML+SVGの箱＋ラベル）へフォールバックする。
// 部品サイズとピン座標は@wokwi/elementsのpinInfo実測値に合わせた
// 単一定義（CATALOG）から使い、画像とピンがずれないようにする。
//
// 編集はCustomTextEditorとしてTextDocumentへWorkspaceEditで反映する。
// 保存・dirty・undoはVSCode標準の仕組みに乗る。JSONはパースした
// オブジェクトを直接書き換えるため、未知フィールド・未対応部品・
// 接続の色/経路情報は保持される。
import * as vscode from 'vscode'
import { fetchBytesCapped, verifySha256 } from '../core/integrity'
import { WOKWI_ELEMENTS_BUNDLE_URL } from '../core/toolchain'
import { t } from '../i18n'

/** @wokwi/elements bundle.min.js（1.9.2）のSHA-256。 */
const WOKWI_ELEMENTS_SHA256 =
  'ed4d37538924828fe78aa3163ee98130ecc1d7bdc533575dbf127383317605b0'

let elementsScriptPromise: Promise<string | null> | null = null

/**
 * 部品画像バンドルを取得してSHA-256照合する（プロセス内で1回だけ）。
 * 失敗時はnullを返し、webview側は自前描画のままにする。
 * SWツールチェーンキャッシュ対象のため、2回目以降はオフラインでも
 * 取得できる。
 */
function loadElementsScript(): Promise<string | null> {
  elementsScriptPromise ??= (async () => {
    try {
      const bytes = await fetchBytesCapped(
        WOKWI_ELEMENTS_BUNDLE_URL,
        2 * 1024 * 1024,
        '@wokwi/elements'
      )
      await verifySha256(bytes, WOKWI_ELEMENTS_SHA256, '@wokwi/elements')
      return new TextDecoder().decode(bytes)
    } catch {
      // 次回開いた時に再試行できるようキャッシュを捨てる
      elementsScriptPromise = null
      return null
    }
  })()
  return elementsScriptPromise
}

function editorHtml(): string {
  const strings = {
    addPart: t('diagram.addPart'),
    deletePart: t('diagram.deletePart'),
    deleteConnection: t('diagram.deleteConnection'),
    hint: t('diagram.hint'),
    unsupported: t('diagram.unsupported'),
    parseError: t('diagram.parseError'),
    attrs: t('diagram.attrs'),
    connectionColor: t('diagram.connectionColor'),
    noSelection: t('diagram.noSelection')
  }
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' blob:">
<style>
  /* 背景はテーマによらず白色固定（ユーザー指示）。前景色も白背景前提。 */
  body { margin: 0; font-family: sans-serif; background: #ffffff; color: #1e1e1e; display: flex; flex-direction: column; height: 100vh; }
  #toolbar { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid #cccccc; flex-wrap: wrap; }
  #toolbar select, #toolbar button, #panel input { background: #ffffff; color: #1e1e1e; border: 1px solid #bbbbbb; padding: 3px 6px; }
  #hint { opacity: .75; font-size: 12px; }
  #error { display: none; padding: 8px 10px; background: #fde7e9; color: #a1260d; }
  #main { display: flex; flex: 1; min-height: 0; }
  #scroll { flex: 1; overflow: auto; position: relative; }
  #stageWrap { position: relative; }
  #stage { position: absolute; left: 0; top: 0; transform-origin: 0 0; background-color: #ffffff; background-image: radial-gradient(circle, rgba(0,0,0,.18) 1px, transparent 1px); background-size: 20px 20px; }
  #wires { position: absolute; left: 0; top: 0; pointer-events: none; }
  #wires line { pointer-events: stroke; cursor: pointer; }
  .part { position: absolute; border: 1.5px solid #888888; border-radius: 6px; background: #f5f5f5; box-sizing: border-box; cursor: grab; user-select: none; }
  .part.selected { border-color: #0078d4; box-shadow: 0 0 0 2px #0078d4; }
  .part.unsupported { border-style: dashed; opacity: .8; }
  .part .title { font-size: 12px; font-weight: bold; padding: 4px 6px 0; white-space: nowrap; overflow: hidden; }
  .part .subtitle { font-size: 10px; opacity: .7; padding: 0 6px; white-space: nowrap; overflow: hidden; }
  .part .warn { font-size: 10px; color: #9a6700; padding: 0 6px; }
  .part.image { background: transparent; border-color: transparent; }
  .part.image.selected { border-color: #0078d4; }
  .part .part-img { position: absolute; pointer-events: none; }
  .part .idchip { position: absolute; left: 0; top: 0; z-index: 3; font-size: 11px; font-weight: bold; background: rgba(255,255,255,.85); border: 1px solid #bbbbbb; border-radius: 3px; padding: 0 4px; opacity: 0; pointer-events: none; white-space: nowrap; }
  .part:hover .idchip, .part.selected .idchip { opacity: 1; }
  .pin { position: absolute; width: 11px; height: 11px; margin: -6px 0 0 -6px; border-radius: 50%; background: #c8a415; border: 1.5px solid #333; cursor: crosshair; z-index: 2; }
  .pin:hover, .pin.pending { background: #ff5722; }
  .pin-label { position: absolute; font-size: 9px; transform: translate(-50%, 0); white-space: nowrap; opacity: .85; pointer-events: none; }
  #panel { width: 220px; border-left: 1px solid #cccccc; padding: 10px; overflow: auto; font-size: 12px; }
  #panel h3 { margin: 0 0 8px; font-size: 13px; }
  #panel label { display: block; margin: 8px 0 2px; opacity: .85; }
  #panel input { width: 100%; box-sizing: border-box; }
</style>
</head>
<body>
<div id="toolbar">
  <select id="addSelect"></select>
  <button id="addButton"></button>
  <button id="deleteButton"></button>
  <span id="hint"></span>
</div>
<div id="error"></div>
<div id="main">
  <div id="scroll"><div id="stageWrap"><div id="stage"><svg id="wires"></svg></div></div></div>
  <div id="panel"></div>
</div>
<script>
const vscode = acquireVsCodeApi();
const S = ${JSON.stringify(strings)};
// 部品カタログ。サイズとピン座標は@wokwi/elements 1.9.2の
// pinInfo実測値（部品左上原点）。画像表示とピン位置はこの単一定義を
// 共有する。エミュレーター側parts.jsの対応部品と一致させること。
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
  'wokwi-arduino-uno': { label: 'Arduino Uno', w: 274, h: 202, prefix: 'uno', attrs: [], defaults: {}, pins: pinMap([
    ['A5.2',87,9],['A4.2',97,9],['AREF',106,9],['GND.1',115.5,9],['13',125,9],['12',134.5,9],
    ['11',144,9],['10',153.5,9],['9',163,9],['8',173,9],['7',189,9],['6',198.5,9],['5',208,9],
    ['4',217.5,9],['3',227,9],['2',236.5,9],['1',246,9],['0',255.5,9],
    ['IOREF',131,191.5],['RESET',140.5,191.5],['3.3V',150,191.5],['5V',160,191.5],
    ['GND.2',169.5,191.5],['GND.3',179,191.5],['VIN',188.5,191.5],['A0',208,191.5],
    ['A1',217.5,191.5],['A2',227,191.5],['A3',236.5,191.5],['A4',246,191.5],['A5',255.5,191.5],
    // 旧カタログ互換の別名
    ['GND',115.5,9],['SDA',246,191.5],['SCL',255.5,191.5]
  ]) },
  'wokwi-arduino-nano': { label: 'Arduino Nano', w: 170, h: 67, prefix: 'nano', attrs: [], defaults: {}, pins: pinMap([
    ['12',19.7,4.8],['11',29.3,4.8],['10',38.9,4.8],['9',48.5,4.8],['8',58.1,4.8],['7',67.7,4.8],
    ['6',77.3,4.8],['5',86.9,4.8],['4',96.5,4.8],['3',106.1,4.8],['2',115.7,4.8],['GND.2',125.3,4.8],
    ['RESET.2',134.9,4.8],['0',144.5,4.8],['1',154.1,4.8],
    ['13',19.7,62.4],['3.3V',29.3,62.4],['AREF',38.9,62.4],['A0',48.5,62.4],['A1',58.1,62.4],
    ['A2',67.7,62.4],['A3',77.3,62.4],['A4',86.9,62.4],['A5',96.5,62.4],['A6',106.1,62.4],
    ['A7',115.7,62.4],['5V',125.3,62.4],['RESET',134.9,62.4],['GND.1',144.5,62.4],['VIN',154.1,62.4],
    ['GND',144.5,62.4],['SDA',86.9,62.4],['SCL',96.5,62.4]
  ]) },
  'wokwi-led': { label: 'LED', w: 40, h: 50, prefix: 'led', attrs: ['color', 'label'], defaults: { color: 'red' }, pins: pinMap([['A',25,42],['C',15,42]]) },
  'wokwi-pushbutton': { label: 'Push Button', w: 67, h: 48, prefix: 'btn', attrs: ['color', 'label'], defaults: { color: 'blue', label: 'BTN' }, pins: pinMap([['1.l',0,13],['2.l',0,32],['1.r',67,13],['2.r',67,32]]) },
  'wokwi-potentiometer': { label: 'Potentiometer', w: 76, h: 76, prefix: 'pot', attrs: ['value'], defaults: { value: '50' }, pins: pinMap([['GND',29,68.5],['SIG',39,68.5],['VCC',49,68.5]]) },
  'wokwi-lcd1602': { label: 'LCD 1602', w: 302, h: 131, prefix: 'lcd', attrs: ['color', 'background', 'pins'], defaults: {}, pins: pinMap([
    ['VSS',32,131],['VDD',41.5,131],['V0',51.5,131],['VO',51.5,131],['RS',60.5,131],['RW',70.5,131],
    ['E',80,131],['D0',89.5,131],['D1',99.5,131],['D2',109,131],['D3',118.5,131],['D4',128,131],
    ['D5',137.5,131],['D6',147,131],['D7',156.5,131],['A',166.5,131],['K',176,131]
  ]) },
  'wokwi-servo': { label: 'Servo', w: 170, h: 120, prefix: 'servo', attrs: ['horn'], defaults: {}, pins: pinMap([['GND',0,50],['V+',0,59.5],['PWM',0,69]]) },
  // 抵抗は実寸の高さが約11pxで掴みにくいため、箱を上下に広げて
  // 画像を中央へ寄せる（imgOffset）。ピン座標もそれに合わせる。
  'wokwi-resistor': { label: 'Resistor', w: 59, h: 24, prefix: 'r', attrs: ['value'], defaults: { value: '220' }, imgOffset: [0, 6], pins: pinMap([['1',0,11.65],['2',58.8,11.65]]) }
};
let doc = null;
let selectedPartId = null;
let selectedConn = -1;
let pendingPin = null;
let offsetX = 20;
let offsetY = 20;
// 全体フィット表示の縮小率（1=等倍）。ドラッグ中は固定し、
// 終了後のrenderで再フィットする（ドラッグ中の縮小率変化による
// カーソル追従のずれを避ける）。
let fitScale = 1;
let dragging = false;
// @wokwi/elements読み込み済みか（未読み込み・失敗時は自前描画）
let elementsReady = false;

const scrollEl = document.getElementById('scroll');
const stageWrap = document.getElementById('stageWrap');
const stage = document.getElementById('stage');
const wires = document.getElementById('wires');
const panel = document.getElementById('panel');
const errorEl = document.getElementById('error');
document.getElementById('addButton').textContent = S.addPart;
document.getElementById('deleteButton').textContent = S.deletePart;
document.getElementById('hint').textContent = S.hint;
const addSelect = document.getElementById('addSelect');
for (const type of Object.keys(CATALOG)) {
  const option = document.createElement('option');
  option.value = type;
  option.textContent = CATALOG[type].label + ' (' + type + ')';
  addSelect.appendChild(option);
}

function parts() { return Array.isArray(doc.parts) ? doc.parts : (doc.parts = []); }
function connections() { return Array.isArray(doc.connections) ? doc.connections : (doc.connections = []); }
function partById(id) { return parts().find((p) => p && p.id === id); }
function defOf(part) {
  return CATALOG[part.type] || { label: part.type, w: 150, h: 64, prefix: 'part', attrs: [], defaults: {}, pins: null };
}
function pinsOf(part) {
  const def = defOf(part);
  if (def.pins) return def.pins;
  // 未対応部品: 接続に現れるピン名を下辺に並べる（保持のため）
  const names = [];
  for (const conn of connections()) {
    if (!Array.isArray(conn)) continue;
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
  if (typeof endpoint !== 'string') return null;
  const idx = endpoint.indexOf(':');
  if (idx < 0) return null;
  const part = partById(endpoint.slice(0, idx));
  if (!part) return null;
  const pin = pinsOf(part)[endpoint.slice(idx + 1)];
  if (!pin) return null;
  return [offsetX + (Number(part.left) || 0) + pin[0], offsetY + (Number(part.top) || 0) + pin[1]];
}
function sendEdit() {
  vscode.postMessage({ type: 'edit', text: JSON.stringify(doc, null, 2) + '\\n' });
}
function defaultWireColor(a, b) {
  if (a.includes('GND') || b.includes('GND')) return 'black';
  if (a.includes('5V') || b.includes('5V') || a.includes('VCC') || b.includes('VCC') || a.includes('V+') || b.includes('V+')) return 'red';
  return 'green';
}

// 属性を@wokwi/elements要素へ反映する（色・ラベル・値等）
function applyPartAttrs(part, el) {
  const attrs = part.attrs && typeof part.attrs === 'object' ? part.attrs : {};
  const set = (name, value) => {
    if (value == null || value === '') return;
    try { el[name] = value; } catch (err) { /* 属性により型が合わない場合は無視 */ }
    el.setAttribute(name, String(value));
  };
  if (part.type === 'wokwi-arduino-uno' || part.type === 'wokwi-arduino-nano') {
    el.ledPower = true;
  } else if (part.type === 'wokwi-led') {
    set('color', attrs.color);
    set('label', attrs.label);
    el.value = false;
    el.brightness = 0;
  } else if (part.type === 'wokwi-pushbutton') {
    set('color', attrs.color);
    set('label', attrs.label);
  } else if (part.type === 'wokwi-potentiometer') {
    el.min = 0;
    el.max = 100;
    const value = Number(attrs.value);
    el.value = isFinite(value) ? Math.max(0, Math.min(100, value)) : 50;
  } else if (part.type === 'wokwi-resistor') {
    set('value', attrs.value);
  } else if (part.type === 'wokwi-servo') {
    set('horn', attrs.horn);
    el.angle = 90;
  } else if (part.type === 'wokwi-lcd1602') {
    set('color', attrs.color);
    set('background', attrs.background);
    el.backlight = true;
  }
}

function render() {
  for (const el of [...stage.querySelectorAll('.part')]) el.remove();
  wires.innerHTML = '';
  if (!doc) { panel.textContent = ''; return; }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const part of parts()) {
    if (!part || typeof part.id !== 'string') continue;
    const def = defOf(part);
    minX = Math.min(minX, Number(part.left) || 0);
    minY = Math.min(minY, Number(part.top) || 0);
    maxX = Math.max(maxX, (Number(part.left) || 0) + def.w);
    maxY = Math.max(maxY, (Number(part.top) || 0) + def.h);
  }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 1160; maxY = 760; }
  offsetX = 20 - minX;
  offsetY = 20 - minY;
  const contentW = maxX + offsetX + 20;
  const contentH = maxY + offsetY + 20;
  stage.style.width = contentW + 'px';
  stage.style.height = contentH + 'px';
  wires.setAttribute('width', String(contentW));
  wires.setAttribute('height', String(contentH));
  // 部品配置が表示範囲を超える場合は全体が収まるよう縮小する。
  // 収まる場合は等倍。ドラッグ中は縮小率を固定する。
  if (!dragging) {
    const availW = scrollEl.clientWidth;
    const availH = scrollEl.clientHeight;
    fitScale = availW > 0 && availH > 0
      ? Math.min(1, availW / contentW, availH / contentH)
      : 1;
  }
  stage.style.transform = 'scale(' + fitScale + ')';
  stage.dataset.scale = String(fitScale);
  stageWrap.style.width = (contentW * fitScale) + 'px';
  stageWrap.style.height = (contentH * fitScale) + 'px';
  connections().forEach((conn, i) => {
    if (!Array.isArray(conn)) return;
    const a = pinPoint(conn[0]);
    const b = pinPoint(conn[1]);
    if (!a || !b) return;
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line.setAttribute('x1', a[0]); line.setAttribute('y1', a[1]);
    line.setAttribute('x2', b[0]); line.setAttribute('y2', b[1]);
    line.setAttribute('stroke', typeof conn[2] === 'string' ? conn[2] : 'green');
    line.setAttribute('stroke-width', i === selectedConn ? '5' : '3');
    line.addEventListener('click', (event) => {
      event.stopPropagation();
      selectedConn = i;
      selectedPartId = null;
      render();
    });
    wires.appendChild(line);
  });
  for (const part of parts()) {
    if (!part || typeof part.id !== 'string' || typeof part.type !== 'string') continue;
    const def = defOf(part);
    const useImage = elementsReady && !!CATALOG[part.type];
    const el = document.createElement('div');
    el.className = 'part' + (CATALOG[part.type] ? '' : ' unsupported') +
      (useImage ? ' image' : '') + (part.id === selectedPartId ? ' selected' : '');
    el.style.left = (offsetX + (Number(part.left) || 0)) + 'px';
    el.style.top = (offsetY + (Number(part.top) || 0)) + 'px';
    el.style.width = def.w + 'px';
    el.style.height = def.h + 'px';
    el.dataset.partId = part.id;
    if (useImage) {
      const img = document.createElement(part.type);
      img.className = 'part-img';
      const imgOffset = def.imgOffset || [0, 0];
      img.style.left = imgOffset[0] + 'px';
      img.style.top = imgOffset[1] + 'px';
      applyPartAttrs(part, img);
      const chip = document.createElement('div');
      chip.className = 'idchip';
      chip.textContent = part.id;
      el.append(img, chip);
    } else {
      const title = document.createElement('div');
      title.className = 'title';
      title.textContent = part.id;
      const subtitle = document.createElement('div');
      subtitle.className = 'subtitle';
      subtitle.textContent = def.label;
      el.append(title, subtitle);
      if (!CATALOG[part.type]) {
        const warn = document.createElement('div');
        warn.className = 'warn';
        warn.textContent = S.unsupported;
        el.appendChild(warn);
      }
    }
    const pins = pinsOf(part);
    for (const name of Object.keys(pins)) {
      const pin = document.createElement('div');
      pin.className = 'pin' + (pendingPin === part.id + ':' + name ? ' pending' : '');
      pin.style.left = pins[name][0] + 'px';
      pin.style.top = pins[name][1] + 'px';
      pin.title = part.id + ':' + name;
      pin.dataset.endpoint = part.id + ':' + name;
      pin.addEventListener('pointerdown', (event) => event.stopPropagation());
      pin.addEventListener('click', (event) => {
        event.stopPropagation();
        onPinClick(part.id + ':' + name);
      });
      el.appendChild(pin);
      const endpoint = part.id + ':' + name;
      const connected = connections().some((conn) => Array.isArray(conn) &&
        (conn[0] === endpoint || conn[1] === endpoint));
      if (connected || pendingPin === endpoint) {
        const label = document.createElement('div');
        label.className = 'pin-label';
        label.textContent = name;
        label.style.left = pins[name][0] + 'px';
        label.style.top = (pins[name][1] >= def.h - 4 ? pins[name][1] - 16 : pins[name][1] + 8) + 'px';
        el.appendChild(label);
      }
    }
    el.addEventListener('pointerdown', (event) => startDrag(event, part, el));
    stage.appendChild(el);
  }
  renderPanel();
}

function renderPanel() {
  panel.innerHTML = '';
  const heading = document.createElement('h3');
  if (selectedConn >= 0 && connections()[selectedConn]) {
    const conn = connections()[selectedConn];
    heading.textContent = conn[0] + ' - ' + conn[1];
    panel.appendChild(heading);
    const label = document.createElement('label');
    label.textContent = S.connectionColor;
    const input = document.createElement('input');
    input.value = typeof conn[2] === 'string' ? conn[2] : '';
    input.addEventListener('change', () => {
      conn[2] = input.value;
      if (!Array.isArray(conn[3])) conn[3] = [];
      sendEdit();
      render();
    });
    panel.append(label, input);
    return;
  }
  const part = selectedPartId ? partById(selectedPartId) : null;
  if (!part) {
    heading.textContent = S.noSelection;
    panel.appendChild(heading);
    return;
  }
  heading.textContent = part.id + ' (' + part.type + ')';
  panel.appendChild(heading);
  if (!CATALOG[part.type]) {
    const warn = document.createElement('div');
    warn.textContent = S.unsupported;
    panel.appendChild(warn);
  }
  const attrsHeading = document.createElement('label');
  attrsHeading.textContent = S.attrs;
  panel.appendChild(attrsHeading);
  if (!part.attrs || typeof part.attrs !== 'object') part.attrs = {};
  const keys = [...new Set([...defOf(part).attrs, ...Object.keys(part.attrs)])];
  for (const key of keys) {
    const label = document.createElement('label');
    label.textContent = key;
    const input = document.createElement('input');
    input.value = part.attrs[key] == null ? '' : String(part.attrs[key]);
    input.dataset.attr = key;
    input.addEventListener('change', () => {
      if (input.value === '') delete part.attrs[key];
      else part.attrs[key] = input.value;
      sendEdit();
      render();
    });
    panel.append(label, input);
  }
}

function onPinClick(endpoint) {
  if (!pendingPin) {
    pendingPin = endpoint;
    render();
    return;
  }
  if (pendingPin === endpoint) {
    pendingPin = null;
    render();
    return;
  }
  const exists = connections().some((conn) => Array.isArray(conn) &&
    ((conn[0] === pendingPin && conn[1] === endpoint) ||
     (conn[0] === endpoint && conn[1] === pendingPin)));
  if (!exists) {
    connections().push([pendingPin, endpoint, defaultWireColor(pendingPin, endpoint), []]);
    sendEdit();
  }
  pendingPin = null;
  render();
}

function startDrag(event, part, el) {
  selectedPartId = part.id;
  selectedConn = -1;
  const startX = event.clientX;
  const startY = event.clientY;
  const origLeft = Number(part.left) || 0;
  const origTop = Number(part.top) || 0;
  let moved = false;
  dragging = true;
  const onMove = (moveEvent) => {
    // 画面上の移動量を縮小率で割り、図面座標へ換算する
    const dx = (moveEvent.clientX - startX) / fitScale;
    const dy = (moveEvent.clientY - startY) / fitScale;
    if (dx !== 0 || dy !== 0) moved = true;
    part.left = Math.round(origLeft + dx);
    part.top = Math.round(origTop + dy);
    render();
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    dragging = false;
    if (moved) sendEdit();
    render();
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  render();
}

document.getElementById('addButton').addEventListener('click', () => {
  if (!doc) return;
  const type = addSelect.value;
  const def = CATALOG[type];
  let n = 1;
  while (partById(def.prefix + n)) n++;
  const id = def.prefix + n;
  // 初期座標は現在の表示範囲内（縮小表示中はその範囲内）に置く。
  // 表示範囲を図面座標へ換算し、既存部品と重ならない空きを探す。
  const viewX = scrollEl.scrollLeft / fitScale - offsetX;
  const viewY = scrollEl.scrollTop / fitScale - offsetY;
  const viewW = scrollEl.clientWidth / fitScale;
  const viewH = scrollEl.clientHeight / fitScale;
  const overlaps = (x, y) => parts().some((p) => {
    if (!p || typeof p.id !== 'string') return false;
    const d = defOf(p);
    const px = Number(p.left) || 0;
    const py = Number(p.top) || 0;
    return x < px + d.w + 10 && x + def.w + 10 > px &&
      y < py + d.h + 10 && y + def.h + 10 > py;
  });
  let placed = null;
  for (let y = viewY + 20; y + def.h <= viewY + viewH - 10 && !placed; y += 20) {
    for (let x = viewX + 20; x + def.w <= viewX + viewW - 10; x += 20) {
      if (!overlaps(x, y)) { placed = [x, y]; break; }
    }
  }
  if (!placed) {
    // 空きが無ければ表示範囲内にずらして重ねる
    const cascade = (parts().length % 5) * 30;
    placed = [
      Math.max(viewX + 10, Math.min(viewX + 20 + cascade, viewX + viewW - def.w - 10)),
      Math.max(viewY + 10, Math.min(viewY + 20 + cascade, viewY + viewH - def.h - 10))
    ];
  }
  parts().push({
    type,
    id,
    top: Math.round(placed[1]),
    left: Math.round(placed[0]),
    attrs: { ...def.defaults }
  });
  selectedPartId = id;
  selectedConn = -1;
  sendEdit();
  render();
});
function deleteSelected() {
  if (!doc) return;
  if (selectedConn >= 0) {
    connections().splice(selectedConn, 1);
    selectedConn = -1;
    sendEdit();
    render();
    return;
  }
  if (!selectedPartId) return;
  const id = selectedPartId;
  doc.parts = parts().filter((p) => !p || p.id !== id);
  doc.connections = connections().filter((conn) => !Array.isArray(conn) ||
    !(typeof conn[0] === 'string' && conn[0].startsWith(id + ':')) &&
    !(typeof conn[1] === 'string' && conn[1].startsWith(id + ':')));
  selectedPartId = null;
  if (pendingPin && pendingPin.startsWith(id + ':')) pendingPin = null;
  sendEdit();
  render();
}
document.getElementById('deleteButton').addEventListener('click', deleteSelected);
window.addEventListener('keydown', (event) => {
  // Webviewフォーカス時はVSCodeの保存キーバインドが届かないため、
  // Cmd+S / Ctrl+Sを拾ってホストへ保存を依頼する
  if ((event.metaKey || event.ctrlKey) && !event.altKey &&
      event.key.toLowerCase() === 's') {
    event.preventDefault();
    // 属性入力中ならblurでchangeを確定させてから保存する
    if (document.activeElement instanceof HTMLInputElement) {
      document.activeElement.blur();
    }
    vscode.postMessage({ type: 'save' });
    return;
  }
  if ((event.key === 'Delete' || event.key === 'Backspace') &&
      !(event.target instanceof HTMLInputElement) &&
      !(event.target instanceof HTMLSelectElement)) {
    deleteSelected();
  }
  if (event.key === 'Escape') {
    pendingPin = null;
    render();
  }
});
stage.addEventListener('click', () => {
  selectedPartId = null;
  selectedConn = -1;
  render();
});

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'elements' && typeof msg.script === 'string') {
    // ホストでSHA-256照合済みの@wokwi/elementsバンドルを実行し、
    // 部品を画像表示へ切り替える。失敗時は自前描画のまま。
    const url = URL.createObjectURL(
      new Blob([msg.script], { type: 'text/javascript' }));
    const script = document.createElement('script');
    script.src = url;
    script.onload = () => {
      URL.revokeObjectURL(url);
      if (customElements.get('wokwi-led')) {
        elementsReady = true;
        render();
      }
    };
    script.onerror = () => URL.revokeObjectURL(url);
    document.head.appendChild(script);
    return;
  }
  if (msg.type !== 'update') return;
  try {
    const parsed = JSON.parse(msg.text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('object expected');
    }
    doc = parsed;
    errorEl.style.display = 'none';
  } catch (err) {
    doc = null;
    errorEl.textContent = S.parseError + ': ' + err.message;
    errorEl.style.display = 'block';
  }
  render();
});
// 表示範囲の変化（ウィンドウリサイズ・パネル開閉）に合わせて再フィット
new ResizeObserver(() => { if (doc && !dragging) render(); }).observe(scrollEl);
vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`
}

/** diagram.jsonカスタムエディタを登録する（Arduino拡張配下）。 */
export function registerDiagramEditor(api: typeof vscode): vscode.Disposable[] {
  const provider: vscode.CustomTextEditorProvider = {
    resolveCustomTextEditor: (document, panel) => {
      panel.webview.options = { enableScripts: true }
      panel.webview.html = editorHtml()
      // 自分が適用した編集のエコーをwebviewへ戻さない
      let lastSentText: string | null = null
      const postUpdate = (): void => {
        lastSentText = document.getText()
        void panel.webview.postMessage({
          type: 'update',
          text: lastSentText
        })
      }
      // edit適用とsaveの順序を保証する（編集直後のCmd+Sで
      // 適用前の内容が保存される競合を避ける）
      let queue: Promise<void> = Promise.resolve()
      const messageSub = panel.webview.onDidReceiveMessage(
        (message: { type?: string; text?: string }) => {
          queue = queue.then(async () => {
            if (message.type === 'ready') {
              postUpdate()
              // 部品画像バンドルを遅延取得して渡す（失敗時は自前描画）
              void loadElementsScript().then((script) => {
                if (script != null) {
                  void panel.webview.postMessage({
                    type: 'elements',
                    script
                  })
                }
              })
            } else if (
              message.type === 'edit' &&
              typeof message.text === 'string' &&
              message.text !== document.getText()
            ) {
              lastSentText = message.text
              const edit = new api.WorkspaceEdit()
              edit.replace(
                document.uri,
                new api.Range(
                  document.positionAt(0),
                  document.positionAt(document.getText().length)
                ),
                message.text
              )
              await api.workspace.applyEdit(edit)
            } else if (message.type === 'save') {
              await document.save()
            }
          })
        }
      )
      const changeSub = api.workspace.onDidChangeTextDocument((event) => {
        if (
          event.document.uri.toString() === document.uri.toString() &&
          event.document.getText() !== lastSentText
        ) {
          postUpdate()
        }
      })
      panel.onDidDispose(() => {
        messageSub.dispose()
        changeSub.dispose()
      })
    }
  }
  return [
    api.window.registerCustomEditorProvider(
      'browser-ide.diagramEditor',
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }
    )
  ]
}
