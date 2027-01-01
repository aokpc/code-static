# typeshed-fallback.zip（basedpyright 1.40.2）

Pyright（basedpyright）が使う typeshed スタブ一式を zip 化した同一オリジン資産。

## 出所

- basedpyright 1.40.2 の npm パッケージ
  （`https://registry.npmjs.org/basedpyright/-/basedpyright-1.40.2.tgz`）の
  `package/dist/typeshed-fallback/` 配下だけを取り出したもの。
- typeshed 本体の commit は zip 内 `commit.txt` に収録
  （この版は `289e5d3568961c8bcd33d01eef5b7ec5e1ad33ad`）。
- 中身: 5410 ファイル、展開後 13,508,100 バイト。
- zip: 4,137,831 バイト、
  SHA-256 `20b06ee109bce2597c230ea98a35578f31f3aa9f03e54c75d87b24fdd2622195`。

## ライセンス

typeshed のライセンス文は zip 内 `LICENSE` に収録（Apache License 2.0）。
再配布時はこの `LICENSE` を含めたままにすること。

## 用途

- basedpyright の定義ジャンプ先 `/typeshed-fallback/...` のスタブ供給
  （従来は jsDelivr からファイル単位で取得していた）。
- 同一オリジン資産として置くことで、オフライン起動用キャッシュの
  一括ダウンロード対象に含める。

## 再生成手順

リポジトリルートで次を実行する。npm registry から tarball を取得し、
`public/typeshed/<version>/typeshed-fallback.zip` を決定的に書き出す
（相対パスでソート、ディレクトリエントリなし、固定タイムスタンプ、
deflate 圧縮レベル 9）。完了時にファイル数・展開後サイズ・zip サイズ・
SHA-256 を表示する。同じ入力・同じ実行環境では再実行で同一 SHA-256 になる。

```sh
python3 scripts/build-typeshed-zip.py 1.40.2
```

ローカルに tarball がある場合は取得を省略できる（version はファイル名
`basedpyright-<version>.tgz` から推定する）。

```sh
python3 scripts/build-typeshed-zip.py --tarball /path/to/basedpyright-1.40.2.tgz
```

バージョンを更新するときは、新しいバージョンでスクリプトを実行して
`public/typeshed/<新バージョン>/` を作り、あわせて `src/core/toolchain.ts` の
`PYRIGHT_VERSION` の pin も同じバージョンへ更新すること（LSP Worker と
typeshed スタブ供給でバージョンを揃えるため）。この README も新バージョンの
ディレクトリへ合わせて更新する。
