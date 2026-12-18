# Java GUI（AWT / Swing）

OpenJDK 21（Zero / Emscripten、emscripten-forge
prelinked runtime）で `javac` / `java` が使えます。
表示タブが有効なとき、通常の `java` 実行でAWT / Swing
ウィンドウがXWayland経由で表示タブへ出ます。専用の
`java-gui` コマンドはありません。

## 使い方

```sh
javac Main.java
java Main
java Main.java        # ソースファイル直接実行も可
java -jar app.jar
java -cp classes Main
```

- GUIプログラムかどうかは事前に判定できないため、表示
  有効時はコンソールプログラムもGUI経路になります
  （stdin / stdoutは接続されます）。
- headlessで実行したい場合は `DISPLAY` を空にします:

```sh
DISPLAY= java Main
```

  `javac` / `-version` / `-help` /
  `-Djava.awt.headless=true` 指定も常にheadless実行です。
- 表示タブを無効（`browser-ide.runtime.display.enabled`
  がfalse）にするとheadless実行になり、AWT / Swing
  ウィンドウは表示されません（headless例外になる場合が
  あります）。

設定キー:

```jsonc
{
  "browser-ide.runtime.java.enabled": true,       // 既定true
  "browser-ide.runtime.java.guiMode": "xwayland"  // 既定
}
```

`guiMode` は `xwayland` / `copy` / `overlay` の3値です
（下記）。

## code-staticでの実装方法

- 既定の `xwayland` モードはWorker実行です。Worker内
  バックエンド（`src/avfs/display/java-xwayland-backend.js`）
  からXプロトコルのバイト列をMessagePortでmain threadの
  XWaylandシムへ中継し、共有FSへ直接アクセスします。
  Ctrl+Cでkill可能で、kill時の終了コードは137です
  （シェルが割り込みとして扱う場合は130に変換されます）。
- `copy` / `overlay` モードはページmain thread実行の
  フォールバックです。強制終了できず協調closeのみで、
  ファイル入出力はcwdツリーのスナップショット＋終了時
  書き戻しになります。`overlay` は表示タブ不要で、
  表示無効でもGUI経路になります。
- 資産は同一オリジンの `public/openjdk21/` に置き、
  初回のみ取得してSHA-256照合します（合計約66.5MB、
  以後はキャッシュ）。`jre.data.gz`（58.5MB）は
  Cloudflare Pagesの25MiB/ファイル制限を超えるため
  20MB×3（`.part00`〜`.part02`）に分割配置し、取得時に
  fetchを横取りして結合します。分割ファイルもSHA-256
  照合します。
- 1プロセス約464MB級のメモリを見込み、同時実行は
  既定1です（`browser-ide.runtime.pool.java`）。
  EXIT_RUNTIMEのため1インスタンス＝1回の `callMain` で、
  終了後はWorkerごと破棄します。
- Swingの文字描画（グリフマスクpixmapのstipple塗り等）に
  対応済みで、JButtonの文字が表示タブで読めることを
  ヘッドレスChromeで確認しています。

## 制限

- Java GUI実行時のstdoutへの `println` 出力がターミナルへ
  出るかは未確認です（バッファリングの疑いがあります）。
  コンソール出力に依存する確認はheadless実行
  （`DISPLAY= java Main`）で行ってください。
- 描画再現は最小範囲です。グラブ・セレクション・
  カーソル・クリップボード・IMEは未転送です。
- `copy` / `overlay` モードはkill不可で、ウィンドウを
  閉じる協調closeでしか終了できません。
- 初回実行時は約66.5MBの資産ダウンロードが入ります。
- Safari実機は未検証です。stdout / stderrは行単位です。
- Javaのソケットは未対応です（localhostソケット参照）。
