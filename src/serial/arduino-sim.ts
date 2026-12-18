// Arduino エミュレータのシリアル端点レジストリ。
//
// pyserial シムの `arduinosim://` 経路（src/avfs/serial/
// web-serial.js）が、avr8js エミュレータ（src/arduino/arduino.ts）
// の Serial 入出力へ接続するための受け渡し口。arduino.ts が
// 端点を登録し、web-serial-host.ts がチャネル発行時に参照する。
// 直接 import し合うと循環するため、この小さなモジュールを挟む。

export interface ArduinoSimEndpoint {
  /** エミュレータにスケッチが読み込まれているか。 */
  isReady: () => boolean
  /** スケッチの Serial 入力へバイト列を送る。送れたら true。 */
  write: (data: Uint8Array) => boolean
  /** スケッチの Serial 出力を購読する。戻り値は解除関数。 */
  subscribe: (onData: (data: Uint8Array) => void) => () => void
  /** エミュレータ終了（パネル破棄）の通知を購読する。 */
  subscribeClose: (onClose: () => void) => () => void
}

let endpoint: ArduinoSimEndpoint | null = null

export function registerArduinoSimEndpoint(
  next: ArduinoSimEndpoint
): () => void {
  endpoint = next
  return () => {
    if (endpoint === next) endpoint = null
  }
}

export function arduinoSimEndpoint(): ArduinoSimEndpoint | null {
  return endpoint
}
