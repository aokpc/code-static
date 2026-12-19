#!/usr/bin/env python3
"""avfs 同梱ファイル zip を生成する。

対象は従来 JS が ?raw で取り込んで FS へ供給していたファイル群:
- src/avfs/guest/            -> guest/            （C guest スタブ）
- src/avfs/display/python-shim/ の .py / .pyi -> python-shim/
  （Python シムとその型スタブ。bridge.js は JS 実装のため対象外）
- src/sample-workspace/      -> sample-workspace/ （初期 FS シード）

public/avfs-files/code-static-avfs-files-<version>.zip へ決定的に
まとめ、manifest.json（version とファイルごとの bytes / sha256）を
同梱する。生成後は src/core/avfs-files-core.js の bytes / sha256 を
表示値へ更新すること。内容を変えたら VERSION も上げること
（実 FS 側の展開済み判定は version + zip sha256 で行う）。
"""
import hashlib
import json
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERSION = "1.2.16"
OUT = ROOT / "public" / "avfs-files" / f"code-static-avfs-files-{VERSION}.zip"

SOURCES = [
    ("guest", ROOT / "src" / "avfs" / "guest", None),
    ("python-shim", ROOT / "src" / "avfs" / "display" / "python-shim",
     (".py", ".pyi")),
    ("sample-workspace", ROOT / "src" / "sample-workspace", None),
]


def collect():
    files = []
    for arc_root, src, suffix in SOURCES:
        for path in sorted(src.rglob("*")):
            if not path.is_file() or "__pycache__" in path.parts:
                continue
            if suffix is not None and path.suffix not in suffix:
                continue
            rel = path.relative_to(src).as_posix()
            files.append((f"{arc_root}/{rel}", path.read_bytes()))
    return files


def main() -> None:
    files = collect()
    manifest = {
        "version": VERSION,
        "files": {
            name: {
                "bytes": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
            }
            for name, data in files
        },
    }
    entries = files + [
        ("manifest.json",
         json.dumps(manifest, indent=2, sort_keys=True).encode() + b"\n")
    ]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED,
                         compresslevel=9) as zf:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=(2026, 12, 18, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, data)
    data = OUT.read_bytes()
    total = sum(len(d) for _, d in files)
    print(f"{OUT.relative_to(ROOT)}: {len(files)} files, "
          f"uncompressed {total} bytes")
    print(f"bytes = {len(data)}")
    print(f"sha256 = {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main()
