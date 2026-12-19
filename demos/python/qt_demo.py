# 実行方法: python demos/python/qt_demo.py
# PySide6 (QtWidgets) のデモ。ボタンでカウンタ、15秒で自動終了。
# 注意: code-static では PySide6 は既定で無効。無効のまま実行すると
# import 時に「設定 code-static.runtime.python.pyside6=native で
# 有効化してください」という案内が出て止まる (それが正常な案内)。
# 有効化後に再実行するとこのウィンドウが表示タブに出る。
import sys

from PySide6.QtCore import QTimer
from PySide6.QtWidgets import QApplication, QLabel, QPushButton, QVBoxLayout, QWidget


def main():
    app = QApplication(sys.argv)
    window = QWidget()
    window.setWindowTitle("PySide6 demo")
    label = QLabel("count: 0")
    button = QPushButton("click me")
    count = 0

    def increment():
        nonlocal count
        count += 1
        label.setText(f"count: {count}")
        print(f"clicked: {count}")

    button.clicked.connect(increment)
    layout = QVBoxLayout(window)
    layout.addWidget(label)
    layout.addWidget(button)
    QTimer.singleShot(15000, app.quit)  # 自動終了タイマー
    window.show()
    print("Qt window opened (auto-close in 15s)")
    app.exec()
    print("DEMO_OK PySide6")


if __name__ == "__main__":
    main()
