#!/usr/bin/env python3
"""basedpyright 同梱 typeshed を zip 資産として生成する。

basedpyright の npm tarball から package/dist/typeshed-fallback/ 配下だけを
取り出し、public/typeshed/<version>/typeshed-fallback.zip へ決定的に
書き出す。同一オリジン資産として置くことで、定義ジャンプ用スタブ供給と
オフライン一括ダウンロードの対象にできるようにする。

使い方:
    python3 scripts/build-typeshed-zip.py [version]
    python3 scripts/build-typeshed-zip.py [version] --tarball <path>

version 省略時は既定値（DEFAULT_VERSION）。--tarball 省略時は
https://registry.npmjs.org/basedpyright/-/basedpyright-<version>.tgz
を取得する。--tarball 指定時はローカルの tarball を読み、version 省略時は
ファイル名 basedpyright-<version>.tgz から推定する（推定できなければ既定値）。

決定的出力: エントリは typeshed-fallback/ からの相対パスでソートし、
ディレクトリエントリは入れず、タイムスタンプ・外部属性・作成システム等の
メタデータは固定値にし、deflate 圧縮レベル 9 で書く。同じ入力 tarball と
同じ実行環境（zlib）では再実行で同一 SHA-256 になる。
バージョンを上げるときは src/core/toolchain.ts の PYRIGHT_VERSION の
pin も同じバージョンへ更新すること。
"""
import argparse
import hashlib
import io
import os
import pathlib
import re
import sys
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_VERSION = "1.40.2"
TARBALL_URL = "https://registry.npmjs.org/basedpyright/-/basedpyright-{version}.tgz"
PREFIX = "package/dist/typeshed-fallback/"
# zip の最小日時。入力 tarball の mtime 等に依存させない。
FIXED_DATE_TIME = (1980, 1, 1, 0, 0, 0)
VERSION_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z.+-]*$")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="basedpyright の typeshed-fallback を zip 化する")
    parser.add_argument("version", nargs="?", default=None,
                        help=f"basedpyright のバージョン（既定 {DEFAULT_VERSION}）")
    parser.add_argument("--tarball", type=pathlib.Path, default=None,
                        help="ローカルの basedpyright tarball（.tgz）パス。"
                             "省略時は npm registry から取得する")
    args = parser.parse_args()
    if args.version is None and args.tarball is not None:
        match = re.fullmatch(r"basedpyright-(.+)\.tgz", args.tarball.name)
        if match:
            args.version = match.group(1)
    if args.version is None:
        args.version = DEFAULT_VERSION
    if not VERSION_RE.fullmatch(args.version) or ".." in args.version:
        parser.error(f"不正なバージョン: {args.version!r}")
    return args


def load_tarball(args: argparse.Namespace) -> bytes:
    if args.tarball is not None:
        return args.tarball.read_bytes()
    url = TARBALL_URL.format(version=args.version)
    print(f"fetching {url}")
    request = urllib.request.Request(
        url, headers={"User-Agent": "code-static build-typeshed-zip"})
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.read()


def collect(tarball_bytes: bytes) -> list[tuple[str, bytes]]:
    """tarball から typeshed-fallback/ 配下の通常ファイルだけを取り出す。"""
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(tarball_bytes), mode="r:gz") as tar:
        for member in tar:
            name = member.name
            if not name.startswith(PREFIX):
                continue
            rel = name[len(PREFIX):]
            if member.isdir():
                continue
            if not member.isfile():
                raise SystemExit(
                    f"通常ファイルでないエントリが含まれています: {name}")
            parts = rel.split("/")
            if not rel or rel.startswith("/") or ".." in parts or "" in parts:
                raise SystemExit(f"不正な相対パスです: {name}")
            if rel in files:
                raise SystemExit(f"重複したエントリです: {name}")
            extracted = tar.extractfile(member)
            if extracted is None:
                raise SystemExit(f"読み出せないエントリです: {name}")
            data = extracted.read()
            if len(data) != member.size:
                raise SystemExit(f"サイズが一致しません: {name}")
            files[rel] = data
    if not files:
        raise SystemExit(f"{PREFIX} 配下にファイルがありません")
    # ライセンスと typeshed の出所（commit）が同梱されていることを保証する。
    for required in ("LICENSE", "commit.txt"):
        if required not in files:
            raise SystemExit(f"{PREFIX}{required} が tarball にありません")
    return sorted(files.items())


def write_zip(out: pathlib.Path, files: list[tuple[str, bytes]]) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    # 途中失敗で壊れた zip を残さないよう、一時ファイルへ書いてから置き換える。
    fd, tmp_name = tempfile.mkstemp(dir=out.parent, suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as raw:
            with zipfile.ZipFile(raw, "w", zipfile.ZIP_DEFLATED,
                                 compresslevel=9) as zf:
                zf.comment = b""
                for name, data in files:
                    info = zipfile.ZipInfo(name, date_time=FIXED_DATE_TIME)
                    info.compress_type = zipfile.ZIP_DEFLATED
                    info.create_system = 3  # Unix
                    info.external_attr = 0o644 << 16
                    info.internal_attr = 0
                    info.extra = b""
                    info.comment = b""
                    zf.writestr(info, data)
        os.replace(tmp_name, out)
    except BaseException:
        pathlib.Path(tmp_name).unlink(missing_ok=True)
        raise


def main() -> None:
    args = parse_args()
    files = collect(load_tarball(args))
    out = ROOT / "public" / "typeshed" / args.version / "typeshed-fallback.zip"
    write_zip(out, files)
    data = out.read_bytes()
    total = sum(len(d) for _, d in files)
    print(f"{out.relative_to(ROOT)}: {len(files)} files, "
          f"uncompressed {total} bytes")
    print(f"bytes = {len(data)}")
    print(f"sha256 = {hashlib.sha256(data).hexdigest()}")


if __name__ == "__main__":
    sys.exit(main())
