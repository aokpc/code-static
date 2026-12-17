"""互換用エイリアス。表示系は cv2_imshow を使うこと。

    from cv2_imshow import imshow, waitKey

実 OpenCV の cv2 はパッチしない（競合回避のため表示系は
cv2_imshow へ分離した）。
"""

from cv2_imshow import *  # noqa: F401,F403
from cv2_imshow import __all__  # noqa: F401
