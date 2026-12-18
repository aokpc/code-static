# clangd Moduleキャッシュ / `-j=2` とCPU・メモリ対策

## 使い方

利用者側の操作は不要です。C/C++ファイルを開くと clangd
（診断・補完・hover・定義ジャンプ）が自動起動します。

- 再起動: Ctrl+Alt+C（clangd）/ Ctrl+Alt+P（Pyright）
- メモリ節約: 大型Workerはアイドル10分で自動停止します。
  設定 `browser-ide.memory.idleShutdownMinutes`（0で無効）。
  次回利用時に再初期化されます（Pythonのimport済みモジュールは
  失われます）

## code-staticでの実装方法

### CPUバーストの正体

大きめのCファイルを開いた直後やPython初回読み込み時に
CPUが数秒300%台になる現象は、clangdのスピンではなく
wasmのバックグラウンドコンパイル（compile＋実行に伴う
最適化コンパイルのティアアップ）です。ヘッドレスChrome実測:

| wasm | compile | instantiate |
|---|---|---|
| clangd.wasm（61.6 MB） | 317〜421 ms | 16〜18 ms |
| pyodide.asm.wasm（9.2 MB） | 37〜44 ms | 22〜27 ms |

60秒窓で clangd Worker自体は0.4 CPU秒、コンパイル側が
計約10 CPU秒でした。バイト列はService Workerキャッシュに
保持されるため再ダウンロードはありませんが、ブラウザの
wasmコードキャッシュは制御できず、初回・キャッシュ失効時に
バーストが起きます。SafariはChromeより持続時間・率とも
高めです（実機報告: Safari数秒300%台→20%台、Chrome約2秒
280%台）。

### 緩和策

- **clangd `-j=2`**: 解析スレッドを最大2に制限し、解析側の
  CPUピークを抑えます（診断・補完の完了は少し遅くなる場合が
  あります）。wasmコンパイル自体のピークはブラウザ側で
  制御できません
- **clangd Moduleキャッシュ**: メインスレッドで
  `WebAssembly.compileStreaming` したModuleを保持し、clangd
  再起動（アイドル停止後の再開含む）時にWorkerへ渡して
  再取得・再コンパイルを避けます。グルーに
  `instantiateWasm` フックが無いためWorker側で
  `instantiateStreaming` を横取りします。失敗時は従来経路へ
  フォールバックします
- **Python prewarm直列化**: warm pool 2個を並列ではなく
  直列に用意し、初回読み込みのピークを抑えます（2個目の
  準備は遅くなります）
- clang（YoWASP llvm.core.wasm 74 MB）はもともと
  メインスレッドで1回コンパイルしたModuleをWorker間で
  共有しています

実機確認（2026-12-18）: 初回300%、2回目以降100%程度へ改善。

### メモリ

全部開いたまま使うと1.2 GB前後が目安で、これは常駐Worker
（clangd / Pyright / TS・HTML・CSS言語サーバ / Python /
clang）の保持による仕様です。単調増加するリークではなく、
アイドル停止で実測1144 MB→467 MBまで解放されます。
保持側の対策として、clangd Workerのsysroot tar保持解放、
typeshedキャッシュのLRU上限（8 MB）、履歴/scrollback上限等が
入っています。

## 制限

- 初回（コードキャッシュが無い状態）のバーストは避けられ
  ません。Moduleキャッシュが効くのは同一セッション内の
  再起動からです
- Safari実機でのModule受け渡し・再起動挙動は未検証です
  （ヘッドレスChromeでは再取得なしを確認済み）
- Pyodideは公開APIにModule注入が無く、Workerごとに
  コンパイルします。Jupyterカーネルも別コンパイルです
- blink / Java / Arduinoツール / esbuild-wasm はWorker・
  実行ごとに取得＋インスタンス化します（バイト列はSW
  キャッシュ）。単発実行のため優先度を下げています
- TS/HTML/CSS言語サーバはVSCode拡張側Workerで、IDE側から
  停止できません
