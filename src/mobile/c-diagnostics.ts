// スマホ版のC/C++ドライコンパイル診断。
//
// C/C++ファイル編集中、変更後1秒間隔（スロットル。打鍵が続いても
// 期限は延びず、実行時点の最新内容で走る）で compile_command を
// 実行し、構文エラーをPyright診断と同じリストへ表示する。
// - 未保存内容は実ファイルと同ディレクトリの一時ファイルへ書いて
//   チェックする（実ファイルは上書きしない。相対includeが実ファイル
//   基準で解決する）。一時ファイルは実行後に必ず消す
// - 同時実行は1つまで。実行中の変更は完了後に改めて1秒間隔で走る
// - 世代管理で古い結果を破棄する（ファイル切替・新しい変更）
// - 診断として解析できない失敗（clang取得失敗・コマンド不在等）は
//   エラー表示して止め、打鍵ごとに再試行しない。再試行ボタンか
//   ファイル再オープンで再開する
import {
  buildCompileCommand,
  dryTempPath,
  parseCompileDiagnostics
} from './c-diagnostics-core.js'
import type { MobileDiagnostic } from './pyright-diagnostics'

export type CDiagnosticsState = 'idle' | 'running' | 'error'

export interface CDiagnosticsDeps {
  /** シェルでコマンド行を実行し、終了コードと出力を返す */
  run(commandLine: string): Promise<{ exitCode: number; output: string }>
  writeFile(path: string, text: string): Promise<void>
  removeFile(path: string): Promise<void>
  onState(state: CDiagnosticsState, detail?: string): void
  onDiagnostics(path: string, diagnostics: MobileDiagnostic[]): void
}

const INTERVAL_MS = 1000

interface PendingCheck {
  path: string
  text: string
  template: string
}

export class CDryCompiler {
  private timer: ReturnType<typeof setTimeout> | null = null
  private latest: PendingCheck | null = null
  private running = false
  private generation = 0
  private failed = false

  constructor(private readonly deps: CDiagnosticsDeps) {}

  /** ファイルを開いた/変更した。1秒間隔でドライコンパイルする。 */
  schedule(path: string, text: string, template: string): void {
    this.latest = { path, text, template }
    this.generation++
    if (this.failed || this.running || this.timer != null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runLatest()
    }, INTERVAL_MS)
  }

  /** 対象外ファイルへ切り替えた。保留分と実行中結果を破棄する。 */
  cancel(): void {
    this.latest = null
    this.generation++
    this.failed = false
    if (this.timer != null) clearTimeout(this.timer)
    this.timer = null
  }

  /** 失敗ラッチを外して即時再試行する。 */
  retry(path: string, text: string, template: string): void {
    this.failed = false
    this.latest = { path, text, template }
    this.generation++
    if (this.timer != null) clearTimeout(this.timer)
    this.timer = null
    if (!this.running) void this.runLatest()
  }

  private async runLatest(): Promise<void> {
    const check = this.latest
    if (check == null || this.running) return
    this.latest = null
    const generation = this.generation
    this.running = true
    this.deps.onState('running')
    const tempPath = dryTempPath(check.path)
    const dir = check.path.slice(0, check.path.lastIndexOf('/')) || '/'
    try {
      await this.deps.writeFile(tempPath, check.text)
      const command = buildCompileCommand(check.template, tempPath, dir)
      const quotedDir = `'${dir.replace(/'/g, `'\\''`)}'`
      const { exitCode, output } = await this.deps.run(
        `cd ${quotedDir} && ${command}`
      )
      if (generation !== this.generation) return
      const diagnostics = parseCompileDiagnostics(output, tempPath, check.path)
      if (exitCode !== 0 && diagnostics.length === 0) {
        // 構文エラーとして解析できない失敗（取得失敗・コマンド不在等）。
        // 進捗表示（\r区切り・%付き）とANSIを除いた最後の行を理由にする
        this.failed = true
        const detail = output
          // eslint-disable-next-line no-control-regex
          .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
          .split(/[\r\n]+/)
          .map((line) => line.trim())
          .filter((line) => line !== '' && !line.includes('%'))
          .pop() ?? ''
        this.deps.onState('error', detail.slice(0, 200))
        return
      }
      this.deps.onDiagnostics(check.path, diagnostics)
      this.deps.onState('idle')
    } catch (e) {
      if (generation !== this.generation) return
      this.failed = true
      this.deps.onState(
        'error',
        e instanceof Error ? e.message : String(e)
      )
    } finally {
      this.running = false
      await this.deps.removeFile(tempPath).catch(() => {})
      // 実行中に変更が溜まっていれば、改めて1秒間隔で走る
      if (this.latest != null && !this.failed && this.timer == null) {
        this.timer = setTimeout(() => {
          this.timer = null
          void this.runLatest()
        }, INTERVAL_MS)
      }
    }
  }
}
