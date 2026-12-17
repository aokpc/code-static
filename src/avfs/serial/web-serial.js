// Python serial シム（pyserial 互換）⇄ WebSerial 中継。
//
// 構成は socket シム（net/sockets.js）と同型:
// - ホスト側（main thread）が SerialPort を保持し、受信ポンプが
//   rx リング（StdinChannel）へ書き込む。ゲスト（Python Worker）は
//   リングを直接読む（ブロッキングは Atomics.wait / ポーリング）。
// - 制御（list / open / write / close / signals）は SAB 同期 RPC
//   （createSyncChannel + serveSyncChannel）。open はポート選択
//   ピッカー（ユーザー操作必須）を伴うため、requestPort は
//   呼び出し側が注入する（IDE 側は通知ボタン経由で呼ぶ）。
// - 同時に開ける実ポートはチャネルあたり1つ。再 open 時は rx
//   リングのヘッダをリセットして再利用する（ゲストは open RPC
//   でブロック中なので競合しない）。
//
// 制限:
// - WebSerial は Chrome / Edge デスクトップのみ。navigator.serial
//   が無い環境では list は空、open はエラーになる
// - xonxoff / dsrdtr、mark / space パリティは WebSerial に無い
import {
  createStdinChannel, createSyncChannel, serveSyncChannel,
  StdinWriter
} from '../vfs/protocol.js'

export const SERIAL_RX_CAPACITY = 64 * 1024

function portInfo(port, index) {
  let vid = null
  let pid = null
  try {
    const info = port.getInfo?.() ?? {}
    vid = info.usbVendorId ?? null
    pid = info.usbProductId ?? null
  } catch { /* 無視 */ }
  const hex = (v) => v == null
    ? '????'
    : v.toString(16).toUpperCase().padStart(4, '0')
  return {
    device: `webserial:${index}`,
    description: vid != null
      ? `WebSerial port (USB VID:PID=${hex(vid)}:${hex(pid)})`
      : 'WebSerial port',
    hwid: vid != null ? `USB VID:PID=${hex(vid)}:${hex(pid)}` : 'n/a',
    vid,
    pid
  }
}

/**
 * シリアルチャネルを発行する。
 * serialApi: navigator.serial 相当（getPorts / requestPort）。
 * requestPort: ポート選択を行う async 関数。省略時は
 * serialApi.requestPort() を直接呼ぶ（ユーザー操作文脈が必要）。
 * 戻り値 {sab, rxSab, dispose}。sab/rxSab をゲストへ渡す。
 */
export function createSerialChannel({ serialApi, requestPort } = {}) {
  const sab = createSyncChannel()
  const rxSab = createStdinChannel(SERIAL_RX_CAPACITY)
  const rxHeader = new Int32Array(rxSab, 0, 4)
  let rxWriter = new StdinWriter(rxSab)
  let rxQueue = []
  let rxQueuedBytes = 0
  let port = null
  let reader = null
  let writer = null
  let pumpGeneration = 0
  let disposed = false

  const resetRx = () => {
    rxQueue = []
    rxQueuedBytes = 0
    Atomics.store(rxHeader, 0, 0)
    Atomics.store(rxHeader, 1, 0)
    Atomics.store(rxHeader, 2, 0)
    Atomics.store(rxHeader, 3, 0)
    rxWriter = new StdinWriter(rxSab)
  }

  const pushRx = (data) => {
    // リングへ入る分だけ書き、溢れはホスト側キュー（上限1MB、
    // 超過分は古いものから捨てる。モニタ用途の上限と同じ考え方）
    let rest = data
    const written = rxWriter.write(rest)
    rest = rest.subarray(written)
    if (rest.length > 0) {
      rxQueue.push(rest)
      rxQueuedBytes += rest.length
      while (rxQueuedBytes > 1024 * 1024 && rxQueue.length > 0) {
        rxQueuedBytes -= rxQueue.shift().length
      }
    }
  }
  // ゲストが読んで空きが出たらキューを流し込む
  const drainTimer = setInterval(() => {
    while (rxQueue.length > 0 && rxWriter.free > 0) {
      const head = rxQueue[0]
      const written = rxWriter.write(head)
      if (written === 0) break
      rxQueuedBytes -= written
      if (written >= head.length) rxQueue.shift()
      else rxQueue[0] = head.subarray(written)
    }
  }, 10)

  const closePort = async () => {
    pumpGeneration++
    const currentReader = reader
    const currentWriter = writer
    const currentPort = port
    reader = null
    writer = null
    port = null
    try { await currentReader?.cancel() } catch { /* 無視 */ }
    try { currentReader?.releaseLock() } catch { /* 無視 */ }
    try { currentWriter?.releaseLock() } catch { /* 無視 */ }
    try { await currentPort?.close() } catch { /* 無視 */ }
    rxWriter.close()
  }

  const openPort = async (options) => {
    if (serialApi == null) {
      throw new Error(
        'WebSerial is not supported in this browser ' +
        '(Chrome/Edge desktop only)')
    }
    if (port != null) {
      throw new Error('serial port is already open in this process')
    }
    let selected = null
    const match = /^webserial:(\d+)$/.exec(options.port ?? '')
    if (match != null) {
      const granted = await serialApi.getPorts()
      selected = granted[Number(match[1])] ?? null
      if (selected == null) {
        throw new Error(
          `no granted WebSerial port at index ${match[1]}; ` +
          'open a plain port name to show the picker')
      }
    } else if (typeof requestPort === 'function') {
      selected = await requestPort()
    } else {
      selected = await serialApi.requestPort()
    }
    if (selected == null) {
      throw new Error('serial port selection was cancelled')
    }
    resetRx()
    await selected.open({
      baudRate: options.baudRate ?? 9600,
      dataBits: options.dataBits ?? 8,
      stopBits: options.stopBits ?? 1,
      parity: options.parity ?? 'none',
      flowControl: options.flowControl ?? 'none'
    })
    port = selected
    writer = port.writable.getWriter()
    reader = port.readable.getReader()
    const generation = ++pumpGeneration
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done || generation !== pumpGeneration) break
          if (value != null && value.length > 0) pushRx(value)
        }
      } catch { /* 切断等 */ }
      if (generation === pumpGeneration) rxWriter.close()
    })()
  }

  const handler = async (request, binary) => {
    try {
      switch (request.op) {
        case 'list': {
          if (serialApi == null) return { json: { ok: true, ports: [] } }
          const granted = await serialApi.getPorts()
          return {
            json: { ok: true, ports: granted.map(portInfo) }
          }
        }
        case 'open':
          await openPort(request)
          return { json: { ok: true } }
        case 'reconfigure': {
          // 設定変更は同じポートを閉じて開き直す（ピッカー無し）
          if (port == null) throw new Error('port is not open')
          const current = port
          await closePort()
          resetRx()
          await current.open({
            baudRate: request.baudRate ?? 9600,
            dataBits: request.dataBits ?? 8,
            stopBits: request.stopBits ?? 1,
            parity: request.parity ?? 'none',
            flowControl: request.flowControl ?? 'none'
          })
          port = current
          writer = port.writable.getWriter()
          reader = port.readable.getReader()
          const generation = ++pumpGeneration
          void (async () => {
            try {
              for (;;) {
                const { value, done } = await reader.read()
                if (done || generation !== pumpGeneration) break
                if (value != null && value.length > 0) pushRx(value)
              }
            } catch { /* 切断等 */ }
            if (generation === pumpGeneration) rxWriter.close()
          })()
          return { json: { ok: true } }
        }
        case 'write': {
          if (writer == null) throw new Error('port is not open')
          await writer.write(binary)
          return { json: { ok: true, written: binary.length } }
        }
        case 'flush': {
          if (writer == null) throw new Error('port is not open')
          await writer.ready
          return { json: { ok: true } }
        }
        case 'setSignals': {
          if (port == null) throw new Error('port is not open')
          const signals = {}
          for (const key of
            ['dataTerminalReady', 'requestToSend', 'break']) {
            if (request[key] != null) signals[key] = request[key]
          }
          await port.setSignals(signals)
          return { json: { ok: true } }
        }
        case 'getSignals': {
          if (port == null) throw new Error('port is not open')
          const signals = await port.getSignals()
          return {
            json: {
              ok: true,
              signals: {
                cts: signals.clearToSend ?? false,
                dsr: signals.dataSetReady ?? false,
                ri: signals.ringIndicator ?? false,
                cd: signals.dataCarrierDetect ?? false
              }
            }
          }
        }
        case 'close':
          await closePort()
          return { json: { ok: true } }
        default:
          throw new Error(`unknown serial op: ${request.op}`)
      }
    } catch (e) {
      return {
        json: { ok: false, error: String(e?.message ?? e) }
      }
    }
  }

  const stop = serveSyncChannel(sab, (request, binary) =>
    handler(request, binary))

  return {
    sab,
    rxSab,
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(drainTimer)
      stop()
      void closePort()
    }
  }
}
