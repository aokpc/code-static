// 内蔵PDFビューア（pdf.js）。
//
// Open VSXのvscode-pdf（tomoki1207.pdf）はmainのみでbrowserエントリが
// 無いnode-main拡張のため、Web拡張のみ許可するこのIDEでは動かない
// （vsix.tsのvalidateManifestが拒否し、ギャラリーもwebOnly）。
// 代替として、pdf.jsをCDNから遅延取得する内蔵カスタムエディタで
// .pdfファイルを表示する。
//
// 描画は拡張ホスト側（メインスレッド）で行い、ページ画像（PNG data URL）を
// Webviewへ送る。Webview内からCDNスクリプトを読む形にするとCSP/COEPの
// 制約を受けるため。pdf.js本体とWorkerはSHA-256照合済みバイト列を
// blob URLで読み込む（Workerはクロスオリジン直接指定ができないため）。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { fetchBytesCapped, importVerifiedModule, verifySha256 } from '../core/integrity'
import {
  PDFJS_CDN_BASE,
  PDFJS_MODULE_URL,
  PDFJS_WORKER_URL
} from '../core/toolchain'
import { onVfsChange, zenfsPromises } from '../core/vfs'

const PDFJS_MODULE_SHA256 =
  '3a88402882cfa3e7e72c2c9b5149f52f0f88baf1c5b62aa11a41abdbc2072440'
const PDFJS_WORKER_SHA256 =
  '1e64c8240e54735ec5913b37acd5134747799cb8c6bb3777c70adbc01232d2aa'

interface PdfViewport {
  width: number
  height: number
}
interface PdfPage {
  getViewport(options: { scale: number }): PdfViewport
  render(options: {
    canvasContext: CanvasRenderingContext2D
    viewport: PdfViewport
  }): { promise: Promise<void> }
  cleanup(): void
}
interface PdfDocument {
  numPages: number
  getPage(pageNumber: number): Promise<PdfPage>
  destroy(): Promise<void>
}
interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string }
  getDocument(options: Record<string, unknown>): {
    promise: Promise<PdfDocument>
  }
}

let pdfjsPromise: Promise<PdfJsModule> | null = null

async function loadPdfJs(): Promise<PdfJsModule> {
  pdfjsPromise ??= (async () => {
    const [mod, workerBytes] = await Promise.all([
      importVerifiedModule<PdfJsModule>(PDFJS_MODULE_URL, PDFJS_MODULE_SHA256, {
        blob: true,
        label: 'pdf.js'
      }),
      fetchBytesCapped(PDFJS_WORKER_URL, 16 * 1024 * 1024, 'pdf.js worker')
    ])
    await verifySha256(workerBytes, PDFJS_WORKER_SHA256, 'pdf.js worker')
    mod.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
      new Blob([workerBytes as BlobPart], { type: 'text/javascript' })
    )
    return mod
  })().catch((e) => {
    pdfjsPromise = null
    throw e
  })
  return pdfjsPromise
}

class PdfDocumentHandle implements vscode.CustomDocument {
  constructor(public uri: vscode.Uri) {}
  dispose(): void {}
}

interface ViewerState {
  zoom: number
  /** 描画世代。ズーム変更・再読み込みで古い描画を打ち切る */
  generation: number
  document: PdfDocument | null
  disposed: boolean
}

function viewerHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  body { margin: 0; font-family: sans-serif; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
  #toolbar { position: sticky; top: 0; display: flex; gap: 8px; align-items: center; padding: 6px 10px; background: var(--vscode-editorWidget-background, #333); border-bottom: 1px solid var(--vscode-editorWidget-border, #555); z-index: 1; }
  #toolbar button { min-width: 28px; height: 24px; cursor: pointer; }
  #pages { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 12px; }
  #pages img { max-width: 100%; box-shadow: 0 2px 12px rgba(0,0,0,.4); background: white; }
  #status { padding: 16px; text-align: center; }
</style>
</head>
<body>
<div id="toolbar">
  <button id="zoomOut" title="Zoom out">−</button>
  <span id="zoomLabel">100%</span>
  <button id="zoomIn" title="Zoom in">+</button>
  <span id="pageLabel"></span>
</div>
<div id="status"></div>
<div id="pages"></div>
<script>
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
</script>
</body>
</html>`
}

async function renderAllPages(
  panel: vscode.WebviewPanel,
  uri: vscode.Uri,
  state: ViewerState,
  viewWidth: number
): Promise<void> {
  const generation = ++state.generation
  const post = (message: Record<string, unknown>): void => {
    if (!state.disposed && generation === state.generation) {
      void panel.webview.postMessage(message)
    }
  }
  post({ type: 'status', text: t('pdf.loading') })
  try {
    const pdfjs = await loadPdfJs()
    const bytes = new Uint8Array(await zenfsPromises.readFile(uri.path))
    if (state.document != null) {
      await state.document.destroy().catch(() => {})
      state.document = null
    }
    const doc = await pdfjs.getDocument({
      data: bytes,
      cMapUrl: `${PDFJS_CDN_BASE}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${PDFJS_CDN_BASE}standard_fonts/`,
      wasmUrl: `${PDFJS_CDN_BASE}wasm/`,
      useSystemFonts: true
    }).promise
    if (state.disposed || generation !== state.generation) {
      await doc.destroy().catch(() => {})
      return
    }
    state.document = doc
    post({ type: 'reset', numPages: doc.numPages })
    post({ type: 'status', text: '' })
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      if (state.disposed || generation !== state.generation) return
      const page = await doc.getPage(pageNumber)
      const base = page.getViewport({ scale: 1 })
      // 既定は横幅フィット（余白24px分を引く）。ズームはその倍率
      const fitScale = Math.max(0.1, (viewWidth - 24) / base.width)
      const cssWidth = Math.round(base.width * fitScale * state.zoom)
      const scale = fitScale * state.zoom * dpr
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.ceil(viewport.width)
      canvas.height = Math.ceil(viewport.height)
      const context = canvas.getContext('2d')
      if (context == null) throw new Error('canvas 2d context unavailable')
      await page.render({ canvasContext: context, viewport }).promise
      page.cleanup()
      post({
        type: 'page',
        pageNumber,
        numPages: doc.numPages,
        dataUrl: canvas.toDataURL('image/png'),
        cssWidth
      })
    }
  } catch (e) {
    post({
      type: 'status',
      text: t('pdf.loadFailed', {
        message: e instanceof Error ? e.message : String(e)
      })
    })
  }
}

/** 内蔵PDFビューア（カスタムエディタ）を登録する。 */
export function registerPdfViewer(api: typeof vscode): vscode.Disposable[] {
  const provider: vscode.CustomReadonlyEditorProvider<PdfDocumentHandle> = {
    openCustomDocument: (uri) => new PdfDocumentHandle(uri),
    resolveCustomEditor: (document, panel) => {
      const state: ViewerState = {
        zoom: 1,
        generation: 0,
        document: null,
        disposed: false
      }
      let viewWidth = 800
      panel.webview.options = { enableScripts: true }
      panel.webview.html = viewerHtml()
      const messageSub = panel.webview.onDidReceiveMessage(
        (message: { type?: string; zoom?: number; width?: number }) => {
          if (message.type === 'ready') {
            if (typeof message.width === 'number' && message.width > 0) {
              viewWidth = message.width
            }
            void renderAllPages(panel, document.uri, state, viewWidth)
          } else if (message.type === 'zoom' && typeof message.zoom === 'number') {
            state.zoom = message.zoom
            void renderAllPages(panel, document.uri, state, viewWidth)
          }
        }
      )
      // ファイルが書き換わったら再描画する（clang出力PDF等）
      const changeSub = onVfsChange((path, type) => {
        if (path === document.uri.path && type !== 'deleted') {
          void renderAllPages(panel, document.uri, state, viewWidth)
        }
      })
      panel.onDidDispose(() => {
        state.disposed = true
        state.generation++
        messageSub.dispose()
        changeSub.dispose()
        void state.document?.destroy().catch(() => {})
      })
    }
  }
  return [
    api.window.registerCustomEditorProvider(
      'code-static.pdfPreview',
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }
    )
  ]
}
