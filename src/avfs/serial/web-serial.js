// Python serial シム（pyserial 互換）⇄ WebSerial / Arduino
// エミュレータ中継。
//
// 構成は socket シム（net/sockets.js）と同型:
// - ホスト側（main thread）が SerialPort を保持し、受信ポンプが
//   rx リング（StdinChannel）へ書き込む。ゲスト（Python Worker）は
//   リングを直接読む（ブロッキングは Atomics.wait / ポーリング）。
// - 制御（list / open / write / close / signals）は SAB 同期 RPC
//   （createSyncChannel + serveSyncChannel）。open はポート選択
//   ピッカー（ユーザー操作必須）を伴うため、requestPort は
//   呼び出し側が注入する（IDE 側は通知ボタン経由で呼ぶ）。
// - 同時に開けるポートはチャネルあたり1つ（WebSerial 実ポートと
//   arduinosim:// は排他）。再 open 時は rx リングのヘッダを
//   リセットして再利用する（ゲストは open RPC でブロック中なので
//   競合しない）。
// - `arduinosim://`（backend: 'arduinosim'）は注入された
//   エミュレータ端点（arduinoSim）へ接続する。送信バイトは
//   スケッチの Serial 入力へ、Serial 出力は rx リングへ流れる。
//   エミュレータ未起動（スケッチ未読み込み）では open がエラー。
//   実行中にエミュレータが終了したら rx を閉じ、以後の write は
//   エラーになる（再開後は開き直す）。
//
// 制限:
// - WebSerial は Chrome / Edge デスクトップのみ。navigator.serial
//   が無い環境では実ポートの list は空、open はエラーになる
//   （arduinosim:// はブラウザを問わず使える）
// - xonxoff / dsrdtr、mark / space パリティは WebSerial に無い
// - arduinosim:// では baudrate 等の設定は無視する（エミュレータ
//   の USART へバイト列を直接渡すため）。信号線は固定値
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
 * arduinoSim: エミュレータ端点 {isReady, write, subscribe,
 * subscribeClose}、またはそれを返す関数（登録が後になる場合）。
 * 戻り値 {sab, rxSab, dispose}。sab/rxSab をゲストへ渡す。
 */
export function createSerialChannel(
  { serialApi, requestPort, arduinoSim } = {}
) {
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
  // arduinosim:// 接続中のみ非 null
  let simEndpoint = null
  let simUnsubscribes = []

  const resolveSim = () =>
    (typeof arduinoSim === 'function' ? arduinoSim() : arduinoSim) ??
    null
  const simReady = () => {
    const endpoint = resolveSim()
    return endpoint != null && endpoint.isReady()
  }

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

  const closeSim = () => {
    for (const unsubscribe of simUnsubscribes) {
      try { unsubscribe() } catch { /* 無視 */ }
    }
    simUnsubscribes = []
    simEndpoint = null
  }

  const closePort = async () => {
    pumpGeneration++
    const currentReader = reader
    const currentWriter = writer
    const currentPort = port
    reader = null
    writer = null
    port = null
    closeSim()
    try { await currentReader?.cancel() } catch { /* 無視 */ }
    try { currentReader?.releaseLock() } catch { /* 無視 */ }
    try { currentWriter?.releaseLock() } catch { /* 無視 */ }
    try { await currentPort?.close() } catch { /* 無視 */ }
    rxWriter.close()
  }

  const openSim = (options) => {
    if (port != null || simEndpoint != null) {
      throw new Error('serial port is already open in this process')
    }
    const endpoint = resolveSim()
    if (endpoint == null || !endpoint.isReady()) {
      throw new Error(
        'Arduino emulator is not running: start the emulator ' +
        '(run a sketch in the Arduino emulator) before opening ' +
        'arduinosim://')
    }
    resetRx()
    simEndpoint = endpoint
    simUnsubscribes = [
      endpoint.subscribe((data) => {
        if (simEndpoint === endpoint && data.length > 0) pushRx(data)
      }),
      endpoint.subscribeClose(() => {
        if (simEndpoint !== endpoint) return
        // エミュレータ終了: rx を閉じて読み側へ EOF を伝え、
        // 以後の write は「開いていない」エラーにする
        closeSim()
        rxWriter.close()
      })
    ]
    void options
  }

  const openPort = async (options) => {
    if (options.backend === 'arduinosim' ||
        /^arduinosim:\/\//i.test(options.port ?? '')) {
      openSim(options)
      return
    }
    if (serialApi == null) {
      throw new Error(
        'WebSerial is not supported in this browser ' +
        '(Chrome/Edge desktop only)')
    }
    if (port != null || simEndpoint != null) {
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
          const ports = []
          if (simReady()) {
            ports.push({
              device: 'arduinosim://',
              description: 'Arduino emulator (arduinosim://)',
              hwid: 'n/a',
              vid: null,
              pid: null
            })
          }
          if (serialApi != null) {
            const granted = await serialApi.getPorts()
            ports.push(...granted.map(portInfo))
          }
          return { json: { ok: true, ports } }
        }
        case 'open':
          await openPort(request)
          return { json: { ok: true } }
        case 'reconfigure': {
          // arduinosim:// は baudrate 等を無視するので何もしない
          if (simEndpoint != null) return { json: { ok: true } }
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
          if (simEndpoint != null) {
            if (!simEndpoint.write(binary)) {
              throw new Error(
                'Arduino emulator is not running (arduinosim://)')
            }
            return { json: { ok: true, written: binary.length } }
          }
          if (writer == null) throw new Error('port is not open')
          await writer.write(binary)
          return { json: { ok: true, written: binary.length } }
        }
        case 'flush': {
          if (simEndpoint != null) return { json: { ok: true } }
          if (writer == null) throw new Error('port is not open')
          await writer.ready
          return { json: { ok: true } }
        }
        case 'setSignals': {
          // arduinosim:// に信号線は無い。受け付けて無視する
          if (simEndpoint != null) return { json: { ok: true } }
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
          if (simEndpoint != null) {
            return {
              json: {
                ok: true,
                signals: { cts: true, dsr: true, ri: false, cd: true }
              }
            }
          }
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
