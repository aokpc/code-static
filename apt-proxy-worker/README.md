# apt-proxy-worker（apt自動取得用CORSプロキシ）

browser-ide の `apt install <名前>` 自動取得を可能にする、Cloudflare Worker
用の許可リスト方式CORSプロキシ。単一ファイル `worker.js` のみで動作する
（依存なし、ビルド不要）。

## なぜ必要か

公式ミラー（deb.debian.org、archive.ubuntu.com、dl-cdn.alpinelinux.org、
packages.debian.org等）は `Access-Control-Allow-Origin` を返さないため、
ブラウザから直接fetchできない。このWorkerが中継し、
`Access-Control-Allow-Origin: *` と
`Cross-Origin-Resource-Policy: cross-origin` を付けて返すことで、
IDEのCOEP環境下でもPackages索引と.debを読めるようになる。

## URL形式

```
https://<Workerのホスト>/<上流ホスト>/<パス...>
```

例:

```
https://apt-proxy.staticode.f5.si/deb.debian.org/debian/dists/stable/main/binary-amd64/Packages.gz
https://apt-proxy.staticode.f5.si/deb.debian.org/debian/pool/main/h/hello/hello_2.10-3_amd64.deb
https://apt-proxy.staticode.f5.si/archive.ubuntu.com/ubuntu/dists/noble/main/binary-amd64/Packages.gz
```

IDE側の設定 `browser-ide.apt.mirrorUrl` には、ミラーのベース部分までを
指定する:

```
https://apt-proxy.staticode.f5.si/deb.debian.org/debian
```

IDEはこの後ろに `/dists/stable/main/binary-amd64/Packages.gz` と
`/<pool配下のパス>` を付けて取得する（既存のmirrorUrl仕様のまま。
プロキシ未設定時の従来フォールバック＝packages.debian.orgへのリンクと
手動導入案内もそのまま残る）。

ルート `/` を開くと使い方と許可ホスト一覧を表示する。

## 許可リスト・制限

- 上流ホストは公式ミラーのみ:
  `deb.debian.org` / `ftp.debian.org` / `archive.debian.org` /
  `packages.debian.org` / `archive.ubuntu.com` / `security.ubuntu.com` /
  `ports.ubuntu.com` / `dl-cdn.alpinelinux.org`
- メソッドはGET/HEADのみ（プリフライト用のOPTIONSも応答）。それ以外は405
- 許可外ホストは403。Cookie/Authorization等は上流へ送らず、レスポンスの
  Set-Cookieも落とす
- Rangeリクエストと条件付きリクエスト（If-None-Match / If-Modified-Since）は
  透過する。リダイレクトは追従する

## キャッシュ方針

Cloudflareエッジキャッシュ（`cf.cacheEverything` + ステータス別TTL）と
レスポンスの `Cache-Control` を併用する。

| 対象 | TTL |
|---|---|
| `pool/` 配下・`.deb` / `.apk` / `.udeb`（ファイル名にバージョン入り、内容不変） | 30日（immutable） |
| `dists/` 配下・Packages/Sources/Release/InRelease等の索引 | 5分 |
| その他 | 1時間 |
| 404 | 60秒（エッジのみ。レスポンスはno-store） |
| 5xx | キャッシュしない |

## デプロイ手順

アカウント側の操作は運用者が行う。どちらか一方でよい。

### 方法A: wrangler

前提: Node.js、Cloudflareアカウント。カスタムドメインを使う場合は、
そのゾーンが同じCloudflareアカウントで管理されていること
（本番は staticode.f5.si をCloudflareへNS委譲済み）。

```sh
cd apt-proxy-worker
npx wrangler login
npx wrangler deploy
```

これで `https://apt-proxy.<アカウントのサブドメイン>.workers.dev` が
払い出される。カスタムドメイン `apt-proxy.staticode.f5.si` を使う場合は、
`wrangler.toml` の `[[routes]]` のコメントを外してから再デプロイする
（DNSレコードはCloudflareが自動作成する）。

### 方法B: ダッシュボード貼り付け

1. Cloudflareダッシュボード → Workers & Pages → 作成 → Worker
2. 名前を `apt-proxy` にしてデプロイ（初期コードのまま一度デプロイ）
3. 「コードを編集」で `worker.js` の中身を全て貼り付けてデプロイ
4. カスタムドメイン: Workerの 設定 → ドメインとルート →
   カスタムドメインを追加 → `apt-proxy.staticode.f5.si`
   （staticode.f5.siゾーンが同じアカウントにある場合。DNSは自動作成）

### 動作確認

```sh
curl -I https://apt-proxy.staticode.f5.si/deb.debian.org/debian/dists/stable/main/binary-amd64/Packages.gz
# Access-Control-Allow-Origin: * と
# Cross-Origin-Resource-Policy: cross-origin が付いていること
curl -I https://apt-proxy.staticode.f5.si/example.com/   # 403になること
```

### IDE側の設定

既定値がこのプロキシ経由URLになっているため、通常は設定不要。
自前プロキシへ差し替える場合のみIDEの設定（Ctrl+,）で指定する:

```json
"browser-ide.apt.mirrorUrl": "https://apt-proxy.staticode.f5.si/deb.debian.org/debian"
```

設定後、ターミナルで `apt update` → `apt install hello` 等が自動取得で
通ることを確認する。mirrorUrlを変更すると索引キャッシュは自動で破棄される。

## セキュリティ・運用上の注意

- 許可リスト方式のため、任意サイトへのオープンプロキシにはならない。
  ただし許可ホスト配下のファイルは誰でもこのWorker経由で取得できる
  （公式ミラー上の公開ファイルのみなので、情報漏洩の経路にはならない）
- 帯域・リクエスト数はCloudflareアカウントの枠を消費する。無料枠は
  1日10万リクエスト程度（Workers Free。正確な上限はCloudflareの
  料金ページで確認）。エッジキャッシュが効くため、同じ.deb/索引の
  繰り返し取得は上流へ届かない
- 悪用対策を強めたい場合は、Cloudflare側でレート制限ルールや
  Bot Fight Mode、WAFカスタムルール（特定パスのみ許可等）を追加する。
  URLを知る第三者の利用を止めたい場合は、Workerに共有トークン検査を
  足すか、Cloudflare Accessで保護する（その場合はIDE側のfetchに
  認証情報が必要になるため、現行IDEのままでは使えない点に注意）
- 上流ミラーの内容そのものを返すため、.debの真正性はDebian/Ubuntuの
  署名・ハッシュ検証に依存する（現行IDEは索引のハッシュ検証をしていない。
  信頼できないプロキシを指定しないこと）
