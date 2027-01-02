import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { MIME_TABLE } from './src/core/mime'
import { buildVsixFilesWebviewPatch } from './src/core/vsix-webview-sw-patch.js'
import {
  buildOfflineManifest,
  isOfflineManifestExcluded,
  OFFLINE_MANIFEST_FILE
} from './src/core/offline-cache-core.js'
import { TOOLCHAIN_CACHE_PREFIXES } from './src/core/toolchain'

const pkg = JSON.parse(
  fs.readFileSync(new URL('./package.json', import.meta.url).pathname).toString()
)
const codingameDeps = Object.keys(pkg.dependencies).filter((name) =>
  name.startsWith('@codingame/')
)

/**
 * Service Worker（public/coi-serviceworker.js）のプレースホルダを
 * ビルド成果物に合わせて差し替える:
 * - ビルドバージョン: dist内ファイル一覧+サイズのハッシュ。
 *   アプリキャッシュ名に使われ、更新時に旧キャッシュが削除される
 * - プリキャッシュ一覧: index.htmlが参照するアセット + PWAコアファイル
 * - マニフェストハッシュ: 同一オリジン全ファイルのパス→SHA-256。
 *   SWがOPFS明示保存分の有効性判定・precache省略・再検証fetch抑制に
 *   使う（設計 §5）。offline-manifest.json取得方式だとオフライン
 *   install時に自ビルドのハッシュが引けないため、ツールチェーンURLと
 *   同じ注入方式にする
 * - OPFSコア: src/core/opfs-cache-core.js の本文。SWはimportScriptsを
 *   使わず、ページと単一定義を共有するためIIFE化して注入する
 */

/**
 * opfs-cache-core.js をSW注入用のIIFE文字列にする。
 * コアはimportを持たず、exportは `export const/function/class 名前`
 * の形だけという規約（ファイル冒頭参照）に依存する。規約外の形が
 * あればビルドを失敗させ、壊れたSWを出荷しない。
 */
function opfsCacheCoreInjection(): string {
  const source = fs.readFileSync(
    path.resolve('src/core/opfs-cache-core.js'),
    'utf8'
  )
  if (/^import[\s{]/m.test(source) || /^export\s*\{/m.test(source)) {
    throw new Error(
      'opfs-cache-core.js: import / export {} はSW注入規約に反します'
    )
  }
  const names = [
    ...source.matchAll(
      /^export (?:const|function|class|async function) ([A-Za-z_$][\w$]*)/gm
    )
  ].map((match) => match[1])
  if (names.length === 0) {
    throw new Error('opfs-cache-core.js: exportが見つかりません')
  }
  const body = source.replace(/^export /gm, '')
  return `(() => {\n${body}\nreturn { ${names.join(', ')} }\n})()`
}

/** SWプレースホルダを差し替え、残存があれば失敗させる。 */
function injectServiceWorkerPlaceholders(
  sw: string,
  version: string,
  precache: string[],
  manifestHashes: Record<string, string> = {}
): string {
  // 置換文字列中の $& 等を特殊パターンとして解釈させないため
  // 全て関数置換にする（OPFSコア本文に $ が含まれ得る）
  const injected = sw
    .replaceAll('__CODE_STATIC_BUILD_VERSION__', () => version)
    .replaceAll('__CODE_STATIC_PRECACHE__', () => JSON.stringify(precache))
    .replaceAll('__CODE_STATIC_TOOLCHAIN__', () =>
      JSON.stringify(TOOLCHAIN_CACHE_PREFIXES)
    )
    .replaceAll('__CODE_STATIC_MIME__', () => JSON.stringify(MIME_TABLE))
    .replaceAll('__CODE_STATIC_MANIFEST_HASHES__', () =>
      JSON.stringify(manifestHashes)
    )
    .replaceAll('__CODE_STATIC_OPFS_CORE__', () => opfsCacheCoreInjection())
  const leftover = injected.match(/__CODE_STATIC_[A-Z_]+__/g)
  if (leftover) {
    throw new Error(
      `service worker placeholder not injected: ${[...new Set(leftover)].join(', ')}`
    )
  }
  // 注入結果が構文として壊れていたら出荷前に失敗させる
  // （プレースホルダがコメント内等に現れて置換される事故の検出）
  try {
    new Function(injected)
  } catch (error) {
    throw new Error(`service worker syntax error after injection: ${error}`)
  }
  return injected
}

/**
 * preview-host/mime.js（サブモジュール単体配信のため複製を持つ）と
 * src/core/mime.ts の単一定義が一致するか検査する。サブモジュール未取得
 * （Pagesワークフロー等）の場合は検査を省略する。
 */
function checkPreviewHostMime(): void {
  const mimePath = path.resolve('preview-host/mime.js')
  if (!fs.existsSync(mimePath)) {
    console.log('preview-host mime check skipped (submodule not present)')
    return
  }
  const source = fs.readFileSync(mimePath, 'utf8')
  const entries = new Map<string, string>()
  for (const match of source.matchAll(/^\s+(\w+): '([^']+)'/gm)) {
    entries.set(match[1], match[2])
  }
  const expected = new Map(Object.entries(MIME_TABLE))
  const diffs: string[] = []
  for (const [ext, mime] of expected) {
    if (entries.get(ext) !== mime) {
      diffs.push(
        `${ext}: mime.ts=${mime} preview-host=${entries.get(ext) ?? '(無し)'}`
      )
    }
  }
  for (const ext of entries.keys()) {
    if (!expected.has(ext)) diffs.push(`${ext}: preview-hostにのみ存在`)
  }
  if (diffs.length > 0) {
    throw new Error(
      `preview-host/mime.js が src/core/mime.ts と一致しません:\n${diffs.join('\n')}`
    )
  }
}

/** strip-language-extension-maps の置換成立数（closeBundleで検証）。 */
let stripMapsReplacements = 0

function serviceWorkerPlugin(): Plugin {
  return {
    name: 'code-static-service-worker',
    // dev時: public/ のSWはプレースホルダ未差し替えのまま配信されると
    // ツールチェーンキャッシュ対象とプレビューMIMEが空になるため、
    // 配信時に差し替える（プリキャッシュはdevでは行わない）
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        // offline-manifest.json はビルド成果物一覧のためdevでは生成しない。
        // SPAフォールバックでindex.htmlが返ると一括取得コマンドが
        // 「不正なマニフェスト」と誤認するため、明示的に404を返す
        if (req.url != null && req.url.startsWith(`/${OFFLINE_MANIFEST_FILE}`)) {
          res.statusCode = 404
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end('offline manifest is only generated in production builds')
          return
        }
        if (req.url == null || !req.url.startsWith('/coi-serviceworker.js')) {
          next()
          return
        }
        const sw = injectServiceWorkerPlaceholders(
          fs.readFileSync(path.resolve('public/coi-serviceworker.js'), 'utf8'),
          'dev',
          []
        )
        res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache')
        res.end(sw)
      })
    },
    closeBundle() {
      const distDir = path.resolve('dist')
      // 成果物文字列パッチの成立検証用（不成立のまま出荷しない）
      let webviewSwPatched = 0
      let webviewIndexPatched = 0
      // VSCode Webview用SW（assets/service-worker-*.js、スコープ/assets/）は
      // 同一オリジンへのfetchにrespondWithしないため、その配下の
      // fake.html（Webview内側iframe）ナビゲーションはCOEPヘッダなしで
      // ネットワークへ行き、COEP下の親からERR_BLOCKED_BY_RESPONSEになる。
      // htmlナビゲーションだけ横取りしてCOEP require-corp + CORPを付ける
      // （COOPはsandbox化iframeでブロックされるため付けない）。
      //
      // あわせて vsix-files/ 配信もこのSWで受ける。Webview内側iframeは
      // スコープ/assets/のこのSWに制御されるため、そのサブリソース要求は
      // 本体SW（coi-serviceworker.js、スコープ/）には届かない。手動VSIX
      // インストールした拡張のwebviewが asWebviewUri で指す
      // vsix-files/<id>/<path> は、ここで横取りしないとネットワークへ
      // 直行し、pages.devではSPAフォールバックHTML（MIME不一致）、
      // github.ioでは404になって一覧等が表示されない（Zip Tools実測）。
      // ファイル実体は本体SW経由と同じIndexedDB
      // （code-static-extensions/vsix、src/core/vsix.ts）から直接読む。
      // 対象は自スコープ直下の vsix-files/ のみで、保存済みファイルへの
      // 完全一致だけを返す（本体SW側の配信範囲を広げない）。
      // あわせてギャラリー拡張のwebview資源
      // （open-vsx.org/vscode/unpkg/配下のみ）も中継する。実サーバは
      // .jsでもtext/plain・CORP無しでCOEPに弾かれるため、正しい
      // MIME・CORPを付けて返す（詳細は vsix-webview-sw-patch.js）。
      const vsixFilesPatch = buildVsixFilesWebviewPatch(MIME_TABLE)
      const assetsDir = path.join(distDir, 'assets')
      for (const name of fs.readdirSync(assetsDir)) {
        if (!/^service-worker-.*\.js$/.test(name)) continue
        const file = path.join(assetsDir, name)
        const patch = [
          '// code-static: Webview内側iframe（fake.html）へCOEP/CORPを後付けする',
          "self.addEventListener('fetch', (event) => {",
          '  const request = event.request',
          "  if (request.mode !== 'navigate') return",
          '  const url = new URL(request.url)',
          "  if (url.origin !== self.location.origin || !url.pathname.endsWith('.html')) return",
          '  event.respondWith((async () => {',
          // navigateリクエストをそのままfetchするとredirect:manualで
          // Cloudflare PagesのクリーンURL 308が返り、合成レスポンスが
          // ERR_FAILEDになってWebviewが空白になる（pages.dev実測）。
          // .htmlを除いたクリーンURLを直接取得して308を踏まない
          "    const response = await fetch(request.url.replace(/\\.html(\\?|$)/, '$1'))",
          '    const headers = new Headers(response.headers)',
          "    headers.set('Cross-Origin-Embedder-Policy', 'require-corp')",
          "    headers.set('Cross-Origin-Resource-Policy', 'cross-origin')",
          "    headers.delete('Cross-Origin-Opener-Policy')",
          '    return new Response(response.body, {',
          '      status: response.status, statusText: response.statusText, headers',
          '    })',
          '  })())',
          '})',
          ''
        ].join('\n')
        fs.writeFileSync(
          file,
          vsixFilesPatch + patch + fs.readFileSync(file, 'utf8')
        )
        webviewSwPatched++
        console.log(`webview service worker patched: ${name}`)
      }
      // VSCode Webviewのpre/index.html（assets/index-*.html）は、Safariかつ
      // スクリプト無効Webview（拡張詳細のREADME等）で内側iframeの
      // 読み込み完了を10ms間隔でポーリングし、判定が
      // pathname.endsWith('/fake.html') 固定になっている。しかしViteの
      // アセット処理でfake.htmlはfake-<hash>.htmlに改名されるため判定が
      // 永遠に一致せず、ポーリングが止まらない。Safariではそのたびに
      // contentDocumentアクセスがSandbox access violationとして記録され
      // エラーが量産されるうえ、Webview内容も書き込まれない。
      // ハッシュ付きファイル名も一致する判定に差し替え、あわせて
      // アクセス失敗時の例外と無限ポーリングを止める。
      // インラインスクリプトを変更するためCSPのsha256も再計算する。
      for (const name of fs.readdirSync(assetsDir)) {
        if (!/^index-.*\.html$/.test(name)) continue
        const file = path.join(assetsDir, name)
        const html = fs.readFileSync(file, 'utf8')
        if (!html.includes("endsWith('/fake.html')")) continue
        const t = '\t'
        const oldBlock = [
          `${t.repeat(5)}const interval = setInterval(() => {`,
          `${t.repeat(6)}// If the frame is no longer mounted, loading has stopped`,
          `${t.repeat(6)}if (!newFrame.parentElement) {`,
          `${t.repeat(7)}clearInterval(interval);`,
          `${t.repeat(7)}return;`,
          `${t.repeat(6)}}`,
          '',
          `${t.repeat(6)}const contentDocument = assertIsDefined(newFrame.contentDocument);`,
          `${t.repeat(6)}if (contentDocument.location.pathname.endsWith('/fake.html') && contentDocument.readyState !== 'loading') {`,
          `${t.repeat(7)}clearInterval(interval);`,
          `${t.repeat(7)}onFrameLoaded(contentDocument);`,
          `${t.repeat(6)}}`,
          `${t.repeat(5)}}, 10);`
        ].join('\n')
        const newBlock = [
          `${t.repeat(5)}let attempts = 0;`,
          `${t.repeat(5)}const interval = setInterval(() => {`,
          `${t.repeat(6)}// If the frame is no longer mounted, loading has stopped`,
          `${t.repeat(6)}if (!newFrame.parentElement || ++attempts > 600) {`,
          `${t.repeat(7)}clearInterval(interval);`,
          `${t.repeat(7)}return;`,
          `${t.repeat(6)}}`,
          `${t.repeat(6)}let contentDocument = null;`,
          `${t.repeat(6)}try {`,
          `${t.repeat(7)}contentDocument = newFrame.contentDocument;`,
          `${t.repeat(6)}} catch {`,
          `${t.repeat(7)}return;`,
          `${t.repeat(6)}}`,
          `${t.repeat(6)}// code-static: fake.htmlはビルドでfake-<hash>.htmlに改名される`,
          `${t.repeat(6)}if (contentDocument && /\\/fake(?:-[^/]+)?\\.html$/.test(contentDocument.location.pathname) && contentDocument.readyState !== 'loading') {`,
          `${t.repeat(7)}clearInterval(interval);`,
          `${t.repeat(7)}onFrameLoaded(contentDocument);`,
          `${t.repeat(6)}}`,
          `${t.repeat(5)}}, 10);`
        ].join('\n')
        if (!html.includes(oldBlock)) {
          throw new Error(`webview index.html patch target not found: ${name}`)
        }
        let patched = html.replace(oldBlock, newBlock)
        const script = patched.match(
          /<script async type="module">([\s\S]*?)<\/script>/
        )
        if (!script) throw new Error(`webview index.html script not found: ${name}`)
        const cspHash =
          'sha256-' +
          createHash('sha256').update(script[1]).digest('base64')
        patched = patched.replace(/sha256-[A-Za-z0-9+/=]+/, cspHash)
        fs.writeFileSync(file, patched)
        webviewIndexPatched++
        console.log(`webview index.html patched: ${name}`)
      }
      // パッチ対象が見つからない＝上流（@codingame）の成果物構成が変わった
      // 可能性が高い。黙って未パッチのまま出荷するとWebviewが壊れるため
      // ビルドを失敗させて気付けるようにする
      if (webviewSwPatched === 0) {
        throw new Error(
          'webview service worker patch target not found (assets/service-worker-*.js)'
        )
      }
      if (webviewIndexPatched === 0) {
        throw new Error(
          'webview index.html patch target not found (assets/index-*.html)'
        )
      }
      if (stripMapsReplacements === 0) {
        throw new Error(
          'strip-language-extension-maps: 置換が1件も成立していません（上流の資源参照形式が変わった可能性）'
        )
      }
      checkPreviewHostMime()
      const files: string[] = []
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else files.push(path.relative(distDir, full))
        }
      }
      walk(distDir)
      const hash = createHash('sha256')
      const fileBytes = new Map<string, number>()
      const fileSha256 = new Map<string, string>()
      for (const file of files.sort()) {
        hash.update(file)
        // 全ファイルの内容を混ぜる。名前+サイズだけだと、ハッシュ無し
        // ファイル（manifest・アイコン・clangd.worker.js・SW自体）の
        // 同サイズ変更で世代が変わらず、アプリキャッシュ名も切り替わらず
        // 古い内容を掴み続ける。dist約52MBのハッシュは1秒未満。
        // SWはプレースホルダ未差し替えの時点で読むため自己参照にならない
        const content = fs.readFileSync(path.join(distDir, file))
        fileBytes.set(file, content.length)
        // offline-manifest.json の per-file SHA-256（cache.zip 設計§5）。
        // この時点で成果物パッチは適用済みのため、最終dist内容と一致する
        fileSha256.set(
          file.split(path.sep).join('/'),
          createHash('sha256').update(content).digest('hex')
        )
        hash.update(content)
      }
      const version = hash.digest('hex').slice(0, 12)

      const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
      const referenced = [...indexHtml.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(
        (m) => `./${m[1]}`
      )
      // スマホ版もオフライン起動できるようプリキャッシュへ含める
      const mobileHtml = fs.readFileSync(
        path.join(distDir, 'mobile.html'), 'utf8')
      referenced.push(
        './mobile.html',
        ...[...mobileHtml.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(
          (m) => `./${m[1]}`
        )
      )
      const mobileWorkbenchHtml = fs.readFileSync(
        path.join(distDir, 'mobile-workbench.html'), 'utf8')
      referenced.push(
        './mobile-workbench.html',
        ...[...mobileWorkbenchHtml.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(
          (m) => `./${m[1]}`
        )
      )
      const core = [
        './',
        './index.html',
        './manifest.webmanifest',
        './icon.svg',
        './favicon-32.png',
        './icons/icon-192.png',
        './icons/icon-512.png',
        './icons/maskable-512.png',
        './lsp/clangd.worker.js',
        // 復旧ページ: SWがnetwork-first＋キャッシュフォールバックで
        // 配信するため、オフラインでも開けるようプリキャッシュする
        './recovery.html',
        // avfs 同梱ファイル zip（guest/シム/シード。オフライン起動でも
        // 展開できるようプリキャッシュする。version 付きファイル名の
        // ため実在するものを列挙する）
        ...fs.readdirSync(path.join(distDir, 'avfs-files'))
          .filter((name) => name.endsWith('.zip'))
          .map((name) => `./avfs-files/${name}`),
        // VSCode Webview用HTML（host index / fake / 拡張ホストiframe等）と
        // Webview用SW。iframe URLには毎回ランダムなクエリが付き、通常の
        // ナビゲーション経路ではキャッシュへ保存されないため、明示保存
        // （OPFS）が現行版でないとオフライン初回表示で開けなかった
        // （2027-01-02 Arduinoエミュレータ実機報告）。プリキャッシュして
        // SW更新時点で現行版を必ず手元に置く
        ...fs.readdirSync(path.join(distDir, 'assets'))
          .filter(
            (name) =>
              name.endsWith('.html') || /^service-worker-.*\.js$/.test(name)
          )
          .map((name) => `./assets/${name}`)
      ]
      const precache = [...new Set([...core, ...referenced])]
      // プリキャッシュ対象がdistに無い＝不完全なプリキャッシュになる。
      // 黙って除外せずビルドを失敗させる（SW側も取得失敗でinstallを
      // 失敗させるため、ここで気付く方が早い）
      const missing = precache.filter(
        (url) => url !== './' && !fs.existsSync(path.join(distDir, url.slice(2)))
      )
      if (missing.length > 0) {
        throw new Error(`precache target missing in dist: ${missing.join(', ')}`)
      }

      // SWへ注入するマニフェストハッシュ。offline-manifestの除外対象
      // （SW自体・素通しページ等）は除く。recovery.htmlは明示保存対象
      // なので含まれ、precache省略判定にも使われる
      const manifestHashes: Record<string, string> = {}
      for (const [file, sha256] of fileSha256) {
        if (isOfflineManifestExcluded(file)) {
          continue
        }
        manifestHashes[file] = sha256
      }
      const swPath = path.join(distDir, 'coi-serviceworker.js')
      const sw = injectServiceWorkerPlaceholders(
        fs.readFileSync(swPath, 'utf8'),
        version,
        precache,
        manifestHashes
      )
      fs.writeFileSync(swPath, sw)
      console.log(
        `service worker: version=${version} precache=${precache.length} files`
      )

      // オフライン一括ダウンロード用の同一オリジン資産一覧。
      // 除外（SW自体・素通しページ・PySide6対応ソース等）は
      // offline-cache-core.js の単一定義に従う。マニフェスト自体は
      // 一覧に含めず、ビルドバージョンのハッシュ計算後に書くため
      // 自己参照にもならない（distはビルドごとに空になる）
      const offlineManifest = buildOfflineManifest(
        version,
        files.map((file) => ({
          path: file.split(path.sep).join('/'),
          bytes: fileBytes.get(file) ?? 0,
          sha256: fileSha256.get(file)
        }))
      )
      fs.writeFileSync(
        path.join(distDir, OFFLINE_MANIFEST_FILE),
        JSON.stringify(offlineManifest)
      )
      const offlineBytes = offlineManifest.files.reduce(
        (sum, file) => sum + file.bytes,
        0
      )
      console.log(
        `offline manifest: ${offlineManifest.files.length} files, ${offlineBytes} bytes`
      )
    }
  }
}

const coopCoepHeaders = {
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'cross-origin'
}

export default defineConfig({
  // GitHub Pagesのプロジェクトサイト（/<repo>/ 配下）でも動くよう相対パスにする
  base: './',
  build: {
    target: 'esnext',
    chunkSizeWarningLimit: 10000,
    rollupOptions: {
      // IDE本体・スマホ版（mobile.html）・workbenchスマホ版の3エントリ
      input: {
        main: path.resolve('index.html'),
        mobile: path.resolve('mobile.html'),
        mobileWorkbench: path.resolve('mobile-workbench.html')
      }
    }
  },
  worker: {
    format: 'es'
  },
  plugins: [
    serviceWorkerPlugin(),
    {
      // 言語機能拡張（html/css/typescript-language-features等）の資源から
      // sourcemapと他言語のdiagnosticMessagesを除外する（合計約45MB。
      // 実行には不要で、登録URLを空JSONに差し替えてdistへ出さない）
      name: 'strip-language-extension-maps',
      enforce: 'pre',
      transform(code, id) {
        if (!id.includes('@codingame/monaco-vscode-') || !id.includes('-default-extension/')) {
          return null
        }
        let count = 0
        const stripped = code.replace(
          /new URL\('\.\/resources\/[^']*(?:\.map|diagnosticMessages\d+\.generated\.json)', import\.meta\.url\)\.toString\(\)/g,
          () => {
            count++
            return "'data:application/json,{}'"
          }
        )
        stripMapsReplacements += count
        return stripped === code ? null : { code: stripped, map: null }
      }
    },
    {
      // VSCodeのCSSは文字列として読み込む必要がある（monaco-vscode-api demoと同じ処理）
      name: 'load-vscode-css-as-string',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        const resolved = await this.resolve(source, importer, options)
        if (resolved == null) return null
        if (
          resolved.id.match(
            /node_modules\/(@codingame\/monaco-vscode|vscode|monaco-editor).*\.css$/
          )
        ) {
          return { ...resolved, id: resolved.id + '?inline' }
        }
        return undefined
      }
    }
  ],
  // VSCode本体のコードがsyntax minifyで壊れるのを避ける（demoと同じ設定。
  // Vite 8の型定義に無いためキャストする）
  esbuild: {
    minifySyntax: false
  } as never,
  optimizeDeps: {
    include: [
      ...codingameDeps,
      '@codingame/monaco-vscode-api/extensions',
      '@codingame/monaco-vscode-api',
      '@codingame/monaco-vscode-api/monaco',
      'vscode/localExtensionHost',
      '@vscode/vscode-languagedetection',
      'marked'
    ]
  },
  resolve: {
    dedupe: ['vscode', 'monaco-editor', ...codingameDeps]
  },
  server: {
    headers: coopCoepHeaders
  },
  preview: {
    headers: coopCoepHeaders
  }
})
