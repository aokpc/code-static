"""PySide6.QtGui 互換シムの最小サブセット。

QColor / QPen / QBrush / QFont / QPainter / QPaintEvent / QKeyEvent /
QMouseEvent / QWheelEvent、QAction、QStandardItem / QStandardItemModel
（実 PySide6 でも QtGui 配置）。描画先は tkinter シムの _Raster
（BGRA フレームバッファ）を再利用する。QPainter は paintEvent 内
での使用を想定する。QGuiApplication は QtWidgets.QApplication の
別名を遅延解決する（循環 import 回避）。
"""

from _avfs_unimplemented import (
    _UnimplementedFallback,
    module_unimplemented as _module_unimplemented)
from .QtCore import (
    QAbstractItemModel, QEvent, QModelIndex, QObject, QPoint, QRect,
    Qt, Signal,
)

_NAMED_COLORS = {
    "black": (0, 0, 0), "white": (255, 255, 255), "red": (255, 0, 0),
    "green": (0, 128, 0), "lime": (0, 255, 0), "blue": (0, 0, 255),
    "yellow": (255, 255, 0), "cyan": (0, 255, 255),
    "magenta": (255, 0, 255), "gray": (128, 128, 128),
    "grey": (128, 128, 128), "lightgray": (211, 211, 211),
    "darkgray": (169, 169, 169), "orange": (255, 165, 0),
    "purple": (128, 0, 128), "brown": (165, 42, 42),
    "pink": (255, 192, 203), "navy": (0, 0, 128), "teal": (0, 128, 128),
    "silver": (192, 192, 192), "gold": (255, 215, 0),
    "skyblue": (135, 206, 235), "lightblue": (173, 216, 230),
    "lightgreen": (144, 238, 144), "transparent": None,
}


def _to_rgb(color):
    """QColor / 色名 / #rrggbb / (r,g,b) を (r,g,b) か None にする。"""
    if color is None:
        return None
    if isinstance(color, QColor):
        return color._rgb
    if isinstance(color, QBrush):
        return color._color._rgb if color._color else None
    if isinstance(color, (tuple, list)) and len(color) >= 3:
        return tuple(int(c) & 0xFF for c in color[:3])
    if isinstance(color, str):
        s = color.strip().lower()
        if s.startswith("#") and len(s) == 7:
            return (int(s[1:3], 16), int(s[3:5], 16), int(s[5:7], 16))
        return _NAMED_COLORS.get(s, (0, 0, 0))
    return (0, 0, 0)


class QColor(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'alpha', 'alphaF', 'blueF', 'convertTo', 'cyan', 'darker', 'fromHsl', 'fromHsv', 'fromRgb', 'getHsl', 'getHsv', 'getRgb', 'greenF', 'hslHue', 'hslLightness', 'hslSaturation', 'hsvHue', 'hsvSaturation', 'hue', 'lighter', 'magenta', 'redF', 'rgb', 'rgba', 'saturation', 'setAlpha', 'setAlphaF', 'setBlue', 'setBlueF', 'setCmyk', 'setGreen', 'setGreenF', 'setHsl', 'setHsv', 'setRed', 'setRedF', 'setRgb', 'setRgba', 'toHsl', 'toHsv', 'toRgb', 'value', 'yellow'})
    def __init__(self, *args):
        if len(args) == 1:
            self._rgb = _to_rgb(args[0])
        elif len(args) >= 3:
            self._rgb = tuple(int(c) & 0xFF for c in args[:3])
        else:
            self._rgb = (0, 0, 0)

    def red(self):
        return self._rgb[0] if self._rgb else 0

    def green(self):
        return self._rgb[1] if self._rgb else 0

    def blue(self):
        return self._rgb[2] if self._rgb else 0

    def name(self):
        if self._rgb is None:
            return "#00000000"
        return "#%02x%02x%02x" % self._rgb

    def isValid(self):
        return self._rgb is not None

    def __eq__(self, other):
        return isinstance(other, QColor) and self._rgb == other._rgb


class QPen(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'capStyle', 'dashOffset', 'dashPattern', 'isCosmetic', 'isSolid', 'joinStyle', 'miterLimit', 'setCapStyle', 'setCosmetic', 'setDashOffset', 'setDashPattern', 'setJoinStyle', 'setMiterLimit', 'setStyle', 'setWidthF', 'style', 'widthF'})
    def __init__(self, color=None, width=1):
        if isinstance(color, QPen):
            self._color, self._width = color._color, color._width
        else:
            self._color = QColor(color) if color is not None \
                else QColor(0, 0, 0)
            self._width = int(width)

    def color(self):
        return self._color

    def setColor(self, color):
        self._color = QColor(color)

    def width(self):
        return self._width

    def setWidth(self, width):
        self._width = int(width)


class QBrush(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'gradient', 'isOpaque', 'matrix', 'setMatrix', 'setStyle', 'setTexture', 'setTextureImage', 'setTransform', 'style', 'texture', 'textureImage', 'transform'})
    def __init__(self, color=None):
        self._color = QColor(color) if color is not None else None

    def color(self):
        return self._color if self._color else QColor(0, 0, 0)

    def setColor(self, color):
        self._color = QColor(color)


class QFont(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'capitalization', 'exactMatch', 'fixedPitch', 'fromString', 'isCopyOf', 'italic', 'kerning', 'letterSpacing', 'overline', 'pixelSize', 'resolve', 'setCapitalization', 'setFixedPitch', 'setItalic', 'setKerning', 'setLetterSpacing', 'setOverline', 'setPixelSize', 'setStretch', 'setStrikeOut', 'setStyle', 'setStyleHint', 'setStyleName', 'setStyleStrategy', 'setUnderline', 'setWordSpacing', 'stretch', 'strikeOut', 'style', 'styleHint', 'styleName', 'styleStrategy', 'toString', 'underline', 'wordSpacing'})
    """受理のみ（描画は固定ビットマップフォント）。"""

    class Weight:
        Thin = 100
        ExtraLight = 200
        Light = 300
        Normal = 400
        Medium = 500
        DemiBold = 600
        Bold = 700
        ExtraBold = 800
        Black = 900

    Thin = Weight.Thin
    Light = Weight.Light
    Normal = Weight.Normal
    Bold = Weight.Bold
    Black = Weight.Black

    def __init__(self, family="", point_size=-1, weight=-1):
        self._family = family
        self._point_size = point_size
        self._weight = weight
        self._bold = weight == QFont.Weight.Bold

    def setPointSize(self, size):
        self._point_size = size

    def pointSize(self):
        return self._point_size

    def setFamily(self, family):
        self._family = family

    def family(self):
        return self._family

    def setBold(self, bold):
        self._bold = bool(bold)

    def bold(self):
        return self._bold

    def setWeight(self, weight):
        self._weight = weight

    def weight(self):
        return self._weight


class QPalette(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'alternateBase', 'base', 'brightText', 'button', 'buttonText', 'dark', 'highlight', 'highlightedText', 'light', 'link', 'linkVisited', 'mid', 'midlight', 'placeholderText', 'resolve', 'setBrush', 'shadow', 'text', 'toolTipBase', 'toolTipText', 'window', 'windowText'})
    """色役割の保持のみ（描画は既定色中心）。"""

    class ColorRole:
        Window = 10
        WindowText = 0
        Base = 9
        Text = 6
        Button = 1
        ButtonText = 8
        Highlight = 12
        HighlightedText = 13

    Window = ColorRole.Window
    WindowText = ColorRole.WindowText
    Base = ColorRole.Base
    Text = ColorRole.Text
    Button = ColorRole.Button
    ButtonText = ColorRole.ButtonText
    Highlight = ColorRole.Highlight
    HighlightedText = ColorRole.HighlightedText

    def __init__(self, color=None):
        self._colors = {}
        if color is not None:
            self._colors[QPalette.Window] = QColor(color)

    def setColor(self, role, color):
        self._colors[role] = color if isinstance(color, QColor) \
            else QColor(color)

    def color(self, role):
        return self._colors.get(role, QColor(240, 240, 240))


class QPaintEvent(QEvent):
    def __init__(self, rect=None):
        super().__init__(12)  # QEvent.Paint
        self._rect = rect if rect is not None else QRect()

    def rect(self):
        return self._rect


class QMouseEvent(QEvent):
    def __init__(self, x, y, button=Qt.LeftButton):
        super().__init__(2)
        self._x, self._y = int(x), int(y)
        self._button = button

    def x(self):
        return self._x

    def y(self):
        return self._y

    def pos(self):
        return QPoint(self._x, self._y)

    def button(self):
        return self._button


class QWheelEvent(QEvent):
    """ホイールイベント。angleDelta は Qt 慣習（上/左回転が正）。

    シム内部用に _axis（0=縦/1=横）と _steps（下/右が正の
    ノッチ数、ブラウザ delta 換算）も持つ。
    """

    def __init__(self, x=0, y=0, angle_delta=None, axis=0, steps=0):
        super().__init__(31)  # QEvent.Wheel
        self._x, self._y = int(x), int(y)
        if angle_delta is None:
            angle_delta = QPoint(
                -steps * 120 if axis == 1 else 0,
                -steps * 120 if axis == 0 else 0)
        self._angle_delta = angle_delta
        self._axis = axis
        self._steps = steps

    def x(self):
        return self._x

    def y(self):
        return self._y

    def pos(self):
        return QPoint(self._x, self._y)

    def position(self):
        return self.pos()

    def angleDelta(self):
        return self._angle_delta

    def pixelDelta(self):
        return QPoint(0, 0)

    def delta(self):
        # 旧 Qt API。縦ホイールの angleDelta.y 相当
        return self._angle_delta.y()


class QKeyEvent(QEvent):
    def __init__(self, key, text="", modifiers=Qt.NoModifier):
        super().__init__(6)
        self._key = key
        self._text = text
        self._modifiers = modifiers

    def key(self):
        return self._key

    def text(self):
        return self._text

    def modifiers(self):
        return self._modifiers


class QPainter(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'background', 'backgroundMode', 'boundingRect', 'brushOrigin', 'clipBoundingRect', 'clipPath', 'clipRegion', 'combinedTransform', 'compositionMode', 'device', 'deviceTransform', 'drawArc', 'drawChord', 'drawConvexPolygon', 'drawImage', 'drawPath', 'drawPicture', 'drawPie', 'drawPixmap', 'drawPoint', 'drawPoints', 'drawPolygon', 'drawPolyline', 'drawRoundedRect', 'drawStaticText', 'drawTiledPixmap', 'eraseRect', 'fillPath', 'font', 'fontInfo', 'fontMetrics', 'hasClipping', 'layoutDirection', 'opacity', 'paintEngine', 'renderHints', 'resetTransform', 'restore', 'rotate', 'save', 'scale', 'setBackground', 'setBackgroundMode', 'setBrushOrigin', 'setClipPath', 'setClipRect', 'setClipRegion', 'setClipping', 'setCompositionMode', 'setLayoutDirection', 'setOpacity', 'setRenderHint', 'setRenderHints', 'setTransform', 'setViewport', 'setViewTransformEnabled', 'setWindow', 'setWorldMatrixEnabled', 'setWorldTransform', 'shear', 'strokePath', 'testRenderHint', 'transform', 'translate', 'viewport', 'viewTransformEnabled', 'window', 'worldMatrixEnabled', 'worldTransform'})
    """paintEvent 内で使う最小 QPainter。

    QWidget.paintEvent の実行中だけ有効（ウィジェットの絶対位置を
    オフセットとして _Raster へ描く）。begin/end は受理のみ。
    """

    def __init__(self, device=None):
        self._device = device
        self._pen = QPen()
        self._brush = QBrush()
        self._font = QFont()
        # QWidget 側が paintEvent 前に差し込む描画文脈
        self._raster = getattr(device, "_paint_raster", None)
        self._ox = getattr(device, "_paint_ox", 0)
        self._oy = getattr(device, "_paint_oy", 0)

    def begin(self, device):
        self.__init__(device)
        return self._raster is not None

    def end(self):
        return True

    def isActive(self):
        return self._raster is not None

    def setPen(self, pen):
        self._pen = pen if isinstance(pen, QPen) else QPen(pen)

    def pen(self):
        return self._pen

    def setBrush(self, brush):
        self._brush = brush if isinstance(brush, QBrush) else QBrush(brush)

    def brush(self):
        return self._brush

    def setFont(self, font):
        self._font = font

    def _rect_args(self, args):
        if len(args) == 1 and isinstance(args[0], QRect):
            r = args[0]
            return r.x(), r.y(), r.width(), r.height()
        x, y, w, h = args[:4]
        return int(x), int(y), int(w), int(h)

    def fillRect(self, *args):
        if self._raster is None:
            return
        if len(args) == 2 and isinstance(args[0], QRect):
            x, y, w, h = self._rect_args(args[:1])
            color = _to_rgb(args[1])
        elif len(args) == 5:
            x, y, w, h = self._rect_args(args[:4])
            color = _to_rgb(args[4])
        else:
            x, y, w, h = self._rect_args(args)
            color = _to_rgb(self._brush)
        self._raster.fill_rect(self._ox + x, self._oy + y, w, h, color)

    def drawRect(self, *args):
        if self._raster is None:
            return
        x, y, w, h = self._rect_args(args)
        fill = _to_rgb(self._brush)
        if fill is not None:
            self._raster.fill_rect(self._ox + x, self._oy + y, w, h, fill)
        self._raster.rect_outline(
            self._ox + x, self._oy + y, w, h,
            _to_rgb(self._pen._color), max(1, self._pen._width))

    def drawLine(self, *args):
        if self._raster is None:
            return
        if len(args) == 2 and isinstance(args[0], QPoint):
            x0, y0, x1, y1 = args[0].x(), args[0].y(), \
                args[1].x(), args[1].y()
        else:
            x0, y0, x1, y1 = (int(v) for v in args[:4])
        self._raster.line(
            self._ox + x0, self._oy + y0, self._ox + x1, self._oy + y1,
            _to_rgb(self._pen._color), max(1, self._pen._width))

    def drawEllipse(self, *args):
        if self._raster is None:
            return
        x, y, w, h = self._rect_args(args)
        self._raster.oval(
            self._ox + x, self._oy + y, w, h,
            _to_rgb(self._brush), _to_rgb(self._pen._color),
            max(1, self._pen._width))

    def drawText(self, *args):
        if self._raster is None:
            return
        # drawText(x, y, text) / drawText(rect, flags, text)
        if len(args) >= 3 and isinstance(args[0], QRect):
            rect, text = args[0], str(args[2])
            import tkinter as _tk_shim
            tw, th = _tk_shim._text_size(text)
            x = rect.x() + max(0, (rect.width() - tw) // 2)
            y = rect.y() + max(0, (rect.height() - th) // 2)
        elif len(args) >= 3:
            x, y, text = int(args[0]), int(args[1]), str(args[2])
            # Qt の drawText(x, y) はベースライン指定。字形高さ分上げる
            y -= 14
        else:
            return
        self._raster.text(
            self._ox + x, self._oy + y, text, _to_rgb(self._pen._color))


class QAction(QObject):
    _unimplemented_methods = frozenset({
        'actionGroup', 'associatedObjects', 'autoRepeat', 'font',
        'hover', 'icon', 'iconText', 'isHovered',
        'isIconVisibleInMenu', 'priority', 'setActionGroup',
        'setAutoRepeat', 'setFont', 'setIcon', 'setIconText',
        'setIconVisibleInMenu', 'setPriority', 'setStatusTip',
        'setToolTip', 'setWhatsThis', 'showStatusText', 'statusTip',
        'toggle', 'toolTip', 'whatsThis',
    })
    """メニュー/ツールバー用アクション（実 PySide6 でも QtGui 配置）。

    triggered(checked) / toggled(checked) シグナル、checkable、
    enabled、区切り（setSeparator）、サブメニュー保持（setMenu）。
    ショートカットは保持のみでキー配送はしない。
    """

    triggered = Signal(bool)
    toggled = Signal(bool)
    changed = Signal()

    def __init__(self, text="", parent=None):
        if isinstance(text, QObject) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._enabled = True
        self._checkable = False
        self._checked = False
        self._separator = False
        self._menu = None
        self._shortcut = ""
        self._data = None
        self._visible = True

    def text(self):
        return self._text

    def setText(self, text):
        self._text = str(text)
        self.changed.emit()

    def isEnabled(self):
        return self._enabled

    def setEnabled(self, enabled):
        self._enabled = bool(enabled)
        self.changed.emit()

    def isCheckable(self):
        return self._checkable

    def setCheckable(self, checkable):
        self._checkable = bool(checkable)
        self.changed.emit()

    def isChecked(self):
        return self._checked

    def setChecked(self, checked):
        checked = bool(checked)
        if checked != self._checked:
            self._checked = checked
            self.toggled.emit(checked)
            self.changed.emit()

    def isSeparator(self):
        return self._separator

    def setSeparator(self, separator):
        self._separator = bool(separator)
        self.changed.emit()

    def menu(self):
        return self._menu

    def setMenu(self, menu):
        self._menu = menu
        self.changed.emit()

    def setShortcut(self, shortcut):
        self._shortcut = str(shortcut)

    def shortcut(self):
        return self._shortcut

    def setData(self, data):
        self._data = data

    def data(self):
        return self._data

    def setVisible(self, visible):
        self._visible = bool(visible)
        self.changed.emit()

    def isVisible(self):
        return self._visible

    def trigger(self):
        if not self._enabled or self._separator:
            return
        if self._checkable:
            self.setChecked(not self._checked)
        self.triggered.emit(self._checked)


class QStandardItem(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'accessibleDescription', 'accessibleText', 'appendColumn', 'appendRow', 'appendRows', 'background', 'child', 'clearData', 'clone', 'columnCount', 'font', 'foreground', 'hasChildren', 'icon', 'insertColumn', 'insertColumns', 'insertRow', 'insertRows', 'isAutoTristate', 'isDragEnabled', 'isDropEnabled', 'isEnabled', 'isSelectable', 'isTristate', 'isUserTristate', 'parent', 'removeColumn', 'removeColumns', 'removeRow', 'removeRows', 'rowCount', 'setAccessibleDescription', 'setAccessibleText', 'setAutoTristate', 'setBackground', 'setChild', 'setColumnCount', 'setDragEnabled', 'setDropEnabled', 'setEnabled', 'setFlags', 'setFont', 'setForeground', 'setIcon', 'setRowCount', 'setSelectable', 'setSizeHint', 'setStatusTip', 'setToolTip', 'setTristate', 'setUserTristate', 'setWhatsThis', 'sizeHint', 'sortChildren', 'statusTip', 'takeChild', 'takeColumn', 'takeRow', 'toolTip', 'type', 'whatsThis'})
    """QStandardItemModel のセル。text と role 別データを保持する。"""

    def __init__(self, text=""):
        self._data = {}
        if text is not None and str(text) != "":
            self._data[Qt.DisplayRole] = str(text)
        self._editable = True
        self._checkable = False
        self._model = None
        self._row = -1
        self._column = -1

    def text(self):
        value = self._data.get(Qt.DisplayRole, "")
        return "" if value is None else str(value)

    def setText(self, text):
        self.setData(str(text), Qt.DisplayRole)

    def data(self, role=Qt.DisplayRole):
        if role == Qt.EditRole and role not in self._data:
            return self._data.get(Qt.DisplayRole)
        if role == Qt.DisplayRole and role not in self._data:
            return self._data.get(Qt.EditRole)
        return self._data.get(role)

    def setData(self, value, role=Qt.UserRole + 1):
        # 既定 role は実 Qt と同じ UserRole + 1。表示文字列は
        # setText / DisplayRole を使う。
        self._data[role] = value
        if role in (Qt.DisplayRole, Qt.EditRole):
            # 実 Qt と同じく Display / Edit は同じ文字列を指す
            self._data[Qt.DisplayRole] = value
            self._data[Qt.EditRole] = value
        if self._model is not None and self._row >= 0:
            index = self._model.index(self._row, self._column)
            self._model.dataChanged.emit(index, index)
            self._model.itemChanged.emit(self)

    def row(self):
        return self._row

    def column(self):
        return self._column

    def index(self):
        if self._model is None or self._row < 0:
            return QModelIndex()
        return self._model.index(self._row, self._column)

    def model(self):
        return self._model

    def isEditable(self):
        return self._editable

    def setEditable(self, editable):
        self._editable = bool(editable)

    def isCheckable(self):
        return self._checkable

    def setCheckable(self, checkable):
        self._checkable = bool(checkable)

    def checkState(self):
        return self._data.get(Qt.CheckStateRole, Qt.Unchecked)

    def setCheckState(self, state):
        self.setData(int(state), Qt.CheckStateRole)

    def __repr__(self):
        return f"QStandardItem({self.text()!r})"


class QStandardItemModel(QAbstractItemModel):
    """フラットな表モデル（実 PySide6 でも QtGui 配置）。

    appendRow / setItem / item / data / setData / rowCount /
    columnCount、ヘッダラベル、行・列の挿入/削除/クリア。
    ツリー（子アイテム）は持たない。
    """

    itemChanged = Signal(QStandardItem)

    def __init__(self, *args, parent=None):
        rows = columns = 0
        int_args = []
        for arg in args:
            if isinstance(arg, QObject):
                parent = arg
            elif isinstance(arg, int):
                int_args.append(arg)
        if int_args:
            rows = int_args[0]
        if len(int_args) > 1:
            columns = int_args[1]
        super().__init__(parent)
        self._rows = []  # list[list[QStandardItem|None]]
        self._column_count = columns
        self._h_headers = []
        self._v_headers = []
        if rows or columns:
            self.setRowCount(rows)
            self.setColumnCount(columns)

    # --- 内部 ---

    def _ensure(self, row, column):
        while len(self._rows) <= row:
            self._rows.append([None] * self._column_count)
        if column >= self._column_count:
            self._column_count = column + 1
            for cells in self._rows:
                cells.extend([None] * (self._column_count - len(cells)))

    def _place(self, row, column, item):
        old = self._rows[row][column]
        if old is not None and old is not item:
            old._model, old._row, old._column = None, -1, -1
        self._rows[row][column] = item
        if item is not None:
            item._model, item._row, item._column = self, row, column

    def _reindex(self):
        for r, cells in enumerate(self._rows):
            for c, item in enumerate(cells):
                if item is not None:
                    item._model, item._row, item._column = self, r, c

    @staticmethod
    def _as_item(value):
        if value is None or isinstance(value, QStandardItem):
            return value
        return QStandardItem(str(value))

    # --- 寸法 ---

    def rowCount(self, parent=None):
        if parent is not None and parent.isValid():
            return 0
        return len(self._rows)

    def columnCount(self, parent=None):
        if parent is not None and parent.isValid():
            return 0
        return self._column_count

    def setRowCount(self, rows):
        rows = max(0, int(rows))
        if rows < len(self._rows):
            first = rows
            last = len(self._rows) - 1
            removed = self._rows[rows:]
            self._rows = self._rows[:rows]
            for cells in removed:
                for item in cells:
                    if item is not None:
                        item._model, item._row, item._column = None, -1, -1
            self.rowsRemoved.emit(QModelIndex(), first, last)
        elif rows > len(self._rows):
            first = len(self._rows)
            while len(self._rows) < rows:
                self._rows.append([None] * self._column_count)
            self.rowsInserted.emit(QModelIndex(), first, rows - 1)

    def setColumnCount(self, columns):
        columns = max(0, int(columns))
        if columns == self._column_count:
            return
        old = self._column_count
        self._column_count = columns
        for cells in self._rows:
            if columns > len(cells):
                cells.extend([None] * (columns - len(cells)))
            else:
                for item in cells[columns:]:
                    if item is not None:
                        item._model, item._row, item._column = None, -1, -1
                del cells[columns:]
        if columns > old:
            self.columnsInserted.emit(QModelIndex(), old, columns - 1)
        else:
            self.columnsRemoved.emit(QModelIndex(), columns, old - 1)

    # --- アイテム操作 ---

    def appendRow(self, items):
        if not isinstance(items, (list, tuple)):
            items = [items]
        row = len(self._rows)
        self._ensure(row, max(len(items) - 1, 0))
        for column, value in enumerate(items):
            self._place(row, column, self._as_item(value))
        self.rowsInserted.emit(QModelIndex(), row, row)

    def appendColumn(self, items):
        column = self._column_count
        for row, value in enumerate(items):
            self._ensure(row, column)
            self._place(row, column, self._as_item(value))
        self.columnsInserted.emit(QModelIndex(), column, column)

    def insertRow(self, row, items=None):
        row = max(0, min(int(row), len(self._rows)))
        if items is None:
            items = []
        elif not isinstance(items, (list, tuple)):
            items = [items]
        self._rows.insert(row, [None] * self._column_count)
        if items:
            self._ensure(row, len(items) - 1)
            for column, value in enumerate(items):
                self._place(row, column, self._as_item(value))
        self._reindex()
        self.rowsInserted.emit(QModelIndex(), row, row)
        return True

    def removeRow(self, row, parent=None):
        if not 0 <= row < len(self._rows):
            return False
        cells = self._rows.pop(row)
        for item in cells:
            if item is not None:
                item._model, item._row, item._column = None, -1, -1
        self._reindex()
        self.rowsRemoved.emit(QModelIndex(), row, row)
        return True

    def removeRows(self, row, count, parent=None):
        ok = True
        for _ in range(count):
            ok = self.removeRow(row) and ok
        return ok

    def setItem(self, row, column, item):
        self._ensure(row, column)
        self._place(row, column, self._as_item(item))
        index = self.index(row, column)
        self.dataChanged.emit(index, index)

    def item(self, row, column=0):
        if 0 <= row < len(self._rows) and \
                0 <= column < self._column_count:
            return self._rows[row][column]
        return None

    def itemFromIndex(self, index):
        if index is None or not index.isValid():
            return None
        return self.item(index.row(), index.column())

    def indexFromItem(self, item):
        if item is None or item._model is not self:
            return QModelIndex()
        return self.index(item._row, item._column)

    def takeItem(self, row, column=0):
        item = self.item(row, column)
        if item is not None:
            self._place(row, column, None)
            index = self.index(row, column)
            self.dataChanged.emit(index, index)
        return item

    def clear(self):
        for cells in self._rows:
            for item in cells:
                if item is not None:
                    item._model, item._row, item._column = None, -1, -1
        self._rows = []
        self._column_count = 0
        self._h_headers = []
        self._v_headers = []
        self.modelReset.emit()

    # --- データ ---

    def data(self, index, role=Qt.DisplayRole):
        item = self.itemFromIndex(index)
        return item.data(role) if item is not None else None

    def setData(self, index, value, role=Qt.EditRole):
        if index is None or not index.isValid():
            return False
        item = self.itemFromIndex(index)
        if item is None:
            item = QStandardItem()
            self._ensure(index.row(), index.column())
            self._place(index.row(), index.column(), item)
        # QStandardItem.setData が dataChanged / itemChanged を出す
        item.setData(value, role)
        return True

    def flags(self, index):
        item = self.itemFromIndex(index)
        if item is None:
            return Qt.NoItemFlags
        flags = Qt.ItemIsEnabled | Qt.ItemIsSelectable
        if item.isEditable():
            flags |= Qt.ItemIsEditable
        if item.isCheckable():
            flags |= Qt.ItemIsUserCheckable
        return flags

    # --- ヘッダ ---

    def setHorizontalHeaderLabels(self, labels):
        self._h_headers = [str(label) for label in labels]
        if len(self._h_headers) > self._column_count:
            self.setColumnCount(len(self._h_headers))
        self.headerDataChanged.emit(
            Qt.Horizontal, 0, max(len(self._h_headers) - 1, 0))

    def setVerticalHeaderLabels(self, labels):
        self._v_headers = [str(label) for label in labels]
        self.headerDataChanged.emit(
            Qt.Vertical, 0, max(len(self._v_headers) - 1, 0))

    def setHorizontalHeaderItem(self, column, item):
        item = self._as_item(item)
        while len(self._h_headers) <= column:
            self._h_headers.append("")
        self._h_headers[column] = item.text() if item else ""
        if column >= self._column_count:
            self.setColumnCount(column + 1)
        self.headerDataChanged.emit(Qt.Horizontal, column, column)

    def headerData(self, section, orientation, role=Qt.DisplayRole):
        if role != Qt.DisplayRole:
            return None
        headers = self._h_headers if orientation == Qt.Horizontal \
            else self._v_headers
        if 0 <= section < len(headers):
            return headers[section]
        return None


_UNIMPLEMENTED_CLASSES = frozenset({
    'QBitmap', 'QClipboard', 'QCursor', 'QDesktopServices',
    'QDoubleValidator', 'QDrag', 'QDropEvent', 'QFontDatabase',
    'QFontMetrics', 'QGradient', 'QIcon', 'QImage', 'QInputMethod',
    'QIntValidator', 'QKeySequence', 'QLinearGradient', 'QMovie',
    'QPainterPath', 'QPicture', 'QPixmap', 'QPolygon', 'QPolygonF',
    'QRadialGradient', 'QRegion', 'QRegularExpressionValidator',
    'QShortcut', 'QTextBlock', 'QTextCursor', 'QTextDocument',
    'QTextFormat', 'QTextFrame', 'QTextLayout', 'QTextOption',
    'QTransform', 'QValidator', 'QVector2D', 'QVector3D',
})


def __getattr__(name):
    # QGuiApplication は QApplication（QtWidgets）の別名。
    # QtWidgets が QtGui を import するため遅延解決する。
    if name == "QGuiApplication":
        from .QtWidgets import QApplication
        return QApplication
    return _module_unimplemented(__name__, (), name,
                                 classes=_UNIMPLEMENTED_CLASSES)
