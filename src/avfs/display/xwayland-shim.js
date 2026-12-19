// XWayland 的シム: X11 プロトコルを解釈し、トップレベルウィンドウを
// 内部 Wayland surface として合成する。子ウィンドウは親の backing へ
// 再合成（クリッピング・スタック順）する。
//
// 到達範囲（実測は test/xwayland.test.js、docs/wayland.md）:
//   - 接続セットアップ（リトル/ビッグエンディアン、認証なし）
//   - ウィンドウツリー: Create/Destroy/Map/Unmap/Reparent/Configure/
//     Circulate、子ウィンドウ合成、ChangeWindowAttributes
//     （event-mask / override-redirect / background-pixel）
//   - 入力イベント変換: canvas 入力 → ButtonPress/Release、
//     MotionNotify、KeyPress/Release、Enter/LeaveNotify、FocusIn/Out、
//     Expose、ConfigureNotify、PropertyNotify、ClientMessage
//     （WM_DELETE_WINDOW）。イベントマスクと伝播（do-not-propagate）を
//     尊重し、GrabPointer/GrabKeyboard 中はグラブ先へ配送する
//   - 描画: PutImage (ZPixmap depth24/32)、PolyFillRectangle、
//     PolyRectangle/Line/Segment/Point/Arc、FillPoly、CopyArea、
//     GC（fg/bg/function/clip rectangles）
//   - XRender 最小: QueryVersion / QueryPictFormats / CreatePicture /
//     ChangePicture / SetPictureClipRectangles / FreePicture /
//     Composite（Porter-Duff 全演算、mask・repeat 対応）/
//     FillRectangles / CreateSolidFill / QueryFilters
//   - 照会系: InternAtom/GetAtomName、Change/Get/Delete/ListProperties、
//     QueryTree、GetGeometry、GetWindowAttributes、QueryPointer、
//     TranslateCoordinates、Get/SetInputFocus、Grab 系、
//     GetKeyboardMapping（主要キー keysym）、フォント照会最小、
//     カラー照会最小、セレクション所有権最小
//   - MIT-SHM: QueryVersion / Attach（shmid は共有バッファ登録
//     ハンドルに置換）/ Detach / PutImage / GetImage / CreatePixmap、
//     ShmCompletion イベント
//   - XInput2 最小: XIQueryVersion / XISelectEvents / XIQueryDevice /
//     XIGetSelectedEvents、XI 形式（GenericEvent）の入力配送
//   - フォント: 内蔵 8x13 ビットマップ（ASCII 32-126）で
//     PolyText8/16・ImageText8/16 を実描画。QueryFont/ListFonts の
//     メトリクス（幅8・ascent10・descent3）と整合
//   - セレクション転送: SetSelectionOwner / ConvertSelection →
//     SelectionRequest を所有者へ配送し、所有者の ChangeProperty +
//     SendEvent(SelectionNotify) で転送（接続をまたぐ場合も可）。
//     TARGETS / UTF8_STRING / STRING は所有者側の応答次第
//   - XRender 追加: Trapezoids / Triangles / TriStrip / TriFan、
//     Glyphs（CreateGlyphSet / AddGlyphs / CompositeGlyphs8/16/32）、
//     Gradient（Linear / Radial / Conical）
// 追加拡張: RANDR / XFIXES / Composite / DAMAGE / SHAPE / SYNC は
// present=1 で基本照会に応答。GLX は present=1 で名乗ると実 GTK/Mesa
// が落ちるため名乗らない（ハンドラは直接 opcode で照会応答のみ）。
// XInput2 グラブ/プロパティ/階層変更/Raw、SetPictureTransform 実変換、
// PutImage XYBitmap/XYPixmap、MIT-SHM AttachFd/CreateSegment 対応済み。
// 未知リクエストには X11 エラーを返し unsupported に記録する。
//
// 輸送はバイト列の receive/send の口だけ。将来 blink の AF_UNIX や
// SAB リングへ接続する想定。

const PREDEFINED_ATOMS = {
  PRIMARY: 1, SECONDARY: 2, ARC: 3, ATOM: 4, BITMAP: 5, CARDINAL: 6,
  COLORMAP: 7, CURSOR: 8, CUT_BUFFER0: 9, CUT_BUFFER1: 10,
  CUT_BUFFER2: 11, CUT_BUFFER3: 12, CUT_BUFFER4: 13, CUT_BUFFER5: 14,
  CUT_BUFFER6: 15, CUT_BUFFER7: 16, DRAWABLE: 17, FONT: 18, INTEGER: 19,
  PIXMAP: 20, POINT: 21, RECTANGLE: 22, RESOURCE_MANAGER: 23,
  RGB_COLOR_MAP: 24, RGB_BEST_MAP: 25, RGB_BLUE_MAP: 26,
  RGB_DEFAULT_MAP: 27, RGB_GRAY_MAP: 28, RGB_GREEN_MAP: 29,
  RGB_RED_MAP: 30, STRING: 31, VISUALID: 32, WINDOW: 33,
  WM_COMMAND: 34, WM_HINTS: 35, WM_CLIENT_MACHINE: 36, WM_ICON_NAME: 37,
  WM_ICON_SIZE: 38, WM_NAME: 39, WM_NORMAL_HINTS: 40,
  WM_SIZE_HINTS: 41, WM_ZOOM_HINTS: 42, MIN_SPACE: 43, NORM_SPACE: 44,
  MAX_SPACE: 45, END_SPACE: 46, SUPERSCRIPT_X: 47, SUPERSCRIPT_Y: 48,
  SUBSCRIPT_X: 49, SUBSCRIPT_Y: 50, UNDERLINE_POSITION: 51,
  UNDERLINE_THICKNESS: 52, STRIKEOUT_ASCENT: 53, STRIKEOUT_DESCENT: 54,
  ITALIC_ANGLE: 55, X_HEIGHT: 56, QUAD_WIDTH: 57, WEIGHT: 58,
  POINT_SIZE: 59, RESOLUTION: 60, COPYRIGHT: 61, NOTICE: 62,
  FONT_NAME: 63, FAMILY_NAME: 64, FULL_NAME: 65, CAP_HEIGHT: 66,
  WM_CLASS: 67, WM_TRANSIENT_FOR: 68
}

const ROOT_ID = 0x20
const ROOT_VISUAL = 0x21
const DEFAULT_COLORMAP = 0x20

// イベントマスク
const MASK = {
  KeyPress: 1, KeyRelease: 2, ButtonPress: 4, ButtonRelease: 8,
  EnterWindow: 16, LeaveWindow: 32, PointerMotion: 64,
  PointerMotionHint: 128, Button1Motion: 256, Button2Motion: 512,
  Button3Motion: 1024, Button4Motion: 2048, Button5Motion: 4096,
  ButtonMotion: 8192, KeymapState: 16384, Exposure: 32768,
  VisibilityChange: 65536, StructureNotify: 131072,
  ResizeRedirect: 262144, SubstructureNotify: 524288,
  SubstructureRedirect: 1048576, FocusChange: 2097152,
  PropertyChange: 4194304, ColormapChange: 8388608,
  OwnerGrabButton: 16777216
}

// evdev キーコード → keysym（主要キーのみ。X keycode = evdev + 8）
const KEYSYMS = (() => {
  const map = {}
  const rows = [
    [16, 'qwertyuiop'], [30, 'asdfghjkl'], [44, 'zxcvbnm']
  ]
  for (const [start, chars] of rows) {
    [...chars].forEach((c, i) => { map[start + i] = c.charCodeAt(0) })
  }
  '1234567890'.split('').forEach((c, i) => { map[2 + i] = c.charCodeAt(0) })
  Object.assign(map, {
    1: 0xff1b, // Escape
    12: 0x2d, 13: 0x3d, 14: 0xff08, // minus equal BackSpace
    15: 0xff09, 26: 0x5b, 27: 0x5d, 28: 0xff0d, // Tab [ ] Return
    29: 0xffe3, 39: 0x3b, 40: 0x27, 41: 0x60, 42: 0xffe1, 43: 0x5c,
    51: 0x2c, 52: 0x2e, 53: 0x2f, 54: 0xffe2, 56: 0xffe9, 57: 0x20,
    58: 0xffe5, // Caps_Lock
    97: 0xffe4, 100: 0xffea, 103: 0xff52, 105: 0xff51,
    106: 0xff53, 108: 0xff54,
    // evdev: Home 102 / Prior 104 / End 107 / Next 109 /
    // Insert 110 / Delete 111（X keycode ではない）
    102: 0xff50, 104: 0xff55, 107: 0xff57, 109: 0xff56,
    110: 0xff63, 111: 0xffff,
    125: 0xffeb, 126: 0xffec
  })
  for (let i = 0; i < 10; i++) map[59 + i] = 0xffbe + i // F1-F10
  map[87] = 0xffc8 // F11
  map[88] = 0xffc9 // F12
  return map
})()

// XRender pict format
const PICT_FORMATS = [
  { id: 0x1000, type: 1, depth: 32, aShift: 24, aMask: 0xff, rShift: 16, rMask: 0xff, gShift: 8, gMask: 0xff, bShift: 0, bMask: 0xff },
  { id: 0x1001, type: 1, depth: 24, aShift: 0, aMask: 0, rShift: 16, rMask: 0xff, gShift: 8, gMask: 0xff, bShift: 0, bMask: 0xff },
  { id: 0x1002, type: 1, depth: 8, aShift: 0, aMask: 0xff, rShift: 0, rMask: 0, gShift: 0, gMask: 0, bShift: 0, bMask: 0 },
  { id: 0x1003, type: 1, depth: 1, aShift: 0, aMask: 1, rShift: 0, rMask: 0, gShift: 0, gMask: 0, bShift: 0, bMask: 0 }
]
const RENDER_MAJOR_OPCODE = 128
const RENDER_FIRST_ERROR = 128
const SHM_MAJOR_OPCODE = 130
// 拡張イベントコードは 64..127 の範囲で割り当てる。128 以上だと
// Xlib が "ignoring invalid extension event 128" と警告して捨てる
// （実 GTK 実測で特定。ShmCompletion が 128 だった）。
const SHM_FIRST_EVENT = 96 // ShmCompletion
const SHM_FIRST_ERROR = 144
const XI_MAJOR_OPCODE = 131
const XI_FIRST_EVENT = 97 // 実配送は GenericEvent(35)
const XI_FIRST_ERROR = 145
const RANDR_MAJOR_OPCODE = 132
const RANDR_FIRST_EVENT = 98
const RANDR_FIRST_ERROR = 146
const XFIXES_MAJOR_OPCODE = 133
const XFIXES_FIRST_EVENT = 99
const XFIXES_FIRST_ERROR = 147
const COMPOSITE_MAJOR_OPCODE = 134
const COMPOSITE_FIRST_ERROR = 148
const DAMAGE_MAJOR_OPCODE = 135
const DAMAGE_FIRST_EVENT = 100
const DAMAGE_FIRST_ERROR = 149
const SHAPE_MAJOR_OPCODE = 136
const SHAPE_FIRST_EVENT = 101
const SHAPE_FIRST_ERROR = 150
const SYNC_MAJOR_OPCODE = 137
const SYNC_FIRST_EVENT = 102
const SYNC_FIRST_ERROR = 151
const GLX_MAJOR_OPCODE = 138
const GLX_FIRST_EVENT = 103
const GLX_FIRST_ERROR = 152
const XKB_MAJOR_OPCODE = 129
const XKB_FIRST_EVENT = 104
const XKB_FIRST_ERROR = 153
const DRI3_MAJOR_OPCODE = 139
const DRI3_FIRST_EVENT = 105
const DRI3_FIRST_ERROR = 154
const PRESENT_MAJOR_OPCODE = 140
const PRESENT_FIRST_EVENT = 106
const PRESENT_FIRST_ERROR = 155
const EXTENSIONS = {
  RENDER: { opcode: RENDER_MAJOR_OPCODE, firstEvent: 0, firstError: RENDER_FIRST_ERROR },
  'MIT-SHM': { opcode: SHM_MAJOR_OPCODE, firstEvent: SHM_FIRST_EVENT, firstError: SHM_FIRST_ERROR },
  XInputExtension: { opcode: XI_MAJOR_OPCODE, firstEvent: XI_FIRST_EVENT, firstError: XI_FIRST_ERROR },
  RANDR: { opcode: RANDR_MAJOR_OPCODE, firstEvent: RANDR_FIRST_EVENT, firstError: RANDR_FIRST_ERROR },
  XFIXES: { opcode: XFIXES_MAJOR_OPCODE, firstEvent: XFIXES_FIRST_EVENT, firstError: XFIXES_FIRST_ERROR },
  Composite: { opcode: COMPOSITE_MAJOR_OPCODE, firstEvent: 0, firstError: COMPOSITE_FIRST_ERROR },
  DAMAGE: { opcode: DAMAGE_MAJOR_OPCODE, firstEvent: DAMAGE_FIRST_EVENT, firstError: DAMAGE_FIRST_ERROR },
  SHAPE: { opcode: SHAPE_MAJOR_OPCODE, firstEvent: SHAPE_FIRST_EVENT, firstError: SHAPE_FIRST_ERROR },
  SYNC: { opcode: SYNC_MAJOR_OPCODE, firstEvent: SYNC_FIRST_EVENT, firstError: SYNC_FIRST_ERROR },
  // XKEYBOARD を名乗らないと実 GTK のキーマップが初期化されず
  // キー入力で gdk_x11_keymap_key_is_modifier が SIGSEGV する（実測）
  XKEYBOARD: { opcode: XKB_MAJOR_OPCODE, firstEvent: XKB_FIRST_EVENT, firstError: XKB_FIRST_ERROR },
  // GLX/DRI3/Present は名乗らない: 実 Mesa は DRI3 Open の fd
  // （ancillary）が無いと drisw screen を作れず、glXQueryServerString が
  // NULL になって epoxy が assert する（実 GTK で切り分け済み）。
  // ハンドラ自体は残し、直接 opcode を叩くワイヤクライアントには応答する
}

// 内蔵フォント: 8x13 セル、ASCII 32-126、各グリフ 13 バイト
// （行ごとに左端が MSB）。DejaVu Sans Mono から生成したビットマップ。
const FONT_8X13_B64 =
  'AAAAAAAAAAAAAAAAAAAACAgICAgIAAgAAAAAABQUFAAAAAAAAAAAAAAKED8UFH4oKAAAAAAACBwo' +
  'KBwKCjwICAAAADBIMgAQJgoGAAAAAAAcICAwKEYmOgAAAAAACAgIAAAAAAAAAAAAAAgIEBAQEAgI' +
  'AAAAABAICAgICAgICBAAAAAACCgcHCgIAAAAAAAAAAAACAh+CAgAAAAAAAAAAAAAAAAICBAAAAAA' +
  'AAAAABwAAAAAAAAAAAAAAAAAAAgIAAAAAAACBAQICBAQICAAAAAAHCQiIioiJBwAAAAAADgICAgI' +
  'CAg+AAAAAAAcJAYECBAgPgAAAAAAHCYEHAQCBjwAAAAAAAwMFAQkPgQEAAAAAAA8ICA8BgIEPAAA' +
  'AAAAHDAgPCYiJhwAAAAAAD4EBAQICBAQAAAAAAAcJiYcJiImHAAAAAAAHCQiJh4CBDgAAAAAAAAA' +
  'CAgAAAgIAAAAAAAAAAgIAAAICBAAAAAAAAACGGAYAgAAAAAAAAAAAH4AfgAAAAAAAAAAACAcBhwg' +
  'AAAAAAAAPAYECAgIAAgAAAAAABwiIk5SUk4gMBwAAAAYGBQUJD4iQgAAAAAAPCImPCIiIjwAAAAA' +
  'ABwyICAgIDIcAAAAAAA4JCIiIiIkOAAAAAAAPiAgPiAgID4AAAAAAD4gID4gICAgAAAAAAAcMCAg' +
  'JiIiHAAAAAAAIiIiPiIiIiIAAAAAAD4ICAgICAg+AAAAAAAcBAQEBAQEOAAAAAAAIiQoOCgkJiIA' +
  'AAAAACAgICAgICA+AAAAAABiZnZaSkJCQgAAAAAAIjIyKiouJiYAAAAAABwmIiIiIiYcAAAAAAA8' +
  'IiIiPCAgIAAAAAAAHCYiIiIiJhwEAAAAADwmIiQ8JCIiAAAAAAAcICAwBAImHAAAAAAAfggICAgI' +
  'CAgAAAAAACIiIiIiIiYcAAAAAABiIiIkFBQYCAAAAAAAQ0JKGjI2NiQAAAAAACI0FAgYFCJiAAAA' +
  'AABiJhQYCAgICAAAAAAAPgIECAgQID4AAAAAHBAQEBAQEBAQHAAAAAAgIBAQCAgEBAIAAAAYCAgI' +
  'CAgICAgYAAAAABgUIgAAAAAAAAAAAAAAAAAAAAAAAAAAfwAQCAAAAAAAAAAAAAAAAAAAPAYeIiY+' +
  'AAAAACAgIDw2IiImPAAAAAAAAAAeMCAgMB4AAAAAAgICHiYiIiYeAAAAAAAAABwiPiAgHgAAAAAO' +
  'CAg+CAgICAgAAAAAAAAAHiYiIiYeBDwAACAgICwmIiIiIgAAAAAIAAA4CAgICD4AAAAACAAAGAgI' +
  'CAgICDgAACAgICYsOCwkIgAAAAAwEBAQEBAQCA4AAAAAAAAANioKCgoKAAAAAAAAACwmIiIiIgAA' +
  'AAAAAAAcJiIiJhwAAAAAAAAALDYiIiY8ICAAAAAAAB4mIiImHgICAAAAAAAeGBAQEBAAAAAAAAAA' +
  'HCAwDAQ8AAAAAAAQED4QEBAQDgAAAAAAAAAiIiIiJh4AAAAAAAAAIiIkFBgYAAAAAAAAAEFCKjo2' +
  'NAAAAAAAAAAiFBgYFCIAAAAAAAAAIiIUFBgIGDAAAAAAAD4ECBAQPgAAAAAMCAgIMBgICAgMAAAA' +
  'CAgICAgICAgICAgAADAICAgMCAgICDAAAAAAAAAAADAOAAAAAAA=' 
const FONT_8X13 = (() => {
  const bin = atob(FONT_8X13_B64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes
})()
const FONT_WIDTH = 8
const FONT_ASCENT = 10
const FONT_DESCENT = 3

export class XWaylandShim {
  constructor(compositor) {
    this.compositor = compositor
    this.unsupported = []
    // 接続をまたいで共有する状態（atom・プロパティ・セレクション所有権）
    this.atoms = new Map(Object.entries(PREDEFINED_ATOMS))
    this.nextAtom = 69
    this.properties = new Map()
    this.selectionOwners = new Map() // selection -> {owner, time, conn}
    this.connections = new Set()
    this.xiDevices = XI_DEVICES.map((d) => ({ ...d, enabled: true }))
    this.nextXiDeviceId = 6
    // 解像度変更へ既存接続のルート寸法を追従させる。新規接続の
    // setup 応答は compositor 寸法を直接読むため自動で一致する
    compositor.onResize?.((width, height) => {
      for (const conn of this.connections) {
        const root = conn.windows.get(ROOT_ID)
        if (root == null) continue
        root.width = width
        root.height = height
        resizeBacking(root, width, height)
      }
    })
  }

  /**
   * X11 クライアント接続を受ける。send はサーバ→クライアント配送。
   * 戻り値の receive(bytes) にクライアントのバイト列を流す。
   * options.buffers は [{handle, buffer}] の事前登録共有バッファ
   * （MIT-SHM の shmid ハンドル置換用。Wayland 核の registerBuffer と同型）。
   * 接続後も conn.registerBuffer(handle, buffer) で追加登録できる。
   */
  connect(send, options = {}) {
    const conn = new XConnection(this, send, options)
    this.connections.add(conn)
    return conn
  }

  /** window id を所有する接続を探す（セレクション/SendEvent の宛先解決）。 */
  connectionOf(windowId) {
    for (const conn of this.connections) {
      if (conn.windows.has(windowId)) return conn
    }
    return null
  }
}

class XConnection {
  constructor(shim, send, options = {}) {
    this.shim = shim
    this.compositor = shim.compositor
    this.send = send
    this.pending = new Uint8Array(0)
    this.setupDone = false
    this.littleEndian = true
    this.sequence = 0
    this.windows = new Map() // id -> window（root 含む）
    this.pixmaps = new Map()
    this.gcs = new Map()
    this.pictures = new Map()
    this.fonts = new Map()
    this.atoms = shim.atoms
    this.properties = shim.properties // `${win}:${atom}` -> {type, format, data}
    this.selectionOwners = shim.selectionOwners
    this.buffers = new Map() // 登録ハンドル -> Uint8Array（MIT-SHM 用）
    for (const { handle, buffer } of options.buffers ?? []) {
      this.registerBuffer(handle, buffer)
    }
    this.shmSegments = new Map() // shmseg -> {handle, data, readOnly}
    this.glyphSets = new Map() // gsid -> {format, glyphs: Map}
    this.xiSelections = new Map() // window id -> Map(deviceid -> mask)
    this.xiProperties = new Map() // `${deviceid}:${atom}` -> {type, format, data}
    this.xiGrab = null // {deviceid, window, ownerEvents, eventMask}
    this.xiPassiveGrabs = []
    this.damages = new Map() // damage id -> {drawable, level}
    this.shapeSelections = new Map() // window id -> bool
    this.syncCounters = new Map() // id -> BigInt 値
    this.syncAlarms = new Map()
    this.syncFences = new Map() // id -> triggered bool
    this.syncPriorities = new Map()
    this.regions = new Map() // XFIXES region id -> rects
    this.overlayWindow = null
    this.randrSelections = new Map()
    this.xfixesSelections = []
    this.inputFocus = 0 // 0=None, 1=PointerRoot, それ以外 window id
    this.focusRevert = 0
    this.pointerGrab = null // {window, eventMask, ownerEvents}
    this.keyboardGrab = null
    this.pointerWindow = null // ポインタ直下の最深ウィンドウ
    this.pointerTop = null // ポインタ直下のトップレベル
    this.buttons = new Set() // 押下中の X ボタン番号
    this.modifiers = 0 // xkb ビット（compositor から）
    this.xkbSelection = 0 // XKB イベント選択マスク
    this.xkbDetailMask = 0
    this.glxContexts = new Map() // context id -> {drawable, fbconfig}
    this.glxDrawables = new Map() // glx drawable id -> window/pixmap id
    this.glxCurrent = null
    this.closed = false
    const root = {
      id: ROOT_ID, parent: 0, children: [], x: 0, y: 0,
      width: this.compositor.width, height: this.compositor.height,
      borderWidth: 0, depth: 24, winClass: 1, mapped: true,
      eventMask: 0, doNotPropagate: 0, overrideRedirect: false,
      backgroundPixel: null, backing: makeBacking(this.compositor.width, this.compositor.height),
      surface: null, title: '', isRoot: true
    }
    this.windows.set(ROOT_ID, root)
  }

  /** 接続を閉じ、所有ウィンドウを全て破棄する（移行第5段階）。 */
  close() {
    if (this.closed) return
    this.closed = true
    for (const window of [...this.windows.values()]) {
      if (!window.isRoot && window.parent === ROOT_ID) {
        destroyWindow(this, window)
      }
    }
    this.shim.connections.delete(this)
    this.compositor.requestPresent()
  }

  /** 共有バッファを登録する（MIT-SHM Attach の shmid ハンドル解決用）。 */
  registerBuffer(handle, buffer) {
    this.buffers.set(handle, buffer instanceof Uint8Array
      ? buffer : new Uint8Array(buffer))
  }

  receive(chunk) {
    if (this.closed) return
    const merged = new Uint8Array(this.pending.length + chunk.length)
    merged.set(this.pending)
    merged.set(chunk, this.pending.length)
    this.pending = merged
    if (!this.setupDone) {
      if (!this._trySetup()) return
    }
    for (;;) {
      if (this.pending.length < 4) return
      const length = this._u16(2) * 4
      if (length < 4) { this.closed = true; return }
      if (this.pending.length < length) return
      const request = this.pending.slice(0, length)
      this.pending = this.pending.slice(length)
      this.sequence = (this.sequence + 1) & 0xffff
      this._dispatch(request)
    }
  }

  // --- バイト読み書き（クライアントのバイトオーダーに従う） ---

  _u16(offset, buf = this.pending) {
    return new DataView(buf.buffer, buf.byteOffset, buf.length)
      .getUint16(offset, this.littleEndian)
  }

  _i16(offset, buf) {
    return new DataView(buf.buffer, buf.byteOffset, buf.length)
      .getInt16(offset, this.littleEndian)
  }

  _u32(offset, buf) {
    return new DataView(buf.buffer, buf.byteOffset, buf.length)
      .getUint32(offset, this.littleEndian)
  }

  _i32(offset, buf) {
    return new DataView(buf.buffer, buf.byteOffset, buf.length)
      .getInt32(offset, this.littleEndian)
  }

  _writer(size) {
    const buf = new Uint8Array(size)
    const view = new DataView(buf.buffer)
    const le = this.littleEndian
    return {
      buf,
      u8: (o, v) => { buf[o] = v & 0xff },
      u16: (o, v) => view.setUint16(o, v & 0xffff, le),
      i16: (o, v) => view.setInt16(o, v, le),
      u32: (o, v) => view.setUint32(o, v >>> 0, le),
      i32: (o, v) => view.setInt32(o, v, le)
    }
  }

  _trySetup() {
    if (this.pending.length < 12) return false
    const order = this.pending[0]
    if (order !== 0x6c && order !== 0x42) { // 'l' / 'B'
      this.closed = true
      return false
    }
    this.littleEndian = order === 0x6c
    const authNameLen = this._u16(6)
    const authDataLen = this._u16(8)
    const total = 12 + pad4(authNameLen) + pad4(authDataLen)
    if (this.pending.length < total) return false
    this.pending = this.pending.slice(total)
    this.setupDone = true
    this.send(this._setupReply())
    return true
  }

  _setupReply() {
    const vendor = new TextEncoder().encode('async-vfs-runtime xwayland-shim')
    const formats = [
      { depth: 24, bpp: 32, pad: 32 },
      { depth: 32, bpp: 32, pad: 32 },
      { depth: 1, bpp: 1, pad: 32 }
    ]
    const setupSize = 32 + pad4(vendor.length) + formats.length * 8 +
      40 + 8 + 24 // screen + depth + visual
    const w = this._writer(8 + setupSize)
    const { width, height } = this.compositor
    w.u8(0, 1) // success
    w.u16(2, 11)
    w.u16(4, 0)
    w.u16(6, setupSize / 4)
    let o = 8
    w.u32(o, 1); o += 4 // release number
    w.u32(o, 0x400000); o += 4 // resource id base
    w.u32(o, 0x1fffff); o += 4 // resource id mask
    w.u32(o, 256); o += 4 // motion buffer size
    w.u16(o, vendor.length); o += 2
    w.u16(o, 65535); o += 2 // maximum request length
    w.u8(o++, 1) // screens
    w.u8(o++, formats.length)
    w.u8(o++, 0) // image byte order: LSB first
    w.u8(o++, 0) // bitmap bit order: least significant
    w.u8(o++, 32) // bitmap scanline unit
    w.u8(o++, 32) // bitmap scanline pad
    w.u8(o++, 8) // min keycode
    w.u8(o++, 255) // max keycode
    o += 4
    w.buf.set(vendor, o); o += pad4(vendor.length)
    for (const format of formats) {
      w.u8(o, format.depth); w.u8(o + 1, format.bpp); w.u8(o + 2, format.pad)
      o += 8
    }
    // screen
    w.u32(o, ROOT_ID); o += 4
    w.u32(o, DEFAULT_COLORMAP); o += 4
    w.u32(o, 0xffffff); o += 4 // white pixel
    w.u32(o, 0x000000); o += 4 // black pixel
    w.u32(o, 0); o += 4 // current input masks
    w.u16(o, width); o += 2
    w.u16(o, height); o += 2
    w.u16(o, Math.round(width * 25.4 / 96)); o += 2
    w.u16(o, Math.round(height * 25.4 / 96)); o += 2
    w.u16(o, 1); o += 2 // min installed maps
    w.u16(o, 1); o += 2 // max installed maps
    w.u32(o, ROOT_VISUAL); o += 4
    w.u8(o++, 0) // backing stores
    w.u8(o++, 0) // save unders
    w.u8(o++, 24) // root depth
    w.u8(o++, 1) // allowed depths
    // depth
    w.u8(o, 24); w.u16(o + 2, 1); o += 8
    // visual
    w.u32(o, ROOT_VISUAL); o += 4
    w.u8(o++, 4) // class: TrueColor
    w.u8(o++, 8) // bits per rgb
    w.u16(o, 256); o += 2
    w.u32(o, 0xff0000); o += 4
    w.u32(o, 0x00ff00); o += 4
    w.u32(o, 0x0000ff); o += 4
    o += 4
    return w.buf
  }

  _reply(dataByte, fill, extraLength = 0) {
    const w = this._writer(32 + extraLength)
    w.u8(0, 1)
    w.u8(1, dataByte)
    w.u16(2, this.sequence)
    w.u32(4, extraLength / 4)
    fill(w)
    this.send(w.buf)
  }

  _error(code, badValue, majorOpcode, minorOpcode = 0) {
    const w = this._writer(32)
    w.u8(0, 0)
    w.u8(1, code)
    w.u16(2, this.sequence)
    w.u32(4, badValue)
    w.u16(8, minorOpcode)
    w.u8(10, majorOpcode)
    this.send(w.buf)
  }

  _event(code, fill) {
    const w = this._writer(32)
    w.u8(0, code)
    w.u16(2, this.sequence)
    fill(w)
    this.send(w.buf)
  }

  _drawable(id) {
    return this.windows.get(id) ?? this.pixmaps.get(id) ?? null
  }

  _dispatch(req) {
    const opcode = req[0]
    const data = req[1]
    if (opcode === RENDER_MAJOR_OPCODE) {
      renderRequest(this, req, data)
      return
    }
    if (opcode === SHM_MAJOR_OPCODE) {
      shmRequest(this, req, data)
      return
    }
    if (opcode === XI_MAJOR_OPCODE) {
      xiRequest(this, req, data)
      return
    }
    const extHandler = EXT_HANDLERS[opcode]
    if (extHandler != null) {
      extHandler(this, req, data)
      return
    }
    const handler = REQUESTS[opcode]
    if (handler == null) {
      this.shim.unsupported.push(opcode)
      this._error(1, 0, opcode) // BadRequest
      return
    }
    handler(this, req, data)
  }

  // --- ウィンドウツリー ---

  topLevelOf(window) {
    let w = window
    while (w != null && !w.isRoot && w.parent !== ROOT_ID) {
      w = this.windows.get(w.parent)
    }
    return w != null && !w.isRoot ? w : null
  }

  isViewable(window) {
    let w = window
    while (w != null && !w.isRoot) {
      if (!w.mapped) return false
      w = this.windows.get(w.parent)
    }
    return true
  }

  /** root 座標でのウィンドウ左上。トップレベルは surface 配置に従う。 */
  absolutePos(window) {
    if (window.isRoot) return { x: 0, y: 0 }
    const top = this.topLevelOf(window)
    let x = top?.surface != null ? top.surface.x : (top?.x ?? 0)
    let y = top?.surface != null ? top.surface.y : (top?.y ?? 0)
    const chain = []
    let w = window
    while (w != null && w !== top) {
      chain.push(w)
      w = this.windows.get(w.parent)
    }
    for (const item of chain.reverse()) {
      x += item.x + item.borderWidth
      y += item.y + item.borderWidth
    }
    return { x, y }
  }

  /** トップレベル内座標 (lx,ly) の最深 mapped ウィンドウとその左上。 */
  deepestAt(top, lx, ly) {
    let window = top
    let ox = 0
    let oy = 0
    for (;;) {
      let found = null
      for (let i = window.children.length - 1; i >= 0; i--) {
        const child = this.windows.get(window.children[i])
        if (child == null || !child.mapped) continue
        const cx = ox + child.x + child.borderWidth
        const cy = oy + child.y + child.borderWidth
        if (lx >= cx && ly >= cy &&
            lx < cx + child.width && ly < cy + child.height &&
            shapeContains(child, 2, lx - cx, ly - cy)) {
          found = { window: child, ox: cx, oy: cy }
          break
        }
      }
      if (found == null) return { window, ox, oy }
      window = found.window
      ox = found.ox
      oy = found.oy
    }
  }

  /** drawable への描画後に呼ぶ。トップレベルなら再合成して提示。 */
  touch(drawable) {
    if (drawable == null || drawable.isRoot) return
    for (const [damageId, damage] of this.damages) {
      if (damage.drawable !== drawable.id) continue
      this._event(DAMAGE_FIRST_EVENT, (w) => { // DamageNotify
        w.u8(1, damage.level)
        w.u32(4, drawable.id)
        w.u32(8, damageId)
        w.u32(12, Date.now() >>> 0)
        w.u16(16, 0); w.u16(18, 0)
        w.u16(20, drawable.width); w.u16(22, drawable.height)
        w.u16(24, 0); w.u16(26, 0)
        w.u16(28, drawable.width); w.u16(30, drawable.height)
      })
      if (damage.level === 0) this.damages.delete(damageId) // RawRectangles は一回限り近似
    }
    const top = drawable.surface != null ? drawable
      : (drawable.parent != null ? this.topLevelOf(drawable) : null)
    if (top?.surface != null) {
      compositeTopLevel(this, top)
      // 実クライアント実測で判明: damage を立てないと初回描画後の
      // 描画が部分再描画の対象にならず canvas へ反映されない
      top.surface.damageRects = null
      this.compositor.requestPresent()
    }
  }

  syncTopLevel(window) {
    if (window.surface == null) return
    window.surface.width = window.width
    window.surface.height = window.height
    window.surface.mapped = window.mapped
    window.surface.title = window.title
    compositeTopLevel(this, window)
  }

  attachSurface(window) {
    window.surface = this.compositor.createInternalSurface()
    const conn = this
    window.surface.inputHandler = {
      enter: (lx, ly, rx, ry, time) => conn._pointerEnter(window, lx, ly, rx, ry, time),
      leave: (rx, ry, time) => conn._pointerLeave(window, rx, ry, time),
      motion: (lx, ly, rx, ry, time) => conn._pointerMotion(window, lx, ly, rx, ry, time),
      button: (button, pressed, lx, ly, rx, ry, time) =>
        conn._pointerButton(window, button, pressed, lx, ly, rx, ry, time),
      axis: (axis, value, lx, ly, rx, ry, time) =>
        conn._pointerAxis(window, axis, value, lx, ly, rx, ry, time),
      key: (evdev, pressed, modifiers, time) =>
        conn._key(window, evdev, pressed, modifiers, time),
      keyboardEnter: () => conn._focusEvent(window, true),
      keyboardLeave: () => conn._focusEvent(window, false)
    }
    window.surface.onCloseRequest = () => conn.closeWindow(window)
    this.syncTopLevel(window)
  }

  detachSurface(window) {
    if (window.surface != null) {
      this.compositor.removeSurface(window.surface)
      window.surface = null
    }
  }

  /** WM の閉じる要求。WM_DELETE_WINDOW があれば ClientMessage、無ければ破棄。 */
  closeWindow(window) {
    const protocols = this.properties.get(
      `${window.id}:${this.atoms.get('WM_PROTOCOLS')}`)
    const deleteAtom = this.atoms.get('WM_DELETE_WINDOW')
    if (protocols != null && deleteAtom != null &&
        protocols.format === 32) {
      const view = new DataView(
        protocols.data.buffer, protocols.data.byteOffset, protocols.data.length)
      for (let o = 0; o + 4 <= protocols.data.length; o += 4) {
        if (view.getUint32(o, this.littleEndian) === deleteAtom) {
          this._event(33, (w) => { // ClientMessage
            w.u8(1, 32) // format
            w.u32(4, window.id)
            w.u32(8, this.atoms.get('WM_PROTOCOLS'))
            w.u32(12, deleteAtom)
            w.u32(16, Date.now() >>> 0)
          })
          return
        }
      }
    }
    destroyWindow(this, window)
  }

  // --- 入力イベント変換 ---

  _stateMask() {
    let state = 0
    if (this.modifiers & 1) state |= 1 // Shift
    if (this.modifiers & 4) state |= 4 // Control
    if (this.modifiers & 8) state |= 8 // Mod1 (Alt)
    if (this.modifiers & 64) state |= 64 // Mod4 (Super)
    for (const button of this.buttons) {
      if (button >= 1 && button <= 5) state |= 1 << (7 + button)
    }
    return state
  }

  /**
   * ポインタ系イベントをマスク尊重・伝播付きで配送する。
   * deepest から親へ辿り、mask を選択した最初のウィンドウへ送る。
   */
  _deliverPointer(top, lx, ly, rx, ry, time, maskBit, fill) {
    if (this.pointerGrab != null) {
      const grabWin = this.windows.get(this.pointerGrab.window)
      if (grabWin != null && (this.pointerGrab.eventMask & maskBit)) {
        const pos = this.absolutePos(grabWin)
        fill(grabWin, 0, rx - pos.x, ry - pos.y)
        return
      }
      if (grabWin != null && !this.pointerGrab.ownerEvents) return
    }
    const { window: deepest } = this.deepestAt(top, lx, ly)
    let window = deepest
    let child = 0
    while (window != null && !window.isRoot) {
      if (window.eventMask & maskBit) {
        const pos = this.absolutePos(window)
        fill(window, child, rx - pos.x, ry - pos.y)
        return
      }
      if (window.doNotPropagate & maskBit) return
      child = window.id
      window = this.windows.get(window.parent)
    }
  }

  _pointerEventFields(w, { detail, time, eventWindow, child, rx, ry, ex, ey, state }) {
    w.u8(1, detail)
    w.u32(4, time)
    w.u32(8, ROOT_ID)
    w.u32(12, eventWindow)
    w.u32(16, child)
    w.i16(20, rx)
    w.i16(22, ry)
    w.i16(24, ex)
    w.i16(26, ey)
    w.u16(28, state)
    w.u8(30, 1) // same-screen
  }

  _updatePointerWindow(top, lx, ly, rx, ry, time) {
    if (!shapeContains(top, 2, lx, ly)) {
      // SHAPE input 領域外: ウィンドウ外として扱う
      const old = this.pointerWindow
      this.pointerWindow = null
      this.pointerTop = null
      if (old != null) this._leaveChain(old, rx, ry, time)
      return false
    }
    const { window: deepest } = this.deepestAt(top, lx, ly)
    if (deepest === this.pointerWindow && top === this.pointerTop) return true
    const old = this.pointerWindow
    this.pointerWindow = deepest
    this.pointerTop = top
    if (old != null && old !== deepest) {
      this._leaveChain(old, rx, ry, time)
    }
    // Enter はトップレベルから最深まで、選択した各ウィンドウへ
    const chain = []
    let w = deepest
    while (w != null && !w.isRoot) {
      chain.unshift(w)
      w = this.windows.get(w.parent)
    }
    for (const win of chain) {
      if (this._xiSelected(win, 7, 2)) {
        this._xiEvent(win, 0, 7, 0, rx, ry, time, 2)
      }
      if (!(win.eventMask & MASK.EnterWindow)) continue
      const pos = this.absolutePos(win)
      this._event(7, (ev) => { // EnterNotify
        this._pointerEventFields(ev, {
          detail: 0, time, eventWindow: win.id, child: 0,
          rx, ry, ex: rx - pos.x, ey: ry - pos.y, state: this._stateMask()
        })
        ev.u8(31, 0)
      })
    }
    return true
  }

  _pointerEnter(top, lx, ly, rx, ry, time) {
    this._updatePointerWindow(top, lx, ly, rx, ry, time)
  }

  _leaveChain(deepest, rx, ry, time) {
    let win = deepest
    while (win != null && !win.isRoot) {
      if (this._xiSelected(win, 8, 2)) {
        this._xiEvent(win, 0, 8, 0, rx, ry, time, 2)
      }
      if (win.eventMask & MASK.LeaveWindow) {
        const pos = this.absolutePos(win)
        this._event(8, (w) => { // LeaveNotify
          this._pointerEventFields(w, {
            detail: 0, time, eventWindow: win.id, child: 0,
            rx, ry, ex: rx - pos.x, ey: ry - pos.y, state: this._stateMask()
          })
          w.u8(31, 0) // mode Normal
        })
      }
      win = this.windows.get(win.parent)
    }
  }

  _pointerLeave(top, rx, ry, time) {
    const old = this.pointerWindow
    this.pointerWindow = null
    this.pointerTop = null
    if (old != null) this._leaveChain(old, rx, ry, time)
  }

  _pointerMotion(top, lx, ly, rx, ry, time) {
    if (!this._updatePointerWindow(top, lx, ly, rx, ry, time) &&
        this.pointerGrab == null && this.xiGrab == null) return
    this._xiRaw(17, 0, rx, ry, time, 4) // RawMotion
    this._xiDeliver(this.pointerWindow ?? top, 6, 0, rx, ry, time, 2)
    let maskBit = MASK.PointerMotion
    if (this.buttons.size > 0) maskBit |= MASK.ButtonMotion
    if (this.buttons.has(1)) maskBit |= MASK.Button1Motion
    if (this.buttons.has(2)) maskBit |= MASK.Button2Motion
    if (this.buttons.has(3)) maskBit |= MASK.Button3Motion
    const state = this._stateMask()
    this._deliverPointer(top, lx, ly, rx, ry, time, maskBit,
      (window, child, ex, ey) => {
        // 選択マスクのうち実際に一致したものだけ配送（_deliverPointer は
        // いずれか一致で呼ぶため、ここでは常に送る）
        this._event(6, (w) => { // MotionNotify
          this._pointerEventFields(w, {
            detail: 0, time, eventWindow: window.id, child,
            rx, ry, ex, ey, state
          })
        })
      })
  }

  _pointerButton(top, evdevButton, pressed, lx, ly, rx, ry, time) {
    const button = { 0x110: 1, 0x111: 3, 0x112: 2, 0x113: 8, 0x114: 9 }[evdevButton] ?? 1
    if (!this._updatePointerWindow(top, lx, ly, rx, ry, time) &&
        this.pointerGrab == null && this.xiGrab == null) return
    const stateBefore = this._stateMask()
    if (pressed) this.buttons.add(button)
    const state = pressed ? stateBefore : this._stateMask()
    if (!pressed) {
      this.buttons.delete(button)
      if (this.xiGrab?.passive && this.buttons.size === 0) this.xiGrab = null
    }
    if (pressed) this._xiPassiveFire(0, button, top, lx, ly)
    this._xiRaw(pressed ? 15 : 16, button, rx, ry, time, 4)
    this._xiDeliver(this.pointerWindow ?? top, pressed ? 4 : 5,
      button, rx, ry, time, 2)
    this._deliverPointer(top, lx, ly, rx, ry, time,
      pressed ? MASK.ButtonPress : MASK.ButtonRelease,
      (window, child, ex, ey) => {
        this._event(pressed ? 4 : 5, (w) => {
          this._pointerEventFields(w, {
            detail: button, time, eventWindow: window.id, child,
            rx, ry, ex, ey, state
          })
        })
      })
  }

  _pointerAxis(top, axis, value, lx, ly, rx, ry, time) {
    if (axis !== 0 || value === 0) return // 縦スクロールのみ
    const button = value > 0 ? 5 : 4
    const state = this._stateMask()
    for (const pressed of [true, false]) {
      this._xiDeliver(this.pointerWindow ?? top, pressed ? 4 : 5,
        button, rx, ry, time, 2)
    }
    for (const pressed of [true, false]) {
      this._deliverPointer(top, lx, ly, rx, ry, time,
        pressed ? MASK.ButtonPress : MASK.ButtonRelease,
        (window, child, ex, ey) => {
          this._event(pressed ? 4 : 5, (w) => {
            this._pointerEventFields(w, {
              detail: button, time, eventWindow: window.id, child,
              rx, ry, ex, ey, state
            })
          })
        })
    }
  }

  _key(top, evdev, pressed, modifiers, time) {
    const prevModifiers = this.modifiers
    this.modifiers = modifiers
    if (prevModifiers !== modifiers) {
      for (const conn of this.shim.connections) {
        conn._xkbStateNotify(modifiers, time)
      }
    }
    const keycode = (evdev + 8) & 0xff
    let target = null
    if (this.keyboardGrab != null) {
      target = this.windows.get(this.keyboardGrab.window)
    } else if (this.inputFocus > 1) {
      target = this.windows.get(this.inputFocus)
    }
    if (target == null) target = this.pointerWindow ?? top
    if (pressed) this._xiPassiveFire(1, keycode, target, 0, 0)
    const maskBit = pressed ? MASK.KeyPress : MASK.KeyRelease
    this._xiRaw(pressed ? 13 : 14, keycode,
      this.compositor.pointerX, this.compositor.pointerY, time, 5)
    this._xiDeliver(target, pressed ? 2 : 3, keycode,
      this.compositor.pointerX, this.compositor.pointerY, time, 3)
    const releasePassiveKey = !pressed && this.xiGrab?.passive &&
      this.xiGrab.grabType === 1
    let window = target
    let child = 0
    const rx = this.compositor.pointerX
    const ry = this.compositor.pointerY
    while (window != null && !window.isRoot) {
      if (window.eventMask & maskBit) {
        const pos = this.absolutePos(window)
        this._event(pressed ? 2 : 3, (w) => {
          this._pointerEventFields(w, {
            detail: keycode, time, eventWindow: window.id, child,
            rx, ry, ex: rx - pos.x, ey: ry - pos.y, state: this._stateMask()
          })
        })
        break
      }
      if (window.doNotPropagate & maskBit) break
      child = window.id
      window = this.windows.get(window.parent)
    }
    if (releasePassiveKey) this.xiGrab = null
  }

  /** XKB StateNotify を選択者へ配送する。 */
  _xkbStateNotify(mods, time) {
    if (!(this.xkbSelection & (1 << 2))) return
    this._event(XKB_FIRST_EVENT, (w) => {
      w.u8(1, 2) // XkbStateNotify
      w.u32(4, time)
      w.u8(8, 3) // deviceID（core keyboard）
      w.u8(9, mods & 0xff)
      w.u8(10, mods & 0xff) // baseMods
      w.u8(12, 0) // lockedMods
      w.u8(16, mods & 0xff) // compatState
      w.u8(17, mods & 0xff) // grabMods
      w.u8(18, mods & 0xff) // compatGrabMods
      w.u8(19, mods & 0xff) // lookupMods
      w.u8(20, mods & 0xff) // compatLookupMods
      w.u16(22, 1) // changed: XkbModifierStateMask
      w.u8(24, 0) // keycode
      w.u8(25, 0) // eventType
      w.u8(26, 0) // requestMajor
      w.u8(27, 0) // requestMinor
    })
  }

  _xkbNotify(xkbType, fill) {
    if (!(this.xkbSelection & (1 << xkbType))) return
    this._event(XKB_FIRST_EVENT, (w) => {
      w.u8(1, xkbType)
      w.u32(4, Date.now() >>> 0)
      w.u8(8, 3)
      fill?.(w)
    })
  }

  /**
   * XI passive グラブ発火判定。grabType 0=Button / 1=Keycode。
   * 一致したら xiGrab を有効化し、以降の配送はグラブ先へ行く。
   */
  _xiPassiveFire(grabType, detail, top, lx, ly) {
    if (this.xiGrab != null) return
    for (const grab of this.xiPassiveGrabs) {
      if (grab.grabType !== grabType) continue
      if (grab.detail !== 0 && grab.detail !== detail) continue
      const mods = this.modifiers & 0xff
      const modOk = grab.modifiers.length === 0 ||
        grab.modifiers.some((m) => m === 0x80000000 ||
          (m & 0xff) === (mods & ~0x12)) // Lock/Mod2 は無視して比較
      if (!modOk) continue
      const grabWin = this.windows.get(grab.window)
      if (grabWin == null) continue
      if (grabType === 0) {
        // ポインタがグラブウィンドウ内（子孫含む）にあること
        const pos = this.absolutePos(grabWin)
        const topPos = this.absolutePos(top)
        const gx = topPos.x + lx - pos.x
        const gy = topPos.y + ly - pos.y
        if (gx < 0 || gy < 0 || gx >= grabWin.width ||
            gy >= grabWin.height) continue
      }
      this.xiGrab = {
        deviceid: grab.deviceid, window: grab.window,
        ownerEvents: grab.ownerEvents, eventMask: grab.eventMask,
        passive: true, grabType
      }
      return
    }
  }

  _focusEvent(top, focused) {
    const target = this.inputFocus > 1
      ? (this.windows.get(this.inputFocus) ?? top) : top
    if (this._xiSelected(target, focused ? 9 : 10, 3)) {
      this._xiEvent(target, 0, focused ? 9 : 10, 0,
        this.compositor.pointerX, this.compositor.pointerY,
        Date.now() >>> 0, 3)
    }
    if (target.eventMask & MASK.FocusChange) {
      this._event(focused ? 9 : 10, (w) => { // FocusIn / FocusOut
        w.u8(1, 0) // detail NotifyAncestor
        w.u32(4, target.id)
        w.u8(8, 0) // mode Normal
      })
    }
  }

  // --- XInput2 イベント配送 ---

  _xiSelected(window, evtype, deviceid) {
    const masks = this.xiSelections.get(window.id)
    if (masks == null) return false
    for (const [device, mask] of masks) {
      if ((device === 0 || device === 1 || device === deviceid ||
          device === deviceid - 2) && (mask & (1 << evtype))) return true
    }
    return false
  }

  /** GenericEvent 形式の XI デバイスイベントを送る。 */
  _xiEvent(window, child, evtype, detail, rx, ry, time, deviceid) {
    const pos = this.absolutePos(window)
    const enterLike = evtype >= 7 && evtype <= 10
    const size = enterLike ? 84 : 92
    const w = this._writer(size)
    w.u8(0, 35) // GenericEvent
    w.u8(1, XI_MAJOR_OPCODE)
    w.u16(2, this.sequence)
    w.u32(4, (size - 32) / 4)
    w.u16(8, evtype)
    w.u16(10, deviceid)
    w.u32(12, time)
    if (enterLike) {
      w.u16(16, deviceid) // sourceid
      w.u8(18, 0) // mode Normal
      w.u8(19, 0) // detail NotifyAncestor
      w.u32(20, ROOT_ID)
      w.u32(24, window.id)
      w.u32(28, child)
      w.i32(32, rx << 16); w.i32(36, ry << 16)
      w.i32(40, (rx - pos.x) << 16); w.i32(44, (ry - pos.y) << 16)
      w.u8(48, 1) // same_screen
      w.u8(49, 0) // focus
      w.u16(50, 0) // buttons_len
      w.u32(52, this._stateMask() & 0xff) // mods.base
      w.u32(64, this._stateMask() & 0xff) // mods.effective
    } else {
      w.u32(16, detail)
      w.u32(20, ROOT_ID)
      w.u32(24, window.id)
      w.u32(28, child)
      w.i32(32, rx << 16); w.i32(36, ry << 16)
      w.i32(40, (rx - pos.x) << 16); w.i32(44, (ry - pos.y) << 16)
      w.u16(48, 0) // buttons_len
      w.u16(50, 0) // valuators_len
      w.u16(52, deviceid) // sourceid
      w.u32(56, 0) // flags
      w.u32(60, this._stateMask() & 0xff) // mods.base
      w.u32(72, this._stateMask() & 0xff) // mods.effective
    }
    this.send(w.buf)
  }

  /** start から親へ辿り、XI 選択した最初のウィンドウへ配送する。 */
  _xiDeliver(start, evtype, detail, rx, ry, time, deviceid = 2) {
    if (this.xiGrab != null &&
        (this.xiGrab.deviceid === deviceid ||
         this.xiGrab.deviceid === deviceid - 2 ||
         this.xiGrab.deviceid === 0 || this.xiGrab.deviceid === 1)) {
      const grabWin = this.windows.get(this.xiGrab.window)
      if (grabWin != null) {
        if (this.xiGrab.eventMask & (1 << evtype)) {
          this._xiEvent(grabWin, 0, evtype, detail, rx, ry, time, deviceid)
        }
        if (!this.xiGrab.ownerEvents) return
      }
    }
    let window = start
    let child = 0
    while (window != null && !window.isRoot) {
      if (this._xiSelected(window, evtype, deviceid)) {
        this._xiEvent(window, child, evtype, detail, rx, ry, time, deviceid)
        return
      }
      child = window.id
      window = this.windows.get(window.parent)
    }
  }

  /** Raw イベント（root 選択者へ GenericEvent で配送）。 */
  _xiRaw(evtype, detail, rx, ry, time, deviceid) {
    for (const [wid, masks] of this.xiSelections) {
      if (wid !== ROOT_ID) continue
      let selected = false
      for (const [device, mask] of masks) {
        if ((device === 0 || device === 1 || device === deviceid ||
            device === deviceid - 2) && (mask & (1 << evtype))) {
          selected = true
        }
      }
      if (!selected) continue
      const size = 72
      const w = this._writer(size)
      w.u8(0, 35) // GenericEvent
      w.u8(1, XI_MAJOR_OPCODE)
      w.u16(2, this.sequence)
      w.u32(4, (size - 32) / 4)
      w.u16(8, evtype)
      w.u16(10, deviceid)
      w.u32(12, time)
      w.u32(16, detail)
      w.u16(20, deviceid) // sourceid
      w.u16(22, 0) // valuators_len
      w.u32(24, 0) // flags
      w.i32(32, rx << 16); w.i32(36, ry << 16) // raw valuator 近似位置
      this.send(w.buf)
    }
  }

  /** StructureNotify / SubstructureNotify 向けイベント配送。 */
  notifyStructure(window, code, fill) {
    if (window.eventMask & MASK.StructureNotify) {
      this._event(code, (w) => fill(w, window.id))
    }
    const parent = this.windows.get(window.parent)
    if (parent != null && !parent.isRoot &&
        (parent.eventMask & MASK.SubstructureNotify)) {
      this._event(code, (w) => fill(w, parent.id))
    }
  }

  expose(window) {
    // 既存挙動互換: Map 時はマスク無しでも Expose を送る
    this._event(12, (w) => {
      w.u32(4, window.id)
      w.u16(8, 0); w.u16(10, 0)
      w.u16(12, window.width); w.u16(14, window.height)
      w.u16(16, 0)
    })
    for (const childId of window.children) {
      const child = this.windows.get(childId)
      if (child?.mapped) this.expose(child)
    }
  }
}

function pad4(n) { return (n + 3) & ~3 }

function makeBacking(width, height) {
  return {
    width, height,
    pixels: new Uint8ClampedArray(Math.max(0, width * height * 4))
  }
}

function fillBacking(backing, pixel) {
  const r = (pixel >> 16) & 0xff
  const g = (pixel >> 8) & 0xff
  const b = pixel & 0xff
  for (let i = 0; i < backing.pixels.length; i += 4) {
    backing.pixels[i] = r
    backing.pixels[i + 1] = g
    backing.pixels[i + 2] = b
    backing.pixels[i + 3] = 255
  }
}

function pointInRects(rects, x, y) {
  return rects.some((r) => x >= r.x && y >= r.y &&
    x < r.x + r.width && y < r.y + r.height)
}

/** window の shape 領域内か。kind: 0 bounding / 1 clip / 2 input。
 * input 未設定時は bounding を使う（X 仕様）。shape 無しは全域。 */
function shapeContains(window, kind, x, y) {
  const rects = window.shape?.[kind] ??
    (kind === 2 ? window.shape?.[0] : undefined)
  if (rects == null) return true
  return pointInRects(rects, x, y)
}

function rectsUnion(a, b) { return [...a, ...b] }

function rectsIntersect(a, b) {
  const out = []
  for (const r of a) {
    for (const q of b) {
      const x = Math.max(r.x, q.x)
      const y = Math.max(r.y, q.y)
      const x1 = Math.min(r.x + r.width, q.x + q.width)
      const y1 = Math.min(r.y + r.height, q.y + q.height)
      if (x1 > x && y1 > y) out.push({ x, y, width: x1 - x, height: y1 - y })
    }
  }
  return out
}

function rectsSubtract(a, b) {
  let out = a.map((r) => ({ ...r }))
  for (const q of b) {
    const next = []
    for (const r of out) {
      const x1 = r.x + r.width
      const y1 = r.y + r.height
      const qx1 = q.x + q.width
      const qy1 = q.y + q.height
      if (q.x >= x1 || qx1 <= r.x || q.y >= y1 || qy1 <= r.y) {
        next.push(r)
        continue
      }
      if (q.x > r.x) next.push({ x: r.x, y: r.y, width: q.x - r.x, height: r.height })
      if (qx1 < x1) next.push({ x: qx1, y: r.y, width: x1 - qx1, height: r.height })
      const mx = Math.max(r.x, q.x)
      const mw = Math.min(x1, qx1) - mx
      if (q.y > r.y) next.push({ x: mx, y: r.y, width: mw, height: q.y - r.y })
      if (qy1 < y1) next.push({ x: mx, y: qy1, width: mw, height: y1 - qy1 })
    }
    out = next
  }
  return out
}

/** op: 0 Set / 1 Union / 2 Intersect / 3 Subtract / 4 Invert */
function shapeCombine(existing, incoming, op, window) {
  const cur = existing ?? [{ x: 0, y: 0, width: window.width, height: window.height }]
  switch (op) {
    case 0: return incoming
    case 1: return rectsUnion(cur, incoming)
    case 2: return rectsIntersect(cur, incoming)
    case 3: return rectsSubtract(cur, incoming)
    case 4: return rectsSubtract(
      [{ x: 0, y: 0, width: window.width, height: window.height }], incoming)
    default: return incoming
  }
}

/** トップレベルの surface ピクセルへウィンドウツリーを再合成する。 */
function compositeTopLevel(conn, top) {
  if (top.surface == null) return
  const width = top.width
  const height = top.height
  if (top.surface.pixels == null ||
      top.surface.pixels.length !== width * height * 4) {
    top.surface.pixels = new Uint8ClampedArray(width * height * 4)
  }
  const out = top.surface.pixels
  out.fill(0)
  const draw = (window, ox, oy, clip) => {
    const src = window.backing
    const x0 = Math.max(clip.x, ox)
    const y0 = Math.max(clip.y, oy)
    const x1 = Math.min(clip.x + clip.width, ox + window.width, width)
    const y1 = Math.min(clip.y + clip.height, oy + window.height, height)
    for (let y = y0; y < y1; y++) {
      const sy = y - oy
      if (sy < 0 || sy >= src.height) continue
      for (let x = x0; x < x1; x++) {
        const sx = x - ox
        if (sx < 0 || sx >= src.width) continue
        // SHAPE: bounding / clip 領域外は描画しない（alpha 0 のまま）
        if (!shapeContains(window, 0, sx, sy) ||
            !shapeContains(window, 1, sx, sy)) continue
        const s = (sy * src.width + sx) * 4
        const d = (y * width + x) * 4
        out[d] = src.pixels[s]
        out[d + 1] = src.pixels[s + 1]
        out[d + 2] = src.pixels[s + 2]
        out[d + 3] = src.pixels[s + 3]
      }
    }
    const childClip = {
      x: Math.max(clip.x, ox), y: Math.max(clip.y, oy),
      width: Math.min(clip.x + clip.width, ox + window.width) - Math.max(clip.x, ox),
      height: Math.min(clip.y + clip.height, oy + window.height) - Math.max(clip.y, oy)
    }
    for (const childId of window.children) {
      const child = conn.windows.get(childId)
      if (child == null || !child.mapped) continue
      draw(child, ox + child.x + child.borderWidth,
        oy + child.y + child.borderWidth, childClip)
    }
  }
  draw(top, 0, 0, { x: 0, y: 0, width, height })
}

function destroyWindow(conn, window) {
  for (const childId of [...window.children]) {
    const child = conn.windows.get(childId)
    if (child != null) destroyWindow(conn, child)
  }
  conn.notifyStructure(window, 17, (w, eventWindow) => { // DestroyNotify
    w.u32(4, eventWindow)
    w.u32(8, window.id)
  })
  conn.detachSurface(window)
  const parent = conn.windows.get(window.parent)
  if (parent != null) {
    parent.children = parent.children.filter((id) => id !== window.id)
    conn.touch(parent)
  }
  if (conn.pointerWindow === window) conn.pointerWindow = null
  if (conn.inputFocus === window.id) conn.inputFocus = 0
  conn.windows.delete(window.id)
  conn.compositor.requestPresent()
}

/** ChangeWindowAttributes / CreateWindow の value-list を適用する。 */
function applyWindowAttributes(conn, window, mask, req, offset) {
  let o = offset
  for (let bit = 0; bit < 15; bit++) {
    if (!(mask & (1 << bit))) continue
    const value = conn._u32(o, req)
    o += 4
    switch (bit) {
      case 1: window.backgroundPixel = value; break
      case 9: window.overrideRedirect = value !== 0; break
      case 11: window.eventMask = value; break
      case 12: window.doNotPropagate = value; break
      default: break // 他は受理のみ
    }
  }
}

function mapWindow(conn, window) {
  if (window.mapped) return
  window.mapped = true
  // 表示タブの立ち上げ検知（移行第5段階）: トップレベルの
  // MapWindow で通知する。接続・CreateWindow だけでは開かない
  if (window.surface != null && window.parent === ROOT_ID) {
    conn.compositor.notifyWindowMapped?.(window.surface, { force: true })
  }
  if (window.backgroundPixel != null && !window.backgroundPainted) {
    fillBacking(window.backing, window.backgroundPixel)
    window.backgroundPainted = true
  }
  if (window.surface != null) conn.syncTopLevel(window)
  conn.notifyStructure(window, 19, (w, eventWindow) => { // MapNotify
    w.u32(4, eventWindow)
    w.u32(8, window.id)
    w.u8(12, window.overrideRedirect ? 1 : 0)
  })
  // 既存挙動互換: マスク無しでも MapNotify を1回送る
  if (!(window.eventMask & MASK.StructureNotify)) {
    conn._event(19, (w) => {
      w.u32(4, window.parent)
      w.u32(8, window.id)
      w.u8(12, window.overrideRedirect ? 1 : 0)
    })
  }
  conn.expose(window)
  conn.touch(window)
  conn.compositor.requestPresent()
}

function unmapWindow(conn, window) {
  if (!window.mapped) return
  window.mapped = false
  if (window.surface != null) conn.syncTopLevel(window)
  conn.notifyStructure(window, 18, (w, eventWindow) => { // UnmapNotify
    w.u32(4, eventWindow)
    w.u32(8, window.id)
    w.u8(12, 0)
  })
  conn.touch(window)
  conn.compositor.requestPresent()
}

function resizeBacking(window, width, height) {
  if (window.backing.width === width && window.backing.height === height) return
  const old = window.backing
  window.backing = makeBacking(width, height)
  if (window.backgroundPixel != null) {
    fillBacking(window.backing, window.backgroundPixel)
  }
  const copyW = Math.min(old.width, width)
  const copyH = Math.min(old.height, height)
  for (let y = 0; y < copyH; y++) {
    window.backing.pixels.set(
      old.pixels.subarray(y * old.width * 4, (y * old.width + copyW) * 4),
      y * width * 4)
  }
}

const REQUESTS = {
  // CreateWindow
  1(conn, req, depth) {
    const wid = conn._u32(4, req)
    const parentId = conn._u32(8, req)
    const parent = conn.windows.get(parentId)
    const window = {
      id: wid, parent: parentId,
      x: conn._i16(12, req), y: conn._i16(14, req),
      width: conn._u16(16, req), height: conn._u16(18, req),
      borderWidth: conn._u16(20, req),
      winClass: conn._u16(22, req), depth,
      children: [], mapped: false, title: '',
      eventMask: 0, doNotPropagate: 0, overrideRedirect: false,
      backgroundPixel: null, backgroundPainted: false,
      backing: null, surface: null
    }
    window.backing = makeBacking(window.width, window.height)
    applyWindowAttributes(conn, window, conn._u32(28, req), req, 32)
    conn.windows.set(wid, window)
    if (parent != null) parent.children.push(wid)
    if (parentId === ROOT_ID) conn.attachSurface(window)
    if (parent != null && !parent.isRoot &&
        (parent.eventMask & MASK.SubstructureNotify)) {
      conn._event(16, (w) => { // CreateNotify
        w.u32(4, parentId)
        w.u32(8, wid)
        w.i16(12, window.x); w.i16(14, window.y)
        w.u16(16, window.width); w.u16(18, window.height)
        w.u16(20, window.borderWidth)
        w.u8(22, window.overrideRedirect ? 1 : 0)
      })
    }
  },
  // ChangeWindowAttributes
  2(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null) return
    applyWindowAttributes(conn, window, conn._u32(8, req), req, 12)
  },
  // GetWindowAttributes
  3(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    conn._reply(0, (w) => {
      // byte1 backing-store, visual@8, class@12, bit/win-gravity@14/15,
      // backing-planes@16, backing-pixel@20, save-under@24,
      // map-installed@25, map-state@26, override-redirect@27,
      // colormap@28, all-event-masks@32, your-event-mask@36,
      // do-not-propagate-mask@40
      w.u32(8, ROOT_VISUAL)
      w.u16(12, window?.winClass ?? 1)
      w.u8(14, 0) // bit-gravity Forget
      w.u8(15, 1) // win-gravity NorthWest
      w.u32(16, 0xffffffff)
      w.u32(20, window?.backgroundPixel ?? 0)
      w.u8(24, 0)
      w.u8(25, 1)
      w.u8(26, window == null ? 0
        : conn.isViewable(window) ? 2 : window.mapped ? 1 : 0)
      w.u8(27, window?.overrideRedirect ? 1 : 0)
      w.u32(28, DEFAULT_COLORMAP)
      w.u32(32, window?.eventMask ?? 0)
      w.u32(36, window?.eventMask ?? 0)
      w.u16(40, window?.doNotPropagate ?? 0)
    }, 12)
  },
  // DestroyWindow
  4(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window != null && !window.isRoot) destroyWindow(conn, window)
  },
  // DestroySubwindows
  5(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null) return
    for (const childId of [...window.children]) {
      const child = conn.windows.get(childId)
      if (child != null) destroyWindow(conn, child)
    }
  },
  // ReparentWindow
  7(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    const newParentId = conn._u32(8, req)
    const newParent = conn.windows.get(newParentId)
    if (window == null || newParent == null || window.isRoot) return
    const oldParent = conn.windows.get(window.parent)
    if (oldParent != null) {
      oldParent.children = oldParent.children.filter((id) => id !== window.id)
      conn.touch(oldParent)
    }
    const wasTop = window.parent === ROOT_ID
    window.parent = newParentId
    window.x = conn._i16(12, req)
    window.y = conn._i16(14, req)
    newParent.children.push(window.id)
    if (wasTop && newParentId !== ROOT_ID) conn.detachSurface(window)
    if (!wasTop && newParentId === ROOT_ID) conn.attachSurface(window)
    conn.notifyStructure(window, 21, (w, eventWindow) => { // ReparentNotify
      w.u32(4, eventWindow)
      w.u32(8, window.id)
      w.u32(12, newParentId)
      w.i16(16, window.x); w.i16(18, window.y)
      w.u8(20, window.overrideRedirect ? 1 : 0)
    })
    conn.touch(window)
    conn.compositor.requestPresent()
  },
  // MapWindow
  8(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window != null && !window.isRoot) mapWindow(conn, window)
  },
  // MapSubwindows
  9(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null) return
    for (const childId of window.children) {
      const child = conn.windows.get(childId)
      if (child != null) mapWindow(conn, child)
    }
  },
  // UnmapWindow
  10(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window != null && !window.isRoot) unmapWindow(conn, window)
  },
  // UnmapSubwindows
  11(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null) return
    for (const childId of window.children) {
      const child = conn.windows.get(childId)
      if (child != null) unmapWindow(conn, child)
    }
  },
  // ConfigureWindow
  12(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null || window.isRoot) return
    const mask = conn._u16(8, req)
    let offset = 12
    const values = {}
    for (let bit = 0; bit < 7; bit++) {
      if (mask & (1 << bit)) {
        values[bit] = conn._u32(offset, req)
        offset += 4
      }
    }
    const oldWidth = window.width
    const oldHeight = window.height
    if (values[0] != null) window.x = values[0] << 16 >> 16
    if (values[1] != null) window.y = values[1] << 16 >> 16
    if (values[2] != null) window.width = values[2] & 0xffff
    if (values[3] != null) window.height = values[3] & 0xffff
    if (values[4] != null) window.borderWidth = values[4] & 0xffff
    // スタック順: sibling(5) / stack-mode(6) Above=0 Below=1
    if (values[6] != null) {
      const parent = conn.windows.get(window.parent)
      if (parent != null) {
        parent.children = parent.children.filter((id) => id !== window.id)
        const siblingIndex = values[5] != null
          ? parent.children.indexOf(values[5]) : -1
        if (values[6] === 1) { // Below
          if (siblingIndex >= 0) parent.children.splice(siblingIndex, 0, window.id)
          else parent.children.unshift(window.id)
        } else { // Above / TopIf / BottomIf / Opposite は Above 近似
          if (siblingIndex >= 0) parent.children.splice(siblingIndex + 1, 0, window.id)
          else parent.children.push(window.id)
        }
        if (window.surface != null) conn.compositor.raiseSurface(window.surface)
      }
    }
    resizeBacking(window, window.width, window.height)
    if (window.surface != null) {
      if (values[0] != null) window.surface.x = window.x
      if (values[1] != null) window.surface.y = window.y
      conn.syncTopLevel(window)
    }
    conn.notifyStructure(window, 22, (w, eventWindow) => { // ConfigureNotify
      w.u32(4, eventWindow)
      w.u32(8, window.id)
      w.u32(12, values[5] ?? 0) // above-sibling
      w.i16(16, window.x); w.i16(18, window.y)
      w.u16(20, window.width); w.u16(22, window.height)
      w.u16(24, window.borderWidth)
      w.u8(26, window.overrideRedirect ? 1 : 0)
    })
    if (window.mapped &&
        (window.width !== oldWidth || window.height !== oldHeight)) {
      conn.expose(window)
    }
    conn.touch(window)
    conn.compositor.requestPresent()
  },
  // CirculateWindow
  13(conn, req, direction) {
    const parent = conn.windows.get(conn._u32(4, req))
    if (parent == null || parent.children.length === 0) return
    if (direction === 0) { // RaiseLowest
      parent.children.push(parent.children.shift())
    } else { // LowerHighest
      parent.children.unshift(parent.children.pop())
    }
    conn.touch(parent)
    conn.compositor.requestPresent()
  },
  // GetGeometry
  14(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    conn._reply(drawable?.depth ?? 24, (w) => {
      w.u32(8, ROOT_ID)
      w.i16(12, drawable?.x ?? 0)
      w.i16(14, drawable?.y ?? 0)
      w.u16(16, drawable?.width ?? 0)
      w.u16(18, drawable?.height ?? 0)
      w.u16(20, drawable?.borderWidth ?? 0)
    })
  },
  // QueryTree
  15(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    const children = window?.children ?? []
    conn._reply(0, (w) => {
      w.u32(8, ROOT_ID)
      w.u32(12, window?.parent ?? 0)
      w.u16(16, children.length)
      children.forEach((id, i) => w.u32(32 + i * 4, id))
    }, children.length * 4)
  },
  // InternAtom
  16(conn, req, onlyIfExists) {
    const nameLen = conn._u16(4, req)
    const name = new TextDecoder().decode(req.subarray(8, 8 + nameLen))
    let atom = conn.atoms.get(name)
    if (atom == null && !onlyIfExists) {
      atom = conn.shim.nextAtom++
      conn.atoms.set(name, atom)
    }
    conn._reply(0, (w) => w.u32(8, atom ?? 0))
  },
  // GetAtomName
  17(conn, req) {
    const atom = conn._u32(4, req)
    const name = [...conn.atoms.entries()].find(([, v]) => v === atom)?.[0] ?? ''
    const bytes = new TextEncoder().encode(name)
    conn._reply(0, (w) => {
      w.u16(8, bytes.length)
      w.buf.set(bytes, 32)
    }, pad4(bytes.length))
  },
  // ChangeProperty
  18(conn, req, mode) {
    const wid = conn._u32(4, req)
    const property = conn._u32(8, req)
    const type = conn._u32(12, req)
    const format = req[16]
    const length = conn._u32(20, req)
    const byteLength = length * (format / 8)
    const data = req.slice(24, 24 + byteLength)
    const key = `${wid}:${property}`
    if (mode === 1 || mode === 2) { // Prepend / Append
      const old = conn.properties.get(key)
      if (old != null && old.type === type && old.format === format) {
        const merged = new Uint8Array(old.data.length + data.length)
        if (mode === 1) { merged.set(data); merged.set(old.data, data.length) }
        else { merged.set(old.data); merged.set(data, old.data.length) }
        conn.properties.set(key, { type, format, data: merged })
      } else {
        conn.properties.set(key, { type, format, data })
      }
    } else {
      conn.properties.set(key, { type, format, data })
    }
    if (property === PREDEFINED_ATOMS.WM_NAME) {
      const window = conn.windows.get(wid)
      if (window != null) {
        window.title = new TextDecoder().decode(
          conn.properties.get(key).data)
        if (window.surface != null) conn.syncTopLevel(window)
      }
    }
    const ownerConn = conn.shim.connectionOf(wid) ?? conn
    const window = ownerConn.windows.get(wid)
    if (window != null && (window.eventMask & MASK.PropertyChange)) {
      ownerConn._event(28, (w) => { // PropertyNotify
        w.u32(4, wid)
        w.u32(8, property)
        w.u32(12, Date.now() >>> 0)
        w.u8(16, 0) // NewValue
      })
    }
  },
  // DeleteProperty
  19(conn, req) {
    const wid = conn._u32(4, req)
    const property = conn._u32(8, req)
    conn.properties.delete(`${wid}:${property}`)
    const window = conn.windows.get(wid)
    if (window != null && (window.eventMask & MASK.PropertyChange)) {
      conn._event(28, (w) => {
        w.u32(4, wid)
        w.u32(8, property)
        w.u32(12, Date.now() >>> 0)
        w.u8(16, 1) // Deleted
      })
    }
  },
  // GetProperty
  20(conn, req, deleteFlag) {
    const wid = conn._u32(4, req)
    const property = conn._u32(8, req)
    const type = conn._u32(12, req)
    const longOffset = conn._u32(16, req)
    const longLength = conn._u32(20, req)
    const stored = conn.properties.get(`${wid}:${property}`)
    if (stored == null) {
      conn._reply(0, (w) => { w.u32(8, 0); w.u32(12, 0); w.u32(16, 0) })
      return
    }
    if (type !== 0 && type !== stored.type) {
      conn._reply(stored.format, (w) => {
        w.u32(8, stored.type)
        w.u32(12, stored.data.length)
        w.u32(16, 0)
      })
      return
    }
    const start = Math.min(longOffset * 4, stored.data.length)
    const end = Math.min(start + longLength * 4, stored.data.length)
    const slice = stored.data.subarray(start, end)
    conn._reply(stored.format, (w) => {
      w.u32(8, stored.type)
      w.u32(12, stored.data.length - end) // bytes-after
      w.u32(16, slice.length / (stored.format / 8))
      w.buf.set(slice, 32)
    }, pad4(slice.length))
    if (deleteFlag && end >= stored.data.length) {
      conn.properties.delete(`${wid}:${property}`)
    }
  },
  // ListProperties
  21(conn, req) {
    const wid = conn._u32(4, req)
    const atoms = []
    for (const key of conn.properties.keys()) {
      const [win, atom] = key.split(':')
      if (Number(win) === wid) atoms.push(Number(atom))
    }
    conn._reply(0, (w) => {
      w.u16(8, atoms.length)
      atoms.forEach((atom, i) => w.u32(32 + i * 4, atom))
    }, atoms.length * 4)
  },
  // SetSelectionOwner
  22(conn, req) {
    const owner = conn._u32(4, req)
    const selection = conn._u32(8, req)
    const time = conn._u32(12, req)
    const old = conn.selectionOwners.get(selection)
    if (old != null && old.owner !== 0 && old.owner !== owner) {
      // SelectionClear は旧所有者の接続へ
      ;(old.conn ?? conn)._event(29, (w) => {
        w.u32(4, time)
        w.u32(8, old.owner)
        w.u32(12, selection)
      })
    }
    if (owner === 0) conn.selectionOwners.delete(selection)
    else conn.selectionOwners.set(selection, { owner, time, conn })
  },
  // GetSelectionOwner
  23(conn, req) {
    const selection = conn._u32(4, req)
    conn._reply(0, (w) =>
      w.u32(8, conn.selectionOwners.get(selection)?.owner ?? 0))
  },
  // ConvertSelection: 所有者がいれば SelectionRequest を所有者へ配送し、
  // 所有者が ChangeProperty（requestor の property へ）+
  // SendEvent(SelectionNotify) で応答する ICCCM 方式。所有者なし、
  // または property=None の場合は SelectionNotify で None を返す。
  // TARGETS / UTF8_STRING / STRING の可否は所有者の応答次第。
  24(conn, req) {
    const requestor = conn._u32(4, req)
    const selection = conn._u32(8, req)
    const target = conn._u32(12, req)
    let property = conn._u32(16, req)
    const time = conn._u32(20, req)
    if (property === 0) property = target // 旧来互換: target を property に
    const ownerInfo = conn.selectionOwners.get(selection)
    if (ownerInfo == null || ownerInfo.owner === 0) {
      conn._event(31, (w) => { // SelectionNotify（変換不可）
        w.u32(4, time)
        w.u32(8, requestor)
        w.u32(12, selection)
        w.u32(16, target)
        w.u32(20, 0)
      })
      return
    }
    ;(ownerInfo.conn ?? conn)._event(30, (w) => { // SelectionRequest
      w.u32(4, time)
      w.u32(8, ownerInfo.owner)
      w.u32(12, requestor)
      w.u32(16, selection)
      w.u32(20, target)
      w.u32(24, property)
    })
  },
  // SendEvent
  25(conn, req, propagate) {
    const destination = conn._u32(4, req)
    const eventMask = conn._u32(8, req)
    const event = req.slice(12, 44)
    if (event.length < 32) return
    const window = conn.windows.get(destination)
    const deliver = (win) => {
      const out = new Uint8Array(event)
      out[0] |= 0x80 // synthetic
      const view = new DataView(out.buffer)
      // 宛先ウィンドウを所有する接続へ配送（セレクション応答等）
      const target = win != null
        ? (conn.shim.connectionOf(win.id) ?? conn) : conn
      view.setUint16(2, target.sequence, target.littleEndian)
      target.send(out)
      return win
    }
    if (destination === 0) { // PointerWindow
      if (conn.pointerWindow != null) deliver(conn.pointerWindow)
      return
    }
    if (destination === 1) { // InputFocus
      const focus = conn.inputFocus > 1
        ? conn.windows.get(conn.inputFocus) : conn.pointerWindow
      if (focus != null) deliver(focus)
      return
    }
    if (window == null) {
      // 自接続に無いウィンドウでも、所有接続があればそちらへ
      const ownerConn = conn.shim.connectionOf(destination)
      if (ownerConn != null && eventMask === 0) {
        deliver(ownerConn.windows.get(destination))
      }
      return
    }
    if (eventMask === 0) { deliver(window); return }
    let win = window
    while (win != null && !win.isRoot) {
      if (win.eventMask & eventMask) { deliver(win); return }
      if (!propagate) return
      win = conn.windows.get(win.parent)
    }
  },
  // GrabPointer
  26(conn, req, ownerEvents) {
    conn.pointerGrab = {
      window: conn._u32(4, req),
      eventMask: conn._u16(8, req),
      ownerEvents: ownerEvents !== 0
    }
    conn._reply(0, () => {}) // status Success
  },
  // UngrabPointer
  27(conn) { conn.pointerGrab = null },
  // GrabButton / UngrabButton（受理のみ）
  28() {}, 29() {},
  // ChangeActivePointerGrab
  30(conn, req) {
    if (conn.pointerGrab != null) conn.pointerGrab.eventMask = conn._u16(8, req)
  },
  // GrabKeyboard
  31(conn, req, ownerEvents) {
    conn.keyboardGrab = {
      window: conn._u32(4, req), ownerEvents: ownerEvents !== 0
    }
    conn._reply(0, () => {})
  },
  // UngrabKeyboard
  32(conn) { conn.keyboardGrab = null },
  // GrabKey / UngrabKey（受理のみ）
  33() {}, 34() {},
  // AllowEvents / GrabServer / UngrabServer（受理のみ）
  35() {}, 36() {}, 37() {},
  // QueryPointer
  38(conn, req) {
    const window = conn.windows.get(conn._u32(4, req))
    const rx = conn.compositor.pointerX
    const ry = conn.compositor.pointerY
    let child = 0
    let winX = rx
    let winY = ry
    if (window != null && !window.isRoot) {
      const pos = conn.absolutePos(window)
      winX = rx - pos.x
      winY = ry - pos.y
      const top = conn.topLevelOf(window)
      if (top != null && top.surface != null) {
        const { window: deepest } = conn.deepestAt(
          top, rx - top.surface.x, ry - top.surface.y)
        let w = deepest
        while (w != null && w.parent !== window.id && !w.isRoot) {
          w = conn.windows.get(w.parent)
        }
        if (w != null && w.parent === window.id) child = w.id
      }
    } else if (conn.pointerTop != null) {
      child = conn.pointerTop.id
    }
    conn._reply(1, (w) => {
      w.u32(8, ROOT_ID)
      w.u32(12, child)
      w.i16(16, rx)
      w.i16(18, ry)
      w.i16(20, winX)
      w.i16(22, winY)
      w.u16(24, conn._stateMask())
    })
  },
  // GetMotionEvents（空）
  39(conn) {
    conn._reply(0, (w) => w.u32(8, 0))
  },
  // TranslateCoordinates
  40(conn, req) {
    const src = conn.windows.get(conn._u32(4, req))
    const dst = conn.windows.get(conn._u32(8, req))
    const srcX = conn._i16(12, req)
    const srcY = conn._i16(14, req)
    const srcPos = src != null ? conn.absolutePos(src) : { x: 0, y: 0 }
    const dstPos = dst != null ? conn.absolutePos(dst) : { x: 0, y: 0 }
    const dx = srcPos.x + srcX - dstPos.x
    const dy = srcPos.y + srcY - dstPos.y
    let child = 0
    if (dst != null && !dst.isRoot) {
      const top = conn.topLevelOf(dst)
      if (top != null) {
        const topPos = conn.absolutePos(top)
        const { window: deepest } = conn.deepestAt(
          top, dstPos.x + dx - topPos.x, dstPos.y + dy - topPos.y)
        let w = deepest
        while (w != null && w.parent !== dst.id && !w.isRoot) {
          w = conn.windows.get(w.parent)
        }
        if (w != null && w.parent === dst.id) child = w.id
      }
    }
    conn._reply(1, (w) => {
      w.u32(8, child)
      w.i16(12, dx)
      w.i16(14, dy)
    })
  },
  // WarpPointer
  41(conn, req) {
    const dst = conn.windows.get(conn._u32(8, req))
    const dstX = conn._i16(20, req)
    const dstY = conn._i16(22, req)
    const pos = dst != null && !dst.isRoot
      ? conn.absolutePos(dst) : { x: 0, y: 0 }
    conn.compositor.pointerMotion(pos.x + dstX, pos.y + dstY)
  },
  // SetInputFocus
  42(conn, req, revertTo) {
    const focus = conn._u32(4, req)
    const old = conn.inputFocus > 1 ? conn.windows.get(conn.inputFocus) : null
    conn.inputFocus = focus
    conn.focusRevert = revertTo
    const next = focus > 1 ? conn.windows.get(focus) : null
    if (old != null && old !== next) conn._focusEvent(old, false)
    if (next != null) conn._focusEvent(next, true)
  },
  // GetInputFocus
  43(conn) {
    conn._reply(conn.focusRevert, (w) => w.u32(8, conn.inputFocus))
  },
  // QueryKeymap
  44(conn) {
    conn._reply(0, (w) => { w.buf.fill(0, 8, 40) }, 8)
  },
  // OpenFont
  45(conn, req) {
    const fid = conn._u32(4, req)
    const nameLen = conn._u16(8, req)
    const name = new TextDecoder().decode(req.subarray(12, 12 + nameLen))
    conn.fonts.set(fid, { name })
  },
  // CloseFont
  46(conn, req) { conn.fonts.delete(conn._u32(4, req)) },
  // QueryFont
  47(conn) {
    conn._reply(0, (w) => {
      // min/max-bounds（CHARINFO 12B）: left/right/width/ascent/descent
      for (const base of [8, 24]) {
        w.i16(base, 0); w.i16(base + 2, 8); w.i16(base + 4, 8)
        w.i16(base + 6, 10); w.i16(base + 8, 3)
      }
      w.u16(40, 32) // min-char-or-byte2
      w.u16(42, 126) // max-char-or-byte2
      w.u16(44, 32) // default-char
      w.u16(46, 0) // num-properties
      w.u8(48, 0) // draw-direction
      w.u8(49, 0); w.u8(50, 0); w.u8(51, 1) // min/max-byte1, all-exist
      w.i16(52, 10) // font-ascent
      w.i16(54, 3) // font-descent
      w.u32(56, 0) // num-properties（末尾）
    }, 28)
  },
  // QueryTextExtents
  48(conn, req) {
    const length = (req.length - 8) / 2
    conn._reply(0, (w) => {
      w.i16(8, 10); w.i16(10, 3) // font ascent/descent
      w.i16(12, 10); w.i16(14, 3) // overall ascent/descent
      w.i32(16, length * 8) // overall width
      w.i32(20, 0); w.i32(24, length * 8)
    })
  },
  // ListFonts
  49(conn, req) {
    const maxNames = conn._u16(4, req)
    const patternLen = conn._u16(6, req)
    const pattern = new TextDecoder().decode(req.subarray(8, 8 + patternLen))
    const names = (pattern === '*' || pattern.includes('fixed') ||
      pattern.includes('misc')) && maxNames > 0 ? ['fixed'] : []
    let extra = 0
    for (const name of names) extra += 1 + name.length
    conn._reply(0, (w) => {
      w.u16(8, names.length)
      let o = 32
      for (const name of names) {
        w.u8(o++, name.length)
        w.buf.set(new TextEncoder().encode(name), o)
        o += name.length
      }
    }, pad4(extra))
  },
  // ListFontsWithInfo（fixed 1件＋終端）
  50(conn, req) {
    const patternLen = conn._u16(6, req)
    const pattern = new TextDecoder().decode(req.subarray(8, 8 + patternLen))
    if (pattern === '*' || pattern.includes('fixed') || pattern.includes('misc')) {
      const name = new TextEncoder().encode('fixed')
      conn._reply(name.length, (w) => {
        for (const base of [8, 24]) {
          w.i16(base, 0); w.i16(base + 2, 8); w.i16(base + 4, 8)
          w.i16(base + 6, 10); w.i16(base + 8, 3)
        }
        w.u16(40, 32); w.u16(42, 126); w.u16(44, 32); w.u16(46, 0)
        w.u8(48, 0); w.u8(49, 0); w.u8(50, 0); w.u8(51, 1)
        w.i16(52, 10); w.i16(54, 3)
        w.u32(56, 0)
        w.buf.set(name, 60)
      }, 28 + pad4(name.length))
    }
    conn._reply(0, () => {}) // 終端（nameLength=0）
  },
  // SetFontPath / GetFontPath
  51() {},
  52(conn) { conn._reply(0, (w) => w.u16(8, 0)) },
  // CreatePixmap
  53(conn, req, depth) {
    const pid = conn._u32(4, req)
    const width = conn._u16(12, req)
    const height = conn._u16(14, req)
    conn.pixmaps.set(pid, {
      id: pid, x: 0, y: 0, width, height, depth, borderWidth: 0,
      backing: makeBacking(width, height)
    })
  },
  // FreePixmap
  54(conn, req) { conn.pixmaps.delete(conn._u32(4, req)) },
  // CreateGC
  55(conn, req) {
    const cid = conn._u32(4, req)
    const gc = {
      foreground: 0, background: 0xffffff, function: 3,
      lineWidth: 1, clipRects: null, clipX: 0, clipY: 0
    }
    applyGcValues(conn, gc, conn._u32(12, req), req, 16)
    conn.gcs.set(cid, gc)
  },
  // ChangeGC
  56(conn, req) {
    const gc = conn.gcs.get(conn._u32(4, req))
    if (gc != null) applyGcValues(conn, gc, conn._u32(8, req), req, 12)
  },
  // CopyGC
  57(conn, req) {
    const src = conn.gcs.get(conn._u32(4, req))
    const dst = conn.gcs.get(conn._u32(8, req))
    if (src != null && dst != null) {
      const mask = conn._u32(12, req)
      if (mask & 4) dst.foreground = src.foreground
      if (mask & 8) dst.background = src.background
      if (mask & 1) dst.function = src.function
      if (mask & 16) dst.lineWidth = src.lineWidth
    }
  },
  // SetDashes（受理のみ）
  58() {},
  // SetClipRectangles
  59(conn, req) {
    const gc = conn.gcs.get(conn._u32(4, req))
    if (gc == null) return
    gc.clipX = conn._i16(8, req)
    gc.clipY = conn._i16(10, req)
    gc.clipRects = []
    for (let o = 12; o + 8 <= req.length; o += 8) {
      gc.clipRects.push({
        x: conn._i16(o, req), y: conn._i16(o + 2, req),
        width: conn._u16(o + 4, req), height: conn._u16(o + 6, req)
      })
    }
  },
  // FreeGC
  60(conn, req) { conn.gcs.delete(conn._u32(4, req)) },
  // ClearArea
  61(conn, req, exposures) {
    const window = conn.windows.get(conn._u32(4, req))
    if (window == null) return
    const x = conn._i16(8, req)
    const y = conn._i16(10, req)
    let width = conn._u16(12, req)
    let height = conn._u16(14, req)
    if (width === 0) width = window.width - x
    if (height === 0) height = window.height - y
    fillRect(window, null, x, y, width, height,
      window.backgroundPixel ?? 0x000000)
    if (exposures) conn.expose(window)
    conn.touch(window)
  },
  // CopyArea
  62(conn, req) {
    const src = conn._drawable(conn._u32(4, req))
    const dst = conn._drawable(conn._u32(8, req))
    const gc = conn.gcs.get(conn._u32(12, req))
    if (src == null || dst == null) return
    const srcX = conn._i16(16, req)
    const srcY = conn._i16(18, req)
    const dstX = conn._i16(20, req)
    const dstY = conn._i16(22, req)
    const width = conn._u16(24, req)
    const height = conn._u16(26, req)
    // 重なり対策に一旦コピー
    const snapshot = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++) {
      const sy = srcY + y
      if (sy < 0 || sy >= src.height) continue
      for (let x = 0; x < width; x++) {
        const sx = srcX + x
        if (sx < 0 || sx >= src.width) continue
        const s = (sy * src.width + sx) * 4
        snapshot.set(src.backing.pixels.subarray(s, s + 4), (y * width + x) * 4)
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!inClip(gc, dstX + x, dstY + y)) continue
        putPixel(dst, dstX + x, dstY + y,
          snapshot.subarray((y * width + x) * 4, (y * width + x) * 4 + 4))
      }
    }
    conn.touch(dst)
  },
  // CopyPlane（1bit 面を fg/bg で展開）
  63(conn, req) {
    const src = conn._drawable(conn._u32(4, req))
    const dst = conn._drawable(conn._u32(8, req))
    const gc = conn.gcs.get(conn._u32(12, req))
    if (src == null || dst == null) return
    const srcX = conn._i16(16, req)
    const srcY = conn._i16(18, req)
    const dstX = conn._i16(20, req)
    const dstY = conn._i16(22, req)
    const width = conn._u16(24, req)
    const height = conn._u16(26, req)
    const fg = gc?.foreground ?? 0
    const bg = gc?.background ?? 0xffffff
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const sx = srcX + x
        const sy = srcY + y
        let on = false
        if (sx >= 0 && sy >= 0 && sx < src.width && sy < src.height) {
          on = src.backing.pixels[(sy * src.width + sx) * 4] !== 0
        }
        if (inClip(gc, dstX + x, dstY + y)) {
          fillRect(dst, null, dstX + x, dstY + y, 1, 1, on ? fg : bg)
        }
      }
    }
    conn.touch(dst)
  },
  // PolyPoint
  64(conn, req, coordMode) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    let x = 0
    let y = 0
    for (let o = 12; o + 4 <= req.length; o += 4) {
      const px = conn._i16(o, req)
      const py = conn._i16(o + 2, req)
      if (coordMode === 1) { x += px; y += py } else { x = px; y = py }
      if (inClip(gc, x, y)) {
        fillRect(drawable, gc, x, y, 1, 1, gc?.foreground ?? 0)
      }
    }
    conn.touch(drawable)
  },
  // PolyLine
  65(conn, req, coordMode) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    const points = []
    let x = 0
    let y = 0
    for (let o = 12; o + 4 <= req.length; o += 4) {
      const px = conn._i16(o, req)
      const py = conn._i16(o + 2, req)
      if (coordMode === 1) { x += px; y += py } else { x = px; y = py }
      points.push([x, y])
    }
    for (let i = 1; i < points.length; i++) {
      drawLine(drawable, gc, points[i - 1][0], points[i - 1][1],
        points[i][0], points[i][1])
    }
    conn.touch(drawable)
  },
  // PolySegment
  66(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    for (let o = 12; o + 8 <= req.length; o += 8) {
      drawLine(drawable, gc,
        conn._i16(o, req), conn._i16(o + 2, req),
        conn._i16(o + 4, req), conn._i16(o + 6, req))
    }
    conn.touch(drawable)
  },
  // PolyRectangle
  67(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    for (let o = 12; o + 8 <= req.length; o += 8) {
      const x = conn._i16(o, req)
      const y = conn._i16(o + 2, req)
      const width = conn._u16(o + 4, req)
      const height = conn._u16(o + 6, req)
      const fg = gc?.foreground ?? 0
      fillRect(drawable, gc, x, y, width + 1, 1, fg)
      fillRect(drawable, gc, x, y + height, width + 1, 1, fg)
      fillRect(drawable, gc, x, y, 1, height + 1, fg)
      fillRect(drawable, gc, x + width, y, 1, height + 1, fg)
    }
    conn.touch(drawable)
  },
  // PolyArc（輪郭のみ近似）
  68(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    for (let o = 12; o + 12 <= req.length; o += 12) {
      drawArc(drawable, gc, conn._i16(o, req), conn._i16(o + 2, req),
        conn._u16(o + 4, req), conn._u16(o + 6, req), false)
    }
    conn.touch(drawable)
  },
  // FillPoly
  69(conn, req, coordMode) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    const points = []
    let x = 0
    let y = 0
    for (let o = 16; o + 4 <= req.length; o += 4) {
      const px = conn._i16(o, req)
      const py = conn._i16(o + 2, req)
      if (coordMode === 1) { x += px; y += py } else { x = px; y = py }
      points.push([x, y])
    }
    if (points.length >= 3) {
      const ys = points.map((p) => p[1])
      const minY = Math.min(...ys)
      const maxY = Math.max(...ys)
      for (let yy = minY; yy <= maxY; yy++) {
        const xs = []
        for (let i = 0; i < points.length; i++) {
          const [x1, y1] = points[i]
          const [x2, y2] = points[(i + 1) % points.length]
          if ((y1 <= yy && y2 > yy) || (y2 <= yy && y1 > yy)) {
            xs.push(x1 + (yy - y1) * (x2 - x1) / (y2 - y1))
          }
        }
        xs.sort((a, b) => a - b)
        for (let i = 0; i + 1 < xs.length; i += 2) {
          fillRect(drawable, gc, Math.round(xs[i]), yy,
            Math.round(xs[i + 1]) - Math.round(xs[i]) + 1, 1,
            gc?.foreground ?? 0)
        }
      }
    }
    conn.touch(drawable)
  },
  // PolyFillRectangle
  70(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    for (let o = 12; o + 8 <= req.length; o += 8) {
      fillRect(drawable, gc,
        conn._i16(o, req), conn._i16(o + 2, req),
        conn._u16(o + 4, req), conn._u16(o + 6, req),
        gc?.foreground ?? 0)
    }
    conn.touch(drawable)
  },
  // PolyFillArc
  71(conn, req) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    for (let o = 12; o + 12 <= req.length; o += 12) {
      drawArc(drawable, gc, conn._i16(o, req), conn._i16(o + 2, req),
        conn._u16(o + 4, req), conn._u16(o + 6, req), true)
    }
    conn.touch(drawable)
  },
  // PutImage
  72(conn, req, format) {
    const drawable = conn._drawable(conn._u32(4, req))
    const gc = conn.gcs.get(conn._u32(8, req))
    if (drawable == null) return
    const width = conn._u16(12, req)
    const height = conn._u16(14, req)
    const dstX = conn._i16(16, req)
    const dstY = conn._i16(18, req)
    const depth = req[21]
    if (format === 0 || format === 1) { // XYBitmap / XYPixmap
      putXyImage(conn, drawable, gc, format, depth, width, height,
        dstX, dstY, req, 24, req[20])
      conn.touch(drawable)
      return
    }
    if (format !== 2 || (depth !== 24 && depth !== 32)) {
      conn.shim.unsupported.push(`PutImage format=${format} depth=${depth}`)
      return
    }
    const stride = pad4(width * 4)
    for (let y = 0; y < height; y++) {
      const dy = dstY + y
      if (dy < 0 || dy >= drawable.height) continue
      for (let x = 0; x < width; x++) {
        const dx = dstX + x
        if (dx < 0 || dx >= drawable.width) continue
        if (!inClip(gc, dx, dy)) continue
        const src = 24 + y * stride + x * 4
        const dst = (dy * drawable.width + dx) * 4
        drawable.backing.pixels[dst] = req[src + 2]
        drawable.backing.pixels[dst + 1] = req[src + 1]
        drawable.backing.pixels[dst + 2] = req[src]
        drawable.backing.pixels[dst + 3] = depth === 32 ? req[src + 3] : 255
      }
    }
    conn.touch(drawable)
  },
  // GetImage
  73(conn, req, format) {
    const drawable = conn._drawable(conn._u32(4, req))
    const x = conn._i16(8, req)
    const y = conn._i16(10, req)
    const width = conn._u16(12, req)
    const height = conn._u16(14, req)
    const stride = pad4(width * 4)
    const dataLength = format === 2 ? stride * height : 0
    conn._reply(drawable?.depth ?? 24, (w) => {
      w.u32(8, ROOT_VISUAL)
      if (format !== 2 || drawable == null) return
      for (let yy = 0; yy < height; yy++) {
        for (let xx = 0; xx < width; xx++) {
          const sx = x + xx
          const sy = y + yy
          const dst = 32 + yy * stride + xx * 4
          if (sx < 0 || sy < 0 || sx >= drawable.width || sy >= drawable.height) {
            continue
          }
          const src = (sy * drawable.width + sx) * 4
          w.buf[dst] = drawable.backing.pixels[src + 2]
          w.buf[dst + 1] = drawable.backing.pixels[src + 1]
          w.buf[dst + 2] = drawable.backing.pixels[src]
          w.buf[dst + 3] = drawable.backing.pixels[src + 3]
        }
      }
    }, dataLength)
  },
  // PolyText8 / PolyText16 / ImageText8 / ImageText16
  // 内蔵 8x13 ビットマップフォント（ASCII）で実描画する。
  74(conn, req) { drawTextPlaceholder(conn, req, 74) },
  75(conn, req) { drawTextPlaceholder(conn, req, 75) },
  76(conn, req) { drawTextPlaceholder(conn, req, 76) },
  77(conn, req) { drawTextPlaceholder(conn, req, 77) },
  // CreateColormap / FreeColormap / CopyColormapAndFree
  78() {}, 79() {}, 80() {},
  // InstallColormap / UninstallColormap（受理のみ）
  81() {}, 82() {},
  // ListInstalledColormaps
  83(conn) {
    conn._reply(0, (w) => {
      w.u16(8, 1)
      w.u32(32, DEFAULT_COLORMAP)
    }, 4)
  },
  // AllocColor
  84(conn, req) {
    const r = conn._u16(8, req)
    const g = conn._u16(10, req)
    const b = conn._u16(12, req)
    conn._reply(0, (w) => {
      w.u16(8, r); w.u16(10, g); w.u16(12, b)
      w.u32(16, ((r >> 8) << 16) | ((g >> 8) << 8) | (b >> 8))
    })
  },
  // AllocNamedColor
  85(conn, req) {
    const nameLen = conn._u16(8, req)
    const name = new TextDecoder().decode(req.subarray(12, 12 + nameLen))
      .toLowerCase()
    const rgb = NAMED_COLORS[name] ?? [0, 0, 0]
    conn._reply(0, (w) => {
      w.u32(8, (rgb[0] << 16) | (rgb[1] << 8) | rgb[2])
      w.u16(12, rgb[0] * 257); w.u16(14, rgb[1] * 257); w.u16(16, rgb[2] * 257)
      w.u16(18, rgb[0] * 257); w.u16(20, rgb[1] * 257); w.u16(22, rgb[2] * 257)
    })
  },
  // AllocColorCells / AllocColorPlanes（失敗として空を返す）
  86(conn) { conn._reply(0, (w) => { w.u16(8, 0); w.u16(10, 0) }) },
  87(conn) {
    conn._reply(0, (w) => {
      w.u16(8, 0); w.u32(12, 0); w.u32(16, 0); w.u32(20, 0)
    })
  },
  // FreeColors / StoreColors / StoreNamedColor（受理のみ）
  88() {}, 89() {}, 90() {},
  // QueryColors
  91(conn, req) {
    const count = (req.length - 8) / 4
    conn._reply(0, (w) => {
      w.u16(8, count)
      for (let i = 0; i < count; i++) {
        const pixel = conn._u32(8 + i * 4, req)
        w.u16(32 + i * 8, ((pixel >> 16) & 0xff) * 257)
        w.u16(34 + i * 8, ((pixel >> 8) & 0xff) * 257)
        w.u16(36 + i * 8, (pixel & 0xff) * 257)
      }
    }, count * 8)
  },
  // LookupColor
  92(conn, req) {
    const nameLen = conn._u16(8, req)
    const name = new TextDecoder().decode(req.subarray(12, 12 + nameLen))
      .toLowerCase()
    const rgb = NAMED_COLORS[name] ?? [0, 0, 0]
    conn._reply(0, (w) => {
      w.u16(8, rgb[0] * 257); w.u16(10, rgb[1] * 257); w.u16(12, rgb[2] * 257)
      w.u16(14, rgb[0] * 257); w.u16(16, rgb[1] * 257); w.u16(18, rgb[2] * 257)
    })
  },
  // CreateCursor / CreateGlyphCursor / FreeCursor / RecolorCursor
  93() {}, 94() {}, 95() {}, 96() {},
  // QueryBestSize
  97(conn, req) {
    conn._reply(0, (w) => {
      w.u16(8, conn._u16(8, req))
      w.u16(10, conn._u16(10, req))
    })
  },
  // QueryExtension
  98(conn, req) {
    const nameLen = conn._u16(4, req)
    const name = new TextDecoder().decode(req.subarray(8, 8 + nameLen))
    const ext = EXTENSIONS[name]
    conn._reply(0, (w) => {
      w.u8(8, ext != null ? 1 : 0)
      w.u8(9, ext?.opcode ?? 0)
      w.u8(10, ext?.firstEvent ?? 0)
      w.u8(11, ext?.firstError ?? 0)
    })
  },
  // ListExtensions
  99(conn) {
    const names = Object.keys(EXTENSIONS)
    let extra = 0
    for (const name of names) extra += 1 + name.length
    conn._reply(names.length, (w) => {
      let o = 32
      for (const name of names) {
        w.u8(o++, name.length)
        w.buf.set(new TextEncoder().encode(name), o)
        o += name.length
      }
    }, pad4(extra))
  },
  // ChangeKeyboardMapping
  100(conn, req, keycodeCount) {
    conn._event(34, (w) => { // MappingNotify
      w.u8(1, 0) // request Keyboard
      w.u8(4, req[4]) // first-keycode
      w.u8(5, keycodeCount)
    })
  },
  // GetKeyboardMapping
  101(conn, req) {
    // 実クライアント実測で判明: first-keycode は byte4（byte1 は未使用）。
    // dispatch の第3引数（data byte）を使うと keysym がずれる
    const firstKeycode = req[4]
    const count = req[5]
    conn._reply(2, (w) => {
      for (let i = 0; i < count; i++) {
        const evdev = firstKeycode + i - 8
        const ks = KEYSYMS[evdev] ?? 0
        w.u32(32 + i * 8, ks)
        w.u32(36 + i * 8,
          ks >= 0x61 && ks <= 0x7a ? ks - 0x20 : ks)
      }
    }, count * 8)
  },
  // ChangeKeyboardControl（受理のみ）
  102() {},
  // GetKeyboardControl
  103(conn) {
    conn._reply(1, (w) => {
      w.u32(8, 0) // led-mask
      w.u8(12, 0) // key-click-percent
      w.u8(13, 50) // bell-percent
      w.u16(14, 400) // bell-pitch
      w.u16(16, 100) // bell-duration
      w.buf.fill(0xff, 20, 52) // auto-repeats
    }, 20)
  },
  // Bell / ChangePointerControl（受理のみ）
  104() {}, 105() {},
  // GetPointerControl
  106(conn) {
    conn._reply(0, (w) => {
      w.u16(8, 2); w.u16(10, 1); w.u16(12, 4)
    })
  },
  // SetScreenSaver（受理）/ GetScreenSaver
  107() {},
  108(conn) {
    conn._reply(0, (w) => {
      w.u16(8, 600); w.u16(10, 600); w.u8(12, 1); w.u8(13, 0)
    })
  },
  // ChangeHosts / ListHosts / SetAccessControl
  109() {},
  110(conn) { conn._reply(1, (w) => w.u16(8, 0)) },
  111() {},
  // SetCloseDownMode / KillClient / RotateProperties / ForceScreenSaver
  112() {}, 113() {}, 114() {}, 115() {},
  // SetPointerMapping
  116(conn) { conn._reply(0, () => {}) }, // status Success
  // GetPointerMapping
  117(conn) {
    const map = [1, 2, 3, 4, 5]
    conn._reply(map.length, (w) => w.buf.set(map, 32), pad4(map.length))
  },
  // SetModifierMapping
  118(conn) { conn._reply(0, () => {}) },
  // GetModifierMapping
  119(conn) {
    const per = 2
    // Shift, Lock, Control, Mod1..Mod5 の keycode
    const map = [50, 62, 66, 0, 37, 105, 64, 108, 77, 0, 0, 0, 133, 134, 92, 0]
    conn._reply(per, (w) => w.buf.set(map, 32), 8 * per)
  },
  // NoOperation
  127() {}
}

const NAMED_COLORS = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0],
  green: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0],
  cyan: [0, 255, 255], magenta: [255, 0, 255], gray: [190, 190, 190],
  grey: [190, 190, 190], orange: [255, 165, 0], purple: [128, 0, 128],
  brown: [165, 42, 42], pink: [255, 192, 203]
}

function applyGcValues(conn, gc, mask, req, offset) {
  let o = offset
  for (let bit = 0; bit < 23; bit++) {
    if (!(mask & (1 << bit))) continue
    const value = conn._u32(o, req)
    o += 4
    if (bit === 0) gc.function = value
    if (bit === 2) gc.foreground = value
    if (bit === 3) gc.background = value
    if (bit === 4) gc.lineWidth = value
    if (bit === 17) gc.clipX = value << 16 >> 16
    if (bit === 18) gc.clipY = value << 16 >> 16
    if (bit === 19 && value === 0) gc.clipRects = null
  }
}

function inClip(gc, x, y) {
  if (gc?.clipRects == null) return true
  return gc.clipRects.some((r) =>
    x >= r.x + gc.clipX && x < r.x + gc.clipX + r.width &&
    y >= r.y + gc.clipY && y < r.y + gc.clipY + r.height)
}

function putPixel(drawable, x, y, rgba) {
  if (x < 0 || y < 0 || x >= drawable.width || y >= drawable.height) return
  drawable.backing.pixels.set(rgba, (y * drawable.width + x) * 4)
}

function fillRect(drawable, gc, x, y, width, height, pixel) {
  const r = (pixel >> 16) & 0xff
  const g = (pixel >> 8) & 0xff
  const b = pixel & 0xff
  const xor = gc?.function === 6 // GXxor
  for (let yy = Math.max(0, y); yy < Math.min(drawable.height, y + height); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(drawable.width, x + width); xx++) {
      if (!inClip(gc, xx, yy)) continue
      const p = (yy * drawable.width + xx) * 4
      if (xor) {
        drawable.backing.pixels[p] ^= r
        drawable.backing.pixels[p + 1] ^= g
        drawable.backing.pixels[p + 2] ^= b
      } else {
        drawable.backing.pixels[p] = r
        drawable.backing.pixels[p + 1] = g
        drawable.backing.pixels[p + 2] = b
      }
      drawable.backing.pixels[p + 3] = 255
    }
  }
}

function drawLine(drawable, gc, x1, y1, x2, y2) {
  const dx = Math.abs(x2 - x1)
  const dy = -Math.abs(y2 - y1)
  const sx = x1 < x2 ? 1 : -1
  const sy = y1 < y2 ? 1 : -1
  let err = dx + dy
  let x = x1
  let y = y1
  for (;;) {
    if (inClip(gc, x, y)) {
      fillRect(drawable, gc, x, y, 1, 1, gc?.foreground ?? 0)
    }
    if (x === x2 && y === y2) break
    const e2 = 2 * err
    if (e2 >= dy) { err += dy; x += sx }
    if (e2 <= dx) { err += dx; y += sy }
  }
}

function drawArc(drawable, gc, x, y, width, height, filled) {
  const cx = x + width / 2
  const cy = y + height / 2
  const rx = width / 2
  const ry = height / 2
  if (rx <= 0 || ry <= 0) return
  for (let yy = Math.floor(y); yy <= y + height; yy++) {
    for (let xx = Math.floor(x); xx <= x + width; xx++) {
      const v = ((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2
      const on = filled ? v <= 1 : v <= 1 && v >= 0.85
      if (on && inClip(gc, xx, yy)) {
        fillRect(drawable, gc, xx, yy, 1, 1, gc?.foreground ?? 0)
      }
    }
  }
}

function drawGlyph(drawable, gc, code, cx, baselineY) {
  if (code < 32 || code > 126) code = 63 // '?'
  const base = (code - 32) * (FONT_ASCENT + FONT_DESCENT)
  for (let row = 0; row < FONT_ASCENT + FONT_DESCENT; row++) {
    const bits = FONT_8X13[base + row]
    if (bits === 0) continue
    for (let col = 0; col < FONT_WIDTH; col++) {
      if (bits & (0x80 >> col)) {
        const px = cx + col
        const py = baselineY - FONT_ASCENT + row
        if (inClip(gc, px, py)) {
          fillRect(drawable, gc, px, py, 1, 1, gc?.foreground ?? 0)
        }
      }
    }
  }
}

function drawTextPlaceholder(conn, req, opcode) {
  const drawable = conn._drawable(conn._u32(4, req))
  const gc = conn.gcs.get(conn._u32(8, req))
  if (drawable == null) return
  let x = conn._i16(12, req)
  const y = conn._i16(14, req)
  const drawCodes = (codes, image) => {
    if (image) {
      fillRect(drawable, gc, x, y - FONT_ASCENT,
        codes.length * FONT_WIDTH, FONT_ASCENT + FONT_DESCENT,
        gc?.background ?? 0xffffff)
    }
    for (const code of codes) {
      drawGlyph(drawable, gc, code, x, y)
      x += FONT_WIDTH
    }
  }
  if (opcode === 76 || opcode === 77) { // ImageText8 / 16
    const length = req[1]
    const codes = []
    for (let i = 0; i < length; i++) {
      codes.push(opcode === 76 ? req[16 + i] : conn._u16(16 + i * 2, req))
    }
    drawCodes(codes, true)
  } else { // PolyText8 / 16: text item 列（len, delta, 文字列）
    let o = 16
    while (o < req.length) {
      const len = req[o]
      if (len === 255) { o += 5; continue } // フォント変更（単一フォントのため無視）
      if (len === 0) break
      const delta = req[o + 1] << 24 >> 24
      x += delta
      const codes = []
      if (opcode === 74) {
        for (let i = 0; i < len; i++) codes.push(req[o + 2 + i])
        o += 2 + len
      } else {
        for (let i = 0; i < len; i++) codes.push(conn._u16(o + 2 + i * 2, req))
        o += 2 + len * 2
      }
      drawCodes(codes, false)
    }
  }
  conn.touch(drawable)
}


/** XYBitmap/XYpixmap 形式のプレーン列を drawable へ描く。
 * data はプレーンごとに pad4(stride) バイト行が height 行並ぶ。
 * XYBitmap(depth1): bit=1 で fg、0 で bg（GC function は通常のみ）。
 * XYPixmap: プレーン p の bit がピクセル値の bit p。 */
function putXyImage(conn, drawable, gc, format, depth, width, height,
  dstX, dstY, data, dataOffset, leftPad = 0) {
  const stride = pad4(Math.ceil((width + leftPad) / 8))
  const planes = format === 0 ? 1 : depth
  for (let y = 0; y < height; y++) {
    const dy = dstY + y
    if (dy < 0 || dy >= drawable.height) continue
    for (let x = 0; x < width; x++) {
      const dx = dstX + x
      if (dx < 0 || dx >= drawable.width) continue
      if (!inClip(gc, dx, dy)) continue
      const bitIndex = x + leftPad
      const byteInRow = bitIndex >> 3
      const bit = 0x80 >> (bitIndex & 7) // bitmap bit order MSB 前提の近似
      let value = 0
      for (let plane = 0; plane < planes; plane++) {
        const at = dataOffset + plane * stride * height +
          y * stride + byteInRow
        if (at < data.length && (data[at] & bit)) value |= 1 << plane
      }
      const pixel = format === 0
        ? (value ? (gc?.foreground ?? 0xffffff) : (gc?.background ?? 0))
        : value
      const dst = (dy * drawable.width + dx) * 4
      drawable.backing.pixels[dst] = (pixel >> 16) & 0xff
      drawable.backing.pixels[dst + 1] = (pixel >> 8) & 0xff
      drawable.backing.pixels[dst + 2] = pixel & 0xff
      drawable.backing.pixels[dst + 3] = 255
    }
  }
}

// --- XRender 最小 ---

function gradientColor(stops, t) {
  if (stops.length === 0) return [0, 0, 0, 0]
  const clamped = Math.max(0, Math.min(1, t))
  if (clamped <= stops[0].pos) return stops[0].color
  for (let i = 1; i < stops.length; i++) {
    if (clamped <= stops[i].pos) {
      const span = stops[i].pos - stops[i - 1].pos
      const f = span > 0 ? (clamped - stops[i - 1].pos) / span : 1
      return stops[i - 1].color.map(
        (c, ch) => c + (stops[i].color[ch] - c) * f)
    }
  }
  return stops[stops.length - 1].color
}

function picturePixel(conn, picture, x, y) {
  // 戻り値: premultiplied [r,g,b,a] 0..1
  if (picture == null) return [0, 0, 0, 0]
  if (picture.transform != null && picture.solidColor == null) {
    // SetPictureTransform: dst 座標 (x,y) を逆変換して src 座標へ
    const m = picture.transform
    const det = m[0] * m[4] - m[1] * m[3]
    if (det !== 0) {
      const px = x - m[2]
      const py = y - m[5]
      x = Math.floor((m[4] * px - m[1] * py) / det)
      y = Math.floor((-m[3] * px + m[0] * py) / det)
    }
  }
  if (picture.solidColor != null) return picture.solidColor
  if (picture.gradient != null) {
    const g = picture.gradient
    let t = 0
    if (g.type === 'linear') {
      const dx = g.p2[0] - g.p1[0]
      const dy = g.p2[1] - g.p1[1]
      const len2 = dx * dx + dy * dy
      t = len2 > 0 ? ((x - g.p1[0]) * dx + (y - g.p1[1]) * dy) / len2 : 0
    } else if (g.type === 'radial') {
      const dist = Math.hypot(x - g.outer[0], y - g.outer[1])
      const span = g.outerRadius - g.innerRadius
      t = span !== 0 ? (dist - g.innerRadius) / span : 0
    } else { // conical
      let angle = Math.atan2(y - g.center[1], x - g.center[0]) *
        180 / Math.PI - g.angle
      angle = ((angle % 360) + 360) % 360
      t = angle / 360
    }
    return gradientColor(g.stops, t)
  }
  const drawable = picture._maskDrawable ?? conn._drawable(picture.drawable)
  if (drawable == null) return [0, 0, 0, 0]
  let sx = x
  let sy = y
  if (picture.repeat === 1) { // RepeatNormal
    sx = ((x % drawable.width) + drawable.width) % drawable.width
    sy = ((y % drawable.height) + drawable.height) % drawable.height
  } else if (x < 0 || y < 0 || x >= drawable.width || y >= drawable.height) {
    return [0, 0, 0, 0]
  }
  const p = (sy * drawable.width + sx) * 4
  const format = PICT_FORMATS.find((f) => f.id === picture.format)
  const a = format != null && format.aMask === 0
    ? 1 : drawable.backing.pixels[p + 3] / 255
  if (format != null && format.rMask === 0) {
    // A8/A1: アルファのみ
    const alpha = drawable.backing.pixels[p + 3] / 255
    return [0, 0, 0, alpha]
  }
  return [
    drawable.backing.pixels[p] / 255 * a,
    drawable.backing.pixels[p + 1] / 255 * a,
    drawable.backing.pixels[p + 2] / 255 * a,
    a
  ]
}

// Porter-Duff 演算子: [srcFactor, dstFactor]（premultiplied 前提）
function porterDuffFactors(op, sa, da) {
  switch (op) {
    case 0: return [0, 0] // Clear
    case 1: return [1, 0] // Src
    case 2: return [0, 1] // Dst
    case 3: return [1, 1 - sa] // Over
    case 4: return [1 - da, 1] // OverReverse
    case 5: return [da, 0] // In
    case 6: return [0, sa] // InReverse
    case 7: return [1 - da, 0] // Out
    case 8: return [0, 1 - sa] // OutReverse
    case 9: return [da, 1 - sa] // Atop
    case 10: return [1 - da, sa] // AtopReverse
    case 11: return [1 - da, 1 - sa] // Xor
    case 12: return [1, 1] // Add
    case 13: return [Math.min(1, (1 - da) / Math.max(sa, 1e-9)), 1] // Saturate
    default: return [1, 1 - sa]
  }
}

function compositePixels(conn, op, srcPic, maskPic, dstPic,
  srcX, srcY, maskX, maskY, dstX, dstY, width, height) {
  const dst = conn._drawable(dstPic?.drawable)
  if (dst == null) return
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = dstX + x
      const dy = dstY + y
      if (dx < 0 || dy < 0 || dx >= dst.width || dy >= dst.height) continue
      if (dstPic.clipRects != null &&
          !dstPic.clipRects.some((r) =>
            dx >= r.x + dstPic.clipX && dx < r.x + dstPic.clipX + r.width &&
            dy >= r.y + dstPic.clipY && dy < r.y + dstPic.clipY + r.height)) {
        continue
      }
      let [sr, sg, sb, sa] = picturePixel(conn, srcPic, srcX + x, srcY + y)
      if (maskPic != null) {
        const ma = picturePixel(conn, maskPic, maskX + x, maskY + y)[3]
        sr *= ma; sg *= ma; sb *= ma; sa *= ma
      }
      const p = (dy * dst.width + dx) * 4
      const da = dst.backing.pixels[p + 3] / 255
      const dr = dst.backing.pixels[p] / 255 * da
      const dg = dst.backing.pixels[p + 1] / 255 * da
      const db = dst.backing.pixels[p + 2] / 255 * da
      const [fs, fd] = porterDuffFactors(op, sa, da)
      const oa = Math.min(1, sa * fs + da * fd)
      const orr = sr * fs + dr * fd
      const og = sg * fs + dg * fd
      const ob = sb * fs + db * fd
      if (oa > 0) {
        dst.backing.pixels[p] = Math.round(orr / oa * 255)
        dst.backing.pixels[p + 1] = Math.round(og / oa * 255)
        dst.backing.pixels[p + 2] = Math.round(ob / oa * 255)
      } else {
        dst.backing.pixels[p] = 0
        dst.backing.pixels[p + 1] = 0
        dst.backing.pixels[p + 2] = 0
      }
      dst.backing.pixels[p + 3] = Math.round(oa * 255)
    }
  }
  conn.touch(dst)
}

function applyPictureValues(conn, picture, mask, req, offset) {
  let o = offset
  for (let bit = 0; bit < 13; bit++) {
    if (!(mask & (1 << bit))) continue
    const value = conn._u32(o, req)
    o += 4
    if (bit === 0) picture.repeat = value
    if (bit === 1) picture.alphaMap = value
    if (bit === 6 && value === 0) picture.clipRects = null
    if (bit === 11) picture.componentAlpha = value !== 0
  }
}

let nextMaskId = -1
function makeAlphaMask(width, height) {
  return {
    id: nextMaskId--, x: 0, y: 0, width, height, depth: 8,
    borderWidth: 0, backing: makeBacking(width, height)
  }
}

/** Trapezoids/Triangles をアルファマスクへラスタライズして合成する。 */
function rasterizeShapes(conn, op, srcPic, dstPic, srcX, srcY, shapes) {
  const dst = conn._drawable(dstPic?.drawable)
  if (dst == null || shapes.length === 0) return
  const bounds = []
  for (const shape of shapes) {
    if (shape.triangle != null) {
      const xs = shape.triangle.map((pt) => pt[0])
      const ys = shape.triangle.map((pt) => pt[1])
      bounds.push([Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)),
        Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))])
    } else {
      const t = shape.trapezoid
      const xs = [...t.left, ...t.right].map((pt) => pt[0])
      bounds.push([Math.floor(Math.min(...xs)), Math.floor(t.top),
        Math.ceil(Math.max(...xs)), Math.ceil(t.bottom)])
    }
  }
  const minX = Math.max(0, Math.min(...bounds.map((b) => b[0])))
  const minY = Math.max(0, Math.min(...bounds.map((b) => b[1])))
  const maxX = Math.min(dst.width, Math.max(...bounds.map((b) => b[2])))
  const maxY = Math.min(dst.height, Math.max(...bounds.map((b) => b[3])))
  if (maxX <= minX || maxY <= minY) return
  const mask = makeAlphaMask(maxX - minX, maxY - minY)
  const inside = (shape, px, py) => {
    if (shape.triangle != null) {
      const [a, b, c] = shape.triangle
      const sign = (p, q, r) =>
        (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1])
      const d1 = sign([px, py], a, b)
      const d2 = sign([px, py], b, c)
      const d3 = sign([px, py], c, a)
      const neg = d1 < 0 || d2 < 0 || d3 < 0
      const pos = d1 > 0 || d2 > 0 || d3 > 0
      return !(neg && pos)
    }
    const t = shape.trapezoid
    if (py < t.top || py > t.bottom) return false
    const xAt = (line) => {
      const [[x1, y1], [x2, y2]] = line
      if (y2 === y1) return x1
      return x1 + (py - y1) * (x2 - x1) / (y2 - y1)
    }
    const xl = xAt(t.left)
    const xr = xAt(t.right)
    return px >= Math.min(xl, xr) && px <= Math.max(xl, xr)
  }
  // 4x4 スーパーサンプリングでカバレッジを取る
  for (let y = minY; y < maxY; y++) {
    for (let x = minX; x < maxX; x++) {
      let covered = 0
      for (const shape of shapes) {
        let count = 0
        for (let sy = 0; sy < 4; sy++) {
          for (let sx = 0; sx < 4; sx++) {
            if (inside(shape, x + (sx + 0.5) / 4, y + (sy + 0.5) / 4)) count++
          }
        }
        covered = Math.max(covered, count / 16)
      }
      if (covered > 0) {
        mask.backing.pixels[((y - minY) * mask.width + (x - minX)) * 4 + 3] =
          Math.round(covered * 255)
      }
    }
  }
  compositePixels(conn, op, srcPic,
    { drawable: mask.id, format: 0x1002, repeat: 0, clipRects: null,
      _maskDrawable: mask },
    dstPic, srcX + minX, srcY + minY, 0, 0, minX, minY,
    mask.width, mask.height)
}

function renderRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => {
        w.u32(8, 0) // major
        w.u32(12, 11) // minor
      })
      return
    case 1: { // QueryPictFormats
      // formats(28B each) + screens: numDepths(4) + depths:
      // depth(1)+pad(3)+numVisuals(4) + visuals(visual4+format4)
      // + subpixel(4)
      const depths = [
        { depth: 32, visuals: [] },
        { depth: 24, visuals: [{ visual: ROOT_VISUAL, format: 0x1001 }] },
        { depth: 8, visuals: [] },
        { depth: 1, visuals: [] }
      ]
      let extra = PICT_FORMATS.length * 28 + 4
      for (const d of depths) extra += 8 + d.visuals.length * 8
      extra += 4 // subpixel
      conn._reply(0, (w) => {
        w.u32(8, PICT_FORMATS.length)
        w.u32(12, 1) // numScreens
        w.u32(16, depths.length)
        w.u32(20, 1) // numVisuals
        w.u32(24, 1) // numSubpixel
        let o = 32
        for (const f of PICT_FORMATS) {
          w.u32(o, f.id); o += 4
          w.u8(o, f.type); w.u8(o + 1, f.depth); o += 4
          w.u16(o, f.rShift); w.u16(o + 2, f.rMask); o += 4
          w.u16(o, f.gShift); w.u16(o + 2, f.gMask); o += 4
          w.u16(o, f.bShift); w.u16(o + 2, f.bMask); o += 4
          w.u16(o, f.aShift); w.u16(o + 2, f.aMask); o += 4
          w.u32(o, 0); o += 4 // colormap
        }
        w.u32(o, depths.length); o += 4
        for (const d of depths) {
          w.u8(o, d.depth); o += 4
          w.u32(o, d.visuals.length); o += 4
          for (const v of d.visuals) {
            w.u32(o, v.visual); o += 4
            w.u32(o, v.format); o += 4
          }
        }
        w.u32(o, 0) // subpixel Unknown
      }, extra)
      return
    }
    case 2: // QueryPictIndexValues（空）
      conn._reply(0, (w) => w.u32(8, 0))
      return
    case 4: { // CreatePicture
      const pid = conn._u32(4, req)
      const picture = {
        drawable: conn._u32(8, req), format: conn._u32(12, req),
        repeat: 0, alphaMap: 0, clipRects: null, clipX: 0, clipY: 0,
        componentAlpha: false, solidColor: null
      }
      applyPictureValues(conn, picture, conn._u32(16, req), req, 20)
      conn.pictures.set(pid, picture)
      return
    }
    case 5: { // ChangePicture
      const picture = conn.pictures.get(conn._u32(4, req))
      if (picture != null) {
        applyPictureValues(conn, picture, conn._u32(8, req), req, 12)
      }
      return
    }
    case 6: { // SetPictureClipRectangles
      const picture = conn.pictures.get(conn._u32(4, req))
      if (picture == null) return
      picture.clipX = conn._i16(8, req)
      picture.clipY = conn._i16(10, req)
      picture.clipRects = []
      for (let o = 12; o + 8 <= req.length; o += 8) {
        picture.clipRects.push({
          x: conn._i16(o, req), y: conn._i16(o + 2, req),
          width: conn._u16(o + 4, req), height: conn._u16(o + 6, req)
        })
      }
      return
    }
    case 7: // FreePicture
      conn.pictures.delete(conn._u32(4, req))
      return
    case 8: { // Composite（op@4, src@8, mask@12, dst@16, 座標@20..）
      const op = req[4]
      const srcPic = conn.pictures.get(conn._u32(8, req))
      const maskId = conn._u32(12, req)
      const maskPic = maskId !== 0 ? conn.pictures.get(maskId) : null
      const dstPic = conn.pictures.get(conn._u32(16, req))
      compositePixels(conn, op, srcPic, maskPic, dstPic,
        conn._i16(20, req), conn._i16(22, req),
        conn._i16(24, req), conn._i16(26, req),
        conn._i16(28, req), conn._i16(30, req),
        conn._u16(32, req), conn._u16(34, req))
      return
    }
    case 26: { // FillRectangles（op@4, dst@8, color@12, rects@20）
      const op = req[4]
      const dstPic = conn.pictures.get(conn._u32(8, req))
      const color = [12, 14, 16, 18].map((o) => conn._u16(o, req) / 65535)
      const solid = {
        solidColor: [
          color[0] * color[3], color[1] * color[3],
          color[2] * color[3], color[3]
        ],
        drawable: 0, format: 0x1000, repeat: 1, clipRects: null
      }
      for (let o = 20; o + 8 <= req.length; o += 8) {
        compositePixels(conn, op, solid, null, dstPic, 0, 0, 0, 0,
          conn._i16(o, req), conn._i16(o + 2, req),
          conn._u16(o + 4, req), conn._u16(o + 6, req))
      }
      return
    }
    case 28: { // SetPictureTransform: picture@4, 3x3 fixed 行列@8
      const picture = conn.pictures.get(conn._u32(4, req))
      if (picture != null) {
        const f = (o) => conn._i32(o, req) / 65536
        // 射影成分 (m20,m21,m22) はアフィン近似で無視する
        picture.transform = [
          f(8), f(12), f(16), f(20), f(24), f(28)
        ]
        if (picture.transform.every((v, i) =>
          v === [1, 0, 0, 0, 1, 0][i])) picture.transform = null
      }
      return
    }
    case 21: { // AddGlyphsFromPicture
      const glyphSet = conn.glyphSets.get(conn._u32(4, req))
      const srcPic = conn.pictures.get(conn._u32(8, req))
      const count = conn._u32(12, req)
      if (glyphSet == null || srcPic == null) return
      let o = 16
      for (let i = 0; i < count && o + 24 <= req.length; i++) {
        const id = conn._u32(o, req)
        const glyph = {
          width: conn._u16(o + 4, req), height: conn._u16(o + 6, req),
          x: conn._i16(o + 8, req), y: conn._i16(o + 10, req),
          xOff: conn._i16(o + 12, req), yOff: conn._i16(o + 14, req),
          alpha: null
        }
        const srcX = conn._i16(o + 16, req)
        const srcY = conn._i16(o + 18, req)
        glyph.alpha = new Uint8Array(glyph.width * glyph.height)
        for (let gy = 0; gy < glyph.height; gy++) {
          for (let gx = 0; gx < glyph.width; gx++) {
            glyph.alpha[gy * glyph.width + gx] = Math.round(
              picturePixel(conn, srcPic, srcX + gx, srcY + gy)[3] * 255)
          }
        }
        glyphSet.glyphs.set(id, glyph)
        o += 24
      }
      return
    }
    case 29: // QueryFilters（空）
      conn._reply(0, (w) => { w.u16(8, 0); w.u16(10, 0) })
      return
    case 30: // SetPictureFilter（受理のみ）
      return
    case 33: { // CreateSolidFill
      const pid = conn._u32(4, req)
      const color = [8, 10, 12, 14].map((o) => conn._u16(o, req) / 65535)
      conn.pictures.set(pid, {
        drawable: 0, format: 0x1000, repeat: 1, alphaMap: 0,
        clipRects: null, clipX: 0, clipY: 0, componentAlpha: false,
        solidColor: [
          color[0] * color[3], color[1] * color[3],
          color[2] * color[3], color[3]
        ]
      })
      return
    }
    case 10: case 11: case 12: case 13: {
      // Trapezoids / Triangles / TriStrip / TriFan
      const op = req[4]
      const srcPic = conn.pictures.get(conn._u32(8, req))
      const dstPic = conn.pictures.get(conn._u32(12, req))
      const srcX = conn._i16(20, req)
      const srcY = conn._i16(22, req)
      const fixed = (o) => conn._i32(o, req) / 65536
      const shapes = []
      if (minor === 10) {
        for (let o = 24; o + 40 <= req.length; o += 40) {
          shapes.push({ trapezoid: {
            top: fixed(o), bottom: fixed(o + 4),
            left: [[fixed(o + 8), fixed(o + 12)], [fixed(o + 16), fixed(o + 20)]],
            right: [[fixed(o + 24), fixed(o + 28)], [fixed(o + 32), fixed(o + 36)]]
          } })
        }
      } else {
        const points = []
        for (let o = 24; o + 8 <= req.length; o += 8) {
          points.push([fixed(o), fixed(o + 4)])
        }
        if (minor === 11) {
          for (let i = 0; i + 2 < points.length; i += 3) {
            shapes.push({ triangle: points.slice(i, i + 3) })
          }
        } else if (minor === 12) { // TriStrip
          for (let i = 0; i + 2 < points.length; i++) {
            shapes.push({ triangle: [points[i], points[i + 1], points[i + 2]] })
          }
        } else { // TriFan
          for (let i = 1; i + 1 < points.length; i++) {
            shapes.push({ triangle: [points[0], points[i], points[i + 1]] })
          }
        }
      }
      rasterizeShapes(conn, op, srcPic, dstPic, srcX, srcY, shapes)
      return
    }
    case 17: { // CreateGlyphSet
      conn.glyphSets.set(conn._u32(4, req), {
        format: conn._u32(8, req), glyphs: new Map()
      })
      return
    }
    case 18: { // ReferenceGlyphSet
      const existing = conn.glyphSets.get(conn._u32(8, req))
      if (existing != null) conn.glyphSets.set(conn._u32(4, req), existing)
      return
    }
    case 19: // FreeGlyphSet
      conn.glyphSets.delete(conn._u32(4, req))
      return
    case 20: { // AddGlyphs
      const glyphSet = conn.glyphSets.get(conn._u32(4, req))
      const count = conn._u32(8, req)
      if (glyphSet == null) return
      const ids = []
      for (let i = 0; i < count; i++) ids.push(conn._u32(12 + i * 4, req))
      const infosAt = 12 + count * 4
      let imageAt = infosAt + count * 12
      for (let i = 0; i < count; i++) {
        const o = infosAt + i * 12
        const glyph = {
          width: conn._u16(o, req), height: conn._u16(o + 2, req),
          x: conn._i16(o + 4, req), y: conn._i16(o + 6, req),
          xOff: conn._i16(o + 8, req), yOff: conn._i16(o + 10, req),
          alpha: null
        }
        const bytes = glyph.width * glyph.height
        glyph.alpha = req.slice(imageAt, imageAt + bytes)
        imageAt += pad4(bytes)
        glyphSet.glyphs.set(ids[i], glyph)
      }
      return
    }
    case 22: { // FreeGlyphs
      const glyphSet = conn.glyphSets.get(conn._u32(4, req))
      if (glyphSet != null) {
        for (let o = 8; o + 4 <= req.length; o += 4) {
          glyphSet.glyphs.delete(conn._u32(o, req))
        }
      }
      return
    }
    case 23: case 24: case 25: { // CompositeGlyphs8/16/32
      const op = req[4]
      const srcPic = conn.pictures.get(conn._u32(8, req))
      const dstPic = conn.pictures.get(conn._u32(12, req))
      const glyphSet = conn.glyphSets.get(conn._u32(20, req))
      const srcX = conn._i16(24, req)
      const srcY = conn._i16(26, req)
      if (glyphSet == null || dstPic == null) return
      const idSize = minor === 23 ? 1 : minor === 24 ? 2 : 4
      // 全グリフの配置を集めてからマスク化する
      const placed = []
      let penX = 0
      let penY = 0
      let o = 28
      while (o + 8 <= req.length) {
        const len = req[o]
        if (len === 255) { o += 8; continue } // フォント変更 elt（無視）
        if (len === 0) break
        penX += conn._i16(o + 4, req)
        penY += conn._i16(o + 6, req)
        for (let i = 0; i < len; i++) {
          const idAt = o + 8 + i * idSize
          const id = idSize === 1 ? req[idAt]
            : idSize === 2 ? conn._u16(idAt, req) : conn._u32(idAt, req)
          const glyph = glyphSet.glyphs.get(id)
          if (glyph != null) {
            placed.push({ glyph, x: penX - glyph.x, y: penY - glyph.y })
            penX += glyph.xOff
            penY += glyph.yOff
          }
        }
        o += 8 + pad4(len * idSize)
      }
      if (placed.length === 0) return
      const minX = Math.min(...placed.map((p) => p.x))
      const minY = Math.min(...placed.map((p) => p.y))
      const maxX = Math.max(...placed.map((p) => p.x + p.glyph.width))
      const maxY = Math.max(...placed.map((p) => p.y + p.glyph.height))
      const mask = makeAlphaMask(maxX - minX, maxY - minY)
      for (const { glyph, x, y } of placed) {
        for (let gy = 0; gy < glyph.height; gy++) {
          for (let gx = 0; gx < glyph.width; gx++) {
            const a = glyph.alpha[gy * glyph.width + gx] ?? 0
            const mx = x - minX + gx
            const my = y - minY + gy
            const p = (my * mask.width + mx) * 4 + 3
            // Over 合成で蓄積
            const prev = mask.backing.pixels[p] / 255
            mask.backing.pixels[p] =
              Math.round((a / 255 + prev * (1 - a / 255)) * 255)
          }
        }
      }
      compositePixels(conn, op, srcPic,
        { drawable: mask.id, format: 0x1002, repeat: 0, clipRects: null,
          _maskDrawable: mask },
        dstPic, srcX + minX, srcY + minY, 0, 0, minX, minY,
        mask.width, mask.height)
      return
    }
    case 34: case 35: case 36: { // Gradient
      const pid = conn._u32(4, req)
      const fixed = (o) => conn._i32(o, req) / 65536
      let gradient
      let stopsAt
      let nStops
      if (minor === 34) { // Linear: p1@8, p2@16, nStops@24
        gradient = { type: 'linear',
          p1: [fixed(8), fixed(12)], p2: [fixed(16), fixed(20)] }
        nStops = conn._u32(24, req)
        stopsAt = 28
      } else if (minor === 35) { // Radial: inner@8, outer@16, radii@24/28, nStops@32
        gradient = { type: 'radial',
          inner: [fixed(8), fixed(12)], outer: [fixed(16), fixed(20)],
          innerRadius: fixed(24), outerRadius: fixed(28) }
        nStops = conn._u32(32, req)
        stopsAt = 36
      } else { // Conical: center@8, angle@16, nStops@20
        gradient = { type: 'conical',
          center: [fixed(8), fixed(12)], angle: fixed(16) }
        nStops = conn._u32(20, req)
        stopsAt = 24
      }
      gradient.stops = []
      for (let i = 0; i < nStops; i++) {
        const pos = fixed(stopsAt + i * 4)
        const cAt = stopsAt + nStops * 4 + i * 8
        const color = [0, 2, 4, 6].map(
          (d) => conn._u16(cAt + d, req) / 65535)
        gradient.stops.push({ pos, color: [
          color[0] * color[3], color[1] * color[3],
          color[2] * color[3], color[3]
        ] })
      }
      conn.pictures.set(pid, {
        drawable: 0, format: 0x1000, repeat: 1, alphaMap: 0,
        clipRects: null, clipX: 0, clipY: 0, componentAlpha: false,
        solidColor: null, gradient
      })
      return
    }
    default:
      conn.shim.unsupported.push(`RENDER minor=${minor}`)
      conn._error(1, 0, RENDER_MAJOR_OPCODE, minor) // BadRequest
  }
}

// --- MIT-SHM ---
// shmid は System V 共有メモリ ID の代わりに、事前登録した共有バッファの
// ハンドル（Wayland 核の registerBuffer 方式と同型）として解釈する。

function shmRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(1, (w) => { // sharedPixmaps = True
        w.u16(8, 1) // major
        w.u16(10, 2) // minor
        w.u16(12, 0) // uid
        w.u16(14, 0) // gid
        w.u8(16, 2) // pixmapFormat = ZPixmap
      })
      return
    case 1: { // Attach: shmseg@4, shmid(handle)@8, readOnly@12
      const shmseg = conn._u32(4, req)
      const handle = conn._u32(8, req)
      const data = conn.buffers.get(handle)
      if (data == null) {
        conn.shim.unsupported.push(`MIT-SHM Attach unknown handle=${handle}`)
        conn._error(2, handle, SHM_MAJOR_OPCODE, minor) // BadValue
        return
      }
      conn.shmSegments.set(shmseg, {
        handle, data, readOnly: req[12] !== 0
      })
      return
    }
    case 2: // Detach
      conn.shmSegments.delete(conn._u32(4, req))
      return
    case 3: { // PutImage
      const drawable = conn._drawable(conn._u32(4, req))
      const gc = conn.gcs.get(conn._u32(8, req))
      const totalWidth = conn._u16(12, req)
      const srcX = conn._u16(16, req)
      const srcY = conn._u16(18, req)
      const srcWidth = conn._u16(20, req)
      const srcHeight = conn._u16(22, req)
      const dstX = conn._i16(24, req)
      const dstY = conn._i16(26, req)
      const depth = req[28]
      const format = req[29]
      const sendEvent = req[30] !== 0
      const shmseg = conn._u32(32, req)
      const offset = conn._u32(36, req)
      const segment = conn.shmSegments.get(shmseg)
      if (drawable == null || segment == null) {
        conn.shim.unsupported.push(
          `MIT-SHM PutImage format=${format} depth=${depth} seg=${shmseg}`)
        return
      }
      if (format === 0 || format === 1) {
        // XY 形式は totalWidth 基準のプレーン列から src 領域を切り出す近似:
        // srcX/srcY は leftPad/行オフセットとして扱う
        const strideXy = pad4(Math.ceil((totalWidth + srcX) / 8))
        putXyImage(conn, drawable, gc, format, depth, srcWidth, srcHeight,
          dstX, dstY, segment.data,
          offset + srcY * strideXy, srcX)
        conn.touch(drawable)
        if (sendEvent) {
          conn._event(SHM_FIRST_EVENT, (w) => {
            w.u32(4, drawable.id)
            w.u16(8, minor)
            w.u8(10, SHM_MAJOR_OPCODE)
            w.u32(12, shmseg)
            w.u32(16, offset)
          })
        }
        return
      }
      if (format !== 2 || (depth !== 24 && depth !== 32)) {
        conn.shim.unsupported.push(
          `MIT-SHM PutImage format=${format} depth=${depth} seg=${shmseg}`)
        return
      }
      const stride = pad4(totalWidth * 4)
      for (let y = 0; y < srcHeight; y++) {
        const dy = dstY + y
        if (dy < 0 || dy >= drawable.height) continue
        for (let x = 0; x < srcWidth; x++) {
          const dx = dstX + x
          if (dx < 0 || dx >= drawable.width) continue
          if (!inClip(gc, dx, dy)) continue
          const src = offset + (srcY + y) * stride + (srcX + x) * 4
          if (src + 4 > segment.data.length) continue
          const dst = (dy * drawable.width + dx) * 4
          drawable.backing.pixels[dst] = segment.data[src + 2]
          drawable.backing.pixels[dst + 1] = segment.data[src + 1]
          drawable.backing.pixels[dst + 2] = segment.data[src]
          drawable.backing.pixels[dst + 3] =
            depth === 32 ? segment.data[src + 3] : 255
        }
      }
      conn.touch(drawable)
      if (sendEvent) {
        conn._event(SHM_FIRST_EVENT, (w) => { // ShmCompletion
          w.u32(4, drawable.id)
          w.u16(8, minor)
          w.u8(10, SHM_MAJOR_OPCODE)
          w.u32(12, shmseg)
          w.u32(16, offset)
        })
      }
      return
    }
    case 4: { // GetImage
      const drawable = conn._drawable(conn._u32(4, req))
      const x = conn._i16(8, req)
      const y = conn._i16(10, req)
      const width = conn._u16(12, req)
      const height = conn._u16(14, req)
      const format = req[20]
      const shmseg = conn._u32(24, req)
      const offset = conn._u32(28, req)
      const segment = conn.shmSegments.get(shmseg)
      let size = 0
      if (drawable != null && segment != null && format === 2 &&
          !segment.readOnly) {
        const stride = pad4(width * 4)
        size = stride * height
        for (let yy = 0; yy < height; yy++) {
          for (let xx = 0; xx < width; xx++) {
            const sx = x + xx
            const sy = y + yy
            const dst = offset + yy * stride + xx * 4
            if (dst + 4 > segment.data.length) continue
            if (sx < 0 || sy < 0 || sx >= drawable.width ||
                sy >= drawable.height) {
              segment.data.fill(0, dst, dst + 4)
              continue
            }
            const src = (sy * drawable.width + sx) * 4
            segment.data[dst] = drawable.backing.pixels[src + 2]
            segment.data[dst + 1] = drawable.backing.pixels[src + 1]
            segment.data[dst + 2] = drawable.backing.pixels[src]
            segment.data[dst + 3] = drawable.backing.pixels[src + 3]
          }
        }
      } else {
        conn.shim.unsupported.push(
          `MIT-SHM GetImage format=${format} seg=${shmseg}`)
      }
      conn._reply(drawable?.depth ?? 24, (w) => {
        w.u32(8, ROOT_VISUAL)
        w.u32(12, size)
      })
      return
    }
    case 5: { // CreatePixmap: 共有バッファ内容をスナップショットとして取り込む
      const pid = conn._u32(4, req)
      const width = conn._u16(12, req)
      const height = conn._u16(14, req)
      const depth = req[16]
      const segment = conn.shmSegments.get(conn._u32(20, req))
      const offset = conn._u32(24, req)
      const pixmap = {
        id: pid, x: 0, y: 0, width, height, depth, borderWidth: 0,
        backing: makeBacking(width, height)
      }
      if (segment != null) {
        const stride = pad4(width * 4)
        for (let yy = 0; yy < height; yy++) {
          for (let xx = 0; xx < width; xx++) {
            const src = offset + yy * stride + xx * 4
            if (src + 4 > segment.data.length) continue
            const dst = (yy * width + xx) * 4
            pixmap.backing.pixels[dst] = segment.data[src + 2]
            pixmap.backing.pixels[dst + 1] = segment.data[src + 1]
            pixmap.backing.pixels[dst + 2] = segment.data[src]
            pixmap.backing.pixels[dst + 3] =
              depth === 32 ? segment.data[src + 3] : 255
          }
        }
      }
      conn.pixmaps.set(pid, pixmap)
      return
    }
    case 6: { // AttachFd: shmseg@4, fd(handle)@8, readOnly@12
      // fd 受け渡しは共有バッファ登録ハンドルに置換（Attach と同型）
      const shmseg = conn._u32(4, req)
      const handle = conn._u32(8, req)
      const data = conn.buffers.get(handle)
      if (data == null) {
        conn.shim.unsupported.push(`MIT-SHM AttachFd unknown handle=${handle}`)
        conn._error(2, handle, SHM_MAJOR_OPCODE, minor) // BadValue
        return
      }
      conn.shmSegments.set(shmseg, {
        handle, data, readOnly: req[12] !== 0
      })
      return
    }
    case 7: { // CreateSegment: shmseg@4, size@8, readOnly@12
      // サーバ側でバッファを確保し、ハンドルを reply で返す
      // （本来は fd を ancillary で返す。ここでは handle=shmseg）
      const shmseg = conn._u32(4, req)
      const size = conn._u32(8, req)
      const data = new Uint8Array(size)
      conn.buffers.set(shmseg, data)
      conn.shmSegments.set(shmseg, {
        handle: shmseg, data, readOnly: req[12] !== 0
      })
      conn._reply(0, (w) => {
        w.u32(8, shmseg) // fd の代わりのハンドル
      })
      return
    }
    default:
      conn.shim.unsupported.push(`MIT-SHM minor=${minor}`)
      conn._error(1, 0, SHM_MAJOR_OPCODE, minor) // BadRequest
  }
}

// --- XInput2 最小 ---

const XI_DEVICES = [
  { id: 2, use: 1, attachment: 3, name: 'Virtual core pointer' },
  { id: 3, use: 2, attachment: 2, name: 'Virtual core keyboard' },
  { id: 4, use: 3, attachment: 2, name: 'Virtual core XTEST pointer' },
  { id: 5, use: 4, attachment: 3, name: 'Virtual core XTEST keyboard' }
]

function xiDeviceClasses(conn, device) {
  // クラス列をバイト列で組み立てる
  const chunks = []
  const push = (size, fill) => {
    const buf = new Uint8Array(size)
    const view = new DataView(buf.buffer)
    const le = conn.littleEndian
    fill({
      buf,
      u16: (o, v) => view.setUint16(o, v, le),
      u32: (o, v) => view.setUint32(o, v >>> 0, le),
      i32: (o, v) => view.setInt32(o, v, le)
    })
    chunks.push(buf)
  }
  if (device.use === 1 || device.use === 3) { // pointer
    // ButtonClass: header 8B + mask 4B + labels 5*4B
    push(8 + 4 + 5 * 4, (w) => {
      w.u16(0, 1); w.u16(2, (8 + 4 + 20) / 4); w.u16(4, device.id)
      w.u16(6, 5) // num_buttons
      let mask = 0
      for (const button of conn.buttons) mask |= 1 << button
      w.u32(8, mask)
    })
    // ValuatorClass x/y
    for (const [number, label, max] of [
      [0, 'Rel X', conn.compositor.width],
      [1, 'Rel Y', conn.compositor.height]
    ]) {
      let atom = conn.atoms.get(label)
      if (atom == null) {
        atom = conn.shim.nextAtom++
        conn.atoms.set(label, atom)
      }
      push(44, (w) => {
        w.u16(0, 2); w.u16(2, 11); w.u16(4, device.id); w.u16(6, number)
        w.u32(8, atom)
        w.i32(12, 0); w.u32(16, 0) // min FP3232
        w.i32(20, max); w.u32(24, 0) // max
        w.i32(28, number === 0
          ? conn.compositor.pointerX : conn.compositor.pointerY)
        w.u32(32, 0) // value frac
        w.u32(36, 1000) // resolution
        w.buf[40] = 1 // mode Absolute
      })
    }
  } else { // keyboard: KeyClass
    const keycodes = []
    for (let kc = 8; kc <= 255; kc++) {
      if (KEYSYMS[kc - 8] != null) keycodes.push(kc)
    }
    push(8 + keycodes.length * 4, (w) => {
      w.u16(0, 0); w.u16(2, (8 + keycodes.length * 4) / 4)
      w.u16(4, device.id); w.u16(6, keycodes.length)
      keycodes.forEach((kc, i) => w.u32(8 + i * 4, kc))
    })
  }
  return chunks
}

function xiRequest(conn, req, minor) {
  switch (minor) {
    case 1: // XGetExtensionVersion（実 GTK/libXi が初期化で要求。
      // BadRequest を返すと libXi 側が落ちるため版数を返す）
      conn._reply(1, (w) => {
        w.u16(8, 2) // major
        w.u16(10, 3) // minor
      })
      return
    case 42: // XIDefineCursor（実 GTK がボタン押下時に要求。
      // BadRequest は GDK の X エラーハンドラで致命的になるため受理）
    case 44: // XISetClientPointer
      return
    case 43: { // XIChangeHierarchy: numChanges@4, changes@8
      const numChanges = req[4]
      const devices = conn.shim.xiDevices
      const infos = [] // {device, flags}
      let eventFlags = 0
      let o = 8
      for (let i = 0; i < numChanges && o + 4 <= req.length; i++) {
        const type = conn._u16(o, req)
        const len = conn._u16(o + 2, req) * 4
        if (len < 4) break
        if (type === 1) { // XIAddMaster: name_len@4, send_core@6, enable@7, name@8
          const nameLen = conn._u16(o + 4, req)
          const name = new TextDecoder().decode(
            req.slice(o + 8, o + 8 + nameLen)) || 'Virtual master'
          const pointerId = conn.shim.nextXiDeviceId++
          const keyboardId = conn.shim.nextXiDeviceId++
          const pointer = {
            id: pointerId, use: 1, attachment: keyboardId,
            name: `${name} pointer`, enabled: req[o + 7] !== 0
          }
          const keyboard = {
            id: keyboardId, use: 2, attachment: pointerId,
            name: `${name} keyboard`, enabled: req[o + 7] !== 0
          }
          devices.push(pointer, keyboard)
          infos.push({ device: pointer, flags: 1 }, { device: keyboard, flags: 1 })
          eventFlags |= 1 // XIMasterAdded
        } else if (type === 2) { // XIRemoveMaster
          const deviceid = conn._u16(o + 4, req)
          const returnMode = req[o + 6] // 1 AttachToMaster / 2 Floating
          const returnPointer = conn._u16(o + 8, req)
          const returnKeyboard = conn._u16(o + 10, req)
          const master = devices.find((d) => d.id === deviceid)
          if (master != null && master.use <= 2) {
            const pair = devices.find((d) => d.id === master.attachment)
            for (const slave of devices) {
              if (slave.attachment !== master.id &&
                  slave.attachment !== pair?.id) continue
              if (returnMode === 1) {
                slave.attachment = slave.use === 3
                  ? returnPointer : returnKeyboard
                infos.push({ device: slave, flags: 16 })
                eventFlags |= 16 // XISlaveAttached
              } else {
                slave.attachment = 0
                slave.use = 0 // XIFloatingSlave
                infos.push({ device: slave, flags: 32 })
                eventFlags |= 32 // XISlaveDetached
              }
            }
            for (const removed of [master, pair]) {
              if (removed == null) continue
              infos.push({ device: removed, flags: 2 })
              devices.splice(devices.indexOf(removed), 1)
            }
            eventFlags |= 2 // XIMasterRemoved
          }
        } else if (type === 3) { // XIAttachSlave
          const slave = devices.find((d) => d.id === conn._u16(o + 4, req))
          const newMaster = conn._u16(o + 6, req)
          if (slave != null) {
            slave.attachment = newMaster
            if (slave.use === 0) {
              const master = devices.find((d) => d.id === newMaster)
              slave.use = master?.use === 2 ? 4 : 3
            }
            infos.push({ device: slave, flags: 16 })
            eventFlags |= 16
          }
        } else if (type === 4) { // XIDetachSlave
          const slave = devices.find((d) => d.id === conn._u16(o + 4, req))
          if (slave != null) {
            slave.attachment = 0
            slave.use = 0
            infos.push({ device: slave, flags: 32 })
            eventFlags |= 32
          }
        }
        o += len
      }
      // Hierarchy イベントを選択者へ（全接続）
      for (const target of conn.shim.connections) {
        let selected = false
        for (const masks of target.xiSelections.values()) {
          for (const mask of masks.values()) {
            if (mask & (1 << 11)) selected = true
          }
        }
        if (!selected) continue
        const size = 32 + infos.length * 12
        const w = target._writer(size)
        w.u8(0, 35); w.u8(1, XI_MAJOR_OPCODE)
        w.u16(2, target.sequence); w.u32(4, (size - 32) / 4)
        w.u16(8, 11) // Hierarchy
        w.u16(10, 0)
        w.u32(12, Date.now() >>> 0)
        w.u32(16, eventFlags)
        w.u16(20, infos.length)
        infos.forEach(({ device, flags }, i) => {
          const io = 32 + i * 12
          w.u16(io, device.id)
          w.u16(io + 2, device.attachment)
          w.u8(io + 4, device.use)
          w.u8(io + 5, device.enabled === false ? 0 : 1)
          w.u32(io + 8, flags)
        })
        target.send(w.buf)
      }
      return
    }
    case 45: // XIGetClientPointer
      conn._reply(45, (w) => {
        w.u8(8, 1) // set
        w.u16(10, 2) // deviceid
      })
      return
    case 41: // XIWarpPointer: 受理のみ（ポインタ位置はホスト所有）
      return
    case 51: { // XIGrabDevice
      const wid = conn._u32(4, req)
      const deviceid = conn._u16(16, req)
      conn.xiGrab = {
        deviceid, window: wid,
        ownerEvents: req[22] !== 0,
        eventMask: conn._u32(24, req)
      }
      conn._reply(51, (w) => w.u8(8, 0)) // status Success
      return
    }
    case 52: // XIUngrabDevice
      conn.xiGrab = null
      return
    case 53: // XIAllowEvents
      return
    case 54: { // XIPassiveGrabDevice
      // time@4, window@8, cursor@12, detail@16, deviceid@20,
      // num_modifiers@22, mask_len@24, grab_type@26, grab_mode@27,
      // paired_device_mode@28, owner_events@29, modifiers@32, mask
      const numModifiers = conn._u16(22, req)
      const maskLen = conn._u16(24, req)
      const modifiers = []
      for (let i = 0; i < numModifiers; i++) {
        modifiers.push(conn._u32(32 + i * 4, req))
      }
      let eventMask = 0
      const maskOffset = 32 + numModifiers * 4
      for (let b = 0; b < maskLen * 4 && maskOffset + b < req.length; b++) {
        eventMask |= req[maskOffset + b] << (b * 8)
      }
      conn.xiPassiveGrabs.push({
        window: conn._u32(8, req), detail: conn._u32(16, req),
        deviceid: conn._u16(20, req), modifiers, eventMask,
        grabType: req[26], grabMode: req[27],
        pairedDeviceMode: req[28], ownerEvents: req[29] !== 0
      })
      conn._reply(54, (w) => {
        w.u16(8, numModifiers)
        modifiers.forEach((m, i) => {
          w.u32(32 + i * 8, m) // modifiers
          w.u32(36 + i * 8, 0) // status Success
        })
      }, numModifiers * 8)
      return
    }
    case 55: { // XIPassiveUngrabDevice
      const window = conn._u32(4, req)
      const detail = conn._u32(8, req)
      const deviceid = conn._u16(12, req)
      const grabType = req[16]
      conn.xiPassiveGrabs = conn.xiPassiveGrabs.filter((g) =>
        !(g.window === window && g.deviceid === deviceid &&
          g.grabType === grabType &&
          (detail === 0 || g.detail === detail)))
      return
    }
    case 56: { // XIListProperties: deviceid@4
      const deviceid = conn._u16(4, req)
      const atoms = []
      for (const key of conn.xiProperties.keys()) {
        const [dev, atom] = key.split(':')
        if (Number(dev) === deviceid) atoms.push(Number(atom))
      }
      conn._reply(56, (w) => {
        w.u16(8, atoms.length)
        atoms.forEach((atom, i) => w.u32(32 + i * 4, atom))
      }, pad4(atoms.length * 4))
      return
    }
    case 57: { // XIChangeProperty
      const deviceid = conn._u16(4, req)
      const mode = req[6]
      const format = req[7]
      const property = conn._u32(8, req)
      const type = conn._u32(12, req)
      const numItems = conn._u32(16, req)
      const byteLen = numItems * (format / 8)
      const data = req.slice(20, 20 + byteLen)
      const key = `${deviceid}:${property}`
      const existing = conn.xiProperties.get(key)
      if (mode === 1 && existing != null) { // Prepend
        const merged = new Uint8Array(data.length + existing.data.length)
        merged.set(data); merged.set(existing.data, data.length)
        conn.xiProperties.set(key, { type, format, data: merged })
      } else if (mode === 2 && existing != null) { // Append
        const merged = new Uint8Array(existing.data.length + data.length)
        merged.set(existing.data); merged.set(data, existing.data.length)
        conn.xiProperties.set(key, { type, format, data: merged })
      } else {
        conn.xiProperties.set(key, { type, format, data })
      }
      // Property イベントを選択者へ
      for (const [wid, masks] of conn.xiSelections) {
        let selected = false
        for (const mask of masks.values()) {
          if (mask & (1 << 12)) selected = true
        }
        if (!selected) continue
        const w = conn._writer(32)
        w.u8(0, 35); w.u8(1, XI_MAJOR_OPCODE)
        w.u16(2, conn.sequence); w.u32(4, 0)
        w.u16(8, 12) // Property
        w.u16(10, deviceid)
        w.u32(12, Date.now() >>> 0)
        w.u32(16, property)
        w.u8(20, 0) // what: NewValue
        conn.send(w.buf)
      }
      return
    }
    case 58: { // XIDeleteProperty
      conn.xiProperties.delete(`${conn._u16(4, req)}:${conn._u32(8, req)}`)
      return
    }
    case 59: { // XIGetProperty
      const deviceid = conn._u16(4, req)
      const property = conn._u32(8, req)
      const type = conn._u32(12, req)
      const offset = conn._u32(16, req) * 4
      const length = conn._u32(20, req) * 4
      const stored = conn.xiProperties.get(`${deviceid}:${property}`)
      if (stored == null || (type !== 0 && type !== stored.type)) {
        conn._reply(59, (w) => {
          w.u32(8, stored?.type ?? 0)
          w.u32(12, stored?.data.length ?? 0)
          w.u32(16, 0)
          w.u8(20, stored?.format ?? 0)
        })
        return
      }
      const slice = stored.data.slice(offset, offset + length)
      const numItems = slice.length / (stored.format / 8)
      conn._reply(59, (w) => {
        w.u32(8, stored.type)
        w.u32(12, Math.max(0, stored.data.length - offset - slice.length))
        w.u32(16, numItems)
        w.u8(20, stored.format)
        w.buf.set(slice, 32)
      }, pad4(slice.length))
      return
    }
    case 47: // XIQueryVersion
      conn._reply(47, (w) => {
        w.u16(8, 2) // major
        w.u16(10, 3) // minor
      })
      return
    case 46: { // XISelectEvents: window@4, numMask@8, masks@12
      const wid = conn._u32(4, req)
      const numMask = conn._u16(8, req)
      let selections = conn.xiSelections.get(wid)
      if (selections == null) {
        selections = new Map()
        conn.xiSelections.set(wid, selections)
      }
      let o = 12
      for (let i = 0; i < numMask && o + 4 <= req.length; i++) {
        const deviceid = conn._u16(o, req)
        const maskLen = conn._u16(o + 2, req) // 4 バイト単位
        let mask = 0
        for (let b = 0; b < maskLen * 4 && o + 4 + b < req.length; b++) {
          mask |= req[o + 4 + b] << (b * 8)
        }
        if (mask === 0) selections.delete(deviceid)
        else selections.set(deviceid, mask)
        o += 4 + maskLen * 4
      }
      return
    }
    case 60: { // XIGetSelectedEvents
      const wid = conn._u32(4, req)
      const selections = conn.xiSelections.get(wid) ?? new Map()
      const entries = [...selections.entries()]
      conn._reply(60, (w) => {
        w.u16(8, entries.length)
        let o = 32
        for (const [deviceid, mask] of entries) {
          w.u16(o, deviceid); w.u16(o + 2, 1); o += 4
          w.u32(o, mask); o += 4
        }
      }, entries.length * 8)
      return
    }
    case 48: { // XIQueryDevice
      const deviceid = conn._u16(4, req)
      const allDevices = conn.shim.xiDevices
      const devices = deviceid === 0 ? allDevices
        : deviceid === 1 ? allDevices.filter((d) => d.use <= 2)
          : allDevices.filter((d) => d.id === deviceid)
      const parts = []
      for (const device of devices) {
        const classes = xiDeviceClasses(conn, device)
        const name = new TextEncoder().encode(device.name)
        const header = new Uint8Array(12 + pad4(name.length))
        const view = new DataView(header.buffer)
        const le = conn.littleEndian
        view.setUint16(0, device.id, le)
        view.setUint16(2, device.use, le)
        view.setUint16(4, device.attachment, le)
        view.setUint16(6, classes.length, le)
        view.setUint16(8, name.length, le)
        header[10] = device.enabled === false ? 0 : 1
        header.set(name, 12)
        parts.push(header, ...classes)
      }
      const extra = parts.reduce((n, part) => n + part.length, 0)
      conn._reply(48, (w) => {
        w.u16(8, devices.length)
        let o = 32
        for (const part of parts) { w.buf.set(part, o); o += part.length }
      }, extra)
      return
    }
    case 49: { // XISetFocus: window@4, time@8, deviceid@12
      const focus = conn._u32(4, req)
      conn.inputFocus = focus
      return
    }
    case 50: // XIGetFocus
      conn._reply(50, (w) => w.u32(8, conn.inputFocus))
      return
    case 40: { // XIQueryPointer: window@4, deviceid@8
      const window = conn.windows.get(conn._u32(4, req))
      const rx = conn.compositor.pointerX
      const ry = conn.compositor.pointerY
      const pos = window != null && !window.isRoot
        ? conn.absolutePos(window) : { x: 0, y: 0 }
      conn._reply(40, (w) => {
        w.u32(8, ROOT_ID)
        w.u32(12, 0) // child
        w.i32(16, rx << 16); w.i32(20, ry << 16)
        w.i32(24, (rx - pos.x) << 16); w.i32(28, (ry - pos.y) << 16)
        w.u8(32, 1) // same_screen
        w.u16(34, 0) // buttons_len
        w.u32(36, conn._stateMask() & 0xff) // mods.base
        w.u32(48, conn._stateMask() & 0xff) // mods.effective
        // group (base/latched/locked/effective) は 52..68 ゼロ
      }, 24)
      return
    }
    default:
      conn.shim.unsupported.push(`XInput minor=${minor}`)
      conn._error(1, 0, XI_MAJOR_OPCODE, minor) // BadRequest
  }
}

// --- 追加拡張（RANDR / XFIXES / Composite / DAMAGE / SHAPE / SYNC / GLX）---
// present=1 で名乗り、基本照会に応答する最小実装。描画実体を持たない
// もの（GLX 等）は照会応答のみで、到達範囲は docs/wayland.md に記録。

const RANDR_CRTC = 0x300
const RANDR_OUTPUT = 0x301
const RANDR_MODE = 0x302
const RANDR_PROVIDER = 0x303

function randrRequest(conn, req, minor) {
  const { width, height } = conn.compositor
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 1); w.u32(12, 6) })
      return
    case 2: // SetScreenConfig
      conn._reply(0, (w) => {
        w.u8(1, 0) // status Success
        w.u32(8, Date.now() >>> 0)
        w.u32(12, Date.now() >>> 0)
        w.u32(16, ROOT_ID)
        w.u16(20, 0) // subpixelOrder
      })
      return
    case 4: // SelectInput
      conn.randrSelections.set(conn._u32(4, req), conn._u16(8, req))
      return
    case 5: { // GetScreenInfo
      conn._reply(0, (w) => {
        w.u16(8, 1) // rotations
        w.u32(12, ROOT_ID)
        w.u32(16, Date.now() >>> 0)
        w.u32(20, Date.now() >>> 0)
        w.u16(24, 1) // nSizes
        w.u16(26, 0) // sizeID
        w.u16(28, 1) // nRates
        w.u16(30, 0)
        let o = 32
        w.u16(o, width); w.u16(o + 2, height)
        w.u16(o + 4, Math.round(width * 25.4 / 96))
        w.u16(o + 6, Math.round(height * 25.4 / 96))
        o += 8
        w.u16(o, 60) // rate
      }, 12)
      return
    }
    case 8: case 25: { // GetScreenResources / GetScreenResourcesCurrent
      const name = new TextEncoder().encode(`${width}x${height}`)
      // crtcs(1) outputs(1) modes(1) names
      const extra = 4 + 4 + 32 + pad4(name.length)
      conn._reply(0, (w) => {
        w.u32(8, Date.now() >>> 0) // timestamp
        w.u32(12, Date.now() >>> 0) // configTimestamp
        w.u16(16, 1) // numCrtcs
        w.u16(18, 1) // numOutputs
        w.u16(20, 1) // numModes
        w.u16(22, name.length) // numNames
        let o = 32
        w.u32(o, RANDR_CRTC); o += 4
        w.u32(o, RANDR_OUTPUT); o += 4
        // mode info 32B
        w.u32(o, RANDR_MODE)
        w.u16(o + 4, width); w.u16(o + 6, height)
        w.u32(o + 8, 60 * width * height) // dotClock
        w.u16(o + 12, width); w.u16(o + 14, width + 16)
        w.u16(o + 16, width + 32); w.u16(o + 18, width + 48)
        w.u16(o + 20, height); w.u16(o + 22, height + 3)
        w.u16(o + 24, height + 6); w.u16(o + 26, height + 9)
        w.u16(o + 28, name.length)
        w.u32(o + 32 - 4, 0) // modeFlags は +28.. の後段をゼロ埋め
        o += 32
        w.buf.set(name, o)
      }, extra)
      return
    }
    case 9: { // GetOutputInfo
      const name = new TextEncoder().encode('Virtual-1')
      const extra = 4 + 4 + pad4(name.length) // crtcs + modes + name
      conn._reply(0, (w) => {
        w.u32(8, Date.now() >>> 0)
        w.u32(12, RANDR_CRTC)
        w.u32(16, Math.round(width * 25.4 / 96))
        w.u32(20, Math.round(height * 25.4 / 96))
        w.u8(24, 0) // connection Connected
        w.u8(25, 0) // subpixelOrder
        w.u16(26, 1) // numCrtcs
        w.u16(28, 1) // numModes
        w.u16(30, 1) // numPreferred
        w.u16(32 - 2, 0)
        let o = 32
        w.u32(o, RANDR_CRTC); o += 4
        w.u32(o, RANDR_MODE); o += 4
        w.buf.set(name, o)
        // nameLen は byte1 相当位置が無いため dataByte に入れる
        w.u8(1, name.length)
      }, extra)
      return
    }
    case 10: // ListOutputProperties
      conn._reply(0, (w) => w.u16(8, 0))
      return
    case 11: // QueryOutputProperty
      conn._reply(0, (w) => {
        w.u8(8, 0); w.u8(9, 0); w.u8(10, 0) // pending/range/immutable
        w.u32(12, 0) // numValues
      })
      return
    case 15: // GetOutputProperty
      conn._reply(0, (w) => {
        w.u32(8, 0) // type None
        w.u32(12, 0) // bytesAfter
        w.u32(16, 0) // numItems
        w.u8(20, 0) // format
      })
      return
    case 16: { // GetCrtcInfo
      conn._reply(0, (w) => {
        w.u8(1, 0) // status
        w.u32(8, Date.now() >>> 0)
        w.i16(12, 0); w.i16(14, 0)
        w.u16(16, width); w.u16(18, height)
        w.u32(20, RANDR_MODE)
        w.u16(24, 1) // rotation
        w.u16(26, 1) // rotations
        w.u16(28, 1) // numOutputs
        w.u16(30, 1) // numPossibleOutputs
        w.u32(32, RANDR_OUTPUT)
        w.u32(36, RANDR_OUTPUT)
      }, 8)
      return
    }
    case 17: // SetCrtcConfig
      conn._reply(0, (w) => {
        w.u8(1, 0)
        w.u32(8, Date.now() >>> 0)
      })
      return
    case 20: // GetCrtcGammaSize
      conn._reply(0, (w) => w.u16(8, 256))
      return
    case 21: { // GetCrtcGamma
      conn._reply(0, (w) => {
        w.u16(8, 256)
        for (let i = 0; i < 256; i++) {
          w.u16(32 + i * 2, i * 257)
          w.u16(32 + 512 + i * 2, i * 257)
          w.u16(32 + 1024 + i * 2, i * 257)
        }
      }, 1536)
      return
    }
    case 23: // GetScreenSizeRange
      conn._reply(0, (w) => {
        w.u16(8, 1); w.u16(10, 1)
        w.u16(12, 16384); w.u16(14, 16384)
      })
      return
    case 24: // SetScreenSize（受理のみ）
    case 6: // SetScreenSize 旧形式も受理
      return
    case 27: // GetPanning
      conn._reply(0, (w) => {
        w.u8(1, 0)
        w.u32(8, Date.now() >>> 0)
      })
      return
    case 31: // GetProviders
      conn._reply(0, (w) => {
        w.u32(8, Date.now() >>> 0)
        w.u16(12, 1)
        w.u32(32, RANDR_PROVIDER)
      }, 4)
      return
    case 32: { // GetProviderInfo
      const name = new TextEncoder().encode('async-vfs')
      conn._reply(0, (w) => {
        w.u32(8, 0x1) // capabilities SourceOutput
        w.u16(12, 1) // numCrtcs
        w.u16(14, 1) // numOutputs
        w.u16(16, 0) // numAssociatedProviders
        w.u16(18, name.length)
        w.u32(32, RANDR_CRTC)
        w.u32(36, RANDR_OUTPUT)
        w.buf.set(name, 40)
      }, 8 + pad4(name.length))
      return
    }
    case 28: // SetOutputPrimary
    case 12: // ConfigureOutputProperty
    case 13: // ChangeOutputProperty
    case 14: // DeleteOutputProperty
    case 18: // SetCrtcTransform
    case 19: // GetCrtcTransform
      if (minor === 19) {
        conn._reply(0, (w) => { w.u8(8, 0) })
      }
      return
    default:
      conn.shim.unsupported.push(`RANDR minor=${minor}`)
      conn._error(1, 0, RANDR_MAJOR_OPCODE, minor)
  }
}

function xfixesRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 6); w.u32(12, 0) })
      return
    case 1: // ChangeSaveSet（受理）
    case 2: // SelectSelectionInput
    case 3: // SelectCursorInput
      conn.xfixesSelections.push({ minor, window: conn._u32(4, req) })
      return
    case 4: { // GetCursorImage
      conn._reply(0, (w) => {
        w.u16(8, 1); w.u16(10, 1) // width/height
        w.u16(12, 0); w.u16(14, 0) // xhot/yhot
        w.u32(16, 0) // cursor serial
        w.u32(32, 0x00000000)
      }, 4)
      return
    }
    case 5: // CreateRegion
    case 6: // CreateRegionFromBitmap
    case 7: // CreateRegionFromWindow
    case 8: // CreateRegionFromGC
    case 9: // CreateRegionFromPicture
      conn.regions.set(conn._u32(4, req), [])
      return
    case 10: // DestroyRegion
      conn.regions.delete(conn._u32(4, req))
      return
    case 11: // SetRegion
      conn.regions.set(conn._u32(4, req), [])
      return
    case 12: // CopyRegion
      conn.regions.set(conn._u32(8, req),
        [...(conn.regions.get(conn._u32(4, req)) ?? [])])
      return
    case 13: case 14: case 15: case 16: // Union/Intersect/Subtract/Invert
      return
    case 17: // TranslateRegion
      return
    case 18: { // RegionExtents
      conn._reply(0, (w) => {
        w.i16(8, 0); w.i16(10, 0)
        w.u16(12, conn.compositor.width)
        w.u16(14, conn.compositor.height)
      })
      return
    }
    case 19: { // FetchRegion
      conn._reply(0, (w) => {
        w.u32(8, 0) // numRectangles
        w.i16(12, 0); w.i16(14, 0)
        w.u16(16, 0); w.u16(18, 0)
      })
      return
    }
    case 20: // SetGCClipRegion
    case 21: // SetWindowShapeRegion
    case 22: // SetPictureClipRegion
    case 23: // SetCursorName
    case 24: // GetCursorName
      if (minor === 24) {
        const name = new TextEncoder().encode('left_ptr')
        conn._reply(0, (w) => {
          w.u32(8, 0) // atom None
          w.u16(12, name.length)
          w.buf.set(name, 32)
        }, pad4(name.length))
      }
      return
    case 25: // GetCursorImageAndName
      conn._reply(0, (w) => {
        w.u16(8, 1); w.u16(10, 1)
        w.u16(12, 0); w.u16(14, 0)
        w.u32(16, 0)
        w.u32(20, 0)
        w.u16(24, 0)
        w.u32(32, 0)
      }, 4)
      return
    case 26: // ChangeCursor
    case 27: // ChangeCursorByName
    case 28: // ExpandRegion
    case 29: // HideCursor
    case 30: // ShowCursor
    case 31: // CreatePointerBarrier
    case 32: // DestroyPointerBarrier
      return
    default:
      conn.shim.unsupported.push(`XFIXES minor=${minor}`)
      conn._error(1, 0, XFIXES_MAJOR_OPCODE, minor)
  }
}

function compositeRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 0); w.u32(12, 6) })
      return
    case 1: // RedirectWindow
    case 2: // RedirectSubwindows
    case 3: // UnredirectWindow
    case 4: // UnredirectSubwindows
      return
    case 5: // CreateRegionFromBorderClip
      conn.regions.set(conn._u32(4, req), [])
      return
    case 6: { // NameWindowPixmap
      const pid = conn._u32(4, req)
      const window = conn.windows.get(conn._u32(8, req))
      if (window != null) {
        conn.pixmaps.set(pid, {
          id: pid, x: 0, y: 0,
          width: window.width, height: window.height,
          depth: window.depth, borderWidth: 0,
          backing: {
            width: window.width, height: window.height,
            pixels: new Uint8ClampedArray(window.backing.pixels)
          }
        })
      }
      return
    }
    case 7: { // GetOverlayWindow
      if (conn.overlayWindow == null) {
        conn.overlayWindow = 0x3f0
        conn.windows.set(conn.overlayWindow, {
          id: conn.overlayWindow, parent: ROOT_ID, children: [],
          x: 0, y: 0, width: conn.compositor.width,
          height: conn.compositor.height, borderWidth: 0, depth: 24,
          winClass: 1, mapped: true, eventMask: 0, doNotPropagate: 0,
          overrideRedirect: true, backgroundPixel: null,
          backing: makeBacking(conn.compositor.width, conn.compositor.height),
          surface: null, title: '', isRoot: false
        })
      }
      conn._reply(0, (w) => w.u32(8, conn.overlayWindow))
      return
    }
    case 8: // ReleaseOverlayWindow
      if (conn.overlayWindow != null) {
        conn.windows.delete(conn.overlayWindow)
        conn.overlayWindow = null
      }
      return
    default:
      conn.shim.unsupported.push(`Composite minor=${minor}`)
      conn._error(1, 0, COMPOSITE_MAJOR_OPCODE, minor)
  }
}

function damageRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 1); w.u32(12, 1) })
      return
    case 1: // Create: damage@4, drawable@8, level@12
      conn.damages.set(conn._u32(4, req), {
        drawable: conn._u32(8, req), level: req[12]
      })
      return
    case 2: // Destroy
      conn.damages.delete(conn._u32(4, req))
      return
    case 3: // Subtract（受理のみ。通知は touch 時に全域で出す）
    case 4: // Add
      return
    default:
      conn.shim.unsupported.push(`DAMAGE minor=${minor}`)
      conn._error(1, 0, DAMAGE_MAJOR_OPCODE, minor)
  }
}

function shapeNotify(conn, window, kind) {
  if (!conn.shapeSelections.get(window.id)) return
  const rects = window.shape?.[kind]
  const ext = rects != null && rects.length > 0 ? {
    x: Math.min(...rects.map((r) => r.x)),
    y: Math.min(...rects.map((r) => r.y)),
    width: Math.max(...rects.map((r) => r.x + r.width)) -
      Math.min(...rects.map((r) => r.x)),
    height: Math.max(...rects.map((r) => r.y + r.height)) -
      Math.min(...rects.map((r) => r.y))
  } : { x: 0, y: 0, width: window.width, height: window.height }
  conn._event(SHAPE_FIRST_EVENT, (w) => { // ShapeNotify
    w.u8(1, kind)
    w.u32(4, window.id)
    w.i16(8, ext.x); w.i16(10, ext.y)
    w.u16(12, ext.width); w.u16(14, ext.height)
    w.u32(16, Date.now() >>> 0)
    w.u8(20, rects != null ? 1 : 0)
  })
}

function shapeApply(conn, window, kind, rects) {
  window.shape ??= {}
  if (rects == null) delete window.shape[kind]
  else window.shape[kind] = rects
  shapeNotify(conn, window, kind)
  conn.touch(window)
  conn.compositor.requestPresent()
}

function shapeRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u16(8, 1); w.u16(10, 1) })
      return
    case 1: { // Rectangles: op@4, kind@5, ordering@6, window@8, offsets@12, rects@16
      const window = conn.windows.get(conn._u32(8, req))
      if (window == null) return
      const rects = []
      for (let o = 16; o + 8 <= req.length; o += 8) {
        rects.push({
          x: conn._i16(o, req) + conn._i16(12, req),
          y: conn._i16(o + 2, req) + conn._i16(14, req),
          width: conn._u16(o + 4, req), height: conn._u16(o + 6, req)
        })
      }
      shapeApply(conn, window, req[5],
        shapeCombine(window.shape?.[req[5]], rects, req[4], window))
      return
    }
    case 2: { // Mask: op@4, kind@5, window@8, offsets@12, src pixmap@16
      const window = conn.windows.get(conn._u32(8, req))
      if (window == null) return
      const srcId = conn._u32(16, req)
      if (srcId === 0) {
        shapeApply(conn, window, req[5], null)
        return
      }
      const pixmap = conn.pixmaps.get(srcId)
      if (pixmap == null) return
      const rects = []
      for (let y = 0; y < pixmap.height; y++) {
        let runStart = -1
        for (let x = 0; x <= pixmap.width; x++) {
          const on = x < pixmap.width &&
            pixmap.backing.pixels[(y * pixmap.width + x) * 4 + 3] !== 0
          if (on && runStart < 0) runStart = x
          if (!on && runStart >= 0) {
            rects.push({
              x: runStart + conn._i16(12, req), y: y + conn._i16(14, req),
              width: x - runStart, height: 1
            })
            runStart = -1
          }
        }
      }
      shapeApply(conn, window, req[5],
        shapeCombine(window.shape?.[req[5]], rects, req[4], window))
      return
    }
    case 3: { // Combine: op@4, dstKind@5, srcKind@6, dest@8, offsets@12, src@16
      const window = conn.windows.get(conn._u32(8, req))
      const src = conn.windows.get(conn._u32(16, req))
      if (window == null || src == null) return
      const srcRects = (src.shape?.[req[6]] ??
        [{ x: 0, y: 0, width: src.width, height: src.height }])
        .map((r) => ({
          x: r.x + conn._i16(12, req), y: r.y + conn._i16(14, req),
          width: r.width, height: r.height
        }))
      shapeApply(conn, window, req[5],
        shapeCombine(window.shape?.[req[5]], srcRects, req[4], window))
      return
    }
    case 4: { // Offset: kind@4, window@8, offsets@12
      const window = conn.windows.get(conn._u32(8, req))
      const rects = window?.shape?.[req[4]]
      if (window == null || rects == null) return
      shapeApply(conn, window, req[4], rects.map((r) => ({
        x: r.x + conn._i16(12, req), y: r.y + conn._i16(14, req),
        width: r.width, height: r.height
      })))
      return
    }
    case 5: { // QueryExtents
      const window = conn.windows.get(conn._u32(4, req))
      const bounding = window?.shape?.[0]
      const clip = window?.shape?.[1]
      conn._reply(0, (w) => {
        w.u8(8, bounding != null ? 1 : 0)
        w.u8(9, clip != null ? 1 : 0)
        const ext = (rects, fallbackW, fallbackH) => {
          if (rects == null || rects.length === 0) {
            return [0, 0, fallbackW, fallbackH]
          }
          const x0 = Math.min(...rects.map((r) => r.x))
          const y0 = Math.min(...rects.map((r) => r.y))
          const x1 = Math.max(...rects.map((r) => r.x + r.width))
          const y1 = Math.max(...rects.map((r) => r.y + r.height))
          return [x0, y0, x1 - x0, y1 - y0]
        }
        const b = ext(bounding, window?.width ?? 0, window?.height ?? 0)
        const c = ext(clip, window?.width ?? 0, window?.height ?? 0)
        w.i16(12, b[0]); w.i16(14, b[1])
        w.u16(16, b[2]); w.u16(18, b[3])
        w.i16(20, c[0]); w.i16(22, c[1])
        w.u16(24, c[2]); w.u16(26, c[3])
      })
      return
    }
    case 6: // SelectInput
      conn.shapeSelections.set(conn._u32(4, req), req[8] !== 0)
      return
    case 7: // InputSelected
      conn._reply(
        conn.shapeSelections.get(conn._u32(4, req)) ? 1 : 0, () => {})
      return
    case 8: { // GetRectangles
      const window = conn.windows.get(conn._u32(4, req))
      const rects = window?.shape?.[req[8]] ??
        (window != null
          ? [{ x: 0, y: 0, width: window.width, height: window.height }]
          : [])
      conn._reply(0, (w) => {
        w.u32(8, rects.length)
        w.u8(12, 0) // ordering UnSorted
        rects.forEach((r, i) => {
          const o = 32 + i * 8
          w.i16(o, r.x); w.i16(o + 2, r.y)
          w.u16(o + 4, r.width); w.u16(o + 6, r.height)
        })
      }, rects.length * 8)
      return
    }
    default:
      conn.shim.unsupported.push(`SHAPE minor=${minor}`)
      conn._error(1, 0, SHAPE_MAJOR_OPCODE, minor)
  }
}

function syncCounterValue(conn, id) {
  return conn.syncCounters.get(id) ?? 0n
}

function syncCheckAlarms(conn) {
  for (const [alarmId, alarm] of conn.syncAlarms) {
    const value = syncCounterValue(conn, alarm.counter)
    const test = alarm.testType
    const hit = test === 0 ? value > alarm.value
      : test === 1 ? value < alarm.value
        : test === 2 ? value >= alarm.value
          : test === 3 ? value <= alarm.value
            : test === 4 ? value === alarm.value
              : value !== alarm.value
    if (!hit) continue
    conn._event(SYNC_FIRST_EVENT + 1, (w) => { // AlarmNotify
      w.u32(4, alarmId)
      w.u32(8, Number(value & 0xffffffffn))
      w.u32(12, Number((value >> 32n) & 0xffffffffn))
      w.u32(16, Number(alarm.value & 0xffffffffn))
      w.u32(20, Number((alarm.value >> 32n) & 0xffffffffn))
      w.u32(24, Date.now() >>> 0)
      w.u8(28, 0) // state Active
    })
    if (alarm.delta === 0n) conn.syncAlarms.delete(alarmId)
    else alarm.value += alarm.delta
  }
}

function syncRequest(conn, req, minor) {
  const i64 = (o) => {
    const lo = BigInt(conn._u32(o, req))
    const hi = BigInt(conn._i32(o + 4, req))
    return (hi << 32n) | lo
  }
  switch (minor) {
    case 0: // Initialize
      conn._reply(0, (w) => { w.u8(8, 3); w.u8(9, 1) })
      return
    case 1: // ListSystemCounters
      conn._reply(0, (w) => w.u32(8, 0))
      return
    case 2: // CreateCounter: id@4, initial@8
      conn.syncCounters.set(conn._u32(4, req), i64(8))
      return
    case 3: // SetCounter
      conn.syncCounters.set(conn._u32(4, req), i64(8))
      syncCheckAlarms(conn)
      return
    case 4: // ChangeCounter（delta 加算）
      conn.syncCounters.set(conn._u32(4, req),
        syncCounterValue(conn, conn._u32(4, req)) + i64(8))
      syncCheckAlarms(conn)
      return
    case 5: // DestroyCounter
      conn.syncCounters.delete(conn._u32(4, req))
      return
    case 6: // Await（条件成立済みとして即応答なし受理。ブロックはしない）
      return
    case 7: { // CreateAlarm / ChangeAlarm
      const alarmId = conn._u32(4, req)
      const mask = conn._u32(8, req)
      const alarm = conn.syncAlarms.get(alarmId) ??
        { counter: 0, value: 0n, delta: 0n, testType: 2 }
      let o = 12
      for (let bit = 0; bit < 6; bit++) {
        if (!(mask & (1 << bit))) continue
        if (bit === 0) { alarm.counter = conn._u32(o, req); o += 4 }
        if (bit === 1) { alarm.value = i64(o); o += 8 }
        if (bit === 2) { alarm.testType = conn._u32(o, req); o += 4 }
        if (bit === 3) { alarm.delta = i64(o); o += 8 }
        if (bit === 4) { o += 4 } // events
        if (bit === 5) { o += 4 } // state
      }
      conn.syncAlarms.set(alarmId, alarm)
      syncCheckAlarms(conn)
      return
    }
    case 8: // DestroyAlarm
      conn.syncAlarms.delete(conn._u32(4, req))
      return
    case 9: { // QueryAlarm
      const alarm = conn.syncAlarms.get(conn._u32(4, req))
      conn._reply(0, (w) => {
        w.u32(8, alarm?.counter ?? 0)
        const v = alarm?.value ?? 0n
        w.u32(12, Number(v & 0xffffffffn))
        w.u32(16, Number((v >> 32n) & 0xffffffffn))
        w.u32(20, alarm?.testType ?? 2)
        const d = alarm?.delta ?? 0n
        w.u32(24, Number(d & 0xffffffffn))
        w.u32(28, Number((d >> 32n) & 0xffffffffn))
      }, 8)
      return
    }
    case 10: // SetPriority
      conn.syncPriorities.set(conn._u32(4, req), conn._i32(8, req))
      return
    case 11: // GetPriority
      conn._reply(0, (w) =>
        w.i32(8, conn.syncPriorities.get(conn._u32(4, req)) ?? 0))
      return
    case 12: // CreateFence
      conn.syncFences.set(conn._u32(8, req), req[12] !== 0)
      return
    case 13: // TriggerFence
      conn.syncFences.set(conn._u32(4, req), true)
      return
    case 14: // ResetFence
      conn.syncFences.set(conn._u32(4, req), false)
      return
    case 15: // DestroyFence
      conn.syncFences.delete(conn._u32(4, req))
      return
    case 16: // QueryFence
      conn._reply(conn.syncFences.get(conn._u32(4, req)) ? 1 : 0, () => {})
      return
    case 17: // AwaitFence（ブロックしない）
      return
    default:
      conn.shim.unsupported.push(`SYNC minor=${minor}`)
      conn._error(1, 0, SYNC_MAJOR_OPCODE, minor)
  }
}

function glxRequest(conn, req, minor) {
  // GLX は描画実体なし。照会応答のみで、コンテキスト作成は受理するが
  // MakeCurrent 後の GL 描画は行われない（docs に明記）。
  switch (minor) {
    case 7: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 1); w.u32(12, 4) })
      return
    case 19: { // QueryServerString
      const str = new TextEncoder().encode(
        conn._u32(8, req) === 1 ? 'async-vfs-runtime'
          : conn._u32(8, req) === 2 ? '1.4'
            : 'GLX_ARB_create_context GLX_ARB_create_context_profile ' +
              'GLX_EXT_texture_from_pixmap GLX_EXT_import_context ' +
              'GLX_SGIX_fbconfig GLX_SGIX_pbuffer')
      conn._reply(0, (w) => {
        w.u32(8, str.length)
        w.buf.set(str, 32)
      }, pad4(str.length))
      return
    }
    case 18: { // QueryExtensionsString
      const str = new TextEncoder().encode(
        'GLX_ARB_create_context GLX_ARB_create_context_profile ' +
        'GLX_EXT_texture_from_pixmap GLX_EXT_import_context ' +
        'GLX_SGIX_fbconfig GLX_SGIX_pbuffer')
      conn._reply(0, (w) => {
        w.u32(8, str.length)
        w.buf.set(str, 32)
      }, pad4(str.length))
      return
    }
    case 14: { // GetVisualConfigs: 実 Xvfb の形式（値列、40 props）
      const attrs = [
        ROOT_VISUAL, 4, 1, 8, 8, 8, 8, 0, 0, 0, 0, 1, 0, 32, 24, 8,
        0, 0, 0x20, 0x8000, 0x23, 0x8000,
        0x25, 0xffffffff, 0x26, 0xffffffff, 0x27, 0xffffffff,
        0x28, 0xffffffff, 0x24, 0, 0x186a1, 0, 0x186a0, 0,
        0x8028, 0, 0, 0
      ]
      conn._reply(0, (w) => {
        w.u32(8, 1) // numVisuals
        w.u32(12, attrs.length) // numProps
        attrs.forEach((v, i) => w.u32(32 + i * 4, v))
      }, attrs.length * 4)
      return
    }
    case 21: { // GetFBConfigs: 実 Xvfb の属性トークン形式で複数構成
      const makeConfig = (id, doubleBuffer, depth, stencil, alpha) => [
        0x800b, ROOT_VISUAL, // GLX_VISUAL_ID
        0x8013, id, // GLX_FBCONFIG_ID
        0x8012, 1, // GLX_X_RENDERABLE
        4, 1, // GLX_USE_GL
        0x8011, 1, // GLX_RENDER_TYPE RGBA
        5, doubleBuffer, 6, 0, // doublebuffer / stereo
        2, 24 + alpha, // buffer size
        3, 0, 7, 0, // level / aux
        8, 8, 9, 8, 10, 8, 11, alpha, // RGBA sizes
        14, 0, 15, 0, 16, 0, 17, 0, // accum
        12, depth, 13, stencil,
        0x22, 0x8002, // GLX_X_VISUAL_TYPE TrueColor
        0x20, 0x8000, 0x23, 0x8000,
        0x25, 0xffffffff, 0x26, 0xffffffff,
        0x27, 0xffffffff, 0x28, 0xffffffff,
        0x24, 0, 0x8060, 0x8063,
        0x186a1, 0, 0x186a0, 0, 0x8028, 0,
        0x8010, 7, // GLX_DRAWABLE_TYPE
        0x20d0, 1, 0x20d1, 1, 0x20d2, 0, 0x20d3, 7, 0x20d4, 0xffffffff,
        0x8016, 0, 0x8017, 0, 0x8018, 0, 0x8019, 0, 0x801a, 0, 0, 0
      ]
      const configs = [
        makeConfig(0x41, 1, 24, 8, 8),
        makeConfig(0x42, 0, 24, 8, 8),
        makeConfig(0x43, 1, 0, 0, 8),
        makeConfig(0x44, 1, 24, 8, 0),
        makeConfig(0x45, 0, 0, 0, 0)
      ]
      const attrs = configs.flat()
      conn._reply(0, (w) => {
        w.u32(8, configs.length) // numFBConfigs
        w.u32(12, configs[0].length / 2) // numAttribs（ペア数）
        attrs.forEach((v, i) => w.u32(32 + i * 4, v))
      }, attrs.length * 4)
      return
    }
    case 3: // CreateContext: context@4, visual@8, screen@12, share@16
      conn.glxContexts.set(conn._u32(4, req), {
        fbconfig: conn._u32(8, req), drawable: null
      })
      return
    case 24: // CreateNewContext: context@4, fbconfig@8, screen@12
      conn.glxContexts.set(conn._u32(4, req), {
        fbconfig: conn._u32(8, req), drawable: null
      })
      return
    case 34: // CreateContextAttribsARB: context@4, fbconfig@8, screen@12
      conn.glxContexts.set(conn._u32(4, req), {
        fbconfig: conn._u32(8, req), drawable: null
      })
      return
    case 4: // DestroyContext
      conn.glxContexts.delete(conn._u32(4, req))
      return
    case 31: // CreateWindow: screen@4, fbconfig@8, window@12, glxwindow@16
      conn.glxDrawables.set(conn._u32(16, req), conn._u32(12, req))
      return
    case 32: // DestroyWindow
      conn.glxDrawables.delete(conn._u32(4, req))
      return
    case 22: // CreatePixmap: screen@4, fbconfig@8, pixmap@12, glxpixmap@16
      conn.glxDrawables.set(conn._u32(16, req), conn._u32(12, req))
      return
    case 23: // DestroyPixmap
      conn.glxDrawables.delete(conn._u32(4, req))
      return
    case 27: // CreatePbuffer: screen@4, fbconfig@8, pbuffer@12
      conn.glxDrawables.set(conn._u32(12, req), 0)
      return
    case 28: // DestroyPbuffer
      conn.glxDrawables.delete(conn._u32(4, req))
      return
    case 13: // CreateGLXPixmap: screen@4, visual@8, pixmap@12, glxpixmap@16
      conn.glxDrawables.set(conn._u32(16, req), conn._u32(12, req))
      return
    case 15: // DestroyGLXPixmap
      conn.glxDrawables.delete(conn._u32(4, req))
      return
    case 5: { // MakeCurrent: drawable@4, context@8, oldContextTag@12
      const context = conn.glxContexts.get(conn._u32(8, req)) ??
        { fbconfig: 0, drawable: null }
      context.drawable = conn._u32(4, req)
      conn.glxContexts.set(conn._u32(8, req), context)
      conn.glxCurrent = {
        context: conn._u32(8, req), drawable: conn._u32(4, req)
      }
      conn._reply(0, (w) => { w.u32(8, 1) }) // contextTag
      return
    }
    case 26: { // MakeContextCurrent: drawable@4, read@8, context@12
      const context = conn.glxContexts.get(conn._u32(12, req)) ??
        { fbconfig: 0, drawable: null }
      context.drawable = conn._u32(4, req)
      conn.glxContexts.set(conn._u32(12, req), context)
      conn.glxCurrent = {
        context: conn._u32(12, req), drawable: conn._u32(4, req)
      }
      conn._reply(0, (w) => { w.u32(8, 1) })
      return
    }
    case 11: { // SwapBuffers: contextTag@4, drawable@8
      // ソフトウェア提示経路: GLX drawable に対応する X window の
      // backing を再合成して提示する（PutImage 相当）
      const glxDrawable = conn._u32(8, req)
      const windowId = conn.glxDrawables.get(glxDrawable) ?? glxDrawable
      const window = conn.windows.get(windowId)
      if (window != null) conn.touch(window)
      return
    }
    case 6: // IsDirect
      conn._reply(0, () => {})
      return
    case 25: // QueryContext
      conn._reply(0, (w) => { w.u32(8, 0) })
      return
    case 29: // GetDrawableAttributes
      conn._reply(0, (w) => { w.u32(8, 0) })
      return
    case 30: // ChangeDrawableAttributes
      return
    case 16: // VendorPrivateWithReply
      conn._reply(0, (w) => { w.u32(8, 0) })
      return
    case 1: // Render（GL コマンド列。描画実体は持たず受理のみ）
    case 2: // RenderLarge
    case 8: // WaitGL
    case 9: // WaitX
    case 10: // CopyContext
    case 12: // UseXFont
    case 17: // VendorPrivate
    case 20: // ClientInfo
    case 33: // SetClientInfoARB
      return
    default:
      conn.shim.unsupported.push(`GLX minor=${minor}`)
      conn._error(1, 0, GLX_MAJOR_OPCODE, minor)
  }
}

// --- XKEYBOARD 最小実装 ---
// 実 GTK は XKB が無いとキーマップを初期化せずキー入力で落ちるため、
// UseExtension / GetState / GetMap（types・syms・modmap）/ GetNames 等の
// 基本照会に応答する。keycode 8..255、1 type（2 level、Shift で level1）、
// keysym は KEYSYMS 表（小文字/大文字）から生成する。
const XKB_MODMAP = (() => {
  const map = new Uint8Array(248)
  const set = (keycode, mask) => { map[keycode - 8] = mask }
  set(50, 1); set(62, 1) // Shift
  set(66, 2) // Lock
  set(37, 4); set(105, 4) // Control
  set(64, 8); set(108, 8) // Mod1
  set(77, 16) // Mod2
  set(133, 64); set(134, 64) // Mod4
  set(92, 128) // Mod5
  return map
})()

function xkbRequest(conn, req, minor) {
  switch (minor) {
    case 0: // UseExtension
      conn._reply(1, (w) => { w.u16(8, 1); w.u16(12, 0) })
      return
    case 1: { // SelectEvents: deviceSpec@4, affectWhich@6, clear@8,
      // selectAll@10, affectMap@12, map@14
      const affectWhich = conn._u16(6, req)
      const clear = conn._u16(8, req)
      const selectAll = conn._u16(10, req)
      conn.xkbSelection =
        (conn.xkbSelection & ~(affectWhich & clear)) |
        (affectWhich & selectAll)
      const affectMap = conn._u16(12, req)
      conn.xkbDetailMask =
        (conn.xkbDetailMask & ~affectMap) | (affectMap & conn._u16(14, req))
      return
    }
    case 2: // Bell: BellNotify を選択者へ
      for (const target of conn.shim.connections) {
        target._xkbNotify(8, (w) => {
          w.u8(9, req[14] ?? 0) // percent
          w.i16(10, conn._i16(16, req)) // pitch
          w.i16(12, conn._i16(18, req)) // duration
          w.u32(16, conn._u32(24, req)) // window
          w.u32(20, conn._u32(20, req)) // name atom
        })
      }
      return
    case 5: { // LatchLockState: lockGroup@6, latchGroup@7,
      // lockMods@8, latchMods@9, groupLock@10, modsLock@11...
      const lockMods = req[8] ?? 0
      const latchMods = req[9] ?? 0
      const modsLock = req[11] ?? 0
      const prev = conn.modifiers
      conn.modifiers = (prev & ~modsLock) | (lockMods & modsLock) | latchMods
      if (conn.modifiers !== prev) {
        for (const target of conn.shim.connections) {
          target._xkbStateNotify(conn.modifiers, Date.now() >>> 0)
        }
      }
      return
    }
    case 7: // SetControls
      for (const target of conn.shim.connections) {
        target._xkbNotify(3, (w) => { w.u32(12, 0xffffffff) })
      }
      return
    case 9: // SetMap: MapNotify
      for (const target of conn.shim.connections) {
        target._xkbNotify(1, (w) => {
          w.u16(10, 0x7f) // changed: types/syms/modmap 等
          w.u8(12, 8); w.u8(13, 255)
          w.u8(14, 0); w.u8(15, 24)
          w.u8(16, 8); w.u8(17, 248)
        })
      }
      return
    case 11: // SetCompatMap
      for (const target of conn.shim.connections) target._xkbNotify(7)
      return
    case 14: // SetIndicatorMap
      for (const target of conn.shim.connections) target._xkbNotify(5)
      return
    case 16: // SetNamedIndicator
      for (const target of conn.shim.connections) target._xkbNotify(4)
      return
    case 18: // SetNames
      for (const target of conn.shim.connections) {
        target._xkbNotify(6, (w) => { w.u32(12, conn._u32(8, req)) })
      }
      return
    case 20: // SetGeometry（受理のみ）
    case 25: // SetDeviceInfo
    case 26: // SetDebuggingFlags
      return
    case 4: { // GetState
      const mods = conn.modifiers & 0xff
      conn._reply(3, (w) => {
        w.u8(8, mods); w.u8(9, mods) // mods / baseMods
        w.u8(11, 0) // lockedMods
        w.u8(20, mods) // lookupMods
        w.u8(21, mods) // compatLookupMods
      })
      return
    }
    case 6: // GetControls（全ゼロ = 機能無効）
      conn._reply(3, () => {}, 32)
      return
    case 8: { // GetMap
      const nKeys = 248
      const wanted = (conn._u16(6, req) | conn._u16(8, req)) & 0xff
      const present = wanted & (1 | 2 | 4)
      const typesSize = present & 1 ? 8 + (8 + 8) + (8 + 16) + 21 * 8 : 0
      // sym map と keysym はキーごとに交互に並ぶ（実 Xvfb reply で確認）
      const symMapsSize = present & 2 ? nKeys * (8 + 2 * 4) : 0
      const symsSize = 0
      const modMapEntries = [...XKB_MODMAP.entries()].filter(([, m]) => m !== 0)
      const modMapSize = present & 4 ? pad4(modMapEntries.length * 2) : 0
      const total = 40 + typesSize + symMapsSize + symsSize + modMapSize
      conn._reply(3, (w) => {
        w.u8(10, 8) // minKeyCode
        w.u8(11, 255) // maxKeyCode
        w.u16(12, present)
        if (present & 1) {
          w.u8(14, 0); w.u8(15, 24); w.u8(16, 24)
        }
        if (present & 2) {
          w.u8(17, 8) // firstKeySym
          w.u16(18, nKeys * 2) // totalSyms
          w.u8(20, nKeys) // nKeySyms
        }
        if (present & 4) {
          w.u8(31, 8) // firstModMapKey
          w.u8(32, nKeys); w.u8(33, modMapEntries.length)
        }
        let o = 40
        if (present & 1) {
          // type 0 ONE_LEVEL / 1 TWO_LEVEL / 2 ALPHABETIC
          w.u8(o + 4, 1); o += 8
          w.u8(o, 1); w.u8(o + 1, 1); w.u8(o + 4, 2); w.u8(o + 5, 1)
          o += 8
          w.u8(o, 1); w.u8(o + 1, 1); w.u8(o + 2, 1); w.u8(o + 3, 1)
          o += 8
          w.u8(o, 3); w.u8(o + 1, 3); w.u8(o + 4, 2); w.u8(o + 5, 2)
          o += 8
          w.u8(o, 1); w.u8(o + 1, 1); w.u8(o + 2, 1); w.u8(o + 3, 1)
          o += 8
          w.u8(o, 1); w.u8(o + 1, 2); w.u8(o + 2, 1); w.u8(o + 3, 2)
          o += 8
          // 残りは ONE_LEVEL ダミー（実サーバは 24 type 程度返す）
          for (let t = 3; t < 24; t++) { w.u8(o + 4, 1); o += 8 }
        }
        if (present & 2) {
          for (let i = 0; i < nKeys; i++) {
            const ks = KEYSYMS[i] ?? 0
            w.u8(o, ks >= 0x61 && ks <= 0x7a ? 2 : 1) // ktIndex[0]
            w.u8(o + 4, 1) // groupInfo: 1 group
            w.u8(o + 5, 2) // width
            w.u16(o + 6, 2) // nSyms
            w.u32(o + 8, ks)
            w.u32(o + 12, ks >= 0x61 && ks <= 0x7a ? ks - 0x20 : ks)
            o += 16
          }
        }
        if (present & 4) {
          // modmap は疎な (keycode, mask) 対のリスト
          for (const [i, mask] of modMapEntries) {
            w.u8(o++, i + 8); w.u8(o++, mask)
          }
        }
      }, total - 32)
      return
    }
    case 10: // GetCompatMap（空）
      conn._reply(3, (w) => { w.u8(8, req[6] ?? 0) })
      return
    case 12: // GetIndicatorState
      conn._reply(3, (w) => { w.u32(8, 0) })
      return
    case 13: // GetIndicatorMap
      conn._reply(3, (w) => {
        w.u32(8, conn._u32(8, req)) // which
        w.u32(12, 0) // realIndicators
        w.u8(16, 0) // nIndicators
      })
      return
    case 15: // GetNamedIndicator（found=0）
      conn._reply(3, (w) => { w.u32(8, conn._u32(12, req)) })
      return
    case 17: { // GetNames: which@8。名前実体（atom 群）を返す
      const which = conn._u32(8, req)
      const atomFor = (name) => {
        let atom = conn.atoms.get(name)
        if (atom == null) {
          atom = conn.shim.nextAtom++
          conn.atoms.set(name, atom)
        }
        return atom
      }
      const typeNames = ['ONE_LEVEL', 'TWO_LEVEL', 'ALPHABETIC']
      const ktLevelNames = ['Any', 'Shift', 'Alpha', 'Shift']
      const indicatorNames = ['Caps Lock', 'Num Lock', 'Scroll Lock']
      const indicatorsMask = 0x7
      const keyName = (keycode) => {
        const known = {
          9: 'ESC', 22: 'BKSP', 23: 'TAB', 36: 'RTRN', 37: 'LCTL',
          50: 'LFSH', 62: 'RTSH', 64: 'LALT', 65: 'SPCE', 66: 'CAPS',
          105: 'RCTL', 108: 'RALT', 133: 'LWIN', 134: 'RWIN'
        }
        if (known[keycode] != null) return known[keycode]
        const ks = KEYSYMS[keycode - 8]
        if (ks >= 0x61 && ks <= 0x7a) {
          return `AD${String(keycode).padStart(2, '0')}`.slice(0, 4)
        }
        return `K${String(keycode).padStart(3, '0')}`
      }
      const parts = []
      const pushAtoms = (names) => {
        const buf = new Uint8Array(names.length * 4)
        const view = new DataView(buf.buffer)
        names.forEach((name, i) =>
          view.setUint32(i * 4, atomFor(name), conn.littleEndian))
        parts.push(buf)
      }
      // which ビット順にデータが並ぶ（XKB 仕様）
      if (which & (1 << 0)) pushAtoms(['evdev+aliases(qwerty)']) // keycodes
      if (which & (1 << 1)) pushAtoms(['pc(pc105)']) // geometry
      if (which & (1 << 2)) pushAtoms(['pc+us']) // symbols
      if (which & (1 << 3)) pushAtoms(['pc+us']) // physSymbols
      if (which & (1 << 4)) pushAtoms(['complete']) // types
      if (which & (1 << 5)) pushAtoms(['complete']) // compat
      if (which & (1 << 6)) pushAtoms(typeNames) // keyTypeNames
      if (which & (1 << 7)) pushAtoms(ktLevelNames) // ktLevelNames
      if (which & (1 << 8)) pushAtoms(indicatorNames) // indicators
      if (which & (1 << 9)) { // keyNames: 248 x 4 バイト名
        const buf = new Uint8Array(248 * 4)
        for (let kc = 8; kc <= 255; kc++) {
          const name = keyName(kc).padEnd(4, '\0').slice(0, 4)
          for (let i = 0; i < 4; i++) {
            buf[(kc - 8) * 4 + i] = name.charCodeAt(i) || 0
          }
        }
        parts.push(buf)
      }
      // keyAliases(10) / rgNames(11) は 0 件
      if (which & (1 << 12)) pushAtoms(['English (US)']) // groupNames
      const extra = parts.reduce((n, part) => n + pad4(part.length), 0)
      conn._reply(3, (w) => {
        w.u32(8, which)
        w.u8(12, 8); w.u8(13, 255) // min/max keycode
        w.u8(14, typeNames.length) // nTypes
        w.u8(15, 1) // groupNames
        w.u16(16, 0) // virtualMods
        w.u8(18, 8); w.u8(19, 248) // firstKey / nKeys
        w.u32(20, indicatorsMask)
        w.u8(24, 0) // nRadioGroups
        w.u8(25, 0) // nKeyAliases
        w.u16(26, ktLevelNames.length) // nKTLevels
        let o = 32
        for (const part of parts) {
          w.buf.set(part, o)
          o += pad4(part.length)
        }
      }, extra)
      return
    }
    case 19: { // GetGeometry: name@8。最小ジオメトリ（要素なし）
      const nameAtom = conn._u32(8, req)
      conn._reply(3, (w) => {
        w.u32(8, nameAtom)
        w.u8(12, 1) // found
        w.u16(14, 450) // widthMM
        w.u16(16, 150) // heightMM
        // nProperties/nColors/nShapes/nSections/nDoodads/nKeyAliases = 0
      })
      return
    }
    case 22: { // ListComponents: maxNames@6
      const maxNames = conn._u16(6, req)
      const categories = [
        ['default'], ['evdev+aliases(qwerty)'], ['complete'],
        ['complete'], ['pc+us'], ['pc(pc105)']
      ].map((names) => names.slice(0, Math.max(0, maxNames)))
      const parts = categories.map((names) => {
        const chunks = []
        for (const name of names) {
          const encoded = new TextEncoder().encode(name)
          chunks.push(Uint8Array.of(encoded.length), encoded)
        }
        const total = chunks.reduce((n, c) => n + c.length, 0)
        const buf = new Uint8Array(pad4(total))
        let o = 0
        for (const chunk of chunks) { buf.set(chunk, o); o += chunk.length }
        return buf
      })
      const extra = parts.reduce((n, part) => n + part.length, 0)
      conn._reply(3, (w) => {
        categories.forEach((names, i) => w.u16(8 + i * 2, names.length))
        let o = 32
        for (const part of parts) { w.buf.set(part, o); o += part.length }
      }, extra)
      return
    }
    case 23: { // GetKbdByName: need@6, want@8, load@10
      // コンポーネント実体の転送は行わず found=0 で返す
      // （実体を返す場合は GetMap/GetNames 相当データの追記が必要）
      conn._reply(3, (w) => {
        w.u8(8, 8); w.u8(9, 255) // min/max keycode
        w.u8(10, 0) // loaded
        w.u8(11, 0) // newKeyboard
        w.u16(12, 0) // found
        w.u16(14, 0x7f) // reported
      })
      return
    }
    case 21: // PerClientFlags
      conn._reply(3, (w) => {
        w.u32(8, 0) // supported
        w.u32(12, 0) // value
      })
      return
    case 24: // GetDeviceInfo（最小）
      conn._reply(3, (w) => {
        w.u8(8, 0) // present
        w.u8(9, 0) // supported
        w.u16(10, 0) // unsupported
      })
      return
    default:
      conn.shim.unsupported.push(`XKB minor=${minor}`)
      conn._error(1, 0, XKB_MAJOR_OPCODE, minor) // BadRequest
  }
}

function dri3Request(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 1); w.u32(12, 2) })
      return
    case 1: // Open: fd は ancillary 前提。ハンドル置換では実 Mesa は
      // mmap できないため、nfd=0 で失敗を返す
      conn._reply(0, (w) => { w.u8(8, 0) }) // nfd
      return
    case 2: // PixmapFromBuffer
    case 3: // BufferFromPixmap
      conn._reply(0, (w) => { w.u8(8, 0) })
      return
    default:
      conn.shim.unsupported.push(`DRI3 minor=${minor}`)
      conn._error(1, 0, DRI3_MAJOR_OPCODE, minor)
  }
}

function presentRequest(conn, req, minor) {
  switch (minor) {
    case 0: // QueryVersion
      conn._reply(0, (w) => { w.u32(8, 1); w.u32(12, 2) })
      return
    case 1: // Pixmap: 受理のみ（提示は shim 合成側で即時）
    case 2: // NotifyMSC
    case 3: // SelectInput
      return
    case 4: // QueryCapabilities
      conn._reply(0, (w) => { w.u32(8, 0) })
      return
    default:
      conn.shim.unsupported.push(`Present minor=${minor}`)
      conn._error(1, 0, PRESENT_MAJOR_OPCODE, minor)
  }
}

const EXT_HANDLERS = {
  [DRI3_MAJOR_OPCODE]: dri3Request,
  [PRESENT_MAJOR_OPCODE]: presentRequest,
  [RANDR_MAJOR_OPCODE]: randrRequest,
  [XFIXES_MAJOR_OPCODE]: xfixesRequest,
  [COMPOSITE_MAJOR_OPCODE]: compositeRequest,
  [DAMAGE_MAJOR_OPCODE]: damageRequest,
  [SHAPE_MAJOR_OPCODE]: shapeRequest,
  [SYNC_MAJOR_OPCODE]: syncRequest,
  [GLX_MAJOR_OPCODE]: glxRequest,
  [XKB_MAJOR_OPCODE]: xkbRequest
}
