// シリアルモニタ／シリアルプロッタのWebview HTMLと、プロッタ用
// 数値パーサ（Arduino IDE 2.xのシリアルプロッタ仕様に準拠）。
//
// プロッタ入力形式:
// - 1行に1サンプル。複数系列は空白・タブ・カンマ・セミコロン区切り
//   （例: "1.5 2.5" / "1.5,2.5"）
// - ラベル付きは `ラベル:値`（例: "temp:25.3 hum:60"）。ラベルが
//   凡例の系列名になる。ラベル無しは系列1, 2, …と自動命名
// - 数値でないトークンは無視する。数値が1つも無い行はサンプルにしない

import { currentLocale, t } from '../i18n'
import { webviewConfigScript } from '../core/webview-script'
import serialMonitorScript from './serial-monitor.webview.js?raw'
import serialPlotterScript from './serial-plotter.webview.js?raw'

export interface PlotPoint {
  label: string
  value: number
}

export function parsePlotLine(line: string): PlotPoint[] {
  const points: PlotPoint[] = []
  let autoIndex = 1
  for (const token of line.split(/[\s,;]+/)) {
    if (token === '') continue
    const labeled = token.match(/^([^:=\s]+)[:=](.+)$/)
    const rawValue = labeled ? labeled[2] : token
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue
    points.push({
      label: labeled ? labeled[1] : t('arduino.series', { index: autoIndex }),
      value
    })
    autoIndex++
  }
  return points
}

const SHARED_STYLE = `
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
    background: var(--vscode-editor-background); margin: 0; padding: 8px;
    display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  button, select, input[type="text"] {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px;
    padding: 3px 10px; font-size: 12px; }
  select, input[type="text"] {
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border-color: var(--vscode-input-border, transparent); }
  button:disabled { opacity: 0.5; }
  label { font-size: 12px; display: inline-flex; gap: 3px; align-items: center; }
  #status { font-size: 12px; opacity: 0.85; }
  .spacer { flex: 1; }
`

export function serialMonitorHtml(supported: boolean): string {
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>${SHARED_STYLE}
  #output { flex: 1; overflow: auto; white-space: pre-wrap; word-break: break-all;
    font-family: var(--vscode-editor-font-family, monospace); font-size: 12px;
    border: 1px solid var(--vscode-panel-border, #444); padding: 6px; margin: 0; }
  #sendText { flex: 1; min-width: 120px; }
</style></head><body>
<div class="row">
  <button id="connect">${supported ? t('arduino.connect') : t('arduino.connectUnsupported')}</button>
  <select id="baud">
    <option>300</option><option>1200</option><option>2400</option>
    <option>4800</option><option>9600</option><option>19200</option>
    <option>38400</option><option>57600</option><option>74880</option>
    <option>115200</option><option>230400</option><option>250000</option>
    <option>500000</option><option>1000000</option><option>2000000</option>
  </select>
  <span id="status">${t('arduino.notConnected')}</span>
  <span class="spacer"></span>
  <label><input type="checkbox" id="autoscroll" checked>${t('arduino.autoscroll')}</label>
  <label><input type="checkbox" id="timestamp">${t('arduino.timestamp')}</label>
  <button id="clear">${t('arduino.clear')}</button>
  <button id="openPlotter">${t('arduino.serialPlotter')}</button>
</div>
<pre id="output"></pre>
<div class="row">
  <input type="text" id="sendText" placeholder="${t('arduino.sendPlaceholder')}">
  <select id="lineEnding">
    <option value="">${t('arduino.noLineEnding')}</option>
    <option value="\\n" selected>LF</option>
    <option value="\\r">CR</option>
    <option value="\\r\\n">CR+LF</option>
  </select>
  <button id="send">${t('collab.send')}</button>
</div>
<script>${webviewConfigScript({ connect: t('arduino.connect'), disconnect: t('arduino.disconnect') })}</script>
<script type="module">${serialMonitorScript}</script></body></html>`
}

export function serialPlotterHtml(supported: boolean): string {
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>${SHARED_STYLE}
  #wrap { flex: 1; position: relative; min-height: 120px; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 12px; }
  .swatch { display: inline-block; width: 10px; height: 10px; margin-right: 4px; }
</style></head><body>
<div class="row">
  <button id="connect">${supported ? t('arduino.connect') : t('arduino.connectUnsupported')}</button>
  <select id="baud">
    <option>9600</option><option>19200</option><option>38400</option>
    <option>57600</option><option>115200</option><option>230400</option>
    <option>250000</option><option>500000</option><option>1000000</option>
  </select>
  <span id="status">${t('arduino.notConnected')}</span>
  <span class="spacer"></span>
  <label><input type="checkbox" id="pause">${t('arduino.pause')}</label>
  <button id="clear">${t('arduino.clear')}</button>
  <button id="openMonitor">${t('arduino.serialMonitor')}</button>
</div>
<div id="legend"></div>
<div id="wrap"><canvas id="plot"></canvas></div>
<script>${webviewConfigScript({ connect: t('arduino.connect'), disconnect: t('arduino.disconnect'), plotWaiting: t('arduino.plotWaiting') })}</script>
<script type="module">${serialPlotterScript}</script></body></html>`
}
