"""PySide6.QtQuick 互換シムの最小サブセット。

QQuickView（QML ファイル/文字列を読み込んで表示）、QQuickItem /
QQuickWindow の別名。QML 自体の対応範囲は QtQml.py を参照。
シーングラフ、シェーダ、Canvas 等は無い。
"""

from _avfs_unimplemented import module_unimplemented as _module_unimplemented
from .QtCore import QUrl
from .QtQml import QQmlApplicationEngine
from .QtWidgets import QMainWindow, QWidget


class QQuickItem(QWidget):
    pass


class QQuickWindow(QMainWindow):
    pass


class QQuickView(QWidget):
    SizeViewToRootObject = 0
    SizeRootObjectToView = 1

    def __init__(self, parent=None):
        super().__init__(parent)
        self._engine = QQmlApplicationEngine()
        self._root = None
        self._resize_mode = QQuickView.SizeViewToRootObject
        self._source = None

    def engine(self):
        return self._engine

    def rootContext(self):
        return self._engine.rootContext()

    def setResizeMode(self, mode):
        self._resize_mode = mode

    def resizeMode(self):
        return self._resize_mode

    def setSource(self, url):
        self._source = url
        if self._engine.load(url):
            self._root = self._engine.rootObjects()[-1]
            self._adopt_root()

    def setData(self, data, url=None):
        """実 QtQuick には無い便宜メソッド（loadData 相当）。"""
        if self._engine.loadData(data, url):
            self._root = self._engine.rootObjects()[-1]
            self._adopt_root()

    def source(self):
        return self._source

    def rootObject(self):
        return self._root

    def _adopt_root(self):
        if self._root is None:
            return
        if self._resize_mode == QQuickView.SizeViewToRootObject:
            self.resize(self._root.width(), self._root.height())

    def show(self):
        if self._root is not None:
            if self._resize_mode == \
                    QQuickView.SizeRootObjectToView and \
                    not self._root.isWindow():
                self._root.resize(self.width(), self.height())
            self._root.show()
            return
        super().show()

_UNIMPLEMENTED_CLASSES = frozenset({
    'QQuickFramebufferObject', 'QQuickImageProvider', 'QQuickPaintedItem',
    'QQuickRenderControl', 'QQuickTextureFactory',
    'QSGGeometry', 'QSGNode', 'QSGTexture',
})


def __getattr__(name):
    return _module_unimplemented(__name__, (), name,
                                 classes=_UNIMPLEMENTED_CLASSES)
