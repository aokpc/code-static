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
- texmf拡張の取得元（v1.1〜。tier1 の上に標準パッケージ群を
  重ねる。追加一覧は本スクリプトの EXPAND_* 定数）:
  - ../uplatex-spike/stage（texlive-latex-recommended /
    texlive-lang-japanese 等の deb 展開ツリー）
  - ../uplatex-texmf-expand/stage-extra（Ubuntu 24.04 universe の
    texlive-latex-extra / texlive-pictures / texlive-science /
    lmodern の deb を dpkg-deb -x で展開したツリー。
    元 deb は ../uplatex-texmf-expand/debs/ に置く）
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
- texmf拡張（v1.1〜）: jlreq / hyperref+pxjahyper / otf（deluxe
  5書体・原ノ味2書体へ代替）/ tikz・tcolorbox / geometry /
  booktabs / enumitem / xcolor / listings / siunitx 等と依存閉包を
  stage・stage-extra から追加し、ls-R を再生成する。dvipdfmx の
  フォントマップ（pdftex.map / kanjix.map）へ追加分を追記する。
  Latin Modern は jlreq の依存として tfm 一式＋type1 部分収録
  （不足デザインサイズは近傍サイズの pfb へマップし dvipdfmx が
  スケールする）。otf の Light/Bold/Heavy・jlreq の字取り VF・
  bxjscls（専用 VF が要る）・biblatex（バックエンド無し）・
  minted（shell_escape 無効）は収録しない。詳細は
  deb-wasm-em/examples/uplatex-wasm/README.md

圧縮は gzip（xz は IDE 側で追加CDN取得が要るため。cli-toolsと
同じ判断）。再現性のため全ファイルのmtimeを固定し、
SOURCE_DATE_EPOCH を渡して dpkg-deb で固める（同一入力からは
同一SHA-256になることを確認済み。dpkg-deb の版が変わると
変わり得る）。

配布は初期ファイルに含めず、リポジトリ内
deb-wasm-em/examples/uplatex-wasm/ へ置き、利用者が GitHub から
手動ダウンロードして IDE へ持ち込み、archiveボタン / dpkg -i で
導入する（約29MBを全利用者・完了済みプロファイルへ世代配布
するには重く、任意JSを含むため明示取得が前提。public/ へ置くと
pages.dev へも配信されるため置かない。根拠の詳細は DESIGN.md）。
30MiB を超えたら生成を失敗させる（手動ダウンロードの大きさと
git履歴肥大の歯止め。意図的に超える場合は --allow-oversize。
v1.0 までは 25MiB だったが、texmf拡張で jlreq/otf の VF と
Latin Modern type1 が増え gzip では収まらなくなったため引き上げた。
xz なら約22MiB になる実測があるが、インストール時の CDN 取得を
避ける gzip 判断を維持する）。

使い方:
  python3 scripts/build-uplatex-wasm-deb.py [出力debパス]
  オプション: --bundle DIR --wasm-dir DIR --debs-dir DIR
              --stage DIR --stage-extra DIR --extra-debs-dir DIR
              --tl-src DIR --emsdk-dir DIR --allow-oversize
既定の出力先は
deb-wasm-em/examples/uplatex-wasm/uplatex-wasm_1.1_wasm-em.deb。
生成後は同ディレクトリの README.md のサイズ・SHA-256 を
更新すること。
"""
import argparse
import glob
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

VERSION = "1.1"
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
- texmf-dist contents (TeX Live 2023, tier1 subset plus the
  v1.1 standard-package expansion): texlive-copyright,
  texlive-latex-recommended-copyright,
  texlive-lang-japanese-copyright,
  texlive-latex-extra-copyright, texlive-pictures-copyright,
  texlive-science-copyright, plus per-package terms in the
  files themselves
- jsclasses: jsclasses-LICENSE (BSD-3-Clause)
- jlreq: jlreq-LICENSE; pxjahyper / pxrubrica / pxbase:
  *-LICENSE (BSD-3-Clause)
- Latin Modern fonts: lmodern-copyright and
  gust-font-license (GUST Font License)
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


def collect_licenses(bundle, debs_dir, extra_debs_dir, tl_src, emsdk_dir):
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
        "jlreq-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/latex/jlreq/LICENSE",
        ),
        "pxjahyper-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/platex/pxjahyper/LICENSE",
        ),
        "pxrubrica-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/platex/pxrubrica/LICENSE",
        ),
        "pxbase-LICENSE": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-doc/platex/pxbase/LICENSE",
        ),
        "texlive-latex-recommended-copyright": deb_member(
            debs_dir, "texlive-latex-recommended",
            "./usr/share/doc/texlive-latex-recommended/copyright",
        ),
        "texlive-lang-japanese-copyright": deb_member(
            debs_dir, "texlive-lang-japanese",
            "./usr/share/doc/texlive-lang-japanese/copyright",
        ),
        "texlive-latex-extra-copyright": deb_member(
            extra_debs_dir, "texlive-latex-extra",
            "./usr/share/doc/texlive-latex-extra/copyright",
        ),
        "texlive-pictures-copyright": deb_member(
            extra_debs_dir, "texlive-pictures",
            "./usr/share/doc/texlive-pictures/copyright",
        ),
        "texlive-science-copyright": deb_member(
            extra_debs_dir, "texlive-science",
            "./usr/share/doc/texlive-science/copyright",
        ),
        "lmodern-copyright": deb_member(
            extra_debs_dir, "lmodern",
            "./usr/share/doc/lmodern/copyright",
        ),
        "gust-font-license": deb_member(
            debs_dir, "fonts-lmodern",
            "./usr/share/texmf/doc/fonts/lm/GUST-FONT-LICENSE.TXT",
        ),
    }
    return licenses


# ---- texmf拡張（v1.1〜）----
# tier1 バンドルの上に標準パッケージ群と依存閉包を重ねる。
# 取得元: stage（latex-recommended / lang-japanese 等の展開ツリー）と
# stage-extra（latex-extra / pictures / science / lmodern の展開ツリー）。
# 収録判断の根拠・除外理由は examples/uplatex-wasm/README.md 参照。
_TD = "usr/share/texlive/texmf-dist"

EXPAND_STAGE_LATEX = """hyperref bookmark auxhook hycolor letltxmacro refcount
rerunfilecheck kvoptions kvsetkeys url geometry booktabs xcolor colortbl
caption float fancyhdr setspace listings mathtools amsfonts natbib cite
etoolbox l3kernel l3packages ragged2e fancyvrb ascmac gentombow bxjatoucs
jlreq oberdiek grfext jknapltx fancybox platex-tools xkeyval filehook""".split()
EXPAND_STAGE_GENERIC = """iftex pdfescape pdftexcmds infwarerr intcalc
bigintcalc bitset etexcmds gettitlestring kvdefinekeys ltxcmds stringenc
uniquecounter atbegshi ulem soul oberdiek xkeyval""".split()
EXPAND_STAGE_PLATEX = "pxjahyper pxbase pxrubrica japanese-otf".split()
EXPAND_EXTRA_LATEX = """enumitem everyhook svn-prov titlesec tocloft appendix
footmisc framed multirow wrapfig makecell threeparttable adjustbox collectbox
tcolorbox tikzfill pgf siunitx translations cleveref comment thmtools
placeins diagbox pict2e physics needspace changepage here varwidth
environ trimspaces pdfcol""".split()
# Latin Modern type1 の部分収録（不足デザインサイズは近傍 pfb へ
# マップして dvipdfmx にスケールさせる）
EXPAND_LM_PFB = """lmr5 lmr7 lmr10 lmr12 lmbx7 lmbx10 lmbx12 lmri10 lmro10
lmcsc10 lmss10 lmssbx10 lmtt10 lmmi5 lmmi7 lmmi10 lmsy5 lmsy7 lmsy10
lmex10""".split()


def expand_texmf(root, stage, stage_extra):
    """root（パッケージ組み立て先）へ texmf拡張を重ね、ls-R を再生成する。"""
    added = []

    def add(src_root, rel):
        src = os.path.join(src_root, rel)
        dst = os.path.join(root, rel)
        if os.path.isdir(src) and not os.path.islink(src):
            for dirpath, dirnames, filenames in os.walk(src):
                dirnames.sort()
                for name in sorted(filenames):
                    add(src_root, os.path.relpath(
                        os.path.join(dirpath, name), src_root))
            return
        if not os.path.exists(src):
            raise SystemExit(f"expand: missing {src}")
        if os.path.exists(dst):
            return
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copyfile(src, dst)
        shutil.copymode(src, dst)
        added.append(rel)

    def addglob(src_root, pattern):
        matches = sorted(glob.glob(os.path.join(src_root, pattern)))
        if not matches:
            raise SystemExit(f"expand: no match {src_root}/{pattern}")
        for path in matches:
            add(src_root, os.path.relpath(path, src_root))

    for pkg in EXPAND_STAGE_LATEX:
        add(stage, f"{_TD}/tex/latex/{pkg}")
    for pkg in EXPAND_STAGE_GENERIC:
        add(stage, f"{_TD}/tex/generic/{pkg}")
    for pkg in EXPAND_STAGE_PLATEX:
        add(stage, f"{_TD}/tex/platex/{pkg}")
    for pkg in EXPAND_EXTRA_LATEX:
        add(stage_extra, f"{_TD}/tex/latex/{pkg}")
    add(stage_extra, f"{_TD}/tex/generic/pgf")

    # japanese-otf（otf.sty）: deluxe 5書体（minr/minb/gothr/gothb/
    # mgothr）の横・縦 VF/tfm と \CID / \UTF 用フォントのみ。
    # Light/Heavy・JIS2004（n付き）・expert/burasage 用 VF は入れない
    for fam in ("minr", "minb", "gothr", "gothb", "mgothr"):
        for hv in ("h", "v"):
            add(stage, f"{_TD}/fonts/vf/public/japanese-otf/upnml{fam}-{hv}.vf")
            add(stage, f"{_TD}/fonts/tfm/public/japanese-otf/upnml{fam}-{hv}.tfm")
            add(stage, f"{_TD}/fonts/tfm/public/japanese-otf/uph{fam}-{hv}.tfm")
    for fam in ("jmr", "jmb", "jgr", "jgb", "jmgr"):
        for pre in ("cid", "utf"):
            for suf in ("--h", "--v", "0-h", "0-v"):
                add(stage, f"{_TD}/fonts/vf/public/japanese-otf/{pre}{fam}{suf}.vf")
                add(stage, f"{_TD}/fonts/tfm/public/japanese-otf/{pre}{fam}{suf}.tfm")
    addglob(stage, f"{_TD}/fonts/tfm/public/japanese-otf/otf-*.tfm")

    # jlreq: JFM tfm 全件 + VF は横・縦の明朝/ゴシックと引用符用のみ
    # （字取り VF 4件は各約1.6MB のため入れない）
    addglob(stage, f"{_TD}/fonts/tfm/public/jlreq/*.tfm")
    for vf in ("ujlreq", "ujlreqg", "ujlreq-v", "ujlreqg-v",
               "ujlreq-q", "ujlreqg-q"):
        add(stage, f"{_TD}/fonts/vf/public/jlreq/{vf}.vf")
    addglob(stage, f"{_TD}/fonts/tfm/public/bxjatoucs/*.tfm")
    addglob(stage, f"{_TD}/fonts/cmap/uptex-fonts/*")

    # amsfonts symbols/euler/latxfont（amssymb・eufrak・latexsym 用）
    for sub in ("symbols", "euler", "latxfont"):
        if sub != "latxfont":  # lasy tfm は tier1 の latex-fonts に既存
            addglob(stage, f"{_TD}/fonts/tfm/public/amsfonts/{sub}/*.tfm")
        addglob(stage, f"{_TD}/fonts/type1/public/amsfonts/{sub}/*.pfb")
        add(stage, f"{_TD}/fonts/map/dvips/amsfonts/{sub}.map")
    # ascmac / rsfs / soul 用 ectt1000
    add(stage, f"{_TD}/fonts/tfm/jknappen/ec/ectt1000.tfm")
    addglob(stage, f"{_TD}/fonts/tfm/public/ascmac/*.tfm")
    addglob(stage, f"{_TD}/fonts/type1/public/ascmac/*.pfb")
    add(stage, f"{_TD}/fonts/map/dvips/ascmac/ascmac.map")
    addglob(stage, f"{_TD}/fonts/tfm/public/rsfs/*.tfm")
    addglob(stage, f"{_TD}/fonts/type1/public/rsfs/*.pfb")

    # Latin Modern（jlreq の依存）: tex 一式、tfm は rm/ec/ts1＋数式、
    # type1 は部分収録、enc と map
    lm = "usr/share/texmf"
    add(stage_extra, f"{lm}/tex/latex/lm")
    for pattern in ("rm-*.tfm", "ec-*.tfm", "ts1-*.tfm", "lmmi*.tfm",
                    "lmsy*.tfm", "lmex*.tfm", "lmbsy*.tfm", "lmmib*.tfm"):
        addglob(stage_extra, f"{lm}/fonts/tfm/public/lm/{pattern}")
    for name in EXPAND_LM_PFB:
        add(stage_extra, f"{lm}/fonts/type1/public/lm/{name}.pfb")
    addglob(stage_extra, f"{lm}/fonts/enc/dvips/lm/*.enc")
    add(stage_extra, f"{lm}/fonts/map/dvips/lm/lm.map")

    # dvipdfmx フォントマップへ追記（pdftex.map）
    pdftex_map = os.path.join(
        root, "var/lib/texmf/fonts/map/dvipdfmx/pdftex.map")
    with open(pdftex_map, encoding="utf-8") as f:
        base_map = f.read()
    extra = ""
    for sub in ("symbols", "euler", "latxfont"):
        with open(os.path.join(
                stage, _TD, f"fonts/map/dvips/amsfonts/{sub}.map"),
                encoding="utf-8") as f:
            extra += f.read()
    with open(os.path.join(
            stage, _TD, "fonts/map/dvips/ascmac/ascmac.map"),
            encoding="utf-8") as f:
        extra += f.read()
    with open(os.path.join(stage_extra, lm, "fonts/map/dvips/lm/lm.map"),
              encoding="utf-8") as f:
        lm_map = f.read()
    families = {}
    for name in EXPAND_LM_PFB:
        m = re.match(r"^(.*?)(\d+)$", name)
        families.setdefault(m.group(1), []).append(int(m.group(2)))
    keep = []
    for line in lm_map.splitlines():
        if line.startswith("%") or not line.strip():
            continue
        # tfm を収録したエンコーディング（rm/ec/ts1＋数式）だけ残す
        if not re.match(r"^(rm|ec|ts1)-|^lm(mi|sy|ex|bsy|mib)\d", line):
            continue
        pfb = [w[1:] for w in line.split()
               if w.startswith("<") and w.endswith(".pfb")]
        if not pfb:
            continue
        base = pfb[0][:-len(".pfb")]
        if base in EXPAND_LM_PFB:
            keep.append(line)
            continue
        m = re.match(r"^(.*?)(\d+)$", base)
        if m and m.group(1) in families:
            # 近傍デザインサイズの pfb へ寄せる（dvipdfmx がスケール）
            size = min(families[m.group(1)],
                       key=lambda s: abs(s - int(m.group(2))))
            keep.append(line.replace(
                f"<{base}.pfb", f"<{m.group(1)}{size}.pfb"))
    extra += "\n".join(keep) + "\n"
    extra += ("rsfs5 RSFS5 <rsfs5.pfb\nrsfs7 RSFS7 <rsfs7.pfb\n"
              "rsfs10 RSFS10 <rsfs10.pfb\n")
    extra += ('ectt1000 LMTypewriter10-Regular "enclmec ReEncodeFont" '
              "<lm-ec.enc <lmtt10.pfb\n")
    with open(pdftex_map, "w", encoding="utf-8") as f:
        f.write(base_map + extra)

    # kanjix.map へ otf エントリを追記（原ノ味2書体へ代替:
    # 明朝 Light/Bold→Regular、ゴシック Regular/Bold/Heavy→Medium）
    kanjix = os.path.join(
        root, "var/lib/texmf/fonts/map/dvipdfmx/kanjix.map")
    with open(kanjix, encoding="utf-8") as f:
        kj = f.read()
    substitute = {
        "HaranoAjiMincho-Light.otf": "HaranoAjiMincho-Regular.otf",
        "HaranoAjiMincho-Bold.otf": "HaranoAjiMincho-Regular.otf",
        "HaranoAjiGothic-Regular.otf": "HaranoAjiGothic-Medium.otf",
        "HaranoAjiGothic-Bold.otf": "HaranoAjiGothic-Medium.otf",
        "HaranoAjiGothic-Heavy.otf": "HaranoAjiGothic-Medium.otf",
    }
    for map_name in ("otf-haranoaji.map", "otf-up-haranoaji.map"):
        with open(os.path.join(
                stage, _TD,
                "fonts/map/dvipdfmx/ptex-fontmaps/haranoaji", map_name),
                encoding="utf-8") as f:
            text = f.read()
        for src_name, dst_name in substitute.items():
            text = text.replace(src_name, dst_name)
        kj += text
    with open(kanjix, "w", encoding="utf-8") as f:
        f.write(kj)

    # ls-R 再生成（kpathsea の !! ツリー用）
    for rel in (_TD, "usr/share/texmf", "var/lib/texmf"):
        tree = os.path.join(root, rel)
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
    print(f"expand: added {len(added)} files")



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
    parser.add_argument("--stage", default=os.path.join(
        parent, "uplatex-spike", "stage"))
    parser.add_argument("--stage-extra", default=os.path.join(
        parent, "uplatex-texmf-expand", "stage-extra"))
    parser.add_argument("--extra-debs-dir", default=os.path.join(
        parent, "uplatex-texmf-expand", "debs"))
    parser.add_argument("--tl-src", default=os.path.join(
        parent, "euptex-wasm", "tl-src"))
    parser.add_argument("--emsdk-dir", default=os.path.join(
        parent, "euptex-wasm", "emsdk"))
    parser.add_argument("--allow-oversize", action="store_true",
                        help="30MiB 超でも生成する")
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
        args.bundle, args.debs_dir, args.extra_debs_dir,
        args.tl_src, args.emsdk_dir)

    with tempfile.TemporaryDirectory() as tmp:
        root = os.path.join(tmp, "pkg")
        # texmf一式（ELFの usr/bin・usr/lib は入れない）
        for rel in ("usr/share/texlive", "usr/share/texmf", "var/lib/texmf"):
            shutil.copytree(
                os.path.join(args.bundle, rel),
                os.path.join(root, rel),
                symlinks=True,
            )
        # texmf拡張（標準パッケージ群を tier1 の上に重ねる）
        expand_texmf(root, args.stage, args.stage_extra)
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
                "emscripten wasm) with a texmf (jsarticle/jlreq, "
                "hyperref, otf, tikz, HaranoAji fonts) for "
                "code-static\n"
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
    if size > 30 * 1024 * 1024 and not args.allow_oversize:
        raise SystemExit(
            "exceeds 30MiB (manual-download size / git history guard; "
            "--allow-oversize to build anyway)")


if __name__ == "__main__":
    main()
