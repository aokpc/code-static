/* miniz 3.1.0 のリポジトリには含まれず、通常は CMake が生成する
 * ヘッダ。静的リンク専用ビルド用に最小限の定義だけを置く
 * （zip-wasi 側で追加したファイル。miniz 本体は無改変）。 */
#pragma once
#define MINIZ_EXPORT
