// OPFS明示保存キャッシュのヘッドレスChrome実測QA（開発専用）。
//
// 前提: npm run build 済みの dist/ をローカル配信して検証する。
//   1. 復旧ページ（SW未登録）からOPFSへ全assets＋コア＋小ファイル
//      300件を明示保存相当で書き込む（cache.zip適用相当）
//   2. IDE初回起動でprecache省略（OPFSハッシュ一致分）を確認
//   3. SW経由の小ファイル連続取得性能（OPFS vs Cache Storage）
//   4. SWR再検証fetch抑制（マニフェスト一致時）
//   5. activate整理（陳腐エントリ削除＋Cache Storage重複削除）
//   6. Cache Storage全消去→オフライン再読み込みでworkbench起動、
//      復旧ページ・ツールチェーン小ファイルもOPFSから出るか
//
// 使い方: node scripts/qa-opfs-cache.mjs

import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import { launchQaBrowser } from './qa-browser.mjs'

const distDir = path.resolve('dist')
if (!fs.existsSync(path.join(distDir, 'coi-serviceworker.js'))) {
  throw new Error('dist/ がありません。先に npm run build してください')
}

const MIME = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  webmanifest: 'application/manifest+json',
  svg: 'image/svg+xml',
  png: 'image/png',
  wasm: 'application/wasm',
  zip: 'application/zip',
  txt: 'text/plain; charset=utf-8'
}

const hits = new Map()
// activate整理の確認用に、SWスクリプトへ差分を付けて更新を発火させる
let swVariant = 0
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  hits.set(url.pathname, (hits.get(url.pathname) ?? 0) + 1)
  let file = path.join(distDir, decodeURIComponent(url.pathname))
  if (url.pathname === '/') file = path.join(distDir, 'index.html')
  if (!file.startsWith(distDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
    return
  }
  const ext = file.split('.').pop().toLowerCase()
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Cache-Control': 'no-cache'
  })
  if (url.pathname === '/coi-serviceworker.js' && swVariant > 0) {
    res.end(fs.readFileSync(file, 'utf8') + `\n// qa variant ${swVariant}\n`)
    return
  }
  fs.createReadStream(file).pipe(res)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
console.log('serving dist at', origin)

// precache対象（vite.config.ts の core＋index参照）と同等の一覧
const indexHtml = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8')
const referenced = [...indexHtml.matchAll(/(?:src|href)="\.\/([^"]+)"/g)]
  .map((m) => m[1])
  .filter((rel) => rel !== 'coi-serviceworker.js' && rel !== 'recovery.html')
const coreFiles = [
  ...new Set([
    'index.html',
    'manifest.webmanifest',
    'icon.svg',
    'favicon-32.png',
    'icons/icon-192.png',
    'icons/icon-512.png',
    'icons/maskable-512.png',
    'lsp/clangd.worker.js',
    'recovery.html',
    ...fs
      .readdirSync(path.join(distDir, 'avfs-files'))
      .filter((name) => name.endsWith('.zip'))
      .map((name) => `avfs-files/${name}`),
    ...referenced
  ])
]
const mainAsset = referenced.find((rel) => /assets\/main-.*\.js/.test(rel))
// オフライン起動成立の確認用に全assetsも明示保存対象にする
const seedFiles = [
  ...new Set([
    ...coreFiles,
    ...fs
      .readdirSync(path.join(distDir, 'assets'))
      .map((name) => `assets/${name}`)
  ])
]

const { browser, context, page } = await launchQaBrowser({ proxy: '' })
const results = {}
try {
  // 1. 復旧ページからOPFSへ明示保存相当の書き込み。
  // SW未登録の状態で保存し、IDE初回installのprecache省略を見る
  await page.goto(origin + '/recovery.html', {
    waitUntil: 'domcontentloaded'
  })
  const seeded = await page.evaluate(async (coreFiles) => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('code-static-cache', {
      create: true
    })
    const objects = await dir.getDirectoryHandle('objects', { create: true })
    const entries = {}
    async function putObject(bytes) {
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      const sha256 = [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('')
      const shard = await objects.getDirectoryHandle(sha256.slice(0, 2), {
        create: true
      })
      const handle = await shard.getFileHandle(sha256, { create: true })
      const writable = await handle.createWritable()
      await writable.write(bytes)
      await writable.close()
      return sha256
    }
    for (const rel of coreFiles) {
      const response = await fetch('./' + rel, { cache: 'reload' })
      if (!response.ok) throw new Error('seed fetch failed: ' + rel)
      const bytes = await response.arrayBuffer()
      const sha256 = await putObject(bytes)
      entries['app/' + rel] = {
        sha256,
        bytes: bytes.byteLength,
        contentType:
          response.headers.get('content-type') ?? 'application/octet-stream',
        source: 'bulk',
        savedAt: new Date().toISOString(),
        version: 'qa'
      }
    }
    // 小ファイル300件（Arduinoヘッダ相当、約2KB）。
    // toolchain固定範囲内のURLをキーにする
    const base =
      'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/qa/'
    for (let i = 0; i < 300; i++) {
      const text = ('// header ' + i + '\n').padEnd(2048, 'x')
      const bytes = new TextEncoder().encode(text)
      const sha256 = await putObject(bytes.buffer)
      entries['toolchain/' + base + 'small-' + i + '.h'] = {
        sha256,
        bytes: bytes.byteLength,
        contentType: 'text/plain; charset=utf-8',
        source: 'bulk',
        savedAt: new Date().toISOString(),
        version: 'qa'
      }
    }
    const tmp = await dir.getFileHandle('index.json.tmp-qa', { create: true })
    const writable = await tmp.createWritable()
    await writable.write(
      JSON.stringify({ format: 1, generation: 1, entries })
    )
    await writable.close()
    const moveSupported = typeof tmp.move === 'function'
    if (moveSupported) await tmp.move('index.json')
    return { entries: Object.keys(entries).length, moveSupported }
  }, seedFiles)
  results.seeded = seeded
  console.log('seeded', seeded)

  // 2. IDE初回起動: precacheはOPFS一致分を省略し、APP_CACHEへ
  // コアファイルを入れないこと
  await page.goto(origin + '/', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () =>
      navigator.serviceWorker.controller != null &&
      window.crossOriginIsolated,
    null,
    { timeout: 60_000 }
  )
  results.swControlled = true
  // 索引再読通知のack確認
  const ack = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const channel = new MessageChannel()
        const timer = setTimeout(() => resolve(null), 10_000)
        channel.port1.onmessage = (event) => {
          clearTimeout(timer)
          resolve(event.data)
        }
        navigator.serviceWorker.controller.postMessage(
          { type: 'code-static-opfs-cache-updated' },
          [channel.port2]
        )
      })
  )
  results.indexReloadAck = ack
  const precache = await page.evaluate(async () => {
    const names = await caches.keys()
    const appCache = names.find((name) => name.startsWith('code-static-app-'))
    const keys = appCache
      ? (await (await caches.open(appCache)).keys()).map((r) => r.url)
      : []
    return { appCache, keys }
  })
  results.precache = {
    coreKeysInAppCache: precache.keys.filter((url) =>
      coreFiles.some((rel) => url.endsWith('/' + rel))
    )
  }
  console.log('precache', results.precache, 'ack', ack)

  // 3. 小ファイル連続取得性能: OPFS vs Cache Storage。
  // IDE起動処理と競合しないようworkbench表示後に測る
  await page
    .waitForFunction(
      () => document.querySelector('.monaco-workbench') != null,
      null,
      { timeout: 60_000 }
    )
    .catch(() => {})
  const perf = await page.evaluate(async () => {
    const base =
      'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/qa/'
    // 比較用にCache Storageへも同等300件を入れる（別URL）
    const cache = await caches.open('code-static-toolchain-v1')
    for (let i = 0; i < 300; i++) {
      await cache.put(
        base + 'cache-small-' + i + '.h',
        new Response(('// header ' + i + '\n').padEnd(2048, 'x'), {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        })
      )
    }
    async function measure(prefix) {
      const start = performance.now()
      let bytes = 0
      for (let i = 0; i < 300; i++) {
        const response = await fetch(base + prefix + i + '.h')
        if (!response.ok) throw new Error('fetch failed ' + prefix + i)
        bytes += (await response.arrayBuffer()).byteLength
      }
      return { ms: performance.now() - start, bytes }
    }
    // ウォームアップ後に交互3回測って中央値を取る
    await measure('small-')
    await measure('cache-small-')
    const opfsRounds = []
    const cacheRounds = []
    for (let round = 0; round < 3; round++) {
      opfsRounds.push((await measure('small-')).ms)
      cacheRounds.push((await measure('cache-small-')).ms)
    }
    const median = (values) =>
      [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
    const opfs = { ms: median(opfsRounds), rounds: opfsRounds }
    const cacheStorage = {
      ms: median(cacheRounds),
      rounds: cacheRounds
    }
    const opfsAgain = opfs
    // OPFSヒット分がCache Storageへ二重に入っていないか
    const keys = await cache.keys()
    const duplicated = keys.filter((r) => /\/small-\d+\.h$/.test(r.url)).length
    return { opfs, cacheStorage, opfsAgain, duplicated }
  })
  results.perf = perf
  console.log('perf (300 small files, sequential)', perf)

  // 3. SWR再検証fetch抑制: マニフェスト内・未seedファイルで確認
  const swrPath = '/icons/apple-touch-icon.png'
  const swrSeeded = coreFiles.includes('icons/apple-touch-icon.png')
  const swrTarget = swrSeeded ? '/demos/code-static-demos-1.1.0.zip' : swrPath
  await page.evaluate(async (target) => {
    await (await fetch(target)).arrayBuffer()
  }, swrTarget)
  const hitsAfterFirst = hits.get(swrTarget) ?? 0
  await page.evaluate(async (target) => {
    await (await fetch(target)).arrayBuffer()
    await (await fetch(target)).arrayBuffer()
  }, swrTarget)
  const hitsAfterRepeat = hits.get(swrTarget) ?? 0
  await page.evaluate(async (target) => {
    await (await fetch(target, { cache: 'reload' })).arrayBuffer()
  }, swrTarget)
  const hitsAfterReload = hits.get(swrTarget) ?? 0
  results.swr = {
    target: swrTarget,
    hitsAfterFirst,
    hitsAfterRepeat,
    hitsAfterReload,
    suppressed: hitsAfterRepeat === hitsAfterFirst,
    reloadBypasses: hitsAfterReload > hitsAfterRepeat
  }
  console.log('swr', results.swr)

  // 5. activate整理: 陳腐エントリ（マニフェストに無いappパス）と
  // Cache Storage重複を仕込み、SWスクリプト差分で更新を発火させ、
  // activateで消えることを確認する
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('code-static-cache')
    const indexHandle = await dir.getFileHandle('index.json')
    const index = JSON.parse(await (await indexHandle.getFile()).text())
    const staleSha = index.entries['app/index.html'].sha256
    index.entries['app/assets/old-qa-removed.js'] = {
      sha256: staleSha,
      bytes: index.entries['app/index.html'].bytes,
      contentType: 'text/javascript',
      source: 'zip',
      savedAt: new Date().toISOString(),
      version: 'old'
    }
    index.generation = (index.generation ?? 1) + 1
    const writable = await indexHandle.createWritable()
    await writable.write(JSON.stringify(index))
    await writable.close()
    // 重複: OPFSにあるindex.htmlと小ファイルをCache Storageへも入れる
    const appNames = (await caches.keys()).filter((name) =>
      name.startsWith('code-static-app-')
    )
    const appCache = await caches.open(appNames[appNames.length - 1])
    await appCache.put('./index.html', new Response('duplicate'))
    const toolchain = await caches.open('code-static-toolchain-v1')
    await toolchain.put(
      'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/qa/small-1.h',
      new Response('duplicate')
    )
  })
  swVariant = 1
  const activate = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('activate timeout')),
        60_000
      )
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing
        worker?.addEventListener('statechange', () => {
          if (worker.state === 'activated') {
            clearTimeout(timer)
            resolve()
          }
        })
      })
      registration.update().catch(reject)
    })
    // activate内の整理完了を少し待ってから確認する
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('code-static-cache')
    const index = JSON.parse(
      await (await (await dir.getFileHandle('index.json')).getFile()).text()
    )
    const appNames = (await caches.keys()).filter((name) =>
      name.startsWith('code-static-app-')
    )
    const appCache = await caches.open(appNames[appNames.length - 1])
    const toolchain = await caches.open('code-static-toolchain-v1')
    return {
      staleEntryRemoved: !('app/assets/old-qa-removed.js' in index.entries),
      appDuplicateRemoved:
        (await appCache.match('./index.html')) == null,
      toolchainDuplicateRemoved:
        (await toolchain.match(
          'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/qa/small-1.h'
        )) == null
    }
  })
  results.activateCleanup = activate
  console.log('activateCleanup', activate)

  // 6. Cache Storage全消去→オフライン起動
  await page.evaluate(async () => {
    for (const name of await caches.keys()) await caches.delete(name)
  })
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
  const workbench = await page
    .waitForFunction(
      () => document.querySelector('.monaco-workbench') != null,
      null,
      { timeout: 30_000 }
    )
    .then(() => true)
    .catch(() => false)
  const offline = await page.evaluate(async (mainAsset) => {
    const out = {
      title: document.title,
      crossOriginIsolated: window.crossOriginIsolated,
      hasLoading: document.body.innerHTML.includes('coi-serviceworker')
    }
    const asset = await fetch('./' + mainAsset)
    out.mainAssetStatus = asset.status
    out.mainAssetBytes = (await asset.arrayBuffer()).byteLength
    const small = await fetch(
      'https://cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/qa/small-42.h'
    )
    out.toolchainStatus = small.status
    out.toolchainBytes = (await small.arrayBuffer()).byteLength
    return out
  }, mainAsset)
  results.offline = { ...offline, workbench }
  console.log('offline reload', offline)

  await page.goto(origin + '/recovery.html', {
    waitUntil: 'domcontentloaded',
    timeout: 60_000
  })
  const recovery = await page.evaluate(() => ({
    title: document.title,
    text: document.body.innerText.slice(0, 120)
  }))
  results.offlineRecovery = recovery
  console.log('offline recovery', recovery)
  await context.setOffline(false)
} finally {
  await browser.close().catch(() => {})
  server.close()
}
console.log('RESULT', JSON.stringify(results, null, 2))
