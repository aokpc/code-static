#!/usr/bin/env python3
"""nano / find / tar / zip / unzip / vi(vim-tiny) / make を単一debへ統合する。

Debian stable (amd64) の Packages 索引から依存閉包を解決し、各debの
SHA-256 を索引と照合してから展開・マージする。初期FSへの組み込みは
しない（組み込むかは別途検討）。成果物は dpkg -i でそのまま入る。

除外するもの:
- libc6 / libgcc-s1: 同梱glibc・libgcc資産で満たされる
  （src/deb/deb.ts の BUNDLED_PACKAGES と同じ判断。libc6の補助
  ライブラリが要る場合は別途 apt install libc6）
- gcc-14-base: ドキュメントのみ
- locale / man / info / lintian / bug / icons / applications /
  doc-base、doc配下のcopyright以外

vi / vim は alternatives の maintainer script が作るリンクのため、
ここで vim.tiny へのシンボリックリンクを明示的に張る。

圧縮は gzip。xz は IDE 側で xz-decompress の CDN 取得が要り、
取得失敗時に dpkg -i が止まるため（2026-12-18 実測 HTTP 504）。

使い方: python3 scripts/build-cli-tools-deb.py [出力debパス]
"""
import gzip
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request

MIRROR = "https://deb.debian.org/debian"
ROOTS = ["nano", "findutils", "tar", "zip", "unzip", "vim-tiny", "make"]
EXCLUDE = {"libc6", "libgcc-s1", "gcc-14-base"}
TRIM_DIRS = [
    "usr/share/locale", "usr/share/man", "usr/share/info",
    "usr/share/lintian", "usr/share/bug", "usr/share/icons",
    "usr/share/applications", "usr/share/doc-base",
]


def fetch(url):
    with urllib.request.urlopen(url) as r:
        return r.read()


def parse_index(data):
    pkgs, cur = {}, {}
    for line in gzip.decompress(data).decode("utf-8", "replace").splitlines():
        if not line:
            if "Package" in cur:
                pkgs[cur["Package"]] = dict(cur)
            cur = {}
        elif line[0] != " ":
            k, _, v = line.partition(": ")
            cur[k] = v
    if "Package" in cur:
        pkgs[cur["Package"]] = dict(cur)
    return pkgs


def closure(pkgs, roots):
    provides = {}
    for name, p in pkgs.items():
        for v in p.get("Provides", "").split(","):
            v = v.strip().split(" ")[0]
            if v:
                provides.setdefault(v, []).append(name)

    def resolve(name):
        name = re.sub(r"\s*\(.*\)$", "", name).split(":")[0].strip()
        if name in pkgs:
            return name
        if name in provides:
            return sorted(provides[name], key=lambda x: (len(x), x))[0]
        return None

    seen, queue = {}, list(roots)
    while queue:
        name = queue.pop()
        if name in seen or name not in pkgs:
            continue
        seen[name] = pkgs[name]
        for field in ("Depends", "Pre-Depends"):
            for part in pkgs[name].get(field, "").split(","):
                for alt in part.split("|"):
                    chosen = resolve(alt)
                    if chosen:
                        queue.append(chosen)
                        break
    return seen


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "browser-ide-cli-tools.deb"
    pkgs = parse_index(fetch(f"{MIRROR}/dists/stable/main/binary-amd64/Packages.gz"))
    seen = closure(pkgs, ROOTS)
    total = sum(int(p["Size"]) for p in seen.values())
    print(f"closure: {len(seen)} packages, {total} bytes")
    for name in sorted(seen):
        print(f"  {name} {seen[name]['Version']} {seen[name]['Size']}")

    with tempfile.TemporaryDirectory() as tmp:
        root = os.path.join(tmp, "root")
        os.makedirs(root)
        for name in sorted(seen):
            if name in EXCLUDE:
                print(f"exclude: {name}")
                continue
            p = seen[name]
            data = fetch(f"{MIRROR}/{p['Filename']}")
            if hashlib.sha256(data).hexdigest() != p["SHA256"]:
                raise SystemExit(f"SHA-256 mismatch: {name}")
            deb = os.path.join(tmp, f"{name}.deb")
            with open(deb, "wb") as f:
                f.write(data)
            subprocess.run(["dpkg-deb", "-x", deb, root], check=True)

        for link in ("vi", "vim"):
            path = os.path.join(root, "usr/bin", link)
            if os.path.lexists(path):
                os.remove(path)
            os.symlink("vim.tiny", path)
        for d in TRIM_DIRS:
            shutil.rmtree(os.path.join(root, d), ignore_errors=True)
        doc = os.path.join(root, "usr/share/doc")
        for dirpath, _dirs, files in os.walk(doc):
            for f in files:
                if f != "copyright":
                    os.remove(os.path.join(dirpath, f))

        pkg = os.path.join(tmp, "pkg")
        shutil.copytree(root, pkg, symlinks=True)
        os.makedirs(os.path.join(pkg, "DEBIAN"))
        os.chmod(pkg, 0o755)
        os.chmod(os.path.join(pkg, "DEBIAN"), 0o755)
        with open(os.path.join(pkg, "DEBIAN/control"), "w") as f:
            f.write(
                "Package: browser-ide-cli-tools\n"
                "Version: 1.1+debian13\n"
                "Architecture: amd64\n"
                "Maintainer: browser-ide\n"
                "Description: nano find tar zip unzip vi/vim make with "
                "dependencies merged from Debian 13\n"
            )
        subprocess.run(
            ["dpkg-deb", "--build", "-Zgzip", pkg, os.path.abspath(out)],
            check=True,
        )
    size = os.path.getsize(out)
    digest = hashlib.sha256(open(out, "rb").read()).hexdigest()
    print(f"built: {out} {size} bytes sha256={digest}")


if __name__ == "__main__":
    main()
