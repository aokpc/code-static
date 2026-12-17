"""PySide6.QtWidgets 互換シムの最小サブセット。

QApplication / QWidget と基本ウィジェット、QBoxLayout
（sizePolicy と最小/最大サイズ制約つき）、モデル/ビュー
（QListView / QTableView）、メニュー（QMenuBar / QMenu /
QMainWindow）、スクロール（QScrollBar / QAbstractScrollArea /
QScrollArea）、タブ（QTabBar / QTabWidget）。描画は tkinter
シムの _Raster を再利用して自前ラスタライズし、Wayland
コンポジタ surface へ出す。入力は _avfs_display.poll_events
（SAB 上の待ち）で受ける。

ドラッグ&ドロップ、ツールバー/ドック等は無い。
トップレベルウィンドウは複数可。QAction / QStandardItemModel は
実 PySide6 と同じく QtGui 配置で、ここからは再輸出する。
"""

import time

import _avfs_display as _disp
from _avfs_unimplemented import (
    _UnimplementedFallback,
    module_unimplemented as _module_unimplemented)
import tkinter as _tk_shim

from .QtCore import (
    QModelIndex, QObject, QRect, QSize, QThread, Qt, Signal,
    _any_qthread_running, _fire_due_timers, _has_queued_events,
    _next_timer_timeout_ms, _process_queued_events,
)
from .QtGui import (
    QAction, QKeyEvent, QMouseEvent, QPaintEvent, QWheelEvent,
)

QWIDGETSIZE_MAX = 16777215

_BG = (240, 240, 240)
_FG = (0, 0, 0)
_BORDER = (128, 128, 128)
_BUTTON_FACE = (225, 225, 225)
_BUTTON_PRESSED = (190, 190, 190)
_ENTRY_BG = (255, 255, 255)
_FOCUS_BORDER = (0, 90, 200)

_app = None
qApp = None


class QLayout(QObject):
    _unimplemented_methods = frozenset({
        'activate', 'addItem', 'alignment', 'contentsMargins',
        'expandingDirections', 'indexOf', 'invalidate',
        'isEnabled', 'itemAt', 'menuBar', 'parentWidget',
        'geometry', 'removeItem', 'removeWidget', 'setAlignment',
        'setEnabled', 'setGeometry', 'setMenuBar', 'setSizeConstraint',
        'update',
        'sizeConstraint', 'takeAt', 'widget',
    })
    def __init__(self, parent=None):
        super().__init__(parent if isinstance(parent, QObject) else None)
        self._items = []  # (widget or layout, stretch)
        self._spacing = 6
        self._margins = (9, 9, 9, 9)  # left, top, right, bottom
        if isinstance(parent, QWidget):
            parent.setLayout(self)

    def addWidget(self, widget, stretch=0):
        self._items.append((widget, stretch))
        if isinstance(widget, QWidget) and widget._parent_widget is None \
                and isinstance(self._parent, QWidget):
            widget._set_parent_widget(self._parent)

    def addLayout(self, layout, stretch=0):
        self._items.append((layout, stretch))
        if isinstance(self._parent, QWidget):
            layout._adopt(self._parent)

    def _adopt(self, parent_widget):
        """配下ウィジェットの親を parent_widget に揃える。"""
        self._parent = parent_widget
        for item, _s in self._items:
            if isinstance(item, QLayout):
                item._adopt(parent_widget)
            elif isinstance(item, QWidget) and \
                    item._parent_widget is None:
                item._set_parent_widget(parent_widget)

    def addStretch(self, stretch=1):
        self._items.append((None, stretch))

    def setSpacing(self, spacing):
        self._spacing = int(spacing)

    def spacing(self):
        return self._spacing

    def setContentsMargins(self, left, top, right, bottom):
        self._margins = (int(left), int(top), int(right), int(bottom))

    def count(self):
        return len(self._items)

    def minimumSize(self):
        return QSize(self._axis_constraints(False)[1],
                     self._axis_constraints(True)[1])

    def maximumSize(self):
        return QSize(min(self._axis_constraints(False)[2],
                         QWIDGETSIZE_MAX),
                     min(self._axis_constraints(True)[2],
                         QWIDGETSIZE_MAX))

    def _axis_constraints(self, vertical):
        raise NotImplementedError

    def _size_hint(self):
        raise NotImplementedError

    def _apply(self, x, y, width, height):
        raise NotImplementedError


class QBoxLayout(QLayout):
    """stretch / sizePolicy 重みで余白を配り、最小/最大でクランプする。

    意味論（Qt の近似）:
    - Fixed: hint 固定（伸縮しない）
    - Minimum / MinimumExpanding: hint 未満に縮まない
    - Maximum: hint を超えて伸びない
    - Preferred / Expanding / Ignored: hint を基準に伸縮可
    - setMinimumSize / setMaximumSize は上記より優先する硬い制約
    余白は重み比例で配り、上限に達した項目の分は残りへ再配分する。
    不足時は縮小可能な項目から縮小可能量に比例して削る。
    """

    _vertical = True

    def _item_hint(self, item):
        if item is None:
            return (0, 0)
        if isinstance(item, QLayout):
            return item._size_hint()
        fixed = getattr(item, "_fixed_size", None)
        return fixed if fixed is not None else item.sizeHint()

    def _policy_weight(self, policy):
        return {QSizePolicy.Fixed: 0, QSizePolicy.Maximum: 0,
                QSizePolicy.Minimum: 0, QSizePolicy.Preferred: 1,
                QSizePolicy.Expanding: 3,
                QSizePolicy.MinimumExpanding: 3,
                QSizePolicy.Ignored: 1}.get(policy, 1)

    def _item_axis(self, item, vertical):
        """(base, floor, cap, policy) を返す。axis は縦なら高さ。"""
        if item is None:  # stretch
            return (0, 0, QWIDGETSIZE_MAX, QSizePolicy.Expanding)
        if isinstance(item, QLayout):
            base, floor, cap = item._axis_constraints(vertical)
            return (base, floor, cap, QSizePolicy.Preferred)
        hint = self._item_hint(item)
        hint_v = hint[1] if vertical else hint[0]
        min_v = item._min_size[1] if vertical else item._min_size[0]
        max_v = item._max_size[1] if vertical else item._max_size[0]
        policy_obj = item.sizePolicy()
        policy = policy_obj.verticalPolicy() if vertical \
            else policy_obj.horizontalPolicy()
        base = max(min_v, min(hint_v, max_v))
        floor = min_v
        cap = max_v
        if getattr(item, "_fixed_size", None) is not None:
            floor = cap = base
        else:
            if policy in (QSizePolicy.Fixed, QSizePolicy.Minimum,
                          QSizePolicy.MinimumExpanding):
                floor = max(floor, base)
            if policy in (QSizePolicy.Fixed, QSizePolicy.Maximum):
                cap = min(cap, base)
        if item._layout is not None:
            # コンテナは配下の最小サイズ未満に縮まない
            _lb, layout_floor, _lc = item._layout._axis_constraints(
                vertical)
            floor = max(floor, min(layout_floor, max_v))
            base = max(base, floor) if policy != QSizePolicy.Maximum \
                else base
        return (base, floor, max(cap, floor), policy)

    def _axis_constraints(self, vertical):
        left, top, right, bottom = self._margins
        margin = (top + bottom) if vertical else (left + right)
        main_axis = vertical == self._vertical
        bases, floors, caps = [], [], []
        for item, _stretch in self._items:
            base, floor, cap, _policy = self._item_axis(item, vertical)
            bases.append(base)
            floors.append(floor)
            caps.append(cap)
        if main_axis:
            spacing = self._spacing * max(len(self._items) - 1, 0)
            return (sum(bases) + spacing + margin,
                    sum(floors) + spacing + margin,
                    sum(caps) + spacing + margin)
        if not bases:
            return (margin, margin, QWIDGETSIZE_MAX)
        return (max(bases) + margin, max(floors) + margin,
                max(caps) + margin)

    def _size_hint(self):
        return (self._axis_constraints(False)[0],
                self._axis_constraints(True)[0])

    def _apply(self, x, y, width, height):
        left, top, right, bottom = self._margins
        inner_x, inner_y = x + left, y + top
        inner_w = max(0, width - left - right)
        inner_h = max(0, height - top - bottom)
        vertical = self._vertical
        inner_main = inner_h if vertical else inner_w
        inner_cross = inner_w if vertical else inner_h
        main = [self._item_axis(item, vertical)
                for item, _s in self._items]
        cross = [self._item_axis(item, not vertical)
                 for item, _s in self._items]
        spacing_total = self._spacing * max(len(self._items) - 1, 0)
        avail = inner_main - spacing_total
        sizes = [float(base) for base, _f, _c, _p in main]
        extra = avail - sum(sizes)
        if extra > 0:
            stretch_total = sum(s for _i, s in self._items)
            weights = []
            for (item, stretch), (_b, _f, _c, policy) in zip(
                    self._items, main):
                if getattr(item, "_fixed_size", None) is not None:
                    weights.append(0)
                elif stretch_total:
                    weights.append(stretch)
                else:
                    weights.append(self._policy_weight(policy))
            remaining = float(extra)
            # 上限に達した項目を外しながら再配分する
            while remaining > 0.5:
                active = [i for i in range(len(sizes))
                          if weights[i] > 0
                          and sizes[i] < main[i][2] - 0.5]
                if not active:
                    break
                weight_total = sum(weights[i] for i in active)
                progressed = False
                for i in active:
                    share = remaining * weights[i] / weight_total
                    room = main[i][2] - sizes[i]
                    give = min(share, room)
                    if give > 0.01:
                        sizes[i] += give
                        progressed = True
                remaining = avail - sum(sizes)
                if not progressed:
                    break
        elif extra < 0:
            deficit = float(-extra)
            shrinkable = [max(0.0, sizes[i] - main[i][1])
                          for i in range(len(sizes))]
            total_shrink = sum(shrinkable)
            if total_shrink > 0:
                cut = min(deficit, total_shrink)
                for i in range(len(sizes)):
                    sizes[i] -= cut * shrinkable[i] / total_shrink
        # 累積丸めで合計を保つ
        int_sizes = []
        acc = 0.0
        rounded = 0
        for size in sizes:
            acc += size
            int_sizes.append(int(round(acc)) - rounded)
            rounded = int(round(acc))
        pos = inner_y if vertical else inner_x
        for (item, _s), item_main, (_cb, cross_floor, cross_cap, _cp) \
                in zip(self._items, int_sizes, cross):
            item_cross = max(cross_floor, min(inner_cross, cross_cap))
            if vertical:
                item_x, item_y = inner_x, pos
                item_w, item_h = item_cross, item_main
            else:
                item_x, item_y = pos, inner_y
                item_w, item_h = item_main, item_cross
            pos += item_main + self._spacing
            if item is None:
                continue
            if isinstance(item, QLayout):
                item._apply(item_x, item_y, item_w, item_h)
            else:
                item.setGeometry(item_x, item_y, item_w, item_h)


class QVBoxLayout(QBoxLayout):
    _vertical = True


class QHBoxLayout(QBoxLayout):
    _vertical = False


class QGridLayout(QBoxLayout):
    """行列配置。addWidget(w, row, column, rowSpan, columnSpan)。

    列幅/行高は単一セル項目の要求サイズから決め、余白は
    setColumnStretch/setRowStretch の重み（全て0なら均等）で配る。
    """

    def __init__(self, parent=None):
        # QLayout.__init__ が parent.setLayout 経由で _apply を呼ぶため
        # フィールドは super().__init__ より先に用意する
        self._cells = []  # (item, row, column, rowspan, colspan)
        self._col_stretch = {}
        self._row_stretch = {}
        self._col_min = {}
        self._row_min = {}
        self._h_spacing = None
        self._v_spacing = None
        super().__init__(parent)

    def addWidget(self, widget, row=0, column=0, rowspan=1, colspan=1,
                  alignment=None):
        self._cells.append((widget, int(row), int(column),
                            max(1, int(rowspan)), max(1, int(colspan))))
        self._items.append((widget, 0))
        if isinstance(widget, QWidget) and widget._parent_widget is None \
                and isinstance(self._parent, QWidget):
            widget._set_parent_widget(self._parent)

    def addLayout(self, layout, row=0, column=0, rowspan=1, colspan=1,
                  alignment=None):
        self._cells.append((layout, int(row), int(column),
                            max(1, int(rowspan)), max(1, int(colspan))))
        self._items.append((layout, 0))
        if isinstance(self._parent, QWidget):
            layout._adopt(self._parent)

    def setColumnStretch(self, column, stretch):
        self._col_stretch[int(column)] = int(stretch)

    def setRowStretch(self, row, stretch):
        self._row_stretch[int(row)] = int(stretch)

    def setColumnMinimumWidth(self, column, width):
        self._col_min[int(column)] = int(width)

    def setRowMinimumHeight(self, row, height):
        self._row_min[int(row)] = int(height)

    def setHorizontalSpacing(self, spacing):
        self._h_spacing = int(spacing)

    def setVerticalSpacing(self, spacing):
        self._v_spacing = int(spacing)

    def rowCount(self):
        return max((r + rs for _i, r, _c, rs, _cs in self._cells),
                   default=0)

    def columnCount(self):
        return max((c + cs for _i, _r, c, _rs, cs in self._cells),
                   default=0)

    def _track_sizes(self, vertical):
        """列幅（vertical=False）/行高の基準サイズ一覧。"""
        count = self.rowCount() if vertical else self.columnCount()
        sizes = [0] * count
        for item, row, column, rowspan, colspan in self._cells:
            span = rowspan if vertical else colspan
            index = row if vertical else column
            if span != 1:
                continue
            base = self._item_axis(item, vertical)[0]
            sizes[index] = max(sizes[index], base)
        mins = self._row_min if vertical else self._col_min
        for index, minimum in mins.items():
            if index < count:
                sizes[index] = max(sizes[index], minimum)
        # スパン項目が収まらない分は末尾トラックへ足す
        spacing = self._spacing
        for item, row, column, rowspan, colspan in self._cells:
            span = rowspan if vertical else colspan
            index = row if vertical else column
            if span <= 1:
                continue
            base = self._item_axis(item, vertical)[0]
            have = sum(sizes[index:index + span]) \
                + spacing * (span - 1)
            if base > have:
                sizes[index + span - 1] += base - have
        return sizes

    def _axis_constraints(self, vertical):
        left, top, right, bottom = self._margins
        margin = (top + bottom) if vertical else (left + right)
        sizes = self._track_sizes(vertical)
        spacing = self._spacing * max(len(sizes) - 1, 0)
        total = sum(sizes) + spacing + margin
        return (total, total, QWIDGETSIZE_MAX)

    def _size_hint(self):
        return (self._axis_constraints(False)[0],
                self._axis_constraints(True)[0])

    def _distribute(self, sizes, stretch, avail):
        extra = avail - sum(sizes)
        if extra <= 0 or not sizes:
            return sizes
        weights = [max(stretch.get(i, 0), 0) for i in range(len(sizes))]
        if not any(weights):
            weights = [1] * len(sizes)
        total = sum(weights)
        return [size + extra * weight // total
                for size, weight in zip(sizes, weights)]

    def _apply(self, x, y, width, height):
        left, top, right, bottom = self._margins
        inner_x, inner_y = x + left, y + top
        inner_w = max(0, width - left - right)
        inner_h = max(0, height - top - bottom)
        h_spacing = self._spacing if self._h_spacing is None \
            else self._h_spacing
        v_spacing = self._spacing if self._v_spacing is None \
            else self._v_spacing
        col_w = self._distribute(
            self._track_sizes(False), self._col_stretch,
            inner_w - h_spacing * max(self.columnCount() - 1, 0))
        row_h = self._distribute(
            self._track_sizes(True), self._row_stretch,
            inner_h - v_spacing * max(self.rowCount() - 1, 0))
        col_x, acc = [], inner_x
        for w in col_w:
            col_x.append(acc)
            acc += w + h_spacing
        row_y, acc = [], inner_y
        for h in row_h:
            row_y.append(acc)
            acc += h + v_spacing
        for item, row, column, rowspan, colspan in self._cells:
            cell_w = sum(col_w[column:column + colspan]) \
                + h_spacing * (colspan - 1)
            cell_h = sum(row_h[row:row + rowspan]) \
                + v_spacing * (rowspan - 1)
            if isinstance(item, QLayout):
                item._apply(col_x[column], row_y[row], cell_w, cell_h)
            else:
                item.setGeometry(col_x[column], row_y[row],
                                 cell_w, cell_h)


class QWidget(QObject):
    # text / value / isChecked / currentIndex は QtQml の hasattr
    # 判定に使うため入れない（実装済みウィジェットでのみ存在）。
    _unimplemented_methods = frozenset({
        'accessibleDescription', 'accessibleName', 'activateWindow',
        'actions', 'addAction', 'addActions', 'adjustSize',
        'backgroundRole', 'baseSize', 'childAt', 'childrenRect',
        'childrenRegion', 'clearFocus', 'clearMask', 'contentsMargins',
        'contentsRect', 'contextMenuPolicy', 'createWinId', 'cursor',
        'effectiveWinId', 'ensurePolished', 'find', 'focusPolicy',
        'focusWidget', 'foregroundRole', 'frameGeometry', 'frameSize',
        'grab', 'grabKeyboard', 'grabMouse', 'grabShortcut',
        'graphicsEffect', 'graphicsProxyWidget', 'hasFocus',
        'hasMouseTracking', 'heightForWidth', 'inputMethodHints',
        'insertAction', 'insertActions', 'isActiveWindow',
        'isAncestorOf', 'isEnabledTo', 'isFullScreen', 'isHidden',
        'isMaximized', 'isMinimized', 'isModal', 'isVisibleTo',
        'isWindowModified', 'layoutDirection', 'locale', 'lower',
        'mapFrom', 'mapFromGlobal', 'mapFromParent', 'mapTo',
        'mapToGlobal', 'mapToParent', 'mask',
        'nativeParentWidget', 'nextInFocusChain',
        'normalGeometry', 'overrideWindowFlags', 'overrideWindowState',
        'paintEngine', 'previousInFocusChain', 'releaseKeyboard',
        'releaseMouse', 'releaseShortcut', 'removeAction', 'render',
        'restoreGeometry', 'saveGeometry', 'scroll',
        'setAccessibleDescription', 'setAccessibleName', 'setActions',
        'setAttribute', 'setBackgroundRole', 'setBaseSize',
        'setContentsMargins', 'setContextMenuPolicy', 'setCursor',
        'setFocusPolicy', 'setForegroundRole',
        'setGraphicsEffect', 'setHidden', 'setIcon', 'icon',
        'setInputMethodHints', 'setLayoutDirection', 'setLocale',
        'setMask',
        'setMouseTracking', 'setParent', 'setShortcutAutoRepeat',
        'setShortcutEnabled', 'setSizeIncrement', 'setStatusTip',
        'setStyle', 'setTabOrder', 'setToolTip', 'setToolTipDuration',
        'setUpdatesEnabled', 'setWhatsThis',
        'setWindowFilePath', 'setWindowFlags', 'setWindowIcon',
        'setWindowIconText', 'setWindowModality', 'setWindowModified',
        'setWindowOpacity', 'setWindowRole', 'setWindowState',
        'showFullScreen', 'showMaximized', 'showMinimized', 'showNormal',
        'sizeIncrement', 'stackUnder',
        'statusTip', 'style', 'testAttribute', 'toolTip',
        'toolTipDuration', 'underMouse', 'unsetCursor',
        'unsetLayoutDirection', 'unsetLocale',
        'updateGeometry', 'updatesEnabled', 'visibleRegion',
        'whatsThis', 'winId', 'window', 'windowFilePath', 'windowFlags',
        'windowHandle', 'windowIcon', 'windowIconText',
        'windowModality', 'windowOpacity', 'windowRole', 'windowState',
        'windowType',
    })
    def __init__(self, parent=None):
        super().__init__(parent if isinstance(parent, QObject) else None)
        self._parent_widget = parent if isinstance(parent, QWidget) else None
        if self._parent_widget is not None:
            self._parent_widget._child_widgets.append(self)
        self._child_widgets = []
        self._x = self._y = 0
        self._width, self._height = 320, 240
        # Qt では子は親表示で可視になる。hide() で明示的に隠す
        self._visible = True
        self._enabled = True
        self._title = ""
        self._layout = None
        self._win_id = None  # トップレベル表示中のコンポジタ window id
        self._dirty = True
        self._object_name = ""
        self._stylesheet = ""
        self._size_policy = None
        self._min_size = (0, 0)
        self._max_size = (QWIDGETSIZE_MAX, QWIDGETSIZE_MAX)
        self._accepts_focus = False
        self._paint_raster = None
        self._paint_ox = self._paint_oy = 0

    # --- 親子・ジオメトリ ---

    def _set_parent_widget(self, parent):
        self._parent_widget = parent
        if self not in parent._child_widgets:
            parent._child_widgets.append(self)

    def _detach_from_parent(self):
        parent = self._parent_widget
        if parent is not None and self in parent._child_widgets:
            parent._child_widgets.remove(self)
        self._parent_widget = None

    def _is_visible_chain(self):
        widget = self
        while widget is not None:
            if not widget._visible:
                return False
            widget = widget._parent_widget
        return True

    def _set_geometry_if_changed(self, x, y, width, height):
        if (self._x, self._y, self._width, self._height) != \
                (int(x), int(y), int(width), int(height)):
            self.setGeometry(x, y, width, height)

    def parentWidget(self):
        return self._parent_widget

    def isWindow(self):
        return self._parent_widget is None

    def x(self):
        return self._x

    def y(self):
        return self._y

    def width(self):
        return self._width

    def height(self):
        return self._height

    def size(self):
        return QSize(self._width, self._height)

    def rect(self):
        return QRect(0, 0, self._width, self._height)

    def geometry(self):
        return QRect(self._x, self._y, self._width, self._height)

    def move(self, x, y):
        self._x, self._y = int(x), int(y)
        self._mark_dirty()

    def resize(self, width, height=None):
        if isinstance(width, QSize):
            width, height = width.width(), width.height()
        self._width = max(1, self._min_size[0],
                          min(int(width), self._max_size[0]))
        self._height = max(1, self._min_size[1],
                           min(int(height), self._max_size[1]))
        self._explicit_size = True
        if self._win_id is not None:
            _disp.resize_window(self._win_id, self._width, self._height)
        self._apply_layout()
        self._mark_dirty()

    def setGeometry(self, x, y, width, height):
        if isinstance(x, QRect):
            x, y, width, height = x.x(), x.y(), x.width(), x.height()
        self._x, self._y = int(x), int(y)
        self.resize(width, height)

    def setFixedSize(self, width, height=None):
        if isinstance(width, QSize):
            width, height = width.width(), width.height()
        self._fixed_size = (int(width), int(height))
        self._min_size = self._fixed_size
        self._max_size = self._fixed_size
        self.resize(width, height)

    def setFixedWidth(self, width):
        width = int(width)
        self._min_size = (width, self._min_size[1])
        self._max_size = (width, self._max_size[1])
        self.resize(width, self._height)
        self._relayout_parent()

    def setFixedHeight(self, height):
        height = int(height)
        self._min_size = (self._min_size[0], height)
        self._max_size = (self._max_size[0], height)
        self.resize(self._width, height)
        self._relayout_parent()

    def _relayout_parent(self):
        if self._parent_widget is not None:
            self._parent_widget._apply_layout()
        self._mark_dirty()

    def _clamp_to_constraints(self):
        width = max(self._min_size[0],
                    min(self._width, self._max_size[0]))
        height = max(self._min_size[1],
                     min(self._height, self._max_size[1]))
        if (width, height) != (self._width, self._height):
            self.resize(width, height)

    def setMinimumSize(self, width, height=None):
        if isinstance(width, QSize):
            width, height = width.width(), width.height()
        self._min_size = (max(0, int(width)), max(0, int(height)))
        self._clamp_to_constraints()
        self._relayout_parent()

    def setMaximumSize(self, width, height=None):
        if isinstance(width, QSize):
            width, height = width.width(), width.height()
        self._max_size = (max(0, int(width)), max(0, int(height)))
        self._clamp_to_constraints()
        self._relayout_parent()

    def setMinimumWidth(self, width):
        self.setMinimumSize(int(width), self._min_size[1])

    def setMinimumHeight(self, height):
        self.setMinimumSize(self._min_size[0], int(height))

    def setMaximumWidth(self, width):
        self.setMaximumSize(int(width), self._max_size[1])

    def setMaximumHeight(self, height):
        self.setMaximumSize(self._max_size[0], int(height))

    def minimumSize(self):
        return QSize(*self._min_size)

    def maximumSize(self):
        return QSize(*self._max_size)

    def minimumWidth(self):
        return self._min_size[0]

    def minimumHeight(self):
        return self._min_size[1]

    def maximumWidth(self):
        return self._max_size[0]

    def maximumHeight(self):
        return self._max_size[1]

    def minimumSizeHint(self):
        if self._layout is not None:
            return self._layout.minimumSize()
        return QSize(*self.sizeHint())

    def setFocus(self):
        if _app is not None:
            _app._focus_widget = self

    def sizeHint(self):
        if self._layout is not None:
            hint_w, hint_h = self._layout._size_hint()
            return (max(self._min_size[0],
                        min(hint_w, self._max_size[0])),
                    max(self._min_size[1],
                        min(hint_h, self._max_size[1])))
        return (self._width, self._height)

    def setObjectName(self, name):
        self._object_name = str(name)

    def objectName(self):
        return self._object_name

    def setStyleSheet(self, css):
        self._stylesheet = str(css)
        self._mark_dirty()

    def styleSheet(self):
        return self._stylesheet

    def setFont(self, font):
        self._font = font
        self._mark_dirty()

    def font(self):
        return getattr(self, "_font", None)

    def setPalette(self, palette):
        self._palette = palette
        self._mark_dirty()

    def palette(self):
        return getattr(self, "_palette", None)

    def setAutoFillBackground(self, enabled):
        self._auto_fill_background = bool(enabled)
        self._mark_dirty()

    def autoFillBackground(self):
        return getattr(self, "_auto_fill_background", False)

    def setFocusProxy(self, widget):
        self._focus_proxy = widget

    def focusProxy(self):
        return getattr(self, "_focus_proxy", None)

    def setSizePolicy(self, horizontal, vertical=None):
        if isinstance(horizontal, QSizePolicy):
            self._size_policy = horizontal
        else:
            self._size_policy = QSizePolicy(horizontal, vertical)
        self._mark_dirty()

    def sizePolicy(self):
        return self._size_policy or QSizePolicy(
            QSizePolicy.Preferred, QSizePolicy.Preferred)

    def _style_props(self):
        """自前＋祖先＋アプリのスタイルシートから適用プロパティを集める。"""
        props = {}
        sheets = []
        if _app is not None and getattr(_app, "_stylesheet", ""):
            sheets.append(_app._stylesheet)
        chain = []
        w = self
        while w is not None:
            chain.append(w)
            w = w._parent_widget
        for w in reversed(chain):
            if w._stylesheet:
                sheets.append(w._stylesheet)
        for css in sheets:
            for selector, body in _parse_stylesheet(css):
                if _selector_matches(selector, self):
                    props.update(body)
        return props

    def _style_color(self, *names, default=None):
        props = self._style_props()
        for name in names:
            if name in props:
                if props[name].strip().lower() == "transparent":
                    return None
                color = _parse_css_color(props[name])
                if color is not None:
                    return color
        return default

    def setLayout(self, layout):
        self._layout = layout
        layout._adopt(self)
        self._apply_layout()
        self._mark_dirty()

    def layout(self):
        return self._layout

    def _apply_layout(self):
        if self._layout is not None:
            self._layout._apply(0, 0, self._width, self._height)

    def _abs_pos(self):
        x, y = self._x, self._y
        parent = self._parent_widget
        while parent is not None:
            x += parent._x
            y += parent._y
            parent = parent._parent_widget
        return x, y

    def _top_level(self):
        widget = self
        while widget._parent_widget is not None:
            widget = widget._parent_widget
        return widget

    def _mark_dirty(self):
        self._top_level()._dirty = True

    def update(self):
        self._mark_dirty()

    def repaint(self):
        self._mark_dirty()
        if _app is not None:
            _app._repaint_dirty()

    # --- 表示・タイトル ---

    def setWindowTitle(self, title):
        self._title = str(title)
        if self._win_id is not None:
            _disp.set_title(self._win_id, self._title)

    def windowTitle(self):
        return self._title

    def show(self):
        self._visible = True
        if self.isWindow() and self._win_id is None:
            if self._layout is not None:
                hint_w, hint_h = self._layout._size_hint()
                if not getattr(self, "_explicit_size", False):
                    self._width = max(self._width, hint_w) \
                        if self._width != 320 else hint_w
                    self._height = hint_h if self._height == 240 \
                        else max(self._height, hint_h)
            self._apply_layout()
            self._win_id = _disp.create_window(
                self._width, self._height, self._title)
            if _app is not None:
                _app._register_window(self)
            self._dirty = True
            if _app is not None:
                _app._repaint_dirty()
        self._mark_dirty()

    def hide(self):
        self._visible = False
        if self._win_id is not None:
            _disp.destroy_window(self._win_id)
            if _app is not None:
                _app._unregister_window(self)
            self._win_id = None
        self._mark_dirty()

    def isVisible(self):
        return self._visible

    def setVisible(self, visible):
        if visible:
            self.show()
        else:
            self.hide()

    def raise_(self):
        if self._parent_widget is not None and \
                self in self._parent_widget._child_widgets:
            self._parent_widget._child_widgets.remove(self)
            self._parent_widget._child_widgets.append(self)
        self._mark_dirty()

    def close(self):
        self.hide()
        return True

    def setEnabled(self, enabled):
        self._enabled = bool(enabled)
        self._mark_dirty()

    def isEnabled(self):
        return self._enabled

    # --- 描画 ---

    def paintEvent(self, event):
        pass

    def _paint(self, raster, ox, oy):
        if not self._visible:
            return
        # 背景（カスタム paintEvent が上書きできるよう先に塗る。
        # background: transparent なら塗らない）
        bg = self._style_color("background-color", "background",
                               default=_BG)
        if bg is not None:
            raster.fill_rect(ox, oy, self._width, self._height, bg)
        self._paint_raster = raster
        self._paint_ox, self._paint_oy = ox, oy
        try:
            self._draw_self(raster, ox, oy)
            self.paintEvent(QPaintEvent(self.rect()))
        finally:
            self._paint_raster = None
        for child in self._child_widgets:
            child._paint(raster, ox + child._x, oy + child._y)

    def _draw_self(self, raster, ox, oy):
        pass

    def _draw_text_centered(self, raster, ox, oy, text, color=_FG):
        tw, th = _tk_shim._text_size(text)
        x = ox + max(0, (self._width - tw) // 2)
        y = oy + max(0, (self._height - th) // 2)
        raster.text(x, y, text, color)

    # --- 入力（サブクラスが上書き） ---

    def mousePressEvent(self, event):
        pass

    def mouseReleaseEvent(self, event):
        pass

    def mouseMoveEvent(self, event):
        pass

    def keyPressEvent(self, event):
        pass

    def wheelEvent(self, event):
        # 既定は未処理。QApplication の配送が親へ辿る
        event.ignore()

    def _widget_at(self, x, y):
        """(x, y) は自ウィジェット座標。最深の子を返す。"""
        for child in reversed(self._child_widgets):
            if child._visible and \
                    child._x <= x < child._x + child._width and \
                    child._y <= y < child._y + child._height:
                return child._widget_at(x - child._x, y - child._y)
        return self


class QLabel(QWidget):
    def __init__(self, text="", parent=None):
        if isinstance(text, QWidget) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._alignment = Qt.AlignLeft | Qt.AlignVCenter
        self._width, self._height = self.sizeHint()

    def setText(self, text):
        self._text = str(text)
        self._mark_dirty()

    def text(self):
        return self._text

    def setAlignment(self, alignment):
        self._alignment = alignment
        self._mark_dirty()

    def sizeHint(self):
        tw, th = _tk_shim._text_size(self._text or " ")
        return (tw + 4, max(24, th + 8))

    def _draw_self(self, raster, ox, oy):
        tw, th = _tk_shim._text_size(self._text)
        if self._alignment & Qt.AlignHCenter:
            x = ox + max(0, (self._width - tw) // 2)
        elif self._alignment & Qt.AlignRight:
            x = ox + max(0, self._width - tw)
        else:
            x = ox
        y = oy + max(0, (self._height - th) // 2)
        raster.text(x, y, self._text, self._style_color("color", default=_FG))


class QLCDNumber(QWidget):
    """数値表示（7セグメント風の見た目ではなく固定フォント描画）。"""

    overflow = Signal()

    def __init__(self, digits=5, parent=None):
        if isinstance(digits, QWidget) and parent is None:
            digits, parent = 5, digits
        super().__init__(parent)
        self._digits = max(1, int(digits))
        self._value = 0.0
        self._text = "0"
        self._width, self._height = self.sizeHint()

    def setDigitCount(self, digits):
        self._digits = max(1, int(digits))
        self._mark_dirty()

    def digitCount(self):
        return self._digits

    def display(self, value):
        if isinstance(value, str):
            self._text = value
            try:
                self._value = float(value)
            except ValueError:
                self._value = 0.0
        else:
            self._value = float(value)
            self._text = str(int(value)) if float(value).is_integer() \
                else str(value)
        self._mark_dirty()

    def value(self):
        return self._value

    def intValue(self):
        return int(self._value)

    def sizeHint(self):
        return (self._digits * _tk_shim._CHAR_W + 16, 36)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height,
                         (30, 30, 30))
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        text = self._text[-self._digits:]
        tw, th = _tk_shim._text_size(text)
        raster.text(ox + max(0, self._width - tw - 8),
                    oy + max(0, (self._height - th) // 2),
                    text, (120, 255, 120))


class QPushButton(QWidget):
    clicked = Signal(bool)
    pressed = Signal()
    released = Signal()

    def __init__(self, text="", parent=None):
        if isinstance(text, QWidget) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._is_down = False
        self._width, self._height = self.sizeHint()

    def setText(self, text):
        self._text = str(text)
        self._mark_dirty()

    def text(self):
        return self._text

    def sizeHint(self):
        tw, th = _tk_shim._text_size(self._text or " ")
        return (tw + 24, max(28, th + 12))

    def click(self):
        if self._enabled:
            self.clicked.emit(False)

    def _draw_self(self, raster, ox, oy):
        face = _BUTTON_PRESSED if self._is_down else \
            self._style_color("background-color", "background",
                              default=_BUTTON_FACE)
        raster.fill_rect(ox, oy, self._width, self._height, face)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        color = self._style_color("color", default=_FG) \
            if self._enabled else (160, 160, 160)
        self._draw_text_centered(raster, ox, oy, self._text, color)


class QLineEdit(QWidget):
    textChanged = Signal(str)
    returnPressed = Signal()
    editingFinished = Signal()

    def __init__(self, text="", parent=None):
        if isinstance(text, QWidget) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._placeholder = ""
        self._cursor = len(self._text)
        self._width, self._height = 160, 28

    def setText(self, text):
        self._text = str(text)
        self._cursor = len(self._text)
        self._mark_dirty()

    def text(self):
        return self._text

    def setPlaceholderText(self, text):
        self._placeholder = str(text)
        self._mark_dirty()

    def placeholderText(self):
        return self._placeholder

    def clear(self):
        self.setText("")

    def sizeHint(self):
        return (160, 28)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height,
                         self._style_color("background-color",
                                           "background", default=_ENTRY_BG))
        focused = _app is not None and _app._focus_widget is self
        raster.rect_outline(
            ox, oy, self._width, self._height,
            _FOCUS_BORDER if focused else _BORDER)
        shown = self._text if self._text else self._placeholder
        color = _FG if self._text else (160, 160, 160)
        _tw, th = _tk_shim._text_size(shown or " ")
        raster.text(ox + 4, oy + max(0, (self._height - th) // 2),
                    shown, color)
        if focused:
            cx = ox + 4 + self._cursor * _tk_shim._CHAR_W
            raster.fill_rect(cx, oy + 4, 2, self._height - 8, _FG)

    def _handle_key(self, keysym, char):
        if keysym == "BackSpace":
            if self._cursor > 0:
                self._text = self._text[:self._cursor - 1] + \
                    self._text[self._cursor:]
                self._cursor -= 1
                self.textChanged.emit(self._text)
        elif keysym == "Delete":
            if self._cursor < len(self._text):
                self._text = self._text[:self._cursor] + \
                    self._text[self._cursor + 1:]
                self.textChanged.emit(self._text)
        elif keysym == "Left":
            self._cursor = max(0, self._cursor - 1)
        elif keysym == "Right":
            self._cursor = min(len(self._text), self._cursor + 1)
        elif keysym == "Home":
            self._cursor = 0
        elif keysym == "End":
            self._cursor = len(self._text)
        elif keysym in ("Return", "KP_Enter"):
            self.returnPressed.emit()
            self.editingFinished.emit()
            return
        elif char and len(char) == 1 and char >= " ":
            self._text = self._text[:self._cursor] + char + \
                self._text[self._cursor:]
            self._cursor += 1
            self.textChanged.emit(self._text)
        else:
            return
        self._mark_dirty()


class QApplication(QObject):
    _unimplemented_methods = frozenset({
        'aboutQt', 'activeModalWidget', 'activePopupWidget',
        'activeWindow', 'alert', 'allWidgets', 'applicationDisplayName',
        'applicationName', 'applicationVersion', 'beep', 'clipboard',
        'closeAllWindows', 'desktop', 'focusWidget', 'font',
        'keyboardModifiers', 'layoutDirection', 'mouseButtons',
        'organizationDomain', 'organizationName', 'palette',
        'primaryScreen', 'quitOnLastWindowClosed', 'screens',
        'setActiveWindow', 'setApplicationDisplayName',
        'setApplicationName', 'setApplicationVersion',
        'setDesktopSettingsAware', 'setFont', 'setLayoutDirection',
        'setOrganizationDomain', 'setOrganizationName', 'setPalette',
        'setQuitOnLastWindowClosed', 'setStyle',
        'setWindowIcon', 'style', 'styleSheet', 'topLevelAt',
        'topLevelWidgets', 'widgetAt', 'windowIcon',
    })
    def __init__(self, argv=None):
        super().__init__()
        global _app, qApp
        _app = self
        qApp = self
        # 実 PySide6 は qApp を組み込み名前空間へ注入する
        # （公式チュートリアルの quit.clicked.connect(qApp.quit) 等）
        import builtins
        builtins.qApp = self
        self._argv = list(argv) if argv else []
        self._windows = {}  # win_id -> QWidget
        self._focus_widget = None
        self._pressed_widget = None
        self._exit_code = None
        self._stylesheet = ""
        self._menu_press_consumed = False

    def setStyleSheet(self, css):
        self._stylesheet = str(css)
        for widget in self._windows.values():
            widget._dirty = True

    @staticmethod
    def instance():
        return _app

    def _register_window(self, widget):
        self._windows[widget._win_id] = widget

    def _unregister_window(self, widget):
        self._windows.pop(widget._win_id, None)
        if self._focus_widget is not None and \
                self._focus_widget._top_level() is widget:
            self._focus_widget = None

    def quit(self):
        self.exit(0)

    def exit(self, code=0):
        self._exit_code = int(code)

    def _repaint_dirty(self):
        for widget in list(self._windows.values()):
            if not widget._dirty:
                continue
            widget._dirty = False
            raster = _tk_shim._Raster(widget._width, widget._height)
            raster.clear(_BG)
            widget._paint(raster, 0, 0)
            _disp.draw_window(widget._win_id, raster.buf,
                              widget._width, widget._height)

    def processEvents(self):
        self._pump(0)

    def _pump(self, timeout_ms):
        # queued Signal（ワーカースレッドからの GUI 更新等）を
        # GUI スレッドで処理する。poll 中に投函された分も拾う
        gui_thread = QThread.currentThread()
        _process_queued_events(gui_thread)
        events = _disp.poll_events(timeout_ms)
        for event in events:
            self._dispatch(event)
        _fire_due_timers()
        _process_queued_events(gui_thread)
        self._repaint_dirty()

    def exec(self):
        self._repaint_dirty()
        while self._exit_code is None:
            if not self._windows \
                    and _next_timer_timeout_ms() is None \
                    and not _any_qthread_running() \
                    and not _has_queued_events(
                        QThread.currentThread()):
                break
            timeout = _next_timer_timeout_ms()
            # タイマが無くても close 等を受けるため無期限で待つ。
            # ウィンドウもタイマも無ければ上で抜ける。
            self._pump(-1 if timeout is None else timeout)
        return self._exit_code if self._exit_code is not None else 0

    # exec_ は PySide の別名
    exec_ = exec

    def _dispatch(self, event):
        kind = event.get("type")
        win = self._windows.get(event.get("win"))
        if kind == "configure":
            if win is not None:
                win._width = max(1, int(event["width"]))
                win._height = max(1, int(event["height"]))
                # ブリッジ側バッファ寸法を描画寸法に合わせる。
                # これが無いと次回描画でサイズ不一致になる。
                _disp.resize_window(win._win_id, win._width, win._height)
                win._apply_layout()
                win._dirty = True
            return
        if kind == "close":
            if win is not None:
                win.close()
            return
        if win is None:
            return
        if kind == "button":
            x, y = int(event.get("x", 0)), int(event.get("y", 0))
            target = win._widget_at(x, y)
            ax, ay = target._abs_pos()
            mouse = QMouseEvent(x - ax, y - ay)
            if event.get("state") == 1:  # pressed
                # 開いているメニューの外を押したら閉じて消費する
                if _open_menus and not _is_menu_widget(target):
                    _close_all_menus()
                    self._menu_press_consumed = True
                    return
                self._pressed_widget = target
                if getattr(target, "_accepts_focus", False):
                    self._focus_widget = target
                if isinstance(target, QLineEdit):
                    self._focus_widget = target
                    target._cursor = min(
                        len(target._text),
                        max(0, (x - ax - 4) // _tk_shim._CHAR_W))
                    target._mark_dirty()
                if isinstance(target, QPushButton) and target._enabled:
                    target._is_down = True
                    target._mark_dirty()
                    target.pressed.emit()
                target.mousePressEvent(mouse)
            else:  # released
                if self._menu_press_consumed:
                    self._menu_press_consumed = False
                    return
                pressed = self._pressed_widget
                self._pressed_widget = None
                if isinstance(pressed, QPushButton):
                    was_down = pressed._is_down
                    pressed._is_down = False
                    pressed._mark_dirty()
                    pressed.released.emit()
                    if was_down and pressed is target and pressed._enabled:
                        pressed.clicked.emit(False)
                if pressed is not None and \
                        getattr(pressed, "_mouse_grab", False):
                    # グラブ中（スクロールバーつまみ等）は外で離しても
                    # 押下ウィジェットへ配送する
                    ax, ay = pressed._abs_pos()
                    pressed.mouseReleaseEvent(
                        QMouseEvent(x - ax, y - ay))
                else:
                    target.mouseReleaseEvent(mouse)
        elif kind == "motion":
            x, y = int(event.get("x", 0)), int(event.get("y", 0))
            pressed = self._pressed_widget
            if pressed is not None and \
                    getattr(pressed, "_mouse_grab", False):
                target = pressed
            else:
                target = win._widget_at(x, y)
            ax, ay = target._abs_pos()
            target.mouseMoveEvent(QMouseEvent(x - ax, y - ay))
        elif kind == "axis":
            self._dispatch_axis(win, event)
        elif kind == "key":
            if event.get("state") != 1:
                return
            keysym, char = _disp.decode_key(
                event.get("key", 0), event.get("modifiers", 0))
            if keysym == "Escape" and _open_menus:
                _close_all_menus()
                return
            target = self._focus_widget
            if target is None or target._top_level() is not win or \
                    not target._is_visible_chain():
                # 非表示ページ内などへはキーを配送しない
                target = win
            if hasattr(target, "_handle_key"):
                target._handle_key(keysym, char)
            key_code = getattr(Qt, f"Key_{keysym}", 0)
            if not key_code and char and len(char) == 1:
                key_code = ord(char.upper())
            target.keyPressEvent(QKeyEvent(key_code, char or ""))

    def _dispatch_axis(self, win, event):
        """ホイール（axis 0=縦/1=横、value 正=下/右）を配送する。

        対象から親へ辿り、wheelEvent を上書きしたウィジェットへ
        順に渡す。accept されれば止まり、ignore なら親へ進む
        （QScrollArea が端で ignore して外側へ譲る等）。
        """
        import math
        x = int(event.get("x", 0))
        y = int(event.get("y", 0))
        axis = int(event.get("axis", 0))
        value = float(event.get("value", 0))
        if value == 0:
            return
        # ブラウザ delta 100 程度/ノッチ → 3 ノッチ換算（tk シムと同じ）
        steps = int(math.ceil(abs(value) / 40.0))
        if value < 0:
            steps = -steps
        widget = win._widget_at(x, y)
        while widget is not None:
            if type(widget).wheelEvent is not QWidget.wheelEvent:
                ax, ay = widget._abs_pos()
                wheel = QWheelEvent(x - ax, y - ay,
                                    axis=axis, steps=steps)
                widget.wheelEvent(wheel)
                if wheel.isAccepted():
                    return
            widget = widget._parent_widget


# 実 PySide6 では QGuiApplication は QtGui 配置。QtGui 側は
# 遅延解決でこの別名を返す。
QGuiApplication = QApplication


# --- スタイルシート最小 ---

_CSS_COLORS = {
    "black": (0, 0, 0), "white": (255, 255, 255), "red": (255, 0, 0),
    "green": (0, 128, 0), "lime": (0, 255, 0), "blue": (0, 0, 255),
    "yellow": (255, 255, 0), "cyan": (0, 255, 255),
    "magenta": (255, 0, 255), "gray": (128, 128, 128),
    "grey": (128, 128, 128), "lightgray": (211, 211, 211),
    "darkgray": (169, 169, 169), "orange": (255, 165, 0),
    "purple": (128, 0, 128), "pink": (255, 192, 203),
    "transparent": None,
}


def _parse_css_color(value):
    s = str(value).strip().lower()
    # "1px solid red" のような複合値からは色トークンを拾う
    for token in s.replace(",", " ").split():
        if token in _CSS_COLORS:
            return _CSS_COLORS[token]
        if token.startswith("#") and len(token) == 7:
            try:
                return (int(token[1:3], 16), int(token[3:5], 16),
                        int(token[5:7], 16))
            except ValueError:
                pass
        if token.startswith("rgb("):
            nums = [int(float(v)) for v in
                    token[4:].rstrip(")").split(",") if v.strip()]
            if len(nums) >= 3:
                return tuple(nums[:3])
    return None


def _parse_stylesheet(css):
    rules = []
    for chunk in str(css).split("}"):
        if "{" not in chunk:
            continue
        selector, body = chunk.split("{", 1)
        props = {}
        for decl in body.split(";"):
            if ":" in decl:
                key, value = decl.split(":", 1)
                props[key.strip().lower()] = value.strip()
        for sel in selector.split(","):
            sel = sel.strip()
            if sel:
                rules.append((sel, props))
    return rules


def _selector_matches(selector, widget):
    sel = selector.strip()
    if ":" in sel:  # :hover 等の疑似クラスは無視して本体で判定
        sel = sel.split(":", 1)[0]
    if sel in ("", "*"):
        return True
    if sel.startswith("#"):
        return widget._object_name == sel[1:]
    # "QPushButton" / "QWidget#name" / 子孫セレクタ末尾
    sel = sel.split()[-1]
    if "#" in sel:
        cls, name = sel.split("#", 1)
        return widget._object_name == name and \
            (not cls or type(widget).__name__ == cls)
    return type(widget).__name__ == sel or \
        any(c.__name__ == sel for c in type(widget).__mro__[1:])


class QSizePolicy(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'controlType', 'expandingDirections', 'hasHeightForWidth', 'hasWidthForHeight', 'heightForWidth', 'horizontalStretch', 'setControlType', 'setHeightForWidth', 'setHorizontalStretch', 'setRetainSizeWhenHidden', 'setVerticalStretch', 'transpose', 'verticalStretch'})
    Fixed = 0
    Minimum = 1
    Maximum = 4
    Preferred = 5
    Expanding = 7
    MinimumExpanding = 3
    Ignored = 13

    def __init__(self, horizontal=5, vertical=5):
        self._h = horizontal
        self._v = vertical if vertical is not None else horizontal

    def horizontalPolicy(self):
        return self._h

    def verticalPolicy(self):
        return self._v

    def setHorizontalPolicy(self, policy):
        self._h = policy

    def setVerticalPolicy(self, policy):
        self._v = policy


class QCheckBox(QWidget):
    clicked = Signal(bool)
    toggled = Signal(bool)
    stateChanged = Signal(int)

    def __init__(self, text="", parent=None):
        if isinstance(text, QWidget) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._checked = False
        self._width, self._height = self.sizeHint()

    def setText(self, text):
        self._text = str(text)
        self._mark_dirty()

    def text(self):
        return self._text

    def isChecked(self):
        return self._checked

    def setChecked(self, checked):
        checked = bool(checked)
        if checked != self._checked:
            self._checked = checked
            self.toggled.emit(checked)
            self.stateChanged.emit(2 if checked else 0)
            self._mark_dirty()

    def sizeHint(self):
        tw, th = _tk_shim._text_size(self._text or " ")
        return (tw + 26, max(24, th + 8))

    def _draw_self(self, raster, ox, oy):
        box_y = oy + (self._height - 14) // 2
        raster.fill_rect(ox + 2, box_y, 14, 14, (255, 255, 255))
        raster.rect_outline(ox + 2, box_y, 14, 14, _BORDER)
        if self._checked:
            raster.line(ox + 4, box_y + 7, ox + 7, box_y + 11, _FG, 2)
            raster.line(ox + 7, box_y + 11, ox + 13, box_y + 3, _FG, 2)
        _tw, th = _tk_shim._text_size(self._text or " ")
        raster.text(ox + 22, oy + max(0, (self._height - th) // 2),
                    self._text, self._style_color("color", default=_FG))

    def mousePressEvent(self, event):
        if self._enabled:
            self.setChecked(not self._checked)
            self.clicked.emit(self._checked)


class QRadioButton(QCheckBox):
    def mousePressEvent(self, event):
        if not self._enabled or self._checked:
            return
        # 同じ親の他ラジオを外す
        if self._parent_widget is not None:
            for sibling in self._parent_widget._child_widgets:
                if isinstance(sibling, QRadioButton) and sibling is not self:
                    sibling.setChecked(False)
        self.setChecked(True)
        self.clicked.emit(True)

    def _draw_self(self, raster, ox, oy):
        cy = oy + self._height // 2
        raster.oval(ox + 2, cy - 7, 14, 14, (255, 255, 255), _BORDER)
        if self._checked:
            raster.oval(ox + 6, cy - 3, 6, 6, _FG, _FG)
        _tw, th = _tk_shim._text_size(self._text or " ")
        raster.text(ox + 22, oy + max(0, (self._height - th) // 2),
                    self._text, self._style_color("color", default=_FG))


class QComboBox(QWidget):
    currentIndexChanged = Signal(int)
    currentTextChanged = Signal(str)
    activated = Signal(int)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._items = []
        self._index = -1
        self._width, self._height = 160, 28

    def addItem(self, text):
        self._items.append(str(text))
        if self._index < 0:
            self._index = 0
        self._mark_dirty()

    def addItems(self, texts):
        for text in texts:
            self.addItem(text)

    def count(self):
        return len(self._items)

    def currentIndex(self):
        return self._index

    def currentText(self):
        return self._items[self._index] if 0 <= self._index < \
            len(self._items) else ""

    def setCurrentIndex(self, index):
        if 0 <= index < len(self._items) and index != self._index:
            self._index = index
            self.currentIndexChanged.emit(index)
            self.currentTextChanged.emit(self.currentText())
            self._mark_dirty()

    def setCurrentText(self, text):
        if text in self._items:
            self.setCurrentIndex(self._items.index(text))

    def sizeHint(self):
        return (160, 28)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        _tw, th = _tk_shim._text_size(self.currentText() or " ")
        raster.text(ox + 4, oy + max(0, (self._height - th) // 2),
                    self.currentText(),
                    self._style_color("color", default=_FG))
        cx = ox + self._width - 14
        cy = oy + self._height // 2
        for i in range(5):
            raster.fill_rect(cx + i, cy - 2 + i, 10 - 2 * i, 1, _FG)

    def mousePressEvent(self, event):
        # 最小実装: クリックで次の項目へ循環
        if self._items:
            self.setCurrentIndex((self._index + 1) % len(self._items))
            self.activated.emit(self._index)


class QAbstractSlider(QWidget):
    """QSlider / QScrollBar 共通の値・範囲・ステップ基底。"""

    valueChanged = Signal(int)
    sliderMoved = Signal(int)
    sliderPressed = Signal()
    sliderReleased = Signal()
    rangeChanged = Signal(int, int)
    actionTriggered = Signal(int)

    # SliderAction（値は Qt の列挙に合わせる）
    SliderNoAction = 0
    SliderSingleStepAdd = 1
    SliderSingleStepSub = 2
    SliderPageStepAdd = 3
    SliderPageStepSub = 4
    SliderToMinimum = 5
    SliderToMaximum = 6
    SliderMove = 7

    def __init__(self, parent=None):
        super().__init__(parent)
        self._min, self._max, self._value = 0, 99, 0
        self._single_step = 1
        self._page_step = 10
        self._orientation = Qt.Vertical
        self._mouse_grab = False
        self._accepts_focus = True

    def setRange(self, minimum, maximum):
        minimum, maximum = int(minimum), int(maximum)
        if maximum < minimum:
            maximum = minimum
        if (minimum, maximum) != (self._min, self._max):
            self._min, self._max = minimum, maximum
            self.rangeChanged.emit(minimum, maximum)
            self._mark_dirty()
        self.setValue(self._value)

    def setMinimum(self, value):
        self.setRange(int(value), self._max)

    def setMaximum(self, value):
        self.setRange(self._min, int(value))

    def minimum(self):
        return self._min

    def maximum(self):
        return self._max

    def value(self):
        return self._value

    def setValue(self, value):
        value = max(self._min, min(int(value), self._max))
        if value != self._value:
            self._value = value
            self.valueChanged.emit(value)
            self._mark_dirty()

    def sliderPosition(self):
        return self._value

    def setSliderPosition(self, value):
        self.setValue(value)

    def setSingleStep(self, step):
        self._single_step = max(1, int(step))

    def singleStep(self):
        return self._single_step

    def setPageStep(self, step):
        step = max(1, int(step))
        if step != self._page_step:
            self._page_step = step
            self._mark_dirty()

    def pageStep(self):
        return self._page_step

    def setOrientation(self, orientation):
        self._orientation = orientation
        self._mark_dirty()

    def orientation(self):
        return self._orientation

    def triggerAction(self, action):
        if action == QAbstractSlider.SliderSingleStepAdd:
            self.setValue(self._value + self._single_step)
        elif action == QAbstractSlider.SliderSingleStepSub:
            self.setValue(self._value - self._single_step)
        elif action == QAbstractSlider.SliderPageStepAdd:
            self.setValue(self._value + self._page_step)
        elif action == QAbstractSlider.SliderPageStepSub:
            self.setValue(self._value - self._page_step)
        elif action == QAbstractSlider.SliderToMinimum:
            self.setValue(self._min)
        elif action == QAbstractSlider.SliderToMaximum:
            self.setValue(self._max)
        else:
            return
        self.actionTriggered.emit(action)

    def _handle_key(self, keysym, char):
        vertical = self._orientation == Qt.Vertical
        if keysym == ("Down" if vertical else "Right"):
            self.triggerAction(QAbstractSlider.SliderSingleStepAdd)
        elif keysym == ("Up" if vertical else "Left"):
            self.triggerAction(QAbstractSlider.SliderSingleStepSub)
        elif keysym == "Page_Down":
            self.triggerAction(QAbstractSlider.SliderPageStepAdd)
        elif keysym == "Page_Up":
            self.triggerAction(QAbstractSlider.SliderPageStepSub)
        elif keysym == "Home":
            self.triggerAction(QAbstractSlider.SliderToMinimum)
        elif keysym == "End":
            self.triggerAction(QAbstractSlider.SliderToMaximum)


class QSlider(QAbstractSlider):

    def __init__(self, orientation=1, parent=None):
        if isinstance(orientation, QWidget) and parent is None:
            orientation, parent = 1, orientation
        super().__init__(parent)
        self._orientation = orientation
        self._width, self._height = 160, 24

    def sizeHint(self):
        return (160, 24)

    def _draw_self(self, raster, ox, oy):
        cy = oy + self._height // 2
        raster.fill_rect(ox + 6, cy - 2, self._width - 12, 4,
                         (160, 160, 160))
        span = max(self._max - self._min, 1)
        knob = ox + 6 + (self._width - 12) * \
            (self._value - self._min) // span
        raster.fill_rect(knob - 5, cy - 8, 10, 16, _BUTTON_FACE)
        raster.rect_outline(knob - 5, cy - 8, 10, 16, _BORDER)

    def _set_from_x(self, x):
        span = max(self._max - self._min, 1)
        ratio = max(0.0, min(1.0, (x - 6) / max(self._width - 12, 1)))
        self.setValue(self._min + round(ratio * span))
        self.sliderMoved.emit(self._value)

    def mousePressEvent(self, event):
        self._mouse_grab = True
        self.sliderPressed.emit()
        self._set_from_x(event.x())

    def mouseMoveEvent(self, event):
        if self._mouse_grab:
            self._set_from_x(event.x())

    def mouseReleaseEvent(self, event):
        if self._mouse_grab:
            self._mouse_grab = False
            self.sliderReleased.emit()

    def wheelEvent(self, event):
        # 上回転（steps 負）で値が増える Qt の向き
        before = self._value
        self.setValue(self._value - event._steps * self._single_step)
        if self._value == before:
            event.ignore()


class QProgressBar(QWidget):
    def __init__(self, parent=None):
        super().__init__(parent)
        self._min, self._max, self._value = 0, 100, 0
        self._width, self._height = 200, 22

    def setRange(self, minimum, maximum):
        self._min, self._max = int(minimum), int(maximum)

    def setValue(self, value):
        self._value = max(self._min, min(int(value), self._max))
        self._mark_dirty()

    def value(self):
        return self._value

    def sizeHint(self):
        return (200, 22)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        span = max(self._max - self._min, 1)
        fill_w = (self._width - 2) * (self._value - self._min) // span
        raster.fill_rect(ox + 1, oy + 1, fill_w, self._height - 2,
                         self._style_color("background-color",
                                           default=(60, 140, 220)))
        text = f"{(self._value - self._min) * 100 // span}%"
        self._draw_text_centered(raster, ox, oy, text)


class QSpinBox(QWidget):
    valueChanged = Signal(int)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._min, self._max, self._value = 0, 99, 0
        self._width, self._height = 100, 28

    def setRange(self, minimum, maximum):
        self._min, self._max = int(minimum), int(maximum)

    def value(self):
        return self._value

    def setValue(self, value):
        value = max(self._min, min(int(value), self._max))
        if value != self._value:
            self._value = value
            self.valueChanged.emit(value)
            self._mark_dirty()

    def sizeHint(self):
        return (100, 28)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        _tw, th = _tk_shim._text_size(str(self._value))
        raster.text(ox + 4, oy + max(0, (self._height - th) // 2),
                    str(self._value), _FG)
        raster.text(ox + self._width - 16, oy + 2, "+", _FG)
        raster.text(ox + self._width - 16, oy + self._height - 18,
                    "-", _FG)

    def mousePressEvent(self, event):
        if event.x() > self._width - 22:
            if event.y() < self._height // 2:
                self.setValue(self._value + 1)
            else:
                self.setValue(self._value - 1)


class QTextEdit(QWidget):
    textChanged = Signal()

    def __init__(self, text="", parent=None):
        if isinstance(text, QWidget) and parent is None:
            text, parent = "", text
        super().__init__(parent)
        self._text = str(text)
        self._width, self._height = 240, 120

    def setPlainText(self, text):
        self._text = str(text)
        self._mark_dirty()

    def toPlainText(self):
        return self._text

    def append(self, text):
        self._text += ("\n" if self._text else "") + str(text)
        self.textChanged.emit()
        self._mark_dirty()

    def sizeHint(self):
        return (240, 120)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        raster.text(ox + 4, oy + 4, self._text,
                    self._style_color("color", default=_FG))


class QGroupBox(QWidget):
    def __init__(self, title="", parent=None):
        if isinstance(title, QWidget) and parent is None:
            title, parent = "", title
        super().__init__(parent)
        self._group_title = str(title)

    def setTitle(self, title):
        self._group_title = str(title)
        self._mark_dirty()

    def title(self):
        return self._group_title

    def _draw_self(self, raster, ox, oy):
        raster.rect_outline(ox, oy + 8, self._width, self._height - 8,
                            _BORDER)
        if self._group_title:
            tw, _th = _tk_shim._text_size(self._group_title)
            raster.fill_rect(ox + 8, oy, tw + 6, 16, _BG)
            raster.text(ox + 11, oy, self._group_title, _FG)


class QDialog(QWidget):
    Accepted = 1
    Rejected = 0
    finished = Signal(int)
    accepted = Signal()
    rejected = Signal()

    def __init__(self, parent=None):
        super().__init__(None)
        self._result = None
        self._modal = False

    def setModal(self, modal):
        self._modal = bool(modal)

    def done(self, result):
        self._result = int(result)
        self.finished.emit(self._result)
        if self._result == QDialog.Accepted:
            self.accepted.emit()
        else:
            self.rejected.emit()
        self.hide()

    def accept(self):
        self.done(QDialog.Accepted)

    def reject(self):
        self.done(QDialog.Rejected)

    def result(self):
        return self._result

    def exec(self):
        self.show()
        if _app is None:
            return QDialog.Rejected
        while self._result is None and self._win_id is not None:
            timeout = _next_timer_timeout_ms()
            _app._pump(-1 if timeout is None else timeout)
        return self._result if self._result is not None \
            else QDialog.Rejected

    exec_ = exec

    def open(self):
        self.show()


class QMessageBox(QDialog):
    Ok = 0x400
    Cancel = 0x400000
    Yes = 0x4000
    No = 0x10000
    Information = 1
    Warning = 2
    Critical = 3
    Question = 4

    def __init__(self, parent=None):
        super().__init__(parent)
        self._text = ""
        self._buttons = QMessageBox.Ok
        self._clicked = None

    def setText(self, text):
        self._text = str(text)

    def setStandardButtons(self, buttons):
        self._buttons = buttons

    def _build(self):
        layout = QVBoxLayout(self)
        label = QLabel(self._text)
        layout.addWidget(label)
        row = QHBoxLayout()
        row.addStretch(1)
        specs = [(QMessageBox.Yes, "Yes"), (QMessageBox.No, "No"),
                 (QMessageBox.Ok, "OK"), (QMessageBox.Cancel, "Cancel")]
        for code, text in specs:
            if self._buttons & code:
                button = QPushButton(text)
                button.clicked.connect(
                    lambda _checked=False, c=code: self._choose(c))
                row.addWidget(button)
        layout.addLayout(row)
        tw, th = _tk_shim._text_size(self._text or " ")
        self.resize(max(tw + 40, 260), th + 90)

    def _choose(self, code):
        self._clicked = code
        self.done(QDialog.Accepted if code in
                  (QMessageBox.Ok, QMessageBox.Yes)
                  else QDialog.Rejected)

    def exec(self):
        self._build()
        super().exec()
        return self._clicked if self._clicked is not None \
            else QMessageBox.Cancel

    exec_ = exec

    @staticmethod
    def _show(parent, title, text, buttons):
        box = QMessageBox(parent)
        box.setWindowTitle(title)
        box.setText(text)
        box.setStandardButtons(buttons)
        return box.exec()

    @staticmethod
    def information(parent, title, text, buttons=None):
        return QMessageBox._show(parent, title, text,
                                 buttons or QMessageBox.Ok)

    @staticmethod
    def warning(parent, title, text, buttons=None):
        return QMessageBox._show(parent, title, text,
                                 buttons or QMessageBox.Ok)

    @staticmethod
    def critical(parent, title, text, buttons=None):
        return QMessageBox._show(parent, title, text,
                                 buttons or QMessageBox.Ok)

    @staticmethod
    def question(parent, title, text, buttons=None):
        return QMessageBox._show(
            parent, title, text,
            buttons or (QMessageBox.Yes | QMessageBox.No))


# --- モデル/ビュー最小 ---

_SELECT_BG = (60, 140, 220)
_ROW_HEIGHT = 24


class QAbstractItemView(QWidget):
    """QListView / QTableView 共通の最小基底。

    setModel / currentIndex / clicked / activated / doubleClicked。
    activated は実 Qt と同じくダブルクリックか Enter で出る。
    選択モードは単一選択のみ、編集・スクロールバーは無い
    （現在行が見えるよう内部オフセットだけ追従する）。
    """

    clicked = Signal(QModelIndex)
    activated = Signal(QModelIndex)
    doubleClicked = Signal(QModelIndex)
    currentChanged = Signal(QModelIndex, QModelIndex)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._model = None
        self._model_slots = []
        self._current_row = -1
        self._current_column = 0
        self._scroll_row = 0
        self._last_click = (0.0, -1, -1)
        self._accepts_focus = True
        self._width, self._height = 240, 160

    def setModel(self, model):
        for signal, slot in self._model_slots:
            signal.disconnect(slot)
        self._model_slots = []
        self._model = model
        self._current_row = -1
        self._current_column = 0
        self._scroll_row = 0
        if model is not None:
            slot = lambda *args: self._on_model_changed()
            for signal in (model.dataChanged, model.rowsInserted,
                           model.rowsRemoved, model.columnsInserted,
                           model.columnsRemoved, model.layoutChanged,
                           model.modelReset, model.headerDataChanged):
                signal.connect(slot)
                self._model_slots.append((signal, slot))
        self._mark_dirty()

    def model(self):
        return self._model

    def _on_model_changed(self):
        if self._model is None or self._model.rowCount() == 0:
            self._current_row = -1
        elif self._current_row >= self._model.rowCount():
            self._current_row = self._model.rowCount() - 1
        if self._model is not None and self._model.columnCount():
            self._current_column = min(
                self._current_column, self._max_column())
        self._mark_dirty()

    def _max_column(self):
        if self._model is None:
            return 0
        return max(self._model.columnCount() - 1, 0)

    def currentIndex(self):
        if self._model is None or self._current_row < 0 or \
                self._current_row >= self._model.rowCount():
            return QModelIndex()
        return self._model.index(self._current_row,
                                 self._current_column)

    def setCurrentIndex(self, index):
        previous = self.currentIndex()
        if index is None or not index.isValid():
            self._current_row = -1
        else:
            self._current_row = index.row()
            self._current_column = min(index.column(),
                                       self._max_column())
        self._ensure_visible(self._current_row)
        self.currentChanged.emit(self.currentIndex(), previous)
        self._mark_dirty()

    def _ensure_visible(self, row):
        if row < 0:
            return
        visible = max(self._visible_rows(), 1)
        if row < self._scroll_row:
            self._scroll_row = row
        elif row >= self._scroll_row + visible:
            self._scroll_row = row - visible + 1

    def _visible_rows(self):
        return max(self._height // _ROW_HEIGHT, 1)

    def _select(self, row, column):
        if self._model is None or \
                not 0 <= row < self._model.rowCount():
            return
        column = max(0, min(column, self._max_column()))
        previous = self.currentIndex()
        self._current_row, self._current_column = row, column
        self._ensure_visible(row)
        index = self.currentIndex()
        if index != previous:
            self.currentChanged.emit(index, previous)
        self._mark_dirty()
        self.clicked.emit(index)
        now = time.monotonic()
        last_time, last_row, last_column = self._last_click
        self._last_click = (now, row, column)
        if now - last_time < 0.4 and (row, column) == \
                (last_row, last_column):
            self.doubleClicked.emit(index)
            self.activated.emit(index)

    def _handle_key(self, keysym, char):
        if self._model is None or self._model.rowCount() == 0:
            return
        row = max(self._current_row, 0)
        column = self._current_column
        if keysym == "Down":
            row = min(row + 1, self._model.rowCount() - 1)
        elif keysym == "Up":
            row = max(row - 1, 0)
        elif keysym == "Right":
            column = min(column + 1, self._max_column())
        elif keysym == "Left":
            column = max(column - 1, 0)
        elif keysym == "Home":
            row = 0
        elif keysym == "End":
            row = self._model.rowCount() - 1
        elif keysym in ("Return", "KP_Enter"):
            if self.currentIndex().isValid():
                self.activated.emit(self.currentIndex())
            return
        else:
            return
        previous = self.currentIndex()
        self._current_row, self._current_column = row, column
        self._ensure_visible(row)
        if self.currentIndex() != previous:
            self.currentChanged.emit(self.currentIndex(), previous)
        self._mark_dirty()

    def wheelEvent(self, event):
        # スクロールバーは無いが、ホイールで表示行を送る
        if self._model is None or event._axis != 0:
            event.ignore()
            return
        max_row = max(self._model.rowCount() - self._visible_rows(), 0)
        before = self._scroll_row
        self._scroll_row = max(
            0, min(self._scroll_row + event._steps * 3, max_row))
        if self._scroll_row == before:
            event.ignore()
        else:
            self._mark_dirty()

    def setSelectionMode(self, mode):
        pass  # 単一選択のみ

    def setEditTriggers(self, triggers):
        pass  # セル編集は無い

    def sizeHint(self):
        return (240, 160)


class QListView(QAbstractItemView):
    """1 列リスト。モデル 0 列目の DisplayRole を行表示する。"""

    def _max_column(self):
        return 0

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        if self._model is None:
            return
        visible = self._visible_rows()
        for i in range(visible):
            row = self._scroll_row + i
            if row >= self._model.rowCount():
                break
            y = oy + i * _ROW_HEIGHT
            selected = row == self._current_row
            if selected:
                raster.fill_rect(ox + 1, y, self._width - 2,
                                 _ROW_HEIGHT, _SELECT_BG)
            index = self._model.index(row, 0)
            text = self._model.data(index, Qt.DisplayRole)
            _tw, th = _tk_shim._text_size(str(text or " "))
            raster.text(ox + 6, y + max(0, (_ROW_HEIGHT - th) // 2),
                        "" if text is None else str(text),
                        (255, 255, 255) if selected else _FG)

    def mousePressEvent(self, event):
        if not self._enabled:
            return
        row = self._scroll_row + event.y() // _ROW_HEIGHT
        self._select(row, 0)


class QHeaderView(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'count', 'defaultAlignment', 'defaultSectionSize', 'hiddenSectionCount', 'hideSection', 'highlightSections', 'isSectionHidden', 'isSortIndicatorShown', 'length', 'logicalIndex', 'logicalIndexAt', 'maximumSectionSize', 'minimumSectionSize', 'moveSection', 'offset', 'orientation', 'resizeSection', 'resizeSections', 'restoreState', 'saveState', 'sectionPosition', 'sectionResizeMode', 'sectionSize', 'sectionSizeHint', 'sectionViewportPosition', 'sectionsClickable', 'sectionsHidden', 'sectionsMovable', 'sectionsMoved', 'setCascadingSectionResizes', 'setDefaultAlignment', 'setDefaultSectionSize', 'setHighlightSections', 'setMaximumSectionSize', 'setMinimumSectionSize', 'setSectionsClickable', 'setSectionsMovable', 'setSortIndicator', 'setSortIndicatorShown', 'showSection', 'sortIndicatorOrder', 'sortIndicatorSection', 'stretchLastSection', 'swapSections', 'visualIndex', 'visualIndexAt'})
    """QTableView.horizontalHeader() 用の受理のみスタブ。"""

    def __init__(self):
        self._visible = True
        self._stretch_last = False

    def setVisible(self, visible):
        self._visible = bool(visible)

    def isVisible(self):
        return self._visible

    def setStretchLastSection(self, stretch):
        self._stretch_last = bool(stretch)

    def setSectionResizeMode(self, *args):
        pass


class QTableView(QAbstractItemView):
    """表ビュー。列ヘッダ＋グリッド＋セル選択。

    列幅は setColumnWidth 指定が無ければ均等割。行ヘッダ、
    ソート、セル編集、スクロールバーは無い。
    """

    _header_height = _ROW_HEIGHT

    def __init__(self, parent=None):
        super().__init__(parent)
        self._column_widths = {}
        self._row_height = _ROW_HEIGHT
        self._h_header = QHeaderView()
        self._v_header = QHeaderView()
        self._width, self._height = 320, 200

    def horizontalHeader(self):
        return self._h_header

    def verticalHeader(self):
        return self._v_header

    def setColumnWidth(self, column, width):
        self._column_widths[int(column)] = max(10, int(width))
        self._mark_dirty()

    def columnWidth(self, column):
        return self._column_widths.get(
            int(column), self._default_column_width())

    def setRowHeight(self, row, height):
        self._row_height = max(10, int(height))
        self._mark_dirty()

    def rowHeight(self, row):
        return self._row_height

    def _default_column_width(self):
        columns = self._model.columnCount() if self._model else 1
        fixed = sum(self._column_widths.values())
        rest = max(columns - len(self._column_widths), 1)
        return max(40, (self._width - fixed) // rest)

    def _column_x_width(self, column):
        x = 0
        for c in range(column):
            x += self.columnWidth(c)
        return x, self.columnWidth(column)

    def _visible_rows(self):
        return max((self._height - self._header_height) //
                   self._row_height, 1)

    def sizeHint(self):
        return (320, 200)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        if self._model is None:
            return
        columns = self._model.columnCount()
        # 列ヘッダ
        if self._h_header.isVisible():
            raster.fill_rect(ox, oy, self._width,
                             self._header_height, _BUTTON_FACE)
            for column in range(columns):
                x, w = self._column_x_width(column)
                if x >= self._width:
                    break
                label = self._model.headerData(
                    column, Qt.Horizontal, Qt.DisplayRole)
                if label is None:
                    label = str(column + 1)
                _tw, th = _tk_shim._text_size(str(label))
                raster.text(ox + x + 6,
                            oy + max(0, (self._header_height - th) // 2),
                            str(label), _FG)
                raster.fill_rect(ox + x + w - 1, oy, 1,
                                 self._height, _BORDER)
            raster.fill_rect(ox, oy + self._header_height - 1,
                             self._width, 1, _BORDER)
        visible = self._visible_rows()
        for i in range(visible):
            row = self._scroll_row + i
            if row >= self._model.rowCount():
                break
            y = oy + self._header_height + i * self._row_height
            for column in range(columns):
                x, w = self._column_x_width(column)
                if x >= self._width:
                    break
                selected = row == self._current_row and \
                    column == self._current_column
                if selected:
                    raster.fill_rect(ox + x, y, w, self._row_height,
                                     _SELECT_BG)
                text = self._model.data(
                    self._model.index(row, column), Qt.DisplayRole)
                _tw, th = _tk_shim._text_size(str(text or " "))
                raster.text(ox + x + 6,
                            y + max(0, (self._row_height - th) // 2),
                            "" if text is None else str(text),
                            (255, 255, 255) if selected else _FG)
            raster.fill_rect(ox, y + self._row_height - 1,
                             self._width, 1, (210, 210, 210))

    def mousePressEvent(self, event):
        if not self._enabled or self._model is None:
            return
        if event.y() < self._header_height:
            return
        row = self._scroll_row + \
            (event.y() - self._header_height) // self._row_height
        column = self._max_column()
        for c in range(self._model.columnCount()):
            x, w = self._column_x_width(c)
            if x <= event.x() < x + w:
                column = c
                break
        self._select(row, column)


class QTableWidgetItem(_UnimplementedFallback):
    _unimplemented_methods = frozenset({'background', 'checkState', 'clone', 'font', 'foreground', 'icon', 'isSelected', 'setBackground', 'setCheckState', 'setFont', 'setForeground', 'setIcon', 'setSelected', 'setSizeHint', 'setStatusTip', 'setToolTip', 'setWhatsThis', 'statusTip', 'tableWidget', 'toolTip', 'type', 'whatsThis'})
    """QTableWidget のセル項目。text と data(role) を保持する。"""

    def __init__(self, text=""):
        self._text = str(text)
        self._data = {0: self._text}
        self._flags = None
        self._alignment = None

    def setText(self, text):
        self._text = str(text)
        self._data[0] = self._text

    def text(self):
        return self._text

    def setData(self, role, value):
        self._data[role] = value
        if role == 0:
            self._text = "" if value is None else str(value)

    def data(self, role):
        return self._data.get(role)

    def setFlags(self, flags):
        self._flags = flags

    def flags(self):
        return self._flags

    def setTextAlignment(self, alignment):
        self._alignment = alignment

    def textAlignment(self):
        return self._alignment


class QTableWidget(QWidget):
    """項目保持型の表。ヘッダ＋グリッド＋セル選択（編集は無い）。"""

    cellClicked = Signal(int, int)
    cellDoubleClicked = Signal(int, int)
    currentCellChanged = Signal(int, int, int, int)
    itemSelectionChanged = Signal()

    def __init__(self, rows=0, columns=0, parent=None):
        if isinstance(rows, QWidget) and parent is None:
            rows, columns, parent = 0, 0, rows
        super().__init__(parent)
        self._rows = max(0, int(rows))
        self._columns = max(0, int(columns))
        self._items = {}
        self._h_labels = []
        self._v_labels = []
        self._h_header = QHeaderView()
        self._v_header = QHeaderView()
        self._current_row = -1
        self._current_column = -1
        self._column_widths = {}
        self._width, self._height = self.sizeHint()

    def setRowCount(self, rows):
        self._rows = max(0, int(rows))
        self._mark_dirty()

    def setColumnCount(self, columns):
        self._columns = max(0, int(columns))
        self._mark_dirty()

    def rowCount(self):
        return self._rows

    def columnCount(self):
        return self._columns

    def setItem(self, row, column, item):
        self._items[(int(row), int(column))] = item
        self._rows = max(self._rows, int(row) + 1)
        self._columns = max(self._columns, int(column) + 1)
        self._mark_dirty()

    def item(self, row, column):
        return self._items.get((int(row), int(column)))

    def takeItem(self, row, column):
        item = self._items.pop((int(row), int(column)), None)
        self._mark_dirty()
        return item

    def setHorizontalHeaderLabels(self, labels):
        self._h_labels = [str(label) for label in labels]
        self._columns = max(self._columns, len(self._h_labels))
        self._mark_dirty()

    def setVerticalHeaderLabels(self, labels):
        self._v_labels = [str(label) for label in labels]
        self._rows = max(self._rows, len(self._v_labels))
        self._mark_dirty()

    def horizontalHeader(self):
        return self._h_header

    def verticalHeader(self):
        return self._v_header

    def setColumnWidth(self, column, width):
        self._column_widths[int(column)] = max(10, int(width))
        self._mark_dirty()

    def columnWidth(self, column):
        if int(column) in self._column_widths:
            return self._column_widths[int(column)]
        columns = max(self._columns, 1)
        fixed = sum(self._column_widths.values())
        rest = max(columns - len(self._column_widths), 1)
        return max(40, (self._width - fixed) // rest)

    def currentRow(self):
        return self._current_row

    def currentColumn(self):
        return self._current_column

    def currentItem(self):
        return self.item(self._current_row, self._current_column)

    def setCurrentCell(self, row, column):
        prev_row, prev_column = self._current_row, self._current_column
        self._current_row, self._current_column = int(row), int(column)
        self.currentCellChanged.emit(self._current_row,
                                     self._current_column,
                                     prev_row, prev_column)
        self.itemSelectionChanged.emit()
        self._mark_dirty()

    def selectRow(self, row):
        self.setCurrentCell(row, max(self._current_column, 0))

    def sizeHint(self):
        return (max(200, self._columns * 90),
                _ROW_HEIGHT * (self._rows + 1) + 4)

    def _column_x_width(self, column):
        x = 0
        for c in range(column):
            x += self.columnWidth(c)
        return x, self.columnWidth(column)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height, _ENTRY_BG)
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        header_h = _ROW_HEIGHT if self._h_header.isVisible() else 0
        if header_h:
            raster.fill_rect(ox, oy, self._width, header_h, _BUTTON_FACE)
            for column in range(self._columns):
                x, w = self._column_x_width(column)
                if x >= self._width:
                    break
                label = self._h_labels[column] \
                    if column < len(self._h_labels) else str(column + 1)
                _tw, th = _tk_shim._text_size(label)
                raster.text(ox + x + 6,
                            oy + max(0, (header_h - th) // 2),
                            label, _FG)
                raster.fill_rect(ox + x + w - 1, oy, 1,
                                 self._height, _BORDER)
            raster.fill_rect(ox, oy + header_h - 1, self._width, 1,
                             _BORDER)
        for row in range(self._rows):
            y = oy + header_h + row * _ROW_HEIGHT
            if y >= oy + self._height:
                break
            for column in range(self._columns):
                x, w = self._column_x_width(column)
                if x >= self._width:
                    break
                selected = row == self._current_row and \
                    column == self._current_column
                if selected:
                    raster.fill_rect(ox + x, y, w, _ROW_HEIGHT,
                                     _SELECT_BG)
                item = self.item(row, column)
                text = item.text() if item is not None else ""
                _tw, th = _tk_shim._text_size(text or " ")
                raster.text(ox + x + 6,
                            y + max(0, (_ROW_HEIGHT - th) // 2),
                            text,
                            (255, 255, 255) if selected else _FG)
            raster.fill_rect(ox, y + _ROW_HEIGHT - 1, self._width, 1,
                             (210, 210, 210))

    def mousePressEvent(self, event):
        if not self._enabled:
            return
        header_h = _ROW_HEIGHT if self._h_header.isVisible() else 0
        if event.y() < header_h:
            return
        row = (event.y() - header_h) // _ROW_HEIGHT
        if row >= self._rows:
            return
        column = self._columns - 1
        for c in range(self._columns):
            x, w = self._column_x_width(c)
            if x <= event.x() < x + w:
                column = c
                break
        self.setCurrentCell(row, column)
        self.cellClicked.emit(row, column)


# --- メニュー / メインウィンドウ ---

_MENU_ITEM_HEIGHT = 24
_MENU_SEPARATOR_HEIGHT = 8
_MENUBAR_HEIGHT = 28
_open_menus = []  # 表示中 QMenu（親→子の順）


def _is_menu_widget(widget):
    while widget is not None:
        if isinstance(widget, (QMenu, QMenuBar)):
            return True
        widget = widget._parent_widget
    return False


def _close_all_menus():
    for menu in list(_open_menus):
        menu._close_menu()


def _menu_text_width(text):
    return _tk_shim._text_size(str(text).replace("&", ""))[0]


class QMenu(QWidget):
    """ドロップダウンメニュー。トップレベル面内オーバーレイ描画。

    addAction / addMenu（サブメニュー）/ addSeparator、
    popup / exec。別ウィンドウ（実 Qt のポップアップ面）には
    せず、親ウィンドウの最前面子ウィジェットとして描くため、
    ウィンドウ外へははみ出せない（端では内側へ寄せる）。
    """

    aboutToShow = Signal()
    aboutToHide = Signal()
    triggered = Signal(QAction)

    def __init__(self, title="", parent=None):
        if isinstance(title, QWidget) and parent is None:
            title, parent = "", title
        super().__init__(parent)
        self._title = str(title)
        self._actions = []
        self._menu_action = None
        self._owner_bar = None
        self._parent_menu = None
        self._selected_action = None
        self._hover_index = -1
        self._visible = False

    def title(self):
        return self._title

    def setTitle(self, title):
        self._title = str(title)
        if self._menu_action is not None:
            self._menu_action.setText(self._title)

    def menuAction(self):
        if self._menu_action is None:
            self._menu_action = QAction(self._title, self)
            self._menu_action.setMenu(self)
        return self._menu_action

    def addAction(self, action):
        if isinstance(action, str):
            action = QAction(action, self)
        if action not in self._actions:
            self._actions.append(action)
        return action

    def addMenu(self, menu):
        if isinstance(menu, str):
            menu = QMenu(menu, self)
        menu._parent_menu = self
        self.addAction(menu.menuAction())
        return menu

    def addSeparator(self):
        action = QAction("", self)
        action.setSeparator(True)
        self._actions.append(action)
        return action

    def actions(self):
        return list(self._actions)

    def clear(self):
        self._actions = []
        self._mark_dirty()

    def isEmpty(self):
        return not self._actions

    def _item_height(self, action):
        return _MENU_SEPARATOR_HEIGHT if action.isSeparator() \
            else _MENU_ITEM_HEIGHT

    def _menu_size(self):
        width = 140
        height = 4
        for action in self._actions:
            if action.isSeparator():
                height += _MENU_SEPARATOR_HEIGHT
            else:
                width = max(width,
                            _menu_text_width(action.text()) + 56)
                height += _MENU_ITEM_HEIGHT
        return width, height

    def sizeHint(self):
        return self._menu_size()

    def _action_at(self, y):
        pos = 2
        for i, action in enumerate(self._actions):
            height = self._item_height(action)
            if pos <= y < pos + height:
                return i, action, pos
            pos += height
        return -1, None, pos

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height,
                         (255, 255, 255))
        raster.rect_outline(ox, oy, self._width, self._height, _BORDER)
        pos = 2
        for i, action in enumerate(self._actions):
            height = self._item_height(action)
            y = oy + pos
            if action.isSeparator():
                raster.fill_rect(ox + 4, y + height // 2,
                                 self._width - 8, 1, (200, 200, 200))
            else:
                if i == self._hover_index and action.isEnabled():
                    raster.fill_rect(ox + 1, y, self._width - 2,
                                     height, _SELECT_BG)
                color = _FG if action.isEnabled() else (160, 160, 160)
                if i == self._hover_index and action.isEnabled():
                    color = (255, 255, 255)
                if action.isCheckable() and action.isChecked():
                    raster.line(ox + 6, y + 12, ox + 10, y + 16,
                                color, 2)
                    raster.line(ox + 10, y + 16, ox + 17, y + 7,
                                color, 2)
                text = action.text().replace("&", "")
                _tw, th = _tk_shim._text_size(text or " ")
                raster.text(ox + 24,
                            y + max(0, (height - th) // 2), text, color)
                if action.menu() is not None:
                    raster.text(ox + self._width - 18,
                                y + max(0, (height - th) // 2),
                                ">", color)
            pos += height

    def _attach_overlay(self, x, y):
        """トップレベル子として (x, y)（トップレベル座標）へ出す。"""
        width, height = self._menu_size()
        host = None
        if self._parent_widget is not None:
            host = self._parent_widget._top_level()
        if host is not None and host is not self:
            if self._parent_widget is not host:
                if self._parent_widget is not None and \
                        self in self._parent_widget._child_widgets:
                    self._parent_widget._child_widgets.remove(self)
                self._parent_widget = host
                host._child_widgets.append(self)
            x = max(0, min(x, max(host._width - width, 0)))
            y = max(0, min(y, max(host._height - height, 0)))
        self.setGeometry(x, y, width, height)
        self._visible = True
        if self not in _open_menus:
            _open_menus.append(self)
        self.raise_()
        self.aboutToShow.emit()
        self._mark_dirty()

    def popup(self, pos=None, action=None):
        """pos はトップレベル座標の QPoint か (x, y)。省略時は親直下。"""
        self._selected_action = None
        if pos is None:
            if self._parent_widget is not None:
                ax, ay = self._parent_widget._abs_pos()
                x, y = ax, ay + self._parent_widget._height
            else:
                x, y = 0, 0
        elif hasattr(pos, "x"):
            x, y = pos.x(), pos.y()
        else:
            x, y = int(pos[0]), int(pos[1])
        if self._parent_widget is None:
            # 親なし: 自前トップレベルとして出す
            width, height = self._menu_size()
            self.resize(width, height)
            self.move(x, y)
            if self not in _open_menus:
                _open_menus.append(self)
            self.aboutToShow.emit()
            super().show()
            return
        self._attach_overlay(x, y)

    def exec(self, pos=None):
        self.popup(pos)
        if _app is None:
            return None
        while self._visible and self._selected_action is None:
            if not _app._windows:
                break
            timeout = _next_timer_timeout_ms()
            _app._pump(-1 if timeout is None else timeout)
        return self._selected_action

    exec_ = exec

    def _close_menu(self):
        if self in _open_menus:
            _open_menus.remove(self)
        if self._visible:
            self._visible = False
            self.aboutToHide.emit()
        if self._win_id is not None:
            _disp.destroy_window(self._win_id)
            if _app is not None:
                _app._unregister_window(self)
            self._win_id = None
        self._hover_index = -1
        self._mark_dirty()

    def hide(self):
        self._close_menu()

    def show(self):
        self.popup()

    def _open_submenu(self, action, item_y):
        submenu = action.menu()
        # 祖先以外（兄弟サブメニュー等）を閉じる
        keep = set()
        menu = self
        while menu is not None:
            keep.add(id(menu))
            menu = menu._parent_menu
        for open_menu in list(_open_menus):
            if id(open_menu) not in keep:
                open_menu._close_menu()
        submenu._parent_menu = self
        if submenu._parent_widget is None:
            submenu._set_parent_widget(self)
        ax, ay = self._abs_pos()
        submenu._attach_overlay(ax + self._width - 2, ay + item_y)

    def mousePressEvent(self, event):
        _index, action, item_y = self._action_at(event.y())
        if action is None or action.isSeparator() or \
                not action.isEnabled():
            return
        if action.menu() is not None:
            self._open_submenu(action, item_y)
            return
        self._selected_action = action
        _close_all_menus()
        action.trigger()
        self.triggered.emit(action)

    def mouseMoveEvent(self, event):
        index, action, item_y = self._action_at(event.y())
        if index != self._hover_index:
            self._hover_index = index
            self._mark_dirty()
        if action is not None and action.menu() is not None and \
                action.isEnabled():
            if action.menu() not in _open_menus:
                self._open_submenu(action, item_y)
        else:
            # サブメニュー項目から外れたら子メニューを閉じる
            for open_menu in list(_open_menus):
                if open_menu._parent_menu is self:
                    open_menu._close_menu()


class QMenuBar(QWidget):
    """メニューバー。QMainWindow 上部、またはレイアウト内でも使える。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._entries = []  # QAction（menuAction 含む）
        self._hover_index = -1
        self._width, self._height = 320, _MENUBAR_HEIGHT

    def addMenu(self, menu):
        if isinstance(menu, str):
            menu = QMenu(menu, self)
        menu._owner_bar = self
        if menu._parent_widget is None:
            menu._set_parent_widget(self)
        action = menu.menuAction()
        if action not in self._entries:
            self._entries.append(action)
        self._mark_dirty()
        return menu

    def addAction(self, action):
        if isinstance(action, str):
            action = QAction(action, self)
        if action not in self._entries:
            self._entries.append(action)
        self._mark_dirty()
        return action

    def addSeparator(self):
        action = QAction("", self)
        action.setSeparator(True)
        self._entries.append(action)
        return action

    def actions(self):
        return list(self._entries)

    def _entry_rects(self):
        rects = []
        x = 0
        for action in self._entries:
            if action.isSeparator():
                width = 10
            else:
                width = _menu_text_width(action.text()) + 20
            rects.append((x, width))
            x += width
        return rects

    def sizeHint(self):
        rects = self._entry_rects()
        width = rects[-1][0] + rects[-1][1] if rects else 0
        return (max(width, 1), _MENUBAR_HEIGHT)

    def _entry_at(self, x):
        for i, (entry_x, width) in enumerate(self._entry_rects()):
            if entry_x <= x < entry_x + width:
                return i, self._entries[i], entry_x
        return -1, None, 0

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height,
                         self._style_color("background-color",
                                           "background",
                                           default=_BUTTON_FACE))
        raster.fill_rect(ox, oy + self._height - 1, self._width, 1,
                         _BORDER)
        for i, (action, (entry_x, width)) in enumerate(
                zip(self._entries, self._entry_rects())):
            if action.isSeparator():
                continue
            menu = action.menu()
            is_open = menu is not None and menu in _open_menus
            if is_open or i == self._hover_index:
                raster.fill_rect(ox + entry_x, oy, width,
                                 self._height - 1,
                                 _SELECT_BG if is_open
                                 else (205, 225, 250))
            text = action.text().replace("&", "")
            tw, th = _tk_shim._text_size(text or " ")
            color = _FG if action.isEnabled() else (160, 160, 160)
            if is_open:
                color = (255, 255, 255)
            raster.text(ox + entry_x + max(0, (width - tw) // 2),
                        oy + max(0, (self._height - th) // 2),
                        text, color)

    def _open_entry(self, action, entry_x):
        _close_all_menus()
        menu = action.menu()
        menu._owner_bar = self
        menu._parent_menu = None
        if menu._parent_widget is None:
            menu._set_parent_widget(self)
        ax, ay = self._abs_pos()
        menu._attach_overlay(ax + entry_x, ay + self._height)

    def mousePressEvent(self, event):
        _index, action, entry_x = self._entry_at(event.x())
        if action is None or action.isSeparator() or \
                not action.isEnabled():
            return
        if action.menu() is not None:
            if action.menu() in _open_menus:
                _close_all_menus()
            else:
                self._open_entry(action, entry_x)
        else:
            _close_all_menus()
            action.trigger()

    def mouseMoveEvent(self, event):
        index, action, entry_x = self._entry_at(event.x())
        if index != self._hover_index:
            self._hover_index = index
            self._mark_dirty()
        # メニューが開いている間はホバーで切り替える
        if _open_menus and action is not None and \
                action.menu() is not None and action.isEnabled() and \
                action.menu() not in _open_menus:
            self._open_entry(action, entry_x)


class QStatusBar(QWidget):
    """最小ステータスバー（showMessage のみ）。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._message = ""
        self._width, self._height = 320, 24

    def showMessage(self, text, timeout=0):
        self._message = str(text)
        self._mark_dirty()

    def currentMessage(self):
        return self._message

    def clearMessage(self):
        self.showMessage("")

    def sizeHint(self):
        return (320, 24)

    def _draw_self(self, raster, ox, oy):
        raster.fill_rect(ox, oy, self._width, self._height,
                         _BUTTON_FACE)
        raster.fill_rect(ox, oy, self._width, 1, _BORDER)
        _tw, th = _tk_shim._text_size(self._message or " ")
        raster.text(ox + 6, oy + max(0, (self._height - th) // 2),
                    self._message, _FG)


class QMainWindow(QWidget):
    """最小メインウィンドウ。メニューバー上部＋中央ウィジェット。

    ツールバー / ドックウィジェットは無い。setLayout した場合は
    中央ウィジェットが無いときだけメニューバー下の領域に適用する。
    """

    def __init__(self, parent=None):
        super().__init__(parent)
        self._menu_bar = None
        self._central_widget = None
        self._status_bar = None
        self._width, self._height = 640, 480

    def menuBar(self):
        if self._menu_bar is None:
            self.setMenuBar(QMenuBar(self))
        return self._menu_bar

    def setMenuBar(self, menu_bar):
        if self._menu_bar is not None and \
                self._menu_bar in self._child_widgets:
            self._child_widgets.remove(self._menu_bar)
        self._menu_bar = menu_bar
        if menu_bar is not None:
            if menu_bar._parent_widget is not self:
                menu_bar._set_parent_widget(self)
            menu_bar._visible = True
        self._apply_layout()
        self._mark_dirty()

    def centralWidget(self):
        return self._central_widget

    def setCentralWidget(self, widget):
        if self._central_widget is not None and \
                self._central_widget in self._child_widgets:
            self._child_widgets.remove(self._central_widget)
        self._central_widget = widget
        if widget is not None and widget._parent_widget is not self:
            widget._set_parent_widget(self)
        self._apply_layout()
        self._mark_dirty()

    def statusBar(self):
        if self._status_bar is None:
            self.setStatusBar(QStatusBar(self))
        return self._status_bar

    def setStatusBar(self, status_bar):
        if self._status_bar is not None and \
                self._status_bar in self._child_widgets:
            self._child_widgets.remove(self._status_bar)
        self._status_bar = status_bar
        if status_bar is not None and \
                status_bar._parent_widget is not self:
            status_bar._set_parent_widget(self)
        self._apply_layout()
        self._mark_dirty()

    def _apply_layout(self):
        top = 0
        if self._menu_bar is not None and self._menu_bar._visible:
            self._menu_bar.setGeometry(0, 0, self._width,
                                       _MENUBAR_HEIGHT)
            top = _MENUBAR_HEIGHT
        bottom = self._height
        if self._status_bar is not None and \
                self._status_bar._visible:
            bottom -= 24
            self._status_bar.setGeometry(0, bottom, self._width, 24)
        if self._central_widget is not None:
            self._central_widget.setGeometry(
                0, top, self._width, max(bottom - top, 0))
        elif self._layout is not None:
            self._layout._apply(0, top, self._width,
                                max(bottom - top, 0))

    def sizeHint(self):
        width, height = 320, 240
        if self._central_widget is not None:
            hint_w, hint_h = self._central_widget.sizeHint()
            width = max(width, hint_w)
            height = max(height, hint_h + (
                _MENUBAR_HEIGHT if self._menu_bar is not None else 0))
        elif self._layout is not None:
            hint_w, hint_h = self._layout._size_hint()
            width = max(width, hint_w)
            height = max(height, hint_h + (
                _MENUBAR_HEIGHT if self._menu_bar is not None else 0))
        return (max(self._min_size[0], min(width, self._max_size[0])),
                max(self._min_size[1], min(height, self._max_size[1])))

    def show(self):
        if self.isWindow() and self._win_id is None and \
                not getattr(self, "_explicit_size", False):
            hint_w, hint_h = self.sizeHint()
            self._width, self._height = hint_w, hint_h
        super().show()


# --- スクロール（QFrame / QScrollBar / QScrollArea） ---

_SCROLLBAR_THICKNESS = 16
_TAB_HEIGHT = 28


class QFrame(QWidget):
    """枠付きウィジェットの最小基底（QScrollArea 等の親）。"""

    NoFrame = 0
    Box = 1
    Panel = 2
    WinPanel = 3
    HLine = 4
    VLine = 5
    StyledPanel = 6
    Plain = 16
    Raised = 32
    Sunken = 48

    def __init__(self, parent=None):
        super().__init__(parent)
        self._frame_shape = QFrame.NoFrame
        self._frame_shadow = QFrame.Plain

    def setFrameShape(self, shape):
        self._frame_shape = int(shape)
        self._mark_dirty()

    def frameShape(self):
        return self._frame_shape

    def setFrameShadow(self, shadow):
        self._frame_shadow = int(shadow)
        self._mark_dirty()

    def frameShadow(self):
        return self._frame_shadow

    def setFrameStyle(self, style):
        self._frame_shape = int(style) & 0x0F
        self._frame_shadow = int(style) & 0xF0
        self._mark_dirty()

    def frameWidth(self):
        return 1 if self._frame_shape != QFrame.NoFrame else 0

    def _draw_self(self, raster, ox, oy):
        if self._frame_shape != QFrame.NoFrame:
            raster.rect_outline(ox, oy, self._width, self._height,
                                _BORDER)


class QScrollBar(QAbstractSlider):
    """スクロールバー。矢印・溝（ページ送り）・つまみドラッグ対応。

    既定 singleStep=1 / pageStep=10（実 Qt と同じ）。QScrollArea
    内蔵バーは singleStep=20、pageStep=ビューポート寸法に設定される。
    """

    def __init__(self, orientation=Qt.Vertical, parent=None):
        if isinstance(orientation, QWidget) and parent is None:
            orientation, parent = Qt.Vertical, orientation
        super().__init__(parent)
        self._orientation = orientation
        self._dragging = False
        self._drag_grab = 0
        if orientation == Qt.Horizontal:
            self._width, self._height = 120, _SCROLLBAR_THICKNESS
            self._size_policy = QSizePolicy(
                QSizePolicy.Expanding, QSizePolicy.Fixed)
        else:
            self._width, self._height = _SCROLLBAR_THICKNESS, 120
            self._size_policy = QSizePolicy(
                QSizePolicy.Fixed, QSizePolicy.Expanding)

    def setOrientation(self, orientation):
        super().setOrientation(orientation)
        if orientation == Qt.Horizontal:
            self._size_policy = QSizePolicy(
                QSizePolicy.Expanding, QSizePolicy.Fixed)
        else:
            self._size_policy = QSizePolicy(
                QSizePolicy.Fixed, QSizePolicy.Expanding)

    def sizeHint(self):
        if self._orientation == Qt.Horizontal:
            return (120, _SCROLLBAR_THICKNESS)
        return (_SCROLLBAR_THICKNESS, 120)

    def _main_length(self):
        return self._width if self._orientation == Qt.Horizontal \
            else self._height

    def _arrow_length(self):
        return max(0, min(_SCROLLBAR_THICKNESS,
                          self._main_length() // 3))

    def _track(self):
        """溝の (開始位置, 長さ)（主軸方向、ウィジェット相対）。"""
        arrow = self._arrow_length()
        return arrow, max(self._main_length() - arrow * 2, 1)

    def _thumb(self):
        """つまみの (開始位置, 長さ)（主軸方向、ウィジェット相対）。"""
        start, length = self._track()
        span = self._max - self._min
        if span <= 0:
            return start, length
        thumb_len = int(round(
            length * self._page_step / (span + self._page_step)))
        thumb_len = max(min(length, 20), min(thumb_len, length))
        pos = start + int(round(
            (length - thumb_len) * (self._value - self._min) / span))
        return pos, thumb_len

    def _draw_self(self, raster, ox, oy):
        horizontal = self._orientation == Qt.Horizontal
        raster.fill_rect(ox, oy, self._width, self._height,
                         (235, 235, 235))
        raster.rect_outline(ox, oy, self._width, self._height,
                            (170, 170, 170))
        arrow = self._arrow_length()
        # 両端の矢印ボタンと三角
        for at_start in (True, False):
            if horizontal:
                bx = ox if at_start else ox + self._width - arrow
                by, bw, bh = oy, arrow, self._height
            else:
                bx, bw = ox, self._width
                by = oy if at_start else oy + self._height - arrow
                bh = arrow
            raster.fill_rect(bx, by, bw, bh, _BUTTON_FACE)
            raster.rect_outline(bx, by, bw, bh, (170, 170, 170))
            cx, cy = bx + bw // 2, by + bh // 2
            color = _FG if self._enabled else (170, 170, 170)
            for i in range(4):
                if horizontal:
                    dx = -3 + i if at_start else 3 - i
                    raster.fill_rect(cx + dx, cy - i, 1, 2 * i + 1,
                                     color)
                else:
                    dy = -3 + i if at_start else 3 - i
                    raster.fill_rect(cx - i, cy + dy, 2 * i + 1, 1,
                                     color)
        pos, thumb_len = self._thumb()
        thumb_color = (190, 190, 190) if self._enabled \
            else (215, 215, 215)
        if horizontal:
            raster.fill_rect(ox + pos, oy + 1, thumb_len,
                             self._height - 2, thumb_color)
            raster.rect_outline(ox + pos, oy + 1, thumb_len,
                                self._height - 2, (130, 130, 130))
        else:
            raster.fill_rect(ox + 1, oy + pos, self._width - 2,
                             thumb_len, thumb_color)
            raster.rect_outline(ox + 1, oy + pos, self._width - 2,
                                thumb_len, (130, 130, 130))

    def _pos(self, event):
        return event.x() if self._orientation == Qt.Horizontal \
            else event.y()

    def mousePressEvent(self, event):
        if not self._enabled:
            return
        pos = self._pos(event)
        start, length = self._track()
        thumb_pos, thumb_len = self._thumb()
        if pos < start:
            self.triggerAction(
                QAbstractSlider.SliderSingleStepSub)
        elif pos >= start + length:
            self.triggerAction(
                QAbstractSlider.SliderSingleStepAdd)
        elif pos < thumb_pos:
            self.triggerAction(QAbstractSlider.SliderPageStepSub)
        elif pos >= thumb_pos + thumb_len:
            self.triggerAction(QAbstractSlider.SliderPageStepAdd)
        else:
            self._dragging = True
            self._mouse_grab = True
            self._drag_grab = pos - thumb_pos
            self.sliderPressed.emit()

    def mouseMoveEvent(self, event):
        if not self._dragging:
            return
        start, length = self._track()
        _thumb_pos, thumb_len = self._thumb()
        span = self._max - self._min
        travel = max(length - thumb_len, 1)
        ratio = (self._pos(event) - self._drag_grab - start) / travel
        before = self._value
        self.setValue(self._min + round(
            max(0.0, min(1.0, ratio)) * span))
        if self._value != before:
            self.sliderMoved.emit(self._value)

    def mouseReleaseEvent(self, event):
        if self._dragging:
            self._dragging = False
            self._mouse_grab = False
            self.sliderReleased.emit()

    def wheelEvent(self, event):
        # 下/右回転（steps 正）で値が増える
        before = self._value
        self.setValue(self._value + event._steps * self._single_step)
        if self._value == before:
            event.ignore()


class _ScrollViewport(QWidget):
    """QScrollArea のビューポート。子を矩形内にクリップして描く。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self._accepts_focus = True

    def setAutoFillBackground(self, enabled):
        pass  # 常に背景を塗る

    def _paint(self, raster, ox, oy):
        if not self._visible:
            return
        bg = self._style_color("background-color", "background",
                               default=_ENTRY_BG)
        if bg is not None:
            raster.fill_rect(ox, oy, self._width, self._height, bg)
        old_clip = raster.set_clip(ox, oy, self._width, self._height)
        try:
            for child in self._child_widgets:
                child._paint(raster, ox + child._x, oy + child._y)
        finally:
            raster.restore_clip(old_clip)

    def _handle_key(self, keysym, char):
        area = self._parent_widget
        if area is not None and hasattr(area, "_handle_key"):
            area._handle_key(keysym, char)


class QAbstractScrollArea(QFrame):
    """ビューポート＋水平/垂直スクロールバーの基底。"""

    ScrollBarAsNeeded = Qt.ScrollBarAsNeeded
    ScrollBarAlwaysOff = Qt.ScrollBarAlwaysOff
    ScrollBarAlwaysOn = Qt.ScrollBarAlwaysOn

    def __init__(self, parent=None):
        super().__init__(parent)
        self._frame_shape = QFrame.StyledPanel
        self._viewport = _ScrollViewport(self)
        self._h_bar = QScrollBar(Qt.Horizontal, self)
        self._v_bar = QScrollBar(Qt.Vertical, self)
        # 内蔵バーのホイール/矢印 1 段は 20px（pageStep は同期時に
        # ビューポート寸法へ更新される）
        self._h_bar.setSingleStep(20)
        self._v_bar.setSingleStep(20)
        self._h_policy = Qt.ScrollBarAsNeeded
        self._v_policy = Qt.ScrollBarAsNeeded
        self._viewport_size = (0, 0)
        self._accepts_focus = True
        self._size_policy = QSizePolicy(
            QSizePolicy.Expanding, QSizePolicy.Expanding)
        self._width, self._height = 320, 240

    def viewport(self):
        return self._viewport

    def setViewport(self, viewport):
        content = getattr(self, "_content", None)
        if self._viewport in self._child_widgets:
            self._child_widgets.remove(self._viewport)
        self._viewport = viewport
        if viewport._parent_widget is not self:
            viewport._set_parent_widget(self)
        if content is not None:
            content._detach_from_parent()
            content._set_parent_widget(viewport)
        self._apply_layout()
        self._mark_dirty()

    def horizontalScrollBar(self):
        return self._h_bar

    def verticalScrollBar(self):
        return self._v_bar

    def _replace_bar(self, horizontal, bar):
        old = self._h_bar if horizontal else self._v_bar
        if old in self._child_widgets:
            self._child_widgets.remove(old)
        bar._detach_from_parent()
        bar._set_parent_widget(self)
        bar.setOrientation(
            Qt.Horizontal if horizontal else Qt.Vertical)
        if horizontal:
            self._h_bar = bar
        else:
            self._v_bar = bar
        self._connect_bar(bar)
        self._apply_layout()
        self._mark_dirty()

    def setHorizontalScrollBar(self, bar):
        self._replace_bar(True, bar)

    def setVerticalScrollBar(self, bar):
        self._replace_bar(False, bar)

    def _connect_bar(self, bar):
        pass  # QScrollArea が上書きする

    def setHorizontalScrollBarPolicy(self, policy):
        self._h_policy = int(policy)
        self._apply_layout()
        self._mark_dirty()

    def horizontalScrollBarPolicy(self):
        return self._h_policy

    def setVerticalScrollBarPolicy(self, policy):
        self._v_policy = int(policy)
        self._apply_layout()
        self._mark_dirty()

    def verticalScrollBarPolicy(self):
        return self._v_policy

    def setAlignment(self, alignment):
        pass  # 左上固定

    def setFocusPolicy(self, policy):
        pass


class QScrollArea(QAbstractScrollArea):
    """任意ウィジェットをスクロール表示するエリア。

    setWidget した子はビューポート内でクリップ＋オフセット描画
    され、イベント座標もスクロール分変換される。
    widgetResizable=True では子をビューポート寸法へ合わせ
    （子の最小サイズ未満には縮まない）、False では子の
    sizeHint / 明示サイズを保つ。setWidget で前任の子は
    削除されず切り離して隠す（実 Qt は削除する）。
    """

    def __init__(self, parent=None):
        super().__init__(parent)
        self._content = None
        self._content_floor = (0, 0)
        self._widget_resizable = False
        self._syncing = False
        self._show_h = self._show_v = False
        self._connect_bar(self._h_bar)
        self._connect_bar(self._v_bar)

    def _connect_bar(self, bar):
        bar.valueChanged.connect(
            lambda _value: self._sync_scroll())

    # --- 内容ウィジェット ---

    def setWidget(self, widget):
        if self._content is not None:
            self._content._detach_from_parent()
            self._content._visible = False
        self._content = widget
        if widget is not None:
            if getattr(widget, "_explicit_size", False):
                self._content_floor = (widget._width, widget._height)
            else:
                self._content_floor = (0, 0)
            widget._detach_from_parent()
            widget._set_parent_widget(self._viewport)
            widget._visible = True
        self._sync_scroll()
        self._mark_dirty()

    def widget(self):
        return self._content

    def takeWidget(self):
        widget = self._content
        if widget is not None:
            widget._detach_from_parent()
            widget._visible = False
            self._content = None
            self._sync_scroll()
            self._mark_dirty()
        return widget

    def setWidgetResizable(self, resizable):
        self._widget_resizable = bool(resizable)
        self._sync_scroll()
        self._mark_dirty()

    def widgetResizable(self):
        return self._widget_resizable

    def sizeHint(self):
        if self._content is None:
            return (320, 240)
        hint_w, hint_h = self._content.sizeHint()
        frame = self.frameWidth() * 2
        if self._v_policy == Qt.ScrollBarAlwaysOn:
            hint_w += _SCROLLBAR_THICKNESS
        if self._h_policy == Qt.ScrollBarAlwaysOn:
            hint_h += _SCROLLBAR_THICKNESS
        return (max(hint_w + frame, 120), max(hint_h + frame, 80))

    def minimumSizeHint(self):
        width, height = 80, 60
        if self._v_policy == Qt.ScrollBarAlwaysOn:
            width += _SCROLLBAR_THICKNESS
        if self._h_policy == Qt.ScrollBarAlwaysOn:
            height += _SCROLLBAR_THICKNESS
        return QSize(width, height)

    # --- 同期（バー表示・範囲・内容ジオメトリ） ---

    def _content_size(self, viewport_w, viewport_h):
        content = self._content
        if content is None:
            return viewport_w, viewport_h
        hint_w, hint_h = content.sizeHint()
        min_hint = content.minimumSizeHint()
        min_w = max(min_hint.width(), content._min_size[0])
        min_h = max(min_hint.height(), content._min_size[1])
        if content._layout is not None:
            # QBoxLayout の floor は葉の minimumSizeHint を含まず
            # 過小になるため、レイアウト hint を実質最小として使う
            # （実 Qt のレイアウト minimumSize 相当）
            layout_w, layout_h = content._layout._size_hint()
            min_w = max(min_w, layout_w)
            min_h = max(min_h, layout_h)
        if self._widget_resizable:
            return max(viewport_w, min_w), max(viewport_h, min_h)
        floor_w, floor_h = self._content_floor
        return (max(hint_w, min_w, floor_w),
                max(hint_h, min_h, floor_h))

    def _sync_scroll(self):
        if self._syncing:
            return
        self._syncing = True
        try:
            inset = self.frameWidth()
            inner_w = max(self._width - inset * 2, 0)
            inner_h = max(self._height - inset * 2, 0)
            viewport_w, viewport_h = inner_w, inner_h
            show_h = show_v = False
            content_w = content_h = 0
            # バー表示とビューポート寸法は相互依存するので収束させる
            for _ in range(4):
                content_w, content_h = self._content_size(
                    viewport_w, viewport_h)
                new_show_h = self._h_policy == \
                    Qt.ScrollBarAlwaysOn or (
                        self._h_policy == Qt.ScrollBarAsNeeded
                        and content_w > viewport_w)
                new_show_v = self._v_policy == \
                    Qt.ScrollBarAlwaysOn or (
                        self._v_policy == Qt.ScrollBarAsNeeded
                        and content_h > viewport_h)
                new_w = inner_w - (_SCROLLBAR_THICKNESS
                                   if new_show_v else 0)
                new_h = inner_h - (_SCROLLBAR_THICKNESS
                                   if new_show_h else 0)
                if (new_w, new_h, new_show_h, new_show_v) == \
                        (viewport_w, viewport_h, show_h, show_v):
                    break
                viewport_w, viewport_h = max(new_w, 0), max(new_h, 0)
                show_h, show_v = new_show_h, new_show_v
            content_w, content_h = self._content_size(
                viewport_w, viewport_h)
            self._viewport_size = (viewport_w, viewport_h)
            if (show_h, show_v) != (self._show_h, self._show_v):
                self._show_h, self._show_v = show_h, show_v
                self._mark_dirty()
            self._viewport._set_geometry_if_changed(
                inset, inset, viewport_w, viewport_h)
            self._v_bar._visible = show_v
            self._v_bar._set_geometry_if_changed(
                inset + viewport_w, inset,
                _SCROLLBAR_THICKNESS, viewport_h)
            self._h_bar._visible = show_h
            self._h_bar._set_geometry_if_changed(
                inset, inset + viewport_h,
                viewport_w, _SCROLLBAR_THICKNESS)
            self._h_bar.setPageStep(max(viewport_w, 1))
            self._h_bar.setRange(0, max(content_w - viewport_w, 0))
            self._v_bar.setPageStep(max(viewport_h, 1))
            self._v_bar.setRange(0, max(content_h - viewport_h, 0))
            if self._content is not None:
                self._content._set_geometry_if_changed(
                    -self._h_bar.value(), -self._v_bar.value(),
                    content_w, content_h)
        finally:
            self._syncing = False

    def _apply_layout(self):
        self._sync_scroll()

    def update(self):
        # 内容の sizeHint 変化（行追加等）を拾う
        self._sync_scroll()
        self._mark_dirty()

    # --- スクロール操作 ---

    def ensureVisible(self, x, y, xmargin=50, ymargin=50):
        self._sync_scroll()
        viewport_w, viewport_h = self._viewport_size
        value = self._h_bar.value()
        if x - xmargin < value:
            self._h_bar.setValue(x - xmargin)
        elif x + xmargin > value + viewport_w:
            self._h_bar.setValue(x + xmargin - viewport_w)
        value = self._v_bar.value()
        if y - ymargin < value:
            self._v_bar.setValue(y - ymargin)
        elif y + ymargin > value + viewport_h:
            self._v_bar.setValue(y + ymargin - viewport_h)
        self._sync_scroll()

    def ensureWidgetVisible(self, child, xmargin=50, ymargin=50):
        if self._content is None:
            return
        # 子の内容座標系での矩形を求める
        x = y = 0
        widget = child
        while widget is not None and widget is not self._content:
            x += widget._x
            y += widget._y
            widget = widget._parent_widget
        if widget is None:
            return
        self._sync_scroll()
        viewport_w, viewport_h = self._viewport_size
        value = self._h_bar.value()
        if x - xmargin < value:
            self._h_bar.setValue(x - xmargin)
        elif x + child._width + xmargin > value + viewport_w:
            self._h_bar.setValue(
                x + child._width + xmargin - viewport_w)
        value = self._v_bar.value()
        if y - ymargin < value:
            self._v_bar.setValue(y - ymargin)
        elif y + child._height + ymargin > value + viewport_h:
            self._v_bar.setValue(
                y + child._height + ymargin - viewport_h)
        self._sync_scroll()

    def scrollContentsBy(self, dx, dy):
        # 内容を右/下へ dx/dy 動かす（バー値は逆向き）
        self._h_bar.setValue(self._h_bar.value() - int(dx))
        self._v_bar.setValue(self._v_bar.value() - int(dy))
        self._sync_scroll()

    def wheelEvent(self, event):
        bar = self._h_bar if event._axis == 1 else self._v_bar
        before = bar.value()
        bar.setValue(before + event._steps * bar.singleStep())
        if bar.value() == before:
            event.ignore()
        else:
            self._sync_scroll()

    def _handle_key(self, keysym, char):
        if keysym == "Down":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderSingleStepAdd)
        elif keysym == "Up":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderSingleStepSub)
        elif keysym == "Right":
            self._h_bar.triggerAction(
                QAbstractSlider.SliderSingleStepAdd)
        elif keysym == "Left":
            self._h_bar.triggerAction(
                QAbstractSlider.SliderSingleStepSub)
        elif keysym == "Page_Down":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderPageStepAdd)
        elif keysym == "Page_Up":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderPageStepSub)
        elif keysym == "Home":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderToMinimum)
        elif keysym == "End":
            self._v_bar.triggerAction(
                QAbstractSlider.SliderToMaximum)
        else:
            return
        self._sync_scroll()

    # --- 描画・ヒットテスト ---

    def _paint(self, raster, ox, oy):
        if not self._visible:
            return
        self._sync_scroll()
        bg = self._style_color("background-color", "background",
                               default=_BG)
        if bg is not None:
            raster.fill_rect(ox, oy, self._width, self._height, bg)
        self._viewport._paint(
            raster, ox + self._viewport._x, oy + self._viewport._y)
        if self._show_h and self._show_v:
            raster.fill_rect(
                ox + self._v_bar._x, oy + self._h_bar._y,
                _SCROLLBAR_THICKNESS, _SCROLLBAR_THICKNESS,
                (235, 235, 235))
        if self._v_bar._visible:
            self._v_bar._paint(
                raster, ox + self._v_bar._x, oy + self._v_bar._y)
        if self._h_bar._visible:
            self._h_bar._paint(
                raster, ox + self._h_bar._x, oy + self._h_bar._y)
        if self._frame_shape != QFrame.NoFrame:
            raster.rect_outline(ox, oy, self._width, self._height,
                                _BORDER)
        self._paint_raster = raster
        self._paint_ox, self._paint_oy = ox, oy
        try:
            self.paintEvent(QPaintEvent(self.rect()))
        finally:
            self._paint_raster = None

    def _widget_at(self, x, y):
        self._sync_scroll()
        for bar in (self._v_bar, self._h_bar):
            if bar._visible and \
                    bar._x <= x < bar._x + bar._width and \
                    bar._y <= y < bar._y + bar._height:
                return bar
        viewport = self._viewport
        if viewport._x <= x < viewport._x + viewport._width and \
                viewport._y <= y < viewport._y + viewport._height:
            content = self._content
            if content is not None:
                cx = x - viewport._x - content._x
                cy = y - viewport._y - content._y
                if 0 <= cx < content._width and \
                        0 <= cy < content._height:
                    return content._widget_at(cx, cy)
            return viewport
        return self


# --- タブ（QTabBar / QTabWidget） ---


class QTabBar(QWidget):
    """タブ列。QTabWidget の内部でも単体でも使える。

    閉じるボタン（setTabsClosable）は tabCloseRequested を出す
    だけで、タブ自体は消さない（実 Qt と同じ）。
    """

    currentChanged = Signal(int)
    tabCloseRequested = Signal(int)
    tabBarClicked = Signal(int)
    tabBarDoubleClicked = Signal(int)

    RoundedNorth = 0
    RoundedSouth = 1
    RoundedWest = 2
    RoundedEast = 3
    TriangularNorth = 4
    TriangularSouth = 5
    TriangularWest = 6
    TriangularEast = 7

    def __init__(self, parent=None):
        super().__init__(parent)
        self._tabs = []  # {"text": str, "enabled": bool}
        self._current = -1
        self._closable = False
        self._orientation = Qt.Horizontal
        self._hover_index = -1
        self._accepts_focus = True
        self._width, self._height = 320, _TAB_HEIGHT
        self._size_policy = QSizePolicy(
            QSizePolicy.Preferred, QSizePolicy.Fixed)

    def count(self):
        return len(self._tabs)

    def currentIndex(self):
        return self._current

    def setCurrentIndex(self, index):
        if 0 <= index < len(self._tabs) and index != self._current:
            self._current = int(index)
            self.currentChanged.emit(self._current)
            self._mark_dirty()

    def addTab(self, text):
        return self.insertTab(len(self._tabs), text)

    def insertTab(self, index, text):
        index = max(0, min(int(index), len(self._tabs)))
        self._tabs.insert(index, {"text": str(text), "enabled": True})
        if self._current < 0:
            self._current = index
            self.currentChanged.emit(self._current)
        elif index <= self._current:
            self._current += 1  # 同じページを指し続ける（通知なし）
        self._mark_dirty()
        return index

    def removeTab(self, index):
        if not 0 <= index < len(self._tabs):
            return
        del self._tabs[index]
        if not self._tabs:
            if self._current != -1:
                self._current = -1
                self.currentChanged.emit(-1)
        elif index < self._current:
            self._current -= 1  # 同じページ（通知なし）
        elif index == self._current:
            # 数値が同じでもページが変わるので通知する
            self._current = min(index, len(self._tabs) - 1)
            self.currentChanged.emit(self._current)
        self._mark_dirty()

    def tabText(self, index):
        if 0 <= index < len(self._tabs):
            return self._tabs[index]["text"]
        return ""

    def setTabText(self, index, text):
        if 0 <= index < len(self._tabs):
            self._tabs[index]["text"] = str(text)
            self._mark_dirty()

    def setTabEnabled(self, index, enabled):
        if 0 <= index < len(self._tabs):
            self._tabs[index]["enabled"] = bool(enabled)
            self._mark_dirty()

    def isTabEnabled(self, index):
        return 0 <= index < len(self._tabs) and \
            self._tabs[index]["enabled"]

    def setTabsClosable(self, closable):
        self._closable = bool(closable)
        self._mark_dirty()

    def tabsClosable(self):
        return self._closable

    def setShape(self, shape):
        # East/West 系だけ縦向きに反映する
        if int(shape) % 4 in (2, 3):
            self._set_orientation(Qt.Vertical)
        else:
            self._set_orientation(Qt.Horizontal)

    def _set_orientation(self, orientation):
        self._orientation = orientation
        if orientation == Qt.Vertical:
            self._size_policy = QSizePolicy(
                QSizePolicy.Fixed, QSizePolicy.Preferred)
        else:
            self._size_policy = QSizePolicy(
                QSizePolicy.Preferred, QSizePolicy.Fixed)
        self._mark_dirty()

    def _natural_tab_width(self, tab):
        width = _tk_shim._text_size(tab["text"] or " ")[0] + 28
        if self._closable:
            width += 18
        return width

    def sizeHint(self):
        if self._orientation == Qt.Vertical:
            width = max([self._natural_tab_width(tab)
                         for tab in self._tabs] + [80])
            return (min(width, 180),
                    max(len(self._tabs) * _TAB_HEIGHT, _TAB_HEIGHT))
        width = sum(self._natural_tab_width(tab)
                    for tab in self._tabs)
        return (max(width, 80), _TAB_HEIGHT)

    def _tab_rects(self):
        rects = []
        if self._orientation == Qt.Vertical:
            heights = [_TAB_HEIGHT] * len(self._tabs)
            total = sum(heights)
            if total > self._height and total > 0:
                scale = self._height / total
                heights = [max(20, int(h * scale)) for h in heights]
            y = 0
            for height in heights:
                rects.append((0, y, self._width, height))
                y += height
            return rects
        widths = [self._natural_tab_width(tab) for tab in self._tabs]
        total = sum(widths)
        if total > self._width and total > 0:
            scale = self._width / total
            widths = [max(36, int(w * scale)) for w in widths]
        x = 0
        for width in widths:
            rects.append((x, 0, width, self._height))
            x += width
        return rects

    def _close_rect(self, rect):
        x, y, width, height = rect
        if not self._closable or width <= 44:
            return None
        return (x + width - 20, y + (height - 14) // 2, 14, 14)

    def tabRect(self, index):
        rects = self._tab_rects()
        if 0 <= index < len(rects):
            return QRect(*rects[index])
        return QRect()

    def _tab_at(self, x, y):
        for i, (rx, ry, rw, rh) in enumerate(self._tab_rects()):
            if rx <= x < rx + rw and ry <= y < ry + rh:
                return i
        return -1

    def _draw_self(self, raster, ox, oy):
        old_clip = raster.set_clip(ox, oy, self._width, self._height)
        try:
            for i, (tab, rect) in enumerate(
                    zip(self._tabs, self._tab_rects())):
                rx, ry, rw, rh = rect
                selected = i == self._current
                face = _ENTRY_BG if selected else _BUTTON_FACE
                if not tab["enabled"]:
                    face = (225, 225, 225)
                elif i == self._hover_index and not selected:
                    face = (205, 225, 250)
                raster.fill_rect(ox + rx, oy + ry, rw, rh, face)
                raster.rect_outline(ox + rx, oy + ry, rw, rh,
                                    _BORDER)
                color = _FG if tab["enabled"] else (160, 160, 160)
                _tw, th = _tk_shim._text_size(tab["text"] or " ")
                tab_clip = raster.set_clip(
                    ox + rx + 2, oy + ry, max(rw - 4, 0), rh)
                try:
                    raster.text(
                        ox + rx + 10,
                        oy + ry + max(0, (rh - th) // 2),
                        tab["text"], color)
                finally:
                    raster.restore_clip(tab_clip)
                close = self._close_rect(rect)
                if close is not None:
                    cx, cy, cw, ch = close
                    raster.line(ox + cx + 3, oy + cy + 3,
                                ox + cx + cw - 4, oy + cy + ch - 4,
                                color, 2)
                    raster.line(ox + cx + cw - 4, oy + cy + 3,
                                ox + cx + 3, oy + cy + ch - 4,
                                color, 2)
        finally:
            raster.restore_clip(old_clip)

    def mousePressEvent(self, event):
        index = self._tab_at(event.x(), event.y())
        if index < 0:
            return
        close = self._close_rect(self._tab_rects()[index])
        if close is not None:
            cx, cy, cw, ch = close
            if cx <= event.x() < cx + cw and \
                    cy <= event.y() < cy + ch:
                self.tabCloseRequested.emit(index)
                return
        if not self._tabs[index]["enabled"]:
            return
        self.tabBarClicked.emit(index)
        self.setCurrentIndex(index)

    def mouseMoveEvent(self, event):
        index = self._tab_at(event.x(), event.y())
        if index != self._hover_index:
            self._hover_index = index
            self._mark_dirty()

    def _step_tab(self, delta):
        if not self._tabs:
            return False
        index = self._current
        for _ in range(len(self._tabs)):
            index = (index + delta) % len(self._tabs)
            if self._tabs[index]["enabled"]:
                if index == self._current:
                    return False
                self.setCurrentIndex(index)
                return True
        return False

    def wheelEvent(self, event):
        if event._steps == 0 or \
                not self._step_tab(1 if event._steps > 0 else -1):
            event.ignore()

    def _handle_key(self, keysym, char):
        if keysym in ("Right", "Down"):
            self._step_tab(1)
        elif keysym in ("Left", "Up"):
            self._step_tab(-1)


class QTabWidget(QWidget):
    """タブ付きページ切り替え。非表示ページは描画も入力もしない。

    sizeHint は最大ページ基準。setLayout してもページ配置が
    優先される（実 Qt と同じくタブ配置が内部管理）。
    """

    North = 0
    South = 1
    West = 2
    East = 3

    currentChanged = Signal(int)
    tabCloseRequested = Signal(int)
    tabBarClicked = Signal(int)
    tabBarDoubleClicked = Signal(int)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._pages = []
        self._tab_bar = QTabBar(self)
        self._position = QTabWidget.North
        self._document_mode = False
        self._movable = False
        self._accepts_focus = True
        self._size_policy = QSizePolicy(
            QSizePolicy.Expanding, QSizePolicy.Expanding)
        self._width, self._height = 320, 240
        self._tab_bar.currentChanged.connect(self._on_current_changed)
        self._tab_bar.tabCloseRequested.connect(
            lambda index: self.tabCloseRequested.emit(index))
        self._tab_bar.tabBarClicked.connect(
            lambda index: self.tabBarClicked.emit(index))
        self._tab_bar.tabBarDoubleClicked.connect(
            lambda index: self.tabBarDoubleClicked.emit(index))

    # --- ページ管理 ---

    def addTab(self, page, label):
        return self.insertTab(len(self._pages), page, label)

    def insertTab(self, index, page, label):
        index = max(0, min(int(index), len(self._pages)))
        page._detach_from_parent()
        page._set_parent_widget(self)
        page._visible = False
        self._pages.insert(index, page)
        # currentChanged が飛ぶ場合は _on_current_changed が
        # ページ可視性を揃える（pages は先に更新済み）
        self._tab_bar.insertTab(index, label)
        self._sync_pages()
        self._mark_dirty()
        return index

    def removeTab(self, index):
        if not 0 <= index < len(self._pages):
            return
        page = self._pages.pop(index)
        page._detach_from_parent()
        page._visible = False
        self._tab_bar.removeTab(index)
        self._sync_pages()
        self._mark_dirty()

    def count(self):
        return len(self._pages)

    def widget(self, index):
        if 0 <= index < len(self._pages):
            return self._pages[index]
        return None

    def indexOf(self, page):
        return self._pages.index(page) if page in self._pages else -1

    def currentIndex(self):
        return self._tab_bar.currentIndex()

    def setCurrentIndex(self, index):
        self._tab_bar.setCurrentIndex(index)

    def currentWidget(self):
        return self.widget(self.currentIndex())

    def setCurrentWidget(self, page):
        index = self.indexOf(page)
        if index >= 0:
            self.setCurrentIndex(index)

    def _on_current_changed(self, index):
        self._sync_pages()
        self.currentChanged.emit(index)

    def _sync_pages(self):
        current = self.currentIndex()
        for i, page in enumerate(self._pages):
            page._visible = i == current
        self._apply_layout()

    # --- タブ属性 ---

    def tabBar(self):
        return self._tab_bar

    def tabText(self, index):
        return self._tab_bar.tabText(index)

    def setTabText(self, index, text):
        self._tab_bar.setTabText(index, text)

    def setTabEnabled(self, index, enabled):
        self._tab_bar.setTabEnabled(index, enabled)

    def isTabEnabled(self, index):
        return self._tab_bar.isTabEnabled(index)

    def setTabsClosable(self, closable):
        self._tab_bar.setTabsClosable(closable)
        self._mark_dirty()

    def tabsClosable(self):
        return self._tab_bar.tabsClosable()

    def setTabPosition(self, position):
        self._position = int(position)
        self._tab_bar._set_orientation(
            Qt.Vertical if self._position in
            (QTabWidget.West, QTabWidget.East) else Qt.Horizontal)
        self._apply_layout()
        self._mark_dirty()

    def tabPosition(self):
        return self._position

    def setDocumentMode(self, mode):
        self._document_mode = bool(mode)

    def documentMode(self):
        return self._document_mode

    def setMovable(self, movable):
        self._movable = bool(movable)  # ドラッグ移動は未対応

    def isMovable(self):
        return self._movable

    def setElideMode(self, mode):
        pass

    def setIconSize(self, size):
        pass  # アイコンは未対応

    # --- 配置・寸法 ---

    def _tab_thickness(self):
        if self._position in (QTabWidget.West, QTabWidget.East):
            natural = self._tab_bar.sizeHint()[0]
            return max(40, min(natural, 180,
                               max(self._width - 40, 40)))
        return _TAB_HEIGHT

    def _page_rect(self):
        thickness = self._tab_thickness()
        if self._position == QTabWidget.North:
            return 0, thickness, self._width, \
                max(self._height - thickness, 0)
        if self._position == QTabWidget.South:
            return 0, 0, self._width, \
                max(self._height - thickness, 0)
        if self._position == QTabWidget.West:
            return thickness, 0, max(self._width - thickness, 0), \
                self._height
        return 0, 0, max(self._width - thickness, 0), self._height

    def _apply_layout(self):
        thickness = self._tab_thickness()
        if self._position == QTabWidget.North:
            bar_rect = (0, 0, self._width, thickness)
        elif self._position == QTabWidget.South:
            bar_rect = (0, self._height - thickness,
                        self._width, thickness)
        elif self._position == QTabWidget.West:
            bar_rect = (0, 0, thickness, self._height)
        else:
            bar_rect = (self._width - thickness, 0,
                        thickness, self._height)
        self._tab_bar._set_geometry_if_changed(*bar_rect)
        page_rect = self._page_rect()
        for page in self._pages:
            page._set_geometry_if_changed(*page_rect)

    def sizeHint(self):
        if not self._pages:
            return (320, 240)
        width = max(page.sizeHint()[0] for page in self._pages)
        height = max(page.sizeHint()[1] for page in self._pages)
        if self._position in (QTabWidget.West, QTabWidget.East):
            width += self._tab_bar.sizeHint()[0]
        else:
            height += _TAB_HEIGHT
        return (max(self._min_size[0], min(width, self._max_size[0])),
                max(self._min_size[1],
                    min(height, self._max_size[1])))

    def minimumSizeHint(self):
        if not self._pages:
            return QSize(160, 120)
        width = max(page.minimumSizeHint().width()
                    for page in self._pages)
        height = max(page.minimumSizeHint().height()
                     for page in self._pages)
        if self._position in (QTabWidget.West, QTabWidget.East):
            width += 60
        else:
            height += _TAB_HEIGHT
        return QSize(max(width, 120), max(height, 80))

    # --- 描画・入力 ---

    def _paint(self, raster, ox, oy):
        if not self._visible:
            return
        self._apply_layout()
        bg = self._style_color("background-color", "background",
                               default=_BG)
        if bg is not None:
            raster.fill_rect(ox, oy, self._width, self._height, bg)
        page = self.currentWidget()
        if page is not None and page._visible:
            page._paint(raster, ox + page._x, oy + page._y)
        px, py, pw, ph = self._page_rect()
        raster.rect_outline(ox + px, oy + py, pw, ph, _BORDER)
        self._tab_bar._paint(
            raster, ox + self._tab_bar._x, oy + self._tab_bar._y)
        self._paint_raster = raster
        self._paint_ox, self._paint_oy = ox, oy
        try:
            self.paintEvent(QPaintEvent(self.rect()))
        finally:
            self._paint_raster = None

    def _widget_at(self, x, y):
        self._apply_layout()
        bar = self._tab_bar
        if bar._x <= x < bar._x + bar._width and \
                bar._y <= y < bar._y + bar._height:
            return bar
        page = self.currentWidget()
        if page is not None and page._visible and \
                page._x <= x < page._x + page._width and \
                page._y <= y < page._y + page._height:
            return page._widget_at(x - page._x, y - page._y)
        return self

    def wheelEvent(self, event):
        # タブ列上は QTabBar が受ける。ページ上では親へ譲る
        event.ignore()

    def _handle_key(self, keysym, char):
        self._tab_bar._handle_key(keysym, char)

_UNIMPLEMENTED_CLASSES = frozenset({
    'QAbstractButton', 'QAbstractSpinBox', 'QCalendarWidget',
    'QColorDialog', 'QColumnView', 'QCommandLinkButton', 'QDateEdit',
    'QDateTimeEdit', 'QDial', 'QDockWidget', 'QDoubleSpinBox',
    'QErrorMessage', 'QFileDialog', 'QFileSystemModel', 'QFontComboBox',
    'QFontDialog', 'QFormLayout', 'QGraphicsItem', 'QGraphicsScene',
    'QGraphicsView', 'QInputDialog', 'QItemDelegate', 'QKeySequenceEdit',
    'QListWidget', 'QListWidgetItem', 'QMdiArea', 'QMdiSubWindow',
    'QPlainTextEdit', 'QProgressDialog',
    'QSplashScreen', 'QSplitter', 'QStackedLayout',
    'QStackedWidget', 'QStyledItemDelegate', 'QSystemTrayIcon',
    'QTextBrowser', 'QTimeEdit',
    'QToolBar', 'QToolBox', 'QToolButton', 'QToolTip', 'QTreeView',
    'QTreeWidget', 'QTreeWidgetItem', 'QUndoStack', 'QWizard',
    'QWizardPage',
})


def __getattr__(name):
    return _module_unimplemented(__name__, (), name,
                                 classes=_UNIMPLEMENTED_CLASSES)
