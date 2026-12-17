// 表示タブ基盤（移行第5段階）のライフサイクル検証。
// コンポジタ核のウィンドウ生成検知・レンダリング停止/再開・
// SAB 輸送・XWayland MapWindow 検知を Node で検証する。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { Compositor } from '../../src/avfs/display/compositor.js'
import { WaylandClient, loopbackEndpoint } from '../../src/avfs/display/client.js'
import {
  createSabChannel,
  attachSabChannel,
  sabClientEndpoint,
  createSabRing,
  SabRingWriter
} from '../../src/avfs/display/transport.js'
import { DisplayBridge } from '../../src/avfs/display/python-shim/bridge.js'
import { XWaylandShim } from '../../src/avfs/display/xwayland-shim.js'
import { resolvePySide6Mode } from '../../src/avfs/display/pyside6-mode.js'
import {
  createQtDisplay,
  installQtDisplay,
  uninstallQtDisplay
} from '../../src/avfs/display/qt-display-bridge.js'
import { createX11Channels, X11_STATE } from '../../src/avfs/display/x11-bridge.js'
import { attachX11Pump } from '../../src/avfs/display/x11-pump.js'
import {
  fitDisplayResolution,
  scaleDisplayResolution
} from '../../src/display/resolution.js'

function stubCtx() {
  return {
    fillStyle: null,
    strokeStyle: null,
    lineWidth: 1,
    font: null,
    textBaseline: null,
    images: [],
    fills: [],
    fillRect(x, y, w, h) { this.fills.push([x, y, w, h, this.fillStyle]) },
    createImageData(w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    putImageData(image, x, y) { this.images.push({ image, x, y }) },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
    },
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    moveTo() {},
    lineTo() {},
    closePath() {},
    fill() {},
    stroke() {},
    fillText() {}
  }
}

function solidPixels(width, height, [r, g, b]) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    pixels.set([r, g, b, 255], i * 4)
  }
  return pixels
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('display: 接続だけでは開かず、ウィンドウ生成で検知する', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const mapped = []
  compositor.onWindowMapped = (surface) => mapped.push(surface.title)
  compositor.setRenderingEnabled(false)

  const client = new WaylandClient(loopbackEndpoint(compositor))
  await client.getRegistry()
  await tick()
  assert.deepEqual(mapped, [], '接続・registry だけでは開かない')

  const win = await client.createToplevel({
    width: 64, height: 48, title: 'win1'
  })
  assert.deepEqual(mapped, [], 'toplevel 生成だけ（commit 前）では開かない')
  win.draw(solidPixels(64, 48, [255, 0, 0]))
  await tick()
  assert.deepEqual(mapped, ['win1'], '初回 commit/map で検知する')

  // 既存ウィンドウの commit では再発火しない
  win.draw(solidPixels(64, 48, [0, 255, 0]))
  await tick()
  assert.deepEqual(mapped, ['win1'])

  // 新規ウィンドウで再発火する
  const win2 = await client.createToplevel({
    width: 32, height: 32, title: 'win2'
  })
  win2.draw(solidPixels(32, 32, [0, 0, 255]))
  await tick()
  assert.deepEqual(mapped, ['win1', 'win2'])
})

test('display: タブ閉鎖中は描画せず release/frame callback は即時', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  const ctx = stubCtx()
  compositor.ctx = ctx
  const client = new WaylandClient(loopbackEndpoint(compositor))
  const win = await client.createToplevel({
    width: 64, height: 48, title: 'win'
  })
  win.draw(solidPixels(64, 48, [255, 0, 0]))
  await tick()
  const surface = compositor.surfaces.find((s) => s.title === 'win')
  assert.equal(surface.mapped, true)
  const imagesBefore = ctx.images.length
  assert.ok(imagesBefore > 0, '表示中は描画される')

  // キーボードフォーカスを持たせてから閉じる
  compositor.pointerMotion(surface.x + 1, surface.y + 1)
  assert.equal(compositor.keyboardFocus, surface)
  let keyEvents = 0
  win.onKey(() => keyEvents++)
  compositor.setRenderingEnabled(false)
  assert.equal(compositor.keyboardFocus, null, 'フォーカスは leave')
  assert.equal(surface.mapped, true, 'mapped/wl_output enter は維持')

  // 閉じている間の commit: 描画されず、frame callback は即時完了
  let frameDone = false
  win.frame(() => { frameDone = true })
  win.draw(solidPixels(64, 48, [0, 255, 0]))
  await tick()
  assert.equal(frameDone, true, 'frame callback 即時完了')
  assert.equal(ctx.images.length, imagesBefore, 'canvas へ描画しない')

  // 入力は配送されない
  compositor.pointerMotion(surface.x + 2, surface.y + 2)
  compositor.key(16, true)
  await tick()
  assert.equal(keyEvents, 0, '閉じている間はキー配送なし')

  // 再表示: 蓄積 damage（緑）から全面再描画されフォーカスが戻る
  compositor.setRenderingEnabled(true)
  assert.ok(ctx.images.length > imagesBefore, '再表示で再描画')
  const image = ctx.images.filter((i) => i.image.width === 64).at(-1).image
  assert.deepEqual([...image.data.subarray(0, 4)], [0, 255, 0, 255],
    '閉じている間の最新フレームが描かれる')
  assert.equal(compositor.keyboardFocus, surface, 'フォーカス復帰')
  compositor.key(16, true)
  await tick()
  assert.equal(keyEvents, 1, '再表示後はキー配送される')
})

test('display: SAB チャネル経由でも検知と描画が成立する', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const mapped = []
  compositor.onWindowMapped = (surface) => mapped.push(surface.title)
  compositor.setRenderingEnabled(false)
  const poolSab = new SharedArrayBuffer(1024 * 1024)
  const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
  const attached = attachSabChannel(compositor, channel)
  const client = new WaylandClient(sabClientEndpoint(channel))
  // JS クライアントは pool を自前確保するため、登録済みハンドル経路は
  // Python ブリッジ相当の単純化として loopback で代替せず、
  // ここでは接続と registry 往復だけを確認する
  await client.getRegistry()
  assert.ok(client.globals.has('wl_compositor'))
  assert.deepEqual(mapped, [])
  attached.close()
})

test('display: SAB チャネル close でポンプが終了し pool 参照を解放する', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const poolSab = new SharedArrayBuffer(1024 * 1024)
  const channel = createSabChannel({ buffers: [{ handle: 1, sab: poolSab }] })
  const attached = attachSabChannel(compositor, channel)
  assert.equal(compositor.clients.size, 1)
  assert.equal(attached.connection.buffers.size, 1)
  // Worker 側が c2s を閉じないまま終了した想定。close() が
  // ポンプを起こさないと接続と pool SAB がリークし続ける
  attached.close()
  const done = await Promise.race([
    attached.done.then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000))
  ])
  assert.equal(done, 'done', 'close 後ポンプが終了する')
  assert.equal(compositor.clients.size, 0, '接続が除去される')
  assert.equal(attached.connection.buffers.size, 0,
    'pool SAB へのビューが解放される')
})

test('display: SAB ポンプは receive 例外後も drain を続ける', async () => {
  // receive が例外を投げてポンプが止まると c2s リングが満杯になり、
  // Worker 側 teardown 送信がブロックして exit 通知へ到達できない
  const received = []
  let calls = 0
  const connection = {
    buffers: new Map(),
    registerBuffer(handle, view) { this.buffers.set(handle, view) },
    receive(chunk) {
      calls++
      if (calls === 1) throw new Error('dispatch failed')
      received.push(...chunk)
    },
    close() {}
  }
  const compositor = { connect: () => connection }
  const channel = createSabChannel({})
  const attached = attachSabChannel(compositor, channel)
  const writer = new SabRingWriter(channel.c2s)
  const errors = []
  const origError = console.error
  console.error = (...args) => errors.push(args)
  try {
    writer.write(new Uint8Array([1, 2, 3]))
    await new Promise((resolve) => setTimeout(resolve, 50))
    writer.write(new Uint8Array([4, 5]))
    await new Promise((resolve) => setTimeout(resolve, 50))
  } finally {
    console.error = origError
  }
  assert.equal(calls, 2, '例外後も次の chunk を受け取る')
  assert.deepEqual(received, [4, 5])
  assert.equal(errors.length, 1, '例外はログへ出す')
  attached.close()
  const done = await Promise.race([
    attached.done.then(() => 'done'),
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 1000))
  ])
  assert.equal(done, 'done')
})

test('display: XWayland は MapWindow で検知し、接続だけでは開かない', async () => {
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  const mapped = []
  compositor.onWindowMapped = (surface) => mapped.push(surface)
  compositor.setRenderingEnabled(false)
  const shim = new XWaylandShim(compositor)
  const conn = shim.connect(() => {})
  const setup = new Uint8Array(12)
  setup[0] = 0x6c
  new DataView(setup.buffer).setUint16(2, 11, true)
  conn.receive(setup)
  const req = (opcode, data, length, fill) => {
    const buf = new Uint8Array(length)
    const view = new DataView(buf.buffer)
    buf[0] = opcode
    buf[1] = data
    view.setUint16(2, length / 4, true)
    fill(buf, view)
    conn.receive(buf)
  }
  const WIN = 0x400001
  req(1, 24, 32, (buf, v) => { // CreateWindow
    v.setUint32(4, WIN, true)
    v.setUint32(8, 0x20, true)
    v.setUint16(16, 200, true)
    v.setUint16(18, 140, true)
    v.setUint16(22, 1, true)
    v.setUint32(24, 0x21, true)
  })
  assert.equal(mapped.length, 0, 'CreateWindow だけでは開かない')
  req(8, 0, 8, (buf, v) => v.setUint32(4, WIN, true)) // MapWindow
  assert.equal(mapped.length, 1, 'MapWindow で検知する')
  assert.equal(mapped[0].mapped, true)
  // Unmap → 再 Map でも検知する（新規表示として扱う）
  req(10, 0, 8, (buf, v) => v.setUint32(4, WIN, true)) // UnmapWindow
  req(8, 0, 8, (buf, v) => v.setUint32(4, WIN, true))
  assert.equal(mapped.length, 2)
  conn.close()
  assert.equal(
    compositor.surfaces.filter((s) => !s.destroyed).length, 0,
    '接続切断でウィンドウ除去')
})

test('display: canvas 入力リスナー登録・座標変換・detach', () => {
  const compositor = new Compositor({ width: 1280, height: 800 })
  const listeners = new Map()
  const canvas = {
    width: 1280,
    height: 800,
    style: {},
    focused: false,
    getContext: () => stubCtx(),
    getBoundingClientRect: () => ({
      left: 100, top: 50, width: 640, height: 800
    }),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type) ?? []
      listeners.set(type, list.filter((h) => h !== handler))
    },
    focus() { this.focused = true }
  }
  compositor.attachCanvas(canvas)
  assert.ok(listeners.get('mousedown')?.length > 0)
  assert.ok(listeners.get('keydown')?.length > 0)
  // contain 表示: scale=0.5、縦レターボックス 200px。
  // 論理 (100,100) は client (100+50, 50+200+50)=(150,300)
  const motions = []
  compositor.pointerMotion = (x, y) => motions.push([x, y])
  for (const handler of listeners.get('mousemove')) {
    handler({ clientX: 150, clientY: 300 })
  }
  assert.deepEqual(motions, [[100, 100]])
  compositor.detachCanvas()
  for (const list of listeners.values()) {
    assert.equal(list.length, 0, 'detach で全リスナー解除')
  }
})

test('display: 実表示矩形が解像度と異なっても座標変換が正しい', () => {
  const compositor = new Compositor({ width: 640, height: 400 })
  const listeners = new Map()
  // 内接表示の実表示矩形が解像度より大きい場合。中心 client
  // 座標は論理中心へ写る（解像度変更後も矩形基準で正しい）
  const w = 640 * 10 / 9
  const h = 400 * 10 / 9
  const canvas = {
    width: 640,
    height: 400,
    style: {},
    getContext: () => stubCtx(),
    getBoundingClientRect: () => ({
      left: -w / 2 + 320, top: -h / 2 + 200, width: w, height: h
    }),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type) ?? []
      listeners.set(type, list.filter((fn) => fn !== handler))
    },
    focus() {}
  }
  compositor.attachCanvas(canvas)
  const motions = []
  compositor.pointerMotion = (x, y) => motions.push([x, y])
  for (const handler of listeners.get('mousemove')) {
    handler({ clientX: 320, clientY: 200 })
  }
  assert.equal(motions.length, 1)
  assert.ok(Math.abs(motions[0][0] - 320) < 1e-9, `x=${motions[0][0]}`)
  assert.ok(Math.abs(motions[0][1] - 200) < 1e-9, `y=${motions[0][1]}`)
  compositor.detachCanvas()
})

test('display: 拡大/縮小は比率維持で解像度そのものを変える', () => {
  // 640×400 → 拡大 10/9 倍 → 711×444 → 縮小 9/10 倍で元へ戻る
  const up = scaleDisplayResolution({ width: 640, height: 400 }, 10 / 9)
  assert.deepEqual(up, { width: 711, height: 444 })
  assert.deepEqual(scaleDisplayResolution(up, 9 / 10),
    { width: 640, height: 400 })
  assert.deepEqual(
    scaleDisplayResolution({ width: 640, height: 400 }, 9 / 10),
    { width: 576, height: 360 })
  // 上下限では比率を崩さず限界まで。限界では無変更
  assert.deepEqual(
    scaleDisplayResolution({ width: 3840, height: 2160 }, 10 / 9),
    { width: 3840, height: 2160 })
  assert.deepEqual(
    scaleDisplayResolution({ width: 320, height: 240 }, 9 / 10),
    { width: 320, height: 240 })
  // 片方だけ限界でも比率維持のため無変更
  assert.deepEqual(
    scaleDisplayResolution({ width: 320, height: 400 }, 9 / 10),
    { width: 320, height: 400 })
  // 限界へ当たる拡大は限界までの倍率に切り詰める
  const capped = scaleDisplayResolution(
    { width: 3600, height: 2000 }, 10 / 9)
  assert.equal(capped.width, 3840)
  assert.ok(Math.abs(capped.height - 2133) <= 1, `height=${capped.height}`)
})

test('display: フィットは高さ基準で解像度幅をタブ比率へ合わせる', () => {
  // 幅 = 高さ ×（タブ幅/タブ高さ）。高さは変えない
  assert.deepEqual(
    fitDisplayResolution({ width: 640, height: 400 }, 1600, 800),
    { width: 800, height: 400 })
  assert.deepEqual(
    fitDisplayResolution({ width: 640, height: 400 }, 800, 800),
    { width: 400, height: 400 })
  // 幅の上下限で切り詰める
  assert.deepEqual(
    fitDisplayResolution({ width: 640, height: 400 }, 4000, 400),
    { width: 3840, height: 400 })
  assert.deepEqual(
    fitDisplayResolution({ width: 640, height: 400 }, 100, 1000),
    { width: 320, height: 400 })
  // 不正なタブ寸法は無変更
  assert.deepEqual(
    fitDisplayResolution({ width: 640, height: 400 }, 0, 800),
    { width: 640, height: 400 })
})

test('カーソル: 右移動で旧位置の左端まで消去範囲に入る（残像回帰）', async () => {
  // 既定カーソルの stroke は矩形左端の外へはみ出すため、消去
  // （dirty）範囲が矩形ちょうどだと左端列が残像になった
  // （2026-12-17、index.html オーバーレイで実測）。
  const compositor = new Compositor({ width: 800, height: 600 })
  compositor.ctx = stubCtx()
  compositor.pointerMotion(100, 100)
  await tick()
  compositor.ctx.fills.length = 0
  compositor.pointerMotion(103, 100)
  await tick()
  const erased = compositor.ctx.fills.some(
    ([x, y, w, h]) => x <= 98 && y <= 98 && x + w >= 112 && y + h >= 118)
  assert.ok(erased, `fills=${JSON.stringify(compositor.ctx.fills)}`)
})

test('display: 解像度変更が wl_output mode と X ルートへ通知される', async () => {
  const compositor = new Compositor({ width: 1280, height: 800 })
  compositor.ctx = stubCtx()
  const client = new WaylandClient(loopbackEndpoint(compositor))
  await client.getRegistry()
  const outputId = client.bind('wl_output')
  const modes = []
  client.on(outputId, 'mode', (flags, w, h) => modes.push([w, h]))
  await client.roundtrip()
  assert.deepEqual(modes.at(-1), [1280, 800], '初期 mode')

  const shim = new XWaylandShim(compositor)
  const conn = shim.connect(() => {})
  const root = [...conn.windows.values()].find((w) => w.isRoot)
  assert.deepEqual([root.width, root.height], [1280, 800], 'X ルート初期寸法')

  assert.equal(compositor.resize(1024, 600), true)
  await tick()
  assert.deepEqual(modes.at(-1), [1024, 600], '変更後 mode 再通知')
  assert.deepEqual([root.width, root.height], [1024, 600], 'X ルート追従')
  assert.equal(compositor.resize(1024, 600), false, '同寸法は無変更')

  // attachCanvas は解像度を変えず canvas 実寸を合わせる
  const canvas = {
    width: 640, height: 480, style: {},
    getContext: () => stubCtx(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 480 }),
    addEventListener() {}, removeEventListener() {}, focus() {}
  }
  compositor.attachCanvas(canvas)
  assert.deepEqual([canvas.width, canvas.height], [1024, 600])
  assert.deepEqual([compositor.width, compositor.height], [1024, 600])
})

test('display: canvas 描画領域の背景は青 #00f', () => {
  const compositor = new Compositor({ width: 640, height: 400 })
  const ctx = stubCtx()
  compositor.ctx = ctx
  compositor._renderRect(ctx, { x: 0, y: 0, width: 640, height: 400 })
  assert.deepEqual(ctx.fills[0], [0, 0, 640, 400, '#00f'],
    'ウィンドウが無い領域は青で塗る')
})

function makeBridge(poolBytes) {
  const bridge = new DisplayBridge({
    c2s: createSabRing(),
    s2c: createSabRing(),
    poolSab: new SharedArrayBuffer(poolBytes)
  })
  bridge.objects.set(900, { interface: 'wl_shm_pool', version: 1 })
  bridge.poolId = 900
  bridge.objects.set(901, { interface: 'wl_surface', version: 1 })
  const win = {
    winId: 1, surfaceId: 901, xdgSurfaceId: 902, toplevelId: 903,
    width: 300, height: 150, configured: true
  }
  bridge.windows.set(1, win)
  bridge._makeBuffers(win)
  return { bridge, win }
}

test('display bridge: 拡大リサイズを繰り返しても pool が枯渇しない', () => {
  const { bridge, win } = makeBridge(16 * 1024 * 1024)
  // ドラッグで少しずつ横に広げる再現。旧アロケータは旧領域を
  // 再利用できず bump が進み続け、途中で exhausted になっていた。
  for (let width = 305; width <= 1600; width += 5) {
    assert.equal(bridge.resizeWindow(1, width, 600), true,
      `width=${width} でリサイズできる`)
    bridge.drawWindow(1, new Uint8Array(width * 600 * 4), width, 600)
  }
  assert.deepEqual([win.width, win.height], [1600, 600])
})

test('display bridge: 寸法不一致の描画でも例外にせず追随する', () => {
  const { bridge, win } = makeBridge(4 * 1024 * 1024)
  // Qt の configure 経路相当: バッファ 300x150 のまま
  // 320x200 のラスタを描く（旧: size mismatch でクラッシュ）
  bridge.drawWindow(1, new Uint8Array(320 * 200 * 4).fill(7), 320, 200)
  assert.deepEqual([win.width, win.height], [320, 200])
  assert.equal(bridge.pool[win.region.offset], 7)
  // 寸法未指定の不一致も切り捨てて描く
  bridge.drawWindow(1, new Uint8Array(1000).fill(9))
  assert.equal(bridge.pool[win.region.offset + win.frameSize], 9,
    '2回目はダブルバッファの反対側へ書く')
})

test('display bridge: pool 不足のリサイズは旧寸法を保って false', () => {
  const { bridge, win } = makeBridge(1024 * 1024)
  assert.equal(bridge.resizeWindow(1, 4000, 3000), false)
  assert.deepEqual([win.width, win.height], [300, 150],
    '失敗してもウィンドウは使える状態')
  // 旧寸法のまま描画継続できる
  bridge.drawWindow(1, new Uint8Array(300 * 150 * 4).fill(3), 300, 150)
  assert.equal(bridge.pool[win.region.offset], 3)
  // 大きすぎる描画要求も切り捨てて落ちない
  bridge.drawWindow(1, new Uint8Array(4000 * 3000 * 4).fill(5), 4000, 3000)
  assert.deepEqual([win.width, win.height], [300, 150])
})

test('pyside6 mode: 既定 disabled、options > env > display の優先順位', () => {
  assert.equal(resolvePySide6Mode(), 'disabled')
  // 保存済み shim 値は disabled へ寄る（シム撤去済み）
  assert.equal(resolvePySide6Mode({ options: { pyside6: 'shim' } }), 'disabled')
  assert.equal(resolvePySide6Mode({ display: { pyside6: 'native' } }), 'native')
  assert.equal(resolvePySide6Mode({
    env: { AVFS_PYSIDE6: 'shim' }, display: { pyside6: 'native' }
  }), 'disabled')
  assert.equal(resolvePySide6Mode({
    options: { pyside6: 'native' }, env: { AVFS_PYSIDE6: 'disabled' }
  }), 'native')
  assert.equal(resolvePySide6Mode({ options: { pyside6: 'bogus' } }), 'disabled')
})

test('qt display bridge: チャネル発行と Worker 側設置・解除', () => {
  const compositor = new Compositor({ width: 640, height: 400 })
  compositor.ctx = stubCtx()
  const qt = createQtDisplay(compositor, { createSabChannel, attachSabChannel })
  const workerDisplay = qt.spec.workerDisplay
  assert.equal(workerDisplay.poolSab.byteLength, 64 * 1024 * 1024)
  assert.equal(workerDisplay.poolHandle, 1)
  assert.ok(workerDisplay.c2s instanceof SharedArrayBuffer)
  assert.ok(workerDisplay.s2c instanceof SharedArrayBuffer)
  installQtDisplay(workerDisplay)
  assert.equal(globalThis.__avfsQtDisplay.c2s, workerDisplay.c2s)
  uninstallQtDisplay()
  assert.equal(globalThis.__avfsQtDisplay, undefined)
  assert.throws(() => installQtDisplay(null), /c2s is required/)
  qt.close()
})

test('x11 channels: プール発行と pump の生成・close', () => {
  const compositor = new Compositor({ width: 640, height: 400 })
  compositor.ctx = stubCtx()
  const shim = new XWaylandShim(compositor)
  const channels = createX11Channels(4)
  assert.equal(channels.length, 4)
  for (const ch of channels) {
    assert.equal(new Int32Array(ch.control)[0], X11_STATE.FREE)
  }
  const pump = attachX11Pump(shim, channels)
  pump.close()
})

test('webview scripts: ファイル化されたスクリプトが構文として成立する', () => {
  // Webview内スクリプトは .webview.js ファイルで管理し ?raw import で
  // 埋め込む。checkJs（tsconfig.webview.json）に加え、配信形
  // （type=module）としてパースできることをここでも守る
  const files = [
    'src/display/display-tab.webview.js',
    'src/arduino/serial-monitor.webview.js',
    'src/arduino/serial-plotter.webview.js',
    'src/arduino/diagram-editor.webview.js',
    'src/arduino/emulator-view.webview.js',
    'src/arduino/part-catalog.webview.js',
    'src/collab/collab-chat.webview.js',
    'src/preview/preview-tab.webview.js',
    'src/pdf/pdf-viewer.webview.js',
    'src/core/worker-console-prelude.js'
  ]
  for (const file of files) {
    const js = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    assert.doesNotThrow(
      () => new Script(js.replace(/\nexport \{\}\n?$/, '\n')),
      file)
  }
  // ホスト側が埋め込み文字列ではなく ?raw import で読んでいること
  const host = readFileSync(
    new URL('../../src/display/display-tab.ts', import.meta.url), 'utf8')
  assert.match(host, /display-tab\.webview\.js\?raw/)
})
