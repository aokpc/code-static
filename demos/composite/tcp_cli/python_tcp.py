# 実行方法:
#   サーバ: python demos/composite/tcp_cli/python_tcp.py listen [port]
#   クライアント: python demos/composite/tcp_cli/python_tcp.py connect [port] [message...]
# 例: listen 5000 / connect 5000 hello world
# listen は行ごとに "echo: ..." を返す。connect は message を1行送り、
# 応答を表示する (message 省略時は標準入力の行を送り続ける)。
import socket
import sys

HOST = "127.0.0.1"
DEFAULT_PORT = 5000


def listen(port):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((HOST, port))
    server.listen(5)
    print(f"listening on {HOST}:{port} (Ctrl+C to stop)", flush=True)
    try:
        while True:
            conn, addr = server.accept()
            print(f"connected from {addr}", flush=True)
            with conn, conn.makefile("rwb") as stream:
                for line in stream:
                    text = line.decode("utf-8", "replace").rstrip("\r\n")
                    print(f"recv: {text}", flush=True)
                    stream.write(f"echo: {text}\n".encode())
                    stream.flush()
            print(f"disconnected {addr}", flush=True)
    except KeyboardInterrupt:
        pass
    finally:
        server.close()
    print("DEMO_OK tcp_cli listen")


def connect(port, message):
    with socket.create_connection((HOST, port), timeout=10) as sock:
        stream = sock.makefile("rwb")
        lines = [message] if message else sys.stdin
        for line in lines:
            text = line.rstrip("\r\n")
            if not text and message:
                continue
            stream.write((text + "\n").encode())
            stream.flush()
            reply = stream.readline().decode("utf-8", "replace").rstrip("\r\n")
            print(f"sent: {text} / received: {reply}")
            if not reply:
                break
    print("DEMO_OK tcp_cli connect")


def main(argv):
    if len(argv) < 2 or argv[1] not in ("listen", "connect"):
        print("usage: python_tcp.py listen|connect [port] [message...]")
        return 2
    port = int(argv[2]) if len(argv) > 2 else DEFAULT_PORT
    if argv[1] == "listen":
        listen(port)
    else:
        connect(port, " ".join(argv[3:]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
