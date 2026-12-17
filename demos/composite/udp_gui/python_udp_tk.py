# 実行方法: python demos/composite/udp_gui/python_udp_tk.py
# UDP ポート 40000 のハブ兼 tkinter GUI。
# 受信メッセージをラベルに表示し、既知ピア全員へ "hub: ..." を
# ブロードキャスト返信する。相手側は node_udp_http.js 等。
# tkinter が無い環境ではコンソール版ハブとして動く (Ctrl+C で終了)。
import socket

HOST, PORT = "127.0.0.1", 40000


class UdpHub:
    def __init__(self):
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind((HOST, PORT))
        self.sock.setblocking(False)
        self.peers = set()
        self.received = 0

    def poll(self):
        """受信できたら (送信元, 本文) を返し、既知ピアへ返信する。"""
        try:
            data, addr = self.sock.recvfrom(4096)
        except BlockingIOError:
            return None
        self.peers.add(addr)
        self.received += 1
        text = data.decode("utf-8", "replace").strip()
        reply = f"hub: {text}".encode()
        for peer in list(self.peers):  # 既知ピアへブロードキャスト返信
            self.sock.sendto(reply, peer)
        return addr, text

    def close(self):
        self.sock.close()


def run_gui(hub):
    import tkinter as tk

    root = tk.Tk()
    root.title("UDP hub :40000")
    label = tk.Label(root, text="waiting for UDP on port 40000...", wraplength=420)
    label.pack(padx=24, pady=12)
    stats = tk.Label(root, text="received: 0 / peers: 0")
    stats.pack(pady=4)

    def tick():
        got = hub.poll()
        if got is not None:
            addr, text = got
            label.config(text=f"from {addr[0]}:{addr[1]}: {text}")
            stats.config(
                text=f"received: {hub.received} / peers: {len(hub.peers)}")
            print(f"recv {addr}: {text} -> broadcast to {len(hub.peers)} peer(s)")
        root.after(100, tick)  # GUI スレッドでポーリング (スレッド不要)

    tk.Button(root, text="close", command=root.destroy).pack(pady=8)
    print(f"UDP hub listening on {HOST}:{PORT} (GUI)")
    tick()
    try:
        root.mainloop()
    finally:
        hub.close()
    print("DEMO_OK udp_gui hub")


def run_console(hub):
    import time

    print(f"UDP hub listening on {HOST}:{PORT} (console, Ctrl+C to stop)")
    try:
        while True:
            got = hub.poll()
            if got is None:
                time.sleep(0.05)
            else:
                addr, text = got
                print(f"recv {addr}: {text} -> broadcast to {len(hub.peers)} peer(s)")
    except KeyboardInterrupt:
        pass
    finally:
        hub.close()
    print("DEMO_OK udp_gui hub")


def main():
    hub = UdpHub()
    try:
        import tkinter  # noqa: F401
    except ImportError:
        run_console(hub)
    else:
        run_gui(hub)


if __name__ == "__main__":
    main()
