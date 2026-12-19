// pygame-ce 配線ラッパ（python-shim/pygame.py）の単体検証。
// 実 pygame-ce の代わりに最小の偽モジュールを置き、ラッパが
// display / event / key / mouse の入出力面だけを差し替え、
// ブリッジ入力を pygame Event へ変換することを確認する。
// 実ブラウザでの描画・入力・close は QA（headless Chrome）で確認する。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const shimDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/avfs/display/python-shim')
const workerPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../src/avfs/workers/python.worker.js')

test('worker が pygame.py 設置と pygame-ce 先行取得を持つ', () => {
  const worker = fs.readFileSync(workerPath, 'utf8')
  assert.ok(worker.includes('installPygameShim'))
  assert.ok(worker.includes("'_avfs_display.py', 'pygame.py'"))
  assert.ok(worker.includes("loadPackage('pygame-ce')"))
  assert.ok(worker.includes('preloadPygame'))
})

test('ラッパが display/event/key/mouse を差し替える', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pygame-shim-'))
  try {
    // 偽の実 pygame-ce（ラッパが読み込む側）
    fs.writeFileSync(path.join(tmp, 'pygame.py'), `
import types

class error(Exception):
    pass

class _Event:
    def __init__(self, type, dict=None):
        self.type = type
        self.__dict__.update(dict or {})

class _Surface:
    def __init__(self, size, flags=0):
        self._size = size
        self._flags = flags
        self.blits = []
    def get_size(self):
        return self._size
    def get_flags(self):
        return self._flags
    def blit(self, source, dest, special_flags=0):
        self.blits.append((source, dest, special_flags))

QUIT = 256
WINDOWCLOSE = 274
VIDEORESIZE = 32768
WINDOWRESIZED = 32769
WINDOWENTER = 32770
WINDOWLEAVE = 32771
MOUSEMOTION = 1024
MOUSEBUTTONDOWN = 1025
MOUSEBUTTONUP = 1026
MOUSEWHEEL = 1027
KEYDOWN = 768
KEYUP = 769
NOEVENT = 0
NUMEVENTS = 32768
SRCALPHA = 65536
BLEND_RGBA_ADD = 7
K_ESCAPE = 27
K_a = 97
K_LSHIFT = 1073742049
K_RSHIFT = 1073742053
K_LCTRL = 1073742048
K_RCTRL = 1073742052
K_LALT = 1073742050
K_RALT = 1073742054
K_LMETA = 1073742051
K_RMETA = 1073742055
KMOD_LSHIFT = 1
KMOD_RSHIFT = 2
KMOD_LCTRL = 64
KMOD_RCTRL = 128
KMOD_LALT = 256
KMOD_RALT = 512
KMOD_LMETA = 1024
KMOD_RMETA = 2048

display = types.SimpleNamespace()
event = types.SimpleNamespace(Event=_Event)
key = types.SimpleNamespace()
mouse = types.SimpleNamespace()
font = types.SimpleNamespace(init=lambda: None, quit=lambda: None)
image = types.SimpleNamespace(
    tobytes=lambda surface, fmt: b'\\x00' * (surface.get_size()[0] *
                                            surface.get_size()[1] * 4),
    load=lambda *args, **kwargs: _Surface((10, 10), SRCALPHA))
Surface = _Surface
version = types.SimpleNamespace(ver='2.5.7')
`)
    // 偽の表示ブリッジ
    fs.writeFileSync(path.join(tmp, '_avfs_display.py'), `
calls = []
queue = []
_available = True

def available():
    return _available

def create_window(width, height, title=''):
    calls.append(('create', width, height, title))
    return 7

def draw_window(win_id, bgra_bytes, width=0, height=0):
    calls.append(('draw', win_id, len(bgra_bytes)))

def resize_window(win_id, width, height):
    calls.append(('resize', win_id, width, height))
    return True

def set_title(win_id, title):
    calls.append(('title', win_id, title))

def destroy_window(win_id):
    calls.append(('destroy', win_id))

def poll_events(timeout_ms):
    out, queue[:] = queue[:], []
    return out

def decode_key(evdev_code, modifiers=0):
    return ('a', 'a') if evdev_code == 30 else ('Escape', '')
`)
    const code = `
import importlib.util
import sys
# 実配置ではラッパが /avfs-shims にあり、実 pygame-ce はその外。
# ここではラッパをファイルから直接読み、sys.path には偽の実物側
# だけを置いて同じ解決順序を再現する
sys.path.insert(0, ${JSON.stringify(tmp)})
spec = importlib.util.spec_from_file_location(
    'pygame', ${JSON.stringify(path.join(shimDir, 'pygame.py'))})
pygame = importlib.util.module_from_spec(spec)
sys.modules['pygame'] = pygame
spec.loader.exec_module(pygame)
import _avfs_display as disp

assert pygame.init() == (2, 2), pygame.init()
screen = pygame.display.set_mode((320, 240))
assert screen.get_size() == (320, 240)
assert pygame.display.get_surface() is screen
pygame.display.set_caption('test')
pygame.display.flip()
assert ('create', 320, 240, 'pygame') in disp.calls, disp.calls
assert ('draw', 7, 320 * 240 * 4) in disp.calls, disp.calls

# 入力変換: クリック・キー・close
disp.queue.extend([
    {'type': 'button', 'button': 0x110, 'state': 1, 'x': 10, 'y': 20},
    {'type': 'key', 'key': 30, 'state': 1, 'modifiers': 0},
    {'type': 'close'},
])
events = pygame.event.get()
types = [e.type for e in events]
assert pygame.MOUSEBUTTONDOWN in types, types
assert pygame.KEYDOWN in types, types
assert pygame.QUIT in types, types
key_event = [e for e in events if e.type == pygame.KEYDOWN][0]
assert key_event.key == pygame.K_a and key_event.unicode == 'a'
assert pygame.mouse.get_pos() == (10, 20)
assert pygame.mouse.get_pressed()[0] == 1
assert pygame.key.get_pressed()[pygame.K_a]

# convert / convert_alpha（実 SDL ビデオ未初期化でもコピーを返す）
plain = pygame.Surface((8, 8))
assert plain.convert().get_size() == (8, 8)
assert plain.convert_alpha().get_flags() & pygame.SRCALPHA
loaded = pygame.image.load('x.png')
assert loaded.convert_alpha().get_size() == (10, 10)
assert loaded.convert().get_flags() & pygame.SRCALPHA

pygame.quit()
assert ('destroy', 7) in disp.calls, disp.calls

# 表示チャネル無し: init は display を失敗として数え、例外にしない。
# set_mode / display.init は pygame.error（実 SDL の fatal 回避）
disp._available = False
assert pygame.init() == (1, 3), pygame.init()
assert not pygame.display.get_init()
for fn in (lambda: pygame.display.set_mode((100, 100)),
           pygame.display.init):
    try:
        fn()
    except pygame.error:
        pass
    else:
        raise AssertionError('pygame.error が出ていない')
disp._available = True
assert pygame.init() == (2, 2), pygame.init()
pygame.quit()
print('ALL OK')
`
    const out = execFileSync('python3', ['-c', code], {
      encoding: 'utf8', timeout: 30000
    })
    assert.ok(out.includes('ALL OK'), out)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
