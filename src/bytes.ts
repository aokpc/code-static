// バイト列⇄base64の共通変換（collab / Arduino Worker / プレビュー等で
// 重複していた実装の集約）。大きな配列でもスタックを溢れさせないよう
// チャンク分割して変換する。

const CHUNK = 0x8000

export function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}
