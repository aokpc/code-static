# スレッド（Python threading / PySide6 QThread / Node worker_threads）

言語ごとに方式が異なる。Python は単一 Worker 内の協調実行、
Node は入れ子 Worker による実並行、PySide6 の QThread は
未検証。

## 使い方

### Python threading（協調実行）

通常の `threading` API がそのまま使える。設定は不要で、
表示チャネルの有無によらず常時有効（Jupyter セルでも可）。

```python
import threading, queue

jobs, results = queue.Queue(), []
def worker():
    while (job := jobs.get()) is not None:
        results.append(job * job)
t = threading.Thread(target=worker, daemon=True); t.start()
for i in range(1, 6): jobs.put(i)
jobs.put(None); t.join()
print(sorted(results))  # [1, 4, 9, 16, 25]
```

- `Thread` / `Timer` / `Lock` / `RLock` / `Condition` /
  `Event` / `Semaphore` / `BoundedSemaphore` / `Barrier` /
  `local`、`queue.Queue` / `SimpleQueue`、`_thread` の
  最小サブセットに対応。`time.sleep` も協調化される。
- import 時に自前シムである旨の警告が標準エラーへ
  プロセス内初回のみ出る（標準出力は汚れない）。
- socket シムとの併用可（別スレッドで accept 待ち等）。

### PySide6 QThread

設定 `browser-ide.runtime.python.pyside6=native` で有効化
した本家 PySide6（Qt 6.12.1、QtCore / QtGui / QtWidgets）に
`QThread` クラス自体は含まれる。

ただし code-static 上で QThread の起動・シグナル連携が
動くかは検証記録が無く、未検証。動く前提で書かないこと。

### Node worker_threads

```js
// main.js
const { Worker } = require('node:worker_threads')
const w = new Worker('./worker.js', { workerData: { n: 42 } })
w.on('message', (msg) => console.log(msg))
```

```js
// worker.js
const { parentPort, workerData } = require('node:worker_threads')
parentPort.postMessage(workerData.n * 2)
```

- `Worker` / `parentPort` / `workerData` / `isMainThread` /
  `threadId` / `MessageChannel` / `MessagePort` /
  `BroadcastChannel` / `get`・`setEnvironmentData` /
  eval Worker / `ref`・`unref` / `terminate` に対応。
- import 時に自前シム警告が標準エラーへ初回のみ出る。

## code-static での実装方法

- Python: Pyodide の JSPI stack switching を使う協調スレッド。
  「1 スレッド = 1 promising スタック」とし、ブロッキング点
  （`sleep` / lock / `join` / `Event.wait` 等）で
  `pyodide.ffi.run_sync` により JS Promise へ中断して
  他スレッドへ切り替える。シム本体は
  `src/avfs/display/python-shim/_avfs_threading.py` で、
  Python Worker が `/avfs-shims` へ常時設置し
  `sys.modules['threading']` を差し替える。JS ブリッジ
  （sleep / deferred / start）は Worker が
  `builtins.__avfs_thread_bridge__` へ差し込む。
- Node: `worker_threads` は node Worker 自身を Blob 経由で
  再 import する入れ子 Worker として実行される
  （`src/avfs/runtimes/node.js`）。子の fs 変更は親・ホストへ
  中継され、http / child_process 等のホスト委譲は親経由で
  中継される。実 Worker のため CPU 並行実行になる。
- PySide6 native: `app.exec()` は Atomics.wait で Worker 内に
  成立し、表示は SAB リング + pool SAB でコンポジタへ接続
  する。QThread 用の特別な配線は実装に無い。

## 制限

- Python 協調スレッドにプリエンプションは無い。CPU バウンド
  なスレッドは yield 点（sleep / ブロッキング API）まで
  他スレッドと GUI を止める。並列高速化にはならない。
- JSPI 前提: `can_run_sync()` が False の環境（Safari 等、
  REPL の同期 push 経路）では `Thread.start` とブロッキング
  操作が `RuntimeError` になる（非ブロッキング操作は動く）。
  Safari 実機での threading 動作は未検証。
- `threading.stack_size` は保存のみで実効なし。
  `settrace` / `setprofile` は協調スレッドへ適用されない
  （保存のみ）。旧別名（`currentThread` 等）・Lock 旧名は
  未実装警告 + `None` で続行する。
- 非 daemon スレッドは実行終了時に join 待ちされ、daemon
  スレッドは次 run 開始・終了処理で畳まれる。
- PySide6 QThread は未検証（上記）。QOpenGL*・ドラッグ等の
  asyncify 前提経路も未検証。
- Node `worker_threads`: `resourceLimits` の実効なし、
  `getHeapSnapshot` 未対応、`SHARE_ENV` は真の共有にならず
  コピーになる。子（nested Worker）には localhost ソケット
  チャネルが届かないため `net` / `dgram` は使えない。
