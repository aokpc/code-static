"""実 OpenCV に imshow 系を後付けするモジュール（互換用）。

使い方:

    from opencv_imshow import imshow   # import 時に実 cv2 をパッチ
    import cv2
    img = cv2.rectangle(...)           # 画像処理は実 OpenCV
    imshow("win", img)                 # 表示は Wayland シム
    cv2.imshow("win", img)             # こちらもパッチ済みで表示できる
    cv2.waitKey(0)

現在は `import cv2` 自体が、実 OpenCV が pip で入っていれば
highgui 系をシム実装へ差し替えた合成モジュールになるため、この
モジュールは互換用に残している。実 cv2 が無い環境では
ImportError になる（シム単体で表示したい場合は従来どおり
`import cv2` でシムを使う）。
"""

import cv2 as _cv2

# cv2 シムの未実装応答（__getattr__）に吸われないよう実体で判定
if getattr(_cv2, "_avfs_real_cv2", None) is None:
    raise ImportError(
        "opencv_imshow: real OpenCV is not installed. "
        "Run: pip install opencv-python")

cv2 = _cv2
imshow = _cv2.imshow
waitKey = _cv2.waitKey
waitKeyEx = _cv2.waitKeyEx
namedWindow = _cv2.namedWindow
destroyWindow = _cv2.destroyWindow
destroyAllWindows = _cv2.destroyAllWindows
setMouseCallback = _cv2.setMouseCallback
createTrackbar = _cv2.createTrackbar
getTrackbarPos = _cv2.getTrackbarPos

__all__ = [
    "cv2", "imshow", "waitKey", "waitKeyEx", "namedWindow",
    "destroyWindow", "destroyAllWindows", "setMouseCallback",
]
