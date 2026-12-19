# 通信先ドメイン一覧（ホワイトリスト申請用）

code-static（ブラウザIDE）が通信するドメイン／パスを、使用目的ごとに
整理した一覧。学校等のネットワークでホワイトリスト申請する際の資料
として使える形にしている。

- 実測日: 2026-12-16
- 実測環境: https://code-static.pages.dev/ （本番）をヘッドレス
  Chromeで開き、機能ごとに操作してネットワークリクエストを記録した
- 「実測」列が○のものはその操作で実際に通信を確認したもの。
  「未実測」は今回の操作では通信が発生しなかった（キャッシュ済み、
  操作が到達しなかった等）もので、パスはソースコード上の定義値を
  記載している。推測ではないが、実通信の確認は取れていない
- 必須／任意: 「必須」はIDE本体の起動・編集に必要。「任意」はその
  機能を使う場合のみ必要で、遮断されてもIDE本体は動作する
  （該当機能だけが使えなくなる）
- ツールチェーン類は遅延ロード＋ブラウザ内キャッシュ（Service
  Worker）のため、初回使用時のみ通信し、2回目以降はキャッシュから
  読む。バージョン固定URLのため、更新時にパスが変わる

## 本体配信

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `code-static.pages.dev/*` | 必須 | IDE本体（HTML/JS/CSS/wasm、Service Worker） | ○ 起動時に84リクエスト |

## プレビュー（Webサイト表示）

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `code-static-prev-host.pages.dev/*` | 任意（プレビュー機能） | プレビュー用ホスト（`index.html`、`config.js`、`controller.js`等） | ○ |

## aptプロキシ（.deb取得）

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `code-static-apt-cors.aokpcgithub.workers.dev/deb.debian.org/debian/*` | 任意（apt/dpkg機能） | Debianパッケージ取得のCORSプロキシ（`dists/stable/Release`、`Packages.gz`、`pool/**/*.deb`） | ○ |
| `cdn.jsdelivr.net/npm/xz-decompress@0.2.3/+esm` | 任意（apt機能） | .deb内xz展開ライブラリ | ○ |

プロキシは公式Debian/Ubuntu/AlpineミラーへのGET/HEADのみ許可する
allowlist方式。設定 `browser-ide.apt.mirrorUrl` で変更可能。

## ツールチェーンCDN（jsDelivr / unpkg）

いずれも任意（該当言語・機能の初回使用時のみ）。

| ドメイン／パス | 用途 | 実測 |
|---|---|---|
| `cdn.jsdelivr.net/npm/@yowasp/clang@22.0.0-git20695-13/*` | C/C++コンパイラ（clang/LLD wasm）。実測: `gen/bundle.js`、`gen/llvm-resources.tar` | ○ |
| `cdn.jsdelivr.net/pyodide/v314.0.8/full/*` | Python実行（Pyodide）。実測: `pyodide.mjs`、`pyodide.asm.wasm`、`python_stdlib.zip`、`pyodide-lock.json`、同梱wheel各種 | ○ |
| `cdn.jsdelivr.net/npm/browser-basedpyright@1.40.2/dist/pyright.worker.js` | Python言語サーバ（Pyright） | ○ |
| `cdn.jsdelivr.net/npm/basedpyright@1.40.2/dist/typeshed-fallback/*` | Pyright用typeshed | ○（`stdlib/os/__init__.pyi`） |
| `data.jsdelivr.com/v1/packages/npm/basedpyright@1.40.2` | typeshedファイル一覧取得 | ○ |
| `unpkg.com/@decompme/clangd-wasm-core-small@23.1.5/dist/clangd.js` / `clangd.wasm` | C/C++言語サーバ（clangd） | ○ |
| `cdn.jsdelivr.net/npm/@horang-corp/avr-gcc-wasm@0.2.0/*` | Arduinoコンパイラ（avr-gcc wasm＋core資産）。実測: `assets/manifest.json`、`tools/cc1plus.mjs/.wasm`等、`assets/fs/**`、`assets/libs/*` | ○ |
| `cdn.jsdelivr.net/npm/avr8js@0.21.1/+esm` | Arduinoエミュレーター（ATmega328P実行、MIT） | ○ |
| `cdn.jsdelivr.net/npm/@wokwi/elements@1.9.2/*` | diagram.jsonエディター／エミュレーターの部品画像 | 未実測（本番でdiagram.jsonエディター／エミュレーターを開いたが、ヘッドレスChromeではWebviewが空白で取得が走らなかった） |
| `cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs` / `pdf.worker.min.mjs` | PDF表示（pdf.js） | 未実測（本番でPDFを開いたが、ヘッドレスChromeではWebviewが空白で取得が走らなかった） |
| `cdn.jsdelivr.net/npm/@specy/x86@7.0.0/*` | Linux ELF実行（blink） | ○（`dist/index.mjs`等） |
| `cdn.jsdelivr.net/npm/fzstd@0.1.1/esm/index.mjs` | zstd展開（.deb等） | ○（zstd圧縮.deb展開） |
| `cdn.jsdelivr.net/gh/arduino/arduino-examples@1.10.2/examples/*` ほか `gh/arduino/ArduinoCore-avr@1.8.6/libraries/*`、`gh/arduino-libraries/Servo@1.2.2/examples/*`、`gh/arduino-libraries/LiquidCrystal@1.0.7/examples/*` | Arduino公式サンプル取得 | ○（公式Blink。ほか3件の取得元は未実測） |

注: C/C++・Pythonファイルを開いただけで clangd / Pyright /
avr-gcc manifest 等の取得が走る（言語サーバの先行ロード）。
ファイルを開かない限り通信しない。

## 拡張機能（Open VSX）

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `open-vsx.org/vscode/gallery/extensionquery`（POST） | 任意（拡張機能検索） | 拡張機能ギャラリー検索 | ○ |
| `open-vsx.org/vscode/asset/**` | 任意 | 検索結果アイコン等の資産（実体へリダイレクト） | ○ |
| `openvsx.eclipsecontent.org/**` | 任意 | アイコン等の実体配信 | ○ |
| `open-vsx.org/vscode/unpkg/<publisher>/<name>/<version>/extension` ほか | 任意（インストール時） | 拡張機能本体の取得（.vsixファイルではなく展開済みファイル群。実測: mechatroner.rainbow-csv） | ○ |

## パッケージ取得

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `registry.npmjs.org/<パッケージ名>`、`registry.npmjs.org/<名前>/-/<tarball>.tgz` | 任意（npm install） | npmパッケージ取得 | ○（lodash） |
| `cdn.jsdelivr.net/pyodide/v314.0.8/full/*.whl` | 任意（pip install） | Pyodide同梱wheel（requests等はここから取得された） | ○ |
| `pypi.org/*`、`files.pythonhosted.org/*` | 任意（pip install） | 同梱されていないPyPIパッケージの取得（micropip経由） | ○（tabulate: `pypi.org/simple/tabulate/`、`files.pythonhosted.org/packages/**/*.whl`） |

## git

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `cors.isomorphic-git.org/github.com/<owner>/<repo>.git/info/refs`（GET）、`.../git-upload-pack`（POST） | 任意（git clone/fetch/pull） | GitHubへのCORSプロキシ経由アクセス | ○（octocat/Hello-World clone） |
| `cors.isomorphic-git.org/<ホスト>/<パス>/info/refs?service=git-receive-pack`（GET）、`.../git-receive-pack`（POST） | 任意（git push） | push時の送信先 | ○（info/refs到達を実測し401。認証情報なしのためPOST本体は未実測） |

gitの通信先ホストはcloneするリポジトリのURL次第で変わる
（プロキシのパス部分に入る）。直接 `github.com` へは接続しない。

## Arduinoライブラリ

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `downloads.arduino.cc/libraries/library_index.json.gz` | 任意（ライブラリ検索・インストール） | ライブラリ索引 | ○ |
| `downloads.arduino.cc/libraries/github.com/arduino-libraries/Servo-1.3.0.zip` 等 | 任意（インストール時） | ライブラリzip本体 | ○（Servo） |

## 共同編集

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `y-webrtc-eu.fly.dev`（wss） | 任意（共同編集開始時） | y-webrtc既定の公開シグナリングサーバ。設定 `browser-ide.collab.signalingUrls` で差し替え可能 | ○（接続試行を実測。実測時はサーバが503を返し接続成立せず） |
| 参加者同士のWebRTC DataChannel（P2P、UDP） | 任意 | ファイル同期・チャット本体 | 未実測（シグナリングサーバ503のため接続成立せず） |

## Google Drive連携

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `accounts.google.com/gsi/client` | 任意（Drive接続時） | Google Identity Services（認証専用ページdrive-auth.htmlから読み込み） | ○（ローカル配信で読み込み確認。本番未実測） |
| `apis.google.com/js/api.js` | 任意（Drive取り込み時） | Google Picker読み込み | ○（同上） |
| `docs.google.com/*` | 任意（Drive取り込み時） | Picker iframe | 未実測（実アカウントログインが必要） |
| `www.googleapis.com/drive/v3/*`、`www.googleapis.com/upload/drive/v3/*` | 任意（Drive同期時） | Drive REST API（専用フォルダ同期） | 未実測（同上） |
| `oauth2.googleapis.com/revoke` | 任意（Drive切断時） | トークン失効 | 未実測（同上） |

## Dropbox連携

| ドメイン／パス | 必須/任意 | 用途 | 実測 |
|---|---|---|---|
| `www.dropbox.com/oauth2/authorize` | 任意（Dropbox接続時） | OAuth認可（認証専用ページdropbox-auth.htmlから遷移） | ○（実アカウント接続を実機確認、2026-12-19） |
| `api.dropboxapi.com/oauth2/token`、`api.dropboxapi.com/2/*` | 任意（Dropbox接続・同期時） | トークン取得・更新、ファイル一覧・削除・履歴等のAPI | ○（同上） |
| `content.dropboxapi.com/2/*` | 任意（Dropbox同期時） | ファイルのアップロード／ダウンロード | ○（同上） |

## まとめ（最小構成）

- IDE本体だけ使う場合: `code-static.pages.dev` のみ必須
- C/C++/Python/Arduinoを使う場合: 上記に加え
  `cdn.jsdelivr.net`（＋C/C++補完に `unpkg.com`、
  Python補完に `data.jsdelivr.com`）
- プレビュー: `code-static-prev-host.pages.dev`
- apt: `code-static-apt-cors.aokpcgithub.workers.dev`
- 拡張機能: `open-vsx.org`、`openvsx.eclipsecontent.org`
- npm: `registry.npmjs.org`／pip: `pypi.org`、
  `files.pythonhosted.org`
- git: `cors.isomorphic-git.org`
- Arduinoライブラリ: `downloads.arduino.cc`
