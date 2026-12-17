// PySide6 実装の切替解決（ホスト/worker 共通）。
// 'disabled'（既定）: import PySide6 で設定での有効化を促す
//   メッセージを出して ImportError で止める（本家もシムも読まない）。
// 'shim': 自前シム src/avfs/display/python-shim/PySide6/。
//   QtQml/QtQuick 含む、追加資産なし、worker 再利用可。
// 'native': 本家 PySide6 6.12.1（QtCore/QtGui/QtWidgets のみ、
//   Qml/Quick 対象外）。分離配布パッケージ（GPL-3.0-only、
//   public/pyside6/）を native 実行時のみ取得し SHA-256 pin 照合
//   して有効化する。日本語フォントは tkinter 本家資産の
//   Noto Sans CJK JP サブセットを流用する（JIS 第一水準核＋補遺、
//   サブセット外は豆腐、IME 未対応）。使用後 worker は warm pool へ
//   戻さない（dlopen 済み side module と Qt 接続が残るため）。
// 既定を disabled にするのは、本家有効化（資産取得 wheel 約13.4MB
// と worker 破棄）をユーザーの明示設定に限るため。
// 切替は options.pyside6 > env.AVFS_PYSIDE6 > display.pyside6 の順。
export const PYSIDE6_MODES = ['disabled', 'shim', 'native']

export function resolvePySide6Mode({ env, options, display } = {}) {
  const mode = options?.pyside6 ?? env?.AVFS_PYSIDE6 ??
    display?.pyside6 ?? 'disabled'
  return PYSIDE6_MODES.includes(mode) ? mode : 'disabled'
}
