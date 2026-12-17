# 実行方法: python demos/python/cv2_imshow_demo.py
# code-static では実 OpenCV (cv2) 不要。表示専用の cv2_imshow を使う。
# numpy があれば配列、無ければ bytes + shape で同じグラデーションを渡す。
# キーを押すか約3秒経つと終了する。

WIDTH, HEIGHT = 320, 240


def make_gradient():
    """横=B、縦=G、斜め=R のグラデーション (BGR) を作る。"""
    try:
        import numpy as np
    except ImportError:
        # numpy 無し: 依存を避けて bytes で作る (shape 指定で渡す)。
        raw = bytearray()
        for y in range(HEIGHT):
            for x in range(WIDTH):
                raw += bytes((
                    x * 255 // (WIDTH - 1),                    # B
                    y * 255 // (HEIGHT - 1),                   # G
                    (x + y) * 255 // (WIDTH + HEIGHT - 2),     # R
                ))
        return bytes(raw), (HEIGHT, WIDTH, 3)
    img = np.zeros((HEIGHT, WIDTH, 3), dtype=np.uint8)
    img[:, :, 0] = np.linspace(0, 255, WIDTH, dtype=np.uint8)          # B
    img[:, :, 1] = np.linspace(0, 255, HEIGHT, dtype=np.uint8)[:, None]  # G
    img[:, :, 2] = ((np.arange(WIDTH)[None, :] + np.arange(HEIGHT)[:, None])
                    * 255 // (WIDTH + HEIGHT - 2)).astype(np.uint8)    # R
    return img, None


def main():
    from cv2_imshow import imshow, waitKey, destroyAllWindows

    img, shape = make_gradient()
    if shape is None:
        imshow("gradient", img)
    else:
        imshow("gradient", img, shape=shape)
    print("gradient shown: press any key (auto-close in 3s)")
    key = waitKey(3000)  # ミリ秒。キー無しなら -1
    destroyAllWindows()
    print(f"waitKey -> {key}")
    print("DEMO_OK cv2_imshow")


if __name__ == "__main__":
    main()
