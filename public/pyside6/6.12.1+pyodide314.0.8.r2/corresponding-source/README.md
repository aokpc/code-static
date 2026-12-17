# 対応ソース (GPLv3 Corresponding Source)

`pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz`
(73,811,272 B) の分割配置。ホスティング (Cloudflare Pages) の
1 ファイル 25MiB 上限のため 20,000,000 B ずつ 4 分割している。

結合:

```sh
cat pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz.part00 \
    pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz.part01 \
    pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz.part02 \
    pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz.part03 \
  > pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz
sha256sum pyside6-pyodide-gpl-6.12.1+pyodide314.0.8.r2-corresponding-source.tar.xz
# 84a83ccb3ef16eea114aaa4d93fc96d370c60f86a558bcd71b66a287f11bcec7
```

tarball には公式 qtbase / pyside-setup tarball (取得元 URL・版・
SHA-256 は tarball 内 `qt/SOURCE.txt`・`pyside/SOURCE.txt`)、
patches、shiboken 生成 wrapper 実物 638、プラットフォーム
プラグイン、シム、パッケージ複製、ビルドスクリプト・ログ、
同梱フォント、third-party LICENSES + SBOM を含む。
