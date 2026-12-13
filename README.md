# browser-ide

vscode.dev風の静的ページで、仮想シェル / 仮想FS / Chromeフォルダ編集・同期 /
C(clang) / Python / clangd相当 / Python拡張相当 / git を実現するプロジェクト。
設計は [DESIGN.md](DESIGN.md) を参照。

エディタ基盤は @codingame/monaco-vscode-api（本物のVSCode workbench埋め込み）、
配信はGitHub Pages想定。

## 現状（Phase 3: clang / python実行）

- VSCode workbenchが起動し、エクスプローラ・タブエディタ・ターミナルパネルが表示される
- 仮想FSはZenFS（@zenfs/core + @zenfs/dom）が中核:
  - `/workspace` … IndexedDBバックエンドで永続化（リロードしても残る）。
    サンプル（README.md / main.c / main.py）は空のときだけ初期投入
  - `/tmp` … InMemory
  - `/mnt/<名前>` … 開いた実フォルダ（WebAccessバックエンド、直接編集）
- VSCode側はZenFSを裏に持つオーバーレイFSプロバイダで接続。
  エディタ保存・シェル操作のどちらも同じFSに直結し、変更イベントで
  エクスプローラに即反映される
- シェル（疑似ターミナル「Browser IDE Shell」）:
  help / echo / printf / ls [-la] / cat / pwd / cd / mkdir [-p] / touch / rm [-rf] /
  cp [-r] / mv / grep / wc / head / tail / env / export / clear / whoami / date、
  パイプ `|`、リダイレクト `>` `>>` `<`、`&&` `||` `;`、`$?`、履歴・行編集つき
- C実行: `clang main.c -o a.out && ./a.out`。YoWASP clang 22.0.0-git20695-13 を
  専用WorkerでjsDelivr CDNから遅延ロード（初回約23MB、進捗表示、以後キャッシュ）。
  cwd配下を仮想FSツリーへ変換してコンパイルし、生成物をZenFSへ書き戻す。
  `./a.out` は @bjorn3/browser_wasi_shim 0.4.2（npm同梱）でWorker実行。
  scanf等の対話入力、argv、cwd配下ファイルの読み書き（preopen）に対応。
  Ctrl+CでWorkerを落として止められる
- Python実行: `python main.py` / `python -c '...'` / `python -m module` /
  `python`（REPL）/ `python -m pip install <pkg>`（micropip）。
  Pyodide 314.0.8 を専用WorkerでCDNから遅延ロード。
  input()対話、traceback、終了コード、実行前後のcwd配下FS同期に対応。
  Ctrl+Cは割り込みバッファ（効かなければWorker再生成）
- stdin対話はSharedArrayBuffer + Atomics.waitのブロッキングチャネル
  （cross-origin isolation前提。無効時はEOFにフォールバック）
- フォルダを開く: コマンドパレット「Browser IDE: フォルダを開く」で
  showDirectoryPicker → `/mnt/<名前>` にマウントしてワークスペースフォルダに追加。
  ハンドルはIndexedDBに保存され、再訪時は通知または
  「Browser IDE: 前回のフォルダを再度開く」から権限再付与して復元できる。
  外部変更は3秒間隔ポーリング（.git / node_modules 除外、最大5000件）で検知
- C / Python / Markdown / JSON のシンタックスハイライト
- GitHub Pages向け: `base: './'`、coi-serviceworkerでcross-origin isolationを後付け

永続バックエンドにIndexedDBを選んだ理由: promises APIでトランザクション完了まで
待てるため書き込みの耐久性が単純で、権限も不要。OPFSの同期アクセスは
Worker専用でメインスレッドでは結局asyncになるため、実フォルダ用の
WebAccess経路と役割を分けた。

未実装: git、clangd / pyright（LSP）。

## 開発

```sh
npm install
npm run dev        # http://localhost:5173 （COOP/COEPヘッダ付き）
npm run typecheck
npm run build      # dist/ に出力（約24MB）
npm run preview
```

## デプロイ（GitHub Pages）

mainへpushすると `.github/workflows/pages.yml` がbuildしてPagesへデプロイする。
リポジトリの Settings → Pages → Source を「GitHub Actions」にしておくこと。

## 構成

- `src/setup.ts` … workbenchのサービス構成・Worker・初期レイアウト
- `src/vfs.ts` … ZenFS初期化・マウント、VSCode向けFSプロバイダ、
  シェル用FSアダプタ、外部変更ポーリング
- `src/folder.ts` … フォルダを開く / 前回のフォルダを再度開く（ハンドル永続化）
- `src/workspace.ts` … サンプルファイルと初期化入口
- `src/shell.ts` … UI非依存の最小シェル本体
- `src/tools.ts` … clang / wasm実行 / python のメインスレッド側（Worker管理・FS同期）
- `src/workers/` … clang.worker / wasm.worker / python.worker
- `src/stdin-channel.ts` … SABブロッキングstdinチャネル
- `src/tool-protocol.ts` … メイン⇄Workerの共通プロトコル
- `src/terminal.ts` … 疑似ターミナルと既定ターミナル用バックエンド
- `src/main.ts` … 初期化とカスタム拡張（ターミナルプロファイル・コマンド）登録
- `public/coi-serviceworker.js` … COOP/COEP後付け用Service Worker

検証用に `window.__browserIde`（mountDirectoryHandle / fs / vscode）を公開している。

## 既知の制約

- extension host iframeは同一オリジン（GitHub Pagesは単一ドメインのため）。
  外部Web拡張を入れる場合はサンドボックス警告が出る。現状はギャラリー無効。
- フォルダを開く機能はFile System Access API対応ブラウザ（Chrome / Edge）のみ。
  非対応ブラウザではコマンド実行時にその旨を表示する。
- 外部変更の検知はポーリングのため最大3秒遅れる。.git / node_modules 配下と
  5000件を超える分は対象外。自分の書き込み直後（約6秒以内）の外部変更は
  二重通知抑制に巻き込まれて通知されないことがある。
- clang / python の初回ロードはCDN依存（オフラインでは使えない）。
  コンパイル・実行の対象はcwd配下のみ（.git / node_modules / __pycache__ 除外、
  最大2000ファイル・合計64MB）。cwd外のソースは含められないため、
  プロジェクトルートで実行すること。
- stdinは行単位（cooked mode相当）。1文字単位の入力（getchar即時反応等）は
  Enterまで届かない。パイプのデータはテキストとして扱う。
- Pythonのファイル同期は実行前後の差分書き戻し。REPL中の書き込みは
  REPL終了時に反映される。micropipで入れたパッケージはWorker再生成で消える。
- wasm32のため `sizeof(long)==4`。C/C++のファイルI/Oはcwd配下のみ。
