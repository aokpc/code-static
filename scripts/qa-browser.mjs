// ヘッドレスChrome QA用共通ヘルパー（開発専用。製品バンドルには含めない）
//
// VM内Chromeから実CDNへ到達するための標準手順:
// - 中継プロキシ 127.0.0.1:18080 経由で外部へ出る
// - egressプロキシがTLSを中間者再署名（Hatch Sandbox Egress CA）しており、
//   ヘッドレスChromeはそのCAを信頼しないため、cdn.jsdelivr.net 等が
//   ERR_CERT_AUTHORITY_INVALID になる。QAでは証明書エラーを無視する
//   （IDE側のSHA-256照合は有効なまま。製品コードの挙動は変えない）
//
// 使い方:
//   import { launchQaBrowser } from './qa-browser.mjs'
//   const { browser, page } = await launchQaBrowser()
//   await page.goto('http://127.0.0.1:8931/')
//   await browser.close()
//
// 環境変数:
//   QA_PLAYWRIGHT_PATH  playwrightモジュールのパス（既定: 自動探索）
//   QA_CHROME_PATH      Chrome/Chromium実行ファイル（既定: 自動探索）
//   QA_PROXY            中継プロキシURL（既定 http://127.0.0.1:18080、
//                       空文字でプロキシなし）

import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

export const QA_PROXY = process.env.QA_PROXY ?? 'http://127.0.0.1:18080'

// /tmp（tmpfs 512MB）はQAプロファイルで枯渇しやすい。空きが少なければ
// ワークスペース配下へ逃がす。PlaywrightはTMPDIR配下にプロファイルを作る。
export function ensureTmpDir() {
  try {
    const st = fs.statfsSync(os.tmpdir())
    if (st.bavail * st.bsize >= 200 * 1024 * 1024) return os.tmpdir()
  } catch {
    // statfs不可ならそのまま使う
    return os.tmpdir()
  }
  const dir = path.join(os.homedir(), 'workspace', '.tmp-qa')
  fs.mkdirSync(dir, { recursive: true })
  process.env.TMPDIR = dir
  return dir
}

function proxyReachable(proxyUrl) {
  const u = new URL(proxyUrl)
  return new Promise((resolve) => {
    const sock = net.connect(Number(u.port || 80), u.hostname)
    const done = (ok) => {
      sock.destroy()
      resolve(ok)
    }
    sock.setTimeout(2000, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

// 中継プロキシは必要時のみ確認・起動する（定期監視はしない）。
// 落ちていればsystemdユニット local-proxy の起動を一度だけ試み、
// それでも駄目なら手順を示して失敗する。
export async function ensureProxy(proxyUrl = QA_PROXY) {
  if (!proxyUrl) return
  if (await proxyReachable(proxyUrl)) return
  try {
    execFileSync('systemctl', ['start', 'local-proxy'], { stdio: 'ignore' })
  } catch {
    // ユニットが無い環境（VM入れ替え直後等）は下の案内へ
  }
  for (let i = 0; i < 10; i++) {
    if (await proxyReachable(proxyUrl)) return
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error(
    `中継プロキシ ${proxyUrl} に接続できません。` +
      'local-proxyユニットの再配置・env更新（https_proxyはVMごとに変わる）を行ってから再実行してください。',
  )
}

async function loadPlaywright() {
  const candidates = [
    process.env.QA_PLAYWRIGHT_PATH,
    // リポジトリ内依存には入れないため、既存QA資産のplaywrightを借りる
    path.join(os.homedir(), 'workspace/browser-test/node_modules/playwright/index.mjs'),
    'playwright',
  ].filter(Boolean)
  for (const c of candidates) {
    try {
      const spec = c.startsWith('/') ? pathToFileURL(c).href : c
      return await import(spec)
    } catch {
      // 次の候補へ
    }
  }
  throw new Error(
    'playwrightが見つかりません。QA_PLAYWRIGHT_PATH でモジュールパスを指定してください。',
  )
}

// Playwright同梱ブラウザの版ずれ（要求版とキャッシュ版の不一致）を避けるため、
// ~/.cache/ms-playwright の headless shell を直接探す。
export function resolveChromePath() {
  if (process.env.QA_CHROME_PATH) return process.env.QA_CHROME_PATH
  const cache = path.join(os.homedir(), '.cache/ms-playwright')
  let dirs = []
  try {
    dirs = fs
      .readdirSync(cache)
      .filter((d) => d.startsWith('chromium_headless_shell-') || d.startsWith('chromium-'))
      .sort()
      .reverse()
  } catch {
    return undefined
  }
  for (const d of dirs) {
    for (const rel of [
      'chrome-headless-shell-linux64/chrome-headless-shell',
      'chrome-linux/chrome',
    ]) {
      const p = path.join(cache, d, rel)
      if (fs.existsSync(p)) return p
    }
  }
  return undefined
}

// 標準設定でブラウザ・コンテキスト・ページを開く。
// ignoreHTTPSErrors は上記の中間者再署名対策で、QA限定。
export async function launchQaBrowser(options = {}) {
  const proxyUrl = options.proxy ?? QA_PROXY
  ensureTmpDir()
  await ensureProxy(proxyUrl)
  const { chromium } = await loadPlaywright()
  const browser = await chromium.launch({
    executablePath: resolveChromePath(),
    proxy: proxyUrl
      ? { server: proxyUrl, bypass: '127.0.0.1,localhost' }
      : undefined,
    args: options.args,
  })
  const context = await browser.newContext({
    ignoreHTTPSErrors: options.ignoreHTTPSErrors ?? true,
    viewport: options.viewport,
  })
  const page = await context.newPage()
  return { browser, context, page }
}
