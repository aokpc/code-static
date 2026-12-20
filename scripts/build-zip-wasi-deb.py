#!/usr/bin/env python3
"""zip / unzip（WASI 版）入り .deb を生成する。

Architecture は wasm32（単体 .wasm、kind: wasi）。emscripten グルー
形式の wasm-em（uplatex-wasm）とは区別する。IDE 側は dpkg -i で
rootfs へ展開し、同梱マニフェスト
（usr/share/code-static/packages/zip-wasi.json）の宣言で
zip / unzip コマンドとして WASI runtime で実行する。

収録レイアウト:
- usr/bin/zip、usr/bin/unzip（同一 wasm バイナリ。argv[0] で振り分け）
- usr/share/code-static/packages/zip-wasi.json（マニフェスト）
- usr/share/doc/zip-wasi/{copyright,licenses/*}（ライセンス文）

ソースは deb-wasm-em/examples/zip-wasi/src/（zip-unzip.c 自作 +
miniz 3.1.0 vendoring。miniz の zip API は使わず deflate/inflate と
CRC-32 のみ）。ビルドには wasi-sdk 25.0 を使う。入手元:
https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz
SHA-256 を照合して ~/.cache/code-static/ へ展開し再利用する
（--wasi-sdk DIR / 環境変数 WASI_SDK で既存の wasi-sdk も指定可。
その場合は版の一致は保証しない）。

圧縮は gzip（xz は IDE 側で追加 CDN 取得が要るため）。再現性のため
全ファイルの mtime を固定し、SOURCE_DATE_EPOCH を渡して dpkg-deb で
固める。wasm 自体も同一ソース・同一 wasi-sdk からは同一バイト列に
なる（__FILE__ 等のパス埋め込みを避けるため相対パスでコンパイルし、
ビルドパスを -ffile-prefix-map で消す）。

使い方:
  python3 scripts/build-zip-wasi-deb.py [出力debパス]
  オプション: --wasi-sdk DIR --cache-dir DIR
既定の出力先は
deb-wasm-em/examples/zip-wasi/zip-wasi_1.0_wasm32.deb。
生成後は同ディレクトリの README.md のサイズ・SHA-256 を更新すること。
検証は deb-wasm-em/examples/zip-wasi/test/test.mjs（Node WASI）。
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

VERSION = "1.0"
PACKAGE = "zip-wasi"
ARCH = "wasm32"
# 再現ビルド用に固定するmtime（2023-11-14T22:13:20Z、uplatex-wasmと共通）
FIXED_MTIME = 1700000000

WASI_SDK_VERSION = "25.0"
WASI_SDK_TARBALL = f"wasi-sdk-{WASI_SDK_VERSION}-x86_64-linux.tar.gz"
WASI_SDK_URL = (
    "https://github.com/WebAssembly/wasi-sdk/releases/download/"
    f"wasi-sdk-25/{WASI_SDK_TARBALL}"
)
WASI_SDK_SHA256 = (
    "52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c"
)

MANIFEST = {
    "commands": [
        {"name": "zip", "kind": "wasi", "entry": "/usr/bin/zip"},
        {"name": "unzip", "kind": "wasi", "entry": "/usr/bin/unzip"},
    ],
    # 権限宣言フィールドは無い（権限モデルなし）
    "readonly": ["/usr/bin/zip", "/usr/bin/unzip"],
}

COPYRIGHT_SUMMARY = """\
zip-wasi: zip / unzip commands for code-static (WASI wasm32)

Components and their license texts (in licenses/ next to this file):
- zip-unzip.c (the zip container reader/writer and CLI):
  MIT, same as code-static itself. Source is in the code-static
  repository at deb-wasm-em/examples/zip-wasi/src/
- miniz 3.1.0 (deflate/inflate and CRC-32 only, statically linked):
  miniz-LICENSE (MIT)
- wasi-libc / musl libc (statically linked, from wasi-sdk 25.0):
  wasi-libc-LICENSE-MIT, wasi-libc-LICENSE-APACHE
  (Apache-2.0 WITH LLVM-exception), musl-COPYRIGHT (MIT)
- compiler-rt builtins (statically linked, from wasi-sdk 25.0):
  Apache-2.0 WITH LLVM-exception, same text as
  wasi-libc-LICENSE-APACHE
"""

# deb 内 licenses/ へ入れるファイル: {収録名: examples/zip-wasi 配下の相対パス}
LICENSE_FILES = {
    "miniz-LICENSE": "src/miniz/LICENSE",
    "wasi-libc-LICENSE-MIT": "licenses/wasi-libc-LICENSE-MIT.txt",
    "wasi-libc-LICENSE-APACHE": "licenses/wasi-libc-LICENSE-APACHE.txt",
    "musl-COPYRIGHT": "licenses/musl-COPYRIGHT.txt",
}

SOURCES = [
    "src/zip-unzip.c",
    "src/miniz/miniz.c",
    "src/miniz/miniz_tdef.c",
    "src/miniz/miniz_tinfl.c",
]


def ensure_wasi_sdk(cache_dir):
    """wasi-sdk をキャッシュへ用意してそのルートを返す。"""
    sdk_root = os.path.join(
        cache_dir, f"wasi-sdk-{WASI_SDK_VERSION}-x86_64-linux")
    clang = os.path.join(sdk_root, "bin/clang")
    if os.path.isfile(clang):
        return sdk_root
    os.makedirs(cache_dir, exist_ok=True)
    tarball = os.path.join(cache_dir, WASI_SDK_TARBALL)
    if not os.path.isfile(tarball):
        print(f"downloading {WASI_SDK_URL}")
        with urllib.request.urlopen(WASI_SDK_URL) as response, \
                open(tarball + ".part", "wb") as f:
            shutil.copyfileobj(response, f)
        os.rename(tarball + ".part", tarball)
    with open(tarball, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    if digest != WASI_SDK_SHA256:
        raise SystemExit(
            f"wasi-sdk tarball sha256 mismatch: {digest} "
            f"(expected {WASI_SDK_SHA256}); delete {tarball} and retry")
    print(f"extracting {tarball}")
    with tarfile.open(tarball) as tar:
        # 所有者は引き継がない（root でなくても展開できるように）
        tar.extractall(cache_dir, filter="data")
    if not os.path.isfile(clang):
        raise SystemExit(f"clang not found after extract: {clang}")
    return sdk_root


def build_wasm(sdk_root, example_dir, out_wasm):
    clang = os.path.join(sdk_root, "bin/clang")
    cmd = [
        clang,
        "--target=wasm32-wasip1",
        "-O2",
        "-s",
        "-Wall",
        "-Wextra",
        "-DMINIZ_NO_ARCHIVE_APIS",
        "-DMINIZ_NO_ZLIB_APIS",
        # ビルド環境の絶対パスを wasm に残さない
        f"-ffile-prefix-map={example_dir}=.",
        "-o", out_wasm,
        *SOURCES,
    ]
    print("+", " ".join(cmd))
    subprocess.run(cmd, check=True, cwd=example_dir)


def main():
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    example_dir = os.path.join(repo, "deb-wasm-em", "examples", PACKAGE)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", default=os.path.join(
        example_dir, f"{PACKAGE}_{VERSION}_{ARCH}.deb"))
    parser.add_argument(
        "--wasi-sdk", default=os.environ.get("WASI_SDK"),
        help="既存の wasi-sdk ルート（省略時はピン留め版を取得）")
    parser.add_argument(
        "--cache-dir",
        default=os.path.expanduser("~/.cache/code-static"),
        help="wasi-sdk の取得・展開先キャッシュ")
    args = parser.parse_args()
    out = os.path.abspath(args.output)

    for rel in SOURCES + list(LICENSE_FILES.values()):
        if not os.path.isfile(os.path.join(example_dir, rel)):
            raise SystemExit(f"missing source file: {example_dir}/{rel}")

    sdk_root = args.wasi_sdk or ensure_wasi_sdk(args.cache_dir)
    if not os.path.isfile(os.path.join(sdk_root, "bin/clang")):
        raise SystemExit(f"wasi-sdk clang not found: {sdk_root}/bin/clang")

    with tempfile.TemporaryDirectory() as tmp:
        wasm = os.path.join(tmp, "zip-unzip.wasm")
        build_wasm(sdk_root, example_dir, wasm)
        with open(wasm, "rb") as f:
            magic = f.read(4)
        if magic != b"\0asm":
            raise SystemExit("built file is not a wasm module")

        root = os.path.join(tmp, "pkg")
        bin_dir = os.path.join(root, "usr/bin")
        os.makedirs(bin_dir)
        for name in ("zip", "unzip"):
            shutil.copyfile(wasm, os.path.join(bin_dir, name))
        manifest_dir = os.path.join(root, "usr/share/code-static/packages")
        os.makedirs(manifest_dir)
        with open(os.path.join(manifest_dir, f"{PACKAGE}.json"), "w") as f:
            json.dump(MANIFEST, f, indent=2, ensure_ascii=False)
            f.write("\n")
        doc_dir = os.path.join(root, f"usr/share/doc/{PACKAGE}")
        os.makedirs(os.path.join(doc_dir, "licenses"))
        with open(os.path.join(doc_dir, "copyright"), "w") as f:
            f.write(COPYRIGHT_SUMMARY)
        for name, rel in sorted(LICENSE_FILES.items()):
            shutil.copyfile(os.path.join(example_dir, rel),
                            os.path.join(doc_dir, "licenses", name))

        # 権限・mtimeを揃える（再現ビルド）
        total_bytes = 0
        file_count = 0
        for dirpath, _dirnames, filenames in os.walk(root):
            os.chmod(dirpath, 0o755)
            os.utime(dirpath, (FIXED_MTIME, FIXED_MTIME))
            for name in filenames:
                path = os.path.join(dirpath, name)
                executable = os.path.dirname(path) == bin_dir
                os.chmod(path, 0o755 if executable else 0o644)
                os.utime(path, (FIXED_MTIME, FIXED_MTIME))
                total_bytes += os.path.getsize(path)
                file_count += 1

        # マニフェスト宣言と実体の対応を固める前に検査する
        for command in MANIFEST["commands"]:
            rel = command["entry"].lstrip("/")
            if not os.path.isfile(os.path.join(root, rel)):
                raise SystemExit(f"manifest entry missing: {rel}")

        os.makedirs(os.path.join(root, "DEBIAN"))
        os.chmod(os.path.join(root, "DEBIAN"), 0o755)
        os.utime(os.path.join(root, "DEBIAN"), (FIXED_MTIME, FIXED_MTIME))
        with open(os.path.join(root, "DEBIAN/control"), "w") as f:
            f.write(
                f"Package: {PACKAGE}\n"
                f"Version: {VERSION}\n"
                f"Architecture: {ARCH}\n"
                "Maintainer: code-static\n"
                f"Installed-Size: {total_bytes // 1024}\n"
                "Description: zip and unzip commands (WASI wasm32) "
                "for code-static\n"
            )
        os.utime(os.path.join(root, "DEBIAN/control"),
                 (FIXED_MTIME, FIXED_MTIME))
        os.makedirs(os.path.dirname(out), exist_ok=True)
        env = dict(os.environ, SOURCE_DATE_EPOCH=str(FIXED_MTIME))
        subprocess.run(
            ["dpkg-deb", "--build", "--root-owner-group",
             "-Zgzip", "-z9", root, out],
            check=True, env=env,
        )

    size = os.path.getsize(out)
    with open(out, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    print(f"built: {out}")
    print(f"  files={file_count} installed={total_bytes} bytes")
    print(f"  deb={size} bytes ({size / 1024:.1f} KiB) sha256={digest}")


if __name__ == "__main__":
    sys.exit(main())
