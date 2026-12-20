#!/usr/bin/env python3
"""uplatex / dvipdfmx（euptex・dvipdfmx wasm）入り .deb を生成する。

Architecture は wasm-em（emscriptenグルーJS＋wasm。純WASI用の
wasm32 とは区別する）。IDE側は dpkg -i で rootfs へ展開し、
同梱マニフェスト（usr/share/code-static/packages/uplatex-wasm.json）
の宣言で uplatex / dvipdfmx コマンドとして実行する。

収録レイアウト:
- usr/bin/uplatex.js + uplatex.wasm（euptex生成物を改名）、
  usr/bin/dvipdfmx.js + dvipdfmx.wasm（グルーJS＋wasm組。
  コマンド名はマニフェストの name、argv0 は拡張子なしの
  /usr/bin/uplatex・/usr/bin/dvipdfmx）
- usr/share/texlive・usr/share/texmf・var/lib/texmf（texmf一式。
  uplatex.fmt 含む）
- usr/share/code-static/packages/uplatex-wasm.json（マニフェスト）
- usr/share/doc/uplatex-wasm/{copyright,licenses/*}（ライセンス文）

入力（既定はリポジトリの兄弟ディレクトリ。作業用成果物であり
リポジトリには含まれない）:
- tier1 texmfバンドル: ../uplatex-spike/bundle
  （usr/share/texlive・usr/share/texmf・var/lib/texmf のみ収録。
  usr/bin・usr/lib のELFは入れない）
- wasm生成物: ../euptex-wasm/build-wasm/{euptex,dvipdfmx}.{js,wasm}
  （MODULARIZE＋FS/callMain export 前提。生成手順は
  euptex-wasm の build-wasm-*.sh）
- ライセンス文の取得元: ../uplatex-spike/debs/*.deb（Debian/Ubuntu
  パッケージの copyright・LICENSE）、../euptex-wasm/tl-src
  （TeX Liveソースの COPYING / COPYRIGHT）、
  ../euptex-wasm/emsdk（Emscripten / musl のライセンス文）

バンドル生成時の変更:
- texmf.cnf: shell_escape = f（\\write18 全面無効。spawn権限なしと
  整合させる）、MKTEXPK / MKTEXMF / MKTEXTFM / MKTEXFMT /
  MKTEXTEX / MKOCP / MKOFM = 0（mktex* 外部実行の無効化）
- dvipdfmx.cfg: D 行（EPS→gs変換）を無効化（外部gsが無いため）

圧縮は gzip（xz は IDE 側で追加CDN取得が要るため。cli-toolsと
同じ判断）。再現性のため全ファイルのmtimeを固定し、
SOURCE_DATE_EPOCH を渡して dpkg-deb で固める（同一入力からは
同一SHA-256になることを確認済み。dpkg-deb の版が変わると
変わり得る）。

配布は初期ファイルに含めず、リポジトリ内
deb-wasm-em/examples/uplatex-wasm/ へ置き、利用者が GitHub から
手動ダウンロードして IDE へ持ち込み、archiveボタン / dpkg -i で
導入する（約20MBを全利用者・完了済みプロファイルへ世代配布
するには重く、任意JSを含むため明示取得が前提。public/ へ置くと
pages.dev へも配信されるため置かない。根拠の詳細は DESIGN.md）。
25MiB を超えたら生成を失敗させる（手動ダウンロードの大きさと
git履歴肥大の歯止め。意図的に超える場合は --allow-oversize）。

使い方:
  python3 scripts/build-uplatex-wasm-deb.py [出力debパス]
  オプション: --bundle DIR --wasm-dir DIR --debs-dir DIR
              --tl-src DIR --emsdk-dir DIR --allow-oversize
既定の出力先は
deb-wasm-em/examples/uplatex-wasm/uplatex-wasm_1.0_wasm-em.deb。
生成後は同ディレクトリの README.md のサイズ・SHA-256 を
更新すること。
"""
import argparse
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile

VERSION = "1.0"
PACKAGE = "uplatex-wasm"
ARCH = "wasm-em"
# 再現ビルド用に固定するmtime（2023-11-14T22:13:20Z）
FIXED_MTIME = 1700000000

MANIFEST = {
    "commands": [
        {
            "name": "uplatex",
            "kind": "emscripten",
            "entry": "/usr/bin/uplatex.js",
            "argv0": "/usr/bin/uplatex",
            "env": {},
        },
        {
            "name": "dvipdfmx",
            "kind": "emscripten",
            "entry": "/usr/bin/dvipdfmx.js",
            "argv0": "/usr/bin/dvipdfmx",
            "env": {},
        },
    ],
    # 権限宣言フィールドは無い（権限モデルなし。apt と同じ
    # フル権限で、グルーJSは任意コードとして動く）
    # /usr/bin 全体は他パッケージで変わるため、グルー組の
    # ファイル単位で宣言する
    "readonly": [
        "/usr/share/texlive",
        "/usr/share/texmf",
        "/var/lib/texmf",
        "/usr/bin/uplatex.js",
        "/usr/bin/uplatex.wasm",
        "/usr/bin/dvipdfmx.js",
        "/usr/bin/dvipdfmx.wasm",
    ],
}

# wasm生成物 -> 収録名（コマンド名に合わせる。wasm実体は
# entry の拡張子を .wasm に替えた同名ファイルとして解決される）
WASM_FILES = {
    "euptex.js": "uplatex.js",
    "euptex.wasm": "uplatex.wasm",
    "dvipdfmx.js": "dvipdfmx.js",
    "dvipdfmx.wasm": "dvipdfmx.wasm",
}

# kpathsea向け環境変数（euptex-wasm/run-node.cjs の検証済み構成）。
# 両コマンド共通のため各コマンドのenvへ展開する。
TEX_ENV = {
    "HOME": "/home/user",
    "TEXMFCNF": "/usr/share/texmf/web2c",
    "TEXMFROOT": "/usr/share/texlive",
    "TEXMFDEBIAN": "/usr/share/texmf",
    "TEXMFSYSVAR": "/var/lib/texmf",
    "TEXMFSYSCONFIG": "/etc/texmf",
    "TEXMFLOCAL": "/usr/local/share/texmf",
    "TEXMFHOME": "/home/user/texmf",
    "TEXMFVAR": "/home/user/.texlive2023/texmf-var",
    "TEXMFCONFIG": "/home/user/.texlive2023/texmf-config",
}
for command in MANIFEST["commands"]:
    command["env"] = dict(TEX_ENV)

COPYRIGHT_SUMMARY = """\
uplatex-wasm: uplatex / dvipdfmx for code-static (emscripten wasm)

Components and their license texts (in licenses/ next to this file):
- euptex (e-upTeX): euptex-COPYRIGHT (BSD-3-Clause)
- ptexenc: ptexenc-COPYRIGHT (BSD-3-Clause)
- dvipdfmx (dvipdfm-x): dvipdfmx-COPYING (GPL-2)
- kpathsea: kpathsea-COPYING.LESSERv2 (LGPL-2.1-or-later)
- libmd5 (web2c): libmd5-LICENSE (zlib-style, Aladdin Enterprises)
- libpng / zlib / libpaper (statically linked): *-copyright
  (zlib is the Emscripten ports build; the license text is the
  zlib license as carried by the Debian zlib1g package)
- Emscripten runtime (glue JS) and musl libc (in the wasm):
  emscripten-LICENSE (MIT / UIUC), musl-COPYRIGHT (MIT)
- texmf-dist contents (TeX Live 2023, tier1 subset):
  texlive-copyright, plus per-package terms in the files themselves
- jsclasses: jsclasses-LICENSE (BSD-3-Clause)
- platex base: platex-base-LICENSE (BSD-3-Clause)
- HaranoAji fonts (原ノ味): haranoaji-LICENSE (SIL OFL 1.1)
- Adobe CMap resources: adobe-cmap-LICENSE (BSD-3-Clause;
  also carried in each CMap file header)

Corresponding source for the GPL/LGPL parts (dvipdfmx, kpathsea)
is the TeX Live 2023 source (branch2023), not included in this
package.
"""


def deb_member(debs_dir, package_prefix, member):
    """debs_dir の <prefix>_*.deb から member（./usr/...）を取り出す。"""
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


def adobe_cmap_license(bundle):
    """バンドル内CMapファイルの %%Copyright ヘッダから条文を取り出す。"""
    cmap = os.path.join(
        bundle,
        "usr/share/texlive/texmf-dist/fonts/cmap/adobemapping"
        "/aj16/CMap/UniJIS-UTF16-H",
    )
    lines = []
    with open(cmap, encoding="utf-8", errors="replace") as f:
        for line in f:
            if line.startswith("%%Copyright:"):
                lines.append(line[len("%%Copyright:"):].strip())
            elif lines:
                break
    if not lines:
        raise SystemExit(f"no %%Copyright header in {cmap}")
    header = (
        "Adobe CMap resources (fonts/cmap/adobemapping) license,\n"
        "extracted from the header of UniJIS-UTF16-H:\n\n"
    )
    return (header + "\n".join(lines) + "\n").encode()


def libmd5_license(tl_src):
    """libmd5 は独立した条文ファイルが無いため md5.c 冒頭から取る。"""
    path = os.path.join(tl_src, "texk/web2c/libmd5/md5.c")
    with open(path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    match = re.match(r"/\*\n(.*?)\*/", text, flags=re.S)
    if not match or "Aladdin Enterprises" not in match.group(1):
        raise SystemExit(f"libmd5 license header not found in {path}")
    header = "libmd5 (texk/web2c/libmd5) license, from md5.c header:\n\n"
    return (header + match.group(1).rstrip() + "\n").encode()


def collect_licenses(bundle, debs_dir, tl_src, emsdk_dir):
    """ライセンス文を {ファイル名: bytes} で集める。"""
    def tl(rel):
        with open(os.path.join(tl_src, rel), "rb") as f:
            return f.read()

    def em(rel):
        with open(os.path.join(emsdk_dir, rel), "rb") as f:
            return f.read()

    licenses = {
        "euptex-COPYRIGHT": tl("texk/web2c/euptexdir/COPYRIGHT"),
        "ptexenc-COPYRIGHT": tl("texk/ptexenc/COPYRIGHT"),
        "dvipdfmx-COPYING": tl("texk/dvipdfm-x/COPYING"),
        "kpathsea-COPYING.LESSERv2": tl("texk/kpathsea/COPYING.LESSERv2"),
        "libmd5-LICENSE": libmd5_license(tl_src),
        "emscripten-LICENSE": em("upstream/emscripten/LICENSE"),
        "musl-COPYRIGHT": em(
            "upstream/emscripten/system/lib/libc/musl/COPYRIGHT"),
        "adobe-cmap-LICENSE": adobe_cmap_license(bundle),
        "haranoaji-LICENSE": gzip.decompress(deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/fonts/haranoaji/LICENSE.gz",
        )),
        "jsclasses-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/platex/jsclasses/LICENSE",
        ),
        "platex-base-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/platex/base/LICENSE",
        ),
        "texlive-copyright": deb_member(
            debs_dir, "texlive-base",
            "./usr/share/doc/texlive-base/copyright",
        ),
        "libpng-copyright": deb_member(
            debs_dir, "libpng16-16t64",
            "./usr/share/doc/libpng16-16t64/copyright",
        ),
        "zlib-copyright": deb_member(
            debs_dir, "zlib1g", "./usr/share/doc/zlib1g/copyright",
        ),
        "libpaper-copyright": deb_member(
            debs_dir, "libpaper1", "./usr/share/doc/libpaper1/copyright",
        ),
    }
    return licenses


def patch_texmf_cnf(path):
    """外部実行を無効化する（shell_escape・mktex*）。"""
    with open(path, encoding="utf-8", errors="replace") as f:
        text = f.read()
    text, n = re.subn(r"^shell_escape = p$", "shell_escape = f", text,
                      flags=re.M)
    if n != 1:
        raise SystemExit(f"shell_escape line not found in {path} (n={n})")
    for var in ("MKTEXTEX", "MKTEXPK", "MKTEXMF", "MKTEXTFM",
                "MKTEXFMT", "MKOCP", "MKOFM"):
        text, n = re.subn(rf"^%{var} = 0$", f"{var} = 0", text, flags=re.M)
        if n != 1:
            raise SystemExit(f"%{var} line not found in {path} (n={n})")
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


def patch_dvipdfmx_cfg(path):
    """EPS→gs変換（D行）を無効化する。"""
    with open(path, encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines(keepends=True)
    patched = 0
    for i, line in enumerate(lines):
        if re.match(r'^D\s+"gs ', line):
            lines[i] = (
                "%D (disabled in uplatex-wasm: no external gs) "
                + line[2:]
            )
            patched += 1
    if patched != 1:
        raise SystemExit(f"gs D line not found in {path} (n={patched})")
    with open(path, "w", encoding="utf-8") as f:
        f.writelines(lines)


def main():
    repo = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    parent = os.path.dirname(repo)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", nargs="?", default=os.path.join(
        repo, "deb-wasm-em", "examples", "uplatex-wasm",
        f"{PACKAGE}_{VERSION}_{ARCH}.deb"))
    parser.add_argument("--bundle", default=os.path.join(
        parent, "uplatex-spike", "bundle"))
    parser.add_argument("--wasm-dir", default=os.path.join(
        parent, "euptex-wasm", "build-wasm"))
    parser.add_argument("--debs-dir", default=os.path.join(
        parent, "uplatex-spike", "debs"))
    parser.add_argument("--tl-src", default=os.path.join(
        parent, "euptex-wasm", "tl-src"))
    parser.add_argument("--emsdk-dir", default=os.path.join(
        parent, "euptex-wasm", "emsdk"))
    parser.add_argument("--allow-oversize", action="store_true",
                        help="25MiB 超でも生成する")
    args = parser.parse_args()
    out = os.path.abspath(args.output)

    for name in WASM_FILES:
        if not os.path.isfile(os.path.join(args.wasm_dir, name)):
            raise SystemExit(f"missing wasm artifact: {args.wasm_dir}/{name}")
    # グルーは MODULARIZE + FS/callMain/ENV export 前提（実行系の
    # 要求。ENV が無いとマニフェスト env が届かない）。
    # 違う形の生成物を黙って固めない
    for name in ("euptex.js", "dvipdfmx.js"):
        with open(os.path.join(args.wasm_dir, name), "rb") as f:
            glue = f.read()
        if b"callMain" not in glue or b"ENV" not in glue:
            raise SystemExit(
                f"{name}: callMain/ENV export not found "
                "(MODULARIZE build with "
                "-sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV expected)")
    for rel in ("usr/share/texlive", "usr/share/texmf", "var/lib/texmf"):
        if not os.path.isdir(os.path.join(args.bundle, rel)):
            raise SystemExit(f"missing bundle tree: {args.bundle}/{rel}")
    # 事前生成 fmt が無いと組版できない（maintainer script は無い）
    fmt = os.path.join(
        args.bundle, "var/lib/texmf/web2c/euptex/uplatex.fmt")
    if not os.path.isfile(fmt):
        raise SystemExit(f"missing prebuilt format: {fmt}")

    licenses = collect_licenses(
        args.bundle, args.debs_dir, args.tl_src, args.emsdk_dir)

    with tempfile.TemporaryDirectory() as tmp:
        root = os.path.join(tmp, "pkg")
        # texmf一式（ELFの usr/bin・usr/lib は入れない）
        for rel in ("usr/share/texlive", "usr/share/texmf", "var/lib/texmf"):
            shutil.copytree(
                os.path.join(args.bundle, rel),
                os.path.join(root, rel),
                symlinks=True,
            )
        # wasm実体（グルーJS＋wasm組をコマンド名で usr/bin へ）
        bin_dir = os.path.join(root, "usr/bin")
        os.makedirs(bin_dir)
        for src_name, dst_name in WASM_FILES.items():
            shutil.copyfile(os.path.join(args.wasm_dir, src_name),
                            os.path.join(bin_dir, dst_name))
        # マニフェスト
        manifest_dir = os.path.join(root, "usr/share/code-static/packages")
        os.makedirs(manifest_dir)
        with open(os.path.join(manifest_dir, f"{PACKAGE}.json"), "w") as f:
            json.dump(MANIFEST, f, indent=2, ensure_ascii=False)
            f.write("\n")
        # ライセンス文
        doc_dir = os.path.join(root, f"usr/share/doc/{PACKAGE}")
        os.makedirs(os.path.join(doc_dir, "licenses"))
        with open(os.path.join(doc_dir, "copyright"), "w") as f:
            f.write(COPYRIGHT_SUMMARY)
        for name, data in sorted(licenses.items()):
            with open(os.path.join(doc_dir, "licenses", name), "wb") as f:
                f.write(data)
        # 外部実行の無効化
        patch_texmf_cnf(os.path.join(root, "usr/share/texmf/web2c/texmf.cnf"))
        patch_dvipdfmx_cfg(os.path.join(
            root, "usr/share/texlive/texmf-dist/dvipdfmx/dvipdfmx.cfg"))

        # 権限・mtimeを揃える（再現ビルド）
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

        # マニフェスト宣言と実体の対応を固める前に検査する
        for command in MANIFEST["commands"]:
            for key in ("entry",):
                rel = command[key].lstrip("/")
                if not os.path.isfile(os.path.join(root, rel)):
                    raise SystemExit(f"manifest {key} missing: {rel}")
            wasm_rel = command["entry"].lstrip("/")[:-len(".js")] + ".wasm"
            if not os.path.isfile(os.path.join(root, wasm_rel)):
                raise SystemExit(f"manifest wasm missing: {wasm_rel}")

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
                f"Installed-Size: {total_bytes // 1024}\n"
                "Description: uplatex and dvipdfmx (euptex/dvipdfmx "
                "emscripten wasm) with a tier1 texmf (jsarticle, "
                "HaranoAji fonts) for code-static\n"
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
    print(f"  deb={size} bytes ({size / 1024 / 1024:.2f} MiB) sha256={digest}")
    if size > 25 * 1024 * 1024 and not args.allow_oversize:
        raise SystemExit(
            "exceeds 25MiB (manual-download size / git history guard; "
            "--allow-oversize to build anyway)")


if __name__ == "__main__":
    main()
