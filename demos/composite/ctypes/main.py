# 実行手順:
#   cd demos/composite/ctypes
#   clang -shared -fPIC -o foo.so foo.c   # 共有ライブラリを作る
#   python main.py                        # ctypes で foo.so を呼ぶ
# foo.so が無い場合は上の clang コマンドを案内して終了する。
import ctypes
import os
import sys


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    lib_path = os.path.join(here, "foo.so")
    if not os.path.exists(lib_path):
        print("foo.so がありません。先に次を実行してください:")
        print("  clang -shared -fPIC -o foo.so foo.c")
        return 1

    foo = ctypes.CDLL(lib_path)
    foo.add.argtypes = [ctypes.c_int, ctypes.c_int]
    foo.add.restype = ctypes.c_int
    foo.average.argtypes = [ctypes.POINTER(ctypes.c_double), ctypes.c_size_t]
    foo.average.restype = ctypes.c_double
    foo.greeting.argtypes = []
    foo.greeting.restype = ctypes.c_char_p

    total = foo.add(20, 22)
    values = (ctypes.c_double * 4)(1.0, 2.0, 3.0, 4.0)
    avg = foo.average(values, len(values))
    greeting = foo.greeting().decode()
    print(f"add(20, 22) = {total}")
    print(f"average(1, 2, 3, 4) = {avg}")
    print(f"greeting() = {greeting}")
    assert total == 42 and avg == 2.5 and greeting == "hello from C"
    print("DEMO_OK ctypes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
