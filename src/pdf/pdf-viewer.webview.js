// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。PDF本文を受け取り、ブラウザ内蔵PDFビューア
// （iframe＋blob URL）で表示する。通常はホスト側オーバーレイで
// 表示するため、ここではstatusとフォールバック導線のみ担う。
const vscode = acquireVsCodeApi();
const statusEl = document.getElementById('status');
const fallbackEl = document.getElementById('fallback');
const fallbackTextEl = document.getElementById('fallback-text');
const openTabButton = document.getElementById('open-tab');
const downloadButton = document.getElementById('download');
const pdfFrame = /** @type {HTMLIFrameElement} */ (
  document.getElementById('pdf')
);
let objectUrl = null;

openTabButton.addEventListener('click', () => {
  vscode.postMessage({ type: 'openTab' });
});
downloadButton.addEventListener('click', () => {
  vscode.postMessage({ type: 'download' });
});

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'status') {
    statusEl.textContent = msg.text;
    statusEl.style.display = msg.text ? 'block' : 'none';
  } else if (msg.type === 'pdf') {
    statusEl.textContent = '';
    statusEl.style.display = 'none';
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    const binary = atob(msg.base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    objectUrl = URL.createObjectURL(
      new Blob([bytes], { type: 'application/pdf' })
    );
    if (navigator.pdfViewerEnabled === false) {
      // 内蔵ビューアが無い環境: ダウンロード／新規タブ導線を出す
      pdfFrame.hidden = true;
      fallbackTextEl.textContent = msg.unsupportedText;
      openTabButton.textContent = msg.openTabText;
      downloadButton.textContent = msg.downloadText;
      fallbackEl.hidden = false;
    } else {
      fallbackEl.hidden = true;
      pdfFrame.hidden = false;
      pdfFrame.src = objectUrl;
    }
  }
});
vscode.postMessage({ type: 'ready' });

export {}
