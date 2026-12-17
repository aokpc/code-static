"""シム未実装APIへの警告応答（tkinter / PySide6 / cv2 / threading 共通）。

未実装メソッド呼び出しで AttributeError によりプログラム全体が
落ちる代わりに、print で警告（標準エラー）して None を返し、
呼び出し側が続行できるようにする。

ただし無差別に吸い込むと hasattr が常に True になり、機能検出や
シム内部の分岐が誤動作する。そのため応答するのは各シムが
「実在するが未実装」と明示した名前（既知リスト）だけに限る。
リストに無い名前・_ で始まる名前・dunder は従来どおり
AttributeError になる。警告は (所有者, 名前) ごとに初回のみ
（Worker が実行ごとに _warned を空にする）。
"""

import sys

_warned = set()


def _warn(owner, name):
    key = (owner, name)
    if key in _warned:
        return
    _warned.add(key)
    print(
        f"warning: {owner}.{name} is not implemented in the "
        "browser-ide shim; ignoring",
        file=sys.stderr,
    )


def unimplemented(owner, name):
    """呼ぶと警告 print して None を返す関数。"""

    def _call(*args, **kwargs):
        _warn(owner, name)
        return None

    _call.__name__ = name
    _call.__qualname__ = f"{owner}.{name}"
    return _call


class _UnimplementedMeta(type):
    """未実装クラス代替のメタクラス。クラス属性（静的メソッド等）も
    警告関数で応答する。"""

    def __getattr__(cls, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return unimplemented(cls.__name__, name)


class _UnimplementedInstance(metaclass=_UnimplementedMeta):
    """未実装クラスをインスタンス化した代替。公開属性は警告関数。"""

    def __init__(self, *args, **kwargs):
        _warn(type(self).__name__, "__init__")

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        return unimplemented(type(self).__name__, name)


def unimplemented_class(owner, name):
    """未実装クラス名への代替クラス。生成・メソッド呼び出しで警告し、
    呼び出し側は続行できる（戻り値は None / 代替インスタンス）。"""
    return _UnimplementedMeta(name, (_UnimplementedInstance,), {
        "__module__": owner,
    })


class _UnimplementedFallback:
    """既知の未実装メソッド名だけ警告関数で応答する基底。

    サブクラスは _unimplemented_methods に実在する未実装メソッド名を
    列挙する（継承分は MRO 全体から拾う）。実装済みメソッドは通常の
    属性解決で先に見つかるため影響しない。
    """

    _unimplemented_methods = frozenset()

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(
                f"{type(self).__name__!r} object has no attribute {name!r}")
        for cls in type(self).__mro__:
            if name in cls.__dict__.get("_unimplemented_methods", ()):
                owner = getattr(type(self), "_unimplemented_owner",
                                type(self).__name__)
                return unimplemented(owner, name)
        raise AttributeError(
            f"{type(self).__name__!r} object has no attribute {name!r}")


def module_unimplemented(module_name, known, name, classes=()):
    """モジュール __getattr__ 用。known の関数は警告関数、classes の
    クラス名は代替クラスを返し、それ以外は AttributeError。"""
    if name in classes:
        return unimplemented_class(module_name, name)
    if name in known:
        return unimplemented(module_name, name)
    raise AttributeError(
        f"module {module_name!r} has no attribute {name!r}")
