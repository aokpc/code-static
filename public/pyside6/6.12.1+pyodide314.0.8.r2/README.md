# pyside6-pyodide-gpl 6.12.1+pyodide314.0.8.r2

PySide6 (QtCore / QtGui / QtWidgets、Qt 6.12.1) を Pyodide 314.0.8
向け side module として分離配布するパッケージ。**GPL-3.0-only**
(`LICENSE` 全文、`NOTICE.md` 著作権表示)。日本語フォント
(Noto Sans CJK JP / Mono JP サブセット 4 面、OFL-1.1) は
wheel へ同梱済みで、ホスト側のフォント配置は不要。

code-static 本体とは分離配置であり、本体は設定
`code-static.runtime.python.pyside6=native` をユーザーが明示した場合に
だけ、ここの `manifest.json` (SHA-256 pin 照合) と wheel を取得して
有効化する。既定は自前シムで、取得は行わない。

- `manifest.json`: 版・wheel の URL/SHA-256/サイズ・対応ソース名
- `pyside6-loader.mjs`: 有効化ローダー (取得・照合・展開)
- `pyside6_pyodide_gpl-...r2-...whl`: wheel 本体 (13,392,266 B)
- `corresponding-source/`: GPLv3 対応ソース (下記 README 参照)

対応ソース tarball (73,811,272 B) はホスティングの 1 ファイル
上限のため 20MB ずつ分割配置している。結合手順と結合後
SHA-256 は `corresponding-source/README.md` にある。
