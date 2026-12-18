# 同一オリジンプレビューのJS既定拒否とDrive同期対象

## 使い方

### プレビュー

コマンドパレット「Browser IDE: フォルダをプレビュー配信」
（Ctrl+Alt+V）でフォルダを選ぶと、エディタ横にプレビューが
表示され、保存でライブリロードされます。

- 既定は別オリジンのプレビューホスト経由で、JavaScriptも
  動きます
- 設定 `browser-ide.preview.hostUrl` を空にすると同一オリジン
  フォールバックになります。この場合、既定ではJavaScript
  実行が拒否され、警告通知とプレビュータブのバナーで
  設定へ案内されます
- JS拒否中は表示もプレビュータブ（iframe）内に限られます。
  新規タブ・直接のURL指定・外部サイトからの埋め込みでは
  開けません（403）
- 同一オリジンでJSを許可するには設定
  `browser-ide.preview.sameOrigin.allowScripts` を明示的に
  有効化してください（信頼できる自分のコード専用。変更は
  即時反映されます）

### Google Drive同期

- 同期対象は `workspace/gdrive` 配下のみです。`gdrive` 外の
  ファイルは同期されません。対象は固定で、設定では変更
  できません（削除伝播事故の防止のため）
- 接続: アカウントメニュー「Google Driveにサインイン」または
  コマンドパレット「Browser IDE: Google Driveに接続」。
  接続だけではアップロードされません（明示保存が既定）。
  自動保存は設定 `browser-ide.drive.autoSave`
- 同期: ソース管理ビューの大きな「同期」ボタン（アップロード
  単独はドロップダウン）。Drive側更新の取り込みも含む
  双方向です
- 除外: `workspace/gdrive/.gdignore`（.gitignore互換書式）。
  `.git` / `node_modules` / `__pycache__` は常時除外
- 取り込み: 「Browser IDE: Google Driveからファイルを取り込み」
  でPickerから個別ファイルを `workspace/gdrive` へコピー
  できます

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
