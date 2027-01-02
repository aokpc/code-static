# cache.zip 設計（復旧ページからの適用）

2027-01-02 設計。実装はまだしない。

## 目的

- 低速通信環境でのアップデート: cache.zip を速い回線・別端末・USB 等で入手して持ち込み、遅い回線で 1,189 件を個別取得せずに済ませる
- バージョン固定: 特定版の cache.zip を適用したらその版で固定し、勝手に新しい資産へ更新されない
- IDE 本体が壊れて起動しない場合の入口である復旧ページから適用できる

前提の実測（2027-01-02）:

- 一括ダウンロード対象は 1,189 件、表示容量約 283MB（bytes 既知分の下限）。実容量は約 467MB 水準で、差は bytes 不明分（clangd.wasm 約 61.6MB 等）と通常利用分・直前世代保持・二重保存
- GitHub Release 資産へのブラウザからの直接 fetch は不可。302 先 `release-assets.githubusercontent.com` に CORS ヘッダが無い。GitHub API 経由でも 302 先は同じ。API のメタデータ取得だけは CORS 可だが、未認証レート制限 60 回/時/IP
- Release 資産は 1 ファイル 2GiB 未満、1 Release 1,000 資産まで、総容量・帯域制限なし
- 復旧ページ `public/recovery.html` は単体 HTML・インライン JS で、SW がナビゲーションを素通しする。現行機能はストレージ消去のみ。オフラインでは開けない（プリキャッシュ済みコピーはあるが配信されない）
- バージョン固定の仕組みは現状無い。ナビゲーション network-first、SW 自動更新確認（30 分＋タブ表示時）、activate 時の旧世代削除、SWR 再検証の 4 経路がオンライン接続で固定を壊す

## 1. cache.zip の中身

### 入れるもの

一括ダウンロード対象のうち、同一オリジンと CDN ツールチェーン分を入れる。単位は「キャッシュ名 × URL キー × 本文 × Content-Type」。SW 配信は本文＋Content-Type から再現でき、COOP/COEP/CORP は配信時に合成される。Vary / Content-Encoding / Content-Length は保存しない（ギャラリー・プレビューホストの正規化方式に倣う）。

| 区分 | 内容 | 備考 |
|---|---|---|
| アプリ本体 | offline-manifest の全資産（398 件・約 189MB） | ハッシュ付き assets、openjdk21、tkinter、blink-fork、typeshed zip、index/mobile HTML 等 |
| ツールチェーン | clang、clangd、Pyodide＋pygame-ce/micropip、Pyright worker、pdf.js 副資産、Arduino 資産・example、misc | 版固定 CDN URL をキーにする。件数の支配項は Arduino ヘッダ等の小ファイル群で、zip 化の効果が最も大きい |
| PySide6 wheel | 専用キャッシュ分 | app キャッシュとの二重保存は zip 側では 1 件にし、適用時に両キャッシュへ入れるか専用のみにするかは実装時に決める |
| 初回追加ファイル | cli-tools / demos / feature-docs | ワークスペース FS 配置分。世代マーカー（localStorage）も合わせて書く |

入れないもの:

- プレビューホスト資産: 別オリジンの Cache Storage へ IDE 側から書けない。温め接続（オンライン 1 回、小容量）が唯一の経路で、zip 適用後に案内する
- ギャラリー拡張: インストール記録が IndexedDB 側にあり、キャッシュだけ入れても次回 activate で掃除される。記録ごと移す設計は別途
- ユーザーデータ（ワークスペース、設定、トークン）: 対象外。cache.zip は資産のみ

### 形式

展開して各キャッシュへ振り分ける形式にする。Cache Storage の生ダンプ形式はブラウザ依存で持ち運べないため使わない。

```
cache.zip
├─ cache-manifest.json
└─ files/
   ├─ app/<相対パス>          # 同一オリジン分。適用時に document.baseURI で URL 化
   └─ toolchain/<sha256>      # CDN 分。本文はハッシュ名、URL は manifest 側
```

- 同一オリジン分は相対パスで持つ。pages.dev ルートと github.io サブパスでキャッシュキーが変わるため
- CDN 分は絶対 URL（クエリ付き索引 URL 含む）を manifest に持ち、本文ファイル名は内容ハッシュにする
- precache キー `./` は `index.html` から複製生成する
- 圧縮は zip + deflate。既圧縮形式（wasm、gz、whl、zip、deb 等）は store 格納。推定サイズは約 200〜250MB（アプリ本体のみなら約 120MB）。brotli/zstd は展開に wasm デコーダが要るため使わない
- Zip64 は生成しない（2GiB 未満・65,535 ファイル未満に収まる）

### cache-manifest.json

現行 offline-manifest.json は path + bytes のみで per-file ハッシュが無いため、cache 用に別 manifest を持つ。

```json
{
  "format": 1,
  "version": "07c323f8a0dc",
  "gitSha": "...",
  "createdAt": "2027-01-02T00:00:00Z",
  "entries": [
    {
      "cache": "app",
      "url": "assets/app-XXXX.js",
      "file": "files/app/assets/app-XXXX.js",
      "bytes": 10160000,
      "sha256": "...",
      "contentType": "text/javascript"
    }
  ],
  "initialFilesGeneration": 3,
  "totalBytes": 0,
  "zipSha256": "..."
}
```

- `version` は既存ビルドバージョン（dist 全内容の SHA-256 先頭 12 桁）。アプリ版と資産版が 1 対 1 に対応する
- 全エントリに bytes + SHA-256 + Content-Type を持たせる。版なし固定パス資産（blink-fork、HTML、アイコン等）の差分検出と完全性検証に必須
- `zipSha256` は zip 自体のハッシュ。manifest 内に書くと自己参照になるため、Release 資産として別ファイル `cache.zip.sha256` に置き、manifest 側はエントリ単位の検証に使う

## 2. GitHub Release での提供

- タグ: `cache-<version12>`（例 `cache-07c323f8a0dc`）。prerelease として公開し、`releases/latest` を汚さない。参照は正確なタグ指定に統一する
- 資産: `cache.zip`、`cache-manifest.json`（単体でも取得できると差分判定に使える）、`cache.zip.sha256`
- 旧版は長期保持できる（保存期限・総容量制限なし）。保持ポリシーは直近 10 版＋節目版を残し、それ以前は手動削除
- Immutable releases は有効化しない。全 Release が対象になり、壊れた資産を同タグで直せないため。「公開済み資産は差し替えない」運用ルールで始める
- 生成は CI（別ワークフロー `cache-release.yml`）。現行 pages.yml は legacy を checkout する構成なので混ぜない。トリガーは workflow_dispatch かタグ push に絞る（毎 push で作るとタグが際限なく増える）
  - 手順: checkout(main) → npm ci → build → manifest 生成（per-file sha256 追加）→ CDN 資産取得 → zip 生成（決定的: パス順・タイムスタンプ固定、既圧縮は store）→ sha256 算出 → `gh release create cache-<version> --prerelease` で添付
  - 権限はジョブ単位で `contents: write` のみ。`gh` CLI はランナーにプリインストール済み
  - 同タグ Release が既にあればスキップして冪等にする
- 分割は不要（2GiB 上限に対し数百 MB）

## 3. 復旧ページからの適用フロー

### 取得経路の比較

| 方式 | 可否 | 評価 |
|---|---|---|
| 手動ダウンロード→ファイル渡し | 可 | 追加インフラ不要。低速回線・オフライン搬送・復旧用途に最強。基本線にする |
| ページから Release を直接 fetch | 不可 | CORS 無し（実測）。no-cors は opaque で展開・検証不可 |
| CORS プロキシ経由で直接取得 | 可 | 既存 apt-proxy-worker の方式を流用。許可リストを `github.com`＋`release-assets.githubusercontent.com`、パスを `aokpc/code-static/releases/download/cache-*/...` に限定。Range 透過でレジューム可 |
| R2 ミラー | 可 | CORS・Range を自前制御できるが、Release との二重管理になる |
| Pages 同一オリジン分割配置 | 可 | 25MiB/file 制限で分割が必要。旧版保持ができず版固定と相性が悪い |

推奨: 手動渡しを常設の基本線とし、直接取得は CORS プロキシ経由を拡張として足す。プロキシ経由なら Range 部分取得による差分更新（§4）も使える。

### 適用手順（手動渡し）

1. 復旧ページに zip 選択 UI（input file＋drag&drop）を追加する。インライン完結を守り、外部 JS/CSS は足さない（SW 素通しページのサブリソース問題を避けるため）。zip 展開は `typeshed-zip-core.js`（依存なし索引型パーサ）を原型に素 JS へ写す
2. 中央ディレクトリだけ読み、cache-manifest.json を先に検証する: format、version、エントリ数、総容量、適用先オリジンとの対応。版が現行サーバ版と異なる場合は「固定版として適用する」旨を表示して確認を取る
3. 事前表示: カテゴリ別件数・容量、現在の使用量と空き容量（`navigator.storage.estimate()`）、永続化状態、既存キャッシュとの差分（追加・置換・削除件数）
4. 適用はエントリ単位ストリーミング: `File.slice()` で圧縮範囲を切り、`DecompressionStream('deflate-raw')` → SHA-256 照合 → `cache.put(url, new Response(stream, {headers:{'Content-Type':...}}))`。zip 全体・展開後全体をメモリに載せない
5. 原子性: 全エントリ検証完了後に版マーカーを更新する。途中失敗時は適用済み分を残すか巻き戻すかを表示して選ばせる。既定は「残して再実行で差分適用」
6. 完了後: 固定モード有効化（§5）、初回追加ファイル配置と世代マーカー更新、プレビューホスト温めの案内、IDE への導線

差分適用: 既存キャッシュに同一 URL・同一 SHA-256 のエントリがあれば put を省略する。現行一括取得の差分判定（全キャッシュ横断・存在確認中心）は完全性確認に使えないため、manifest の SHA-256 で全件照合する。64MiB 超（clang core 74.47MB）もストリーム照合で上限問題を回避できる。

### 直接取得（プロキシ経由、拡張）

- チャンク分割（4〜8MiB）＋Range 再開＋進捗の OPFS 永続化で、切断・リロード後も再開可能にする
- 署名 URL の有効期限は約 1 時間。プロキシは Range リクエストごとに上流リダイレクトを解決し直し、署名 URL をキャッシュしない
- 並列接続は 2〜4 を上限に適応制御する（低帯域では並列が逆効果）

## 4. 差分更新

低速回線対策の本命はバイナリ差分ではなくファイル単位差分。assets 340 件はハッシュ付きファイル名で、内容不変なら名前も不変。大容量の無ハッシュ資産（openjdk 66.53MB、pyside6 whl 13.39MB 等）は更新頻度が低い。通常のアプリ更新では変更ファイル合計が数 MB〜十数 MB に収まる見込み（連続 2 ビルドの manifest 比較で実測が要る）。

| 方式 | 内容 | 評価 |
|---|---|---|
| A. 差分 zip 資産 | `delta-<from>-<to>.zip` に変更ファイル＋削除リスト | 手動渡し・直接取得の両方で使える。直近 2〜3 版分のみ生成し、それ以外は full へフォールバック |
| B. full zip への Range 部分取得 | 中央ディレクトリを Range 取得し、変更エントリ範囲だけ取得 | 資産 1 個で任意旧版から差分更新可。プロキシ/R2 前提。手動渡しでは使えない |
| C. バイナリ差分 | bsdiff / zstd --patch-from | 大きく変わる単一ファイルに有効だが wasm 実装同梱と複雑度が高い。第 2 段階 |

推奨: まず A（差分 zip）。直接取得を足す段階で B を検討する。C はファイル単位差分で不足が実測されてから。

## 5. バージョン固定

固定は復旧ページ単体では実現できない。固定モードを新設し、次を止める。

- SW 更新確認（30 分間隔・タブ表示時）の停止
- ナビゲーション network-first の cache-first 化（固定版 index.html を返す）
- SWR 再検証の停止（非 assets 同一オリジン資産の上書き防止）
- activate 時掃除（app / toolchain / gallery）の固定版保護
- 自己修復（ハッシュ資産 404 時のキャッシュ全削除＋リロード）の抑止
- 一括ダウンロード実行時の manifest version 照合（固定版と不一致なら実行拒否か、固定版 manifest を使用）

固定状態の保持:

- 固定フラグと固定 version は、SW とページの両方が読める場所に置く。候補は Cache Storage 内の専用エントリか IndexedDB。localStorage は SW から読めないため不可
- 固定フラグを読むのは現行のページ/SW コードであり、将来版が尊重する保証は設計で担保する。固定モードの判定コードは SW の最上部に置き、削除・変更時は DESIGN.md に理由を残す運用にする

SW スクリプト自体は zip から適用できない。ブラウザはサーバ上の SW URL のバイト列で更新判定するため、サーバが新版を配信している環境では、オンライン接続で新 SW が install され precache の reload 取得（約 8.5MiB）を経て固定版キャッシュが掃除される。固定モード（更新確認停止）が必須で、更新適用時は「zip 適用 → 固定解除 → SW 更新」の順序にする。サーバが固定版と同一なら現行のままでも固定は保たれる。

固定解除・版上げの導線:

- 復旧ページと IDE コマンドパレットの両方に「固定解除」を置く。解除後は通常の SW 更新経路に戻り、次回オンライン接続で最新版へ進む
- 版上げは新しい cache.zip の適用（差分 zip でも可）で、適用完了時に固定 version を更新する
- 固定中であることは IDE 起動時に表示する（版番号付き）。固定を忘れて古い版を使い続ける事故を防ぐ

復旧ページ自体の陳腐化: `_headers` で no-cache 対象外のため、デプロイ直後は旧版の復旧ページが HTTP キャッシュから出得る。zip 取り込み機能を足しても、IDE が壊れた利用者には古い復旧ページが表示される可能性がある。復旧ページの HTML には no-cache を付けるか、機能追加時に案内文で再読み込みを促す。

ついでに直す既存不具合:

- 復旧ページの設定・ログ項目が DB 名でなくストア名（`vscode-userdata-store` 等）を指し、個別消去が no-op。実 DB は `vscode-web-db`
- recovery.html がプリキャッシュに入っているが SW 素通しで配信されず、オフラインで開けない。固定・復旧の入口として、プリキャッシュ済みコピーを network-first＋キャッシュフォールバックで配信するか判断する

## 6. 容量問題への対処

zip 持ち込みは通信量とリクエスト数を減らすが、展開後の Cache Storage 使用量は減らない。永続化無効環境の Quota exceeded（481〜541 件失敗）は zip では解決しない。復旧ページ経由で改善するのは次:

- 適用前に総容量と空き容量を突き合わせ、不足なら開始前に止めてカテゴリ選択（アプリ本体のみ、ツールチェーン除外等）を提示できる
- 大きい順取得による「小ファイル大量失敗」の偏りが無く、優先順位（アプリ本体 → ツールチェーン → その他）で部分適用できる。アプリ本体だけ入ればオフライン起動は成立する
- 旧キャッシュと新キャッシュの共存による一時倍増を避けるため、適用前に旧世代キャッシュの削除を選択できる（固定版適用時は旧版を残す選択も）
- wheel・initial の二重保存（約 17.6MB）を zip 側で 1 件化し、適用時に必要なキャッシュへだけ入れる
- `navigator.storage.persist()` の要求と、永続化状態・実効上限の警告表示

表示上限（約 10GB）と実効上限（使用量 424〜452MB 付近で失敗）の乖離はブラウザ側の挙動で、事前判定は保守的に行う。

## 7. セキュリティ

任意 zip を受け付けることは、同一オリジンへ任意資産（JS/WASM）を入れることと等しい。適用した資産は IDE 本体として実行され、ワークスペース・トークン（IndexedDB `code-static-secrets`）へ到達できる。wasm-em .deb の信頼確認と同じ扱いにする。

- 適用前に信頼確認を表示する: 入手元（ファイル名、version、git SHA、生成日時）、任意コード実行である旨、固定モードになる旨
- 検証は 2 段: zip 自体の SHA-256（Release 資産 `cache.zip.sha256` と照合。手動渡しでは利用者が別途確認する導線も案内）と、エントリ単位の SHA-256（manifest 照合）
- 署名は第 1 段階では入れない。Release 資産の完全性は GitHub アカウントと CI の権限に依存する。Immutable releases の attestation は将来の選択肢
- zip 爆弾対策: 宣言サイズ累計と実展開累計の両方で上限打ち切り、パス正規化（`../`・絶対パス拒否、`archive-core.js` の `safeEntryPath` 相当）、重複エントリ拒否、manifest に無いエントリは適用しない
- 直接取得プロキシは許可リスト方式でオープンプロキシ化を防ぐ（§3）

## 8. 実装フェーズと変更箇所

| フェーズ | 内容 | 主な変更箇所 | 工数感 |
|---|---|---|---|
| 0 | manifest 生成（per-file sha256）と cache.zip 生成スクリプト、CI ワークフロー、Release 公開 | `vite.config.ts`、`scripts/build-cache-zip.*`、`.github/workflows/cache-release.yml` | 中 |
| 1 | 復旧ページへ zip 取り込み UI＋適用（手動渡し、差分適用、信頼確認、進捗） | `public/recovery.html`（インライン完結） | 中〜大 |
| 2 | 固定モード（SW 更新確認停止、network-first 例外、SWR 停止、掃除保護、自己修復抑止、固定表示・解除導線） | `public/coi-serviceworker.js`、`src/core/offline-cache.ts`、コマンドパレット | 大 |
| 3 | 差分 zip 資産と適用 | CI、`public/recovery.html` | 中 |
| 4 | CORS プロキシ経由の直接取得＋Range 再開 | `apt-proxy-worker/`、`public/recovery.html` | 中 |
| 5 | 容量対策（カテゴリ選択適用、二重保存解消、旧世代保持見直し） | `src/core/offline-cache.ts`、`public/recovery.html` | 中 |

フェーズ 1 だけでも「持ち込み適用」は成立するが、オンライン接続で固定が壊れるため、版固定を目的に含めるならフェーズ 2 までが一体。低速回線でのアップデートだけならフェーズ 0〜1＋3 で足りる。

未決事項:

- 連続ビルド間の変更ファイル量（差分効果の実数）
- 固定フラグの置き場所（Cache Storage 専用エントリか IndexedDB か）と、将来版が尊重する担保方法
- 復旧ページのオフライン配信（プリキャッシュ済みコピーの扱い）と no-cache 化
- wheel の二重保存を専用キャッシュのみに寄せられるか（loader 側の参照確認が要る）
- プロキシ経由直接取得の実スループットと、学校フィルタ環境での到達性
- モバイル実機での展開メモリと容量上限
