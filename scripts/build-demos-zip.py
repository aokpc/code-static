#!/usr/bin/env python3
"""デモプログラム群 zip を生成する。

demos/ 配下（事前コンパイル済み ELF バイナリ含む）を決定的な zip に
まとめ、public/demos/browser-ide-demos-<version>.zip へ置く。
生成後、src/core/toolchain.ts の DEMOS_ZIP_BYTES / DEMOS_ZIP_SHA256 を
更新すること（このスクリプトが値を表示する）。

ELF バイナリの再ビルドは各ソース冒頭の手順を参照
（gcc -static。Wayland は直接プロトコル実装のため libwayland 不要）。
"""
import hashlib
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERSION = "1.0.0"
SRC = ROOT / "demos"
OUT = ROOT / "public" / "demos" / f"browser-ide-demos-{VERSION}.zip"


def main() -> None:
    files = sorted(
        p for p in SRC.rglob("*") if p.is_file() and "__pycache__" not in p.parts
    )
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            rel = path.relative_to(SRC).as_posix()
            info = zipfile.ZipInfo(rel, date_time=(2026, 12, 18, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
            info.external_attr = mode << 16
            zf.writestr(info, path.read_bytes())
    data = OUT.read_bytes()
    print(f"{OUT.relative_to(ROOT)}: {len(files)} files")
    print(f"DEMOS_ZIP_BYTES = {len(data)}")
    print(f"DEMOS_ZIP_SHA256 = {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main()
