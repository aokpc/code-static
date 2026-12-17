// シム未実装APIの警告応答（__getattr__）単体検証。
// 表示チャネルは使わず、ローカル python3 でシムを直接 import する。
// 対象は残存シム（cv2 / threading）のみ。tkinter / PySide6 シムは
// 撤去済み（本家のみ）。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'

const shimDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/avfs/display/python-shim')

test('未実装メソッドは警告 print + None で続行できる', () => {
  const code = `
import sys
sys.path.insert(0, ${JSON.stringify(shimDir)})

# cv2: 実 OpenCV 無しでは画像処理関数が警告 + None。未知・内部名は
# AttributeError（hasattr が常に True にならない）
import cv2
assert cv2.cvtColor(None, cv2.COLOR_BGR2GRAY) is None
assert cv2.cvtColor(None, cv2.COLOR_BGR2GRAY) is None  # 警告は初回のみ
assert hasattr(cv2, 'cvtColor')
assert not hasattr(cv2, 'nosuchFuncXYZ')
assert not hasattr(cv2, '_nosuch_internal')
try:
    import opencv_imshow
    raise AssertionError('opencv_imshow should fail without real cv2')
except ImportError:
    pass

# threading: 旧別名・Lock 旧名が警告 + None
import _avfs_threading as threading_shim
lock = threading_shim.Lock()
assert lock.acquire_lock() is None
event = threading_shim.Event()
assert event.is_set() is False  # 実装済みは影響なし
assert not hasattr(event, 'nosuchXYZ')
import importlib.util
spec = importlib.util.spec_from_file_location(
    'threading_shim_mod', ${JSON.stringify(path.join(shimDir, 'threading.py'))})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
assert mod.currentThread() is None
assert not hasattr(mod, 'nosuchXYZ')

print('ALL OK')
`
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  assert.match(out, /ALL OK/)
})

test('警告はメソッドごとに初回のみ標準エラーへ出る', () => {
  const code = `
import sys
sys.path.insert(0, ${JSON.stringify(shimDir)})
import cv2
cv2.cvtColor(None, 0)
cv2.cvtColor(None, 0)
cv2.GaussianBlur(None, (3, 3), 0)
`
  const result = spawnSync('python3', ['-c', code], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const warnings = result.stderr.trim().split('\n')
  assert.equal(warnings.length, 2, result.stderr)
  assert.match(warnings[0], /cv2\.cvtColor is not implemented/)
  assert.match(warnings[1], /cv2\.GaussianBlur is not implemented/)
})
