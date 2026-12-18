# 自動生成: scripts/gen-shim-stubs.py（手で編集しない）
# 組み込みシムの公開APIのみ。シム未対応のAPIは含まれない。

__version__: str
WINDOW_NORMAL: int
WINDOW_AUTOSIZE: int
WINDOW_FREERATIO: int
WINDOW_KEEPRATIO: int
WINDOW_GUI_EXPANDED: int
WINDOW_GUI_NORMAL: int
WND_PROP_FULLSCREEN: int
WND_PROP_AUTOSIZE: int
WND_PROP_ASPECT_RATIO: int
WND_PROP_OPENGL: int
WND_PROP_VISIBLE: int
WND_PROP_TOPMOST: int
EVENT_MOUSEMOVE: int
EVENT_LBUTTONDOWN: int
EVENT_RBUTTONDOWN: int
EVENT_MBUTTONDOWN: int
EVENT_LBUTTONUP: int
EVENT_RBUTTONUP: int
EVENT_MBUTTONUP: int
EVENT_LBUTTONDBLCLK: int
EVENT_RBUTTONDBLCLK: int
EVENT_MBUTTONDBLCLK: int
EVENT_MOUSEWHEEL: int
EVENT_MOUSEHWHEEL: int
EVENT_FLAG_LBUTTON: int
EVENT_FLAG_RBUTTON: int
EVENT_FLAG_MBUTTON: int
EVENT_FLAG_CTRLKEY: int
EVENT_FLAG_SHIFTKEY: int
EVENT_FLAG_ALTKEY: int
def namedWindow(winname, flags = WINDOW_AUTOSIZE): ...

def createTrackbar(trackbarname, winname, value, count, onChange = None): ...

def getTrackbarPos(trackbarname, winname): ...

def setTrackbarPos(trackbarname, winname, pos): ...

def setTrackbarMax(trackbarname, winname, maxval): ...

def imshow(winname, img, shape = None): ...

def setMouseCallback(winname, callback, param = None): ...

def waitKey(delay = 0): ...

def waitKeyEx(delay = 0): ...

def destroyWindow(winname): ...

def destroyAllWindows(): ...

def resizeWindow(winname, width, height): ...

def moveWindow(winname, x, y): ...

def setWindowTitle(winname, title): ...

def getWindowProperty(winname, prop_id): ...

PATCHED_CV2_FUNCTIONS: tuple

original_cv2_functions: dict

def patch_cv2(cv2_module = None): ...

def restore_cv2(cv2_module = None): ...
