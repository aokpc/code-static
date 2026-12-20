# 初回起動時の追加ファイル機構と avfs-files zip

## 使い方

初回起動時、「追加ファイルをダウンロードしています」の進捗通知を
出しながら、以下のファイルが `~/workspace/` 直下へ追加されます。
自動展開はされません。

| ファイル | 内容 | 使い方 |
|---|---|---|
| `code-static-cli-tools_1.1+debian13_amd64.deb`（3,090,406 B） | nano / find / tar / zip / unzip / vi / vim / make 入り単一deb | `dpkg -i ~/workspace/code-static-cli-tools_1.1+debian13_amd64.deb` |
| `code-static-demos-1.1.0.zip`（1,052,838 B） | 追加実装機能のデモプログラム群 | deb導入後に `unzip ~/workspace/code-static-demos-1.1.0.zip -d ~/workspace/demos` |
| `code-static-feature-docs-1.0.0.zip`（38,626 B） | 本ドキュメント集 | deb導入後に `unzip ~/workspace/code-static-feature-docs-1.0.0.zip -d ~/workspace/feature-docs` |

- 既存ファイルは上書きされません。不足分だけ取得されます
- 完了後は通知も再取得もありません。追加後にファイルを削除
  しても再追加されません
- 取得に失敗した場合は完了扱いにならず、エラー通知の再試行
  ボタン、または次回起動で不足分だけ再試行されます
- 専用設定はありません（無効化設定は廃止済み）

後から追加・更新されたファイル（feature-docs zip、世代3の
demos zip 1.1.0）は、既に完了済みのプロファイルにも一度だけ
届きます。その際、削除済みの旧世代ファイルが再追加されることは
ありません。

## code-staticでの実装方法

- 定義は `src/core/initial-files-core.js` の `INITIAL_FILES`
  （assetPath / fileName / bytes / sha256 / 追加世代 `since`）。
  取得・照合・書き込みは `src/core/initial-files.ts`
- 同一オリジンの `public/` 配下資産を取得し、サイズと
  SHA-256をピンと照合してから `~/workspace/<file>` へ
  「無い場合のみ」書き込みます
- 完了判定は世代番号で管理します。旧方式の完了マーカー
  （`code-static.initialFiles.v1.completed`）があるプロファイルは
  世代1完了として扱い、それより新しい世代のファイルだけが
  対象になります。複数タブ同時起動は Web Locks で1本に
  まとめます
- 生成スクリプト: debは `scripts/build-cli-tools-deb.py`、
  demos zipは `scripts/build-demos-zip.py`、feature-docs zipは
  `scripts/build-feature-docs-zip.py`（いずれも決定的zip、
  生成後にピン値を更新。テストがピン一致を検証します）

### avfs-files zip（内部用）

C guestスタブ・Pythonシム・初期FSシードなど、従来JSへ
`?raw` で取り込んでFSへ供給していたファイル群は、
`public/avfs-files/code-static-avfs-files-1.2.5.zip`
（101,943 B、manifest同梱）にまとめられています。

- 起動時にサイズ・zipのSHA-256・ファイルごとのSHA-256を
  照合し、実FSの `/home/user/.local/avfs-files/` へ展開します
- 版数とzipハッシュが一致し全ファイルが揃っていれば取得
  しません。更新時は未変更の管理ファイルだけ書き換え、
  利用者が変更したファイルは上書きせず警告します。削除された
  ファイルは再取得・修復されます
- Service Workerのプリキャッシュ対象で、オフライン起動でも
  使えます。取得失敗時は既存コピーを使い、無ければ警告して
  起動を続けます
- 内容を変える場合は版上げ・zip再生成・ピン更新が必要です
  （`scripts/build-avfs-files-zip.py`）。guest/シムの編集反映には
  デーモン/Workerの再起動（リロード）が必要です

## 制限

- 追加ファイルの展開・導入は手動です（`dpkg -i` / `unzip`）。
  自動導入はしません
- 完了後に削除した追加ファイルは再配布されません。再入手
  したい場合はリポジトリの `public/` 配下から取得してください
- avfs-files zipの管理ディレクトリを直接編集した場合、その
  ファイルは更新時に上書きされず警告が出ます。元に戻すには
  ファイルを削除して再起動してください
