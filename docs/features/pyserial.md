# pyserial互換シム（serial）

Pythonからシリアル通信を行うためのpyserial互換シムです。
`pip install pyserial` は不要で、組み込みシムが
site-packagesの実pyserialより優先して使われます。
実pyserialはブラウザ内で実ポートを開けないため、
実体はWebSerialへ中継します。

## 使い方

実シリアル機器（WebSerial）:

```python
import serial

ser = serial.Serial('webserial', 9600, timeout=1)
ser.write(b'hello\n')
line = ser.readline()
print(line)
ser.close()
```

- ポート名は任意文字列でよく、`open` 時に通知ボタンが
  表示されます。ボタンをクリックするとポート選択
  ピッカーが開きます（ユーザー操作が必須のため）。
- 許可済みポートはピッカーなしで開けます。名前は
  `serial.tools.list_ports.comports()` で列挙できます。

```python
from serial.tools import list_ports

for port in list_ports.comports():
    print(port.device)  # 例: webserial:0
```

ループバック（送ったバイトがそのまま返る）:

```python
import serial

ser = serial.serial_for_url('loop://', timeout=1)
ser.write(b'abc')
print(ser.read(3))  # b'abc'
```

Arduinoエミュレータの `Serial` と通信:

```python
import serial

ser = serial.serial_for_url('arduinosim://', timeout=1)
ser.write(b'1')          # スケッチのSerial入力へ
print(ser.readline())    # スケッチのSerial出力
```

- エミュレータでスケッチが読み込まれていないと
  `open` が `SerialException` になります。
- シリアルモニタ等と共存でき、複数プロセスが同時に
  購読できます。実行中にエミュレータが終了すると
  `read` はEOF、`write` はエラーになります
  （再開後は開き直してください）。
- ボーレート等の設定は無視され、信号線は固定値です
  （`cts` / `dsr` / `cd` は真、`ri` は偽）。
- スケッチ読み込み中は `list_ports.comports()` に
  `arduinosim://` も列挙されます。

対応APIの範囲: `Serial` の `open` / `close` / `read` /
`readline` / `read_until` / `write` / `flush` /
`reset_input_buffer` / `reset_output_buffer` /
`in_waiting`、`dtr` / `rts` / `break_condition` /
`cts` / `dsr` / `ri` / `cd`、`send_break`、
`timeout`・`inter_byte_timeout` の意味論、
`serial_for_url('loop://')` /
`serial_for_url('arduinosim://')`、
`serial.tools.list_ports.comports()`。

## code-staticでの実装方法

- 自前シムを `/avfs-shims/serial` へ設置し、実pyserial
  より優先します。Python実行・Jupyter・subprocess委譲子へ
  シリアルチャネルを発行します。
- Python側はSAB同期RPC＋受信リングでホスト側へ中継し、
  ホスト側が `navigator.serial`（Arduino WebSerial資産と
  同じ経路）またはArduinoエミュレータ端点へ接続します
  （`src/avfs/serial/web-serial.js`、配線は
  `src/serial/web-serial-host.ts`、エミュレータ端点の
  レジストリは `src/serial/arduino-sim.ts`）。
- baudrate等の設定変更は、同じポートを閉じて開き直す
  形で反映します。
- 型スタブ（`.pyi`）はシム本体と同所に生成され、実FSの
  実path（`/home/user/.local/avfs-files/python-shim/` 配下）
  でPyrightへ供給されます。補完・定義ジャンプが実ファイルを
  開きます。
- import時には自前実装である旨の警告が出ます。

## 制限

- 実シリアル機器での送受信は未検証です（偽SerialPortと
  偽エミュレータ端点でのテストのみ）。
- WebSerialはChrome / Edgeデスクトップのみ対応です。
  Safari / Firefoxには `navigator.serial` 自体が
  ありません（`loop://` と `arduinosim://` は使えます）。
- 同時に開ける実ポートは1プロセスあたり1つです。
  `arduinosim://` と実ポートもプロセスあたり排他です。
- `xonxoff` / `dsrdtr` とmark / spaceパリティは未対応です。
- `fileno()` は `-1` を返すため、`select` / `asyncio` の
  fd経路は使えません。
- Arduinoモニタ接続中は、同じ実ポートを同時に開けません。
