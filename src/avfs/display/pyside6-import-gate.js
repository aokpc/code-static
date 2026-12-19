// PySide6 の import トリガー読み込み用 meta_path finder（Python コード）。
//
// 設定 code-static.runtime.python.pyside6=native でも、Python 起動時には
// Qt ライブラリ（wheel 約13.4MB）を取得・読み込みしない。代わりに
// sys.meta_path 先頭へ finder を置き、`import PySide6` /
// `from PySide6 import ...` / importlib.import_module('PySide6...') /
// `import shiboken6` の最初の find_spec で初めてホスト側コールバック
// builtins.__avfs_pyside6_enable__ を呼んで取得・展開させ、完了後に
// PathFinder へ委譲して実パッケージの spec を返す。
//
// 同期 import の中で非同期取得を待つ方法は2経路:
// - JSPI がある実行（runPythonAsync の promising スタック上。スクリプト /
//   -c / -m / Jupyter セル / threading シムのスレッド）:
//   pyodide.ffi.run_sync で JS Promise の完了まで Python スタックを
//   サスペンドする。コールバックへ True を渡すと Promise が返る。
// - JSPI が無い実行（REPL の同期 push、Safari 等）:
//   コールバックへ False を渡し、同期 XHR 経路で取得・展開を
//   ブロッキング実行させる（Worker 内では同期 XHR が使える）。
// どちらも import 文の実行中に完了するため、呼び出し側からは通常の
// 同期 import に見える。
//
// disabled 時は従来どおり、import 時に有効化案内を出して ImportError で
// 止める（PySide6 のみ。shiboken6 は従来どおり素通し）。

/**
 * @param {'disabled'|'native'} mode
 * @param {string} disabledMessage disabled 時の有効化案内
 * @returns {string} finder を sys.meta_path へ設置する Python コード
 */
export function pySide6ImportGatePy(mode, disabledMessage) {
  return `
# 一時名は他シム（subprocess の _avfs_sys 等）と衝突しない
# 固有名にする。末尾の del が他シムのグローバルを消すため
import builtins as _avfs_pyside6_builtins
import sys as _avfs_pyside6_sys
from importlib.machinery import PathFinder as _AvfsPySide6PathFinder

class _AvfsPySide6Gate:
    _mode = ${JSON.stringify(mode)}
    _disabled_message = ${JSON.stringify(disabledMessage)}

    # 末尾で一時名を消すため、参照はデフォルト引数で束縛する
    def find_spec(self, fullname, path=None, target=None,
                  _builtins=_avfs_pyside6_builtins, _sys=_avfs_pyside6_sys,
                  _path_finder=_AvfsPySide6PathFinder):
        _top = fullname.split('.')[0]
        if self._mode != 'native':
            if _top == 'PySide6':
                print(self._disabled_message, file=_sys.stderr)
                raise ImportError(self._disabled_message)
            return None
        if _top not in ('PySide6', 'shiboken6', '_pyside6_wasm'):
            return None
        _enable = getattr(
            _builtins, '__avfs_pyside6_enable__', None)
        if _enable is None:
            raise ImportError(
                'PySide6 native is enabled but the host enable '
                'callback is not installed in this Python session')
        try:
            _run_sync = None
            try:
                from pyodide.ffi import can_run_sync as _can_run_sync
                from pyodide.ffi import run_sync as _run_sync_fn
                if _can_run_sync():
                    _run_sync = _run_sync_fn
            except Exception:
                _run_sync = None
            if _run_sync is not None:
                _run_sync(_enable(True))
            else:
                _enable(False)
        except ImportError:
            raise
        except BaseException as _e:
            raise ImportError(
                'failed to load native PySide6 on import: '
                + str(_e)) from None
        _spec = _path_finder.find_spec(fullname, path, target)
        if _spec is None and '.' not in fullname:
            raise ImportError(
                'native PySide6 was installed but module '
                + repr(fullname) + ' was not found afterwards')
        return _spec

_avfs_pyside6_sys.meta_path[:] = [
    _f for _f in _avfs_pyside6_sys.meta_path
    if type(_f).__name__ != '_AvfsPySide6Gate'
]
_avfs_pyside6_sys.meta_path.insert(0, _AvfsPySide6Gate())
del _avfs_pyside6_builtins, _avfs_pyside6_sys, _AvfsPySide6PathFinder, _AvfsPySide6Gate
`
}
