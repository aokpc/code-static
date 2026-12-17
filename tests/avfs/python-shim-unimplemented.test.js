// シム未実装APIの警告応答（__getattr__）単体検証。
// 表示チャネルは使わず、ローカル python3 でシムを直接 import する。
// 対象は残存シム（cv2_imshow / threading）のみ。tkinter / PySide6 シムは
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

# cv2_imshow: 表示専用シム。実 cv2 と競合せず、画像処理関数は
# 含まれない（未知・内部名は AttributeError）
import cv2_imshow
assert callable(cv2_imshow.imshow)
assert callable(cv2_imshow.waitKey)
assert not hasattr(cv2_imshow, 'cvtColor')
assert not hasattr(cv2_imshow, 'nosuchFuncXYZ')
assert not hasattr(cv2_imshow, '_nosuch_internal')
# シム設置先に cv2 は居ない（実 OpenCV へ委ねる）
import importlib.util
assert importlib.util.find_spec('cv2') is None or \
    'python-shim' not in (importlib.util.find_spec('cv2').origin or '')
# opencv_imshow は互換エイリアス
import opencv_imshow
assert opencv_imshow.imshow is cv2_imshow.imshow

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
import _avfs_threading as threading_shim
lock = threading_shim.Lock()
lock.acquire_lock()
lock.acquire_lock()
lock.release_lock()
`
  const result = spawnSync('python3', ['-c', code], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const warnings = result.stderr.trim().split('\n')
  assert.equal(warnings.length, 2, result.stderr)
  assert.match(warnings[0], /acquire_lock is not implemented/)
  assert.match(warnings[1], /release_lock is not implemented/)
})
