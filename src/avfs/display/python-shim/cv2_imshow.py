"""cv2.imshow / waitKey 互換の表示専用ライブラリ（cv2_imshow）。

実 OpenCV（`pip install opencv-python`）の cv2 とは競合しないよう、
表示系だけを別モジュールとして提供する。import 時に実 cv2 が
導入済みなら、cv2 の highgui 系関数をこちらの実装へ自動で
書き換えるため、通常の cv2.imshow / cv2.waitKey がそのまま使える:

    import cv2
    import cv2_imshow         # cv2.imshow 等を自動で書き換える
    img = cv2.cvtColor(...)   # 画像処理は実 OpenCV
    cv2.imshow("win", img)    # 表示は Wayland コンポジタ核
    cv2.waitKey(0)

書き換え対象は PATCHED_CV2_FUNCTIONS の15関数。元の関数は
original_cv2_functions へ退避し、restore_cv2() で戻せる。

実 OpenCV が無くても表示だけなら使える（画像処理関数は含まれない。
必要なら `pip install opencv-python`）。
入力は numpy 配列（shape/dtype/tobytes を持つもの）でも、
bytes / bytearray / array('B') + shape 指定でもよい:

    imshow("win", img)                       # numpy (h,w,3) BGR 等
    imshow("win", raw_bytes, shape=(h, w, 3))
    key = waitKey(0)

チャネル順は本物と同じ BGR / BGRA / グレースケール。dtype は uint8
前提（それ以外は 0-255 へクリップ変換を試みる）。
"""

import _avfs_display as _disp

__version__ = "0.0.0-avfs-shim"

# 定数（本物の値に合わせる）
WINDOW_NORMAL = 0
WINDOW_AUTOSIZE = 1
WINDOW_FREERATIO = 0x00000100
WINDOW_KEEPRATIO = 0x00000000
WINDOW_GUI_EXPANDED = 0x00000000
WINDOW_GUI_NORMAL = 0x00000010
WND_PROP_FULLSCREEN = 0
WND_PROP_AUTOSIZE = 1
WND_PROP_ASPECT_RATIO = 2
WND_PROP_OPENGL = 3
WND_PROP_VISIBLE = 4
WND_PROP_TOPMOST = 5
EVENT_MOUSEMOVE = 0
EVENT_LBUTTONDOWN = 1
EVENT_RBUTTONDOWN = 2
EVENT_MBUTTONDOWN = 3
EVENT_LBUTTONUP = 4
EVENT_RBUTTONUP = 5
EVENT_MBUTTONUP = 6
EVENT_LBUTTONDBLCLK = 7
EVENT_RBUTTONDBLCLK = 8
EVENT_MBUTTONDBLCLK = 9
EVENT_MOUSEWHEEL = 10
EVENT_MOUSEHWHEEL = 11
EVENT_FLAG_LBUTTON = 1
EVENT_FLAG_RBUTTON = 2
EVENT_FLAG_MBUTTON = 4
EVENT_FLAG_CTRLKEY = 8
EVENT_FLAG_SHIFTKEY = 16
EVENT_FLAG_ALTKEY = 32

_windows = {}  # name -> {win_id, width, height, mouse_cb, mouse_param,
#                flags, trackbars, last_bgra, disp_w, disp_h}
_TRACKBAR_H = 28
_pending_keys = []  # waitKey 以外で受けたキー（次の waitKey で返す）


def _to_bgra(img, shape):
    """入力を (width, height, BGRA bytes) に変換する。"""
    if shape is None:
        shape = getattr(img, "shape", None)
    if shape is None:
        raise TypeError(
            "imshow: shape unknown; pass a numpy array or shape=(h, w[, c])")
    shape = tuple(int(s) for s in shape)
    if len(shape) == 2:
        height, width = shape
        channels = 1
    elif len(shape) == 3:
        height, width, channels = shape
    else:
        raise ValueError(f"imshow: unsupported shape {shape}")
    if channels not in (1, 3, 4):
        raise ValueError(f"imshow: unsupported channel count {channels}")

    dtype = getattr(img, "dtype", None)
    if dtype is not None and str(dtype) != "uint8":
        # float 等は 0-255 クリップで uint8 化を試みる（numpy 前提）
        try:
            import numpy as _np
            img = _np.clip(img, 0, 255).astype(_np.uint8)
        except Exception:
            raise TypeError(f"imshow: unsupported dtype {dtype}") from None

    if hasattr(img, "tobytes"):
        # numpy 配列。非連続でも tobytes は C 順で詰める
        raw = img.tobytes()
    else:
        raw = bytes(img)
    expected = width * height * channels
    if len(raw) != expected:
        raise ValueError(
            f"imshow: data size {len(raw)} != {expected} for shape {shape}")

    pixels = width * height
    bgra = bytearray(pixels * 4)
    if channels == 4:
        bgra[:] = raw
    elif channels == 3:
        bgra[0::4] = raw[0::3]
        bgra[1::4] = raw[1::3]
        bgra[2::4] = raw[2::3]
        bgra[3::4] = b"\xff" * pixels
    else:
        bgra[0::4] = raw
        bgra[1::4] = raw
        bgra[2::4] = raw
        bgra[3::4] = b"\xff" * pixels
    return width, height, bytes(bgra)


def namedWindow(winname, flags=WINDOW_AUTOSIZE):
    if winname not in _windows:
        _windows[winname] = {"win_id": None, "width": 0, "height": 0,
                             "mouse_cb": None, "mouse_param": None,
                             "flags": flags, "trackbars": [],
                             "last_bgra": None, "disp_w": 0, "disp_h": 0}
    else:
        _windows[winname]["flags"] = flags


def _win_total_h(win):
    return win["disp_h"] + _TRACKBAR_H * len(win["trackbars"])


def _redraw(winname):
    """最後の画像＋トラックバーを合成して描く。"""
    win = _windows[winname]
    if win["win_id"] is None or win["last_bgra"] is None:
        return
    dw, dh = win["disp_w"], win["disp_h"]
    total_h = _win_total_h(win)
    _disp.resize_window(win["win_id"], dw, total_h)
    # 画像を disp サイズへ最近傍スケール（リサイズ追従）
    sw, sh, src = win["width"], win["height"], win["last_bgra"]
    if (dw, dh) == (sw, sh):
        img = src
    else:
        out = bytearray(dw * dh * 4)
        for y in range(dh):
            sy = min(y * sh // dh, sh - 1)
            for x in range(dw):
                sx = min(x * sw // dw, sw - 1)
                i = (sy * sw + sx) * 4
                j = (y * dw + x) * 4
                out[j:j + 4] = src[i:i + 4]
        img = out
    if not win["trackbars"]:
        _disp.draw_window(win["win_id"], img, dw, total_h)
        return
    frame = bytearray(dw * total_h * 4)
    frame[:len(img)] = img
    # トラックバー領域（自前矩形描画。ラベル文字は出さない）
    def _fill(x, y, w, h, color):
        r, g, b = color
        row = bytes((b, g, r, 255)) * max(w, 0)
        for yy in range(max(y, 0), min(y + h, total_h)):
            i = (yy * dw + max(x, 0)) * 4
            frame[i:i + len(row)] = row
    _fill(0, dh, dw, total_h - dh, (60, 60, 60))
    for idx, tb in enumerate(win["trackbars"]):
        y0 = dh + idx * _TRACKBAR_H
        track_x, track_w = 10, max(dw - 20, 10)
        tb["_track_x"], tb["_track_w"] = track_x, track_w
        _fill(track_x, y0 + 12, track_w, 4, (160, 160, 160))
        if tb["count"] > 0:
            knob = track_x + track_w * tb["value"] // tb["count"]
        else:
            knob = track_x
        _fill(knob - 4, y0 + 6, 8, 16, (240, 240, 240))
    _disp.draw_window(win["win_id"], frame, dw, total_h)


def createTrackbar(trackbarname, winname, value, count, onChange=None):
    namedWindow(winname)
    win = _windows[winname]
    for tb in win["trackbars"]:
        if tb["name"] == trackbarname:
            tb.update(value=int(value), count=int(count), cb=onChange)
            _redraw(winname)
            return
    win["trackbars"].append(
        {"name": str(trackbarname), "value": int(value),
         "count": int(count), "cb": onChange,
         "_track_x": 0, "_track_w": 1})
    _redraw(winname)


def getTrackbarPos(trackbarname, winname):
    win = _windows.get(winname)
    if win is not None:
        for tb in win["trackbars"]:
            if tb["name"] == trackbarname:
                return tb["value"]
    return -1


def setTrackbarPos(trackbarname, winname, pos):
    win = _windows.get(winname)
    if win is not None:
        for tb in win["trackbars"]:
            if tb["name"] == trackbarname:
                tb["value"] = max(0, min(int(pos), tb["count"]))
                _redraw(winname)
                if tb["cb"] is not None:
                    tb["cb"](tb["value"])
                return


def setTrackbarMax(trackbarname, winname, maxval):
    win = _windows.get(winname)
    if win is not None:
        for tb in win["trackbars"]:
            if tb["name"] == trackbarname:
                tb["count"] = int(maxval)
                _redraw(winname)
                return


def imshow(winname, img, shape=None):
    width, height, bgra = _to_bgra(img, shape)
    win = _windows.get(winname)
    if win is None:
        namedWindow(winname)
        win = _windows[winname]
    win["width"], win["height"] = width, height
    win["last_bgra"] = bgra
    if win["win_id"] is None:
        win["disp_w"], win["disp_h"] = width, height
        win["win_id"] = _disp.create_window(
            width, _win_total_h(win), winname)
    elif win["flags"] == WINDOW_AUTOSIZE:
        win["disp_w"], win["disp_h"] = width, height
    _redraw(winname)
    # 溜まっている入力を捌く（マウス callback とキー先読み）
    _drain_events(0)


def setMouseCallback(winname, callback, param=None):
    namedWindow(winname)
    _windows[winname]["mouse_cb"] = callback
    _windows[winname]["mouse_param"] = param


def _win_name(win_id):
    for name, win in _windows.items():
        if win["win_id"] == win_id:
            return name
    return None


_BUTTON_EVENT = {
    (0x110, 1): EVENT_LBUTTONDOWN, (0x110, 0): EVENT_LBUTTONUP,
    (0x111, 1): EVENT_RBUTTONDOWN, (0x111, 0): EVENT_RBUTTONUP,
    (0x112, 1): EVENT_MBUTTONDOWN, (0x112, 0): EVENT_MBUTTONUP,
}


def _dispatch(ev):
    """イベントを処理し、キーコードがあれば返す。"""
    kind = ev.get("type")
    if kind == "key" and ev.get("state") == 1:
        keysym, char = _disp.decode_key(ev["key"], ev.get("modifiers", 0))
        if char is not None:
            return ord(char)
        # 特殊キーは本物の highgui に近い値を返す
        special = {"Escape": 27, "Return": 13, "BackSpace": 8,
                   "Tab": 9, "space": 32}
        if keysym in special:
            return special[keysym]
        return int(ev["key"]) + 0x100000  # waitKeyEx 相当の区別用
    if kind == "configure":
        name = _win_name(ev.get("win"))
        if name is not None:
            win = _windows[name]
            if win["flags"] != WINDOW_AUTOSIZE:
                # WINDOW_NORMAL: ウィンドウ寸法へ画像を追従させる
                win["disp_w"] = int(ev["width"])
                win["disp_h"] = max(
                    int(ev["height"]) - _TRACKBAR_H * len(win["trackbars"]),
                    1)
                _redraw(name)
        return None
    if kind in ("button", "motion", "axis"):
        name = _win_name(ev.get("win"))
        if name is None:
            return None
        win = _windows[name]
        x, y = int(ev.get("x", 0)), int(ev.get("y", 0))
        # トラックバー領域のクリック/ドラッグ
        if win["trackbars"] and y >= win["disp_h"] and kind != "axis":
            idx = (y - win["disp_h"]) // _TRACKBAR_H
            if idx < len(win["trackbars"]) and (
                    kind == "motion" or ev.get("state") == 1):
                tb = win["trackbars"][idx]
                if kind == "motion" and not win.get("_tb_drag"):
                    return None
                win["_tb_drag"] = ev.get("state") == 1 or kind == "motion"
                if tb["_track_w"] > 0 and tb["count"] > 0:
                    pos = (x - tb["_track_x"]) * tb["count"] // \
                        tb["_track_w"]
                    pos = max(0, min(pos, tb["count"]))
                    if pos != tb["value"]:
                        tb["value"] = pos
                        _redraw(name)
                        if tb["cb"] is not None:
                            tb["cb"](pos)
            return None
        if kind == "button" and ev.get("state") == 0:
            win["_tb_drag"] = False
        cb = win["mouse_cb"]
        if cb is None:
            return None
        # 表示寸法から画像座標へ戻す
        if win["disp_w"] and win["disp_h"]:
            x = x * win["width"] // win["disp_w"]
            y = y * win["height"] // win["disp_h"]
        if kind == "motion":
            cb(EVENT_MOUSEMOVE, x, y, 0, win["mouse_param"])
        elif kind == "button":
            event = _BUTTON_EVENT.get((ev["button"], ev["state"]))
            if event is not None:
                cb(event, x, y, 0, win["mouse_param"])
        else:
            delta = int(-ev.get("value", 0) * 120)
            cb(EVENT_MOUSEWHEEL, x, y, delta << 16, win["mouse_param"])
    return None


def _drain_events(timeout_ms):
    for ev in _disp.poll_events(timeout_ms):
        code = _dispatch(ev)
        if code is not None:
            _pending_keys.append(code)


def waitKey(delay=0):
    """キー入力を待つ。delay<=0 は無期限、>0 はミリ秒。無ければ -1。"""
    import time
    if _pending_keys:
        return _pending_keys.pop(0)
    deadline = None if delay is None or delay <= 0 \
        else time.monotonic() + delay / 1000.0
    while True:
        if deadline is None:
            timeout = -1
        else:
            # 切り捨てると waitKey(1) の残り 0.9ms が 0 になり即 return
            # してしまう（実測 0.005ms）。切り上げて最低 1ms 待つ。
            import math
            remain = math.ceil((deadline - time.monotonic()) * 1000)
            if remain <= 0:
                return -1
            timeout = remain
        for ev in _disp.poll_events(timeout):
            code = _dispatch(ev)
            if code is not None:
                return code
        if deadline is not None and time.monotonic() >= deadline:
            return -1


def waitKeyEx(delay=0):
    return waitKey(delay)


def destroyWindow(winname):
    win = _windows.pop(winname, None)
    if win is not None and win["win_id"] is not None:
        _disp.destroy_window(win["win_id"])


def destroyAllWindows():
    for winname in list(_windows):
        destroyWindow(winname)


def resizeWindow(winname, width, height):
    win = _windows.get(winname)
    if win is not None and win["win_id"] is not None:
        win["disp_w"], win["disp_h"] = int(width), int(height)
        _redraw(winname)


def moveWindow(winname, x, y):
    pass  # 配置はコンポジタ側カスケード任せ


def setWindowTitle(winname, title):
    win = _windows.get(winname)
    if win is not None and win["win_id"] is not None:
        _disp.set_title(win["win_id"], title)


def getWindowProperty(winname, prop_id):
    win = _windows.get(winname)
    if prop_id == WND_PROP_VISIBLE:
        return 1.0 if win is not None and win["win_id"] is not None else 0.0
    return -1.0

# import 時に実 cv2 へ自動で書き換える highgui 系関数の一覧。
# cv2_imshow が実装する表示系だけを対象とし、画像処理関数は触らない。
PATCHED_CV2_FUNCTIONS: tuple = (
    "imshow", "waitKey", "waitKeyEx", "namedWindow", "destroyWindow",
    "destroyAllWindows", "setMouseCallback", "resizeWindow",
    "moveWindow", "setWindowTitle", "getWindowProperty",
    "createTrackbar", "getTrackbarPos", "setTrackbarPos",
    "setTrackbarMax",
)

# 書き換え前の実 cv2 関数。属性が無かった場合はキー自体を持たない。
original_cv2_functions: dict = {}
_patched_cv2_module = None
_MISSING = object()


def patch_cv2(cv2_module=None):
    """実 cv2 の highgui 系関数を cv2_imshow の実装へ書き換える。

    cv2_module 省略時は import cv2 を試みる。未導入なら False を返し、
    cv2_imshow 単体表示はそのまま使える。元の関数は
    original_cv2_functions と cv2.__avfs_original_highgui__ へ退避する。
    """
    global _patched_cv2_module
    if cv2_module is None:
        try:
            import cv2 as cv2_module
        except ModuleNotFoundError:
            return False
    if _patched_cv2_module is cv2_module and all(
            getattr(cv2_module, name, None) is globals()[name]
            for name in PATCHED_CV2_FUNCTIONS):
        return True
    if _patched_cv2_module is not None and \
            _patched_cv2_module is not cv2_module:
        restore_cv2()
    originals = {}
    for name in PATCHED_CV2_FUNCTIONS:
        original = getattr(cv2_module, name, _MISSING)
        # 既にシム実装へ差し替わっている場合は退避済みの元関数を保つ
        if original is globals()[name] and name in original_cv2_functions:
            original = original_cv2_functions[name]
        if original is not _MISSING:
            originals[name] = original
        setattr(cv2_module, name, globals()[name])
    original_cv2_functions.clear()
    original_cv2_functions.update(originals)
    cv2_module.__avfs_original_highgui__ = dict(originals)
    cv2_module.__avfs_highgui_patched__ = True
    _patched_cv2_module = cv2_module
    return True


def restore_cv2(cv2_module=None):
    """patch_cv2() で書き換えた実 cv2 関数を元へ戻す。"""
    global _patched_cv2_module
    if cv2_module is None:
        cv2_module = _patched_cv2_module
    if cv2_module is None:
        return False
    originals = getattr(cv2_module, "__avfs_original_highgui__", None)
    if originals is None:
        if cv2_module is not _patched_cv2_module:
            return False
        originals = dict(original_cv2_functions)
    for name in PATCHED_CV2_FUNCTIONS:
        if name in originals:
            setattr(cv2_module, name, originals[name])
        elif getattr(cv2_module, name, None) is globals()[name]:
            delattr(cv2_module, name)
    for attr in ("__avfs_original_highgui__", "__avfs_highgui_patched__"):
        if hasattr(cv2_module, attr):
            delattr(cv2_module, attr)
    if cv2_module is _patched_cv2_module:
        _patched_cv2_module = None
        original_cv2_functions.clear()
    return True


def _patch_installed_cv2():
    """import 時の自動書き換え。実 cv2 未導入・読込失敗でも単体表示は残す。"""
    try:
        return patch_cv2()
    except Exception as exc:  # 実 cv2 の依存不足等。表示専用としては続行
        import sys
        print(
            "warning: 'cv2_imshow' could not patch real OpenCV "
            f"({type(exc).__name__}: {exc}); cv2_imshow display "
            "functions remain available",
            file=sys.stderr)
        return False


_patch_installed_cv2()

__all__ = [
    "imshow", "waitKey", "waitKeyEx", "namedWindow", "destroyWindow",
    "destroyAllWindows", "setMouseCallback", "resizeWindow",
    "moveWindow", "setWindowTitle", "getWindowProperty",
    "createTrackbar", "getTrackbarPos", "setTrackbarPos",
    "setTrackbarMax", "PATCHED_CV2_FUNCTIONS",
    "original_cv2_functions", "patch_cv2", "restore_cv2",
]
