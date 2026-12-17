"""PySide6.QtQml 互換シムの最小サブセット（本物の QML エンジンではない）。

QML 文字列の宣言的サブセットをパースして QWidget ツリーへ変換する。
対応範囲:
- import / pragma（受理のみ）、Window / ApplicationWindow /
  Rectangle / Item / Text / Label / Button / TextField / CheckBox /
  RadioButton / ComboBox / Slider / ProgressBar / SpinBox /
  Column / Row / ColumnLayout / RowLayout / MouseArea / Image
  （プレースホルダ）/ ListView / TableView（モデル配列のみ）
- id、property 宣言（int/string/bool/real/var）、プロパティ
  バインディング（式の再評価）、anchors（fill/centerIn/辺＋margin）
- シグナルハンドラ（onClicked 等）と JavaScript 式/文の最小
  サブセット（代入、++/--、if/else、while、for、関数宣言、
  console.log、qsTr、Qt.quit、Math、テンプレート文字列）
- QQmlApplicationEngine.loadData / load、rootObjects、
  rootContext().setContextProperty

非対応（警告を engine.warnings() に積み、可能な限り無視する）:
states / transitions / アニメーション、Loader / Repeater /
delegate の実体化、Keys、Canvas、シェーダ、JS クラス/非同期、
qrc: リソース、コンポーネントの import 解決（別ファイル .qml）。
描画は QtWidgets シム（tkinter シムの _Raster）経由。
"""

import json
import math
import os

from _avfs_unimplemented import module_unimplemented as _module_unimplemented
from .QtCore import QObject, Qt, QUrl, Signal
from .QtGui import QStandardItem, QStandardItemModel
from .QtWidgets import (
    QCheckBox, QComboBox, QGroupBox, QHBoxLayout, QLabel, QLineEdit,
    QListView, QMainWindow, QMenu, QMenuBar, QProgressBar,
    QPushButton, QRadioButton, QSizePolicy, QSlider, QSpinBox,
    QTableView, QTextEdit, QVBoxLayout, QWidget, QApplication,
)


class QQmlError(Exception):
    pass


# ------------------------------------------------------------------
# トークナイザ
# ------------------------------------------------------------------

_MULTI_OPS = ("===", "!==", "==", "!=", "<=", ">=", "&&", "||",
              "++", "--", "+=", "-=", "*=", "/=", "%=", "=>", "...")
_SINGLE_OPS = set("{}()[]:;,.?+-*/%!<>=&|")


class _Token:
    __slots__ = ("kind", "value", "line")

    def __init__(self, kind, value, line):
        self.kind, self.value, self.line = kind, value, line

    def __repr__(self):
        return f"<{self.kind} {self.value!r} @{self.line}>"


def _tokenize(source):
    tokens = []
    i, line, n = 0, 1, len(source)
    while i < n:
        ch = source[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        if ch in " \t\r":
            i += 1
            continue
        if source.startswith("//", i):
            while i < n and source[i] != "\n":
                i += 1
            continue
        if source.startswith("/*", i):
            end = source.find("*/", i + 2)
            if end < 0:
                raise QQmlError(f"line {line}: unterminated comment")
            line += source[i:end].count("\n")
            i = end + 2
            continue
        if ch in "\"'":
            quote, i, buf = ch, i + 1, []
            while i < n and source[i] != quote:
                if source[i] == "\\" and i + 1 < n:
                    esc = source[i + 1]
                    buf.append({"n": "\n", "t": "\t", "r": "\r",
                                "\\": "\\", "\"": "\"", "'": "'",
                                "0": "\0"}.get(esc, esc))
                    i += 2
                else:
                    if source[i] == "\n":
                        line += 1
                    buf.append(source[i])
                    i += 1
            if i >= n:
                raise QQmlError(f"line {line}: unterminated string")
            i += 1
            tokens.append(_Token("STRING", "".join(buf), line))
            continue
        if ch == "`":
            # テンプレート文字列: parts は str か式ソース
            i += 1
            parts, buf = [], []
            while i < n and source[i] != "`":
                if source.startswith("${", i):
                    if buf:
                        parts.append("".join(buf))
                        buf = []
                    depth, j = 1, i + 2
                    while j < n and depth:
                        if source[j] == "{":
                            depth += 1
                        elif source[j] == "}":
                            depth -= 1
                        j += 1
                    parts.append(("expr", source[i + 2:j - 1]))
                    i = j
                elif source[i] == "\\" and i + 1 < n:
                    buf.append(source[i + 1])
                    i += 2
                else:
                    if source[i] == "\n":
                        line += 1
                    buf.append(source[i])
                    i += 1
            if i >= n:
                raise QQmlError(f"line {line}: unterminated template")
            i += 1
            if buf:
                parts.append("".join(buf))
            tokens.append(_Token("TEMPLATE", parts, line))
            continue
        if ch.isdigit() or (ch == "." and i + 1 < n
                            and source[i + 1].isdigit()):
            j = i
            while j < n and (source[j].isdigit() or source[j] in ".eExXa-fA-F"):
                # 16進・指数をざっくり取り込む
                if source[j] in "eE" and j + 1 < n and \
                        source[j + 1] in "+-":
                    j += 1
                j += 1
            text = source[i:j]
            try:
                value = int(text, 16) if text.lower().startswith("0x") \
                    else float(text) if any(c in text for c in ".eE") \
                    else int(text)
            except ValueError:
                raise QQmlError(f"line {line}: bad number {text!r}")
            tokens.append(_Token("NUMBER", value, line))
            i = j
            continue
        if ch.isalpha() or ch in "_$":
            j = i
            while j < n and (source[j].isalnum() or source[j] in "_$"):
                j += 1
            tokens.append(_Token("IDENT", source[i:j], line))
            i = j
            continue
        matched = False
        for op in _MULTI_OPS:
            if source.startswith(op, i):
                tokens.append(_Token("SYMBOL", op, line))
                i += len(op)
                matched = True
                break
        if matched:
            continue
        if ch in _SINGLE_OPS:
            tokens.append(_Token("SYMBOL", ch, line))
            i += 1
            continue
        raise QQmlError(f"line {line}: unexpected character {ch!r}")
    tokens.append(_Token("EOF", None, line))
    return tokens


# ------------------------------------------------------------------
# パーサ（QML オブジェクト + JS 式/文）
# ------------------------------------------------------------------

class _QmlNode:
    def __init__(self, type_name):
        self.type = type_name
        self.id = None
        self.props = {}        # name -> 式 AST（anchors.* 含む）
        self.handlers = {}     # onClicked 等 -> 文リスト
        self.children = []
        self.custom_props = {}  # name -> (型名, 式 AST or None)
        self.functions = {}    # name -> (params, 文リスト)
        self.signals = []
        self.signal_params = {}
        self.parent = None
        self.widget = None
        self.values = {}       # カスタムプロパティ現在値
        self.anchors = {}      # 評価済みアンカー
        self.is_window = False


class _Parser:
    def __init__(self, source):
        self.tokens = _tokenize(source)
        self.pos = 0
        self.imports = []

    def peek(self, offset=0):
        index = min(self.pos + offset, len(self.tokens) - 1)
        return self.tokens[index]

    def next(self):
        token = self.tokens[self.pos]
        if self.pos < len(self.tokens) - 1:
            self.pos += 1
        return token

    def at_symbol(self, symbol):
        token = self.peek()
        return token.kind == "SYMBOL" and token.value == symbol

    def accept_symbol(self, symbol):
        if self.at_symbol(symbol):
            self.next()
            return True
        return False

    def expect_symbol(self, symbol):
        if not self.accept_symbol(symbol):
            token = self.peek()
            raise QQmlError(
                f"line {token.line}: expected {symbol!r}, "
                f"got {token.value!r}")

    def at_ident(self, name=None):
        token = self.peek()
        return token.kind == "IDENT" and \
            (name is None or token.value == name)

    def expect_ident(self):
        token = self.next()
        if token.kind != "IDENT":
            raise QQmlError(
                f"line {token.line}: expected identifier, "
                f"got {token.value!r}")
        return token.value

    # --- ドキュメント ---

    def parse_document(self):
        while self.at_ident("import") or self.at_ident("pragma"):
            start_line = self.next().line
            parts = []
            while self.peek().kind != "EOF" and \
                    self.peek().line == start_line and \
                    not self.at_symbol(";"):
                parts.append(str(self.next().value))
            self.accept_symbol(";")
            self.imports.append(" ".join(parts))
        node = self.parse_object()
        if self.peek().kind != "EOF":
            token = self.peek()
            raise QQmlError(
                f"line {token.line}: trailing content {token.value!r}")
        return node

    def _dotted_name(self):
        parts = [self.expect_ident()]
        while self.at_symbol(".") and self.peek(1).kind == "IDENT":
            self.next()
            parts.append(self.expect_ident())
        return parts

    def parse_object(self):
        parts = self._dotted_name()
        node = _QmlNode(parts[-1])
        self.expect_symbol("{")
        self._parse_members(node)
        self.expect_symbol("}")
        return node

    def _parse_members(self, node):
        while not self.at_symbol("}") and self.peek().kind != "EOF":
            if self.accept_symbol(";"):
                continue
            if self.at_ident("id") and self.peek(1).value == ":":
                self.next()
                self.next()
                node.id = self.expect_ident()
                continue
            if self.at_ident("property"):
                self._parse_property_decl(node)
                continue
            if self.at_ident("signal"):
                self.next()
                name = self.expect_ident()
                params = []
                if self.accept_symbol("("):
                    while not self.at_symbol(")"):
                        # 型名 変数名 形式も受理する
                        first = self.expect_ident()
                        if self.peek().kind == "IDENT":
                            params.append(self.expect_ident())
                        else:
                            params.append(first)
                        if not self.accept_symbol(","):
                            break
                    self.expect_symbol(")")
                node.signals.append(name)
                node.signal_params[name] = params
                continue
            if self.at_ident("function"):
                self.next()
                name = self.expect_ident()
                params = self._parse_params()
                body = self._parse_block()
                node.functions[name] = (params, body)
                continue
            if self.at_ident("readonly"):
                self.next()
                continue
            # 名前チェーンの先読みで振り分ける
            save = self.pos
            parts = self._dotted_name()
            if self.at_symbol(":"):
                self.next()
                name = ".".join(parts)
                self._parse_member_value(node, name)
            elif self.at_symbol("{"):
                if len(parts) == 1 and parts[0] in (
                        "anchors", "font", "border"):
                    # グループプロパティ: anchors { centerIn: parent }
                    self.next()
                    group = _QmlNode(parts[0])
                    self._parse_members(group)
                    self.expect_symbol("}")
                    for key, expr in group.props.items():
                        node.props[f"{parts[0]}.{key}"] = expr
                    for key, handler in group.handlers.items():
                        node.handlers[key] = handler
                else:
                    self.pos = save
                    child = self.parse_object()
                    child.parent = node
                    node.children.append(child)
            else:
                token = self.peek()
                raise QQmlError(
                    f"line {token.line}: expected ':' or '{{' after "
                    f"{'.'.join(parts)!r}, got {token.value!r}")

    def _parse_member_value(self, node, name):
        last = name.split(".")[-1]
        if self.at_symbol("{") and (
                last.startswith("on") and len(last) > 2
                or name == "Component.onCompleted"):
            node.handlers[name] = self._parse_block()
            return
        # オブジェクト値: background: Rectangle { ... }
        if self.peek().kind == "IDENT":
            save = self.pos
            parts = self._dotted_name()
            if self.at_symbol("{"):
                self.pos = save
                child = self.parse_object()
                child.parent = node
                node.props[name] = ("object", child)
                return
            self.pos = save
        if self.at_symbol("["):
            node.props[name] = self._parse_array_value()
            return
        expr = self.parse_expression()
        if last.startswith("on") and len(last) > 2:
            node.handlers[name] = [("expr", expr)]
        else:
            node.props[name] = expr
        self.accept_symbol(";")

    def _parse_array_value(self):
        self.expect_symbol("[")
        items = []
        while not self.at_symbol("]"):
            if self.peek().kind == "IDENT":
                save = self.pos
                self._dotted_name()
                if self.at_symbol("{"):
                    self.pos = save
                    items.append(("object", self.parse_object()))
                else:
                    self.pos = save
                    items.append(self.parse_expression())
            else:
                items.append(self.parse_expression())
            if not self.accept_symbol(","):
                break
        self.expect_symbol("]")
        return ("array", items)

    def _parse_property_decl(self, node):
        self.next()  # property
        if self.at_ident("readonly"):
            self.next()
        if self.at_ident("alias"):
            self.next()
            name = self.expect_ident()
            self.expect_symbol(":")
            node.custom_props[name] = ("alias", self.parse_expression())
            return
        type_parts = self._dotted_name()
        if self.at_symbol("<"):
            depth = 0
            while self.peek().kind != "EOF":
                token = self.next()
                if token.value == "<":
                    depth += 1
                elif token.value == ">":
                    depth -= 1
                    if depth == 0:
                        break
        name = self.expect_ident()
        expr = None
        if self.accept_symbol(":"):
            if self.peek().kind == "IDENT":
                save = self.pos
                self._dotted_name()
                if self.at_symbol("{"):
                    self.pos = save
                    expr = ("object", self.parse_object())
                else:
                    self.pos = save
                    expr = self.parse_expression()
            elif self.at_symbol("["):
                expr = self._parse_array_value()
            else:
                expr = self.parse_expression()
        node.custom_props[name] = (type_parts[-1], expr)
        self.accept_symbol(";")

    def _parse_params(self):
        self.expect_symbol("(")
        params = []
        while not self.at_symbol(")"):
            params.append(self.expect_ident())
            if self.accept_symbol("="):
                self.parse_expression()  # 既定値は無視
            if not self.accept_symbol(","):
                break
        self.expect_symbol(")")
        return params

    def _parse_block(self):
        self.expect_symbol("{")
        statements = []
        while not self.at_symbol("}") and self.peek().kind != "EOF":
            statements.append(self._parse_statement())
        self.expect_symbol("}")
        return statements

    def _parse_statement(self):
        if self.accept_symbol(";"):
            return ("block", [])
        if self.at_symbol("{"):
            return ("block", self._parse_block())
        if self.at_ident("var") or self.at_ident("let") or \
                self.at_ident("const"):
            self.next()
            name = self.expect_ident()
            init = None
            if self.accept_symbol("="):
                init = self.parse_expression()
            self.accept_symbol(";")
            return ("var", name, init)
        if self.at_ident("if"):
            self.next()
            self.expect_symbol("(")
            cond = self.parse_expression()
            self.expect_symbol(")")
            then = self._parse_statement()
            otherwise = None
            if self.at_ident("else"):
                self.next()
                otherwise = self._parse_statement()
            return ("if", cond, then, otherwise)
        if self.at_ident("while"):
            self.next()
            self.expect_symbol("(")
            cond = self.parse_expression()
            self.expect_symbol(")")
            return ("while", cond, self._parse_statement())
        if self.at_ident("for"):
            self.next()
            self.expect_symbol("(")
            init = None
            if self.at_ident("var") or self.at_ident("let"):
                self.next()
                name = self.expect_ident()
                init_expr = None
                if self.accept_symbol("="):
                    init_expr = self.parse_expression()
                init = ("var", name, init_expr)
            elif not self.at_symbol(";"):
                init = ("expr", self.parse_expression())
            self.expect_symbol(";")
            cond = None
            if not self.at_symbol(";"):
                cond = self.parse_expression()
            self.expect_symbol(";")
            step = None
            if not self.at_symbol(")"):
                step = self.parse_expression()
            self.expect_symbol(")")
            return ("for", init, cond, step, self._parse_statement())
        if self.at_ident("return"):
            self.next()
            expr = None
            if not self.at_symbol(";") and not self.at_symbol("}"):
                expr = self.parse_expression()
            self.accept_symbol(";")
            return ("return", expr)
        if self.at_ident("break"):
            self.next()
            self.accept_symbol(";")
            return ("break",)
        if self.at_ident("continue"):
            self.next()
            self.accept_symbol(";")
            return ("continue",)
        if self.at_ident("function"):
            self.next()
            name = self.expect_ident()
            params = self._parse_params()
            body = self._parse_block()
            return ("funcdecl", name, params, body)
        expr = self.parse_expression()
        self.accept_symbol(";")
        return ("expr", expr)

    # --- 式（優先順位つき） ---

    def parse_expression(self):
        return self._parse_assignment()

    def _parse_assignment(self):
        left = self._parse_ternary()
        token = self.peek()
        if token.kind == "SYMBOL" and token.value in (
                "=", "+=", "-=", "*=", "/=", "%="):
            self.next()
            right = self._parse_assignment()
            return ("assign", token.value, left, right)
        return left

    def _parse_ternary(self):
        cond = self._parse_binary(0)
        if self.accept_symbol("?"):
            then = self._parse_assignment()
            self.expect_symbol(":")
            otherwise = self._parse_assignment()
            return ("cond", cond, then, otherwise)
        return cond

    _BIN_LEVELS = (
        ("||",),
        ("&&",),
        ("==", "!=", "===", "!=="),
        ("<", ">", "<=", ">="),
        ("+", "-"),
        ("*", "/", "%"),
    )

    def _parse_binary(self, level):
        if level >= len(self._BIN_LEVELS):
            return self._parse_unary()
        left = self._parse_binary(level + 1)
        while self.peek().kind == "SYMBOL" and \
                self.peek().value in self._BIN_LEVELS[level]:
            op = self.next().value
            right = self._parse_binary(level + 1)
            left = ("bin", op, left, right)
        return left

    def _parse_unary(self):
        token = self.peek()
        if token.kind == "SYMBOL" and token.value in (
                "!", "-", "+", "++", "--"):
            self.next()
            return ("unary", token.value, self._parse_unary())
        if self.at_ident("typeof"):
            self.next()
            return ("unary", "typeof", self._parse_unary())
        return self._parse_postfix()

    def _parse_postfix(self):
        expr = self._parse_primary()
        while True:
            if self.at_symbol(".") and self.peek(1).kind == "IDENT":
                self.next()
                expr = ("member", expr, self.expect_ident())
            elif self.at_symbol("["):
                self.next()
                index = self.parse_expression()
                self.expect_symbol("]")
                expr = ("index", expr, index)
            elif self.at_symbol("("):
                self.next()
                args = []
                while not self.at_symbol(")"):
                    args.append(self.parse_expression())
                    if not self.accept_symbol(","):
                        break
                self.expect_symbol(")")
                expr = ("call", expr, args)
            elif self.at_symbol("++") or self.at_symbol("--"):
                expr = ("postfix", self.next().value, expr)
            else:
                return expr

    def _parse_primary(self):
        token = self.next()
        if token.kind == "NUMBER":
            return ("num", token.value)
        if token.kind == "STRING":
            return ("str", token.value)
        if token.kind == "TEMPLATE":
            expr = ("str", "")
            for part in token.value:
                if isinstance(part, tuple):
                    sub = _Parser(part[1])
                    piece = ("call", ("ident", "__js_str"),
                             [sub.parse_expression()])
                else:
                    piece = ("str", part)
                expr = ("bin", "+", expr, piece)
            return expr
        if token.kind == "IDENT":
            if token.value == "true":
                return ("bool", True)
            if token.value == "false":
                return ("bool", False)
            if token.value in ("null", "undefined"):
                return ("null",)
            if token.value == "function":
                params = self._parse_params()
                body = self._parse_block()
                return ("func", params, body)
            return ("ident", token.value)
        if token.kind == "SYMBOL" and token.value == "(":
            # アロー関数 (a) => expr / () => { ... }
            save = self.pos
            params = []
            ok = True
            while not self.at_symbol(")"):
                if self.peek().kind == "IDENT":
                    params.append(self.next().value)
                    if not self.accept_symbol(","):
                        break
                else:
                    ok = False
                    break
            if ok and self.accept_symbol(")") and self.at_symbol("=>"):
                self.next()
                if self.at_symbol("{"):
                    return ("func", params, self._parse_block())
                return ("func", params,
                        [("return", self.parse_expression())])
            self.pos = save
            expr = self.parse_expression()
            self.expect_symbol(")")
            return expr
        if token.kind == "SYMBOL" and token.value == "[":
            self.pos -= 1
            return self._parse_array_value()
        if token.kind == "SYMBOL" and token.value == "{":
            items = []
            while not self.at_symbol("}"):
                key_token = self.next()
                if key_token.kind not in ("IDENT", "STRING"):
                    raise QQmlError(
                        f"line {key_token.line}: bad object key")
                self.expect_symbol(":")
                items.append((key_token.value,
                              self.parse_expression()))
                if not self.accept_symbol(","):
                    break
            self.expect_symbol("}")
            return ("objectlit", items)
        raise QQmlError(
            f"line {token.line}: unexpected token {token.value!r}")


# ------------------------------------------------------------------
# 評価
# ------------------------------------------------------------------

def _js_str(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, float) and value == int(value):
        return str(int(value))
    return str(value)


class _AnchorRef:
    def __init__(self, node, edge):
        self.node, self.edge = node, edge


class _Return(Exception):
    def __init__(self, value):
        self.value = value


class _Break(Exception):
    pass


class _Continue(Exception):
    pass


_ENUMS = {
    "AlignLeft": Qt.AlignLeft, "AlignRight": Qt.AlignRight,
    "AlignHCenter": Qt.AlignHCenter, "AlignVCenter": Qt.AlignVCenter,
    "AlignCenter": Qt.AlignCenter, "AlignTop": Qt.AlignTop,
    "AlignBottom": Qt.AlignBottom,
}


class _EnumProxy:
    def __getattr__(self, name):
        if name in _ENUMS:
            return _ENUMS[name]
        return 0


class _QmlProxy:
    """QML オブジェクトへの属性アクセス（id 参照・parent 等）。"""

    def __init__(self, engine, node):
        object.__setattr__(self, "_engine", engine)
        object.__setattr__(self, "_node", node)

    def __getattr__(self, name):
        node = self._node
        widget = node.widget
        if name in ("left", "right", "top", "bottom",
                    "horizontalCenter", "verticalCenter"):
            return _AnchorRef(node, name)
        if name in node.values:
            return node.values[name]
        if name == "parent":
            return _QmlProxy(self._engine, node.parent) \
                if node.parent is not None else None
        if name == "children":
            return [_QmlProxy(self._engine, child)
                    for child in node.children]
        if name == "width":
            return widget.width()
        if name == "height":
            return widget.height()
        if name == "x":
            return widget.x()
        if name == "y":
            return widget.y()
        if name == "visible":
            return widget.isVisible()
        if name == "enabled":
            return widget.isEnabled()
        if name == "objectName":
            return widget.objectName()
        if name == "text" and hasattr(widget, "text"):
            return widget.text()
        if name == "title":
            if isinstance(widget, QGroupBox):
                return widget.title()
            return widget.windowTitle()
        if name == "checked" and hasattr(widget, "isChecked"):
            return widget.isChecked()
        if name == "value" and hasattr(widget, "value"):
            return widget.value()
        if name == "currentIndex" and hasattr(widget, "currentIndex"):
            index = widget.currentIndex()
            return index.row() if hasattr(index, "row") else index
        if name == "currentText" and hasattr(widget, "currentText"):
            return widget.currentText()
        if name == "placeholderText" and \
                hasattr(widget, "placeholderText"):
            return widget.placeholderText()
        if name == "color":
            return node.values.get("color", "")
        if name in node.functions:
            params, body = node.functions[name]
            return lambda *args: self._engine._call_function(
                node, params, body, list(args))
        if name in node.signals:
            return lambda *args: self._engine._emit_signal(
                node, name, list(args))
        if name == "forceActiveFocus":
            return lambda *args: widget.setFocus()
        if name == "destroy":
            return lambda *args: widget.hide()
        attr = getattr(widget, name, None)
        if attr is not None:
            return attr
        return None

    def __setattr__(self, name, value):
        node = self._node
        if name in node.custom_props:
            self._engine._set_custom_prop(node, name, value)
            return
        self._engine._set_node_prop(node, name, value)
        self._engine._refresh()

    def __repr__(self):
        return f"<QML {self._node.type} id={self._node.id}>"


# ------------------------------------------------------------------
# エンジン
# ------------------------------------------------------------------

_KNOWN_PROPS = {
    "x", "y", "width", "height", "visible", "enabled", "opacity", "z",
    "text", "title", "color", "objectName", "checked", "value",
    "from", "to", "minimumValue", "maximumValue", "stepSize",
    "placeholderText", "echoMode", "readOnly", "spacing", "padding",
    "model", "currentIndex", "currentText", "horizontalAlignment",
    "verticalAlignment", "wrapMode", "elide", "radius", "source",
    "fillMode", "implicitWidth", "implicitHeight", "focus",
    "activeFocusOnTab", "clip", "smooth", "antialiasing",
    "menuBar", "header", "footer", "contentItem", "background",
    "delegate", "count", "orientation", "editable", "flat",
    "highlighted", "checkable", "autoExclusive", "displayText",
    "inputMethodHints", "validator", "maximumLength", "cursorPosition",
    "selectedText", "length", "lineCount", "font.pixelSize",
    "font.bold", "font.family", "font.pointSize", "border.color",
    "border.width", "Layout.fillWidth", "Layout.fillHeight",
    "Layout.preferredWidth", "Layout.preferredHeight",
    "Layout.minimumWidth", "Layout.minimumHeight",
    "Layout.maximumWidth", "Layout.maximumHeight",
    "Layout.alignment", "Layout.row", "Layout.column",
    "Layout.rowSpan", "Layout.columnSpan",
}
_UNSUPPORTED_TYPES = {
    "State", "Transition", "NumberAnimation", "ColorAnimation",
    "PropertyAnimation", "SequentialAnimation", "ParallelAnimation",
    "Behavior", "Loader", "Repeater", "Canvas", "ShaderEffect",
    "Keys", "Drag", "PinchArea", "MultiPointTouchArea",
    "PropertyChanges", "AnchorChanges", "ParentChange",
}


class QQmlContext:
    def __init__(self, engine):
        self._engine = engine

    def setContextProperty(self, name, value):
        self._engine._context[str(name)] = value

    def contextProperty(self, name):
        return self._engine._context.get(str(name))


class QQmlEngine(QObject):
    warnings_ = Signal(list)

    def __init__(self, parent=None):
        super().__init__(parent)
        self._context = {}
        self._ids = {}
        self._bindings = []  # (node, prop, expr)
        self._warnings = []
        self._roots = []
        self._root_context = QQmlContext(self)
        self._refreshing = False
        self._refresh_pending = False
        self._globals = {}
        self._completed = []

    def rootContext(self):
        return self._root_context

    def warnings(self):
        return list(self._warnings)

    def errors(self):
        return list(self._warnings)

    def _warn(self, message):
        if message not in self._warnings:
            self._warnings.append(message)

    # --- 読み込み ---

    def _load_source(self, source, url=""):
        try:
            parser = _Parser(source)
            root = parser.parse_document()
        except QQmlError as error:
            self._warn(f"QML parse error: {error}")
            return None
        self._ids = {}
        self._bindings = []
        self._completed = []
        widget = self._build(root, None, is_root=True)
        self._roots.append(widget)
        self._refresh()
        self._layout_tree(root)
        for node in self._completed:
            handler = node.handlers.get("Component.onCompleted")
            if handler is not None:
                self._exec_block(handler, node, {})
        self._refresh()
        if root.is_window or root.props.get("visible") is not None:
            visible = self._eval_prop_value(root, "visible", False)
            if visible:
                widget.show()
        return widget

    def _eval_prop_value(self, node, name, default):
        expr = node.props.get(name)
        if expr is None:
            return default
        try:
            return self._eval(expr, node, {})
        except Exception:
            return default

    # --- ウィジェット構築 ---

    def _create_widget(self, node, parent_widget):
        type_name = node.type
        if type_name in ("Window", "ApplicationWindow"):
            widget = QMainWindow()
            node.is_window = True
            return widget
        if type_name in _UNSUPPORTED_TYPES:
            self._warn(
                f"QML type {type_name} is not supported by the shim; "
                "replaced with an empty hidden item")
            widget = QWidget(parent_widget)
            widget.hide()
            return widget
        mapping = {
            "Rectangle": QWidget, "Item": QWidget, "Column": QWidget,
            "Row": QWidget, "ColumnLayout": QWidget,
            "RowLayout": QWidget, "GridLayout": QWidget,
            "Grid": QWidget, "Flow": QWidget, "Pane": QWidget,
            "Frame": QWidget, "ScrollView": QWidget,
            "Flickable": QWidget, "MouseArea": QWidget,
            "Text": QLabel, "Label": QLabel, "Image": QLabel,
            "Button": QPushButton, "ToolButton": QPushButton,
            "TextField": QLineEdit, "TextInput": QLineEdit,
            "TextArea": QTextEdit, "TextEdit": QTextEdit,
            "CheckBox": QCheckBox, "Switch": QCheckBox,
            "RadioButton": QRadioButton, "ComboBox": QComboBox,
            "Slider": QSlider, "ProgressBar": QProgressBar,
            "SpinBox": QSpinBox, "GroupBox": QGroupBox,
            "ListView": QListView, "TableView": QTableView,
            "MenuBar": QMenuBar, "Menu": QMenu,
            "StatusBar": QWidget,
        }
        cls = mapping.get(type_name)
        if cls is None:
            self._warn(
                f"unknown QML type {type_name}; "
                "replaced with an empty item")
            cls = QWidget
        if cls in (QMenu, QMenuBar):
            widget = cls(parent_widget)
            if type_name == "Menu":
                widget.hide()
            return widget
        widget = cls(parent_widget)
        if type_name in ("Item", "Column", "Row", "ColumnLayout",
                         "RowLayout", "GridLayout", "Grid", "Flow",
                         "Pane", "Frame", "ScrollView", "Flickable",
                         "MouseArea"):
            widget.setStyleSheet("background-color: transparent;")
        if type_name == "Rectangle":
            widget.setStyleSheet("background-color: white;")
        if type_name == "Text" or type_name == "Label":
            widget.setStyleSheet("background-color: transparent;")
        return widget

    def _build(self, node, parent_widget, is_root=False):
        widget = self._create_widget(node, parent_widget)
        node.widget = widget
        widget._qml_node = node
        widget._qml_engine = self
        if node.id:
            self._ids[node.id] = node
            widget.setObjectName(node.id)
        # カスタムプロパティ初期値
        for name, (_type, expr) in node.custom_props.items():
            if expr is not None and expr[0] != "object":
                self._bindings.append((node, f"@{name}", expr))
            node.values[name] = None
        # プロパティ（anchors / オブジェクト値 / 通常）
        for name, expr in node.props.items():
            if name.startswith("anchors."):
                continue
            if isinstance(expr, tuple) and expr[0] == "object":
                self._build_object_prop(node, name, expr[1])
                continue
            if name not in _KNOWN_PROPS and "." not in name:
                self._warn(
                    f"QML property {node.type}.{name} is not "
                    "supported by the shim; stored but not rendered")
            self._bindings.append((node, name, expr))
        # 子の親ウィジェット決定
        child_parent = widget
        if node.is_window:
            central = QWidget(widget)
            central.setStyleSheet("background-color: transparent;")
            widget.setCentralWidget(central)
            node.values["_central"] = central
            child_parent = central
            central._apply_layout = \
                lambda node=node: self._layout_children(node)
        layout = None
        if node.type in ("Column", "ColumnLayout"):
            layout = QVBoxLayout(widget)
            layout.setContentsMargins(0, 0, 0, 0)
            layout.setSpacing(0)
        elif node.type in ("Row", "RowLayout", "GridLayout",
                           "Grid", "Flow"):
            if node.type.startswith("Grid"):
                self._warn(
                    "QML Grid/GridLayout is approximated as a row")
            layout = QHBoxLayout(widget)
            layout.setContentsMargins(0, 0, 0, 0)
            layout.setSpacing(0)
        for child in node.children:
            if child.type in ("Menu", "MenuItem", "Action") and \
                    node.type in ("MenuBar", "Menu"):
                self._build_menu_child(node, child)
                continue
            if child.type in _UNSUPPORTED_TYPES and \
                    child.type in ("State", "Transition", "Behavior"):
                self._warn(
                    f"QML {child.type} is not supported by the shim")
                continue
            child_widget = self._build(child, child_parent)
            if layout is not None:
                layout.addWidget(child_widget)
        if not node.is_window and \
                node.type not in ("Menu", "MenuBar"):
            # 絶対配置・Column/Row 共通: リサイズ時にバインディング
            # 再評価を起動する
            widget._apply_layout = \
                lambda node=node: self._layout_children(node)
        self._connect_handlers(node)
        if "Component.onCompleted" in node.handlers:
            self._completed.append(node)
        # ルート公開用ヘルパ
        widget.property = lambda name, node=node: \
            _QmlProxy(self, node).__getattr__(name)
        widget.setProperty = lambda name, value, node=node: \
            _QmlProxy(self, node).__setattr__(name, value)
        widget.findChild = lambda *args, node=node: \
            self._find_child(node, args)
        return widget

    def _find_child(self, node, args):
        name = args[-1] if args else ""
        stack = list(node.children)
        while stack:
            child = stack.pop(0)
            if child.id == name or \
                    child.widget.objectName() == name:
                return child.widget
            stack.extend(child.children)
        return None

    def _build_object_prop(self, node, name, child):
        child.parent = node
        if name == "menuBar" and isinstance(node.widget, QMainWindow):
            bar = self._build(child, node.widget)
            if isinstance(bar, QMenuBar):
                node.widget.setMenuBar(bar)
            return
        if name in ("header", "footer", "background", "contentItem"):
            self._warn(
                f"QML {node.type}.{name} object is approximated "
                "as a plain child item")
            self._build(child, node.widget)
            return
        self._warn(
            f"QML object property {node.type}.{name} is not "
            "supported by the shim")
        self._build(child, node.widget)

    def _build_menu_child(self, node, child):
        if node.type == "MenuBar" and child.type == "Menu":
            menu = node.widget.addMenu(
                str(self._eval_prop_value(child, "title", "")))
            child.widget = menu
            child.parent = node
            if child.id:
                self._ids[child.id] = child
            for item in child.children:
                self._build_menu_child(child, item)
            return
        if node.type == "Menu" and child.type in ("MenuItem",
                                                   "Action"):
            text = str(self._eval_prop_value(child, "text", ""))
            action = node.widget.addAction(text)
            child.widget = node.widget
            child.parent = node
            handler = child.handlers.get("onTriggered") or \
                child.handlers.get("onClicked")
            if handler is not None:
                action.triggered.connect(
                    lambda checked=False, h=handler, c=child:
                    self._exec_block(h, c, {}))
            return
        if node.type == "Menu" and child.type == "Menu":
            menu = node.widget.addMenu(
                str(self._eval_prop_value(child, "title", "")))
            child.widget = menu
            child.parent = node
            for item in child.children:
                self._build_menu_child(child, item)
            return
        self._warn(
            f"QML {child.type} inside {node.type} is not supported")

    def _connect_handlers(self, node):
        widget = node.widget
        handlers = node.handlers

        def run(name):
            handler = handlers.get(name)
            if handler is not None:
                self._exec_block(handler, node, {})
                self._refresh()

        if isinstance(widget, QPushButton):
            widget.clicked.connect(
                lambda checked=False: run("onClicked"))
            widget.pressed.connect(lambda: run("onPressed"))
            widget.released.connect(lambda: run("onReleased"))
        elif isinstance(widget, QLineEdit):
            widget.textChanged.connect(
                lambda text: run("onTextChanged"))
            widget.returnPressed.connect(lambda: run("onAccepted"))
            widget.editingFinished.connect(
                lambda: run("onEditingFinished"))
        elif isinstance(widget, QCheckBox):
            widget.toggled.connect(
                lambda checked: (run("onCheckedChanged"),
                                 run("onToggled")))
            widget.clicked.connect(
                lambda checked=False: run("onClicked"))
        elif isinstance(widget, QSlider):
            widget.valueChanged.connect(
                lambda value: run("onValueChanged"))
            widget.sliderMoved.connect(lambda value: run("onMoved"))
        elif isinstance(widget, QComboBox):
            widget.currentIndexChanged.connect(
                lambda index: run("onCurrentIndexChanged"))
            widget.activated.connect(lambda index: run("onActivated"))
        elif isinstance(widget, QSpinBox):
            widget.valueChanged.connect(
                lambda value: run("onValueChanged"))
        elif isinstance(widget, QProgressBar):
            pass
        if node.type == "MouseArea":
            original = widget.mousePressEvent
            widget.mousePressEvent = lambda event: (
                run("onClicked"), run("onPressed"))
            widget.mouseReleaseEvent = lambda event: run("onReleased")
        if isinstance(widget, (QListView, QTableView)):
            widget.clicked.connect(lambda index: run("onClicked"))
            widget.activated.connect(lambda index: run("onActivated"))

    # --- プロパティ設定 ---

    def _set_custom_prop(self, node, name, value):
        if node.values.get(name) != value:
            node.values[name] = value
            handler = node.handlers.get(
                f"on{name[0].upper()}{name[1:]}Changed")
            if handler is not None:
                self._exec_block(handler, node, {})
            self._refresh()

    def _set_node_prop(self, node, name, value):
        widget = node.widget
        if name.startswith("@"):
            self._set_custom_prop(node, name[1:], value)
            return
        if name == "width":
            node.values["_explicit_width"] = value
            if node.parent is not None and node.parent.type in (
                    "Column", "Row", "ColumnLayout", "RowLayout"):
                widget._min_size = (int(value), widget._min_size[1])
                widget._max_size = (int(value), widget._max_size[1])
            widget.resize(int(value), widget.height())
            return
        if name == "height":
            node.values["_explicit_height"] = value
            if node.parent is not None and node.parent.type in (
                    "Column", "Row", "ColumnLayout", "RowLayout"):
                widget._min_size = (widget._min_size[0], int(value))
                widget._max_size = (widget._max_size[0], int(value))
            widget.resize(widget.width(), int(value))
            return
        if name == "x":
            widget.move(int(value), widget.y())
            return
        if name == "y":
            widget.move(widget.x(), int(value))
            return
        if name == "visible":
            if node.is_window:
                node.values["_visible"] = bool(value)
            elif value:
                widget.show()
            else:
                widget.hide()
            return
        if name == "enabled":
            widget.setEnabled(bool(value))
            return
        if name == "text":
            if hasattr(widget, "setText"):
                widget.setText(_js_str(value) if value is not None
                               else "")
            elif isinstance(widget, QTextEdit):
                widget.setPlainText(str(value))
            return
        if name == "title":
            if isinstance(widget, QGroupBox):
                widget.setTitle(str(value))
            elif isinstance(widget, QMenu):
                widget.setTitle(str(value))
            else:
                widget.setWindowTitle(str(value))
            return
        if name == "color":
            node.values["color"] = value
            if node.type in ("Text", "Label"):
                widget.setStyleSheet(
                    f"color: {value}; "
                    "background-color: transparent;")
            else:
                widget.setStyleSheet(
                    f"background-color: {value};")
            return
        if name in ("border.color", "border.width", "radius"):
            node.values[name] = value
            return
        if name == "checked" and hasattr(widget, "setChecked"):
            widget.setChecked(bool(value))
            return
        if name == "value" and hasattr(widget, "setValue"):
            widget.setValue(int(value))
            return
        if name in ("from", "minimumValue") and \
                hasattr(widget, "setMinimum"):
            widget.setMinimum(int(value))
            return
        if name in ("to", "maximumValue") and \
                hasattr(widget, "setMaximum"):
            widget.setMaximum(int(value))
            return
        if name == "placeholderText" and \
                hasattr(widget, "setPlaceholderText"):
            widget.setPlaceholderText(str(value))
            return
        if name == "objectName":
            widget.setObjectName(str(value))
            return
        if name == "spacing" and widget.layout() is not None:
            widget.layout().setSpacing(int(value))
            return
        if name == "padding" and widget.layout() is not None:
            pad = int(value)
            widget.layout().setContentsMargins(pad, pad, pad, pad)
            return
        if name == "model":
            self._set_model(node, value)
            return
        if name == "currentIndex":
            if isinstance(widget, QComboBox):
                widget.setCurrentIndex(int(value))
            elif isinstance(widget, (QListView, QTableView)) and \
                    widget.model() is not None:
                widget.setCurrentIndex(
                    widget.model().index(int(value), 0))
            return
        if name == "currentText" and isinstance(widget, QComboBox):
            widget.setCurrentText(str(value))
            return
        if name == "horizontalAlignment" and \
                isinstance(widget, QLabel):
            widget.setAlignment(int(value) | Qt.AlignVCenter)
            return
        if name == "source" and isinstance(widget, QLabel):
            widget.setText(os.path.basename(str(value)))
            self._warn("QML Image rendering is not supported; "
                       "showing the file name as a placeholder")
            return
        if name == "Layout.fillWidth":
            if value:
                policy = widget.sizePolicy()
                widget.setSizePolicy(QSizePolicy.Expanding,
                                     policy.verticalPolicy())
            return
        if name == "Layout.fillHeight":
            if value:
                policy = widget.sizePolicy()
                widget.setSizePolicy(policy.horizontalPolicy(),
                                     QSizePolicy.Expanding)
            return
        if name in ("Layout.preferredWidth",
                    "Layout.preferredHeight",
                    "implicitWidth", "implicitHeight"):
            node.values[name] = value
            hint = widget.sizeHint()
            width = int(node.values.get(
                "Layout.preferredWidth",
                node.values.get("implicitWidth", hint[0])))
            height = int(node.values.get(
                "Layout.preferredHeight",
                node.values.get("implicitHeight", hint[1])))
            widget.sizeHint = lambda w=width, h=height: (w, h)
            return
        if name in ("Layout.minimumWidth", "Layout.minimumHeight",
                    "Layout.maximumWidth", "Layout.maximumHeight"):
            setter = {
                "Layout.minimumWidth": widget.setMinimumWidth,
                "Layout.minimumHeight": widget.setMinimumHeight,
                "Layout.maximumWidth": widget.setMaximumWidth,
                "Layout.maximumHeight": widget.setMaximumHeight,
            }[name]
            setter(int(value))
            return
        if name == "delegate":
            self._warn("QML delegate is not supported by the shim; "
                       "model items are shown as plain text rows")
            return
        # その他は保持のみ
        node.values[name] = value

    def _set_model(self, node, value):
        widget = node.widget
        if isinstance(widget, QComboBox):
            widget._items = []
            widget._index = -1
            if isinstance(value, (list, tuple)):
                widget.addItems([str(item) for item in value])
            return
        if isinstance(widget, (QListView, QTableView)):
            if isinstance(value, (list, tuple)):
                model = QStandardItemModel()
                for item in value:
                    if isinstance(item, (list, tuple)):
                        model.appendRow(
                            [QStandardItem(str(cell))
                             for cell in item])
                    else:
                        model.appendRow([QStandardItem(str(item))])
                widget.setModel(model)
            else:
                self._warn(
                    "QML model must be an array in the shim; "
                    "C++ / ListModel models are not supported")
            return
        node.values["model"] = value

    # --- バインディング再評価 ---

    def _refresh(self):
        if self._refreshing:
            self._refresh_pending = True
            return
        self._refreshing = True
        try:
            for _pass in range(4):
                changed = False
                for node, name, expr in list(self._bindings):
                    try:
                        value = self._eval(expr, node, {})
                    except Exception as error:
                        self._warn(
                            f"QML binding {node.type}.{name} "
                            f"failed: {error}")
                        continue
                    key = f"_bound:{name}"
                    if node.values.get(key, object()) != value:
                        node.values[key] = value
                        self._set_node_prop(node, name, value)
                        changed = True
                # レイアウト後に parent.width 等が変わる場合がある
                # ため、評価とレイアウトを交互に回す
                for root_widget in self._roots:
                    node = getattr(root_widget, "_qml_node", None)
                    if node is not None:
                        self._layout_tree(node)
                if not changed and _pass >= 1:
                    break
        finally:
            self._refreshing = False
        if self._refresh_pending:
            self._refresh_pending = False
            self._refresh()

    # --- レイアウト（anchors / 絶対配置） ---

    def _layout_tree(self, node):
        if node.is_window:
            node.widget._apply_layout()
        self._layout_children(node)
        for child in node.children:
            self._layout_tree(child)

    def _layout_children(self, node):
        if not self._refreshing and self._bindings:
            # ウィンドウリサイズ等で parent.width バインディングを
            # 追従させる（_refresh 末尾でレイアウトし直す）
            self._refresh()
            return
        container = node.values.get("_central") or node.widget
        if node.type in ("Column", "Row", "ColumnLayout",
                         "RowLayout", "GridLayout", "Grid", "Flow"):
            if container.layout() is not None:
                container.layout()._apply(
                    0, 0, container.width(), container.height())
            return
        if node.type in ("Menu", "MenuBar"):
            return
        width, height = container.width(), container.height()
        for child in node.children:
            if child.type in _UNSUPPORTED_TYPES:
                continue
            widget = child.widget
            if widget is None or widget._parent_widget is not container:
                continue
            anchors = {}
            for name, expr in child.props.items():
                if name.startswith("anchors."):
                    try:
                        anchors[name[len("anchors."):]] = \
                            self._eval(expr, child, {})
                    except Exception:
                        pass
            margins = anchors.get("margins", 0)
            hint_w, hint_h = widget.sizeHint()
            child_w = child.values.get("_explicit_width", hint_w)
            child_h = child.values.get("_explicit_height", hint_h)
            x = widget.x()
            y = widget.y()
            if isinstance(anchors.get("fill"), _QmlProxy):
                x = y = int(margins)
                child_w = width - 2 * int(margins)
                child_h = height - 2 * int(margins)
            elif isinstance(anchors.get("centerIn"), _QmlProxy):
                x = (width - int(child_w)) // 2
                y = (height - int(child_h)) // 2
            else:
                left = self._anchor_coord(
                    anchors.get("left"), container, "x")
                right = self._anchor_coord(
                    anchors.get("right"), container, "x")
                top = self._anchor_coord(
                    anchors.get("top"), container, "y")
                bottom = self._anchor_coord(
                    anchors.get("bottom"), container, "y")
                h_center = self._anchor_coord(
                    anchors.get("horizontalCenter"), container, "x")
                v_center = self._anchor_coord(
                    anchors.get("verticalCenter"), container, "y")
                if left is not None and right is not None:
                    x = left + int(anchors.get("leftMargin", margins))
                    child_w = right - x - int(
                        anchors.get("rightMargin", margins))
                elif left is not None:
                    x = left + int(anchors.get("leftMargin", margins))
                elif right is not None:
                    x = right - int(child_w) - int(
                        anchors.get("rightMargin", margins))
                elif h_center is not None:
                    x = h_center - int(child_w) // 2
                if top is not None and bottom is not None:
                    y = top + int(anchors.get("topMargin", margins))
                    child_h = bottom - y - int(
                        anchors.get("bottomMargin", margins))
                elif top is not None:
                    y = top + int(anchors.get("topMargin", margins))
                elif bottom is not None:
                    y = bottom - int(child_h) - int(
                        anchors.get("bottomMargin", margins))
                elif v_center is not None:
                    y = v_center - int(child_h) // 2
            widget.setGeometry(int(x), int(y),
                               max(int(child_w), 0),
                               max(int(child_h), 0))

    def _anchor_coord(self, ref, container, axis):
        if not isinstance(ref, _AnchorRef):
            return None
        target = ref.node.widget
        if target is container or ref.node.values.get(
                "_central") is container:
            base_x, base_y = 0, 0
            target_w, target_h = container.width(), container.height()
        else:
            ax, ay = target._abs_pos()
            cx, cy = container._abs_pos()
            base_x, base_y = ax - cx, ay - cy
            target_w, target_h = target.width(), target.height()
        coords = {
            "left": base_x, "right": base_x + target_w,
            "horizontalCenter": base_x + target_w // 2,
            "top": base_y, "bottom": base_y + target_h,
            "verticalCenter": base_y + target_h // 2,
        }
        return coords.get(ref.edge)

    # --- 式評価 ---

    def _resolve_ident(self, name, node, locals_):
        if name in locals_:
            return locals_[name]
        if name == "parent":
            return _QmlProxy(self, node.parent) \
                if node.parent is not None else None
        if name in self._ids:
            return _QmlProxy(self, self._ids[name])
        if name in node.values and not name.startswith("_"):
            return node.values[name]
        if name in node.functions:
            params, body = node.functions[name]
            return lambda *args: self._call_function(
                node, params, body, list(args))
        if name in self._context:
            return self._context[name]
        if name in self._globals:
            return self._globals[name]
        if name in _KNOWN_PROPS or name in node.props:
            # ハンドラ内の裸の text / title 等は自オブジェクトの
            # プロパティを指す（QML のスコープ規則）
            return getattr(_QmlProxy(self, node), name)
        if name in ("qsTr", "qsTranslate"):
            return lambda text, *args: str(text)
        if name == "__js_str":
            return _js_str
        if name == "console":
            return _Console()
        if name == "Qt":
            return _QtObject(self)
        if name == "Math":
            return _MathObject()
        if name == "JSON":
            return _JsonObject()
        if name in ("Number", "parseFloat"):
            return lambda value=0: float(value)
        if name == "parseInt":
            return lambda value, base=10: int(float(str(value))) \
                if base == 10 else int(str(value), base)
        if name == "String":
            return _js_str
        if name == "isNaN":
            return lambda value: isinstance(value, float) and \
                math.isnan(value)
        if name[0].isupper():
            return _EnumProxy()
        return None

    def _eval(self, expr, node, locals_):
        kind = expr[0]
        if kind == "num":
            return expr[1]
        if kind == "str":
            return expr[1]
        if kind == "bool":
            return expr[1]
        if kind == "null":
            return None
        if kind == "ident":
            return self._resolve_ident(expr[1], node, locals_)
        if kind == "array":
            return [self._eval(item, node, locals_)
                    if item[0] != "object" else None
                    for item in expr[1]]
        if kind == "objectlit":
            return {key: self._eval(value, node, locals_)
                    for key, value in expr[1]}
        if kind == "object":
            return None
        if kind == "member":
            obj = self._eval(expr[1], node, locals_)
            if obj is None:
                return None
            if isinstance(obj, dict):
                return obj.get(expr[2])
            return getattr(obj, expr[2], None)
        if kind == "index":
            obj = self._eval(expr[1], node, locals_)
            index = self._eval(expr[2], node, locals_)
            try:
                return obj[index]
            except Exception:
                return None
        if kind == "call":
            fn = self._eval(expr[1], node, locals_)
            args = [self._eval(arg, node, locals_)
                    for arg in expr[2]]
            if fn is None:
                self._warn("QML call to undefined function ignored")
                return None
            return fn(*args)
        if kind == "func":
            params, body = expr[1], expr[2]
            return lambda *args: self._call_function(
                node, params, body, list(args))
        if kind == "unary":
            op = expr[1]
            if op in ("++", "--"):
                current = self._eval(expr[2], node, locals_)
                value = (current or 0) + (1 if op == "++" else -1)
                self._assign(expr[2], value, node, locals_)
                return value
            value = self._eval(expr[2], node, locals_)
            if op == "!":
                return not value
            if op == "-":
                return -value
            if op == "+":
                return +value
            if op == "typeof":
                return {bool: "boolean", int: "number",
                        float: "number", str: "string"}.get(
                            type(value), "object")
        if kind == "postfix":
            current = self._eval(expr[2], node, locals_)
            value = (current or 0) + (1 if expr[1] == "++" else -1)
            self._assign(expr[2], value, node, locals_)
            return current
        if kind == "cond":
            branch = expr[2] if self._eval(expr[1], node, locals_) \
                else expr[3]
            return self._eval(branch, node, locals_)
        if kind == "assign":
            op, target, value_expr = expr[1], expr[2], expr[3]
            value = self._eval(value_expr, node, locals_)
            if op != "=":
                current = self._eval(target, node, locals_)
                value = self._binary(op[0], current, value)
            self._assign(target, value, node, locals_)
            return value
        if kind == "bin":
            op = expr[1]
            if op == "&&":
                left = self._eval(expr[2], node, locals_)
                return self._eval(expr[3], node, locals_) \
                    if left else left
            if op == "||":
                left = self._eval(expr[2], node, locals_)
                return left if left else \
                    self._eval(expr[3], node, locals_)
            left = self._eval(expr[2], node, locals_)
            right = self._eval(expr[3], node, locals_)
            return self._binary(op, left, right)
        raise QQmlError(f"unsupported expression {kind}")

    def _binary(self, op, left, right):
        if op == "+":
            if isinstance(left, str) or isinstance(right, str):
                return _js_str(left) + _js_str(right)
            return (left or 0) + (right or 0)
        if op == "-":
            return left - right
        if op == "*":
            return left * right
        if op == "/":
            return left / right if right else float("inf")
        if op == "%":
            return math.fmod(left, right) if right else float("nan")
        if op in ("==", "==="):
            return left == right
        if op in ("!=", "!=="):
            return left != right
        if op == "<":
            return left < right
        if op == ">":
            return left > right
        if op == "<=":
            return left <= right
        if op == ">=":
            return left >= right
        raise QQmlError(f"unsupported operator {op}")

    def _assign(self, target, value, node, locals_):
        if target[0] == "ident":
            name = target[1]
            if name in locals_:
                locals_[name] = value
            elif name in node.custom_props:
                self._set_custom_prop(node, name, value)
            elif name in self._ids:
                pass
            else:
                self._globals[name] = value
            return
        if target[0] == "member":
            obj = self._eval(target[1], node, locals_)
            if isinstance(obj, dict):
                obj[target[2]] = value
            elif obj is not None:
                setattr(obj, target[2], value)
            return
        if target[0] == "index":
            obj = self._eval(target[1], node, locals_)
            index = self._eval(target[2], node, locals_)
            try:
                obj[index] = value
            except Exception:
                pass

    def _call_function(self, node, params, body, args):
        locals_ = {}
        for i, param in enumerate(params):
            locals_[param] = args[i] if i < len(args) else None
        try:
            self._exec_block(body, node, locals_)
        except _Return as ret:
            return ret.value
        return None

    def _emit_signal(self, node, name, args):
        handler = node.handlers.get(
            f"on{name[0].upper()}{name[1:]}")
        if handler is not None:
            params = node.signal_params.get(name, [])
            locals_ = {param: args[i] if i < len(args) else None
                       for i, param in enumerate(params)}
            self._exec_block(handler, node, locals_)
            self._refresh()

    def _exec_block(self, statements, node, locals_):
        for statement in statements:
            self._exec_statement(statement, node, locals_)

    def _exec_statement(self, statement, node, locals_):
        kind = statement[0]
        if kind == "block":
            self._exec_block(statement[1], node, locals_)
        elif kind == "var":
            locals_[statement[1]] = self._eval(
                statement[2], node, locals_) \
                if statement[2] is not None else None
        elif kind == "expr":
            self._eval(statement[1], node, locals_)
        elif kind == "if":
            if self._eval(statement[1], node, locals_):
                self._exec_statement(statement[2], node, locals_)
            elif statement[3] is not None:
                self._exec_statement(statement[3], node, locals_)
        elif kind == "while":
            guard = 0
            while self._eval(statement[1], node, locals_):
                guard += 1
                if guard > 100000:
                    self._warn("QML while loop aborted (guard)")
                    break
                try:
                    self._exec_statement(statement[2], node, locals_)
                except _Break:
                    break
                except _Continue:
                    continue
        elif kind == "for":
            _kind, init, cond, step, body = statement
            if init is not None:
                self._exec_statement(init, node, locals_)
            guard = 0
            while cond is None or self._eval(cond, node, locals_):
                guard += 1
                if guard > 100000:
                    self._warn("QML for loop aborted (guard)")
                    break
                try:
                    self._exec_statement(body, node, locals_)
                except _Break:
                    break
                except _Continue:
                    pass
                if step is not None:
                    self._eval(step, node, locals_)
        elif kind == "return":
            value = self._eval(statement[1], node, locals_) \
                if statement[1] is not None else None
            raise _Return(value)
        elif kind == "break":
            raise _Break()
        elif kind == "continue":
            raise _Continue()
        elif kind == "funcdecl":
            _kind, name, params, body = statement
            locals_[name] = lambda *args: self._call_function(
                node, params, body, list(args))


class _Console:
    def log(self, *args):
        print(*[_js_str(arg) for arg in args])

    warn = log
    error = log


class _QtObject:
    def __init__(self, engine):
        self._engine = engine

    def quit(self):
        app = QApplication.instance()
        if app is not None:
            app.quit()

    def rgba(self, r, g, b, a=1.0):
        return "#%02x%02x%02x" % (
            int(r * 255), int(g * 255), int(b * 255))

    def lighter(self, color, factor=1.0):
        return color

    darker = lighter

    def __getattr__(self, name):
        return _ENUMS.get(name, 0)


class _MathObject:
    def __getattr__(self, name):
        if name == "PI":
            return math.pi
        if name == "floor":
            return math.floor
        if name == "ceil":
            return math.ceil
        if name == "round":
            return lambda value: math.floor(value + 0.5)
        if name == "abs":
            return abs
        if name == "min":
            return min
        if name == "max":
            return max
        if name == "pow":
            return math.pow
        if name == "sqrt":
            return math.sqrt
        if name == "random":
            import random
            return random.random
        return getattr(math, name, None)


class _JsonObject:
    def stringify(self, value):
        return json.dumps(value)

    def parse(self, text):
        return json.loads(text)


class QQmlApplicationEngine(QQmlEngine):
    """QQmlApplicationEngine 最小互換。

    loadData(bytes/str) / load(path or QUrl) で QML を読み、
    rootObjects() でルートウィジェットを返す。パース失敗時は
    例外を投げず warnings() に積んで rootObjects は空のまま
    （実 Qt と同じくエラーは警告として出る）。
    """

    objectCreated = Signal(object, object)
    quit = Signal()

    def loadData(self, data, url=None):
        if isinstance(data, (bytes, bytearray)):
            source = bytes(data).decode("utf-8")
        else:
            source = str(data)
        widget = self._load_source(source, str(url or ""))
        if widget is not None:
            self.objectCreated.emit(widget, url)
        return widget is not None

    def load(self, url):
        if isinstance(url, QUrl):
            path = url.toLocalFile()
            url_text = url.toString()
        else:
            path = str(url)
            url_text = path
            if path.startswith("file://"):
                path = path[len("file://"):]
        if url_text.startswith("qrc:"):
            self._warn(
                f"QML resource {url_text} is not supported by "
                "the shim (no Qt resource system)")
            return False
        try:
            with open(path, "r", encoding="utf-8") as handle:
                source = handle.read()
        except OSError as error:
            self._warn(f"QML load failed: {error}")
            return False
        widget = self._load_source(source, url_text)
        if widget is not None:
            self.objectCreated.emit(widget, url)
        return widget is not None

    def rootObjects(self):
        return list(self._roots)


class QQmlComponent(QObject):
    Null = 0
    Ready = 1
    Loading = 2
    Error = 3

    def __init__(self, engine=None, url=None, parent=None):
        super().__init__(parent)
        self._engine = engine if isinstance(engine, QQmlEngine) \
            else QQmlEngine()
        self._source = None
        self._status = QQmlComponent.Null
        if url is not None:
            path = url.toLocalFile() if isinstance(url, QUrl) \
                else str(url)
            try:
                with open(path, "r", encoding="utf-8") as handle:
                    self._source = handle.read()
                self._status = QQmlComponent.Ready
            except OSError:
                self._status = QQmlComponent.Error

    def setData(self, data, url=None):
        self._source = bytes(data).decode("utf-8") \
            if isinstance(data, (bytes, bytearray)) else str(data)
        self._status = QQmlComponent.Ready

    def status(self):
        return self._status

    def isReady(self):
        return self._status == QQmlComponent.Ready

    def errors(self):
        return self._engine.warnings()

    def create(self, context=None):
        if self._source is None:
            return None
        return self._engine._load_source(self._source)


def qmlRegisterType(*args, **kwargs):
    """型登録は受理のみ（カスタム型の QML 実体化は非対応）。"""
    return 0

_UNIMPLEMENTED_CLASSES = frozenset({
    'QJSEngine', 'QJSValue', 'QQmlAbstractUrlInterceptor',
    'QQmlExpression',
    'QQmlFile', 'QQmlFileSelector', 'QQmlImageProviderBase',
    'QQmlIncubator', 'QQmlListProperty', 'QQmlNetworkAccessManagerFactory',
    'QQmlParserStatus', 'QQmlProperty', 'QQmlPropertyMap',
    'QQmlPropertyValueSource', 'QQmlScriptString', 'QQmlType',
})


def __getattr__(name):
    return _module_unimplemented(__name__, (), name,
                                 classes=_UNIMPLEMENTED_CLASSES)
