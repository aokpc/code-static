// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。ボタン1つと状態表示だけの簡易画面。
const vscode = acquireVsCodeApi();
const button = document.getElementById('run');
const statusEl = document.getElementById('status');
button.addEventListener('click', () => {
  button.disabled = true;
  vscode.postMessage({ type: 'run' });
});
window.addEventListener('message', (event) => {
  const message = event.data || {};
  if (message.type === 'status') {
    statusEl.textContent = message.text || '';
    if (message.done) button.disabled = false;
  }
});
