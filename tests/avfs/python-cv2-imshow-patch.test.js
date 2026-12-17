// cv2_imshow import 時の実 cv2 highgui 自動書き換え単体検証。
// 表示チャネルは使わず、偽 cv2 を置いてローカル python3 で確認する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'

const shimDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/avfs/display/python-shim')

test('import cv2_imshow で導入済み cv2 の highgui 系を書き換える', () => {
  const code = `
import sys
import types

# 実 cv2 の代わり。highgui 系は元の関数、画像処理関数はそのまま残る想定
fake_cv2 = types.ModuleType('cv2')
fake_cv2.__version__ = '4.11.0'
def _original(name):
    def fn(*args, **kwargs):
        return ('original', name)
    return fn
for _name in (
        'imshow', 'waitKey', 'waitKeyEx', 'namedWindow', 'destroyWindow',
        'destroyAllWindows', 'setMouseCallback', 'resizeWindow',
        'moveWindow', 'setWindowTitle', 'getWindowProperty',
        'createTrackbar', 'getTrackbarPos', 'setTrackbarPos',
        'setTrackbarMax'):
    setattr(fake_cv2, _name, _original(_name))
fake_cv2.cvtColor = _original('cvtColor')
sys.modules['cv2'] = fake_cv2
_original_imshow = fake_cv2.imshow
_original_cvt = fake_cv2.cvtColor

sys.path.insert(0, ${JSON.stringify(shimDir)})
import cv2_imshow

assert cv2_imshow.PATCHED_CV2_FUNCTIONS == (
    'imshow', 'waitKey', 'waitKeyEx', 'namedWindow', 'destroyWindow',
    'destroyAllWindows', 'setMouseCallback', 'resizeWindow',
    'moveWindow', 'setWindowTitle', 'getWindowProperty',
    'createTrackbar', 'getTrackbarPos', 'setTrackbarPos',
    'setTrackbarMax')
for _name in cv2_imshow.PATCHED_CV2_FUNCTIONS:
    assert getattr(fake_cv2, _name) is getattr(cv2_imshow, _name), _name
assert fake_cv2.cvtColor is _original_cvt
assert cv2_imshow.original_cv2_functions['imshow'] is _original_imshow
assert fake_cv2.__avfs_original_highgui__['imshow'] is _original_imshow
assert fake_cv2.__avfs_highgui_patched__ is True

# 二重 patch で退避済み元関数をシム実装へ上書きしない
assert cv2_imshow.patch_cv2(fake_cv2) is True
assert cv2_imshow.original_cv2_functions['imshow'] is _original_imshow

# 復元と再 patch
assert cv2_imshow.restore_cv2() is True
assert fake_cv2.imshow is _original_imshow
assert not hasattr(fake_cv2, '__avfs_highgui_patched__')
assert cv2_imshow.original_cv2_functions == {}
assert cv2_imshow.patch_cv2(fake_cv2) is True
assert fake_cv2.imshow is cv2_imshow.imshow

print('ALL OK')
`
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  assert.match(out, /ALL OK/)
})

test('実 cv2 未導入でも cv2_imshow 単体表示 API は使える', () => {
  const code = `
import sys
sys.modules['cv2'] = None  # import cv2 を未導入相当にする
sys.path.insert(0, ${JSON.stringify(shimDir)})
import cv2_imshow
assert callable(cv2_imshow.imshow)
assert callable(cv2_imshow.waitKey)
assert cv2_imshow.original_cv2_functions == {}
assert cv2_imshow.restore_cv2() is False
print('ALL OK')
`
  const out = execFileSync('python3', ['-c', code], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  })
  assert.match(out, /ALL OK/)
})
