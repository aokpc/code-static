// PySide6本家（native有効時）の型スタブ供給。
//
// 本家wheel（public/pyside6/<版>/）には.pyiが同梱されていないため、
// 同版PySide6-Essentials 6.12.1公式wheelから抽出した
// QtCore / QtGui / QtWidgets の.pyi（本家パッケージの収録範囲に合わせた
// 3モジュールのみ。__init__.pyiはその公開範囲に合わせて作成）を
// stubs.zipとして同所配置し、native有効時のみ遅延取得して
// 実FS（/home/user/.local/avfs-files/pyside6-stubs/）へ展開し、
// Pyrightへはその実pathのまま初期投入する（定義ジャンプで
// 実ファイルが開く）。disabled既定では取得も供給もしない
// （import自体が有効化案内で止まるため、補完だけ効く状態にしない）。
// 旧シムスタブ（shim撤去で削除）はシム公開APIの部分集合で実APIと
// 差異が大きいため再利用しない。
import { fetchBytesCapped, verifySha256 } from '../core/integrity'
import { readLspConfig } from './config-reader'
import { PYSIDE6_ASSET_DIR } from '../core/toolchain'
import { extractZip } from '../core/vsix'
import { AVFS_PYSIDE6_STUBS_DIR } from '../core/avfs-files-core.js'
import { writeBytes, zenfsPromises } from '../core/vfs'

/** PySide6スタブを展開する実FS上のルート */
export const PYSIDE6_STUBS_DIR = AVFS_PYSIDE6_STUBS_DIR

const STUBS_ZIP_SHA256 =
  '05bc1dadd39dd80ade051637a184652e765fd3354f2c23760ae201bf4caac0fd'
const MAX_STUBS_ZIP_BYTES = 1024 * 1024
const MAX_STUBS_TOTAL_BYTES = 8 * 1024 * 1024

export function isPySide6NativeEnabled(): boolean {
  // IDE本体ではregisterLspServerが登録したreader経由でsettings.jsonを
  // 読む。スマホ版はreader未登録のためdisabled扱いになる
  return (
    readLspConfig('code-static.runtime.python', 'pyside6', 'disabled') ===
    'native'
  )
}

let cached: Promise<Record<string, string>> | null = null

/**
 * native有効時だけ公式.pyiを取得・検証して実FSへ展開し、
 * Pyright初期投入用のファイル表（実pathキー）を返す。
 * disabledでは空表（取得しない）。
 * 取得失敗時は警告して空表（Pyright自体は起動させる）。
 */
export function collectPySide6StubFiles(): Promise<Record<string, string>> {
  if (!isPySide6NativeEnabled()) return Promise.resolve({})
  cached ??= (async () => {
    const url = new URL(`${PYSIDE6_ASSET_DIR}stubs.zip`, document.baseURI).href
    const bytes = await fetchBytesCapped(url, MAX_STUBS_ZIP_BYTES, 'PySide6 stubs.zip')
    await verifySha256(bytes, STUBS_ZIP_SHA256, 'PySide6 stubs.zip')
    const entries = await extractZip(bytes, {
      maxFiles: 16,
      maxTotalBytes: MAX_STUBS_TOTAL_BYTES
    })
    const decoder = new TextDecoder()
    const files: Record<string, string> = {}
    for (const [name, data] of entries) {
      if (!/^PySide6\/[A-Za-z_]+\.pyi$/.test(name)) continue
      const path = `${PYSIDE6_STUBS_DIR}/${name}`
      files[path] = decoder.decode(data)
      // 空の.pyを併置しないとstub-only扱いで
      // reportMissingModuleSource警告がimport行に出る
      files[path.replace(/\.pyi$/, '.py')] = ''
    }
    // 実FSへ展開する（内容が同じなら書き直さない）
    for (const [path, text] of Object.entries(files)) {
      const existing = await zenfsPromises
        .readFile(path, 'utf8')
        .catch(() => null)
      if (existing !== text) {
        await writeBytes(path, new TextEncoder().encode(text))
      }
    }
    return files
  })().catch((error: unknown) => {
    cached = null
    console.warn(
      `PySide6型スタブを取得できませんでした（補完・診断なしで続行）: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
    return {}
  })
  return cached
}
