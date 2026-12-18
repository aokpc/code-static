# cv2_imshow（OpenCV 表示系）

画像表示は実 OpenCV と競合しないよう `cv2_imshow` ライブラリとして
分離提供する。表示だけなら pip 不要で単体で使え、実 OpenCV が
導入済みなら `cv2.imshow` 等もそのまま表示タブへ出るようになる。

## 使い方

表示のみ（pip 不要）:

```python
from cv2_imshow import imshow, waitKey, destroyAllWindows

# img は numpy 配列（HxWx3 BGR 等）や配列ライク
imshow("preview", img)
waitKey(0)          # キー入力まで待つ（>0 はミリ秒、無ければ -1）
destroyAllWindows()
```

画像処理も使う場合（実 OpenCV を入れる）:

```sh
pip install opencv-python
```

```python
import cv2
import cv2_imshow   # 実 cv2 の highgui 系を自動で書き換える

img = cv2.imread("photo.jpg")
gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
cv2.imshow("gray", gray)   # 表示タブへ出る
cv2.waitKey(0)
cv2.destroyAllWindows()
```

- `import cv2` は実 OpenCV（Pyodide 公式パッケージ
  opencv-python、約 11MB）に委ねる。未導入なら pip install と
  cv2_imshow 単体表示を案内してから例外を再送出する。
- 書き換えは import の順序によらない。先に `import cv2_imshow`
  しても内部で実 cv2 を読み込んで書き換える。
- `opencv_imshow` は互換エイリアス（実 cv2 のパッチはしない）。
- import 時の警告文面が、書き換え済み／未導入／表示専用の
  使い分けを案内する。

## code-static での実装方法

- 実体は表示専用シム `src/avfs/display/python-shim/cv2_imshow.py`。
  `imshow` は画像を BGRA へ変換して表示ブリッジ経由で表示タブの
  ウィンドウへ出し、`waitKey` はブリッジのキー入力を待つ。
  トラックバーは自前矩形描画（ラベル文字は出ない）。
- `import cv2_imshow` 時、実 cv2 が導入済みなら highgui 系 15 関数を
  cv2_imshow の実装へ自動で書き換える（`PATCHED_CV2_FUNCTIONS`）:
  imshow / waitKey / waitKeyEx / namedWindow / destroyWindow /
  destroyAllWindows / setMouseCallback / resizeWindow / moveWindow /
  setWindowTitle / getWindowProperty / createTrackbar /
  getTrackbarPos / setTrackbarPos / setTrackbarMax。
  画像処理関数は触らない。
- 元の関数は `cv2_imshow.original_cv2_functions` と
  `cv2.__avfs_original_highgui__` へ退避する。
  `cv2_imshow.restore_cv2()` で元へ戻せ、`cv2_imshow.patch_cv2()` で
  再 patch できる。二重 patch で退避済みの元関数を上書きしない。
- 実 cv2 未導入時は書き換え対象が無く、cv2_imshow 単体表示だけが
  使える。実 cv2 の読み込みに失敗した場合も警告のうえ単体表示を残す。
- 型スタブは `cv2_imshow.pyi`（シム本体と同所で生成）を avfs-files
  zip で実 FS `~/.local/avfs-files/python-shim/` へ展開し、実 path の
  まま Pyright へ供給する。実 cv2 の型は site-packages 側の実スタブが
  解決する。

## 制限

- cv2_imshow は表示専用。画像処理自体（`cvtColor`、`GaussianBlur`
  等）には実 OpenCV（`pip install opencv-python`）が必要。
  実 cv2 本来の `imshow` / `waitKey` はブラウザでは使えないため、
  表示は cv2_imshow（または書き換え後の `cv2.imshow`）を使う。
- 実 cv2 の import は数十秒級かかる場合がある（大きな .so の dlopen）。
- pip 完了直後の実行で、稀にパッケージが不可視になる競合がある
  （numpy/cv2 が名前空間扱いになる。QA 3 回中 1 回で観測）。
  次回実行では正常になる。大型パッケージの共有 FS コピー可視性
  レースと見られ、cv2_imshow 側の問題ではない。
- トラックバーのラベル文字は描画されない。
- 検証はヘッドレス Chrome（ローカル dist、実 CDN）での実 cv2 合成・
  表示・キー入力まで。Safari 実機は未検証。
