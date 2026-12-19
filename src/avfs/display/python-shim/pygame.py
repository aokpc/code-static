"""pygame-ce 本体を Wayland コンポジタへ配線するラッパ。

Pyodide 公式パッケージ pygame-ce 2.5.7（SDL 2.32.10）の SDL
ビデオドライバは emscripten のみで、dummy/offscreen は無く、
Worker 内では DOM（screen/document）不在のため SDL ビデオ初期化が
fatal error になる（2026-12-17 実測）。一方 Surface / draw /
sprite / font / transform / time はビデオ初期化なしで Worker 内で
動作する。

そこで本モジュールは sys.path 先頭で `import pygame` を受け、
実 pygame-ce を読み込んでから display / event / key / mouse の
入出力面だけを差し替える:

- display.set_mode: 実 Surface を作り、Wayland ウィンドウを
  ブリッジ（_avfs_display）経由で開く（表示タブ自動起動に乗る）
- display.flip/update: Surface の BGRA バイト列を commit し、
  入力イベントを取り込む
- event.get/poll/wait: ブリッジ入力を pygame Event へ変換して返す
- key.get_pressed / mouse.get_pos 等: 取り込んだ入力状態を返す

描画・スプライト・フォント等は実 pygame-ce のまま。mixer は
Worker に AudioContext が無く初期化できない（実測）ため未対応。
本モジュールは表示チャネルの有無によらず設置される。表示チャネル
が無い実行（表示設定無効・SAB 不可・アタッチ失敗）で実 pygame-ce
の init() を呼ぶと SDL ビデオ初期化が Pyodide の fatal error
（ReferenceError: screen is not defined）になり Worker ごと落ちる
ため、その場合もラッパが受け、init() は display を失敗として数え、
display.set_mode() は pygame.error を出す（Surface 等は利用可）。
"""

import sys as _sys

# --- 実 pygame-ce の読み込み（自分自身を避ける） ---
_shim_module = _sys.modules.pop("pygame", None)
_saved_path = list(_sys.path)
_sys.path = [p for p in _sys.path if p != "/avfs-shims"]
try:
    import pygame as _pg
finally:
    _sys.path = _saved_path
_sys.modules["pygame"] = _pg

import _avfs_display as _disp


class _State:
    def __init__(self):
        self.win_id = None
        self.surface = None
        self.title = "pygame"
        self.queue = []
        self.blocked = set()
        self.keys = {}          # pygame keycode -> bool
        self.mouse_pos = (0, 0)
        self.mouse_rel = (0, 0)
        self.mouse_buttons = [False, False, False, False, False]
        self.mouse_visible = True
        self.initialized = False
        self.display_initialized = False


_state = _State()
_pg._avfs_state = _state

# evdev ボタンコード -> pygame ボタン番号
_BUTTONS = {0x110: 1, 0x112: 2, 0x111: 3}  # LEFT, MIDDLE, RIGHT

# keysym 名（_avfs_display.decode_key）-> pygame キー定数名
_KEYSYM_TO_PYGAME = {
    "Escape": "K_ESCAPE", "Return": "K_RETURN", "space": "K_SPACE",
    "BackSpace": "K_BACKSPACE", "Tab": "K_TAB", "Delete": "K_DELETE",
    "Insert": "K_INSERT", "Home": "K_HOME", "End": "K_END",
    "Prior": "K_PAGEUP", "Next": "K_PAGEDOWN",
    "Left": "K_LEFT", "Right": "K_RIGHT", "Up": "K_UP", "Down": "K_DOWN",
    "Shift_L": "K_LSHIFT", "Shift_R": "K_RSHIFT",
    "Control_L": "K_LCTRL", "Control_R": "K_RCTRL",
    "Alt_L": "K_LALT", "Alt_R": "K_RALT",
    "Super_L": "K_LMETA", "Super_R": "K_RMETA",
    "Caps_Lock": "K_CAPSLOCK",
    "minus": "K_MINUS", "equal": "K_EQUALS", "bracketleft": "K_LEFTBRACKET",
    "bracketright": "K_RIGHTBRACKET", "semicolon": "K_SEMICOLON",
    "apostrophe": "K_QUOTE", "grave": "K_BACKQUOTE",
    "backslash": "K_BACKSLASH", "comma": "K_COMMA", "period": "K_PERIOD",
    "slash": "K_SLASH",
}


def _pygame_key(evdev_code, modifiers):
    keysym, char = _disp.decode_key(evdev_code, modifiers)
    name = _KEYSYM_TO_PYGAME.get(keysym)
    if name is not None:
        return getattr(_pg, name), char
    if len(keysym) == 1:
        # 数字・英字は SDL キーコード = 小文字 ASCII
        return ord(keysym.lower()), char
    if keysym.startswith("F") and keysym[1:].isdigit():
        return getattr(_pg, "K_" + keysym, 0), char
    return 0, char


def _mods():
    mods = 0
    for key, bit in ((_pg.K_LSHIFT, _pg.KMOD_LSHIFT),
                     (_pg.K_RSHIFT, _pg.KMOD_RSHIFT),
                     (_pg.K_LCTRL, _pg.KMOD_LCTRL),
                     (_pg.K_RCTRL, _pg.KMOD_RCTRL),
                     (_pg.K_LALT, _pg.KMOD_LALT),
                     (_pg.K_RALT, _pg.KMOD_RALT),
                     (_pg.K_LMETA, _pg.KMOD_LMETA),
                     (_pg.K_RMETA, _pg.KMOD_RMETA)):
        if _state.keys.get(key):
            mods |= bit
    return mods


def _post(event):
    if event.type not in _state.blocked:
        _state.queue.append(event)


def _convert(ev):
    """ブリッジイベント 1 件を pygame Event 列へ変換して queue へ。"""
    kind = ev.get("type")
    if kind == "close":
        _post(_pg.event.Event(_pg.QUIT, {}))
        _post(_pg.event.Event(_pg.WINDOWCLOSE, {}))
    elif kind == "configure":
        w, h = int(ev["width"]), int(ev["height"])
        _post(_pg.event.Event(_pg.VIDEORESIZE,
                              {"size": (w, h), "w": w, "h": h}))
        _post(_pg.event.Event(_pg.WINDOWRESIZED, {"x": w, "y": h}))
    elif kind == "pointer-enter":
        _state.mouse_pos = (int(ev["x"]), int(ev["y"]))
        _post(_pg.event.Event(_pg.WINDOWENTER, {}))
    elif kind == "pointer-leave":
        _post(_pg.event.Event(_pg.WINDOWLEAVE, {}))
    elif kind == "motion":
        pos = (int(ev["x"]), int(ev["y"]))
        rel = (pos[0] - _state.mouse_pos[0], pos[1] - _state.mouse_pos[1])
        _state.mouse_pos = pos
        _state.mouse_rel = (rel[0], rel[1])
        buttons = tuple(1 if b else 0 for b in _state.mouse_buttons[:3])
        _post(_pg.event.Event(_pg.MOUSEMOTION,
                              {"pos": pos, "rel": rel, "buttons": buttons}))
    elif kind == "button":
        button = _BUTTONS.get(int(ev["button"]), 1)
        pressed = int(ev["state"]) != 0
        if 1 <= button <= 5:
            _state.mouse_buttons[button - 1] = pressed
        pos = (int(ev.get("x", _state.mouse_pos[0])),
               int(ev.get("y", _state.mouse_pos[1])))
        _state.mouse_pos = pos
        _post(_pg.event.Event(
            _pg.MOUSEBUTTONDOWN if pressed else _pg.MOUSEBUTTONUP,
            {"pos": pos, "button": button}))
    elif kind == "axis":
        # wl_pointer.axis: axis 0=縦、value はスクロール量（正=下）
        value = float(ev.get("value", 0))
        if int(ev.get("axis", 0)) == 0:
            _post(_pg.event.Event(_pg.MOUSEWHEEL,
                                  {"x": 0, "y": -1 if value > 0 else 1,
                                   "flipped": False}))
            button = 5 if value > 0 else 4
        else:
            _post(_pg.event.Event(_pg.MOUSEWHEEL,
                                  {"x": 1 if value > 0 else -1, "y": 0,
                                   "flipped": False}))
            button = 7 if value > 0 else 6
        _post(_pg.event.Event(_pg.MOUSEBUTTONDOWN,
                              {"pos": _state.mouse_pos, "button": button}))
        _post(_pg.event.Event(_pg.MOUSEBUTTONUP,
                              {"pos": _state.mouse_pos, "button": button}))
    elif kind == "key":
        key, char = _pygame_key(int(ev["key"]), int(ev.get("modifiers", 0)))
        pressed = int(ev["state"]) != 0
        if key:
            _state.keys[key] = pressed
        _post(_pg.event.Event(
            _pg.KEYDOWN if pressed else _pg.KEYUP,
            {"key": key, "mod": _mods(),
             "unicode": char if (pressed and char) else "",
             "scancode": int(ev["key"])}))


def _pump(timeout_ms=0):
    if _state.win_id is None:
        return
    for ev in _disp.poll_events(timeout_ms):
        _convert(ev)


# --- Surface.convert / convert_alpha ---
# 実 SDL ビデオは初期化していない（Worker 内で fatal）ため、本物の
# convert / convert_alpha は set_mode 後でも
# "can't access resource on platform" で失敗する。画像読み込み後に
# convert_alpha() する定番パターンがそのまま動くよう、表示形式への
# 変換の代わりに等価なコピーを返す Surface サブクラスへ差し替え、
# image.load の戻り値もこのクラスへ包む。
_RealSurface = _pg.Surface


class _Surface(_RealSurface):
    def _copy_as(self, alpha):
        flags = _pg.SRCALPHA if alpha else 0
        out = _Surface(self.get_size(), flags)
        if alpha:
            # 透明な宛先への通常 blit は半透明画素を暗くするため、
            # RGBA 加算で画素値をそのまま写す
            out.blit(self, (0, 0), special_flags=_pg.BLEND_RGBA_ADD)
        else:
            out.blit(self, (0, 0))
        return out

    def convert(self, surface=None):
        return self._copy_as(bool(self.get_flags() & _pg.SRCALPHA))

    def convert_alpha(self):
        return self._copy_as(True)


def _wrap_surface(surface):
    if isinstance(surface, _Surface):
        return surface
    alpha = bool(surface.get_flags() & _pg.SRCALPHA)
    out = _Surface(surface.get_size(), _pg.SRCALPHA if alpha else 0)
    if alpha:
        out.blit(surface, (0, 0), special_flags=_pg.BLEND_RGBA_ADD)
    else:
        out.blit(surface, (0, 0))
    return out


_pg.Surface = _Surface
_real_image_load = _pg.image.load


def _image_load(*args, **kwargs):
    return _wrap_surface(_real_image_load(*args, **kwargs))


_pg.image.load = _image_load


# --- display ---

def _set_mode(size=(0, 0), flags=0, depth=0, display=0, vsync=0):
    if not _disp.available():
        raise _pg.error(
            "display channel not provided: enable "
            "code-static.runtime.display.enabled and run in a "
            "SharedArrayBuffer-capable browser")
    width, height = int(size[0]), int(size[1])
    if width <= 0 or height <= 0:
        width, height = 800, 450
    if _state.win_id is None:
        _state.win_id = _disp.create_window(width, height, _state.title)
    else:
        _disp.resize_window(_state.win_id, width, height)
    _state.surface = _pg.Surface((width, height))
    _state.display_initialized = True
    _pump(0)
    return _state.surface


def _flip():
    if _state.win_id is None or _state.surface is None:
        raise _pg.error("display Surface not set")
    _disp.draw_window(
        _state.win_id, _pg.image.tobytes(_state.surface, "BGRA"))
    _pump(0)


def _update(rectangle=None):
    _flip()


def _set_caption(title, icontitle=None):
    _state.title = str(title)
    if _state.win_id is not None:
        _disp.set_title(_state.win_id, _state.title)


def _display_quit():
    if _state.win_id is not None:
        _disp.destroy_window(_state.win_id)
        _state.win_id = None
    _state.surface = None
    _state.display_initialized = False


class _Info:
    def __init__(self):
        size = _state.surface.get_size() if _state.surface else (800, 450)
        self.current_w, self.current_h = size
        self.wm_available = True
        self.video_mem = 0
        self.bitsize = 32
        self.bytesize = 4
        self.masks = (0xFF0000, 0xFF00, 0xFF, 0xFF000000)
        self.shifts = (16, 8, 0, 24)
        self.losses = (0, 0, 0, 0)
        self.blittable = True
        self.blit_hw = self.blit_hw_CC = self.blit_hw_A = False
        self.blit_sw = self.blit_sw_CC = self.blit_sw_A = True
        self.hw = False


_pg.display.set_mode = _set_mode
_pg.display.flip = _flip
_pg.display.update = _update
_pg.display.set_caption = _set_caption
_pg.display.get_caption = lambda: (_state.title, _state.title)
_pg.display.get_surface = lambda: _state.surface
_pg.display.get_init = lambda: _state.display_initialized


def _display_init():
    if not _disp.available():
        raise _pg.error(
            "display channel not provided: enable "
            "code-static.runtime.display.enabled and run in a "
            "SharedArrayBuffer-capable browser")
    _state.display_initialized = True


_pg.display.init = _display_init
_pg.display.quit = _display_quit
_pg.display.get_driver = lambda: "avfs-wayland"
_pg.display.Info = _Info
_pg.display.get_desktop_sizes = lambda: [
    _state.surface.get_size() if _state.surface else (800, 450)]
_pg.display.set_icon = lambda surface: None
_pg.display.iconify = lambda: True
_pg.display.toggle_fullscreen = lambda: 0
_pg.display.get_active = lambda: _state.win_id is not None
_pg.display.get_window_size = lambda: (
    _state.surface.get_size() if _state.surface else (0, 0))

# --- event ---

def _event_get(eventtype=None, pump=True):
    if pump:
        _pump(0)
    if eventtype is None:
        out, _state.queue = _state.queue, []
        return out
    types = {eventtype} if isinstance(eventtype, int) else set(eventtype)
    out = [e for e in _state.queue if e.type in types]
    _state.queue = [e for e in _state.queue if e.type not in types]
    return out


def _event_poll():
    _pump(0)
    if _state.queue:
        return _state.queue.pop(0)
    return _pg.event.Event(_pg.NOEVENT, {})


def _event_wait(timeout=0):
    # timeout はミリ秒。0 は無期限（pygame 仕様）
    import time
    deadline = None if not timeout else time.time() + timeout / 1000.0
    while True:
        _pump(50 if deadline is None else
              max(0, int((deadline - time.time()) * 1000)))
        if _state.queue:
            return _state.queue.pop(0)
        if deadline is not None and time.time() >= deadline:
            return _pg.event.Event(_pg.NOEVENT, {})


def _event_peek(eventtype=None):
    _pump(0)
    if eventtype is None:
        return bool(_state.queue)
    types = {eventtype} if isinstance(eventtype, int) else set(eventtype)
    return any(e.type in types for e in _state.queue)


def _event_clear(eventtype=None):
    _pump(0)
    if eventtype is None:
        _state.queue = []
    else:
        types = {eventtype} if isinstance(eventtype, int) else set(eventtype)
        _state.queue = [e for e in _state.queue if e.type not in types]


def _set_blocked(eventtype):
    if eventtype is None:
        _state.blocked = set(range(_pg.NUMEVENTS))
    elif isinstance(eventtype, int):
        _state.blocked.add(eventtype)
    else:
        _state.blocked.update(eventtype)


def _set_allowed(eventtype):
    if eventtype is None:
        _state.blocked = set()
    elif isinstance(eventtype, int):
        _state.blocked.discard(eventtype)
    else:
        _state.blocked.difference_update(eventtype)


_pg.event.get = _event_get
_pg.event.poll = _event_poll
_pg.event.wait = _event_wait
_pg.event.peek = _event_peek
_pg.event.clear = _event_clear
_pg.event.post = _post
_pg.event.pump = lambda: _pump(0)
_pg.event.set_blocked = _set_blocked
_pg.event.set_allowed = _set_allowed
_pg.event.get_blocked = lambda t: t in _state.blocked
_pg.event.set_grab = lambda on: None
_pg.event.get_grab = lambda: False

# --- key / mouse ---

class _Pressed:
    """key.get_pressed() の戻り値（K_* 定数で引ける）。"""
    def __getitem__(self, key):
        return bool(_state.keys.get(key, False))

    def __len__(self):
        return 512

    def __iter__(self):
        return iter([bool(_state.keys.get(i, False)) for i in range(512)])


_pg.key.get_pressed = lambda: (_pump(0), _Pressed())[1]
_pg.key.get_mods = lambda: (_pump(0), _mods())[1]
_pg.key.set_mods = lambda mods: None
_pg.key.set_repeat = lambda delay=0, interval=0: None
_pg.key.get_repeat = lambda: (0, 0)
_pg.key.get_focused = lambda: _state.win_id is not None

_pg.mouse.get_pos = lambda: (_pump(0), _state.mouse_pos)[1]


def _mouse_pressed(num_buttons=3):
    _pump(0)
    return tuple(1 if b else 0
                 for b in _state.mouse_buttons[:num_buttons])


def _mouse_rel():
    _pump(0)
    rel, _state.mouse_rel = _state.mouse_rel, (0, 0)
    return rel


def _set_visible(visible):
    prev = _state.mouse_visible
    _state.mouse_visible = bool(visible)
    return prev


_pg.mouse.get_pressed = _mouse_pressed
_pg.mouse.get_rel = _mouse_rel
_pg.mouse.set_pos = lambda pos: setattr(
    _state, "mouse_pos", (int(pos[0]), int(pos[1])))
_pg.mouse.set_visible = _set_visible
_pg.mouse.get_visible = lambda: _state.mouse_visible
_pg.mouse.get_focused = lambda: _state.win_id is not None
_pg.mouse.set_cursor = lambda *args: None

# --- init / quit ---

def _init():
    success = 0
    fail = 0
    # display はブリッジ経由で成立する。チャネルが無ければ
    # 本家仕様どおり失敗として数え、例外にはしない
    if _disp.available():
        _state.display_initialized = True
        success += 1
    else:
        _state.display_initialized = False
        fail += 1
    try:
        _pg.font.init()
        success += 1
    except Exception:
        fail += 1
    # mixer（AudioContext 無し）と joystick（Gamepads 未対応）は
    # Worker 内で初期化できないため失敗として数える
    fail += 2
    _state.initialized = True
    return (success, fail)


def _quit():
    _display_quit()
    try:
        _pg.font.quit()
    except Exception:
        pass
    _state.initialized = False


_pg.init = _init
_pg.quit = _quit
_pg.get_init = lambda: _state.initialized

# このモジュール（シム）経由の import でも実 pygame を返す
from pygame import *  # noqa: F401,F403,E402
