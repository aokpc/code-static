"""pyserial 互換シムの共通部（serialutil 相当）。

実 pyserial 3.5 は pure Python で pip install 自体は通るが、
serialposix が /dev/tty* の実 fd 前提のため、ブラウザ内では
ポートを開けない（list_ports も emscripten 未対応で ImportError）。
そのため socket シムと同方式で /avfs-shims/serial へ自前実装を
設置し、実体はホスト側 WebSerial（navigator.serial）へ SAB 同期
RPC + 受信リングで中継する（src/avfs/serial/web-serial.js）。

JS ブリッジは builtins.__avfs_serial_bridge__ に差し込まれる
（python.worker.js の makeSerialBridge）。チャネル無し実行では
import と定数・loop:// は使え、実ポート open で SerialException。
serial_for_url('arduinosim://') は同じチャネルで Arduino
エミュレータの Serial へ接続する（エミュレータでスケッチが
読み込まれていないと open は SerialException、baudrate 等は
無視、信号線は固定値。実行中にエミュレータが終了すると
read は EOF（空）になり write はエラーになる）。

制限:
- 同時に開けるポートはプロセスあたり1つまで（実ポートと
  arduinosim:// は排他）
- ポート選択はブラウザのピッカー（ユーザー操作）必須。
  open 時に通知のボタンから選択する。許可済みポートは
  'webserial:<番号>'（list_ports の device）で再選択なしに開ける
- WebSerial は Chrome / Edge デスクトップのみ（Safari / Firefox
  は navigator.serial 自体が無い）
- xonxoff / dsrdtr は WebSerial に無いため無視する（警告1回）
- fileno() は -1。select / asyncio の fd 前提経路は使えない
"""

import builtins
import io
import sys
import time

try:
    from pyodide.ffi import to_js as _to_js
except Exception:  # Pyodide 外（ホスト CPython での単体検証等）
    _to_js = None

PARITY_NONE, PARITY_EVEN, PARITY_ODD, PARITY_MARK, PARITY_SPACE = \
    'N', 'E', 'O', 'M', 'S'
STOPBITS_ONE, STOPBITS_ONE_POINT_FIVE, STOPBITS_TWO = 1, 1.5, 2
FIVEBITS, SIXBITS, SEVENBITS, EIGHTBITS = 5, 6, 7, 8

CR = b'\r'
LF = b'\n'
CRLF = b'\r\n'


class SerialException(IOError):
    """pyserial の SerialException 相当。"""


class SerialTimeoutException(SerialException):
    """write timeout 等。"""


class PortNotOpenError(SerialException):
    def __init__(self):
        super().__init__('Attempting to use a port that is not open')


def to_bytes(seq):
    if isinstance(seq, bytes):
        return seq
    if isinstance(seq, bytearray):
        return bytes(seq)
    if isinstance(seq, memoryview):
        return seq.tobytes()
    if isinstance(seq, str):
        raise TypeError('unicode strings are not supported, '
                        'please encode to bytes')
    return bytes(seq)


def iterbytes(b):
    return (bytes([x]) for x in b)


class Timeout:
    """pyserial の Timeout 相当（残り時間計算）。"""

    def __init__(self, duration):
        self.duration = duration
        self.target_time = None
        if duration is not None:
            self.target_time = time.monotonic() + duration

    def time_left(self):
        if self.duration is None:
            return None
        return max(0.0, self.target_time - time.monotonic())

    def expired(self):
        return self.duration is not None and self.time_left() <= 0


def _bridge():
    return getattr(builtins, '__avfs_serial_bridge__', None)


def _to_js_bytes(view):
    if _to_js is not None:
        return _to_js(view)
    return bytes(view)


def _from_js_bytes(proxy):
    if proxy is None:
        return b''
    to_py = getattr(proxy, 'to_py', None)
    if to_py is not None:
        return bytes(to_py())
    return bytes(proxy)


_warned = set()


def _warn_once(key, message):
    if key in _warned:
        return
    _warned.add(key)
    print(f'warning: {message}', file=sys.stderr)


class SerialBase(io.RawIOBase):
    """pyserial SerialBase 相当の共通 API。

    実ポート入出力は _read_available / _write / _open_port 等の
    フックで派生クラス（Serial / LoopbackSerial）が担う。
    """

    BAUDRATES = (50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800,
                 2400, 4800, 9600, 19200, 38400, 57600, 115200,
                 230400, 460800, 500000, 576000, 921600, 1000000,
                 1152000, 1500000, 2000000, 2500000, 3000000,
                 3500000, 4000000)
    BYTESIZES = (FIVEBITS, SIXBITS, SEVENBITS, EIGHTBITS)
    PARITIES = (PARITY_NONE, PARITY_EVEN, PARITY_ODD, PARITY_MARK,
                PARITY_SPACE)
    STOPBITS = (STOPBITS_ONE, STOPBITS_ONE_POINT_FIVE, STOPBITS_TWO)

    def __init__(self, port=None, baudrate=9600, bytesize=EIGHTBITS,
                 parity=PARITY_NONE, stopbits=STOPBITS_ONE,
                 timeout=None, xonxoff=False, rtscts=False,
                 write_timeout=None, dsrdtr=False,
                 inter_byte_timeout=None, exclusive=None, **kwargs):
        if kwargs:
            raise TypeError(
                f'__init__() got unexpected keyword arguments '
                f'{sorted(kwargs)}')
        self._port = None
        self._baudrate = None
        self._bytesize = None
        self._parity = None
        self._stopbits = None
        self._timeout = None
        self._write_timeout = None
        self._inter_byte_timeout = None
        self._xonxoff = False
        self._rtscts = False
        self._dsrdtr = False
        self._exclusive = None
        self.is_open = False
        self._dtr = True
        self._rts = True
        self._break = False
        # 値検証付きセッターを通す（open はまだしない）
        self.port = port
        self.baudrate = baudrate
        self.bytesize = bytesize
        self.parity = parity
        self.stopbits = stopbits
        self.timeout = timeout
        self.xonxoff = xonxoff
        self.rtscts = rtscts
        self.write_timeout = write_timeout
        self.dsrdtr = dsrdtr
        self.inter_byte_timeout = inter_byte_timeout
        self.exclusive = exclusive
        if port is not None:
            self.open()

    # --- 設定プロパティ ---
    @property
    def port(self):
        return self._port

    @port.setter
    def port(self, value):
        if value is not None and not isinstance(value, str):
            raise ValueError(f'"port" must be None or a string, '
                             f'not {type(value).__name__}')
        was_open = self.is_open
        if was_open:
            self.close()
        self._port = value
        if was_open and value is not None:
            self.open()

    @property
    def baudrate(self):
        return self._baudrate

    @baudrate.setter
    def baudrate(self, value):
        if value is not None and value <= 0:
            raise ValueError(f'Not a valid baudrate: {value!r}')
        self._baudrate = value
        self._reconfigure()

    @property
    def bytesize(self):
        return self._bytesize

    @bytesize.setter
    def bytesize(self, value):
        if value not in self.BYTESIZES:
            raise ValueError(f'Not a valid byte size: {value!r}')
        self._bytesize = value
        self._reconfigure()

    @property
    def parity(self):
        return self._parity

    @parity.setter
    def parity(self, value):
        if isinstance(value, str):
            value = value.upper()
        if value not in self.PARITIES:
            raise ValueError(f'Not a valid parity: {value!r}')
        self._parity = value
        self._reconfigure()

    @property
    def stopbits(self):
        return self._stopbits

    @stopbits.setter
    def stopbits(self, value):
        if value not in self.STOPBITS:
            raise ValueError(f'Not a valid stop bit size: {value!r}')
        self._stopbits = value
        self._reconfigure()

    @property
    def timeout(self):
        return self._timeout

    @timeout.setter
    def timeout(self, value):
        if value is not None and value < 0:
            raise ValueError(f'Not a valid timeout: {value!r}')
        self._timeout = value

    @property
    def write_timeout(self):
        return self._write_timeout

    @write_timeout.setter
    def write_timeout(self, value):
        if value is not None and value < 0:
            raise ValueError(f'Not a valid timeout: {value!r}')
        self._write_timeout = value

    @property
    def inter_byte_timeout(self):
        return self._inter_byte_timeout

    @inter_byte_timeout.setter
    def inter_byte_timeout(self, value):
        if value is not None and value < 0:
            raise ValueError(f'Not a valid timeout: {value!r}')
        self._inter_byte_timeout = value

    @property
    def xonxoff(self):
        return self._xonxoff

    @xonxoff.setter
    def xonxoff(self, value):
        self._xonxoff = bool(value)

    @property
    def rtscts(self):
        return self._rtscts

    @rtscts.setter
    def rtscts(self, value):
        self._rtscts = bool(value)
        self._reconfigure()

    @property
    def dsrdtr(self):
        return self._dsrdtr

    @dsrdtr.setter
    def dsrdtr(self, value):
        self._dsrdtr = bool(value)

    @property
    def exclusive(self):
        return self._exclusive

    @exclusive.setter
    def exclusive(self, value):
        self._exclusive = value

    def _reconfigure(self):
        # open 中の設定変更はホスト側で閉じて開き直す
        if self.is_open:
            self._reconfigure_port()

    def get_settings(self):
        return {
            'baudrate': self._baudrate,
            'bytesize': self._bytesize,
            'parity': self._parity,
            'stopbits': self._stopbits,
            'xonxoff': self._xonxoff,
            'dsrdtr': self._dsrdtr,
            'rtscts': self._rtscts,
            'timeout': self._timeout,
            'write_timeout': self._write_timeout,
            'inter_byte_timeout': self._inter_byte_timeout,
        }

    def apply_settings(self, d):
        for key, value in d.items():
            setattr(self, key, value)

    # --- 派生クラス用フック ---
    def _open_port(self):
        raise NotImplementedError

    def _close_port(self):
        raise NotImplementedError

    def _reconfigure_port(self):
        pass

    def _read_available(self, size):
        raise NotImplementedError

    def _available(self):
        raise NotImplementedError

    def _write(self, data):
        raise NotImplementedError

    def _flush(self):
        pass

    def _reset_input(self):
        pass

    def _reset_output(self):
        pass

    def _set_signals(self, dtr=None, rts=None, break_=None):
        pass

    def _get_signals(self):
        return {}

    def _wait_ms(self, ms):
        # 他スレッドが居れば協調 sleep、単独ならブリッジ待ち
        time.sleep(ms / 1000.0)

    # --- open / close ---
    def open(self):
        if self.is_open:
            raise SerialException('Port is already open.')
        if self._port is None:
            raise SerialException('Port must be configured before it '
                                  'can be used.')
        if self._xonxoff or self._dsrdtr:
            _warn_once('flow',
                       'xonxoff/dsrdtr are not supported by WebSerial; '
                       'ignoring')
        self._open_port()
        self.is_open = True

    def close(self):
        if self.is_open:
            self.is_open = False
            self._close_port()

    def __enter__(self):
        if not self.is_open:
            self.open()
        return self

    def __exit__(self, *args):
        self.close()

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass

    # --- 読み書き ---
    def read(self, size=1):
        if not self.is_open:
            raise PortNotOpenError()
        if size is None or size < 0:
            size = 1
        chunks = []
        total = 0
        timeout = Timeout(self._timeout)
        inter = None
        while total < size:
            data = self._read_available(size - total)
            if data:
                chunks.append(data)
                total += len(data)
                if self._inter_byte_timeout is not None:
                    inter = Timeout(self._inter_byte_timeout)
                continue
            if timeout.expired():
                break
            if inter is not None and inter.expired():
                break
            remain = timeout.time_left()
            if inter is not None:
                left = inter.time_left()
                remain = left if remain is None else min(remain, left)
            wait = 2.0 if remain is None else min(2.0, remain * 1000)
            if wait <= 0:
                break
            self._wait_ms(wait)
        return b''.join(chunks)

    def readinto(self, b):
        data = self.read(len(b))
        n = len(data)
        b[:n] = data
        return n

    def readline(self, size=-1):
        # pyserial は io.IOBase.readline 相当（read(1) の繰り返し）
        line = bytearray()
        while size < 0 or len(line) < size:
            c = self.read(1)
            if not c:
                break
            line += c
            if c == LF:
                break
        return bytes(line)

    def readlines(self, hint=-1):
        lines = []
        total = 0
        while hint < 0 or total < hint:
            line = self.readline()
            if not line:
                break
            lines.append(line)
            total += len(line)
        return lines

    def read_until(self, expected=LF, size=None):
        if isinstance(expected, str):
            expected = expected.encode()
        buf = bytearray()
        while True:
            c = self.read(1)
            if not c:
                break
            buf += c
            if buf.endswith(expected):
                break
            if size is not None and len(buf) >= size:
                break
        return bytes(buf)

    # 旧名
    readUntil = read_until

    def write(self, data):
        if not self.is_open:
            raise PortNotOpenError()
        data = to_bytes(data)
        if not data:
            return 0
        return self._write(data)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        if not self.is_open:
            raise PortNotOpenError()
        self._flush()

    def reset_input_buffer(self):
        if not self.is_open:
            raise PortNotOpenError()
        self._reset_input()

    def reset_output_buffer(self):
        if not self.is_open:
            raise PortNotOpenError()
        self._reset_output()

    # 旧名
    flushInput = reset_input_buffer
    flushOutput = reset_output_buffer

    @property
    def in_waiting(self):
        if not self.is_open:
            raise PortNotOpenError()
        return self._available()

    @property
    def out_waiting(self):
        if not self.is_open:
            raise PortNotOpenError()
        return 0

    def inWaiting(self):
        return self.in_waiting

    def outWaiting(self):
        return self.out_waiting

    # --- 信号線 ---
    @property
    def dtr(self):
        return self._dtr

    @dtr.setter
    def dtr(self, value):
        self._dtr = bool(value)
        if self.is_open:
            self._set_signals(dtr=self._dtr)

    @property
    def rts(self):
        return self._rts

    @rts.setter
    def rts(self, value):
        self._rts = bool(value)
        if self.is_open:
            self._set_signals(rts=self._rts)

    def setDTR(self, value=True):
        self.dtr = value

    def setRTS(self, value=True):
        self.rts = value

    @property
    def break_condition(self):
        return self._break

    @break_condition.setter
    def break_condition(self, value):
        self._break = bool(value)
        if self.is_open:
            self._set_signals(break_=self._break)

    def send_break(self, duration=0.25):
        if not self.is_open:
            raise PortNotOpenError()
        self.break_condition = True
        time.sleep(duration)
        self.break_condition = False

    def _signal(self, name):
        if not self.is_open:
            raise PortNotOpenError()
        return bool(self._get_signals().get(name, False))

    @property
    def cts(self):
        return self._signal('cts')

    @property
    def dsr(self):
        return self._signal('dsr')

    @property
    def ri(self):
        return self._signal('ri')

    @property
    def cd(self):
        return self._signal('cd')

    def getCTS(self):
        return self.cts

    def getDSR(self):
        return self.dsr

    def getRI(self):
        return self.ri

    def getCD(self):
        return self.cd

    def fileno(self):
        return -1

    def readable(self):
        return True

    def writable(self):
        return True

    def seekable(self):
        return False

    def __repr__(self):
        return (f'Serial<id=0x{id(self):x}, open={self.is_open}>'
                f'(port={self._port!r}, baudrate={self._baudrate}, '
                f'bytesize={self._bytesize}, parity={self._parity!r}, '
                f'stopbits={self._stopbits}, timeout={self._timeout}, '
                f'xonxoff={self._xonxoff}, rtscts={self._rtscts}, '
                f'dsrdtr={self._dsrdtr})')
