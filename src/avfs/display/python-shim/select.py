"""socket シム用 select サブセット。

実 fd が無い（socket.fileno() は -1）ため標準 select は使えない。
socket シムの readiness（bridge.available / eof）と協調ポーリングで
select.select を実装する。対象は socket シムのソケットのみで、
ファイルオブジェクト等は TypeError。poll / epoll / kqueue は未対応
（selectors の fd 前提経路は使えない）。
"""

import time

import socket as _socket_module

__all__ = ["select", "error", "POLLIN", "POLLOUT", "POLLERR",
           "POLLHUP", "POLLNVAL", "POLLPRI"]

error = OSError

POLLIN = 0x001
POLLPRI = 0x002
POLLOUT = 0x004
POLLERR = 0x008
POLLHUP = 0x010
POLLNVAL = 0x020


def _check(obj):
    if not isinstance(obj, _socket_module.socket):
        raise TypeError(
            "select: only avfs socket shim objects are supported, "
            f"got {type(obj).__name__}")
    return obj


def select(rlist, wlist, xlist, timeout=None):
    """select.select(rlist, wlist, xlist[, timeout]) -> (r, w, x)

    読み込み可能 = accept 待ち / 受信データあり / EOF。
    書き込み可能 = 接続済み・bind 済みで閉じていない。
    例外条件（xlist）は常に空（中核に OOB が無い）。
    timeout=None は無期限、0 は即時判定。
    """
    rlist = [_check(o) for o in (rlist or [])]
    wlist = [_check(o) for o in (wlist or [])]
    [_check(o) for o in (xlist or [])]
    if timeout is not None:
        timeout = float(timeout)
        if timeout < 0:
            raise ValueError("timeout must be non-negative")
    deadline = None if timeout is None else time.monotonic() + timeout
    while True:
        readable = [s for s in rlist if s._select_readable()]
        writable = [s for s in wlist if s._select_writable()]
        if readable or writable:
            return readable, writable, []
        if deadline is not None and time.monotonic() >= deadline:
            return [], [], []
        # 協調スレッドを進めつつ待つ（socket シムと同じ待機方式）
        if not _socket_module._wait(deadline):
            return [], [], []
