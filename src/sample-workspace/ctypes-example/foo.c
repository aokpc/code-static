// Python ctypes example: Cで書いた関数をPythonから呼び出します。
//
// ビルドと実行（ターミナルで）:
//   cd ctypes-example
//   clang -shared foo.c -o foo.so
//   python main.py
//
// clang -shared はEmscripten互換のサイドモジュール（.so形式のwasm）を
// 生成し、Python（Pyodide）のctypes.CDLLで読み込めます。

#include <stdio.h>

static int counter = 0;

int add(int a, int b) {
    return a + b;
}

double average(double a, double b) {
    return (a + b) / 2.0;
}

int bump(void) {
    return ++counter;
}

void greet(const char *name) {
    printf("hello, %s (from C)\n", name);
}
