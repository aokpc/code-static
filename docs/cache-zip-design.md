# cache.zip 設計（復旧ページからの適用・OPFS 保存）

2027-01-02 設計、同日改訂・フェーズ0〜3実装。フェーズ4差分zip・5容量対策は未実装。

改訂の決定事項:

- CORS プロキシはしない。GitHub Release からの直接取得は行わず、手動ダウンロード→復旧ページへファイル渡しのみ
- zip バージョン固定はしない。固定モードは設計から外す。適用した版は通常の更新条件で上書きされてよい
- Cache Storage 消去対策として、ユーザーの明示的なキャッシュ保存（コマンドパレット一括ダウンロード、zip 適用）は OPFS の専用ディレクトリに保存する
- OPFS と重複する Cache Storage 側は削除する
- ファイル更新時は、OPFS 上のキャッシュファイルを削除または更新する

## 目的

- 低速通信環境でのアップデート: cache.zip を速い回線・別端末・USB 等で入手して持ち込み、遅い回線で 1,189 件を個別取得せずに済ませる
- Cache Storage の消去（ブラウザの「キャッシュされた画像とファイル」消去、SW activate 時の世代掃除、自己修復のアプリキャッシュ全削除）で、明示的に保存したオフライン資産まで失わない
- IDE 本体が壊れて起動しない場合の入口である復旧ページから適用できる

前提の実測（2027-01-02）:

- 一括ダウンロード対象は 1,189 件、表示容量約 283MB（bytes 既知分の下限）。実容量は約 467MB 水準で、差は bytes 不明分（clangd.wasm 約 61.6MB 等）と通常利用分・直前世代保持・二重保存
- GitHub Release 資産へのブラウザからの直接 fetch は不可。302 先 `release-assets.githubusercontent.com` に CORS ヘッダが無い。直接取得は行わない（決定事項）
- Release 資産は 1 ファイル 2GiB 未満、1 Release 1,000 資産まで、総容量・帯域制限なし
- 復旧ページ `public/recovery.html` は単体 HTML・インライン JS で、SW がナビゲーションを素通しする。現行機能はストレージ消去のみ。オフラインでは開けない（プリキャッシュ済みコピーはあるが配信されない）。OPFS ルートの列挙は既に復旧ページから行っている
- OPFS の既存利用は VFS デーモン所有の `code-static-home`（records/chunks のチャンク形式、sync access handle）と `code-static-home-overlay-upper`。ワークスペース・rootfs はこの中にある
- 永続化無効環境では一括ダウンロードが容量上限（Quota exceeded）で 481〜541 件失敗し、オフライン起動できない場合がある。表示上限（約 10GB）と実効上限（使用量 424〜452MB 付近で失敗）が乖離している

## 1. 保存先の線引き（OPFS / Cache Storage）

明示保存と通常利用時キャッシュを区別する。

| 区分 | 保存先 | 対象 |
|---|---|---|
| 明示保存 | OPFS 専用 dir | コマンドパレット一括ダウンロード、復旧ページからの zip 適用で保存した分 |
| 通常利用時 | Cache Storage（現行どおり） | SW の cache-first / SWR / precache で入った分、ギャラリー拡張、プレビュー登録 |

- 明示保存分は OPFS のみに置き、Cache Storage へは書かない。保存完了後に、同じ URL の Cache Storage エントリ（app / toolchain / gallery 各キャッシュ横断）があれば削除する（重複削除、§4）
- 通常利用で後から同じ URL が Cache Storage へ入ることは、SW 配信順序（§3）で OPFS ヒット時に fetch 自体をしないため起きない。OPFS に無い URL だけが通常経路で Cache Storage へ入る
- アプリシェル最小限（index.html と precache コアファイル）も、明示保存済みなら OPFS から配信する。precache は OPFS に無い場合のフォールバックとして Cache Storage へ入れる（§3）。ブートストラップの入口である SW スクリプト自体はサーバ取得が必須で、どちらにも保存しない
- ギャラリー拡張はインストール記録が IndexedDB 側にあり対象外のまま。プレビューホスト資産は別オリジンで対象外（温め接続が別途必要）

OPFS が使えない環境（API 無し、probe 失敗、Safari プライベート等）では、明示保存も現行どおり Cache Storage へフォールバックする。保存先は事前表示に出す。

## 2. OPFS 専用 dir の構造

配置は OPFS ルート直下の `code-static-cache/`。既存の `code-static-home` / `code-static-home-overlay-upper` とは別ツリーで、VFS のチャンク形式とも干渉しない。復旧ページのストレージ消去 UI でも独立項目として扱える。

本文は内容アドレス方式で持ち、URL との対応は索引ファイル 1 件に集約する。

```
code-static-cache/
├─ index.json            # 索引（下記）
└─ objects/
   └─ <sha256 先頭2桁>/
      └─ <sha256>        # 本文そのもの（拡張子なし）
```

`index.json`:

```json
{
  "format": 1,
  "entries": {
    "app/assets/app-XXXX.js": {
      "sha256": "...",
      "bytes": 10160000,
      "contentType": "text/javascript",
      "source": "bulk",
      "savedAt": "2027-01-02T00:00:00Z",
      "version": "07c323f8a0dc"
    },
    "toolchain/https://cdn.jsdelivr.net/...": { "...": "..." }
  }
}
```

- キーは「キャッシュ区分 × URL キー」。区分は現行キャッシュ名に対応する論理名（`app` / `toolchain` / 専用キャッシュ分）。同一オリジン分は相対パス（pages.dev ルートと github.io サブパスでキーが変わらないため）、CDN 分は絶対 URL
- メタデータは索引側に持つ: SHA-256、bytes、Content-Type、保存経路（`bulk` / `zip`）、保存日時、保存時のビルド version。Vary / Content-Encoding / Content-Length は保存しない（現行の正規化方式に倣う）。COOP/COEP/CORP は配信時に合成される
- 内容アドレス方式の利点: 同一本文の重複保存が構造的に起きない（PySide6 wheel の二重保存問題が解消する）。更新は索引エントリの差し替えだけで、旧本文は参照が無くなった時点で GC する。zip 適用・一括取得の差分判定が「索引の SHA-256 と比較」だけになる
- 索引の更新は原子的置換にする。一時ファイルへ書いてから `move()` で置換する（`move` 非対応環境は二重スロット `index-a.json` / `index-b.json` ＋世代番号で代替）。本文オブジェクトは索引より先に書き終える。途中失敗で索引が指す本文が欠ける状態を作らない
- 索引の書き手はページ（コマンドパレット）、復旧ページ、SW（更新時 GC、§5）の 3 者。競合は Web Locks（`navigator.locks`）で直列化し、ロック取得後に索引を再読してマージする。Web Locks 非対応環境は再読マージのみで許容する（明示保存同士の同時実行は現実には起きない）
- 容量・永続化: OPFS はオリジン全体のクォータを Cache Storage・IndexedDB と共有する（§7）。明示保存の開始時に `navigator.storage.persist()` を要求する現行挙動を維持し、永続化状態と使用量・空き容量を事前表示に出す

## 3. Service Worker の配信経路

SW から OPFS を読む。`FileSystemSyncAccessHandle` は Dedicated Worker 専用で SW では使えないため、非同期 API（`getDirectory()` → `getFileHandle()` → `getFile()`）を使う。書き込み側も非同期（`createWritable()`）に統一し、sync handle の排他ロックを一切取らない（VFS デーモンの所有ロックとも競合しない）。

- SW 起動時に `index.json` を遅延ロードしてメモリに保持する（1,189 件規模で数百 KB）。索引の更新通知はページ→SW の postMessage で受け、メモリ索引を再読する。SW 再起動時は次回リクエストで読み直す
- 配信順序は OPFS → Cache Storage → ネットワーク。OPFS ヒット時は `getFile()` の File をそのまま Response body にする（Blob 裏付けでストリーミングされ、本文をメモリに載せない）。Content-Type は索引の値、COOP/COEP/CORP は現行どおり配信時に合成する
- 性能: ヒット判定はメモリ索引の参照のみ。本文取得は非同期 2 段（ハンドル解決＋File 化）で、Cache Storage の `match` と同程度のオーバーヘッドに収まる見込み。ただし実測は未了で、実装時に小ファイル多数（Arduino ヘッダ等）の連続取得で測ること。遅い場合はハンドルの LRU キャッシュを足す
- precache（SW install 時）: コアファイルごとに、OPFS 索引の SHA-256 が新ビルドのマニフェスト（§5）と一致すれば fetch も `cache.put` もしない（OPFS から配信される）。一致しない分だけ現行どおり取得して Cache Storage へ入れる。1 件でも失敗したら install を失敗させて旧 SW を保持する現行規則は維持する
- ナビゲーション network-first は維持する。オフライン時は OPFS の index.html を優先し、無ければ Cache Storage のコピーを使う
- OPFS 読み取りが失敗した場合は Cache Storage → ネットワークへフォールスルーし、配信を止めない。索引と本文の不整合（本文欠落）を検出したらそのエントリを索引から外す（GC 対象にする）

## 4. 明示保存のフローと重複削除

### コマンドパレット一括ダウンロード

現行の取得・差分判定・進捗・キャンセルは維持し、保存先だけを変える。

1. 差分判定は OPFS 索引の SHA-256 と対象の既知ハッシュ（同一オリジンは §5 のマニフェスト、CDN は固定リストの sha256）で比較する。一致すれば取得しない。現行の「全キャッシュ横断の存在確認」は OPFS 分については不要になる
2. 取得した本文は SHA-256 照合後に `objects/` へ書き、索引へ登録する。既に同じ SHA-256 のオブジェクトがあれば本文書き込みを省略する
3. 保存完了後、同じ URL の Cache Storage エントリを app / toolchain / 専用キャッシュ横断で削除する。削除判定は URL 一致でよい（OPFS 側に検証済み本文があるため、Cache Storage 側の内容照合は不要）
4. 失敗・キャンセル時は保存済み分を残す（現行どおり）。索引は保存完了分だけを指す状態を保つ

### zip 適用（復旧ページ）

§6 のとおり。保存先が OPFS になる以外は従来設計と同じで、重複削除も同じ規則で行う。

### 重複削除のタイミング

- 明示保存の完了直後（上記 3）に加え、SW activate 時にも掃除する: OPFS 索引にある URL が Cache Storage に残っていれば削除する。通常利用で紛れ込んだ分や、旧版で Cache Storage へ保存されていた分（移行期）の後始末になる
- 移行: 既存利用者の Cache Storage 保存分は、次回の一括ダウンロード実行時に「取得済み」として検出し、再取得せず OPFS へ移してから Cache Storage 側を消す（本文コピー＋ハッシュ照合）。自動移行はしない（明示操作の範囲に留める）

## 5. ファイル更新時の OPFS 削除・更新とマニフェスト連携

同一オリジン全ファイルの SHA-256 をまとめた JSON を持ち、それと比較して再取得・再検証を避ける。

- `offline-manifest.json` に per-file SHA-256 を追加する（現行は path + bytes のみ）。増分は 398 件 × 64 文字で約 25KB。ビルド時に vite.config.ts が書き出す現行経路のまま
- SW は自ビルドのマニフェスト（パス → SHA-256）を保持する。同一オリジンリクエストは、OPFS 索引（または Cache Storage）のハッシュがマニフェストと一致すれば fetch しない。これにより stale-while-revalidate の再検証 fetch も抑制できる。同一オリジンファイルの中身が変わるのはデプロイ時だけで、デプロイされれば新しい SW が install されるため、同じ SW 世代内での再検証は冗長
  - 例外として fetch を残すもの: ナビゲーション（新版検知の入口、network-first 維持）、`offline-manifest.json` 自体（新版確認用に no-store）、プレビュー配信等の動的経路、SW スクリプト自体
  - ハッシュ付き `/assets/` は名前自体が内容ハッシュのため名前一致で十分。ハッシュ照合が要るのは非ハッシュ名のファイル（index.html、typeshed zip、blink-fork 等）と OPFS エントリの有効性判定
- 更新時（新 SW activate 時）の OPFS 整理:
  - 同一オリジン分: 索引エントリの SHA-256 が新マニフェストと不一致、または新マニフェストに無いパスは、索引から外して本文を GC する（削除）。古い本文を配信し続けないため。削除分は次回の一括ダウンロードか通常取得で入り直す
  - ツールチェーン分: 現行の固定バージョン範囲（TOOLCHAIN_PREFIXES）から外れた URL のエントリを同様に外す。activate 時の Cache Storage 掃除と同じ規則を OPFS にも適用する
  - 一致する分はそのまま残る。アプリ更新で変わっていない資産（大半）は再取得なしでオフライン利用を継続できる
- precache の旧世代コピー: OPFS に無いコアファイルは、旧世代 Cache Storage に同一ハッシュの本文があればコピーして fetch を避ける。旧キャッシュ本文のハッシュ計算はコアファイル分（約 8.5MiB）に限れば許容範囲。OPFS 一致分は §3 のとおり precache 自体を省略する
- zip 適用した版が現行サーバ版より古い場合も、固定はしないため通常の更新条件で上書き・削除されてよい。適用直後のオフライン起動は成立し、オンライン接続後は新版へ進む

## 6. cache.zip と復旧ページ適用

### cache.zip の中身

一括ダウンロード対象のうち、同一オリジンと CDN ツールチェーン分を入れる。単位は「キャッシュ区分 × URL キー × 本文 × Content-Type × SHA-256」で、OPFS 索引のエントリ形式と一致させる。適用は索引へのマージになる。

| 区分 | 内容 | 備考 |
|---|---|---|
| アプリ本体 | offline-manifest の全資産（398 件・約 189MB） | ハッシュ付き assets、openjdk21、tkinter、blink-fork、typeshed zip、index/mobile HTML 等 |
| ツールチェーン | clang、clangd、Pyodide＋pygame-ce/micropip、Pyright worker、pdf.js 副資産、Arduino 資産・example、misc | 版固定 CDN URL をキーにする。件数の支配項は Arduino ヘッダ等の小ファイル群で、zip 化の効果が最も大きい |
| PySide6 wheel | 専用キャッシュ分 | OPFS では内容アドレスで 1 件に集約される |
| 初回追加ファイル | cli-tools / demos / feature-docs | ワークスペース FS 配置分。世代マーカー（localStorage）も合わせて書く |

入れないもの: プレビューホスト資産（別オリジン、温め接続が別途必要）、ギャラリー拡張（記録が IndexedDB 側）、ユーザーデータ（ワークスペース、設定、トークン）。

形式は展開して OPFS へ振り分ける形式にする。

```
cache.zip
├─ cache-manifest.json
└─ files/
   ├─ app/<相対パス>          # 同一オリジン分
   └─ toolchain/<sha256>      # CDN 分。本文はハッシュ名、URL は manifest 側
```

- 圧縮は zip + deflate。既圧縮形式（wasm、gz、whl、zip、deb 等）は store 格納。推定サイズは約 200〜250MB（アプリ本体のみなら約 120MB）
- Zip64 は生成しない（2GiB 未満・65,535 ファイル未満に収まる）

`cache-manifest.json` は OPFS 索引と同形のエントリ一覧に、format、version（既存ビルドバージョン、dist 全内容の SHA-256 先頭 12 桁）、gitSha、生成日時、総容量を付けたもの。全エントリに bytes + SHA-256 + Content-Type を持たせる。zip 自体の SHA-256 は自己参照になるため Release 資産 `cache.zip.sha256` に分ける。

### GitHub Release での提供

- タグ: `cache-<version12>`。prerelease として公開し、`releases/latest` を汚さない
- 資産: `cache.zip`、`cache-manifest.json`（単体取得で差分判定に使える）、`cache.zip.sha256`
- 旧版保持は直近 10 版＋節目版、それ以前は手動削除。Immutable releases は有効化しない
- 生成は CI（別ワークフロー `cache-release.yml`）。トリガーは workflow_dispatch かタグ push。手順は checkout(main) → npm ci → build → manifest 生成 → CDN 資産取得 → zip 生成（決定的: パス順・タイムスタンプ固定、既圧縮は store）→ sha256 算出 → `gh release create --prerelease`。権限は `contents: write` のみ、同タグ既存ならスキップして冪等
- 分割は不要（2GiB 上限に対し数百 MB）

### 適用フロー（手動渡しのみ）

直接取得は行わない。利用者が GitHub Release から cache.zip をダウンロードし、復旧ページへ渡す。

1. 復旧ページに zip 選択 UI（input file＋drag&drop）を追加する。インライン完結を守り、外部 JS/CSS は足さない。zip 展開は `typeshed-zip-core.js`（依存なし索引型パーサ）を原型に素 JS へ写す
2. 中央ディレクトリだけ読み、cache-manifest.json を先に検証する: format、version、エントリ数、総容量。版が現行サーバ版と異なる場合はその旨を表示する（固定はしないため、オンライン接続で通常更新が進むことも併記する）
3. 事前表示: カテゴリ別件数・容量、現在の使用量と空き容量、永続化状態、OPFS 索引との差分（追加・置換・省略件数）
4. 信頼確認（§8）を経て適用する。エントリ単位ストリーミング: `File.slice()` で圧縮範囲を切り、`DecompressionStream('deflate-raw')` → SHA-256 照合 → `objects/<sha256>` へ書き込み。既に同じ SHA-256 のオブジェクトがあれば書き込みを省略する。zip 全体・展開後全体をメモリに載せない
5. 全エントリ完了後に索引を原子的置換し、重複する Cache Storage エントリを削除する。途中失敗時は適用済みオブジェクトを残し、索引は更新しない。再実行で差分適用（既存オブジェクト省略）が既定
6. 完了後: 初回追加ファイル配置と世代マーカー更新、プレビューホスト温めの案内、IDE への導線

### 差分更新

ファイル単位差分が本命。assets 340 件はハッシュ付きファイル名で内容不変なら名前も不変。大容量の無ハッシュ資産（openjdk 66.53MB、pyside6 whl 13.39MB 等）は更新頻度が低い。通常のアプリ更新では変更ファイル合計が数 MB〜十数 MB に収まる見込み（連続 2 ビルドの manifest 比較で実測が要る）。

- 差分 zip 資産 `delta-<from>-<to>.zip`（変更ファイル＋削除リスト）を直近 2〜3 版分生成し、それ以外は full へフォールバックする。手動渡しでそのまま使える
- OPFS 索引の SHA-256 と cache-manifest.json の比較で、full zip を渡されても変更分だけ書き込む差分適用になる
- バイナリ差分（bsdiff / zstd --patch-from）は第 2 段階。ファイル単位差分で不足が実測されてから

## 7. 容量問題への効果（正直な評価）

OPFS 移行で改善すること:

- Cache Storage 消去への耐性。ブラウザ設定の「キャッシュされた画像とファイル」消去、SW activate の世代掃除、自己修復のアプリキャッシュ全削除は Cache Storage のみが対象で、OPFS の明示保存分は残る
- 重複削除と内容アドレス集約により、二重保存（wheel 等、約 17.6MB）と世代共存の無駄が減る。明示保存分が Cache Storage と OPFS の両方に存在する状態を作らないため、移行前より総使用量は増えない
- 適用前の事前判定（総容量と空き容量の突き合わせ、カテゴリ選択、アプリ本体優先の部分適用）は zip 適用・一括取得の両方で提示できる。アプリ本体だけ入ればオフライン起動は成立する

改善しないこと:

- OPFS はオリジン全体のクォータを Cache Storage・IndexedDB と共有する。展開後の総容量は保存先を変えても減らない。永続化無効環境の Quota exceeded（481〜541 件失敗）は OPFS 移行では解決しない
- 永続化（`storage.persist()`）が許可されていない場合、容量逼迫時のブラウザによる消去はオリジン単位で起こり得るため、OPFS 分も一緒に消える可能性がある。対策は persist 要求と事前警告までで、保証はできない
- 表示上限（約 10GB）と実効上限（使用量 424〜452MB 付近で失敗）の乖離はブラウザ側の挙動で、事前判定は保守的に行う

## 8. セキュリティ

任意 zip を受け付けることは、同一オリジンへ任意資産（JS/WASM）を入れることと等しい。適用した資産は IDE 本体として実行され、ワークスペース・トークン（IndexedDB `code-static-secrets`）へ到達できる。wasm-em .deb の信頼確認と同じ扱いにする。OPFS 保存でもこの性質は変わらない。

- 適用前に信頼確認を表示する: 入手元（ファイル名、version、git SHA、生成日時）、任意コード実行である旨
- 検証は 2 段: zip 自体の SHA-256（Release 資産 `cache.zip.sha256` と照合）と、エントリ単位の SHA-256（manifest 照合）
- 署名は第 1 段階では入れない。Release 資産の完全性は GitHub アカウントと CI の権限に依存する
- zip 爆弾対策: 宣言サイズ累計と実展開累計の両方で上限打ち切り、パス正規化（`../`・絶対パス拒否）、重複エントリ拒否、manifest に無いエントリは適用しない

## 9. 実装フェーズと変更箇所

| フェーズ | 内容 | 主な変更箇所 | 工数感 |
|---|---|---|---|
| 0 | offline-manifest への per-file SHA-256 追加、cache.zip 生成スクリプト、CI ワークフロー、Release 公開 | `vite.config.ts`、`src/core/offline-cache-core.js`、`scripts/build-cache-zip.*`、`.github/workflows/cache-release.yml` | 中 |
| 1 | OPFS ストア（索引・内容アドレス・GC）と SW 配信経路（OPFS 優先、precache 省略、SWR fetch 抑制、更新時整理・重複削除） | `public/coi-serviceworker.js`、新規 `src/core/opfs-cache*.js`（ページ/SW/復旧ページで共有できる素 JS） | 大 |
| 2 | コマンドパレット一括ダウンロードの保存先を OPFS へ移行（差分判定、移行コピー、重複削除、事前表示） | `src/core/offline-cache.ts` | 中 |
| 3 | 復旧ページへ zip 取り込み UI＋適用（手動渡し、差分適用、信頼確認、進捗） | `public/recovery.html`（インライン完結） | 中〜大 |
| 4 | 差分 zip 資産と適用 | CI、`public/recovery.html` | 中 |
| 5 | 容量対策（カテゴリ選択適用、優先順位、旧世代保持見直し） | `src/core/offline-cache.ts`、`public/recovery.html` | 中 |

フェーズ 0〜1 で「明示保存が Cache Storage 消去に耐える」土台ができ、2 で一括ダウンロードが、3 で持ち込み適用が乗る。旧設計の固定モード（旧フェーズ 2）と CORS プロキシ直接取得（旧フェーズ 4）は削除した。

ついでに直す既存不具合（旧設計から維持）:

- 復旧ページの設定・ログ項目が DB 名でなくストア名（`vscode-userdata-store` 等）を指し、個別消去が no-op。実 DB は `vscode-web-db`
- recovery.html がプリキャッシュに入っているが SW 素通しで配信されず、オフラインで開けない。復旧の入口として、プリキャッシュ済みコピーを network-first＋キャッシュフォールバックで配信するか判断する。あわせて復旧ページ HTML の no-cache 化（デプロイ直後に旧版が出る問題）も検討する

未決事項:

- SW から OPFS を読む性能の実測（小ファイル連続取得）と、Safari で SW 内 `navigator.storage.getDirectory()` が使えるか。使えない場合は Safari のみ Cache Storage 保存へフォールバックする
- 連続ビルド間の変更ファイル量（差分効果の実数）
- 索引の原子的置換に `move()` を使える環境範囲と、二重スロット代替の要否
- wheel の参照経路が OPFS 配信（SW 横取り）で成立するか。現行の専用キャッシュ直接参照があれば SW 経由へ寄せる確認が要る
- モバイル実機での展開メモリと容量上限
