// 実装対象プロトコルの定義（リクエスト/イベントのシグネチャ）。
// opcode 順は公式 wayland.xml / xdg-shell.xml に準拠する。
// シグネチャ文字は wire.js 参照。new_id の生成先インターフェースは
// creates で示す（wl_registry.bind のように動的なものは null）。

export const INTERFACES = {
  wl_display: {
    version: 1,
    requests: [
      { name: 'sync', signature: 'n', creates: 'wl_callback' },
      { name: 'get_registry', signature: 'n', creates: 'wl_registry' }
    ],
    events: [
      { name: 'error', signature: 'ous' },
      { name: 'delete_id', signature: 'u' }
    ]
  },
  wl_registry: {
    version: 1,
    requests: [
      // 本物は (name, interface, version, new_id) の generic new_id
      { name: 'bind', signature: 'usun', creates: null }
    ],
    events: [
      { name: 'global', signature: 'usu' },
      { name: 'global_remove', signature: 'u' }
    ]
  },
  wl_callback: {
    version: 1,
    requests: [],
    events: [{ name: 'done', signature: 'u' }]
  },
  wl_compositor: {
    version: 4,
    requests: [
      { name: 'create_surface', signature: 'n', creates: 'wl_surface' },
      { name: 'create_region', signature: 'n', creates: 'wl_region' }
    ],
    events: []
  },
  wl_region: {
    version: 1,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'add', signature: 'iiii' },
      { name: 'subtract', signature: 'iiii' }
    ],
    events: []
  },
  wl_surface: {
    version: 4,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'attach', signature: 'oii' },
      { name: 'damage', signature: 'iiii' },
      { name: 'frame', signature: 'n', creates: 'wl_callback' },
      { name: 'set_opaque_region', signature: 'o' },
      { name: 'set_input_region', signature: 'o' },
      { name: 'commit', signature: '' },
      { name: 'set_buffer_transform', signature: 'i' },
      { name: 'set_buffer_scale', signature: 'i' },
      { name: 'damage_buffer', signature: 'iiii' }
    ],
    events: [
      { name: 'enter', signature: 'o' },
      { name: 'leave', signature: 'o' }
    ]
  },
  wl_shm: {
    version: 1,
    requests: [
      { name: 'create_pool', signature: 'nhi', creates: 'wl_shm_pool' }
    ],
    events: [{ name: 'format', signature: 'u' }]
  },
  wl_shm_pool: {
    version: 1,
    requests: [
      // (new_id, offset, width, height, stride, format)
      { name: 'create_buffer', signature: 'niiiiu', creates: 'wl_buffer' },
      { name: 'destroy', signature: '' },
      { name: 'resize', signature: 'i' }
    ],
    events: []
  },
  wl_buffer: {
    version: 1,
    requests: [{ name: 'destroy', signature: '' }],
    events: [{ name: 'release', signature: '' }]
  },
  xdg_wm_base: {
    version: 2,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'create_positioner', signature: 'n', creates: 'xdg_positioner' },
      { name: 'get_xdg_surface', signature: 'no', creates: 'xdg_surface' },
      { name: 'pong', signature: 'u' }
    ],
    events: [{ name: 'ping', signature: 'u' }]
  },
  xdg_positioner: {
    version: 2,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'set_size', signature: 'ii' },
      { name: 'set_anchor_rect', signature: 'iiii' },
      { name: 'set_anchor', signature: 'u' },
      { name: 'set_gravity', signature: 'u' },
      { name: 'set_constraint_adjustment', signature: 'u' },
      { name: 'set_offset', signature: 'ii' }
    ],
    events: []
  },
  xdg_surface: {
    version: 2,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'get_toplevel', signature: 'n', creates: 'xdg_toplevel' },
      { name: 'get_popup', signature: 'noo', creates: 'xdg_popup' },
      { name: 'set_window_geometry', signature: 'iiii' },
      { name: 'ack_configure', signature: 'u' }
    ],
    events: [{ name: 'configure', signature: 'u' }]
  },
  xdg_toplevel: {
    version: 2,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'set_parent', signature: 'o' },
      { name: 'set_title', signature: 's' },
      { name: 'set_app_id', signature: 's' },
      { name: 'show_window_menu', signature: 'ouii' },
      { name: 'move', signature: 'ou' },
      { name: 'resize', signature: 'ouu' },
      { name: 'set_max_size', signature: 'ii' },
      { name: 'set_min_size', signature: 'ii' },
      { name: 'set_maximized', signature: '' },
      { name: 'unset_maximized', signature: '' },
      { name: 'set_fullscreen', signature: 'o' },
      { name: 'unset_fullscreen', signature: '' },
      { name: 'set_minimized', signature: '' }
    ],
    events: [
      { name: 'configure', signature: 'iia' },
      { name: 'close', signature: '' }
    ]
  },
  xdg_popup: {
    version: 2,
    requests: [
      { name: 'destroy', signature: '' },
      { name: 'grab', signature: 'ou' },
      { name: 'reposition', signature: 'ou' }
    ],
    events: [
      { name: 'configure', signature: 'iiii' },
      { name: 'popup_done', signature: '' },
      { name: 'repositioned', signature: 'u' }
    ]
  },
  wl_seat: {
    version: 5,
    requests: [
      { name: 'get_pointer', signature: 'n', creates: 'wl_pointer' },
      { name: 'get_keyboard', signature: 'n', creates: 'wl_keyboard' },
      { name: 'get_touch', signature: 'n', creates: 'wl_touch' },
      { name: 'release', signature: '' }
    ],
    events: [
      { name: 'capabilities', signature: 'u' },
      { name: 'name', signature: 's' }
    ]
  },
  wl_pointer: {
    version: 5,
    requests: [
      { name: 'set_cursor', signature: 'uoii' },
      { name: 'release', signature: '' }
    ],
    events: [
      { name: 'enter', signature: 'uoff' },
      { name: 'leave', signature: 'uo' },
      { name: 'motion', signature: 'uff' },
      { name: 'button', signature: 'uuuu' },
      { name: 'axis', signature: 'uuf' },
      { name: 'frame', signature: '' },
      { name: 'axis_source', signature: 'u' },
      { name: 'axis_stop', signature: 'uu' },
      { name: 'axis_discrete', signature: 'ui' },
      { name: 'axis_value120', signature: 'ui' },
      { name: 'axis_relative_direction', signature: 'uu' }
    ]
  },
  wl_keyboard: {
    version: 5,
    requests: [{ name: 'release', signature: '' }],
    events: [
      // fd は共有バッファ登録ハンドルに置換（0 = 無し、format 0 = no_keymap）
      { name: 'keymap', signature: 'uhu' },
      { name: 'enter', signature: 'uoa' },
      { name: 'leave', signature: 'uo' },
      { name: 'key', signature: 'uuuu' },
      { name: 'modifiers', signature: 'uuuuu' },
      { name: 'repeat_info', signature: 'ii' }
    ]
  },
  wl_touch: {
    version: 5,
    requests: [{ name: 'release', signature: '' }],
    events: [
      { name: 'down', signature: 'uuoiff' },
      { name: 'up', signature: 'uui' },
      { name: 'motion', signature: 'uiff' },
      { name: 'frame', signature: '' },
      { name: 'cancel', signature: '' }
    ]
  },
  wl_output: {
    version: 4,
    requests: [{ name: 'release', signature: '' }],
    events: [
      { name: 'geometry', signature: 'iiiiissi' },
      { name: 'mode', signature: 'uiii' },
      { name: 'done', signature: '' },
      { name: 'scale', signature: 'i' },
      { name: 'name', signature: 's' },
      { name: 'description', signature: 's' }
    ]
  }
}

// wl_shm format
export const SHM_FORMAT = { ARGB8888: 0, XRGB8888: 1 }
// wl_seat capability
export const SEAT_CAPABILITY = { POINTER: 1, KEYBOARD: 2, TOUCH: 4 }
// wl_pointer button state / wl_keyboard key state
export const BUTTON_STATE = { RELEASED: 0, PRESSED: 1 }
export const KEY_STATE = { RELEASED: 0, PRESSED: 1 }
// evdev ボタンコード
export const BTN = { LEFT: 0x110, RIGHT: 0x111, MIDDLE: 0x112 }
// wl_keyboard keymap format
export const KEYMAP_FORMAT = { NO_KEYMAP: 0, XKB_V1: 1 }
// サーバ→クライアント共有バッファ（keymap）の登録ハンドル。
// クライアント採番ハンドルと衝突しない高位域を使う。
export const KEYMAP_HANDLE = 0x80000001
// xdg_toplevel configure の states 配列要素
export const XDG_TOPLEVEL_STATE = {
  MAXIMIZED: 1, FULLSCREEN: 2, RESIZING: 3, ACTIVATED: 4
}
// xdg_toplevel.resize の edges ビット
export const XDG_RESIZE_EDGE = { TOP: 1, BOTTOM: 2, LEFT: 4, RIGHT: 8 }

// evdev キーコード → keysym 名（[通常, Shift]）。keymap 生成用。
const KEYSYMS = (() => {
  const table = {
    1: ['Escape'], 14: ['BackSpace'], 15: ['Tab'], 28: ['Return'],
    57: ['space'], 42: ['Shift_L'], 54: ['Shift_R'],
    29: ['Control_L'], 97: ['Control_R'], 56: ['Alt_L'], 100: ['Alt_R'],
    125: ['Super_L'], 126: ['Super_R'], 58: ['Caps_Lock'],
    103: ['Up'], 108: ['Down'], 105: ['Left'], 106: ['Right'],
    102: ['Home'], 107: ['End'], 104: ['Prior'], 109: ['Next'],
    110: ['Insert'], 111: ['Delete'],
    12: ['minus', 'underscore'], 13: ['equal', 'plus'],
    26: ['bracketleft', 'braceleft'], 27: ['bracketright', 'braceright'],
    39: ['semicolon', 'colon'], 40: ['apostrophe', 'quotedbl'],
    41: ['grave', 'asciitilde'], 43: ['backslash', 'bar'],
    51: ['comma', 'less'], 52: ['period', 'greater'],
    53: ['slash', 'question']
  }
  const digits = '1234567890'
  const shifted = '!@#$%^&*()'
  const digitNames = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']
  const shiftedNames = ['exclam', 'at', 'numbersign', 'dollar', 'percent',
    'asciicircum', 'ampersand', 'asterisk', 'parenleft', 'parenright']
  for (let i = 0; i < 10; i++) {
    table[2 + i] = [digitNames[i], shiftedNames[i]]
    void digits; void shifted
  }
  const rows = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm']
  const rowStarts = [16, 30, 44]
  rows.forEach((row, r) => {
    ;[...row].forEach((ch, i) => {
      table[rowStarts[r] + i] = [ch, ch.toUpperCase()]
    })
  })
  for (let i = 1; i <= 10; i++) table[58 + i] = [`F${i}`]
  table[87] = ['F11']
  table[88] = ['F12']
  return table
})()

/**
 * 最小限の xkb keymap 文字列を生成する。
 * キーコードは xkb 規約どおり evdev + 8。wl_keyboard.key イベントの
 * evdev コードと対応付けてクライアントが keysym を引ける。
 */
export function buildKeymap() {
  const codes = Object.keys(KEYSYMS).map(Number).sort((a, b) => a - b)
  const lines = [
    'xkb_keymap {',
    'xkb_keycodes "evdev" {',
    '    minimum = 8;',
    '    maximum = 255;'
  ]
  for (const code of codes) lines.push(`    <K${code + 8}> = ${code + 8};`)
  lines.push(
    '    indicator 1 = "Caps Lock";',
    '    indicator 2 = "Num Lock";',
    '    indicator 3 = "Scroll Lock";',
    '};',
    'xkb_types "complete" {',
    '    type "ONE_LEVEL" { modifiers = none; level_name[Level1] = "Base"; };',
    '    type "TWO_LEVEL" {',
    '        modifiers = Shift;',
    '        map[Shift] = Level2;',
    '        level_name[Level1] = "Base";',
    '        level_name[Level2] = "Shift";',
    '    };',
    '    type "ALPHABETIC" {',
    '        modifiers = Shift+Lock;',
    '        map[Shift] = Level2;',
    '        map[Lock] = Level2;',
    '        level_name[Level1] = "Base";',
    '        level_name[Level2] = "Caps";',
    '    };',
    '};',
    'xkb_compatibility "complete" {',
    '    interpret.useModMapMods = AnyLevel;',
    '    interpret.repeat = True;',
    '    interpret Shift_L { action = SetMods(modifiers = Shift); };',
    '    interpret Shift_R { action = SetMods(modifiers = Shift); };',
    '    interpret Control_L { action = SetMods(modifiers = Control); };',
    '    interpret Control_R { action = SetMods(modifiers = Control); };',
    '    interpret Alt_L { action = SetMods(modifiers = Mod1); };',
    '    interpret Super_L { action = SetMods(modifiers = Mod4); };',
    '    interpret Caps_Lock { action = LockMods(modifiers = Lock); };',
    '};',
    'xkb_symbols "pc+us" {',
    '    name[Group1] = "English (US)";'
  )
  for (const code of codes) {
    const syms = KEYSYMS[code]
    const type = syms.length > 1
      ? (/^[a-z]$/.test(syms[0]) ? 'ALPHABETIC' : 'TWO_LEVEL')
      : 'ONE_LEVEL'
    lines.push(
      `    key <K${code + 8}> { type = "${type}", ` +
      `symbols = [ ${syms.join(', ')} ] };`)
  }
  lines.push(
    '    modifier_map Shift { Shift_L, Shift_R };',
    '    modifier_map Control { Control_L, Control_R };',
    '    modifier_map Mod1 { Alt_L, Alt_R };',
    '    modifier_map Mod4 { Super_L, Super_R };',
    '    modifier_map Lock { Caps_Lock };',
    '};',
    '};',
    ''
  )
  return lines.join('\n')
}
