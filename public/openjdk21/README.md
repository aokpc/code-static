# OpenJDK 21 (Emscripten) prelinked runtime

Java 実行（async-vfs 移行第6段階）の資産。Java 初回実行時に
遅延取得し、SHA-256 照合してから使う（定義は
`src/core/toolchain.ts` の `JAVA_ASSETS`）。

## 出所

- emscripten-forge 4x チャネル `openjdk21` 21.0.10 build1
  （`openjdk21-21.0.10-h6887a1b_1.tar.bz2`、2026-11-03 ビルド、
  パッケージ SHA-256
  `765a6267cc29e3d5e5256c6cbba57d4489df72ef51e175c4ce8eab7d925c864c`）
  の `share/openjdk21-wasm/` から、実行に必要な4ファイル
  （`openjdk21.js` / `openjdk21.wasm` / `openjdk21-jre.json` /
  `openjdk21-jre.data.gz`、計約66.5MB）のみを移管した。
  jre.data.gz は Cloudflare Pages の 25MiB/ファイル制限のため
  20MB×3（`.part00`〜`.part02`）に分割配置し、取得時に結合する。
- 個別ファイルの CDN 配信が無く、conda パッケージ（125MB、
  再リンク用静的ライブラリ込み）から取得するしかないため、
  blink fork と同じ例外として同一オリジンに置く。
  CDN 配信へ移す場合の差し替え点は `src/shell/avfs-engine.ts` の
  `javaAssetUrl()` と `src/core/toolchain.ts` の定義。
- 上流: OpenJDK jdk21u 21.0.10（Zero）＋ emscripten-forge の
  パッチ（emscripten OS port / XToolkit 等）。
  ソースは https://github.com/openjdk/jdk21u と
  https://github.com/emscripten-forge/recipes （emscripten-4x
  ブランチ、`recipes/recipes_emscripten/openjdk21`）から入手できる。

## ライセンス

`GPL-2.0-only WITH Classpath-exception-2.0 AND MIT AND Bitstream-Vera`。
ライセンス文は `licenses/` 配下
（`LICENSE` / `ASSEMBLY_EXCEPTION` / `kit/LICENSE` /
`kit/LICENSE-DejaVu` / `kit/LICENSE-coi-serviceworker`）。
