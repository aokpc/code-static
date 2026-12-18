// .vsix / .zip / .deb を開いたときの簡易カスタムエディタ。
//
// ファイル名とボタン1つだけを表示し、押したら既存経路で処理する:
// - .vsix: 手動VSIXインストール（vsix.ts、信頼確認・web拡張判定込み）
// - .zip: 元ファイルと同じディレクトリ配下の <名前>_unzipped へ展開
// - .deb: dpkgインストール（deb.ts、rootfs展開・依存警告込み）
//
// zip展開はvsix.tsのextractZip（ファイル数・展開後サイズ上限付き）を
// 再利用する。エントリパスはsafeEntryPathで検証し、パストラバーサル
// を含むzipは全体を拒否する。シンボリックリンクエントリはリンク先
// パスを内容とする通常ファイルとして書く（リンク自体は張らない）ため、
// リンク経由で展開先外へ書くことはない。既存の展開先配下にリンクが
// ある場合も、その配下への書き込みは拒否する。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { zenfsPromises } from '../core/vfs'
import { extractZip, installVsixFromFile } from '../core/vsix'
import { installDebBytes } from '../deb/deb'
import type { ExternalContext } from '../shell/shell'
import { archiveKind, safeEntryPath, zipDestDir, type ArchiveKind } from './archive-core.js'
import archiveEditorScript from './archive-editor.webview.js?raw'

class ArchiveDocument implements vscode.CustomDocument {
  constructor(public uri: vscode.Uri) {}
  dispose(): void {}
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function editorHtml(kind: ArchiveKind, fileName: string, destDir: string): string {
  const buttonLabel =
    kind === 'zip' ? t('archive.extract') : t('archive.install')
  const hint =
    kind === 'zip'
      ? `<p class="hint">${escapeHtml(t('archive.zipHint', { dest: destDir }))}</p>`
      : kind === 'vsix'
        ? `<p class="hint">${escapeHtml(t('archive.vsixHint'))}</p>`
        : `<p class="hint">${escapeHtml(t('archive.debHint'))}</p>`
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  body { margin: 0; padding: 24px; font-family: sans-serif; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
  h1 { font-size: 16px; font-weight: 600; margin: 0 0 8px; word-break: break-all; }
  .hint { color: var(--vscode-descriptionForeground); margin: 0 0 16px; word-break: break-all; }
  button { padding: 6px 16px; cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; border-radius: 2px; }
  button:disabled { opacity: .5; cursor: default; }
  #status { margin-top: 16px; white-space: pre-wrap; word-break: break-all; }
</style>
</head>
<body>
<h1>${escapeHtml(fileName)}</h1>
${hint}
<button id="run">${escapeHtml(buttonLabel)}</button>
<div id="status"></div>
<script>${archiveEditorScript}</script>
</body>
</html>`
}

async function pathStat(
  path: string
): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean } | null> {
  try {
    return await zenfsPromises.lstat(path)
  } catch {
    return null
  }
}

/** destDir配下の各祖先にシンボリックリンクが無いことを確認する */
async function assertNoSymlinkAncestors(
  destDir: string,
  relPath: string
): Promise<void> {
  const parts = relPath.split('/').slice(0, -1)
  let current = destDir
  for (const part of parts) {
    current = `${current}/${part}`
    const stat = await pathStat(current)
    if (stat?.isSymbolicLink()) {
      throw new Error(t('archive.symlinkInDest', { path: current }))
    }
  }
}

async function extractZipFile(
  api: typeof vscode,
  uri: vscode.Uri,
  bytes: Uint8Array
): Promise<string> {
  const destDir = zipDestDir(uri.path)
  const files = await extractZip(bytes)
  // 書き込み前に全エントリを検証する（途中で拒否して中途半端な
  // 展開状態を残さない）
  const planned: { rel: string; data: Uint8Array }[] = []
  for (const [name, data] of files) {
    const rel = safeEntryPath(name)
    if (rel == null) {
      throw new Error(t('archive.badEntry', { name }))
    }
    planned.push({ rel, data })
  }
  const destStat = await pathStat(destDir)
  if (destStat != null && !destStat.isDirectory()) {
    throw new Error(t('archive.destNotDirectory', { dest: destDir }))
  }
  if (destStat?.isSymbolicLink()) {
    throw new Error(t('archive.symlinkInDest', { path: destDir }))
  }
  if (destStat != null) {
    const existing = await zenfsPromises.readdir(destDir).catch(() => [])
    if (existing.length > 0) {
      const choice = await api.window.showWarningMessage(
        t('archive.overwriteConfirm', { dest: destDir }),
        { modal: true },
        t('archive.overwrite')
      )
      if (choice !== t('archive.overwrite')) {
        throw new Error(t('archive.cancelled'))
      }
    }
  }
  for (const { rel } of planned) {
    await assertNoSymlinkAncestors(destDir, rel)
  }
  await zenfsPromises.mkdir(destDir, { recursive: true })
  for (const { rel, data } of planned) {
    const dest = `${destDir}/${rel}`
    await zenfsPromises.mkdir(dest.slice(0, dest.lastIndexOf('/')), {
      recursive: true
    })
    const existing = await pathStat(dest)
    if (existing?.isDirectory()) {
      throw new Error(t('archive.destNotDirectory', { dest }))
    }
    await zenfsPromises.writeFile(dest, data)
  }
  return t('archive.zipDone', { count: planned.length, dest: destDir })
}

async function installDebFile(
  fileName: string,
  bytes: Uint8Array
): Promise<string> {
  const lines: string[] = []
  const ctx: ExternalContext = {
    command: 'dpkg',
    args: ['-i', fileName],
    cwd: '/home/user/workspace',
    env: {},
    stdin: { kind: 'bytes', data: new Uint8Array() },
    color: false,
    write: (text) => lines.push(text),
    writeErr: (text) => lines.push(text),
    attachProcess: () => {}
  }
  await installDebBytes(ctx, bytes, fileName)
  return lines.join('').trim()
}

export function registerArchiveEditor(
  api: typeof vscode
): vscode.Disposable[] {
  const provider: vscode.CustomReadonlyEditorProvider<ArchiveDocument> = {
    openCustomDocument: (uri) => new ArchiveDocument(uri),
    resolveCustomEditor: (document, panel) => {
      const kind = archiveKind(document.uri.path) ?? 'zip'
      const fileName = document.uri.path.split('/').pop() ?? document.uri.path
      const destDir = zipDestDir(document.uri.path)
      panel.webview.options = { enableScripts: true }
      panel.webview.html = editorHtml(kind, fileName, destDir)
      let running = false
      const post = (text: string, done: boolean) => {
        void panel.webview.postMessage({ type: 'status', text, done })
      }
      const messageSub = panel.webview.onDidReceiveMessage(
        (message: { type?: string }) => {
          if (message.type !== 'run' || running) return
          running = true
          void (async () => {
            post(t('archive.running'), false)
            try {
              const bytes = new Uint8Array(
                await zenfsPromises.readFile(document.uri.path)
              )
              let result: string
              if (kind === 'vsix') {
                await installVsixFromFile(api, bytes, fileName)
                result = t('archive.vsixDone')
              } else if (kind === 'deb') {
                result = await installDebFile(fileName, bytes)
              } else {
                result = await extractZipFile(api, document.uri, bytes)
              }
              post(result, true)
              void api.window.showInformationMessage(result)
            } catch (e) {
              const detail = e instanceof Error ? e.message : String(e)
              post(detail, true)
              void api.window.showErrorMessage(detail)
            } finally {
              running = false
            }
          })()
        }
      )
      panel.onDidDispose(() => messageSub.dispose())
    }
  }
  return [
    api.window.registerCustomEditorProvider(
      'browser-ide.archiveEditor',
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }
    )
  ]
}
