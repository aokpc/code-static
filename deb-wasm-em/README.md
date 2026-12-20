# deb-wasm-em — ユーザー wasm コマンド（wasm-em / wasm32）

code-static のシェルで、利用者が持ち込んだ wasm コマンドを
名前実行できるようにする仕組みと、そのパッケージ形式の設計・
生成方法。形式は 2 種ある:

- **`wasm-em`**: emscripten グルー JS ＋ wasm の組
  （マニフェスト kind `emscripten`）
- **`wasm32`**: 純 WASI の単体 .wasm
  （マニフェスト kind `wasi`、既存 WASI runtime で実行）

実例は [examples/](examples/) にある
（[uplatex-wasm](examples/uplatex-wasm/README.md):
uplatex / dvipdfmx、wasm-em。
[wcount-wasm](examples/wcount-wasm/README.md):
wcount、wasm32 の最小実例）。

## 概要と確定設計

- 容器は **.deb**。Architecture は **`wasm-em`**
  （emscripten グルー JS ＋ wasm の組）または **`wasm32`**
  （純 WASI の単体 .wasm）。`all` は Debian 公式の arch 非依存
  データと混ざるため wasm 用途には使わない。Architecture と
  マニフェスト kind は対応させるのが原則だが、実行可否は
  kind で決まる（amd64 / all の .deb にマニフェストを同梱しても
  名前実行は効く。その場合も信頼確認の対象になる）
- コマンド宣言はマニフェスト JSON を data.tar 内の
  `/usr/share/code-static/packages/<package>.json` に置く
  （control のカスタムフィールドは読まない）
- wasm-em: グルー JS ＋ wasm は `/usr/bin/<name>.js` ＋
  `/usr/bin/<name>.wasm` の組で置くのが既定形（名前は
  マニフェストの `name`、argv0 は拡張子なしの
  `/usr/bin/<name>`）。`entry` で別の場所も指定できる
- wasm32: 単体 .wasm を置く。`entry` 省略時の既定は
  `/usr/bin/<name>`（拡張子なし）。`entry` 明示で
  `/usr/bin/<name>.wasm` 等の配置も可（実例 wcount-wasm は
  この形）。argv0 の既定はどちらも `/usr/bin/<name>`
- 実行は**名前実行のみ**（マニフェスト経由）。グルー JS の
  直接パス実行（`./uplatex.js` 等）はしない。単体 .wasm の
  直接パス実行（`./prog.wasm`）は従来どおり可能だが、
  rootfs の bin に置かれただけの .wasm は名前では実行しない
- **権限モデルは無い。** マニフェストに権限宣言フィールドは無く、
  apt で入れた ELF パッケージと同じフル権限で動く。グルー JS は
  任意コードであり、同一オリジン Worker からは共有 FS 全体・
  fetch・IndexedDB 等へ原理的に届く。WASI 単体 wasm は任意 JS
  ではないが、共有 FS 全体の読み書き・ネットワーク
  （ソケット）・子プロセス起動（拡張 import 時）等のフル権限で
  動く。**信頼できない入手元の wasm-em / wasm32 .deb は
  インストールしないこと。** そのためインストール時に信頼確認
  （kind に応じた注意文・入手元・追加されるコマンド名を表示して
  承認を取る）を必ず出す。確認はインストール経路
  （`dpkg -i` / archive ボタン / 将来の apt 経路）共通で
  1 か所に置く
- FS 橋渡し: wasm-em は **SAB 同期 RPC ＋ emscripten カスタム FS
  バックエンド**、wasm32 は既存 WASI runtime の preview1 実装
  （同じ SAB 同期 RPC の fsSync へ写す）。共有 FS の実体は
  デーモン所有のチャンク化 OPFS で素のファイルではないため、
  OPFS 同期アクセスハンドルをゲストへ直接渡す形は採らない
  （排他・二重管理になる）

既存資産の流用が採用理由: dpkg 展開先 rootfs
（`~/.local/rootfs`、overlay でゲストから `/usr/bin`・
`/usr/share` 等に見える）、レジストリ（ファイル一覧付き）、
`dpkg -l` / `dpkg -r`、archive ボタンの .deb 導入導線、
Depends / Version メタデータがそのまま効く。texmf を
`/usr/share/texlive` に置けば kpathsea の SELFAUTO 解決も
自然に通る。

### wasm-em と wasm32 の違い

| | wasm-em | wasm32 |
|---|---|---|
| Architecture / kind | `wasm-em` / `emscripten` | `wasm32` / `wasi` |
| 実体 | グルー JS ＋ wasm の組 | 単体 .wasm |
| 実行系 | emscripten runtime（専用 Worker） | 既存 WASI runtime（`./prog.wasm` と同じ） |
| 任意 JS | はい（グルーが任意コード） | いいえ（preview1 import のみ） |
| 権限 | フル権限（fetch・IndexedDB 等にも届く） | フル権限（FS 全体・ソケット・拡張 import 時は子プロセス） |
| FS | カスタム FS バックエンド＋読みキャッシュ（`readonly` 有効） | preview1（preopen は cwd と `/`。`readonly` は無効） |
| 向くもの | emscripten ビルドしか無い既存ソフト（TeX 等） | wasi-sdk / Rust / Go 等の WASI 出力、新規の小さいコマンド |

どちらも名前解決・信頼確認・マニフェスト・dpkg 管理は共通。

## パッケージ形式

### control

```
Package: uplatex-wasm
Version: 1.0
Architecture: wasm-em
Maintainer: code-static
Installed-Size: 30258
Description: ...
```

wasm32 の場合は `Architecture: wasm32`（実例
[wcount-wasm](examples/wcount-wasm/README.md) 参照）。

- 許可 Architecture は `amd64` / `all` / `wasm-em` / `wasm32`
- maintainer script は実行しない（検出して注意表示のみ）。
  生成物が要るパッケージは事前生成して同梱すること
  （uplatex-wasm の `uplatex.fmt` がその例）
- Depends は警告表示＋apt 自動取得が効く。wasm 同士の依存は
  Provides 解決が無いため、レジストリに在るかの警告止まり
- 上限: .deb 256MB / 20,000 ファイル / 展開 1GB
- 圧縮は gzip 推奨（xz は IDE 側で追加 CDN 取得が要る）

### マニフェスト

`/usr/share/code-static/packages/<package>.json`
（ファイル名の stem がパッケージ名）:

```json
{
  "commands": [
    {
      "name": "uplatex",
      "kind": "emscripten",
      "entry": "/usr/bin/uplatex.js",
      "argv0": "/usr/bin/uplatex",
      "env": { "TEXMFROOT": "/usr/share/texlive" }
    },
    { "name": "wcount", "kind": "wasi",
      "entry": "/usr/bin/wcount.wasm" }
  ],
  "readonly": ["/usr/share/texlive", "/usr/share/texmf"]
}
```

| フィールド | 意味 |
|---|---|
| `commands[].name` | コマンド名。`^[A-Za-z0-9][A-Za-z0-9._+-]*$`、スラッシュ不可 |
| `commands[].kind` | `emscripten`（グルー JS ＋ wasm）/ `wasi`（単体 wasm、既存 WASI runtime） |
| `commands[].entry` | ゲスト絶対パス。emscripten はグルー JS（必須）、wasi は wasm 実体（省略時 `/usr/bin/<name>`。明示で `/usr/bin/<name>.wasm` 等も可） |
| `commands[].argv0` | argv[0]（ゲスト絶対パス、省略時 `/usr/bin/<name>`）。kpathsea 等の自己位置解決に効く |
| `commands[].env` | 追加環境変数。シェル env より優先 |
| `commands[].wasm` | emscripten の wasm 実体（任意。省略時は entry の拡張子を `.wasm` に替えた同名ファイル） |
| `readonly` | 読み取り専用として強くキャッシュするゲスト絶対パス一覧（性能用。権限ではない。emscripten 実行のみ有効で wasi では無視）。ファイル単位の指定も可 |

不正なコマンドエントリは落とされ、トップレベルが不正な
マニフェストは無視される。同名コマンドが複数パッケージに
ある場合はパッケージ名順で先勝ち。

## 実行経路

- 名前解決の優先順位は **組込み ＞ ユーザー wasm
  （マニフェスト）＞ rootfs ELF**。組込み名（clang / python /
  node / dpkg 等）はマニフェストで上書きできない
- emscripten runtime が ProcessManager の 1 実行系として動く。
  グルー JS は共有 FS から読んで Blob URL で import し、
  MODULARIZE ファクトリへ Module 設定を渡す:
  `thisProgram` = argv0、ENV = シェル env ＋マニフェスト env
  （マニフェスト優先）、print / printErr → stdout / stderr、
  `noInitialRun` ＋ `callMain(args)`、ExitStatus → 終了コード。
  wasm 実体は FS から読んで `wasmBinary` で渡す
  （locateFile の fetch に頼らない）。`.data` 等の付随資産は
  entry と同じディレクトリから Blob URL 化する
- FS はカスタム FS バックエンドが emscripten FS の
  mount / node_ops / stream_ops を SAB 同期 RPC
  （SyncFsClient、Atomics.wait）へ委譲する。共有 FS の
  トップレベル（/home /tmp /usr /etc 等）をマウントし、
  /dev・/proc は emscripten 既定を使う。読み性能のため
  192KB 読みブロックキャッシュ、lookup 否定キャッシュ、
  `readonly` 宣言配下の stat / readdir / 読みの強キャッシュを
  挟む（更新はプロセス再起動で反映）
- wasi kind は entry の .wasm を共有 FS から読み、既存 WASI
  runtime（`./prog.wasm` 直接実行・clang 出力 a.out と同じ
  Worker）で実行する。argv は `[argv0, ...args]`、env は
  シェル env ＋マニフェスト env（マニフェスト優先）＋
  `PWD`=cwd / `HOME` 既定。cwd は preopen（fd 3）として、
  `/` も preopen（fd 4）として見えるため、相対パス・絶対パス
  とも共有 FS 全体へ届く。`proc_exit` のコードが終了コードに
  なる。entry が無い・wasm でない場合は 127 でエラー表示する
- stdin は SAB リングのブロッキングチャネルへつなぐため、
  対話入力・パイプ・リダイレクトが既存の段組みで成立する
  （wasm-em / wasm32 共通。パイプライン段組みでもマニフェスト
  コマンドは 1 段として同時起動する）
- Ctrl+C は Worker kill → 終了コード 130。シグナル配送は無い
  （WASI / emscripten 共通の制限）
- プロセス毎に新規インスタンス。常駐・状態保持は対象外

## インストール・削除・更新

- 導入: .deb をワークスペースへ持ち込み、エクスプローラで
  開いて「インストール」、または `dpkg -i <file.deb>`。
  wasm-em / wasm32（またはマニフェスト同梱）の .deb では信頼確認が出る
  （文言は kind で出し分け: emscripten=任意 JS、
  wasi=任意 JS ではないが FS 全体・ネットワーク等のフル権限）
- 一覧: `dpkg -l` に Architecture `wasm-em` / `wasm32` として出る
- 削除: `dpkg -r <package>`（レジストリのファイル一覧で削除。
  マニフェストも一緒に消え、コマンドも消える）
- 更新: 新版 .deb の再インストールで上書きし、旧版にだけ
  あったファイルは差分削除する

## 配布

初期ファイル配布には入れない。実例 .deb はこのリポジトリの
`deb-wasm-em/examples/<package>/` に置き、利用者が GitHub から
手動ダウンロードして IDE へ持ち込む形とする。

- 理由: uplatex-wasm は texmf 込みで約 20MB あり、全利用者・
  完了済みプロファイルへ初期ファイル世代として配るには重い。
  任意 JS を含むため明示取得が前提でもある（wasm32 の
  wcount-wasm は約 4KB と小さいが、配布形は揃えて手動取得とする）
- `public/` へ置くと pages.dev へも配信されるため置かない
  （同一オリジン配布資産の前例は cli-tools / openjdk21 /
  pyside6 だが、本件は手動取得が意図）
- git 容量: .deb は gzip 済みで再圧縮が効かず、版を上げる
  たびに約 20MB の blob が履歴に残る。現行リポジトリには
  既に public/openjdk21（約 64MB）・public/pyside6（約 84MB）
  等のバイナリ資産があり、+20MB は質的には新しい問題では
  ない。分割配置（openjdk21 の .part 方式）は手動ダウンロード
  の再結合を強いるため採らない。Git LFS は現行リポジトリが
  使っておらず、帯域・容量枠と clone 手順が増えるため採らない。
  更新頻度が上がって履歴肥大が問題になったら、Release
  アセットへ移し examples/ には README とリンクだけを残す
  （その場合も入手先は GitHub 上で分かりやすいまま保てる）

## 自分の wasm パッケージを作る

### 1a. emscripten ビルド（wasm-em）

グルーは次の形でビルドすること（実行系の前提）:

```sh
emcc -O2 main.c -o mycmd.js \
  -sMODULARIZE=1 -sEXPORT_NAME=createMycmd \
  -sEXPORTED_RUNTIME_METHODS=FS,callMain,ENV \
  -sFORCE_FILESYSTEM=1 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sEXIT_RUNTIME=1
```

- `MODULARIZE=1` 必須（ファクトリ形式でないと Module 設定・
  argv0 が効かない）。EXPORT_NAME は任意
- `EXPORTED_RUNTIME_METHODS` に **FS,callMain,ENV** が必須。
  FS が無いと共有 FS をマウントできず、ENV が無いと
  マニフェスト env が届かない（警告が出て既定値で動く。
  euptex 初版がこれで、再リンクで直した）
- データファイルは `--preload-file` で MEMFS へ載せるのでは
  なく、.deb 内の通常ファイルとして置き、共有 FS 経由で
  読ませる（uplatex-wasm の texmf がその形）。付随資産
  （.data 等）は entry と同じディレクトリに置けば Blob URL
  経由で取得できる
- 外部プロセス実行（system / popen 等）は使えない前提で
  ビルド・設定すること。spawn 権限という概念自体が無く、
  子プロセスが要る処理はコマンド側で完結させる
  （uplatex-wasm では shell_escape 無効・mktex* 無効・
  dvipdfmx の EPS→gs 無効をバンドル生成側で済ませている）

### 1b. WASI ビルド（wasm32）

前提は次の形（既存 WASI runtime の前提）:

- **command モデル**: `_start` を export する。reactor モデル
  （`_initialize` のみ）は実行できない
- **import は `wasi_snapshot_preview1` のみ**が原則
  （preview2 / component model は不可）。code-static 独自拡張
  （`avfs_net` / `avfs_spawn` / `avfs_tty` / `avfs_display`）も
  import できるが、それらを使う場合は code-static 専用になる。
  `env` 等の未知 import があると instantiate で失敗する
- `memory` を export する（通常の WASI リンクでは既定）
- スレッド（shared memory + atomics）は前提にしない。
  プロセス毎に新規インスタンスで、シグナル配送は無い
  （Ctrl+C は Worker kill → 終了コード 130）

ビルド方法の例:

```sh
# wasi-sdk（libc あり。推奨）
$WASI_SDK/bin/clang --target=wasm32-wasip1 -O2 main.c -o mycmd.wasm

# Rust
rustup target add wasm32-wasip1
cargo build --release --target wasm32-wasip1

# libc 無し freestanding（preview1 直接 import。実例 wcount）
clang --target=wasm32-wasip1 -O2 -nostdlib -ffreestanding \
  -Wl,--no-entry -Wl,--export=_start -Wl,--strip-all \
  main.c -o mycmd.wasm
```

実行時の見え方: argv は `[argv0, ...args]`、env はシェル env
＋マニフェスト env（優先）＋ `PWD`=cwd。preopen は cwd
（fd 3）と `/`（fd 4）で、絶対パスは共有 FS 全体へ届く。
ただし wasi-libc の初期 cwd は `/` のままなので、相対パスを
cwd 基準で使うコマンドは main 冒頭で `PWD` へ chdir する
初期化を入れること（zip-wasi 実例参照）。stdin / stdout / stderr・パイプ・
リダイレクト・終了コード（`proc_exit`）は通常プロセスと
同じ。ソケットは preview1 の `sock_*`（avfs_net チャネル
経由）で使える範囲に限る。データファイルは .deb 内の通常
ファイルとして置き、共有 FS 経由で読ませる（wasm-em と同じ）。
`readonly` 宣言は wasi 実行では効かない。

IDE 内蔵 clang で作った wasm（`./a.out` として動くもの）も
同じ形なので、そのまま entry に置ける。

### 2. .deb に固める

wasm-em:

```
pkg/
  DEBIAN/control            （Architecture: wasm-em）
  usr/bin/mycmd.js
  usr/bin/mycmd.wasm
  usr/share/code-static/packages/mypackage.json
  usr/share/doc/mypackage/copyright（＋ライセンス文）
```

wasm32:

```
pkg/
  DEBIAN/control            （Architecture: wasm32）
  usr/bin/mycmd.wasm        （entry 明示。/usr/bin/mycmd でも可）
  usr/share/code-static/packages/mypackage.json
  usr/share/doc/mypackage/copyright（＋ライセンス文）
```

```sh
dpkg-deb --build --root-owner-group -Zgzip -z9 pkg mypackage_1.0_wasm-em.deb
# wasm32: ... mypackage_1.0_wasm32.deb
```

再現ビルドにしたい場合は全ファイルの mtime を固定し
`SOURCE_DATE_EPOCH` を渡す（実例の生成スクリプト参照）。
同梱物のライセンス文は `usr/share/doc/<package>/` へ入れること
（wasm-em のグルーには Emscripten ランタイムと musl libc が
含まれるため、その条文も対象。wasm32 でも wasi-libc 等を
リンクした場合は同様）。dpkg-deb が無い環境では ar + tar.gz を
直接書いてもよい（実例 wcount-wasm の build.py がその形）。

### 3. 動作確認

.deb を IDE のワークスペースへ持ち込み、archive ボタン /
`dpkg -i` で導入（信頼確認が出る）→ コマンド名で実行、
パイプ・リダイレクト・Ctrl+C、`dpkg -r` で消えることを確認する。

## 実例: wcount-wasm の生成方法

[examples/wcount-wasm/](examples/wcount-wasm/README.md)。
wc 風の小さいコマンドで、libc 無し freestanding C
（preview1 直接 import）+ 生成スクリプト
[`examples/wcount-wasm/build.py`](examples/wcount-wasm/build.py)
（python3 + clang のみ、dpkg-deb 不要、再現ビルド）。

```sh
python3 deb-wasm-em/examples/wcount-wasm/build.py
# -> deb-wasm-em/examples/wcount-wasm/wcount-wasm_1.0_wasm32.deb
```

単体テスト（tests/avfs/wasm-commands.test.js）が .deb の
中身（Architecture wasm32・マニフェスト・import が
preview1 のみ）と、既存 WASI runtime での実行（相対/絶対
パス・stdin・env/argv0・終了コード）を検証する。

## 実例: uplatex-wasm の生成方法

生成スクリプトは
[`scripts/build-uplatex-wasm-deb.py`](../scripts/build-uplatex-wasm-deb.py)。
入力は作業用成果物（リポジトリ外の兄弟ディレクトリ）で、
既定パスはスクリプト冒頭参照:

- tier1 texmf バンドル（jsarticle＋原ノ味 2 書体、TeX Live 2023
  由来、事前生成 `uplatex.fmt` 含む）
- texmf拡張の取得元（v1.1〜）: `../uplatex-spike/stage`
  （latex-recommended / lang-japanese 等の展開ツリー）と
  `../uplatex-texmf-expand/stage-extra`（Ubuntu 24.04 universe の
  texlive-latex-extra / texlive-pictures / texlive-science /
  lmodern を `dpkg-deb -x` したツリー。元 deb は同
  `../uplatex-texmf-expand/debs/`）。追加一覧は生成スクリプトの
  `EXPAND_*` 定数。jlreq / hyperref+pxjahyper / otf deluxe /
  tikz・tcolorbox 等の標準パッケージ群と依存閉包を tier1 の上に
  重ね、ls-R 再生成と dvipdfmx フォントマップ追記を行う。
  日本語フォントは原ノ味 2 書体へ代替（otf の Light/Bold/Heavy
  は Regular/Medium へマップ）、Latin Modern type1 は部分収録
  （不足サイズは近傍 pfb をスケール）。収録・除外の詳細は
  [examples/uplatex-wasm/README.md](examples/uplatex-wasm/README.md)。
  サイズ上限は 30MiB（v1.0 の 25MiB から引き上げ。xz なら
  約 22MiB の実測があるが、インストール時の CDN 取得を避ける
  gzip 判断を維持）
- euptex / dvipdfmx の wasm 生成物。TeX Live 2023 ソースを
  ネイティブビルドで生成 C ソース（euptex0.c 等）まで作り、
  emcc でコンパイル・リンクする（ソースパッチなし。
  config ヘッダの wasm32 調整のみ）。リンク時の
  `EXPORTED_RUNTIME_METHODS=FS,callMain,ENV,NODEFS`
  （NODEFS は Node 検証用。IDE 実行では使わない）
- ライセンス文の取得元（Debian/Ubuntu .deb の copyright、
  TeX Live ソースの COPYING、emsdk の Emscripten / musl 条文）

```sh
python3 scripts/build-uplatex-wasm-deb.py
# -> deb-wasm-em/examples/uplatex-wasm/uplatex-wasm_1.1_wasm-em.deb
```

スクリプト側の変更: texmf.cnf で `shell_escape = f`
（\write18 全面無効）と mktex* 外部実行無効化、dvipdfmx.cfg の
EPS→gs 変換（D 行）無効化。マニフェスト env に kpathsea 向け
TEXMF* 一式を入れる。同一入力からは同一 SHA-256 になる
（mtime 固定＋SOURCE_DATE_EPOCH。dpkg-deb の版が変わると
変わり得る）。生成後は
[examples/uplatex-wasm/README.md](examples/uplatex-wasm/README.md)
のサイズ・SHA-256 を更新すること。

不足パッケージは利用者が自分で追加できる: `.tex` と同じ
フォルダに置くか、`~/texmf`（TEXMFHOME、マニフェスト env で
`/home/user/texmf`）配下へ TDS 形式で置く（`ls-R` 不要。
wasm 実行で確認済み）。手順は examples の README 参照。

## 追加 texmf パッケージ（uplatex-wasm-texmf-extra）

不足パッケージの追加は、本体 uplatex-wasm へ取り込まず、
コマンドを含まないファイル展開のみの追加 .deb
（`uplatex-wasm-texmf-extra`、Architecture `all`）へ累積して
版を上げる（2026-12-21 決定。本体 1.1 に取り込んだ
titlesec / otf / xcolor / float / here / wrapfig / amssymb /
ascmac / fancybox / tikz / tcolorbox / varwidth 等の標準群は
本体に残し、分離し直さない。分離すると本体約 30MB の
再ダウンロードと再導入を利用者全員に強いる割に、本体は
数 MB しか軽くならないため）。

方式比較（本体取り込み vs 追加 .deb）:

- 本体サイズ・更新コスト: 取り込みは追加のたびに約 30MB の
  .deb を再生成し、利用者は全体を再ダウンロード・再導入する。
  追加 .deb は不足分だけ（v1.0 は 81KiB）で済む
- 所有権・差分削除: 追加側の配置先を TEXMFLOCAL
  （`/usr/local/share/texmf`）とし本体 texmf
  （`/usr/share/texlive` 等）と重ねないため、本体更新の
  差分削除で追加分は消えず、追加側のアンインストールでも
  本体は壊れない。同一ファイルの上書き競合も起きない
  （dpkg は他パッケージ所有ファイルの上書き自体は止めない
  ため、配置先を分けることが競合回避の実体）
- ls-R: TEXMFLOCAL は texmf.cnf で `!!` 指定のため `ls-R` が
  必須。追加 .deb がツリー直下に `ls-R` を同梱する。
  `ls-R` の所有者を1パッケージに限るため、追加分は
  パッケージを分けず本パッケージへ累積する（複数パッケージが
  同じ `ls-R` を所有すると、後入れが先入れ分を上書きし、
  削除で他方の索引まで消える）
- 信頼確認: wasm・グルー JS・マニフェストを含まない
  Architecture `all` の .deb は信頼確認の対象外
  （対象は wasm-em / wasm32、マニフェスト同梱、既存コマンド
  実体の差し替えのみ）
- Depends: `Depends: uplatex-wasm` を書けるが、IDE の dpkg は
  依存不足を警告するのみで自動取得・導入順序の強制はしない。
  本体を先に入れること
- 検索順: TEXMFLOCAL は TEXMFDIST より先に検索されるため、
  同名ファイルは追加側が本体を上書きする（本体の不足補完に
  使える反面、意図しない上書きに注意）
- 読みキャッシュ: 本体マニフェストの readonly 宣言は
  `/usr/local/share/texmf` を含まないため、追加分は毎回
  ディスク検索になる。ファイル数が少ないうちは影響小。
  大きくなったら本体更新時に readonly へ足す

生成は
[`scripts/build-uplatex-texmf-extra-deb.py`](../scripts/build-uplatex-texmf-extra-deb.py)、
配布は
[examples/uplatex-wasm-texmf-extra](examples/uplatex-wasm-texmf-extra)
から手動ダウンロード（本体と同じ形）。不足パッケージを
追加する手順は、生成スクリプトの `CONTENTS` へ取得元と
texmf-dist 相対パスを足し、版を上げて再生成し、examples の
README のサイズ・SHA-256 を更新すること。本体に既にある
依存は入れない（重複と上書きを避ける）。

v1.0 収録: import、mdframed、pdfpages と依存閉包
（zref、eso-pic、pdflscape、count1to、pax）。本体
`color.sty` が読み込むのに本体に無い `mathcolor.ltx` も補う
（mdframed 経由で color を読むと不足していた）。

## フェーズ2設計（未実装）

- `wasm install <path|URL>` / `wasm list` / `wasm remove`:
  install は URL 取得（SHA-256 任意指定）＋既存
  installDebBytes 経路（信頼確認込み）への薄い被せもの。
  list はマニフェスト由来のコマンド名・パッケージ・版の表示。
  remove は `dpkg -r` の別名で足りる
- zip 補助形式: マニフェスト付き zip を受け付ける場合は、
  展開先・レジストリ・削除を .deb 経路へ寄せる
  （zip を内部で .deb 相当のレジストリ登録へ変換する）のが
  最小。単体 .wasm の名前実行は wasm32 .deb、直接実行は
  既存の `./prog.wasm` で足りるため補助形式にしない
- 展開高速化: texmf 級（641 ファイル・約 31MB）の展開は
  逐次書き込みが律速。並行書き込み＋chmod 省略等は
  zip 展開・初期ファイル配布にも効く汎用改良として行う
- ギャラリー的共有は将来。静的 index JSON
  （名前・版・URL・SHA-256）を読む形が最小

## apt list / apt 経路への載せ方（結論: 可能、改修は小）

wasm-em / wasm32 用索引を自前リポジトリとして配信し、
`apt update` / `apt list` / `apt install` に乗せることは可能。

現行 apt 実装（`src/deb/deb.ts`）は単一ミラー
（設定 `code-static.apt.mirrorUrl`、既定は apt プロキシ経由の
Debian）の `dists/stable/Release` →
`main/binary-amd64/Packages.gz` を SHA256 連鎖照合して読み、
`apt install` は索引の Filename / SHA256 / Size で取得・照合
して installDebBytes へ渡す。`apt list` は現状インストール済み
一覧（`dpkg -l` と同じ）で、利用可能一覧は出していない。

自前リポジトリを足す場合の形:

- 配信物: 静的ツリー
  `dists/stable/Release`（SHA256 節に Packages.gz のハッシュ）＋
  `dists/stable/main/binary-wasm-em/Packages.gz`（wasm32 は
  `binary-wasm32/`）＋
  `pool/.../*.deb`。Packages スタンザは control 項目＋
  Filename / Size / SHA256 で、生成スクリプトで機械生成できる。
  PGP 署名は現行 Debian 経路でも検証していないため不要
  （同一オリジン HTTPS＋Release ハッシュ連鎖で足りる。
  サイト自体が信頼境界）
- 配置先は同一オリジン（public/ 配下）か GitHub のどちらでも
  よいが、apt から fetch するには CORS が要るため同一オリジン
  が素直。ただし .deb を public/ へ置くと pages.dev 配信に
  なる（現行の手動ダウンロード決定とは別判断になる）。
  25MiB/file 制限には uplatex-wasm（約 20MB）は収まる
- コード改修範囲（deb.ts 中心、小〜中）:
  1. 索引取得を複数ソース化（Debian binary-amd64 ＋
     自前 binary-wasm-em / binary-wasm32）。エントリに取得元
     base URL と Architecture を持たせ、名前衝突時は自前側を
     優先するか名前空間を分ける（uplatex-wasm のように
     Debian に無い名前なら衝突しない）
  2. `apt update` は両索引を取得。片方の失敗で全体を
     落とさない（Debian 経路を巻き添えにしない）
  3. `apt list` に利用可能一覧を足す（現行の
     インストール済み表示と両立させる。`apt list --all` 等の
     形は実装時に決める）
  4. `apt install uplatex-wasm` は既存経路のまま
     installDebBytes に入り、wasm-em / wasm32 の信頼確認がそのまま効く
- 結論: 形式・照合・信頼確認は既存のまま流用でき、新規は
  索引生成と複数ソース化だけ。フェーズ2で
  `wasm install <URL>` とどちらを先にやるかは、
  一覧性（apt list）が要るかで決めればよい

## 実例: zip-wasi（wasm32 / kind: wasi）

[examples/zip-wasi/](examples/zip-wasi/README.md) は
`wasm-em` ではなく純 WASI 用の **`wasm32`** パッケージ実例。
`zip` / `unzip` コマンド（単一 wasm バイナリを argv[0] で
振り分け、`kind: wasi` で宣言）で、ソース（C 自作 +
miniz 3.1.0 vendoring）も同ディレクトリに含まれる。
生成は `scripts/build-zip-wasi-deb.py`（wasi-sdk 25.0 を
SHA-256 照合付きで取得して `--target=wasm32-wasip1` で
ビルドし、.deb に固める。再現ビルド確認済み）、単体検証は
`examples/zip-wasi/test/test.mjs`（Node WASI で .deb 内の
wasm を直接実行）。仕様・制限は実例 README 参照。
