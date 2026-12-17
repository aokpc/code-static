// tkinter 実装の切替解決（ホスト/worker 共通）。
// 'shim'（既定）: 自前シム src/avfs/display/python-shim/tkinter.py。
//   日本語グリフ内蔵、追加資産なし、worker 再利用可。
// 'native': 本家 Tcl/Tk 9.0.5（_tkinter side module + XWayland シム）。
//   Xft + fontconfig + Noto Sans CJK JP サブセット同梱で日本語可
//   （JIS 第一水準核＋補遺、サブセット外は豆腐。IME 未対応）。
//   資産約 9.6MB を native 実行時のみ遅延取得し、使用後 worker は
//   warm pool へ戻さない（Tcl interp と X 接続が残るため）。
// 既定を shim にするのは、資産取得と worker 破棄（次回 Python 起動が
// 冷起動になる）のコストを全 tkinter 利用者へ課さないため。
// 切替は options.tkinter > env.AVFS_TKINTER > display.tkinter の順。
export const TKINTER_MODES = ['shim', 'native']

export function resolveTkinterMode({ env, options, display } = {}) {
  const mode = options?.tkinter ?? env?.AVFS_TKINTER ??
    display?.tkinter ?? 'shim'
  return TKINTER_MODES.includes(mode) ? mode : 'shim'
}
