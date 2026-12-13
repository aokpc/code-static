# browser-ide

vscode.dev風の静的ページで、仮想シェル / 仮想FS / Chromeフォルダ編集・同期 /
C(clang) / Python / clangd相当 / Python拡張相当 / git を実現するプロジェクト。
設計は [DESIGN.md](DESIGN.md) を参照。

エディタ基盤は @codingame/monaco-vscode-api（本物のVSCode workbench埋め込み）、
配信はGitHub Pages想定。

## 現状（Phase 1: 基盤）

- VSCode workbenchが起動し、エクスプローラ・タブエディタ・ターミナルパネルが表示される
- オーバーレイFS上のサンプルワークスペース（README.md / main.c / main.py）を表示・編集できる
  （メモリ上のみ。リロードで初期化される）
- C / Python / Markdown / JSON のシンタックスハイライト
- カスタム拡張（localExtensionHost）で疑似ターミナルプロファイル
  「Browser IDE Shell」を登録。最小シェル（help / echo / ls / cat / pwd / cd /
  clear / whoami / date、履歴・行編集つき）がサンプルワークスペースと連動して動く
- GitHub Pages向け: `base: './'`、coi-serviceworkerでcross-origin isolationを後付け

未実装: 仮想FSの永続化（ZenFS）、フォルダを開く（File System Access）、
clang / python実行、git、clangd / pyright（LSP）。

## 開発

```sh
npm install
npm run dev        # http://localhost:5173 （COOP/COEPヘッダ付き）
npm run typecheck
npm run build      # dist/ に出力（約24MB、メインchunk gzip約2.9MB）
npm run preview
```

## デプロイ（GitHub Pages）

mainへpushすると `.github/workflows/pages.yml` がbuildしてPagesへデプロイする。
リポジトリの Settings → Pages → Source を「GitHub Actions」にしておくこと。

## 構成

- `src/setup.ts` … workbenchのサービス構成・Worker・初期レイアウト
- `src/workspace.ts` … サンプルワークスペース（オーバーレイFS登録）とシェル用FSアダプタ
- `src/shell.ts` … UI非依存の最小シェル本体
- `src/terminal.ts` … 疑似ターミナルと既定ターミナル用バックエンド
- `src/main.ts` … 初期化とカスタム拡張（ターミナルプロファイル・コマンド）登録
- `public/coi-serviceworker.js` … COOP/COEP後付け用Service Worker

## 既知の制約

- extension host iframeは同一オリジン（GitHub Pagesは単一ドメインのため）。
  外部Web拡張を入れる場合はサンドボックス警告が出る。現状はギャラリー無効。
- ワークスペースはメモリ上のみで永続化されない（Phase 2でZenFS化）。
- シェルはパイプ・リダイレクト未対応。
