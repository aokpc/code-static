# サーボスライダーデモ (Python側)
#
# tkinterのスライダー (0〜180) を動かすと、シリアルで角度を送って
# Arduinoのサーボを動かす。Arduinoからの "ANGLE <角度>" 返答を
# 現在の角度として表示する。
#
# 接続先は起動引数かウィンドウ上部の切り替えで選ぶ。既定はsim。
#   python servo_slider.py              # シミュレータ (arduinosim://)
#   python servo_slider.py --real       # 実Arduino (ポート選択ピッカー)
#   python servo_slider.py --port webserial:0   # 許可済み実ポート
# simの場合は先に servo_slider.ino をエミュレータで実行しておくこと
# (未実行だと接続に失敗する)。実機は9600bpsで、開いた直後に
# Arduinoがリセットされるため、READYを待ってから角度を送る。
#
# 動作確認用: --auto 30,150,90 でスライダーを自動で動かし、
# 返答が一致したら DEMO_OK を出して終了する。
import argparse
import tkinter as tk

BAUDRATE = 9600
SIM_PORT = "arduinosim://"
REAL_PORT = "webserial"  # ピッカーで選ぶ。許可済みは webserial:<番号>


class ServoApp:
    def __init__(self, root, initial_port, auto_angles):
        self.root = root
        self.ser = None
        self.rx_buffer = b""
        self.send_after = None
        self.auto_angles = list(auto_angles)
        self.auto_index = 0
        root.title("servo slider")

        # 接続先の切り替え (sim / 実Arduino)
        self.mode = tk.StringVar(
            value="sim" if initial_port == SIM_PORT else "real"
        )
        self.port = tk.StringVar(value=initial_port)
        top = tk.Frame(root)
        top.pack(fill="x", padx=12, pady=(10, 0))
        tk.Radiobutton(
            top, text="sim", variable=self.mode, value="sim",
            command=self.on_mode_change,
        ).pack(side="left")
        tk.Radiobutton(
            top, text="実Arduino", variable=self.mode, value="real",
            command=self.on_mode_change,
        ).pack(side="left")
        self.port_entry = tk.Entry(top, textvariable=self.port, width=18)
        self.port_entry.pack(side="left", padx=6)
        tk.Button(top, text="接続", command=self.connect).pack(side="left")

        self.status = tk.Label(root, text="未接続", anchor="w")
        self.status.pack(fill="x", padx=12, pady=(6, 0))

        self.angle = tk.IntVar(value=90)
        self.slider = tk.Scale(
            root, from_=0, to=180, orient="horizontal", length=360,
            variable=self.angle, command=self.on_slider,
        )
        self.slider.pack(padx=12, pady=6)
        self.angle_label = tk.Label(root, text="角度: 90 (返答待ち)")
        self.angle_label.pack(pady=(0, 10))

        root.protocol("WM_DELETE_WINDOW", self.close)
        self.root.after(100, self.poll_events)
        self.connect()

    # --- 接続 ---------------------------------------------------------
    def on_mode_change(self):
        self.port.set(SIM_PORT if self.mode.get() == "sim" else REAL_PORT)

    def connect(self):
        self.disconnect()
        port = self.port.get().strip()
        self.status.config(text=f"接続中: {port}")
        self.root.update_idletasks()
        import serial

        try:
            if port == SIM_PORT:
                self.ser = serial.serial_for_url(port, timeout=0)
            else:
                # 実機はポート選択ピッカーの間UIが止まる (通知をクリック)
                self.ser = serial.Serial(port, BAUDRATE, timeout=0)
        except Exception as err:  # noqa: BLE001 - 表示して終わる
            self.ser = None
            self.status.config(text=f"接続失敗: {port}: {err}")
            print(f"接続失敗: {port}: {err}", flush=True)
            if self.auto_angles:
                print("DEMO_NG connect", flush=True)
                self.root.after(100, self.close)
            return
        self.rx_buffer = b""
        self.status.config(text=f"接続中: {port}")
        print(f"connected: {port}", flush=True)
        if port == SIM_PORT:
            # simはリセットしないので即送る
            self.send_angle()
            self.schedule_auto()
        # 実機はREADY受信後に送る (リセット待ち)

    def disconnect(self):
        if self.ser is not None:
            try:
                self.ser.close()
            except Exception:  # noqa: BLE001
                pass
            self.ser = None

    # --- 送信 ---------------------------------------------------------
    def on_slider(self, _value):
        self.angle_label.config(text=f"角度: {self.angle.get()}")
        # ドラッグ中の連続送信を間引く
        if self.send_after is not None:
            self.root.after_cancel(self.send_after)
        self.send_after = self.root.after(30, self.send_angle)

    def send_angle(self):
        self.send_after = None
        if self.ser is None:
            return
        try:
            self.ser.write(f"{self.angle.get()}\n".encode())
        except Exception as err:  # noqa: BLE001
            self.status.config(text=f"送信失敗: {err}")

    # --- 受信・状態 ---------------------------------------------------
    def poll_events(self):
        if self.ser is not None:
            try:
                waiting = self.ser.in_waiting
                if waiting:
                    self.rx_buffer += self.ser.read(waiting)
                    while b"\n" in self.rx_buffer:
                        raw, self.rx_buffer = self.rx_buffer.split(b"\n", 1)
                        self.on_line(
                            raw.decode("utf-8", "replace").strip()
                        )
            except Exception as err:  # noqa: BLE001 - 切断表示
                self.status.config(text=f"受信失敗: {err}")
                self.disconnect()
        self.root.after(100, self.poll_events)

    def on_line(self, line):
        print(f"recv: {line}", flush=True)
        parts = line.split()
        if len(parts) == 2 and parts[0] in ("READY", "ANGLE"):
            try:
                angle = int(parts[1])
            except ValueError:
                return
            self.angle_label.config(text=f"角度: {angle} (Arduino返答)")
            if parts[0] == "READY":
                # 実機のリセット完了。現在のスライダー値を送る
                self.send_angle()
                self.schedule_auto()
            elif self.auto_angles:
                expected = self.auto_angles[self.auto_index]
                if angle == expected:
                    self.auto_index += 1
                    if self.auto_index >= len(self.auto_angles):
                        print("DEMO_OK servo_slider", flush=True)
                        self.close()
                    else:
                        self.schedule_auto()

    def schedule_auto(self):
        if not self.auto_angles or self.auto_index >= len(self.auto_angles):
            return
        target = self.auto_angles[self.auto_index]

        def move():
            self.slider.set(target)
            self.on_slider(str(target))

        self.root.after(800, move)

    def close(self):
        self.disconnect()
        self.root.destroy()


def main():
    parser = argparse.ArgumentParser(description="サーボスライダーデモ")
    parser.add_argument(
        "--port", default=None,
        help="接続先 (既定 arduinosim://。実機は webserial / webserial:<番号>)",
    )
    parser.add_argument(
        "--real", action="store_true",
        help="実Arduinoへ接続する (ポート選択ピッカー)",
    )
    parser.add_argument(
        "--auto", default=None,
        help="動作確認用。角度をカンマ区切りで自動送信し、返答一致で終了",
    )
    args = parser.parse_args()
    port = args.port or (REAL_PORT if args.real else SIM_PORT)
    auto = (
        [int(v) for v in args.auto.split(",") if v.strip()]
        if args.auto else []
    )
    print(f"servo_slider: port={port} auto={auto}", flush=True)
    root = tk.Tk()
    ServoApp(root, port, auto)
    root.mainloop()


if __name__ == "__main__":
    main()
