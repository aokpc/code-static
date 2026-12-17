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
import { loadElementsScript, PART_CATALOG_JS } from './part-catalog'
import { t } from '../i18n'
import { webviewConfigScript } from '../core/webview-script'
import diagramEditorScript from './diagram-editor.webview.js?raw'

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
<script>${webviewConfigScript(strings)}</script>
<script type="module">${PART_CATALOG_JS}</script>
<script type="module">${diagramEditorScript}</script>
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
        (message: { type?: string; text?: string; message?: string }) => {
          queue = queue.then(async () => {
            if (message.type === 'ready') {
              postUpdate()
              // 部品画像バンドルを遅延取得して渡す（失敗時は自前描画）
              void loadElementsScript((message) =>
                console.warn(message)
              ).then((script) => {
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
            } else if (message.type === 'elementsError') {
              console.warn(
                '@wokwi/elements実行失敗: ' + (message.message ?? '')
              )
              void api.window.showWarningMessage(
                t('diagram.elementsLoadFailed', {
                  message: message.message ?? ''
                })
              )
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
