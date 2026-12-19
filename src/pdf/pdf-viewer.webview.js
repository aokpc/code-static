// @ts-check
// Webview内スクリプト。ホスト側TSから ?raw import で読み込み、
// HTMLへ埋め込む。設定値はホストが window.__codeStaticConfig へ渡す。
const vscode = acquireVsCodeApi();
const pagesEl = document.getElementById('pages');
const statusEl = document.getElementById('status');
const zoomLabel = document.getElementById('zoomLabel');
const pageLabel = document.getElementById('pageLabel');
let zoom = 1;
document.getElementById('zoomIn').addEventListener('click', () => {
  zoom = Math.min(4, zoom * 1.25);
  zoomLabel.textContent = Math.round(zoom * 100) + '%';
  vscode.postMessage({ type: 'zoom', zoom });
});
document.getElementById('zoomOut').addEventListener('click', () => {
  zoom = Math.max(0.25, zoom / 1.25);
  zoomLabel.textContent = Math.round(zoom * 100) + '%';
  vscode.postMessage({ type: 'zoom', zoom });
});
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (msg.type === 'status') {
    statusEl.textContent = msg.text;
    statusEl.style.display = msg.text ? 'block' : 'none';
  } else if (msg.type === 'reset') {
    pagesEl.innerHTML = '';
    pageLabel.textContent = msg.numPages ? ('1 / ' + msg.numPages) : '';
  } else if (msg.type === 'page') {
    let img = document.getElementById('page-' + msg.pageNumber);
    if (!img) {
      img = document.createElement('img');
      img.id = 'page-' + msg.pageNumber;
      img.alt = 'Page ' + msg.pageNumber;
      // ページ順を保つ（描画完了順に届くため挿入位置を決める）
      const next = [...pagesEl.children].find(
        (el) => Number(el.id.slice(5)) > msg.pageNumber
      );
      pagesEl.insertBefore(img, next ?? null);
    }
    img.src = msg.dataUrl;
    img.style.width = msg.cssWidth + 'px';
    pageLabel.textContent = msg.pageNumber + ' / ' + msg.numPages;
  }
});
vscode.postMessage({ type: 'ready', width: document.body.clientWidth });

export {}
