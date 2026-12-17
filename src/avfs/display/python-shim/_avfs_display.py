"""Wayland コンポジタ核への Python 側接続口（cv2 / tkinter シム共通）。

JS ブリッジ（bridge.js）は Worker が builtins.__avfs_display_bridge__
に差し込む。表示チャネルが渡されていない実行では利用できない。
"""

import builtins
import json


class DisplayUnavailable(RuntimeError):
    pass


def bridge():
    b = getattr(builtins, "__avfs_display_bridge__", None)
    if b is None:
        raise DisplayUnavailable(
            "display channel not provided: host must pass "
            "display {c2s, s2c, poolSab} in the python init message "
            "(see docs/wayland.md)")
    return b


def available():
    return getattr(builtins, "__avfs_display_bridge__", None) is not None


def create_window(width, height, title=""):
    return int(bridge().createWindow(int(width), int(height), str(title)))


_to_js = None


def draw_window(win_id, bgra_bytes, width=0, height=0):
    # bytes/bytearray をそのまま JS メソッドへ渡すと PyProxy のまま届き、
    # bridge.js の new Uint8Array(proxy) が要素単位変換になる
    # （320x240 で約170ms 実測）。to_js() はバッファプロトコル経由の
    # 一括コピーで Uint8Array 化する（同 0.2ms 級）。
    global _to_js
    if isinstance(bgra_bytes, (bytes, bytearray, memoryview)):
        if _to_js is None:
            from pyodide.ffi import to_js
            _to_js = to_js
        bgra_bytes = _to_js(bgra_bytes)
    bridge().drawWindow(int(win_id), bgra_bytes,
                        int(width), int(height))


def resize_window(win_id, width, height):
    return bool(bridge().resizeWindow(
        int(win_id), int(width), int(height)))


def set_title(win_id, title):
    bridge().setTitle(int(win_id), str(title))


def destroy_window(win_id):
    bridge().destroyWindow(int(win_id))


def poll_events(timeout_ms):
    """timeout_ms < 0 は無期限、0 は即時。イベント dict のリストを返す。

    協調スレッドが他にも居る場合は Atomics.wait の上限を 5ms に
    切り、poll 後に 1 回譲る（wait は Worker 全体を止めるため、
    無期限 poll のままだと GUI ループ中スレッドが進まない）。
    呼び出し側（tk mainloop / cv2 waitKey / PySide6 exec）は
    いずれも timeout 後にループする前提。
    """
    import sys
    threading = sys.modules.get("threading")
    gui_yield = getattr(threading, "_avfs_gui_yield", None)
    if gui_yield is not None and threading.active_count() > 1:
        capped = 5 if timeout_ms < 0 else min(int(timeout_ms), 5)
        events = json.loads(bridge().pollEvents(capped))
        gui_yield()
        return events
    return json.loads(bridge().pollEvents(int(timeout_ms)))


# evdev キーコード -> (keysym 名, 文字 or None, shift 時文字 or None)
# コンポジタは keymap を送らない（format 0）ので、ここで対応付ける。
_KEYMAP = {
    1: ("Escape", None, None),
    2: ("1", "1", "!"), 3: ("2", "2", "@"), 4: ("3", "3", "#"),
    5: ("4", "4", "$"), 6: ("5", "5", "%"), 7: ("6", "6", "^"),
    8: ("7", "7", "&"), 9: ("8", "8", "*"), 10: ("9", "9", "("),
    11: ("0", "0", ")"), 12: ("minus", "-", "_"), 13: ("equal", "=", "+"),
    14: ("BackSpace", None, None), 15: ("Tab", "\t", "\t"),
    16: ("q", "q", "Q"), 17: ("w", "w", "W"), 18: ("e", "e", "E"),
    19: ("r", "r", "R"), 20: ("t", "t", "T"), 21: ("y", "y", "Y"),
    22: ("u", "u", "U"), 23: ("i", "i", "I"), 24: ("o", "o", "O"),
    25: ("p", "p", "P"), 26: ("bracketleft", "[", "{"),
    27: ("bracketright", "]", "}"), 28: ("Return", "\r", "\r"),
    29: ("Control_L", None, None),
    30: ("a", "a", "A"), 31: ("s", "s", "S"), 32: ("d", "d", "D"),
    33: ("f", "f", "F"), 34: ("g", "g", "G"), 35: ("h", "h", "H"),
    36: ("j", "j", "J"), 37: ("k", "k", "K"), 38: ("l", "l", "L"),
    39: ("semicolon", ";", ":"), 40: ("apostrophe", "'", '"'),
    41: ("grave", "`", "~"), 42: ("Shift_L", None, None),
    43: ("backslash", "\\", "|"),
    44: ("z", "z", "Z"), 45: ("x", "x", "X"), 46: ("c", "c", "C"),
    47: ("v", "v", "V"), 48: ("b", "b", "B"), 49: ("n", "n", "N"),
    50: ("m", "m", "M"), 51: ("comma", ",", "<"),
    52: ("period", ".", ">"), 53: ("slash", "/", "?"),
    54: ("Shift_R", None, None), 56: ("Alt_L", None, None),
    57: ("space", " ", " "), 58: ("Caps_Lock", None, None),
    59: ("F1", None, None), 60: ("F2", None, None),
    61: ("F3", None, None), 62: ("F4", None, None),
    63: ("F5", None, None), 64: ("F6", None, None),
    65: ("F7", None, None), 66: ("F8", None, None),
    67: ("F9", None, None), 68: ("F10", None, None),
    87: ("F11", None, None), 88: ("F12", None, None),
    97: ("Control_R", None, None), 100: ("Alt_R", None, None),
    102: ("Home", None, None), 103: ("Up", None, None),
    104: ("Prior", None, None), 105: ("Left", None, None),
    106: ("Right", None, None), 107: ("End", None, None),
    108: ("Down", None, None), 109: ("Next", None, None),
    110: ("Insert", None, None), 111: ("Delete", None, None),
    125: ("Super_L", None, None), 126: ("Super_R", None, None),
}

# xkb モディファイアビット（コンポジタ側の追跡値）
MOD_SHIFT = 1
MOD_CTRL = 4
MOD_ALT = 8
MOD_SUPER = 64


def decode_key(evdev_code, modifiers=0):
    """(keysym 名, 文字 or None) を返す。"""
    entry = _KEYMAP.get(int(evdev_code))
    if entry is None:
        return ("", None)
    keysym, char, shifted = entry
    if modifiers & MOD_SHIFT and shifted is not None:
        char = shifted
        if len(keysym) == 1:
            keysym = char
    return (keysym, char)


_tk_shim = None


def tk_shim():
    """tkinter シム本体を返す。

    PySide6 シムは tkinter シムの _Raster / _text_size 等を再利用する
    が、tkinter=native 設定時は `import tkinter` が本家パッケージに
    解決され内部 API が無い。その場合はシムファイルを直接読む
    （sys.modules['tkinter'] は差し替えない）。
    """
    global _tk_shim
    if _tk_shim is not None:
        return _tk_shim
    import tkinter as _tk

    if hasattr(_tk, "_text_size"):
        _tk_shim = _tk
        return _tk_shim
    import importlib.util
    import sys

    spec = importlib.util.spec_from_file_location(
        "_avfs_tkinter_shim", "/avfs-shims/tkinter.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules.setdefault("_avfs_tkinter_shim", mod)
    spec.loader.exec_module(mod)
    _tk_shim = mod
    return _tk_shim
