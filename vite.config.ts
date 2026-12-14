import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { defineConfig, type Plugin } from 'vite'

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
 */
function serviceWorkerPlugin(): Plugin {
  return {
    name: 'browser-ide-service-worker',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve('dist')
      // VSCode Webview用SW（assets/service-worker-*.js、スコープ/assets/）は
      // 同一オリジンへのfetchにrespondWithしないため、その配下の
      // fake.html（Webview内側iframe）ナビゲーションはCOEPヘッダなしで
      // ネットワークへ行き、COEP下の親からERR_BLOCKED_BY_RESPONSEになる。
      // htmlナビゲーションだけ横取りしてCOEP require-corp + CORPを付ける
      // （COOPはsandbox化iframeでブロックされるため付けない）。
      const assetsDir = path.join(distDir, 'assets')
      for (const name of fs.readdirSync(assetsDir)) {
        if (!/^service-worker-.*\.js$/.test(name)) continue
        const file = path.join(assetsDir, name)
        const patch = [
          '// browser-ide: Webview内側iframe（fake.html）へCOEP/CORPを後付けする',
          "self.addEventListener('fetch', (event) => {",
          '  const request = event.request',
          "  if (request.mode !== 'navigate') return",
          '  const url = new URL(request.url)',
          "  if (url.origin !== self.location.origin || !url.pathname.endsWith('.html')) return",
          '  event.respondWith((async () => {',
          '    const response = await fetch(request)',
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
        fs.writeFileSync(file, patch + fs.readFileSync(file, 'utf8'))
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
          `${t.repeat(6)}// browser-ide: fake.htmlはビルドでfake-<hash>.htmlに改名される`,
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
        console.log(`webview index.html patched: ${name}`)
      }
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
      for (const file of files.sort()) {
        hash.update(file)
        hash.update(String(fs.statSync(path.join(distDir, file)).size))
        // SW自体の変更でも世代が変わるよう内容も混ぜる（この時点では
        // プレースホルダ未差し替えのため自己参照にはならない）。
        // 世代が変わらないとデバッグ情報で新SWか判別できず、
        // アプリキャッシュ名も切り替わらない
        if (file === 'coi-serviceworker.js') {
          hash.update(fs.readFileSync(path.join(distDir, file)))
        }
      }
      const version = hash.digest('hex').slice(0, 12)

      const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
      const referenced = [...indexHtml.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(
        (m) => `./${m[1]}`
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
        './lsp/clangd.worker.js'
      ]
      const precache = [...new Set([...core, ...referenced])].filter(
        (url) => url === './' || fs.existsSync(path.join(distDir, url.slice(2)))
      )

      const swPath = path.join(distDir, 'coi-serviceworker.js')
      const sw = fs
        .readFileSync(swPath, 'utf8')
        .replaceAll('__BROWSER_IDE_BUILD_VERSION__', version)
        .replaceAll('__BROWSER_IDE_PRECACHE__', JSON.stringify(precache))
      fs.writeFileSync(swPath, sw)
      console.log(
        `service worker: version=${version} precache=${precache.length} files`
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
    chunkSizeWarningLimit: 10000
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
        const stripped = code.replace(
          /new URL\('\.\/resources\/[^']*(?:\.map|diagnosticMessages\d+\.generated\.json)', import\.meta\.url\)\.toString\(\)/g,
          "'data:application/json,{}'"
        )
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
