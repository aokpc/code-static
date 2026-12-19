# 実行方法: python demos/composite/tkinter_qt/tk_main.py
# tkinter のボタンから subprocess で qt_child.py (PySide6) を起動する。
# PySide6 が無効な環境では子プロセス側に有効化案内が出る
# (設定 code-static.runtime.python.pyside6=native で有効化)。
import os
import subprocess
import sys
import tkinter as tk


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    child_path = os.path.join(here, "qt_child.py")
    root = tk.Tk()
    root.title("tkinter -> Qt")
    status = tk.Label(root, text="not launched yet")
    status.pack(padx=24, pady=12)
    children = []

    def launch():
        proc = subprocess.Popen([sys.executable, child_path])
        children.append(proc)
        status.config(text=f"launched qt_child.py (pid {proc.pid})")
        print(f"launched qt_child.py pid={proc.pid}")

    tk.Button(root, text="launch Qt child", command=launch).pack(pady=6)
    tk.Button(root, text="close", command=root.destroy).pack(pady=6)
    print("tkinter window opened; press 'launch Qt child'")
    root.mainloop()
    for proc in children:
        if proc.poll() is None:
            proc.terminate()
    print("DEMO_OK tkinter_qt (tk_main)")


if __name__ == "__main__":
    main()
