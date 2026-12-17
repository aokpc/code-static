// stdio tty 判定と AvfsTerminalWriter の回帰テスト。
// 対象バグ: `./raw > out.txt`（stdin ターミナル・stdout リダイレクト）
// で setRawInput が渡らず、canonical 行編集のままキー入力が
// プロセスへ届かなかった。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  stageStdioTty, AvfsTerminalWriter
} from '../../src/shell/stdio-tty.js'

const stage = (over = {}) => ({
  hasStdinBytes: false,
  isLast: true,
  stdoutFile: false,
  stderrFile: false,
  stderrToStdout: false,
  stdoutToStderr: false,
  ...over
})

test('stageStdioTty: stdout リダイレクトでも stdin は tty のまま', () => {
  assert.deepEqual(stageStdioTty(stage({ stdoutFile: true })),
    { stdin: true, stdout: false, stderr: true })
  assert.deepEqual(stageStdioTty(stage()),
    { stdin: true, stdout: true, stderr: true })
  // パイプ中間段: stdout はパイプ、stdin はターミナル
  assert.deepEqual(stageStdioTty(stage({ isLast: false })),
    { stdin: true, stdout: false, stderr: true })
  // パイプ入力段: stdin 非 tty、stdout ターミナル
  assert.deepEqual(stageStdioTty(stage({ hasStdinBytes: true })),
    { stdin: false, stdout: true, stderr: true })
})

test('stageStdioTty: 2>&1 / >&2 の合流先で判定する', () => {
  // > file 2>&1: 両方ファイル
  assert.deepEqual(
    stageStdioTty(stage({ stdoutFile: true, stderrToStdout: true })),
    { stdin: true, stdout: false, stderr: false })
  // 2> file >&2: 両方ファイル
  assert.deepEqual(
    stageStdioTty(stage({ stderrFile: true, stdoutToStderr: true })),
    { stdin: true, stdout: false, stderr: false })
  // >&2 のみ: 両方ターミナル
  assert.deepEqual(stageStdioTty(stage({ stdoutToStderr: true })),
    { stdin: true, stdout: true, stderr: true })
})

test('stageStdioTty: 外側 io が非 tty なら内側も非 tty', () => {
  assert.deepEqual(
    stageStdioTty(stage({ ioStdoutTerminal: false })),
    { stdin: true, stdout: false, stderr: true })
  assert.deepEqual(
    stageStdioTty(stage({ ioStdinTerminal: false })),
    { stdin: false, stdout: true, stderr: true })
})

function makeWriter(over = {}) {
  const calls = { write: [], writeErr: [], writeRaw: [], raw: [] }
  const ctx = {
    stdin: { kind: 'terminal' },
    stdoutIsTerminal: false,
    stderrIsTerminal: true,
    write: (t) => calls.write.push(t),
    writeErr: (t) => calls.writeErr.push(t),
    writeRaw: (t) => calls.writeRaw.push(t),
    setRawInput: (r) => calls.raw.push(r),
    ...over
  }
  return { writer: new AvfsTerminalWriter(ctx), calls }
}

test('writer: stdout リダイレクト中も termios raw 切替が効く', () => {
  const { writer, calls } = makeWriter()
  writer.onTermios({ canonical: false })
  assert.deepEqual(calls.raw, [true])
  // stdout はリダイレクト先（write）へ、ターミナルへ漏らさない
  writer.writeStdout('RAW_READY\n')
  assert.deepEqual(calls.write, ['RAW_READY\n'])
  assert.deepEqual(calls.writeRaw, [])
  // stderr はターミナル直結なので raw 出力
  writer.writeStderr('err\n')
  assert.deepEqual(calls.writeRaw, ['err\n'])
  writer.onTermios({ canonical: true })
  assert.deepEqual(calls.raw, [true, false])
  writer.dispose()
  assert.deepEqual(calls.raw, [true, false])
})

test('writer: dispose で raw を必ず戻す', () => {
  const { writer, calls } = makeWriter()
  writer.onTermios({ canonical: false })
  writer.dispose()
  assert.deepEqual(calls.raw, [true, false])
})

test('writer: 代替画面 TUI は stdout ターミナル時のみ raw 入力', () => {
  const { writer, calls } = makeWriter({ stdoutIsTerminal: true })
  writer.writeStdout('\x1b[?1049hhello')
  assert.deepEqual(calls.raw, [true])
  assert.deepEqual(calls.writeRaw, ['\x1b[?1049hhello'])
  writer.writeStdout('\x1b[?1049l')
  assert.deepEqual(calls.raw, [true, false])
})

test('writer: 代替画面でも stdout リダイレクト時は raw 化しない', () => {
  const { writer, calls } = makeWriter()
  writer.writeStdout('\x1b[?1049hhello')
  assert.deepEqual(calls.raw, [])
  assert.deepEqual(calls.write, ['\x1b[?1049hhello'])
  assert.deepEqual(calls.writeRaw, [])
})

test('writer: stdin がパイプなら termios 通知で raw 化しない', () => {
  const { writer, calls } = makeWriter({
    stdin: { kind: 'bytes', data: new Uint8Array(0) },
    stdoutIsTerminal: true
  })
  writer.onTermios({ canonical: false })
  assert.deepEqual(calls.raw, [])
})

test('writer: 委譲 pipe stdin（kind=terminal でも非 tty）は raw 化しない', () => {
  // child_process 委譲では stdin は生きたパイプ（kind='terminal'）
  // だが tty ではない。isatty(0)=0 / tcgetattr(0)=ENOTTY が正で、
  // ターミナル入力切替も呼んではならない
  const { writer, calls } = makeWriter({
    stdinIsTerminal: false,
    stdoutIsTerminal: false,
    stderrIsTerminal: false
  })
  writer.onTermios({ canonical: false })
  assert.deepEqual(calls.raw, [])
  writer.writeStdout('out\n')
  writer.writeStderr('err\n')
  assert.deepEqual(calls.write, ['out\n'])
  assert.deepEqual(calls.writeErr, ['err\n'])
  assert.deepEqual(calls.writeRaw, [])
  writer.dispose()
  assert.deepEqual(calls.raw, [])
})

test('writer: 後段 writer は raw 状態追跡のみで stderr を raw 配送', () => {
  // パイプライン後段: stdin はパイプ・切替口なし。先頭段の
  // termios 通知を共有し、stderr（ターミナル直結）は writeRaw へ
  const { writer, calls } = makeWriter({
    stdin: { kind: 'terminal' },
    stdinIsTerminal: false,
    setRawInput: undefined
  })
  writer.onTermios({ canonical: false })
  assert.deepEqual(calls.raw, [])
  writer.writeStderr('err\n')
  assert.deepEqual(calls.writeRaw, ['err\n'])
  writer.onTermios({ canonical: true })
  writer.writeStderr('err2\n')
  assert.deepEqual(calls.writeErr, ['err2\n'])
})
