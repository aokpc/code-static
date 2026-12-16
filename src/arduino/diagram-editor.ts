// diagram.json（Wokwi形式）カスタムエディタ。
//
// 部品表示は自前描画（HTML+SVG）。@wokwi/elementsは約2.24MBあり、
// 配線編集にはピン位置情報が別途必要なため、表示だけ借りても
// ピン座標の二重管理になる。自前描画なら追加ダウンロードなしで
// ピン座標を単一の定義から使える（エミュレーター側の実行表示は
// 従来どおり@wokwi/elements）。
//
// 編集はCustomTextEditorとしてTextDocumentへWorkspaceEditで反映する。
// 保存・dirty・undoはVSCode標準の仕組みに乗る。JSONはパースした
// オブジェクトを直接書き換えるため、未知フィールド・未対応部品・
// 接続の色/経路情報は保持される。
import * as vscode from 'vscode'
import { t } from '../i18n'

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
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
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
// 部品カタログ。ピン座標は部品左上原点。エミュレーター側parts.jsの
// 対応部品と一致させること。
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
  'wokwi-arduino-uno': { label: 'Arduino Uno', w: 320, h: 200, prefix: 'uno', attrs: [], defaults: {}, pins: boardPins(320, 200) },
  'wokwi-arduino-nano': { label: 'Arduino Nano', w: 300, h: 150, prefix: 'nano', attrs: [], defaults: {}, pins: boardPins(300, 150) },
  'wokwi-led': { label: 'LED', w: 64, h: 84, prefix: 'led', attrs: ['color', 'label'], defaults: { color: 'red' }, pins: { A: [18, 84], C: [46, 84] } },
  'wokwi-pushbutton': { label: 'Push Button', w: 76, h: 84, prefix: 'btn', attrs: ['color', 'label'], defaults: { color: 'blue', label: 'BTN' }, pins: { '1.l': [12, 84], '2.l': [64, 84], '1.r': [12, 0], '2.r': [64, 0] } },
  'wokwi-potentiometer': { label: 'Potentiometer', w: 88, h: 92, prefix: 'pot', attrs: ['value'], defaults: { value: '50' }, pins: rowPins(['GND', 'SIG', 'VCC'], 88, 92) },
  'wokwi-lcd1602': { label: 'LCD 1602', w: 300, h: 120, prefix: 'lcd', attrs: ['color', 'background', 'pins'], defaults: {}, pins: rowPins(['VSS','VDD','VO','RS','RW','E','D0','D1','D2','D3','D4','D5','D6','D7','A','K'], 300, 120) },
  'wokwi-servo': { label: 'Servo', w: 96, h: 96, prefix: 'servo', attrs: ['horn'], defaults: {}, pins: rowPins(['PWM', 'V+', 'GND'], 96, 96) },
  'wokwi-resistor': { label: 'Resistor', w: 100, h: 36, prefix: 'r', attrs: ['value'], defaults: { value: '220' }, pins: { '1': [0, 18], '2': [100, 18] } }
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
    const el = document.createElement('div');
    el.className = 'part' + (CATALOG[part.type] ? '' : ' unsupported') + (part.id === selectedPartId ? ' selected' : '');
    el.style.left = (offsetX + (Number(part.left) || 0)) + 'px';
    el.style.top = (offsetY + (Number(part.top) || 0)) + 'px';
    el.style.width = def.w + 'px';
    el.style.height = def.h + 'px';
    el.dataset.partId = part.id;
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
      const label = document.createElement('div');
      label.className = 'pin-label';
      label.textContent = name;
      label.style.left = pins[name][0] + 'px';
      label.style.top = (pins[name][1] >= def.h ? pins[name][1] - 16 : pins[name][1] + 8) + 'px';
      el.append(pin, label);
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
