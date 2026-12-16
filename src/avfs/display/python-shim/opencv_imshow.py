"""実 OpenCV に imshow 系を後付けするモジュール。

使い方:

    from opencv_imshow import imshow   # import 時に実 cv2 をパッチ
    import cv2
    img = cv2.rectangle(...)           # 画像処理は実 OpenCV
    imshow("win", img)                 # 表示は Wayland シム
    cv2.imshow("win", img)             # こちらもパッチ済みで表示できる
    cv2.waitKey(0)

import 時に内部で実 cv2 を読み込み、highgui 系関数
（imshow / waitKey / waitKeyEx / namedWindow / destroyWindow /
destroyAllWindows / setMouseCallback / resizeWindow / moveWindow /
setWindowTitle / getWindowProperty）をシム実装へ差し替える。
実 cv2 の highgui は未実装ビルドのため、差し替えで初めて表示できる。

シム cv2.py が sys.path 先頭にある環境でも、実 cv2 を正しく
読み込めるよう一時的にシムのパスを外して import する。
実 cv2 が無い環境では ImportError になる（シム単体で表示したい
場合は従来どおり `import cv2` でシムを使う）。
"""

import importlib.util
import os
import sys

_PATCHED = [
    "imshow", "waitKey", "waitKeyEx", "namedWindow", "destroyWindow",
    "destroyAllWindows", "setMouseCallback", "resizeWindow",
    "moveWindow", "setWindowTitle", "getWindowProperty",
    "createTrackbar", "getTrackbarPos", "setTrackbarPos",
    "setTrackbarMax",
]


def _load_shim():
    """同ディレクトリの cv2.py（シム）を別名で読み込む。"""
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "cv2.py")
    spec = importlib.util.spec_from_file_location("_avfs_cv2_shim", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules["_avfs_cv2_shim"] = module
    spec.loader.exec_module(module)
    return module


def _load_real_cv2():
    """シムのパスを一時的に外して実 cv2 を読み込む。"""
    here = os.path.dirname(os.path.abspath(__file__))
    saved_path = list(sys.path)
    saved_module = sys.modules.pop("cv2", None)
    sys.path = [
        p for p in sys.path
        if os.path.abspath(p or os.getcwd()) != here
    ]
    try:
        import cv2 as real
    except BaseException:
        if saved_module is not None:
            sys.modules["cv2"] = saved_module
        raise
    finally:
        sys.path = saved_path
    return real


_shim = _load_shim()
cv2 = _load_real_cv2()

for _name in _PATCHED:
    if hasattr(_shim, _name):
        setattr(cv2, _name, getattr(_shim, _name))

imshow = _shim.imshow
waitKey = _shim.waitKey
waitKeyEx = _shim.waitKeyEx
namedWindow = _shim.namedWindow
destroyWindow = _shim.destroyWindow
destroyAllWindows = _shim.destroyAllWindows
setMouseCallback = _shim.setMouseCallback
createTrackbar = _shim.createTrackbar
getTrackbarPos = _shim.getTrackbarPos

__all__ = [
    "cv2", "imshow", "waitKey", "waitKeyEx", "namedWindow",
    "destroyWindow", "destroyAllWindows", "setMouseCallback",
]
