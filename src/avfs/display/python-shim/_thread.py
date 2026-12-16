"""_thread シム（協調実行）。threading シムの最小サブセット委譲。

注意: Pyodide 起動時に既に import 済みのモジュールは本物の
_thread を掴んだままになる。実行中に import したコード向け。
"""
from _avfs_threading import Lock as allocate_lock  # noqa: F401
from _avfs_threading import TIMEOUT_MAX, get_ident, stack_size  # noqa: F401
from _avfs_threading import Thread as _Thread

LockType = allocate_lock
error = RuntimeError


def start_new_thread(function, args=(), kwargs=None):
    thread = _Thread(target=function, args=args, kwargs=kwargs or {},
                     daemon=True)
    thread.start()
    return thread.ident


def exit():
    raise SystemExit


def interrupt_main():
    raise KeyboardInterrupt


def _count():
    from _avfs_threading import active_count
    return active_count() - 1
