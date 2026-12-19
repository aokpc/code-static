"""pyserial 互換シム（WebSerial / Arduino エミュレータ中継）。

実 pyserial はブラウザ内でポートを開けないため、socket シムと
同方式で /avfs-shims/serial へ設置し、ホスト側 WebSerial へ
SAB 同期 RPC + 受信リングで中継する。詳細と制限は
serialutil.py の docstring 参照。

使い方:
    import serial
    ser = serial.Serial('webserial', 9600, timeout=1)
    # open 時にブラウザのポート選択ピッカーが出る
    ser.write(b'hello')
    print(ser.readline())

ポート名は任意文字列でよい（'/dev/ttyUSB0' / 'COM3' でも
ピッカーが出る）。許可済みポートは list_ports の device
（'webserial:0' 等）でピッカー無しに開ける。
serial_for_url('loop://') はループバック。
serial_for_url('arduinosim://') は Arduino エミュレータ
（avr8js 内蔵シミュレータ）の Serial と通信する。送信バイトは
スケッチの Serial 入力へ入り、Serial 出力を read できる。
エミュレータでスケッチが読み込まれていないと open は
SerialException になる。baudrate 等の設定は無視される。
"""

import json
import time

from .serialutil import (
    SerialBase, SerialException, SerialTimeoutException,
    PortNotOpenError, Timeout, to_bytes, iterbytes,
    PARITY_NONE, PARITY_EVEN, PARITY_ODD, PARITY_MARK, PARITY_SPACE,
    STOPBITS_ONE, STOPBITS_ONE_POINT_FIVE, STOPBITS_TWO,
    FIVEBITS, SIXBITS, SEVENBITS, EIGHTBITS, CR, LF, CRLF,
    _bridge, _to_js_bytes, _from_js_bytes, _warn_once,
)

__version__ = '3.5'
VERSION = __version__

__all__ = [
    'Serial', 'ArduinoSimSerial', 'SerialBase', 'SerialException',
    'SerialTimeoutException', 'PortNotOpenError', 'Timeout',
    'to_bytes', 'iterbytes', 'serial_for_url', 'VERSION',
    'PARITY_NONE', 'PARITY_EVEN', 'PARITY_ODD', 'PARITY_MARK',
    'PARITY_SPACE', 'STOPBITS_ONE', 'STOPBITS_ONE_POINT_FIVE',
    'STOPBITS_TWO', 'FIVEBITS', 'SIXBITS', 'SEVENBITS', 'EIGHTBITS',
    'CR', 'LF', 'CRLF',
]


def _call(op, payload=None, data=None):
    bridge = _bridge()
    if bridge is None:
        raise SerialException(
            'serial channel not provided: WebSerial is unavailable '
            'in this execution (host must pass serialSab/serialRxSab)')
    result = bridge.call(op, json.dumps(payload or {}),
                         _to_js_bytes(data) if data else None)
    # bridge.call は [json文字列, Uint8Array] を返す
    text = result[0]
    binary = _from_js_bytes(result[1])
    obj = json.loads(text)
    if not obj.get('ok', False):
        raise SerialException(obj.get('error') or f'serial {op} failed')
    return obj, binary


class Serial(SerialBase):
    """WebSerial 実ポート。プロセスあたり同時に1つまで。"""

    def _options(self):
        parity = {'N': 'none', 'E': 'even', 'O': 'odd'}.get(self._parity)
        if parity is None:
            _warn_once('parity',
                       f'parity {self._parity!r} is not supported by '
                       'WebSerial; using none')
            parity = 'none'
        return {
            'port': self._port,
            'baudRate': self._baudrate,
            'dataBits': self._bytesize,
            'stopBits': 2 if self._stopbits == STOPBITS_TWO else 1,
            'parity': parity,
            'flowControl': 'hardware' if self._rtscts else 'none',
        }

    def _open_port(self):
        _call('open', self._options())

    def _close_port(self):
        try:
            _call('close')
        except Exception:
            pass

    def _reconfigure_port(self):
        _call('reconfigure', self._options())

    def _read_available(self, size):
        bridge = _bridge()
        if bridge is None:
            return b''
        return _from_js_bytes(bridge.readAvailable(size))

    def _available(self):
        bridge = _bridge()
        return int(bridge.available()) if bridge is not None else 0

    def _write(self, data):
        obj, _ = _call('write', {}, data)
        return int(obj.get('written', len(data)))

    def _flush(self):
        _call('flush')

    def _reset_input(self):
        bridge = _bridge()
        if bridge is not None:
            bridge.discardRx()

    def _reset_output(self):
        pass

    def _set_signals(self, dtr=None, rts=None, break_=None):
        payload = {}
        if dtr is not None:
            payload['dataTerminalReady'] = dtr
        if rts is not None:
            payload['requestToSend'] = rts
        if break_ is not None:
            payload['break'] = break_
        _call('setSignals', payload)

    def _get_signals(self):
        obj, _ = _call('getSignals')
        return obj.get('signals', {})

    def _wait_ms(self, ms):
        bridge = _bridge()
        if bridge is not None:
            bridge.waitMs(int(ms))
        else:
            time.sleep(ms / 1000.0)


class ArduinoSimSerial(Serial):
    """serial_for_url('arduinosim://') 用。

    Arduino エミュレータの Serial へホスト経由で接続する。
    baudrate 等はホスト側で無視される。エミュレータ未起動
    （スケッチ未読み込み）では open が SerialException。
    """

    def _options(self):
        options = super()._options()
        options['backend'] = 'arduinosim'
        return options


class LoopbackSerial(SerialBase):
    """serial_for_url('loop://') 用ループバック。"""

    def __init__(self, *args, **kwargs):
        self._buf = bytearray()
        super().__init__(*args, **kwargs)

    def _open_port(self):
        pass

    def _close_port(self):
        pass

    def _read_available(self, size):
        data = bytes(self._buf[:size])
        del self._buf[:size]
        return data

    def _available(self):
        return len(self._buf)

    def _write(self, data):
        self._buf += data
        return len(data)

    def _reset_input(self):
        self._buf.clear()


protocol_handler_packages = ['serial.urlhandler']


def serial_for_url(url, *args, **kwargs):
    do_open = not kwargs.pop('do_not_open', False)
    if isinstance(url, str) and url.lower().startswith('loop://'):
        instance = LoopbackSerial(None, *args, **kwargs)
        instance._port = url
        if do_open:
            instance.open()
        return instance
    if isinstance(url, str) and \
            url.lower().startswith('arduinosim://'):
        instance = ArduinoSimSerial(None, *args, **kwargs)
        instance._port = url
        if do_open:
            instance.open()
        return instance
    if isinstance(url, str) and '://' in url:
        raise ValueError(
            f'unsupported URL protocol in code-static serial shim: '
            f'{url!r} (only loop://, arduinosim:// and plain '
            f'port names)')
    instance = Serial(None, *args, **kwargs)
    instance._port = url
    if do_open:
        instance.open()
    return instance
