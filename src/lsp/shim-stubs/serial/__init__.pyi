# 自動生成: scripts/gen-shim-stubs.py（手で編集しない）
# 組み込みシムの公開APIのみ。シム未対応のAPIは含まれない。
from .serialutil import SerialBase as SerialBase, SerialException as SerialException, SerialTimeoutException as SerialTimeoutException, PortNotOpenError as PortNotOpenError, Timeout as Timeout, to_bytes as to_bytes, iterbytes as iterbytes, PARITY_NONE as PARITY_NONE, PARITY_EVEN as PARITY_EVEN, PARITY_ODD as PARITY_ODD, PARITY_MARK as PARITY_MARK, PARITY_SPACE as PARITY_SPACE, STOPBITS_ONE as STOPBITS_ONE, STOPBITS_ONE_POINT_FIVE as STOPBITS_ONE_POINT_FIVE, STOPBITS_TWO as STOPBITS_TWO, FIVEBITS as FIVEBITS, SIXBITS as SIXBITS, SEVENBITS as SEVENBITS, EIGHTBITS as EIGHTBITS, CR as CR, LF as LF, CRLF as CRLF

__version__: str
VERSION = __version__
class Serial(SerialBase):
    ...

class ArduinoSimSerial(Serial):
    ...

class LoopbackSerial(SerialBase):
    def __init__(self, *args, **kwargs): ...

def serial_for_url(url, *args, **kwargs): ...
