"""互換用エイリアス。表示系は cv2_imshow を使うこと。

    import cv2_imshow

import 時に実 cv2 が導入済みなら、cv2.imshow / waitKey 等の
highgui 系関数を cv2_imshow の実装へ自動で書き換える。
"""

from cv2_imshow import *  # noqa: F401,F403
from cv2_imshow import __all__  # noqa: F401
