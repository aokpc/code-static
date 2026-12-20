#!/usr/bin/env python3
"""wcount-wasm（Architecture: wasm32）の .deb 生成スクリプト。

src/wcount.c を clang --target=wasm32-wasip1 -nostdlib
-ffreestanding でコンパイルし（libc / wasi sysroot 不要。
-ffreestanding が無いと stdint.h がホスト libc ヘッダを
引きに行く。preview1 直接 import の
freestanding C）、マニフェストと一緒に .deb へ固める。
.deb は ar + tar.gz をこのスクリプトで直接書くため dpkg-deb は
不要（python3 + clang のみ）。全ファイルの mtime は
SOURCE_DATE_EPOCH（未指定時は 0）に固定し、同一入力からは
同一 SHA-256 になる。

使い方:
  python3 build.py            # wcount-wasm_1.0_wasm32.deb を生成
  CLANG=/path/to/clang python3 build.py

wasi-sdk の clang や emcc で作る場合は、_start を持つ command
モデルで import が wasi_snapshot_preview1 のみになる形にし、
生成した .wasm を usr/bin/wcount.wasm として同じレイアウトで
固めればよい（形式の詳細は ../../README.md）。
"""

import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACKAGE = "wcount-wasm"
VERSION = "1.0"
ARCHITECTURE = "wasm32"
OUTPUT = HERE / f"{PACKAGE}_{VERSION}_{ARCHITECTURE}.deb"
EPOCH = int(os.environ.get("SOURCE_DATE_EPOCH", "0"))

MANIFEST = {
    "commands": [
        {
            "name": "wcount",
            "kind": "wasi",
            "entry": "/usr/bin/wcount.wasm",
            "argv0": "/usr/bin/wcount",
            "env": {"WCOUNT_LABEL": "wasm32-example"},
        }
    ]
}

COPYRIGHT = """Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/
Upstream-Name: wcount-wasm
Source: code-static repository, deb-wasm-em/examples/wcount-wasm/

Files: *
Copyright: code-static contributors
License: MIT

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
"""


def build_wasm() -> bytes:
    clang = os.environ.get("CLANG") or shutil.which("clang")
    if not clang:
        sys.exit("clang not found (set CLANG=/path/to/clang)")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "wcount.wasm"
        cmd = [
            clang,
            "--target=wasm32-wasip1",
            "-O2",
            "-nostdlib",
            "-ffreestanding",
            "-Wl,--no-entry",
            "-Wl,--export=_start",
            "-Wl,--strip-all",
            "-o",
            str(out),
            str(HERE / "src" / "wcount.c"),
        ]
        print("+", " ".join(cmd))
        subprocess.run(cmd, check=True)
        return out.read_bytes()


def make_tar_gz(files: list[tuple[str, bytes, int]]) -> bytes:
    """(path, data, mode) の一覧から再現可能な tar.gz を作る。"""
    tar_buf = io.BytesIO()
    with tarfile.open(fileobj=tar_buf, mode="w", format=tarfile.USTAR_FORMAT) as tar:
        dirs = set()
        for path, _data, _mode in files:
            parts = path.split("/")[:-1]
            for i in range(1, len(parts) + 1):
                dirs.add("/".join(parts[:i]))
        for dir_path in sorted(dirs):
            info = tarfile.TarInfo(dir_path + "/")
            info.type = tarfile.DIRTYPE
            info.mode = 0o755
            info.mtime = EPOCH
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            tar.addfile(info)
        for path, data, mode in files:
            info = tarfile.TarInfo(path)
            info.size = len(data)
            info.mode = mode
            info.mtime = EPOCH
            info.uid = info.gid = 0
            info.uname = info.gname = "root"
            tar.addfile(info, io.BytesIO(data))
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=EPOCH,
                       compresslevel=9) as gz:
        gz.write(tar_buf.getvalue())
    return out.getvalue()


def ar_member(name: str, data: bytes) -> bytes:
    header = (
        f"{name:<16}{EPOCH:<12}{0:<6}{0:<6}{0o100644:<8o}{len(data):<10}`\n"
    ).encode()
    assert len(header) == 60, header
    return header + data + (b"\n" if len(data) % 2 else b"")


def main() -> None:
    wasm = build_wasm()
    if wasm[:4] != b"\x00asm":
        sys.exit("compiled output is not a wasm module")
    manifest = (json.dumps(MANIFEST, indent=2) + "\n").encode()
    copyright_bytes = COPYRIGHT.encode()
    installed_size = max(
        1, (len(wasm) + len(manifest) + len(copyright_bytes) + 1023) // 1024
    )
    control = (
        f"Package: {PACKAGE}\n"
        f"Version: {VERSION}\n"
        f"Architecture: {ARCHITECTURE}\n"
        "Maintainer: code-static\n"
        f"Installed-Size: {installed_size}\n"
        "Description: wcount, a tiny WASI example command for code-static\n"
        " Counts lines, words and bytes of files or stdin (wc-like).\n"
        " Pure WASI (wasm32) package: a single .wasm declared by a\n"
        " code-static command manifest.\n"
    ).encode()
    data_tar = make_tar_gz([
        ("usr/bin/wcount.wasm", wasm, 0o755),
        (f"usr/share/code-static/packages/{PACKAGE}.json", manifest, 0o644),
        (f"usr/share/doc/{PACKAGE}/copyright", copyright_bytes, 0o644),
    ])
    control_tar = make_tar_gz([("control", control, 0o644)])
    deb = (
        b"!<arch>\n"
        + ar_member("debian-binary", b"2.0\n")
        + ar_member("control.tar.gz", control_tar)
        + ar_member("data.tar.gz", data_tar)
    )
    OUTPUT.write_bytes(deb)
    print(f"{OUTPUT.name}: {len(deb)} bytes")
    print(f"  wasm: {len(wasm)} bytes")
    print(f"  sha256: {hashlib.sha256(deb).hexdigest()}")


if __name__ == "__main__":
    main()
