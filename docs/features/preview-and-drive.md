# 同一オリジンプレビューのJS既定拒否とDrive/Dropbox同期対象

## 使い方

### プレビュー

コマンドパレット「code-static: フォルダをプレビュー配信」
（Ctrl+Alt+V）でフォルダを選ぶと、エディタ横にプレビューが
表示され、保存でライブリロードされます。

- 既定は別オリジンのプレビューホスト経由で、JavaScriptも
  動きます
- 設定 `code-static.preview.hostUrl` を空にすると同一オリジン
  フォールバックになります。この場合、既定ではJavaScript
  実行が拒否され、警告通知とプレビュータブのバナーで
  設定へ案内されます
- JS拒否中は表示もプレビュータブ（iframe）内に限られます。
  新規タブ・直接のURL指定・外部サイトからの埋め込みでは
  開けません（403）
- 同一オリジンでJSを許可するには設定
  `code-static.preview.sameOrigin.allowScripts` を明示的に
  有効化してください（信頼できる自分のコード専用。変更は
  即時反映されます）

### Google Drive同期

- 同期対象は `workspace/gdrive` 配下のみです。`gdrive` 外の
  ファイルは同期されません。対象は固定で、設定では変更
  できません（削除伝播事故の防止のため）
- 接続: アカウントメニュー「Google Driveにサインイン」または
  コマンドパレット「code-static: Google Driveに接続」。
  接続だけではアップロードされません（明示保存が既定）。
  自動保存は設定 `code-static.drive.autoSave`
- 同期: ソース管理ビューの大きな「同期」ボタン（アップロード
  単独はドロップダウン）。Drive側更新の取り込みも含む
  双方向です
- 除外: `workspace/gdrive/.gdignore`（.gitignore互換書式）。
  `.git` / `node_modules` / `__pycache__` は常時除外
- 取り込み: 「code-static: Google Driveからファイルを取り込み」
  でPickerから個別ファイルを `workspace/gdrive` へコピー
  できます

### Dropbox同期

- 同期対象は `workspace/dropbox` 配下のみ（固定、mainのみ）。
  Dropboxアカウント全体（Full Dropbox）が対象です。他アカウント
  から共有されたフォルダも編集できるようにするためで、同期範囲は
  `.dbignore` で明示的に絞ります
- Dropboxアプリ名は `code-static`。App keyは埋め込み済みで、
  設定は不要です。code-staticはDropbox, Inc.と提携・推奨関係に
  ありません
- 接続: アカウントメニュー「Dropboxにサインイン」または
  コマンドパレット「code-static: Dropboxに接続」。接続中は
  Dropboxアカウント名が表示されます（`account_info.read`）。
  接続だけでは
  アップロードされません（明示保存が既定）。自動保存は設定
  `code-static.dropbox.autoSave`
- 初回連携時、Dropboxルート直下のフォルダ全て＋ファイル全てを
  `workspace/dropbox/.dbignore` へ除外として書き込みます。
  初期状態では `.dbignore` 以外何も同期されず、行を消した項目
  だけが同期対象になります。後から増えたルート直下項目も
  検出時に `.dbignore` へ追記して除外し通知します
- 同期・SCM・ガター・変更履歴・3-way自動マージ・競合処理は
  Google Drive連携と同じです

## code-staticでの実装方法

### プレビューJS拒否

同一オリジンプレビューはService Workerが配信します。SWが
付けるCSPで、インライン/外部スクリプト、イベントハンドラ、
`javascript:` URL、Workerスクリプトをブロックします。
ライブリロード用スクリプトだけはレスポンスごとのnonceで
通します。あわせて、JS拒否中はSWが要求の種類を見て、
プレビュータブのiframe表示とその配下のサブリソース
（CSS・画像・fetch・ライブリロード）だけを通し、
トップレベル遷移や無関係クライアントからの取得は403に
します。外部サイトからのiframe埋め込みはreferrer判定と
CSP `frame-ancestors 'self'` で塞ぎます。
別オリジンプレビューホストは影響を受けません。
Node http疑似サーバは対象外です。

理由: 同一オリジンでプレビュー内JSが動くと、IDE本体の
オリジン（IndexedDB内のgitトークン等）へ届いてしまうため
です。

### Drive同期対象

- 実体は `/home/user/workspace/gdrive`。接続・同期・一覧時に
  無ければ作成されます
- `.gdignore` は `workspace/gdrive/.gdignore`。旧位置
  `workspace/.gdignore` があれば内容を引き継ぎ、旧ファイルは
  削除しません
- SCM表示、変更行ガター、変更履歴、Picker取り込み、
  復元・コピー先はすべて `workspace/gdrive` に揃っています
- 旧方式（ワークスペース全体同期）のベースラインは
  `localRoot` が無いものとして破棄され、初回同期として
  扱われます。旧対象ファイルの削除がDriveへ伝播することは
  ありません
- アクセス範囲は `drive.file` スコープで、専用フォルダと
  Pickerで選んだファイルだけです。競合は行単位3-way
  自動マージ（重なる変更のみ競合として残ります）

## 制限

- Googleドキュメント等のGoogleネイティブ形式は読み書き
  しません（スキップされます）
- 接続は約1時間有効で、期限切れ後は再接続が必要です
  （リフレッシュトークンは保持しません）
- `drive.file` の制約で、Drive上の既存フォルダを丸ごと
  読み込むことはできません。Pickerでの個別取り込みのみです
- async-vfs移行後・同期対象変更後の実アカウントでのDrive
  操作は未検証です（モックでのQAと、未接続時のSCM表示確認
  まで）
- アップロード直後にSCM表示の反映が一瞬遅れる場合があります

### Dropbox同期対象

- 実体は `/home/user/workspace/dropbox`。接続・同期・一覧時に
  無ければ作成されます
- 認証はOAuth 2.0 authorization code + PKCE（公開クライアント、
  app secret不使用）。認証専用ページ `dropbox-auth.html` を
  SW素通しで開き、結果はBroadcastChannelで受け取ります。
  リフレッシュトークンはIndexedDB `code-static-secrets` へ
  保存し、失効時は自動更新します
- `.dbignore` は `workspace/dropbox/.dbignore` で常に同期対象。
  除外対象はアップロードもダウンロードも削除伝播もせず、
  基準状態は残ります（除外を外したときに競合扱いになりません）
- 同期判定は `src/dropbox/sync-core.js`、自動マージは
  `src/drive/merge.ts` を再利用します。8MiB超のアップロードは
  upload session（8MiBチャンク）で送ります
- 制限: チーム／共有フォルダの名前空間はルート名前空間のみ対象。
  空フォルダは同期しません。パスは大文字小文字を区別する
  ローカル側と、区別しないDropbox側で食い違う場合があります。
  実アカウント操作は要確認です
