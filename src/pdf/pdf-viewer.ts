// 内蔵PDFビューア（ブラウザ既存のPDF表示に任せる）。
//
// Open VSXのvscode-pdf（tomoki1207.pdf）はmainのみでbrowserエントリが
// 無いnode-main拡張のため、Web拡張のみ許可するこのIDEでは動かない。
// 代替として .pdf をカスタムエディタで開き、本文をblob URL化して
// ブラウザ内蔵PDFビューア（iframe）へ渡す。ズーム・検索・印刷・
// ダウンロードはブラウザ側のUIに任せ、カスタムUIは持たない。
//
// Webview内iframeでは表示できない: Chrome系はサンドボックス付き
// iframe内でPDFプラグインをブロックし（実測: 壊れたアイコン表示）、
// FirefoxはWebviewのCSP下で内蔵ビューアが本文を読めない（実測:
// 0ページ）。そのためホストDOMへiframeを重ねて表示する
// （Webview要素の矩形に追従）。
// 内蔵ビューアが無い環境（navigator.pdfViewerEnabled === false）では
// ダウンロード／新規タブで開く導線を出す。
import * as vscode from 'vscode'
import { t } from '../i18n'
import pdfViewerScript from './pdf-viewer.webview.js?raw'
import { onVfsChange, zenfsPromises } from '../core/vfs'

class PdfDocumentHandle implements vscode.CustomDocument {
  constructor(public uri: vscode.Uri) {}
  dispose(): void {}
}

function viewerHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src blob:; object-src blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; height: 100%; font-family: sans-serif; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
  #pdf { display: block; width: 100%; height: 100%; border: 0; }
  #fallback { padding: 24px; text-align: center; }
  #fallback button { margin: 4px; padding: 6px 14px; cursor: pointer; }
  #status { padding: 16px; text-align: center; }
</style>
</head>
<body>
<div id="status"></div>
<div id="fallback" hidden>
  <p id="fallback-text"></p>
  <button id="open-tab" type="button"></button>
  <button id="download" type="button"></button>
</div>
<iframe id="pdf" hidden title="PDF"></iframe>
<script type="module">${pdfViewerScript}</script>
</body>
</html>`
}

interface ViewerState {
  disposed: boolean
  /** 描画世代。再読み込みで古い読み込みを打ち切る */
  generation: number
  blobUrl: string | null
  overlay: HTMLIFrameElement | null
  rafId: number
  observer: MutationObserver | null
}

function fileNameOf(uri: vscode.Uri): string {
  return uri.path.split('/').pop() || 'document.pdf'
}

/**
 * オーバーレイiframeをWebview要素の矩形へ追従させる。
 * Webview要素はresolve時点で未配置の場合があるため、追加を監視し、
 * 見つからなければエディタグループの矩形で代用する。
 */
function trackOverlay(
  panel: vscode.WebviewPanel,
  state: ViewerState,
  existing: Set<Element>
): void {
  const overlay = state.overlay
  if (overlay == null) return
  let target: Element | null = null
  const findGroupRect = (): DOMRect | null => {
    const groups = document.querySelectorAll('.editor-group-container')
    const group = groups[(panel.viewColumn ?? 1) - 1] ?? groups[0]
    if (group == null) return null
    const container = group.querySelector('.editor-container') ?? group
    return container.getBoundingClientRect()
  }
  const update = (): void => {
    if (state.disposed) return
    state.rafId = requestAnimationFrame(update)
    if (!panel.visible) {
      overlay.style.display = 'none'
      return
    }
    const rect =
      target != null && target.isConnected
        ? target.getBoundingClientRect()
        : findGroupRect()
    if (rect == null || rect.width === 0 || rect.height === 0) {
      overlay.style.display = 'none'
      return
    }
    overlay.style.display = 'block'
    overlay.style.left = `${rect.left}px`
    overlay.style.top = `${rect.top}px`
    overlay.style.width = `${rect.width}px`
    overlay.style.height = `${rect.height}px`
  }
  state.observer = new MutationObserver(() => {
    for (const el of document.querySelectorAll('iframe.webview')) {
      if (!existing.has(el)) {
        target = el
        state.observer?.disconnect()
        state.observer = null
        break
      }
    }
  })
  state.observer.observe(document.body, { childList: true, subtree: true })
  update()
}

async function loadPdf(
  panel: vscode.WebviewPanel,
  uri: vscode.Uri,
  state: ViewerState
): Promise<void> {
  const generation = ++state.generation
  const post = (message: Record<string, unknown>): void => {
    if (!state.disposed && generation === state.generation) {
      void panel.webview.postMessage(message)
    }
  }
  post({ type: 'status', text: t('pdf.loading') })
  try {
    const bytes = new Uint8Array(await zenfsPromises.readFile(uri.path))
    if (state.disposed || generation !== state.generation) return
    const previousUrl = state.blobUrl
    state.blobUrl = URL.createObjectURL(
      new Blob([bytes as BlobPart], { type: 'application/pdf' })
    )
    if (previousUrl != null) {
      // 表示中iframeの読み込みを壊さないよう遅れて解放する
      setTimeout(() => URL.revokeObjectURL(previousUrl), 10_000)
    }
    if (state.overlay != null) {
      state.overlay.src = state.blobUrl
      post({ type: 'status', text: '' })
    } else {
      // WebviewのpostMessageはUint8Arrayを保てないためbase64で渡す
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      post({
        type: 'pdf',
        base64: btoa(binary),
        fileName: fileNameOf(uri),
        unsupportedText: t('pdf.unsupported'),
        openTabText: t('pdf.openInNewTab'),
        downloadText: t('pdf.download')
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
    resolveCustomEditor: (doc, panel) => {
      const state: ViewerState = {
        disposed: false,
        generation: 0,
        blobUrl: null,
        overlay: null,
        rafId: 0,
        observer: null
      }
      const existingWebviews = new Set(document.querySelectorAll('iframe.webview'))
      panel.webview.options = { enableScripts: true }
      panel.webview.html = viewerHtml()
      if (navigator.pdfViewerEnabled !== false) {
        const overlay = document.createElement('iframe')
        overlay.title = 'PDF'
        overlay.style.cssText =
          'position:fixed;z-index:35;border:0;display:none;background:#fff'
        document.body.appendChild(overlay)
        state.overlay = overlay
        trackOverlay(panel, state, existingWebviews)
        // オーバーレイ表示はWebviewのreadyを待たずに読み込む
        void loadPdf(panel, doc.uri, state)
      }
      const messageSub = panel.webview.onDidReceiveMessage(
        (message: { type?: string }) => {
          if (message.type === 'ready') {
            void loadPdf(panel, doc.uri, state)
          } else if (message.type === 'openTab' && state.blobUrl != null) {
            window.open(state.blobUrl, '_blank')
          } else if (message.type === 'download' && state.blobUrl != null) {
            const anchor = document.createElement('a')
            anchor.href = state.blobUrl
            anchor.download = fileNameOf(doc.uri)
            anchor.click()
          }
        }
      )
      // ファイルが書き換わったら再読み込みする（dvipdfmx出力等）
      const changeSub = onVfsChange((path, type) => {
        if (path === doc.uri.path && type !== 'deleted') {
          void loadPdf(panel, doc.uri, state)
        }
      })
      panel.onDidDispose(() => {
        state.disposed = true
        state.generation++
        cancelAnimationFrame(state.rafId)
        state.observer?.disconnect()
        state.overlay?.remove()
        if (state.blobUrl != null) URL.revokeObjectURL(state.blobUrl)
        messageSub.dispose()
        changeSub.dispose()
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
