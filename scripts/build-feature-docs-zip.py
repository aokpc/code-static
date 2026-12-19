#!/usr/bin/env python3
"""追加実装機能ドキュメント zip を生成する。

docs/features/ 配下の md を決定的な zip にまとめ、
public/feature-docs/code-static-feature-docs-<version>.zip へ置く。
生成後、src/core/initial-files-core.js の bytes / sha256 を
更新すること（このスクリプトが値を表示する）。
内容を変えたら VERSION も上げること（初期ファイル機構の
世代 `since` と合わせて、既存プロファイルへ一度だけ届く）。
"""
import hashlib
import pathlib
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERSION = "1.0.0"
SRC = ROOT / "docs" / "features"
OUT = ROOT / "public" / "feature-docs" / f"code-static-feature-docs-{VERSION}.zip"


def main() -> None:
    files = sorted(p for p in SRC.rglob("*.md") if p.is_file())
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            rel = path.relative_to(SRC).as_posix()
            info = zipfile.ZipInfo(rel, date_time=(2026, 12, 18, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, path.read_bytes())
    data = OUT.read_bytes()
    print(f"{OUT.relative_to(ROOT)}: {len(files)} files")
    print(f"bytes = {len(data)}")
    print(f"sha256 = {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    main()
