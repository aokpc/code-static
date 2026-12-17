"""cv2.imshow / waitKey 互換シム＋実 OpenCV への GUI 上書き。

Wayland コンポジタ核の上に imshow 系だけを実装する。実 OpenCV が
pip で入っている場合（`pip install opencv-python`、Pyodide 公式
パッケージ）は末尾のマージ処理で実 cv2 を読み込み、画像処理関数
は実物・highgui 系だけシム実装という合成モジュールになる。入って
いない場合はシム単体（imshow 系のみ、画像処理関数は含まれない）。
入力は numpy 配列（shape/dtype/tobytes を持つもの）でも、
bytes / bytearray / array('B') + shape 指定でもよい:

    cv2.imshow("win", img)                       # numpy (h,w,3) BGR 等
    cv2.imshow("win", raw_bytes, shape=(h, w, 3))
    key = cv2.waitKey(0)

チャネル順は本物と同じ BGR / BGRA / グレースケール。dtype は uint8
前提（それ以外は 0-255 へクリップ変換を試みる）。
"""

import _avfs_display as _disp
from _avfs_unimplemented import module_unimplemented as _module_unimplemented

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
    # トラックバー領域（tkinter シムのラスタでラベル描画）
    try:
        import tkinter as _tk
        if getattr(_tk, "__version__", "") != "0.0.0-avfs-shim":
            raise ImportError
        raster = _tk._Raster(dw, _TRACKBAR_H * len(win["trackbars"]))
        raster.clear((60, 60, 60))
        for idx, tb in enumerate(win["trackbars"]):
            y0 = idx * _TRACKBAR_H
            label = f"{tb['name']} {tb['value']}"
            raster.text(6, y0 + 6, label, (255, 255, 255))
            label_w = _tk._text_size(label)[0] + 14
            track_x, track_w = label_w, max(dw - label_w - 10, 10)
            tb["_track_x"], tb["_track_w"] = track_x, track_w
            raster.fill_rect(track_x, y0 + 12, track_w, 4, (160, 160, 160))
            if tb["count"] > 0:
                knob = track_x + track_w * tb["value"] // tb["count"]
            else:
                knob = track_x
            raster.fill_rect(knob - 4, y0 + 6, 8, 16, (240, 240, 240))
        frame[len(img):] = raster.buf
    except Exception:
        pass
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


# --- 実 OpenCV（pip install opencv-python）との合成 ---
# シムは sys.path 先頭（/avfs-shims）に居るため、そのままだと実 cv2 を
# 隠してしまう。site-packages 等に実 cv2 があれば読み込み、公開属性を
# このモジュールへ取り込んだうえで highgui 系だけシム実装へ差し替える。
# 実 cv2 の highgui は未実装ビルドのため、差し替えで初めて表示できる。
# 実 cv2 が無い場合は何もしない（Pyodide の import フックが CDN から
# 自動取得を始めないよう、存在確認をしてから import する）。

_GUI_OVERRIDES = (
    "imshow", "waitKey", "waitKeyEx", "namedWindow", "destroyWindow",
    "destroyAllWindows", "setMouseCallback", "resizeWindow",
    "moveWindow", "setWindowTitle", "getWindowProperty",
    "createTrackbar", "getTrackbarPos", "setTrackbarPos",
    "setTrackbarMax",
)

_avfs_real_cv2 = None


def _find_real_cv2():
    """sys.path 上（シム自身のディレクトリを除く）に実 cv2 があるか。"""
    import os
    import sys
    here = os.path.dirname(os.path.abspath(__file__))
    for entry in sys.path:
        base = os.path.abspath(entry or os.getcwd())
        if base == here:
            continue
        if os.path.isfile(os.path.join(base, "cv2", "__init__.py")) or \
                os.path.isfile(os.path.join(base, "cv2.py")):
            return base
    return None


def _merge_real_cv2():
    global _avfs_real_cv2, __version__
    import os
    import sys
    # 既に実 cv2（または合成済みモジュール）が読み込まれていれば再利用
    existing = sys.modules.get("cv2")
    if existing is not None and existing is not sys.modules.get(__name__) \
            and "cvtColor" in vars(existing):
        real = existing
    else:
        if _find_real_cv2() is None:
            return
        here = os.path.dirname(os.path.abspath(__file__))
        saved_path = list(sys.path)
        saved_module = sys.modules.pop("cv2", None)
        sys.path = [
            p for p in sys.path
            if os.path.abspath(p or os.getcwd()) != here
        ]
        try:
            import cv2 as real
        except Exception as exc:  # 実 cv2 が壊れている場合はシム単体へ
            if saved_module is not None:
                sys.modules["cv2"] = saved_module
            print(
                f"warning: real OpenCV found but failed to load ({exc}); "
                "falling back to imshow shim only. "
                "Try: pip install -U opencv-python",
                file=sys.stderr)
            return
        finally:
            sys.path = saved_path
    _avfs_real_cv2 = real
    gui = {name: globals()[name] for name in _GUI_OVERRIDES}
    for name, value in vars(real).items():
        if name not in ("__name__", "__loader__", "__spec__"):
            globals()[name] = value
    # __path__ を実パッケージへ向け、cv2.data 等のサブモジュールも
    # 実物から解決できるようにする
    if hasattr(real, "__path__"):
        globals()["__path__"] = real.__path__
    globals().update(gui)
    # 実モジュール側も差し替え、cv2.cv2 経由等の参照と一致させる
    for name, value in gui.items():
        try:
            setattr(real, name, value)
        except Exception:
            pass
    if __name__ == "cv2":
        sys.modules["cv2"] = sys.modules[__name__]


_merge_real_cv2()

# 実 OpenCV が無い場合に未実装関数を警告 print + None で応答する。
# 実 OpenCV 合成時は実属性が globals に入るため __getattr__ へ来ない。
# リストに無い名前は AttributeError（hasattr 対策）。定数は、未実装
# 関数へ渡される前提で同じく警告関数を返す。
_UNIMPLEMENTED_FUNCS = frozenset({
    'Canny', 'CascadeClassifier', 'GaussianBlur', 'HoughCircles',
    'HoughLines', 'HoughLinesP', 'Laplacian', 'Sobel', 'Scharr',
    'VideoCapture', 'VideoWriter', 'absdiff', 'adaptiveThreshold',
    'addWeighted', 'approxPolyDP', 'arcLength', 'bilateralFilter',
    'bitwise_and', 'bitwise_not', 'bitwise_or', 'bitwise_xor', 'blur',
    'boundingRect', 'boxFilter', 'buildPyramid', 'calcHist',
    'calcOpticalFlowPyrLK', 'calibrateCamera', 'circle', 'contourArea',
    'convertScaleAbs', 'convexHull', 'cornerHarris', 'countNonZero',
    'createCLAHE', 'cvtColor', 'detailEnhance', 'dilate', 'drawContours',
    'edgePreservingFilter', 'ellipse', 'equalizeHist', 'erode',
    'estimateAffine2D', 'fastNlMeansDenoising', 'filter2D', 'findContours',
    'findHomography', 'fitLine', 'flip', 'getOptimalNewCameraMatrix',
    'getPerspectiveTransform', 'getRotationMatrix2D',
    'getStructuringElement', 'goodFeaturesToTrack', 'imdecode', 'imencode',
    'imread', 'imwrite', 'inRange', 'initUndistortRectifyMap', 'line',
    'matchTemplate', 'mean', 'meanStdDev', 'medianBlur', 'merge',
    'minAreaRect', 'minEnclosingCircle', 'minMaxLoc', 'moments',
    'morphologyEx', 'normalize', 'polylines', 'putText', 'pyrDown',
    'pyrUp', 'rectangle', 'remap', 'resize', 'rotate', 'seamlessClone',
    'sepFilter2D', 'solvePnP', 'split', 'stylization', 'threshold',
    'transpose', 'undistort', 'warpAffine', 'warpPerspective',
    'COLOR_BGR2GRAY', 'COLOR_BGR2HSV', 'COLOR_BGR2RGB', 'COLOR_GRAY2BGR',
    'COLOR_HSV2BGR', 'COLOR_RGB2BGR', 'COLOR_RGB2GRAY',
    'FONT_HERSHEY_SIMPLEX', 'IMREAD_COLOR', 'IMREAD_GRAYSCALE',
    'IMREAD_UNCHANGED', 'INTER_AREA', 'INTER_CUBIC', 'INTER_LINEAR',
    'LINE_AA', 'MORPH_CLOSE', 'MORPH_OPEN', 'RETR_EXTERNAL', 'RETR_TREE',
    'THRESH_BINARY', 'THRESH_BINARY_INV', 'THRESH_OTSU', 'CHAIN_APPROX_SIMPLE',
})
_UNIMPLEMENTED_CLASSES = frozenset({'CascadeClassifier'})


def __getattr__(name):
    return _module_unimplemented(
        __name__, _UNIMPLEMENTED_FUNCS - _UNIMPLEMENTED_CLASSES, name,
        classes=_UNIMPLEMENTED_CLASSES)
