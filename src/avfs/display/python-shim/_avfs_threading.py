"""Pyodide 協調実行による threading シム本体。

方式（実測で確定、docs/python-adapter.md「threading シム」節）:
Pyodide 314 は JSPI stack switching を持ち、runPythonAsync の
promising スタック上で pyodide.ffi.run_sync(awaitable) により
同期 Python コードを中断・再開できる。中断中に別スタックで
Python を再入実行しても壊れず、contextvars はスタックごとに
保持される。そこで「1 スレッド = 1 promising スタック」とし、
ブロッキング点（sleep / lock / join / Event.wait 等）で
JS Promise へ run_sync して他スレッドへ切り替える。

前提: Worker が builtins.__avfs_thread_bridge__ に JS ブリッジ
{sleep(ms)->Promise, deferred()->{promise,resolve},
 start(pyfn)->Promise(promising 呼び出し)} を差し込む。
JSPI が無い環境（can_run_sync() が False）ではブロッキング操作と
Thread.start が RuntimeError になる（非ブロッキング操作は動く）。

プリエンプションは無い。CPU バウンドなスレッドは yield 点
（sleep / ブロッキング API）まで他スレッドを止める。
"""

import builtins
import collections
import contextvars
import itertools
import sys
import time as _time
import traceback
import weakref
from collections import namedtuple

from _avfs_unimplemented import _UnimplementedFallback

try:
    from pyodide.ffi import can_run_sync, run_sync
except Exception:  # Pyodide 外（通常 CPython）では使えない
    can_run_sync = None
    run_sync = None

_bridge = getattr(builtins, "__avfs_thread_bridge__", None)
_generation = getattr(builtins, "__avfs_thread_generation__", 0)

TIMEOUT_MAX = 4294967295.0


class _AvfsThreadAbort(BaseException):
    """実行終了（daemon 破棄 / 次 run 開始）でスレッドを畳むための例外。"""


_aborted = False
_pending_waiters = set()


def _check_abort():
    if _aborted or getattr(
            builtins, "__avfs_thread_generation__", 0) != _generation:
        raise _AvfsThreadAbort()


def _require_bridge(what):
    if _bridge is None or run_sync is None or not can_run_sync():
        raise RuntimeError(
            f"{what}: cooperative threading unavailable "
            "(needs Pyodide JSPI stack switching: run_sync inside a "
            "promising stack; this environment cannot suspend)")


class _Waiter:
    """JS deferred 1 個分の待機。wake / timeout の早い者勝ち。"""

    __slots__ = ("deferred", "done", "result", "thread")

    def __init__(self, thread=None):
        self.deferred = _bridge.deferred()
        self.done = False
        self.result = None
        self.thread = thread

    def wake(self, result=True):
        if self.done:
            return False
        self.done = True
        self.result = result
        _pending_waiters.discard(self)
        self.deferred.resolve(result)
        return True

    def wait(self, timeout=None):
        """中断して待つ。wake の result、timeout なら False を返す。"""
        _require_bridge("blocking wait")
        if timeout is not None:
            if timeout <= 0:
                return False
            _bridge.sleep(timeout * 1000).then(
                lambda _v: self.wake(False))
        _pending_waiters.add(self)
        try:
            run_sync(self.deferred.promise)
        finally:
            _pending_waiters.discard(self)
        _check_abort()
        return self.result


def _sleep(seconds):
    if seconds <= 0:
        # sleep(0) は yield として他スレッドへ譲る
        if _bridge is not None and run_sync is not None and can_run_sync():
            waiter = _Waiter()
            _bridge.sleep(0).then(lambda _v: waiter.wake(True))
            waiter.wait()
        return
    waiter = _Waiter()
    waiter.wait(seconds)


# time.sleep の協調化: import threading した時点で差し替える。
# promising スタック外（JS コールバック等）では元の sleep に戻す。
_orig_sleep = _time.sleep


def _cooperative_sleep(seconds):
    if _bridge is not None and run_sync is not None and can_run_sync():
        _sleep(float(seconds))
    else:
        _orig_sleep(seconds)


_time.sleep = _cooperative_sleep


# ---- スレッド登録簿 ----

_ident_counter = itertools.count(0x10000)
_threads = {}  # ident -> Thread（生存中、main 含む）
_current = contextvars.ContextVar("avfs_current_thread", default=None)
_locals_registry = weakref.WeakSet()


def _next_ident():
    return next(_ident_counter)


class Thread(_UnimplementedFallback):
    _counter = itertools.count(1)

    def __init__(self, group=None, target=None, name=None, args=(),
                 kwargs=None, *, daemon=None):
        if group is not None:
            raise AssertionError("group argument must be None for now")
        self._target = target
        self._args = args
        self._kwargs = {} if kwargs is None else kwargs
        self._name = name or f"Thread-{next(Thread._counter)}"
        if daemon is None:
            daemon = current_thread().daemon
        self._daemon = bool(daemon)
        self._ident = None
        self._started = Event()
        self._finished = False
        self._join_waiters = []
        self._initialized = True

    # -- 属性 --
    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        self._name = str(value)

    @property
    def daemon(self):
        return self._daemon

    @daemon.setter
    def daemon(self, value):
        if self._started.is_set():
            raise RuntimeError("cannot set daemon status of active thread")
        self._daemon = bool(value)

    def isDaemon(self):
        return self._daemon

    def setDaemon(self, value):
        self.daemon = value

    def getName(self):
        return self._name

    def setName(self, value):
        self.name = value

    @property
    def ident(self):
        return self._ident

    @property
    def native_id(self):
        return self._ident

    def __repr__(self):
        status = ("started" if self._started.is_set() else "initial")
        if self._finished:
            status = "stopped"
        return f"<{type(self).__name__}({self._name}, {status})>"

    # -- 実行 --
    def run(self):
        if self._target is not None:
            self._target(*self._args, **self._kwargs)

    def start(self):
        if self._started.is_set():
            raise RuntimeError("threads can only be started once")
        _require_bridge("Thread.start")
        self._ident = _next_ident()
        self._started.set()
        _threads[self._ident] = self
        _dangling.add(self)
        # JS 側で promising 呼び出し。例外は _bootstrap 内で処理済み。
        _bridge.start(self._bootstrap)

    def _bootstrap(self):
        _current.set(self)
        try:
            self.run()
        except _AvfsThreadAbort:
            pass
        except SystemExit:
            pass
        except BaseException:
            _call_excepthook(self)
        finally:
            self._finished = True
            _threads.pop(self._ident, None)
            _dangling.discard(self)
            for local_obj in list(_locals_registry):
                local_obj._drop_thread(self._ident)
            waiters, self._join_waiters = self._join_waiters, []
            for waiter in waiters:
                waiter.wake(True)

    def join(self, timeout=None):
        if not self._started.is_set():
            raise RuntimeError("cannot join thread before it is started")
        if self is current_thread():
            raise RuntimeError("cannot join current thread")
        if self._finished:
            return
        waiter = _Waiter(thread=current_thread())
        self._join_waiters.append(waiter)
        try:
            waiter.wait(timeout)
        finally:
            if waiter in self._join_waiters:
                self._join_waiters.remove(waiter)

    def is_alive(self):
        return self._started.is_set() and not self._finished

    isAlive = is_alive


class _MainThread(Thread):
    def __init__(self):
        super().__init__(name="MainThread", daemon=False)
        self._ident = _next_ident()
        self._started.set()
        _threads[self._ident] = self


_main_thread = None  # Event 定義後に生成（下部）


def current_thread():
    thread = _current.get()
    return _main_thread if thread is None else thread


def main_thread():
    return _main_thread


def get_ident():
    return current_thread().ident


def get_native_id():
    return current_thread().ident


def active_count():
    return len(_threads)


def enumerate():
    return list(_threads.values())


_stack_size = 0


def stack_size(size=0):
    global _stack_size
    if size == 0:
        return _stack_size
    if size < 32768 or size % 4096 != 0:
        raise ValueError(
            "size not valid: must be 0 or a multiple of 4096 "
            "at least 32768")
    previous, _stack_size = _stack_size, size
    return previous


_dangling = weakref.WeakSet()
_active = _threads  # CPython 互換の別名（同一 dict）
_atexit_callbacks = []


def _register_atexit(func):
    _atexit_callbacks.append(func)


_trace_hook = None
_profile_hook = None


def settrace(func):
    """協調スレッドには適用されない（保存のみ）。"""
    global _trace_hook
    _trace_hook = func


def gettrace():
    return _trace_hook


def setprofile(func):
    global _profile_hook
    _profile_hook = func


def getprofile():
    return _profile_hook


ExceptHookArgs = namedtuple(
    "ExceptHookArgs",
    ["exc_type", "exc_value", "exc_traceback", "thread"])


def _default_excepthook(args):
    if args.thread is not None:
        print(f"Exception in thread {args.thread.name}:",
              file=sys.stderr)
    traceback.print_exception(
        args.exc_type, args.exc_value, args.exc_traceback,
        file=sys.stderr)


excepthook = _default_excepthook


def _call_excepthook(thread):
    exc_type, exc_value, exc_tb = sys.exc_info()
    # threading.excepthook への代入を拾う（threading.py は import * の
    # ため、こちらのモジュール変数とは別物になる）
    hook = getattr(sys.modules.get("threading"), "excepthook", excepthook)
    try:
        hook(ExceptHookArgs(exc_type, exc_value, exc_tb, thread))
    except Exception:
        traceback.print_exception(exc_type, exc_value, exc_tb,
                                  file=sys.stderr)


class Timer(Thread):
    def __init__(self, interval, function, args=None, kwargs=None):
        super().__init__(name=f"Timer-{next(Thread._counter)}")
        self.interval = interval
        self.function = function
        self.args = [] if args is None else args
        self.kwargs = {} if kwargs is None else kwargs
        self.finished = Event()

    def cancel(self):
        self.finished.set()

    def run(self):
        if not self.finished.wait(self.interval):
            self.function(*self.args, **self.kwargs)


# ---- 同期プリミティブ ----

def _validate_acquire(blocking, timeout):
    if not blocking and timeout != -1:
        raise ValueError("can't specify a timeout for a non-blocking call")
    if timeout is not None and timeout < 0 and timeout != -1:
        raise ValueError("timeout value must be strictly positive")


class Lock(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'acquire_lock', 'release_lock'})
    """FIFO 公平な協調ロック。release が次の待機者へ直接引き渡す。"""

    def __init__(self):
        self._owner = None
        self._waiters = collections.deque()

    def acquire(self, blocking=True, timeout=-1):
        _validate_acquire(blocking, timeout)
        me = current_thread()
        if self._owner is None and not self._waiters:
            self._owner = me
            return True
        if not blocking:
            return False
        waiter = _Waiter(thread=me)
        self._waiters.append(waiter)
        try:
            granted = waiter.wait(None if timeout == -1 else timeout)
        except BaseException:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
            if waiter.done and waiter.result and self._owner is me:
                self.release()  # 引き渡し済みで abort した場合は返す
            raise
        if not granted and waiter in self._waiters:
            self._waiters.remove(waiter)
        return bool(granted)

    def release(self):
        if self._owner is None:
            raise RuntimeError("release unlocked lock")
        self._owner = None
        while self._waiters:
            waiter = self._waiters.popleft()
            if waiter.done:  # timeout 済みは飛ばす
                continue
            self._owner = waiter.thread
            waiter.wake(True)
            break

    def locked(self):
        return self._owner is not None

    def _is_owned(self):
        return self._owner is current_thread()

    def _at_fork_reinit(self):
        self._owner = None
        self._waiters.clear()

    __enter__ = acquire

    def __exit__(self, *exc):
        self.release()


class RLock(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'acquire_lock', 'release_lock'})
    def __init__(self):
        self._owner = None
        self._count = 0
        self._waiters = collections.deque()

    def acquire(self, blocking=True, timeout=-1):
        _validate_acquire(blocking, timeout)
        me = current_thread()
        if self._owner is me:
            self._count += 1
            return True
        if self._owner is None and not self._waiters:
            self._owner = me
            self._count = 1
            return True
        if not blocking:
            return False
        waiter = _Waiter(thread=me)
        self._waiters.append(waiter)
        try:
            granted = waiter.wait(None if timeout == -1 else timeout)
        except BaseException:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
            if waiter.done and waiter.result and self._owner is me:
                self._release_all()
            raise
        if not granted and waiter in self._waiters:
            self._waiters.remove(waiter)
        return bool(granted)

    def _grant_next(self):
        while self._waiters:
            waiter = self._waiters.popleft()
            if waiter.done:
                continue
            self._owner = waiter.thread
            self._count = 1
            waiter.wake(True)
            return

    def _release_all(self):
        self._owner = None
        self._count = 0
        self._grant_next()

    def release(self):
        if self._owner is not current_thread():
            raise RuntimeError("cannot release un-acquired lock")
        self._count -= 1
        if self._count == 0:
            self._owner = None
            self._grant_next()

    def locked(self):
        return self._owner is not None

    def _is_owned(self):
        return self._owner is current_thread()

    def _at_fork_reinit(self):
        self._owner = None
        self._count = 0
        self._waiters.clear()

    def _release_save(self):
        count = self._count
        self._release_all()
        return count

    def _acquire_restore(self, count):
        self.acquire()
        self._count = count

    __enter__ = acquire

    def __exit__(self, *exc):
        self.release()


class Condition(_UnimplementedFallback):
    def __init__(self, lock=None):
        self._lock = RLock() if lock is None else lock
        self._waiters = collections.deque()
        # CPython 互換の委譲（queue 等が使う）
        self.acquire = self._lock.acquire
        self.release = self._lock.release
        self.locked = self._lock.locked
        self._is_owned = getattr(self._lock, "_is_owned", lambda: False)

    def __enter__(self):
        self._lock.acquire()
        return self

    def __exit__(self, *exc):
        self._lock.release()

    def wait(self, timeout=None):
        if not self._is_owned():
            raise RuntimeError("cannot wait on un-acquired lock")
        waiter = _Waiter(thread=current_thread())
        self._waiters.append(waiter)
        if isinstance(self._lock, RLock):
            saved = self._lock._release_save()
        else:
            saved = None
            self._lock.release()
        try:
            notified = waiter.wait(timeout)
        finally:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
            if saved is not None:
                self._lock._acquire_restore(saved)
            else:
                self._lock.acquire()
        return bool(notified)

    def wait_for(self, predicate, timeout=None):
        deadline = None if timeout is None else _time.monotonic() + timeout
        result = predicate()
        while not result:
            if deadline is not None:
                remain = deadline - _time.monotonic()
                if remain <= 0:
                    return result
                self.wait(remain)
            else:
                self.wait()
            result = predicate()
        return result

    def notify(self, n=1):
        if not self._is_owned():
            raise RuntimeError("cannot notify on un-acquired lock")
        woken = 0
        while self._waiters and woken < n:
            waiter = self._waiters.popleft()
            if waiter.wake(True):
                woken += 1

    def notify_all(self):
        self.notify(len(self._waiters))

    notifyAll = notify_all


class Event(_UnimplementedFallback):
    def __init__(self):
        self._flag = False
        self._waiters = []

    def is_set(self):
        return self._flag

    isSet = is_set

    def set(self):
        self._flag = True
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            waiter.wake(True)

    def clear(self):
        self._flag = False

    def wait(self, timeout=None):
        if self._flag:
            return True
        waiter = _Waiter(thread=current_thread())
        self._waiters.append(waiter)
        try:
            waiter.wait(timeout)
        finally:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
        return self._flag


_main_thread = _MainThread()


class Semaphore(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'acquire_lock', 'release_lock'})
    def __init__(self, value=1):
        if value < 0:
            raise ValueError("semaphore initial value must be >= 0")
        self._value = value
        self._waiters = collections.deque()

    def acquire(self, blocking=True, timeout=None):
        if not blocking and timeout is not None:
            raise ValueError(
                "can't specify a timeout for a non-blocking call")
        if self._value > 0 and not self._waiters:
            self._value -= 1
            return True
        if not blocking:
            return False
        waiter = _Waiter(thread=current_thread())
        self._waiters.append(waiter)
        try:
            granted = waiter.wait(timeout)
        except BaseException:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
            if waiter.done and waiter.result:
                self.release()
            raise
        if not granted and waiter in self._waiters:
            self._waiters.remove(waiter)
        return bool(granted)

    def release(self, n=1):
        for _ in range(n):
            self._value += 1
            while self._value > 0 and self._waiters:
                waiter = self._waiters.popleft()
                if waiter.done:
                    continue
                self._value -= 1
                waiter.wake(True)
                break

    __enter__ = acquire

    def __exit__(self, *exc):
        self.release()


class BoundedSemaphore(Semaphore):
    def __init__(self, value=1):
        super().__init__(value)
        self._initial_value = value

    def release(self, n=1):
        if self._value + n > self._initial_value:
            raise ValueError(
                "Semaphore released too many times")
        super().release(n)


class BrokenBarrierError(RuntimeError):
    pass


class Barrier(_UnimplementedFallback):
    def __init__(self, parties, action=None, timeout=None):
        if parties < 1:
            raise ValueError("parties must be > 0")
        self._parties = parties
        self._action = action
        self._timeout = timeout
        self._count = 0
        self._generation = 0
        self._broken = False
        self._waiters = []

    @property
    def parties(self):
        return self._parties

    @property
    def n_waiting(self):
        return self._count

    @property
    def broken(self):
        return self._broken

    def wait(self, timeout=None):
        if self._broken:
            raise BrokenBarrierError
        if timeout is None:
            timeout = self._timeout
        index = self._count
        self._count += 1
        if self._count == self._parties:
            # 最後の到着者: action 実行後に全員解放
            self._count = 0
            self._generation += 1
            waiters, self._waiters = self._waiters, []
            try:
                if self._action is not None:
                    self._action()
            except BaseException:
                self._broken = True
                for waiter in waiters:
                    waiter.wake(False)
                raise
            for waiter in waiters:
                waiter.wake(True)
            return index
        waiter = _Waiter(thread=current_thread())
        self._waiters.append(waiter)
        generation = self._generation
        try:
            released = waiter.wait(timeout)
        finally:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
        if self._broken or generation != self._generation and not released:
            raise BrokenBarrierError
        if not released:
            # timeout: バリアを壊して他も起こす
            self._broken = True
            self._count = 0
            waiters, self._waiters = self._waiters, []
            for other in waiters:
                other.wake(False)
            raise BrokenBarrierError
        return index

    def reset(self):
        if self._waiters:
            self._broken = True
            waiters, self._waiters = self._waiters, []
            for waiter in waiters:
                waiter.wake(False)
        self._count = 0
        self._generation += 1
        self._broken = False

    def abort(self):
        self._broken = True
        self._count = 0
        waiters, self._waiters = self._waiters, []
        for waiter in waiters:
            waiter.wake(False)


class local:
    """スレッドローカル。ident ごとの dict で分離する。

    制限: サブクラスの __init__ は生成スレッドでのみ呼ばれる
    （他スレッド初回アクセス時の再初期化はしない）。
    """

    def __init__(self, **kwargs):
        object.__setattr__(self, "_local__dicts", {})
        _locals_registry.add(self)
        if kwargs:
            self.__dict__.update(kwargs)

    def _thread_dict(self):
        dicts = object.__getattribute__(self, "_local__dicts")
        ident = get_ident()
        if ident not in dicts:
            dicts[ident] = {}
        return dicts[ident]

    def _drop_thread(self, ident):
        object.__getattribute__(self, "_local__dicts").pop(ident, None)

    @property
    def __dict__(self):
        return self._thread_dict()

    def __getattr__(self, name):
        try:
            return self._thread_dict()[name]
        except KeyError:
            raise AttributeError(name) from None

    def __setattr__(self, name, value):
        self._thread_dict()[name] = value

    def __delattr__(self, name):
        try:
            del self._thread_dict()[name]
        except KeyError:
            raise AttributeError(name) from None


# ---- Worker 連携（内部 API） ----

def _avfs_join_non_daemon():
    """main 終了後、非 daemon スレッドの完了まで待つ（実 Python 互換）。"""
    # threading._register_atexit 分（ThreadPoolExecutor の _python_exit 等）
    while _atexit_callbacks:
        _atexit_callbacks.pop()()
    while True:
        alive = [t for t in list(_threads.values())
                 if t is not _main_thread and not t.daemon
                 and t.is_alive()]
        if not alive:
            return
        for thread in alive:
            thread.join()


def _avfs_abort_all():
    """daemon スレッド等を畳む。全待機者を起こし、abort 例外で抜けさせる。"""
    global _aborted
    _aborted = True
    for waiter in list(_pending_waiters):
        waiter.wake(False)


def _avfs_gui_yield():
    """GUI ループ用: 他スレッドが居れば 1 回譲る（poll 上限と併用）。"""
    if len(_threads) <= 1:
        return False
    if _bridge is None or run_sync is None or not can_run_sync():
        return False
    _sleep(0)
    return True


__all__ = [
    "Barrier", "BoundedSemaphore", "BrokenBarrierError", "Condition",
    "Event", "ExceptHookArgs", "Lock", "RLock", "Semaphore",
    "TIMEOUT_MAX", "Thread", "Timer", "active_count", "current_thread",
    "enumerate", "excepthook", "get_ident", "get_native_id",
    "getprofile", "gettrace", "local", "main_thread", "setprofile",
    "settrace", "stack_size",
]
