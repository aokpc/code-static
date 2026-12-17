# 実行方法: python demos/python/serial_demo.py
# pyserial 互換 API のデモ。まず loop:// (ループバック) で送受信を確認する。
#
# 実機 (WebSerial) の開き方 (code-static、Chrome/Edge デスクトップのみ):
#   import serial
#   ser = serial.Serial("webserial", 9600, timeout=1)
#   # open 時に通知ボタンからポートを選択するピッカーが出る
#   ser.write(b"hello\n")
#   print(ser.readline())
# 許可済みポートは serial.tools.list_ports.comports() の
# "webserial:0" 等の device 名でピッカー無しに開ける。
# ホスト PC では実 pyserial (pip install pyserial) で loop:// が動く。


def main():
    import serial

    ser = serial.serial_for_url("loop://", timeout=1)
    try:
        message = b"hello serial\n"
        ser.write(message)
        received = ser.readline()
    finally:
        ser.close()
    print(f"sent: {message!r} / received: {received!r}")
    assert received == message, received
    print("DEMO_OK serial loop://")


if __name__ == "__main__":
    main()
