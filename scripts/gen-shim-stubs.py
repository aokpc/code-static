#!/usr/bin/env python3
"""組み込みPythonシム（cv2_imshow / serial）の型スタブ（.pyi）を生成する。

シム本体（src/avfs/display/python-shim/）は無注釈のため、そのまま
Pyrightへ渡しても型情報が薄い。ASTから公開API（_で始まらない
クラス・関数・メソッド・定数・Signal）だけを抽出して .pyi を作り、
シム本体と同所（src/avfs/display/python-shim/）へ置く。
avfs-files zipで実FS（/home/user/.local/avfs-files/python-shim/）へ
展開され、Pyrightはその実pathをextraPathsに入れて
import解決・補完・hoverに使う。

シムのAPIを変更したら本スクリプトを再実行すること:
    python3 scripts/gen-shim-stubs.py
--check で生成結果が最新かだけ確認できる（差分があれば終了コード1）。

tkinter / threading / queue はtypeshedの標準ライブラリスタブが
既に解決するため生成しない（シムはサブセットだが、型情報の
豊富さではtypeshedが勝る）。
"""

import ast
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHIM_DIR = ROOT / "src/avfs/display/python-shim"
OUT_DIR = SHIM_DIR

# (シム相対パス, スタブ相対パス)
TARGETS = [
    ("cv2_imshow.py", "cv2_imshow.pyi"),
    ("serial/__init__.py", "serial/__init__.pyi"),
    ("serial/serialutil.py", "serial/serialutil.pyi"),
    ("serial/tools/__init__.py", "serial/tools/__init__.pyi"),
    ("serial/tools/list_ports.py", "serial/tools/list_ports.pyi"),
]

HEADER = (
    "# 自動生成: scripts/gen-shim-stubs.py（手で編集しない）\n"
    "# 組み込みシムの公開APIのみ。シム未対応のAPIは含まれない。\n"
)


def is_public(name: str) -> bool:
    return not name.startswith("_") or (
        name.startswith("__") and name.endswith("__")
    )


def render_default(node: ast.expr) -> str:
    """既定値をスタブで安全に書ける形へ。複雑な式は ... に落とす。"""
    if isinstance(node, ast.Constant):
        return repr(node.value)
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return render_default(node.value) + "." + node.attr
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        inner = render_default(node.operand)
        return "-" + inner if inner != "..." else "..."
    if isinstance(node, (ast.Tuple, ast.List)):
        items = [render_default(elt) for elt in node.elts]
        if "..." in items:
            return "..."
        joined = ", ".join(items)
        return f"({joined},)" if isinstance(node, ast.Tuple) and len(items) == 1 else (
            f"({joined})" if isinstance(node, ast.Tuple) else f"[{joined}]"
        )
    return "..."


def render_arg(arg: ast.arg, default: ast.expr | None) -> str:
    text = arg.arg
    if arg.annotation is not None:
        text += ": " + ast.unparse(arg.annotation)
    if default is not None:
        text += " = " + render_default(default)
    return text


def render_signature(node: ast.FunctionDef | ast.AsyncFunctionDef) -> str:
    args = node.args
    parts: list[str] = []
    positional = list(args.posonlyargs) + list(args.args)
    defaults: list[ast.expr | None] = [None] * (
        len(positional) - len(args.defaults)
    ) + list(args.defaults)
    for i, (arg, default) in enumerate(zip(positional, defaults)):
        parts.append(render_arg(arg, default))
        if args.posonlyargs and i == len(args.posonlyargs) - 1:
            parts.append("/")
    if args.vararg is not None:
        parts.append("*" + render_arg(args.vararg, None))
    elif args.kwonlyargs:
        parts.append("*")
    for arg, default in zip(args.kwonlyargs, args.kw_defaults):
        parts.append(render_arg(arg, default))
    if args.kwarg is not None:
        parts.append("**" + render_arg(args.kwarg, None))
    prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
    text = f"{prefix} {node.name}({', '.join(parts)})"
    if node.returns is not None:
        text += " -> " + ast.unparse(node.returns)
    return text + ": ..."


def literal_type(node: ast.expr) -> str | None:
    if isinstance(node, ast.Constant):
        if isinstance(node.value, bool):
            return "bool"
        if isinstance(node.value, int):
            return "int"
        if isinstance(node.value, float):
            return "float"
        if isinstance(node.value, str):
            return "str"
        if isinstance(node.value, bytes):
            return "bytes"
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        return literal_type(node.operand)
    if isinstance(node, ast.BinOp):
        left, right = literal_type(node.left), literal_type(node.right)
        if left is not None and left == right:
            return left
    return None


def render_assign(node: ast.Assign, indent: str) -> list[str]:
    """クラス属性・モジュール定数。Signalとリテラル定数と別名だけ拾う。"""
    lines = []
    for target in node.targets:
        if not isinstance(target, ast.Name) or not is_public(target.id):
            continue
        value = node.value
        if (
            isinstance(value, ast.Call)
            and isinstance(value.func, ast.Name)
            and value.func.id == "Signal"
        ):
            lines.append(f"{indent}{target.id}: Signal")
        elif isinstance(value, ast.Name) and is_public(value.id):
            # QGuiApplication = QApplication のような別名
            lines.append(f"{indent}{target.id} = {value.id}")
        else:
            type_name = literal_type(value)
            if type_name is not None:
                lines.append(f"{indent}{target.id}: {type_name}")
    return lines


def render_class(node: ast.ClassDef, indent: str = "") -> list[str]:
    bases = [
        ast.unparse(base)
        for base in node.bases
        if not (isinstance(base, ast.Name) and base.id.startswith("_"))
    ]
    header = f"{indent}class {node.name}"
    if bases:
        header += f"({', '.join(bases)})"
    header += ":"
    body: list[str] = []
    for item in node.body:
        if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not is_public(item.name):
                continue
            for decorator in item.decorator_list:
                if isinstance(decorator, ast.Name) and decorator.id in (
                    "staticmethod",
                    "classmethod",
                    "property",
                ):
                    body.append(f"{indent}    @{decorator.id}")
                elif isinstance(decorator, ast.Attribute) and decorator.attr == "setter":
                    body.append(f"{indent}    @{ast.unparse(decorator)}")
            body.append(f"{indent}    {render_signature(item)}")
        elif isinstance(item, ast.ClassDef):
            if is_public(item.name):
                body.extend(render_class(item, indent + "    "))
        elif isinstance(item, ast.Assign):
            body.extend(render_assign(item, indent + "    "))
        elif isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            if is_public(item.target.id) and item.annotation is not None:
                body.append(
                    f"{indent}    {item.target.id}: {ast.unparse(item.annotation)}"
                )
    if not body:
        body = [f"{indent}    ..."]
    return [header, *body, ""]


def render_module(tree: ast.Module, module_name: str) -> str:
    lines = [HEADER.rstrip("\n")]
    # 相対importの公開名は再輸出として明示する（QtWidgets.QAction等）
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.level > 0 and node.module:
            names = [
                alias.name
                for alias in node.names
                if is_public(alias.name) and alias.asname is None
            ]
            if names:
                joined = ", ".join(f"{name} as {name}" for name in names)
                lines.append(f"from {'.' * node.level}{node.module} import {joined}")
    if module_name == "PySide6.QtCore":
        # Signalのdescriptor先（connect/emit）まで補完が届くよう補う
        lines += [
            "",
            "class _BoundSignal:",
            "    def connect(self, slot, type=...): ...",
            "    def disconnect(self, slot=None): ...",
            "    def emit(self, *args): ...",
        ]
    lines.append("")
    for node in tree.body:
        if isinstance(node, ast.ClassDef):
            if not is_public(node.name):
                continue
            class_lines = render_class(node)
            if module_name == "PySide6.QtCore" and node.name == "Signal":
                # __get__の戻り型を付け、clicked.connect補完を効かせる
                class_lines = [
                    line.replace(
                        "def __get__(self, obj, objtype = None): ...",
                        "def __get__(self, obj, objtype=None) -> _BoundSignal: ...",
                    )
                    for line in class_lines
                ]
            lines.extend(class_lines)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            # モジュール __getattr__（未実装警告応答）はスタブへ入れない。
            # 入れると Pyright が任意属性を許し未対応APIの診断が消える。
            if is_public(node.name) and node.name not in (
                    "__getattr__", "__dir__"):
                lines.append(render_signature(node))
                lines.append("")
        elif isinstance(node, ast.Assign):
            lines.extend(render_assign(node, ""))
        elif isinstance(node, ast.AnnAssign) and isinstance(
                node.target, ast.Name):
            if is_public(node.target.id) and node.annotation is not None:
                lines.append(
                    f"{node.target.id}: {ast.unparse(node.annotation)}")
                lines.append("")
    if module_name == "PySide6.QtGui":
        # QGuiApplication は実体では module __getattr__ の遅延別名。
        # スタブでは明示 import で解決させる。
        lines += [
            "from .QtWidgets import QApplication as QGuiApplication",
            "",
        ]
    text = "\n".join(lines).rstrip("\n") + "\n"
    # Signal型参照があるモジュールではQtCoreからimportする
    if ": Signal" in text and "class Signal" not in text:
        text = text.replace(
            HEADER, HEADER + "from .QtCore import Signal as Signal\n", 1
        )
    return text


def generate() -> dict[Path, str]:
    outputs: dict[Path, str] = {}
    for shim_rel, stub_rel in TARGETS:
        source = (SHIM_DIR / shim_rel).read_text(encoding="utf-8")
        tree = ast.parse(source)
        module_name = shim_rel[:-3].replace("/", ".").removesuffix(".__init__")
        outputs[OUT_DIR / stub_rel] = render_module(tree, module_name)
    return outputs


def main() -> int:
    check = "--check" in sys.argv
    outputs = generate()
    stale = []
    for path, text in outputs.items():
        current = path.read_text(encoding="utf-8") if path.exists() else None
        if current != text:
            stale.append(path.relative_to(ROOT))
            if not check:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding="utf-8")
    if check and stale:
        print("スタブが古い:", *stale, sep="\n  ")
        print("python3 scripts/gen-shim-stubs.py を実行してください")
        return 1
    print("生成:" if not check else "最新:", *(str(p) for p in outputs))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
