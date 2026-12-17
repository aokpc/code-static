# 実行方法: python demos/python/tkinter_demo.py
# 本家 tkinter (code-static では Tcl/Tk が表示タブに出る)。
# ボタンでカウンタが増える。15秒で自動終了する。
import tkinter as tk


def main():
    root = tk.Tk()
    root.title("tkinter demo")
    count = 0
    label = tk.Label(root, text="count: 0", font=("", 16))
    label.pack(padx=24, pady=12)

    def increment():
        nonlocal count
        count += 1
        label.config(text=f"count: {count}")
        print(f"clicked: {count}")

    tk.Button(root, text="click me", command=increment).pack(pady=6)
    tk.Button(root, text="close", command=root.destroy).pack(pady=6)
    root.after(15000, root.destroy)  # 自動終了タイマー
    print("tkinter window opened (auto-close in 15s)")
    root.mainloop()
    print("DEMO_OK tkinter")


if __name__ == "__main__":
    main()
