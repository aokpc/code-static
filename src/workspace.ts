import { initVfs } from './vfs'

export {
  BASHRC_PATH,
  BASH_HISTORY_PATH,
  HOME_DIR,
  REAL_WORKSPACE_DIR,
  WORKSPACE_DIR,
  WORKSPACE_FILE,
  shellFileSystem
} from './vfs'

const SAMPLE_FILES: Record<string, string> = {
  'README.md': `# サンプルワークスペース

ブラウザ上のみで動くVSCode風IDEです。サーバには何も送信されません
（gitのclone/push時の公共CORSプロキシ経由、共同編集のシグナリング等を除く）。
詳細な仕様はリポジトリのREADMEを参照してください。

## エディタ・言語

- 左のエクスプローラから \`main.c\` / \`main.py\` を編集できます。
  C/C++（clangd）とPython（Pyright）は診断・補完・hover・定義ジャンプが
  効きます。HTML/CSS/JavaScript/TypeScriptも同様です
- 拡張機能タブからOpen VSXのWeb拡張をインストールできます
  （.vsixファイルからの手動インストールも可）
- \`site/\` のサンプルはコマンドパレット
  「Browser IDE: フォルダをプレビュー配信」で \`site\` を選ぶと
  エディタ横にプレビュー表示され、保存でライブリロードされます

## ターミナル（シェル）

下のターミナル（Ctrl+\` で表示切替）で \`help\` と打つと一覧が出ます。

- C/C++: \`clang main.c -o a.out && ./a.out\`（scanfの対話入力可）
- Python: \`python main.py\` / \`python\` でREPL。
  \`pip install <pkg>\` で入れたパッケージは永続化され、再訪後も
  importできます（pure Python / Pyodide向けwheelのみ）。
  \`pip list\` / \`pip uninstall <pkg>\` も可
- スクリプト: \`bash script.sh [args]\` / \`sh -c '...'\` /
  \`echo 'echo hi' | bash\`（if/for等の複数行構文は未対応）
- Linux ELF実行: \`./prog.elf\` / \`elf <file>\` でx86-64 ELF
  （静的/動的リンク）をOSなしで実行できます（持ち込みELF前提）
- .deb: \`dpkg -i <file.deb>\` で展開して \`/usr/bin\` 等から実行可能。
  \`apt install <名前>\` は自動取得を試み、失敗時は
  packages.debian.orgへのリンクと手動導入案内を表示します
- git: \`git init && git add . && git commit -m init\`。SCMビューでも
  ステージ・コミット・diff確認ができます。clone/pushは公共CORSプロキシ経由
- その他: \`which <名前>\` でコマンドの解決先表示、alias・パイプ・
  リダイレクト・\`~/.bashrc\`・履歴（\`~/.bash_history\`）対応

## フォルダ

- フォルダを開く: Ctrl+K Ctrl+O、またはエクスプローラ右クリック
  「Browser IDE: フォルダを開く」でChromeの実フォルダを
  \`/mnt/<名前>\` にマウントして直接編集できます（Chrome/Edgeのみ）。
  右クリックから再度開く・マウント解除もできます
- フォルダのアップロード: エクスプローラでフォルダを右クリック→
  「Browser IDE: フォルダをアップロード」で中身をコピーできます
- \`/home/user/workspace\`（\`~/workspace\`、\`/workspace\` はリンク）は
  IndexedDBに永続化されます（リロードしても残ります）

## Arduino（ATmega328P / Uno・Nano）

- 左端のArduinoアイコンから、ボード選択・新規スケッチ（setup/loopのみ）・
  新規example（公式/ライブラリ）・コンパイル・書き込み・
  シリアルモニタ/プロッタへ進めます
- シェルでも \`arduino compile <sketch.ino>\` /
  \`arduino upload <sketch.ino>\` / \`arduino monitor [baud]\` /
  \`arduino new [名前]\` が使えます
- .inoはC++として診断・補完・定義ジャンプが効きます。
  書き込みはWebSerial対応ブラウザ（Chrome/Edgeデスクトップ）のみ

## 共同編集

コマンドパレット「Browser IDE: 共同編集を開始 / 参加」でルーム名を
指定すると、ワークスペースを相手とリアルタイム同期できます
（チャット・参加者表示付き、招待リンク共有可）。
ルーム名を知る者は誰でも読み書きできるため、秘密情報を含む
フォルダは共有しないでください。

## 困ったとき

- 表示が壊れた・古い資産を掴んだ疑い: コマンドパレット
  「Browser IDE: キャッシュを全て削除して再読み込み」
  （ワークスペース等のデータは消えません）
- 状態確認: 「Browser IDE: デバッグ情報を表示」
- メモリ節約のため、大型Workerはアイドル10分で自動停止します
  （設定 \`browser-ide.memory.idleShutdownMinutes\`、0で無効。
  次回利用時に再初期化されます）

## 初回ダウンロードについて

ツールチェーンは使うときにCDNから遅延ダウンロードされ、以後は
Service Workerキャッシュでオフラインでも使えます（目安）:

- clang: 約23MB / Pyodide: 約7MB〜 / avr-gcc（Arduino）: 約17MB〜
- clangd（C/C++補完・診断）: 約21MB / Pyright（Python補完・診断）: 約3MB

## キーバインド

- Ctrl+\` ターミナル表示切替 / Ctrl+Alt+T 新しいシェル
- Ctrl+K Ctrl+O フォルダを開く / Ctrl+K Ctrl+Shift+O 前回のフォルダを再度開く
- Ctrl+Alt+V フォルダをプレビュー配信
- Ctrl+Alt+C clangd再起動 / Ctrl+Alt+P Pyright再起動

## リンク

- このIDEのソース: [aokpc/code-static](https://github.com/aokpc/code-static)
  （プレビューホスト: [aokpc/code-static-prev-host](https://github.com/aokpc/code-static-prev-host)）

使用している主なライブラリ・ツール:

- エディタ・FS: [monaco-vscode-api](https://github.com/CodinGame/monaco-vscode-api) /
  [ZenFS](https://zenfs.dev/core) / [Open VSX](https://open-vsx.org/)
- C/C++: [YoWASP clang](https://yowasp.org/) /
  [browser_wasi_shim](https://github.com/bjorn3/browser_wasi_shim) /
  [clangd-wasm](https://github.com/decompme/clangd-wasm-core)
- Python: [Pyodide](https://github.com/pyodide/pyodide) /
  [basedpyright](https://github.com/detachhead/basedpyright)
- Node.js実行: Powered by [BrowserPod](https://browserpod.io)
- git: [isomorphic-git](https://isomorphic-git.org/)
- Linux ELF実行: [@specy/x86（blink）](https://github.com/Specy/x86-js)
- Arduino: [avr-gcc-wasm](https://github.com/horang-corp/avr-gcc-wasm) /
  [公式example](https://github.com/arduino/arduino-examples) /
  [ArduinoCore-avr](https://github.com/arduino/ArduinoCore-avr) /
  [Servo](https://github.com/arduino-libraries/Servo) /
  [LiquidCrystal](https://github.com/arduino-libraries/LiquidCrystal)
- 共同編集: [Yjs](https://docs.yjs.dev) /
  [y-webrtc](https://github.com/yjs/y-webrtc)
- .deb展開: [xz-decompress](https://github.com/httptoolkit/xz-decompress) /
  [fzstd](https://github.com/101arrowz/fzstd)
`,
  'main.c': `#include <stdio.h>

int fib(int n) {
    return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

int main(void) {
    printf("fib(10) = %d\\n", fib(10));
    return 0;
}
`,
  'main.py': `def fib(n: int) -> int:
    return n if n < 2 else fib(n - 1) + fib(n - 2)


if __name__ == "__main__":
    print(f"fib(10) = {fib(10)}")
`,
  'site/index.html': `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>browser-ide preview sample</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main>
    <h1 id="title">Hello, preview!</h1>
    <p>このページはService Worker経由でワークスペースから配信されています。</p>
    <button id="counter" type="button">count: 0</button>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
  'site/style.css': `body {
  font-family: system-ui, sans-serif;
  margin: 2rem;
  color: #1e1e1e;
  background: #f5f5f5;
}

main {
  max-width: 36rem;
  margin: 0 auto;
  padding: 1.5rem;
  background: #fff;
  border-radius: 0.75rem;
  box-shadow: 0 2px 12px rgb(0 0 0 / 12%);
}

button {
  font-size: 1rem;
  padding: 0.5rem 1rem;
  cursor: pointer;
}
`,
  'site/app.js': `let count = 0
const button = document.getElementById('counter')
button.addEventListener('click', () => {
  count += 1
  button.textContent = \`count: \${count}\`
})
`
}

/** ZenFSを初期化し、オーバーレイFSプロバイダを登録する。workbench初期化前に呼ぶ。 */
export async function initWorkspace(): Promise<void> {
  await initVfs(SAMPLE_FILES)
}
