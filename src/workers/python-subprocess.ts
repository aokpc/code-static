// Python subprocess のホスト委譲実装。
//
// Pyodide内では実プロセスを作れないため、subprocessモジュールを
// 差し替え、実行をホスト（メインスレッド）のシェル外部コマンド
// レジストリへ委譲する。Node child_processと同じNodeHostBridge /
// NodeExecRequest / 同期SABレイアウトを共用する（src/node/host-*）。
// Python側はSAB＋Atomics.waitで完了を待つため、run()は同期的に
// ブロックし、Popenもcommunicate/waitでブロックする。並行に起動した
// 子同士はホスト側で並行実行されるが、Pythonスレッド自体は1つしか
// ないため、待ち合わせは直列になる。
//
// 制約:
// - 標準入出力はホスト側でバッファリングされ、終了時にまとめて返る
//   （inherit指定でもリアルタイム表示にはならない。各8MBまで、
//   超過分は切り捨て）。
// - 対話的stdinはinput= / communicate(input=) の一括投入のみ。
// - ファイル共有は収集範囲＋書き込み時同期の範囲。親Pythonの書き込みは
//   起動前にflushして子から見えるが、子が書いたファイルは親Pythonの
//   FSスナップショットには反映されず、次回Python実行時に見える。
import { t } from '../i18n'
import {
  SYNC_HEADER_BYTES,
  type NodeExecRequest,
  type NodeExecSyncMeta,
  type NodeHostMessage
} from '../node/host-protocol'

const MAX_BUFFER = 8 * 1024 * 1024
let nextSeq = 0
let nextPid = 1000

interface ChildState {
  sab: SharedArrayBuffer
  header: Int32Array
}

const children = new Map<number, ChildState>()

function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text)
  const data = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i)
  return data
}

export interface SubprocessHostDeps {
  /** ホストへ委譲メッセージを送る（Node child_processと同じ形） */
  post: (message: NodeHostMessage) => void
  /** 現在の実行ID */
  runId: () => number
  /** 起動前に親の書き込み時同期をflushする */
  flushSync: () => void
}

/**
 * Python側shimから呼ばれるJSホストオブジェクト。
 * 引数・戻り値はJSON文字列（Pyodide境界を単純にするため。
 * バイト列はbase64）。
 */
export function makeSubprocessHost(deps: SubprocessHostDeps): {
  start: (json: string) => string
  stdin: (seq: number, base64: string | null) => void
  kill: (seq: number, signal: string) => void
  wait: (seq: number, timeoutMs: number) => string
  poll: (seq: number) => string
} {
  const readResult = (state: ChildState): string => {
    const metaLength = Atomics.load(state.header, 1)
    const stdoutLength = Atomics.load(state.header, 2)
    const stderrLength = Atomics.load(state.header, 3)
    const bytes = new Uint8Array(state.sab)
    const meta = JSON.parse(
      new TextDecoder().decode(
        bytes.slice(SYNC_HEADER_BYTES, SYNC_HEADER_BYTES + metaLength)
      )
    ) as NodeExecSyncMeta
    const stdout = bytes.slice(
      SYNC_HEADER_BYTES + metaLength,
      SYNC_HEADER_BYTES + metaLength + stdoutLength
    )
    const stderr = bytes.slice(
      SYNC_HEADER_BYTES + metaLength + stdoutLength,
      SYNC_HEADER_BYTES + metaLength + stdoutLength + stderrLength
    )
    return JSON.stringify({
      done: true,
      code: meta.code,
      signal: meta.signal,
      error: meta.error ?? null,
      errorCode: meta.errorCode ?? null,
      stdout: bytesToBase64(stdout),
      stderr: bytesToBase64(stderr),
      truncated: meta.stdoutTruncated === true || meta.stderrTruncated === true
    })
  }

  return {
    start: (json) => {
      if (typeof SharedArrayBuffer === 'undefined') {
        throw new Error(t('worker.python.subprocessNoSab'))
      }
      const spec = JSON.parse(json) as {
        command: string
        args: string[]
        shellCommand?: string
        cwd: string
        env: Record<string, string>
        mergeStderr?: boolean
      }
      deps.flushSync()
      const sab = new SharedArrayBuffer(
        SYNC_HEADER_BYTES + 65536 + MAX_BUFFER * 2
      )
      const header = new Int32Array(sab, 0, 8)
      const seq = ++nextSeq
      children.set(seq, { sab, header })
      const request: NodeExecRequest = {
        kind: 'exec',
        seq,
        command: spec.command,
        args: spec.args,
        shellCommand: spec.shellCommand,
        cwd: spec.cwd,
        env: spec.env,
        syncSab: sab,
        maxBuffer: MAX_BUFFER,
        mergeStderr: spec.mergeStderr === true
      }
      deps.post({ type: 'node-host-request', id: deps.runId(), request })
      // 起動確認（header[4]）か即時失敗（header[0]）まで待つ。
      // コマンド不在をPopenコンストラクタでFileNotFoundErrorにするため
      const deadline = Date.now() + 60_000
      while (Atomics.load(header, 4) === 0 && Atomics.load(header, 0) === 0) {
        if (Date.now() > deadline) break
        Atomics.wait(header, 4, 0, 100)
      }
      if (Atomics.load(header, 0) !== 0) {
        const result = JSON.parse(readResult(children.get(seq)!)) as {
          error: string | null
          errorCode: string | null
        }
        if (result.error != null) {
          children.delete(seq)
          return JSON.stringify({
            seq,
            pid: nextPid++,
            error: result.error,
            errorCode: result.errorCode
          })
        }
      }
      return JSON.stringify({ seq, pid: nextPid++, error: null })
    },
    stdin: (seq, base64) => {
      if (base64 == null) {
        deps.post({ type: 'node-host-stdin', id: deps.runId(), seq, eof: true })
      } else {
        const data = base64ToBytes(base64)
        deps.post({ type: 'node-host-stdin', id: deps.runId(), seq, data })
      }
    },
    kill: (seq, signal) => {
      deps.post({ type: 'node-host-kill', id: deps.runId(), seq, signal })
    },
    wait: (seq, timeoutMs) => {
      const state = children.get(seq)
      if (state == null) return JSON.stringify({ done: true, code: 0, stdout: '', stderr: '' })
      if (Atomics.load(state.header, 0) === 0) {
        const result = Atomics.wait(
          state.header,
          0,
          0,
          timeoutMs >= 0 ? timeoutMs : undefined
        )
        if (result === 'timed-out') return JSON.stringify({ done: false })
      }
      const text = readResult(state)
      children.delete(seq)
      return text
    },
    poll: (seq) => {
      const state = children.get(seq)
      if (state == null || Atomics.load(state.header, 0) === 0) {
        return JSON.stringify({ done: false })
      }
      const text = readResult(state)
      children.delete(seq)
      return text
    }
  }
}

/** sys.modules['subprocess'] を差し替えるPythonコード。 */
export const SUBPROCESS_PY = `
import base64 as _browser_ide_b64
import io as _browser_ide_io
import json as _browser_ide_json
import os as _browser_ide_os
import sys as _browser_ide_sys
import types as _browser_ide_types

_browser_ide_host = __browser_ide_subprocess_host

PIPE = -1
STDOUT = -2
DEVNULL = -3

class SubprocessError(Exception):
    pass

class CalledProcessError(SubprocessError):
    def __init__(self, returncode, cmd, output=None, stderr=None):
        self.returncode = returncode
        self.cmd = cmd
        self.output = output
        self.stderr = stderr
        super().__init__(
            'Command %r returned non-zero exit status %d.' % (cmd, returncode))
    @property
    def stdout(self):
        return self.output

class TimeoutExpired(SubprocessError):
    def __init__(self, cmd, timeout, output=None, stderr=None):
        self.cmd = cmd
        self.timeout = timeout
        self.output = output
        self.stderr = stderr
        super().__init__(
            'Command %r timed out after %s seconds' % (cmd, timeout))
    @property
    def stdout(self):
        return self.output

class CompletedProcess:
    def __init__(self, args, returncode, stdout=None, stderr=None):
        self.args = args
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr
    def check_returncode(self):
        if self.returncode:
            raise CalledProcessError(
                self.returncode, self.args, self.stdout, self.stderr)
    def __repr__(self):
        return 'CompletedProcess(args=%r, returncode=%r)' % (
            self.args, self.returncode)

_SIGNAL_NUMBERS = {
    'SIGTERM': 15, 'SIGKILL': 9, 'SIGINT': 2, 'SIGHUP': 1,
    'SIGQUIT': 3, 'SIGABRT': 6, 'SIGSEGV': 11,
}

class _PipeWriter(_browser_ide_io.RawIOBase):
    """Popen.stdin の最小実装（close/communicateで一括投入）。"""
    def __init__(self, proc):
        self._proc = proc
        self._buffer = bytearray()
        self._closed = False
    def writable(self):
        return True
    def write(self, data):
        if self._closed:
            raise ValueError('write to closed file')
        if isinstance(data, str):
            data = data.encode()
        self._buffer += bytes(data)
        return len(data)
    def writelines(self, lines):
        for line in lines:
            self.write(line)
    def flush(self):
        pass
    def close(self):
        if not self._closed:
            self._closed = True
            self._proc._send_stdin(bytes(self._buffer))
        super().close()

def _as_bytes(value, encoding):
    if value is None:
        return None
    if isinstance(value, str):
        return value.encode(encoding or 'utf-8')
    return bytes(value)

class Popen:
    def __init__(self, args, bufsize=-1, executable=None, stdin=None,
                 stdout=None, stderr=None, preexec_fn=None,
                 close_fds=True, shell=False, cwd=None, env=None,
                 universal_newlines=None, startupinfo=None,
                 creationflags=0, restore_signals=True,
                 start_new_session=False, pass_fds=(), *,
                 encoding=None, errors=None, text=None, umask=-1,
                 pipesize=-1, process_group=None):
        if preexec_fn is not None:
            raise NotImplementedError('preexec_fn is not supported')
        self.args = args
        self._text = bool(text or universal_newlines or encoding)
        self._encoding = encoding or 'utf-8'
        self._errors = errors or 'strict'
        self.returncode = None
        self._stdout_data = None
        self._stderr_data = None
        self._inherit_stdout = stdout is None
        self._inherit_stderr = stderr is None
        self._devnull_stdout = stdout == DEVNULL
        self._devnull_stderr = stderr == DEVNULL
        self._stdin_devnull = stdin == DEVNULL
        self.stdin = _PipeWriter(self) if stdin == PIPE else None
        self.stdout = _browser_ide_io.BytesIO() if stdout == PIPE else None
        self.stderr = _browser_ide_io.BytesIO() if stderr == PIPE else None
        self._stdin_sent = False

        if shell:
            if isinstance(args, (list, tuple)):
                shell_command = ' '.join(str(a) for a in args)
            else:
                shell_command = str(args)
            command, cmd_args = 'sh', []
        else:
            shell_command = None
            if isinstance(args, (str, bytes)):
                command, cmd_args = _browser_ide_os.fsdecode(args), []
            else:
                argv = [_browser_ide_os.fsdecode(a) for a in args]
                if not argv:
                    raise ValueError('args must not be empty')
                command, cmd_args = argv[0], argv[1:]
            if executable is not None:
                command = _browser_ide_os.fsdecode(executable)
            # sys.executable はPyodideの /home/pyodide/this.program を
            # 指すため、シェルのpythonコマンドへ読み替える
            if command == _browser_ide_sys.executable or command.endswith('/this.program'):
                command = 'python'
        spec = {
            'command': command,
            'args': cmd_args,
            'cwd': _browser_ide_os.fsdecode(cwd) if cwd is not None else _browser_ide_os.getcwd(),
            'env': dict(env) if env is not None else dict(_browser_ide_os.environ),
            'mergeStderr': stderr == STDOUT,
        }
        if shell_command is not None:
            spec['shellCommand'] = shell_command
        result = _browser_ide_json.loads(_browser_ide_host.start(_browser_ide_json.dumps(spec)))
        self._seq = result['seq']
        self.pid = result['pid']
        if result.get('error'):
            if result.get('errorCode') == 'ENOENT':
                raise FileNotFoundError(2, 'No such file or directory', command)
            raise OSError(result['error'])
        if self._stdin_devnull:
            self._send_stdin(b'')

    def _send_stdin(self, data):
        if self._stdin_sent:
            return
        self._stdin_sent = True
        if data:
            _browser_ide_host.stdin(self._seq, _browser_ide_b64.b64encode(data).decode('ascii'))
        _browser_ide_host.stdin(self._seq, None)

    def _finish(self, result):
        if self.returncode is not None:
            return
        code = result.get('code')
        signal = result.get('signal')
        if code is None and signal:
            code = -_SIGNAL_NUMBERS.get(signal, 15)
        self.returncode = code if code is not None else 1
        self._stdout_data = _browser_ide_b64.b64decode(result.get('stdout') or '')
        self._stderr_data = _browser_ide_b64.b64decode(result.get('stderr') or '')
        if self.stdout is not None:
            self.stdout = _browser_ide_io.BytesIO(self._stdout_data)
        if self.stderr is not None:
            self.stderr = _browser_ide_io.BytesIO(self._stderr_data)
        # inherit指定は終了時にまとめて親の標準出力へ流す
        if self._inherit_stdout and self._stdout_data:
            _browser_ide_sys.stdout.flush()
            _browser_ide_sys.stdout.buffer.write(self._stdout_data)
            _browser_ide_sys.stdout.buffer.flush()
        if self._inherit_stderr and self._stderr_data:
            _browser_ide_sys.stderr.flush()
            _browser_ide_sys.stderr.buffer.write(self._stderr_data)
            _browser_ide_sys.stderr.buffer.flush()

    def _decode(self, data):
        if data is None:
            return None
        if self._text:
            return data.decode(self._encoding, self._errors)
        return data

    def poll(self):
        if self.returncode is not None:
            return self.returncode
        result = _browser_ide_json.loads(_browser_ide_host.poll(self._seq))
        if not result.get('done'):
            return None
        self._finish(result)
        return self.returncode

    def wait(self, timeout=None):
        if self.returncode is not None:
            return self.returncode
        timeout_ms = -1 if timeout is None else int(timeout * 1000)
        result = _browser_ide_json.loads(_browser_ide_host.wait(self._seq, timeout_ms))
        if not result.get('done'):
            raise TimeoutExpired(self.args, timeout)
        self._finish(result)
        return self.returncode

    def communicate(self, input=None, timeout=None):
        if input is not None:
            self._send_stdin(_as_bytes(input, self._encoding))
        elif self.stdin is not None:
            buffered = bytes(self.stdin._buffer)
            self.stdin._closed = True
            self._send_stdin(buffered)
        elif not self._stdin_sent:
            self._send_stdin(b'')
        try:
            self.wait(timeout=timeout)
        except TimeoutExpired:
            raise TimeoutExpired(self.args, timeout)
        # PIPE指定時のみ返す（DEVNULL/inheritはNone）
        out = self._decode(self._stdout_data) if self.stdout is not None else None
        err = self._decode(self._stderr_data) if self.stderr is not None else None
        return out, err

    def kill(self):
        if self.returncode is None:
            _browser_ide_host.kill(self._seq, 'SIGKILL')

    def terminate(self):
        if self.returncode is None:
            _browser_ide_host.kill(self._seq, 'SIGTERM')

    def send_signal(self, sig):
        if self.returncode is None:
            name = sig if isinstance(sig, str) else 'SIGTERM'
            _browser_ide_host.kill(self._seq, name)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, value, traceback):
        if self.stdout:
            self.stdout.close()
        if self.stderr:
            self.stderr.close()
        if self.stdin:
            self.stdin.close()
        self.wait()
        return False

def run(args, *, stdin=None, input=None, stdout=None, stderr=None,
        capture_output=False, shell=False, cwd=None, timeout=None,
        check=False, encoding=None, errors=None, text=None, env=None,
        universal_newlines=None, executable=None, **kwargs):
    if input is not None:
        if stdin is not None:
            raise ValueError('stdin and input arguments may not both be used.')
        stdin = PIPE
    if capture_output:
        if stdout is not None or stderr is not None:
            raise ValueError(
                'stdout and stderr arguments may not be used with capture_output.')
        stdout = PIPE
        stderr = PIPE
    with Popen(args, stdin=stdin, stdout=stdout, stderr=stderr, shell=shell,
               cwd=cwd, env=env, encoding=encoding, errors=errors,
               text=text, universal_newlines=universal_newlines,
               executable=executable, **kwargs) as process:
        try:
            out, err = process.communicate(input, timeout=timeout)
        except TimeoutExpired:
            process.kill()
            out, err = process.communicate()
            raise TimeoutExpired(
                process.args, timeout, output=out, stderr=err)
    completed = CompletedProcess(process.args, process.returncode, out, err)
    if check:
        completed.check_returncode()
    return completed

def call(*popenargs, timeout=None, **kwargs):
    with Popen(*popenargs, **kwargs) as process:
        try:
            return process.wait(timeout=timeout)
        except TimeoutExpired:
            process.kill()
            process.wait()
            raise

def check_call(*popenargs, **kwargs):
    retcode = call(*popenargs, **kwargs)
    if retcode:
        raise CalledProcessError(retcode, popenargs[0])
    return 0

def check_output(*popenargs, timeout=None, **kwargs):
    if 'stdout' in kwargs:
        raise ValueError('stdout argument not allowed, it will be overridden.')
    input_data = kwargs.pop('input', None)
    if input_data is not None:
        kwargs.setdefault('stdin', PIPE)
    with Popen(stdout=PIPE, *popenargs, **kwargs) as process:
        try:
            output, _ = process.communicate(input_data, timeout=timeout)
        except TimeoutExpired:
            process.kill()
            output, _ = process.communicate()
            raise TimeoutExpired(process.args, timeout, output=output)
        retcode = process.poll()
        if retcode:
            raise CalledProcessError(retcode, process.args, output=output)
    return output

def getoutput(cmd):
    return run(cmd, shell=True, stdout=PIPE, text=True).stdout.rstrip('\\n')

def getstatusoutput(cmd):
    result = run(cmd, shell=True, stdout=PIPE, stderr=STDOUT, text=True)
    return result.returncode, result.stdout.rstrip('\\n')

__module = _browser_ide_types.ModuleType('subprocess')
__module.__dict__.update({
    'PIPE': PIPE, 'STDOUT': STDOUT, 'DEVNULL': DEVNULL,
    'Popen': Popen, 'run': run, 'call': call, 'check_call': check_call,
    'check_output': check_output, 'getoutput': getoutput,
    'getstatusoutput': getstatusoutput,
    'CompletedProcess': CompletedProcess,
    'CalledProcessError': CalledProcessError,
    'TimeoutExpired': TimeoutExpired,
    'SubprocessError': SubprocessError,
    '__all__': ['PIPE', 'STDOUT', 'DEVNULL', 'Popen', 'run', 'call',
                'check_call', 'check_output', 'CompletedProcess',
                'CalledProcessError', 'TimeoutExpired', 'SubprocessError'],
})
_browser_ide_sys.modules['subprocess'] = __module
`
