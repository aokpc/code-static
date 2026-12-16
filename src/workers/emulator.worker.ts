// Arduinoエミュレーター実行Worker。
//
// avr8js実行と部品モデル（emulator-core.ts）を専用Workerで回す。
// メインスレッドで回すとIDE側の処理（LSP等）と競合して実時間比が
// 大きく落ちるため。表示（部品ビュー＋配線発光）は拡張本体経由で
// Webviewへスナップショットを約20fpsで送る。

import { setLocaleOverride } from '../i18n'
import {
  AvrRunner,
  DiagramModel,
  type DiagramPart
} from '../arduino/emulator-core'

interface LoadMessage {
  type: 'load'
  id: number
  hex: string
  diagram: unknown
  locale?: 'ja' | 'en'
}

type InMessage =
  | LoadMessage
  | { type: 'control'; action: 'run' | 'stop' | 'reset' }
  | { type: 'button'; id: string; pressed: boolean }
  | { type: 'pot'; id: string; ratio: number }
  | { type: 'serialInput'; data: number[] }
  | { type: 'dispose' }

let runner: AvrRunner | null = null
let model: DiagramModel | null = null
let snapshotTimer: ReturnType<typeof setInterval> | null = null
let serialBuffer: number[] = []
let serialTimer: ReturnType<typeof setTimeout> | null = null

function post(message: unknown): void {
  ;(self as unknown as Worker).postMessage(message)
}

function postState(): void {
  if (runner == null) return
  post({
    type: 'state',
    running: runner.running,
    loaded: runner.loaded,
    snapshot: model?.snapshot(runner.cycles()) ?? null
  })
}

function flushSerial(): void {
  serialTimer = null
  if (serialBuffer.length === 0) return
  const data = serialBuffer
  serialBuffer = []
  post({ type: 'serial', data })
}

function onSerialByte(byte: number): void {
  serialBuffer.push(byte)
  // バイトごとのpostMessageを避けて短くまとめる
  serialTimer ??= setTimeout(flushSerial, 16)
}

async function load(message: LoadMessage): Promise<void> {
  if (message.locale) setLocaleOverride(message.locale)
  runner ??= await AvrRunner.create(onSerialByte, { frameBudgetMs: 50 })
  runner.onStateChange = postState
  model?.dispose()
  model = new DiagramModel(message.diagram, runner)
  runner.onBeforeFrame = () => model?.updateDrives()
  runner.loadHex(message.hex)
  runner.start()
  snapshotTimer ??= setInterval(() => {
    if (runner?.running) postState()
  }, 50)
  const parts = [...model.parts.values()].map((part: DiagramPart) => ({
    id: part.id,
    type: part.type,
    left: part.left,
    top: part.top,
    attrs: part.attrs
  }))
  post({
    type: 'loaded',
    id: message.id,
    warnings: model.warnings,
    diagram: { parts, connections: model.connections }
  })
  postState()
}

self.onmessage = (event: MessageEvent<InMessage>) => {
  const message = event.data
  void (async () => {
    try {
      if (message.type === 'load') {
        await load(message)
      } else if (message.type === 'control') {
        if (runner == null) return
        if (message.action === 'run') runner.start()
        else if (message.action === 'stop') runner.stop()
        else runner.reset()
        postState()
      } else if (message.type === 'button') {
        model?.setButtonPressed(message.id, message.pressed)
      } else if (message.type === 'pot') {
        model?.setPotRatio(message.id, message.ratio)
      } else if (message.type === 'serialInput') {
        runner?.serialWrite(new Uint8Array(message.data))
      } else if (message.type === 'dispose') {
        if (snapshotTimer !== null) clearInterval(snapshotTimer)
        model?.dispose()
        runner?.dispose()
        model = null
        runner = null
      }
    } catch (error) {
      post({
        type: 'error',
        id: message.type === 'load' ? message.id : undefined,
        message: error instanceof Error ? error.message : String(error)
      })
    }
  })()
}
