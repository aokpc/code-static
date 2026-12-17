# 実行方法: python demos/composite/tkinter_qt/qt_child.py
# (通常は tk_main.py のボタンから subprocess で起動される)
# PySide6 の子ウィンドウ。ボタンでカウンタ、15秒で自動終了。
# PySide6 無効時は import 時に有効化案内が出て止まる
# (設定 browser-ide.runtime.python.pyside6=native で有効化)。
import sys

from PySide6.QtCore import QTimer
from PySide6.QtWidgets import QApplication, QLabel, QPushButton, QVBoxLayout, QWidget


def main():
    app = QApplication(sys.argv)
    window = QWidget()
    window.setWindowTitle("Qt child (from tkinter)")
    label = QLabel("Qt child: count 0")
    button = QPushButton("click me")
    count = 0

    def increment():
        nonlocal count
        count += 1
        label.setText(f"Qt child: count {count}")
        print(f"qt_child clicked: {count}", flush=True)

    button.clicked.connect(increment)
    layout = QVBoxLayout(window)
    layout.addWidget(label)
    layout.addWidget(button)
    QTimer.singleShot(15000, app.quit)  # 自動終了タイマー
    window.show()
    print("qt_child window opened (auto-close in 15s)", flush=True)
    app.exec()
    print("DEMO_OK tkinter_qt (qt_child)", flush=True)


if __name__ == "__main__":
    main()
