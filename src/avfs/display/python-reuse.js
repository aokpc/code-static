// Python Worker を warm pool へ戻してよいかの判定。
//
// 表示チャネル付き実行では、本家 tkinter の資産配置と X11
// ブリッジ設置が毎 run 行われる（activateDisplay）。しかし
// Tcl interp と X 接続が残るのは実際に tkinter / _tkinter を
// import した場合だけであり、資産を置いただけ・ブリッジを
// 張っただけの Worker は次 run で新しいチャネルへ張り替えて
// 再利用できる。ここを一律再利用不可にすると、GUI 不使用の
// Python 実行でも毎回 Worker が破棄され、warm pool の補充が
// 追いつかない環境（Safari 等）で「Pythonをロード中…」の
// 冷起動が頻発する。
//
// PySide6 native はローダーが import 確認まで行い side module が
// dlopen 済みになるため、従来どおり一律再利用不可とする。

/**
 * @param {object} state
 * @param {boolean} state.tkinterNative 本家 tkinter 資産を配置済みか
 * @param {Iterable<string>} state.moduleNames 終了時の sys.modules キー
 * @param {string} state.pyside6Mode 'disabled' | 'native'
 * @returns {boolean} warm pool へ戻してよいか
 */
export function pythonWorkerReusable({
  tkinterNative = false,
  moduleNames = [],
  pyside6Mode = 'disabled'
} = {}) {
  if (pyside6Mode === 'native') return false
  if (!tkinterNative) return true
  for (const name of moduleNames) {
    if (name === 'tkinter' || name.startsWith('tkinter.') ||
        name === '_tkinter') {
      return false
    }
  }
  return true
}
