// Python serial シム（pyserial 互換）のホスト側配線。
// チャネル本体は src/avfs/serial/web-serial.js。ここでは
// ポート選択ピッカー（ユーザー操作必須）を通知ボタン経由で
// 起動する。Python の open() は SAB RPC でブロックしたまま
// 通知のクリックを待つ。arduinosim:// は Arduino エミュレータ
// が登録した端点（arduino-sim.ts）へ接続する。
import * as vscode from 'vscode'
import { t } from '../i18n'
import { createSerialChannel } from '../avfs/serial/web-serial.js'
import { arduinoSimEndpoint } from './arduino-sim'

export interface AttachedSerial {
  serial: { sab: SharedArrayBuffer; rxSab: SharedArrayBuffer }
  dispose: () => void
}

/** Python 実行へシリアルチャネルを発行する。 */
export function attachSerial(): AttachedSerial {
  const serialApi =
    (navigator as unknown as { serial?: unknown }).serial ?? null
  const channel = createSerialChannel({
    serialApi,
    // 端点登録は Arduino 拡張側の読み込み後になるため関数で渡す
    arduinoSim: () => arduinoSimEndpoint(),
    requestPort: async () => {
      if (serialApi == null) {
        throw new Error(t('arduino.webSerialUnsupported'))
      }
      const action = await vscode.window.showInformationMessage(
        t('serial.selectPortPrompt'),
        t('serial.selectPort')
      )
      if (action !== t('serial.selectPort')) return null
      return (serialApi as { requestPort: () => Promise<unknown> })
        .requestPort()
    }
  })
  return {
    serial: { sab: channel.sab, rxSab: channel.rxSab },
    dispose: () => channel.dispose()
  }
}
