// Arduino Blink example（ATmega328P / Uno・Nano）
//
// 同フォルダの diagram.json が回路定義です。コマンドパレットや
// Arduinoビューの「エミュレーターで実行」、またはシェルの
// `arduino emulate blink/blink.ino` で、LED点滅とシリアル出力を
// エミュレーター上で確認できます。実機へはWebSerialで書き込めます。

const int LED_PIN = 13;

void setup() {
  pinMode(LED_PIN, OUTPUT);
  Serial.begin(9600);
}

void loop() {
  digitalWrite(LED_PIN, HIGH);
  Serial.println("LED ON");
  delay(1000);
  digitalWrite(LED_PIN, LOW);
  Serial.println("LED OFF");
  delay(1000);
}
