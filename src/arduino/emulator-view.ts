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
import { webviewConfigScript } from '../core/webview-script'
import emulatorViewScript from './emulator-view.webview.js?raw'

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
<script>${webviewConfigScript(strings)}</script>
<script type="module">${PART_CATALOG_JS}</script>
<script type="module">${emulatorViewScript}</script></body></html>`
}
