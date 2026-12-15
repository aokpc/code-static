/* プレビューホスト設定。デプロイ前に自分の環境に合わせて編集すること。
 *
 * allowedParents: ファイル同期を受け付けるIDEのオリジン一覧。
 * ここに無いオリジンからのpostMessageは無視する（第三者がこのドメイン上に
 * 任意コンテンツをホストできないようにするため）。
 * IDEをカスタムドメインで配信する場合はそのオリジンも追加する。 */
var PreviewHostConfig = {
  allowedParents: [
    'https://staticode.f5.si',
    'https://aokpc.github.io',
    'http://localhost:5173',
    'http://127.0.0.1:5173'
  ]
}
