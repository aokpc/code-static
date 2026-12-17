// デモプログラム群の遅延ロード（`demos` コマンド）。
//
// 初期 FS には実体を置かず、初回実行時に public/demos/ の zip を
// 取得し、SHA-256 照合して workspace/demos へ展開する。
// 展開済み（マーカーの version / sha256 一致）なら取得しない。
// --force で再取得・再展開する（既存ファイルは上書き）。
// オフラインでも展開済みならそのまま使える。
import { t } from '../i18n'
import { fetchBytesCapped, verifySha256 } from '../core/integrity'
import {
  DEMOS_ASSET_DIR,
  DEMOS_VERSION,
  DEMOS_ZIP_BYTES,
  DEMOS_ZIP_NAME,
  DEMOS_ZIP_SHA256
} from '../core/toolchain'
import { REAL_WORKSPACE_DIR, writeBytes, zenfsPromises } from '../core/vfs'
import { extractZip } from '../core/vsix'
import type { ExternalContext } from '../shell/shell'
import {
  DEMO_EXECUTABLES,
  demosFetchNeeded,
  isSafeDemoEntry
} from './lazy-demos-core.js'

const DEMOS_DIR = `${REAL_WORKSPACE_DIR}/demos`
const MARKER_PATH = `${DEMOS_DIR}/.browser-ide-demos.json`

interface DemosMarker {
  version?: string
  sha256?: string
}

async function readMarker(): Promise<DemosMarker | null> {
  try {
    const text = await zenfsPromises.readFile(MARKER_PATH, 'utf8')
    return JSON.parse(text) as DemosMarker
  } catch {
    return null
  }
}

let inFlight: Promise<number> | null = null

async function fetchAndExtract(ctx: ExternalContext): Promise<number> {
  const url = new URL(`${DEMOS_ASSET_DIR}${DEMOS_ZIP_NAME}`, document.baseURI)
    .href
  ctx.write(
    t('demos.fetching', {
      kb: Math.round(DEMOS_ZIP_BYTES / 1024)
    })
  )
  const bytes = await fetchBytesCapped(url, DEMOS_ZIP_BYTES, DEMOS_ZIP_NAME)
  if (bytes.length !== DEMOS_ZIP_BYTES) {
    throw new Error(
      t('demos.sizeMismatch', {
        expected: DEMOS_ZIP_BYTES,
        actual: bytes.length
      })
    )
  }
  await verifySha256(bytes, DEMOS_ZIP_SHA256, DEMOS_ZIP_NAME)
  const files = await extractZip(bytes, {
    maxFiles: 200,
    maxTotalBytes: 32 * 1024 * 1024
  })
  let count = 0
  for (const [name, data] of files) {
    if (!isSafeDemoEntry(name)) {
      throw new Error(t('demos.unsafeEntry', { name }))
    }
    await writeBytes(`${DEMOS_DIR}/${name}`, data)
    count++
  }
  for (const rel of DEMO_EXECUTABLES) {
    await zenfsPromises.chmod(`${DEMOS_DIR}/${rel}`, 0o755).catch(() => {})
  }
  await writeBytes(
    MARKER_PATH,
    new TextEncoder().encode(
      JSON.stringify(
        { version: DEMOS_VERSION, sha256: DEMOS_ZIP_SHA256 },
        null,
        2
      ) + '\n'
    )
  )
  return count
}

export async function demosCommand(ctx: ExternalContext): Promise<number> {
  const force = ctx.args.includes('--force')
  const unknown = ctx.args.filter((arg) => arg !== '--force')
  if (unknown.length > 0) {
    ctx.writeErr(t('demos.usage'))
    return 1
  }
  const marker = await readMarker()
  if (
    !demosFetchNeeded({
      marker,
      version: DEMOS_VERSION,
      sha256: DEMOS_ZIP_SHA256,
      force
    })
  ) {
    ctx.write(t('demos.cached', { dir: 'workspace/demos' }))
    return 0
  }
  try {
    inFlight ??= fetchAndExtract(ctx).finally(() => {
      inFlight = null
    })
    const count = await inFlight
    ctx.write(t('demos.done', { count, dir: 'workspace/demos' }))
    return 0
  } catch (e) {
    ctx.writeErr(
      t('demos.failed', {
        message: e instanceof Error ? e.message : String(e)
      })
    )
    return 1
  }
}
