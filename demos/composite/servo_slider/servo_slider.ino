// サーボスライダーデモ (Arduino側)
//
// シリアル (9600bps) で角度を1行で受け取り、9番ピンのサーボを
// その角度 (0〜180) へ動かして "ANGLE <角度>" と返答する。
// 起動直後は "READY <現在の角度>" を送る。
//
// シミュレータ: このファイルを開いて Arduino エミュレータで実行する
// (diagram.json の Uno + サーボが使われる)。
// 実機: サーボの信号線を9番ピン、電源を5V、GNDをGNDへつなぎ、
// 通常どおりコンパイルして書き込む。
#include <Servo.h>

Servo servo;
int angle = 90;

void setup() {
  servo.attach(9);
  servo.write(angle);
  Serial.begin(9600);
  Serial.print("READY ");
  Serial.println(angle);
}

void loop() {
  if (Serial.available() > 0) {
    // 改行まで読む。数字以外は無視する。
    long value = Serial.parseInt();
    // 行末まで読み捨てる
    while (Serial.available() > 0) {
      char c = Serial.read();
      if (c == '\n') break;
    }
    angle = constrain((int)value, 0, 180);
    servo.write(angle);
    Serial.print("ANGLE ");
    Serial.println(angle);
  }
}
