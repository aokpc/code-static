"""PySide6.QtCore 互換シムの最小サブセット。

Qt 定数、Signal、QObject、QTimer、QPoint/QSize/QRect、QEvent、
QUrl、モデル/ビュー基底（QModelIndex / QAbstractItemModel）、
QThread（threading 協調実行シムへの接続。Signal の queued 配送、
moveToThread、QTimer のスレッド帰属を含む）。
プロパティシステム、メタオブジェクト等は無い。

QThread の前提: threading は協調実行シム
（src/display/python-shim/_avfs_threading.py、JSPI stack
switching）であること。JSPI が無い環境（Safari 等）では
threading シム同様 QThread.start とブロッキング操作
（wait / BlockingQueuedConnection）が RuntimeError になる。
プリエンプションは無く、terminate() は強制終了できない
（exec ループ終了＋中断要求フラグのみ。run() 上書き側は
isInterruptionRequested() をポーリングすること）。
"""

import math
import collections
import inspect
import os
import sys
import time
import traceback


class Qt:
    # AlignmentFlag
    AlignLeft = 0x0001
    AlignRight = 0x0002
    AlignHCenter = 0x0004
    AlignJustify = 0x0008
    AlignTop = 0x0020
    AlignBottom = 0x0040
    AlignVCenter = 0x0080
    AlignCenter = AlignHCenter | AlignVCenter

    # Orientation
    Horizontal = 1
    Vertical = 2

    # ScrollBarPolicy（値は Qt の列挙に合わせる）
    ScrollBarAsNeeded = 0
    ScrollBarAlwaysOff = 1
    ScrollBarAlwaysOn = 2

    # MouseButton
    NoButton = 0
    LeftButton = 1
    RightButton = 2
    MiddleButton = 4

    # KeyboardModifier
    NoModifier = 0
    ShiftModifier = 0x02000000
    ControlModifier = 0x04000000
    AltModifier = 0x08000000
    MetaModifier = 0x10000000

    # Key（主要キーのみ。値は Qt の Key 列挙に合わせた近似）
    Key_Escape = 0x01000000
    Key_Tab = 0x01000001
    Key_Backspace = 0x01000003
    Key_Return = 0x01000004
    Key_Enter = 0x01000005
    Key_Delete = 0x01000007
    Key_Home = 0x01000010
    Key_End = 0x01000011
    Key_Left = 0x01000012
    Key_Up = 0x01000013
    Key_Right = 0x01000014
    Key_Down = 0x01000015
    Key_Space = 0x20
    Key_0 = 0x30
    Key_9 = 0x39
    Key_A = 0x41
    Key_Z = 0x5A
    Key_F1 = 0x01000030
    Key_F12 = 0x0100003B

    # ItemDataRole（値は Qt の列挙に合わせる）
    DisplayRole = 0
    DecorationRole = 1
    EditRole = 2
    ToolTipRole = 3
    StatusTipRole = 4
    WhatsThisRole = 5
    FontRole = 6
    TextAlignmentRole = 7
    BackgroundRole = 8
    ForegroundRole = 9
    CheckStateRole = 10
    AccessibleTextRole = 11
    AccessibleDescriptionRole = 12
    SizeHintRole = 13
    InitialSortOrderRole = 14
    UserRole = 256

    # CheckState
    Unchecked = 0
    PartiallyChecked = 1
    Checked = 2

    # ConnectionType（値は Qt の列挙に合わせる）
    AutoConnection = 0
    DirectConnection = 1
    QueuedConnection = 2
    BlockingQueuedConnection = 3
    UniqueConnection = 0x80

    # ItemFlag（主要なもののみ）
    NoItemFlags = 0
    ItemIsSelectable = 1
    ItemIsEditable = 2
    ItemIsDragEnabled = 4
    ItemIsDropEnabled = 8
    ItemIsUserCheckable = 16
    ItemIsEnabled = 32
    ItemIsAutoTristate = 64
    ItemNeverHasChildren = 128
    ItemIsUserTristate = 256


def _threading():
    """現在の threading モジュール（協調実行シム）を遅延取得する。

    Worker が実行ごとに sys.modules['threading'] を差し替えるため、
    import 時の参照を掴まず毎回引く（warm 再利用対策）。
    """
    module = sys.modules.get("threading")
    if module is None:
        import threading as module
    return module


def _call_slot(slot, args):
    # Qt と同様、スロットはシグナルより少ない引数で受けてよい
    try:
        params = inspect.signature(slot).parameters.values()
        if any(p.kind == inspect.Parameter.VAR_POSITIONAL
               for p in params):
            slot(*args)
        else:
            count = sum(
                1 for p in params
                if p.kind in (inspect.Parameter.POSITIONAL_ONLY,
                              inspect.Parameter.POSITIONAL_OR_KEYWORD))
            slot(*args[:count])
    except (TypeError, ValueError):
        slot(*args)


class _BoundSignal:
    """接続タイプ付き Signal。

    AutoConnection（既定）: 受信側の帰属スレッドが emit スレッドと
    同じなら direct、違えば queued（受信スレッドのイベントキューへ
    投函し、そのスレッドのイベントループで処理）。受信側の帰属は、
    QObject の bound method ならそのオブジェクトの thread()、
    それ以外（lambda / 関数）は connect したスレッドとする。
    """

    def __init__(self, owner=None):
        self._owner = owner
        self._slots = []  # (slot, connection_type, connect_thread)

    def connect(self, slot, type=Qt.AutoConnection):
        type = int(type)
        unique = bool(type & Qt.UniqueConnection)
        type &= ~Qt.UniqueConnection
        if unique and any(s == slot for s, _, _ in self._slots):
            return False
        if not unique and any(s == slot and t == type
                              for s, t, _ in self._slots):
            return True  # 既存シム互換: 同一接続の重複は無視
        self._slots.append((slot, type, QThread.currentThread()))
        return True

    def disconnect(self, slot=None):
        if slot is None:
            self._slots = []
        else:
            self._slots = [entry for entry in self._slots
                           if entry[0] != slot]
        return True

    def _receiver_thread(self, slot, connect_thread):
        receiver = getattr(slot, "__self__", None)
        if isinstance(receiver, QObject):
            return receiver.thread()
        return connect_thread

    def emit(self, *args):
        current = QThread.currentThread()
        for slot, type, connect_thread in list(self._slots):
            receiver_thread = self._receiver_thread(
                slot, connect_thread)
            if type == Qt.DirectConnection or (
                    type == Qt.AutoConnection
                    and receiver_thread is current):
                _call_slot(slot, args)
            elif type == Qt.BlockingQueuedConnection:
                if receiver_thread is current:
                    raise RuntimeError(
                        "BlockingQueuedConnection to the same thread "
                        "would deadlock")
                done = _threading().Event()
                error = []

                def deliver(slot=slot, args=args):
                    try:
                        _call_slot(slot, args)
                    except BaseException as exc:  # 送信側へ伝播
                        error.append(exc)
                    finally:
                        done.set()

                receiver_thread._post_event(deliver)
                done.wait()
                if error:
                    raise error[0]
            else:  # QueuedConnection / Auto の別スレッド
                receiver_thread._post_event(
                    lambda slot=slot, args=args: _call_slot(slot, args))


class Signal:
    """クラス属性として宣言する最小 Signal。型引数は受理のみ。

        class Counter(QObject):
            changed = Signal(int)
    """

    def __init__(self, *types):
        self.types = types
        self._name = None

    def __set_name__(self, owner, name):
        self._name = name

    def __get__(self, obj, objtype=None):
        if obj is None:
            return self
        store = obj.__dict__.setdefault("_signals", {})
        if self._name not in store:
            store[self._name] = _BoundSignal(obj)
        return store[self._name]


class QObject:
    def __init__(self, parent=None):
        self._parent = parent
        self._children = []
        # スレッド帰属（thread affinity）。生成スレッドが既定
        self._thread_affinity = QThread.currentThread()
        if parent is not None and hasattr(parent, "_children"):
            parent._children.append(self)
            if hasattr(parent, "_thread_affinity"):
                self._thread_affinity = parent._thread_affinity

    def parent(self):
        return self._parent

    def children(self):
        return list(self._children)

    def thread(self):
        return getattr(self, "_thread_affinity", None) \
            or QThread.currentThread()

    def moveToThread(self, thread):
        """帰属スレッドを変更する（子も一緒に移動）。

        実 Qt と同じく、親を持つオブジェクトは移動できない。
        移動は現在の帰属スレッドからしか行えない（push のみ）。
        移動先スレッドにイベントループ（QThread.exec / GUI の
        QApplication.exec）が無ければ queued 配送は処理されない。
        """
        if self._parent is not None:
            raise RuntimeError(
                "moveToThread: cannot move an object with a parent")
        if QThread.currentThread() is not self.thread():
            raise RuntimeError(
                "moveToThread: can only push an object from its "
                "own thread")
        if not isinstance(thread, QThread):
            raise TypeError("moveToThread: expected QThread")
        self._set_thread_affinity(thread)
        return True

    def _set_thread_affinity(self, thread):
        self._thread_affinity = thread
        for child in self._children:
            if isinstance(child, QObject):
                child._set_thread_affinity(thread)


_gui_thread = None
_plain_thread_wrappers = {}  # threading ident -> QThread（素の Thread 用）
_running_qthreads = set()


def _init_qthread_fields(obj):
    obj._event_queue = collections.deque()
    obj._wake_event = None  # 遅延生成（threading 差し替え対策）
    obj._thread_obj = None
    obj._running = False
    obj._finished_flag = False
    obj._exec_exit_code = None
    obj._interruption_requested = False
    obj._priority = QThread.InheritPriority
    obj._stack_size = 0


class QThread(QObject):
    """threading 協調実行シムへの QThread 接続。

    run() 上書き、または既定 run() のイベントループ（exec）で
    queued Signal / QTimer を処理する。ワーカースレッドから emit
    された Signal は既定（AutoConnection）で受信側帰属スレッドへ
    queued 配送されるため、GUI 更新は GUI スレッドで処理される。

    制限:
    - JSPI 無し環境では start / wait 等が RuntimeError
      （threading シムと同じ）。
    - プリエンプション無し。CPU バウンドな run() は yield 点
      （sleep / ブロッキング API）まで他スレッドを止める。
    - terminate() は強制終了できない。exec ループ終了と
      isInterruptionRequested() フラグのみ。run() 上書き側は
      フラグをポーリングして自ら戻ること。
    - スレッドは daemon として開始する。完了を保証したい場合は
      wait() すること（実 Qt の「実行中 QThread 破棄で abort」
      相当の検査は無い）。
    """

    started = Signal()
    finished = Signal()

    IdlePriority = 0
    LowestPriority = 1
    LowPriority = 2
    NormalPriority = 3
    HighPriority = 4
    HighestPriority = 5
    TimeCriticalPriority = 6
    InheritPriority = 7

    def __init__(self, parent=None):
        super().__init__(parent)
        _init_qthread_fields(self)

    # -- スレッド同一性 --
    @staticmethod
    def currentThread():
        threading = _threading()
        current = threading.current_thread()
        if current is threading.main_thread():
            global _gui_thread
            if _gui_thread is None:
                # QObject.__init__ が currentThread を再入呼び出し
                # するため、先に登録してから初期化する
                _gui_thread = object.__new__(QThread)
                _init_qthread_fields(_gui_thread)
                QObject.__init__(_gui_thread)
                _gui_thread._thread_obj = current
                _gui_thread._running = True
            return _gui_thread
        wrapper = getattr(current, "_avfs_qthread", None)
        if wrapper is not None:
            return wrapper
        # 素の threading.Thread から呼ばれた場合のラッパー
        wrapper = _plain_thread_wrappers.get(current.ident)
        if wrapper is None:
            wrapper = object.__new__(QThread)
            _plain_thread_wrappers[current.ident] = wrapper
            _init_qthread_fields(wrapper)
            QObject.__init__(wrapper)
            wrapper._thread_obj = current
            wrapper._running = True
        return wrapper

    @staticmethod
    def currentThreadId():
        return _threading().get_ident()

    @staticmethod
    def idealThreadCount():
        return os.cpu_count() or 1

    # -- 実行 --
    def run(self):
        """既定はイベントループ。サブクラスで上書き可。"""
        self.exec()

    def start(self, priority=InheritPriority):
        if self._running:
            return
        self._priority = int(priority)
        self._finished_flag = False
        self._exec_exit_code = None
        self._interruption_requested = False
        threading = _threading()
        thread = threading.Thread(
            target=self._bootstrap, name=type(self).__name__,
            daemon=True)
        self._thread_obj = thread
        # JSPI 無し環境ではここで RuntimeError（threading シム仕様）
        thread.start()
        self._running = True
        _running_qthreads.add(self)

    def _bootstrap(self):
        threading = _threading()
        threading.current_thread()._avfs_qthread = self
        self._running = True
        try:
            self.started.emit()
            self.run()
        finally:
            self._running = False
            self._finished_flag = True
            _running_qthreads.discard(self)
            _plain_thread_wrappers.pop(
                threading.current_thread().ident, None)
            # QThread オブジェクトの帰属（通常 GUI）へ queued 配送
            self.finished.emit()

    def isRunning(self):
        return bool(self._running
                    and self._thread_obj is not None
                    and self._thread_obj.is_alive())

    def isFinished(self):
        return self._finished_flag

    def wait(self, timeout=None):
        """終了まで待つ。timeout は ms。終了したら True。

        GUI スレッドから待つ間、queued Signal は処理されない
        （実 Qt と同じくイベントループが回らないため）。
        """
        if self._thread_obj is None:
            return True
        if QThread.currentThread() is self:
            return False
        self._thread_obj.join(
            None if timeout is None else timeout / 1000.0)
        return not self._thread_obj.is_alive()

    # -- イベントループ（このスレッド内でのみ呼べる） --
    def exec(self):
        if QThread.currentThread() is not self:
            raise RuntimeError(
                "QThread.exec can only be called from its own thread")
        self._exec_exit_code = None
        while self._exec_exit_code is None:
            _process_queued_events(self)
            _fire_due_timers(self)
            if self._exec_exit_code is not None:
                break
            wake = self._wake()
            wake.clear()
            if self._event_queue:
                continue
            timeout_ms = _next_timer_timeout_ms(self)
            wake.wait(None if timeout_ms is None
                      else timeout_ms / 1000.0)
        return self._exec_exit_code

    exec_ = exec

    def exit(self, code=0):
        self._exec_exit_code = int(code)
        self._wake().set()

    def quit(self):
        self.exit(0)

    def terminate(self):
        """強制終了はできない（協調実行）。exec ループを終了させ、
        中断要求フラグを立てるのみ。"""
        self.requestInterruption()
        self.exit(0)

    def requestInterruption(self):
        self._interruption_requested = True

    def isInterruptionRequested(self):
        return self._interruption_requested

    # -- 優先度・スタック（受理のみ） --
    def setPriority(self, priority):
        self._priority = int(priority)

    def priority(self):
        return self._priority

    def setStackSize(self, size):
        self._stack_size = int(size)

    def stackSize(self):
        return self._stack_size

    # -- sleep（協調化された time.sleep 経由） --
    @staticmethod
    def sleep(secs):
        time.sleep(secs)

    @staticmethod
    def msleep(msecs):
        time.sleep(msecs / 1000.0)

    @staticmethod
    def usleep(usecs):
        time.sleep(usecs / 1000000.0)

    # -- イベントキュー --
    def _wake(self):
        if self._wake_event is None:
            self._wake_event = _threading().Event()
        return self._wake_event

    def _post_event(self, fn):
        self._event_queue.append(fn)
        self._wake().set()


def _process_queued_events(qthread):
    """qthread 宛 queued 配送を処理する（そのスレッドで呼ぶこと）。

    スロット例外は traceback を出して継続する（イベントループを
    壊さない。BlockingQueuedConnection の例外は送信側へ伝播済み）。
    """
    processed = 0
    for _ in range(len(qthread._event_queue)):
        if not qthread._event_queue:
            break
        fn = qthread._event_queue.popleft()
        try:
            fn()
        except Exception:
            traceback.print_exc()
        processed += 1
    return processed


def _has_queued_events(qthread):
    return bool(qthread._event_queue)


def _any_qthread_running():
    return any(t.isRunning() for t in list(_running_qthreads))


class QPoint:
    def __init__(self, x=0, y=0):
        self._x, self._y = int(x), int(y)

    def x(self):
        return self._x

    def y(self):
        return self._y

    def __eq__(self, other):
        return isinstance(other, QPoint) and \
            (self._x, self._y) == (other._x, other._y)


class QSize:
    def __init__(self, width=0, height=0):
        self._w, self._h = int(width), int(height)

    def width(self):
        return self._w

    def height(self):
        return self._h

    def __eq__(self, other):
        return isinstance(other, QSize) and \
            (self._w, self._h) == (other._w, other._h)


class QRect:
    def __init__(self, x=0, y=0, width=0, height=0):
        if isinstance(x, QPoint) and isinstance(y, QSize):
            x, y, width, height = x.x(), x.y(), y.width(), y.height()
        self._x, self._y = int(x), int(y)
        self._w, self._h = int(width), int(height)

    def x(self):
        return self._x

    def y(self):
        return self._y

    def width(self):
        return self._w

    def height(self):
        return self._h

    def left(self):
        return self._x

    def top(self):
        return self._y

    def right(self):
        return self._x + self._w - 1

    def bottom(self):
        return self._y + self._h - 1

    def contains(self, x, y=None):
        if isinstance(x, QPoint):
            x, y = x.x(), x.y()
        return self._x <= x < self._x + self._w and \
            self._y <= y < self._y + self._h


class QEvent:
    def __init__(self, type_=0):
        self._type = type_
        self._accepted = True

    def type(self):
        return self._type

    def accept(self):
        self._accepted = True

    def ignore(self):
        self._accepted = False

    def isAccepted(self):
        return self._accepted


# アクティブなタイマ一覧（QApplication のイベントループが参照する）
_active_timers = []


class QTimer(QObject):
    timeout = Signal()

    def __init__(self, parent=None):
        super().__init__(parent)
        self._interval = 0
        self._single_shot = False
        self._deadline = None

    def setInterval(self, msec):
        self._interval = int(msec)

    def interval(self):
        return self._interval

    def setSingleShot(self, single):
        self._single_shot = bool(single)

    def isSingleShot(self):
        return self._single_shot

    def isActive(self):
        return self._deadline is not None

    def start(self, msec=None):
        if msec is not None:
            self._interval = int(msec)
        self._deadline = time.monotonic() + self._interval / 1000.0
        if self not in _active_timers:
            _active_timers.append(self)

    def stop(self):
        self._deadline = None
        if self in _active_timers:
            _active_timers.remove(self)

    @staticmethod
    def singleShot(msec, slot):
        timer = QTimer()
        timer.setSingleShot(True)
        timer.timeout.connect(slot)
        timer.start(msec)
        return timer

    def _fire_if_due(self, now):
        if self._deadline is None or now < self._deadline:
            return False
        if self._single_shot:
            self.stop()
        else:
            # 遅れ分は切り捨てて次回を interval 先に置く
            self._deadline = now + self._interval / 1000.0
        self.timeout.emit()
        return True


def _timer_belongs_to(timer, qthread):
    """タイマの帰属スレッド判定。qthread 省略時は GUI スレッド。

    帰属は QTimer 生成時（moveToThread で変更可）のスレッド。
    帰属スレッドにイベントループが無ければ発火しない（実 Qt 同様）。
    """
    if qthread is None:
        qthread = QThread.currentThread()
    return timer.thread() is qthread


def _next_timer_timeout_ms(qthread=None):
    """次タイマ発火までの ms。タイマ無しは None。"""
    deadlines = [t._deadline for t in _active_timers
                 if t._deadline is not None
                 and _timer_belongs_to(t, qthread)]
    if not deadlines:
        return None
    return max(0, math.ceil((min(deadlines) - time.monotonic()) * 1000))


def _fire_due_timers(qthread=None):
    now = time.monotonic()
    fired = False
    for timer in list(_active_timers):
        if not _timer_belongs_to(timer, qthread):
            continue
        fired = timer._fire_if_due(now) or fired
    return fired


class QUrl:
    """最小 QUrl。ローカルパスと文字列保持のみ。"""

    def __init__(self, url=""):
        if isinstance(url, QUrl):
            url = url._url
        self._url = str(url)

    @staticmethod
    def fromLocalFile(path):
        path = str(path)
        if not path.startswith("/"):
            path = "/" + path
        return QUrl("file://" + path)

    def toLocalFile(self):
        if self._url.startswith("file://"):
            return self._url[len("file://"):]
        if "://" not in self._url:
            return self._url
        return ""

    def isValid(self):
        return bool(self._url)

    def isEmpty(self):
        return not self._url

    def toString(self):
        return self._url

    def __str__(self):
        return self._url

    def __repr__(self):
        return f"QUrl({self._url!r})"

    def __eq__(self, other):
        return isinstance(other, QUrl) and self._url == other._url


class QModelIndex:
    """モデル内位置。無効インデックスは row/column = -1。

    実 Qt と違いモデルへの弱参照ではなく強参照を持つ（シム規模では
    問題にならない）。parent は持たない（フラットモデル前提。
    ツリーは QAbstractItemModel.parent() の上書きで近似する）。
    """

    __slots__ = ("_row", "_column", "_model", "_internal")

    def __init__(self, row=-1, column=-1, model=None, internal=None):
        self._row = int(row)
        self._column = int(column)
        self._model = model
        self._internal = internal

    def row(self):
        return self._row

    def column(self):
        return self._column

    def isValid(self):
        return self._row >= 0 and self._column >= 0 \
            and self._model is not None

    def model(self):
        return self._model

    def data(self, role=Qt.DisplayRole):
        if not self.isValid():
            return None
        return self._model.data(self, role)

    def parent(self):
        if not self.isValid():
            return QModelIndex()
        return self._model.parent(self)

    def sibling(self, row, column):
        if self._model is None:
            return QModelIndex()
        return self._model.index(row, column, self.parent())

    def internalPointer(self):
        return self._internal

    def __eq__(self, other):
        return isinstance(other, QModelIndex) and \
            (self._row, self._column, self._model) == \
            (other._row, other._column, other._model)

    def __hash__(self):
        return hash((self._row, self._column, id(self._model)))

    def __repr__(self):
        return f"QModelIndex({self._row}, {self._column})"


class QAbstractItemModel(QObject):
    """モデル/ビューの最小基底（実 PySide6 でも QtCore 配置）。

    サブクラスは rowCount / columnCount / data を上書きする。
    index() は範囲内なら有効インデックスを返す既定実装。
    変更通知は dataChanged / rowsInserted / rowsRemoved /
    layoutChanged / modelReset シグナルでビューへ伝える。
    """

    dataChanged = Signal(QModelIndex, QModelIndex)
    headerDataChanged = Signal(int, int, int)
    rowsInserted = Signal(QModelIndex, int, int)
    rowsRemoved = Signal(QModelIndex, int, int)
    columnsInserted = Signal(QModelIndex, int, int)
    columnsRemoved = Signal(QModelIndex, int, int)
    layoutChanged = Signal()
    modelReset = Signal()

    def __init__(self, parent=None):
        super().__init__(parent)

    def index(self, row, column, parent=None):
        if parent is not None and parent.isValid():
            # フラットモデル前提: 子は無い。ツリーは上書きする
            return QModelIndex()
        if 0 <= row < self.rowCount() and \
                0 <= column < self.columnCount():
            return QModelIndex(row, column, self)
        return QModelIndex()

    def createIndex(self, row, column, internal=None):
        return QModelIndex(row, column, self, internal)

    def parent(self, index=None):
        return QModelIndex()

    def rowCount(self, parent=None):
        return 0

    def columnCount(self, parent=None):
        return 0

    def hasIndex(self, row, column, parent=None):
        return self.index(row, column, parent).isValid()

    def data(self, index, role=Qt.DisplayRole):
        return None

    def setData(self, index, value, role=Qt.EditRole):
        return False

    def headerData(self, section, orientation, role=Qt.DisplayRole):
        return None

    def flags(self, index):
        if not index.isValid():
            return Qt.NoItemFlags
        return Qt.ItemIsEnabled | Qt.ItemIsSelectable

    def sibling(self, row, column, index):
        return self.index(row, column, index.parent())


class QAbstractListModel(QAbstractItemModel):
    def columnCount(self, parent=None):
        return 1


class QAbstractTableModel(QAbstractItemModel):
    pass
