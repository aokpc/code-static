"""SAB localhost TCP/UDP（src/net/sockets.js）への Python socket シム。

Pyodide 標準の socket は Emscripten ソケット依存で実通信できないため、
Worker が /avfs-shims へ設置し、表示チャネルの有無によらず実行ごとに
sys.modules['socket'] をこのシムへ差し替える（threading シムと同方式）。
JS ブリッジは builtins.__avfs_net_bridge__ に差し込まれる
（python.worker.js の makeNetBridge。net チャネル無し実行では
操作が ENOSYS になるが import と定数は使える）。

方式:
- ブロッキング操作は中核の nohang 系（accept({nohang}) /
  readAvailable / writeAvailable / recvAvailable）をポーリングする。
  中核のブロッキング read/accept を直接呼ぶと Worker 全体が止まり
  協調スレッド（threading シム）が進まないため。待機は、他スレッドが
  居れば協調 sleep（time.sleep は threading シムが差し替え済み）、
  単独スレッドならブリッジ waitMs（Atomics.wait）で 2ms 刻み。
  これにより settimeout / setblocking(False) もそのまま実装できる。
- bytes 変換は pyodide.ffi.to_js（送信）と JsProxy.to_py（受信）の
  バッファ一括コピー経路を使う。bytes(JsProxy) は要素単位変換で
  256KiB あたり約 200ms かかる（実測。_avfs_display.py と同じ理由）。
- エラーは中核の code 文字列を Linux errno へ変換して OSError
  （対応するサブクラス）で投げる。Pyodide の errno モジュールは
  WASI 番号（ECONNREFUSED=14 等）なので使わない。

制限:
- アドレスは 127.0.0.1 / localhost / 0.0.0.0 のみ。IPv6・DNS・
  外部接続は無い（未知ホスト名は gaierror、非 localhost IP は
  EADDRNOTAVAIL）。
- TCP bind は listen 時まで遅延する（中核に bind/listen 分離が無い）。
  そのため EADDRINUSE は listen で発生し、bind(('127.0.0.1', 0)) 直後の
  getsockname() はポート 0 を返す（listen 後は実ポート）。
- fileno() は常に -1（実 fd が無い）。select は専用シム
  （select.py）が readiness ポーリングで提供するが、selectors /
  asyncio の fd 前提経路は使えない。_socket（builtin）は差し替えない。
- 同時ソケット数はプロセスあたりスロット数（既定 8）まで。超過は
  EMFILE。accept / socketpair もスロットを消費する。
"""

import builtins
import enum
import io
import struct
import sys
import time

try:
    from pyodide.ffi import to_js as _to_js
except Exception:  # Pyodide 外（ホスト CPython での単体検証等）
    _to_js = None

__all__ = [
    "AF_INET", "AF_INET6", "AF_UNIX", "AF_UNSPEC",
    "SOCK_STREAM", "SOCK_DGRAM", "SOCK_RAW",
    "SOL_SOCKET", "SO_REUSEADDR", "SHUT_RD", "SHUT_WR", "SHUT_RDWR",
    "socket", "SocketType", "SocketIO", "error", "timeout", "gaierror",
    "AddressFamily", "SocketKind",
    "create_connection", "create_server", "socketpair",
    "gethostname", "gethostbyname", "gethostbyname_ex",
    "getaddrinfo", "getnameinfo",
    "inet_aton", "inet_ntoa", "inet_pton", "inet_ntop",
    "ntohs", "ntohl", "htons", "htonl",
    "getdefaulttimeout", "setdefaulttimeout", "has_ipv6",
]


class AddressFamily(enum.IntEnum):
    AF_UNSPEC = 0
    AF_UNIX = 1
    AF_INET = 2
    AF_INET6 = 10


class SocketKind(enum.IntEnum):
    SOCK_STREAM = 1
    SOCK_DGRAM = 2
    SOCK_RAW = 3
    SOCK_RDM = 4
    SOCK_SEQPACKET = 5
    SOCK_NONBLOCK = 2048
    SOCK_CLOEXEC = 524288


AF_UNSPEC = AddressFamily.AF_UNSPEC
AF_UNIX = AddressFamily.AF_UNIX
AF_INET = AddressFamily.AF_INET
AF_INET6 = AddressFamily.AF_INET6
SOCK_STREAM = SocketKind.SOCK_STREAM
SOCK_DGRAM = SocketKind.SOCK_DGRAM
SOCK_RAW = SocketKind.SOCK_RAW
SOCK_RDM = SocketKind.SOCK_RDM
SOCK_SEQPACKET = SocketKind.SOCK_SEQPACKET
SOCK_NONBLOCK = SocketKind.SOCK_NONBLOCK
SOCK_CLOEXEC = SocketKind.SOCK_CLOEXEC

IPPROTO_IP = 0
IPPROTO_TCP = 6
IPPROTO_UDP = 17
SOL_SOCKET = 1
SO_DEBUG = 1
SO_REUSEADDR = 2
SO_TYPE = 3
SO_ERROR = 4
SO_DONTROUTE = 5
SO_BROADCAST = 6
SO_SNDBUF = 7
SO_RCVBUF = 8
SO_KEEPALIVE = 9
SO_OOBINLINE = 10
SO_LINGER = 13
SO_REUSEPORT = 15
SO_RCVTIMEO = 20
SO_SNDTIMEO = 21
TCP_NODELAY = 1
TCP_KEEPIDLE = 4
TCP_KEEPINTVL = 5
TCP_KEEPCNT = 6

SHUT_RD = 0
SHUT_WR = 1
SHUT_RDWR = 2

MSG_OOB = 1
MSG_PEEK = 2
MSG_DONTROUTE = 4
MSG_DONTWAIT = 64
MSG_WAITALL = 256
MSG_NOSIGNAL = 16384

AI_PASSIVE = 1
AI_CANONNAME = 2
AI_NUMERICHOST = 4
AI_NUMERICSERV = 1024
NI_NUMERICHOST = 1
NI_NUMERICSERV = 2
EAI_NONAME = -2
EAI_ADDRFAMILY = -9

has_ipv6 = False

error = OSError
timeout = TimeoutError


class gaierror(OSError):
    pass


# 中核 code 文字列 -> Linux errno
_ERRNO = {
    "EPERM": 1, "ENOENT": 2, "EINTR": 4, "EIO": 5, "ENXIO": 6,
    "E2BIG": 7, "EBADF": 9, "EAGAIN": 11, "EWOULDBLOCK": 11,
    "ENOMEM": 12, "EACCES": 13, "EFAULT": 14, "EBUSY": 16,
    "EEXIST": 17, "ENODEV": 19, "EINVAL": 22, "EMFILE": 24,
    "ENOSPC": 28, "EPIPE": 32, "EMSGSIZE": 90, "EPROTOTYPE": 91,
    "ENOPROTOOPT": 92, "EPROTONOSUPPORT": 93, "EOPNOTSUPP": 95,
    "EAFNOSUPPORT": 97, "EADDRINUSE": 98, "EADDRNOTAVAIL": 99,
    "ENETDOWN": 100, "ENETUNREACH": 101, "ECONNABORTED": 103,
    "ECONNRESET": 104, "ENOBUFS": 105, "EISCONN": 106,
    "ENOTCONN": 107, "ETIMEDOUT": 110, "ECONNREFUSED": 111,
    "EHOSTUNREACH": 113, "EALREADY": 114, "EINPROGRESS": 115,
    "ENOSYS": 38,
}
_EXC = {
    11: BlockingIOError,
    32: BrokenPipeError,
    103: ConnectionAbortedError,
    104: ConnectionResetError,
    111: ConnectionRefusedError,
}


def _os_error(code, message=None):
    errno_value = _ERRNO.get(code, 5)
    cls = _EXC.get(errno_value, OSError)
    return cls(errno_value, message or code)


def _bridge():
    return getattr(builtins, "__avfs_net_bridge__", None)


def _require_bridge():
    bridge = _bridge()
    if bridge is None:
        raise _os_error(
            "ENOSYS",
            "net channel not provided: host must pass netSab/netSlots "
            "in the python init message (ProcessManager spec.net)")
    return bridge


def _call(fn, *args):
    """ブリッジ呼び出し。code 付き JS Error を OSError へ変換する。"""
    try:
        return fn(*args)
    except Exception as exc:
        code = getattr(exc, "code", None)
        if isinstance(code, str) and code in _ERRNO:
            message = str(exc)
            if message.startswith("Error: "):
                message = message[len("Error: "):]
            raise _os_error(code, message) from None
        raise


def _to_js_bytes(view):
    # memoryview をそのまま渡すと PyProxy のまま届き要素単位変換に
    # なる。to_js はバッファプロトコル経由の一括コピー。
    if _to_js is not None:
        return _to_js(view)
    return view.tobytes()


def _from_js_bytes(proxy):
    # JsProxy(Uint8Array).to_py() は memoryview を返す（一括コピー）。
    # bytes(proxy) は要素単位で約 1000 倍遅い（実測）。
    if isinstance(proxy, (bytes, bytearray)):
        return bytes(proxy)
    to_py = getattr(proxy, "to_py", None)
    if to_py is not None:
        return bytes(to_py())
    return bytes(proxy)


_LOCAL_HOSTS = {"", "127.0.0.1", "localhost", "0.0.0.0", "::1", "::"}


def _check_host(host):
    """localhost 系だけ通す。未知ホスト名は gaierror、非 localhost の
    IP リテラルは中核に任せて EADDRNOTAVAIL にする。"""
    if isinstance(host, bytes):
        host = host.decode("utf-8", "surrogateescape")
    if host is None:
        return ""
    host = str(host)
    if host in _LOCAL_HOSTS:
        return host
    parts = host.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        return host  # IP リテラル: 中核が EADDRNOTAVAIL を返す
    raise gaierror(EAI_NONAME, f"Name or service not known: {host}")


def _parse_address(address):
    if not isinstance(address, (tuple, list)) or len(address) < 2:
        raise TypeError("address must be a (host, port) tuple")
    host = _check_host(address[0])
    port = address[1]
    if isinstance(port, str):
        port = _service_port(port)
    port = int(port)
    if not 0 <= port <= 65535:
        raise OverflowError("port must be 0-65535")
    return host, port


_SERVICES = {
    "http": 80, "https": 443, "ftp": 21, "ssh": 22, "telnet": 23,
    "smtp": 25, "domain": 53, "pop3": 110, "imap": 143,
}


def _service_port(name):
    try:
        return _SERVICES[name]
    except KeyError:
        raise gaierror(
            EAI_NONAME, f"Servname not supported for ai_socktype: {name}"
        ) from None


def _wait(deadline):
    """ポーリング待機。deadline 超過なら False。

    他の協調スレッドが居れば time.sleep（threading シムが協調化済み）
    で譲り、単独なら Atomics.wait（bridge.waitMs）で Worker を止める
    （ホストポンプ・相手プロセスは進む）。
    """
    remaining = None
    if deadline is not None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
    threading = sys.modules.get("threading")
    active = getattr(threading, "active_count", None)
    if active is not None and active() > 1:
        time.sleep(0.001 if remaining is None else min(0.001, remaining))
        return True
    bridge = _bridge()
    wait_ms = getattr(bridge, "waitMs", None) if bridge else None
    if wait_ms is not None:
        ms = 2 if remaining is None else max(1, min(2, int(remaining * 1000)))
        wait_ms(ms)
    else:
        time.sleep(0.002 if remaining is None else min(0.002, remaining))
    return True


_default_timeout = None


def getdefaulttimeout():
    return _default_timeout


def setdefaulttimeout(value):
    global _default_timeout
    if value is not None:
        value = float(value)
        if value < 0:
            raise ValueError("Timeout value out of range")
    _default_timeout = value


class socket:
    """AF_INET SOCK_STREAM / SOCK_DGRAM のみ。"""

    def __init__(self, family=-1, type=-1, proto=-1, fileno=None):
        if fileno is not None:
            raise _os_error("ENOSYS", "socket(fileno=...) is not supported")
        if family == -1:
            family = AF_INET
        if type == -1:
            type = SOCK_STREAM
        if proto == -1:
            proto = 0
        family = AddressFamily(family) if int(family) in (0, 1, 2, 10) \
            else family
        if int(family) != int(AF_INET):
            raise _os_error(
                "EAFNOSUPPORT",
                f"only AF_INET is supported: {family!r}")
        type_value = int(type)
        nonblock = bool(type_value & int(SOCK_NONBLOCK))
        type_value &= ~int(SOCK_NONBLOCK) & ~int(SOCK_CLOEXEC)
        if type_value not in (int(SOCK_STREAM), int(SOCK_DGRAM)):
            raise _os_error(
                "EPROTONOSUPPORT",
                f"only SOCK_STREAM/SOCK_DGRAM are supported: {type!r}")
        expected_proto = IPPROTO_TCP if type_value == int(SOCK_STREAM) \
            else IPPROTO_UDP
        if proto not in (0, expected_proto):
            raise _os_error(
                "EPROTONOSUPPORT", f"unsupported protocol: {proto}")
        self.family = AddressFamily.AF_INET
        self.type = SocketKind(type_value)
        self.proto = proto
        self._timeout = 0.0 if nonblock else _default_timeout
        self._closed = False
        self._state = "new"  # new|bound|listening|connected
        self._local = ("0.0.0.0", 0)
        self._peer = None
        self._bound_address = None  # TCP bind 遅延分
        self._read_shutdown = False
        self._write_shutdown = False
        self._pending = bytearray()  # MSG_PEEK / WAITALL 用
        self._options = {}
        bridge = _require_bridge()
        kind = "tcp" if type_value == int(SOCK_STREAM) else "udp"
        self._id = _call(bridge.create, kind)

    # ---- 内部 ----

    def _check_open(self):
        if self._closed:
            raise _os_error("EBADF", "socket is closed")

    def _deadline(self):
        if self._timeout is None:
            return None
        return time.monotonic() + self._timeout

    def _would_block(self, deadline):
        """待機継続なら True。非ブロッキングは BlockingIOError、
        timeout 超過は TimeoutError。"""
        if self._timeout == 0:
            raise _os_error("EAGAIN", "Resource temporarily unavailable")
        if not _wait(deadline):
            raise TimeoutError("timed out")
        return True

    def _sync_local_port(self):
        port = _call(_require_bridge().localPort, self._id)
        if port is not None:
            host = self._local[0]
            if host in ("", "localhost", "::1", "::"):
                host = "127.0.0.1"
            self._local = (host, int(port))

    def __repr__(self):
        parts = [f"fd={self.fileno()}",
                 f"family={self.family!r}", f"type={self.type!r}",
                 f"proto={self.proto}"]
        if self._local[1]:
            parts.append(f"laddr={self._local!r}")
        if self._peer is not None:
            parts.append(f"raddr={self._peer!r}")
        return "<socket.socket " + ", ".join(parts) + ">"

    def __enter__(self):
        self._check_open()
        return self

    def __exit__(self, *exc):
        self.close()
        return False

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    # ---- 設定 ----

    def settimeout(self, value):
        if value is not None:
            value = float(value)
            if value < 0:
                raise ValueError("Timeout value out of range")
        self._timeout = value

    def gettimeout(self):
        return self._timeout

    def setblocking(self, flag):
        self._timeout = None if flag else 0.0

    def getblocking(self):
        return self._timeout != 0

    def setsockopt(self, level, optname, value):
        self._check_open()
        # 受理のみ（SO_REUSEADDR 等は中核に意味が無い）。値は保持して
        # getsockopt で返す。
        if isinstance(value, (bytes, bytearray)):
            value = bytes(value)
        self._options[(int(level), int(optname))] = value

    def getsockopt(self, level, optname, buflen=0):
        self._check_open()
        key = (int(level), int(optname))
        if key in self._options:
            value = self._options[key]
        elif key == (SOL_SOCKET, SO_TYPE):
            value = int(self.type)
        elif key == (SOL_SOCKET, SO_ERROR):
            value = 0
        elif key in ((SOL_SOCKET, SO_RCVBUF), (SOL_SOCKET, SO_SNDBUF)):
            value = 65536
        else:
            value = 0
        if buflen:
            if isinstance(value, bytes):
                return value[:buflen].ljust(buflen, b"\x00")
            return struct.pack("i", int(value))[:buflen].ljust(
                buflen, b"\x00")
        return value

    def fileno(self):
        # 実 fd は無い。select は select.py シムが readiness で代替する。
        return -1

    def _select_readable(self):
        """select シム用: accept 待ち / 受信データ / EOF で True。"""
        if self._closed:
            return True
        if self._pending:
            return True
        if self._read_shutdown:
            return True
        if self._state == "new":
            return False
        bridge = _bridge()
        if bridge is None:
            return False
        try:
            if _call(bridge.available, self._id):
                return True
            return bool(_call(bridge.eof, self._id))
        except Exception:
            return True  # エラー状態は readable として返し recv で表面化

    def _select_writable(self):
        """select シム用: 送信可能な状態で True（リング満杯は近似）。"""
        if self._closed or self._write_shutdown:
            return True
        return self._state in ("connected", "bound")

    def getsockname(self):
        self._check_open()
        return self._local

    def getpeername(self):
        self._check_open()
        if self._peer is None:
            raise _os_error("ENOTCONN", "Transport endpoint is not connected")
        return self._peer

    # ---- 接続 ----

    def bind(self, address):
        self._check_open()
        if self._state != "new":
            raise _os_error("EINVAL", "socket is already bound or connected")
        host, port = _parse_address(address)
        if self.type == SOCK_DGRAM:
            _call(_require_bridge().udpBind, self._id, port, host or "0.0.0.0")
            self._local = ("127.0.0.1" if host in ("", "localhost")
                           else host, port)
            self._sync_local_port()
        else:
            # TCP は listen まで遅延（モジュール冒頭の制限参照）
            self._bound_address = (host, port)
            self._local = ("0.0.0.0" if host == "" else host, port)
        self._state = "bound"

    def listen(self, backlog=16):
        self._check_open()
        if self.type != SOCK_STREAM:
            raise _os_error("EOPNOTSUPP", "listen on a datagram socket")
        if self._state == "listening":
            return
        if self._state == "connected":
            raise _os_error("EINVAL", "socket is already connected")
        host, port = self._bound_address or ("0.0.0.0", 0)
        _call(_require_bridge().tcpListen, self._id, port,
              host or "0.0.0.0", max(1, int(backlog)))
        self._state = "listening"
        self._local = ("127.0.0.1" if host in ("", "localhost") else host,
                       port)
        self._sync_local_port()

    def accept(self):
        self._check_open()
        if self._state != "listening":
            raise _os_error("EINVAL", "socket is not listening")
        bridge = _require_bridge()
        deadline = self._deadline()
        while True:
            new_id = _call(bridge.accept, self._id)
            if new_id is not None:
                break
            self._would_block(deadline)
        conn = object.__new__(socket)
        conn.family = AddressFamily.AF_INET
        conn.type = SocketKind.SOCK_STREAM
        conn.proto = 0
        conn._timeout = self._timeout
        conn._closed = False
        conn._state = "connected"
        conn._bound_address = None
        conn._read_shutdown = False
        conn._write_shutdown = False
        conn._pending = bytearray()
        conn._options = {}
        conn._id = int(new_id)
        local_port = _call(bridge.localPort, conn._id)
        remote_port = _call(bridge.remotePort, conn._id)
        conn._local = ("127.0.0.1",
                       int(local_port) if local_port is not None else 0)
        conn._peer = ("127.0.0.1",
                      int(remote_port) if remote_port is not None else 0)
        return conn, conn._peer

    def connect(self, address):
        self._check_open()
        host, port = _parse_address(address)
        if port == 0:
            raise _os_error("EINVAL", "connect to port 0")
        if self.type == SOCK_DGRAM:
            # 接続済み UDP: 既定宛先の記録のみ（bind は初回送受信時）
            if self._state == "new":
                self.bind(("0.0.0.0", 0))
            self._peer = ("127.0.0.1" if host in ("", "localhost")
                          else host, port)
            self._state = "connected"
            return
        if self._state == "connected":
            raise _os_error("EISCONN", "socket is already connected")
        if self._state == "listening":
            raise _os_error("EINVAL", "socket is listening")
        # bind 済みポートからの connect は中核が未対応（エフェメラル
        # 割当になる）。中核 connect は即時（refused か成立）。
        _call(_require_bridge().tcpConnect, self._id, port,
              host or "127.0.0.1")
        self._state = "connected"
        self._peer = ("127.0.0.1" if host in ("", "localhost") else host,
                      port)
        self._local = ("127.0.0.1", 0)
        self._sync_local_port()

    def connect_ex(self, address):
        try:
            self.connect(address)
            return 0
        except OSError as exc:
            return exc.errno or 5

    # ---- TCP 送受信 ----

    def _check_stream_connected(self):
        self._check_open()
        if self.type != SOCK_STREAM:
            raise _os_error("EOPNOTSUPP", "not a stream socket")
        if self._state != "connected":
            raise _os_error("ENOTCONN", "Transport endpoint is not connected")

    def _send_stream(self, data, flags=0):
        self._check_stream_connected()
        if self._write_shutdown:
            raise _os_error("EPIPE", "Broken pipe")
        view = memoryview(data)
        if len(view) == 0:
            return 0
        # リング容量（64KiB）を超える分は次回 send に回す
        chunk = view[:65536]
        bridge = _require_bridge()
        deadline = self._deadline()
        while True:
            written = _call(bridge.writeAvailable, self._id,
                            _to_js_bytes(chunk))
            if written:
                return int(written)
            self._would_block(deadline)

    def sendall(self, data, flags=0):
        view = memoryview(data)
        deadline = self._deadline()
        while len(view) > 0:
            # send の timeout は全体に効かせる
            remaining = None
            if deadline is not None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError("timed out")
            saved = self._timeout
            try:
                if remaining is not None:
                    self._timeout = remaining
                sent = self.send(view, flags)
            finally:
                self._timeout = saved
            view = view[sent:]

    def _recv_stream(self, bufsize, flags=0):
        self._check_stream_connected()
        bufsize = int(bufsize)
        if bufsize < 0:
            raise ValueError("negative buffersize in recv")
        if bufsize == 0:
            return b""
        if self._read_shutdown and not self._pending:
            return b""
        bridge = _require_bridge()
        deadline = self._deadline()
        out = bytearray()
        while len(out) < bufsize:
            if self._pending:
                take = min(bufsize - len(out), len(self._pending))
                chunk = bytes(self._pending[:take])
                if not flags & MSG_PEEK:
                    del self._pending[:take]
                out += chunk
                if flags & MSG_PEEK or not flags & MSG_WAITALL:
                    break
                continue
            data = _from_js_bytes(_call(
                bridge.readAvailable, self._id, bufsize - len(out)))
            if data:
                if flags & MSG_PEEK:
                    self._pending += data
                    out += data[:bufsize - len(out)]
                    break
                out += data
                if not flags & MSG_WAITALL:
                    break
                continue
            if _call(bridge.eof, self._id):
                break  # EOF（out が空なら b""）
            if flags & MSG_DONTWAIT:
                if out:
                    break
                raise _os_error(
                    "EAGAIN", "Resource temporarily unavailable")
            self._would_block(deadline)
        return bytes(out)

    def recv_into(self, buffer, nbytes=0, flags=0):
        view = memoryview(buffer)
        if view.readonly:
            raise TypeError("recv_into(): buffer is read-only")
        if nbytes == 0:
            nbytes = len(view)
        data = self.recv(nbytes, flags)
        view[:len(data)] = data
        return len(data)

    # ---- UDP 送受信 ----

    def _check_datagram(self):
        self._check_open()
        if self.type != SOCK_DGRAM:
            raise _os_error("EOPNOTSUPP", "not a datagram socket")

    def sendto(self, data, *args):
        self._check_datagram()
        if len(args) == 1:
            flags, address = 0, args[0]
        elif len(args) == 2:
            flags, address = args
        else:
            raise TypeError("sendto() takes 2 or 3 arguments")
        if self._write_shutdown:
            raise _os_error("EPIPE", "Broken pipe")
        host, port = _parse_address(address)
        if port == 0:
            raise _os_error("EINVAL", "sendto port 0")
        if self._state == "new":
            self.bind(("0.0.0.0", 0))
        view = memoryview(data)
        bridge = _require_bridge()
        deadline = self._deadline()
        while True:
            try:
                sent = _call(bridge.udpSend, self._id, _to_js_bytes(view),
                             port, host or "127.0.0.1")
                self._sync_local_port()
                return int(sent)
            except BlockingIOError:
                # 送信リング満杯（中核 overflow='error'）
                self._would_block(deadline)

    def send(self, data, flags=0):  # noqa: F811 - 型で振り分け
        if self.type == SOCK_DGRAM:
            self._check_datagram()
            if self._peer is None:
                raise _os_error(
                    "ENOTCONN", "Transport endpoint is not connected")
            return self.sendto(data, flags, self._peer)
        return self._send_stream(data, flags)

    def recvfrom(self, bufsize, flags=0):
        self._check_datagram()
        bufsize = int(bufsize)
        if bufsize < 0:
            raise ValueError("negative buffersize in recvfrom")
        if self._read_shutdown:
            return b"", self._peer or ("127.0.0.1", 0)
        if self._state == "new":
            self.bind(("0.0.0.0", 0))
        bridge = _require_bridge()
        deadline = self._deadline()
        while True:
            result = _call(bridge.udpRecvAvailable, self._id, bufsize)
            if result is not None:
                if isinstance(result, dict):
                    data = result["data"]
                    port = result["port"]
                    host = result.get("address", "127.0.0.1")
                else:
                    data = result.data
                    port = result.port
                    host = result.address
                address = (str(host), int(port))
                # 接続済み UDP は peer 以外を捨てる（実 Linux 互換）
                if self._peer is not None and address != self._peer:
                    continue
                return _from_js_bytes(data), address
            if flags & MSG_DONTWAIT:
                raise _os_error("EAGAIN", "Resource temporarily unavailable")
            self._would_block(deadline)

    def recv(self, bufsize, flags=0):  # noqa: F811 - 型で振り分け
        if self.type == SOCK_DGRAM:
            data, _address = self.recvfrom(bufsize, flags)
            return data
        return self._recv_stream(bufsize, flags)

    def recvfrom_into(self, buffer, nbytes=0, flags=0):
        view = memoryview(buffer)
        if view.readonly:
            raise TypeError("recvfrom_into(): buffer is read-only")
        if nbytes == 0:
            nbytes = len(view)
        data, address = self.recvfrom(nbytes, flags)
        view[:len(data)] = data
        return len(data), address

    # ---- 終了 ----

    def shutdown(self, how):
        self._check_open()
        if self.type == SOCK_DGRAM and self._peer is None:
            raise _os_error("ENOTCONN", "Transport endpoint is not connected")
        if self.type == SOCK_STREAM and self._state != "connected":
            raise _os_error("ENOTCONN", "Transport endpoint is not connected")
        if how not in (SHUT_RD, SHUT_WR, SHUT_RDWR):
            raise _os_error("EINVAL", f"invalid shutdown how: {how}")
        bridge = _require_bridge()
        if how in (SHUT_WR, SHUT_RDWR):
            self._write_shutdown = True
            if self.type == SOCK_STREAM:
                _call(bridge.shutdownWrite, self._id)
        if how in (SHUT_RD, SHUT_RDWR):
            self._read_shutdown = True
            if self.type == SOCK_STREAM:
                _call(bridge.shutdownRead, self._id)

    def close(self):
        if getattr(self, "_closed", True):
            return
        self._closed = True
        bridge = _bridge()
        if bridge is not None and getattr(self, "_id", None) is not None:
            try:
                bridge.close(self._id)
            except Exception:
                pass

    def detach(self):
        raise _os_error("ENOSYS", "detach is not supported (no real fd)")

    def dup(self):
        raise _os_error("ENOSYS", "dup is not supported (no real fd)")

    def makefile(self, mode="r", buffering=None, *, encoding=None,
                 errors=None, newline=None):
        self._check_open()
        if self.type != SOCK_STREAM or self._state != "connected":
            raise _os_error("ENOTCONN", "Transport endpoint is not connected")
        raw = _SocketIO(self, mode)
        if buffering is None or buffering < 0:
            buffering = io.DEFAULT_BUFFER_SIZE
        if buffering == 0:
            if "b" not in mode:
                raise ValueError("can't have unbuffered text I/O")
            return raw
        if "r" in mode and "w" in mode:
            buffered = io.BufferedRWPair(raw, raw, buffering)
        elif "w" in mode or "a" in mode:
            buffered = io.BufferedWriter(raw, buffering)
        else:
            buffered = io.BufferedReader(raw, buffering)
        if "b" in mode:
            return buffered
        return io.TextIOWrapper(buffered, encoding=encoding,
                                errors=errors, newline=newline)


class _SocketIO(io.RawIOBase):
    def __init__(self, sock, mode):
        self._sock = sock
        self._readable = "r" in mode or "+" in mode
        self._writable = "w" in mode or "a" in mode or "+" in mode

    def readable(self):
        return self._readable

    def writable(self):
        return self._writable

    def readinto(self, buffer):
        return self._sock.recv_into(buffer)

    def write(self, data):
        self._sock.sendall(data)
        return len(data)

    def close(self):
        # makefile の close はソケット自体を閉じない（実 Python 互換）
        try:
            super().close()
        finally:
            self._sock = None


SocketType = socket
SocketIO = _SocketIO


def create_connection(address, timeout=None, source_address=None,
                      *, all_errors=False):
    host, port = _parse_address(address)
    sock = socket(AF_INET, SOCK_STREAM)
    try:
        if timeout is not None:
            sock.settimeout(timeout)
        if source_address is not None:
            sock.bind(source_address)
        sock.connect((host, port))
        return sock
    except BaseException:
        sock.close()
        raise


def create_server(address, *, family=AF_INET, backlog=None,
                  reuse_port=False, dualstack_ipv6=False):
    if int(family) != int(AF_INET):
        raise _os_error("EAFNOSUPPORT", "only AF_INET is supported")
    sock = socket(AF_INET, SOCK_STREAM)
    try:
        sock.setsockopt(SOL_SOCKET, SO_REUSEADDR, 1)
        sock.bind(address)
        sock.listen(16 if backlog is None else backlog)
        return sock
    except BaseException:
        sock.close()
        raise


def socketpair(family=AF_INET, type=SOCK_STREAM, proto=0):
    if int(family) != int(AF_INET) or \
            int(type) & ~(int(SOCK_NONBLOCK) | int(SOCK_CLOEXEC)) \
            != int(SOCK_STREAM):
        raise _os_error(
            "EOPNOTSUPP", "only AF_INET SOCK_STREAM socketpair")
    listener = socket(AF_INET, SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        client = socket(AF_INET, SOCK_STREAM)
        try:
            client.connect(listener.getsockname())
            server, _addr = listener.accept()
        except BaseException:
            client.close()
            raise
        return server, client
    finally:
        listener.close()


def gethostname():
    return "localhost"


def gethostbyname(hostname):
    host = _check_host(hostname)
    if host in ("", "0.0.0.0"):
        return "127.0.0.1"
    return "127.0.0.1"


def gethostbyname_ex(hostname):
    return ("localhost", [], [gethostbyname(hostname)])


def getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    if int(family) not in (0, int(AF_INET), int(AF_UNSPEC)):
        raise gaierror(EAI_ADDRFAMILY,
                       "Address family for hostname not supported")
    if isinstance(port, str):
        port = _service_port(port)
    port = int(port or 0)
    if host is None:
        address = "0.0.0.0" if flags & AI_PASSIVE else "127.0.0.1"
    else:
        checked = _check_host(host)
        address = "127.0.0.1" if checked in ("", "localhost", "::1", "::") \
            else checked
    types = []
    if int(type) in (0, int(SOCK_STREAM)):
        types.append((SOCK_STREAM, IPPROTO_TCP))
    if int(type) in (0, int(SOCK_DGRAM)):
        types.append((SOCK_DGRAM, IPPROTO_UDP))
    if not types:
        raise gaierror(EAI_NONAME, "Servname not supported for ai_socktype")
    return [(AF_INET, socktype, protocol, "", (address, port))
            for socktype, protocol in types]


def getnameinfo(address, flags=0):
    host, port = _parse_address(address)
    return (host or "127.0.0.1", str(port))


def inet_aton(ip_string):
    parts = str(ip_string).split(".")
    if len(parts) != 4 or not all(p.isdigit() and 0 <= int(p) <= 255
                                   for p in parts):
        raise OSError("illegal IP address string passed to inet_aton")
    return bytes(int(p) for p in parts)


def inet_ntoa(packed_ip):
    data = bytes(packed_ip)
    if len(data) != 4:
        raise OSError("packed IP wrong length for inet_ntoa")
    return ".".join(str(b) for b in data)


def inet_pton(family, ip_string):
    if int(family) != int(AF_INET):
        raise _os_error("EAFNOSUPPORT", "only AF_INET is supported")
    return inet_aton(ip_string)


def inet_ntop(family, packed_ip):
    if int(family) != int(AF_INET):
        raise _os_error("EAFNOSUPPORT", "only AF_INET is supported")
    return inet_ntoa(packed_ip)


def ntohs(value):
    return struct.unpack(">H", struct.pack("<H", value & 0xFFFF))[0] \
        if sys.byteorder == "little" else value & 0xFFFF


def htons(value):
    return ntohs(value)


def ntohl(value):
    return struct.unpack(">I", struct.pack("<I", value & 0xFFFFFFFF))[0] \
        if sys.byteorder == "little" else value & 0xFFFFFFFF


def htonl(value):
    return ntohl(value)
