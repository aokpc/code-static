// stdio の tty 判定と、avfs プロセス出力のターミナル接続。
//
// stdin / stdout / stderr の tty 性は独立に決まる。stdout を
// ファイルへリダイレクトしても stdin がターミナルなら termios raw
// 切替（キー逐次配送）は成立しなければならず、逆に raw 中でも
// リダイレクト先の stdout をターミナルへ漏らしてはならない。
// 以前は「stdin/stdout ともターミナル直結」を単一 boolean で表して
// いたため、`./raw > out.txt` で setRawInput が渡らず、canonical
// 行編集のまま x/q がプロセスへ届かないデッドロックになっていた。

/**
 * パイプライン1段分の stdio tty 判定。
 * io*Terminal は外側（入れ子シェルの呼び出し元）の stdio が
 * ターミナル直結か。未指定は直結とみなす。外側でリダイレクト
 * 済みの stdout は内側でも tty にならない。
 * @param {{hasStdinBytes: boolean, isLast: boolean,
 *   stdoutFile: boolean, stderrFile: boolean,
 *   stderrToStdout: boolean, stdoutToStderr: boolean,
 *   ioStdinTerminal?: boolean, ioStdoutTerminal?: boolean,
 *   ioStderrTerminal?: boolean}} stage
 * @returns {{stdin: boolean, stdout: boolean, stderr: boolean}}
 */
export function stageStdioTty(stage) {
  const capture = !stage.isLast || stage.stdoutFile
  // stdout の行き先: 2>&1 系の合流を解決してから判定する
  const stdout = (stage.stdoutToStderr
    ? !stage.stderrFile && stage.ioStderrTerminal !== false
    : !capture && stage.ioStdoutTerminal !== false)
  const stderr = (stage.stderrToStdout
    ? !capture && stage.ioStdoutTerminal !== false
    : !stage.stderrFile && stage.ioStderrTerminal !== false)
  return {
    stdin: !stage.hasStdinBytes && stage.ioStdinTerminal !== false,
    stdout,
    stderr
  }
}

/**
 * avfs プロセスの stdout/stderr をターミナルへ流す書き手。
 * ELF の TUI（代替画面）と termios raw 切替の両方で raw 入力へ
 * 切り替える。blink fork は TCSETS を通知するため raw 判定が正確。
 *
 * ctx: ExternalContext 相当。stdoutIsTerminal / stderrIsTerminal
 * 未指定の生成元（旧経路）では writeRaw の有無を stdout の
 * ターミナル直結とみなす従来挙動へ寄せる。
 */
export class AvfsTerminalWriter {
  #stdoutDecoder = new TextDecoder()
  #stderrDecoder = new TextDecoder()
  #tuiActive = false
  #termiosRaw = false
  #rawApplied = false
  #tail = ''
  #ctx

  constructor(ctx) {
    this.#ctx = ctx
  }

  /**
   * raw 入力切替が可能か（stdin がターミナルで切替口がある）。
   * stdin.kind='terminal' は生きた入力パイプの意味で、委譲実行の
   * pipe stdin は stdinIsTerminal=false として区別する。
   */
  get #rawInputEnabled() {
    return (this.#ctx.stdinIsTerminal ??
        this.#ctx.stdin.kind === 'terminal') &&
      this.#ctx.setRawInput != null
  }

  get #stdoutTerminal() {
    return this.#ctx.stdoutIsTerminal ??
      (this.#ctx.writeRaw != null && this.#rawInputEnabled)
  }

  get #stderrTerminal() {
    return this.#ctx.stderrIsTerminal ?? this.#stdoutTerminal
  }

  #applyRaw() {
    // raw 状態の追跡（出力の raw 配送判定）は常に行い、
    // ターミナル入力の切替だけを stdin tty のときに限る。
    // パイプライン後段や stdin 非 tty の TUI でも、stdout/stderr
    // がターミナルなら代替画面出力は writeRaw で流す
    const raw = this.#tuiActive || this.#termiosRaw
    if (raw !== this.#rawApplied) {
      this.#rawApplied = raw
      if (this.#rawInputEnabled) this.#ctx.setRawInput(raw)
    }
  }

  onTermios(state) {
    this.#termiosRaw = state.canonical === false
    this.#applyRaw()
  }

  writeStdout(data) {
    const text = typeof data === 'string'
      ? data
      : this.#stdoutDecoder.decode(data, { stream: true })
    if (!this.#stdoutTerminal || this.#ctx.writeRaw == null) {
      // リダイレクト/パイプ先へは raw でもターミナルへ漏らさない。
      // 代替画面検出も stdout がターミナルのときだけ意味を持つ
      this.#ctx.write(text)
      return
    }
    const probe = this.#tail + text
    this.#tail = probe.slice(-16)
    if (!this.#tuiActive && /\x1b\[\?(?:1049|1047|47)h/.test(probe)) {
      this.#tuiActive = true
    }
    this.#applyRaw()
    if (this.#rawApplied) this.#ctx.writeRaw(text)
    else this.#ctx.write(text)
    if (this.#tuiActive && /\x1b\[\?(?:1049|1047|47)l/.test(probe)) {
      this.#tuiActive = false
      this.#applyRaw()
    }
  }

  writeStderr(data) {
    const text = typeof data === 'string'
      ? data
      : this.#stderrDecoder.decode(data, { stream: true })
    if (this.#rawApplied && this.#stderrTerminal &&
        this.#ctx.writeRaw != null) {
      this.#ctx.writeRaw(text)
    } else {
      this.#ctx.writeErr(text)
    }
  }

  dispose() {
    const restOut = this.#stdoutDecoder.decode()
    if (restOut !== '') this.writeStdout(restOut)
    const restErr = this.#stderrDecoder.decode()
    if (restErr !== '') this.#ctx.writeErr(restErr)
    this.#tuiActive = false
    this.#termiosRaw = false
    this.#applyRaw()
  }
}
