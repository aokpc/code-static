#!/usr/bin/env python3
"""uplatex-wasm 追加 texmf パッケージ .deb を生成する。

本体 uplatex-wasm（wasm-em、コマンド＋texmf一式）とは分けた、
コマンドを含まないファイル展開のみの .deb。不足パッケージの追加は
本体へ取り込まず、この追加パッケージへ累積して版を上げる
（理由は deb-wasm-em/README.md の「追加 texmf パッケージ」参照）。

- Architecture: all（wasm・グルーJS・マニフェストを含まないため、
  導入時の信頼確認は出ない）
- Depends: uplatex-wasm（IDE の dpkg は依存不足を警告するのみで
  自動取得はしない。本体を先に入れること）
- 配置先は TEXMFLOCAL（/usr/local/share/texmf）。本体 texmf
  （/usr/share/texlive 等）と所有ファイルが重ならないため、
  本体の更新（差分削除）で消えず、追加側のアンインストールでも
  本体は壊れない。TEXMFLOCAL は texmf.cnf で !! 指定
  （ls-R 必須）のため、ツリー直下に ls-R を同梱する。
  ls-R の所有者をこの1パッケージに限るため、追加分は
  パッケージを分けず本パッケージへ累積する
- TEXMFLOCAL は TEXMFDIST より先に検索されるため、同名ファイルは
  追加側が本体を上書きする（意図しない上書きに注意）

入力（既定はリポジトリの兄弟ディレクトリ。作業用成果物であり
リポジトリには含まれない）:
- ../uplatex-spike/stage（texlive-latex-recommended 等の展開ツリー）
- ../uplatex-texmf-expand/stage-extra（texlive-latex-extra 等の
  展開ツリー）
- ライセンス文: ../uplatex-spike/debs/*.deb、
  ../uplatex-texmf-expand/debs/*.deb の copyright

圧縮は gzip、mtime 固定＋SOURCE_DATE_EPOCH で再現ビルド
（本体スクリプトと同じ判断）。

使い方:
  python3 scripts/build-uplatex-texmf-extra-deb.py [出力debパス]
  オプション: --stage DIR --stage-extra DIR
              --debs-dir DIR --extra-debs-dir DIR
既定の出力先は
deb-wasm-em/examples/uplatex-wasm-texmf-extra/
uplatex-wasm-texmf-extra_1.0_all.deb。
生成後は同ディレクトリの README.md のサイズ・SHA-256 を
更新すること。
"""
import argparse
import hashlib
import io
import os
import shutil
import subprocess
import tarfile
import tempfile

VERSION = "1.0"
PACKAGE = "uplatex-wasm-texmf-extra"
ARCH = "all"
FIXED_MTIME = 1700000000

_TD = "usr/share/texlive/texmf-dist"
_LOCAL = "usr/local/share/texmf"

# 収録物: (取得元ツリー種別, texmf-dist 相対パス)
# 本体 1.1 に既にあるもの（needspace、xparse、kvoptions、
# etoolbox、xcolor、graphicx、tools 群等）は入れない。
CONTENTS = [
    # import（不足報告 2026-12-21）
    ("extra", "tex/latex/import"),
    # mdframed と依存（needspace/kvoptions/xparse/etoolbox/xcolor は本体）
    ("extra", "tex/latex/mdframed"),
    ("extra", "tex/latex/zref"),
    # pdfpages と依存（graphicx/ifthen/calc は本体。
    # pax は \includepdf の注釈取り込み用、count1to は任意依存）
    ("stage", "tex/latex/pdfpages"),
    ("stage", "tex/latex/eso-pic"),
    ("stage", "tex/latex/pdflscape"),
    # lscape.sty は本体 graphics に既存のため入れない
    # mathcolor.ltx は本体 color.sty が無条件に読み込むが本体に
    # 無い（mdframed 経由で color を読むと不足する）ため追加側で補う
    ("stage", "tex/latex/graphics/mathcolor.ltx"),
    ("stage", "tex/latex/ms/count1to.sty"),
    ("extra", "tex/latex/pax"),
]

COPYRIGHT_SUMMARY = """\
uplatex-wasm-texmf-extra: additional LaTeX packages for
uplatex-wasm (code-static), file-only .deb (Architecture: all)

Contents (TeX Live 2023, under /usr/local/share/texmf):
import, mdframed, zref, pdfpages, eso-pic, pdflscape,
count1to, pax, mathcolor.ltx. Each package is under its own license (mostly
LPPL), as stated in the .sty file headers. The Debian package
copyright files covering them are in licenses/ next to this
file: texlive-copyright (the bundle copyright shared by
texlive-latex-extra and texlive-latex-recommended).
"""


def deb_member(debs_dir, package_prefix, member):
    candidates = sorted(
        f for f in os.listdir(debs_dir)
        if f.startswith(package_prefix + "_") and f.endswith(".deb")
    )
    if not candidates:
        raise SystemExit(f"deb not found: {package_prefix}_*.deb in {debs_dir}")
    deb = os.path.join(debs_dir, candidates[-1])
    data = subprocess.run(
        ["dpkg-deb", "--fsys-tarfile", deb], check=True, capture_output=True
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        extracted = tar.extractfile(member)
        if extracted is None:
            raise SystemExit(f"{member} not in {deb}")
        return extracted.read()


def write_ls_r(tree):
    """kpathsea の !! ツリー用 ls-R を生成する（本体スクリプトと同形式）。"""
    lines = ["% ls-R -- filename database for kpathsea; "
             "do not change this line.", ""]
    for dirpath, dirnames, filenames in os.walk(tree):
        dirnames.sort()
        filenames = sorted(filenames)
        rel_dir = os.path.relpath(dirpath, tree)
        lines.append("./" + ("" if rel_dir == "." else rel_dir) + ":")
        lines.extend(dirnames)
        lines.extend(
            name for name in filenames
            if not (rel_dir == "." and name == "ls-R"))
        lines.append("")
    with open(os.path.join(tree, "ls-R"), "w", encoding="utf-8") as f:
        f.write("\n".join(lines))


def main():
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parent = os.path.dirname(repo)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", default=os.path.join(
        repo, "deb-wasm-em", "examples", PACKAGE,
        f"{PACKAGE}_{VERSION}_{ARCH}.deb"))
    parser.add_argument("--stage", default=os.path.join(
        parent, "uplatex-spike", "stage"))
    parser.add_argument("--stage-extra", default=os.path.join(
        parent, "uplatex-texmf-expand", "stage-extra"))
    parser.add_argument("--debs-dir", default=os.path.join(
        parent, "uplatex-spike", "debs"))
    parser.add_argument("--extra-debs-dir", default=os.path.join(
        parent, "uplatex-texmf-expand", "debs"))
    args = parser.parse_args()
    out = os.path.abspath(args.output)
    sources = {"stage": args.stage, "extra": args.stage_extra}

    # latex-extra / latex-recommended の copyright は同一の
    # バンドル条文のため1件だけ入れる
    licenses = {
        "texlive-copyright": deb_member(
            args.extra_debs_dir, "texlive-latex-extra",
            "./usr/share/doc/texlive-latex-extra/copyright"),
    }

    with tempfile.TemporaryDirectory() as tmp:
        root = os.path.join(tmp, "pkg")
        local_tree = os.path.join(root, _LOCAL)
        for kind, rel in CONTENTS:
            src = os.path.join(sources[kind], _TD, rel)
            dst = os.path.join(local_tree, rel)
            if not os.path.exists(src):
                raise SystemExit(f"missing: {src}")
            if os.path.isdir(src):
                shutil.copytree(src, dst, symlinks=True)
            else:
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copyfile(src, dst)
        write_ls_r(local_tree)

        doc_dir = os.path.join(root, f"usr/share/doc/{PACKAGE}")
        os.makedirs(os.path.join(doc_dir, "licenses"))
        with open(os.path.join(doc_dir, "copyright"), "w") as f:
            f.write(COPYRIGHT_SUMMARY)
        for name, data in sorted(licenses.items()):
            with open(os.path.join(doc_dir, "licenses", name), "wb") as f:
                f.write(data)

        total_bytes = 0
        file_count = 0
        for dirpath, dirnames, filenames in os.walk(root):
            os.chmod(dirpath, 0o755)
            os.utime(dirpath, (FIXED_MTIME, FIXED_MTIME))
            for name in filenames:
                path = os.path.join(dirpath, name)
                if os.path.islink(path):
                    continue
                os.chmod(path, 0o644)
                os.utime(path, (FIXED_MTIME, FIXED_MTIME))
                total_bytes += os.path.getsize(path)
                file_count += 1

        os.makedirs(os.path.join(root, "DEBIAN"))
        os.chmod(os.path.join(root, "DEBIAN"), 0o755)
        os.utime(os.path.join(root, "DEBIAN"),
                 (FIXED_MTIME, FIXED_MTIME))
        with open(os.path.join(root, "DEBIAN/control"), "w") as f:
            f.write(
                f"Package: {PACKAGE}\n"
                f"Version: {VERSION}\n"
                f"Architecture: {ARCH}\n"
                "Maintainer: code-static\n"
                "Depends: uplatex-wasm\n"
                f"Installed-Size: {total_bytes // 1024}\n"
                "Description: additional LaTeX packages (import, "
                "mdframed, pdfpages and dependencies) for "
                "uplatex-wasm in code-static; file-only package "
                "installed under /usr/local/share/texmf "
                "(TEXMFLOCAL)\n"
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
    main()
