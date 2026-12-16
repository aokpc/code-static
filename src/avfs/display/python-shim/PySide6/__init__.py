"""PySide6 互換シム（本物の Qt ではない）。

公式 PySide6 wasm wheel が存在せず Pyodide にも無いため
（docs/wayland.md 実測）、QtWidgets / QtCore / QtGui / QtQml /
QtQuick の最小サブセットを Wayland コンポジタ核の上に自前
ラスタライズで実装する。

    import sys
    from PySide6.QtWidgets import QApplication, QWidget, QPushButton, QVBoxLayout
    app = QApplication(sys.argv)
    win = QWidget()
    layout = QVBoxLayout(win)
    button = QPushButton("OK")
    button.clicked.connect(lambda: print("clicked"))
    layout.addWidget(button)
    win.show()
    sys.exit(app.exec())

含むもの: 基本ウィジェット、QBoxLayout（sizePolicy と最小/最大
サイズ制約）、スタイルシート最小、ダイアログ最小、モデル/ビュー
最小（QStandardItemModel / QListView / QTableView）、メニュー
（QMenuBar / QMenu / QMainWindow）、スクロール
（QScrollBar / QScrollArea）、タブ（QTabBar / QTabWidget）、
QThread（threading 協調実行シム接続、Signal の queued 配送と
moveToThread。JSPI 無し環境では start が RuntimeError）、
QML 宣言的サブセット（QQmlApplicationEngine。対応範囲は
QtQml.py 冒頭参照）。

テキストは tkinter シムと同じビットマップフォント。
ドラッグ&ドロップ、ツールバー/ドック、アニメーション等は無い。
QtQml.py / QtQuick.py も python.worker.js のシム設置リストに
含まれる。
"""

__version__ = "0.0.0-avfs-shim"
