import * as fs from 'node:fs'
import { defineConfig } from 'vite'

const pkg = JSON.parse(
  fs.readFileSync(new URL('./package.json', import.meta.url).pathname).toString()
)
const codingameDeps = Object.keys(pkg.dependencies).filter((name) =>
  name.startsWith('@codingame/')
)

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
