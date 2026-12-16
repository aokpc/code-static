// Python subprocess の avfs 実装（2026-12-17 決定: legacy 撤去で
// 失わないよう再実装）。
//
// Pyodide 内では実プロセスを作れないため、subprocess モジュールを
// 差し替え、起動を ProcessManager の exec / posix_spawn 委譲
// （SpawnClient、SAB 同期 RPC）へ回す。legacy 実装
// （src/workers/python-subprocess.ts、NodeHostBridge 経由）と同じ
// Python 側 API 面（run / Popen / call / check_call / check_output /
// getoutput / getstatusoutput、PIPE / STDOUT / DEVNULL、
// capture_output / text / input / timeout / check、cwd / env、
// shell=True、sys.executable 読み替え）を保ち、子は実プロセス
// （python / node / clang / java / ELF / wasm / シェル組み込み等）
// として共有 FS 上で並行実行される。ファイル共有は収集・書き戻し
// ではなく同一実体のため、子の書き込みは親から即座に見える。
//
// 制約（legacy と同じ）:
// - 標準入出力はバッファリングされ、communicate / wait 完了時に
//   まとめて返る（inherit 指定だけは親の出力へリアルタイムに流れる。
//   各 8MB まで保持し、超過分は読み捨てて切り捨てる）。
// - 対話的 stdin は input= / communicate(input=) / stdin.write+close
//   の一括投入のみ。inherit stdin は EOF（親と競合するため）。
// - Popen.stdout / stderr は終了後に読める BytesIO（text 時は
//   TextIOWrapper）。実行中の逐次読みはできない。
// - shell=True はホストのシェルエンジンで実行する。シェル経由の
//   python / node 等は pool limiter を通るため、深い入れ子では
//   上限到達で待ち得る（直接起動は委譲で limiter を通らない）。

const MAX_BUFFER = 8 * 1024 * 1024
const DRAIN_SLICE_MS = 50

const SIGNAL_NUMBERS = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9,
  SIGTERM: 15, SIGSEGV: 11
}

function bytesToBase64(data) {
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < data.length; i += CHUNK) {
    binary += String.fromCharCode(...data.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function base64ToBytes(text) {
  const binary = atob(text)
  const data = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i)
  return data
}

/**
 * Python 側 shim から呼ばれる JS ホストオブジェクト。
 * 引数・戻り値は JSON 文字列（Pyodide 境界を単純にするため。
 * バイト列は base64）。spawnClient は SpawnClient（同期 API）。
 * spawnClient が無い環境（manager 外で起動した Worker 等）では
 * start が ENOSYS エラーを返し、Popen が OSError になる。
 */
export function makeSubprocessHost({ spawnClient = null } = {}) {
  let nextSeq = 0
  const children = new Map() // seq -> child record

  const drainAvailable = (child, name) => {
    const reader = child[name]
    if (reader == null) return
    for (;;) {
      const data = reader.readAvailable(64 * 1024)
      if (data.length === 0) return
      const buf = child[`${name}Chunks`]
      if (buf.length < MAX_BUFFER) {
        const take = data.subarray(0, MAX_BUFFER - buf.length)
        buf.chunks.push(take.slice())
        buf.length += take.length
        if (take.length < data.length) child.truncated = true
      } else {
        child.truncated = true
      }
    }
  }

  const drainToEof = (child, name) => {
    const reader = child[name]
    if (reader == null) return
    for (;;) {
      const data = reader.read(64 * 1024)
      if (data.length === 0) break
      const buf = child[`${name}Chunks`]
      if (buf.length < MAX_BUFFER) {
        const take = data.subarray(0, MAX_BUFFER - buf.length)
        buf.chunks.push(take.slice())
        buf.length += take.length
        if (take.length < data.length) child.truncated = true
      } else {
        child.truncated = true
      }
    }
    reader.close()
    child[name] = null
  }

  const concat = (buf) => {
    const out = new Uint8Array(buf.length)
    let offset = 0
    for (const chunk of buf.chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }

  const finish = (child, result) => {
    if (child.result != null) return child.result
    drainToEof(child, 'stdout')
    drainToEof(child, 'stderr')
    try { child.stdin?.close() } catch { /* 無視 */ }
    child.result = {
      done: true,
      code: result?.code ?? null,
      signal: result?.signal ?? null,
      error: null,
      errorCode: null,
      stdout: bytesToBase64(concat(child.stdoutChunks)),
      stderr: bytesToBase64(concat(child.stderrChunks)),
      truncated: child.truncated
    }
    return child.result
  }

  return {
    start: (json) => {
      const seq = ++nextSeq
      if (spawnClient == null) {
        return JSON.stringify({
          seq, pid: null,
          error: 'subprocess is unavailable in this environment ' +
            '(no spawn delegation channel)',
          errorCode: 'ENOSYS'
        })
      }
      const spec = JSON.parse(json)
      let spawned
      try {
        spawned = spawnClient.spawn({
          path: spec.command,
          argv: [spec.command, ...(spec.args ?? [])],
          shellCommand: spec.shellCommand ?? null,
          cwd: spec.cwd,
          env: spec.env,
          stdin: spec.stdin ?? 'inherit',
          stdout: spec.stdout ?? 'inherit',
          stderr: spec.stderr ?? 'inherit'
        })
      } catch (e) {
        return JSON.stringify({
          seq, pid: null,
          error: String(e?.message ?? e),
          errorCode: e?.code ?? 'EIO'
        })
      }
      children.set(seq, {
        pid: spawned.pid,
        stdin: spawned.stdin,
        stdout: spawned.stdout,
        stderr: spawned.stderr,
        stdoutChunks: { chunks: [], length: 0 },
        stderrChunks: { chunks: [], length: 0 },
        truncated: false,
        result: null
      })
      return JSON.stringify({ seq, pid: spawned.pid, error: null })
    },
    stdin: (seq, base64) => {
      const child = children.get(seq)
      if (child?.stdin == null) return
      try {
        if (base64 == null) child.stdin.close()
        else if (base64 !== '') child.stdin.write(base64ToBytes(base64))
      } catch {
        // EPIPE 等（子が先に終了）。communicate 側で終了コードを見る
      }
    },
    kill: (seq, signal) => {
      const child = children.get(seq)
      if (child == null || child.result != null) return
      try {
        spawnClient.kill(child.pid, SIGNAL_NUMBERS[signal] ?? 15)
      } catch { /* ESRCH 等は無視 */ }
    },
    wait: (seq, timeoutMs) => {
      const child = children.get(seq)
      if (child == null) {
        return JSON.stringify({
          done: true, code: 0, signal: null, stdout: '', stderr: ''
        })
      }
      if (child.result != null) return JSON.stringify(child.result)
      const deadline = timeoutMs >= 0 ? Date.now() + timeoutMs : null
      for (;;) {
        // 出力を溜めながら待つ（manager 側リングキューを際限なく
        // 膨らませない。保持は各 8MB まで）
        drainAvailable(child, 'stdout')
        drainAvailable(child, 'stderr')
        const remaining = deadline == null
          ? DRAIN_SLICE_MS
          : deadline - Date.now()
        if (remaining <= 0) return JSON.stringify({ done: false })
        let result
        try {
          result = spawnClient.wait(child.pid, {
            timeoutMs: Math.min(DRAIN_SLICE_MS, remaining)
          })
        } catch (e) {
          if (e?.code !== 'ECHILD') throw e
          result = { pid: child.pid, code: 0, signal: null }
        }
        if (result != null) {
          return JSON.stringify(finish(child, result))
        }
      }
    },
    poll: (seq) => {
      const child = children.get(seq)
      if (child == null) return JSON.stringify({ done: false })
      if (child.result != null) return JSON.stringify(child.result)
      drainAvailable(child, 'stdout')
      drainAvailable(child, 'stderr')
      let result
      try {
        result = spawnClient.wait(child.pid, { nohang: true })
      } catch (e) {
        if (e?.code !== 'ECHILD') throw e
        result = { pid: child.pid, code: 0, signal: null }
      }
      if (result == null) return JSON.stringify({ done: false })
      return JSON.stringify(finish(child, result))
    }
  }
}

/** sys.modules['subprocess'] を差し替える Python コード。 */
export const SUBPROCESS_PY = `
import base64 as _avfs_b64
import io as _avfs_io
import json as _avfs_json
import os as _avfs_os
import sys as _avfs_sys
import types as _avfs_types

_avfs_host = __avfs_subprocess_host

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
        parts = ['args=%r' % (self.args,),
                 'returncode=%r' % (self.returncode,)]
        if self.stdout is not None:
            parts.append('stdout=%r' % (self.stdout,))
        if self.stderr is not None:
            parts.append('stderr=%r' % (self.stderr,))
        return 'CompletedProcess(%s)' % ', '.join(parts)

_SIGNAL_NAMES = {
    1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 6: 'SIGABRT',
    9: 'SIGKILL', 11: 'SIGSEGV', 15: 'SIGTERM',
}
_ERRNO_NUMBERS = {
    'EPERM': 1, 'ENOENT': 2, 'EIO': 5, 'EAGAIN': 11, 'ENOMEM': 12,
    'EACCES': 13, 'EEXIST': 17, 'ENOTDIR': 20, 'EISDIR': 21,
    'EINVAL': 22, 'ENOEXEC': 8, 'ENOSYS': 38,
}

class _PipeWriter(_avfs_io.RawIOBase):
    """Popen.stdin の最小実装（close/communicate で一括投入）。"""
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
            data = data.encode(self._proc._encoding, self._proc._errors)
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

def _as_bytes(value, encoding, errors='strict'):
    if value is None:
        return None
    if isinstance(value, str):
        return value.encode(encoding or 'utf-8', errors)
    return bytes(value)

def _stdio_spec(value, name):
    """stdio 引数をホスト側 spec（dict）へ変換する。"""
    if value is None:
        return {'mode': 'inherit'}
    if value == PIPE:
        return {'mode': 'pipe'}
    if value == DEVNULL:
        return {'mode': 'null'}
    if value == STDOUT and name == 'stderr':
        return {'mode': 'stdout'}
    if isinstance(value, int):
        # fd 0/1/2 は inherit、それ以外は未対応
        if value in (0, 1, 2):
            return {'mode': 'inherit'}
        raise NotImplementedError(
            'subprocess: fd %d redirection is not supported' % value)
    # ファイルオブジェクト: 実パスを持つものはファイル配線する
    file_name = getattr(value, 'name', None)
    if isinstance(file_name, (str, bytes, _avfs_os.PathLike)):
        path = _avfs_os.fsdecode(file_name)
        if path and not path.startswith('<'):
            try:
                value.flush()
            except Exception:
                pass
            mode = getattr(value, 'mode', '') or ''
            return {'mode': 'file', 'path': path,
                    'append': 'a' in mode}
    raise NotImplementedError(
        'subprocess: %s redirection to %r is not supported' % (name, value))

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
        if pass_fds:
            raise NotImplementedError('pass_fds is not supported')
        self.args = args
        self._text = bool(text or universal_newlines or encoding)
        self._encoding = encoding or 'utf-8'
        self._errors = errors or 'strict'
        self.returncode = None
        self._stdout_data = None
        self._stderr_data = None
        self._stdin_spec = _stdio_spec(stdin, 'stdin')
        self._stdout_spec = _stdio_spec(stdout, 'stdout')
        self._stderr_spec = _stdio_spec(stderr, 'stderr')
        self.stdin = (_PipeWriter(self)
                      if self._stdin_spec['mode'] == 'pipe' else None)
        self.stdout = (_avfs_io.BytesIO()
                       if self._stdout_spec['mode'] == 'pipe' else None)
        self.stderr = (_avfs_io.BytesIO()
                       if self._stderr_spec['mode'] == 'pipe' else None)
        self._stdin_sent = False

        if shell:
            if isinstance(args, (list, tuple)):
                shell_command = ' '.join(str(a) for a in args)
            else:
                shell_command = str(args)
            command, cmd_args = 'sh', []
        else:
            shell_command = None
            if isinstance(args, (str, bytes, _avfs_os.PathLike)):
                command, cmd_args = _avfs_os.fsdecode(args), []
            else:
                argv = [_avfs_os.fsdecode(a) for a in args]
                if not argv:
                    raise ValueError('args must not be empty')
                command, cmd_args = argv[0], argv[1:]
            if executable is not None:
                command = _avfs_os.fsdecode(executable)
            # sys.executable は Pyodide の /home/pyodide/this.program を
            # 指すため、シェルの python コマンドへ読み替える
            if (command == _avfs_sys.executable
                    or command.endswith('/this.program')):
                command = 'python'
        spec = {
            'command': command,
            'args': cmd_args,
            'cwd': (_avfs_os.fsdecode(cwd) if cwd is not None
                    else _avfs_os.getcwd()),
            'env': ({str(k): str(v) for k, v in dict(env).items()}
                    if env is not None else dict(_avfs_os.environ)),
            'stdin': self._stdin_spec,
            'stdout': self._stdout_spec,
            'stderr': self._stderr_spec,
        }
        if shell_command is not None:
            spec['shellCommand'] = shell_command
        result = _avfs_json.loads(
            _avfs_host.start(_avfs_json.dumps(spec)))
        self._seq = result['seq']
        self.pid = result.get('pid')
        if result.get('error'):
            code = result.get('errorCode')
            if code == 'ENOENT':
                raise FileNotFoundError(
                    2, 'No such file or directory', command)
            if code == 'EACCES':
                raise PermissionError(13, 'Permission denied', command)
            raise OSError(_ERRNO_NUMBERS.get(code, 5),
                          result['error'], command)
        if self._stdin_spec['mode'] == 'null':
            self._send_stdin(b'')

    def _send_stdin(self, data):
        if self._stdin_sent:
            return
        self._stdin_sent = True
        if self._stdin_spec['mode'] != 'pipe':
            return
        if data:
            _avfs_host.stdin(
                self._seq,
                _avfs_b64.b64encode(data).decode('ascii'))
        _avfs_host.stdin(self._seq, None)

    def _finish(self, result):
        if self.returncode is not None:
            return
        code = result.get('code')
        signal = result.get('signal')
        if signal:
            # POSIX 慣習: シグナル終了は -signum
            code = -int(signal)
        self.returncode = code if code is not None else 1
        self._stdout_data = _avfs_b64.b64decode(result.get('stdout') or '')
        self._stderr_data = _avfs_b64.b64decode(result.get('stderr') or '')
        if self.stdout is not None:
            raw = _avfs_io.BytesIO(self._stdout_data)
            self.stdout = (_avfs_io.TextIOWrapper(
                raw, encoding=self._encoding, errors=self._errors)
                if self._text else raw)
        if self.stderr is not None:
            raw = _avfs_io.BytesIO(self._stderr_data)
            self.stderr = (_avfs_io.TextIOWrapper(
                raw, encoding=self._encoding, errors=self._errors)
                if self._text else raw)

    def _decode(self, data):
        if data is None:
            return None
        if self._text:
            return data.decode(self._encoding, self._errors)
        return data

    def poll(self):
        if self.returncode is not None:
            return self.returncode
        result = _avfs_json.loads(_avfs_host.poll(self._seq))
        if not result.get('done'):
            return None
        self._finish(result)
        return self.returncode

    def wait(self, timeout=None):
        if self.returncode is not None:
            return self.returncode
        timeout_ms = -1 if timeout is None else int(timeout * 1000)
        result = _avfs_json.loads(_avfs_host.wait(self._seq, timeout_ms))
        if not result.get('done'):
            raise TimeoutExpired(self.args, timeout)
        self._finish(result)
        return self.returncode

    def communicate(self, input=None, timeout=None):
        if input is not None:
            self._send_stdin(
                _as_bytes(input, self._encoding, self._errors))
        elif self.stdin is not None:
            buffered = bytes(self.stdin._buffer)
            self.stdin._closed = True
            self._send_stdin(buffered)
        elif not self._stdin_sent:
            self._send_stdin(b'')
        self.wait(timeout=timeout)
        # PIPE 指定時のみ返す（DEVNULL/inherit/file は None）
        out = (self._decode(self._stdout_data)
               if self.stdout is not None else None)
        err = (self._decode(self._stderr_data)
               if self.stderr is not None else None)
        return out, err

    def kill(self):
        if self.returncode is None:
            _avfs_host.kill(self._seq, 'SIGKILL')

    def terminate(self):
        if self.returncode is None:
            _avfs_host.kill(self._seq, 'SIGTERM')

    def send_signal(self, sig):
        if self.returncode is None:
            name = sig if isinstance(sig, str) else _SIGNAL_NAMES.get(
                int(sig), 'SIGTERM')
            _avfs_host.kill(self._seq, name)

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

def list2cmdline(seq):
    result = []
    needquote = False
    for arg in seq:
        bs_buf = []
        if result:
            result.append(' ')
        needquote = (' ' in arg) or ('\\t' in arg) or not arg
        if needquote:
            result.append('"')
        for c in arg:
            if c == '\\\\':
                bs_buf.append(c)
            elif c == '"':
                result.append('\\\\' * (len(bs_buf) * 2 + 1))
                bs_buf = []
                result.append(c)
            else:
                if bs_buf:
                    result.extend(bs_buf)
                    bs_buf = []
                result.append(c)
        if bs_buf:
            result.extend(bs_buf)
        if needquote:
            result.append('"')
            result.extend('\\\\' * (len(bs_buf) * 2))
    return ''.join(result)

__module = _avfs_types.ModuleType('subprocess')
__module.__dict__.update({
    'PIPE': PIPE, 'STDOUT': STDOUT, 'DEVNULL': DEVNULL,
    'Popen': Popen, 'run': run, 'call': call, 'check_call': check_call,
    'check_output': check_output, 'getoutput': getoutput,
    'getstatusoutput': getstatusoutput, 'list2cmdline': list2cmdline,
    'CompletedProcess': CompletedProcess,
    'CalledProcessError': CalledProcessError,
    'TimeoutExpired': TimeoutExpired,
    'SubprocessError': SubprocessError,
    '__all__': ['PIPE', 'STDOUT', 'DEVNULL', 'Popen', 'run', 'call',
                'check_call', 'check_output', 'getoutput',
                'getstatusoutput', 'list2cmdline', 'CompletedProcess',
                'CalledProcessError', 'TimeoutExpired', 'SubprocessError'],
})
_avfs_sys.modules['subprocess'] = __module

# os.system / os.popen も同じ経路へ（legacy では未対応だった分）
def _avfs_system(command):
    return run(command, shell=True).returncode

def _avfs_popen(command, mode='r', buffering=-1):
    if 'w' in mode:
        proc = Popen(command, shell=True, stdin=PIPE, text=True)
        proc.stdin._proc = proc
        return proc.stdin
    proc = Popen(command, shell=True, stdout=PIPE, text=True)
    proc.communicate()
    return proc.stdout

_avfs_os.system = _avfs_system
_avfs_os.popen = _avfs_popen
`
