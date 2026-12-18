"""serial.tools.list_ports 互換シム。

許可済み WebSerial ポート（navigator.serial.getPorts()）を
'webserial:<番号>' という device 名で列挙する。未許可の
ポートはブラウザ仕様で列挙できない（ピッカーで選択する）。
Arduino エミュレータでスケッチが読み込まれていれば
'arduinosim://' も列挙する。
"""

import json

from ..serialutil import _bridge


class ListPortInfo:
    def __init__(self, device, description='n/a', hwid='n/a',
                 vid=None, pid=None):
        self.device = device
        self.name = device
        self.description = description
        self.hwid = hwid
        self.vid = vid
        self.pid = pid
        self.serial_number = None
        self.location = None
        self.manufacturer = None
        self.product = None
        self.interface = None

    def __repr__(self):
        return self.device

    def __str__(self):
        return f'{self.device} - {self.description}'


def comports(include_links=False):
    bridge = _bridge()
    if bridge is None:
        return []
    result = bridge.call('list', '{}', None)
    obj = json.loads(result[0])
    if not obj.get('ok', False):
        return []
    ports = []
    for info in obj.get('ports', []):
        ports.append(ListPortInfo(
            info['device'],
            info.get('description', 'WebSerial port'),
            info.get('hwid', 'n/a'),
            info.get('vid'), info.get('pid')))
    return ports


def grep(regexp, include_links=False):
    import re
    return [p for p in comports(include_links)
            if re.search(regexp, p.device) or
            re.search(regexp, p.description or '') or
            re.search(regexp, p.hwid or '')]
