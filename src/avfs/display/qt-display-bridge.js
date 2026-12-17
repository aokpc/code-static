// Qt (avfs プラットフォームプラグイン) 用表示チャネルの JS ブリッジ。
// async-vfs-runtime forks/pyside6/platform-plugin/js/
// qt-display-bridge.js の移管（ホスト側グルーのみ。Qt 本体・
// プラグインは分離配布パッケージ public/pyside6/ 側）。
//
// 構成は既存 python-shim/bridge.js と同型で、新規プロトコルは無い:
//   main thread: createQtDisplay() が transport.js の SAB チャネルを
//     作ってコンポジタへ接続する（attachSabChannel）。
//   Python Worker: installQtDisplay() がチャネルを
//     globalThis.__avfsQtDisplay に置き、Qt プラグイン内 C++ の
//     Wayland クライアントが EM_JS 経由で SAB リング + pool SAB を使う。

/**
 * main thread 側: コンポジタへ接続済みの Qt 表示チャネルを作る。
 * pool 既定 64MB は 1920x1080 ダブルバッファ（約16.6MB）+
 * 複数ウィンドウ・拡大リサイズ時の新旧併存を見込んだ値
 * （python シム用 pool と同寸）。
 */
export function createQtDisplay(compositor, transport, opts = {}) {
  const { createSabChannel, attachSabChannel } = transport
  const poolBytes = opts.poolBytes ?? 64 * 1024 * 1024
  const poolHandle = opts.poolHandle ?? 1
  const poolSab = new SharedArrayBuffer(poolBytes)
  const channel = createSabChannel({
    buffers: [{ handle: poolHandle, sab: poolSab }]
    // serverBuffers（keymap 用予約）は既定のまま確保される。
    // C++ 側は keymap を読まず組み込み evdev 表を使うが、
    // コンポジタは get_keyboard 時に書き込むため予約は必要。
  })
  const attached = attachSabChannel(compositor, channel)
  return {
    spec: {
      channel,
      buffers: channel.buffers,
      workerDisplay: {
        c2s: channel.c2s,
        s2c: channel.s2c,
        poolSab,
        poolHandle
      }
    },
    close() {
      attached.close()
    }
  }
}

/**
 * Worker 側: チャネルを Qt プラグイン（EM_JS）が読む場所へ置く。
 * QApplication 生成より前に呼ぶこと（プラグイン初期化時に接続する）。
 */
export function installQtDisplay(workerDisplay) {
  if (workerDisplay == null || workerDisplay.c2s == null) {
    throw new Error('installQtDisplay: workerDisplay.c2s is required')
  }
  globalThis.__avfsQtDisplay = {
    c2s: workerDisplay.c2s,
    s2c: workerDisplay.s2c,
    poolSab: workerDisplay.poolSab,
    poolHandle: workerDisplay.poolHandle ?? 1
  }
  return globalThis.__avfsQtDisplay
}

/** Worker 側: チャネルを取り外す（プロセス終了時等）。 */
export function uninstallQtDisplay() {
  delete globalThis.__avfsQtDisplay
}
