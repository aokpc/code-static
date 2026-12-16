"""queue シム: stdlib queue を読み込み、SimpleQueue だけ協調版に替える。

stdlib の SimpleQueue は C 実装（_queue）で、本物の _thread ロックで
ブロックするため Worker 全体（JS イベントループ）が止まり、協調
スレッドが全滅する（concurrent.futures.ThreadPoolExecutor が使用、
実測でハング確認）。Queue / PriorityQueue / LifoQueue は Python 実装で
threading シムの Condition を使うためそのまま使える。
"""

import collections
import importlib.machinery
import importlib.util
import sys
import time as _time

import threading as _threading

_stdlib_path = [p for p in sys.path if "avfs-shims" not in p]
_spec = importlib.machinery.PathFinder.find_spec("queue", _stdlib_path)
_stdlib_queue = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_stdlib_queue)

# stdlib queue の公開名を引き継ぐ（Queue, Empty, Full 等）
globals().update(_stdlib_queue.__dict__)

Empty = _stdlib_queue.Empty
Full = _stdlib_queue.Full


class SimpleQueue:
    """threading シムの Condition による協調 SimpleQueue。"""

    def __init__(self):
        self._items = collections.deque()
        self._cond = _threading.Condition()

    def put(self, item, block=True, timeout=None):
        with self._cond:
            self._items.append(item)
            self._cond.notify()

    def get(self, block=True, timeout=None):
        with self._cond:
            if not block:
                if not self._items:
                    raise Empty
            elif timeout is None:
                while not self._items:
                    self._cond.wait()
            elif timeout < 0:
                raise ValueError("'timeout' must be a non-negative number")
            else:
                deadline = _time.monotonic() + timeout
                while not self._items:
                    remain = deadline - _time.monotonic()
                    if remain <= 0:
                        raise Empty
                    self._cond.wait(remain)
            return self._items.popleft()

    def put_nowait(self, item):
        self.put(item)

    def get_nowait(self):
        return self.get(block=False)

    def empty(self):
        with self._cond:
            return not self._items

    def qsize(self):
        with self._cond:
            return len(self._items)
