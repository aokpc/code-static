// 遅延バイナリ読み込み: nano / find / tar / zip / unzip / vi / vim。
//
// 初期 FS には実体を置かず、対象コマンドの初回実行時に単一 deb
// （browser-ide-cli-tools、public/cli-tools/）を取得し、SHA-256 照合
// して永続 rootfs（~/.local/rootfs）へ展開してから実行する。
// 2 回目以降は展開済み実体をそのまま使う（取得しない）。
// オフラインでも展開済みなら実行できる。未展開で取得できない場合は
// 理由と対処を標準エラーへ出して終了コード 1（コマンド不在にはしない）。
// 設定 browser-ide.apt.lazyCliTools=false で無効化でき、その場合は
// 未導入コマンドは通常どおりコマンド不在になる。
// apt で個別導入済みの実体は上書きしない。dpkg -r で消した場合は
// 次回実行で再取得する（止めたい場合は設定で無効化する）。
import { t } from '../i18n'
import { fetchBytesCapped, verifySha256 } from '../core/integrity'
import {
  CLI_TOOLS_ASSET_DIR,
  CLI_TOOLS_DEB_BYTES,
  CLI_TOOLS_DEB_NAME,
  CLI_TOOLS_DEB_SHA256,
  CLI_TOOLS_PACKAGE,
  CLI_TOOLS_VERSION
} from '../core/toolchain'
import type { ExternalContext } from '../shell/shell'
import { findRootfsCommand, installDebBytes, installedPackages } from './deb'
import { isLazyCliCommand, lazyCliToolsAction } from './lazy-cli-tools-core.js'

export { isLazyCliCommand }
export { LAZY_CLI_COMMANDS } from './lazy-cli-tools-core.js'

let enabled = true
export function setLazyCliToolsEnabled(value: boolean): void {
  enabled = value
}
export function lazyCliToolsEnabled(): boolean {
  return enabled
}

/** 取得・展開の同時実行を 1 本にまとめる（並行コマンド実行対策）。 */
let inFlight: Promise<void> | null = null

async function fetchAndInstall(ctx: ExternalContext): Promise<void> {
  const url = new URL(
    `${CLI_TOOLS_ASSET_DIR}${CLI_TOOLS_DEB_NAME}`,
    document.baseURI
  ).href
  // 進捗は標準エラーへ（tar cf - 等のパイプ出力を汚さない）
  ctx.writeErr(
    t('deb.lazyFetching', {
      command: ctx.command,
      mb: (CLI_TOOLS_DEB_BYTES / 1024 / 1024).toFixed(1)
    })
  )
  const bytes = await fetchBytesCapped(
    url,
    CLI_TOOLS_DEB_BYTES,
    CLI_TOOLS_DEB_NAME
  )
  if (bytes.length !== CLI_TOOLS_DEB_BYTES) {
    throw new Error(
      t('deb.lazySizeMismatch', {
        expected: CLI_TOOLS_DEB_BYTES,
        actual: bytes.length
      })
    )
  }
  await verifySha256(bytes, CLI_TOOLS_DEB_SHA256, CLI_TOOLS_DEB_NAME)
  // インストール表示は出さない（取得中表示で足りる）。
  // 依存は deb 内に閉じているため警告も出さない
  const quiet: ExternalContext = {
    ...ctx,
    write: () => {},
    writeErr: () => {}
  }
  await installDebBytes(quiet, bytes, CLI_TOOLS_DEB_NAME, new Set(), false)
}

export type LazyCliToolsResult = 'ready' | 'disabled' | 'failed'

/**
 * 対象コマンドを実行できる状態にする。
 * ready: rootfs に実体がある（既存 or 取得・展開済み）
 * disabled: 設定で無効かつ未導入（呼び出し側はコマンド不在として扱う）
 * failed: 取得・展開に失敗（理由は標準エラーへ表示済み）
 */
export async function ensureLazyCliTools(
  ctx: ExternalContext
): Promise<LazyCliToolsResult> {
  if (!isLazyCliCommand(ctx.command)) return 'disabled'
  const rootfsPath = await findRootfsCommand(ctx.command)
  const registry = await installedPackages().catch(() => null)
  const installed = registry?.[CLI_TOOLS_PACKAGE]
  // 自前パッケージの旧版が入っている場合は実体があっても更新する。
  // apt 個別導入（自前パッケージ無し）の実体は上書きしない
  const outdated =
    installed != null && installed.version !== CLI_TOOLS_VERSION
  const action = lazyCliToolsAction({
    command: ctx.command,
    enabled,
    rootfsPath: outdated ? null : rootfsPath
  })
  if (action === 'run-existing') return 'ready'
  if (action === 'disabled' || action === 'not-target') return 'disabled'
  try {
    inFlight ??= fetchAndInstall(ctx).finally(() => {
      inFlight = null
    })
    await inFlight
  } catch (e) {
    ctx.writeErr(
      t('deb.lazyFailed', {
        command: ctx.command,
        message: e instanceof Error ? e.message : String(e)
      })
    )
    return 'failed'
  }
  return (await findRootfsCommand(ctx.command)) != null ? 'ready' : 'failed'
}
