# preview-host（別オリジンプレビュー配信ホスト）

browser-ide の「フォルダをプレビュー配信」を、IDEとは別オリジンで実行するための
最小構成。Service Worker + コントローラページだけの静的サイトで、
GitHub Pages（カスタムドメイン）にそのまま置ける。

## なぜ別オリジンか

同一オリジン版（IDE本体のSWが `./preview/<id>/` を配信）では、配信コンテンツの
JSがIDEと同一オリジンで動くため、ワークスペース（IndexedDB）やIDEのDOMへ
アクセスできてしまう。別ドメイン（例 `swprev.staticode.f5.si`）に置けばブラウザの
同一オリジンポリシーで隔離される。

注意: `aokpc.github.io` 配下の別リポジトリは同一オリジンなので隔離にならない。
カスタムドメイン（サブドメインでよい）が必要。

## 仕組み

1. IDEが設定 `browser-ide.preview.hostUrl`（例 `https://swprev.staticode.f5.si/`）を
   読んで、このホストの `index.html` を credentialless な隠しiframeで読み込む
   （IDEのCOEP下で別オリジンを埋め込むための属性。ストレージは
   分離パーティションに入る）
2. コントローラ（controller.js）がSW（sw.js）を登録し、準備完了をIDEへ通知
3. IDEがフォルダのファイル群をpostMessageで送り、コントローラが
   Cache Storage（`browser-ide-preview-<セッションID>`）へ格納
4. プレビューURL `https://swprev.staticode.f5.si/preview/<セッションID>/` を
   SWがCache Storageから配信（index.html既定、MIME正確、404、Range対応）
5. ライブリロード: IDEが変更ファイルを送ってキャッシュを更新し、
   BroadcastChannelでプレビューページ（SWがHTMLに注入するスクリプト）へ
   通知して再読み込みさせる（パネル表示のみ）
6. 新規タブ表示: credentiallessパーティションのキャッシュはトップレベルから
   見えないため、IDEがファイル群をURLフラグメントでコントローラへ渡し、
   通常パーティションへ取り込んでからプレビューへ遷移する（合計700KBまで）

## デプロイ手順（GitHub Pages + カスタムドメイン）

1. 別リポジトリ（aokpc/code-static-prev-host）の直下に、この `preview-host/` の
   中身を置く（`index.html` / `controller.js` / `sw.js` / `mime.js` /
   `config.js` / `CNAME`）。CNAMEには `swprev.staticode.f5.si` が入っている
2. `config.js` の `allowedParents` を自分のIDEオリジンに合わせる
   （既定: `https://staticode.f5.si` と移行期間用に残した旧オリジン
   `https://aokpc.github.io`、ローカル開発用localhost。
   第三者がこのドメイン上に任意コンテンツをホストできないようにするため必須）
3. DNSにサブドメインのCNAMEレコードを追加する
   （例: `swprev.staticode.f5.si` → `aokpc.github.io`）
4. リポジトリの Settings → Pages で Source をブランチ（main / root）にし、
   Custom domain が `swprev.staticode.f5.si` になっていることを確認して
   Enforce HTTPS を有効化（証明書発行に時間がかかる場合がある）
5. IDE側の設定 `browser-ide.preview.hostUrl` の既定値は
   `https://swprev.staticode.f5.si/`。空にすると同一オリジン版を使う。
   接続できない場合はIDEが同一オリジン版へのフォールバックを確認する

## 隔離できること / できないこと

できる:
- 配信コンテンツのJSからIDEオリジンのIndexedDB（ワークスペース）・
  localStorage・DOM・Service Workerへのアクセスを遮断
- プレビュー側のCookie/ストレージをIDEと分離

できない:
- セッション同士の隔離: 全セッションがこのホストの同一オリジンを共有する
  ため、あるプレビューのJSは別セッションのCache Storage/ストレージを
  読み得る。完全隔離にはセッションごとのサブドメイン
  （ワイルドカードDNS + ワイルドカード証明書、Pages単体では不可）が必要
- ネットワーク送信の遮断: プレビューJSは外部へfetchできる
  （これは通常のWebページと同じ。CSPをSWで付ける拡張は可能だが未実装）
- ホスト自体の信頼性: このドメインで配信されるコンテンツは
  自分が同期したものだけ（allowlistで制限）だが、URLを知る人は
  誰でも閲覧できる。秘密情報を含むフォルダは配信しないこと

## 制約

- 同期はスナップショット方式（初回に全ファイル転送、以後は変更ファイルのみ）。
  上限は2000ファイル・合計64MB、`.git` / `node_modules` は除外
- IDEタブを閉じるとライブリロードは止まる。新規タブ表示は開いた時点の
  スナップショット（URLフラグメント転送、合計700KBまで）
- 未保存のエディタ変更は反映されない（保存時に同期）
