// エミュレーターパネルのWebview HTML。
//
// avr-circuit-emu（別オリジン、既定 https://circuit.staticode.f5.si/）を
// iframeで埋め込み、拡張本体（arduino.ts）とiframeの間で
// postMessageを中継する。プロトコルは avr-circuit-emu の version 1:
//   親 → 子: { type: 'avr-circuit-emu', version: 1, command, ... }
//   子 → 親: { type: 'avr-circuit-emu', version: 1, event, ... }
//
// Webview文書のオリジンはIDEと同一（webviewIframeAlternateDomainsが
// IDEオリジンを指す）ため、エミュレーター側の allowedParents
// （https://staticode.f5.si）判定を通る。IDEがcross-origin isolation
// 下でも埋め込めるよう、エミュレーター配信側のCORP/COEPヘッダ
// （前段Worker）で読み込む。iframeへcredentialless属性は付けない:
// credentialless iframeは一時オリジンになり、相手オリジンを指定した
// postMessage（双方向とも）が配送されず、ready待ちで止まるため。

import { currentLocale, t } from '../i18n'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function emulatorPanelHtml(url: string, origin: string): string {
  return `<!DOCTYPE html><html lang="${currentLocale()}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground);
    background: var(--vscode-editor-background); margin: 0; padding: 8px;
    display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; gap: 6px; }
  .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  button {
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px;
    padding: 3px 10px; font-size: 12px; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  #status { font-size: 12px; opacity: 0.85; }
  #url { font-size: 12px; opacity: 0.6; }
  .spacer { flex: 1; }
  iframe { flex: 1; border: 0; width: 100%; min-height: 0; background: #fff; }
</style></head><body>
<div class="row">
  <button id="run">${t('arduino.emulator.run')}</button>
  <button id="stop">${t('arduino.emulator.stop')}</button>
  <button id="reset">${t('arduino.emulator.reset')}</button>
  <button id="reload">${t('arduino.emulator.reload')}</button>
  <span id="status">${t('arduino.emulator.waiting')}</span>
  <span class="spacer"></span>
  <span id="url">${escapeHtml(url)}</span>
  <button id="openMonitor">${t('arduino.serialMonitor')}</button>
  <button id="openPlotter">${t('arduino.serialPlotter')}</button>
</div>
<iframe id="emu" src="${escapeHtml(url)}" title="avr-circuit-emu"></iframe>
<script>
const vscode = acquireVsCodeApi()
const frame = document.getElementById('emu')
const status = document.getElementById('status')
const EMU_ORIGIN = ${JSON.stringify(origin)}
// readyが届かないまま無限に「起動待ち」で止まらないよう、
// 30秒でiframeを1回だけ再読み込みし、それでも駄目ならエラー表示する
let readySeen = false
let readyRetries = 0
window.addEventListener('message', (event) => {
  if (event.source === frame.contentWindow && event.origin === EMU_ORIGIN &&
      event.data && event.data.type === 'avr-circuit-emu' &&
      event.data.event === 'ready') {
    readySeen = true
  }
})
const armReadyTimeout = () => {
  setTimeout(() => {
    if (readySeen) return
    if (readyRetries < 1) {
      readyRetries++
      frame.src = ${JSON.stringify(url)}
      armReadyTimeout()
    } else {
      status.textContent = ${JSON.stringify(t('arduino.emulator.readyTimeout'))}
    }
  }, 30000)
}
armReadyTimeout()
for (const action of ['run', 'stop', 'reset', 'reload', 'openMonitor', 'openPlotter']) {
  document.getElementById(action).addEventListener('click', () => {
    vscode.postMessage({ type: 'control', action })
  })
}
window.addEventListener('message', (event) => {
  // エミュレーターiframeからのイベントを拡張本体へ中継する。
  // オリジンと送信元windowの両方を確認し、偽装イベントを流さない
  if (event.source === frame.contentWindow) {
    if (event.origin !== EMU_ORIGIN) return
    const msg = event.data
    if (!msg || msg.type !== 'avr-circuit-emu') return
    if ((msg.event === 'ready' || msg.event === 'state') && msg.state) {
      status.textContent = msg.state.running
        ? ${JSON.stringify(t('arduino.emulator.running'))}
        : ${JSON.stringify(t('arduino.emulator.stopped'))}
      document.getElementById('run').disabled = !!msg.state.running
      document.getElementById('stop').disabled = !msg.state.running
    }
    vscode.postMessage({ type: 'emuEvent', event: msg.event, id: msg.id,
      state: msg.state, data: msg.data, circuit: msg.circuit,
      message: msg.message, warnings: msg.warnings })
    return
  }
  // 拡張本体からの指示。Webviewホスト経由のメッセージは
  // event.sourceがwindow.parentと一致しない場合があるため、
  // 送信元windowでは判定せず、typeで振り分ける（エミュレーター
  // iframeからの偽装は上の分岐で処理済み）
  const msg = event.data
  if (!msg) return
  if (msg.type === 'emuCommand') {
    frame.contentWindow.postMessage(
      { type: 'avr-circuit-emu', version: 1, command: msg.command,
        id: msg.id, hex: msg.hex, run: msg.run, circuit: msg.circuit,
        diagram: msg.diagram, data: msg.data },
      EMU_ORIGIN)
  } else if (msg.type === 'status') {
    status.textContent = msg.text
    document.getElementById('run').disabled = !!msg.running
    document.getElementById('stop').disabled = !msg.running
  }
})
vscode.postMessage({ type: 'ready' })
</script></body></html>`
}
