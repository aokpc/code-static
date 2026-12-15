"""Python ctypes example.

先にCソースを共有ライブラリへビルドしてください（ターミナルで）:

    cd ctypes-example
    clang -shared foo.c -o foo.so
    python main.py
"""

import ctypes
import os

so_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "foo.so")
if not os.path.exists(so_path):
    raise SystemExit(
        "foo.so がありません。先に `clang -shared foo.c -o foo.so` を実行してください"
    )

foo = ctypes.CDLL(so_path)

foo.add.argtypes = [ctypes.c_int, ctypes.c_int]
foo.add.restype = ctypes.c_int
print("add(20, 22) =", foo.add(20, 22))

foo.average.argtypes = [ctypes.c_double, ctypes.c_double]
foo.average.restype = ctypes.c_double
print("average(1.5, 2.5) =", foo.average(1.5, 2.5))

foo.bump.restype = ctypes.c_int
print("bump() =", foo.bump(), foo.bump(), foo.bump())

foo.greet.argtypes = [ctypes.c_char_p]
foo.greet(b"ctypes")
