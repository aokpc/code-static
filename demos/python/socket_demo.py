# 実行方法: python demos/python/socket_demo.py
# TCP echo を 1 プロセス内で自己完結させる (サーバはスレッド)。
# code-static では 127.0.0.1 の localhost ソケットが使える。
import socket
import threading


def echo_server(listener):
    conn, _addr = listener.accept()
    with conn:
        while True:
            data = conn.recv(4096)
            if not data:
                break
            conn.sendall(b"echo: " + data)


def main():
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))  # 空きポートを自動割当
    listener.listen(1)
    port = listener.getsockname()[1]
    thread = threading.Thread(target=echo_server, args=(listener,), daemon=True)
    thread.start()

    with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
        client.sendall(b"hello socket\n")
        reply = client.recv(4096)
    listener.close()
    thread.join(timeout=5)

    print(f"sent: hello socket / received: {reply.decode().strip()}")
    assert reply == b"echo: hello socket\n", reply
    print("DEMO_OK socket TCP echo")


if __name__ == "__main__":
    main()
