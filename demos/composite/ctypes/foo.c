/* 実行手順:
 *   cd demos/composite/ctypes
 *   clang -shared -fPIC -o foo.so foo.c
 *   python main.py
 * (ホスト PC では cc / gcc でも同じ。main.py が foo.so を ctypes で呼ぶ)
 */
#include <stddef.h>

int add(int a, int b) { return a + b; }

double average(const double *values, size_t count) {
    if (count == 0) return 0.0;
    double sum = 0.0;
    for (size_t i = 0; i < count; i++) sum += values[i];
    return sum / (double)count;
}

const char *greeting(void) { return "hello from C"; }
